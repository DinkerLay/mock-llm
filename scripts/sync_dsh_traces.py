#!/usr/bin/env python3
"""
Native DeepSeek Harness (DSH) Trace Ingestor for `@dinkerlay/mock-llm` v2.

Downloads and normalizes genuine native DSH execution traces from verified Hugging Face
repositories into ONE canonical `NativeTrace` JSONL.GZ schema (schemaVersion=2).

Tiers:
  --tier=mit   (default) 100% MIT native DSH corpus (~539 traces: wildclaw-dsh, tb21-dsh, widesearch-swarm-dsh)
  --tier=full  All 9 verified non-GUI native DSH datasets (up to 12,919 traces across 7 scenario categories)
  --datasets=  Comma-separated subset of dataset IDs (overrides --tier)
"""

from __future__ import annotations

import argparse
import collections
import concurrent.futures
import datetime
import gzip
import hashlib
import io
import json
import os
import pathlib
import re
import sys
import tempfile
import urllib.error
import urllib.request
import zipfile
from typing import Any

USER_AGENT = "dinkerlay-mock-llm-v2-sync/2.0"
MAX_STEPS_PER_TRACE = 200
MAX_ARG_CHARS = 128_000
MAX_TEXT_CHARS = 64_000

MIT_DATASETS = [
    "wildclaw-dsh",
    "tb21-dsh",
    "widesearch-swarm-dsh",
]

EXTENDED_DATASETS = [
    "finding-the-right-fit-dsh",
    "memmate-coding",
    "memmate-workplace",
    "memmate-writing",
    "memmate-tools",
    "memmate-finance",
]

ALL_SYNC_DATASETS = MIT_DATASETS + EXTENDED_DATASETS

SYSTEM_INJECTED_PREFIXES = (
    "<system-reminder>",
    "Current runtime context.",
    "Time sampled while preparing turn",
)


def http_get_bytes(url: str, timeout: int = 60, headers: dict[str, str] | None = None, retries: int = 3) -> bytes:
    h = {"User-Agent": USER_AGENT}
    if headers:
        h.update(headers)
    last_err: Exception | None = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers=h)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except Exception as err:  # noqa: BLE001
            last_err = err
            if attempt + 1 < retries:
                import time
                time.sleep(1.0 * (attempt + 1))
    raise RuntimeError(f"GET {url} failed after {retries} attempts: {last_err}") from last_err


def http_get_json(url: str, timeout: int = 30) -> Any:
    return json.loads(http_get_bytes(url, timeout=timeout).decode("utf-8", "replace"))


class RemoteZipReader(io.RawIOBase):
    """HTTP Range-backed seekable stream for reading selected entries inside large remote ZIPs."""

    def __init__(self, url: str) -> None:
        self.url = url
        req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=30) as resp:
            self.size = int(resp.headers["Content-Length"])
        self.pos = 0

    def seekable(self) -> bool:
        return True

    def readable(self) -> bool:
        return True

    def tell(self) -> int:
        return self.pos

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        if whence == io.SEEK_SET:
            self.pos = offset
        elif whence == io.SEEK_CUR:
            self.pos += offset
        elif whence == io.SEEK_END:
            self.pos = self.size + offset
        return self.pos

    def read(self, n: int = -1) -> bytes:
        if n == 0 or self.pos >= self.size:
            return b""
        end = self.size - 1 if n < 0 else min(self.size - 1, self.pos + n - 1)
        data = http_get_bytes(self.url, timeout=60, headers={"Range": f"bytes={self.pos}-{end}"})
        self.pos += len(data)
        return data

    def readinto(self, b: bytearray | memoryview) -> int:  # type: ignore[override]
        d = self.read(len(b))
        b[: len(d)] = d
        return len(d)


def classify_depth(step_count: int) -> str:
    if step_count <= 5:
        return "short"
    if step_count <= 30:
        return "medium"
    return "long"


def clamp_str(val: Any, max_chars: int = MAX_TEXT_CHARS) -> str:
    if not isinstance(val, str):
        return ""
    if len(val) <= max_chars:
        return val
    return val[:max_chars] + "\n...[truncated]"


CONTROL_CHAR_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")
SYSTEM_REMINDER_BLOCK_RE = re.compile(r"<system-reminder>[\s\S]*?</system-reminder>", re.IGNORECASE)


def _shrink_json_value(value: Any, max_str_chars: int, max_list_len: int, depth: int = 0) -> Any:
    if isinstance(value, str):
        cleaned = CONTROL_CHAR_RE.sub("", value)
        if len(cleaned) > max_str_chars:
            return cleaned[:max_str_chars] + "...[truncated]"
        return cleaned
    if isinstance(value, list):
        if depth >= 8:
            return ["[truncated]"]
        return [_shrink_json_value(item, max_str_chars, max_list_len, depth + 1) for item in value[:max_list_len]]
    if isinstance(value, dict):
        if depth >= 8:
            return {"_truncated": True}
        out: dict[str, Any] = {}
        for idx, (k, v) in enumerate(value.items()):
            if idx >= 200:
                break
            sk = CONTROL_CHAR_RE.sub("", str(k))[:128]
            out[sk] = _shrink_json_value(v, max_str_chars, max_list_len, depth + 1)
        return out
    return value


def normalize_tool_args(raw_args: Any) -> str:
    if isinstance(raw_args, dict):
        obj: dict[str, Any] = raw_args
    elif isinstance(raw_args, str):
        s = raw_args.strip()
        if not s:
            return "{}"
        try:
            parsed = json.loads(s)
            obj = parsed if isinstance(parsed, dict) else {"value": parsed}
        except Exception:
            obj = {"raw": s[:4096]}
    else:
        return "{}"
    serialized = json.dumps(obj, ensure_ascii=False)
    if len(serialized) <= MAX_ARG_CHARS and len(serialized.encode("utf-8")) <= MAX_ARG_CHARS:
        return serialized

    for str_lim, list_lim in ((32_768, 256), (8_192, 128), (2_048, 64), (512, 32), (128, 16), (32, 8)):
        shrunk = _shrink_json_value(obj, str_lim, list_lim)
        serialized = json.dumps(shrunk, ensure_ascii=False)
        if len(serialized) <= MAX_ARG_CHARS and len(serialized.encode("utf-8")) <= MAX_ARG_CHARS:
            return serialized

    fallback: dict[str, Any] = {"_truncated": True}
    for k, v in obj.items():
        sk = CONTROL_CHAR_RE.sub("", str(k))[:64]
        cand = {**fallback, sk: _shrink_json_value(v, 32, 4)}
        cand_ser = json.dumps(cand, ensure_ascii=False)
        if len(cand_ser) > MAX_ARG_CHARS or len(cand_ser.encode("utf-8")) > MAX_ARG_CHARS:
            break
        fallback[sk] = cand[sk]
    return json.dumps(fallback, ensure_ascii=False)


def extract_text_from_content(content: Any) -> tuple[str, str, list[dict[str, str]]]:
    """Extract (reasoning, text, tool_calls) from string or block-list content."""
    if isinstance(content, str):
        return "", clamp_str(content), []
    if not isinstance(content, list):
        return "", "", []
    reason_parts: list[str] = []
    text_parts: list[str] = []
    tcs: list[dict[str, str]] = []
    for blk in content:
        if isinstance(blk, str):
            text_parts.append(blk)
            continue
        if not isinstance(blk, dict):
            continue
        btype = str(blk.get("type") or "").lower()
        if btype in ("reasoning", "thinking"):
            txt = blk.get("text") or blk.get("thinking") or ""
            if isinstance(txt, str) and txt:
                reason_parts.append(txt)
        elif btype in ("text", "output_text"):
            txt = blk.get("text") or ""
            if isinstance(txt, str) and txt:
                text_parts.append(txt)
        elif btype in ("tool-call", "tool_call", "toolcall", "tool_use"):
            nm = str(blk.get("name") or "").strip()
            if nm:
                raw_a = blk.get("arguments") if "arguments" in blk else blk.get("input", {})
                tcs.append({"name": nm, "arguments": normalize_tool_args(raw_a)})
    return clamp_str("\n".join(reason_parts)), clamp_str("\n".join(text_parts)), tcs


def extract_steps_from_messages(messages: list[Any]) -> tuple[str, list[dict[str, Any]]]:
    """Normalize OpenAI/DSH message lists into (initialPrompt, TraceStep[])."""
    initial_prompt = ""
    steps: list[dict[str, Any]] = []
    for m in messages:
        if not isinstance(m, dict):
            continue
        msg = m.get("message") if isinstance(m.get("message"), dict) else m
        role = str(msg.get("role") or m.get("source") or "").lower()
        if role == "user" and not initial_prompt:
            _, txt, _ = extract_text_from_content(msg.get("content"))
            cleaned = SYSTEM_REMINDER_BLOCK_RE.sub("", txt).strip()
            if cleaned and not cleaned.startswith(SYSTEM_INJECTED_PREFIXES):
                initial_prompt = clamp_str(cleaned, 16_000)
        elif role in ("assistant", "agent"):
            blk_reason, txt, blk_tcs = extract_text_from_content(msg.get("content"))
            top_reason = msg.get("reasoning_content") or msg.get("reasoning") or msg.get("thinking") or ""
            reasoning = clamp_str(top_reason if isinstance(top_reason, str) and top_reason else blk_reason)
            tcs = list(blk_tcs)
            for tc in msg.get("tool_calls") or []:
                if not isinstance(tc, dict):
                    continue
                fn = tc.get("function") if isinstance(tc.get("function"), dict) else tc
                nm = str(fn.get("name") or tc.get("function_name") or "").strip()
                if not nm:
                    continue
                raw_a = fn.get("arguments") if "arguments" in fn else fn.get("input", {})
                tcs.append({"name": nm, "arguments": normalize_tool_args(raw_a)})
            if not reasoning and not txt and not tcs:
                continue
            steps.append(
                {
                    "reasoning": reasoning,
                    "content": txt,
                    "toolCalls": tcs,
                    "finishReason": "tool_calls" if tcs else "stop",
                }
            )
            if len(steps) >= MAX_STEPS_PER_TRACE:
                break
    return initial_prompt, steps


def extract_steps_from_dsh_events(events: list[dict[str, Any]]) -> tuple[str, list[dict[str, Any]], str | None]:
    """Normalize native DSH v3/v4 session JSONL event logs (`user/message`, `assistant/message`)."""
    initial_prompt = ""
    steps: list[dict[str, Any]] = []
    source_model: str | None = None
    for ev in events:
        etype = ev.get("type")
        data = ev.get("data") if isinstance(ev.get("data"), dict) else {}
        if etype == "user/message" and not initial_prompt:
            _, txt, _ = extract_text_from_content(data.get("content"))
            # Strip complete multi-paragraph <system-reminder>...</system-reminder> blocks (P2-3)
            stripped = SYSTEM_REMINDER_BLOCK_RE.sub("", txt)
            lines = [
                p.strip()
                for p in stripped.split("\n\n")
                if p.strip() and not p.strip().startswith(SYSTEM_INJECTED_PREFIXES)
            ]
            cand = "\n\n".join(lines).strip()
            if cand:
                initial_prompt = clamp_str(cand, 16_000)
        elif etype == "assistant/message":
            msg = data.get("message") if isinstance(data.get("message"), dict) else {}
            if not source_model and isinstance(msg.get("source"), dict):
                m_name = msg["source"].get("model")
                if isinstance(m_name, str) and m_name:
                    source_model = m_name
            reasoning, txt, tcs = extract_text_from_content(msg.get("content"))
            if not reasoning and not txt and not tcs:
                continue
            usage_raw = data.get("usage") if isinstance(data.get("usage"), dict) else None
            step_obj: dict[str, Any] = {
                "reasoning": reasoning,
                "content": txt,
                "toolCalls": tcs,
                "finishReason": "tool_calls" if tcs else "stop",
            }
            if usage_raw:
                u: dict[str, int] = {}
                for k_in, k_out in (("inputTokens", "promptTokens"), ("prompt_tokens", "promptTokens"), ("outputTokens", "completionTokens"), ("completion_tokens", "completionTokens")):
                    v = usage_raw.get(k_in)
                    if isinstance(v, (int, float)) and v >= 0:
                        u[k_out] = int(v)
                if u:
                    step_obj["usage"] = u
            steps.append(step_obj)
            if len(steps) >= MAX_STEPS_PER_TRACE:
                break
    return initial_prompt, steps, source_model


def build_native_trace(
    *,
    trace_id: str,
    task_id: str,
    dataset_id: str,
    category: str,
    license_str: str,
    title: str,
    source_url: str,
    initial_prompt: str,
    steps: list[dict[str, Any]],
    source_model: str | None = None,
    total_tokens: int | None = None,
) -> dict[str, Any] | None:
    if not steps:
        return None
    tool_names = sorted({tc["name"] for s in steps for tc in s.get("toolCalls", [])})
    rec: dict[str, Any] = {
        "schemaVersion": 2,
        "id": trace_id,
        "taskId": task_id,
        "datasetId": dataset_id,
        "category": category,
        "depthTier": classify_depth(len(steps)),
        "license": license_str,
        "title": title[:200],
        "sourceUrl": source_url,
        "initialPrompt": initial_prompt or f"Execute task {task_id} cleanly in the workspace.",
        "steps": steps,
        "toolNames": tool_names,
    }
    if source_model:
        rec["sourceModel"] = source_model
    if total_tokens is not None and total_tokens > 0:
        rec["totalTokens"] = int(total_tokens)
    return rec


# ---------------------------------------------------------------------------
# Dataset Sync Handlers
# ---------------------------------------------------------------------------


def sync_wildclaw_dsh(max_traces: int | None) -> tuple[list[dict[str, Any]], int, dict[str, int]]:
    repo = "Valen-Team/Roller-WildClawBench-Trajectories"
    files = [
        "data/deepseek-deepseek-v4.1-flash-1017.jsonl",
        "data/deepseek-glm-5.3-flash.jsonl",
        "data/deepseek-kimi-k3.1-pro.jsonl",
        "data/deepseek-kimi-k3.jsonl",
    ]
    cat_map = {
        "02_Code_Intelligence": "coding-terminal",
        "01_Productivity_Flow": "workplace-office",
        "05_Creative_Synthesis": "writing-content",
        "03_Social_Interaction": "social-safety",
        "06_Safety_Alignment": "social-safety",
    }
    traces: list[dict[str, Any]] = []
    total_upstream = 0
    skips: dict[str, int] = collections.Counter()

    for rel in files:
        raw = http_get_bytes(f"https://huggingface.co/datasets/{repo}/resolve/main/{rel}").decode("utf-8", "replace")
        for line in raw.split("\n"):
            if not line.strip():
                continue
            total_upstream += 1
            obj = json.loads(line)
            raw_msgs = obj.get("messages")
            if not raw_msgs:
                skips[f"empty_{obj.get('status', 'unknown')}"] += 1
                continue
            msgs = json.loads(raw_msgs) if isinstance(raw_msgs, str) else raw_msgs
            prompt, steps = extract_steps_from_messages(msgs)
            if not steps:
                skips["no_assistant_steps"] += 1
                continue
            cat = cat_map.get(str(obj.get("category") or ""), "coding-terminal")
            task_id = str(obj.get("task_id") or f"wc-{total_upstream}")
            run_tag = str(obj.get("run") or rel.split("/")[-1].replace(".jsonl", ""))
            model = str(obj.get("model") or "")
            tr = build_native_trace(
                trace_id=f"wildclaw:{run_tag}:{task_id}:{obj.get('run_index', 0)}",
                task_id=task_id,
                dataset_id="wildclaw-dsh",
                category=cat,
                license_str="MIT",
                title=f"WildClaw [{obj.get('category', cat)}] {task_id}",
                source_url=f"https://huggingface.co/datasets/{repo}",
                initial_prompt=prompt,
                steps=steps,
                source_model=model or None,
                total_tokens=obj.get("total_tokens"),
            )
            if tr:
                traces.append(tr)
            if max_traces and len(traces) >= max_traces:
                return traces, total_upstream, dict(skips)
    return traces, total_upstream, dict(skips)


def sync_tb21_dsh(max_traces: int | None) -> tuple[list[dict[str, Any]], int, dict[str, int]]:
    repos = [
        ("tb21-dsv41", "openguardrails/tb21-dsv41-flash-dsh"),
        ("tb21-dsv4", "openguardrails/tb21-dsv4-flash-0731-dsh"),
    ]
    jobs: list[tuple[str, str, str]] = []
    for tag, repo in repos:
        meta = http_get_json(f"https://huggingface.co/api/datasets/{repo}")
        for s in meta.get("siblings") or []:
            rf = s.get("rfilename", "")
            if rf.endswith("dsh-session.jsonl"):
                jobs.append((tag, repo, rf))

    total_upstream = len(jobs)
    if max_traces:
        jobs = jobs[:max_traces]

    skips: dict[str, int] = collections.Counter()
    traces: list[dict[str, Any]] = []

    def fetch_one(item: tuple[str, str, str]) -> dict[str, Any] | None:
        tag, repo, rf = item
        raw = http_get_bytes(f"https://huggingface.co/datasets/{repo}/resolve/main/{rf}", timeout=45).decode("utf-8", "replace")
        evs = [json.loads(l) for l in raw.split("\n") if l.strip()]
        prompt, steps, model = extract_steps_from_dsh_events(evs)
        if not steps:
            return None
        parts = rf.split("/")
        task_id = parts[-3] if len(parts) >= 3 else rf
        variant = parts[-4] if len(parts) >= 4 else "main"
        return build_native_trace(
            trace_id=f"{tag}:{variant}:{task_id}",
            task_id=f"tb21:{task_id}",
            dataset_id="tb21-dsh",
            category="coding-terminal",
            license_str="MIT",
            title=f"Terminal-Bench 2.1 ({variant}): {task_id}",
            source_url=f"https://huggingface.co/datasets/{repo}",
            initial_prompt=prompt,
            steps=steps,
            source_model=model,
        )

    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
        for res in pool.map(fetch_one, jobs):
            if res:
                traces.append(res)
            else:
                skips["no_assistant_steps"] += 1

    return traces, total_upstream, dict(skips)


def sync_widesearch_swarm_dsh(max_traces: int | None) -> tuple[list[dict[str, Any]], int, dict[str, int]]:
    repo = "StevenKaseiyo/widesearch-dsh-swarm-trajectories"
    url = f"https://huggingface.co/datasets/{repo}/resolve/main/widesearch-10task-trajectories.zip"
    raw_zip = http_get_bytes(url, timeout=120)
    traces: list[dict[str, Any]] = []
    skips: dict[str, int] = collections.Counter()

    with zipfile.ZipFile(io.BytesIO(raw_zip)) as zf:
        jls = sorted(n for n in zf.namelist() if n.endswith(".jsonl") and not n.startswith("responses/"))
        total_upstream = len(jls)
        for p in jls:
            if max_traces and len(traces) >= max_traces:
                break
            raw = zf.read(p).decode("utf-8", "replace")
            evs = [json.loads(l) for l in raw.split("\n") if l.strip()]
            prompt, steps, model = extract_steps_from_dsh_events(evs)
            if not steps:
                skips["no_assistant_steps"] += 1
                continue
            parts = p.split("/")
            task_id = parts[1] if len(parts) >= 3 else p
            path_hash = hashlib.sha1(p.encode("utf-8")).hexdigest()[:10]
            tr = build_native_trace(
                trace_id=f"widesearch:{task_id}:{path_hash}",
                task_id=f"widesearch:{task_id}",
                dataset_id="widesearch-swarm-dsh",
                category="search-swarm",
                license_str="MIT",
                title=f"WideSearch Swarm ({task_id} / {path_hash})",
                source_url=f"https://huggingface.co/datasets/{repo}",
                initial_prompt=prompt,
                steps=steps,
                source_model=model or "deepseek-v4.1-flash",
            )
            if tr:
                traces.append(tr)
    return traces, total_upstream, dict(skips)


def sync_finding_right_fit_dsh(max_traces: int | None) -> tuple[list[dict[str, Any]], int, dict[str, int]]:
    repo = "yixuanli97/finding-the-right-fit"
    meta = http_get_json(f"https://huggingface.co/api/datasets/{repo}")
    gz_files = sorted(
        s["rfilename"]
        for s in (meta.get("siblings") or [])
        if "/deepseek-harness/" in s.get("rfilename", "") and s["rfilename"].endswith(".jsonl.gz")
    )
    by_bench: dict[str, list[str]] = collections.defaultdict(list)
    for rf in gz_files:
        by_bench[rf.split("/")[1]].append(rf)
    benches = sorted(by_bench.keys())
    per_bench_cap = max(1, max_traces // max(1, len(benches))) if max_traces else None

    traces: list[dict[str, Any]] = []
    total_upstream = 0
    skips: dict[str, int] = collections.Counter()

    for bench in benches:
        cat = "tool-orchestration" if bench == "tua-bench" else "coding-terminal"
        bench_count = 0
        for rf in by_bench[bench]:
            if per_bench_cap and bench_count >= per_bench_cap:
                break
            raw = gzip.decompress(
                http_get_bytes(f"https://huggingface.co/datasets/{repo}/resolve/main/{rf}", timeout=90)
            ).decode("utf-8", "replace")
            for line in raw.split("\n"):
                if not line.strip():
                    continue
                total_upstream += 1
                obj = json.loads(line)
                msgs = obj.get("messages") or obj.get("conversation") or []
                if isinstance(msgs, str):
                    msgs = json.loads(msgs)
                prompt, steps = extract_steps_from_messages(msgs)
                if not steps:
                    skips["no_assistant_steps"] += 1
                    continue
                task_id = str(obj.get("task_id") or f"fit-{total_upstream}")
                model = str(obj.get("model") or rf.split("/")[-1].replace(".jsonl.gz", ""))
                tr = build_native_trace(
                    trace_id=f"fit:{bench}:{model}:{task_id}",
                    task_id=f"{bench}:{task_id}",
                    dataset_id="finding-the-right-fit-dsh",
                    category=cat,
                    license_str="CC-BY-NC-4.0",
                    title=f"FindingRightFit [{bench}] {task_id}",
                    source_url=f"https://huggingface.co/datasets/{repo}",
                    initial_prompt=prompt,
                    steps=steps,
                    source_model=model,
                    total_tokens=(obj.get("input_tokens") or 0) + (obj.get("output_tokens") or 0) or None,
                )
                if tr:
                    traces.append(tr)
                    bench_count += 1
                if per_bench_cap and bench_count >= per_bench_cap:
                    break
                if max_traces and len(traces) >= max_traces:
                    return traces, total_upstream, dict(skips)
    return traces, total_upstream, dict(skips)


MEMMATE_DATASET_ZIPS: dict[str, list[tuple[str, str, str]]] = {
    # (zip_name, target_filename, category)
    "memmate-writing": [("writingbench.zip", "trajectory.json", "writing-content")],
    "memmate-workplace": [
        ("workbuddybench.zip", "trajectory.json", "workplace-office"),
        ("jobbench.zip", "trajectory.json", "workplace-office"),
    ],
    "memmate-coding": [
        ("deepswe.zip", "trajectory.json", "coding-terminal"),
        ("ale1.1.zip", "trajectory.json", "coding-terminal"),
        ("terminal-bench-4.zip", "trajectory.json", "coding-terminal"),
    ],
    "memmate-tools": [("toolathon.zip", "trajectory.json", "tool-orchestration")],
    "memmate-finance": [("officeqa-pro-v2.zip", "trajectory.jsonl", "finance-docs")],
}


def sync_memmate_group(dataset_id: str, max_traces: int | None) -> tuple[list[dict[str, Any]], int, dict[str, int]]:
    repo = "MemTensor/MemMate-Auto-Harness-Dataset"
    specs = MEMMATE_DATASET_ZIPS[dataset_id]
    traces: list[dict[str, Any]] = []
    total_upstream = 0
    skips: dict[str, int] = collections.Counter()

    # Distribute cap evenly across sub-zips when max_traces is specified
    per_zip_cap = max(1, max_traces // len(specs)) if max_traces else None

    for zname, target_fn, category in specs:
        url = f"https://huggingface.co/datasets/{repo}/resolve/main/data/{zname}"
        bench = zname.replace(".zip", "")
        with zipfile.ZipFile(RemoteZipReader(url)) as zf:
            dsh_paths = sorted(n for n in zf.namelist() if "/dsh/" in n and n.endswith("/" + target_fn))
            total_upstream += len(dsh_paths)
            selected = dsh_paths[:per_zip_cap] if per_zip_cap else dsh_paths
            for p in selected:
                if max_traces and len(traces) >= max_traces:
                    return traces, total_upstream, dict(skips)
                try:
                    raw = zf.read(p).decode("utf-8", "replace").strip()
                    if not raw:
                        skips["empty_file"] += 1
                        continue
                    try:
                        obj = json.loads(raw)
                    except json.JSONDecodeError:
                        obj = json.loads(raw.split("\n")[0])
                    if not isinstance(obj, dict):
                        skips["non_dict"] += 1
                        continue
                    if isinstance(obj.get("messages"), list):
                        seq = obj["messages"]
                    elif isinstance(obj.get("output"), dict) and isinstance(obj["output"].get("turns"), list):
                        seq = obj["output"]["turns"]
                    elif isinstance(obj.get("conversation_log"), list):
                        seq = obj["conversation_log"]
                    else:
                        seq = []
                    prompt, steps = extract_steps_from_messages(seq)
                    if not steps:
                        skips["no_assistant_steps"] += 1
                        continue
                    parts = p.split("/")
                    # Layout: <bench>/dsh/<model>/<round>/<task_id>/trajectory.json*
                    model = parts[2] if len(parts) >= 5 else "deepseek-v4-flash"
                    rnd = parts[3] if len(parts) >= 5 else "round-1"
                    task_id = parts[4] if len(parts) >= 5 else p
                    tr = build_native_trace(
                        trace_id=f"memmate:{bench}:{model}:{rnd}:{task_id}",
                        task_id=f"{bench}:{task_id}",
                        dataset_id=dataset_id,
                        category=category,
                        license_str="Research-Open",
                        title=f"MemMate [{bench}] {task_id}",
                        source_url=f"https://huggingface.co/datasets/{repo}",
                        initial_prompt=prompt,
                        steps=steps,
                        source_model=model,
                    )
                    if tr:
                        traces.append(tr)
                except Exception:  # noqa: BLE001
                    skips["parse_error"] += 1
    return traces, total_upstream, dict(skips)


def _trace_richness(tr: dict[str, Any]) -> tuple[int, int]:
    steps = tr.get("steps") or []
    tool_count = sum(len(s.get("toolCalls") or []) for s in steps)
    return (len(steps), tool_count)


def deduplicate_by_task(traces: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Keep the richest trace (most steps, then most tools) per unique taskId."""
    best: dict[str, dict[str, Any]] = {}
    for tr in traces:
        tid = tr["taskId"]
        cur = best.get(tid)
        if cur is None or _trace_richness(tr) > _trace_richness(cur):
            best[tid] = tr
    return list(best.values())


def write_dataset_catalog(
    catalog_dir: pathlib.Path,
    dataset_id: str,
    traces: list[dict[str, Any]],
    total_upstream: int,
    skip_reasons: dict[str, int],
) -> dict[str, Any]:
    seen_ids: set[str] = set()
    for tr in traces:
        tid = str(tr.get("id") or "")
        if not tid or tid in seen_ids:
            raise ValueError(f"Duplicate or empty trace id detected in {dataset_id}: {tid!r}")
        seen_ids.add(tid)

    catalog_dir.mkdir(parents=True, exist_ok=True)
    rel_file = f"{dataset_id}.jsonl.gz"
    out_path = catalog_dir / rel_file
    fd, tmp_name = tempfile.mkstemp(dir=str(catalog_dir), prefix=f".{rel_file}.", suffix=".tmp")
    os.close(fd)
    tmp_path = pathlib.Path(tmp_name)
    try:
        with gzip.open(tmp_path, "wt", encoding="utf-8", compresslevel=6) as gz:
            for tr in traces:
                gz.write(json.dumps(tr, ensure_ascii=False) + "\n")
        os.replace(tmp_path, out_path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise

    depth_counts = {"short": 0, "medium": 0, "long": 0}
    cat_counts: dict[str, int] = collections.Counter()
    tool_counts: dict[str, int] = collections.Counter()
    uniq_tasks: set[str] = set()
    for tr in traces:
        depth_counts[tr["depthTier"]] += 1
        cat_counts[tr["category"]] += 1
        uniq_tasks.add(tr["taskId"])
        for s in tr["steps"]:
            for tc in s.get("toolCalls", []):
                tool_counts[tc["name"]] += 1

    return {
        "datasetId": dataset_id,
        "totalUpstream": total_upstream,
        "ingestedCount": len(traces),
        "skippedCount": sum(skip_reasons.values()),
        "skipReasons": skip_reasons,
        "uniqueTasks": len(uniq_tasks),
        "depthCounts": depth_counts,
        "categoryCounts": dict(cat_counts),
        "topTools": dict(tool_counts.most_common(15)),
        "dataFile": rel_file,
        "syncedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Sync verified Native DSH traces into data/catalog/")
    parser.add_argument("--tier", choices=["mit", "full"], default="mit", help="Dataset tier to sync (default: mit)")
    parser.add_argument("--datasets", default="", help="Comma-separated dataset IDs (overrides --tier)")
    parser.add_argument("--catalog-dir", default="data/catalog", help="Output catalog directory")
    parser.add_argument("--max-per-dataset", type=int, default=0, help="Optional cap per dataset (0 = unlimited)")
    parser.add_argument("--dedup-tasks", action="store_true", help="Keep 1 richest trace per unique taskId")
    args = parser.parse_args()

    if args.datasets.strip():
        selected = [d.strip() for d in args.datasets.split(",") if d.strip()]
        if "all" in selected:
            selected = list(ALL_SYNC_DATASETS)
        elif "mit" in selected:
            selected = list(MIT_DATASETS)
        invalid = [d for d in selected if d not in ALL_SYNC_DATASETS]
        if invalid:
            raise SystemExit(f"Unknown dataset ID(s): {', '.join(invalid)}. Valid: {', '.join(ALL_SYNC_DATASETS)}")
    else:
        selected = list(MIT_DATASETS) if args.tier == "mit" else list(ALL_SYNC_DATASETS)

    catalog_dir = pathlib.Path(args.catalog_dir).resolve()
    catalog_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = catalog_dir / "manifest.json"
    if manifest_path.exists():
        try:
            manifest = json.loads(manifest_path.read_text("utf-8"))
            if manifest.get("schemaVersion") != 2:
                manifest = {"schemaVersion": 2, "datasets": {}}
        except Exception:
            manifest = {"schemaVersion": 2, "datasets": {}}
    else:
        manifest = {"schemaVersion": 2, "datasets": {}}

    max_cap = args.max_per_dataset if args.max_per_dataset > 0 else None

    for ds_id in selected:
        print(f"[sync] syncing {ds_id} (cap={max_cap or 'all'}, dedup={args.dedup_tasks})...", flush=True)
        try:
            if ds_id == "wildclaw-dsh":
                traces, total_up, skips = sync_wildclaw_dsh(max_cap)
            elif ds_id == "tb21-dsh":
                traces, total_up, skips = sync_tb21_dsh(max_cap)
            elif ds_id == "widesearch-swarm-dsh":
                traces, total_up, skips = sync_widesearch_swarm_dsh(max_cap)
            elif ds_id == "finding-the-right-fit-dsh":
                traces, total_up, skips = sync_finding_right_fit_dsh(max_cap)
            elif ds_id in MEMMATE_DATASET_ZIPS:
                traces, total_up, skips = sync_memmate_group(ds_id, max_cap)
            else:
                raise ValueError(f"Unsupported dataset {ds_id}")

            if args.dedup_tasks:
                before = len(traces)
                traces = deduplicate_by_task(traces)
                if before > len(traces):
                    skips["dedup_task"] = skips.get("dedup_task", 0) + (before - len(traces))

            summary = write_dataset_catalog(catalog_dir, ds_id, traces, total_up, skips)
            manifest["datasets"][ds_id] = summary
            print(
                f"[sync] OK {ds_id}: {summary['ingestedCount']} traces ({summary['uniqueTasks']} tasks) "
                f"depths={summary['depthCounts']} cats={summary['categoryCounts']} skips={summary['skipReasons']}",
                flush=True,
            )
        except Exception as err:  # noqa: BLE001
            print(f"[sync] ERROR {ds_id}: {err}", file=sys.stderr, flush=True)
            manifest["datasets"][ds_id] = {
                "datasetId": ds_id,
                "totalUpstream": 0,
                "ingestedCount": 0,
                "skippedCount": 0,
                "skipReasons": {},
                "uniqueTasks": 0,
                "depthCounts": {"short": 0, "medium": 0, "long": 0},
                "categoryCounts": {},
                "topTools": {},
                "dataFile": f"{ds_id}.jsonl.gz",
                "syncedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                "error": str(err),
            }

    manifest["generatedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    fd, tmp_m_name = tempfile.mkstemp(dir=str(catalog_dir), prefix=".manifest.json.", suffix=".tmp")
    os.close(fd)
    tmp_manifest = pathlib.Path(tmp_m_name)
    try:
        tmp_manifest.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        os.replace(tmp_manifest, manifest_path)
    except Exception:
        tmp_manifest.unlink(missing_ok=True)
        raise
    print(f"[sync] Wrote manifest: {manifest_path}", flush=True)


if __name__ == "__main__":
    main()

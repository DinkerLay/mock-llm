#!/usr/bin/env python3
"""
Selectable Public Dataset Sync & Real Sandbox Execution Probe for `@dinkerlay/mock-llm`.

Downloads any user-selected subset of 18 authoritative open-source Coding & Non-Coding
datasets, compiles every task into canonical `SyncedTaskRecord` entries, executes REAL
isolated verification probes, and enforces C5 negative-control falsification per suite
(proving a corrupted solution/formula/answer FAILS verification).

Usage:
  python3 scripts/sync_datasets.py --list
  python3 scripts/sync_datasets.py --datasets=convfinqa,hotpotqa,aa-lcr,design2code,humaneval-plus
  python3 scripts/sync_datasets.py --profile=non-coding
  python3 scripts/sync_datasets.py --profile=balanced --limit-per-dataset=300
  python3 scripts/sync_datasets.py --datasets=swe-bench-verified --swe-repos-dir=/opt/swe-repos
"""

from __future__ import annotations

import argparse
import base64
import concurrent.futures
import csv
import gzip
import io
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import textwrap
import urllib.parse
import urllib.request
import zipfile
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_OUT_DIR = ROOT_DIR / "data" / "catalog"
DEFAULT_CACHE_DIR = ROOT_DIR / "data" / "cache"
SYS_PY = sys.executable

DATASET_CATALOG: dict[str, dict[str, Any]] = {
    "swe-bench-verified": {"category": "swe-repo", "domain": "coding", "license": "MIT", "default_limit": 412},
    "terminal-bench-4.1": {"category": "terminal", "domain": "coding", "license": "Apache-2.0", "default_limit": 66},
    "terminal-bench-2.1": {"category": "terminal", "domain": "coding", "license": "Apache-2.0", "default_limit": 89},
    "terminal-bench-science": {"category": "terminal", "domain": "coding", "license": "Apache-2.0", "default_limit": 70},
    "terminal-bench-3.0": {"category": "terminal", "domain": "coding", "license": "Apache-2.0", "default_limit": 74},
    "terminal-bench-pro": {"category": "terminal", "domain": "coding", "license": "Apache-2.0", "default_limit": 200},
    "scicode": {"category": "data-science", "domain": "coding", "license": "MIT", "default_limit": 80},
    "bigcodebench": {"category": "data-science", "domain": "coding", "license": "Apache-2.0", "default_limit": 1140},
    "ds-1000": {"category": "data-science", "domain": "coding", "license": "CC-BY-SA-4.0", "default_limit": 887},
    "design2code": {"category": "frontend", "domain": "coding", "license": "MIT", "default_limit": 484},
    "humaneval-plus": {"category": "coding", "domain": "coding", "license": "Apache-2.0", "default_limit": 164},
    "mbpp-plus": {"category": "coding", "domain": "coding", "license": "Apache-2.0", "default_limit": 378},
    "aider-polyglot": {"category": "coding", "domain": "coding", "license": "Apache-2.0", "default_limit": 225},
    "convfinqa": {"category": "finance", "domain": "non-coding", "license": "MIT", "default_limit": 421},
    "docfinqa": {"category": "finance", "domain": "non-coding", "license": "MIT", "default_limit": 120},
    "deepresearch-9k": {"category": "search-synthesis", "domain": "non-coding", "license": "Apache-2.0", "default_limit": 300},
    "hotpotqa": {"category": "search-synthesis", "domain": "non-coding", "license": "CC-BY-SA-4.0", "default_limit": 400},
    "aa-lcr": {"category": "long-context", "domain": "non-coding", "license": "Apache-2.0", "default_limit": 100},
}

DANGEROUS_TERMINAL_RE = re.compile(
    r"\b(apt-get|apt\s+install|yum|apk|systemctl|service\s+|docker|qemu|sudo|chown|mount|chroot|"
    r"useradd|adduser|iptables|ufw|crontab|postgres|mysqld|mongod|nginx|apache2|sshd|"
    r"pip\s+install|uv\s+pip|conda|cargo\s+install|npm\s+install|curl\s+http|wget\s+http)\b",
    re.I,
)

# Zero-dependency Node ESM Jest-compatible test runner for Aider Polyglot JavaScript exercises
JS_TEST_RUNNER_SRC = r"""import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

let passed = 0, failed = 0;
const failures = [];
const suiteStack = [];
const beforeEachStack = [[]];
const afterEachStack = [[]];

globalThis.beforeEach = (fn) => { beforeEachStack[beforeEachStack.length - 1].push(fn); };
globalThis.afterEach = (fn) => { afterEachStack[afterEachStack.length - 1].push(fn); };
globalThis.beforeAll = (fn) => { fn(); };
globalThis.afterAll = () => {};
globalThis.describe = (name, fn) => {
  suiteStack.push(name); beforeEachStack.push([]); afterEachStack.push([]);
  try { fn(); } finally { suiteStack.pop(); beforeEachStack.pop(); afterEachStack.pop(); }
};
globalThis.xdescribe = globalThis.describe;
globalThis.test = (name, fn) => {
  try {
    for (const hooks of beforeEachStack) for (const h of hooks) h();
    fn();
    for (const hooks of afterEachStack) for (const h of hooks) h();
    passed++;
  } catch (e) {
    failed++;
    failures.push(`${[...suiteStack, name].join(' > ')}: ${e?.message ?? e}`);
  }
};
globalThis.xtest = globalThis.test;
globalThis.it = globalThis.test;
globalThis.xit = globalThis.test;

function makeMatchers(actual, neg = false) {
  const check = (cond, msg) => { if (neg ? cond : !cond) throw new Error(msg); };
  const m = {
    get not() { return makeMatchers(actual, !neg); },
    toBe(exp) { check(Object.is(actual, exp), `expected ${JSON.stringify(actual)} toBe ${JSON.stringify(exp)}`); },
    toEqual(exp) {
      let ok = false; try { assert.deepStrictEqual(actual, exp); ok = true; } catch {}
      check(ok, `expected ${JSON.stringify(actual)} toEqual ${JSON.stringify(exp)}`);
    },
    toStrictEqual(exp) { return m.toEqual(exp); },
    toBeTruthy() { check(Boolean(actual), 'expected truthy'); },
    toBeFalsy() { check(!actual, 'expected falsy'); },
    toBeNull() { check(actual === null, 'expected null'); },
    toBeUndefined() { check(actual === undefined, 'expected undefined'); },
    toBeDefined() { check(actual !== undefined, 'expected defined'); },
    toBeCloseTo(exp, prec = 2) { check(Math.abs(actual - exp) < Math.pow(10, -prec) / 2, `expected closeTo ${exp}`); },
    toBeGreaterThan(exp) { check(actual > exp, `expected > ${exp}`); },
    toBeGreaterThanOrEqual(exp) { check(actual >= exp, `expected >= ${exp}`); },
    toBeLessThan(exp) { check(actual < exp, `expected < ${exp}`); },
    toBeLessThanOrEqual(exp) { check(actual <= exp, `expected <= ${exp}`); },
    toContain(exp) { check(actual && typeof actual.includes === 'function' && actual.includes(exp), `expected to contain ${exp}`); },
    toHaveLength(len) { check(actual && actual.length === len, `expected length ${len}`); },
    toMatch(re) { check(re instanceof RegExp ? re.test(String(actual)) : String(actual).includes(String(re)), `expected match ${re}`); },
    toThrow(exp) {
      let threw = false, err = null;
      try { actual(); } catch (e) { threw = true; err = e; }
      if (neg) { check(threw, 'expected not to throw'); return; }
      if (!threw) throw new Error('expected function to throw');
      if (exp instanceof RegExp && !exp.test(String(err?.message ?? err))) throw new Error(`error mismatch`);
      if (typeof exp === 'string' && !String(err?.message ?? err).includes(exp)) throw new Error(`error mismatch`);
    },
  };
  return m;
}
globalThis.expect = (actual) => makeMatchers(actual, false);

const specFiles = fs.readdirSync(process.cwd()).filter((f) => f.endsWith('.spec.js'));
for (const sf of specFiles) {
  await import('file://' + path.resolve(sf));
}
if (failed > 0 || passed === 0) {
  console.error(`FAIL passed=${passed} failed=${failed}\n${failures.slice(0, 5).join('\n')}`);
  process.exit(1);
}
console.log(`PASS ${passed} tests`);
"""


def run_pg(cmd: list[str], *, cwd: str, timeout: float, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    proc = subprocess.Popen(
        cmd,
        cwd=cwd,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    try:
        out, err = proc.communicate(timeout=timeout)
        return subprocess.CompletedProcess(cmd, proc.returncode, out, err)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            proc.communicate(timeout=2)
        except Exception:
            pass
        raise


def http_get_bytes(
    url: str,
    *,
    timeout: float = 30.0,
    headers: dict[str, str] | None = None,
    max_bytes: int | None = None,
) -> bytes:
    h = {"User-Agent": "dinkerlay-mock-llm-sync/0.1"}
    if headers:
        h.update(headers)
    req = urllib.request.Request(url, headers=h)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        if max_bytes is not None:
            return resp.read(max_bytes)
        return resp.read()


def http_get_json(url: str, *, timeout: float = 30.0) -> Any:
    return json.loads(http_get_bytes(url, timeout=timeout).decode("utf8"))


def download_cached(url: str, dest: Path, *, timeout: float = 60.0) -> Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists() and dest.stat().st_size > 0:
        return dest
    tmp = dest.with_suffix(dest.suffix + ".part")
    data = http_get_bytes(url, timeout=timeout)
    tmp.write_bytes(data)
    tmp.replace(dest)
    return dest


def fetch_hf_rows(dataset: str, config: str, split: str, *, limit: int, cache_dir: Path) -> list[dict[str, Any]]:
    slug = re.sub(r"[^a-zA-Z0-9._-]+", "_", f"{dataset}__{config}__{split}__{limit}")
    cache_file = cache_dir / f"hf_{slug}.json.gz"
    if cache_file.exists():
        with gzip.open(cache_file, "rt", encoding="utf8") as f:
            return json.load(f)

    rows: list[dict[str, Any]] = []
    offset = 0
    batch = 100
    while len(rows) < limit:
        length = min(batch, limit - len(rows))
        q = urllib.parse.urlencode({"dataset": dataset, "config": config, "split": split, "offset": offset, "length": length})
        url = f"https://datasets-server.huggingface.co/rows?{q}"
        data = http_get_json(url, timeout=30.0)
        got = data.get("rows") or []
        if not got:
            break
        for item in got:
            rows.append(item["row"])
        offset += len(got)
        total = data.get("num_rows_total")
        if total is not None and offset >= int(total):
            break
    cache_file.parent.mkdir(parents=True, exist_ok=True)
    with gzip.open(cache_file, "wt", encoding="utf8") as f:
        json.dump(rows, f)
    return rows


def clean_sandbox_env() -> dict[str, str]:
    env = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": "/tmp",
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "MPLBACKEND": "Agg",
        "MPLCONFIGDIR": "/tmp/mplconfig",
        "PYTHONDONTWRITEBYTECODE": "1",
        "OPENBLAS_NUM_THREADS": "1",
        "OMP_NUM_THREADS": "1",
        "MKL_NUM_THREADS": "1",
    }
    return env


def safe_join_under(root: Path, rel: str) -> Path:
    if "\x00" in rel:
        raise ValueError(f"Unsafe NUL byte in relative path: {rel!r}")
    base = root.resolve()
    target = (base / rel.lstrip("/")).resolve()
    if not target.is_relative_to(base) or target == base:
        raise ValueError(f"Path traversal rejected: {rel!r} escapes {base}")
    return target


def probe_script_rc(
    setup_files: dict[str, str],
    sol_path: str,
    sol_code: str,
    verify_cmd: str,
    timeout: float = 12.0,
) -> tuple[int, str]:
    with tempfile.TemporaryDirectory(prefix="mllm-probe-") as td:
        root = Path(td)
        for rel, content in setup_files.items():
            p = safe_join_under(root, rel)
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(content, encoding="utf8")
        if sol_path:
            sp = safe_join_under(root, sol_path)
            sp.parent.mkdir(parents=True, exist_ok=True)
            sp.write_text(sol_code, encoding="utf8")
        try:
            res = run_pg(["bash", "-lc", verify_cmd], cwd=td, timeout=timeout, env=clean_sandbox_env())
            if res.returncode == 0:
                return 0, "ok"
            tail = ((res.stderr or "") + "\n" + (res.stdout or "")).strip().splitlines()
            reason = tail[-1][:120] if tail else f"rc={res.returncode}"
            return res.returncode, f"rc-{res.returncode}:{reason}"
        except subprocess.TimeoutExpired:
            return 124, f"timeout-{int(timeout)}s"


def probe_python_script(setup_files: dict[str, str], sol_path: str, sol_code: str, verify_cmd: str, timeout: float = 12.0) -> tuple[bool, str]:
    rc, reason = probe_script_rc(setup_files, sol_path, sol_code, verify_cmd, timeout=timeout)
    return (rc == 0), reason


# =============================================================================
# 1. ConvFinQA (Native Multi-Turn SEC 10-K Finance)
# =============================================================================

FINQA_CONSTS = {
    "const_100": 100.0,
    "const_1000": 1000.0,
    "const_10000": 10000.0,
    "const_100000": 100000.0,
    "const_1000000": 1000000.0,
    "const_10": 10.0,
    "const_1": 1.0,
    "const_2": 2.0,
    "const_3": 3.0,
    "const_4": 4.0,
    "const_5": 5.0,
    "const_6": 6.0,
    "const_7": 7.0,
    "const_8": 8.0,
    "const_9": 9.0,
    "const_12": 12.0,
    "const_m1": -1.0,
}


def parse_finqa_num(tok: str) -> float | None:
    s = tok.strip()
    if s in FINQA_CONSTS:
        return FINQA_CONSTS[s]
    is_pct = s.endswith("%")
    s = s.rstrip("%").replace("$", "").replace(",", "").strip()
    try:
        v = float(s)
        return v / 100.0 if is_pct else v
    except ValueError:
        return None


def eval_finqa_program(program: str) -> tuple[float | None, str]:
    """Translate official FinQA DSL (`subtract(206588, 181001), divide(#0, 181001)`) into exact Python check."""
    ops = re.findall(r"([a-z_]+)\(([^()]*)\)", program)
    if not ops:
        v = parse_finqa_num(program)
        if v is None:
            return None, ""
        return v, f"val = {v!r}"

    vals: list[float] = []
    py_lines = ["steps = []"]
    for op, arg_str in ops:
        args = [a.strip() for a in arg_str.split(",") if a.strip()]
        if len(args) != 2:
            return None, ""
        resolved: list[tuple[float, str]] = []
        for a in args:
            if a.startswith("#"):
                idx = int(a[1:])
                if idx < 0 or idx >= len(vals):
                    return None, ""
                resolved.append((vals[idx], f"steps[{idx}]"))
            else:
                num = parse_finqa_num(a)
                if num is None:
                    return None, ""
                resolved.append((num, repr(num)))
        (a_val, a_expr), (b_val, b_expr) = resolved
        if op == "add":
            res = a_val + b_val
            py_lines.append(f"steps.append(({a_expr}) + ({b_expr}))")
        elif op == "subtract":
            res = a_val - b_val
            py_lines.append(f"steps.append(({a_expr}) - ({b_expr}))")
        elif op == "multiply":
            res = a_val * b_val
            py_lines.append(f"steps.append(({a_expr}) * ({b_expr}))")
        elif op == "divide":
            if abs(b_val) < 1e-12:
                return None, ""
            res = a_val / b_val
            py_lines.append(f"steps.append(({a_expr}) / ({b_expr}))")
        elif op == "exp":
            if abs(b_val) > 20:
                return None, ""
            res = a_val ** b_val
            py_lines.append(f"steps.append(({a_expr}) ** ({b_expr}))")
        else:
            return None, ""
        vals.append(res)
    py_lines.append("val = steps[-1]")
    return vals[-1], "\n".join(py_lines)


def render_convfinqa_markdown(doc: dict[str, Any]) -> str:
    pre = doc.get("pre_text") or ""
    if isinstance(pre, list):
        pre = "\n".join(str(x) for x in pre)
    post = doc.get("post_text") or ""
    if isinstance(post, list):
        post = "\n".join(str(x) for x in post)
    tbl = doc.get("table")
    table_lines = []
    if isinstance(tbl, dict) and tbl:
        cols = list(tbl.keys())
        row_keys = []
        for c in cols:
            if isinstance(tbl[c], dict):
                for rk in tbl[c].keys():
                    if rk not in row_keys:
                        row_keys.append(rk)
        table_lines.append("| Metric | " + " | ".join(str(c) for c in cols) + " |")
        table_lines.append("| :--- | " + " | ".join("---:" for _ in cols) + " |")
        for rk in row_keys:
            cells = [str(tbl[c].get(rk, "")) if isinstance(tbl[c], dict) else "" for c in cols]
            table_lines.append(f"| {rk} | " + " | ".join(cells) + " |")
    elif isinstance(tbl, list) and tbl:
        for idx, row in enumerate(tbl):
            if isinstance(row, list):
                table_lines.append("| " + " | ".join(str(x) for x in row) + " |")
                if idx == 0:
                    table_lines.append("| " + " | ".join("---" for _ in row) + " |")
    return f"# SEC 10-K Financial Filing Excerpt\n\n{pre}\n\n## Financial Table\n\n" + "\n".join(table_lines) + f"\n\n{post}\n"


def sync_convfinqa(limit: int, cache_dir: Path, workers: int = 6) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    raw_path = download_cached(
        "https://huggingface.co/datasets/sharick008/convfinqa/resolve/main/convfinqa_dataset.json",
        cache_dir / "convfinqa_dataset.json",
    )
    data = json.loads(raw_path.read_text(encoding="utf8"))
    pool = (data.get("dev") or []) + (data.get("train") or [])
    pool = pool[:limit]

    tasks: list[dict[str, Any]] = []
    skips: Counter[str] = Counter()

    for rec in pool:
        rid = str(rec.get("id") or "")
        doc = rec.get("doc") or {}
        dlg = rec.get("dialogue") or {}
        qs = dlg.get("conv_questions") or []
        progs = dlg.get("turn_program") or []
        exec_ans = dlg.get("executed_answers") or []
        if not qs or len(qs) < 2 or len(qs) != len(progs) or len(qs) != len(exec_ans):
            skips["single-turn-or-mismatch"] += 1
            continue

        turns_out = []
        valid = True
        for q, prog, ans in zip(qs[:4], progs[:4], exec_ans[:4]):
            try:
                expected_float = float(ans)
            except (TypeError, ValueError):
                valid = False
                break
            val, py_code = eval_finqa_program(str(prog))
            if val is None or not py_code:
                valid = False
                break
            tol = max(1e-2, abs(expected_float) * 1e-2)
            if abs(val - expected_float) > tol:
                # Check percentage scale match (e.g. 0.141 vs 14.1%)
                if abs(val * 100.0 - expected_float) <= max(1e-2, abs(expected_float) * 1e-2):
                    py_code += "\nval = val * 100.0"
                    val = val * 100.0
                elif abs(val / 100.0 - expected_float) <= max(1e-4, abs(expected_float) * 1e-2):
                    py_code += "\nval = val / 100.0"
                    val = val / 100.0
                else:
                    valid = False
                    break
            py_check = f"{py_code}\nexpected = {expected_float!r}\ntol = max(1e-2, abs(expected) * 1e-2)\nassert abs(val - expected) <= tol, (val, expected)"
            turns_out.append({
                "question": str(q),
                "program": str(prog),
                "expectedAnswer": f"{expected_float:.4g}",
                "pythonCheck": py_check,
            })

        if not valid or len(turns_out) < 2:
            skips["program-eval-mismatch"] += 1
            continue

        tasks.append({
            "id": f"convfinqa:{rid}",
            "officialId": rid,
            "datasetId": "convfinqa",
            "category": "finance",
            "domain": "non-coding",
            "title": f"ConvFinQA {rid} ({len(turns_out)} turns)",
            "language": "markdown",
            "difficulty": f"{len(turns_out)}-turn",
            "sourceUrl": "https://huggingface.co/datasets/sharick008/convfinqa",
            "kind": "finance-multiturn",
            "payload": {
                "documentMarkdown": render_convfinqa_markdown(doc),
                "turns": turns_out,
            },
        })

    # Real sandbox verification on ALL candidate tasks (parallel) + C5 negative control falsification
    def probe_conv(t: dict[str, Any]) -> tuple[dict[str, Any] | None, str]:
        check_src = "\n".join(turn["pythonCheck"] for turn in t["payload"]["turns"])
        ok, reason = probe_python_script({}, "check.py", check_src, f"{SYS_PY} check.py", timeout=6.0)
        return (t, "ok") if ok else (None, f"probe-{reason}")

    verified: list[dict[str, Any]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for t, reason in ex.map(probe_conv, tasks):
            if t is not None:
                verified.append(t)
            else:
                skips[reason] += 1

    c5: dict[str, Any] | None = None
    if verified:
        t0 = verified[0]
        bad_src = t0["payload"]["turns"][0]["pythonCheck"].replace("expected =", "val = val + 9999.0\nexpected =")
        bad_rc, _ = probe_script_rc({}, "check.py", bad_src, f"{SYS_PY} check.py", timeout=6.0)
        c5 = {
            "taskId": t0["id"],
            "corruptedExitCode": bad_rc,
            "falsificationPassed": bad_rc != 0,
            "detail": "Perturbed financial calculation failed numeric assertion in isolated Python subprocess",
        }

    return verified, {
        "datasetId": "convfinqa",
        "totalUpstream": len(pool),
        "verifiedCount": len(verified),
        "skippedCount": sum(skips.values()),
        "skipReasons": dict(skips),
        "upstreamRef": "sharick008/convfinqa@main",
        "c5Falsification": c5,
    }


# =============================================================================
# 2. DocFinQA (Long SEC 10-K Filings via streaming partial JSON read)
# =============================================================================

def sync_docfinqa(limit: int, cache_dir: Path) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    # train.json contains official executable Python `Program` + `Answer` + full ~300KB SEC 10-K filings.
    # Stream only the leading ~48MB chunk via HTTP Range (hard-capped at 50 MiB even if proxy ignores Range).
    chunk_path = cache_dir / f"docfinqa_train_head_{limit}.json"
    if not chunk_path.exists():
        raw_bytes = http_get_bytes(
            "https://huggingface.co/datasets/kensho/DocFinQA/resolve/main/train.json",
            timeout=90.0,
            headers={"Range": "bytes=0-50331648"},
            max_bytes=52_428_800,
        )
        text = raw_bytes.decode("utf8", errors="ignore")
        dec = json.JSONDecoder()
        pos = text.find("{")
        parsed_items: list[dict[str, Any]] = []
        while pos >= 0 and pos < len(text) and len(parsed_items) < limit * 2:
            while pos < len(text) and text[pos] in " \r\n\t,":
                pos += 1
            if pos >= len(text) or text[pos] == "]":
                break
            try:
                obj, end = dec.raw_decode(text, pos)
                if isinstance(obj, dict):
                    parsed_items.append(obj)
                pos = end
            except json.JSONDecodeError:
                break
        chunk_path.parent.mkdir(parents=True, exist_ok=True)
        chunk_path.write_text(json.dumps(parsed_items), encoding="utf8")
    else:
        parsed_items = json.loads(chunk_path.read_text(encoding="utf8"))

    tasks: list[dict[str, Any]] = []
    skips: Counter[str] = Counter()
    c5: dict[str, Any] | None = None
    inspected = 0

    for idx, rec in enumerate(parsed_items):
        if len(tasks) >= limit:
            break
        inspected += 1
        context = str(rec.get("Context") or rec.get("context") or "")
        q = str(rec.get("Question") or rec.get("question") or "").strip()
        prog = textwrap.dedent(str(rec.get("Program") or rec.get("program") or "")).strip()
        ans_raw = str(rec.get("Answer") or rec.get("answer") or "").strip()
        if not context or not q or not prog:
            skips["missing-fields"] += 1
            continue
        ans_num = parse_finqa_num(ans_raw)
        if ans_num is None:
            skips["non-numeric-answer"] += 1
            continue
        # DocFinQA programs are valid Python snippets assigning `answer`!
        py_check = (
            f"{prog}\n"
            f"val = float(answer)\n"
            f"expected = {ans_num!r}\n"
            f"tol = max(1e-2, abs(expected) * 2e-2)\n"
            f"ok_scale = abs(val - expected) <= tol or abs(val * 100.0 - expected) <= tol or abs(val / 100.0 - expected) <= tol\n"
            f"assert ok_scale, (val, expected)"
        )
        ok, reason = probe_python_script({}, "docfin.py", py_check, f"{SYS_PY} docfin.py", timeout=5.0)
        if not ok:
            skips[f"prog-{reason[:40]}"] += 1
            continue
        if c5 is None:
            bad = py_check.replace("val = float(answer)", "val = float(answer) + 123456.0")
            bad_rc, _ = probe_script_rc({}, "docfin.py", bad, f"{SYS_PY} docfin.py", timeout=5.0)
            c5 = {
                "taskId": f"docfinqa:train_{idx}",
                "corruptedExitCode": bad_rc,
                "falsificationPassed": bad_rc != 0,
                "detail": "Perturbed DocFinQA Python program failed assertion in isolated subprocess",
            }
        # Cap filing document size at 28,000 chars so workspaces stay snappy while still genuinely long-form
        doc_excerpt = context[:28000]
        tasks.append({
            "id": f"docfinqa:train_{idx}",
            "officialId": f"train_{idx}",
            "datasetId": "docfinqa",
            "category": "finance",
            "domain": "non-coding",
            "title": f"DocFinQA train_{idx}: {q[:60]}",
            "language": "markdown",
            "difficulty": "long-10k",
            "sourceUrl": "https://huggingface.co/datasets/kensho/DocFinQA",
            "kind": "finance-multiturn",
            "payload": {
                "documentMarkdown": f"# Long SEC 10-K Filing Document (DocFinQA train_{idx})\n\n{doc_excerpt}\n",
                "turns": [
                    {
                        "question": q,
                        "program": prog[:200],
                        "expectedAnswer": ans_raw,
                        "pythonCheck": py_check,
                    },
                    {
                        "question": f"Cross-verify your computed metric ({ans_raw}) against the filing scale and draft a concise analyst takeaway.",
                        "program": "verification-audit",
                        "expectedAnswer": ans_raw,
                        "pythonCheck": py_check,
                    },
                ],
            },
        })

    return tasks, {
        "datasetId": "docfinqa",
        "totalUpstream": inspected,
        "verifiedCount": len(tasks),
        "skippedCount": sum(skips.values()),
        "skipReasons": dict(skips),
        "upstreamRef": "kensho/DocFinQA@main/train.json",
        "c5Falsification": c5,
    }


# =============================================================================
# 3. SciCode (Artificial Analysis Native Multi-Turn Scientific Computing)
# =============================================================================

def sync_scicode(limit: int, cache_dir: Path) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    rows = fetch_hf_rows("SciCode1/SciCode", "default", "validation", limit=limit, cache_dir=cache_dir)
    tasks: list[dict[str, Any]] = []
    skips: Counter[str] = Counter()
    c5: dict[str, Any] | None = None

    for row in rows:
        pid = str(row.get("problem_id") or "")
        pname = str(row.get("problem_name") or pid)
        deps = str(row.get("required_dependencies") or "import numpy as np")
        sub_steps = row.get("sub_steps") or []
        if not sub_steps:
            skips["no-substeps"] += 1
            continue

        # Probe sequential execution step-by-step inside one file to keep all verified steps (cap at 4 turns per problem)
        verified_subs: list[dict[str, Any]] = []
        accum_code = deps.strip() + "\n"
        all_ok = True
        for s_idx, sub in enumerate(sub_steps[:4]):
            gt = str(sub.get("ground_truth_code") or "").strip()
            tcases = sub.get("test_cases") or []
            if not gt or not tcases:
                all_ok = False
                break
            accum_code += "\n\n" + gt + "\n"
            test_py = (
                f"{deps}\n"
                f"from scicode_sol import *\n"
                f"import numpy as np\n"
                f"def cmp(a, b):\n"
                f"    if isinstance(a, tuple) and isinstance(b, tuple):\n"
                f"        return all(cmp(x, y) for x, y in zip(a, b))\n"
                f"    return bool(np.allclose(a, b, rtol=1e-4, atol=1e-5))\n"
            )
            for tc_i, tc in enumerate(tcases[:2]):
                # SciCode test_cases define `target = ...` or assertions; run cleanly
                test_py += f"\n# Test case {tc_i + 1}\n{tc}\n"
            ok, reason = probe_python_script({"scicode_sol.py": accum_code}, "run_t.py", test_py, f"PYTHONPATH=. {SYS_PY} run_t.py", timeout=8.0)
            if not ok:
                # Some SciCode validation tests depend on external h5py/targets files; track exact skip reason
                skips[f"step-{s_idx+1}-{reason[:45]}"] += 1
                all_ok = False
                break
            if c5 is None:
                m_fn = re.search(r"def\s+(\w+)\s*\(", gt)
                if m_fn:
                    fn_name = m_fn.group(1)
                    bad_test = test_py.replace("from scicode_sol import *", f"from scicode_sol import *\n{fn_name} = lambda *a, **kw: None")
                    bad_rc, _ = probe_script_rc({"scicode_sol.py": accum_code}, "run_t.py", bad_test, f"PYTHONPATH=. {SYS_PY} run_t.py", timeout=6.0)
                    c5 = {
                        "taskId": f"scicode:{pid}_{pname}",
                        "corruptedExitCode": bad_rc,
                        "falsificationPassed": bad_rc != 0,
                        "detail": f"Corrupted SciCode function `{fn_name}` failed step unit test in isolated subprocess",
                    }
            verified_subs.append({
                "title": f"{pname} ({sub.get('step_number', s_idx + 1)})",
                "prompt": str(sub.get("step_description_prompt") or "") + "\n\n" + str(sub.get("function_header") or ""),
                "solutionCode": gt,
                "testCode": test_py,
            })

        if all_ok and verified_subs:
            tasks.append({
                "id": f"scicode:{pid}_{pname}",
                "officialId": f"{pid}_{pname}",
                "datasetId": "scicode",
                "category": "data-science",
                "domain": "coding",
                "title": f"SciCode #{pid}: {pname} ({len(verified_subs)} turns)",
                "language": "python",
                "difficulty": "hard",
                "sourceUrl": "https://huggingface.co/datasets/SciCode1/SciCode",
                "kind": "scicode-multiturn",
                "payload": {
                    "preamble": deps,
                    "subproblems": verified_subs,
                },
            })

    return tasks, {
        "datasetId": "scicode",
        "totalUpstream": len(rows),
        "verifiedCount": len(tasks),
        "skippedCount": sum(skips.values()),
        "skipReasons": dict(skips),
        "upstreamRef": "SciCode1/SciCode@validation",
        "c5Falsification": c5,
    }


# =============================================================================
# 4. DS-1000 (Data Science 5-Library Core: NumPy/Pandas/Matplotlib/SciPy/Sklearn)
# =============================================================================

def sync_ds1000(limit: int, cache_dir: Path, workers: int) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    rows = fetch_hf_rows("xlangai/DS-1000", "default", "test", limit=1000, cache_dir=cache_dir)
    allowed_libs = {"Numpy", "Pandas", "Matplotlib", "Scipy", "Sklearn"}
    candidates = [r for r in rows if (r.get("metadata") or {}).get("library") in allowed_libs][:limit]

    def probe_one(row: dict[str, Any]) -> tuple[dict[str, Any] | None, str]:
        meta = row.get("metadata") or {}
        pid = meta.get("problem_id", 0)
        lib = str(meta.get("library") or "Python")
        code_ctx = str(row.get("code_context") or "")
        ref_code = str(row.get("reference_code") or "")
        prompt = str(row.get("prompt") or "")
        if not code_ctx or not ref_code:
            return None, "missing-code"
        runner = (
            "import pathlib\n"
            "sol = pathlib.Path('solution.py').read_text(encoding='utf8')\n"
            "ns = {}\n"
            "exec(pathlib.Path('ds1000_ctx.py').read_text(encoding='utf8'), ns)\n"
            "ns['test_execution'](sol)\n"
            "if 'test_string' in ns:\n"
            "    ns['test_string'](sol)\n"
            "print('DS1000_PASS')\n"
        )
        ok, reason = probe_python_script(
            {"ds1000_ctx.py": code_ctx, "verify_ds1000.py": runner},
            "solution.py",
            ref_code,
            f"{SYS_PY} verify_ds1000.py",
            timeout=10.0,
        )
        if not ok:
            return None, reason
        return {
            "id": f"ds-1000:{lib.lower()}_{pid}",
            "officialId": f"{lib.lower()}_{pid}",
            "datasetId": "ds-1000",
            "category": "data-science",
            "domain": "coding",
            "title": f"DS-1000 ({lib}) #{pid}",
            "language": "python",
            "difficulty": "medium",
            "sourceUrl": "https://huggingface.co/datasets/xlangai/DS-1000",
            "kind": "code-verify",
            "payload": {
                "instruction": prompt,
                "solutionPath": "solution.py",
                "solutionCode": ref_code,
                "setupFiles": {"ds1000_ctx.py": code_ctx, "verify_ds1000.py": runner},
                "verifyCommand": "python3 verify_ds1000.py",
                "verifierType": f"ds1000-{lib.lower()}",
            },
        }, "ok"

    verified: list[dict[str, Any]] = []
    skips: Counter[str] = Counter()
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for task, reason in ex.map(probe_one, candidates):
            if task:
                verified.append(task)
            else:
                skips[reason[:60]] += 1

    c5: dict[str, Any] | None = None
    if verified:
        first = verified[0]
        p = first["payload"]
        bad_ok, _ = probe_python_script(p["setupFiles"], p["solutionPath"], "result = None\n", f"{SYS_PY} verify_ds1000.py", timeout=8.0)
        c5 = {
            "taskId": first["id"],
            "corruptedExitCode": 0 if bad_ok else 1,
            "falsificationPassed": not bad_ok,
            "detail": "Corrupted DS-1000 solution failed test_execution",
        }

    return verified, {
        "datasetId": "ds-1000",
        "totalUpstream": len(candidates),
        "verifiedCount": len(verified),
        "skippedCount": sum(skips.values()),
        "skipReasons": dict(skips),
        "upstreamRef": "xlangai/DS-1000@test",
        "c5Falsification": c5,
    }


# =============================================================================
# 5. Design2Code (484 Real Standalone HTML/CSS Webpages)
# =============================================================================

def sync_design2code(limit: int, cache_dir: Path, workers: int = 6) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    rows = fetch_hf_rows("SALT-NLP/Design2Code-hf", "default", "train", limit=limit, cache_dir=cache_dir)
    candidates: list[dict[str, Any]] = []
    skips: Counter[str] = Counter()

    for idx, row in enumerate(rows):
        html = str(row.get("text") or "").strip()
        if len(html) < 200:
            skips["html-too-short"] += 1
            continue
        # Replace massive inline base64 image blobs with clean placeholder URIs so 200 tok/s streaming stays realistic
        html = re.sub(r"data:image/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{80,}", "placeholder.png", html)
        if len(html) > 64000:
            skips["html-over-64kb"] += 1
            continue
        lower = html.lower()
        req_tags = [t for t in ["html", "body", "head", "style", "div"] if f"<{t}" in lower][:4]
        title_m = re.search(r"<title[^>]*>(.*?)</title>", html, re.I | re.S)
        page_title = re.sub(r"\s+", " ", title_m.group(1)).strip()[:70] if title_m else f"Webpage #{idx}"
        candidates.append({
            "id": f"design2code:page_{idx:03d}",
            "officialId": f"page_{idx:03d}",
            "datasetId": "design2code",
            "category": "frontend",
            "domain": "coding",
            "title": f"Design2Code #{idx:03d}: {page_title}",
            "language": "html",
            "difficulty": "medium",
            "sourceUrl": "https://huggingface.co/datasets/SALT-NLP/Design2Code-hf",
            "kind": "design2code-html",
            "payload": {
                "instruction": f"Build a faithful standalone HTML/CSS implementation for webpage \"{page_title}\" preserving layout hierarchy, typography, and required elements ({', '.join(req_tags)}).",
                "htmlCode": html,
                "requiredTags": req_tags,
            },
        })

    # Real Node verifier probe across ALL candidate tasks (parallel) + genuine C5 falsification
    def probe_d2c(t: dict[str, Any]) -> tuple[dict[str, Any] | None, str]:
        p = t["payload"]
        verify_js = (
            "const fs=require('node:fs');const h=fs.readFileSync('index.html','utf8').toLowerCase();"
            f"const tags={json.dumps(p['requiredTags'])};"
            "if(h.length<150)process.exit(1);if(!h.includes('<html')&&!h.includes('<body')&&!h.includes('<div'))process.exit(1);"
            "for(const t of tags){if(!h.includes('<'+t))process.exit(1);}"
        )
        ok, reason = probe_python_script({}, "index.html", p["htmlCode"], f"node -e {shlex.quote(verify_js)}", timeout=6.0)
        return (t, "ok") if ok else (None, f"dom-{reason}")

    verified: list[dict[str, Any]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for t, reason in ex.map(probe_d2c, candidates):
            if t is not None:
                verified.append(t)
            else:
                skips[reason] += 1

    c5: dict[str, Any] | None = None
    if verified:
        sample = verified[0]
        p = sample["payload"]
        verify_js = (
            "const fs=require('node:fs');const h=fs.readFileSync('index.html','utf8').toLowerCase();"
            f"const tags={json.dumps(p['requiredTags'])};"
            "if(h.length<150)process.exit(1);for(const t of tags){if(!h.includes('<'+t))process.exit(1);}"
        )
        bad_rc, _ = probe_script_rc({}, "index.html", "<div>broken</div>", f"node -e {shlex.quote(verify_js)}", timeout=6.0)
        c5 = {
            "taskId": sample["id"],
            "corruptedExitCode": bad_rc,
            "falsificationPassed": bad_rc != 0,
            "detail": "Truncated/malformed HTML failed Design2Code Node DOM verifier in isolated subprocess",
        }

    return verified, {
        "datasetId": "design2code",
        "totalUpstream": len(rows),
        "verifiedCount": len(verified),
        "skippedCount": sum(skips.values()),
        "skipReasons": dict(skips),
        "upstreamRef": "SALT-NLP/Design2Code-hf@train",
        "c5Falsification": c5,
    }


SEARCH_SYNTH_VERIFY_PY = """
import base64, json, os, re, sys
report = open("research_report.md", encoding="utf8").read()
ans = base64.b64decode(sys.argv[1]).decode("utf8").strip().lower()
assert ans and ans in report.lower(), f"Expected answer {ans!r} missing"
ids = {x["id"] for x in json.load(open("corpus.json", encoding="utf8"))}
cites = set(re.findall(r"\\[(doc-\\d+)\\]", report))
assert cites and cites.issubset(ids), (cites, ids)
"""


def probe_search_synthesis_task(task: dict[str, Any], *, corrupt: bool = False) -> tuple[int, str]:
    p = task["payload"]
    ans_b64 = base64.b64encode(p["answer"].encode("utf8")).decode("ascii")
    report_txt = "# Corrupted Empty Report\nNo verified answer or valid citations.\n" if corrupt else p["synthesisMarkdown"]
    setup = {
        "corpus.json": json.dumps(p["snippets"]),
        "verify_synth.py": SEARCH_SYNTH_VERIFY_PY,
    }
    cmd = f"{SYS_PY} verify_synth.py {shlex.quote(ans_b64)}"
    return probe_script_rc(setup, "research_report.md", report_txt, cmd, timeout=6.0)


# =============================================================================
# 6. HotpotQA (Multi-Hop Noisy Search Retrieval & Cited Research Synthesis)
# =============================================================================

def sync_hotpotqa(limit: int, cache_dir: Path, workers: int = 6) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    rows = fetch_hf_rows("hotpotqa/hotpot_qa", "distractor", "validation", limit=limit, cache_dir=cache_dir)
    candidates: list[dict[str, Any]] = []
    skips: Counter[str] = Counter()

    for row in rows:
        hid = str(row.get("id") or "")
        q = str(row.get("question") or "").strip()
        ans = str(row.get("answer") or "").strip()
        ctx = row.get("context") or {}
        sf = row.get("supporting_facts") or {}
        titles = ctx.get("title") or []
        sents_list = ctx.get("sentences") or []
        sf_titles = set(sf.get("title") or [])
        if not hid or not q or not ans or not titles or len(titles) != len(sents_list):
            skips["incomplete-row"] += 1
            continue

        snippets = []
        gold_ids = []
        gold_excerpts = []
        for idx, (t, sents) in enumerate(zip(titles, sents_list)):
            doc_id = f"doc-{idx + 1}"
            body = " ".join(str(s).strip() for s in (sents or []))
            is_gold = t in sf_titles
            snippets.append({"id": doc_id, "title": str(t), "snippet": body, "is_supporting": is_gold})
            if is_gold:
                gold_ids.append(doc_id)
                gold_excerpts.append(f"- **{t}** [{doc_id}]: {body[:260]}")
        if not gold_ids:
            skips["no-supporting-facts"] += 1
            continue

        cites_str = " ".join(f"[{g}]" for g in gold_ids)
        synthesis_md = (
            f"# Multi-Hop Research Synthesis\n\n"
            f"## Query\n{q}\n\n"
            f"## Verified Answer\n**{ans}** {cites_str}\n\n"
            f"## Supporting Evidence\n" + "\n".join(gold_excerpts) + "\n\n"
            f"## Methodology\nRetrieved {len(snippets)} candidate search snippets, discarded {len(snippets) - len(gold_ids)} distractor documents, and cross-referenced {len(gold_ids)} authoritative sources.\n"
        )
        # Pick a clean search query term from first supporting title
        first_gold_title = next(iter(sf_titles), ans)
        candidates.append({
            "id": f"hotpotqa:{hid}",
            "officialId": hid,
            "datasetId": "hotpotqa",
            "category": "search-synthesis",
            "domain": "non-coding",
            "title": f"HotpotQA ({row.get('type', 'multi-hop')}): {q[:65]}",
            "language": "markdown",
            "difficulty": str(row.get("level") or "hard"),
            "sourceUrl": "https://huggingface.co/datasets/hotpotqa/hotpot_qa",
            "kind": "search-synthesis",
            "payload": {
                "question": q,
                "answer": ans,
                "searchQueries": [first_gold_title],
                "snippets": snippets,
                "synthesisMarkdown": synthesis_md,
            },
        })

    def probe_hp(t: dict[str, Any]) -> tuple[dict[str, Any] | None, str]:
        rc, reason = probe_search_synthesis_task(t, corrupt=False)
        return (t, "ok") if rc == 0 else (None, f"verify-{reason}")

    verified: list[dict[str, Any]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for t, reason in ex.map(probe_hp, candidates):
            if t is not None:
                verified.append(t)
            else:
                skips[reason] += 1

    c5: dict[str, Any] | None = None
    if verified:
        t0 = verified[0]
        bad_rc, _ = probe_search_synthesis_task(t0, corrupt=True)
        c5 = {
            "taskId": t0["id"],
            "corruptedExitCode": bad_rc,
            "falsificationPassed": bad_rc != 0,
            "detail": "Corrupted/empty report failed HotpotQA answer+citation verifier in isolated Python subprocess",
        }

    return verified, {
        "datasetId": "hotpotqa",
        "totalUpstream": len(rows),
        "verifiedCount": len(verified),
        "skippedCount": sum(skips.values()),
        "skipReasons": dict(skips),
        "upstreamRef": "hotpotqa/hotpot_qa@distractor/validation",
        "c5Falsification": c5,
    }


# =============================================================================
# 7. DeepResearch-9K (Real Tongyi-DeepResearch Multi-Step Search Traces)
# =============================================================================

def sync_deepresearch_9k(limit: int, cache_dir: Path, workers: int = 6) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    rows = fetch_hf_rows("artillerywu/DeepResearch-9K", "default", "train", limit=limit, cache_dir=cache_dir)
    candidates: list[dict[str, Any]] = []
    skips: Counter[str] = Counter()

    for idx, row in enumerate(rows):
        q = str(row.get("question") or "").strip()
        ans = str(row.get("final answer") or row.get("final_answer") or "").strip()
        traj = row.get("search trajectory") or row.get("search_trajectory") or []
        if not q or not ans or not isinstance(traj, list) or len(traj) < 2:
            skips["incomplete-trace"] += 1
            continue

        snippets = []
        queries = []
        findings = []
        for step_i, msg in enumerate(traj):
            if not isinstance(msg, dict) or msg.get("role") != "assistant":
                continue
            content = str(msg.get("content") or "").strip()
            if not content:
                continue
            doc_id = f"doc-{len(snippets) + 1}"
            # Extract clean thought/search trace snippet as offline search result context
            clean = re.sub(r"</?think>", "", content).strip()
            snippets.append({
                "id": doc_id,
                "title": f"DeepResearch Trace Step {step_i}",
                "snippet": clean[:900],
            })
            findings.append(f"- Step {len(snippets)} [{doc_id}]: {clean[:220]}")
            m_q = re.search(r"<search>(.*?)</search>", content, re.S)
            if m_q:
                queries.append(m_q.group(1).strip()[:60])

        if not snippets:
            skips["empty-assistant-steps"] += 1
            continue

        cites = " ".join(f"[{s['id']}]" for s in snippets[:3])
        synthesis_md = (
            f"# DeepResearch Multi-Step Synthesis\n\n"
            f"## Research Question\n{q}\n\n"
            f"## Verified Conclusion\n**{ans}** {cites}\n\n"
            f"## Multi-Hop Search Trail\n" + "\n".join(findings[:5]) + "\n"
        )
        candidates.append({
            "id": f"deepresearch-9k:dr_{idx:04d}",
            "officialId": f"dr_{idx:04d}",
            "datasetId": "deepresearch-9k",
            "category": "search-synthesis",
            "domain": "non-coding",
            "title": f"DeepResearch-9K L{row.get('difficulty', 1)}: {q[:60]}",
            "language": "markdown",
            "difficulty": f"L{row.get('difficulty', 1)}",
            "sourceUrl": "https://huggingface.co/datasets/artillerywu/DeepResearch-9K",
            "kind": "search-synthesis",
            "payload": {
                "question": q,
                "answer": ans,
                "searchQueries": queries or [ans],
                "snippets": snippets[:6],
                "synthesisMarkdown": synthesis_md,
            },
        })

    def probe_dr(t: dict[str, Any]) -> tuple[dict[str, Any] | None, str]:
        rc, reason = probe_search_synthesis_task(t, corrupt=False)
        return (t, "ok") if rc == 0 else (None, f"verify-{reason}")

    verified: list[dict[str, Any]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for t, reason in ex.map(probe_dr, candidates):
            if t is not None:
                verified.append(t)
            else:
                skips[reason] += 1

    c5: dict[str, Any] | None = None
    if verified:
        t0 = verified[0]
        bad_rc, _ = probe_search_synthesis_task(t0, corrupt=True)
        c5 = {
            "taskId": t0["id"],
            "corruptedExitCode": bad_rc,
            "falsificationPassed": bad_rc != 0,
            "detail": "Corrupted/empty report failed DeepResearch-9K answer+citation verifier in isolated Python subprocess",
        }

    return verified, {
        "datasetId": "deepresearch-9k",
        "totalUpstream": len(rows),
        "verifiedCount": len(verified),
        "skippedCount": sum(skips.values()),
        "skipReasons": dict(skips),
        "upstreamRef": "artillerywu/DeepResearch-9K@train",
        "c5Falsification": c5,
    }


# =============================================================================
# 8. AA-LCR (Artificial Analysis Long-Context Reasoning — Zero-Sandbox Load)
# =============================================================================

AA_LCR_VERIFY_PY = """
import base64, sys
doc = open("prompt_doc.txt", encoding="utf8").read()
anchor = base64.b64decode(sys.argv[1]).decode("utf8")
assert anchor and len(anchor) >= 8, "Empty anchor"
assert anchor in doc, f"Required document anchor {anchor!r} missing from prompt"
"""


def sync_aa_lcr(limit: int, cache_dir: Path, workers: int = 6) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    csv_path = download_cached(
        "https://huggingface.co/datasets/ArtificialAnalysis/AA-LCR/resolve/main/AA-LCR_Dataset.csv",
        cache_dir / "AA-LCR_Dataset.csv",
    )
    zip_path = download_cached(
        "https://huggingface.co/datasets/ArtificialAnalysis/AA-LCR/resolve/main/extracted_text/AA-LCR_extracted-text.zip",
        cache_dir / "AA-LCR_extracted-text.zip",
        timeout=90.0,
    )

    doc_texts: dict[str, str] = {}
    with zipfile.ZipFile(zip_path, "r") as zf:
        for name in zf.namelist():
            if name.endswith(".txt"):
                base = os.path.basename(name)
                doc_texts[base] = zf.read(name).decode("utf8", errors="ignore")

    candidates: list[dict[str, Any]] = []
    skips: Counter[str] = Counter()
    with open(csv_path, "r", encoding="utf8", newline="") as f:
        reader = csv.DictReader(f)
        rows = list(reader)[:limit]

    for row in rows:
        qid = str(row.get("question_id") or "").strip()
        q = str(row.get("question") or "").strip()
        ans = str(row.get("answer") or "").strip()
        cat = str(row.get("document_category") or "General").strip()
        fnames = [x.strip() for x in str(row.get("data_source_filenames") or "").split(";") if x.strip()]
        if not qid or not q or not ans:
            skips["missing-qa"] += 1
            continue
        parts = []
        for fn in fnames:
            txt = doc_texts.get(fn)
            if txt:
                parts.append(f"## Source Document: {fn}\n{txt}")
        if not parts:
            skips["missing-doc-text"] += 1
            continue
        # Keep genuine long-context weight (~24k chars ≈ 6k tokens per turn -> stresses Worker RAM & PG safely)
        joined = "\n\n".join(parts)[:24000]
        anchor = joined[120:144].strip()
        if len(anchor) < 8:
            skips["empty-anchor"] += 1
            continue
        candidates.append({
            "id": f"aa-lcr:q{qid}",
            "officialId": f"q{qid}",
            "datasetId": "aa-lcr",
            "category": "long-context",
            "domain": "non-coding",
            "title": f"AA-LCR [{cat}] #{qid}: {q[:55]}",
            "language": "markdown",
            "difficulty": "long-context",
            "sourceUrl": "https://huggingface.co/datasets/ArtificialAnalysis/AA-LCR",
            "kind": "long-context-qa",
            "payload": {
                "documentText": joined,
                "question": q,
                "answer": ans,
                "promptAnchor": anchor,
                "reasoning": f"Reading the {len(joined)}-character {cat} document bundle ({', '.join(fnames[:3])}) to synthesize the exact answer to question #{qid}.",
            },
        })

    def probe_lcr(t: dict[str, Any]) -> tuple[dict[str, Any] | None, str]:
        anc_b64 = base64.b64encode(t["payload"]["promptAnchor"].encode("utf8")).decode("ascii")
        rc, reason = probe_script_rc(
            {"verify_lcr.py": AA_LCR_VERIFY_PY},
            "prompt_doc.txt",
            t["payload"]["documentText"],
            f"{SYS_PY} verify_lcr.py {shlex.quote(anc_b64)}",
            timeout=5.0,
        )
        return (t, "ok") if rc == 0 else (None, f"anchor-{reason}")

    verified: list[dict[str, Any]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for t, reason in ex.map(probe_lcr, candidates):
            if t is not None:
                verified.append(t)
            else:
                skips[reason] += 1

    c5: dict[str, Any] | None = None
    if verified:
        t0 = verified[0]
        anc_b64 = base64.b64encode(t0["payload"]["promptAnchor"].encode("utf8")).decode("ascii")
        bad_rc, _ = probe_script_rc(
            {"verify_lcr.py": AA_LCR_VERIFY_PY},
            "prompt_doc.txt",
            "Corrupted truncated prompt missing required long-context document.",
            f"{SYS_PY} verify_lcr.py {shlex.quote(anc_b64)}",
            timeout=5.0,
        )
        c5 = {
            "taskId": t0["id"],
            "corruptedExitCode": bad_rc,
            "falsificationPassed": bad_rc != 0,
            "detail": "Truncated/corrupted prompt failed AA-LCR anchor verifier in isolated Python subprocess",
        }

    return verified, {
        "datasetId": "aa-lcr",
        "totalUpstream": len(rows),
        "verifiedCount": len(verified),
        "skippedCount": sum(skips.values()),
        "skipReasons": dict(skips),
        "upstreamRef": "ArtificialAnalysis/AA-LCR@main",
        "c5Falsification": c5,
    }


# =============================================================================
# 9. BigCodeBench v0.1.4 (Full Heavy-Sandbox Python Library Suite)
# =============================================================================

def sync_bigcodebench(limit: int, cache_dir: Path, workers: int) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    rows = fetch_hf_rows("bigcode/bigcodebench", "default", "v0.1.4", limit=limit, cache_dir=cache_dir)

    def probe_one(row: dict[str, Any]) -> tuple[dict[str, Any] | None, str]:
        tid = str(row.get("task_id") or "")
        slug = tid.replace("/", "_").lower()
        code_prompt = str(row.get("code_prompt") or "")
        canonical = str(row.get("canonical_solution") or "")
        test_code = str(row.get("test") or "")
        instruct = str(row.get("instruct_prompt") or code_prompt)
        if not tid or not canonical or not test_code:
            return None, "missing-fields"
        sol_code = f"{code_prompt}\n{canonical}\n"
        runner = (
            "import unittest\n"
            "import solution\n"
            "from solution import *\n"
            f"{test_code}\n"
            "if __name__ == '__main__':\n"
            "    unittest.main(verbosity=1)\n"
        )
        ok, reason = probe_python_script(
            {"test_solution.py": runner},
            "solution.py",
            sol_code,
            f"PYTHONPATH=. {SYS_PY} test_solution.py",
            timeout=10.0,
        )
        if not ok:
            return None, reason
        return {
            "id": f"bigcodebench:{slug}",
            "officialId": slug,
            "datasetId": "bigcodebench",
            "category": "data-science",
            "domain": "coding",
            "title": f"BigCodeBench {tid}",
            "language": "python",
            "difficulty": "medium",
            "sourceUrl": "https://huggingface.co/datasets/bigcode/bigcodebench",
            "kind": "code-verify",
            "payload": {
                "instruction": instruct,
                "solutionPath": "solution.py",
                "solutionCode": sol_code,
                "setupFiles": {"test_solution.py": runner},
                "verifyCommand": "PYTHONPATH=. python3 test_solution.py",
                "verifierType": "unittest",
            },
        }, "ok"

    verified: list[dict[str, Any]] = []
    skips: Counter[str] = Counter()
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for task, reason in ex.map(probe_one, rows):
            if task:
                verified.append(task)
            else:
                skips[reason[:65]] += 1

    c5: dict[str, Any] | None = None
    if verified:
        t0 = verified[0]
        p = t0["payload"]
        bad_ok, _ = probe_python_script(p["setupFiles"], "solution.py", "def task_func(*a, **kw):\n    return None\n", f"PYTHONPATH=. {SYS_PY} test_solution.py", timeout=8.0)
        c5 = {
            "taskId": t0["id"],
            "corruptedExitCode": 0 if bad_ok else 1,
            "falsificationPassed": not bad_ok,
            "detail": "Corrupted BigCodeBench task_func failed unittest",
        }

    return verified, {
        "datasetId": "bigcodebench",
        "totalUpstream": len(rows),
        "verifiedCount": len(verified),
        "skippedCount": sum(skips.values()),
        "skipReasons": dict(skips),
        "upstreamRef": "bigcode/bigcodebench@v0.1.4",
        "c5Falsification": c5,
    }


# =============================================================================
# 10. EvalPlus HumanEval+ & MBPP+ (Relaxed 15s Timeout to Unlock Extreme Tests)
# =============================================================================

def sync_evalplus(dataset_id: str, limit: int, cache_dir: Path, workers: int) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    if dataset_id == "humaneval-plus":
        url = "https://github.com/evalplus/humanevalplus_release/releases/download/v0.1.10/HumanEvalPlus.jsonl.gz"
        ref = "evalplus/humanevalplus_release@v0.1.10"
        src = "https://github.com/evalplus/humanevalplus_release"
    else:
        url = "https://github.com/evalplus/mbppplus_release/releases/download/v0.2.0/MbppPlus.jsonl.gz"
        ref = "evalplus/mbppplus_release@v0.2.0"
        src = "https://github.com/evalplus/mbppplus_release"

    gz_path = download_cached(url, cache_dir / f"{dataset_id}.jsonl.gz")
    with gzip.open(gz_path, "rt", encoding="utf8") as f:
        rows = [json.loads(line) for line in f if line.strip()][:limit]

    def probe_one(row: dict[str, Any]) -> tuple[dict[str, Any] | None, str]:
        tid = str(row.get("task_id") or "")
        slug = tid.replace("/", "_").lower()
        entry = str(row.get("entry_point") or "")
        prompt = str(row.get("prompt") or "")
        canonical = str(row.get("canonical_solution") or "")
        if not tid or not entry or not canonical:
            return None, "missing-fields"
        sol_code = f"{prompt}\n{canonical}\n" if dataset_id == "humaneval-plus" else f"{canonical}\n"
        base_in = row.get("base_input") or []
        plus_in = (row.get("plus_input") or [])[:40]
        test_inputs = base_in + plus_in
        # Precompute expected outputs via canonical solution in isolated probe and verify exact test harness
        verifier_py = (
            "import json, math, solution\n"
            f"fn = getattr(solution, {entry!r})\n"
            "cases = json.load(open('cases.json'))\n"
            "def eq(a, b):\n"
            "    if isinstance(a, float) and isinstance(b, float): return math.isclose(a, b, rel_tol=1e-5, abs_tol=1e-5)\n"
            "    if isinstance(a, (list, tuple)) and isinstance(b, (list, tuple)): return len(a)==len(b) and all(eq(x,y) for x,y in zip(a,b))\n"
            "    return a == b\n"
            "for args, exp in cases:\n"
            "    got = fn(*args)\n"
            "    assert eq(got, exp), (args, got, exp)\n"
            "print(f'EVALPLUS_PASS {len(cases)}')\n"
        )
        # Generate oracle expected outputs safely in temp dir
        gen_py = (
            "import json, solution\n"
            f"fn = getattr(solution, {entry!r})\n"
            "inputs = json.load(open('inputs.json'))\n"
            "out = []\n"
            "for args in inputs:\n"
            "    res = fn(*args)\n"
            "    json.dumps(res)\n"
            "    out.append([args, res])\n"
            "json.dump(out, open('cases.json', 'w'))\n"
        )
        with tempfile.TemporaryDirectory(prefix="mllm-ep-") as td:
            (Path(td) / "solution.py").write_text(sol_code, encoding="utf8")
            (Path(td) / "inputs.json").write_text(json.dumps(test_inputs), encoding="utf8")
            (Path(td) / "gen.py").write_text(gen_py, encoding="utf8")
            (Path(td) / "verify.py").write_text(verifier_py, encoding="utf8")
            try:
                r1 = run_pg([SYS_PY, "gen.py"], cwd=td, timeout=15.0, env=clean_sandbox_env())
                if r1.returncode != 0:
                    return None, f"oracle-rc-{r1.returncode}"
                cases_json = (Path(td) / "cases.json").read_text(encoding="utf8")
                r2 = run_pg([SYS_PY, "verify.py"], cwd=td, timeout=15.0, env=clean_sandbox_env())
                if r2.returncode != 0:
                    return None, f"verify-rc-{r2.returncode}"
            except subprocess.TimeoutExpired:
                return None, "timeout-15s"

        return {
            "id": f"{dataset_id}:{slug}",
            "officialId": slug,
            "datasetId": dataset_id,
            "category": "coding",
            "domain": "coding",
            "title": f"{dataset_id} {tid} ({entry})",
            "language": "python",
            "difficulty": "easy",
            "sourceUrl": src,
            "kind": "code-verify",
            "payload": {
                "instruction": prompt,
                "solutionPath": "solution.py",
                "solutionCode": sol_code,
                "setupFiles": {"cases.json": cases_json, "verify.py": verifier_py},
                "verifyCommand": "python3 verify.py",
                "verifierType": "evalplus",
            },
        }, "ok"

    verified: list[dict[str, Any]] = []
    skips: Counter[str] = Counter()
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for task, reason in ex.map(probe_one, rows):
            if task:
                verified.append(task)
            else:
                skips[reason[:60]] += 1

    c5: dict[str, Any] | None = None
    if verified:
        t0 = verified[0]
        p = t0["payload"]
        entry0 = t0["title"].split("(")[-1].rstrip(")")
        bad_ok, _ = probe_python_script(p["setupFiles"], "solution.py", f"def {entry0}(*a, **kw):\n    return '__CORRUPTED__'\n", f"{SYS_PY} verify.py", timeout=8.0)
        c5 = {
            "taskId": t0["id"],
            "corruptedExitCode": 0 if bad_ok else 1,
            "falsificationPassed": not bad_ok,
            "detail": f"Corrupted `{entry0}` failed EvalPlus verifier",
        }

    return verified, {
        "datasetId": dataset_id,
        "totalUpstream": len(rows),
        "verifiedCount": len(verified),
        "skippedCount": sum(skips.values()),
        "skipReasons": dict(skips),
        "upstreamRef": ref,
        "c5Falsification": c5,
    }


# =============================================================================
# 11. Aider Polyglot (Python + JavaScript + C++ Catch2)
# =============================================================================

def sync_aider_polyglot(limit: int, cache_dir: Path, workers: int) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    repo_dir = cache_dir / "aider-polyglot"
    if not repo_dir.exists():
        clone_res = run_pg(
            ["git", "clone", "--depth", "1", "https://github.com/Aider-AI/polyglot-benchmark.git", str(repo_dir)],
            cwd=str(cache_dir),
            timeout=120.0,
        )
        if clone_res.returncode != 0:
            raise RuntimeError(f"git clone Aider-AI/polyglot-benchmark failed (rc={clone_res.returncode}): {(clone_res.stderr or '')[:300]}")

    candidates: list[tuple[str, Path]] = []
    for lang in ("python", "javascript", "cpp"):
        base = repo_dir / lang / "exercises" / "practice"
        if base.exists():
            for ex_dir in sorted(base.iterdir()):
                if ex_dir.is_dir():
                    candidates.append((lang, ex_dir))
    candidates = candidates[:limit]

    has_catch2_v2 = Path("/usr/include/catch2/catch.hpp").exists()

    def probe_one(item: tuple[str, Path]) -> tuple[dict[str, Any] | None, str]:
        lang, ex_dir = item
        slug = ex_dir.name
        meta_file = ex_dir / ".meta" / "config.json"
        if not meta_file.exists():
            return None, f"{lang}:no-config"
        cfg = json.loads(meta_file.read_text(encoding="utf8"))
        files = cfg.get("files") or {}
        sol_files = files.get("solution") or []
        test_files = files.get("test") or []
        example_files = files.get("example") or []
        if not sol_files or not test_files or not example_files:
            return None, f"{lang}:missing-meta-files"

        instr_p = ex_dir / ".docs" / "instructions.md"
        instr = instr_p.read_text(encoding="utf8", errors="ignore") if instr_p.exists() else slug
        try:
            ex_p = safe_join_under(ex_dir, example_files[0])
        except ValueError:
            return None, f"{lang}:unsafe-example-path"
        if not ex_p.exists():
            return None, f"{lang}:missing-example"
        sol_code = ex_p.read_text(encoding="utf8", errors="ignore")
        sol_path = sol_files[0]

        setup: dict[str, str] = {}
        for tf in test_files:
            try:
                tp = safe_join_under(ex_dir, tf)
            except ValueError:
                return None, f"{lang}:unsafe-test-path"
            if tp.exists():
                setup[tf] = tp.read_text(encoding="utf8", errors="ignore")

        if lang == "python":
            verify_cmd = "python3 -m pytest -q"
            ok, reason = probe_python_script(setup, sol_path, sol_code, verify_cmd, timeout=10.0)
        elif lang == "javascript":
            def fix_esm_imports(src: str) -> str:
                return re.sub(r"""(from\s+['"])(\./[^'".]+)(['"])""", r"\1\2.js\3", src)
            for k in list(setup.keys()):
                if k.endswith(".js"):
                    setup[k] = fix_esm_imports(setup[k])
            sol_code = fix_esm_imports(sol_code)
            setup["package.json"] = json.dumps({"type": "module"})
            setup["run_tests.mjs"] = JS_TEST_RUNNER_SRC
            verify_cmd = "node run_tests.mjs"
            ok, reason = probe_python_script(setup, sol_path, sol_code, verify_cmd, timeout=10.0)
        elif lang == "cpp":
            if not has_catch2_v2:
                return None, "cpp:catch2-v2-header-not-installed"
            for sf in sol_files[1:]:
                try:
                    p2 = safe_join_under(ex_dir, sf)
                except ValueError:
                    return None, "cpp:unsafe-sol-path"
                if p2.exists():
                    setup[sf] = p2.read_text(encoding="utf8", errors="ignore")
            # Copy any second example header/cpp
            for idx2, ef in enumerate(example_files[1:], start=1):
                if idx2 < len(sol_files):
                    try:
                        ep2 = safe_join_under(ex_dir, ef)
                    except ValueError:
                        return None, "cpp:unsafe-example-path"
                    if ep2.exists():
                        setup[sol_files[idx2]] = ep2.read_text(encoding="utf8", errors="ignore")
            # Exercism C++ tests use Catch2 v2 (`<catch2/catch.hpp>`) gated by EXERCISM_TEST_SUITE + EXERCISM_RUN_ALL_TESTS.
            # Linking precompiled `/usr/local/lib/catch2_main.o` with `-O0` compiles in ~2s instead of >30s!
            if Path("/usr/local/lib/catch2_main.o").exists():
                verify_cmd = "g++ -std=c++17 -O0 -DEXERCISM_TEST_SUITE -DEXERCISM_RUN_ALL_TESTS -I. *.cpp /usr/local/lib/catch2_main.o -o test_bin && ./test_bin"
                cpp_timeout = 25.0
            else:
                setup["tests_main.cpp"] = "#define CATCH_CONFIG_MAIN\n#include <catch2/catch.hpp>\n"
                verify_cmd = "g++ -std=c++17 -O0 -DEXERCISM_TEST_SUITE -DEXERCISM_RUN_ALL_TESTS -I. *.cpp -o test_bin && ./test_bin"
                cpp_timeout = 45.0
            ok, reason = probe_python_script(setup, sol_path, sol_code, verify_cmd, timeout=cpp_timeout)
        else:
            return None, f"unsupported:{lang}"

        if not ok:
            return None, f"{lang}:{reason[:55]}"
        return {
            "id": f"aider-polyglot:{lang}-{slug}",
            "officialId": f"{lang}-{slug}",
            "datasetId": "aider-polyglot",
            "category": "coding",
            "domain": "coding",
            "title": f"Aider Polyglot ({lang}): {slug}",
            "language": lang,
            "difficulty": "medium",
            "sourceUrl": "https://github.com/Aider-AI/polyglot-benchmark",
            "kind": "code-verify",
            "payload": {
                "instruction": instr[:2400],
                "solutionPath": sol_path,
                "solutionCode": sol_code,
                "setupFiles": setup,
                "verifyCommand": verify_cmd,
                "verifierType": f"aider-{lang}",
            },
        }, "ok"

    verified: list[dict[str, Any]] = []
    skips: Counter[str] = Counter()
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for task, reason in ex.map(probe_one, candidates):
            if task:
                verified.append(task)
            else:
                skips[reason] += 1

    c5: dict[str, Any] | None = None
    if verified:
        t0 = verified[0]
        p = t0["payload"]
        bad_rc, _ = probe_script_rc(p["setupFiles"], p["solutionPath"], "# corrupted\n", p["verifyCommand"], timeout=8.0)
        c5 = {
            "taskId": t0["id"],
            "corruptedExitCode": bad_rc,
            "falsificationPassed": bad_rc != 0,
            "detail": "Corrupted Aider Polyglot solution failed official test suite in isolated subprocess",
        }

    return verified, {
        "datasetId": "aider-polyglot",
        "totalUpstream": len(candidates),
        "verifiedCount": len(verified),
        "skippedCount": sum(skips.values()),
        "skipReasons": dict(skips),
        "upstreamRef": "Aider-AI/polyglot-benchmark@HEAD",
        "c5Falsification": c5,
    }


# =============================================================================
# 12. Terminal-Bench Family (4.1, 2.1, Science 0.1, 3.0, Alibaba Pro)
# =============================================================================

TBENCH_REPOS: dict[str, tuple[str, str | None, str]] = {
    "terminal-bench-4.1": ("https://github.com/harbor-framework/terminal-bench.git", "v4.1.0", "tasks"),
    "terminal-bench-2.1": ("https://github.com/harbor-framework/terminal-bench-2-1.git", None, "tasks"),
    "terminal-bench-science": ("https://github.com/harbor-framework/terminal-bench-science.git", None, "tasks"),
    "terminal-bench-3.0": ("https://github.com/harbor-framework/terminal-bench.git", "v3.0.0", "tasks"),
    "terminal-bench-pro": ("https://github.com/alibaba/terminal-bench-pro.git", None, "."),
}

TBENCH_EXCLUDED_DIRS = frozenset({
    "ci_checks",
    "checks",
    "legacy",
    "archive",
    "scripts",
    "fixtures",
    "examples",
    "rubric",
    "leaderboard",
    "tools",
    "lite",
    ".git",
    ".github",
})


def is_meta_tbench_dir(tdir: Path, scan_root: Path) -> bool:
    tid = tdir.name
    if re.match(r"^fail[-_]", tid) or "fail-validate" in tid or tid == "nop" or tid.endswith("-nop"):
        return True
    try:
        rel_parts = tdir.relative_to(scan_root).parts
    except ValueError:
        rel_parts = tdir.parts
    return any(part in TBENCH_EXCLUDED_DIRS for part in rel_parts)


def find_tbench_task_dirs(scan_root: Path) -> list[Path]:
    found: list[Path] = []
    seen: set[Path] = set()
    for p in scan_root.rglob("instruction.md"):
        tdir = p.parent
        if tdir in seen or is_meta_tbench_dir(tdir, scan_root):
            continue
        if (tdir / "solution" / "solve.sh").exists() and (tdir / "tests").is_dir():
            seen.add(tdir)
            found.append(tdir)
    for p in scan_root.rglob("task.yaml"):
        tdir = p.parent
        if tdir in seen or is_meta_tbench_dir(tdir, scan_root):
            continue
        if (tdir / "solution.sh").exists() and (tdir / "tests").is_dir():
            seen.add(tdir)
            found.append(tdir)
    return sorted(found)


def remap_tb_paths(txt: str, workdir: str, work_token: str) -> str:
    prefixes = sorted({p for p in (workdir, "/app", "/workspace", "/home/user") if p and p != "/"}, key=len, reverse=True)
    for prefix in prefixes:
        txt = re.sub(r"(?<![A-Za-z0-9_.-])" + re.escape(prefix) + r'(?=/|["\'\s;:,)]|$)', work_token, txt)
    txt = re.sub(r'(?<![A-Za-z0-9_.-])/tests(?=/|["\'\s;:,)]|$)', f"{work_token}/tests", txt)
    return txt


def remap_tb_python_source(raw_t: str, workdir: str) -> str:
    """Syntax-safe path remapping for Python pytest files (never creates `ff\"...\"` or corrupts `{}`!)."""
    import tokenize

    prefixes = sorted({p for p in (workdir, "/app", "/workspace", "/home/user") if p and p != "/"}, key=len, reverse=True)
    pat_list = [(re.compile(r"(?<![A-Za-z0-9_.-])" + re.escape(px) + r'(?=/|["\'\s;:,)]|$)'), None) for px in prefixes]
    pat_list.append((re.compile(r'(?<![A-Za-z0-9_.-])/tests(?=/|["\'\s;:,)]|$)'), "/tests"))

    if not any(rx.search(raw_t) for rx, _ in pat_list):
        return raw_t

    lines = raw_t.splitlines(keepends=True)
    # Compute byte/char offsets per (line, col)
    line_starts = [0]
    for ln in lines:
        line_starts.append(line_starts[-1] + len(ln))

    replacements: list[tuple[int, int, str]] = []
    try:
        tokens = list(tokenize.generate_tokens(io.StringIO(raw_t).readline))
    except tokenize.TokenError:
        return raw_t

    for tok in tokens:
        if tok.type != tokenize.STRING:
            continue
        s = tok.string
        m = re.match(r'^([fFrRuUbB]{0,2})("""|\'\'\'|"|\')([\s\S]*)\2$', s)
        if not m:
            continue
        pref, quote, body = m.group(1), m.group(2), m.group(3)
        if "b" in pref.lower():
            continue
        if not any(rx.search(body) for rx, _ in pat_list):
            continue
        start_off = line_starts[tok.start[0] - 1] + tok.start[1]
        end_off = line_starts[tok.end[0] - 1] + tok.end[1]
        if "f" in pref.lower():
            new_body = body
            for rx, suffix in pat_list:
                rep = ("{_TB_WORK}" + suffix) if suffix else "{_TB_WORK}"
                new_body = rx.sub(rep, new_body)
            new_tok = f"{pref}{quote}{new_body}{quote}"
        else:
            # Split literal safely via string concatenation: ("..." + _TB_WORK + "...")
            marker = "__MLLM_TB_WORK_SPLIT__"
            tmp = body
            for rx, suffix in pat_list:
                rep = (marker + suffix) if suffix else marker
                tmp = rx.sub(rep, tmp)
            if marker not in tmp:
                continue
            parts = tmp.split(marker)
            expr_parts: list[str] = []
            for idx_p, part in enumerate(parts):
                if part:
                    expr_parts.append(f"{pref}{quote}{part}{quote}")
                if idx_p < len(parts) - 1:
                    expr_parts.append("_TB_WORK")
            new_tok = "(" + " + ".join(expr_parts) + ")"
        replacements.append((start_off, end_off, new_tok))

    if not replacements:
        return raw_t

    out_chunks: list[str] = []
    cursor = 0
    for st, en, rep in replacements:
        out_chunks.append(raw_t[cursor:st])
        out_chunks.append(rep)
        cursor = en
    out_chunks.append(raw_t[cursor:])
    remapped_body = "".join(out_chunks)

    # Inject `_TB_WORK` AFTER shebang, encoding comments, module docstring, and `from __future__ import`
    rest_lines = remapped_body.splitlines(keepends=True)
    idx_ins = 0
    while idx_ins < len(rest_lines):
        ln = rest_lines[idx_ins].strip()
        if ln == "" or ln.startswith("#") or ln.startswith("from __future__ import"):
            idx_ins += 1
        else:
            break
    candidate = "".join(rest_lines[:idx_ins]) + "import os as _tb_os\n_TB_WORK = _tb_os.getcwd()\n" + "".join(rest_lines[idx_ins:])
    try:
        compile(candidate, "<tb-remapped>", "exec")
        return candidate
    except SyntaxError:
        return raw_t


def sync_terminal_bench(dataset_id: str, limit: int, cache_dir: Path, workers: int) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    repo_url, tag, subdir = TBENCH_REPOS[dataset_id]
    repo_dir = cache_dir / f"repo_{dataset_id}"
    if not repo_dir.exists():
        cmd = ["git", "clone", "--depth", "1"]
        if tag:
            cmd += ["--branch", tag]
        cmd += [repo_url, str(repo_dir)]
        clone_res = run_pg(cmd, cwd=str(cache_dir), timeout=180.0)
        if clone_res.returncode != 0:
            raise RuntimeError(f"git clone {repo_url} failed (rc={clone_res.returncode}): {(clone_res.stderr or '')[:300]}")

    scan_root = (repo_dir / subdir) if (subdir and subdir != "." and (repo_dir / subdir).is_dir()) else repo_dir
    task_dirs = find_tbench_task_dirs(scan_root)[:limit]

    def probe_one(tdir: Path) -> tuple[dict[str, Any] | None, str, int]:
        tid = tdir.name
        if is_meta_tbench_dir(tdir, scan_root):
            return None, "meta-validation-fixture", 0
        instr_p = tdir / "instruction.md"
        if not instr_p.exists():
            instr_p = tdir / "task.yaml"
        instruction = instr_p.read_text(encoding="utf8", errors="ignore")
        sol_p = tdir / "solution" / "solve.sh"
        if not sol_p.exists():
            sol_p = tdir / "solution.sh"
        solve_raw = sol_p.read_text(encoding="utf8", errors="ignore")
        if DANGEROUS_TERMINAL_RE.search(solve_raw):
            return None, "requires-root-or-network-or-services", 0

        dockerfile_p = tdir / "environment" / "Dockerfile"
        if not dockerfile_p.exists():
            dockerfile_p = tdir / "Dockerfile"
        workdir = "/app"
        if dockerfile_p.exists():
            df_txt = dockerfile_p.read_text(encoding="utf8", errors="ignore")
            if re.search(r"cuda|torch|qemu|coq|lean|texlive|freecad|rustup|golang|openjdk|postgres|mongodb", df_txt, re.I):
                return None, "requires-specialized-docker-image", 0
            m_wd = re.findall(r"^\s*WORKDIR\s+(\S+)", df_txt, re.M)
            if m_wd and m_wd[-1].rstrip("/") not in ("", "/"):
                workdir = m_wd[-1].rstrip("/")

        # Remap container absolute `/app` paths to portable `$TB_WORK` (resolved at runtime to `$PWD`)
        solve_sh = 'TB_WORK="$(pwd)"\n' + remap_tb_paths(solve_raw, workdir, "$TB_WORK")

        # Collect lightweight test files (< 256KB total) with syntax-safe Python `os.getcwd()` remapping
        test_files: dict[str, str] = {}
        tests_dir = tdir / "tests"
        total_bytes = 0
        for tf in tests_dir.rglob("*"):
            if tf.is_symlink() or not tf.is_file():
                continue
            if tf.suffix in (".py", ".sh", ".json", ".txt", ".yaml", ".yml"):
                sz = tf.stat().st_size
                total_bytes += sz
                if total_bytes > 256_000:
                    return None, "large-test-assets", 0
                rel = str(tf.relative_to(tdir))
                raw_t = tf.read_text(encoding="utf8", errors="ignore")
                if tf.suffix == ".py":
                    raw_t = remap_tb_python_source(raw_t, workdir)
                elif tf.suffix == ".sh":
                    raw_t = 'TB_WORK="$(pwd)"\n' + remap_tb_paths(raw_t, workdir, "$TB_WORK")
                test_files[rel] = raw_t

        pytest_files = [k for k in test_files if k.endswith(".py") and ("test_" in os.path.basename(k) or os.path.basename(k).endswith("_test.py"))]
        if not pytest_files:
            return None, "no-pytest-verifier", 0

        env_tar_b64 = ""
        env_dir = tdir / "environment"
        if env_dir.is_dir():
            buf = io.BytesIO()
            asset_bytes = 0
            added = 0
            with tarfile.open(fileobj=buf, mode="w:gz") as tar:
                for ef in env_dir.rglob("*"):
                    if ef.is_symlink() or not ef.is_file() or ef.name == "Dockerfile":
                        continue
                    asset_bytes += ef.stat().st_size
                    if asset_bytes > 512_000:
                        return None, "large-binary-env-assets", 0
                    tar.add(ef, arcname=str(ef.relative_to(env_dir)))
                    added += 1
            if added > 0:
                env_tar_b64 = base64.b64encode(buf.getvalue()).decode("ascii")

        test_cmd = f"python3 -m pytest -q {' '.join(shlex.quote(pf) for pf in pytest_files)}"

        def run_single_probe(check_pre: bool) -> tuple[bool, str, int]:
            pre_rc = 0
            with tempfile.TemporaryDirectory(prefix="mllm-tb-") as td:
                root = Path(td)
                if env_tar_b64:
                    with tarfile.open(fileobj=io.BytesIO(base64.b64decode(env_tar_b64)), mode="r:gz") as tar:
                        tar.extractall(td, **({"filter": "data"} if sys.version_info >= (3, 12) else {}))
                for rel, content in test_files.items():
                    p = safe_join_under(root, rel)
                    p.parent.mkdir(parents=True, exist_ok=True)
                    p.write_text(content, encoding="utf8")
                if check_pre:
                    # Per-task C5 gate: verifier MUST FAIL before solve.sh runs!
                    try:
                        pre = run_pg(["bash", "-lc", test_cmd], cwd=td, timeout=10.0, env=clean_sandbox_env())
                        pre_rc = pre.returncode
                        if pre_rc == 0:
                            return False, "c5-pre-solve-unexpected-pass", 0
                    except subprocess.TimeoutExpired:
                        return False, "pre-timeout", 0
                (root / "solve_task.sh").write_text(solve_sh, encoding="utf8")
                try:
                    r1 = run_pg(["bash", "solve_task.sh"], cwd=td, timeout=15.0, env=clean_sandbox_env())
                    if r1.returncode != 0:
                        return False, f"solve-rc-{r1.returncode}", pre_rc
                    r2 = run_pg(["bash", "-lc", test_cmd], cwd=td, timeout=15.0, env=clean_sandbox_env())
                    if r2.returncode != 0:
                        return False, f"pytest-rc-{r2.returncode}", pre_rc
                except subprocess.TimeoutExpired:
                    return False, "timeout-15s", pre_rc
            return True, "ok", pre_rc

        ok1, reason1, pre_rc = run_single_probe(check_pre=True)
        if not ok1:
            return None, reason1, pre_rc
        # Determinism check: re-run in a second fresh sandbox to reject flaky/race-prone solutions (P1-5)
        ok2, reason2, _ = run_single_probe(check_pre=False)
        if not ok2:
            return None, f"flaky-2nd-pass:{reason2}", pre_rc

        return {
            "id": f"{dataset_id}:{tid}",
            "officialId": tid,
            "datasetId": dataset_id,
            "category": "terminal",
            "domain": "coding",
            "title": f"{dataset_id}: {tid}",
            "language": "bash",
            "difficulty": "hard",
            "sourceUrl": repo_url.removesuffix(".git"),
            "kind": "terminal-script",
            "payload": {
                "instruction": instruction[:2600],
                "envTarB64": env_tar_b64,
                "solveScript": solve_sh,
                "testFiles": test_files,
                "testCommand": test_cmd,
            },
        }, "ok", pre_rc

    verified: list[dict[str, Any]] = []
    verified_pre_rcs: list[int] = []
    skips: Counter[str] = Counter()
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for task, reason, pre_rc in ex.map(probe_one, task_dirs):
            if task:
                verified.append(task)
                verified_pre_rcs.append(pre_rc)
            else:
                skips[reason] += 1

    c5: dict[str, Any] | None = None
    if verified:
        c5 = {
            "taskId": verified[0]["id"],
            "corruptedExitCode": verified_pre_rcs[0],
            "falsificationPassed": verified_pre_rcs[0] != 0,
            "detail": "Every verified Terminal-Bench task failed official pytest before solve.sh and passed 2 consecutive fresh sandbox runs after solve.sh",
        }

    return verified, {
        "datasetId": dataset_id,
        "totalUpstream": len(task_dirs),
        "verifiedCount": len(verified),
        "skippedCount": sum(skips.values()),
        "skipReasons": dict(skips),
        "upstreamRef": f"{repo_url}@{tag or 'HEAD'}/{subdir}",
        "c5Falsification": c5,
    }


# =============================================================================
# 13. SWE-bench Verified (Pure-Python Repos Using Read-Only Local Git Mirrors)
# =============================================================================

PURE_PY_SWE_REPOS = {
    "psf/requests",
    "pallets/flask",
    "pytest-dev/pytest",
    "pylint-dev/pylint",
    "sympy/sympy",
    "django/django",
    "sphinx-doc/sphinx",
    "pydata/xarray",
    "mwaskom/seaborn",
}


def extract_patched_files(diff_text: str) -> list[str]:
    files = re.findall(r"^diff --git a/(.+?) b/", diff_text, re.M)
    return list(dict.fromkeys(files))


def build_swe_test_command(repo: str, fail_to_pass: list[str], test_patch: str = "") -> str | None:
    if repo == "django/django":
        test_files = extract_patched_files(test_patch)
        mods = [
            f.removeprefix("tests/").removesuffix(".py").replace("/", ".")
            for f in test_files
            if f.startswith("tests/") and f.endswith(".py")
        ]
        if not mods:
            return None
        return f"PYTHONPATH=. python3 tests/runtests.py --parallel=1 -v 0 {' '.join(shlex.quote(m) for m in mods[:2])}"
    if repo == "sympy/sympy":
        tfiles = [f for f in extract_patched_files(test_patch) if f.endswith(".py")]
        if not tfiles:
            return None
        kexpr = " or ".join(str(t) for t in fail_to_pass[:6])
        return f"PYTHONPATH=src:. python3 -m pytest -q {' '.join(shlex.quote(f) for f in tfiles[:2])} -k {shlex.quote(kexpr)}"
    py_path = "." if repo == "pytest-dev/pytest" else "src:."
    targets = " ".join(shlex.quote(str(t)) for t in fail_to_pass[:6])
    return f"PYTHONPATH={py_path} python3 -m pytest -q {targets}"


def sync_swe_bench_verified(limit: int, cache_dir: Path, swe_repos_dir: Path, workers: int) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    rows = fetch_hf_rows("princeton-nlp/SWE-bench_Verified", "default", "test", limit=500, cache_dir=cache_dir)
    # Interleave newest commits across all pure-Python repos so modern Python 3.11+ tasks across
    # sympy, xarray, seaborn, requests, pytest, etc. are probed instead of only the oldest Django rows.
    repo_priority = [
        "sympy/sympy",
        "pydata/xarray",
        "mwaskom/seaborn",
        "psf/requests",
        "pytest-dev/pytest",
        "pallets/flask",
        "pylint-dev/pylint",
        "sphinx-doc/sphinx",
        "django/django",
    ]
    by_repo: dict[str, list[dict[str, Any]]] = {r: [] for r in repo_priority}
    for row in rows:
        repo = str(row.get("repo") or "")
        if repo in by_repo:
            by_repo[repo].append(row)
    for lst in by_repo.values():
        lst.reverse()  # newest issue/PR numbers first!
    interleaved: list[dict[str, Any]] = []
    max_len = max((len(v) for v in by_repo.values()), default=0)
    for i in range(max_len):
        for repo in repo_priority:
            if i < len(by_repo[repo]):
                interleaved.append(by_repo[repo][i])
    pure_rows = interleaved[: min(len(interleaved), max(limit, 160))]

    available_mirrors = {
        p.name.removesuffix(".git").replace("__", "/")
        for p in (swe_repos_dir.iterdir() if swe_repos_dir.is_dir() else [])
        if p.name.endswith(".git")
    }
    if not available_mirrors:
        return [], {
            "datasetId": "swe-bench-verified",
            "totalUpstream": len(pure_rows),
            "verifiedCount": 0,
            "skippedCount": len(pure_rows),
            "skipReasons": {f"no-git-mirrors-in:{swe_repos_dir}": len(pure_rows)},
            "upstreamRef": "princeton-nlp/SWE-bench_Verified@test",
            "error": f"No bare git mirrors found under {swe_repos_dir}. Pre-cache pure-Python repos (e.g. psf__requests.git, pallets__flask.git, sympy__sympy.git) or run inside sandbox-heavy image.",
        }

    def probe_one(row: dict[str, Any]) -> tuple[dict[str, Any] | None, str, int]:
        repo = str(row.get("repo") or "")
        if repo not in available_mirrors:
            return None, f"mirror-not-cached:{repo}", 0
        iid = str(row.get("instance_id") or "")
        base_commit = str(row.get("base_commit") or "")
        patch = str(row.get("patch") or "")
        test_patch = str(row.get("test_patch") or "")
        problem = str(row.get("problem_statement") or "")
        f2p_raw = row.get("FAIL_TO_PASS") or "[]"
        try:
            f2p = json.loads(f2p_raw) if isinstance(f2p_raw, str) else list(f2p_raw)
        except Exception:
            f2p = []
        if not f2p or not patch or not test_patch:
            return None, "missing-patch-or-f2p", 0

        test_cmd = build_swe_test_command(repo, f2p, test_patch)
        if not test_cmd:
            return None, f"{repo}:no-test-target", 0

        mirror = swe_repos_dir / f"{repo.replace('/', '__')}.git"
        pre_rc = 0
        with tempfile.TemporaryDirectory(prefix="mllm-swe-") as td:
            try:
                r0 = run_pg(["git", "-c", "safe.directory=*", "clone", "--shared", "--no-checkout", str(mirror), td], cwd=td, timeout=20.0, env=clean_sandbox_env())
                if r0.returncode != 0:
                    return None, f"clone-rc-{r0.returncode}", 0
                r1 = run_pg(["git", "-c", "safe.directory=*", "checkout", "--quiet", base_commit], cwd=td, timeout=20.0, env=clean_sandbox_env())
                if r1.returncode != 0:
                    return None, f"checkout-rc-{r1.returncode}", 0
                (Path(td) / ".t.patch").write_text(test_patch, encoding="utf8")
                (Path(td) / ".f.patch").write_text(patch, encoding="utf8")
                r2 = run_pg(["git", "-c", "safe.directory=*", "apply", "--whitespace=nowarn", ".t.patch"], cwd=td, timeout=10.0, env=clean_sandbox_env())
                if r2.returncode != 0:
                    return None, "test-patch-apply-fail", 0
                # 1) C5 pre-fix check: MUST FAIL BEFORE GOLD PATCH!
                pre = run_pg(["bash", "-lc", test_cmd], cwd=td, timeout=20.0, env=clean_sandbox_env())
                pre_rc = pre.returncode
                if pre_rc == 0:
                    return None, "unexpected-pass-before-patch", 0
                # 2) Apply official gold patch -> MUST PASS!
                r3 = run_pg(["git", "-c", "safe.directory=*", "apply", "--whitespace=nowarn", ".f.patch"], cwd=td, timeout=10.0, env=clean_sandbox_env())
                if r3.returncode != 0:
                    return None, "gold-patch-apply-fail", pre_rc
                post = run_pg(["bash", "-lc", test_cmd], cwd=td, timeout=25.0, env=clean_sandbox_env())
                if post.returncode != 0:
                    return None, f"post-patch-rc-{post.returncode}", pre_rc
            except subprocess.TimeoutExpired:
                return None, "timeout", pre_rc

        return {
            "id": f"swe-bench-verified:{iid}",
            "officialId": iid,
            "datasetId": "swe-bench-verified",
            "category": "swe-repo",
            "domain": "coding",
            "title": f"SWE-bench Verified: {iid}",
            "language": "python",
            "difficulty": str(row.get("difficulty") or "hard"),
            "sourceUrl": "https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified",
            "kind": "swe-patch",
            "payload": {
                "repo": repo,
                "baseCommit": base_commit,
                "problemStatement": problem[:2600],
                "testPatch": test_patch,
                "goldPatch": patch,
                "testCommand": test_cmd,
                "patchedFiles": extract_patched_files(patch),
            },
        }, "ok", pre_rc

    verified: list[dict[str, Any]] = []
    verified_pre_rcs: list[int] = []
    skips: Counter[str] = Counter()
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for task, reason, pre_rc in ex.map(probe_one, pure_rows):
            if task:
                verified.append(task)
                verified_pre_rcs.append(pre_rc)
            else:
                skips[reason] += 1

    c5: dict[str, Any] | None = None
    if verified:
        # Every single verified SWE task ALREADY proved FAIL before gold_patch and PASS after gold_patch!
        c5 = {
            "taskId": verified[0]["id"],
            "corruptedExitCode": verified_pre_rcs[0],
            "falsificationPassed": verified_pre_rcs[0] != 0,
            "detail": "Every verified SWE-bench task failed FAIL_TO_PASS before gold_patch and passed strictly after gold_patch",
        }

    return verified, {
        "datasetId": "swe-bench-verified",
        "totalUpstream": len(pure_rows),
        "verifiedCount": len(verified),
        "skippedCount": sum(skips.values()),
        "skipReasons": dict(skips),
        "upstreamRef": "princeton-nlp/SWE-bench_Verified@test",
        "c5Falsification": c5,
    }


def resolve_selected_datasets(args: argparse.Namespace) -> list[str]:
    all_ids = list(DATASET_CATALOG.keys())
    if args.datasets:
        parts = [p.strip() for p in args.datasets.split(",") if p.strip()]
        if "all" in parts:
            selected = all_ids
        else:
            invalid = [p for p in parts if p not in DATASET_CATALOG]
            if invalid:
                raise SystemExit(f"Unknown dataset(s): {', '.join(invalid)}. Valid: {', '.join(all_ids)}")
            selected = list(dict.fromkeys(parts))
    elif args.profile == "coding":
        selected = [k for k, v in DATASET_CATALOG.items() if v["domain"] == "coding"]
    elif args.profile == "non-coding":
        selected = [k for k, v in DATASET_CATALOG.items() if v["domain"] == "non-coding"]
    else:
        selected = all_ids

    if args.categories:
        cats = {c.strip() for c in args.categories.split(",") if c.strip()}
        valid_cats = {v["category"] for v in DATASET_CATALOG.values()}
        invalid_c = cats - valid_cats
        if invalid_c:
            raise SystemExit(f"Unknown category(s): {', '.join(sorted(invalid_c))}. Valid: {', '.join(sorted(valid_cats))}")
        selected = [d for d in selected if DATASET_CATALOG[d]["category"] in cats]
    return selected


def main() -> None:
    parser = argparse.ArgumentParser(description="Selectable Public Dataset Sync & C5 Verification CLI for @dinkerlay/mock-llm")
    parser.add_argument("--list", action="store_true", help="List all selectable public datasets and exit")
    parser.add_argument("--datasets", default="", help="Comma-separated dataset IDs to sync (or 'all')")
    parser.add_argument("--categories", default="", help="Comma-separated categories to sync")
    parser.add_argument("--profile", default="balanced", choices=["balanced", "coding", "non-coding", "full"], help="Preset dataset profile")
    parser.add_argument("--limit-per-dataset", type=int, default=0, help="Optional max tasks to probe per dataset (0 = dataset default)")
    parser.add_argument("--out-dir", default=str(DEFAULT_OUT_DIR), help="Catalog output directory")
    parser.add_argument("--cache-dir", default=str(DEFAULT_CACHE_DIR), help="Download cache directory")
    parser.add_argument("--swe-repos-dir", default="/opt/swe-repos", help="Directory containing bare SWE-bench git mirrors")
    parser.add_argument("--workers", type=int, default=6, help="Parallel probe workers")
    args = parser.parse_args()

    if args.list:
        print(f"{'DATASET ID':24s} {'CATEGORY':17s} {'DOMAIN':11s} {'LICENSE':12s} {'DEFAULT_CAP'}")
        print("-" * 80)
        for did, meta in DATASET_CATALOG.items():
            print(f"{did:24s} {meta['category']:17s} {meta['domain']:11s} {meta['license']:12s} {meta['default_limit']}")
        return

    out_dir = Path(args.out_dir)
    cache_dir = Path(args.cache_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    cache_dir.mkdir(parents=True, exist_ok=True)

    manifest_path = out_dir / "manifest.json"
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text(encoding="utf8"))
    else:
        manifest = {"schemaVersion": 1, "generatedAt": "", "datasets": {}}

    selected = resolve_selected_datasets(args)
    print(f"[mock-llm sync] syncing {len(selected)} selected dataset(s): {', '.join(selected)}")

    for did in selected:
        cap = args.limit_per_dataset if args.limit_per_dataset > 0 else DATASET_CATALOG[did]["default_limit"]
        print(f"\n==> [{did}] syncing & probing (limit={cap}) ...")
        try:
            if did == "convfinqa":
                tasks, summary = sync_convfinqa(cap, cache_dir, args.workers)
            elif did == "docfinqa":
                tasks, summary = sync_docfinqa(cap, cache_dir)
            elif did == "scicode":
                tasks, summary = sync_scicode(cap, cache_dir)
            elif did == "ds-1000":
                tasks, summary = sync_ds1000(cap, cache_dir, args.workers)
            elif did == "design2code":
                tasks, summary = sync_design2code(cap, cache_dir, args.workers)
            elif did == "hotpotqa":
                tasks, summary = sync_hotpotqa(cap, cache_dir, args.workers)
            elif did == "deepresearch-9k":
                tasks, summary = sync_deepresearch_9k(cap, cache_dir, args.workers)
            elif did == "aa-lcr":
                tasks, summary = sync_aa_lcr(cap, cache_dir, args.workers)
            elif did == "bigcodebench":
                tasks, summary = sync_bigcodebench(cap, cache_dir, args.workers)
            elif did in ("humaneval-plus", "mbpp-plus"):
                tasks, summary = sync_evalplus(did, cap, cache_dir, args.workers)
            elif did == "aider-polyglot":
                tasks, summary = sync_aider_polyglot(cap, cache_dir, args.workers)
            elif did in TBENCH_REPOS:
                tasks, summary = sync_terminal_bench(did, cap, cache_dir, args.workers)
            elif did == "swe-bench-verified":
                tasks, summary = sync_swe_bench_verified(cap, cache_dir, Path(args.swe_repos_dir), args.workers)
            else:
                raise ValueError(f"No sync handler for {did}")

            data_file = f"{did}.json.gz"
            if tasks:
                with gzip.open(out_dir / data_file, "wt", encoding="utf8") as f:
                    json.dump({"datasetId": did, "tasks": tasks}, f)
            elif (out_dir / data_file).exists():
                (out_dir / data_file).unlink()
            summary["dataFile"] = data_file
            summary["syncedAt"] = datetime.now(timezone.utc).isoformat()
            manifest["datasets"][did] = summary
            c5_ok = bool((summary.get("c5Falsification") or {}).get("falsificationPassed"))
            print(
                f"    DONE [{did}]: verified={summary['verifiedCount']}/{summary['totalUpstream']} "
                f"(skipped={summary['skippedCount']}, C5={'PASS' if c5_ok else 'N/A'})"
            )
            if summary.get("skipReasons"):
                top3 = sorted(summary["skipReasons"].items(), key=lambda kv: -kv[1])[:3]
                print(f"    top skip reasons: {top3}")
        except Exception as err:
            print(f"    ERROR [{did}]: {err}")
            manifest["datasets"][did] = {
                "datasetId": did,
                "totalUpstream": 0,
                "verifiedCount": 0,
                "skippedCount": 0,
                "skipReasons": {},
                "dataFile": f"{did}.json.gz",
                "syncedAt": datetime.now(timezone.utc).isoformat(),
                "error": str(err),
            }

        manifest["generatedAt"] = datetime.now(timezone.utc).isoformat()
        manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf8")

    total_v = sum(int(v.get("verifiedCount", 0)) for v in manifest["datasets"].values())
    print(f"\n[mock-llm sync] complete! Manifest: {manifest_path} | Total verified multi-turn scenarios: {total_v}")


if __name__ == "__main__":
    main()

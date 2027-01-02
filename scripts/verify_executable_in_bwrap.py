#!/usr/bin/env python3
"""
End-to-end bwrap verifier for `sandbox-executable.jsonl.gz`.

Replays every trace's native DSH tool calls (`write`, `edit`, `read`, `glob`, `grep`, `bash`)
inside an isolated per-trace tenant workspace (`$USERS_ROOT/<tid>/workspace/default`) executing
all `bash` commands through the real `bwrap-runner.sh` (`--unshare-net`, per-user `/tmp`,
per-user `/opt/user-env`).

Usage (typically invoked inside a `dsh-sandbox-heavy:v2` container with `--cap-add SYS_ADMIN --cap-add NET_ADMIN --security-opt seccomp=unconfined`):
  python3 scripts/verify_executable_in_bwrap.py \
    --catalog data/catalog/sandbox-executable.jsonl.gz \
    --bwrap /app/packages/sandbox/scripts/bwrap-runner.sh \
    [--sample-per-archetype 1 | --all] [--workers 4]
"""

from __future__ import annotations

import argparse
import concurrent.futures
import glob as pyglob
import gzip
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any


def resolve_ws_path(cwd: Path, rel: str) -> Path:
    p = (cwd / rel).resolve()
    cwd_res = cwd.resolve()
    if p != cwd_res and cwd_res not in p.parents:
        raise ValueError(f"Path escapes workspace: {rel}")
    return p


def run_trace(
    tr: dict[str, Any],
    bwrap_script: str,
    tmp_root: Path,
) -> dict[str, Any]:
    tid = re.sub(r"[^a-zA-Z0-9_-]", "_", tr["id"])[:64]
    users_root = tmp_root / f"u_{tid}"
    user_ws = users_root / "tenant" / "workspace"
    cwd = user_ws / "default"
    cwd.mkdir(parents=True, exist_ok=True)

    env = os.environ.copy()
    env["DSH_USERS_ROOT"] = str(users_root)
    env["DSH_HOME"] = str(tmp_root)
    env["DSH_SANDBOX_ALLOW_NETWORK"] = "false"

    bash_total = 0
    bash_ok = 0
    tdd_expected_fail = 0
    unexpected_failures: list[str] = []
    t0 = time.perf_counter()

    try:
        for step_idx, st in enumerate(tr["steps"]):
            for tc in st.get("toolCalls", []):
                name = tc["name"]
                args = json.loads(tc["arguments"]) if isinstance(tc["arguments"], str) else tc["arguments"]

                if name == "write":
                    target = resolve_ws_path(cwd, args["path"])
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_text(args["content"], encoding="utf-8")

                elif name == "read":
                    target = resolve_ws_path(cwd, args["path"])
                    if not target.is_file():
                        unexpected_failures.append(f"step={step_idx} read missing file: {args['path']}")

                elif name == "edit":
                    target = resolve_ws_path(cwd, args["path"])
                    if not target.is_file():
                        unexpected_failures.append(f"step={step_idx} edit missing file: {args['path']}")
                    else:
                        txt = target.read_text(encoding="utf-8")
                        old_s = args["old_string"]
                        new_s = args["new_string"]
                        if old_s not in txt:
                            unexpected_failures.append(
                                f"step={step_idx} edit old_string not found in {args['path']}: {old_s[:60]!r}"
                            )
                        else:
                            target.write_text(txt.replace(old_s, new_s, 1), encoding="utf-8")

                elif name == "glob":
                    _ = pyglob.glob(str(cwd / args["pattern"]), recursive=True)

                elif name == "grep":
                    target = resolve_ws_path(cwd, args["path"])
                    if not target.exists():
                        unexpected_failures.append(f"step={step_idx} grep missing path: {args['path']}")

                elif name == "bash":
                    bash_total += 1
                    cmd_str = args["command"]
                    proc = subprocess.run(
                        [
                            "sh",
                            bwrap_script,
                            "--bind",
                            str(user_ws),
                            str(user_ws),
                            "--",
                            "bash",
                            "-c",
                            cmd_str,
                        ],
                        cwd=str(cwd),
                        env=env,
                        capture_output=True,
                        text=True,
                        timeout=60,
                    )
                    is_intentional_tdd_red = (
                        ":py-tdd-" in tr["id"]
                        and step_idx == 4
                        and cmd_str.startswith("pytest -q ")
                    )
                    if proc.returncode == 0:
                        if is_intentional_tdd_red:
                            unexpected_failures.append(f"step={step_idx} expected TDD red exit 1 but got 0")
                        else:
                            bash_ok += 1
                    elif proc.returncode == 1 and is_intentional_tdd_red:
                        tdd_expected_fail += 1
                    else:
                        err_snip = (proc.stderr or proc.stdout).strip().replace("\n", " | ")[:220]
                        unexpected_failures.append(
                            f"step={step_idx} bash exit={proc.returncode} cmd={cmd_str[:80]!r} err={err_snip!r}"
                        )
    finally:
        shutil.rmtree(users_root, ignore_errors=True)

    return {
        "id": tr["id"],
        "category": tr["category"],
        "bash_total": bash_total,
        "bash_ok": bash_ok,
        "tdd_expected_fail": tdd_expected_fail,
        "unexpected_failures": unexpected_failures,
        "elapsed_sec": round(time.perf_counter() - t0, 2),
    }


PATH_OR_COMMAND_ARG_KEYS = {
    "path",
    "file_path",
    "filePath",
    "target_path",
    "old_path",
    "new_path",
    "directory",
    "cwd",
    "workdir",
    "pattern",
    "command",
    "cmd",
}


def isolate_text(text: str, sid_tag: str, turn_num: int, content_only: bool = False) -> str:
    turn_prefix = f"t{turn_num:04d}"
    work_pat = (
        r"(?<![a-zA-Z0-9_/-])(\./)?(work_[a-z0-9_]+)(?=/)"
        if content_only
        else r"(?<![a-zA-Z0-9_/-])(\./)?(work_[a-z0-9_]+)"
    )
    out = re.sub(
        work_pat,
        lambda m: f"{m.group(1) or ''}bench_runs/{sid_tag}/{turn_prefix}_{m.group(2)}",
        text,
    )
    out = re.sub(
        r"(?<![a-zA-Z0-9_-])/tmp/dsh_([a-zA-Z0-9_.-]+)",
        lambda m: m.group(0) if m.group(0).startswith(f"/tmp/dsh_{sid_tag}_") else f"/tmp/dsh_{sid_tag}_{turn_prefix}_{m.group(1)}",
        out,
    )
    out = re.sub(
        r"(?<![a-zA-Z0-9_-])dsh[-_]cli[-_]([a-zA-Z0-9_-]+)",
        lambda m: m.group(0) if m.group(0).startswith(f"dsh-cli-{sid_tag}-") else f"dsh-cli-{sid_tag}-{turn_prefix}-{m.group(1)}",
        out,
    )
    return out


def isolate_value(val: Any, sid_tag: str, turn_num: int, key_name: str | None = None) -> Any:
    if isinstance(val, str):
        content_only = key_name is not None and key_name not in PATH_OR_COMMAND_ARG_KEYS
        return isolate_text(val, sid_tag, turn_num, content_only=content_only)
    if isinstance(val, list):
        return [isolate_value(v, sid_tag, turn_num, key_name=key_name) for v in val]
    if isinstance(val, dict):
        return {k: isolate_value(v, sid_tag, turn_num, key_name=k) for k, v in val.items()}
    return val


def run_multi_turn_session(
    session_idx: int,
    traces: list[dict[str, Any]],
    turns: int,
    bwrap_script: str,
    shared_users_root: Path,
) -> dict[str, Any]:
    sid_tag = f"sess{session_idx:04x}"
    user_ws = shared_users_root / "tenant" / "workspace"
    cwd = user_ws / "default"
    cwd.mkdir(parents=True, exist_ok=True)

    env = os.environ.copy()
    env["DSH_USERS_ROOT"] = str(shared_users_root)
    env["DSH_HOME"] = str(shared_users_root.parent)
    env["DSH_SANDBOX_ALLOW_NETWORK"] = "false"

    bash_total = 0
    bash_ok = 0
    tdd_expected_fail = 0
    unexpected_failures: list[str] = []
    t0 = time.perf_counter()

    for turn in range(1, turns + 1):
        tr = traces[(turn - 1 + session_idx) % len(traces)]
        for step_idx, st in enumerate(tr["steps"]):
            for tc in st.get("toolCalls", []):
                name = tc["name"]
                raw_args = json.loads(tc["arguments"]) if isinstance(tc["arguments"], str) else tc["arguments"]
                args = isolate_value(raw_args, sid_tag, turn)
                if name == "write":
                    target = resolve_ws_path(cwd, args["path"])
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_text(args["content"], encoding="utf-8")
                elif name == "read":
                    target = resolve_ws_path(cwd, args["path"])
                    if not target.is_file():
                        unexpected_failures.append(f"t={turn} step={step_idx} read missing: {args['path']}")
                elif name == "edit":
                    target = resolve_ws_path(cwd, args["path"])
                    if not target.is_file():
                        unexpected_failures.append(f"t={turn} step={step_idx} edit missing: {args['path']}")
                    else:
                        txt = target.read_text(encoding="utf-8")
                        if args["old_string"] not in txt:
                            unexpected_failures.append(f"t={turn} step={step_idx} old_string missing in {args['path']}")
                        else:
                            target.write_text(txt.replace(args["old_string"], args["new_string"], 1), encoding="utf-8")
                elif name == "glob":
                    _ = pyglob.glob(str(cwd / args["pattern"]), recursive=True)
                elif name == "grep":
                    target = resolve_ws_path(cwd, args["path"])
                    if not target.exists():
                        unexpected_failures.append(f"t={turn} step={step_idx} grep missing: {args['path']}")
                elif name == "bash":
                    bash_total += 1
                    cmd_str = args["command"]
                    proc = subprocess.run(
                        ["sh", bwrap_script, "--bind", str(user_ws), str(user_ws), "--", "bash", "-c", cmd_str],
                        cwd=str(cwd),
                        env=env,
                        capture_output=True,
                        text=True,
                        timeout=60,
                    )
                    is_intentional_tdd_red = (
                        ":py-tdd-" in tr["id"] and step_idx == 4 and cmd_str.startswith("pytest -q ")
                    )
                    if proc.returncode == 0 and not is_intentional_tdd_red:
                        bash_ok += 1
                    elif proc.returncode == 1 and is_intentional_tdd_red:
                        tdd_expected_fail += 1
                    else:
                        err_snip = (proc.stderr or proc.stdout).strip().replace("\n", " | ")[:200]
                        unexpected_failures.append(
                            f"t={turn} step={step_idx} exit={proc.returncode} cmd={cmd_str[:70]!r} err={err_snip!r}"
                        )

    return {
        "id": f"multi-turn-session-{session_idx}",
        "category": "multi-turn",
        "bash_total": bash_total,
        "bash_ok": bash_ok,
        "tdd_expected_fail": tdd_expected_fail,
        "unexpected_failures": unexpected_failures,
        "elapsed_sec": round(time.perf_counter() - t0, 2),
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--catalog", required=True)
    ap.add_argument("--bwrap", required=True)
    ap.add_argument("--sample-per-archetype", type=int, default=0, help="0 = run ALL traces")
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--multi-turn", type=int, default=0, help="If >0, run N consecutive isolated turns per concurrent session inside a shared tenant workspace")
    ap.add_argument("--concurrent", type=int, default=2, help="Concurrent sessions sharing one tenant workspace in --multi-turn mode")
    args = ap.parse_args()

    traces: list[dict[str, Any]] = []
    with gzip.open(args.catalog, "rt", encoding="utf-8") as gz:
        for line in gz:
            if line.strip():
                traces.append(json.loads(line))

    if args.sample_per_archetype > 0:
        selected: list[dict[str, Any]] = []
        by_arch: dict[str, int] = {}
        for tr in traces:
            # exec:<cat>:<arch>-01-...
            parts = tr["id"].split(":")
            arch = re.sub(r"-\d{2}-.*$", "", parts[2]) if len(parts) >= 3 else tr["id"]
            if by_arch.get(arch, 0) < args.sample_per_archetype:
                by_arch[arch] = by_arch.get(arch, 0) + 1
                selected.append(tr)
        traces = selected

    tmp_root = Path(tempfile.mkdtemp(prefix="dsh-verify-bwrap-"))
    t0 = time.perf_counter()
    results: list[dict[str, Any]] = []
    try:
        if args.multi_turn > 0:
            shared_users_root = tmp_root / "shared_tenant"
            with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.concurrent)) as ex:
                futs = [
                    ex.submit(run_multi_turn_session, i, traces, args.multi_turn, args.bwrap, shared_users_root)
                    for i in range(max(1, args.concurrent))
                ]
                for fut in concurrent.futures.as_completed(futs):
                    results.append(fut.result())
        else:
            with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.workers)) as ex:
                futs = [ex.submit(run_trace, tr, args.bwrap, tmp_root) for tr in traces]
                for fut in concurrent.futures.as_completed(futs):
                    results.append(fut.result())
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)

    results.sort(key=lambda r: r["id"])
    total_bash = sum(r["bash_total"] for r in results)
    total_ok = sum(r["bash_ok"] for r in results)
    total_tdd = sum(r["tdd_expected_fail"] for r in results)
    failed_traces = [r for r in results if r["unexpected_failures"]]
    wall = round(time.perf_counter() - t0, 2)
    ok_pct = (total_ok / total_bash * 100.0) if total_bash else 0.0
    valid_pct = ((total_ok + total_tdd) / total_bash * 100.0) if total_bash else 0.0

    print(
        f"\n=== REAL BWRAP VERIFICATION SUMMARY ({wall}s wall, workers={args.workers}, multi_turn={args.multi_turn}) ===\n"
        f"Runs verified   : {len(results)} (passed={len(results) - len(failed_traces)}, failed={len(failed_traces)})\n"
        f"Bash commands   : {total_bash} | exit=0: {total_ok} ({ok_pct:.2f}%) | intentional TDD red exit=1: {total_tdd} | valid: {valid_pct:.2f}%"
    )
    if failed_traces:
        print("\nUNEXPECTED FAILURES:")
        for r in failed_traces[:20]:
            print(f"  - {r['id']}:")
            for msg in r["unexpected_failures"][:5]:
                print(f"      {msg}")
        raise SystemExit(1)
    print("ALL VERIFIED TRACES PASSED 100% CLEANLY INSIDE REAL AIR-GAPPED BWRAP!")


if __name__ == "__main__":
    main()

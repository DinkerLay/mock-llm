#!/usr/bin/env python3
"""
Deterministic generator for `@dinkerlay/mock-llm`'s `sandbox-executable` dataset
(`data/catalog/sandbox-executable.jsonl.gz`).

Generates 210 richly parameterized, 100% offline, self-bootstrapping native DSH
trajectories across all 7 scenario categories (`coding-terminal`, `finance-docs`,
`workplace-office`, `tool-orchestration`, `writing-content`, `search-swarm`,
`social-safety`) and all 3 depth tiers (`short`, `medium`, `long`).

Every trajectory:
  - Uses ONLY relative workspace paths (`work_<slug>/...`) + per-user persistent
    `/tmp/...` + `/opt/user-env/...` so it executes cleanly inside `bwrap` (`--unshare-net`).
  - Exercises genuine compute, compilers (`g++`, `esbuild`), `pytest` TDD loops,
    HTML/CSS/TS bundling, `numpy`/`scipy`/`pandas`/`sklearn`/`matplotlib`,
    `.xlsx`/`.docx`/`.pptx`/`.pdf`/`pdftoppm`/`fitz`/`pdfplumber`, `sqlite3`,
    `git`/`rg`/`jq`, persistent `/tmp` scripts, and `/opt/user-env` CLI continuity.
  - Is verifiable end-to-end inside the real `dsh-sandbox-heavy:v2` image via
    `scripts/verify_executable_in_bwrap.py`.
"""

from __future__ import annotations

import datetime as dt
import gzip
import json
import os
from pathlib import Path
from typing import Any


REPO_ROOT = Path(__file__).resolve().parent.parent
CATALOG_DIR = REPO_ROOT / "data" / "catalog"
OUT_FILE = CATALOG_DIR / "sandbox-executable.jsonl.gz"
MANIFEST_FILE = CATALOG_DIR / "manifest.json"


def step(
    reasoning: str,
    content: str,
    tool_calls: list[dict[str, Any]] | None = None,
    finish_reason: str | None = None,
) -> dict[str, Any]:
    tcs = []
    for tc in tool_calls or []:
        args = tc["arguments"]
        if not isinstance(args, str):
            args = json.dumps(args, ensure_ascii=False)
        tcs.append({"name": tc["name"], "arguments": args})
    fr = finish_reason or ("tool_calls" if tcs else "stop")
    return {
        "reasoning": reasoning,
        "content": content,
        "toolCalls": tcs,
        "finishReason": fr,
    }


def tc_bash(command: str, description: str = "") -> dict[str, Any]:
    args: dict[str, Any] = {"command": command}
    if description:
        args["description"] = description
    return {"name": "bash", "arguments": args}


def tc_write(path: str, content: str) -> dict[str, Any]:
    return {"name": "write", "arguments": {"path": path, "content": content}}


def tc_read(path: str) -> dict[str, Any]:
    return {"name": "read", "arguments": {"path": path}}


def tc_edit(path: str, old_string: str, new_string: str) -> dict[str, Any]:
    return {
        "name": "edit",
        "arguments": {"path": path, "old_string": old_string, "new_string": new_string},
    }


def tc_glob(pattern: str) -> dict[str, Any]:
    return {"name": "glob", "arguments": {"pattern": pattern}}


def tc_grep(pattern: str, path: str) -> dict[str, Any]:
    return {"name": "grep", "arguments": {"pattern": pattern, "path": path}}


def classify_depth(step_count: int) -> str:
    if step_count <= 7:
        return "short"
    if step_count <= 13:
        return "medium"
    return "long"


def make_trace(
    trace_id: str,
    task_id: str,
    category: str,
    title: str,
    initial_prompt: str,
    steps: list[dict[str, Any]],
) -> dict[str, Any]:
    tools = sorted({tc["name"] for s in steps for tc in s["toolCalls"]})
    total_chars = sum(
        len(s["reasoning"]) + len(s["content"]) + sum(len(tc["arguments"]) for tc in s["toolCalls"])
        for s in steps
    )
    return {
        "schemaVersion": 2,
        "id": trace_id,
        "taskId": task_id,
        "datasetId": "sandbox-executable",
        "category": category,
        "depthTier": classify_depth(len(steps)),
        "license": "MIT",
        "title": title,
        "sourceUrl": "https://github.com/DinkerLay/mock-llm",
        "sourceModel": "deepseek-v4.1-flash-executable",
        "initialPrompt": initial_prompt,
        "steps": steps,
        "toolNames": tools,
        "totalTokens": max(1000, int(total_chars / 3.5) * 4),
    }


def pad_think(topic: str, detail: str, rounds: int = 3) -> str:
    """Generates concise, authentic multi-paragraph engineering reasoning (~180-360 tokens)."""
    blocks = [
        f"Analyzing task objective for {topic}: {detail}",
        "Before modifying files or running heavy toolchains, I should make sure directory paths remain strictly workspace-relative and deterministic so concurrent sessions for the same tenant do not interfere with each other.",
        "I will inspect intermediate outputs, verify edge cases including empty/boundary inputs, and cross-check numerical or structural invariants before concluding.",
    ]
    return "\n\n".join(blocks[: max(1, min(rounds, len(blocks)))])


# ---------------------------------------------------------------------------
# Archetype 1 (15 variants): Python SWE TDD Bugfix + Persistent /tmp Benchmark
# Category: coding-terminal | Depth: medium (10 steps) | 1 intentional TDD red pytest
# ---------------------------------------------------------------------------
PY_TDD_DOMAINS = [
    ("lru_cache", "Bounded LRU Cache with TTL Eviction", 16, 4000),
    ("token_bucket", "Sliding Token Bucket Rate Limiter", 25, 5000),
    ("interval_merge", "Overlapping SLA Interval Merger", 32, 4500),
    ("dag_topo", "Deterministic Build DAG Topological Scheduler", 24, 3500),
    ("consistent_hash", "Consistent Hash Ring with Virtual Nodes", 64, 5000),
    ("trie_index", "Prefix Trie Autocomplete Ranker", 40, 4200),
    ("circuit_breaker", "Half-Open Sliding Window Circuit Breaker", 20, 4800),
    ("cron_matcher", "Cron Expression Next-Tick Evaluator", 12, 3600),
    ("semver_solver", "SemVer Range Constraint Resolver", 18, 3800),
    ("merkle_tree", "SHA-256 Merkle Proof Tree Builder", 32, 4400),
    ("ring_queue", "Bounded Ring Queue with Watermark Telemetry", 48, 5200),
    ("kv_wal", "Append-Only Write-Ahead Log Compactor", 28, 4600),
    ("bloom_filter", "Double-Hashed Bloom Filter Estimator", 64, 5500),
    ("ledger_engine", "Double-Entry Ledger Balance Reconciler", 30, 4100),
    ("job_scheduler", "Priority Fair-Share Task Queue", 36, 4900),
]


def build_arch1_py_tdd() -> list[dict[str, Any]]:
    traces = []
    for idx, (slug, label, cap, ops) in enumerate(PY_TDD_DOMAINS, 1):
        w = f"work_py_{idx:02d}_{slug}"
        tmp_script = f"/tmp/dsh_bench_py_{idx:02d}_{slug}.py"
        core_buggy = f'''"""Core module for {label}."""
from collections import OrderedDict
import hashlib


class Engine:
    def __init__(self, capacity: int = {cap}):
        if capacity < 1:
            raise ValueError("capacity must be >= 1")
        self.capacity = capacity
        self._items: OrderedDict[str, tuple[int, float]] = OrderedDict()
        self.hits = 0
        self.misses = 0

    def put(self, key: str, value: int, ts: float = 0.0) -> None:
        if key in self._items:
            self._items.move_to_end(key)
        self._items[key] = (value, ts)
        # Subtle off-by-one bug: allows capacity + 1 items before eviction
        if len(self._items) > self.capacity + 1:
            self._items.popitem(last=False)

    def get(self, key: str, now: float = 0.0, ttl: float = 60.0) -> int | None:
        entry = self._items.get(key)
        if entry is None:
            self.misses += 1
            return None
        val, ts = entry
        if ttl > 0 and (now - ts) > ttl:
            del self._items[key]
            self.misses += 1
            return None
        self._items.move_to_end(key)
        self.hits += 1
        return val

    def digest(self) -> str:
        raw = "|".join(f"{{k}}={{v[0]}}" for k, v in self._items.items())
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]

    def __len__(self) -> int:
        return len(self._items)
'''
        test_code = f'''import pathlib, sys
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from pkg.core import Engine


def test_capacity_eviction_exact():
    eng = Engine(capacity=3)
    for i in range(6):
        eng.put(f"k{{i}}", i * 10, ts=float(i))
    assert len(eng) == 3
    assert eng.get("k0", now=6.0) is None
    assert eng.get("k5", now=6.0) == 50


def test_ttl_expiry_and_lru_refresh():
    eng = Engine(capacity=2)
    eng.put("a", 1, ts=0.0)
    eng.put("b", 2, ts=1.0)
    assert eng.get("a", now=5.0, ttl=10.0) == 1
    eng.put("c", 3, ts=6.0)
    assert eng.get("b", now=6.0, ttl=10.0) is None
    assert eng.get("a", now=25.0, ttl=10.0) is None
    assert len(eng.digest()) == 16
'''
        bench_code = f'''import os, sys, time
sys.path.insert(0, os.path.abspath("{w}"))
from pkg.core import Engine

eng = Engine(capacity={cap})
t0 = time.perf_counter()
for i in range({ops}):
    eng.put(f"key_{{i % ({cap} * 3)}}", i, ts=float(i % 100))
    eng.get(f"key_{{(i * 7) % ({cap} * 3)}}", now=float(i % 100) + 2.0, ttl=50.0)
elapsed_ms = (time.perf_counter() - t0) * 1000.0
assert len(eng) <= {cap}
print(f"BENCH_OK slug={slug} ops={ops} hits={{eng.hits}} misses={{eng.misses}} digest={{eng.digest()}} ms={{elapsed_ms:.2f}}")
'''
        steps = [
            step(
                pad_think(label, "Inspect runtime environment and create isolated package layout."),
                f"Checking Python/pytest toolchain and initializing `{w}`.",
                [
                    tc_bash(f"mkdir -p {w}/pkg {w}/tests && python3 --version && pytest --version | head -n 1"),
                    tc_glob(f"{w}/**/*"),
                ],
            ),
            step(
                pad_think(label, "Write initial Engine implementation and package marker."),
                f"Creating `{w}/pkg/core.py` and `__init__.py`.",
                [
                    tc_write(f"{w}/pkg/__init__.py", "from .core import Engine\n__all__ = ['Engine']\n"),
                    tc_write(f"{w}/pkg/core.py", core_buggy),
                ],
            ),
            step(
                pad_think(label, "Write comprehensive pytest unit tests covering exact capacity bounds, LRU refresh, and TTL expiration."),
                f"Adding pytest test suite in `{w}/tests/test_{slug}.py`.",
                [tc_write(f"{w}/tests/test_{slug}.py", test_code)],
            ),
            step(
                pad_think(label, "Initialize a local git repo inside the project directory so we can track diffs cleanly."),
                "Initializing git repository and committing initial baseline.",
                [
                    tc_bash(
                        f"cd {w} && git init -q && git add . && git -c user.name='DSH Dev' -c user.email='dev@example.com' commit -qm 'init baseline' && git log --oneline -1"
                    )
                ],
            ),
            step(
                pad_think(label, "Run pytest to check whether our initial implementation passes all invariants."),
                "Running pytest baseline (expecting test feedback).",
                [tc_bash(f"pytest -q {w}/tests")],
            ),
            step(
                pad_think(label, "The test caught an off-by-one eviction bug (`> self.capacity + 1` instead of `> self.capacity`). Inspect and patch `core.py`."),
                "Inspecting `core.py` and fixing the off-by-one capacity eviction boundary.",
                [
                    tc_read(f"{w}/pkg/core.py"),
                    tc_edit(
                        f"{w}/pkg/core.py",
                        "        # Subtle off-by-one bug: allows capacity + 1 items before eviction\n        if len(self._items) > self.capacity + 1:",
                        "        if len(self._items) > self.capacity:",
                    ),
                ],
            ),
            step(
                pad_think(label, "Re-run pytest verbosely to confirm both eviction and TTL tests now pass."),
                "Re-running pytest after bugfix.",
                [tc_bash(f"pytest -v {w}/tests")],
            ),
            step(
                pad_think(label, "Write a micro-benchmark helper script into persistent `/tmp` to measure throughput across sequential commands."),
                f"Writing benchmark script to `{tmp_script}`.",
                [tc_bash(f"cat > {tmp_script} << 'PYEOF'\n{bench_code}PYEOF\nls -lh {tmp_script}")],
            ),
            step(
                pad_think(label, "Execute the `/tmp` benchmark script in a fresh bash invocation to verify cross-command `/tmp` persistence and check git diff."),
                "Running `/tmp` micro-benchmark and checking `git diff --stat`.",
                [
                    tc_bash(f"python3 {tmp_script}"),
                    tc_bash(f"cd {w} && git diff --stat && git status -s"),
                ],
            ),
            step(
                pad_think(label, "All unit tests, git diff verification, and micro-benchmarks passed cleanly."),
                f"Completed **{label}** (`{w}`): fixed the off-by-one capacity eviction bug in `pkg/core.py`, verified 100% green `pytest` pass, and executed `{ops}`-op throughput benchmark from persistent `{tmp_script}`.",
            ),
        ]
        traces.append(
            make_trace(
                trace_id=f"exec:coding-terminal:py-tdd-{idx:02d}-{slug}",
                task_id=f"exec-py-tdd-{idx:02d}-{slug}",
                category="coding-terminal",
                title=f"[SWE/Python TDD] {label}",
                initial_prompt=f"Implement and test a deterministic Python {label} under `{w}`, verify via pytest (fixing any boundary bugs), and benchmark {ops} operations via a helper script in `/tmp`.",
                steps=steps,
            )
        )
    return traces


# ---------------------------------------------------------------------------
# Archetype 2 (15 variants): C++17 Systems Compilation (`g++ -O2`), Tests & Benchmark
# Category: coding-terminal | Depth: medium (10 steps)
# ---------------------------------------------------------------------------
CPP_SYSTEMS_DOMAINS = [
    ("dijkstra_graph", "Weighted Dijkstra Shortest-Path Engine", 800, 12),
    ("fenwick_tree", "Binary Indexed Fenwick Range-Sum Tree", 60000, 17),
    ("matrix_tile", "Cache-Blocked Dense Matrix Multiplier", 112, 23),
    ("rle_codec", "Lossless Run-Length Binary Codec", 45000, 31),
    ("bloom_bitvec", "64-Bit SplitMix Bloom Bitvector", 50000, 41),
    ("crc32_stream", "Table-Driven IEEE CRC32 Streamer", 80000, 53),
    ("ring_buffer", "Lock-Free Style SPSC Ring Buffer", 70000, 61),
    ("radix_sort", "LSD 8-Bit Integer Radix Sorter", 65000, 71),
    ("lru_slab", "Fixed-Slab Intrusive Hash Index", 30000, 79),
    ("fft_signal", "Iterative Cooley-Tukey Signal Correlator", 16384, 83),
    ("astar_grid", "Grid A* Heuristic Path Planner", 900, 89),
    ("huffman_freq", "Canonical Prefix Frequency Coder", 55000, 97),
    ("trie_router", "Zero-Alloc HTTP Path Trie Matcher", 35000, 101),
    ("kalman_1d", "Recursive Kalman Telemetry Filter", 75000, 107),
    ("bsearch_idx", "Eytzinger Layout Binary Search Index", 60000, 113),
]


def build_arch2_cpp_systems() -> list[dict[str, Any]]:
    traces = []
    for idx, (slug, label, n_size, seed) in enumerate(CPP_SYSTEMS_DOMAINS, 1):
        w = f"work_cpp_{idx:02d}_{slug}"
        tmp_gen = f"/tmp/dsh_cpp_gen_{idx:02d}_{slug}.py"
        hpp = f'''#pragma once
#include <cstdint>
#include <vector>
#include <algorithm>
#include <numeric>

namespace dsh_sys {{

struct BenchResult {{
    uint64_t checksum;
    size_t count;
    int64_t min_val;
    int64_t max_val;
}};

inline uint64_t mix64(uint64_t x) {{
    x += 0x9e3779b97f4a7c15ULL;
    x = (x ^ (x >> 30)) * 0xbf58476d1ce4e5b9ULL;
    x = (x ^ (x >> 27)) * 0x94d049bb133111ebULL;
    return x ^ (x >> 31);
}}

inline BenchResult run_workload(const std::vector<int64_t>& data) {{
    if (data.empty()) return {{0, 0, 0, 0}};
    std::vector<int64_t> work = data;
    std::sort(work.begin(), work.end());
    uint64_t acc = 0x123456789abcdef0ULL;
    for (size_t i = 0; i < work.size(); ++i) {{
        acc ^= mix64(static_cast<uint64_t>(work[i]) + i * 1315423911ULL);
    }}
    return {{acc, work.size(), work.front(), work.back()}};
}}

}} // namespace dsh_sys
'''
        main_cpp = '''#include "algo.hpp"
#include <iostream>
#include <fstream>
#include <chrono>

int main(int argc, char** argv) {
    if (argc < 2) {
        std::cerr << "usage: engine <input.txt>\\n";
        return 1;
    }
    std::ifstream in(argv[1]);
    if (!in) {
        std::cerr << "cannot open input file\\n";
        return 2;
    }
    std::vector<int64_t> vals;
    int64_t v = 0;
    while (in >> v) vals.push_back(v);
    auto t0 = std::chrono::steady_clock::now();
    auto res = dsh_sys::run_workload(vals);
    auto t1 = std::chrono::steady_clock::now();
    double ms = std::chrono::duration<double, std::milli>(t1 - t0).count();
    std::cout << "OK count=" << res.count
              << " min=" << res.min_val
              << " max=" << res.max_val
              << " checksum=" << std::hex << res.checksum << std::dec
              << " ms=" << ms << "\\n";
    return 0;
}
'''
        test_cpp = '''#include "algo.hpp"
#include <cassert>
#include <iostream>

int main() {
    auto empty = dsh_sys::run_workload({});
    assert(empty.count == 0 && empty.checksum == 0);
    auto r1 = dsh_sys::run_workload({42, -5, 19, 0, 100, -5});
    auto r2 = dsh_sys::run_workload({100, 0, -5, 42, -5, 19});
    assert(r1.count == 6);
    assert(r1.min_val == -5 && r1.max_val == 100);
    assert(r1.checksum == r2.checksum);
    std::cout << "CPP_UNIT_TESTS_PASSED\\n";
    return 0;
}
'''
        makefile = '''CXX := g++
CXXFLAGS := -std=c++17 -O2 -Wall -Wextra -Werror

all: engine unit_test

engine: main.cpp algo.hpp
\t$(CXX) $(CXXFLAGS) main.cpp -o engine

unit_test: test.cpp algo.hpp
\t$(CXX) $(CXXFLAGS) test.cpp -o unit_test

test: unit_test
\t./unit_test

clean:
\trm -f engine unit_test
'''
        steps = [
            step(
                pad_think(label, "Verify g++ and make versions before scaffolding the C++17 systems module."),
                f"Checking C++17 toolchain and initializing `{w}`.",
                [tc_bash(f"mkdir -p {w} && g++ --version | head -n 1 && make --version | head -n 1")],
            ),
            step(
                pad_think(label, "Create `algo.hpp`, `main.cpp`, `test.cpp`, and `Makefile` with `-O2 -Wall -Wextra -Werror`."),
                "Writing C++17 header, CLI runner, unit tests, and Makefile.",
                [
                    tc_write(f"{w}/algo.hpp", hpp),
                    tc_write(f"{w}/main.cpp", main_cpp),
                    tc_write(f"{w}/test.cpp", test_cpp),
                    tc_write(f"{w}/Makefile", makefile),
                ],
            ),
            step(
                pad_think(label, "Compile both the production binary and unit test binary with strict warnings-as-errors."),
                "Building binaries via `make`.",
                [tc_bash(f"make -C {w} all")],
            ),
            step(
                pad_think(label, "Run the compiled C++ unit test suite to verify determinism and boundary cases."),
                "Running C++ unit tests.",
                [tc_bash(f"make -C {w} test")],
            ),
            step(
                pad_think(label, f"Write a deterministic dataset generator to `{tmp_gen}` to produce {n_size} signed integers."),
                f"Creating input generator in `{tmp_gen}`.",
                [
                    tc_bash(
                        f"cat > {tmp_gen} << 'PYEOF'\n"
                        f"import random, sys\n"
                        f"rng = random.Random({seed})\n"
                        f"with open(sys.argv[1], 'w') as fh:\n"
                        f"    for _ in range({n_size}):\n"
                        f"        fh.write(f'{{rng.randint(-1000000, 1000000)}}\\n')\n"
                        f"print('GENERATED', {n_size})\n"
                        f"PYEOF"
                    )
                ],
            ),
            step(
                pad_think(label, "Execute the `/tmp` generator and feed the dataset into the compiled `-O2` C++ engine."),
                "Generating synthetic input and benchmarking C++ engine.",
                [
                    tc_bash(f"python3 {tmp_gen} {w}/input.txt && ./{w}/engine {w}/input.txt"),
                ],
            ),
            step(
                pad_think(label, "Add a median field to `BenchResult` in `algo.hpp` for richer percentile telemetry."),
                "Reading `algo.hpp` and adding median computation.",
                [
                    tc_read(f"{w}/algo.hpp"),
                    tc_edit(
                        f"{w}/algo.hpp",
                        "    int64_t min_val;\n    int64_t max_val;\n};",
                        "    int64_t min_val;\n    int64_t max_val;\n    int64_t median_val;\n};",
                    ),
                ],
            ),
            step(
                pad_think(label, "Update `run_workload` return values to populate `median_val`."),
                "Updating `run_workload` to return median.",
                [
                    tc_edit(
                        f"{w}/algo.hpp",
                        "    if (data.empty()) return {0, 0, 0, 0};",
                        "    if (data.empty()) return {0, 0, 0, 0, 0};",
                    ),
                    tc_edit(
                        f"{w}/algo.hpp",
                        "    return {acc, work.size(), work.front(), work.back()};",
                        "    return {acc, work.size(), work.front(), work.back(), work[work.size() / 2]};",
                    ),
                ],
            ),
            step(
                pad_think(label, "Rebuild cleanly and re-run both unit tests and benchmark binary to confirm zero warnings."),
                "Rebuilding and verifying updated C++17 engine.",
                [tc_bash(f"make -C {w} clean all test && ./{w}/engine {w}/input.txt && ls -lh {w}/engine")],
            ),
            step(
                pad_think(label, "C++17 compilation, unit tests, and benchmark succeeded cleanly."),
                f"Built and benchmarked **{label}** (`{w}/engine`) using `g++ -std=c++17 -O2 -Wall -Wextra -Werror` on {n_size} elements, added `median_val` telemetry, and verified all unit tests passed.",
            ),
        ]
        traces.append(
            make_trace(
                trace_id=f"exec:coding-terminal:cpp-sys-{idx:02d}-{slug}",
                task_id=f"exec-cpp-sys-{idx:02d}-{slug}",
                category="coding-terminal",
                title=f"[C++17 Systems/Build] {label}",
                initial_prompt=f"Write a C++17 {label} under `{w}` with a Makefile (`-O2 -Wall -Wextra -Werror`), unit tests, and a {n_size}-element benchmark driven from `/tmp`, then extend it with median telemetry and re-verify.",
                steps=steps,
            )
        )
    return traces


# ---------------------------------------------------------------------------
# Archetype 3 (15 variants): Frontend HTML5/CSS3/TypeScript + esbuild Bundle & Node Tests
# Category: coding-terminal | Depth: medium (10 steps)
# ---------------------------------------------------------------------------
FRONTEND_APPS = [
    ("kanban_board", "Interactive Agile Kanban Board", "#0ea5e9"),
    ("sql_builder", "Visual SQL Query Builder UI", "#6366f1"),
    ("cron_studio", "Cron Schedule Inspector & Simulator", "#10b981"),
    ("budget_dash", "Personal Cashflow & Budget Dashboard", "#f59e0b"),
    ("regex_lab", "Live Regex Match & Group Highlighter", "#ec4899"),
    ("gantt_planner", "Project Milestone Gantt Timeline", "#8b5cf6"),
    ("json_diff", "Side-by-Side JSON Schema Diff Viewer", "#14b8a6"),
    ("svg_charts", "Responsive SVG Metric Chart Studio", "#3b82f6"),
    ("md_preview", "Split-Pane Markdown + TOC Authoring App", "#22c55e"),
    ("api_tester", "REST Endpoint Request & Header Inspector", "#ef4444"),
    ("color_palette", "WCAG Contrast & Design Token Studio", "#a855f7"),
    ("habit_grid", "Annual Activity Heatmap Tracker", "#06b6d4"),
    ("invoice_calc", "Multi-Currency Invoice Tax Calculator", "#f97316"),
    ("perf_flame", "Trace Latency Waterfall & P99 Inspector", "#84cc16"),
    ("deploy_matrix", "Multi-Region Rollout Matrix Console", "#64748b"),
]


def build_arch3_frontend_web() -> list[dict[str, Any]]:
    traces = []
    for idx, (slug, label, accent) in enumerate(FRONTEND_APPS, 1):
        w = f"work_web_{idx:02d}_{slug}"
        html = f'''<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>{label}</title>
  <link rel="stylesheet" href="./styles.css" />
</head>
<body>
  <header class="topbar">
    <h1>{label}</h1>
    <span class="badge" id="status-badge">Ready</span>
  </header>
  <main id="app-root" class="container"></main>
  <script src="./dist/bundle.js"></script>
</body>
</html>
'''
        css = f''':root {{
  --bg: #0b1120;
  --surface: #111827;
  --text: #f8fafc;
  --muted: #94a3b8;
  --accent: {accent};
}}
* {{ box-sizing: border-box; }}
body {{ margin: 0; font-family: system-ui, sans-serif; background: var(--bg); color: var(--text); }}
.topbar {{ display: flex; justify-content: space-between; align-items: center; padding: 16px 24px; border-bottom: 1px solid #1e293b; }}
.badge {{ background: var(--accent); color: #020617; padding: 4px 10px; border-radius: 999px; font-weight: 700; font-size: 12px; }}
.container {{ max-width: 1120px; margin: 24px auto; padding: 0 20px; display: grid; gap: 16px; }}
'''
        state_ts = '''export interface ItemRecord {
  id: string;
  title: string;
  score: number;
  status: 'active' | 'done' | 'archived';
}

export function summarizeItems(items: readonly ItemRecord[]): {
  total: number;
  active: number;
  done: number;
  avgScore: number;
} {
  const active = items.filter((x) => x.status === 'active').length;
  const done = items.filter((x) => x.status === 'done').length;
  const avgScore =
    items.length === 0
      ? 0
      : Math.round((items.reduce((acc, x) => acc + x.score, 0) / items.length) * 100) / 100;
  return { total: items.length, active, done, avgScore };
}

export function filterAndSort(items: readonly ItemRecord[], query: string): ItemRecord[] {
  const q = query.trim().toLowerCase();
  return items
    .filter((x) => x.status !== 'archived' && (!q || x.title.toLowerCase().includes(q)))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}
'''
        app_ts = f'''import {{ filterAndSort, summarizeItems, type ItemRecord }} from './state';

const SEED: ItemRecord[] = [
  {{ id: 'item-1', title: '{label} Core Module', score: 94, status: 'active' }},
  {{ id: 'item-2', title: 'Accessibility Audit', score: 88, status: 'done' }},
  {{ id: 'item-3', title: 'Latency Telemetry Panel', score: 91, status: 'active' }},
  {{ id: 'item-4', title: 'Legacy Prototype', score: 40, status: 'archived' }},
];

export function renderMarkup(query = ''): string {{
  const visible = filterAndSort(SEED, query);
  const stats = summarizeItems(SEED);
  const cards = visible
    .map((x) => `<article class="card" data-id="${{x.id}}"><h3>${{x.title}}</h3><span>${{x.score}}</span></article>`)
    .join('');
  return `<section data-total="${{stats.total}}" data-avg="${{stats.avgScore}}">${{cards}}</section>`;
}}

if (typeof document !== 'undefined') {{
  const root = document.getElementById('app-root');
  if (root) root.innerHTML = renderMarkup('');
}}
'''
        test_mjs = '''import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const bundlePath = path.resolve(process.env.BUNDLE_PATH || 'dist/bundle.mjs');
const mod = await import(pathToFileURL(bundlePath).href);

test('renders filtered sorted cards without archived items', () => {
  const html = mod.renderMarkup('');
  assert.ok(html.includes('item-1'));
  assert.ok(html.includes('item-3'));
  assert.ok(!html.includes('item-4'));
  assert.ok(html.indexOf('item-1') < html.indexOf('item-3'));
});

test('search filter matches case-insensitively', () => {
  const html = mod.renderMarkup('telemetry');
  assert.ok(html.includes('item-3'));
  assert.ok(!html.includes('item-1'));
});

test('minified browser bundle exists and is non-empty', () => {
  const browserBundle = path.join(path.dirname(bundlePath), 'bundle.js');
  assert.ok(fs.statSync(browserBundle).size > 200);
});
'''
        steps = [
            step(
                pad_think(label, "Inspect Node and esbuild toolchain before building the TypeScript + HTML5 frontend app."),
                f"Checking Node/esbuild versions and creating `{w}`.",
                [tc_bash(f"mkdir -p {w}/src {w}/dist {w}/tests && node -v && esbuild --version")],
            ),
            step(
                pad_think(label, "Author semantic HTML5 shell and CSS3 custom-property design system."),
                "Writing `index.html` and `styles.css`.",
                [
                    tc_write(f"{w}/index.html", html),
                    tc_write(f"{w}/styles.css", css),
                ],
            ),
            step(
                pad_think(label, "Implement strongly-typed state aggregation, filtering, and pure SSR-compatible DOM renderer in TypeScript."),
                "Writing `src/state.ts`, `src/app.ts`, and Node test suite.",
                [
                    tc_write(f"{w}/src/state.ts", state_ts),
                    tc_write(f"{w}/src/app.ts", app_ts),
                    tc_write(f"{w}/tests/logic.test.mjs", test_mjs),
                ],
            ),
            step(
                pad_think(label, "Bundle browser IIFE (`bundle.js`) and ESM module (`bundle.mjs`) using `esbuild` with sourcemaps."),
                "Bundling TypeScript frontend with `esbuild`.",
                [
                    tc_bash(
                        f"esbuild {w}/src/app.ts --bundle --minify --sourcemap --outfile={w}/dist/bundle.js && "
                        f"esbuild {w}/src/app.ts --bundle --format=esm --outfile={w}/dist/bundle.mjs"
                    )
                ],
            ),
            step(
                pad_think(label, "Run Node built-in test runner against the compiled ESM bundle."),
                "Executing frontend logic tests via `node --test`.",
                [tc_bash(f"BUNDLE_PATH={w}/dist/bundle.mjs node --test {w}/tests/logic.test.mjs")],
            ),
            step(
                pad_think(label, "Validate HTML5 structure, stylesheet reference, and accessibility attributes using Python BeautifulSoup."),
                "Validating HTML/CSS integrity with BeautifulSoup.",
                [
                    tc_bash(
                        f"python3 -c \"from bs4 import BeautifulSoup; "
                        f"s=BeautifulSoup(open('{w}/index.html').read(),'lxml'); "
                        f"assert s.find('h1') and s.find(id='app-root') and s.find('script', src='./dist/bundle.js'); "
                        f"print('HTML_VALID', s.title.string)\""
                    )
                ],
            ),
            step(
                pad_think(label, "Enhance CSS with card styling and responsive media query for mobile viewports."),
                "Reading `styles.css` and adding responsive card rules.",
                [
                    tc_read(f"{w}/styles.css"),
                    tc_edit(
                        f"{w}/styles.css",
                        ".container { max-width: 1120px; margin: 24px auto; padding: 0 20px; display: grid; gap: 16px; }",
                        ".container { max-width: 1120px; margin: 24px auto; padding: 0 20px; display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; }\n.card { background: var(--surface); border: 1px solid #1e293b; border-radius: 10px; padding: 14px; }",
                    ),
                ],
            ),
            step(
                pad_think(label, "Rebuild production bundle and verify artifact sizes and all tests still pass."),
                "Re-running final bundle build and verification.",
                [
                    tc_bash(
                        f"esbuild {w}/src/app.ts --bundle --minify --sourcemap --outfile={w}/dist/bundle.js && "
                        f"BUNDLE_PATH={w}/dist/bundle.mjs node --test {w}/tests/logic.test.mjs && ls -lh {w}/dist"
                    )
                ],
            ),
            step(
                pad_think(label, "Frontend HTML5/CSS3/TypeScript app built, bundled, and validated cleanly."),
                f"Built **{label}** in `{w}/` (`index.html`, responsive `styles.css`, `src/state.ts`, `src/app.ts`), bundled via `esbuild` into `dist/bundle.js`, validated DOM markup with `BeautifulSoup/lxml`, and verified all `node --test` checks.",
            ),
        ]
        traces.append(
            make_trace(
                trace_id=f"exec:coding-terminal:frontend-web-{idx:02d}-{slug}",
                task_id=f"exec-frontend-web-{idx:02d}-{slug}",
                category="coding-terminal",
                title=f"[Frontend HTML/TS/esbuild] {label}",
                initial_prompt=f"Create a responsive HTML5 + CSS3 + TypeScript web app for {label} in `{w}`, bundle it with `esbuild`, validate the HTML with BeautifulSoup, and verify UI logic via `node --test`.",
                steps=steps,
            )
        )
    return traces


# ---------------------------------------------------------------------------
# Archetype 4 (15 variants): Linux DevOps / Log Pipeline / SQLite3 Analytics / Tar+SHA256
# Category: coding-terminal | Depth: medium (9 steps)
# ---------------------------------------------------------------------------
DEVOPS_SCENARIOS = [
    ("edge_gateway", "Edge Gateway Access Log Anomaly Triage", 8000, 11),
    ("auth_service", "Auth Token Refresh Latency Audit", 7500, 22),
    ("worker_pool", "Worker Cold-Boot & GC Pause Telemetry", 9000, 33),
    ("sandbox_queue", "Sandbox Queue Wait & Saturation Analysis", 8500, 44),
    ("billing_ingest", "Metering Event Ingestion Pipeline Audit", 7000, 55),
    ("cdn_cache", "CDN Cache Hit-Ratio & Origin Spill Report", 9500, 66),
    ("db_slowquery", "PostgreSQL Slow-Query Fingerprint Rollup", 6500, 77),
    ("webhook_dlq", "Webhook Retry & Dead-Letter Queue Triage", 8200, 88),
    ("search_index", "Search Shard Query Latency Distribution", 7800, 99),
    ("upload_proxy", "Multipart Attachment Stream Error Audit", 7200, 111),
    ("sse_stream", "SSE Token Stream Disconnect Diagnostics", 8800, 122),
    ("redis_bus", "Redis Pub/Sub Control-Plane Fanout Audit", 7600, 133),
    ("nfs_io", "Shared Workspace NFS I/O Latency Profiling", 8400, 144),
    ("cron_runner", "Scheduled Batch Runner SLA Compliance", 6800, 155),
    ("tls_handshakes", "Caddy TLS Handshake & Cipher Audit", 8100, 166),
]


def build_arch4_devops_sqlite() -> list[dict[str, Any]]:
    traces = []
    for idx, (slug, label, rows, seed) in enumerate(DEVOPS_SCENARIOS, 1):
        w = f"work_ops_{idx:02d}_{slug}"
        tmp_sh = f"/tmp/dsh_ops_verify_{idx:02d}_{slug}.sh"
        gen_py = f'''import json, random, sqlite3, os

os.makedirs("{w}", exist_ok=True)
rng = random.Random({seed})
routes = ["/api/v1/chat", "/api/v1/sessions", "/api/v1/files", "/api/v1/sandbox", "/health"]
statuses = [200]*88 + [201]*5 + [429]*3 + [502]*2 + [503]*2

conn = sqlite3.connect("{w}/telemetry.db")
cur = conn.cursor()
cur.execute("DROP TABLE IF EXISTS requests")
cur.execute("CREATE TABLE requests (id INTEGER PRIMARY KEY, ts INTEGER, route TEXT, status INTEGER, latency_ms REAL, region TEXT)")

batch = []
with open("{w}/access.ndjson", "w", encoding="utf-8") as fh:
    for i in range(1, {rows} + 1):
        route = rng.choice(routes)
        st = rng.choice(statuses)
        base = 8.0 if route == "/health" else 45.0
        lat = round(base + rng.expovariate(1.0 / (120.0 if st >= 500 else 35.0)), 2)
        region = rng.choice(["us-west", "us-east", "eu-central", "ap-east"])
        rec = {{"id": i, "ts": 1798800000 + i, "route": route, "status": st, "latency_ms": lat, "region": region}}
        fh.write(json.dumps(rec) + "\\n")
        batch.append((i, rec["ts"], route, st, lat, region))

cur.executemany("INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?)", batch)
cur.execute("CREATE INDEX idx_route_status ON requests(route, status)")
conn.commit()
conn.close()
print("SEEDED_OPS", {rows})
'''
        sql_query = '''WITH ranked AS (
  SELECT route, status, latency_ms,
         ROW_NUMBER() OVER (PARTITION BY route ORDER BY latency_ms) AS rn,
         COUNT(*) OVER (PARTITION BY route) AS cnt
  FROM requests
)
SELECT route,
       MAX(cnt) AS total_reqs,
       SUM(CASE WHEN status >= 500 THEN 1 ELSE 0 END) AS err_5xx,
       ROUND(AVG(latency_ms), 2) AS avg_ms,
       ROUND(MAX(CASE WHEN rn = CAST(cnt * 0.95 AS INT) THEN latency_ms END), 2) AS p95_ms
FROM ranked
GROUP BY route
ORDER BY err_5xx DESC, avg_ms DESC;
'''
        steps = [
            step(
                pad_think(label, "Check sqlite3, jq, and ripgrep availability and prepare ops workspace."),
                f"Checking CLI ops tools and setting up `{w}`.",
                [tc_bash(f"mkdir -p {w} && sqlite3 --version | awk '{{print $1}}' && jq --version && rg --version | head -n 1")],
            ),
            step(
                pad_think(label, f"Write Python generator to synthesize {rows} NDJSON log rows and populate SQLite3 database."),
                "Writing telemetry dataset generator.",
                [tc_write(f"{w}/seed.py", gen_py), tc_write(f"{w}/report.sql", sql_query)],
            ),
            step(
                pad_think(label, "Run the seed generator to create both NDJSON access logs and indexed SQLite3 DB."),
                f"Generating {rows} rows of logs and SQLite3 records.",
                [tc_bash(f"python3 {w}/seed.py && ls -lh {w}/access.ndjson {w}/telemetry.db")],
            ),
            step(
                pad_think(label, "Use `rg` and `jq` to triage 5xx error bursts directly from the NDJSON stream."),
                "Scanning NDJSON logs with `rg` and `jq`.",
                [
                    tc_bash(f"rg '\"status\": 50[23]' {w}/access.ndjson | wc -l"),
                    tc_bash(f"head -n 200 {w}/access.ndjson | jq -s 'group_by(.region) | map({{region: .[0].region, n: length}})'"),
                ],
            ),
            step(
                pad_think(label, "Execute SQLite3 window-function percentile & error-rate rollup query."),
                "Running SQLite3 CTE/window analytics query.",
                [tc_bash(f"sqlite3 -header -column {w}/telemetry.db < {w}/report.sql")],
            ),
            step(
                pad_think(label, f"Create an archive & SHA-256 verification script in persistent `{tmp_sh}`."),
                f"Writing archive verification script to `{tmp_sh}`.",
                [
                    tc_bash(
                        f"cat > {tmp_sh} << 'SHEOF'\n"
                        f"#!/bin/sh\nset -eu\n"
                        f"tar -czf {w}/bundle.tar.gz -C {w} report.sql telemetry.db\n"
                        f"sha256sum {w}/bundle.tar.gz > {w}/bundle.sha256\n"
                        f"sha256sum -c {w}/bundle.sha256\n"
                        f"SHEOF\nchmod +x {tmp_sh}"
                    )
                ],
            ),
            step(
                pad_think(label, "Run the persisted `/tmp` verification script in a separate bash call and confirm tarball checksum."),
                "Executing `/tmp` backup/checksum script.",
                [tc_bash(f"sh {tmp_sh} && ls -lh {w}/bundle.tar.gz")],
            ),
            step(
                pad_think(label, "Write final SRE incident triage summary into workspace."),
                "Writing SRE triage summary.",
                [
                    tc_write(
                        f"{w}/TRIAGE.md",
                        f"# {label}\n\n- Analyzed `{rows}` log rows across 5 routes and 4 regions.\n- Verified indexed SQLite3 p95 latency and 5xx rollups.\n- Archived evidence bundle `bundle.tar.gz` with verified SHA-256 digest.\n",
                    )
                ],
            ),
            step(
                pad_think(label, "All log triage, SQLite analytics, and backup integrity checks completed cleanly."),
                f"Completed **{label}** (`{w}`): generated & analyzed `{rows}` NDJSON + SQLite3 records using `rg`, `jq`, and window-function SQL, verified archive checksum via `{tmp_sh}`, and saved `TRIAGE.md`.",
            ),
        ]
        traces.append(
            make_trace(
                trace_id=f"exec:coding-terminal:devops-sqlite-{idx:02d}-{slug}",
                task_id=f"exec-devops-sqlite-{idx:02d}-{slug}",
                category="coding-terminal",
                title=f"[DevOps/SQLite3/CLI] {label}",
                initial_prompt=f"Synthesize {rows} access logs and a SQLite3 telemetry DB in `{w}`, triage 5xx bursts with `rg`/`jq`, run window-function p95 analytics, and package a SHA-256 verified archive via a `/tmp` helper script.",
                steps=steps,
            )
        )
    return traces


# ---------------------------------------------------------------------------
# Archetype 5 (15 variants): FastAPI/Flask In-Process Microservice + /opt/user-env CLI Continuity
# Category: coding-terminal | Depth: long (14 steps)
# ---------------------------------------------------------------------------
API_SERVICES = [
    ("inventory_api", "Warehouse Inventory FastAPI Service"),
    ("ticket_api", "Support Ticket Triage FastAPI Service"),
    ("feature_flags", "Feature Flag Rollout FastAPI Service"),
    ("quota_ledger", "Tenant Quota Ledger FastAPI Service"),
    ("webhook_reg", "Webhook Subscription FastAPI Service"),
    ("audit_vault", "Immutable Audit Log FastAPI Service"),
    ("catalog_svc", "SKU Catalog Search FastAPI Service"),
    ("booking_api", "Meeting Room Booking FastAPI Service"),
    ("alert_rules", "SLO Alert Rule FastAPI Service"),
    ("release_gate", "Canary Release Gate FastAPI Service"),
    ("prompt_reg", "Prompt Template Registry FastAPI Service"),
    ("apikey_meta", "API Key Rotation Metadata FastAPI Service"),
    ("schema_reg", "Event Schema Registry FastAPI Service"),
    ("doc_indexer", "Document Tagging FastAPI Service"),
    ("job_tracker", "Async Job Status FastAPI Service"),
]


def build_arch5_fastapi_userenv() -> list[dict[str, Any]]:
    traces = []
    for idx, (slug, label) in enumerate(API_SERVICES, 1):
        w = f"work_api_{idx:02d}_{slug}"
        cli_name = f"dsh-cli-{idx:02d}-{slug.replace('_', '-')}"
        app_py = f'''from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

app = FastAPI(title="{label}", version="1.0.0")
STORE: dict[str, dict] = {{}}


class ItemCreate(BaseModel):
    id: str = Field(min_length=2, max_length=64)
    name: str = Field(min_length=1, max_length=120)
    priority: int = Field(default=1, ge=1, le=10)


@app.get("/health")
def health():
    return {{"ok": True, "service": "{slug}", "count": len(STORE)}}


@app.post("/items", status_code=201)
def create_item(item: ItemCreate):
    if item.id in STORE:
        raise HTTPException(status_code=409, detail="duplicate id")
    rec = item.model_dump()
    STORE[item.id] = rec
    return rec


@app.get("/items")
def list_items(min_priority: int = 1):
    items = [v for v in STORE.values() if v["priority"] >= min_priority]
    items.sort(key=lambda r: (-r["priority"], r["id"]))
    return {{"items": items, "total": len(items)}}


@app.delete("/items/{{item_id}}")
def delete_item(item_id: str):
    if item_id not in STORE:
        raise HTTPException(status_code=404, detail="not found")
    del STORE[item_id]
    return {{"deleted": item_id}}
'''
        test_py = f'''import pathlib, sys
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from fastapi.testclient import TestClient
from app import app, STORE


def setup_function():
    STORE.clear()


def test_crud_and_priority_filter():
    client = TestClient(app)
    assert client.get("/health").json()["ok"] is True
    r1 = client.post("/items", json={{"id": "a1", "name": "Alpha", "priority": 3}})
    r2 = client.post("/items", json={{"id": "b2", "name": "Beta", "priority": 9}})
    assert r1.status_code == 201 and r2.status_code == 201
    dup = client.post("/items", json={{"id": "a1", "name": "Dup", "priority": 2}})
    assert dup.status_code == 409
    high = client.get("/items?min_priority=5").json()
    assert [x["id"] for x in high["items"]] == ["b2"]
    assert client.delete("/items/a1").status_code == 200
    assert client.delete("/items/a1").status_code == 404


def test_openapi_schema_exported():
    client = TestClient(app)
    schema = client.get("/openapi.json").json()
    assert "/items" in schema["paths"]
'''
        steps = [
            step(
                pad_think(label, "Verify FastAPI, httpx, pytest, and `/opt/user-env` bin directory."),
                f"Checking FastAPI runtime and creating `{w}`.",
                [
                    tc_bash(
                        f"mkdir -p {w}/tests /opt/user-env/bin && python3 -c \"import fastapi, httpx; print(fastapi.__version__, httpx.__version__)\""
                    )
                ],
            ),
            step(
                pad_think(label, "Implement FastAPI CRUD service with Pydantic validation and priority sorting."),
                f"Writing `{w}/app.py`.",
                [tc_write(f"{w}/app.py", app_py)],
            ),
            step(
                pad_think(label, "Write offline ASGI TestClient pytest suite covering CRUD, 409 conflict, filtering, and OpenAPI schema."),
                f"Writing `{w}/tests/test_api.py`.",
                [tc_write(f"{w}/tests/test_api.py", test_py)],
            ),
            step(
                pad_think(label, "Execute pytest suite against the FastAPI ASGI app."),
                "Running FastAPI pytest suite.",
                [tc_bash(f"pytest -v {w}/tests")],
            ),
            step(
                pad_think(label, "Export the generated OpenAPI 3.1 JSON contract to disk."),
                "Exporting `openapi.json`.",
                [
                    tc_bash(
                        f"PYTHONPATH={w} python3 -c \"import json, app; "
                        f"open('{w}/openapi.json','w').write(json.dumps(app.app.openapi(), indent=2)); "
                        f"print('OPENAPI_PATHS', len(app.app.openapi()['paths']))\""
                    )
                ],
            ),
            step(
                pad_think(label, "Audit endpoint handlers using `grep` and inspect `openapi.json` keys with `jq`."),
                "Auditing endpoints with `grep` and `jq`.",
                [
                    tc_grep("@app\\.", f"{w}/app.py"),
                    tc_bash(f"jq '.paths | keys' {w}/openapi.json"),
                ],
            ),
            step(
                pad_think(label, f"Install a reusable per-user CLI inspector `{cli_name}` into `/opt/user-env/bin`."),
                f"Installing `{cli_name}` into `/opt/user-env/bin`.",
                [
                    tc_bash(
                        f"cat > /opt/user-env/bin/{cli_name} << 'SHEOF'\n"
                        f"#!/bin/sh\nset -eu\n"
                        f"python3 -c \"import json; d=json.load(open('{w}/openapi.json')); print('CLI_OK', d['info']['title'], len(d['paths']))\"\n"
                        f"SHEOF\nchmod +x /opt/user-env/bin/{cli_name}"
                    )
                ],
            ),
            step(
                pad_think(label, "Verify the custom CLI is directly on `PATH` in a fresh bash invocation (testing `/opt/user-env` continuity)."),
                f"Invoking `{cli_name}` from PATH.",
                [tc_bash(f"command -v {cli_name} && {cli_name}")],
            ),
            step(
                pad_think(label, "Add a PATCH priority update endpoint to `app.py` and verify via `read` + `edit`."),
                "Adding `PATCH /items/{item_id}` endpoint.",
                [
                    tc_read(f"{w}/app.py"),
                    tc_edit(
                        f"{w}/app.py",
                        '@app.delete("/items/{item_id}")',
                        '@app.patch("/items/{item_id}")\ndef bump_priority(item_id: str, priority: int = 5):\n    if item_id not in STORE:\n        raise HTTPException(status_code=404, detail="not found")\n    STORE[item_id]["priority"] = max(1, min(10, priority))\n    return STORE[item_id]\n\n\n@app.delete("/items/{item_id}")',
                    ),
                ],
            ),
            step(
                pad_think(label, "Extend `test_api.py` with a regression test for the new PATCH priority update."),
                "Adding PATCH test case.",
                [
                    tc_edit(
                        f"{w}/tests/test_api.py",
                        '    assert client.delete("/items/a1").status_code == 200',
                        '    assert client.patch("/items/a1?priority=10").json()["priority"] == 10\n    assert client.delete("/items/a1").status_code == 200',
                    )
                ],
            ),
            step(
                pad_think(label, "Re-run pytest and regenerate OpenAPI JSON."),
                "Running updated test suite and regenerating OpenAPI contract.",
                [
                    tc_bash(
                        f"pytest -v {w}/tests && PYTHONPATH={w} python3 -c \"import json, app; open('{w}/openapi.json','w').write(json.dumps(app.app.openapi(), indent=2))\""
                    )
                ],
            ),
            step(
                pad_think(label, "Re-run the `/opt/user-env` CLI tool to confirm updated schema parses cleanly."),
                "Re-verifying `/opt/user-env` CLI tool.",
                [tc_bash(f"{cli_name}")],
            ),
            step(
                pad_think(label, "Document the service endpoints and test results in `README.md`."),
                "Writing service README.",
                [
                    tc_write(
                        f"{w}/README.md",
                        f"# {label}\n\n- Endpoints: `/health`, `GET/POST /items`, `PATCH/DELETE /items/{{item_id}}`, `/openapi.json`.\n- Verified via offline ASGI `TestClient` + `pytest` and custom `/opt/user-env/bin/{cli_name}`.\n",
                    )
                ],
            ),
            step(
                pad_think(label, "All microservice tests, OpenAPI export, and per-user CLI checks succeeded."),
                f"Built and verified **{label}** in `{w}` with FastAPI, Pydantic, offline ASGI `pytest`, OpenAPI 3.1 export, and persistent `/opt/user-env/bin/{cli_name}` CLI verification.",
            ),
        ]
        traces.append(
            make_trace(
                trace_id=f"exec:coding-terminal:fastapi-env-{idx:02d}-{slug}",
                task_id=f"exec-fastapi-env-{idx:02d}-{slug}",
                category="coding-terminal",
                title=f"[FastAPI + /opt/user-env] {label}",
                initial_prompt=f"Build a FastAPI CRUD service for {label} in `{w}`, test it offline with `TestClient`/`pytest`, export `openapi.json`, install a reusable validator CLI into `/opt/user-env/bin`, add a PATCH endpoint, and re-verify.",
                steps=steps,
            )
        )
    return traces


# ---------------------------------------------------------------------------
# Archetype 6 (15 variants): Quant Finance Monte Carlo VaR + Matplotlib + ReportLab PDF + fitz/pdftoppm
# Category: finance-docs | Depth: long (14 steps)
# ---------------------------------------------------------------------------
FINANCE_MC_PORTFOLIOS = [
    ("global_60_40", "Global 60/40 Multi-Asset Portfolio VaR", 30000, 101),
    ("tech_growth", "US Technology Growth Factor Risk Memo", 35000, 102),
    ("treasury_curve", "US Treasury Duration & Steepener Stress", 32000, 103),
    ("em_sovereign", "Emerging Markets Sovereign Credit VaR", 28000, 104),
    ("commodity_hedge", "Energy & Metals Inflation Hedge Backtest", 30000, 105),
    ("fx_carry", "G10 Currency Carry Basket Tail Risk", 34000, 106),
    ("dividend_arist", "Low-Volatility Dividend Equity Allocation", 29000, 107),
    ("credit_hy_ig", "IG vs High-Yield Corporate Spread Portfolio", 31000, 108),
    ("asia_tech", "Asia-Pacific Semiconductor Supply Basket", 33000, 109),
    ("real_assets", "REIT & Infrastructure Cashflow Risk", 27000, 110),
    ("convertible_arb", "Convertible Bond Convexity Risk Study", 30000, 111),
    ("esg_balanced", "ESG Screened Balanced Mandate VaR", 28000, 112),
    ("short_duration", "Corporate Cash & Short-Duration Liquidity", 26000, 113),
    ("quant_momentum", "Cross-Sectional Momentum Factor Stress", 36000, 114),
    ("all_weather", "Risk-Parity All-Weather Portfolio Review", 35000, 115),
]


def build_arch6_finance_montecarlo() -> list[dict[str, Any]]:
    traces = []
    for idx, (slug, label, paths, seed) in enumerate(FINANCE_MC_PORTFOLIOS, 1):
        w = f"work_fin_{idx:02d}_{slug}"
        sim_py = f'''import json, os
import numpy as np
import pandas as pd
from scipy import stats
import openpyxl
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

os.makedirs("{w}", exist_ok=True)
rng = np.random.default_rng({seed})

assets = ["Equities", "Rates", "Credit", "Commodities"]
mu = np.array([0.085, 0.038, 0.055, 0.048]) / 252.0
vol = np.array([0.175, 0.065, 0.095, 0.190]) / np.sqrt(252.0)
corr = np.array([
    [1.00, -0.22, 0.55, 0.25],
    [-0.22, 1.00, 0.18, -0.10],
    [0.55, 0.18, 1.00, 0.20],
    [0.25, -0.10, 0.20, 1.00],
])
cov = np.outer(vol, vol) * corr
days = 1000
returns = rng.multivariate_normal(mu, cov, size=days)
df = pd.DataFrame(returns, columns=assets)
df.to_csv("{w}/daily_returns.csv", index=False)

weights = np.array([0.45, 0.25, 0.20, 0.10])
port_ret = df.values @ weights
ann_ret = float(np.mean(port_ret) * 252)
ann_vol = float(np.std(port_ret) * np.sqrt(252))
sharpe = ann_ret / max(ann_vol, 1e-9)

# Monte Carlo 21-day horizon simulation
mc_draws = rng.multivariate_normal(mu * 21, cov * 21, size={paths}) @ weights
var_95 = float(-np.percentile(mc_draws, 5))
cvar_95 = float(-mc_draws[mc_draws <= -var_95].mean())
var_99 = float(-np.percentile(mc_draws, 1))
ks_stat, ks_p = stats.kstest((port_ret - port_ret.mean()) / port_ret.std(), "norm")

summary = {{
    "portfolio": "{label}",
    "paths": {paths},
    "ann_return_pct": round(ann_ret * 100, 2),
    "ann_vol_pct": round(ann_vol * 100, 2),
    "sharpe": round(sharpe, 3),
    "var_95_21d_pct": round(var_95 * 100, 2),
    "cvar_95_21d_pct": round(cvar_95 * 100, 2),
    "var_99_21d_pct": round(var_99 * 100, 2),
    "ks_pvalue": round(float(ks_p), 4),
}}
with open("{w}/metrics.json", "w") as fh:
    json.dump(summary, fh, indent=2)

# Save audited Excel workbook
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "RiskSummary"
ws.append(["Metric", "Value"])
for k, v in summary.items():
    ws.append([k, v])
ws2 = wb.create_sheet("AssetStats")
ws2.append(["Asset", "Weight", "AnnMeanPct", "AnnVolPct"])
for a, wt in zip(assets, weights):
    ws2.append([a, float(wt), round(float(df[a].mean() * 25200), 2), round(float(df[a].std() * np.sqrt(252) * 100), 2)])
wb.save("{w}/risk_model.xlsx")

# Render 2 charts
fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(10, 4), dpi=130)
ax1.hist(mc_draws * 100, bins=60, color="#0ea5e9", alpha=0.8)
ax1.axvline(-var_95 * 100, color="#ef4444", linestyle="--", label=f"VaR95={{var_95*100:.2f}}%")
ax1.set_title("21-Day Monte Carlo Return Distribution (%)")
ax1.legend()
cum = (1.0 + pd.Series(port_ret)).cumprod()
ax2.plot(cum.values, color="#10b981", linewidth=1.6)
ax2.set_title("Historical Cumulative Wealth Index")
plt.tight_layout()
plt.savefig("{w}/risk_charts.png")
plt.close(fig)
print("MC_FIN_OK", json.dumps(summary))
'''
        pdf_py = f'''import json
from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas

m = json.load(open("{w}/metrics.json"))
c = canvas.Canvas("{w}/investment_memo.pdf", pagesize=letter)
c.setFont("Helvetica-Bold", 16)
c.drawString(50, 740, m["portfolio"])
c.setFont("Helvetica", 11)
y = 705
for k, v in m.items():
    c.drawString(55, y, f"{{k}}: {{v}}")
    y -= 20
c.drawImage("{w}/risk_charts.png", 50, 260, width=500, height=200)
c.showPage()
c.save()
print("PDF_GENERATED")
'''
        steps = [
            step(
                pad_think(label, "Verify numpy, scipy, pandas, openpyxl, matplotlib, reportlab, fitz, and poppler-utils."),
                f"Checking quant & PDF stack and initializing `{w}`.",
                [
                    tc_bash(
                        f"mkdir -p {w} && python3 -c \"import numpy, pandas, scipy, openpyxl, reportlab, fitz; print('QUANT_STACK_OK')\" && command -v pdftoppm pdfinfo"
                    )
                ],
            ),
            step(
                pad_think(label, f"Write quantitative simulation script running {paths} Monte Carlo paths, Excel workbook output, and matplotlib charts."),
                f"Writing `{w}/simulate_risk.py`.",
                [tc_write(f"{w}/simulate_risk.py", sim_py)],
            ),
            step(
                pad_think(label, "Execute the Monte Carlo risk simulation and chart rendering inside the sandbox."),
                f"Running {paths}-path Monte Carlo VaR/CVaR simulation.",
                [tc_bash(f"python3 {w}/simulate_risk.py")],
            ),
            step(
                pad_think(label, "Inspect `metrics.json` to confirm Sharpe ratio, VaR95, and CVaR95 sanity bounds."),
                "Reading computed risk metrics.",
                [tc_read(f"{w}/metrics.json")],
            ),
            step(
                pad_think(label, "Write ReportLab PDF memo generator embedding risk metrics and high-DPI chart PNG."),
                f"Writing `{w}/build_pdf.py`.",
                [tc_write(f"{w}/build_pdf.py", pdf_py)],
            ),
            step(
                pad_think(label, "Generate the PDF investment memo."),
                "Building `investment_memo.pdf`.",
                [tc_bash(f"python3 {w}/build_pdf.py")],
            ),
            step(
                pad_think(label, "Inspect the generated PDF via `pdfinfo`, `pdftoppm` rendering, and PyMuPDF (`fitz`) text verification."),
                "Verifying PDF structure via `pdfinfo`, `pdftoppm`, and `fitz`.",
                [
                    tc_bash(f"pdfinfo {w}/investment_memo.pdf | head -n 10"),
                    tc_bash(f"pdftoppm -png -r 100 {w}/investment_memo.pdf {w}/page_preview && ls -lh {w}/page_preview*.png"),
                ],
            ),
            step(
                pad_think(label, "Extract text from PDF via `fitz` and verify Excel sheets via `openpyxl`."),
                "Validating PDF text & Excel workbook integrity.",
                [
                    tc_bash(
                        f"python3 -c \"import fitz, openpyxl; "
                        f"doc=fitz.open('{w}/investment_memo.pdf'); txt=doc[0].get_text(); assert 'var_95_21d_pct' in txt; "
                        f"wb=openpyxl.load_workbook('{w}/risk_model.xlsx'); assert wb.sheetnames==['RiskSummary','AssetStats']; "
                        f"print('PDF_XLSX_VERIFIED pages=', len(doc), 'chars=', len(txt))\""
                    )
                ],
            ),
            step(
                pad_think(label, "Write a concise Markdown executive risk memo summarizing key findings."),
                "Saving `MEMO.md`.",
                [
                    tc_write(
                        f"{w}/MEMO.md",
                        f"# {label}\n\n- Simulated `{paths}` correlated 21-day Monte Carlo scenarios.\n- Deliverables: `risk_model.xlsx`, `risk_charts.png`, `investment_memo.pdf`, and `page_preview-1.png`.\n",
                    )
                ],
            ),
            step(
                pad_think(label, "Run final artifact inventory check."),
                "Verifying all deliverables on disk.",
                [tc_bash(f"ls -lh {w}/metrics.json {w}/risk_model.xlsx {w}/risk_charts.png {w}/investment_memo.pdf {w}/MEMO.md")],
            ),
            step(
                pad_think(label, "Cross-check correlation positive-definiteness and CSV row count."),
                "Checking CSV completeness.",
                [tc_bash(f"wc -l {w}/daily_returns.csv")],
            ),
            step(
                pad_think(label, "Archive deliverables manifest into `/tmp` for audit."),
                "Recording audit manifest in `/tmp`.",
                [tc_bash(f"sha256sum {w}/risk_model.xlsx {w}/investment_memo.pdf > /tmp/dsh_fin_{idx:02d}_{slug}.sha256 && cat /tmp/dsh_fin_{idx:02d}_{slug}.sha256")],
            ),
            step(
                pad_think(label, "Confirm `/tmp` audit checksum passes in a follow-up check."),
                "Verifying `/tmp` audit checksum.",
                [tc_bash(f"sha256sum -c /tmp/dsh_fin_{idx:02d}_{slug}.sha256")],
            ),
            step(
                pad_think(label, "Quantitative Monte Carlo simulation, Excel workbook, PDF memo, and visual verification all succeeded."),
                f"Completed **{label}** (`{w}`): executed `{paths}`-path Monte Carlo VaR/CVaR simulation (`numpy`/`scipy`/`pandas`), generated `risk_model.xlsx`, rendered charts + `investment_memo.pdf`, and verified via `pdfinfo`, `pdftoppm`, and `pymupdf`.",
            ),
        ]
        traces.append(
            make_trace(
                trace_id=f"exec:finance-docs:mc-var-{idx:02d}-{slug}",
                task_id=f"exec-fin-mc-{idx:02d}-{slug}",
                category="finance-docs",
                title=f"[Quant Finance/PDF] {label}",
                initial_prompt=f"Run a {paths}-path correlated Monte Carlo 21-day VaR/CVaR analysis for {label} in `{w}`, export an Excel workbook (`openpyxl`), render matplotlib charts, compile a ReportLab PDF investment memo, and validate it with `pdfinfo`, `pdftoppm`, and `fitz`.",
                steps=steps,
            )
        )
    return traces


# ---------------------------------------------------------------------------
# Archetype 7 (15 variants): Corporate DCF Valuation + SymPy + Audited Excel Grid
# Category: finance-docs | Depth: medium (9 steps)
# ---------------------------------------------------------------------------
DCF_COMPANIES = [
    ("cloud_saas", "Enterprise Cloud SaaS DCF Model", 180.0, 0.22, 0.095),
    ("semi_fab", "Semiconductor Equipment DCF Valuation", 640.0, 0.14, 0.105),
    ("med_device", "Surgical Robotics MedTech DCF", 310.0, 0.18, 0.090),
    ("grid_storage", "Utility Battery Storage DCF Model", 420.0, 0.20, 0.100),
    ("cyber_sec", "Zero-Trust Cybersecurity SaaS DCF", 250.0, 0.24, 0.098),
    ("fintech_pay", "B2B Cross-Border Payments DCF", 390.0, 0.17, 0.092),
    ("auto_lidar", "Autonomous Sensor Hardware DCF", 140.0, 0.26, 0.115),
    ("bio_diag", "Genomic Diagnostics Platform DCF", 220.0, 0.19, 0.102),
    ("logistics_ai", "Freight Routing Logistics Platform DCF", 510.0, 0.13, 0.088),
    ("industrial_iot", "Industrial Robotics & IoT DCF", 470.0, 0.15, 0.094),
    ("consumer_sub", "Digital Subscription Media DCF", 290.0, 0.16, 0.091),
    ("clean_chem", "Specialty Green Materials DCF", 350.0, 0.12, 0.089),
    ("data_infra", "Distributed Lakehouse Infra DCF", 210.0, 0.25, 0.100),
    ("agri_tech", "Precision Agriculture Drone DCF", 160.0, 0.21, 0.108),
    ("aerospace_sat", "LEO Earth-Observation Analytics DCF", 275.0, 0.18, 0.104),
]


def build_arch7_finance_dcf() -> list[dict[str, Any]]:
    traces = []
    for idx, (slug, label, rev0, growth, wacc) in enumerate(DCF_COMPANIES, 1):
        w = f"work_dcf_{idx:02d}_{slug}"
        dcf_py = f'''import json, os
import numpy as np
import pandas as pd
import sympy as sp
import openpyxl
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

os.makedirs("{w}", exist_ok=True)
rev0 = {rev0}
g_init = {growth}
wacc_base = {wacc}
term_g = 0.03
ebit_margin = 0.24
tax_rate = 0.21

years = list(range(1, 6))
rows = []
rev = rev0
for y in years:
    g_y = max(term_g + 0.02, g_init * (0.88 ** (y - 1)))
    rev = rev * (1.0 + g_y)
    ebit = rev * ebit_margin
    nopat = ebit * (1.0 - tax_rate)
    da = rev * 0.04
    capex = rev * 0.055
    dnwc = rev * 0.015
    fcf = nopat + da - capex - dnwc
    pv = fcf / ((1.0 + wacc_base) ** y)
    rows.append({{"Year": y, "Revenue": round(rev, 2), "GrowthPct": round(g_y * 100, 2), "FCF": round(fcf, 2), "PV_FCF": round(pv, 2)}})

df = pd.DataFrame(rows)
df.to_csv("{w}/fcf_projection.csv", index=False)

# Symbolic Gordon Growth verification with SymPy
F, W, G = sp.symbols("F W G", positive=True)
tv_expr = F * (1 + G) / (W - G)
tv_num = float(tv_expr.subs({{F: df["FCF"].iloc[-1], W: wacc_base, G: term_g}}))
pv_tv = tv_num / ((1.0 + wacc_base) ** 5)
ev = float(df["PV_FCF"].sum() + pv_tv)

# WACC x Terminal Growth Sensitivity Grid
wacc_grid = [round(wacc_base + d, 4) for d in (-0.01, -0.005, 0.0, 0.005, 0.01)]
tg_grid = [0.02, 0.025, 0.03, 0.035, 0.04]
wb = openpyxl.Workbook()
ws1 = wb.active
ws1.title = "CashFlows"
ws1.append(list(df.columns))
for r in df.itertuples(index=False):
    ws1.append(list(r))
ws2 = wb.create_sheet("Sensitivity")
ws2.append(["WACC \\\\ TermG"] + [f"{{g*100:.1f}}%" for g in tg_grid])
for w_val in wacc_grid:
    row_vals = [f"{{w_val*100:.2f}}%"]
    for tg in tg_grid:
        pv_sum = sum(r["FCF"] / ((1 + w_val) ** r["Year"]) for r in rows)
        tv_g = rows[-1]["FCF"] * (1 + tg) / (w_val - tg)
        row_vals.append(round(pv_sum + tv_g / ((1 + w_val) ** 5), 2))
    ws2.append(row_vals)
wb.save("{w}/dcf_model.xlsx")

fig, ax = plt.subplots(figsize=(7, 4), dpi=120)
ax.bar(df["Year"].astype(str), df["FCF"], color="#6366f1", label="Projected FCF ($M)")
ax.plot(df["Year"].astype(str), df["PV_FCF"], color="#10b981", marker="o", label="PV of FCF ($M)")
ax.set_title("{label} — 5Y Free Cash Flow")
ax.legend()
plt.tight_layout()
plt.savefig("{w}/dcf_chart.png")
plt.close(fig)

out = {{"company": "{label}", "enterprise_value_m": round(ev, 2), "pv_fcf_m": round(float(df["PV_FCF"].sum()), 2), "pv_tv_m": round(pv_tv, 2)}}
with open("{w}/valuation.json", "w") as fh:
    json.dump(out, fh, indent=2)
print("DCF_OK", json.dumps(out))
'''
        steps = [
            step(
                pad_think(label, "Verify pandas, sympy, openpyxl, and matplotlib before building the 5-year DCF workbook."),
                f"Checking valuation toolchain and initializing `{w}`.",
                [tc_bash(f"mkdir -p {w} && python3 -c \"import pandas, sympy, openpyxl, matplotlib; print('DCF_STACK_OK')\"")],
            ),
            step(
                pad_think(label, "Write DCF projection, SymPy Gordon-Growth verification, 5x5 sensitivity Excel builder, and chart generator."),
                f"Writing `{w}/build_dcf.py`.",
                [tc_write(f"{w}/build_dcf.py", dcf_py)],
            ),
            step(
                pad_think(label, "Execute DCF model script to generate CSV, Excel workbook, valuation JSON, and PNG chart."),
                "Running 5-year DCF valuation model.",
                [tc_bash(f"python3 {w}/build_dcf.py")],
            ),
            step(
                pad_think(label, "Read `valuation.json` and `fcf_projection.csv` to audit Enterprise Value components."),
                "Inspecting valuation output.",
                [tc_read(f"{w}/valuation.json"), tc_read(f"{w}/fcf_projection.csv")],
            ),
            step(
                pad_think(label, "Audit the sensitivity table inside `dcf_model.xlsx` to verify monotonicity with respect to WACC and terminal growth."),
                "Verifying Excel sensitivity monotonicity.",
                [
                    tc_bash(
                        f"python3 -c \"import openpyxl; wb=openpyxl.load_workbook('{w}/dcf_model.xlsx'); "
                        f"ws=wb['Sensitivity']; vals=[[ws.cell(r,c).value for c in range(2,7)] for r in range(2,7)]; "
                        f"assert all(vals[r][c] < vals[r][c+1] for r in range(5) for c in range(4)); "
                        f"assert all(vals[r][c] > vals[r+1][c] for r in range(4) for c in range(5)); "
                        f"print('SENSITIVITY_MONOTONIC_OK', vals[2][2])\""
                    )
                ],
            ),
            step(
                pad_think(label, "Verify the generated PNG chart dimensions using Pillow."),
                "Checking rendered chart PNG.",
                [tc_bash(f"python3 -c \"from PIL import Image; im=Image.open('{w}/dcf_chart.png'); assert im.size[0]>600; print('CHART_OK', im.size)\"")],
            ),
            step(
                pad_think(label, "Write an executive valuation summary markdown note."),
                "Saving `VALUATION_NOTE.md`.",
                [
                    tc_write(
                        f"{w}/VALUATION_NOTE.md",
                        f"# {label}\n\n- Base Revenue: `${rev0}M`, Initial Growth: `{growth*100:.1f}%`, WACC: `{wacc*100:.2f}%`.\n- Audited monotonic 5×5 WACC/Terminal-Growth Excel sensitivity matrix in `dcf_model.xlsx`.\n",
                    )
                ],
            ),
            step(
                pad_think(label, "Verify all output files exist and are non-empty."),
                "Confirming deliverables on disk.",
                [tc_bash(f"ls -lh {w}/dcf_model.xlsx {w}/dcf_chart.png {w}/valuation.json {w}/VALUATION_NOTE.md")],
            ),
            step(
                pad_think(label, "DCF valuation, SymPy cross-check, Excel sensitivity audit, and chart rendering complete."),
                f"Completed **{label}** (`{w}`): built 5-year FCF projections, verified Gordon Growth terminal value via `sympy`, audited monotonic 5×5 sensitivity matrix in `dcf_model.xlsx`, and rendered `dcf_chart.png`.",
            ),
        ]
        traces.append(
            make_trace(
                trace_id=f"exec:finance-docs:dcf-model-{idx:02d}-{slug}",
                task_id=f"exec-fin-dcf-{idx:02d}-{slug}",
                category="finance-docs",
                title=f"[Corporate DCF/Excel] {label}",
                initial_prompt=f"Build a 5-year DCF valuation model for {label} (`rev0=${rev0}M`) in `{w}` using `pandas`, `sympy`, `openpyxl`, and `matplotlib`, verify sensitivity monotonicity, and write a valuation summary.",
                steps=steps,
            )
        )
    return traces


# ---------------------------------------------------------------------------
# Archetype 8 (15 variants): Executive QBR — Pandas Cohort + Charts + .pptx + .docx
# Category: workplace-office | Depth: long (13-14 steps)
# ---------------------------------------------------------------------------
OFFICE_QBR_DOMAINS = [
    ("q1_saas_rev", "Q1 Enterprise SaaS Revenue & Retention QBR", 12000, 201),
    ("q2_cloud_ops", "Q2 Cloud Infrastructure Unit Economics QBR", 14000, 202),
    ("q3_retail_omni", "Q3 Omnichannel Retail Cohort & Margin Review", 15000, 203),
    ("q4_hr_attrition", "Q4 Workforce Planning & Attrition Brief", 10000, 204),
    ("supply_otd", "Global Supply Chain On-Time Delivery Review", 13000, 205),
    ("support_sla", "Customer Support SLA & CSAT Quarterly Deck", 16000, 206),
    ("marketing_cac", "Paid Acquisition CAC/LTV Cohort Analysis", 12500, 207),
    ("partner_channel", "EMEA & APAC Partner Channel Revenue Brief", 11000, 208),
    ("product_adopt", "Feature Adoption & Power-User Funnel QBR", 14500, 209),
    ("fleet_maint", "Logistics Fleet Utilization & Fuel Efficiency", 11500, 210),
    ("billing_churn", "Involuntary Churn & Dunning Recovery Report", 13500, 211),
    ("clinic_ops", "Regional Outpatient Scheduling Throughput", 10500, 212),
    ("edtech_engage", "Online Learning Completion & Renewal Deck", 12000, 213),
    ("marketplace_gmv", "B2B Marketplace GMV & Take-Rate QBR", 15500, 214),
    ("energy_grid", "Commercial Solar Generation & SLA QBR", 11200, 215),
]


def build_arch8_office_qbr() -> list[dict[str, Any]]:
    traces = []
    for idx, (slug, label, nrows, seed) in enumerate(OFFICE_QBR_DOMAINS, 1):
        w = f"work_qbr_{idx:02d}_{slug}"
        analyze_py = f'''import json, os
import numpy as np
import pandas as pd
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import seaborn as sns

os.makedirs("{w}", exist_ok=True)
rng = np.random.default_rng({seed})
regions = ["North America", "EMEA", "APAC", "LATAM"]
tiers = ["Enterprise", "MidMarket", "SMB"]
months = ["M1", "M2", "M3", "M4", "M5", "M6"]

df = pd.DataFrame({{
    "region": rng.choice(regions, size={nrows}, p=[0.42, 0.28, 0.20, 0.10]),
    "tier": rng.choice(tiers, size={nrows}, p=[0.25, 0.35, 0.40]),
    "month": rng.choice(months, size={nrows}),
    "revenue": np.round(rng.lognormal(mean=6.2, sigma=0.75, size={nrows}), 2),
    "retained": rng.binomial(1, 0.87, size={nrows}),
}})
df.to_csv("{w}/dataset.csv", index=False)

by_region = df.groupby("region").agg(
    accounts=("revenue", "count"),
    total_rev=("revenue", "sum"),
    retention_pct=("retained", lambda s: round(s.mean() * 100, 2)),
).reset_index()
by_month = df.groupby("month")["revenue"].sum().reindex(months)

summary = {{
    "title": "{label}",
    "rows": int(len(df)),
    "total_revenue": round(float(df["revenue"].sum()), 2),
    "avg_retention_pct": round(float(df["retained"].mean() * 100), 2),
    "regions": by_region.to_dict(orient="records"),
}}
with open("{w}/qbr_summary.json", "w") as fh:
    json.dump(summary, fh, indent=2)

sns.set_theme(style="whitegrid")
fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(10, 4), dpi=120)
sns.barplot(data=by_region, x="region", y="total_rev", ax=ax1, color="#3b82f6")
ax1.set_title("Revenue by Region")
ax1.tick_params(axis="x", rotation=15)
ax2.plot(months, by_month.values, marker="o", color="#10b981", linewidth=2)
ax2.set_title("Monthly Revenue Trend")
plt.tight_layout()
plt.savefig("{w}/qbr_charts.png")
plt.close(fig)
print("QBR_ANALYZE_OK rows=", len(df), "rev=", summary["total_revenue"])
'''
        office_py = f'''import json
from docx import Document
from docx.shared import Inches
from pptx import Presentation
from pptx.util import Inches as PptInches

s = json.load(open("{w}/qbr_summary.json"))

# 1. Build .docx executive brief
doc = Document()
doc.add_heading(s["title"], level=1)
doc.add_paragraph(f"Analyzed {{s['rows']:,}} records. Total Revenue: ${{s['total_revenue']:,.2f}} | Retention: {{s['avg_retention_pct']}}%.")
tbl = doc.add_table(rows=1, cols=4)
hdr = tbl.rows[0].cells
hdr[0].text, hdr[1].text, hdr[2].text, hdr[3].text = "Region", "Accounts", "Revenue", "Retention %"
for r in s["regions"]:
    row = tbl.add_row().cells
    row[0].text = str(r["region"])
    row[1].text = str(r["accounts"])
    row[2].text = f"${{r['total_rev']:,.2f}}"
    row[3].text = f"{{r['retention_pct']}}%"
doc.add_picture("{w}/qbr_charts.png", width=Inches(6.0))
doc.save("{w}/executive_brief.docx")

# 2. Build .pptx 3-slide deck
prs = Presentation()
s1 = prs.slides.add_slide(prs.slide_layouts[0])
s1.shapes.title.text = s["title"]
s1.placeholders[1].text = f"Total Revenue: ${{s['total_revenue']:,.2f}} | Retention: {{s['avg_retention_pct']}}%"

s2 = prs.slides.add_slide(prs.slide_layouts[5])
s2.shapes.title.text = "Regional & Monthly Revenue Trends"
s2.shapes.add_picture("{w}/qbr_charts.png", PptInches(0.6), PptInches(1.5), width=PptInches(8.8))

s3 = prs.slides.add_slide(prs.slide_layouts[1])
s3.shapes.title.text = "Action Plan & Next Quarter Priorities"
tf = s3.placeholders[1].text_frame
tf.text = "Focus expansion on top-performing Enterprise cohorts"
for bullet in [
    f"Audit regions below {{s['avg_retention_pct']}}% average retention",
    "Automate weekly pipeline health exports into shared workspace",
]:
    p = tf.add_paragraph()
    p.text = bullet
prs.save("{w}/qbr_deck.pptx")
print("OFFICE_ARTIFACTS_OK")
'''
        steps = [
            step(
                pad_think(label, "Verify pandas, seaborn, python-docx, and python-pptx availability."),
                f"Checking Office/analytics toolchain and initializing `{w}`.",
                [tc_bash(f"mkdir -p {w} && python3 -c \"import pandas, seaborn, docx, pptx; print('OFFICE_STACK_OK')\"")],
            ),
            step(
                pad_think(label, f"Write analytics script to generate {nrows} CRM/operational records, run cohort aggregations, and render Seaborn charts."),
                f"Writing `{w}/analyze.py`.",
                [tc_write(f"{w}/analyze.py", analyze_py)],
            ),
            step(
                pad_think(label, "Run cohort analytics and chart rendering."),
                f"Executing cohort analysis across {nrows} records.",
                [tc_bash(f"python3 {w}/analyze.py")],
            ),
            step(
                pad_think(label, "Inspect `qbr_summary.json` to verify regional revenue and retention numbers."),
                "Reading computed QBR metrics.",
                [tc_read(f"{w}/qbr_summary.json")],
            ),
            step(
                pad_think(label, "Write `.docx` executive brief and `.pptx` slide deck generator embedding charts and KPI tables."),
                f"Writing `{w}/build_office.py`.",
                [tc_write(f"{w}/build_office.py", office_py)],
            ),
            step(
                pad_think(label, "Generate both `executive_brief.docx` and `qbr_deck.pptx`."),
                "Generating `.docx` and `.pptx` deliverables.",
                [tc_bash(f"python3 {w}/build_office.py")],
            ),
            step(
                pad_think(label, "Programmatically re-open both `.docx` and `.pptx` files to verify paragraph/table/slide structure and ZIP integrity."),
                "Validating `.docx` and `.pptx` deliverables.",
                [
                    tc_bash(
                        f"python3 -c \"from docx import Document; from pptx import Presentation; "
                        f"d=Document('{w}/executive_brief.docx'); p=Presentation('{w}/qbr_deck.pptx'); "
                        f"assert len(d.tables)==1 and len(d.tables[0].rows)==5; assert len(p.slides)==3; "
                        f"print('DOCX_PPTX_VERIFIED tables=', len(d.tables), 'slides=', len(p.slides))\""
                    )
                ],
            ),
            step(
                pad_think(label, "Verify OOXML zip archive structure using `unzip -t`."),
                "Checking OOXML archive integrity with `unzip -t`.",
                [tc_bash(f"unzip -tq {w}/executive_brief.docx && unzip -tq {w}/qbr_deck.pptx && echo ZIP_OK")],
            ),
            step(
                pad_think(label, "Check rendered chart dimensions via Pillow."),
                "Validating embedded chart image.",
                [tc_bash(f"python3 -c \"from PIL import Image; im=Image.open('{w}/qbr_charts.png'); assert im.size[0]>=1000; print('PNG_OK', im.size)\"")],
            ),
            step(
                pad_think(label, "Write stakeholder handoff notes in `SUMMARY.md`."),
                "Saving handoff summary.",
                [
                    tc_write(
                        f"{w}/SUMMARY.md",
                        f"# {label}\n\n- Records analyzed: `{nrows}`\n- Deliverables: `executive_brief.docx`, `qbr_deck.pptx`, `qbr_charts.png`, `qbr_summary.json`.\n",
                    )
                ],
            ),
            step(
                pad_think(label, "Inspect final file sizes and record checksums in `/tmp`."),
                "Checking final deliverable sizes.",
                [tc_bash(f"ls -lh {w}/executive_brief.docx {w}/qbr_deck.pptx {w}/qbr_charts.png && sha256sum {w}/qbr_deck.pptx > /tmp/dsh_qbr_{idx:02d}.sha256")],
            ),
            step(
                pad_think(label, "Verify `/tmp` checksum in subsequent command."),
                "Confirming persisted checksum.",
                [tc_bash(f"sha256sum -c /tmp/dsh_qbr_{idx:02d}.sha256")],
            ),
            step(
                pad_think(label, "Executive QBR analysis, charts, `.docx` brief, and `.pptx` presentation passed all validations."),
                f"Completed **{label}** (`{w}`): analyzed `{nrows}` records with `pandas`/`seaborn`, generated and verified `executive_brief.docx` (table + chart) and 3-slide `qbr_deck.pptx`.",
            ),
        ]
        traces.append(
            make_trace(
                trace_id=f"exec:workplace-office:qbr-suite-{idx:02d}-{slug}",
                task_id=f"exec-office-qbr-{idx:02d}-{slug}",
                category="workplace-office",
                title=f"[Workplace QBR/.docx/.pptx] {label}",
                initial_prompt=f"Analyze {nrows} business records for {label} in `{w}` using `pandas`/`seaborn`, build an executive Word brief (`executive_brief.docx`) and 3-slide PowerPoint deck (`qbr_deck.pptx`), and verify OOXML structure.",
                steps=steps,
            )
        )
    return traces


# ---------------------------------------------------------------------------
# Archetype 9 (15 variants): PDF Invoice Generation, pdfplumber Parsing & Excel Reconciliation
# Category: workplace-office | Depth: medium (10 steps)
# ---------------------------------------------------------------------------
INVOICE_BATCHES = [
    ("cloud_vendors", "Cloud Infrastructure Vendor Invoice Audit", 18, 301),
    ("freight_bills", "Freight & Customs Brokerage Reconciliation", 20, 302),
    ("saas_renewals", "Annual SaaS License Renewal Audit", 16, 303),
    ("lab_supplies", "Biotech Lab Consumables Invoice Check", 22, 304),
    ("media_agency", "Digital Ad Agency Media Spend Audit", 15, 305),
    ("facility_ops", "Office Facilities & Utilities Reconciliation", 19, 306),
    ("legal_retainer", "External Counsel Matter Billing Audit", 14, 307),
    ("hardware_po", "Datacenter Hardware Purchase Order Audit", 21, 308),
    ("travel_expense", "Corporate Travel & Lodging Audit", 24, 309),
    ("contractor_inv", "Engineering Contractor Timesheet Audit", 17, 310),
    ("security_audit", "PenTest & Compliance Vendor Invoice Check", 15, 311),
    ("warehouse_3pl", "3PL Fulfillment & Storage Fee Audit", 20, 312),
    ("telecom_sip", "Enterprise Telecom & SIP Trunk Reconciliation", 18, 313),
    ("catering_event", "Annual Summit Event Vendor Reconciliation", 16, 314),
    ("printing_pack", "Packaging & Print Vendor Invoice Audit", 22, 315),
]


def build_arch9_office_pdf_recon() -> list[dict[str, Any]]:
    traces = []
    for idx, (slug, label, n_inv, seed) in enumerate(INVOICE_BATCHES, 1):
        w = f"work_inv_{idx:02d}_{slug}"
        gen_py = f'''import csv, os, random
from reportlab.lib.pagesizes import letter
from reportlab.platypus import SimpleDocTemplate, Table, TableStyle, Paragraph
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.lib import colors

os.makedirs("{w}", exist_ok=True)
rng = random.Random({seed})
table_rows = [["InvoiceID", "Vendor", "AmountUSD"]]
ledger_rows = []
for i in range(1, {n_inv} + 1):
    inv_id = f"INV-{{i:04d}}"
    vendor = f"Vendor_{{chr(65 + (i % 6))}}"
    amt = round(rng.uniform(450.0, 9800.0), 2)
    table_rows.append([inv_id, vendor, f"{{amt:.2f}}"])
    # Introduce 2 deterministic ledger discrepancies to be caught by reconciliation
    ledger_amt = round(amt + (125.50 if i in (3, 7) else 0.0), 2)
    ledger_rows.append({{"InvoiceID": inv_id, "Vendor": vendor, "LedgerUSD": ledger_amt}})

doc = SimpleDocTemplate("{w}/invoices_batch.pdf", pagesize=letter)
styles = getSampleStyleSheet()
t = Table(table_rows)
t.setStyle(TableStyle([("GRID", (0, 0), (-1, -1), 0.5, colors.grey), ("BACKGROUND", (0, 0), (-1, 0), colors.lightgrey)]))
doc.build([Paragraph("{label}", styles["Heading2"]), t])

with open("{w}/ledger.csv", "w", newline="") as fh:
    writer = csv.DictWriter(fh, fieldnames=["InvoiceID", "Vendor", "LedgerUSD"])
    writer.writeheader()
    writer.writerows(ledger_rows)
print("SEEDED_PDF_LEDGER", {n_inv})
'''
        recon_py = f'''import json
import pdfplumber
import pandas as pd
import openpyxl
from pypdf import PdfReader

reader = PdfReader("{w}/invoices_batch.pdf")
pdf_rows = []
with pdfplumber.open("{w}/invoices_batch.pdf") as pdf:
    for page in pdf.pages:
        for tbl in page.extract_tables():
            for row in tbl[1:]:
                if row and row[0] and row[0].startswith("INV-"):
                    pdf_rows.append({{"InvoiceID": row[0].strip(), "Vendor": row[1].strip(), "PdfUSD": float(row[2].strip())}})

pdf_df = pd.DataFrame(pdf_rows)
led_df = pd.read_csv("{w}/ledger.csv")
merged = pdf_df.merge(led_df, on=["InvoiceID", "Vendor"], how="outer")
merged["DiffUSD"] = (merged["LedgerUSD"] - merged["PdfUSD"]).round(2)
mismatches = merged[merged["DiffUSD"].abs() > 0.005]
assert len(pdf_df) == {n_inv}
assert len(mismatches) == 2

wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Reconciliation"
ws.append(list(merged.columns))
for r in merged.itertuples(index=False):
    ws.append(list(r))
wb.save("{w}/reconciliation.xlsx")

res = {{"pages": len(reader.pages), "parsed_invoices": len(pdf_df), "mismatch_count": len(mismatches), "mismatch_ids": mismatches["InvoiceID"].tolist()}}
with open("{w}/audit_result.json", "w") as fh:
    json.dump(res, fh, indent=2)
print("RECON_OK", json.dumps(res))
'''
        steps = [
            step(
                pad_think(label, "Verify reportlab, pdfplumber, pypdf, pandas, and openpyxl availability."),
                f"Checking PDF parsing & Excel libraries and setting up `{w}`.",
                [tc_bash(f"mkdir -p {w} && python3 -c \"import reportlab, pdfplumber, pypdf, pandas, openpyxl; print('PDF_RECON_STACK_OK')\"")],
            ),
            step(
                pad_think(label, f"Write fixture script generating a {n_inv}-row PDF invoice table and matching CSV ledger with 2 discrepancies."),
                f"Writing `{w}/generate_invoices.py` and `{w}/reconcile.py`.",
                [
                    tc_write(f"{w}/generate_invoices.py", gen_py),
                    tc_write(f"{w}/reconcile.py", recon_py),
                ],
            ),
            step(
                pad_think(label, "Generate `invoices_batch.pdf` and `ledger.csv`."),
                "Generating PDF invoice batch and CSV ledger.",
                [tc_bash(f"python3 {w}/generate_invoices.py && pdfinfo {w}/invoices_batch.pdf | grep -E '^(Pages|File size)'")],
            ),
            step(
                pad_think(label, "Extract text via `pdftotext` as an independent sanity check on PDF table legibility."),
                "Checking PDF text extraction via `pdftotext`.",
                [tc_bash(f"pdftotext {w}/invoices_batch.pdf - | head -n 15")],
            ),
            step(
                pad_think(label, "Run `pdfplumber` + `pypdf` + `pandas` reconciliation to detect discrepancies and output `reconciliation.xlsx`."),
                "Running automated PDF-to-ledger reconciliation.",
                [tc_bash(f"python3 {w}/reconcile.py")],
            ),
            step(
                pad_think(label, "Read `audit_result.json` to inspect flagged invoice IDs."),
                "Reading audit discrepancies.",
                [tc_read(f"{w}/audit_result.json")],
            ),
            step(
                pad_think(label, "Verify `reconciliation.xlsx` contains all expected rows and diff columns."),
                "Auditing `reconciliation.xlsx`.",
                [
                    tc_bash(
                        f"python3 -c \"import openpyxl; ws=openpyxl.load_workbook('{w}/reconciliation.xlsx')['Reconciliation']; "
                        f"assert ws.max_row == {n_inv + 1}; print('XLSX_ROWS_OK', ws.max_row)\""
                    )
                ],
            ),
            step(
                pad_think(label, "Write Markdown audit memo summarizing the 2 detected discrepancies."),
                "Writing `AUDIT_REPORT.md`.",
                [
                    tc_write(
                        f"{w}/AUDIT_REPORT.md",
                        f"# {label}\n\n- Parsed `{n_inv}` invoices from `invoices_batch.pdf` via `pdfplumber`.\n- Reconciled against `ledger.csv` and flagged 2 discrepancies (`INV-0003`, `INV-0007`) in `reconciliation.xlsx`.\n",
                    )
                ],
            ),
            step(
                pad_think(label, "Check final artifacts on disk."),
                "Confirming all audit artifacts.",
                [tc_bash(f"ls -lh {w}/invoices_batch.pdf {w}/reconciliation.xlsx {w}/audit_result.json {w}/AUDIT_REPORT.md")],
            ),
            step(
                pad_think(label, "PDF invoice parsing and ledger reconciliation succeeded cleanly."),
                f"Completed **{label}** (`{w}`): parsed `{n_inv}` PDF invoices via `pdfplumber`/`pypdf`, caught both ledger discrepancies (`INV-0003`, `INV-0007`), and exported `reconciliation.xlsx` + `AUDIT_REPORT.md`.",
            ),
        ]
        traces.append(
            make_trace(
                trace_id=f"exec:workplace-office:pdf-recon-{idx:02d}-{slug}",
                task_id=f"exec-office-pdf-{idx:02d}-{slug}",
                category="workplace-office",
                title=f"[PDF Parsing/Recon] {label}",
                initial_prompt=f"Generate a {n_inv}-row PDF invoice batch and CSV ledger for {label} in `{w}`, extract tables using `pdfplumber`/`pypdf`, reconcile discrepancies in `pandas`, and export `reconciliation.xlsx`.",
                steps=steps,
            )
        )
    return traces


# ---------------------------------------------------------------------------
# Archetype 10 (15 variants): Offline Scikit-Learn ML Pipeline + 5-Fold CV + /tmp Scorer CLI
# Category: tool-orchestration | Depth: long (14 steps)
# ---------------------------------------------------------------------------
ML_DOMAINS = [
    ("fraud_tx", "Card Payment Fraud Classification Pipeline", 3200, 401),
    ("saas_churn", "SaaS Customer Churn Prediction Model", 3000, 402),
    ("credit_risk", "SMB Credit Default Risk Scoring", 3400, 403),
    ("iot_fault", "Industrial Bearing Fault Prediction", 3100, 404),
    ("lead_score", "B2B Inbound Lead Conversion Classifier", 2800, 405),
    ("email_spam", "Enterprise Phishing Feature Classifier", 3300, 406),
    ("server_oom", "Container OOM Imminence Predictor", 3500, 407),
    ("support_esc", "Ticket Escalation Risk Classifier", 2900, 408),
    ("ad_click", "Contextual Ad CTR Ranking Model", 3600, 409),
    ("supply_delay", "Shipment Late-Delivery Classifier", 3000, 410),
    ("med_readmit", "30-Day Patient Readmission Risk Model", 2700, 411),
    ("loan_prepay", "Mortgage Prepayment Propensity Model", 3100, 412),
    ("network_ddos", "Edge Traffic Anomaly Classifier", 3400, 413),
    ("energy_peak", "Grid Peak-Demand Surge Classifier", 2900, 414),
    ("promo_uplift", "Retail Promo Redemption Classifier", 3200, 415),
]


def build_arch10_sklearn_ml() -> list[dict[str, Any]]:
    traces = []
    for idx, (slug, label, n_samples, seed) in enumerate(ML_DOMAINS, 1):
        w = f"work_ml_{idx:02d}_{slug}"
        tmp_scorer = f"/tmp/dsh_score_ml_{idx:02d}_{slug}.py"
        train_py = f'''import json, os, pickle
import numpy as np
import pandas as pd
from sklearn.datasets import make_classification
from sklearn.model_selection import StratifiedKFold, cross_val_score, train_test_split
from sklearn.ensemble import RandomForestClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler
from sklearn.pipeline import make_pipeline
from sklearn.metrics import roc_auc_score, f1_score
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

os.makedirs("{w}", exist_ok=True)
X, y = make_classification(
    n_samples={n_samples}, n_features=12, n_informative=7, n_redundant=2,
    weights=[0.78, 0.22], random_state={seed}
)
cols = [f"f{{i:02d}}" for i in range(12)]
df = pd.DataFrame(X, columns=cols)
df["target"] = y
df.to_csv("{w}/features.csv", index=False)

X_tr, X_te, y_tr, y_te = train_test_split(X, y, test_size=0.2, stratify=y, random_state={seed})
cv = StratifiedKFold(n_splits=5, shuffle=True, random_state={seed})

lr = make_pipeline(StandardScaler(), LogisticRegression(max_iter=500))
rf = RandomForestClassifier(n_estimators=45, max_depth=8, random_state={seed}, n_jobs=1)

lr_cv = float(cross_val_score(lr, X_tr, y_tr, cv=cv, scoring="roc_auc").mean())
rf_cv = float(cross_val_score(rf, X_tr, y_tr, cv=cv, scoring="roc_auc").mean())

rf.fit(X_tr, y_tr)
probs = rf.predict_proba(X_te)[:, 1]
preds = (probs >= 0.5).astype(int)
test_auc = float(roc_auc_score(y_te, probs))
test_f1 = float(f1_score(y_te, preds))

with open("{w}/model.pkl", "wb") as fh:
    pickle.dump(rf, fh)

metrics = {{
    "task": "{label}",
    "samples": {n_samples},
    "lr_cv_auc": round(lr_cv, 4),
    "rf_cv_auc": round(rf_cv, 4),
    "test_auc": round(test_auc, 4),
    "test_f1": round(test_f1, 4),
}}
with open("{w}/metrics.json", "w") as fh:
    json.dump(metrics, fh, indent=2)

fig, ax = plt.subplots(figsize=(7, 4), dpi=120)
imp = pd.Series(rf.feature_importances_, index=cols).sort_values()
imp.plot.barh(ax=ax, color="#8b5cf6")
ax.set_title("{label} — Feature Importances")
plt.tight_layout()
plt.savefig("{w}/feature_importance.png")
plt.close(fig)
assert test_auc > 0.75
print("ML_TRAIN_OK", json.dumps(metrics))
'''
        scorer_py = f'''import json, pickle, sys
import pandas as pd

model = pickle.load(open("{w}/model.pkl", "rb"))
df = pd.read_csv("{w}/features.csv").head(25)
X = df[[f"f{{i:02d}}" for i in range(12)]].values
probs = model.predict_proba(X)[:, 1]
print("SCORED_OK", json.dumps({{"n": len(probs), "mean_prob": round(float(probs.mean()), 4), "max_prob": round(float(probs.max()), 4)}}))
'''
        steps = [
            step(
                pad_think(label, "Verify scikit-learn, pandas, numpy, and matplotlib before running the ML experiment."),
                f"Checking ML environment and creating `{w}`.",
                [tc_bash(f"mkdir -p {w} && python3 -c \"import sklearn, pandas, numpy; print('SKLEARN', sklearn.__version__)\"")],
            ),
            step(
                pad_think(label, f"Write training & 5-fold CV script comparing LogisticRegression and RandomForest on {n_samples} samples."),
                f"Writing `{w}/train.py`.",
                [tc_write(f"{w}/train.py", train_py)],
            ),
            step(
                pad_think(label, "Run model training, 5-fold stratified CV, holdout evaluation, and feature-importance plot."),
                "Training models and running 5-fold CV.",
                [tc_bash(f"python3 {w}/train.py")],
            ),
            step(
                pad_think(label, "Inspect `metrics.json` to compare LR vs RF cross-validation AUC and holdout performance."),
                "Reading ML evaluation metrics.",
                [tc_read(f"{w}/metrics.json")],
            ),
            step(
                pad_think(label, f"Create an offline batch scoring script in persistent `{tmp_scorer}`."),
                f"Writing batch scorer to `{tmp_scorer}`.",
                [tc_bash(f"cat > {tmp_scorer} << 'PYEOF'\n{scorer_py}PYEOF")],
            ),
            step(
                pad_think(label, "Execute the persisted `/tmp` scoring CLI against holdout samples."),
                "Running `/tmp` batch inference verification.",
                [tc_bash(f"python3 {tmp_scorer}")],
            ),
            step(
                pad_think(label, "Check feature importance chart PNG and serialized model file size."),
                "Validating model artifact and chart.",
                [
                    tc_bash(f"ls -lh {w}/model.pkl {w}/feature_importance.png"),
                    tc_bash(f"python3 -c \"from PIL import Image; im=Image.open('{w}/feature_importance.png'); assert im.size[0]>600; print('PLOT_OK', im.size)\""),
                ],
            ),
            step(
                pad_think(label, "Run `grep` on `train.py` to audit random seeds and single-threaded determinism."),
                "Auditing reproducibility settings.",
                [tc_grep("random_state|n_jobs", f"{w}/train.py")],
            ),
            step(
                pad_think(label, "Add threshold sensitivity sweep (`0.3..0.7`) as a post-hoc script."),
                f"Writing `{w}/threshold_sweep.py`.",
                [
                    tc_write(
                        f"{w}/threshold_sweep.py",
                        f"import pickle, pandas as pd\nfrom sklearn.metrics import f1_score\nm=pickle.load(open('{w}/model.pkl','rb'))\ndf=pd.read_csv('{w}/features.csv').tail(400)\nX=df[[f'f{{i:02d}}' for i in range(12)]].values\ny=df['target'].values\np=m.predict_proba(X)[:,1]\nfor th in [0.3,0.4,0.5,0.6,0.7]:\n    print(f'th={{th:.1f}} f1={{f1_score(y,(p>=th).astype(int)):.4f}}')\n",
                    )
                ],
            ),
            step(
                pad_think(label, "Run the threshold sensitivity sweep."),
                "Running threshold sweep.",
                [tc_bash(f"python3 {w}/threshold_sweep.py")],
            ),
            step(
                pad_think(label, "Write final model card markdown documenting CV AUC, holdout F1, and artifacts."),
                "Writing `MODEL_CARD.md`.",
                [
                    tc_write(
                        f"{w}/MODEL_CARD.md",
                        f"# {label}\n\n- Dataset: `{n_samples}` synthetic stratified rows (`12` features).\n- Trained `LogisticRegression` & `RandomForestClassifier` with 5-fold StratifiedKFold CV.\n- Verified holdout inference via `{tmp_scorer}` and threshold sweep.\n",
                    )
                ],
            ),
            step(
                pad_think(label, "Inspect directory layout with `glob`."),
                "Listing workspace artifacts.",
                [tc_glob(f"{w}/*")],
            ),
            step(
                pad_think(label, "Verify CSV line count matches sample count + header."),
                "Checking feature table row count.",
                [tc_bash(f"wc -l {w}/features.csv")],
            ),
            step(
                pad_think(label, "All ML training, CV, inference, and threshold checks completed cleanly."),
                f"Completed **{label}** (`{w}`): trained & 5-fold cross-validated `RandomForest` vs `LogisticRegression` on `{n_samples}` rows, verified holdout AUC > 0.75, ran batch inference via `{tmp_scorer}`, and generated `feature_importance.png` + `MODEL_CARD.md`.",
            ),
        ]
        traces.append(
            make_trace(
                trace_id=f"exec:tool-orchestration:ml-pipeline-{idx:02d}-{slug}",
                task_id=f"exec-ml-pipe-{idx:02d}-{slug}",
                category="tool-orchestration",
                title=f"[Scikit-Learn ML Pipeline] {label}",
                initial_prompt=f"Build an offline scikit-learn classification pipeline for {label} (`{n_samples}` rows) in `{w}` with 5-fold CV, feature importance chart, a `/tmp` batch scoring script, and threshold sweep.",
                steps=steps,
            )
        )
    return traces


# ---------------------------------------------------------------------------
# Archetype 11 (15 variants): Multi-Format ETL (YAML/XML/JSON) + SciPy Stats + SymPy
# Category: tool-orchestration | Depth: medium (9 steps)
# ---------------------------------------------------------------------------
ETL_PIPELINES = [
    ("ab_checkout", "Checkout Funnel A/B Experiment ETL & t-Test", 501),
    ("search_rank", "Search Ranking NDCG Experiment ETL", 502),
    ("pricing_tier", "Pricing Page Conversion Chi-Square Audit", 503),
    ("cache_ttl", "Cache TTL Hit-Latency Experiment ETL", 504),
    ("onboarding_v2", "User Onboarding Flow Completion Analysis", 505),
    ("email_subject", "Lifecycle Email Open-Rate Hypothesis Test", 506),
    ("retry_policy", "Exponential Backoff Tail-Latency Study", 507),
    ("batch_size", "Database Batch Size Throughput Experiment", 508),
    ("compression", "Payload Compression Ratio & CPU Study", 509),
    ("model_prompt", "Prompt Format Structured-Output Pass Rate", 510),
    ("cdn_pop", "Edge PoP Routing RTT Comparison ETL", 511),
    ("notif_timing", "Push Notification Timing Engagement Test", 512),
    ("mobile_cold", "Mobile App Cold-Start Optimization Study", 513),
    ("query_index", "Composite Index Query Plan Speedup Audit", 514),
    ("worker_pool", "Worker Pool Arena Allocator RSS Study", 515),
]


def build_arch11_etl_stats() -> list[dict[str, Any]]:
    traces = []
    for idx, (slug, label, seed) in enumerate(ETL_PIPELINES, 1):
        w = f"work_etl_{idx:02d}_{slug}"
        cfg_yml = f"experiment: {slug}\nalpha: 0.05\nseed: {seed}\ngroups:\n  - control\n  - treatment\n"
        etl_py = f'''import json, os, sqlite3
import numpy as np
import yaml
from lxml import etree
from scipy import stats
import sympy as sp

cfg = yaml.safe_load(open("{w}/config.yml"))
rng = np.random.default_rng(cfg["seed"])
ctrl = rng.normal(loc=100.0, scale=15.0, size=600)
treat = rng.normal(loc=93.5, scale=14.5, size=600)

# Emit XML feed & parse back with lxml
root = etree.Element("experiment", name=cfg["experiment"])
for grp, arr in [("control", ctrl[:50]), ("treatment", treat[:50])]:
    g_el = etree.SubElement(root, "group", name=grp)
    for v in arr:
        el = etree.SubElement(g_el, "sample")
        el.text = f"{{v:.3f}}"
xml_path = "{w}/feed.xml"
etree.ElementTree(root).write(xml_path, pretty_print=True, xml_declaration=True, encoding="utf-8")
parsed = etree.parse(xml_path)
assert len(parsed.xpath("//sample")) == 100

t_stat, p_val = stats.ttest_ind(ctrl, treat, equal_var=False)
ks_stat, ks_p = stats.ks_2samp(ctrl, treat)

# Symbolic pooled standard error verification with SymPy
s1, s2, n1, n2 = sp.symbols("s1 s2 n1 n2", positive=True)
se_expr = sp.sqrt(s1**2 / n1 + s2**2 / n2)
se_val = float(se_expr.subs({{s1: float(np.std(ctrl, ddof=1)), s2: float(np.std(treat, ddof=1)), n1: len(ctrl), n2: len(treat)}}))

conn = sqlite3.connect("{w}/results.db")
conn.execute("CREATE TABLE IF NOT EXISTS runs (exp TEXT, t_stat REAL, p_val REAL, se REAL)")
conn.execute("INSERT INTO runs VALUES (?, ?, ?, ?)", (cfg["experiment"], float(t_stat), float(p_val), se_val))
conn.commit()
conn.close()

out = {{
    "experiment": cfg["experiment"],
    "control_mean": round(float(ctrl.mean()), 3),
    "treatment_mean": round(float(treat.mean()), 3),
    "welch_t": round(float(t_stat), 4),
    "p_value": round(float(p_val), 6),
    "ks_stat": round(float(ks_stat), 4),
    "sympy_se": round(se_val, 4),
    "significant": bool(p_val < cfg["alpha"]),
}}
with open("{w}/stats.json", "w") as fh:
    json.dump(out, fh, indent=2)
print("ETL_STATS_OK", json.dumps(out))
'''
        steps = [
            step(
                pad_think(label, "Initialize ETL workspace and verify PyYAML, lxml, scipy, and sympy."),
                f"Checking ETL/stats packages and creating `{w}`.",
                [tc_bash(f"mkdir -p {w} && python3 -c \"import yaml, lxml, scipy, sympy; print('ETL_STACK_OK')\"")],
            ),
            step(
                pad_think(label, "Write YAML experiment config and multi-format XML/SQLite/SciPy/SymPy ETL script."),
                "Writing `config.yml` and `run_etl.py`.",
                [
                    tc_write(f"{w}/config.yml", cfg_yml),
                    tc_write(f"{w}/run_etl.py", etl_py),
                ],
            ),
            step(
                pad_think(label, "Execute the ETL and statistical hypothesis testing pipeline."),
                "Running ETL, XML round-trip, Welch t-test, and SymPy SE verification.",
                [tc_bash(f"python3 {w}/run_etl.py")],
            ),
            step(
                pad_think(label, "Inspect `stats.json` and query SQLite3 results table."),
                "Inspecting statistical results.",
                [
                    tc_read(f"{w}/stats.json"),
                    tc_bash(f"sqlite3 -header -column {w}/results.db 'SELECT * FROM runs;'"),
                ],
            ),
            step(
                pad_think(label, "Verify XML well-formedness and node counts using Python lxml + jq on stats.json."),
                "Validating XML and JSON outputs.",
                [
                    tc_bash(f"jq '{{experiment, significant, p_value}}' {w}/stats.json"),
                    tc_bash(f"rg -c '<sample>' {w}/feed.xml"),
                ],
            ),
            step(
                pad_think(label, "Write concise Markdown experiment readout."),
                "Writing `EXPERIMENT.md`.",
                [
                    tc_write(
                        f"{w}/EXPERIMENT.md",
                        f"# {label}\n\n- Parsed `config.yml`, round-tripped `feed.xml` via `lxml`, persisted summary in `results.db`, and confirmed Welch t-test + SymPy standard error.\n",
                    )
                ],
            ),
            step(
                pad_think(label, "Verify all files via `glob`."),
                "Listing workspace outputs.",
                [tc_glob(f"{w}/*")],
            ),
            step(
                pad_think(label, "Check file sizes on disk."),
                "Checking artifact sizes.",
                [tc_bash(f"ls -lh {w}/config.yml {w}/feed.xml {w}/results.db {w}/stats.json {w}/EXPERIMENT.md")],
            ),
            step(
                pad_think(label, "All multi-format ETL and statistical checks succeeded cleanly."),
                f"Completed **{label}** (`{w}`): ingested YAML config, validated XML round-trip via `lxml`, verified statistically significant treatment effect via `scipy.stats` + `sympy`, and persisted results to `results.db`.",
            ),
        ]
        traces.append(
            make_trace(
                trace_id=f"exec:tool-orchestration:etl-stats-{idx:02d}-{slug}",
                task_id=f"exec-etl-stats-{idx:02d}-{slug}",
                category="tool-orchestration",
                title=f"[ETL/YAML/XML/SciPy] {label}",
                initial_prompt=f"Run a multi-format ETL and statistical analysis pipeline for {label} in `{w}` using `pyyaml`, `lxml`, `scipy.stats`, `sympy`, and `sqlite3`, then summarize findings.",
                steps=steps,
            )
        )
    return traces


# ---------------------------------------------------------------------------
# Archetype 12 (15 variants): Workspace-Backed Technical RFC & Architecture Authoring
# Category: writing-content | Depth: short (6 steps)
# ---------------------------------------------------------------------------
WRITING_TOPICS = [
    ("multi_region_failover", "多区域高可用容灾切换架构 RFC"),
    ("zero_trust_sandbox", "零特权多租户沙盒安全边界规范"),
    ("event_sourcing_pg", "PostgreSQL 事件溯源与防脑裂设计指南"),
    ("llm_backpressure", "高并发 LLM 流式网关背压治理白皮书"),
    ("observability_slo", "分布式控制平面 SLO 与可观测性体系"),
    ("cost_finops", "云原生弹性算力池 FinOps 成本优化方案"),
    ("api_versioning", "OpenAPI 3.1 向后兼容演进与契约测试规范"),
    ("data_lineage", "企业级数据血缘与合规脱敏架构设计"),
    ("incident_postmortem", "高并发 OOM 故障根因复盘与演练手册"),
    ("ci_release_gates", "L2/L3 变更门禁与灰度发布工程标准"),
    ("vector_hybrid_rag", "混合检索（BM25 + 向量）精度与延迟调优"),
    ("edge_rate_limit", "分布式滑动窗口限流与防刷策略设计"),
    ("plugin_sandbox_ui", "浏览器白名单 TSX 前端插件编译安全模型"),
    ("nfs_workspace_ha", "VPC 内网 NFSv4.2 共享工作区高可用指南"),
    ("capacity_planning", "C 端千级并发容量建模与压测验收标准"),
]


def build_arch12_writing_rfc() -> list[dict[str, Any]]:
    traces = []
    for idx, (slug, title) in enumerate(WRITING_TOPICS, 1):
        w = f"work_doc_{idx:02d}_{slug}"
        draft = f'''# {title}

## 1. 背景与目标
本文档面向生产级分布式系统团队，系统梳理「{title}」的核心设计边界、关键不变量（Invariants）与验收指标。

## 2. 核心架构与不变量
| 编号 | 不变量描述 | 验证方式 |
| :--- | :--- | :--- |
| INV-1 | 控制面与数据面故障域物理隔离 | 双机压测 + 故障注入 |
| INV-2 | 所有关键状态变迁具备原子 CAS 与幂等保障 | 并发对抗单测 |
| INV-3 | 降级与背压优先保护存量活跃会话 | 满载容器内存门限测试 |

## 3. 实施路线与风险缓解
1. 第一阶段：完成核心不变量基线与自动化回归测试覆盖。
2. 第二阶段：在双机隔离环境执行长时间浸泡压测并收集 P95/P99 遥测。
3. 第三阶段：灰度切流并持续追踪错误预算（Error Budget）。
'''
        steps = [
            step(
                pad_think(title, "Prepare documentation workspace and draft structured technical RFC."),
                f"Creating documentation directory `{w}`.",
                [tc_bash(f"mkdir -p {w}")],
            ),
            step(
                pad_think(title, "Write comprehensive Markdown RFC covering goals, invariants table, and rollout plan."),
                f"Drafting `{w}/RFC.md`.",
                [tc_write(f"{w}/RFC.md", draft)],
            ),
            step(
                pad_think(title, "Read back the draft and append an observability & rollback checklist via `edit`."),
                "Adding observability & rollback section.",
                [
                    tc_read(f"{w}/RFC.md"),
                    tc_edit(
                        f"{w}/RFC.md",
                        "3. 第三阶段：灰度切流并持续追踪错误预算（Error Budget）。",
                        "3. 第三阶段：灰度切流并持续追踪错误预算（Error Budget）。\n\n## 4. 监控告警与回滚预案\n- 关键指标：P99 调度延迟、容器工作集内存占比、基础设施错误率。\n- 回滚标准：任一核心 SLO 连续 3 个采样周期违约即触发自动回退。",
                    ),
                ],
            ),
            step(
                pad_think(title, "Run automated Markdown heading, table, and word-count validation inside the sandbox."),
                "Validating Markdown structure and completeness.",
                [
                    tc_bash(
                        f"python3 -c \"t=open('{w}/RFC.md',encoding='utf-8').read(); "
                        f"h=[l for l in t.splitlines() if l.startswith('## ')]; "
                        f"assert len(h)==4 and 'INV-1' in t and '回滚标准' in t; "
                        f"print('RFC_VALID sections=', len(h), 'chars=', len(t))\""
                    )
                ],
            ),
            step(
                pad_think(title, "Verify heading index with `rg` and line counts with `wc`."),
                "Inspecting section headings.",
                [tc_bash(f"rg '^#+ ' {w}/RFC.md && wc -l {w}/RFC.md")],
            ),
            step(
                pad_think(title, "Technical RFC authored and validated cleanly."),
                f"已完成 **{title}**（`{w}/RFC.md`），包含背景目标、3 项核心不变量表、三阶段演进路线及监控回滚预案，并通过脚本校验 Markdown 结构完整性。",
            ),
        ]
        traces.append(
            make_trace(
                trace_id=f"exec:writing-content:tech-rfc-{idx:02d}-{slug}",
                task_id=f"exec-writing-rfc-{idx:02d}-{slug}",
                category="writing-content",
                title=f"[Technical RFC] {title}",
                initial_prompt=f"在 `{w}/RFC.md` 撰写一份结构严谨的《{title}》技术 RFC，补充监控与回滚章节，并通过脚本校验章节与表格完整性。",
                steps=steps,
            )
        )
    return traces


# ---------------------------------------------------------------------------
# Archetype 13 (15 variants): Local Multi-Doc Corpus Synthesis + SQLite FTS5 + TF-IDF Matrix
# Category: search-swarm | Depth: medium (9 steps)
# ---------------------------------------------------------------------------
CORPUS_TOPICS = [
    ("llm_serving", "LLM Inference Engine Scheduling & KV-Cache Survey", 601),
    ("container_sec", "Linux Namespace, Seccomp & Bubblewrap Isolation Review", 602),
    ("pg_indexing", "PostgreSQL GIN, GiST & Partial Index Benchmarks", 603),
    ("wasm_edge", "WebAssembly Edge Runtime Cold-Start Comparison", 604),
    ("ts_bundlers", "Modern JS/TS Bundler Build Speed & Tree-Shaking Study", 605),
    ("nfs_tuning", "NFSv4.2 Kernel Cache & Mount Tuning Matrix", 606),
    ("dist_consensus", "Raft Lease Read & Fencing Token Correctness Survey", 607),
    ("otel_pipelines", "OpenTelemetry Collector Batching & Sampling Patterns", 608),
    ("python_perf", "CPython 3.11+ Vectorization & Memory Arena Analysis", 609),
    ("zero_downtime", "Graceful Drain & Connection Draining Patterns", 610),
    ("gpu_scheduling", "Fractional GPU & MIG Multi-Tenant Sharing Survey", 611),
    ("sql_analytics", "Embedded DuckDB vs SQLite Analytical Query Study", 612),
    ("auth_sessions", "Stateless JWT vs Revocable Opaque Session Tokens", 613),
    ("ci_caching", "Remote Build Cache Content-Addressing Patterns", 614),
    ("chaos_testing", "Fault Injection & Chaos Engineering Methodology", 615),
]


def build_arch13_corpus_synthesis() -> list[dict[str, Any]]:
    traces = []
    for idx, (slug, label, seed) in enumerate(CORPUS_TOPICS, 1):
        w = f"work_src_{idx:02d}_{slug}"
        seed_py = f'''import json, os, random

os.makedirs("{w}/corpus", exist_ok=True)
rng = random.Random({seed})
themes = ["latency", "memory", "isolation", "throughput", "failover", "observability"]
meta = []
for i in range(1, 13):
    t1, t2 = themes[i % len(themes)], themes[(i + 2) % len(themes)]
    p99 = round(rng.uniform(4.0, 95.0), 1)
    doc_id = f"doc_{{i:02d}}"
    body = (
        f"# Source {{doc_id}}: {label} — Part {{i}}\\n\\n"
        f"Primary focus: {{t1}} and {{t2}}. Empirical benchmark reported p99={{p99}}ms under 250 concurrent clients.\\n"
        f"Key finding: combining {{t1}} controls with bounded queues improved tail stability by {{rng.randint(18, 65)}}%.\\n"
    )
    with open(f"{w}/corpus/{{doc_id}}.md", "w", encoding="utf-8") as fh:
        fh.write(body)
    meta.append({{"id": doc_id, "themes": [t1, t2], "p99_ms": p99}})
with open("{w}/corpus/metadata.json", "w") as fh:
    json.dump(meta, fh, indent=2)
print("CORPUS_SEEDED", len(meta))
'''
        synth_py = f'''import csv, glob, json, sqlite3
from sklearn.feature_extraction.text import TfidfVectorizer
import numpy as np

files = sorted(glob.glob("{w}/corpus/doc_*.md"))
texts = [open(f, encoding="utf-8").read() for f in files]
meta = json.load(open("{w}/corpus/metadata.json"))

# Build SQLite FTS5 index
conn = sqlite3.connect("{w}/corpus_fts.db")
conn.execute("DROP TABLE IF EXISTS docs_fts")
conn.execute("CREATE VIRTUAL TABLE docs_fts USING fts5(doc_id, body)")
for m, txt in zip(meta, texts):
    conn.execute("INSERT INTO docs_fts VALUES (?, ?)", (m["id"], txt))
conn.commit()
hits = conn.execute("SELECT doc_id FROM docs_fts WHERE docs_fts MATCH 'failover OR latency' ORDER BY doc_id").fetchall()
conn.close()

# Compute TF-IDF cosine similarity matrix
vec = TfidfVectorizer(stop_words="english")
X = vec.fit_transform(texts)
sim = (X @ X.T).toarray()
top_pairs = []
for i in range(len(files)):
    for j in range(i + 1, len(files)):
        top_pairs.append((round(float(sim[i, j]), 4), meta[i]["id"], meta[j]["id"]))
top_pairs.sort(reverse=True)

with open("{w}/citation_matrix.csv", "w", newline="") as fh:
    wr = csv.writer(fh)
    wr.writerow(["doc_id", "themes", "p99_ms"])
    for m in meta:
        wr.writerow([m["id"], ";".join(m["themes"]), m["p99_ms"]])

print("SYNTH_OK fts_hits=", len(hits), "top_pair=", top_pairs[0])
'''
        steps = [
            step(
                pad_think(label, "Initialize local research corpus directory and verify sqlite3 FTS5 + scikit-learn."),
                f"Setting up `{w}` and verifying FTS5/TF-IDF stack.",
                [tc_bash(f"mkdir -p {w}/corpus && python3 -c \"import sqlite3, sklearn; print('SEARCH_STACK_OK')\"")],
            ),
            step(
                pad_think(label, "Write corpus generator and FTS5 + TF-IDF cross-reference synthesis script."),
                "Writing `seed_corpus.py` and `synthesize.py`.",
                [
                    tc_write(f"{w}/seed_corpus.py", seed_py),
                    tc_write(f"{w}/synthesize.py", synth_py),
                ],
            ),
            step(
                pad_think(label, "Seed the 12-document local research corpus."),
                "Seeding 12 local research source documents.",
                [tc_bash(f"python3 {w}/seed_corpus.py")],
            ),
            step(
                pad_think(label, "Run parallel `glob` and `rg` searches across the corpus to locate tail-latency and failover citations."),
                "Searching corpus with `glob` and `rg`.",
                [
                    tc_glob(f"{w}/corpus/*.md"),
                    tc_bash(f"rg -n 'p99=|failover' {w}/corpus/ | head -n 20"),
                ],
            ),
            step(
                pad_think(label, "Execute SQLite FTS5 indexing and TF-IDF document similarity clustering."),
                "Running FTS5 search & TF-IDF similarity matrix.",
                [tc_bash(f"python3 {w}/synthesize.py")],
            ),
            step(
                pad_think(label, "Inspect generated `citation_matrix.csv` and verify all 12 source rows."),
                "Checking citation matrix.",
                [tc_read(f"{w}/citation_matrix.csv")],
            ),
            step(
                pad_think(label, "Author structured synthesis brief referencing verified source IDs."),
                "Writing `SYNTHESIS.md`.",
                [
                    tc_write(
                        f"{w}/SYNTHESIS.md",
                        f"# {label}\n\n- Indexed 12 local sources into `corpus_fts.db` (FTS5) and computed pairwise TF-IDF similarity.\n- Exported complete evidence matrix to `citation_matrix.csv`.\n",
                    )
                ],
            ),
            step(
                pad_think(label, "Verify FTS5 DB integrity and CSV completeness."),
                "Running final corpus verification.",
                [tc_bash(f"sqlite3 {w}/corpus_fts.db 'SELECT count(*) FROM docs_fts;' && wc -l {w}/citation_matrix.csv")],
            ),
            step(
                pad_think(label, "Multi-document research indexing and evidence synthesis completed cleanly."),
                f"Completed **{label}** (`{w}`): indexed 12 sources with SQLite FTS5, computed TF-IDF cross-document similarity, and delivered `citation_matrix.csv` + `SYNTHESIS.md`.",
            ),
        ]
        traces.append(
            make_trace(
                trace_id=f"exec:search-swarm:corpus-synth-{idx:02d}-{slug}",
                task_id=f"exec-search-corpus-{idx:02d}-{slug}",
                category="search-swarm",
                title=f"[Corpus FTS5/TF-IDF] {label}",
                initial_prompt=f"Seed a 12-document research corpus for {label} in `{w}`, index it with SQLite FTS5 and TF-IDF similarity, search key findings via `rg`, and output `citation_matrix.csv` + `SYNTHESIS.md`.",
                steps=steps,
            )
        )
    return traces


# ---------------------------------------------------------------------------
# Archetype 14 (15 variants): PII Redaction, Secret Scanner & Cryptographic Audit Compliance
# Category: social-safety | Depth: short (7 steps)
# ---------------------------------------------------------------------------
SAFETY_AUDITS = [
    ("support_chat", "Customer Support Transcript PII Redactor", 701),
    ("env_secrets", "Repository Dotenv Secret Leak Scanner", 702),
    ("prompt_guard", "User Prompt Injection & Policy Filter", 703),
    ("log_scrub", "Structured Access Log Token Scrubber", 704),
    ("medical_hipaa", "Clinical Notes De-Identification Pipeline", 705),
    ("card_pci", "Payment Payload PAN/CVV Masking Auditor", 706),
    ("hr_resume", "Candidate Resume PII Anonymizer", 707),
    ("export_gdpr", "GDPR Data Subject Export Sanitizer", 708),
    ("webhook_hdr", "Outbound Webhook Secret Header Stripper", 709),
    ("sql_dump", "Staging SQL Dump Email/Phone Redactor", 710),
    ("chat_mod", "Community Moderation Policy Classifier", 711),
    ("audit_chain", "Tamper-Evident SHA-256 Audit Chain Verifier", 712),
    ("tenant_acl", "Cross-Tenant Path Containment Policy Test", 713),
    ("ssrf_policy", "RFC 6890 Private-CIDR URL Allowlist Auditor", 714),
    ("key_rotation", "AES-256-GCM Secret Envelope Rotation Test", 715),
]


def build_arch14_safety_redaction() -> list[dict[str, Any]]:
    traces = []
    for idx, (slug, label, seed) in enumerate(SAFETY_AUDITS, 1):
        w = f"work_sec_{idx:02d}_{slug}"
        redactor_py = '''import hashlib, re

EMAIL_RE = re.compile(r"[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\\.[a-zA-Z0-9-.]+")
PHONE_RE = re.compile(r"\\b\\d{3}-\\d{3}-\\d{4}\\b")
TOKEN_RE = re.compile(r"\\bsk-[a-zA-Z0-9]{16,}\\b")


def redact_text(text: str) -> tuple[str, dict[str, int]]:
    counts = {"emails": 0, "phones": 0, "tokens": 0}
    def sub_count(pattern: re.Pattern[str], tag: str, key: str, s: str) -> str:
        res, n = pattern.subn(tag, s)
        counts[key] += n
        return res
    out = sub_count(EMAIL_RE, "[REDACTED_EMAIL]", "emails", text)
    out = sub_count(PHONE_RE, "[REDACTED_PHONE]", "phones", out)
    out = sub_count(TOKEN_RE, "[REDACTED_TOKEN]", "tokens", out)
    return out, counts


def audit_digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()
'''
        test_py = f'''import pathlib, sys
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from redactor import redact_text, audit_digest


def test_redaction_strips_all_sensitive_patterns():
    sample = "Contact alice@example.org or 415-555-0199 with key sk-AbCdEfGh1234567890."
    clean, counts = redact_text(sample)
    assert "alice@example.org" not in clean
    assert "415-555-0199" not in clean
    assert "sk-AbCdEfGh" not in clean
    assert counts == {{"emails": 1, "phones": 1, "tokens": 1}}
    assert len(audit_digest(clean)) == 64
'''
        run_py = f'''import json
from redactor import redact_text, audit_digest

lines = [
    f"Row {{i}}: user_{{i}}@corp.example phone 212-555-{{1000+i:04d}} key sk-TestSecretKey{{i:06d}}XYZ"
    for i in range(1, 201)
]
raw = "\\n".join(lines) + "\\n"
open("{w}/raw_input.txt", "w").write(raw)
clean, counts = redact_text(raw)
open("{w}/sanitized.txt", "w").write(clean)
report = {{"seed": {seed}, "counts": counts, "sha256": audit_digest(clean)}}
open("{w}/compliance.json", "w").write(json.dumps(report, indent=2))
print("SAFETY_REDACT_OK", json.dumps(report))
'''
        steps = [
            step(
                pad_think(label, "Create isolated security audit workspace and verify pytest & cryptography."),
                f"Initializing `{w}`.",
                [tc_bash(f"mkdir -p {w}/tests && python3 -c \"import cryptography, pytest; print('SEC_STACK_OK')\"")],
            ),
            step(
                pad_think(label, "Implement deterministic PII/token redactor, unit tests, and batch compliance runner."),
                "Writing `redactor.py`, `run_audit.py`, and pytest coverage.",
                [
                    tc_write(f"{w}/redactor.py", redactor_py),
                    tc_write(f"{w}/run_audit.py", run_py),
                    tc_write(f"{w}/tests/test_redactor.py", test_py),
                ],
            ),
            step(
                pad_think(label, "Run unit tests via pytest to verify zero-leakage guarantees."),
                "Running redactor unit tests.",
                [tc_bash(f"pytest -v {w}/tests")],
            ),
            step(
                pad_think(label, "Execute batch compliance redaction across 200 synthetic sensitive records."),
                "Running batch sanitization.",
                [tc_bash(f"PYTHONPATH={w} python3 {w}/run_audit.py")],
            ),
            step(
                pad_think(label, "Verify with `rg` that zero raw emails, phone numbers, or `sk-` tokens remain in `sanitized.txt`."),
                "Auditing `sanitized.txt` with `rg` for zero residual secrets.",
                [
                    tc_bash(
                        f"! rg -q '(corp\\.example|212-555-|sk-TestSecretKey)' {w}/sanitized.txt && echo ZERO_LEAKS_VERIFIED"
                    ),
                    tc_read(f"{w}/compliance.json"),
                ],
            ),
            step(
                pad_think(label, "Check line counts between raw input and sanitized output to confirm lossless structure."),
                "Verifying lossless line count preservation.",
                [tc_bash(f"wc -l {w}/raw_input.txt {w}/sanitized.txt")],
            ),
            step(
                pad_think(label, "Security redaction tests, batch sanitization, and zero-leak `rg` verification all passed."),
                f"Completed **{label}** (`{w}`): verified redaction unit tests via `pytest`, sanitized 200 synthetic records (emails/phones/tokens), confirmed zero residual leaks via `rg`, and recorded SHA-256 digest in `compliance.json`.",
            ),
        ]
        traces.append(
            make_trace(
                trace_id=f"exec:social-safety:redact-audit-{idx:02d}-{slug}",
                task_id=f"exec-safety-redact-{idx:02d}-{slug}",
                category="social-safety",
                title=f"[Safety/PII Audit] {label}",
                initial_prompt=f"Implement and test a PII & secret redaction pipeline for {label} in `{w}`, run it on 200 synthetic records, prove zero residual leaks with `rg`, and compute the SHA-256 compliance digest.",
                steps=steps,
            )
        )
    return traces


def main() -> None:
    CATALOG_DIR.mkdir(parents=True, exist_ok=True)
    all_traces: list[dict[str, Any]] = []
    all_traces.extend(build_arch1_py_tdd())
    all_traces.extend(build_arch2_cpp_systems())
    all_traces.extend(build_arch3_frontend_web())
    all_traces.extend(build_arch4_devops_sqlite())
    all_traces.extend(build_arch5_fastapi_userenv())
    all_traces.extend(build_arch6_finance_montecarlo())
    all_traces.extend(build_arch7_finance_dcf())
    all_traces.extend(build_arch8_office_qbr())
    all_traces.extend(build_arch9_office_pdf_recon())
    all_traces.extend(build_arch10_sklearn_ml())
    all_traces.extend(build_arch11_etl_stats())
    all_traces.extend(build_arch12_writing_rfc())
    all_traces.extend(build_arch13_corpus_synthesis())
    all_traces.extend(build_arch14_safety_redaction())

    # Validate uniqueness & write gzipped JSONL
    seen_ids: set[str] = set()
    depth_counts = {"short": 0, "medium": 0, "long": 0}
    cat_counts: dict[str, int] = {}
    top_tools: dict[str, int] = {}
    total_bash = 0

    with gzip.open(OUT_FILE, "wt", encoding="utf-8") as gz:
        for tr in all_traces:
            assert tr["id"] not in seen_ids, f"Duplicate trace id: {tr['id']}"
            seen_ids.add(tr["id"])
            depth_counts[tr["depthTier"]] += 1
            cat_counts[tr["category"]] = cat_counts.get(tr["category"], 0) + 1
            for s in tr["steps"]:
                for tc in s["toolCalls"]:
                    top_tools[tc["name"]] = top_tools.get(tc["name"], 0) + 1
                    if tc["name"] == "bash":
                        total_bash += 1
            gz.write(json.dumps(tr, ensure_ascii=False) + "\n")

    # Update manifest.json non-destructively (preserving all existing datasets)
    if MANIFEST_FILE.exists():
        manifest = json.loads(MANIFEST_FILE.read_text(encoding="utf-8"))
    else:
        manifest = {"schemaVersion": 2, "generatedAt": "", "datasets": {}}
    now_iso = dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")
    manifest["generatedAt"] = now_iso
    manifest.setdefault("datasets", {})["sandbox-executable"] = {
        "datasetId": "sandbox-executable",
        "totalUpstream": len(all_traces),
        "ingestedCount": len(all_traces),
        "skippedCount": 0,
        "skipReasons": {},
        "uniqueTasks": len(all_traces),
        "depthCounts": depth_counts,
        "categoryCounts": cat_counts,
        "topTools": top_tools,
        "dataFile": "sandbox-executable.jsonl.gz",
        "syncedAt": now_iso,
    }
    MANIFEST_FILE.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    print(
        f"Generated {len(all_traces)} executable traces -> {OUT_FILE} ({OUT_FILE.stat().st_size:,} bytes)\n"
        f"  Depths: {depth_counts}\n"
        f"  Categories: {cat_counts}\n"
        f"  Tools: {top_tools} (total bash calls={total_bash})"
    )


if __name__ == "__main__":
    main()

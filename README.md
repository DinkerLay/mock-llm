# `@dinkerlay/mock-llm`

**High-Concurrency OpenAI / DeepSeek-Compatible Mock LLM Server with Selectable Multi-Domain Benchmark Traces & Record/Replay**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org)

Load-test multi-tenant AI Agent platforms (`dsh-server`, OpenHands, Claude Code runners, cloud sandboxes, LangGraph, custom agent backends) at **500+ concurrent realistic multi-turn sessions** with **zero LLM API cost** and **100% real sandbox verification**.

---

## Why `@dinkerlay/mock-llm`?

| Existing Tool | What It Does | Gap for Agent Platform Load Testing |
| :--- | :--- | :--- |
| Protocol mock servers (`LLMSim`, `mockllm`) | Simulate HTTP/SSE rules | Empty shells — zero benchmark datasets or verified multi-turn traces |
| Agent eval harnesses (`Harbor`, `EvalScope`) | Grade real LLMs on tasks | Requires live frontier APIs; cannot simulate 500 concurrent LLM streams cheaply |
| GPU inference benchmarks (`AIPerf`, `vLLM bench`) | Stress inference throughput | No agent tool-call loops, multi-turn verification, or sandbox round-trips |
| **`@dinkerlay/mock-llm`** | **Selectable multi-domain gold traces + strict `tok/s` streaming + Record & Replay** | **Zero-cost, realistic, sandbox-verified load testing for any OpenAI/DeepSeek agent stack** |

---

## Architecture

```text
  Load Driver / Agent Server (e.g. dsh-server, OpenHands, k6, custom harness)
      │
      ├── GET  /v1/datasets          ──► Inspect all 19 selectable datasets & C5 status
      ├── POST /v1/scenarios/sample  ──► Deterministic weighted or full-drain multi-turn plans
      ├── POST /v1/chat/completions  ──► OpenAI / DeepSeek SSE stream (reasoning + content + tool_calls + usage)
      └── GET  /health & /metrics    ──► Live telemetry & Prometheus metrics
                 │
                 ▼
     ┌───────────────────────────────────────────────────────────────────┐
     │                     @dinkerlay/mock-llm Server                    │
     │  ┌─────────────────────┐  ┌──────────────────┐  ┌──────────────┐  │
     │  │ Monotonic tok/s     │  │ Unified Multi-   │  │ Record &     │  │
     │  │ Pacer (200 tok/s)   │  │ Turn Trace       │  │ Replay .jsonl│  │
     │  │ + TTFT Jitter       │  │ Compiler (8 Cat) │  │ Cassette     │  │
     │  │ + Fault Injection   │  │ + Real Tool Check│  │ Proxy        │  │
     │  └─────────────────────┘  └──────────────────┘  └──────────────┘  │
     └───────────────────────────────────────────────────────────────────┘
                 │                                         ▲
                 ▼                                         │
     ┌───────────────────────────────────────────────────────────────────┐
     │           Selectable Public Dataset Catalog (data/catalog)        │
     │  Coding (65%): SWE-bench · Terminal-Bench 4.1/2.1/Sci/3.0/Pro     │
     │                SciCode · BigCodeBench · DS-1000 · Design2Code     │
     │                HumanEval+ · MBPP+ · Aider Polyglot (Py/JS/C++)    │
     │  Non-Coding (35%): ConvFinQA · DocFinQA · DeepResearch-9K         │
     │                    HotpotQA · AA-LCR (Zero-Sandbox Long-Context)  │
     └───────────────────────────────────────────────────────────────────┘
```

---

## Selectable Public Datasets (Pick Only What You Need)

Every dataset is an explicit opt-in option. Run `mock-llm datasets` to inspect sync & C5 falsification status, or choose any combination via `--profile`, `--datasets`, `--categories`, and `--weights`:

| Dataset ID | Category | Domain | License | Trace Type |
| :--- | :--- | :--- | :--- | :--- |
| `builtin-starter` | All 8 categories | Mixed | MIT | Zero-download multi-turn starter covering every category out of the box |
| `swe-bench-verified` | `swe-repo` | coding | MIT | Real git checkout → reproduce `FAIL_TO_PASS` failure → read file → apply `gold_patch` → `pytest` PASS |
| `terminal-bench-4.1` | `terminal` | coding | Apache-2.0 | Artificial Analysis Coding Agent Index v2.1 hard terminal tasks (`solve.sh` + `pytest`) |
| `terminal-bench-2.1` | `terminal` | coding | Apache-2.0 | Verified Terminal-Bench 2.1 refresh |
| `terminal-bench-science` | `terminal` | coding | Apache-2.0 | Artificial Analysis scientific research terminal workflows |
| `terminal-bench-3.0` | `terminal` | coding | Apache-2.0 | Harbor Terminal-Bench v3.0.0 |
| `terminal-bench-pro` | `terminal` | coding | Apache-2.0 | Alibaba Terminal-Bench Pro |
| `scicode` | `data-science` | coding | MIT | Artificial Analysis native 3–5 turn dependent scientific computing (NumPy/SciPy) |
| `bigcodebench` | `data-science` | coding | Apache-2.0 | Python library suite (Pandas, Matplotlib, SciPy, Sklearn, Requests, Crypto) |
| `ds-1000` | `data-science` | coding | CC-BY-SA-4.0 | StackOverflow-derived Data Science 5-library core |
| `design2code` | `frontend` | coding | MIT | Real standalone HTML/CSS webpages + Node DOM validation + Turn 2 iterative edit |
| `humaneval-plus` | `coding` | coding | Apache-2.0 | EvalPlus HumanEval+ hardened algorithmic tests |
| `mbpp-plus` | `coding` | coding | Apache-2.0 | EvalPlus MBPP+ hardened tests |
| `aider-polyglot` | `coding` | coding | Apache-2.0 | Multi-language Python (`pytest`), JavaScript (Node ESM), C++ (`g++` + Catch2) |
| `convfinqa` | `finance` | non-coding | MIT | Native 2–4 turn SEC 10-K financial analysis with official DSL calculation verification |
| `docfinqa` | `finance` | non-coding | MIT | Long SEC 10-K filings + executable Python financial calculations |
| `deepresearch-9k` | `search-synthesis` | non-coding | Apache-2.0 | Multi-step offline search traces + cited Markdown synthesis |
| `hotpotqa` | `search-synthesis` | non-coding | CC-BY-SA-4.0 | Multi-hop noisy distractor search retrieval + cited Markdown synthesis |
| `aa-lcr` | `long-context` | non-coding | Apache-2.0 | Artificial Analysis long-context document synthesis (zero heavy sandbox) |

> **Anti-Fake C5 Gate**: `scripts/sync_datasets.py` probes every synced dataset in an isolated temp sandbox AND runs a C5 negative-control falsification test (corrupted code / wrong formula / missing answer MUST fail). Skip reasons are recorded transparently in `data/catalog/manifest.json`.

---

## Quick Start

### 1. Zero-Download Start (All 8 Categories Ready in 2 Seconds)

```bash
pnpm install
pnpm run build
node dist/src/cli.js serve --profile=starter --tok-per-sec=200 --port=4900
```

### 2. Sync Any Subset of Public Datasets

```bash
# List all 18 selectable public datasets
node dist/src/cli.js sync --list

# Pick only Finance + Search Synthesis + Long-Context (non-coding profile)
node dist/src/cli.js sync --profile=non-coding --limit-per-dataset=200

# Pick a custom mix across coding & non-coding
node dist/src/cli.js sync --datasets=convfinqa,docfinqa,hotpotqa,deepresearch-9k,aa-lcr,design2code,bigcodebench,ds-1000,humaneval-plus,mbpp-plus

# Include pure-Python SWE-bench Verified (pointing at read-only bare git mirrors)
node dist/src/cli.js sync --datasets=swe-bench-verified --swe-repos-dir=/opt/swe-repos
```

### 3. Serve Selected Datasets / Custom Traffic Weights

```bash
# Balanced 65% Coding + 35% Non-Coding mix
node dist/src/cli.js serve --profile=balanced --tok-per-sec=200

# Finance + Search only with custom category weights
node dist/src/cli.js serve \
  --datasets=convfinqa,docfinqa,hotpotqa,deepresearch-9k \
  --weights=finance=0.6,search-synthesis=0.4 \
  --tok-per-sec=200

# Inject deterministic transient faults to test client retry logic
node dist/src/cli.js serve --profile=balanced --fault-429=0.02 --fault-503=0.01
```

### 4. Record & Replay Real LLM Sessions (Zero Ongoing Cost)

```bash
# Step 1: Record real DeepSeek/OpenAI conversations once into a JSONL cassette
DEEPSEEK_API_KEY=sk-... node dist/src/cli.js serve \
  --cassette=./cassettes/finance-prod.jsonl \
  --record-upstream=https://api.deepseek.com/v1 \
  --record-api-key-env=DEEPSEEK_API_KEY

# Step 2: Replay offline at 500 concurrency forever (0 API calls, 0 cost)
node dist/src/cli.js serve \
  --cassette=./cassettes/finance-prod.jsonl \
  --tok-per-sec=200
```

### 5. Docker Deployment

```bash
docker compose up -d --build
curl http://localhost:4900/health
curl http://localhost:4900/v1/datasets
```

---

## HTTP API Reference

- `GET /health` — Live server telemetry (loaded scenarios by dataset/category, actual `tok/s`, active/peak streams, token totals, verified pass/fail counts, fault counters, cassette stats).
- `GET /metrics` — Prometheus exposition format metrics.
- `GET /v1/models` — OpenAI-compatible model list.
- `GET /v1/datasets` — Full selectable dataset catalog with sync availability, C5 verification status, and active category weights.
- `GET /v1/scenarios?category=finance&dataset=convfinqa&limit=100` — Paginated scenario listing.
- `POST /v1/scenarios/sample` — Seeded deterministic scenario sampler (`{ count, seed, mode: "weighted" | "drain-all", categories, datasets, userTag }`) returning ready-to-run multi-turn prompts and expected verification markers.
- `POST /v1/chat/completions` — OpenAI / DeepSeek Chat Completions endpoint supporting SSE streaming, `delta.reasoning_content`, chunked `delta.tool_calls`, and accurate `usage`.

---

## License

Code in this repository is licensed under the [MIT License](LICENSE). Upstream public benchmark datasets retain their respective open-source licenses (MIT, Apache-2.0, CC-BY-SA-4.0) and are fetched directly from their official upstream repositories via `scripts/sync_datasets.py`.

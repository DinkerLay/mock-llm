# `@dinkerlay/mock-llm`

**High-Concurrency Multi-Protocol Mock LLM Server (OpenAI Chat Completions · Anthropic Claude Messages · OpenAI Responses · Google Gemini) with Selectable Multi-Domain Benchmark Traces & Record/Replay**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org)

Load-test multi-tenant AI Agent platforms (`dsh-server`, Claude Code, Codex CLI, Gemini CLI, OpenHands, cloud sandboxes, LangGraph, Vercel AI SDK, custom agent backends) at **500+ concurrent realistic multi-turn sessions** with **zero LLM API cost** and **100% real sandbox verification**.

---

## Why `@dinkerlay/mock-llm`?

| Existing Tool | What It Does | Gap for Agent Platform Load Testing |
| :--- | :--- | :--- |
| Protocol mock servers (`LLMSim`, `mockllm`) | Simulate HTTP/SSE rules | Empty shells — zero benchmark datasets or verified multi-turn traces |
| Agent eval harnesses (`Harbor`, `EvalScope`) | Grade real LLMs on tasks | Requires live frontier APIs; cannot simulate 500 concurrent LLM streams cheaply |
| GPU inference benchmarks (`AIPerf`, `vLLM bench`) | Stress inference throughput | No agent tool-call loops, multi-turn verification, or sandbox round-trips |
| **`@dinkerlay/mock-llm`** | **4 native protocols + selectable multi-domain gold traces + strict `tok/s` streaming + Record & Replay** | **Zero-cost, realistic, sandbox-verified load testing for OpenAI, DeepSeek, Claude, Codex, and Gemini agent stacks** |

---

## Supported Wire Protocols

Every protocol parses into ONE canonical intermediate representation and shares the exact same monotonic `tok/s` pacer, multi-turn tool-call verifier, fault injector, and cassette replay store:

| Protocol | Generation Endpoints | Discovery / Token Count | Streaming Format | Thinking / Reasoning | Tool Calls |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **OpenAI / DeepSeek Chat Completions** | `POST /v1/chat/completions`, `/chat/completions` | `GET /v1/models`, `/models` | `data: <chunk>\n\n` + `data: [DONE]` | `delta.reasoning_content` | Chunked `delta.tool_calls` |
| **Anthropic / Claude Messages** | `POST /v1/messages`, `/messages` | `GET /v1/models`, `POST /v1/messages/count_tokens` | Named `event:` SSE ending in `message_stop` | `thinking` (`thinking_delta` + `signature_delta`) | `tool_use` (`input_json_delta`) + `tool_result` |
| **OpenAI Responses API** | `POST /v1/responses`, `/responses` (stateless + `previous_response_id`) | `GET /v1/models` | Named `event:` SSE with monotonic `sequence_number` ending in `response.completed` | `reasoning` item (`reasoning_summary_text.delta`) | `function_call` (`function_call_arguments.delta`) + `function_call_output` |
| **Google Gemini API** | `POST /v1beta/models/:model:generateContent`, `:streamGenerateContent` (+ `/v1/models/:model:*`) | `GET /v1beta/models`, `GET /v1beta/models/:model`, `POST ...:countTokens` | `?alt=sse` SSE OR chunked JSON array `[\n...\n]` | `parts[].{ text, thought: true }` + `thoughtsTokenCount` | `functionCall` + `functionResponse` |

---

## Architecture

```text
  Load Driver / Agent SDK (dsh-server, Claude Code, Codex CLI, Gemini CLI, Vercel AI SDK, LangGraph)
      │
      ├── POST /v1/chat/completions                      ──► OpenAI / DeepSeek Chat Completions
      ├── POST /v1/messages (+ /v1/messages/count_tokens)──► Anthropic / Claude Messages API
      ├── POST /v1/responses (stateless & prev_resp_id)  ──► OpenAI Responses API
      ├── POST /v1beta/models/:m:(stream)GenerateContent ──► Google Gemini API (?alt=sse & JSON array)
      └── GET  /health, /metrics, /v1/datasets, /v1/scenarios/sample
                 │
                 ▼
     ┌───────────────────────────────────────────────────────────────────┐
     │                     @dinkerlay/mock-llm Server                    │
     │  ┌─────────────────────┐  ┌──────────────────┐  ┌──────────────┐  │
     │  │ Monotonic tok/s     │  │ Unified Multi-   │  │ Record &     │  │
     │  │ Pacer (200 tok/s)   │  │ Turn Trace       │  │ Replay .jsonl│  │
     │  │ + TTFT Jitter       │  │ Compiler (8 Cat) │  │ Cassette     │  │
     │  │ + Native Faults     │  │ + Real Tool Check│  │ (All 4 Proto)│  │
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

# Configure AA-calibrated reasoning / thinking token length (none|short|low|medium|high|max or custom range)
node dist/src/cli.js serve --profile=balanced --reasoning-effort=medium          # 600–2,000 reasoning tokens/call
node dist/src/cli.js serve --profile=balanced --reasoning-min-tokens=500 --reasoning-max-tokens=2000
node dist/src/cli.js serve --profile=balanced --reasoning-effort=none            # non-reasoning model simulation
# Per-request overrides also work without restart via SDK fields (`reasoning_effort`, `reasoning.effort`,
# `thinking.budget_tokens`, `generationConfig.thinkingConfig.thinkingBudget`) or headers:
#   -H 'X-Mock-Reasoning-Effort: high'  |  -H 'X-Mock-Reasoning-Tokens: 500-2000'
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

- `GET /health` — Live server telemetry (supported protocols, per-protocol request counts, loaded scenarios by dataset/category, actual `tok/s`, active/peak streams, token totals, verified pass/fail counts, fault counters, cassette stats).
- `GET /metrics` — Prometheus exposition format metrics (including `mock_llm_protocol_requests_total{protocol="..."}`).
- `GET /v1/models` — OpenAI & Anthropic compatible model list.
- `GET /v1beta/models` & `GET /v1beta/models/:model` — Google Gemini model discovery.
- `GET /v1/datasets` — Full selectable dataset catalog with sync availability, C5 verification status, and active category weights.
- `GET /v1/scenarios?category=finance&dataset=convfinqa&limit=100` — Paginated scenario listing.
- `POST /v1/scenarios/sample` — Seeded deterministic scenario sampler (`{ count, seed, mode: "weighted" | "drain-all", categories, datasets, userTag }`) returning ready-to-run multi-turn prompts and expected verification markers.
- `POST /v1/chat/completions` (`/chat/completions`) — OpenAI / DeepSeek Chat Completions (streaming SSE & JSON, `reasoning_content`, chunked `tool_calls`, `usage`).
- `POST /v1/messages` (`/messages`) & `POST /v1/messages/count_tokens` — Anthropic / Claude Messages API (named SSE events `message_start`/`content_block_*`/`message_delta`/`message_stop`, `thinking`+`signature_delta`, `tool_use`/`input_json_delta`, `tool_result`).
- `POST /v1/responses` (`/responses`) — OpenAI Responses API (stateless `input` & stateful `previous_response_id`, named SSE events with monotonic `sequence_number`, `reasoning`, `message`, `function_call`, `function_call_output`).
- `POST /v1beta/models/:model:generateContent`, `:streamGenerateContent` (`?alt=sse` or JSON array), `:countTokens` (+ `/v1/models/:model:*`) — Google Gemini Generative Language API (`thought: true`, `functionCall`/`functionResponse`, `usageMetadata`).

---

## License

Code in this repository is licensed under the [MIT License](LICENSE). Upstream public benchmark datasets retain their respective open-source licenses (MIT, Apache-2.0, CC-BY-SA-4.0) and are fetched directly from their official upstream repositories via `scripts/sync_datasets.py`.

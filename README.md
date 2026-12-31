# `@dinkerlay/mock-llm` v2

High-concurrency, zero-dependency **Stateful Native-DSH Trace SSE Replayer** supporting **4 LLM wire protocols** (`OpenAI Chat Completions`, `Anthropic Messages`, `OpenAI Responses`, `Google Gemini`) with monotonic token-rate pacing (`200 tok/s`), configurable reasoning length, 7-category traffic-mix sampling, and Record & Replay cassettes.

## Architecture (v2 First Principles)
- **Zero Synthetic Script Compilation**: Directly ingests genuine open-source native DeepSeek Harness (DSH) execution traces (including authentic reasoning chains, parallel `tool_calls`, `job_output` background waits, and long-context runs) into ONE canonical `NativeTrace -> TraceStep` JSONL.GZ schema.
- **O(1) Bounded Stateful Turn-Cursor (`SessionCursorStore`)**:
  - Keyed by `x-session-id` (or explicit `[TRACE|<id>|<runId>]` tag / fallback fingerprint) with LRU + TTL eviction (`maxSessions=10000`, `ttlMs=30m`).
  - **Auxiliary Bypass**: `x-dsh-purpose: title | compaction | auxiliary` calls fast-path immediately without advancing the main session cursor.
  - **Compaction Immunity**: Shrinking `messages` after context compaction never rewinds the server-side cursor.
  - **Native DSH Background Job State Machine**: Automatically pauses cursor and emits `job_output({ job_id, wait: true, timeout_ms: 120000 })` (with bounded max-poll loop guard) when a tool moves to a background job.
  - **Tool Schema & Workspace Path Hygiene**: Strictly filters/aliases tool calls to the caller's declared `tools[]` and normalizes benchmark container prefixes (`/app/`, `/workspace/`, `/tmp_workspace/`, `/testbed/`) into safe workspace-relative paths.
  - **Multi-Turn Session Chaining**: Automatically chains a fresh trace when a new user follow-up arrives after `stop` on the same `x-session-id`.

## Verified Native DSH Trace Corpora (7 Categories)
Default traffic-mix weights prevent raw row-count skew (e.g., 6,000 writingbench runs):
`coding-terminal (30%)` · `workplace-office (25%)` · `writing-content (15%)` · `tool-orchestration (12%)` · `finance-docs (10%)` · `search-swarm (5%)` · `social-safety (3%)`.

| Tier | Dataset IDs | License | Approx Traces |
| --- | --- | --- | ---: |
| **Starter (built-in)** | `builtin-starter` (all 7 categories) | MIT | 10 |
| **MIT Default (`--tier=mit`)** | `wildclaw-dsh` (223), `tb21-dsh` (224), `widesearch-swarm-dsh` (92) | MIT | 539 |
| **Extended (`--tier=full`)** | `finding-the-right-fit-dsh` (1,301), `memmate-coding` (1,565), `memmate-workplace` (2,327), `memmate-writing` (6,000), `memmate-tools` (647), `memmate-finance` (540) | CC-BY-NC-4.0 / Research-Open | +12,380 |

## Quick Start
```bash
pnpm install && pnpm run build

# 1. Zero-download built-in starter pack
node dist/src/cli.js serve --profile=starter --port=4900

# 2. Sync MIT native DSH corpus (539 traces) or extended datasets
python3 scripts/sync_dsh_traces.py --tier=mit
# Optional extended sync (e.g., capped deduplicated tasks across all 7 categories):
python3 scripts/sync_dsh_traces.py --tier=full --max-per-dataset=120 --dedup-tasks

# 3. Inspect synced datasets & serve with 200 tok/s pacing
node dist/src/cli.js datasets
node dist/src/cli.js serve --profile=balanced --tok-per-sec=200 --port=4900
```

## HTTP Endpoints
- **Inference**: `POST /v1/chat/completions`, `POST /v1/messages` (+ `/count_tokens`), `POST /v1/responses`, `POST /v1beta/models/:model:(stream)generateContent` (+ `:countTokens`)
- **Discovery & Sampling**: `GET /health`, `GET /metrics`, `GET /v1/models`, `GET /v1/datasets`, `GET /v1/traces`, `POST /v1/traces/sample` (supports `chainTurns` and `multiTurnRatio`)

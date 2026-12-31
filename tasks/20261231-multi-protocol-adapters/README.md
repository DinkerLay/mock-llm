# L2 Task: `20261231-multi-protocol-adapters`

## Goal
Extend `@dinkerlay/mock-llm` from OpenAI Chat Completions-only to a **first-class 4-protocol streaming & non-streaming Mock LLM server** with zero duplicated orchestration logic:
1. **OpenAI Chat Completions** (`POST /v1/chat/completions`, `POST /chat/completions`, `GET /v1/models`) — preserved 100% backwards-compatible (incl. DeepSeek `reasoning_content`).
2. **Anthropic / Claude Messages API** (`POST /v1/messages`, `POST /messages`, `POST /v1/messages/count_tokens`, `POST /messages/count_tokens`).
3. **OpenAI Responses API** (`POST /v1/responses`, `POST /responses`, supporting both stateless full-`input` and stateful `previous_response_id` chains).
4. **Google Gemini Generative Language API** (`POST /v1beta/models/:model:generateContent`, `POST /v1beta/models/:model:streamGenerateContent` in both `?alt=sse` SSE and JSON-array streaming modes, `POST /v1beta/models/:model:countTokens`, `GET /v1beta/models`, `GET /v1beta/models/:model`, plus `/v1/models/:model:*` aliases).

## Core Architectural Invariants
- **INV-1 (Single Source of Truth Engine)**: All 4 protocols parse into one `CanonicalRequest`, share one orchestration/verification/fault/cassette/pacing engine in `src/server.ts`, and serialize via clean protocol codecs under `src/protocols/`.
- **INV-2 (Exact SDK Wire Conformance)**: Each protocol emits authentic SSE framing (`data:` vs named `event:`), reasoning/thinking fields, tool-call streaming deltas, usage schemas, and native error payloads.
- **INV-3 (Monotonic Pacing & Fault Parity)**: Every protocol respects `tokPerSec` pacing, `ttftMs` jitter, deterministic `429`/`503` (native error schema + `Retry-After`), and mid-stream socket abort.
- **INV-4 (Fail-Loud Validation & Bounded Memory)**: Invalid inputs, unknown `previous_response_id`, invalid `?alt=` parameters, and malformed JSON fail loudly (`400`); `previous_response_id` state is strictly LRU- and TTL-bounded.
- **INV-5 (Cross-Protocol Cassette Replay & 100% Backwards Compatibility)**: Existing OpenAI Chat Completions tests, `adaptToolCallArgs`, `computeRequestFingerprint`, and `/health` + `/metrics` fields remain 100% backwards compatible.

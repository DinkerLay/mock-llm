# Task Board: `20261231-multi-protocol-adapters`

## 1. Current State
- **Status**: `DONE` (Independent L2 Adversarial Review Round 3: **`OVERALL VERDICT: PASS`**, 0 P0 / 0 P1 / 0 P2; `pnpm test` **16/16 PASS**)
- **Owner**: Antigravity
- **Created**: 2026-12-31

## 2. Goals & Non-Negotiable Contracts
- Add **Anthropic / Claude Messages API**, **OpenAI Responses API**, and **Google Gemini Generative Language API** alongside **OpenAI / DeepSeek Chat Completions** via ONE unified canonical inference pipeline (`CanonicalRequest -> handleCanonicalInference -> ProtocolCodec`), zero duplicated orchestration.
- Maintain 100% SDK wire conformance, monotonic `tok/s` pacing, native fault envelopes, cross-protocol cassette replay, bounded LRU+TTL `ResponseHistoryStore`, and fail-loud validation (`400`).

## 3. Batch Progress & Evidence

| Batch | Scope | Status | Evidence |
| :--- | :--- | :--- | :--- |
| Batch 1 | Task package, canonical protocol IR (`src/protocols/types.ts`), shared pacer & SSE/tool-arg helpers (`src/protocols/pacer.ts`) | `DONE` | `tsc --noEmit` 0 errors; `adaptToolCallArgs` + `resolveToolCallName` + `safeParseJsonObject` verified |
| Batch 2 | OpenAI Chat (`openai-chat.ts`) & OpenAI Responses (`openai-responses.ts` incl. bounded `ResponseHistoryStore`) codecs | `DONE` | Stateless + stateful `previous_response_id`, monotonic `sequence_number` SSE, request-scoped `instructions` isolation (P0-1) |
| Batch 3 | Anthropic Messages (`anthropic-messages.ts` incl. `count_tokens`) & Google Gemini (`gemini.ts` incl. `?alt=sse`, JSON-array stream, `countTokens`, model discovery) codecs | `DONE` | `thinking`+`signature: ""` (P0-4), non-double-counted `usageMetadata` (P0-3), `stderr` preservation (P1-2), strict `?alt=` & empty-model validation (P1-4) |
| Batch 4 | Unified single-pipeline `src/server.ts`, per-protocol `/health` & `/metrics`, `GET /v1/models/:model`, native 404 envelopes, CLI, `README.md`, `package.json` | `DONE` | Old Chat-only `sendCompletion` physically deleted; zero duplicated orchestration |
| Batch 5 | C1–C5 multi-protocol test suite (`tests/multi-protocol.test.ts` Tests 1–9), independent L2 review Rounds 1–3, clean batched commits & push | `DONE` | All 20 findings from Round 1 (`history/findings/round-1.md`) & Round 2 (`history/findings/round-2.md`) fixed & locked as C5 regressions; `pnpm run typecheck` PASS; `pnpm test` **16/16 PASS**; Round 3 **`OVERALL VERDICT: PASS`** (D7 7/7 PASS) |

## 4. Key Decisions & Tradeoffs
- **Single Canonical IR**: All 4 protocols normalize into `CanonicalMessage[]` (`system` / `user` / `assistant` / `tool`) and share one scenario tag parser, tool verifier, fault injector, and cassette fingerprint store.
- **Request-Scoped `instructions` (OpenAI Responses)**: Top-level `instructions` is applied to the active request only and excluded from `chainHistoryBase` stored in `ResponseHistoryStore`, preventing O(N²) token growth and cross-hop prompt poisoning.
- **Upstream Cassette Recording**: `--record-upstream` explicitly fails loud (`400 record_upstream_openai_only`) for non-OpenAI record misses while supporting seamless offline replay of recorded cassettes across all 4 protocols.

## 5. Risks & Mitigations
- **Client Disconnect / Midstream Abort Hygiene**: `StreamDeliveryStats` separates `aborted` (injected fault) from `clientDisconnected` (remote socket drop, including during TTFT sleep); neither commits to `ResponseHistoryStore` nor increments `pacedStreamsCompleted`.
- **Memory Bound on Stateful Responses**: `ResponseHistoryStore` validates `maxEntries >= 1` & `ttlMs > 0` and sweeps all expired entries before LRU eviction.

## 6. Next Actions
- All batches complete, signed off, and pushed to `DinkerLay/mock-llm` `main`.

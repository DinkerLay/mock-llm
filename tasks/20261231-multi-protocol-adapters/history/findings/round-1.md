# Independent Adversarial L2 Review — Round 1 Findings

- **Reviewer**: Subagent `3d4bf142bfa584dd0ec9c2dc125ed22f`
- **Verdict**: `FAIL`
- **Date**: 2026-12-31

## Findings Summary (All Targeted for Round-2 Fix & C5 Regression)

### P0 (4)
- **P0-1**: OpenAI Responses `previous_response_id` persisted & duplicated request-scoped `instructions` into `ResponseHistoryStore` (O(N²) prompt-token bloat + stale auxiliary-title poisoning across hops).
- **P0-2**: Client-disconnected / TTFT-aborted streams returned `aborted: false`, still committing partial turns to `ResponseHistoryStore` and inflating `pacedStreamsCompleted`.
- **P0-3**: Gemini `usageMetadata` double-counted `thoughtsTokenCount` inside `candidatesTokenCount` (`prompt + candidates + thoughts !== total`).
- **P0-4**: Anthropic `content_block_start` for `thinking` omitted required `"signature": ""` field.

### P1 (6)
- **P1-1**: `ResponseHistoryStore` LRU+TTL sweep early-`break`ed on first live entry, evicting live entries before expired ones; missing constructor bounds validation (`maxEntries >= 1`, `ttlMs > 0`).
- **P1-2**: Gemini `extractGeminiFunctionResponseText` short-circuited on empty string (`stdout: ""`), dropping `stderr`/`error`.
- **P1-3**: `rateMidstreamAbort: 1.0` failed to abort 1-chunk or tool-call-only streams on OpenAI Chat & Gemini (`framesEmitted` reached only 1 before final chunk).
- **P1-4**: Gemini route & `?alt=` validation gaps (empty `?alt=`, `?alt=xml` on non-stream, empty model segment `:generateContent`, non-Gemini 404 envelope on `/v1beta/models/*`, `GET /v1/models/:model`).
- **P1-5**: `adaptToolCallArgs` matched tool schema case-insensitively but switched on `toolName` case-sensitively.
- **P1-6**: Asymmetric input validation (`assistant` numeric content in Anthropic, numeric message content & non-text array `function_call_output` in Responses, numeric `systemInstruction` in Gemini).

### P2 (6)
- **P2-1**: `stream_options.include_usage: false` parsed into dead field and ignored.
- **P2-2**: Mixed `[text, tool_result/functionResponse]` reordered `tool` before `user` instead of preserving block order.
- **P2-3**: Gemini tool parser missed snake_case `parameters_json_schema`.
- **P2-4**: Empty completion/tool-args wire inconsistencies (OpenAI Chat empty stream missing `role: 'assistant'`, Gemini tautological `parts` check, `safeParseJsonObject("")` returning `{ raw: "" }`).
- **P2-5**: Cassette replay/record telemetry logged estimated `promptTokens` instead of `plan.promptTokens`.
- **P2-6**: `board.md` F3 hygiene, reviewable batching, and expanded C5 regression test coverage.

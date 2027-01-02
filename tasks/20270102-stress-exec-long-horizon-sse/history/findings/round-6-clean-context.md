# Round-6 Clean-Context Adversarial Audit (`mock-llm` + `dsh-server`)

- **Verdict**: `FAIL` (`0 P0`, `4 P1`, `1 P2`) -> **All 4 P1 + 1 P2 fixed & C5 regression-tested**
- **Auditor**: Brand-new Clean-Context Auditor Round-6 (`3e76455a0542069273c0fe71afab4ac7`) on isolated `/tmp/review-copy` (with `tasks/` stripped)

## P1 Findings & Resolutions
| ID | Repo | Finding | Resolution & C5 Verification |
|---|---|---|---|
| R6-P1-1 | `dsh-server` | Four `sandbox-profile.ts` parser bypasses routed opaque `.py`/`.sh` invocations to `'light'`: (1) unquoted `#` comments with apostrophes desynced `inSingle` across `\n`; (2) heredoc bodies with apostrophes desynced quote state across delimiter; (3) mid-command redirections (`2>/dev/null`, `>/dev/null`, `> /dev/null`, `2>&1`) between interpreter and script path terminated flag scan early; (4) `command -p` / `time -p` flags and direct non-shell `argv` paths with spaces (`my dir/heavy.py`). | Added `#` comment skipping and heredoc body consumption to `splitCommandSegments`, extracted `consumeRedirectionToken` shared by leading & mid-command python/shell scans, consumed flags on `command`/`time` wrappers, and passed direct non-shell `argv` as pre-tokenized `CommandSegment` without space flattening in `packages/cluster-core/src/sandbox-profile.ts`; verified all 14 bypass vectors route to `'heavy'` while safe light variants stay `'light'` in `tests/stress-long-horizon.test.ts`. |
| R6-P1-2 | `dsh-server` | `writeFetchResponse` in `apps/worker/src/scoped-web-server.ts` swallowed `writeHead` throws (causing `serveResource` to call `res.end()` -> bogus `200 OK`) and swallowed `res.write` / drain errors (causing `serveResource` to call `res.end()` -> silently truncated `complete: true` stream). | Changed `writeFetchResponse` to return `Promise<boolean>`, propagate non-disconnect `writeHead` throws, destroy `res` on mid-stream write/drain errors (`res.destroy()`), and guarded `serveResource` `res.end()` on `completedCleanly`; verified via live HTTP `ScopedWebServer` tests (Case A -> `500`, Case B -> `complete: false, aborted: true`) in `tests/stress-long-horizon.test.ts`. |
| R6-P1-3 | `mock-llm` | `SessionCursorStore` Case 1 counted `priorAsst`/`priorTools` over the entire conversation history (skipping all tool calls on fresh user turns after session eviction) and keyed `tag:` sessions on raw `explicitTag.runId` including `_t<N>`, breaking multi-turn `/v1/traces/sample` plans without `x-session-id`. | Normalized `tag:` session key by stripping trailing `_t\d+` (while keeping full `explicitTagKey` in `consumedTagKeys`) and scoped Case 1 `initialCursor` strictly to messages after the latest non-system-injected human `user` message in `src/session-store.ts`; verified in `tests/stress-exec.test.ts` (Test 44). |
| R6-P1-4 | `mock-llm` | `413 Payload Too Large` paused `req` with unread bytes without `Connection: close` or socket close, hanging subsequent requests on reused HTTP/1.1 keep-alive pooled sockets. | Set `res.setHeader('connection', 'close')` and closed/destroyed the paused socket after `res` `'finish'` on `PayloadTooLargeError` in `src/server.ts`; verified with real Node 22 `http.Agent({ keepAlive: true, maxSockets: 1 })` in `tests/stress-exec.test.ts` (Test 44). |

## P2 Findings & Resolutions
| ID | Repo | Finding | Resolution & C5 Verification |
|---|---|---|---|
| R6-P2-1 | `mock-llm` | Post-`headersSent` error paths in `src/server.ts`, `openai-chat.ts`, `anthropic-messages.ts`, and `gemini.ts` called `res.end()` (clean chunked EOF) instead of `res.destroy()`. | Replaced post-`headersSent` `res.end()` with `if (!res.writableEnded && !res.destroyed) res.destroy()` across all 4 locations; verified in `tests/stress-exec.test.ts` (Test 44). |

## Post-Fix Verification Evidence
- `mock-llm`: `pnpm run typecheck && pnpm test` -> **44/44 PASS, 0 fail** (`history/evidence/mock-llm-tests.log`).
- `dsh-server`: `pnpm run build` (12 packages) + `pnpm run typecheck` + `tsc --noEmit` on `benchmarks/*.ts` + Vitest (`stress-long-horizon`, `mock-llm-headers`, `adaptive-timeout`) -> **21/21 PASS, 0 fail** (`history/evidence/dsh-server-tests.log`).

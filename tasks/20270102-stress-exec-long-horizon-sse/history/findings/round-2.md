# Round-2 Independent Adversarial Verification (`mock-llm` + `dsh-server`)

- **Verdict**: `PASS` (`0 P0`, `0 P1`, `2 non-blocking P2 observations`)
- **Auditor**: Independent Adversarial Code Auditor (`6cadfa18f8e74342365eb46f8d47a245`) on isolated `/tmp/review-copy`

## Round-1 Finding Resolution Verification
| ID | Status | Evidence |
|---|---|---|
| P1-1 | RESOLVED | `sleepOrClose`, `isResponseDisconnected`, `MonotonicTokenPacer.pace(chunk, res)`, synchronous `res.once('close', onPrematureClose)` + `catch` rollback verified across all 4 protocols (0 false rollbacks on `Connection: close`, 4/4 immediate Step-0 replays after TTFT disconnect). |
| P1-2 | RESOLVED | `writeFetchResponse` & `serveResource` verified against drain-wait `error` with `destroyed=false`, sync `res.write()` throw, `HEAD` cancel, `reader.read()` rejection, pre-aborted signal, and guarded `res.end()`. |
| P1-3 | RESOLVED | `verifyTurnSseIntegrity`, reasoning delta rejection, plain-string `data.message.content`, `graceTimer` deferral & late `assistant/message` settlement, and clearing both accumulators on `tool/call` & `tool/result` verified. |
| P1-4 | RESOLVED | `MOCK_LLM_SSE_INTEGRITY_MARKER` env parsing + fail-loud validation, `/health.sseIntegrityMarker`, compose wiring, and `resolveSseIntegrityPreflight` fail-fast / auto-disable verified. |
| P1-5 | RESOLVED | All 13 `poppler-utils` binaries, heavy transitive Python libs, and `fonts-dejavu-core` paths route to `'heavy'`; O(N) ReDoS-safe (`1.95ms` on 4.5 KB pathological argv); Rolling GC remains `'light'`. |
| P1-6 | RESOLVED | Gemini JSON-array opening `[\n` and closing `\n]` honor `writeWithBackpressure` + disconnect stats; `!ok` checked before `maybeAbort()` across all 4 codecs. |
| P2-1 | RESOLVED | POSIX `/bin/sh` (`dash`) Rolling GC zero-stripping verified on `t0008`/`t0009`. |
| P2-2 | RESOLVED | `[ -d .git ] || git init -q` preserves parent repo `HEAD`; all 6 long Archetype-14 traces match `[Long 31-Step]` / 31 steps. |
| P2-3 | RESOLVED | `startMockLlmServer` rejects invalid/NaN/overflow `maxRequestBytes`, `keepAliveTimeoutMs`, and `requestTimeoutMs` with `RangeError`. |
| P2-4 | RESOLVED | `long-horizon` defaults `max503Retries=6`, samples `steadyStateConcurrencySamples`, and `stateful-project` uses `buildSyntheticStatefulProjectPlans` + per-turn `[STRESS|stateful-project|<runId>]`. |
| P2-5 | RESOLVED | Strict `glob`/`grep` checks + C5 regressions passing (`mock-llm`: 39/39, `dsh-server`: 17/17 Vitest + clean workspace/benchmark typechecks). |

## Non-Blocking Round-2 Observations
- **R2-P2-1**: Omitting hardcoded `connection: 'keep-alive'` in streaming `writeHead` lets Node handle `Connection: close` per RFC 9112 automatically (addressed cleanly right after Round-2).
- **R2-P2-2**: Extending reasoning filter in `extractAssistantStreamTextDelta` to `/reason|think|thought/` also guards Gemini-style `thought-delta` frames (addressed cleanly right after Round-2).

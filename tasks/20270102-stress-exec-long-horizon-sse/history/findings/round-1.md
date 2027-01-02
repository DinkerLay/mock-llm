# Round-1 Independent Adversarial Review (`mock-llm` + `dsh-server`)

- **Verdict**: `FAIL` (`0 P0`, `6 P1`, `5 P2`)
- **Auditor**: Independent Adversarial Code Auditor (`6cadfa18f8e74342365eb46f8d47a245`) on isolated `/tmp/review-copy`

## Ranked Findings
1. **P1-1 (`mock-llm`)**: Client disconnect during `sleep(ttftMs)` or `pacer.pace()` loses `rollbackStep` race on immediate retry; `sendCompletion` throw never triggers `rollbackStep`.
   - Files: `src/protocols/pacer.ts`, `src/protocols/{openai-chat,anthropic-messages,openai-responses,gemini}.ts`, `src/server.ts`.
2. **P1-2 (`dsh-server`)**: `ScopedWebServer.writeFetchResponse` hangs forever if `res` emits `'error'`/`destroyed` during drain wait, leaks locked `ReadableStream` on sync `res.write()` throw, and leaks `response.body` on `HEAD`.
   - File: `apps/worker/src/scoped-web-server.ts`.
3. **P1-3 (`dsh-server`)**: Multi-step `[SSE_OK]` integrity false negatives (stale `lastAssistantMessageText` not cleared on `tool/call`/`tool/result`, eager failure on `turn/end` before `graceTimer`, reasoning-delta contamination in `extractAssistantStreamTextDelta`, plain-string `data.message.content` unhandled).
   - Files: `benchmarks/cluster-e2e-load.ts`, `benchmarks/long-horizon-metrics.ts`.
4. **P1-4 (`mock-llm` + `dsh-server`)**: `MOCK_LLM_SSE_INTEGRITY_MARKER` env var & `/health.sseIntegrityMarker` unimplemented; `--mode=long-horizon` fails 100% against default non-`stress-exec` compose stacks without preflight check.
   - Files: `mock-llm/src/{cli,server,session-store}.ts`, `dsh-server/deploy/docker-compose.{bench,sandbox-vm}.yml`, `dsh-server/benchmarks/cluster-e2e-load.ts`.
5. **P1-5 (`dsh-server`)**: `classifySandboxProfile` misses 10 `poppler-utils` binaries, heavy-only transitive Python libs (`starlette`, `pydantic`, `anyio`, `uvicorn`, `jinja2`, `werkzeug`, `pdfminer`, `pypdfium2`, `mpmath`, `httpcore`), and `fonts-dejavu-core` paths.
   - File: `packages/cluster-core/src/sandbox-profile.ts`.
6. **P1-6 (`mock-llm`)**: Gemini JSON-array stream bypasses backpressure on `res.write('[\n')` and ignores closing `\n]` disconnect; 3 codecs (`anthropic-messages.ts`, `openai-responses.ts`, `gemini.ts`) call `maybeAbort()` before checking `if (!ok)`.
   - Files: `src/protocols/{gemini,anthropic-messages,openai-responses}.ts`.
7. **P2-1 (`mock-llm`)**: `buildRollingGcBashCommand` uses bash-only `$((10#$num))` arithmetic instead of POSIX zero-stripping.
8. **P2-2 (`mock-llm`)**: `git rev-parse --is-inside-work-tree || git init -q` parent-repo hazard (`[ -d .git ] || git init -q` safer); `[Long 32-Step]` title off-by-one (31 steps).
9. **P2-3 (`mock-llm`)**: Silent fallback on invalid HTTP timeout/maxRequestBytes values in `startMockLlmServer` (should fail loud with `RangeError` and cap against 32-bit timer overflow).
10. **P2-4 (`dsh-server`)**: `cluster-e2e-load.ts` omits `'long-horizon'` from `steadyStateConcurrencySamples`, defaults `effectiveMax503Retries` to 0 in `long-horizon`, and samples 200 unrelated traces in `--stress-mode=stateful-project`.
11. **P2-5 (`mock-llm` + `dsh-server`)**: Strengthen tests with runtime checks & C5 counterexample regressions for every P1/P2 finding.

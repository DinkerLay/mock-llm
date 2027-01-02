# Round-8 Clean-Context Adversarial Audit (`mock-llm` + `dsh-server`)

- **Verdict**: `FAIL` (`0 P0`, `2 P1`, `1 P2`) -> **All 2 P1 + 1 P2 fixed & C5 regression-tested** (`mock-llm` had `0 P0`, `0 P1`)
- **Auditor**: Brand-new Clean-Context Auditor Round-8 (`7d8d577454f5590afcd4008427e139bb`) on isolated `/tmp/review-copy` (with `tasks/` stripped)

## P1 Findings & Resolutions
| ID | Repo | Finding | Resolution & C5 Verification |
|---|---|---|---|
| R8-P1-1 | `dsh-server` | Gateway `proxyHttpOnce` (`apps/gateway/src/server.ts`) had three SSE/streaming proxy defects: (1) `proxyRes.once('error')` called `res.end()`, converting mid-stream Worker `res.destroy()` aborts into deceptive `200 OK` clean chunked EOF (`complete: true`); (2) missing `res.once('close')` teardown leaked upstream Worker SSE streams and unresolved promises when clients disconnected under `server.timeout = 0`; (3) `proxyReq` `timeout: 120_000` was never cleared for `text/event-stream` responses. | Replaced `res.end()` with `res.destroy()` on `proxyRes` `'error'` and premature `'close'` (`!proxyRes.complete`), added `onClientClose` (`activeProxyRes?.destroy()` + `proxyReq.destroy()` + `finish(...)`, cleaned up in `finish`), guarded pre-closed responses without TDZ, and disabled `proxyReq` / `proxyRes.socket` timeout (`setTimeout(0)`) plus `flushHeaders()` for `text/event-stream` in `apps/gateway/src/server.ts`; verified in `tests/stress-long-horizon.test.ts`. |
| R8-P1-2 | `dsh-server` | `sandbox-profile.ts` missed five idiomatic shell/Python forms: (1) combined short value flags (`bash -euo pipefail -c ...`, `bash -euo pipefail`, `python3 -uW ignore ...`, `python3 -uX utf8 ...`); (2) bash `|&` stderr+stdout pipes (`cat f.py |& python3 -`); (3) POSIX `<>` and spaced `2>& 1` / `3<& 0` redirections; (4) `case ... in a) ... ;; esac` inside `"$(...)"`; (5) Linux `setsid` and `stdbuf` wrappers. | Added `SHELL_VALUE_FLAG_RE` (`/^[-+][a-zA-Z]*o$/`) and `PYTHON_VALUE_FLAG_RE` (`/^-[a-zA-Z]*[WXQ]$/`), handled `|&` pipes, `<>` & spaced `>&`/`<&` redirections, tracked `case ... in ... esac` pattern parens so `a)` never pops `subshellQuoteStack`, and added `setsid`/`stdbuf` wrappers in `packages/cluster-core/src/sandbox-profile.ts`; verified all 15 bypass vectors route to `'heavy'` while safe light counterparts stay `'light'` in `tests/stress-long-horizon.test.ts`. |

## P2 Findings & Resolutions
| ID | Repo | Finding | Resolution & C5 Verification |
|---|---|---|---|
| R8-P2-1 | `mock-llm` | `SYSTEM_INJECTED_USER_RE` omitted untagged DSH 0.4.0 `role: "user"` notices from `@deepseek-ai/dsh-repeat-tool-reminder` (`You are repeating the exact same tool call...`, `Repeated tool call detected:`) and `@deepseek-ai/dsh-working-directory` (`The working directory changed from ...` / `... is unavailable.`). | Added both patterns to `SYSTEM_INJECTED_USER_RE` in `src/session-store.ts`; verified in `tests/stress-exec.test.ts` (Test 32). |

## Post-Fix Verification Evidence
- `mock-llm`: `pnpm run typecheck && pnpm test` -> **44/44 PASS, 0 fail** (`history/evidence/mock-llm-tests.log`).
- `dsh-server`: `pnpm run build` (12 packages) + `pnpm run typecheck` + `tsc --noEmit` on `benchmarks/*.ts` + Vitest (`stress-long-horizon`, `mock-llm-headers`, `adaptive-timeout`) -> **23/23 PASS, 0 fail** (`history/evidence/dsh-server-tests.log`).

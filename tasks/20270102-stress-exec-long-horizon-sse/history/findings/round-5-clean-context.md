# Round-5 Clean-Context Adversarial Audit (`mock-llm` + `dsh-server`)

- **Verdict**: `FAIL` (`0 P0`, `2 P1`, `2 P2`) -> **All 2 P1 + 2 P2 fixed & C5 regression-tested**
- **Auditor**: Brand-new Clean-Context Auditor Round-5 (`01483994a40e3c707e8667b7401ec057`) on isolated `/tmp/review-copy` (with `tasks/` stripped)

## P1 Findings & Resolutions
| ID | Repo | Finding | Resolution & C5 Verification |
|---|---|---|---|
| R5-P1-1 | `dsh-server` | `classifySandboxProfile` false-light bypasses: (1) double-quoted `"$(...)"` / `` "`...`" `` did not push/exit `inDouble` inside `splitCommandSegments`; (2) `hasOpaqueScriptExecution` did not strip POSIX control keywords (`then`, `do`, `!`, `{`), leading redirections (`< f.py`, `2>/dev/null`), or `env` flags (`env -u`, `env -i`); (3) `HEAVY_COMMAND_PATTERNS` required whitespace after `-m` (missing `-mpytest` / `-mpip`). | Added `subshellQuoteStack` + `backtickReturnDouble` to `splitCommandSegments`, added POSIX control keyword / leading redirection / `env` option stripping (`-i`, `-u`, `-C`, `-S`, `--`) in `hasOpaqueScriptExecution`, and updated `-m\s*(?:pytest|pip)\b` in `packages/cluster-core/src/sandbox-profile.ts`; verified all 13 bypasses route to `'heavy'` while safe light commands stay `'light'` in `tests/stress-long-horizon.test.ts`. |
| R5-P1-2 | `dsh-server` | `isToolResultError()` missed real DSH 0.4.0 background `job_output` terminal failure status lines (`[status: completed, exit code: N]`, `[status: completed, exit code: N; [sandbox: ...]]`, `[status: killed, ...]`, `[status: failed, ...]`), where `@deepseek-ai/dsh-tool-jobs` sets `isError: false`. | Added `JOB_TOOL_FAILURE_MARKER_RE` in `benchmarks/long-horizon-metrics.ts` covering all DSH 0.4.0 background `job_output` failure status lines (including nested `[sandbox: ...]` brackets) while keeping `exit code: 0` and `running` non-error; verified in `tests/stress-long-horizon.test.ts`. |

## P2 Findings & Resolutions
| ID | Repo | Finding | Resolution & C5 Verification |
|---|---|---|---|
| R5-P2-1 | `dsh-server` | Inter-turn `follow-1` events (e.g. `permission/preset`, `session/title`, late `turn/end`) were dropped before updating `stateGuard.onFollowSeq(seq)`, and inter-turn `state-1` idle frames did not drain `pendingStaleIdleCycles`. | Advanced `stateGuard.onFollowSeq(evSeq)` before the `!activeTurn` early return in `follow-1`, added `stateGuard.onIdleStateBetweenTurns(st)` for between-turn `state-1` frames in `benchmarks/long-horizon-metrics.ts` & `benchmarks/cluster-e2e-load.ts`; verified in `tests/stress-long-horizon.test.ts`. |
| R5-P2-2 | both | `server.headersTimeout > server.requestTimeout` on Node 22 expanded Slowloris stalled body ceiling to `Math.max(headersTimeout, requestTimeout)`. | Set `server.headersTimeout = 60_000` (`<= server.requestTimeout`) in Gateway & Worker and `Math.min(60_000, requestTimeoutMs)` in `mock-llm` while keeping `keepAliveTimeout` (`130s` / `65s`) and `server.timeout = 0`; verified in both test suites. |

## Post-Fix Verification Evidence
- `mock-llm`: `pnpm run typecheck && pnpm test` -> **43/43 PASS, 0 fail** (`history/evidence/mock-llm-tests.log`).
- `dsh-server`: `pnpm run build` (12 packages) + `pnpm run typecheck` + `tsc --noEmit` on `benchmarks/*.ts` + Vitest (`stress-long-horizon`, `mock-llm-headers`, `adaptive-timeout`) -> **20/20 PASS, 0 fail** (`history/evidence/dsh-server-tests.log`).

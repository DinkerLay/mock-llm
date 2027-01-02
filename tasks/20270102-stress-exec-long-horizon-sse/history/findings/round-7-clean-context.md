# Round-7 Clean-Context Adversarial Audit (`mock-llm` + `dsh-server`)

- **Verdict**: `FAIL` (`0 P0`, `2 P1`, `2 P2`) -> **All 2 P1 + 2 P2 fixed & C5 regression-tested** (`mock-llm` had `0 P0`, `0 P1`)
- **Auditor**: Brand-new Clean-Context Auditor Round-7 (`bf55ef70966d3cf68a44c25fbfdde20d`) on isolated `/tmp/review-copy` (with `tasks/` stripped)

## P1 Findings & Resolutions
| ID | Repo | Finding | Resolution & C5 Verification |
|---|---|---|---|
| R7-P1-1 | `dsh-server` | Five `sandbox-profile.ts` parser/argv edge cases routed opaque `.py`/`.sh` scripts to `'light'`: (1) POSIX `\<LF>` / `\<CRLF>` line continuations emitted `'\n'` as a positional arg; (2) unspaced output redirects (`python3>out.log build_pack.py`) fused `>` onto the command word; (3) Bash ANSI-C `$'it\'s'` quoting desynced `inSingle`; (4) GNU `nice -n10` / `--adjustment=10` flags weren't skipped; (5) direct `argv` `-c` scan (`['bash', 'my dir/build.sh', '-c', 'echo ok']`) didn't stop at `--` or the first positional script argument. | Elided `\<LF>`/`\<CRLF>` continuations, added `inAnsiSingle` (`$'...'`) quoting, split non-FD command words before unspaced `>`/`>>`/`>|`, extended `nice` option parsing, and introduced shared `inspectTopLevelShellArgv` (used by both `hasOpaqueScriptExecution` and `isBareInteractiveShell`) in `packages/cluster-core/src/sandbox-profile.ts`; verified all 12 bypass vectors route to `'heavy'` while safe light counterparts stay `'light'` in `tests/stress-long-horizon.test.ts`. |
| R7-P1-2 | `dsh-server` | In `apps/worker/src/scoped-web-server.ts`: (1) `writeFetchResponse` did not attach `res.once('close'/'error', cancel)` to cancel blocked `reader.read()` calls when `signal` wasn't simultaneously aborted; (2) pre-closed `res` / `socket` across async `resolveAuth`/`acquire` caused `dispatchHttp` to still run resources and `dispatchUpgrade` to leak `upgradedSockets` / `activeUpgradeSocketCount` (blocking `UserHost` idle eviction). | Wired `res.once('close', cancel)` and `res.once('error', onResError)` (cleaned up in `finally` with `canceledByStop` guard) in `writeFetchResponse`, added pre-closed early returns in `dispatchHttp` and `dispatchUpgrade`, and added idempotent `cleanupSocket()` in `dispatchUpgrade`; verified all 3 scenarios in `tests/stress-long-horizon.test.ts`. |

## P2 Findings & Resolutions
| ID | Repo | Finding | Resolution & C5 Verification |
|---|---|---|---|
| R7-P2-1 | `dsh-server` | `benchmarks/cluster-e2e-load.ts` emitted `turn/end:error (...)` (colon) while `benchmarks/adaptive-timeout.ts` matched `turn/end error` (space), misclassifying into `other`. | Added `msg.includes('turn/end:error')` alongside `msg.includes('turn/end error')` in `classifyFailureKind` (`benchmarks/adaptive-timeout.ts`); verified in `tests/stress-long-horizon.test.ts`. |
| R7-P2-2 | `mock-llm` | `SYSTEM_INJECTED_USER_RE` missed partially-truncated DSH 0.4.0 `dsh-tool-jobs` notices (`background job <id> (bash: ...\n[notice truncated]\nDone; job_output.`) and `dsh-agent` `[model changed: assistant turns above this point ...]`. | Extended `SYSTEM_INJECTED_USER_RE` in `src/session-store.ts` to match both; verified in `tests/stress-exec.test.ts` (Test 32). |

## Post-Fix Verification Evidence
- `mock-llm`: `pnpm run typecheck && pnpm test` -> **44/44 PASS, 0 fail** (`history/evidence/mock-llm-tests.log`).
- `dsh-server`: `pnpm run build` (12 packages) + `pnpm run typecheck` + `tsc --noEmit` on `benchmarks/*.ts` + Vitest (`stress-long-horizon`, `mock-llm-headers`, `adaptive-timeout`) -> **22/22 PASS, 0 fail** (`history/evidence/dsh-server-tests.log`).

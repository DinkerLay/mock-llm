# Round-9 Clean-Context Adversarial Audit (`mock-llm` + `dsh-server`)

- **Verdict**: `FAIL` (`0 P0`, `2 P1`, `2 P2`) -> **All 2 P1 + 2 P2 fixed & C5 regression-tested** (`mock-llm` had `0 P0`, `0 P1`)
- **Auditor**: Brand-new Clean-Context Auditor Round-9 (`455971c4f2786c096c663e1182b0ba4c`) on isolated `/tmp/review-copy` (with `tasks/` stripped)

## P1 Findings & Resolutions
| ID | Repo | Finding | Resolution & C5 Verification |
|---|---|---|---|
| R9-P1-1 | `dsh-server` | `inspectTopLevelShellArgv` and `hasOpaqueScriptExecution` (`SHELL_BIN_RE`) immediately consumed the next token after `-c` instead of continuing POSIX option scanning (`-c --`, `-c -e`, `-c -o pipefail`, `-co pipefail`, `--norc -c --`), routing opaque scripts to `'light'`. | Refactored both shell option loops to treat `-c` as a boolean flag (`sawExecFlag`), consume `-o`/`+o`/`-co`/`-euo` option args and `--rcfile`/`--init-file` long value args, honor `--`/`-` end-of-options, and extract the first positional operand as `execScript` / `workQueue` entry in `packages/cluster-core/src/sandbox-profile.ts`; verified all 8 PoCs in `tests/stress-long-horizon.test.ts`. |
| R9-P1-2 | `dsh-server` | Unanchored `/^-[a-zA-Z]*c/` in `PYTHON_BIN_RE` matched attached `-W`/`-X`/`-Q` values containing `c` (`-Xtracemalloc=5`, `-Xpycache_prefix=/tmp/p`, `-Wonce`), triggering early `sawInlineOrModule = true; break` before seeing `.py` or stdin redirection. | Evaluated `PYTHON_SHORT_VALUE_FLAG_RE` (`/^-[bBdEhiIOPqsStuvVx]*([WXQ])(.*)$/`) BEFORE `PYTHON_INLINE_OR_MODULE_FLAG_RE` (`/^-[bBdEhiIOPqsStuvVx]*[cm]/`) and restricted `HEAVY_COMMAND_PATTERNS` `-m` prefix to valid CPython boolean flags in `packages/cluster-core/src/sandbox-profile.ts`; verified all 6 Python PoCs in `tests/stress-long-horizon.test.ts`. |

## P2 Findings & Resolutions
| ID | Repo | Finding | Resolution & C5 Verification |
|---|---|---|---|
| R9-P2-1 | `mock-llm` | `SYSTEM_INJECTED_USER_RE` omitted `@deepseek-ai/dsh-user-approval` mid-session notice `The user changed the approval policy from ...`. | Added `The user changed the approval policy from\b` to `SYSTEM_INJECTED_USER_RE` in `src/session-store.ts`; verified in `tests/stress-exec.test.ts` (Test 32). |
| R9-P2-2 | `dsh-server` | Gateway `proxyHttpOnce` callers invoked fallback `sendJson` on `!res.headersSent` even when downstream `res` had already closed/destroyed before upstream headers arrived. | Guarded both fallback blocks with `&& !res.destroyed && !res.closed` in `apps/gateway/src/server.ts`; verified in `tests/stress-long-horizon.test.ts`. |

## Post-Fix Verification Evidence
- `mock-llm`: `pnpm run typecheck && pnpm test` -> **44/44 PASS, 0 fail** (`history/evidence/mock-llm-tests.log`).
- `dsh-server`: `pnpm run build` (12 packages) + `pnpm run typecheck` + `tsc --noEmit` on `benchmarks/*.ts` + Vitest (`stress-long-horizon`, `mock-llm-headers`, `adaptive-timeout`) -> **24/24 PASS, 0 fail** (`history/evidence/dsh-server-tests.log`).

# Independent L2 Review Findings — Round 1 (`20261231-mock-llm-oss`)

- **Date**: 2026-12-31
- **Reviewer**: Independent Adversarial L2 Reviewer (`dev-rules-v2.md`)
- **Initial Verdict**: `CHANGES_REQUESTED`

## Summary of Findings to Remediate

### P0 (Blocking)
- **P0-1**: `sync_terminal_bench` ignored `_subdir` and scanned CI fixtures (`ci_checks/`, `checks/`, `legacy/`, `archive/`) before `tasks/`, polluting `data/catalog/` with 104 fake fixtures (`TB-Science` 61/61, `TB-3.0` 38/38, `TB-4.1` 5/9 fake + 4/9 legacy); `terminal-bench-pro` used non-existent `"datasets"` subdir.
- **P0-2**: Explicit `--datasets` selection still resolved `enabledCategories` from default `profile='balanced'` and auto-injected `builtin-starter` into unselected categories, corrupting weights (README Finance+Search example leaked 42.2% coding/long-context).
- **P0-3**: `samplePlans` weighted mode treated weight `0` as falsy (`0 || 0.1`) and forced drawing from zero-weight categories.
- **P0-4**: Non-coding C5 checks (`deepresearch-9k`, `hotpotqa`, `aa-lcr`) were in-memory/hardcoded rather than running actual subprocess negative controls; `convfinqa` only probed 25/99 and `design2code` only probed 1/61; on-disk `docfinqa` catalog was stale (`dev.json`).
- **P0-5**: `isAuxiliaryTitlePrompt` returned `true` for ANY request with `max_tokens <= 80`, hijacking real `[MOCK|...]` / short-answer / cassette requests before scenario or fault dispatch.

### P1 (Important)
- **P1-1**: Shell/Python injection (`expectedAnswer` in `compileFinanceMultiTurn`, heredoc sentinel), RegExp crash (`compileSearchSynthesis` slicing after escaping), path traversal (`relPath.replace(/^\/+/, '')`), SWE-bench pre-fail false positive on failed `cd` + missing `git -c safe.directory='*'`, and missing `is_relative_to`/symlink/`shlex.quote` checks in `sync_datasets.py`.
- **P1-2**: Aider Polyglot C++ verifier missed `-DEXERCISM_TEST_SUITE -DEXERCISM_RUN_ALL_TESTS`, `test/catch.hpp`/`tests-main.cpp`, and used Catch2 v3 link flags incompatible with Debian Bookworm's header-only Catch2 v2 in `Dockerfile.sandbox-heavy`.
- **P1-3**: `stream: false` folded `streamSec: 0.01` into `actualAvgTokPerSec` (spiking >10,000 tok/s); `stream` defaulted to `true` instead of OpenAI's `false`; `injectedMidstreamAbortCount` overcounted when `framesEmitted < 2`.
- **P1-4**: Silent B5 validation swallows in CLI numeric flags (`NaN`/out-of-range), missing `--record-api-key-env`, `parseCategoryWeights("finance=")`, HTTP `/v1/scenarios` (`offset`/`limit`/`domain`/multi-ID) & `/v1/scenarios/sample` (`mode`/`count`/`seed`), unchecked `git clone` returncode, and `ff"..."` corruption in `sync_terminal_bench`.
- **P1-5**: `MOCK_TAG_RE` rejected dotted usernames (`alice.smith`); default model ID drifted (`mock-llm-v1` vs `tbench-replay-v1`) and `docker-compose.bench.vpc.yml` was not updated; `terminal-bench-pro:automate-blind-graph-mapping` flaked under concurrent CPU load.

### P2 (Minor)
- **P2-1**: `plan.md` listed non-existent `verify` CLI command; minor prompt-vs-action text drift in `builtin-starter.ts` (`frontend-ops-widget` Turn 2) and `trace-compiler.ts` (`design2code` Turn 2).
- **P2-2**: `mock-llm datasets` showed `builtin-starter` as `CATEGORY=coding, SYNCED=2` (gap-fill count) instead of its 8 built-in cross-category scenarios.
- **P2-3**: `CassetteStore` hardening (`tool_call_id` in fingerprint, remove unused `entriesList`, scheme + timeout on upstream fetch, serialized append queue, file/line JSONL parse error context, scrub URL credentials in CLI logs).
- **P2-4**: Enforce `catalogDir` containment on manifest `dataFile`; cap `sync_docfinqa` read at 50 MiB; accurate `totalUpstream`; remove unused `bad_sol`.
- **P2-5**: `cluster-e2e-load.ts` progress log & `recordUserFailure` metadata for `mock-llm`; add `--ro-bind-try /opt/swe-repos /opt/swe-repos` to `packages/sandbox/src/bwrap.ts`.

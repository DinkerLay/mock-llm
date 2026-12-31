# Independent L2 Review Findings — Round 2 (`20261231-mock-llm-oss`)

- **Date**: 2026-12-31
- **Reviewer**: Independent Adversarial L2 Reviewer (`dev-rules-v2.md`)
- **Round 2 Verdict**: `CHANGES_REQUESTED` -> **0 P0, 1 Residual P1 (`P1-2b`), 1 Minor P2 (`P2-6`)**
- **Resolved from Round 1**: All 5/5 P0 (`P0-1..P0-5`), 4/5 P1 (`P1-1`, `P1-3`, `P1-4`, `P1-5`), and 5/5 P2 (`P2-1..P2-5`) verified RESOLVED via live execution.

## Residual Items Remediated Immediately
1. **P1-2b (`Dockerfile.sandbox-heavy` + `scripts/sync_datasets.py`)**: Compiling Catch2 v2's `CATCH_CONFIG_MAIN` header from scratch with `-O2` exceeded `25s` (`>30s` on `allergies`). Fixed by precompiling `/usr/local/lib/catch2_main.o` at `Dockerfile.sandbox-heavy` build time and linking with `-O0` (~2.3s compile+pass), with `-O0` + `45s` timeout fallback when running outside `sandbox-heavy`.
2. **P2-6 (`src/server.ts` + `tests/mock-llm.test.ts`)**: `GET /v1/scenarios?offset=` and `?limit=` empty strings now return HTTP `400` loudly and are covered by Test 7.

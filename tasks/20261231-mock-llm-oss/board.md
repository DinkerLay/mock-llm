# Task Board: `20261231-mock-llm-oss`

- **Status**: `IN_PROGRESS`
- **Owner**: Antigravity
- **Created**: 2026-12-31

| Batch | Scope | Status | Evidence / Commit |
| :--- | :--- | :--- | :--- |
| Batch 1 | Repo scaffold, core contracts, selectable dataset registry & 8-category starter | `DONE` | `src/types.ts`, `src/datasets/registry.ts`, `src/datasets/builtin-starter.ts`, typecheck PASS |
| Batch 2 | Unified multi-turn trace compiler, streaming server, Record & Replay, CLI | `DONE` | `src/trace-compiler.ts`, `src/cassette.ts`, `src/server.ts`, `src/cli.ts`, 200 tok/s SSE + Record/Replay verified |
| Batch 3 | Selectable public dataset sync CLI + real sandbox probe + C5 falsification | `DONE` | `scripts/sync_datasets.py`: 11 devbox datasets synced (`792` real scenarios, 0 CI fixtures, all `C5=PASS` via isolated subprocess); heavy-sandbox datasets (`swe-bench-verified`, `scicode`, `bigcodebench`, `ds-1000`, `aider-polyglot` C++, `terminal-bench-*`) to be probed inside VM `dsh-sandbox-heavy:v2` |
| Batch 4 | Comprehensive C1/C2/C3/C5 test suite + open-source README & Dockerfile | `DONE` | `tests/mock-llm.test.ts` (`7/7 PASS`, incl. Round-1 C5 regressions & real synced-dataset E2E), `README.md`, `Dockerfile`, `docker-compose.yml` |
| Batch 5 | `dsh-server` heavy sandbox upgrade (`/opt/swe-repos` + Python libs + `catch2`) & `mock-llm` integration | `DONE` | `Dockerfile.sandbox-heavy`, `bwrap-runner.sh`, `bwrap.ts`, `docker-compose.sandbox-vm.yml`, `docker-compose.bench.vpc.yml`, `benchmarks/cluster-e2e-load.ts` |
| Batch 6 | Independent L2 Subagent Review + live Dual-VM air-gapped 8-category verification | `IN_PROGRESS` | Round-1 findings archived in `history/findings/round-1.md`, all P0/P1/P2 fixed & verified; pending Round-2 sign-off & live Dual-VM smoke |

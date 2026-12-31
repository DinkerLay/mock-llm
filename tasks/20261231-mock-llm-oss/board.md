# Task Board: `20261231-mock-llm-oss`

- **Status**: `IN_PROGRESS`
- **Owner**: Antigravity
- **Created**: 2026-12-31

| Batch | Scope | Status | Evidence / Commit |
| :--- | :--- | :--- | :--- |
| Batch 1 | Repo scaffold, core contracts, selectable dataset registry & 8-category starter | `DONE` | `src/types.ts`, `src/datasets/registry.ts`, `src/datasets/builtin-starter.ts`, typecheck PASS |
| Batch 2 | Unified multi-turn trace compiler, streaming server, Record & Replay, CLI | `DONE` | `src/trace-compiler.ts`, `src/cassette.ts`, `src/server.ts`, `src/cli.ts`, 200 tok/s SSE + Record/Replay verified |
| Batch 3 | Selectable public dataset sync CLI + real sandbox probe + C5 falsification | `DONE` | `scripts/sync_datasets.py`, 14 devbox datasets synced (`899` scenarios, all `C5=PASS`); full 18-suite sync pending inside VM heavy-sandbox |
| Batch 4 | Comprehensive C1/C2/C3/C5 test suite + open-source README & Dockerfile | `DONE` | `tests/mock-llm.test.ts` (`6/6 PASS`, incl. real synced-dataset E2E & C5 negative controls), `README.md`, `Dockerfile`, `docker-compose.yml` |
| Batch 5 | `dsh-server` heavy sandbox upgrade (`/opt/swe-repos` + Python libs + `catch2`) & `mock-llm` integration | `DONE` | `Dockerfile.sandbox-heavy`, `bwrap-runner.sh`, `docker-compose.sandbox-vm.yml`, `benchmarks/cluster-e2e-load.ts`, vitest `11/11 PASS` |
| Batch 6 | Independent L2 Subagent Review + live Dual-VM air-gapped 8-category verification | `IN_PROGRESS` | Pending independent L2 review & live Dual-VM smoke |

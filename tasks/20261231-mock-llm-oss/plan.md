# Execution Plan: `20261231-mock-llm-oss` (L2)

## Batch 1: Repo Scaffold & Core Contracts (`src/types.ts`, `src/datasets/registry.ts`, `src/datasets/builtin-starter.ts`)
- Initialize `DinkerLay/mock-llm` (`package.json`, `tsconfig.json`, `LICENSE`, `.gitignore`, `Dockerfile`, `docker-compose.yml`).
- Lock single-source-of-truth types (`DatasetId`, `CategoryId`, `ProfileId`, `GoldScenario`, `GoldTurn`, `GoldStep`, `DatasetCatalogItem`, `CassetteEntry`).
- Implement selectable dataset registry with 19 registered options (18 official public datasets + `builtin-starter`), profiles (`starter`, `coding`, `non-coding`, `balanced`, `full`), strict validation of `--datasets`/`--categories`/`--weights`, and a zero-download `builtin-starter` covering all 8 categories (including Finance 10-K, Search Synthesis, and Long-Context).

## Batch 2: Unified Multi-Turn Trace Compiler, Streaming Server & Record/Replay (`src/trace-compiler.ts`, `src/cassette.ts`, `src/server.ts`, `src/cli.ts`)
- Implement `trace-compiler.ts`: deterministically compiles any synced dataset item (`swe-bench-verified`, `terminal-bench-*`, `scicode`, `bigcodebench`, `ds-1000`, `design2code`, `humaneval-plus`, `mbpp-plus`, `aider-polyglot`, `convfinqa`, `docfinqa`, `deepresearch-9k`, `hotpotqa`, `aa-lcr`) into multi-turn `GoldScenario` traces.
- Implement `cassette.ts`: Record & Replay proxy cassette manager (content-addressed + sequence fallback `.jsonl` format).
- Implement `server.ts`: OpenAI/DeepSeek streaming SSE (`reasoning_content`, `content`, chunked `tool_calls`, `usage`), monotonic-clock `tok/s` pacer, TTFT jitter, seeded fault injection, `/health`, `/v1/models`, `/v1/datasets`, `/v1/scenarios`, `/v1/scenarios/sample`, `/metrics`.
- Implement `cli.ts`: `serve`, `datasets`, `sync`, `verify`.

## Batch 3: Selectable Public Dataset Sync & C5 Real-Sandbox Probe (`scripts/sync_datasets.py`)
- Implement modular Python sync CLI supporting `--list`, `--datasets=...`, `--categories=...`, `--profile=...`, `--limit-per-dataset=...`, `--swe-repos-dir=...`.
- Support downloading & real-probing every registered public dataset from GitHub/HuggingFace (using only standard library + optional packages, reporting exact HTTP/auth/env reasons if any upstream fails — zero silent skips).
- Run real sandbox probe + C5 negative-control falsification per suite, writing `data/catalog/manifest.json` + per-dataset `<datasetId>.json.gz` files (keeps Git repo lightweight while allowing full catalog materialization via one command).

## Batch 4: Automated Verification Tests (C1/C2/C3/C5) & Documentation (`tests/`, `README.md`)
- Write unit + integration test suite covering:
  - Dataset selection validation & filtering (`--datasets`, `--categories`, `--profile`, `--weights`, invalid-ID error B5)
  - Strict `200 tok/s` monotonic pacing & SSE wire protocol (`reasoning_content`, chunked `tool_calls`, `usage`, `isAuxiliaryTitlePrompt`)
  - Real local sandbox round-trip execution across ALL 8 categories (SWE patch, Terminal, Frontend HTML/TS, Data Science, Coding, Finance 10-K Python verification, Search Synthesis, Long-Context)
  - C5 negative-control tests (corrupted code / wrong financial value / wrong search answer MUST return `VERIFIED_FAIL`)
  - Record & Replay cassette round-trip (mock upstream → record → stop upstream → offline replay!)
  - Seeded fault injection (`429`, `503`, mid-stream drop)
- Write clean bilingual-ready open-source `README.md` with architecture diagram, dataset selection matrix, CLI/Docker examples, and Record & Replay guide.

## Batch 5: `dsh-server` Heavy Sandbox Upgrade & Integration
- Upgrade `dsh-server/deploy/Dockerfile.sandbox-heavy` (`python3-sklearn`, `python3-requests`, `python3-tz`, `python3-seaborn`, `python3-pil`, `python3-bs4`, `python3-faker`, `catch2`, optional pre-cached `/opt/swe-repos` read-only pure-Python SWE mirrors).
- Allowlist `--ro-bind-try /opt/swe-repos /opt/swe-repos` in `dsh-server/packages/sandbox/scripts/bwrap-runner.sh`.
- Add `--mock-catalog=remote` / unified remote scenario consumption to `dsh-server/benchmarks/cluster-e2e-load.ts` and wire `deploy/docker-compose.bench.vpc.yml` to run standalone `mock-llm`.

## Batch 6: Independent L2 Subagent Review & Live Dual-VM Verification
- Spawn independent L2 Reviewer subagent (`self`) against both repos (`dev-rules-v2.md` D7 + C5). Fix all findings until clean `PASS`.
- Push `DinkerLay/mock-llm` & `DinkerLay/dsh-server` to `origin/main`.
- Build upgraded `sandbox-heavy` on air-gapped VM-2 (`10.168.0.10`), run full dataset sync & C5 probe inside the real VM-2 heavy sandbox environment, run a live Dual-VM smoke across ALL 8 categories via standalone `mock-llm`, restore clean 7+2 prod state, and record final evidence in `board.md`.

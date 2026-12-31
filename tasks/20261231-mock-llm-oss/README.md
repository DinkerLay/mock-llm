# Task: `20261231-mock-llm-oss` — Open-Source Multi-Domain Trace-Replay Mock LLM (`DinkerLay/mock-llm`)

- **Level**: **L2** (new standalone open-source server, selectable multi-domain dataset sync & C5 real-sandbox verification pipeline, Record & Replay proxy, and `dsh-server` Dual-VM integration)
- **Standard**: Strictly governed by `dev-rules-v2.md` (First Principles, Single Source of Truth, C1/C2/C3/C5, 1 round independent L2 subagent review, live Dual-VM air-gapped verification)
- **Repositories**:
  - Primary: `https://github.com/DinkerLay/mock-llm` (`/home/antigravity/DinkerLay/mock-llm`)
  - Consumer Integration: `https://github.com/DinkerLay/dsh-server` (`/home/antigravity/DinkerLay/dsh-server`)

## 1. Problem & Goal
Teams building multi-tenant AI Agent platforms (`dsh-server`, OpenHands, Claude Code runners, cloud sandboxes) cannot load-test 500+ concurrent realistic multi-turn sessions against live frontier LLM APIs without spending thousands of dollars and hitting upstream rate limits, yet existing open-source mock servers (`LLMSim`, `mockllm`) contain zero benchmark datasets or verified multi-turn traces.

**Goal**: Build **`DinkerLay/mock-llm`** as a standalone, zero-bloat, OpenAI/DeepSeek-compatible streaming Mock LLM server featuring:
1. **Selectable Public Datasets Across 8 Real-World Categories (Coding ~65% + Non-Coding ~35%)**:
   - Users explicitly choose which datasets/categories/profiles to sync and serve (`--datasets=...`, `--categories=...`, `--profile=starter|coding|non-coding|balanced|full`, `--weights=...`).
   - Every synced task MUST have an official golden answer/patch/solution/trace AND pass both a **real isolated sandbox execution probe** and **C5 negative-control falsification** (corrupted solution MUST fail).
2. **Single Unified Multi-Turn Trace Protocol (No Dual-Track Split)**:
   - One canonical `GoldScenario -> GoldTurn -> GoldStep` model replaces legacy `catalog` (1-turn) vs `realistic` (5-template) bifurcation.
   - Strict monotonic-clock token streaming (`tok/s`, default `200 tok/s`) for `reasoning_content`, `content`, and chunked `tool_calls`, plus accurate `usage`.
3. **Record & Replay Cassette Mode**:
   - Transparent proxy recording of real OpenAI/DeepSeek sessions into `.jsonl` cassettes + deterministic offline replay paced at `tok/s`.
4. **Clean `dsh-server` Integration & VM-2 Heavy Sandbox Upgrade**:
   - Upgrade `dsh-server/deploy/Dockerfile.sandbox-heavy` with scientific Python libraries, `catch2`, and read-only pure-Python SWE-bench repo mirrors (`/opt/swe-repos`).
   - Connect `dsh-server/benchmarks/cluster-e2e-load.ts` directly to `mock-llm`'s `GET /v1/datasets` & `POST /v1/scenarios/sample` APIs.

## 2. Selectable Public Dataset Registry (18 Official Suites + Zero-Download Starter = 19 Total)

| Dataset ID | Category | Domain | Upstream Source | License | Trace & Verification Mechanism |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `builtin-starter` | All 8 categories | Mixed | Built-in (`mock-llm`) | MIT | Zero-download curated multi-turn starter covering all 8 categories (SWE, Terminal, Frontend HTML/JS, Data Analytics, Coding, Finance 10-K, Search Synthesis, Long-Context) |
| `swe-bench-verified` | `swe-repo` | coding | `princeton-nlp/SWE-bench_Verified` (pure-Python repos) | MIT | Real git checkout → reproduce `FAIL_TO_PASS` failure → `grep`/`read` patched files → apply official `gold_patch` → re-run `pytest` PASS |
| `terminal-bench-4.1` | `terminal` | coding | `harbor-framework/terminal-bench@v4.1.0` (AA Coding Agent Index) | Apache-2.0 | Multi-step workspace explore → official `solve.sh` → official `pytest` verifier → Turn 2 workspace artifact audit |
| `terminal-bench-2.1` | `terminal` | coding | `harbor-framework/terminal-bench-2-1` | Apache-2.0 | Same verified 2-turn terminal engineering trace |
| `terminal-bench-science` | `terminal` | coding | `harbor-framework/terminal-bench-science` (AA Index) | Apache-2.0 | Scientific research terminal workflow + official verifier |
| `terminal-bench-3.0` | `terminal` | coding | `harbor-framework/terminal-bench@v3.0.0` | Apache-2.0 | Verified 2-turn terminal engineering trace |
| `terminal-bench-pro` | `terminal` | coding | `alibaba/terminal-bench-pro` | Apache-2.0 | Verified 2-turn Alibaba TerminalBench Pro trace |
| `scicode` | `data-science` | coding | `SciCode1/SciCode` (AA Index, validation split) | MIT | Native 3–5 sequential dependent subproblem turns with official NumPy/SciPy unit tests |
| `bigcodebench` | `data-science` | coding | `bigcode/bigcodebench` | Apache-2.0 | Official Python/Pandas/Matplotlib/SciPy/Sklearn canonical solution + `unittest` + Turn 2 artifact/edge audit |
| `ds-1000` | `data-science` | coding | `xlangai/DS-1000` (NumPy/Pandas/Matplotlib/SciPy/Sklearn) | CC-BY-SA-4.0 | Real StackOverflow-derived reference solution + multi-criteria unit test + Turn 2 verification |
| `design2code` | `frontend` | coding | `SALT-NLP/Design2Code-hf` (484 real HTML/CSS webpages) | MIT | Turn 1 streams real webpage HTML + Node DOM/CSS structural verifier; Turn 2 `edit` theme/interactive upgrade + re-verify |
| `humaneval-plus` | `coding` | coding | `evalplus/humanevalplus_release` | Apache-2.0 | Official canonical solution + EvalPlus tests + Turn 2 complexity/artifact check |
| `mbpp-plus` | `coding` | coding | `evalplus/mbppplus_release` | Apache-2.0 | Official canonical solution + EvalPlus tests + Turn 2 complexity/artifact check |
| `aider-polyglot` | `coding` | coding | `Aider-AI/polyglot-benchmark` (Python/JS/C++) | Apache-2.0 | Official reference solution + pytest/Node ESM/g++ Catch2 + Turn 2 audit |
| `convfinqa` | `finance` | non-coding | `sharick008/convfinqa` (EMNLP 2022, SEC 10-K) | MIT | Native 2–5 sequential financial follow-up turns over real 10-K text+table, `grep`/`read` + Python execution of official `turn_program` + numeric tolerance (`<=2%`) verification |
| `docfinqa` | `finance` | non-coding | `kensho/DocFinQA` (`train.json`, long SEC 10-K filings) | MIT | Long-document 10-K retrieval + Python financial calculation + structured analyst memo |
| `deepresearch-9k` | `search-synthesis` | non-coding | `artillerywu/DeepResearch-9K` | Apache-2.0 | Multi-hop local offline corpus search replay + cited Markdown research synthesis + exact answer check + Turn 2 executive summary |
| `hotpotqa` | `search-synthesis` | non-coding | `hotpotqa/hotpot_qa` (supporting + distractor docs) | CC-BY-SA-4.0 | Local multi-hop search over noisy distractor + gold docs → cited Markdown synthesis + Turn 2 fact verification |
| `aa-lcr` | `long-context` | non-coding | `ArtificialAnalysis/AA-LCR` (`AA-LCR_Dataset.csv` + `extracted-text.zip`) | Apache-2.0 | Zero-heavy-sandbox long-document multi-turn synthesis stressing Worker RAM, SSE streaming, and PG persistence |

## 3. Hard Invariants (A2 / B1 / B5 / C5)
1. **Single Scenario Contract**: Every loaded task (built-in or synced) compiles into the exact same `GoldScenario` interface. Zero parallel `catalog` vs `realistic` code paths.
2. **Selectable & Explicit**: Invalid `--datasets` or `--categories` IDs fail loudly at startup with the list of valid IDs (B5). Synced-missing datasets report `available: false` in `GET /v1/datasets` rather than silently pretending to run.
3. **Strict Pacing Honesty**: All agent-authored reasoning, prose, code, patches, and analysis stream through `MonotonicTokenPacer` at configured `tokPerSec` (`±5%`). Only base64/large upstream fixture unpacking steps may opt out via explicit `paceArgs: false`.
4. **C5 Anti-Fake Gate**: Every synced dataset in `data/catalog/manifest.json` MUST include a recorded C5 negative-control falsification check proving a corrupted solution/formula/answer fails verification.
5. **Air-Gap Safety**: All compiled traces execute 100% offline inside `--unshare-net --cap-drop ALL` sandboxes (zero outbound internet fetches during execution).

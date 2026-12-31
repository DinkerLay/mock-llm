# Task Board: `20261231-native-dsh-trace-replayer` (L3)

## 1. 级别与已定决策
- **变更级别**：**L3**（跨仓核心模型重构：`DinkerLay/mock-llm` 核心模型从静态编译替换为原生 DSH 有状态回放器 + `DinkerLay/dsh-server` 请求头透传与 1M/32k 窗口对接）。
- **已定决策（2026-12-31，用户拍板）**：
  1. **底层引擎**：轻改造重构独立仓库 `DinkerLay/mock-llm` v2（保留已验证的 4 协议 SSE、单调时钟 200 tok/s 限速、可配 reasoning 与 cassette 录制能力；物理删除 `trace-compiler.ts` 等全部旧静态剧本合成骨架）。
  2. **原生 DSH 轨迹池（实测纠偏后）**：
     - 剔除不匹配数据源：`MLL-Lab/efe-trajectories`（具身机器人）、`Xubqpanda/HarnessGrad`（学术自改实验）、`MemMate/osworld2.1`（Ubuntu 桌面 GUI）。
     - **A. 默认开源基础池（MIT，539 条 / ~179 题）**：`Roller-WildClawBench`（223 清洗后）+ `openguardrails TB2.1`（224）+ `WideSearch Swarm`（92 会话）。
     - **B. 全量可选扩展池（合计 12,919 条 / ~2,245 去重题）**：A + `MemMate` 8 个非 GUI 原生 DSH 基准（11,079）+ `finding-the-right-fit`（1,301）。
  3. **抽样与多轮策略**：按 7 大场景可配权重（默认 `coding-terminal 30% / workplace-office 25% / writing-content 15% / tool-orchestration 12% / finance-docs 10% / search-swarm 5% / social-safety 3%`）抽样；通过 Session 多轮串联（Chaining）补齐真实用户多轮追问比例。
- **实机验收节点**：Block 4 终验在 GCP 双机集群（VM-1 `dsh-server-vm` + VM-2 `dsh-sandbox-vm`）执行 C5 自证伪真机 E2E 验收后恢复干净生产环境。

## 2. 等用户拍板
- 无阻塞待决项（核心选型、语料口径与抽样策略均已拍板）。

## 3. 进行中
- 无（全部 Block 0–4 已交付、独立 L3 对抗终审 3 轮 PASS、GCP 双机热发布与 C5 自证伪真机验收通过，任务结单）。

## 4. 遗留与已知问题
- 无遗留 P0 / P1 / P2（3 轮对抗复查累计 19 项问题：4 P0 + 10 P1 + 5 P2 已 100% 闭环并转为 C5 永久回归用例）。
- 说明：`scripts/sync_dsh_traces.py` 使用 `tempfile.mkstemp` 生成的 `.jsonl.gz` / `manifest.json` 权限为 `0600`，向 Docker 只读挂载卷部署时需确保目录 `0755` / 文件 `0644`（本次 VM-2 部署已处理并验证）。

## 5. 完成
- **Block 0（Task 包 & C1 改前必败）**：`DinkerLay/mock-llm` [`5ef7884`] — 在基线 `547eaa7` 上证明 `tests/native-replayer.test.ts` 4/4 必败（日志归档于 `history/evidence/pre-fail-baseline.log`）；`DinkerLay/dsh-server` 在基线 `ed118b5` 上证明 `tests/mock-llm-headers.test.ts` 3/4 必败。
- **Block 1A（A4 物理先破 `break:`）**：`DinkerLay/mock-llm` [`0a508e5`] — 物理删除旧静态合成模型 `src/trace-compiler.ts`、`src/datasets/builtin-starter.ts`、`src/datasets/registry.ts`、`scripts/sync_datasets.py`（-5,081 行）及全部旧合成目录。
- **Block 1B（`build:` 原生 DSH v2 回放器 + 9 语料同步）**：`DinkerLay/mock-llm` [`2b77e94`] — 实现 O(1) 有状态 `SessionCursorStore`、4 协议 SSE 200 tok/s 限速、7 场景加权抽样、`job_output` 状态机、工具过滤与工作区路径卫生、以及 `scripts/sync_dsh_traces.py`；同步 9 个 HF 原生 DSH 数据集共 **1,213 条**真实轨迹（45 MB，覆盖 7 大场景，`short: 137 / medium: 457 / long: 619`）。
- **Block 2（`dsh-server` 跨仓对接）**：`DinkerLay/dsh-server` [`d4d19b3`] — 挂载官方 `'llm-pi-ai/request-headers'` 瀑布流（仅在 `DSH_MOCK_LLM_URL` 激活且 `provider === 'openai-compatible'` 时透传 `x-session-id` / `x-dsh-purpose`），升级默认窗口至 `1,000,000 / 32,768` 并更新 `deploy/docker-compose.{sandbox-vm,bench}.yml`。
- **Block 3（独立强模型 L3 对抗评审 × 3 轮闭环 + C5 回归转正）**：
  - Round 1（`history/findings/round-1.md`）：发现 4 P0 / 7 P1 / 5 P2 → 修复提交 `DinkerLay/mock-llm` [`4db5618`]、`DinkerLay/dsh-server` [`ded9eaf`]（`dsh-server` 当轮 0 P0 / 0 P1 / 0 P2 PASS；全仓 5 测试集 35/35 PASS）。
  - Round 2（`history/findings/round-2.md`）：16/16 闭环，增量深探发现 3 项边缘 P1（`[status: state, detail]`、`)`/截断 job 通知、`traceHasCompatibleTools` O(`toolNames`) 性能）→ 修复提交 `DinkerLay/mock-llm` [`53a3b5c`]（25/25 PASS；1,200 次未匹配工具集判定耗时降至 < 8 ms，E2E 实测提速 52.6×）。
  - Round 3（`history/findings/round-3.md`，归档提交 [`5bb1586`]）：**OVERALL VERDICT: PASS（0 P0 / 0 P1 / 0 P2）**；全部 19/19 问题与 10 份独立 PoC 全绿。
- **Block 4（GCP 双机发布 & C5 自证伪真机验收）**：
  - VM-1（`dsh-server-vm`，`34.94.211.6`）：升级至 `dsh-server` `ded9eaf` 并滚动重建 `worker-1/2`、`control-plane`、`gateway`（保留生产 `deploy/Caddyfile` 与 `UV_THREADPOOL_SIZE=16`，生产态 `DSH_MOCK_LLM_URL` 未开启）；验证 `users=12`、`deepseek_keys=2` 完好，`https://dsh.dongdesign.uk/health` HTTP 200、`/ops` HTTP 302。
  - VM-2（`dsh-sandbox-vm`，`10.168.0.10`，验证保持 `NONE_AIRGAPPED`）：通过 VPC 内网传输 `dinkerlay/mock-llm:latest`（`2.0.0`）镜像与 45 MB 1,213 条原生 DSH 轨迹库并热重建 `mock-llm`（3 个沙盒容器零中断）；`https://dsh.dongdesign.uk/mock-llm/health` 返回 `architecture: "native-dsh-trace-replayer-v2"`, `loadedTracesTotal: 1213`。
  - **C5 真机自证伪探针**：负例对照 `[TRACE|definitely:nonexistent:trace|neg1]` 精准返回 HTTP 404 `trace_not_found`；正例全链路验证 200 tok/s SSE（600 ms / 33 tok）、`timeline-report` / `title` 零污染旁路、`started background job` → `[status: running, user steered]` + `<system-reminder>` → `[status: completed, exit code: 0]` 完整状态机恢复、以及 4 协议（OpenAI Chat / Anthropic Messages / OpenAI Responses / Gemini）线上全部 200 OK。

## 6. 执行规则与安全红线
- **规范**：严格遵循 `dev-rules-v2.md` L3 全流程（A2 不变量、A4 先破后立、A5 契约先行、B1/B7 单一真相零翻译墙、C1 改前必败、C5 反例转正与实机自证伪、D7 七项干净上下文终审、E1–E6 读写隔离独立强模型 Review）。
- **核心不变量**：见 [plan.md](./plan.md#4-核心不变量a2--全部须有-c1-改前必败用例覆盖)（INV-1..INV-8）。
- **生产红线**：
  - VM-2（`dsh-sandbox-vm`）严格保持 `NONE_AIRGAPPED`（无公网 IP，镜像/语料仅经 VM-1 VPC 内网同步）。
  - VM-1 生产数据库（12 用户 + 2 个 DeepSeek 密钥）与 `deploy/Caddyfile` 零破坏，压测/验收完毕后恢复干净生产态。
  - 绝不打印或外泄 `/opt/antigravity/tokens` 任何凭证。

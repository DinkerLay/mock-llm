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
- **Block 0**：创建 L3 Task 包（完成）→ 编写 `tests/native-replayer.test.ts` 改前必败用例并在基线 `547eaa7` 上证明失败。

## 4. 遗留与已知问题
- 基线 `547eaa7` 仍包含旧 `src/trace-compiler.ts`、`src/datasets/builtin-starter.ts`、`src/datasets/registry.ts` 与 `scripts/sync_datasets.py` 静态合成模型（将在 Block 1 `break` 提交物理拆除）。

## 5. 完成
- 待 Block 0–4 逐块验证并附 commit 号与独立复查证据后写入。

## 6. 执行规则与安全红线
- **规范**：严格遵循 `dev-rules-v2.md` L3 全流程（A2 不变量、A4 先破后立、A5 契约先行、B1/B7 单一真相零翻译墙、C1 改前必败、C5 反例转正与实机自证伪、D7 七项干净上下文终审、E1–E6 读写隔离独立强模型 Review）。
- **核心不变量**：见 [plan.md](./plan.md#4-核心不变量a2--全部须有-c1-改前必败用例覆盖)（INV-1..INV-8）。
- **生产红线**：
  - VM-2（`dsh-sandbox-vm`）严格保持 `NONE_AIRGAPPED`（无公网 IP，镜像/语料仅经 VM-1 VPC 内网同步）。
  - VM-1 生产数据库（12 用户 + 2 个 DeepSeek 密钥）与 `deploy/Caddyfile` 零破坏，压测/验收完毕后恢复干净生产态。
  - 绝不打印或外泄 `/opt/antigravity/tokens` 任何凭证。

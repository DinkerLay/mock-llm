# Plan: Native DSH Trace Stateful Turn-Cursor Replayer (`@dinkerlay/mock-llm` v2)

## 1. 第一性原理与核心架构
- **本质定义**：`@dinkerlay/mock-llm` v2 是一个**高并发、O(1) 有状态 Turn-Cursor SSE 轨迹回放器**，不是静态题面剧本编译器。它直接消费开源原生 DSH 真实运行轨迹（含真实 reasoning、多轮工具调用、并行 tool calls、`job_output`、`subagent` / `swarm` 等），在 4 种标准 LLM 线协议（`openai-chat`、`anthropic-messages`、`openai-responses`、`gemini`）上按严格单调时钟（默认 `200 tok/s` + TTFT 抖动）回放。
- **唯一真相模型（B1）**：全链路仅存在一套规范轨迹结构 `NativeTrace -> TraceStep -> TraceToolCall`（定义于 `src/types.ts`）与一套有状态会话游标机 `SessionCursorStore`（定义于 `src/session-store.ts`）。所有 5 大原生 DSH 开源数据源在同步入库阶段一次性归一化为 `NativeTrace`（`.jsonl.gz`），运行时零翻译墙（B7）。

## 2. 必删旧结构清单（A4 / D7 ⓪ 硬门禁）
`break` 提交必须物理清除以下旧合成编译器骨架，未清零不得推进 `build` 或标完成：
1. `src/trace-compiler.ts`（整体删除：静态题面编译假脚本的核心错误抽象）
2. `src/datasets/builtin-starter.ts`（整体删除：旧 `GoldScenario`/`GoldTurn`/`GoldStep` 合成 starter 包）
3. `src/datasets/registry.ts`（整体删除：旧 19 个静态题面数据集注册表与 `compileSyncedRecord` 调用链，替换为 `src/traces/registry.ts` + `src/traces/catalog.ts`）
4. `scripts/sync_datasets.py`（整体删除：旧静态题面编译下载脚本，替换为 `scripts/sync_dsh_traces.py` 原生 DSH 轨迹同步器）
5. `src/types.ts` 中的旧类型：`GoldScenario`、`GoldTurn`、`GoldStep`、`SyncedTaskRecord`、`TurnVerificationResult`、`DomainId`、旧 8 类静态 `CategoryId`、旧 19 个静态 `DatasetId`
6. `data/catalog/*` 与 `data/cache/*` 中的旧非 DSH 合成数据文件（同步清理，不留假数据残留）

## 3. 锁定公开契约（A5）

### 3.1 规范轨迹模型 (`src/types.ts`)
- **`ScenarioCategoryId`（7 大实测原生场景，固定清单）**：
  `'coding-terminal' | 'workplace-office' | 'writing-content' | 'tool-orchestration' | 'finance-docs' | 'search-swarm' | 'social-safety'`
- **`DepthTier`**: `'short'` (1–5 steps) | `'medium'` (6–30 steps) | `'long'` (31+ steps)
- **`TraceDatasetId`（可选原生 DSH 数据源，全部基于 Hugging Face 实测验证）**：
  - MIT 默认基础池（539 条）：`'builtin-starter'` | `'wildclaw-dsh'` (223) | `'tb21-dsh'` (224) | `'widesearch-swarm-dsh'` (92)
  - 可选扩展压测池（12,380 条）：`'finding-the-right-fit-dsh'` (1,301) | `'memmate-writing'` (6,000) | `'memmate-workplace'` (2,327: workbuddy+jobbench) | `'memmate-coding'` (1,565: deepswe+ale1.1+tb4) | `'memmate-tools'` (647: toolathon) | `'memmate-finance'` (540: officeqa-pro-v2)
- **`ProfileId`**: `'starter' | 'mit' | 'balanced' | 'coding' | 'non-coding' | 'full'`
- **默认流量画像权重（Traffic Mix，解决 `writingbench` 46.7% 原始偏斜）**：
  - `'coding-terminal': 0.30`
  - `'workplace-office': 0.25`
  - `'writing-content': 0.15`
  - `'tool-orchestration': 0.12`
  - `'finance-docs': 0.10`
  - `'search-swarm': 0.05`
  - `'social-safety': 0.03`
- **`NativeTrace` / `TraceStep` / `TraceToolCall`**：单一步骤保留真实 `reasoning`、`content`、0..N 个并行 `toolCalls`、`finishReason` 与可选 `usage`。

### 3.2 HTTP & 跨仓接口契约
- `mock-llm` HTTP 端点：
  - 推理 4 协议完全保持兼容：`/v1/chat/completions`、`/v1/messages`（+ `/count_tokens`）、`/v1/responses`、`/v1beta/models/:model:(stream)generateContent`（+ `:countTokens`）。
  - 会话标识头：`x-session-id`（别名 `x-dsh-session-id`）；辅助调用头：`x-dsh-purpose`（如 `title` / `compaction` / `auxiliary`）。
  - 发现与采样：`/health`、`/metrics`、`/v1/models`、`/v1/datasets`、`/v1/traces`（兼容别名 `/v1/scenarios`）、`POST /v1/traces/sample`（兼容别名 `/v1/scenarios/sample`，支持 `chainTurns` 多轮串联计划）。
- `dsh-server` 跨仓接入：
  - `packages/server-plugin/src/llm-byok-bridge.ts`：在 `DSH_MOCK_LLM_URL` 激活且 `request.provider === 'openai-compatible'` 时，监听官方 `'llm-pi-ai/request-headers'` waterfall，透传 `x-session-id` 与 `x-dsh-purpose`（绝不向真实 DeepSeek/OpenAI/Anthropic/Gemini 请求泄露）。
  - `apps/worker/src/user-host-manager.ts`：Mock LLM 模型配置提升至 `contextWindow: 1_000_000`、`maxTokens: 32_768`（支持环境变量覆盖）。

## 4. 核心不变量（A2 — 全部须有 C1 改前必败用例覆盖）
- **INV-1（O(1) 有状态游标与严格会话隔离）**：不同 `x-session-id` 的并发请求严格隔离在各自游标状态中，单步递进、永不串台；同一 `x-session-id` 在多轮调用间按真实 `TraceStep` 顺序推进直至 `finishReason: 'stop'`。
- **INV-2（Auxiliary / Compaction 零污染）**：携带 `x-dsh-purpose` 非主推理标识（`title` / `compaction` / `auxiliary`）或匹配 DSH 自动标题/压缩提示词的请求，必须快速返回且**绝对不推进**同一 `x-session-id` 的主回放游标。
- **INV-3（上下文压缩免疫）**：当 DSH 触发长上下文压缩导致 `messages.length` 突然变短时，带有 `x-session-id` 的有状态游标依然准确继续下一步，绝不倒退重播第 0 步。
- **INV-4（DSH 原生后台 Job 状态机）**：当最新 `tool` 结果包含 `[still running after ...; moved to background job <jobId>]` 且请求声明了 `job_output` 工具时，游标暂停不前移，自动发出 `job_output({ job_id, wait: true, timeout_ms: 120000 })`；达到单步最大轮询上限（默认 8 次）后强制放行防死循环。
- **INV-5（工具 Schema 边界安全与路径归一化）**：绝不向客户端发射未在 `canonical.tools` 中声明的幽灵工具名（存在明确语义别名如 `str_replace_editor -> edit` 时精准映射，否则跳过非声明工具调用或推进至下一有效步）；对文件工具路径中的原始评测容器绝对前缀（`/app/...`、`/workspace/...`）自动归一化为工作区相对路径，避免被 `StrictUserSandboxedFileSystem` 误拒。
- **INV-6（真实多轮会话串联）**：当同一 `x-session-id` 完成上一条轨迹后收到**新的用户消息**（非 tool 回传），自动串联绑定下一条轨迹并重置步游标，实现单 Session 内多轮真实追问压力模拟。
- **INV-7（流量画像加权抽样与有界内存）**：默认按 7 类场景权重（而非原始条数）抽样，避免 `writingbench` 垄断流量；`SessionCursorStore` 严格执行最大会话数（LRU 淘汰）与空闲 TTL 清理，高并发下内存有界不泄漏。
- **INV-8（跨仓安全边界）**：`dsh-server` 仅在 `DSH_MOCK_LLM_URL` 启用且目标 provider 为 `openai-compatible` 时注入 `x-session-id`/`x-dsh-purpose`；任何非 mock provider（含 DeepSeek 生产 Key）零注入、零影响。

## 5. 分块与验收计划
- **Block 0**：建立 L3 Task 包 + 编写 `tests/native-replayer.test.ts` 改前必败用例（验证在基线 `547eaa7` 上失败）。
- **Block 1 (`break` + `build` — `mock-llm`)**：物理清除必删旧结构清单 → 实现 `NativeTrace` 类型、`SessionCursorStore`、`TraceCatalog`、原生 DSH starter 包、`server.ts`/`cli.ts`、以及 `scripts/sync_dsh_traces.py` → 实际拉取同步 MIT 539 条原生 DSH 轨迹（并验证扩展源解析器）→ 全量单测 & 构建全绿。
- **Block 2 (`dsh-server` 跨仓接入)**：`llm-pi-ai/request-headers` 透传 + `1M/32k` 上下文配置 + compose 环境变量同步 + `dsh-server` 单元回归测试全绿。
- **Block 3（独立强模型对抗 Review — E2/E5）**：派全新强模型 `Review` Subagent 在隔离副本上对照 D7 七项清单 + INV-1..INV-8 打反例，直至 0 P0 / 0 P1 PASS。
- **Block 4（GCP 实机部署与 C5 自证伪 E2E 验收）**：推送两仓 → 同步新镜像与真实原生 DSH 语料至 VM-2（保持 VM-2 严格 `NONE_AIRGAPPED`，经 VM-1 内网中转）→ 更新 VM-1 `dsh-server` → 跑通 C5 自证伪真机 E2E 验收 → 恢复干净生产环境（12 用户 + 2 DeepSeek Key 零破坏）。

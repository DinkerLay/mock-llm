# Plan: Stress-Executable Dynamic Engine & 100–200 Turn SSE Transport Hardening (`mock-llm` + `dsh-server`)

> 严格遵循 `dev-rules-v2.md`（总纲：正确性 + 第一性；原则 A1–A5, B1–B7, C1–C5, D1–D8, E1–E6, F1–F4）。

## 1. 第一性原理与定位纠偏
- **本质目标**：本压测体系不是评估大模型学术问答质量，而是验证 **`dsh-server` 集群的工具执行真实负载能力** 与 **单会话跑到 100–200 轮时前后端 Worker 的 SSE / WebSocket 传输稳定性**。
- **单一真相（B1）**：继续复用 `NativeTrace -> TraceStep -> TraceToolCall` + `SessionCursorStore` 单一核心模型，零翻译墙（B7）。保留原有 HF 轨迹兼容（`balanced`/`mit`/`full`），新增零下载动态命名空间可执行引擎 `src/traces/executable-engine.ts` 与一等公民 `profile='stress-exec'`，并让 `profile='executable'` 在干净 clone 下自动无缝使用内置 210 条可执行轨迹。

## 2. 锁定公开契约（A5）

### 2.1 `mock-llm` 侧契约
- **`ProfileId`**：新增 `'stress-exec'`（与 `'starter' | 'executable' | 'mit' | 'balanced' | 'coding' | 'non-coding' | 'full'` 并列）。
- **动态命名空间隔离规则**：
  - 所有 `sandbox-executable` / `stress-exec` 轨迹中的 `work_[a-z0-9_]+`、`/tmp/dsh_[a-zA-Z0-9_.-]+`、`/opt/user-env/bin/dsh[a-zA-Z0-9_-]+` 在 `SessionCursorStore` 运行时按 `(sessionKey短哈希, turnIndex)` 确定性重写为 `bench_runs/<sid8>/t<0001>_...`（无前导点，确保 `glob`/`rg`/`pytest`/`git` 100% 可见）、`/tmp/dsh_<sid8>_t<0001>_...`、`/opt/user-env/bin/dsh_<sid8>_t<0001>_...`。
  - 支持连续项目演进模式（`stateful-project`）：通过请求头 `x-mock-stress-mode: stateful-project`、显式 tag `[STRESS|stateful-project|<runId>]` 或配置 `statefulProjectRatio` 触发，在同一 `bench_runs/<sid8>/stateful_repo` 内按确定性锚点 `# __NEXT_MODULE_ANCHOR__` 连续执行 Turn 1..500 模块增量开发 + `pytest` + `git commit`。
- **Rolling GC**：每 `rollingGcIntervalTurns` 轮（默认 10 轮，`0` 关闭）自动附加轻量清理命令，删除早于 `currentTurn - 5` 的 `bench_runs/<sid8>/t<old>_*` 与 `/tmp/dsh_<sid8>_t<old>_*`，保障 200 轮磁盘稳态 `< 50 MB`。
- **SSE 完整性校验锚点**：
  - 当 `sseIntegrityMarker: true`（`stress-exec` 默认开启，或通过 `--sse-integrity-marker` / `MOCK_LLM_SSE_INTEGRITY_MARKER=true` / `x-mock-sse-integrity: 1` 开启）时，每轮最终 `stop` 文本末尾附带：
    `[SSE_OK|t=<turnNumber>|s=<stepCount>|h=<sha256前8位>]`
    其中 `h` 为该锚点之前正文 trim 后 UTF-8 字节的 SHA-256 前 8 位十六进制摘要。
- **采样上限与超时配置**：
  - `POST /v1/traces/sample` 的 `chainTurns` 允许范围 `1..500`；显式传入 `chainTurns > 1` 且未传 `multiTurnRatio` 时严格生成精确 `chainTurns` 轮。
  - `http.Server` 默认 `keepAliveTimeout = 65_000`、`headersTimeout = 66_000`、`requestTimeout = 0`；`maxRequestBytes` 默认 `64 MiB` 可配置。
- **`/health` & `/metrics` 新增遥测**：`sseBackpressureEvents`、`sseBackpressureWaitMs`、`stepRollbacksTotal`、`maxTurnDepthObserved`、`compactionBypassedTotal`、`rollingGcStepsEmitted`、`sseIntegrityMarker`。

### 2.2 `dsh-server` 侧契约
- **`classifySandboxProfile()`**：补全 `Dockerfile.sandbox-heavy` 独有的全部 16 个 Python 包与二进制工具正则，确保绝不误路由至 `light` 沙盒。
- **`DSH_MOCK_LLM_CONTEXT_WINDOW`**：bench 编排默认 **`500000`**（400K–500K 合理区间，支持环境变量按需覆写），既压实 1.5–2 MB 大上下文请求体，又在 100–200 轮合理触发 1–4 次 DSH 自动 Compaction。
- **`benchmarks/cluster-e2e-load.ts`**：`--chain-turns` 放开至 `500`，新增 `--mode=long-horizon`、`--stress-mode=task-per-turn|stateful-project`、`--verify-sse-integrity`、`--ws-reconnect-every=N`、分轮段退化统计（`T1–20 / T21–50 / T51–100 / T101–150 / T151–200`）与逐轮工具成功率断言。

## 3. 核心不变量（A2 — 全部须有 C1 改前必败用例覆盖）
- **`INV-S1`（干净环境开箱即用 + 全工具覆盖）**：干净 clone 无 `.jsonl.gz` 时，`profile='executable'` 与 `'stress-exec'` 零依赖加载 210 条覆盖 7 大场景与 `short`/`medium`/`long` 的真实可执行轨迹，覆盖纯 FS、Light 沙盒、Heavy 沙盒与后台任务。
- **`INV-S2`（动态路径隔离 + 200 轮零碰撞 + Rolling GC + 连续项目演进）**：同租户多并发会话与单会话连续 200 轮零目录/`/tmp`/`git commit`/`edit` 碰撞；Rolling GC 保持磁盘有界；`stateful-project` 连续 1..200 轮每步命令与 diff 100% 准确可执行。
- **`INV-S3`（100–500 轮采样与自然无限续轮）**：`/v1/traces/sample` 接受 `chainTurns=200` 精确产出 200 轮计划；无 Tag 同 `x-session-id` 可连续自然续轮 200+ 轮不丢状态。
- **`INV-S4`（4 协议背压感知 + 长流超时防护 + 断流光标回滚）**：4 协议 SSE 在 `res.write() === false` 时等待 `drain` 并上报统计；`http.Server` 设 `keepAliveTimeout >= 65_000`、`requestTimeout = 0`；遭遇 `rateMidstreamAbort` 或客户端提前断开时回滚 `stepCursor`，重试精准重放被中断步骤。
- **`INV-S5`（SSE 完整性校验锚点 + DSH 注入免疫 + Reasoning 时长估算）**：启用时每轮终帧可由校验函数验证零截断零篡改；新增 DSH 0.4.0 注入前缀不误触发新 Turn；`estimateTraceDuration` 计入 `reasoning` 合成 Token。
- **`INV-S6`（`dsh-server` Light/Heavy 路由与镜像 100% 一致）**：16 个 heavy-only 包与 CLI（`openpyxl`/`docx`/`pptx`/`reportlab`/`fitz`/`pymupdf`/`pypdf`/`pdfplumber`/`pdftoppm`/`pdfinfo`/`pdftotext`/`flask`/`fastapi`/`httpx`/`lxml`）全部路由到 `heavy`，纯标准库/Shell/Git/SQLite 保持路由到 `light`。
- **`INV-S7`（`dsh-server` Worker 流背压 + GW/Worker 长流超时防护）**：`ScopedWebServer.writeFetchResponse` 等待 `drain`；Gateway 与 Worker 显式设 `requestTimeout = 0`。
- **`INV-S8`（400K–500K 压测上下文窗口配置）**：bench compose 默认 `DSH_MOCK_LLM_CONTEXT_WINDOW=500000` 且透传 `MOCK_LLM_PROFILE`。
- **`INV-S9`（100–200 轮长会话压测观测与 SSE 完整性校验）**：`cluster-e2e-load.ts` 支持 `chainTurns <= 500`、`--mode=long-horizon`、无 32 KiB 截断的 `[SSE_OK]` 完整性断言、分轮段退化统计与逐轮工具错误率追踪。

## 4. 分块与验收计划
- **Block 0（Task 包 & C1 改前必败）**：建立两仓 Task 包；编写 `mock-llm/tests/stress-exec.test.ts` 与 `dsh-server/tests/stress-long-horizon.test.ts` 在基线 `83d8f81` / `7972fa8` 上运行并归档 `pre-fail-baseline.log`。
- **Block 1（`mock-llm` 核心实现）**：完成 4 协议背压、HTTP 超时、`executable-engine.ts`、动态路径隔离、Rolling GC、stateful-project、光标回滚、`[SSE_OK]` 信标、`chainTurns <= 500`、`estimateTraceDuration`、CLI 与测试，跑通本地真实命令执行（含 200 轮 + 并发撞击自证伪验证）。
- **Block 2（`dsh-server` 跨仓修复与压测器升级）**：修复 `sandbox-profile.ts`、`scoped-web-server.ts`、GW/Worker `requestTimeout = 0`、bench compose 500K 窗口、`cluster-e2e-load.ts` 长会话观测与单测全绿。
- **Block 3（独立强模型对抗 Review — E2/E5/E6/D7）**：派全新只读对抗评审 Subagent 审查两仓独立副本并打反例，归档 `history/findings/round-1.md`，修复全部 P0/P1 并转为永久回归用例直至 PASS。
- **Block 4（收尾交付）**：更新两仓 `board.md`、推送 `dev` 分支并创建关联 Issue `#1` / `#2` 的 GitHub Pull Request。

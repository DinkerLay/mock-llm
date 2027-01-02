# Task Board: `20270102-stress-exec-long-horizon-sse` (L2/L3)

> 唯一活台账，严格遵循 `dev-rules-v2.md` F3 六段固定结构。

## 1. 级别与已定决策
- **变更级别**：**L2/L3**（跨 `DinkerLay/mock-llm` 与 `DinkerLay/dsh-server` 双仓压测引擎、传输背压、沙盒路由与 100–200 轮长会话 SSE 承载体系重构）。
- **已定决策（2027-01-02，用户拍板）**：
  1. **压测第一性定位**：不追求模型语义真实性，聚焦**普遍且 100% 准确可执行的工具调用** + **100～200 轮长会话前后端 Worker SSE/WS 承载稳定性**。
  2. **上下文压缩窗口**：长会话压测默认窗口设定为 **`400K–500K`**（bench 编排默认 `500_000`，支持环境变量按需覆写），既在压缩前压实大 Prompt 传输，又在 100–200 轮合理触发 1–4 次 Compaction。
  3. **交付与隔离方式**：通过 GitHub Issue（`mock-llm#1`、`dsh-server#2`）+ 独立 `dev` 分支开发与提交 PR（`mock-llm#2`、`dsh-server#3`），绝不直接推送 `main`。
  4. **独立干净上下文对抗审计与最新 `main` 融合**：完成独立干净上下文审计后，将最新 `origin/main`（`9f06c88`）的 `INV-S6` `toolErrorPolicy='aware'` 无损合入 `dev`，确保与游标回滚及路径隔离严格一致。
  5. **原有 HF 数据集**：保留为可选 `balanced`/`mit`/`full` 兼容 Profile，新增零下载 `stress-exec` 作为主力压测 Profile。

## 2. 等用户拍板
- 待用户评审并合入 PR [`DinkerLay/mock-llm#2`](https://github.com/DinkerLay/mock-llm/pull/2) 与 [`DinkerLay/dsh-server#3`](https://github.com/DinkerLay/dsh-server/pull/3)（`dev` -> `main`，均已解决与最新 `main` 的冲突）。

## 3. 进行中
- 无（冲突解决、测试验证与 findings 精简均已完成，可合并 PR）。

## 4. 遗留与已知问题
- **环境说明**：当前远程开发机未安装 `bwrap` 与重型科学计算镜像，C5 本地已实测验证全部宿主机兼容原型（含 `write`/`read`/`edit`/`glob`/`grep`/`bash`/git/sqlite/C++/Python/Node/Rolling GC/200 轮状态机、4 协议流控、Node 22 超时、HTTP 413 keep-alive 恢复及 `toolErrorPolicy='aware'` 重试与回滚一致性）；Docker `bwrap` 全量镜像级冒烟脚本（`scripts/verify_executable_in_bwrap.py`）可在目标宿主机/CI 镜像内一键复验。
- **审计清零状态**：`mock-llm` 连续 5 轮干净上下文审计保持 `0 P0 / 0 P1` 且全量 P2 清零，并与 `origin/main@9f06c88` 完成零回归融合。

## 5. 完成
- **Issue 与 PR 初始化**：创建 [`DinkerLay/mock-llm#1`](https://github.com/DinkerLay/mock-llm/issues/1) / PR [`#2`](https://github.com/DinkerLay/mock-llm/pull/2)（关联 [`DinkerLay/dsh-server#2`](https://github.com/DinkerLay/dsh-server/issues/2) / PR [`#3`](https://github.com/DinkerLay/dsh-server/pull/3)），在 `dev` 分支独立交付。
- **Block 0（C1 改前必败基线）**：归档 `history/evidence/pre-fail-baseline.log`（基线 `83d8f81` 上 5/5 必败）。
- **Block 1（`mock-llm` 核心引擎重构）**：
  - `src/traces/executable-engine.ts`：210 条零下载全类别/三深度内置离线可执行 Traces（14 原型 × 15 变体）、`STATEFUL_PROJECT_TRACE_PREFIX` 统一前缀、`stateful-project` 演进生成器、动态每会话/每轮路径隔离（`contentOnly` 保护源码标识符 `work_*`）、POSIX `/bin/sh` 安全 Rolling GC 与 `[SSE_OK|t=<turn>|s=<steps>|h=<sha8>]` 完整性校验锚点。
  - `src/session-store.ts`：`stress-exec` Profile、`chainTurns` 上限 500、DSH `0.4.0-rc.2` 系统注入用户消息完整免疫、无 `x-session-id` 时 `_t<N>` 多轮会话串联、逐出后 `initialCursor` 精确复位、`stateful-project` 免 GC/免冗余隔离、隔离后 `MAX_TOOL_ARGS_BYTES` 复检、回滚同步扣减 `rollingGcStepsEmitted` / `jobWaitPollsEmitted` / `undeclaredToolsFiltered`。
  - `src/server.ts` & `src/protocols/*`：4 协议异步 `drain` 背压与 `error` 返回 `false`、同步 `res.once('close')` + `catch` 游标回滚、Node 22 超时策略（`timeout = 0` + `headersTimeout = requestTimeout = 60_000` 防 Slowloris + `keepAliveTimeout >= 65_000`）、HTTP `413` `Connection: close` + `socket.end()` 保活恢复、`headersSent` 后错误路径统一 `res.destroy()`、`uniqueTracesSeen` 对 `stateful-project` 归并防内存无限增长。
- **Block 4（合并最新 `origin/main@9f06c88` 冲突解决与一致性融合）**：
  - 完整保留 `INV-S6` `toolErrorPolicy='aware'`、`maxToolInfraRetries`、`detectToolInfraError`、`[MOCK_LLM_TOOL_INFRA_FAILURE]` 与 Prometheus 重试/中止计数器。
  - 扩展 `SessionStepSnapshot` / `rollbackStep` 纳入 `lastDispatchedStepIdx`、`toolInfraRetriesForStep`、`countedToolInfraRetry`、`countedToolInfraAbort`，保证断流回滚与故障重试计数严格一致。
  - 提取公共 `applyIsolationIfNeeded` 覆盖 Case 4A 重试路径，避免 `stress-exec` 重试步骤丢失 `bench_runs/<sid>/tNNNN_*` 隔离；在 `tests/stress-exec.test.ts`（Test 46）补齐融合回归测试。
  - 精简 `history/findings/round-{3..11}-clean-context.md` 为 `history/findings/clean-context-audit-summary.md`。
  - **最终验证**：`pnpm run typecheck && pnpm test` -> **46/46 PASS, 0 fail**（归档 `history/evidence/mock-llm-tests.log`）。

## 6. 执行规则与安全红线
- **规范**：严格遵循 `dev-rules-v2.md` 全流程（A2/A5/B1/C1/C5/D7/E1–E6/F3）。
- **分支红线**：所有改动严格提交在 `dev` 分支并通过 PR 合入，绝不直接推送 `main`。
- **凭证红线**：绝不打印或外泄任何 token/密钥。

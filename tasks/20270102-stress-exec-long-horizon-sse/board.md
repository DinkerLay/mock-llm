# Task Board: `20270102-stress-exec-long-horizon-sse` (L2/L3)

> 唯一活台账，严格遵循 `dev-rules-v2.md` F3 六段固定结构。

## 1. 级别与已定决策
- **变更级别**：**L2/L3**（跨 `DinkerLay/mock-llm` 与 `DinkerLay/dsh-server` 双仓压测引擎、传输背压、沙盒路由与 100–200 轮长会话压测体系重构）。
- **已定决策（2027-01-02，用户拍板）**：
  1. **压测第一性定位**：不追求模型语义真实性，聚焦**普遍且 100% 准确可执行的工具调用** + **100～200 轮长会话前后端 Worker SSE/WS 承载稳定性**。
  2. **上下文压缩窗口**：长会话压测默认窗口设定为 **`400K–500K`**（bench 编排默认 `500_000`，支持环境变量按需覆写），既在压缩前压实大 Prompt 传输，又在 100–200 轮合理触发 1–4 次 Compaction。
  3. **交付与隔离方式**：通过 GitHub Issue（`mock-llm#1`、`dsh-server#2`）+ 独立 `dev` 分支开发与提交 PR（MR），不直接污染 `main` 或其他并行会话工作区。
  4. **原有 HF 数据集**：保留为可选 `balanced`/`mit`/`full` 兼容 Profile，新增零下载 `stress-exec` 作为主力压测 Profile。

## 2. 等用户拍板
- 待用户评审并合入 `dev` -> `main` Pull Request（及回应用户此前暂存的一个问题）。

## 3. 进行中
- 提交 `dev` 分支推送与 GitHub Pull Request 创建。

## 4. 遗留与已知问题
- **环境说明**：当前远程开发机未安装 `bwrap` 与重型科学计算镜像，C5 本地已实测验证全部宿主机兼容原型（含 `write`/`read`/`edit`/`glob`/`grep`/`bash`/git/sqlite/C++/Python/Node/Rolling GC/200 轮状态机与 4 协议流控）；Docker `bwrap` 全量镜像级冒烟脚本已同步增强（`scripts/verify_executable_in_bwrap.py`），可在目标宿主机/CI 镜像内一键复验。
- Round-1 审计发现的全部 6 个 P1 与 5 个 P2、以及 Round-2 附带的 2 个非阻塞 P2 建议（RFC 9112 流式 `connection` 头与 `thought` 过滤）均已修复并回归通过。

## 5. 完成
- **Issue 与分支初始化**：创建跨仓关联 Issue [`DinkerLay/mock-llm#1`](https://github.com/DinkerLay/mock-llm/issues/1) 与 [`DinkerLay/dsh-server#2`](https://github.com/DinkerLay/dsh-server/issues/2)，切出 `dev` 分支（基线 `83d8f81`）并初始化任务包。
- **Block 0（C1 改前必败基线）**：归档 `history/evidence/pre-fail-baseline.log`（未修改基线 `83d8f81` 上 5/5 必败）。
- **Block 1（`mock-llm` 核心引擎重构）**：
  - 新增 `src/traces/executable-engine.ts`：210 条零下载全类别/三深度内置离线可执行 Traces（14 原型 × 15 变体）、增量 `stateful-project` 演进生成器、动态每会话/每轮路径隔离（`work_*` / `./work_*` / `/tmp/dsh_*` / `dsh-cli-*`）、POSIX 兼容 Rolling GC 清理与 `[SSE_OK|t=<turn>|s=<steps>|h=<sha8>]` 完整性校验锚点。
  - 更新 `src/traces/catalog.ts`、`src/session-store.ts`、`src/server.ts`、`src/cli.ts`、`src/protocols/{pacer,openai-chat,anthropic-messages,openai-responses,gemini,types}.ts`：新增 `stress-exec` Profile、`chainTurns` 上限提升至 500、DSH 0.4+ 注入消息免疫、四协议异步 `drain` 背压与断连感知 `sleepOrClose`、同步 `res.once('close')` + `catch` 游标回滚、64 MiB 请求体上限、长流超时加固（`keepAliveTimeout >= 65s`, `requestTimeout = 0`）、`MOCK_LLM_SSE_INTEGRITY_MARKER` 与 `/health.sseIntegrityMarker`。
  - 验证：`pnpm run typecheck && pnpm test` **39/39 PASS**（归档 `history/evidence/mock-llm-tests.log`）。
- **Block 3（E2/E5/D7 独立对抗审计）**：
  - Round-1（`FAIL`: 0 P0 / 6 P1 / 5 P2，归档 `history/findings/round-1.md`）-> 全量修复并补充 C5 反例回归测试。
  - Round-2（**`PASS`: 0 P0 / 0 P1**，归档 `history/findings/round-2.md`）-> 顺带清零 R2-P2-1（移除流式硬编码 `connection: 'keep-alive'`）并重跑全量测试 39/39 PASS。

## 6. 执行规则与安全红线
- **规范**：严格遵循 `dev-rules-v2.md` 全流程（A2 不变量、A5 锁定契约、B1 单一真相、C1 改前必败→改后通过、C5 实测反例转正、D7 干净上下文核验、E1–E6 独立对抗评审、F3 六段活台账）。
- **分支红线**：所有改动严格提交在 `dev` 分支并通过 PR 合入，绝不直接推送 `main`。
- **凭证红线**：绝不打印或外泄任何 token/密钥。

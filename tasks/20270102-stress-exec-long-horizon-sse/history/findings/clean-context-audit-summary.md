# Clean-Context Adversarial Audit Summary (Rounds 3–11 + `origin/main` Fusion)

> 为保持仓库历史整洁，原 `round-3-clean-context.md` 至 `round-11-clean-context.md`（共 9 份逐轮过程草稿）已归并精简为本总结报告；`round-1.md` 与 `round-2.md` 保留作为早期基线记录。

## 1. 审计覆盖与收敛结果

| 范围 | 独立干净上下文审计收敛状态 | 核心修复摘要 |
|---|---|---|
| `DinkerLay/mock-llm` | **Round 7–11 连续 5 轮 `0 P0 / 0 P1`**，全部 P2 清零 | 4 协议 SSE 异步 `drain` 背压与 `error` 感知；`res.once('close')` + `catch` 同步回滚 `stepCursor` 与全部统计计数（含 `rollingGcStepsEmitted` / `jobWaitPollsEmitted` / `undeclaredToolsFiltered`）；Node 22 超时策略（`timeout=0` + `headersTimeout=requestTimeout=60s` + `keepAliveTimeout>=65s`）；HTTP `413` `Connection: close` + `socket.end()` 保活恢复；`headersSent` 后错误路径统一 `res.destroy()`；`uniqueTracesSeen` 对 `stateful-project` 归并防内存无限增长；动态路径隔离与 POSIX `/bin/sh` 安全 Rolling GC；DSH `0.4.0-rc.2` 系统注入消息免疫与 `MAX_TOOL_ARGS_BYTES` 复检。 |
| `DinkerLay/dsh-server`（Gateway / Worker / Control-Plane / Benchmarks） | **Round 9–11 连续 3 轮 `0 P0 / 0 P1`**，全部 P2 清零 | Gateway `proxyHttpOnce` 对 SSE 禁用 120s 上游超时（`proxyReq.setTimeout(0)` + `flushHeaders()`）、上游异常/提前断流统一 `res.destroy()`（避免把截断伪装成正常 EOF）、客户端断连同步销毁上游流、跳过已关闭 `res` 的回退写入；Worker `ScopedWebServer` 补齐 `writeFetchResponse` `drain` 背压、多值 `Set-Cookie`、`res.once('close'/'error')` 取消上游 reader、防预关闭泄漏与错误传播；`DockerScaler` 增加 `DSH_MOCK_LLM_CONTEXT_WINDOW` 漂移检测；压测框架对齐实装 `@deepseek-ai/dsh-*@0.4.0-rc.2` 线协议与 `StateStreamGuard` 跨流防竞争。 |
| `DinkerLay/dsh-server`（`sandbox-profile.ts` 架构收敛） | **与最新 `origin/main` 统一镜像架构对齐** | 原 `dev` 的 700 行严格黑名单/白名单重写基于旧“Light 精简缺包镜像”假设；最新 `origin/main` 已将 `sandbox-light-1` 切换为统一 `dsh-sandbox-heavy:v2` 镜像 + cgroup v2 单 exec 隔离与 3s MLFQ 降权，分类职责转为**单核实测耗时负载均衡**（`<250ms` Light vs `>=300ms` Heavy）。合并冲突时采纳 `origin/main` 校准版分类器，并仅择优保留其高价值安全边界补丁（`BASH_ENV`/`PYTHONSTARTUP`、`find -exec`、Python `-RW`/`-RX`/`-Rmpytest`/版本化 `python3.x`/`--`、`/bin/env` 及重型传递依赖 `mpmath`/`pdfminer`/`pypdfium2`/`flask`/`werkzeug`/`jinja2`/`pydantic`/`pydantic_core`），避免给 5 核 Heavy 池增加额外溢出负载。 |

## 2. 合并最新 `origin/main` 融合要点

- **`DinkerLay/mock-llm`（合入 `origin/main@9f06c88`）**：
  - 完整保留 `origin/main` 的 `INV-S6` `toolErrorPolicy='aware'`（诚实 429/沙盒基础设施故障识别、重试与 `[MOCK_LLM_TOOL_INFRA_FAILURE]` 中止）及对应 Prometheus 指标。
  - 将 `lastDispatchedStepIdx`、`toolInfraRetriesForStep`、`countedToolInfraRetry`、`countedToolInfraAbort` 纳入 `SessionStepSnapshot` 与 `rollbackStep`，确保断流回滚与故障重试计数严格一致。
  - 提取公共 `applyIsolationIfNeeded` 并在 Case 4A 重试路径与 Case 5 正常派发路径中统一调用，修复了合并后重试步骤可能丢失 `bench_runs/<sid>/tNNNN_*` 路径隔离的潜在缺陷，并补充 Test 46 回归验证。
- **`DinkerLay/dsh-server`（合入 `origin/main@f7f4cd9`）**：
  - 完整保留 `origin/main` 的内核 cgroup v2 隔离、VM-2 物理绑核（`0-1` / `2-6` / `7`）、单 Heavy 拓扑、统一 `dsh-sandbox-heavy:v2` 镜像、原生 C proxy 429 Retry-After 退避，以及 `cluster-e2e-load.ts` / `adaptive-timeout.ts` 中的 `[MOCK_LLM_TOOL_INFRA_FAILURE]` -> `sandbox_infra_error` 判定。
  - 在 `deploy/docker-compose.sandbox-vm.yml` 中仅增补 4 行 `MOCK_LLM_*` 环境变量透传，零回退 `main` 拓扑配置。

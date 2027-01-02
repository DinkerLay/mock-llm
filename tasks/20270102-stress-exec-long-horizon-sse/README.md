# Task: `20270102-stress-exec-long-horizon-sse` (L2/L3)

## 范围与目标
面向 `dsh-server` 生产承载力压力测试，对 `@dinkerlay/mock-llm`（及关联 `DinkerLay/dsh-server`）进行工程化加固与重构：
1. **普遍且 100% 准确可真跑的工具执行**：不纠结模型自然语言语义，但所有工具调用（纯 FS、Light 沙盒、Heavy 沙盒、后台 `job_output`、连续项目演进）的命令、代码、路径与 diff 必须 100% 准确，在高并发与 200 轮连跑下零目录冲突、零磁盘爆配额、真能在 `bwrap` 断网沙盒中跑通。
2. **100–200 轮长会话 SSE 传输稳定性与承载力**：补齐 4 协议 SSE TCP 背压、HTTP `keepAliveTimeout`/`requestTimeout` 长流防护、断流光标回滚、端到端 `[SSE_OK|...]` 完整性校验锚点、400K–500K 上下文 Compaction 压测契约，以及 1..500 轮长会话采样与无限续轮。

## 关联 Issue & 分支
- `DinkerLay/mock-llm` Issue: https://github.com/DinkerLay/mock-llm/issues/1 (`dev` -> `main` PR)
- `DinkerLay/dsh-server` Issue: https://github.com/DinkerLay/dsh-server/issues/2 (`dev` -> `main` PR)

## 基线 Commit（开工前冻结）
- `DinkerLay/mock-llm`: `83d8f81961adad074360529f6ca755a1fcf33f1c` (`main`)
- `DinkerLay/dsh-server`: `7972fa82d2d95512c7eaa0f04f49fde7cee5329e` (`main`)

## 入口索引
- [plan.md](./plan.md) — 架构设计、锁定契约（A5）、核心不变量（A2: `INV-S1..INV-S9`）与分块验收标准
- [board.md](./board.md) — 唯一活台账（`dev-rules-v2.md` F3 六段固定结构）
- `history/{findings,evidence,log}/` — C1 改前必败基线日志、C5 实测自证伪证据与 E2 独立对抗复查报告

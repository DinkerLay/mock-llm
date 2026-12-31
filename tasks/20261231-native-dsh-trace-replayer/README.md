# Task: `20261231-native-dsh-trace-replayer` (L3)

## 范围与目标
从第一性原理彻底重构 `@dinkerlay/mock-llm`（v2），废弃旧版静态题面合成剧本模型（`trace-compiler.ts` + `GoldScenario`），建立面向**原生 DeepSeek Harness（DSH）真实轨迹**的高并发、O(1) 有状态 Turn-Cursor SSE 回放器，并在 `DinkerLay/dsh-server` 侧接入官方 `llm-pi-ai/request-headers` 会话透传与 1M/32k Mock 上下文窗口，支撑 500+ 并发真实用户场景双机压测。

## 基线 Commit（开工前冻结）
- `DinkerLay/mock-llm`: `547eaa704398e68a367d02952e9b1b85791e086e` (`main`)
- `DinkerLay/dsh-server`: `ed118b5d790f6918c545ef6724fa738f94001ed8` (`main`, Batch 1 已线上结单)

## 入口索引
- [plan.md](./plan.md) — 架构设计、锁定契约、必删旧结构清单、不变量（INV-1..INV-8）与分块验收标准
- [board.md](./board.md) — 唯一活台账（6 段固定结构：已定决策 / 待拍板 / 进行中 / 遗留 / 完成 / 执行规则）
- `history/{findings,evidence,log}/` — 独立对抗复查报告、实机验收证据与运行日志

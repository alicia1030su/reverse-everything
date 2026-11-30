# v0.0.10 Wave 0 真实基线审计

审计时间：2026-11-30。基线 Commit：`ea0a68f4bf4bbf021a89d018dcebefa350fa7b40`（v0.0.10 Wave 1 合并提交）。

## 仓库与发行状态

- 远程 main 与 Wave 1 合并 Commit 一致；审计开始时没有未合并 PR 或未关闭 Issue。
- v0.0.9 正式 Release：`https://github.com/alicia1030su/reverse-everything/releases/tag/v0.0.9`。
- v0.0.9 annotated Tag object `06064a1fccc1bae5107167e1feffe2cb7d9823f1` 解引用到 `1af4930fa655255bf9a3365cc87702355bab6f06`。
- 正式发行 Run `46305340153` 最终全绿；Draft 创建后立即二次查询 Release ID 曾出现竞态，同一 Run 重跑失败作业后完成上传、公开复验和发布。
- 15 个自定义 Release 资产的 GitHub digest 与公开 `SHA256SUMS.txt` 一致；GitHub 自动生成的 zip/tar.gz 源码归档应单独统计，网页资产口径通常为 17 个。

## Program IR v2 与真实管线

- Wave 1 已实现 Schema v2、保守 P-Code read/write 数据流、`definitions/uses/summary` 查询和函数摘要。
- **P0**：真实 Ghidra adapter 仍只输出 Schema v1，导致 Autopilot 的 v2 查询在实际分析中不可用。已在 `packages/core/src/adapters/ghidra.ts` 接入 `upgradeProgramIrToV2`，并更新真实 adapter 回归。
- **P1**：数据流仍忽略 LOAD/STORE、MULTIEQUAL、PIECE/SUBPIECE、INDIRECT；未知操作与已知操作混合时可能被静默吞掉。
- **P1**：`loopCount` 实际是 SCC 内环边数量，不是自然循环数量；复杂 CFG 会虚高。
- **P1**：类型、内存空间、别名、跨函数参数/返回传播仍缺明确模型。
- Binary Diff 的 unique-name 匹配已增加最小相似度门禁；相似度匹配改为双向最优才接受，歧义对保留为未匹配。

## 盲测与跳过测试

- 真实证据已下载并核验：`artifacts/v009-evidence/blind-alpha/`。
- `model-prompt.txt`、`model-response.json`、`candidate.c` 的 SHA-256 与报告一致；保存的 prompt 未包含源码、隐藏输入、期望输出或隐藏测试细节。
- `sourceExposedToAgent=false`、`independentAnswerSeparated=true` 是脚本自报字段，不是独立接触审计；隔离结论应表述为“保存的请求未泄露答案，执行路径设计隔离”。
- 静态条件跳过声明共 19 项：Windows 平台跳过 15 项，非 Windows 平台跳过 18 项；具体运行口径必须结合 Vitest JSON，不能仅凭声明数推断。
- 盲测重试已记录 attempt/requestId/hash，但失败 attempt 的完整 usage/cost 仍未汇总；`behaviorEquivalent=true` 只代表 80 个固定隐藏测试通过，不代表所有输入等价。

## CI、Windows 与发行稳定性

- **P0**：`release-v009.yml` 在 `ensure-draft` 成功后再次调用未分页 `releases?per_page=100`，既存在竞态，也会在超过 100 个 Release 时丢页。已改为直接解析 `ensure-draft` 输出的 `release_id`。
- **P1**：Desktop 总 CPU 与压力计算漏计 API/Worker sidecar。已按 sidecar 进程累计 CPU 差分纳入总量，并补双采样负载回归。
- **P1**：`secure_fs.py` 复制失败会残留部分目标文件，破坏重试幂等。已在 POSIX/Windows 失败路径清理部分输出，并补哈希错误后重试回归。
- **P1**：Tron 重启会把重连截止时间重置为相对窗口，反复重启可无限延长宽限期。已持久化绝对 `reconnectDeadline`，重启不续期。
- **P1**：CI 固定名称 artifact 在整条 rerun 时可能冲突，Windows 20 分钟预算余量不足。已按 run_id/attempt 命名 CI 工件，并将测试作业上限提高到 35 分钟。
- Windows E2E 曾出现 `resource sampling failed`，游戏重连测试曾超时；这些失败已保留原始日志，需在多轮重复验证中确认根因，不能把单次重跑通过当作缺陷消失。

## 安全与权限

- **P1**：Autopilot `messages`、`artifacts`、SSE `events` 返回绝对路径。已统一调用路径脱敏，并补嵌入消息路径回归。
- 未发现直接跨项目输入引用绕过；Tag=Build=Acceptance 的 Commit 与 annotated Tag 解引用校验总体有效。

## 后续执行顺序

1. 完成假设驱动实验引擎与真实证伪案例。
2. 深化 Program IR 跨函数数据流、类型、内存与循环模型。
3. 独立函数与全程序重建闭环。
4. 扩充独立盲测、长期知识库与多智能体。
5. 历史缺陷多轮重复验证、全量验收与原子发布。

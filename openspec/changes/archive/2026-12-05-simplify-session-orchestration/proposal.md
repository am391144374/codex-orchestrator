# Proposal

## Why

AGY 需要用一条清楚的会话流程约束 Dev 的执行范围、裁决 Review 意见并验收交付。现有 Job、Thread 和受管 Task 各有状态；普通任务承担额外登记步骤，受管任务还需要可靠地区分执行结束、实现待验收和用户目标达成。

## What Changes

- 普通任务使用内联或文件契约。根据风险和用户要求选择独立 Review，修复仅接收 AGY 已接受的项。
- 将受管契约、裁决和验收证据绑定到任务版本及实际审查内容，统一最终完成门禁。
- 校正范围快照、只读 Thread 权限和显式路由参数的幂等语义；保留旧请求查询、审批、互斥和不明状态对账。
- 保护独立 Broker 的活动端点。动态交接、多任务和模型路由按需使用。

## Capabilities

### New Capabilities

- `session-acceptance`：风险分流、只读核验、受管执行、裁决和最终验收。
- `broker-endpoint`：本地 Broker 的端点占用和退出清理。

### Modified Capabilities

当前仓库首次建立 OpenSpec 规格。

## Impact

涉及 `rules/AGENTS.md`、编排 Skill、现有 MCP 会话操作、Job 请求指纹、任务与裁决记录、工作区快照和 Broker 生命周期。复用现有 JSON 存储及锁。以 `docs/convergence-optimization.md` v1.1 和当前未提交实现为依据，用离线测试验收。

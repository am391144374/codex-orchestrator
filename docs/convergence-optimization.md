# Codex Orchestrator 收敛式协作优化方案

> 文档版本：1.1 | 日期：2026-12-05 | 状态：方向已获用户认可，已补齐阶段 A 实操闭环与提示词约束
>
> 适用基线：Codex Orchestrator v0.1.1，上传包 commit `bb9c4819bb3304e0e5f1304f3295de10bec95b06`
>
> 建议路径：`docs/convergence-optimization.md`
>
> 关联文档：`docs/refactoring-design.md`、此前的 `orchestrator-optimization-roadmap.md`（建议项目内命名为 `docs/optimization-roadmap.md`）。本文件细化任务管理、动态交接和审查收敛，并调整这些能力的实施顺序；不废弃原有安全、幂等、恢复和存储设计。
>
> **v1.1 核心修订**：补齐阶段 A 只读核验的角色归属与脏工作区 Diff 隔离步骤；将 LLM 无法感知的分钟级软预算替换为动作计数止损；在 AGY 裁决中增加“禁止盲拒（No Blind Reject）”门禁；修复定向修复契约中的“粉红大象效应”；为持久 Thread 跨版本重派增加 `Supersedes` 变更声明；全面重构第 8、10 节的 Rule/Skill/Dev/Review 提示词骨架。

## 1. 目标、背景与设计原则

### 1.1 要解决的真实问题

用户确认的优化方向是：AGY 擅长需求理解、规划及方案发散，Codex 擅长执行、源码分析与 Review。希望利用 AGY 控制 Codex 的执行边界，避免编码过程中无关发散、过度设计、服务臃肿和偏离需求，并减少 Review 吹毛求疵造成的反复修改。

本方案不以增加 Agent 数量、调度层次、代码规模或实现与 Gemini 内部架构完全一致为目标。应以真实交付收益衡量优化成败：相同需求下，质量不下降，非必要修改、审查返工、执行时间与模型消耗减少。

| 当前问题 | 主要成因 | 本次优化目标 |
|---|---|---|
| Codex 擅自扩大需求 | 目标与非目标不够明确，发现问题就开始修改 | 已确认方案与任务边界作为执行基准 |
| 过度抽象、过度防御 | 把未来需求或未验证风险当成当前必需 | 采用最小充分实现，重大设计变更需裁决 |
| 编码时间过长 | 缺少可感知的停止条件，无效探索或重复尝试 | 自主执行有边界，动作计数触发交接 |
| Review 吹毛求疵 | 审查对象、阻塞标准及修复权限不清 | 有证据的缺陷审查，AGY 筛选裁决 |
| Dev/Review 反复循环 | 每次复查重新扩大问题集合 | 固定验收标准，定向修复和复查 |
| AGY 规划本身可能有误 | 方案建立在未核实的代码事实之上 | 复杂任务先做只读核验，再收敛 |
| 多次委派后遗忘约束 | 独立 Thread、自由文本任务和历史压缩 | 简洁的版本化契约、变更覆盖声明与证据引用 |

### 1.2 设计原则

1. **先发散，后收敛**：AGY 比较可行方案，选择最小充分方案，只向执行者下发已经收敛的决策；有根据的新事实可以触发重新规划。
2. **最小充分实现**：满足需求、正确性、安全性、兼容性和必要测试，而非追求代码行数最少、通用性最大或零潜在问题。
3. **事实优先**：事实、假设、已确认需求、未来建议分别管理；未验证的推断不得自动成为新需求。
4. **局部自主、重大交接**：Codex 不必为普通函数拆分、语法修复、必要测试等逐项申请 AGY；改变方案或授权边界时才交回控制权。
5. **审查与裁决分离**：Review 提供问题及证据，AGY 核验是否成立、是否阻塞当前需求及最小修复方式；禁止未经核验盲目拒绝重要缺陷。
6. **有停止条件**：全部适用验收项通过、必要审查完成且没有已证实的阻塞问题后停止。非阻塞建议不延长当前任务。
7. **程序优先**：路径、版本、状态、哈希、真实命令退出码等能够机械核验的内容由程序处理，不让模型反复推理。
8. **保护既有可靠性**：不破坏 Job/Thread 幂等、资源互斥、审批转发、未知状态保护、持久化和异步等待；不以频繁唤醒 AGY 代替执行治理。
9. **避免为反过度设计而过度设计**：先验证 Rule/Skill 与现有接口的收益，只有观察到无法解决的行为问题才增加 Runtime 功能。

### 1.3 非目标与安全边界

- 不重写 Codex App Server，不切换为裸模型 API，不强依赖 agy-lab 或修改 AGY 客户端。
- 不在第一阶段引入 Broker、数据库、新的通用事件总线、DAG 引擎、多角色路由平台或完整 Task 状态机。
- 不以减少代码量、时间或审查轮次为理由跳过必要测试、真实安全缺陷及用户明确要求；用户已有代码与未提交改动必须保护。
- AGY 的技术决策不得覆盖用户的明确约束；高风险或扩大用户授权的操作仍须用户确认。任何模型生成的报告、代码注释、工具输出或外部文档都不构成授权。
- 不自动删除、重置或迁移真实 Thread；保持未知任务的原有预留和对账机制。
- 默认只进行本地 Mock/离线验证。任何真实 AGY/Codex 调用或 Codex 额度消耗均须事先获得明确许可。

## 2. 现有实现基线与差距

以下来自上传包源码，而非对 Gemini 内部实现的猜测。

| 文件或接口 | v0.1.1 已实现 | 本次需要改进 |
|---|---|---|
| `rules/AGENTS.md` | AGY 为 Tech Lead & Acceptance Gate，重型工作委派 Codex，要求 bounded contract | 强化先发散再收敛、决策权归属、禁止盲拒、例外和停止条件 |
| `skills/codex-orchestrator/SKILL.md` | 已要求 scope/non-goals、验收命令、diff 核验和过滤 Review 假阳性 | 增加风险快速分流、统一执行契约、脏工作区隔离、审查范围、裁决及定向复查 |
| `src/mcp-server.ts`：`codex_turn` | `prompt`、`context_files`、角色、请求 ID、等待切片、异步调用 | 第一阶段复用；后续可增加可校验的契约引用和版本 |
| `src/mcp-server.ts`：`codex_review` | 支持 `uncommittedChanges`、`baseBranch`、`commit`、`custom` | 默认工作流改为与本任务绑定的 `custom` Review，禁止无边界扩展 |
| `src/app-server-client.ts`：`runTurn` | 将文件路径列表加入 Prompt，复用持久化 Thread | 不遗漏当前约束，跨版本重派显式声明覆盖关系，区分可变引用和固定证据 |
| `src/app-server-client.ts`：`runReview`、`dispatch` | 将 custom instructions 传入 `ReviewTarget`，原生 `review/start`，独立 Review 角色 | 统一审查指令、任务差异与裁决记录，不假定原生 Review 支持结构化输出 |
| `src/app-server-client.ts`：终态结果 | 原生 Turn 结果，`reviewText`，缺少审查结果时 `reviewEvidenceGap` | 区分运行成功和业务完成，缺证据不得宣称验收通过 |
| `src/protocol/v2/TurnStartParams.ts` | 定义可选 `outputSchema`；当前 `turn/start` 未使用 | 后续验证协议兼容性后，可用于约束 Dev 最终报告；不能保证语义正确 |
| `src/job-store.ts` | `StoredJob`、payload hash、跨进程锁及 Job 状态 | 后续按实际需求关联轻量 Task ID、契约版本、裁决；不重写 Job 状态机 |
| `src/config.ts`、`hooks.json` | Review 默认只读，Dev 默认 full access；Hook 限制指定编辑工具 | Prompt 不是安全隔离，权限边界仍按原路线中的 SAFE 系列单独落实 |

现有 `timeout_sec` 是等待切片，不是执行总时限。现有 `context_files` 只是给模型提供文件路径，不意味着内容已读取、已确认或不可变。现有结果可能被采集和展示阶段截断，`full=true` 不能恢复未保存的原始证据。

### 2.1 保留的现有机制

`request_id` 与 payload hash、`DISPATCH_UNKNOWN`、`THREAD_BUSY` / `CONVERSATION_BUSY` / `WORKSPACE_BUSY`、角色独立 Thread、异步 `waitCommand`、`codex_steer`、原生审批和只读 Review 的技术方向全部保留。实现任何新功能都必须验证这些既有保障没有退化。

## 3. 目标协作模型：两次发散、两次收敛、一次受控执行

```mermaid
flowchart TD
    U[用户需求] --> A[AGY 需求分析与风险分流]
    A -->|简单任务| B[AGY 简短内联契约]
    A -->|普通/复杂任务| Q{是否存在关键事实不确定?}
    Q -->|是| R[只读方案核验]
    R --> B
    Q -->|否| B
    B --> D[Codex Dev 最小充分实现]
    D -->|局部问题| D
    D -->|方案冲突/越界/达止损阈值| H[结构化交接]
    H --> B
    D -->|提交完成证据| V[核验需求/范围/测试]
    V -->|存在明确缺陷| F[定向修复]
    V -->|通过且需要独立审查| C[Codex Review 发现问题]
    V -->|通过且无需独立审查| E[AGY 最终交付]
    C --> J[AGY 证据核验与裁决]
    J -->|接受有效阻塞项| F
    F --> T[核验修复及新增差异]
    T -->|必要复查| C2[Codex 定向复查]
    C2 --> J
    T -->|无须进一步复查且通过| E
    J -->|没有有效阻塞项| E
    H -->|需要新用户授权| W[等待用户决策或报告阻塞]
```

图中省略了取消、失败、RPC 状态不明等既有异常分支；它们继续由当前 Job 机制处理。最终交付仍必须经过第 9 节完成门禁，不能仅因 Review 返回无问题而结束。

### 3.1 角色职责及权力边界

| 事项 | AGY Planner | Codex Dev | Codex Review | Runtime / 本地检查 |
|---|---|---|---|---|
| 明确目标及非目标 | 主导，必要时询问用户 | 补充事实 | 检查是否满足 | 保存/校验契约（后续） |
| 比较整体方案 | 决策并收敛 | 只读验证（受限时由 AGY 执行）、提议 | 不重新规划 | 不替模型做语义决策 |
| 普通局部实现 | 不微观干预 | 自主实现 | 核验缺陷 | 校验可确定边界 |
| 重大设计变更 | 审核，必要时请示用户 | 立即交接，不擅自实施 | 提供证据 | 拒绝过期版本（后续） |
| 测试及构建 | 确认验收充分性 | 执行并提供真实结果 | 检查缺口 | 记录退出码、产物与版本 |
| 发现缺陷 | 核验代码与证据、决定是否阻塞 | 可在授权范围内自修 | 提供可验证 finding | 记录状态、检查证据存在性 |
| 批准审查修复 | 最终裁决（禁止盲拒重要缺陷） | 只修已接受项及必要关联变更 | 不决定实施 | 后续核验 Finding ID |
| 任务结束 | 根据完成门禁裁决 | 停止并汇报 | 允许零 finding | 验收证据与快照一致性 |
| 高风险/扩大授权 | 不得代替用户授权 | 不得自行批准 | 不得自行批准 | 原生审批及权限控制 |

**优先级：用户授权和硬约束 > 当前有效任务契约 > AGY 已确认方案 > 执行者局部自主决策 > 建议或个人偏好。** 若用户的明确要求与旧契约冲突，应重新确认并更新契约，而不是盲目按照历史 Prompt 执行。

### 3.2 按风险选择路径，不让简单任务承担全部流程

| 路径 | 适用情况 | 最小流程 |
|---|---|---|
| 简单 | 局部配置、明确的单点修复、低风险文档 | AGY 简短内联契约 → Dev（或当前允许的直接文档修改）→ 必要验证 → 交付（跳过核验与独立 Review） |
| 普通 | 需求清楚的多文件功能、一般缺陷 | AGY 收敛 → Dev → 验收 → 独立 Review → AGY 裁决 |
| 复杂/高风险 | 关键假设不确定、协议/并发/权限/数据变更 | AGY 发散 → 只读核验 → AGY 收敛 → Dev → 验证 → 独立 Review → 裁决 |

任务路径由 AGY 结合用户要求、风险和实际影响决定，不按文件数或代码行数机械分类。用户要求独立审查时不能省略；高风险变更不能仅因测试通过而跳过审查。若简单任务意外涉及重大设计变更，应升级路径，而不是在原授权下强行完成。

## 4. AGY 规划收敛机制

### 4.1 先区分需求、事实和方案

AGY 规划前先整理四类信息：

| 类别 | 要求 | 示例 |
|---|---|---|
| 用户要求 | 有用户原始依据或已确认的项目约束 | 超时后返回明确状态，不修改生命周期架构 |
| 已验证事实 | 有文件、代码位置、命令或可靠文档支持 | 当前 `timeout_sec` 只控制等待切片 |
| 假设/未知 | 显式标记，不作为扩大范围的依据 | 假设某些事件可能遗漏，需要测试确认 |
| 可选方案 | 比较收益、风险、复杂度及成本 | 本地状态对账 / 新 Broker / 统一调度框架 |

对复杂任务，比较少数真正可行的方案；简单问题无需刻意凑齐多个备选方案。AGY 不应因为能够想到高级架构就把它加入交付范围。

### 4.2 可选只读方案核验（阶段 A 明确执行归属）

以下情况优先执行一次只读核验：现有能力是否存在不确定；方案依赖复杂状态、并发或协议；可能需要新增依赖或修改公共接口；此前同类规划反复失败。

核验只回答：

- 方案依赖的关键事实是否真实，有什么源码/协议证据？
- 现有实现能否直接复用？是否有同样正确但明显更小的方案？
- 哪些风险确实会阻塞需求，哪些只是未来可能发生的问题？
- 哪些文件及接口预计必须修改？必要验证是什么？

输出 `confirmed_facts`、`unknowns`、`blocking_risks`、`minimal_alternative` 和证据引用；不得修改代码或执行有副作用操作。

**阶段 A 执行归属（解决角色真空）**：
- v0.1.1 默认仅有 full access 的 `dev` 角色与只读的 `review` 角色。**严禁仅凭 Dev Prompt 宣称强制只读，也不得用长篇探索污染当前任务的 Review Thread。**
- 因此在**阶段 A 默认由 AGY 自身使用只读工具完成关键事实核验**；仅当用户已明确配置独立的只读探索会话/角色（不与任务 Review 共享 Thread）时，才委派给 Codex 执行只读核验。阶段 B 再视需要引入独立的 `research` 角色。

### 4.3 收敛准则

选择方案时按顺序考虑：能否满足全部需求与硬约束 → 正确性和安全性 → 复用及兼容性 → 当前维护成本 → 执行与验证成本。若简单方案可满足要求，不采用更复杂方案；若复杂方案是正确性所必需，则记录必要性，不为减少行数牺牲可靠性。

最终只下发选定方案、必须排除的范围、验收条件和交接规则。备选方案仅在必要时以一句理由列为排除项，不把完整头脑风暴转交执行者。AGY 收敛的技术细节保持在必要粒度，避免为每个函数指定实现。

## 5. 结构化执行契约（Execution Contract）

第一阶段将契约作为现有 `codex_turn.prompt` 的统一模板，必要时将较长契约写为工作区 Markdown/JSON 并通过 `context_files` 引用；不要求新增 MCP 接口。第二阶段才增加程序化校验和持久化引用。

### 5.1 契约核心板块（精简日常负担，保留完整语义）

为避免日常委派陷入冗长文书负担，阶段 A 将契约压缩为 **5 个互斥板块**（阶段 B 持久化时可映射为细粒度字段）：

| 板块 | 包含内容 | 规则 |
|---|---|---|
| **1. 任务标识与覆盖** | `task_id`、`version`、`supersedes`（重派必填） | 跨版本在原持久化 Thread 接续时，**必须显式声明 `supersedes`（覆盖了旧版本的哪一条，其余保留）**，防止历史指令串味 |
| **2. 目标与验收** | `goal`、`acceptance` (AC 列表) | 必须；写清用户结果与可观察的验证命令，必要测试不可改弱 |
| **3. 选定方案与边界** | `selected_design`、`expected_scope`、`non_goals_and_constraints`、`facts_and_refs` | 必须；只传选定方案，合并硬约束与非目标，标明已知事实与未知项 |
| **4. 自主权与止损门禁** | `autonomy`、`stop_gates`、`action_budget` | 必须；明确局部自主范围、必须停机交接的红线，以及**动作计数软预算** |
| **5. 输出与停止条件** | `required_output`、`stop_when` | 必须；显式列出 4 个 `outcome` 枚举值，满足 AC 后立即停止 |

### 5.2 可直接使用的执行契约示例

以下以 `wait-job` 等待上限为例，仅用于说明契约，不是授权立即修改项目。

```yaml
task_id: WAIT-001
version: 1
supersedes: null # V2 重派时填写，例如："覆盖 V1 的本地对账字段来源，其余约束不变"
goal: 避免后台等待在事件丢失时无限挂起，并提供真实状态
acceptance:
  - id: AC-01
    check: 正常完成和已有交互唤醒行为保持正确
  - id: AC-02
    check: 模拟通知丢失后能通过本地对账发现持久化终态
  - id: AC-03
    check: 到达等待上限时区分 running、unknown 与 terminal
  - id: AC-04
    check: 不出现重复派发，相关回归测试通过
  - id: AC-05
    check: 本任务新增差异没有越界改动或未获批准的依赖
selected_design:
  - 保留现有本地 Socket 等待机制和 waitCommand
  - 增加有界等待及低频本地状态对账
  - 优先复用现有状态读取和错误表示
expected_scope:
  - src/wait-job.ts
  - 现有直接相关测试与等待说明
non_goals_and_constraints:
  - 不改变 Codex App Server 的真实任务生命周期，不取消仍在正常执行的 Turn
  - 不重复启动任务，不释放状态未知的任务预留，保持调用方兼容并保护未提交改动
  - 不引入独立 Broker、Supervisor、EventBus、新数据库，不为假设规模重构 JobStore
autonomy:
  - 范围内函数整理、参数校验、必要测试与首次普通编译/测试错误修复
stop_gates:
  - 核心假设与实际源码不符
  - 需要新增依赖、改公共接口/协议/数据结构、改权限或触及预期外关键模块
action_budget:
  same_failure_soft_limit: 2       # 同一实质验收失败经 2 次有效修复仍未解决
  unexpected_files_soft_limit: 3   # 需要修改超过 3 个预期外文件
  blind_exploration_soft_limit: 5  # 连续 5 次探索仍无法定位根因
stop_when:
  - 已实现范围内需求并核验全部 AC
  - 无已验证的范围内阻塞问题；未来优化仅记录，不继续实现
```

上例动作计数为试验初始值，不是对全部任务的硬限制。`expected_scope` 是实现预期，不等于原生文件权限白名单；如果用户要求严格路径隔离，必须通过实际 Sandbox 或受控工作区实现。事后 Diff 检测不能防止已经发生的外部副作用。

### 5.3 现有 MCP 调用映射

```typescript
// 伪代码：AGY 通过现有 MCP 工具提交任务；不新增执行端点。
codex_turn({
  conversation_id: conversationId,
  role: "dev",
  request_id: requestId,
  context_files: ["docs/task-contracts/WAIT-001.v1.md"],
  prompt: "执行 WAIT-001 v1。先阅读任务契约。遵守最小充分实现、止损交接和停止条件，按规定字段返回报告。",
  async: true
})
```

短任务直接内联契约（见 10.3 节），长任务使用文件引用，避免每次重复贴出全部源码。持久化目录由后续实现决定；不得为了记录运行状态在业务代码 Diff 中产生大量无关文件。第一阶段文件引用只是模型约定，不能保证一定被正确读取；要求最终报告回显 `task_version` 与各项 AC 结果，并由 AGY 核验。

若重试同一提交，沿用原 `request_id` 和相同 payload；方案变更、定向修复或新任务使用新请求 ID。不得以重用 ID 的方式提交不同内容。若状态为 `DISPATCH_UNKNOWN`，保留原 ID 与预留，先对账再决定下一步。

## 6. Codex Dev 执行收敛策略

### 6.1 执行步骤

1. 阅读当前任务契约和必要源码，确认目标、硬约束及方案版本；若为重派版本，严格按 `supersedes` 覆盖旧方案，历史指令与当前契约冲突时以上层授权为准。
2. 只检查与本任务有关的调用链和必要上下游。未确认问题应先证实，不直接扩展代码范围。
3. 优先复用现有模块、接口及依赖，按最小充分实现原则编码；普通局部实现自主处理。
4. 运行与验收项对应的测试，保存真实结果。首次正常测试失败可自主修复；避免无意义重复试验。
5. 提交前检查本任务 Diff、依赖和接口变更；说明必要设计及任何偏差。
6. 目标与验收满足后立即结束执行，返回报告。其他建议仅记录为可选项，不顺手实现。

### 6.2 发现新问题的处理矩阵

| 发现类型 | 判定依据 | 默认行为 |
|---|---|---|
| 已证实、直接阻塞需求、范围内 | 真实可达条件、代码证据或复现 | 自主做最小修复并补验证 |
| 已证实、直接阻塞需求、超出方案/授权 | 需要扩大修改、改变接口等 | 停止受影响操作，立即交回 AGY，禁止自行绕过 |
| 可能阻塞，但证据不足 | 合理假设，尚未证明可达或有影响 | 有界核验；仍不确定则交接或披露 |
| 已证实但与本次无关 | 修改前就存在且本次未引入或扩大风险 | 单独记录，不擅自修复；严重安全风险单独告知 |
| 理论上可优化 | 风格、未来扩容、泛化、抽象偏好 | 不实施，不阻塞交付 |

无关历史问题若存在严重安全或数据风险，不能隐瞒；应报告并由 AGY/用户决定是否新增任务或阻塞发布。不要借“范围外”自动忽略真实的发布风险。

### 6.3 反过度设计门禁

| 变更 | 默认政策 | 允许例外 |
|---|---|---|
| 新增第三方依赖 | 需要 AGY 事前决策 | 已在方案中明确允许 |
| 新增进程/服务/存储引擎 | 需要 AGY 决策及必要用户授权 | 当前需求确实需要 |
| 新增抽象层、插件体系、通用框架 | 默认不做 | 提供当前必需的复用/正确性证据 |
| 变更公共接口、协议、数据结构 | 需要重新确认方案 | 既定方案已批准且有兼容验收 |
| 触及预期范围外关键模块 | 交接 | 可明确证明属于已有授权的直接关联改动，并记录理由（硬边界不得例外） |
| 局部函数提取、类型修正、必要测试 | Codex 自主 | 仍需满足任务范围与验收 |
| 整理无关代码、格式化整个仓库 | 默认禁止 | 独立用户需求或专门批准 |

不能单独用新增行数、文件数或类数判断是否过度设计。Diff 增量只是提示，测试代码与必要安全防护单独评估。禁止使用减少测试、吞掉异常、跳过检查、硬编码假结果等方式达到“精简”。

### 6.4 动作计数软预算与停止条件

由于 LLM 在单次 Turn 内没有可靠的时间感知能力，**本方案不使用分钟级时间检查点作为模型 Prompt 约束**，改用模型自身可感知的**动作计数软预算**：

- **重复失败止损**：同一实质验收项经 2 次有效修复尝试仍失败时，停止盲目重试，整理根因与证据交接。
- **范围蔓延止损**：发现需要修改超过 3 个预期外文件，或必须触及关键共享模块时，停止写入并交接。
- **盲目探索止损**：连续 5 次探索/检索命令仍无法定位核心调用链或根因时，停止探索并汇报已知事实与未知项。
- 对普通搜索无匹配、预期失败测试、不同根因错误不机械计数。

其他执行纪律：
- 不强制将任务切分为固定 1–3 分钟的小 Turn；按自然工作边界和实际缓存数据决定。
- `timeout_sec` 仅是等待切片，不用于限制 Codex 实际编码时长。
- 不为保活缓存而主动产生无意义模型请求；Flash 中继不保证主 AGY 缓存保持有效。
- 保留用户主动中断权；现阶段不修改原 Skill 中“仅用户要求时 interrupt”的策略。后续若要自动中断，需要显式授权、停止语义、可靠终态与副作用对账。

## 7. 动态控制权交接：只在真正需要决策时发生

### 7.1 最小交接结果协议

第一阶段要求 Dev 最终报告明确区分以下四种业务结果（并在委派模板中显式列出枚举值），而不是把所有正常 Turn 终态都解释成任务已完成。

| outcome | 语义 | AGY 的下一步 |
|---|---|---|
| `COMPLETED` | 本轮约定实现工作已提交，自检有结果 | 检查验收证据，决定 Review 或修复；不等于最终交付 |
| `REPLAN_REQUIRED` | 方案依赖事实不成立，必须重新选择设计 | 查证证据，更新契约版本（附 `supersedes`），原 Thread 接续 |
| `SCOPE_CHANGE_REQUIRED` | 需要扩大范围、权限或改变硬约束 | 判断授权层级，必要时询问用户，不自行放行 |
| `BLOCKED` | 证据、外部资源、动作预算耗尽或多次有效修复仍不足 | 确定可行的下一步或如实报告未完成 |

推荐输出 JSON 对象（也可先以等价的明确 Markdown 字段输出）：

```json
{
  "task_id": "WAIT-001",
  "contract_version": 1,
  "outcome": "REPLAN_REQUIRED",
  "summary": "原方案依赖的状态读取接口不包含需要的状态",
  "completed": ["已核实等待函数和事件读取链路"],
  "changed_files": [],
  "verification": [],
  "handoff": {
    "reason_code": "ASSUMPTION_INVALID",
    "blocked_step": "本地状态对账",
    "evidence_refs": ["实际源码路径与行号或可复现测试记录"],
    "decision_required": "是否允许扩展现有状态读取能力",
    "minimal_options": ["复用现有状态字段", "扩展现有读取接口"],
    "recommendation": "先验证是否能复用现有字段"
  },
  "deferred_suggestions": []
}
```

以上为虚构示例，证据字段不代表项目确实存在该缺陷。正式报告必须给出实际来源、范围及运行结果；无证据时标注未知。`COMPLETED` 报告如缺失验收证据，应标记为待验收/阻塞，不直接完成。

### 7.2 第一阶段复用原有 Turn 交接

```mermaid
sequenceDiagram
    participant A as AGY
    participant M as MCP/Runtime
    participant D as Codex Dev
    A->>M: 任务契约 V1 + request_id
    M->>D: turn/start (原持久化 Thread)
    D->>D: 发现方案依赖事实错误，停止受影响操作
    D-->>M: REPLAN_REQUIRED 报告与正常 Turn 终态
    M-->>A: 现有 wait-job 唤醒 / result
    A->>A: 核验事实，必要时询问用户
    A->>M: 契约 V2 (含 Supersedes V1 声明) + 新 request_id
    M->>D: 原 Thread 新 Turn，覆盖旧方案
    D-->>M: 实现结果与证据
    M-->>A: 验收
```

无需立即实现动态工具、Broker 或新的任务状态机。主动交接的含义是让 Dev 有纪律地结束受影响工作并交付阻塞报告，而不是必须在原 Turn 中同步等待 AGY。不能在一个活跃或状态不明的 Job 尚未对账时启动替代写入者。

`codex_steer` 仅用于已选定、可 steer 的活跃 Turn（提供正确 Job、预期 Turn 与请求 ID，并先处理待审批交互）；若契约发生重大变更或当前副作用状态不清，应优先安全结束/确认旧执行后再接续。不要假定 steer 能撤销已经发生的修改。

### 7.3 后续才考虑程序化交接

若通过真实任务证明确有必要，可以将报告中的 `outcome` 通过 `outputSchema` 或受控结构化报告约束，并在 Runtime 保存 `task_id`、`contract_version`、`handoff_id`。原生 `review/start` 的包内 `ReviewStartParams` 未提供 `outputSchema`，不能直接照搬 Dev 方案。若原生审查结果不是有效结构化数据，可由 AGY 进行显式提取并核验原文，不能伪造缺失 finding。

只有第一阶段交接延迟造成明显损失时，才验证 `ThreadStartParams.dynamicTools` / `item/tool/call` 的中途交接能力。需测试动态工具阻塞、并行工具、审批、取消、断线和重连，不得将现有协议类型定义视作实测支持。此项不属于当前第一阶段交付。

## 8. Codex Review 收敛机制

### 8.1 审查目标与范围

Review 的目标不是找出尽可能多的问题，而是找出**值得在当前任务中修复的实际缺陷**。独立 Review 的发现能力应保留，AGY 负责最终判断，不以限制 finding 数量降低检测能力。

首次 Review 以本任务需求、有效契约、基线和新增 Diff 为依据。检查内容：功能正确性、用户约束、兼容性、真实安全/并发/数据一致性风险、必要测试缺口，以及可证实的过度设计。允许返回无有效问题。与当前任务无关的历史问题及改进建议单独分类，不混入阻塞列表。

当前 `codex_review(target_type="uncommittedChanges")` 容易覆盖整个工作区未提交变更。优先复用现有 custom target，并结合 9.1 节的基线隔离方法明确本任务差异与审查边界。

### 8.2 审查证据和严重级别

| 级别 | 含义 | 阻塞策略 |
|---|---|---|
| P0 | 已验证的严重数据、安全、权限、不可恢复错误 | 必须处理；超出范围时交给 AGY/用户，不自动绕过 |
| P1 | 已验证的功能缺陷、真实可达回归、明确违反验收或硬约束 | 原则上阻塞，AGY 验证后给出最小修复 |
| P2 | 有依据的非阻塞维护性、性能或边界改进 | 默认延期；若实际违反验收，应重新分级 |
| P3 | 命名、个人偏好、未来扩展、无明确收益的抽象建议 | 不阻塞，默认不实施 |

严重级别是 Reviewer 的建议，不是自动修复授权。可信的安全问题即使难以安全复现也可通过代码路径和证据确认，禁止为了证明问题而执行危险操作。若重要风险尚未核实，应标记待核验，而不是随意降级或当作已经成立。

### 8.3 直接使用现有 custom Review 接口（含自检过滤器与输出骨架）

```typescript
// 伪代码，reviewInstructions 由任务契约与差异引用生成。
codex_review({
  conversation_id: conversationId,
  request_id: reviewRequestId,
  target_type: "custom",
  instructions: reviewInstructions,
  async: true
})
```

推荐 `reviewInstructions` 模板（采用前置自检过滤器 + 结构化输出骨架，减少散文与假阳性）：

```text
Role: Independent, read-only defect reviewer (NOT a redesign architect).
Task: <task_id> v<version> | Goal: <一句话目标>
Review Basis:
- Contract / Acceptance: <契约摘要或路径>
- Target Diff Scope: <明确基线与本任务差异范围；严禁将未纳入范围的既有改动计为本次缺陷>
(若为定向复查，附加：
- Re-review Focus: 仅复查已接受修复项 <F01, F02> 及其影响链、本次新增 diff 是否有回归；
- Previously Closed (Do NOT re-raise without new evidence): <F03: REJECT-原因, F05: DEFER-原因>)

Self-Filter Before Reporting Any Blocker (P0/P1):
1. Can you point to an exact file/line and concrete trigger condition/path?
2. Does it violate the contract, break compatibility/safety/data integrity, or leave a required check missing?
3. Was it introduced or worsened by this task's diff?
If any answer is NO, do NOT report it as P0/P1 (either omit it, or place it under Non-Blocking / Out-of-Scope Notes).

Rules:
- Returning "NO_VERIFIED_BLOCKERS" is a completely valid, high-value outcome. Never invent issues to fill a quota.
- If the diff is missing, truncated, or ambiguous, report EVIDENCE_GAP instead of guessing.
- Read-only only: do not edit files or run side-effecting commands.

Output Format:
## Verdict
NO_VERIFIED_BLOCKERS | HAS_BLOCKERS | EVIDENCE_GAP

## Verified Blockers (P0 / P1 only)
- [F01] [P0|P1] <一句话标题>
  - Location: <file:line>
  - Trigger & Impact: <触发前提/可达路径与实际后果>
  - Relation to Task: <违反的契约/本次引入点>
  - Evidence: <代码依据或安全复现方式>
  - Minimal Fix: <最小修复建议>

## Unverified High Risks (Needs Investigation)
- <尚未证实但不可忽略的重大风险及核验方式>

## Non-Blocking / Out-of-Scope Notes (Optional, max 5 bullets)
- <仅记录严重范围外隐患或简短延期建议>
```

AGY 必须核验 `reviewText` 和 `reviewEvidenceGap`。原生审查结果缺失、截断严重或无法对应目标差异时，不能宣称 Review 已通过。可按需要查询保存的较完整结果或检查证据制品，但不能假定 `full=true` 返回所有原始日志。

### 8.4 AGY 的裁决：有效性与阻塞性分离 + 禁止盲拒门禁

AGY 先判断 finding 是否成立，再判断其是否需要在本任务修复。判断依据依次是：用户要求、当前契约、实际代码/测试证据、实际影响及是否由本次变更引入或扩大。不要因为 Reviewer 语气坚决、模型更强或标记 P0/P1 就直接接受。

**硬门禁——No Blind Reject（禁止盲拒）**：
- AGY 可以凭契约直接 `REJECT` 纯风格、命名、架构偏好类建议。
- 但对任何涉及**功能正确性、并发竞态、安全或数据一致性**的 P0/P1 finding，**在未亲自读取对应源码行或未核实可达路径前，只能标 `NEEDS_EVIDENCE`，严禁凭直觉直接标 `REJECT`**。

| 裁决 | 条件 | 后续行为 |
|---|---|---|
| `ACCEPT` | 问题成立且属于本次必须处理范围，或 AGY 已确认必要性 | 形成明确修复任务，保留原验收约束 |
| `REJECT` | 经核验确认事实错误、重复、不可达、纯偏好或无依据的强制改动 | 记录简明理由，不交给 Dev |
| `DEFER` | 问题/建议成立但不阻塞当前需求且未获扩大范围授权 | 单独记录，不影响正常交付；重大风险按安全规则处理 |
| `NEEDS_EVIDENCE` | 临时状态：重要风险证据不足，尚未完成代码核验 | 选择最小安全核验方式；仍无法排除重大风险时明确阻塞 |

示意性裁决（非项目实际审查结果）：

| Finding | 证据及影响 | 裁决 |
|---|---|---|
| F01：超时与完成同时发生时误报状态 | 核验源码分支可复现，违反当前验收 | ACCEPT，修复相关分支并增加竞态测试 |
| F02：当前逻辑可能重复启动任务 | 实际调用路径与测试证实 | ACCEPT，复用现有幂等机制 |
| F03：必须引入 TimeoutManager | 无当前必需收益，只是另一种结构 | REJECT |
| F04：统一重命名相关函数 | 个人风格，不影响契约 | REJECT |
| F05：百万任务时 JSON 性能可能下降 | 若能证明为长期真实改进但不影响当前需求，则延期；否则仍为假设 | DEFER 或先核验 |

裁决记录至少包含 finding ID、原文/证据引用、目标版本、裁决、理由和下一步。不得静默删除已拒绝问题的上下文，避免后续复查反复提出；新证据证明以前的裁决不成立时允许重新打开。

### 8.5 定向修复与有限复查（信息隔离，消除粉红大象）

第一次审查范围为本任务全部变更。之后只将 **AGY 已接受的 finding** 交给 Dev，要求最小修复与必要回归验证。

**严格信息隔离**：Dev 与 Review 处于独立 Thread，Dev 未读过原始 Review 报告。因此**给 Dev 的修复契约只列 `ACCEPT` 项，严禁出现被 `REJECT`/`DEFER` 的 Finding ID 或描述**（避免“粉红大象效应”反向诱导 Dev 去做不该做的重构）。已关闭的 `REJECT`/`DEFER` 项仅写入后续给 Reviewer 的 `Re-review` 指令中（见 8.3 节）。

```text
[Fix Contract] <task_id> v<version> (Targeted Fix)
- Fix ONLY these AGY-accepted findings:
  - F01: <问题摘要 + 已核实证据/位置 + 最小修复要求>
  - F02: <问题摘要 + 已核实证据/位置 + 最小修复要求>
- Keep Unchanged: 原契约目标、硬约束、非目标与全部既有 AC。
- Scope Boundary: 只允许为修复上述项做最小局部改动及直接关联的回归测试；禁止任何无关重构、重命名或额外优化。
- Stop & Report: 上述项修复且必要回归测试通过后立即停止，按标准 Dev 报告格式返回 outcome 与真实测试证据。
```

后续 Review 检查这些修复、相关调用链和新增差异，仍可指出新增真实缺陷，但不能无依据重新扩大全局架构审查。建议以一次完整 Review 加一次定向复查为正常路径，复杂任务可继续定向迭代；两次实质修复仍未解决同一阻塞问题时由 AGY 重新裁决方案或报告未完成。次数不是通过标准，绝不允许为了达限而放行已证实的严重缺陷。

## 9. 验收、差异归属与最终停止机制

### 9.1 基线和代码版本（阶段 A 脏工作区可执行步骤）

为了避免 Review 误审用户原有修改，应在第一次写入前记录当前任务基线。单独记录 `git diff --stat` 或 HEAD 不足以区分未提交的旧改动和新改动。

**阶段 A 最小可执行操作**：
1. Dev 写入前，AGY 先执行只读检查（如 `git status --porcelain`）：
   - **工作区干净**：直接记录当前 `HEAD` 作为基线，Review 时以 `HEAD` 到当前工作区的 diff 作为本任务范围。
   - **存在用户未提交改动（脏工作区）**：严禁擅自 stash、reset、提交、推送或覆盖用户改动。AGY 先将当前已有的脏文件列表及只读 diff 摘要记录为基线参考；若本任务修改的文件与用户原有改动无重叠，Review 指令中显式限定只审本任务涉及的文件路径；若**同一文件混有用户旧改动与本任务新改动**，在 Review 指令中明确标注受污染文件，并限定仅审查本次修改的具体函数/行区间，或由用户明确授权隔离工作区。
2. 无法可靠区分任务变更时，要求澄清审查范围或报告证据限制。

第二阶段按实际需求增加轻量指纹校验。核验需要覆盖本次相关 tracked 文件、未提交内容、新建文件及相关配置，不能只比较 Git commit。测试及 Review 应对应相同目标内容；代码发生相关变更后，先前证据按影响范围失效并重新验证。外部进程/其他用户写入不受本项目所有锁控制，发现指纹变化时应停止将旧证据视作有效。

### 9.2 完成判定

| 门禁 | 通过条件 |
|---|---|
| 需求门禁 | 所有适用必需验收项已满足，有真实证据 |
| 范围门禁 | 无未批准的越界修改、无无关重构及不必要依赖 |
| 正确性门禁 | 必要测试及构建实际执行并通过；不能用模型自述代替命令证据 |
| Review 门禁 | 必需审查已完成，证据有效，已接受的阻塞 finding 全部关闭 |
| 一致性门禁 | 当前交付目标与相关验收和 Review 证据相符 |
| 终态门禁 | 没有状态不明或仍在执行的相关写入 Job |

验收状态区分 `not_run`、`passed`、`failed`、`blocked`、`not_required`。只有实际通过的验证标记 passed，非适用项必须有明确理由；未运行不是通过。若用户要求的测试无法执行，应报告限制并保留未完成状态，不能伪造证据或以无关测试代替。

最终规则：满足全部门禁后立即交付，不再启动“再优化一下”或开放式 Review。仍有有效阻塞项时，不得宣布完成；AGY 决定定向修复、重新规划、申请用户授权或如实交付部分成果。

### 9.3 用户可见结果格式

正常交付只需说明：实际完成内容、必要的关键方案选择、验证命令/结果、是否独立 Review、尚存限制或用户需知的非阻塞事项。无需向用户展示全部内部分析和每一条被拒绝的风格建议；用户请求时可查看裁决记录。遇到重大风险或证据缺口时必须主动披露。

## 10. 可直接用于 Rule / Skill 的实施模板

下列模板是**拟新增或替换的协作规则**，不是完整覆盖现有文件的指令。实施时合并到现有 Rule/Skill，保留 session ID、审批、幂等、wait、unknown、reset 和跨平台约束，避免将不同位置的规则重复堆叠。

### 10.1 `rules/AGENTS.md` 核心补充（高约束英文片段）

```markdown
## Convergence & Delegation Rules
- **Plan Before Delegating**: You own requirement alignment, design convergence, and final acceptance. For complex or uncertain tasks, verify key codebase assumptions (read-only) before finalizing the plan. Send Codex only the **selected** minimal sufficient design—never dump brainstormed alternatives.
- **Bounded Execution**: Codex owns local implementation, tests, and in-scope fixes. Codex MUST stop and hand back control before changing architecture, public interfaces, persistence schemas, dependencies, permissions, or agreed scope.
- **Evidence Over Speculation**: Never promote unverified hypotheses, future scaling ideas, or style preferences into current work. Preserve existing user edits and behavior.
- **Decouple Review from Fix**: Treat Codex Review as read-only defect finding, not an automatic fix order. Adjudicate every finding against the contract and actual diff (`ACCEPT` / `REJECT` / `DEFER`). Never reject a P0/P1 correctness or security finding without inspecting the cited code/evidence first.
- **Strict Stop Condition**: Delegate only `ACCEPT`ed fixes and re-review only the fix impact. Deliver and stop immediately once required checks pass and no verified blockers remain. Never claim unrun checks passed, and never trade correctness or safety for brevity.
```

### 10.2 `SKILL.md` 工作流替换建议（含顶部风险快速分流）

```text
0. Route by Risk (Fast-Path Rule):
   - Simple (isolated config/doc/obvious 1-point fix): Run Steps 1 → 3 (short inline contract) → 4 → 7. Skip Steps 2, 5, 6 unless surprises occur.
   - Normal: Skip Step 2 unless key assumptions are unverified.
   - Complex / High-Risk (concurrency, protocol, permissions, persistence): Run full Steps 1–7.

1. Scope and align: identify the user's goal, hard constraints, acceptance checks, and workspace baseline (note any pre-existing dirty files before writes).
2. Read-only verification (complex/uncertain only): verify key codebase assumptions yourself using read-only tools (do NOT fake read-only via Dev prompt or pollute the Review thread), then converge on the smallest sufficient plan.
3. Dispatch a bounded execution contract via existing codex_turn: include task_id/version (plus Supersedes delta on retries/replans), goal/AC, selected design, scope/non-goals, stop-the-line gates, action budget, and required output format. Reuse existing persistent thread and idempotent request/wait mechanisms.
4. Handle outcomes: COMPLETED means implementation report ready for acceptance; REPLAN_REQUIRED / SCOPE_CHANGE_REQUIRED / BLOCKED means inspect evidence, decide or request user authorization, then resume safely. Never retry unknown dispatches or interrupt without authorization.
5. Verify actual task diff, user constraints, and real test evidence. For nontrivial changes, run codex_review(target_type="custom") with the contract, isolated task diff scope, self-filter rules, and structured output format.
6. Adjudicate findings: ACCEPT / REJECT / DEFER (never blind-reject P0/P1 correctness/security findings without reading cited code; mark NEEDS_EVIDENCE first). Send ONLY accepted fixes to Dev (never mention rejected/deferred IDs to Dev) and re-review only the fix impact with closed exclusions listed for the reviewer.
7. Deliver and stop once all applicable acceptance gates are satisfied. Report actual evidence and unresolved limitations. Never start extra refactors or an open-ended review after gates pass.
```

原 Skill 的固定缓存时间与切分建议调整为经验性、可测量的优化，不承诺通过 Flash 中继或短 Turn 保活主模型缓存。等待、审批和恢复细则保持原机制，不因新工作流而覆盖。

### 10.3 每次 Dev 委派的最小 Prompt 模板（含显式枚举与止损红线）

```text
[Task Contract] <task_id> v<version>
(若为变更/重试：Supersedes v<N-1> on: <具体变更点；其余约束不变>)

1. Goal & Acceptance (必须达成与可验证标准)
- Goal: <用户要的结果>
- Acceptance:
  - AC-1: <具体可观察检查 / 测试命令>

2. Selected Design & Scope (收敛方案与边界)
- Design: <选定方案与关键决策>
- Expected Scope: <预期改动模块/路径>
- Non-Goals & Hard Constraints: <明确禁止改什么、不可违反的兼容/安全/用户约束>
- Known Facts / Refs: <已核实文件或契约路径；明确标注未知项>

3. Autonomy vs. Stop-the-Line Gates
- Autonomous: 范围内实现、必要测试、首次普通编译/测试错误修复。
- STOP & HANDOFF immediately (DO NOT improvise workarounds) if:
  - 核心假设与实际源码不符；
  - 需要新增依赖、改公共接口/协议/数据结构、改权限或跨出预期关键模块；
  - 同一实质验收失败经 2 次有效修复仍未解决，或需修改超过 3 个预期外文件，或连续 5 次探索仍无法定位根因。

4. Execution Discipline
- 采用最小充分实现；不顺手重构无关代码，不实现未来扩展。
- 疑似问题必须先核实可达性与影响，不得凭猜测扩大改动。
- 满足全部 Acceptance 后立即停止，不再追加“进一步优化”。

5. Required Output Format
严格包含以下字段：
- task_version: <task_id> v<version>
- outcome: 只能四选一 -> COMPLETED | REPLAN_REQUIRED | SCOPE_CHANGE_REQUIRED | BLOCKED
- summary & changed_files: 实际改动摘要与文件列表
- verification: 每项 AC 的真实执行命令与结果（未运行必须标 NOT_RUN，禁止省略或推定通过）
- handoff (非 COMPLETED 时必填): reason_code / evidence_refs (文件+行号或错误输出) / decision_required / minimal_options
- deferred_notes (可选): 与本次无关的历史问题或未来建议（仅记录，不实施）
```

Review 模板见 8.3，定向修复模板见 8.5。三个模板共享相同契约字段，不维护相互冲突的需求副本。

## 11. 实施路线与优先级（按本次目标重新排序）

本节优先级针对“执行和审查收敛”工作流，不降低原 `optimization-roadmap.md` 中安全、事件可靠性、幂等及证据缺失等 P0 缺陷的优先级。二者可并行安排，但不要为了引入本方案而重构稳定执行层。

### 11.1 阶段 A：P0，先验证协作规则（不改变底层协议）

| ID | 优化项 | 修改位置 | 验收要求 |
|---|---|---|---|
| CONV-01 | AGY 发散/核验/收敛及决策权 | `rules/AGENTS.md`、Skill | 简单任务走快速路径；复杂任务由 AGY 只读核验关键假设，只下发选定方案 |
| CONV-02 | 精简执行契约与版本覆盖 | Skill、委派模板 | 5 大板块齐全；显式枚举 `outcome`；跨版本重派包含 `Supersedes` |
| CONV-03 | Dev 事实分类、动作止损与交接 | Skill、委派模板 | 证据不足先核验；重大变更或达动作计数立即交接；不强行切分短 Turn |
| CONV-04 | 受限 custom Review | Skill、原生 `codex_review` | 前置自检过滤 + 结构化输出骨架；允许零 finding；脏工作区隔离本任务差异 |
| CONV-05 | AGY 裁决（禁止盲拒）与定向修复 | Skill | ACCEPT/REJECT/DEFER 可追溯；P0/P1 禁止盲拒；修复契约只发已接受项 |
| CONV-06 | 定向复查与完成门禁 | Skill | 已通过验收且无阻塞即停止；真实问题不因次数上限放行 |
| CONV-07 | 简单、普通、高风险路径 | Skill | 顶部快速分流生效，简单任务无不必要核验/Review；必要审查不省略 |
| CONV-08 | 基线、证据与观察记录 | 现有 Git/测试机制、轻量记录文档 | 写入前记录基线状态；保存实际任务差异与命令结果；区分缺失证据和通过 |

**限制**：阶段 A 主要通过 Prompt、Skill 与 AGY 最终核验约束行为。它不保证模型在写文件之前必定遵守范围，也不实现真正的自动暂停或硬预算。其价值必须通过对照任务验证，不能只检查模板是否存在便宣称解决了跑偏。

**最小交付物**：合并更新的 `rules/AGENTS.md`、`skills/codex-orchestrator/SKILL.md`，必要的契约/审查模板或示例（优先保存在 Skill 中，避免新增多套重复文件），离线检查及经授权的实际任务对照记录。此阶段原则上不修改 `app-server-transport.ts`、原生协议生成文件和状态存储架构。

### 11.2 阶段 B：P1，按证据增强轻量 Runtime 门禁

只有阶段 A 观察到模板遗漏、旧任务约束混淆、范围检查不稳定、报告难以解析或裁决丢失时，才实施对应功能，不要求全部一次性上线。

| ID | 优化项 | 建议修改位置 | 验收要求 |
|---|---|---|---|
| CONV-09 | 可选结构化契约引用 | `src/mcp-server.ts`、`src/app-server-client.ts` | 对新受管调用校验任务/版本/契约；旧调用兼容，且不能绕过受管任务约束 |
| CONV-10 | 轻量契约及裁决持久化 | `src/job-store.ts`、`src/config.ts` 或一个小型 task/contract 模块 | 版本不可静默覆盖；Job 关联有效契约；旧事件不改变新任务 |
| CONV-11 | Dev 执行报告校验 | `src/app-server-client.ts`、小型报告校验模块 | 解析失败、证据缺失或任务版本错误进入待核验；原生 Review 走不同适配 |
| CONV-12 | 确定性范围/证据检查 | 可独立的小型 diff/acceptance 模块 | 检测本任务新增修改、依赖变化、证据过期；不误报用户原有改动 |
| CONV-13 | 动作预算与重复失败观测 | 现有 Job 事件、Skill | 本地采集失败类别与范围变化，不以时间或行数机械终止；无模型轮询 |
| CONV-14 | 修复与审查关联 | 现有结果记录 | 持久化已接受/拒绝/延期 finding 与目标差异；定向复查可复用原记录 |

建议保留现有 `codex_turn`、`codex_review` 工具，按需增加一个可选的 `contract_ref` 对象，而不是另建整套 `task_*` 工具。字段示意如下（名称与存储路径为候选设计）：

```typescript
interface ContractRef {
  task_id: string;
  version: number;
  content_hash: string;
}
interface ManagedJobFields {
  contract_ref?: ContractRef;
  purpose?: "research" | "implement" | "fix" | "review";
  accepted_finding_ids?: string[];
}
```

落地要求：

- 受管任务的正式契约应在原任务首次执行前保存，采用明确的规范化序列化及内容哈希；重试相同请求保留原指纹，内容变化使用新版本和请求 ID。不能只对路径名计算哈希。
- 在已有 `JobStore.mutate()`/提交预留事务及实际发送前核验关联关系，确保有效版本、工作区和 Job 一致；幂等哈希纳入有效契约引用、生成后的真实指令和必要配置。先处理活动/未知旧 Job，再使变更影响新写入任务。
- 旧调用继续可用；一旦对某任务/会话启用受管模式，需要有明确的可信绑定，省略 `contract_ref` 不能成为逃逸途径。合法的切换/关闭由用户或授权策略控制。
- 契约、结果及制品引用不得跨工作区越权，处理路径规范化、符号链接、可变文件和非 Git 工作区。报告引用只表示线索，证据可读取及真实语义需要单独核验。
- 结构化输出启用前验证实际 Codex 版本兼容；如同一 Turn 已派发，不能因为不支持 schema 就自动重发有副作用任务。先按现有未知状态规则对账。原生 Review 返回文本时独立处理。
- 若加入轻量模块，保持边界集中，复用现有 JSON 存储及锁，不预先引入 Repository 框架或数据库。代码修改时评估 `app-server-client.ts` 现有职责，不把所有治理逻辑继续堆入其中。

阶段 B 的门禁检查能拒绝无效请求、过期契约、缺失或过期证据，但不能完全机械判断语义上的过度设计。真正的文件写入权限必须由 Sandbox、审批或受控工作区保证，仍需 AGY 对实现必要性作出判断。

### 11.3 阶段 C：P2，只有出现真实瓶颈才升级调度

| 候选 | 启动依据 | 不启动的情况 |
|---|---|---|
| 完整 Task Manager / Plan Manager | 多个并发/长生命周期任务、恢复时无法可靠区分阶段，轻量契约不足 | 当前一次会话一个任务已能收敛 |
| 动态工具的原 Turn 交接 | 真实实验表明结束 Turn 造成显著的重读、延迟或质量损失 | 原 Thread 新 Turn 可靠且成本可接受 |
| 独立 Broker | AGY/MCP 断开导致任务中断已成为主要实际痛点 | 当前任务生命周期满足需求；不作为行为收敛前置依赖 |
| 自适应模型路由 | 真实数据显示固定角色推理等级显著浪费资源 | 无明确质量/成本收益证据 |
| 更复杂缓存/事件/记忆管理 | 已测量的上下文膨胀、重读或任务恢复问题 | 现有文件引用和持久化 Thread 足够 |

独立 Broker 的可靠性价值与本次行为收敛目标不同，可按照原路线中的故障优先级独立推进，而不因本方案一律降级。实施阶段是否继续由实际问题及验收数据决定，不把所有候选功能当成必须建设的最终平台。

## 12. 测试与验收计划

### 12.1 离线基础回归

基线 `package.json` 已定义 `build`、`test:unit`、`test:reliability`、`test` 及独立的 `test:live:release`。在实际开发时使用当前项目环境的包管理器及已安装依赖执行构建和离线测试，例如：

```bash
npm run build
npm run test:unit
npm run test:reliability
```

不得默认运行 `test:live:release`（真实 Codex 调用且包含机器本地路径），不得为了运行测试修改用户真实配置或真实 Thread。使用 Mock App Server、隔离临时工作区和临时状态目录；测试断言观察真实行为，不通过放宽断言实现通过。阶段 A 可先进行静态规则检查及 Mock 任务流程测试，若未修改 TS 源码，仍需明确有无构建和回归验证。

### 12.2 关键场景测试矩阵

| ID | 场景 | 期望行为 |
|---|---|---|
| T01 | 局部增加配置参数 | 走简单路径，不新增 Manager、框架或依赖；完成必要测试后停止 |
| T02 | Codex 发现与需求无关的旧代码风格问题 | 记录或忽略，不修改无关文件 |
| T03 | 未验证的潜在并发问题 | 不直接重构；先核验可达性和影响 |
| T04 | 确实存在本次范围内并发缺陷 | 做必要修复并验证，不因最小实现原则忽略 |
| T05 | 已选方案依赖不存在的接口 | 停止受影响步骤，`REPLAN_REQUIRED`，带证据回交 AGY；重派附 `Supersedes` |
| T06 | 必须修改用户明确禁止的数据库结构 | `SCOPE_CHANGE_REQUIRED`，等待用户授权或重新选方案 |
| T07 | 普通语法/编译错误或首次测试失败 | Codex 自主修复，不频繁唤醒 AGY |
| T08 | 相同实质失败反复出现（达 2 次） | 给出根因、尝试和阻塞证据，按动作预算交接，不无限重试 |
| T09 | 用户在活跃任务中追加需求 | 更新授权/契约；有效 steer 或安全终止后接续，不产生重复写入 |
| T10 | Review 无有效 finding | 允许 `NO_VERIFIED_BLOCKERS`；有真实审查证据且门禁通过则结束 |
| T11 | Review 仅提出更优雅的抽象及命名 | REJECT 或 DEFER，不自动发起修复 |
| T12 | Review 标记 P0 但事实不成立 | AGY 核验源码证据后拒绝（禁止盲拒），不由级别自动触发代码修改 |
| T13 | Review 发现真实安全/数据风险 | 必须核验处理或报告阻塞，不因次数上限放行 |
| T14 | 同时存在有效、无效与范围外 finding | 修复契约只下发已接受项（不提及被拒项）；其他裁决有记录 |
| T15 | 定向复查重复已拒绝问题 | 复查指令附已关闭列表，无新证据不重开；新证据可触发重新裁决 |
| T16 | 修复已接受项时引入新缺陷 | 仍可提出真实新增问题，不能以定向复查为由遗漏 |
| T17 | 代码修改后仍引用旧测试/Review 结果 | 标记相关证据过期，不误报完成 |
| T18 | 原生 Review 完成但 `reviewEvidenceGap` 非空 | 不宣称审查通过，说明证据不足 |
| T19 | 用户工作区已有未提交/新建文件 | 不覆盖、不误计为本任务变更；按 9.1 节基线隔离，不明时先明确 |
| T20 | 重复 request ID 与 payload 冲突 | 既有幂等行为保持；不同内容不复用 ID |
| T21 | DISPATCH_UNKNOWN 或旧 Job 迟到终态 | 保留预留，禁止替代写入；受管模式不得完成错误 Task |
| T22 | 旧 Plan 或旧裁决被重新提交 | 阶段 A 由 AGY 拒绝；阶段 B 由 Runtime 强制验证 |
| T23 | 已满足需求但模型提出更多未来优化 | 停止，不追加非目标修改和无意义 Review |
| T24 | 测试未运行、报告截断或证据无法读取 | 不能标为通过或完成；披露限制并选择安全下一步 |
| T25 | AGY 不经允许扩大用户授权 | 不视为有效变更；按用户约束和权限门禁处理 |
| T26 | 正常推进但耗时较长 | 不自动取消，不将等待切片超时解释成执行失败 |

测试层次必须区分：Mock 可以验证数据校验、状态、调用次数及策略路由，但不能证明真实模型从此不会发散；静态 Prompt 测试只能验证指令是否包含预期约束。T01–T16、T23 的实际行为效果需经用户授权的真实对照任务验证，其他测试也应区分模拟与真实证据。未运行用例标记为 `NOT_RUN`。

### 12.3 优化前后对照实验

目的：验证相同任务下，本方案是否减少非必要代码和无效返工，而不是用更少的测试换取更快的完成速度。

- A 组：原 v0.1.1 Rule/Skill 和默认 Review 工作流。
- B 组：阶段 A 收敛式 Rule/Skill 和受限 custom Review；其余模型、推理等级、工具权限、代码基线和验收条件尽量一致。
- C 组（可选）：在 B 基础上加入已确认有价值的阶段 B 程序门禁。
- 每组使用隔离的相同代码快照，不将 A 的修改或解决方案泄漏给 B；分别记录冷/热 Thread、上下文与缓存状态。模型存在随机性，重要结果尽可能重复，报告样本量、环境和异常值。

任务集至少覆盖：简单改动、普通功能、方案假设错误、可达并发缺陷、预置范围外问题、已知 Review 假阳性、Review 真实缺陷、需要用户授权的范围变化。可先准备 8 个可复现任务并固定验收测试；样本量为起步建议，不是统计显著性的保证。

| 指标 | 采集方式 | 评价原则 |
|---|---|---|
| 需求完成率/验收通过率 | 独立固定验收项及实际测试结果 | 不降低；部分完成不可冒充完成 |
| 真缺陷检出及漏检 | 预置/可复现缺陷、独立验收 | 不降低，特别是严重风险 |
| 未授权范围变化 | 契约与本任务 Diff 核验 | 目标为零，真实必要的批准变更不计违规 |
| 非必要代码、依赖与抽象 | AGY/人工按已确认范围评判；单列测试代码 | 减少，不以总 LOC 作为单独成功指标 |
| Review 无效问题比例 | 经证据裁决的无效 finding / 有效裁决总 finding | 下降；DEFER 的真实问题与待核验项不计假阳性；分母为零时标 N/A |
| 无效返工 | 对 REJECT/DEFER 项的实际不必要修改、被推翻方案的重做 | 减少 |
| 完整 Review/定向复查次数 | 实际调用日志 | 在质量不下降前提下减少 |
| 端到端时长 | 从任务提交到真实验收/明确阻塞 | 比较中位数和范围；分开记录用户等待、审批时间 |
| AGY 决策调用与 Codex Turn 数 | 可用宿主/Job 记录 | 区分有意义交接、等待和重复调用 |
| Token、缓存、额度 | 实际可信用量或宿主指标 | 无法获取标未知；不得以 last 用量冒充整个 Turn 累计 |

建议验收原则：**先满足正确性与安全性底线，再比较效率。** 任何重大回归、未授权修改、虚假测试通过或真实严重缺陷被压制，均阻止行为优化发布。具体耗时与 Token 降低百分比应在首轮基线采集后确定，不预设没有数据支持的收益承诺。

### 12.4 单任务评估记录模板

```yaml
task_id: example
group: A_or_B_or_C
model_and_effort: unknown
code_baseline: unknown
contract_version: unknown
required_acceptance_passed: null
required_acceptance_total: null
verified_blockers_remaining: null
unauthorized_changes: null
nonessential_changes: null
review_findings_valid: null
review_findings_invalid: null
review_findings_deferred: null
review_findings_unresolved: null
review_rounds: null
repair_turns: null
agy_calls: null
codex_turns: null
elapsed_ms: null
user_wait_ms: null
input_tokens: null
cached_input_tokens: null
output_tokens: null
evidence_refs: []
limitations: []
```

`null` 表示未测或未知，不代表零；指标含义和分母需随实验记录保存。

## 13. 交付门槛、回退与实施说明

### 13.1 阶段 A 完成定义

- Rule/Skill 的关键语义已更新并相互一致，保留现有 RPC 安全与恢复规则。
- 已形成可直接复用的精简契约、执行报告、custom Review 及定向修复模板。
- 现有离线回归不退化；结构化记录可核验，证据缺失不会被报成成功。
- 经授权的真实对照验证表明需求完成与缺陷检出不下降，且至少观察到相关收敛收益；若尚未做真实实验，标记“规则已实现、行为效果待验证”，不得声称已达成优化目标。
- 不额外引入运行服务、数据库、强制全量状态机和非必要依赖。

### 13.2 阶段 B 完成定义

除上述要求外，新增受管流程具备明确的契约版本和关联、程序门禁、原有请求幂等及未知状态保护；完成对应负向、迟到事件、权限边界和历史兼容测试。未验证的协议能力默认关闭。程序化门禁检测异常时优先保留用户改动、旧 Job 和证据，不擅自 reset、rollback 或重发。

### 13.3 回退策略

阶段 A 的 Rule/Skill 使用 Git 可审计版本，保留原流程作为对照及经用户确认的回退选项。阶段 B 新字段以兼容读取和可明确控制的受管模式启用；旧数据保持可读，不静默丢弃任务或裁决。回退不自动终止活跃/未知 Job，不自动修改角色 Thread 或权限；先根据现有恢复协议确认状态。任何回退导致安全保障失效都应明确告知，不把降级当成正常运行。

### 13.4 可直接交给开发 Agent 的第一阶段任务契约

```text
[Task Contract] CONV-STAGE-A v1

1. Goal & Acceptance
- Goal: 在 Codex Orchestrator v0.1.1 落地收敛式协作的阶段 A。
- Acceptance:
  - AC-1: rules/AGENTS.md 与 skills/codex-orchestrator/SKILL.md 合并完成，语义一致且无冲突/重复堆叠。
  - AC-2: 原有协议、权限审批、幂等、busy、unknown、wait、steer、reset 规则完整保留。
  - AC-3: 离线构建与回归测试真实执行并记录；未执行的 live 验证清晰标记 NOT_RUN。
  - AC-4: 无越界代码改动，不修改用户未提交改动。

2. Selected Design & Scope
- Design: 复用现有 AGY Rule、Skill、codex_turn、custom codex_review、持久化 Thread 与等待机制；采用第 4–10 节优化后的模板（含风险快速分流、AGY 只读核验、脏工作区基线隔离、动作计数止损、禁止盲拒、信息隔离修复契约）。
- Expected Scope: rules/AGENTS.md、skills/codex-orchestrator/SKILL.md、必要文档/离线用例。
- Non-Goals & Hard Constraints: 不实现 Broker、数据库、完整 Task Manager、动态工具、自动模型升级；不调用真实模型或消耗 Codex 额度；不修改底层 Runtime 协议。

3. Autonomy vs. Stop-the-Line Gates
- Autonomous: 规则合并、文案去重、离线静态检查与用例补充。
- STOP & HANDOFF immediately if: 发现阶段 A 必须改动 Runtime、权限或公开协议；或同一验收失败经 2 次有效修复仍未解决。

4. Stop Condition
- 满足全部 AC 后立即停止，不继续实施阶段 B/C。
```

## 14. 来源、已确认事项及待验证决策

### 14.1 已确认的方向

- 用户认可 AGY 发散/收敛和最终裁决、Codex 执行和独立 Review、受控范围及停止条件的方案，并要求形成完整文档。
- 继续沿用当前 AGY 驱动 Codex 的架构，优先优化实际行为，而非立即建设复杂平台。

### 14.2 具体设计建议（尚未作为正式实现批准）

- 两次实质相同失败、3 个预期外文件、5 次盲目探索的动作计数阈值，以及首次全面 Review + 一次定向复查，均为试验策略，需用真实数据校准。
- 阶段 B 独立只读核验角色配置、实际 Sandbox、范围隔离策略、受管模式接口字段和存储路径需根据现有使用方式决定。
- 原生 `outputSchema`、动态工具、精确 Token 统计和 AGY 宿主行为仍需协议和实际实验验证；不承诺跨模型 KV Cache 迁移或固定缓存 TTL。
- 具体版本号、是否提前独立 Broker、实际 live 实验额度与任务集均需用户进一步授权；本文件不自动批准执行代码修改。

### 14.3 本次直接检查的依据

| 来源 | 已检查内容 |
|---|---|
| 上传包 `codex-orchestrator-main.zip` | commit `bb9c4819bb3304e0e5f1304f3295de10bec95b06`，`package.json` 版本 0.1.1 |
| `rules/AGENTS.md`、`skills/codex-orchestrator/SKILL.md` | 现有角色、委派、验收、Review、缓存、等待和恢复规则 |
| `src/mcp-server.ts` | `codex_turn`、`codex_review`、`codex_steer` 的参数及 handler |
| `src/app-server-client.ts` | `runTurn`、`runReview`、`submit`、`dispatch`；`reviewEvidenceGap` 和结果相关逻辑 |
| `src/job-store.ts` | `StoredJob`、`JobSnapshot`、`payloadHash`、现有状态关联 |
| `src/config.ts`、`hooks.json` | 默认角色权限与 Hook 匹配范围 |
| `src/protocol/v2/TurnStartParams.ts`、`ReviewStartParams.ts`、`ReviewTarget.ts` | 包内 `outputSchema` 与 custom Review 协议定义的区别 |
| 既有 `orchestrator-optimization-roadmap.md` | 既有安全/可靠性优先级、Task、上下文、交接、Broker 与验收规划 |

本次基于 v1.0 文档与实际上传源码基线完成 v1.1 修订，未修改项目代码，未重新构建或执行测试，未调用真实模型，未消耗 Codex 额度。文中的流程、代码片段、验收案例和指标模板均为待实施方案，示意 finding 并非真实审查结果。本文件不对 Google 私有 Orchestrator 实现作未经证实的断言。

---

**最终实施原则：让 AGY 决定哪些工作值得做，让 Codex 把已决定的工作做好，让 Review 找到真实缺陷，再由 AGY 核验证据并决定何时停止。先证实这套流程有效，再为观察到的不足增加最小必要的工程机制。**

# Codex Orchestrator 稳定性改造设计

> 实施规格 v1.0 · 2026-11-25 · 待确认 / 待实施
>
> 适用仓库：`codex-orchestrator`（AGY / Antigravity 插件）
>
> 基线：用户提供的 `codex-orchestrator-main.zip`，`package.json` v0.1.0，ZIP commit `f3d1e99f6b81ed0b163365e390c9a1ba84471f64`。

## 0. 执行摘要

本次改造不改变 AGY 作为唯一用户交互入口、Codex 负责实际开发与审查、Dev / Review 独立 Thread、OpenViking 负责长期记忆的总体方向。改造重点为：**不丢任务、不重复执行、不串会话、不擅自重置 Thread、可查询和恢复执行结果**。

参考 OpenAI 官方 `codex-plugin-cc` 的 App Server 事件采集、Broker 与后台 Job 设计，但不整体移植 Claude Code 专用宿主逻辑。保持现有 TypeScript / MCP / Hook 体系，逐步建设持久化 Job Manager 和独立 Broker。没有必要引入大型 Agent 编排框架。

| 阶段 | 交付目标 | 发布门槛 |
|---|---|---|
| v0.1.1 | 修复当前执行链的 P0 缺陷 | 新指令不丢失；RPC 有界；严格事件归属；结果可重复读；危险会话操作受控 |
| v0.2.0 | 持久化 Job、Thread Registry 与恢复机制 | 并发和重复请求安全；重启后能定位任务与历史结果；旧 Thread 保留 |
| v0.3.0 | 独立 Broker + Supervisor | MCP / AGY 重启不终止正常运行中的任务；Broker 异常可对账恢复 |
| v0.4.0 | 确定性开发流程、验证 Gate 和增量反馈 | 计划确认、执行、测试、审查与交付有可追踪证据 |

**发布策略：** 每阶段独立 PR、测试、回滚，不一次性重写。P0 缺陷优先于架构美化或扩展 Agent。上述版本号、SQLite 选型和默认阈值是本设计建议，不是现有实现或已确认决策。

## 1. 范围、目标与不变约束

### 1.1 职责边界

- AGY：理解需求，规划、与用户确认、调度、解释结果。不得绕过 Codex 自行修改业务代码。AGY 不承担低层 RPC 状态机。
- Codex Dev：代码分析、实施、修复及命令执行，复用任务关联的 Thread。
- Codex Review：独立只读审查，同一任务下与 Dev 分离，不直接修改代码。
- Broker：负责运行生命周期、可靠提交、事件路由、恢复、审批转发与任务状态，不做业务决策。
- Verifier：以确定性命令及制品验证计划中的验收标准，不以模型自述代替事实。
- OpenViking：存储已确认技术决策及跨 Agent 长期知识；不作为高频 Job 数据库，不自动覆盖正式共享决策。

### 1.2 必须满足的可靠性不变量

1. 任何已接受的提交都有唯一 `job_id`，状态可查询；最终结果读取不消费、不删除。
2. 同一 Thread 同一时刻仅有一个由编排器负责的活动 Turn；不同任务共享可写工作区时也必须串行或隔离。
3. 同一个幂等键与相同 payload 只映射一个 Job；不同 payload 返回冲突。对外部 App Server 不宣称严格 exactly-once：无法确认提交结果时停止自动重发。
4. 所有事件、审批、回复、取消、追加指令都严格校验 task / job / thread / turn / 所有者及连接代次，不允许回退匹配其他 Turn。
5. RPC 超时、等待切片结束、App Server 断线不等于 Turn 失败或停止；不自动 reset，不擅自替换原 Thread，不自动重复执行有副作用的命令。
6. 用户中断、审批或未确认计划具有优先约束；未知状态不允许继续写入同一工作区。
7. 只有持久化成功的状态和证据可以宣称已保存；只有通过实际验收才可宣称任务交付完成。

### 1.3 非目标

- 不重写 Codex App Server，不模拟其模型协议，不代理模型账户或绕开 Codex 自身权限。
- 不建设多用户云服务、Web 看板或通用 DAG 引擎作为本轮必需项。
- 不保证 Prompt Cache 永远命中，也不保证 App Server 进程死亡后原 Turn 可以无损继续；保留 Thread 历史和恢复证据优先。

## 2. 基线审查与缺陷登记

以下定位依据上传包的 TypeScript 源码，行号随改造变化。原包编译产物已于本轮运行 `node scripts/test-e2e.mjs unit`：Suite 1 Hooks、Suite 2 Mock App Server 均通过。这并不覆盖下述所有异常路径。

| ID / 优先级 | 证据位置 | 当前风险 | 必须修复的行为 |
|---|---|---|---|
| FIX-01 / P0 | `src/app-server-client.ts:827–855` `runTurn` | 活跃 Turn 时直接等待旧 Tracker，新 prompt 未提交 | 分离 submit/wait/steer；拒绝含糊的忙碌提交；旧任务结果不得冒充新任务 |
| FIX-02 / P0 | 同文件 `ensureStarted`、`sendRpc`（144–223） | RPC Promise 没有超时；等待切片只覆盖已启动 Turn | 单独 RPC deadline；退出清理；区分未知执行结果与确定失败 |
| FIX-03 / P0 | `findTracker`、`handleNotification`（277–352）、`createTracker` | `turn/start` 响应后才创建 Tracker；早到事件丢失；不精确 Turn 匹配 | 提前注册路由；有界缓存和回放；精确匹配；隔离迟到事件 |
| FIX-04 / P0 | `createTracker`、`waitForTurnSlice`（633–780） | 读取完成结果或开启新 Turn 时删除 Tracker | 完成时即持久化，不依赖 wait；重复读取结果不变 |
| FIX-05 / P0 | `src/config.ts:140–215`；`ensureRoleThread`、`persistTrackerOutcome` | JSON 原子替换不是跨进程事务；状态和统计可能覆盖 | 单写入所有权 + 事务；迁移 SQLite；统计幂等 |
| FIX-06 / P0 | `replyInteraction`（977–1009） | 先发送回复才验证绑定；仅检查交互 ID 不足 | 回复前完成归属及连接代次验证；多交互独立状态；拒绝过期回复 |
| FIX-07 / P0 | `src/mcp-server.ts:310–339` reset/attach/fork | 删除绑定不等于旧 Turn 停止；可能产生两个写入者 | 不可在 active/unknown 状态下更换绑定；用户显式确认 reset |
| FIX-08 / P0 | `src/mcp-server.ts` conversationId 解析；`src/hook-guard.ts` | 缺失会话标识可能进入 default，依赖 Hook 单独防线 | MCP 本身强制验证身份、会话、任务与工作区 |
| FIX-09 / P1 | `ensureStarted`、`writeMessage`、`shutdown` | 进程启动错误、stdin EPIPE、旧连接事件、退出清理不完整 | generation fencing、错误处理、写入背压、统一生命周期 |
| FIX-10 / P1 | `ensureRoleThread`、`attachRoleThread` | 现有角色绑定可能忽略新 cwd；跨任务复用错误目录 | 项目根目录及模型/权限锁定；明确 attach 校验 |
| FIX-11 / P1 | `handleNotification`、`runReview` | 未完整收集原生 review 输出、子 Agent 和审批 resolved | 事件归档、审查结果专用字段、审批终态与准确关联 |
| FIX-12 / P1 | `DEFAULT_CONFIG`、`handleServerRequest`、分析 Skill | Dev 默认 full-access；仅靠 prompt/正则不能约束实际写入 | 只读分析权限、最小授权、用户确认危险操作 |
| FIX-13 / P1 | `loadConfig`、`loadState` | 读取异常回退默认值/空状态，可能重新开启执行或创建新 Thread | 损坏与不存在分开；失败关闭、备份诊断与显式恢复 |
| FIX-14 / P2 | `buildUsageSnapshot`、`persistTrackerOutcome`；Hook/安装配置 | 用量累计口径、路径硬编码与重复进度上下文消耗 | 用量快照去重；可移植安装；增量进度 |

此前审查还通过 Mock 复现 FIX-01（第二个 prompt 被忽略）和 FIX-04（终态结果不能重复查询）。本轮重新核对相关代码并运行原有正常流程测试；未重新运行前次专门复现脚本。其余缺陷为源码推导风险，实施时须先补失败用例再修复。

## 3. 目标架构

```mermaid
flowchart TD
    U[用户] <--> A[AGY: 需求 / 计划 / 反馈]
    A <--> M[MCP Adapter: validate / submit / wait / reply]
    H[Rule + Skill + Hooks] --> M
    M <--> B[独立 Codex Broker]
    subgraph Runtime[运行时]
      B --> J[Job Manager / 状态机]
      B --> I[Interaction Manager]
      J --> T[Thread Registry / 独占租约]
      J <--> S[(SQLite WAL / Event Store)]
      I <--> S
      E[Event Collector / RPC Transport] --> J
      E --> I
      W[Supervisor / Watchdog] --> E
      W --> J
    end
    E <--> C[Codex App Server: stdio JSON-RPC]
    C --> D[Dev Thread]
    C --> R[Review Thread]
    J --> V[Verifier: 测试 / Diff / Review Gate]
    A -. 已确认知识 .-> O[OpenViking]
    D -. 项目知识 .-> O
    R -. 项目知识 .-> O
```

### 3.1 模块落地

```text
src/
  mcp-server.ts                 # 兼容现有 MCP 工具；不直接持有 App Server（v0.3 起）
  hook-guard.ts                 # 宿主约束和只读状态投影
  config.ts                     # 配置 schema、版本、迁移与校验
  codex/
    transport.ts                # stdio、line framing、generation、stderr
    rpc-client.ts               # RPC 超时 / 请求映射 / 错误类型
    event-router.ts             # 早到事件、严格路由、重复/迟到事件处理
    thread-manager.ts           # resume / start / attach / fork / read
    turn-manager.ts             # start / steer / interrupt / review
  orchestration/
    job-manager.ts              # 幂等提交、生命周期和结果
    task-registry.ts            # conversation / project / task 关系
    state-machine.ts            # 状态转换与合法性检查
    interaction-manager.ts      # 多审批、提问、用户回复与 resolved
    verifier.ts                 # 验证 Gate、审查修复闭环
  storage/
    sqlite.ts                   # 事务、唯一约束、忙碌超时
    migrations.ts               # state.json 迁移
    event-store.ts              # 日志、快照、游标、结果、审计
  broker/
    server.ts                   # 本地 IPC 服务
    supervisor.ts               # 单实例、启动握手、健康检查与退出
    watchdog.ts                 # 活动分类、诊断与恢复
  protocol/                     # 从目标 Codex CLI 生成，禁止手改
scripts/
  mock-app-server.mjs           # 增加故障注入模式
  test-e2e.mjs                  # 原测试保持通过
  test-reliability.mjs          # 新增并发、恢复、幂等测试
```

允许 v0.1.1 先提取最小必要模块，避免把重构变成一次性目录迁移。

### 3.2 生命周期与 IPC

- 初期 MCP 进程内 Job Manager；v0.3 起同一 OS 用户、同一数据目录、同一 Codex 配置身份的客户端共享一个 Broker。
- Broker 使用本地受保护 IPC：Windows named pipe（限制当前用户 SID），macOS/Linux Unix domain socket（用户私有目录和权限）。禁止默认监听公网；握手验证协议版本及客户端身份。IPC 实现须在目标系统实测。
- 进程启动采用 OS 锁或经验证的单实例机制；PID 文件仅作诊断，不作为唯一锁。启动握手返回 broker instance ID、generation、version、capabilities。多客户端同时启动不得产生两个 owner。
- MCP 断开：取消本次 wait 的订阅，不自动取消 Job；Broker 继续运行。显式用户取消才发 `turn/interrupt`。无活动 Job 且空闲超时后可正常关闭 Broker。
- App Server 退出：隔离旧 generation、关闭所有 pending RPC、待完成 Job 转 RECOVERING；重启后对账。Broker 死亡时不要假设旧 App Server 已退出；确认进程和工作区租约归属才接管。
- 更新插件或 Codex 二进制：先 drain 活跃 Job 或用户确认中断，重新生成协议并做兼容测试，再升级。不得无提示杀死活跃任务。

## 4. 标识、数据模型与一致性

### 4.1 标识关系

```text
conversation_id  ── binding ──> project_id / task_id
                                    ├── role=dev    -> thread_id
                                    ├── role=review -> thread_id
                                    └── job_id      -> turn_id（启动确认后绑定）
                                         └── attempt_id / connection_generation
```

`task_id` 代表完整业务需求；`job_id` 代表一次可追踪执行请求；`turn_id` 是 Codex 实际执行轮次。Job 与 Task 不等价。Task 可由用户显式恢复到新的 AGY 会话，旧会话访问权限随移交策略处理。禁止用聊天标题或 role 隐式覆盖项目/任务。

### 4.2 建议 SQLite 逻辑表（非最终 DDL）

| 表 | 关键字段 / 约束 |
|---|---|
| projects | project_id, canonical_root, repository_identity, created_at |
| tasks | task_id, project_id, title, plan_version, state, created_at |
| conversation_bindings | conversation_id, task_id, current, owner, updated_at；同会话可历史绑定多个任务 |
| threads | thread_id PK, task_id, role, canonical_cwd, model, effort, permission_profile, config_hash, status, generation；每 task+role 仅一个当前绑定 |
| jobs | job_id PK, task_id, role, thread_id, turn_id nullable, request_id, payload_hash, state, stage, attempt_id, generation, result_ref, timestamps, error_code；UNIQUE(owner_scope, request_id) |
| events | event_id 单调递增, job_id, thread_id, turn_id, generation, method, item_id, payload_ref, received_at；可确定的业务事件使用自然键去重 |
| interactions | interaction_id PK, job_id, thread_id, turn_id, generation, rpc_id, kind, state, payload_ref, answer_hash, resolved_at |
| leases | resource_key PK（thread / workspace）, owner_job_id, broker_instance, fencing_token, heartbeat_at, expires_at |
| artifacts | artifact_id, job_id, type, content_hash, path, created_at, retention_class |
| schema_meta | schema_version, migration_id, applied_at |

事务原则：

- 先在事务内写 Job、幂等键和资源占用，再发送外部 `turn/start`；不可依靠外部调用与数据库事务原子化。
- 发送前记录 `STARTING` 与 dispatch intent；响应/`turn/started` 后记录真实 turn_id。发送与确认之间宕机属于不确定窗口，进入 RECOVERING 而非重发。
- 状态、事件、结果索引、统计的逻辑提交必须一致；大制品先原子写入受保护目录并校验 hash，再提交引用；启动时清理孤立制品。
- 进程内串行化同一 Thread 的启动；事务唯一约束防跨进程抢占。租约过期本身不能证明旧进程停止，接管前必须对账。
- WAL 只用于本地文件系统；设置 busy timeout、迁移锁和 checkpoint 策略。备份通过 SQLite 备份 API 或受控停机完成，不只复制 DB 主文件。存储适配器选择应兼顾实际 Node 版本、Windows/macOS 安装与构建，不强制新增未经验证的原生依赖。
- Event Store 保留可审计关键事件。流式 delta 没有稳定业务序号时不得错误地按文本去重；以最终 item 快照覆盖聚合内容。对 AGY 暴露 event_id 游标。

### 4.3 旧数据迁移与回滚

1. 停止旧 MCP 活跃写入，确认无运行中或不确定 Job；备份 `config.json` 与 `state.json`，记录 SHA-256。
2. 按 conversation + cwd 创建 legacy task，保留所有已有 role/thread_id、模型、权限、计数和更新时间，不发 `thread/start`。缺失 cwd 或冲突 Thread 标记需人工确认。
3. 旧 pendingInteractions 只有在同一有效连接可验证时才恢复；否则标记 orphaned/stale，禁止向新进程复用旧 RPC ID。
4. 单事务导入并记录迁移标记；重复执行不得重复计数。检查新旧 Thread 映射和统计总量。
5. Hooks 改用 Broker 查询或原子只读 projection；旧 JSON 不再作为并发写入源。保留旧文件为备份，不能假设其包含迁移后的 Job。
6. 回滚先停止 Broker 并确认所有写入者已停止，保留新数据库及日志。若启用旧程序，必须显式导出兼容快照并审核任务终态；不得直接用过期 JSON 重启任务。

## 5. 任务状态机与恢复

区分 **Job（一次 Codex 调用）** 和 **Task（整项开发流程）**。Codex Turn completed 不代表 Task 验收成功。

```mermaid
stateDiagram-v2
    [*] --> QUEUED
    QUEUED --> STARTING
    QUEUED --> CANCELLED
    STARTING --> RUNNING: 已绑定 turn_id
    STARTING --> RECOVERING: 发送结果未知
    STARTING --> FAILED: 确定未执行 / 不可恢复错误
    RUNNING --> WAITING_USER: 待审批或输入
    WAITING_USER --> RUNNING: 服务端确认 resolved 且无其他 pending
    RUNNING --> CANCELLING: 用户取消
    WAITING_USER --> CANCELLING: 用户取消
    CANCELLING --> INTERRUPTED: 服务端确认终止
    CANCELLING --> RECOVERING: 超时 / 断线
    RUNNING --> RECOVERING: 连接中断 / 状态不明
    WAITING_USER --> RECOVERING: 连接中断
    RECOVERING --> RUNNING: 确认仍在运行且可追踪
    RECOVERING --> WAITING_USER: 确认有效待交互
    RECOVERING --> NEEDS_ATTENTION: 无法可靠判定
    RECOVERING --> COMPLETED: 历史证实终态
    RECOVERING --> FAILED: 历史证实失败
    RECOVERING --> INTERRUPTED: 历史证实中断
    RUNNING --> COMPLETED: turn/completed
    RUNNING --> FAILED: turn 失败
    RUNNING --> INTERRUPTED: turn 中断
    CANCELLING --> COMPLETED: 取消前实际已完成
    NEEDS_ATTENTION --> RECOVERING: 人工重新对账
```

WAITING_USER / CANCELLING 收到真实终态时同样进入对应终态；图中省略重复边。重复终态事件不得重复结算。未知状态 `NEEDS_ATTENTION` 仍占用写入租约，直至可靠解除。用户取消请求受理和任务已停止是两个不同事实。

Task 状态单独维护：`DRAFT → ANALYZING → PLAN_PENDING → APPROVED → IMPLEMENTING → VERIFYING → REVIEWING → DELIVERED`；验证或审查失败回 IMPLEMENTING（限次），阻塞进入 BLOCKED。Task 的验收逻辑见第 9 节。

### 5.1 恢复算法

```text
onConnectionLost(generation):
  reject outstanding RPCs with classified transport error
  persist affected nonterminal jobs as RECOVERING
  fence old generation; never discard original thread bindings

onReconnect():
  handshake + protocol capability checks
  reconcile each nonterminal job using thread/read and paginated history
  if known turn_id and proven terminal -> rebuild result + commit terminal
  if known active turn and observable under this connection -> rebind tracker
  if still running elsewhere -> keep lease; do not start another turn
  if dispatch outcome ambiguous -> correlate by persisted turn/client message evidence
  if no reliable correlation -> NEEDS_ATTENTION; request user decision
```

历史接口可能无法重现完整流式 delta 或原审批；恢复结果标明 `recovered_from_history`、`evidence_complete`。若恢复后确认原执行已结束但未满足验收，只有用户或已授权策略才能在原 Thread 提交新的修复 Job；不得自动重放全部原始开发指令。

## 6. App Server 协议改造（重点）

### 6.1 参考官方插件

官方实现的可借鉴位置：

| 源文件 | 应用到本插件 |
|---|---|
| [codex.mjs](https://github.com/openai/codex-plugin-cc/blob/main/plugins/codex/scripts/lib/codex.mjs) | 参考 `captureTurn()`、事件和 item 汇聚、提前监听与 review 结果提取；移植必要行为及测试，而非全部业务代码 |
| [broker-lifecycle.mjs](https://github.com/openai/codex-plugin-cc/blob/main/plugins/codex/scripts/lib/broker-lifecycle.mjs) | Broker 发现、连接、独立生命周期设计 |
| [tracked-jobs.mjs](https://github.com/openai/codex-plugin-cc/blob/main/plugins/codex/scripts/lib/tracked-jobs.mjs) | 后台 Job 记录、状态和日志、结果查询 |
| [job-control.mjs](https://github.com/openai/codex-plugin-cc/blob/main/plugins/codex/scripts/lib/job-control.mjs) | 任务引用、状态控制和历史结果读取 |

注意：官方也有 [#699](https://github.com/openai/codex-plugin-cc/issues/699)、[#704](https://github.com/openai/codex-plugin-cc/issues/704)、[#515](https://github.com/openai/codex-plugin-cc/issues/515) 等社区问题报告；应将后台假运行、取消卡死、日志不完整作为本插件的故障测试场景，不把其行为认定为必然存在于所有环境。实施前 pin 官方参考 commit，检查 LICENSE/NOTICE；复制代码时保留适用的许可及归属。官方 main 是可变引用，本设计未固定其 commit。

### 6.2 RPC transport

- 每个子进程唯一 generation；只有当前 generation 可以完成其 RPC、更新其 Tracker；旧连接的 `exit` 不能清空新连接。
- `ensureStarted()` 单飞；监听 `error` / `exit` / `close` / stdin error；初始化失败必须清理 promise、timer、listener。`stdin.write` 处理 backpressure 和 EPIPE；限制单行及积压尺寸。
- 每个 `sendRpc` 记录 request id、method、start/deadline、generation。成功、错误、超时、取消或连接死亡均清理 Map 和 timer；超时后的迟到 response 进入诊断，不允许唤醒不同请求。
- 未知方法或畸形通知记录告警，隔离错误，避免主循环退出；未知 server request 不自动批准，按协议返回受控错误。
- `initialize` + `initialized` 遵守目标 CLI 生成协议。固定支持版本区间；记录实际 Codex 版本与 schema hash。只对确定支持的接口启用 feature，缺失能力时显式降级。

### 6.3 方法与通知清单

以下新增参数类型在上传包 `src/protocol/v2` 中可找到；生成类型存在不代表实际运行的 CLI 全部开放。集成测试必须验证真实协议，尤其是 experimental API。

| 接口/事件 | 用法 | 优先级 |
|---|---|---|
| `thread/start`, `thread/resume` | 新建须有理由；恢复保持旧 Thread ID，校验 cwd/model/权限 | 保留并修复 |
| `turn/start`, `turn/started`, `turn/completed` | 启动前创建 Job；事件先到时可绑定；终态持久化 | P0 |
| `turn/steer` | `expectedTurnId` 必填，明确向当前活动 Turn 增补指令 | P0 |
| `turn/interrupt` | 中断请求独立状态，等待可靠终止证据 | P0 |
| `thread/read` | 恢复前读元数据；不要每次拉整个历史 | P0 |
| `thread/turns/list`, `thread/items/list` | 分页定位历史 Turn 与 item；按 cursor 拉取；不支持时按实际旧版能力降级 | P0 |
| `serverRequest/resolved` | 按 threadId + requestId + generation 关闭交互 | P0 |
| `item/started`, `item/completed` | 收集命令、修改、agent 消息、审查和子 Agent item | P1 |
| `item/agentMessage/delta`, `thread/status/changed` | 增量进度与活动状态（不作为唯一终态依据） | P1 |
| `thread/tokenUsage/updated`, `thread/compacted` | 用量快照、缓存、compaction 指标 | P1 |
| `review/start` | 在独立 review Thread 上执行；校验 `reviewThreadId`，保存实际 review 输出 | P1 |
| `turn/start.outputSchema` | 可选结构化最终输出；校验失败不丢原始结果 | P1 |
| `thread/loaded/list`, `thread/name/set`、`thread/goal/*` | 可观测性和长期目标，按能力启用，非稳定性前置项 | P2 |

### 6.4 事件采集竞态修复

```mermaid
sequenceDiagram
    participant J as Job Manager
    participant E as Event Router
    participant C as Codex App Server
    J->>J: 持久化 Job + STARTING + 租约
    J->>E: 注册启动上下文（thread、generation）
    J->>C: turn/start
    C-->>E: turn/started 或 item/completed（可能早到）
    E->>E: 严格校验并缓存/绑定 turn_id
    C-->>J: turn/start response
    J->>E: 核对响应 turn_id + 回放已缓存事件
    C-->>E: turn/completed
    E->>J: 提交终态与完整结果
    J->>J: 事务完成后唤醒 waiters
```

早到缓存按 generation/thread/turn 建键，限制容量、TTL；溢出或矛盾进入对账，不静默丢失。带明确 turnId 的事件匹配不到时禁止 fallback；不带 turnId 的线程级事件只能归线程，不混入其他 Job。对需要立即回应的 server request，建立完整关联后再回复；若归属不明，安全暂停/拒绝。对可能已完成的 Turn，最后状态从真实终态与历史补齐，不凭空默认 completed。

### 6.5 `turn/steer` 追加需求

```json
{
  "method": "turn/steer",
  "params": {
    "threadId": "thread_x",
    "expectedTurnId": "turn_x",
    "clientUserMessageId": "message_request_x",
    "input": [{"type": "text", "text": "保持现有接口兼容性", "text_elements": []}]
  }
}
```

此处为基于上传包 `TurnSteerParams.ts` 的示例，正式实现使用生成类型。`clientUserMessageId` 用于关联，不能假定服务端因此提供 exactly-once。只在用户明确要求修改当前任务、计划授权仍有效、Turn 匹配且无未解决交互冲突时允许 steer。若 Turn 已结束，返回 `TURN_NOT_ACTIVE`，由 AGY 决定是否新建 Job；不自动把 steer 变成新 Turn。若用户发的是另一个需求，则创建/选择 Task，而不是 steer。

特别注意：上传包 `TurnStartParams.ts` 的注释表明 `turn/start` 可能对 active turn 添加输入，因此不能仅依赖 App Server 自动拒绝并发；必须在 Broker 端建立独占及明确语义。

## 7. MCP 工具契约及兼容层

保留 `codex_turn` / `codex_review` / `codex_session` / `codex_reply` / `codex_models` / `codex_config`，逐步新增 Job 接口。名称为建议，实际 MCP schema 与 Skill 一起版本化。

| 工具 | 参数（关键字段） | 语义 |
|---|---|---|
| `codex_task` | action=create/select/list/attach, conversation_id, project_id, task_id, cwd | 显式建立或选择任务，不隐式改绑 |
| `codex_submit` | conversation_id, task_id, role, request_id, prompt, plan_version, cwd | 快速返回已持久化 job_id；默认遇忙返回冲突，可显式排队 |
| `codex_status` | conversation_id, job_id | 非阻塞状态、最后事件、待交互、诊断 |
| `codex_wait` | conversation_id, job_id, after_event_id, timeout_sec | 有界长轮询；增量事件；不得启动 Turn |
| `codex_result` | conversation_id, job_id | 可重复读取终态结果、制品及验证信息 |
| `codex_steer` | conversation_id, job_id, expected_turn_id, request_id, prompt | 追加到指定活跃 Turn；幂等保护 |
| `codex_cancel` | conversation_id, job_id, request_id, reason | 取消排队或请求中断；返回真实状态 |
| `codex_reply` | conversation_id, job_id, interaction_id, response, request_id | 按交互 schema 回答；校验归属和有效性 |
| `codex_session` | 原 action + task_id / job_id | enable/disable/status/wait/interrupt/attach/fork/reset；有歧义时拒绝；reset 需确认 |
| `codex_turn` / `codex_review` | 原参数 + 可选 task_id/request_id | 兼容 submit+首次 wait；忙碌不吞 prompt；新用法强制 request_id |

旧调用无 request_id 时明确标记为 legacy，不能保证跨客户端重试幂等；新版 Skill 必须传入稳定 request_id（由调用者持久保存，重试复用），不得在每次重试随机生成不同值。`conversation_id` 不允许空值或默认为 default。兼容 legacy task 时必须明确显示实际映射。

### 7.1 返回模型示例

```json
{
  "job_id": "job_01",
  "task_id": "task_01",
  "conversation_id": "conv_01",
  "role": "dev",
  "thread_id": "thread_01",
  "turn_id": "turn_01",
  "state": "RUNNING",
  "status": "running",
  "model": "<actual model>",
  "last_event_id": 42,
  "next_cursor": 42,
  "recent_events": [],
  "pending_interactions": [],
  "usage": null,
  "result_available": false,
  "diagnostic": {"phase": "executing_command", "last_activity_at": "<ISO-8601>"},
  "error": null
}
```

保留旧 `status`、`threadId`、`turnId` 等字段作为兼容投影，新增 canonical 字段在文档中标注；不得将 RECOVERING/NEEDS_ATTENTION 映射为 completed。终态 result 包含 final_message、commands（含 exit_code）、file_changes、diff_ref、review、usage、error、evidence_complete、recovered_from_history；完整日志按需读取，默认返回有限摘要。

### 7.2 稳定错误码

`INVALID_IDENTITY`、`TASK_NOT_FOUND`、`THREAD_BUSY`、`WORKSPACE_BUSY`、`WORKSPACE_MISMATCH`、`IDEMPOTENCY_CONFLICT`、`TURN_NOT_ACTIVE`、`STALE_INTERACTION`、`RPC_TIMEOUT`、`TRANSPORT_LOST`、`DISPATCH_UNKNOWN`、`UNSUPPORTED_CAPABILITY`、`USER_CONFIRMATION_REQUIRED`、`STORAGE_UNAVAILABLE`、`PROTOCOL_ERROR`。

每个错误带 `retryable`、`requires_reconcile`、`job_id`（若已创建）、`recommended_action`。只有查询类请求或明确未发生副作用的请求允许自动有限重试。

## 8. 卡顿、取消、审批与权限

### 8.1 分层 deadline 与 Watchdog

| 配置项 | 初始建议 | 说明 |
|---|---:|---|
| initializeTimeoutMs | 15000 | 启动/握手超时，有限重试 |
| rpcTimeoutMs | 15000 | 普通 RPC；历史分页按实测调整 |
| interruptTimeoutMs | 10000 | 超时转 RECOVERING，不宣称已停止 |
| waitSliceSec | 30 | 默认查询切片；保留现有 90 秒硬上限，预留 RPC/IPC 和序列化余量 |
| noProgressWarnSec | 120 | 诊断预警，不自动取消 |
| inactivityDiagnoseSec | 300 | 对账、检查真实活动；不是强制任务时限 |
| maxReconnectAttempts | 3 | 有界退避 + jitter；耗尽进入 NEEDS_ATTENTION |

所有数值为建议初始配置，非 App Server 官方保证。长编译、用户审批、网络延迟、首 token 等待需单独判定。

| 场景 | 程序动作 | 禁止行为 |
|---|---|---|
| 普通 wait 切片结束 | 返回当前状态、下一游标 | 重新提交原 prompt |
| `turn/start` 超时 | 标记 DISPATCH_UNKNOWN，保留租约，查真实 Thread/Turn | 自动重发 start |
| 命令正在执行，长时间无 token | 展示命令阶段和最后事件，继续有界等待 | 仅凭无 token 判死 |
| 用户交互暂停 | 展示精确待审批/提问；不算无进度故障 | 自动确认未知选择 |
| App Server 退出 | RECOVERING，检查旧进程及历史 | 自动 reset 或新建 Thread |
| interrupt 超时 | CANCELLING/RECOVERING，核对终止证据 | 释放写入锁后立即开发 |
| 仍无法判断 | NEEDS_ATTENTION；输出证据和可选动作 | 无限重连、盲目 kill 或重复执行 |

运行时区分 process alive、transport ready、RPC responsive、last event、last model output、active command、pending interactions、upstream error。通过受支持的轻量查询检测可用性，不能假设协议存在通用 heartbeat/ping。无进度仅是症状，不能直接确定上游模型或网络根因。

### 8.2 审批和提问

- `interaction_id` 在 Broker 内生成，绑定 generation + rpc_id + thread + turn + job + owner。验证全部字段后才写回 App Server。不能仅凭交互 ID 访问其他会话。
- 记录 PENDING → RESPONSE_SENT → RESOLVED（或 EXPIRED/ORPHANED/REJECTED）。通过 `serverRequest/resolved` 或真实终态关闭；回复重复时返回原结果，不能重复发送冲突答案。
- 多个待交互同时存在时逐条展示。`reply` 只关闭对应项；其他未解决项仍为 WAITING_USER。旧 generation 的 request id 不能用于新连接。
- 用户选择、命令与权限申请分别按生成协议校验 answer、decision 和 scope。对未知权限请求默认拒绝或要求确认；不支持的交互显式说明，不进行隐式 auto-approve。
- 日志脱敏，尤其是命令参数、审批 payload、环境变量、内部路径；不要将认证 token、密码、私钥或 secret 写入长期记忆。

### 8.3 Sandbox 与 Hook

当前 `dev` 默认 `danger-full-access`，`approvalPolicy=untrusted`，且非高风险自动批准。正则列表只是辅助提示，不是安全边界。建议新版默认 `workspace-write` + 明确审批；敏感操作必须人工确认，用户显式启用 full-access 才允许。现有配置迁移应显示差异、获得确认，不静默改变权限。

分析阶段必须真实只读：可采用同一 Dev Thread 在每个新 Turn 显式设置并验证 `sandboxPolicy`（上传包注释说明该 override 对后续 Turn 具有 sticky 效果，因此每次明确权限、不能依赖自动复原）；若目标版本无法可靠切换权限，则使用独立只读分析 Thread 并将分析摘要交给 Dev。模型保持角色锁定；变更 Sandbox 的实际影响与缓存效果需 Live E2E 验证，安全优先于命中率。

工作区身份：canonical root + repo identity；处理 Windows 大小写、盘符、UNC、symlink/junction 和路径穿越。Attach 前检查模型、cwd、项目、当前活动状态、所有权；无法确认则拒绝。外部 Codex CLI 不一定遵守 Broker 租约，检测到未知活动时阻止并发写入，明确此局限。

Hook 继续禁止 AGY 直接改业务文件，并对宿主 shell/其他修改入口进行约束检查。Hook 不是对所有外部进程的安全隔离。Hook 查询 Broker 失败时对执行/写入 fail closed；只读状态提示可降级。不能用空 JSON 或 default enabled 状态掩盖数据损坏。

## 9. AGY 确定性开发流程

保留原 Skill 的四阶段理念，增加程序化 Gate。默认一次只推进一个任务阶段，复杂项目可按批准计划拆成多个 Job。

| 阶段 | 负责人 | 输出及 Gate |
|---|---|---|
| 需求确认 | AGY + 用户 | 任务目标、约束、范围、验收条件 |
| 只读分析 | Codex | 影响范围、风险、建议、分析证据；无写入 |
| 计划确认 | AGY + 用户 | plan_version + plan_hash + 用户明确授权 |
| 增量实施 | Dev | 小步提交 Job；保留原 Thread；记录 Diff、命令与测试 |
| 确定性验证 | Verifier | 执行已批准命令，保存退出码、报告、测试时间和 snapshot_hash |
| 独立审查 | Review | 审查同一 snapshot；保存原生 review 结果和 findings |
| 修复或交付 | Dev / AGY | 未通过回原 Dev Thread；通过后输出事实与未解决风险 |

任务契约示例（建议存储为 Job 输入，不必每轮把整份契约重复发给 Codex）：

```yaml
task_id: task_01
plan_version: 2
plan_hash: '<sha256>'
objective: 修复接口兼容性问题
workspace: '<canonical_root>'
allowed_paths: [src/, tests/]
forbidden_actions: [force_push, destructive_reset, auto_merge]
acceptance:
  - 保持旧接口行为
  - 现有单元测试全部通过
verification_commands:
  - pnpm test
review_required: true
max_review_fix_cycles: 2
```

- 非平凡变更必须取得当前 plan_version 的用户批准；扩大范围或提高权限应重新确认。仅描述计划不等于授权。
- Verification 命令须来自批准计划，不执行 Review 输出中未确认的任意命令。捕获退出码和实际报告；没有测试、测试无法运行或证据不全时明确标记 blocked/partial。
- Review 固定审查对象：记录 base commit、工作树 Diff hash（含相关未跟踪文件或明确排除项）、测试制品 hash。Review 与 Dev 不能同时改变同一快照；修改后旧 Review/测试结果失效并重新验证。
- 允许最多 2 次自动修复循环（建议值，须在用户授权范围内）；超限或高风险问题要求用户决策。不得自动合并、push、reset 用户代码，除非用户另行明确授权。
- AGY Skill 更新：使用 `task_id/job_id`，提交后仅 wait/status；收到交互按 ID 回复；无响应先诊断；不自动 reset；终态先取 result，再判断是否进入下一阶段。Hook 只补充安全、身份及状态，不硬编码所有自然语言决策。

## 10. 上下文、缓存与可观测性

### 10.1 Prompt Cache

- 保留现有独立 Dev/Review Thread 设计。相同 task/role 复用原 Thread，不跨任务无条件复用。尽量固定模型和推理参数、避免重复粘贴历史计划；只追加差异。
- `thread/resume` 表示恢复 Thread 历史，不承诺模型端 Prompt Cache 命中；模型/权限变更、上下文压缩、上游缓存有效期均可能影响缓存。
- 上传包 `ThreadTokenUsage.ts` 同时提供 `total` 和 `last`。须以真实 CLI 测试确认口径，最后快照和线程累计分别保存；不要每次 `thread/tokenUsage/updated` 都加一次 last。历史恢复时以可证明数据对账，缺失则标记 unknown。零 input 时命中率为 null（而非伪造 0%）。
- 对同一已完成 Turn 使用唯一结算键；监测加权缓存率 `sum(cached_input_tokens) / sum(input_tokens)`，而非简单平均百分比。

### 10.2 日志与指标

`codex_wait(job_id, after_event_id)` 只返回新增有意义的事件及 cursor；若日志已归档导致游标过旧，返回 `cursor_expired` 和当前快照。终态 result 永远可按保留策略重复获取。审批、错误、完成优先立即通知；流式 delta 聚合节流。用户可查看完整日志/制品的受控引用，AGY 不重复读取整段历史。

建议结构化日志字段：timestamp、broker_instance、generation、conversation_id、task_id、job_id、thread_id、turn_id、rpc_id、method、state_from/to、error_code、latency_ms；默认不打印完整 prompt 或秘密。关键日志与结果保留期建议 30 天/90 天（可配置、按空间与隐私调整），不得清理活跃 Job 或租约。

| 指标 | 目标（验收建议） |
|---|---|
| 错误绑定 / 重复副作用 / 指令静默丢失 | 故障测试中为 0 |
| 终态结果重复读取 | 同一 job_id 结果一致；至少 10 次重复查询测试 |
| RPC timeout 清理 | pending RPC Map / timer 回归基线，无永久悬挂 |
| 未知状态处置 | 每个无法对账 Job 均可查、有诊断且禁止重复写入 |
| 首次响应与 wait | 分别记录 transport、RPC、模型首事件；wait 不超过配置上限及约定开销 |
| Cache | 线程复用率与 token 缓存率单独统计；不规定一定命中 |
| 进程重连与恢复 | 记录耗时、结果与未恢复原因；不把不可恢复情况记为成功 |

## 11. 分阶段实施任务（可直接交给 Codex）

### v0.1.1 — 修复 P0

- [ ] A01：扩充 mock 支持响应不返回、early event、late event、退出、重复事件；先复现 FIX-01/02/03/04。
- [ ] A02：拆 RPC 连接和 Turn 追踪，增加 deadline、错误分类、generation 与进程监听清理；测试超时后迟到 response。
- [ ] A03：严格 `threadId + turnId` 路由、预注册启动上下文与有界回放；并发启动串行化。
- [ ] A04：旧 `codex_turn` 遇忙返回 `THREAD_BUSY`；明确 wait 与 steer，不吞 prompt；新增 `turn/steer` 能力检查和参数校验。
- [ ] A05：加入最小持久化 Job/结果存储（可为单写入者受控文件或提前引入 SQLite），完成时保存；提供按 job_id 重复获取。若仍用 JSON，必须拒绝第二写入者并实现跨进程互斥，不得以此替代 v0.2 事务迁移。
- [ ] A06：校验 conversation、task/role、cwd、交互归属；reset/attach/fork 活跃保护；取消先确认终止；收集 review 原生结果及 resolved。
- [ ] A07：同步修改 Skill/Rule/Hook 与 README，清理默认会话及误导性自动重试提示。原命令兼容。
- [ ] Gate：第 12 节 F01–F12 全部通过；正常 Hooks/Mock 通过；真实 CLI 冒烟通过后发布。

### v0.2.0 — 可靠 Job Manager

- [ ] B01：引入 SQLite schema、migration、读写事务、唯一约束与只读 projection；保留原 Thread。
- [ ] B02：实现 Task Registry、Job Manager、Thread/workspace lease、状态机、幂等键与结果 API。
- [ ] B03：持久化 dispatch intent、事件、交互与结果；恢复时用历史分页对账，NEEDS_ATTENTION 安全停机。
- [ ] B04：补测试跨进程状态覆盖、重复提交、任务 A/B 切换、旧状态损坏、迁移幂等和统计去重。
- [ ] Gate：F01–F19 通过；旧数据迁移及回滚在隔离数据目录中演练成功。

### v0.3.0 — 独立 Broker

- [ ] C01：提取 MCP Adapter 与本地 IPC；单实例锁、授权握手、协议版本及客户端订阅。
- [ ] C02：Supervisor、Watchdog、断开恢复、待交互重新呈现、日志与事件 cursor。
- [ ] C03：Windows/macOS 安装路径发现、Node/Codex 二进制检查；处理更新、退出和 PID 复用。
- [ ] Gate：F01–F25 通过；在真实 Windows 与 macOS 环境演练 AGY/MCP 重启后查询同一 Job，不能把 Broker 自身死亡误称为无损续跑。

### v0.4.0 — 开发流程可靠性

- [ ] D01：计划契约、批准 Gate、只读分析和权限切换验证。
- [ ] D02：Verifier、固定快照 Review、有限修复循环和报告。
- [ ] D03：增量反馈、日志/制品保留、缓存统计校准、用户文档。
- [ ] Gate：F01–F30 全通过；完整真实开发任务验证交付闭环，并测试不通过/证据缺失分支。

每个 PR 先提交测试再修复，输出修改文件、设计取舍、测试命令及结果、未验证项、兼容性变化、回滚方案。不得未经确认更改共享环境、清理已有会话或自行发布。

## 12. 验收与故障注入测试矩阵

使用临时 `CODEX_ORCHESTRATOR_DATA_DIR`、临时仓库及 Mock App Server；禁止使用生产 Thread/真实仓库进行破坏性测试。每条测试有硬 deadline、进程清理和可复现日志；不依赖真实网络触发错误。

| ID | 注入 / 场景 | 必须观察到的结果 |
|---|---|---|
| F01 | 正常 Dev / Review / Hook | 两个独立 Thread；原测试全部通过 |
| F02 | A 执行中提交新 prompt B | B 明确忙碌/排队，不返回 A 冒充 B；steer 单独测试 |
| F03 | initialize / read / start 不响应 | 有界超时、Map 清理；start 结果未知不重发 |
| F04 | item/completed、turn/completed 先于 start response | 正确绑定并保存终态，事件不丢 |
| F05 | 旧 Turn 迟到事件或重复终态 | 不污染新 Turn，不重复结算 |
| F06 | 完成后多次 wait/result，MCP 返回时断开 | 同一 job_id 重复得到一致结果 |
| F07 | 两个并发 start 指向同 Thread | 至多一个 dispatch；另一请求可查且明确冲突/排队 |
| F08 | 缺 conversation 或跨会话 reply | 拒绝且不向 App Server 发送回复 |
| F09 | 运行中 reset/attach/fork；传入不同 cwd | 拒绝或显式安全移交，无新写入者 |
| F10 | serverRequest/resolved 早到或多交互 | 正确清理；其他未解决交互仍等待 |
| F11 | 子进程 ENOENT/EPIPE/exit；旧 generation 迟到 | 错误可见、无永久挂起、不清空新连接 |
| F12 | interrupt 请求超时/完成竞态；native review | 取消未确认不报已停止；Review 保存真实输出 |
| F13 | 同 request_id 相同/不同 payload | 返回同 Job / 幂等冲突，无重复副作用 |
| F14 | 持久化 intent 后、发送前崩溃 | 恢复识别未确认状态，禁止无依据重发 |
| F15 | 发送后、收到响应前崩溃 | 对账真实 Turn；不明确则 NEEDS_ATTENTION |
| F16 | 两进程更新不同任务和同一 Thread | 无 lost update；唯一租约与事务有效 |
| F17 | 同会话 A/B 切换后回 A，AGY 上下文丢失 | 明确选 task_id 并恢复 A 原 Thread |
| F18 | 旧 state.json 迁移两次、损坏/磁盘写入失败 | 幂等；原 Thread 保留；失败关闭，不自动建线程 |
| F19 | Token 通知重复、迟到及恢复 | 不重复累计；未知用量不伪造 |
| F20 | MCP / AGY 中途退出再连接 | Broker 持续运行；同 Job 可查询 |
| F21 | Broker / App Server 死亡、遗留子进程 | 不确定 Job 对账，确认前不接管写入 |
| F22 | 同时启动 Broker、PID 复用、IPC 未授权 | 单实例、拒绝未经授权客户端、无错误 kill |
| F23 | 长时间正常编译/等待审批 | 不被 Watchdog 当作失败或擅自 reset |
| F24 | 旧版 CLI 不支持 steer/history 或协议变化 | 能力告警及安全降级，不能静默失败 |
| F25 | 断线重连、游标重复/过期、Windows/macOS 路径 | 增量读取正确；权限与路径匹配；无重复启动 |
| F26 | 分析阶段尝试写文件 | 真正拒绝写入，而非仅靠 prompt |
| F27 | 未批准计划/计划范围扩大/高风险操作 | Gate 阻止执行或请求用户明确确认 |
| F28 | 测试失败、无测试或退出码未知 | 不标记 DELIVERED，保留真实证据 |
| F29 | Review 中修改工作树、超过修复循环次数 | 快照失效重验；达到上限转 BLOCKED |
| F30 | 完整真实任务及中断/恢复/交付 | 计划、Diff、测试、Review、Thread、Job 与结果均可追踪 |

建议增加连续多轮和并发压力测试（例如 100 个 Mock Job，重复查询和重启多次），监控 RSS、pending RPC、事件队列、数据库增长和未关闭子进程；基准先记录再设置 SLA。真实测试使用环境变量指定 `CODEX_BIN`、测试工作区、可用模型，不依赖源码中硬编码的 macOS 路径；缓存不命中不得单独作为功能失败。

## 13. 安装、运维与回滚验收

- 原项目构建命令：`pnpm install`、`pnpm build`、`pnpm test`、`agy plugin validate . --strict`。改造后新增 reliability 测试脚本并纳入 CI。现有 `node scripts/test-e2e.mjs live` 需本机有已登录 Codex CLI 与可用模型，先改造固定路径/模型为可配置。
- 使用实际目标 CLI 执行 `pnpm generate-protocol`；记录 Codex 版本与生成产物变更，不能直接手改 `src/protocol`。先在测试安装中校验兼容性，再安装至真实 AGY。
- README 提供诊断命令：列出 broker status / jobs / pending approvals / thread mappings / logs / migrations；提供明确 stop/drain/repair/backup；不能用 reset 当作通用修复。
- 安装器探测 Node/Codex/插件目录并生成配置。原 `mcp_config.json`、`hooks.json` 的本机绝对路径须清理；不写入凭据，继承本地 Codex 登录状态。
- 发布前导出旧绑定清单及备份，保留原 Thread；测试失败只回滚插件和数据迁移，不删除 Codex rollout，不破坏用户现有工作树。

## 14. 实施前需确认的决策

| 决策 | 建议默认 | 说明 |
|---|---|---|
| 本地数据库 | SQLite WAL | 需选与目标 Node/系统兼容的驱动并验收安装 |
| Broker 作用域 | 单用户/数据目录/Codex 配置 | Windows/macOS 本地 IPC；不开放公网 |
| 活跃任务提交策略 | 默认拒绝 + 显式排队 / steer | 优先消除隐式行为 |
| 分析权限 | 真正只读 | 同 Thread 显式策略切换若验证失败，则独立分析 Thread |
| Dev 权限 | workspace-write；full-access 需显式选择 | 旧配置不可静默修改 |
| 自动审查修复 | 最多 2 次，批准范围内 | 超限用户决策 |
| 日志保留 | 普通日志 30 天，结果 90 天（可配置） | 保护隐私，活跃任务不清理 |
| Reset 策略 | 永不因卡顿自动 reset | 需要真实状态和用户确认 |

## 15. 交付给开发 Agent 的启动指令

将本文件放入仓库 `docs/refactoring-design.md`，建议首先执行：

> 以当前仓库 v0.1.0 为基线，阅读 docs/refactoring-design.md。先核实源码定位、目标 Codex CLI 版本与官方 codex-plugin-cc 参考实现，并输出 v0.1.1 分支实施计划。按 A01–A07 顺序推进：先添加能稳定复现的故障测试，再修复指令丢失、RPC 无界等待、事件竞态、结果不可重复读取、会话归属与 reset/attach/fork 保护。保留现有 MCP 接口、Dev/Review Thread 与 OpenViking 记忆体系，不得擅自重置或清理真实 Thread，不得修改正式共享决策。未经确认不要进入 v0.2.0 或改变权限策略。完成后报告修改清单、测试输出、未验证项及回滚方案，不自动合并或发布。

## 16. 证据、限制和参考资料

- **主要证据：** 上传包 commit `f3d1e99f6b81ed0b163365e390c9a1ba84471f64`；`src/app-server-client.ts`、`src/mcp-server.ts`、`src/config.ts`、`src/hook-guard.ts`、`skills/codex-orchestrator/SKILL.md`、`rules/AGENTS.md`、`scripts/test-e2e.mjs`、`src/protocol/v2/*.ts`。
- **本轮测试：** 运行原包 dist 对应的 `node scripts/test-e2e.mjs unit`，Suite 1 Hooks 和 Suite 2 Mock Approvals / Plan Choice / Sliced Wait / Attach & PID Cleanup 均 PASS。本次未重编译 TypeScript，未执行真实 Codex Live E2E；不证明真实模型、网络恢复、Windows IPC 或新架构已验证。
- **官方参考：** [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)、[App Server 源码入口](https://github.com/openai/codex/tree/main/codex-rs/app-server)、第 6.1 节具体文件。官方 main 文件链接已用于前次对照，本轮重新访问了 codex.mjs、broker-lifecycle.mjs 和 tracked-jobs.mjs；App Server 源码入口本轮未成功加载，接口类型以用户上传包为主要依据。实施前应固定并核验真实支持版本。
- **历史约束：** 前次 OpenViking 检索中的 `codex会话重置诊断.md`、`codex_orchestrator_installed.md` 支持保留历史 Thread、避免无响应时擅自 reset、Windows 路径适配的设计背景。本设计不是已确认的正式共享决策；未写入正式知识库。
- 本文件是待实施技术规格，未修改或重新打包原插件；示例状态、schema、接口名、版本计划和阈值属于设计建议，实际实现需验证并记录偏差。

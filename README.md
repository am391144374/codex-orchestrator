# Codex Orchestrator

面向 **Antigravity** 的多角色 Codex 编排插件。由 Antigravity 担任统一的需求对齐、方案收敛与验收网关（Tech Lead & Acceptance Gate），将重型代码调研、多文件实现与独立代码审查委派给持久化的 **Codex App Server** 角色线程，在保持 Prompt Cache 复用与交互可控的同时，降低主会话上下文膨胀。

## 核心特性

- **多角色持久线程**：内置 `dev`（实现）、`review`（只读独立审查）、`research`（只读调研）角色，各角色维护独立的 Codex Thread，避免调研、开发与审查互相污染上下文。
- **瘦协调器与零轮询唤醒**：
  - 通过 `context_files` 按文件路径传参，避免在 Prompt 中粘贴大段源码或日志。
  - 支持 `async: true` 异步提交，返回 `waitCommand`（`dist/wait-job.js`）。后台命令通过本地 Socket 等待任务完成、失败或需要交互，默认无超时，等待期间不轮询。
  - 超长输出默认压缩并持久化落盘（`outputTruncated: true` + `fullOutputPath`），可按需通过 `codex_result(full=true)` 读取完整内容。
- **交互审批与安全门禁**：
  - 完整承接 Codex 原生交互请求（命令审批、文件变更审批、权限授予、用户输入、Elicitation）。
  - 通过 `SessionStart` / `PreInvocation` / `PreToolUse` Hooks 自动注入会话标识并拦截主会话直接改写工作区代码（Markdown 文档 `.md` / `.mdx` / `.markdown` 仍允许直接编辑）。
- **工程收敛与可选受管模式**：支持任务契约版本管理（`set_contract`）、审查缺陷裁决（`adjudicate`）、改动范围与指纹校验（`verify_scope`）、多任务切换及可选的自适应路由与共享 Broker。
- **幂等、并发与故障恢复**：
  - 支持 `request_id` + payload 哈希幂等重试，冲突时返回 `IDEMPOTENCY_CONFLICT`。
  - 同一会话内跨角色串行（`CONVERSATION_BUSY`），同一线程独占（`THREAD_BUSY`）；**不同会话可在同一工作区根目录并发运行**（适合各会话使用独立 `git worktree` 并行开发）。
  - 基于文件锁与原子写持久化会话绑定与任务状态，支持进程重启后读取结果、死进程锁自动回收以及 `DISPATCH_UNKNOWN` 安全对账。

## 架构概览

```mermaid
flowchart LR
    U[用户] --> AGY[Antigravity 主会话<br/>规划 / 决策 / 验收]
    AGY -->|Hooks 注入与写保护| H[hook-guard.js]
    AGY -->|MCP Tool Calls| MCP[MCP Server<br/>可选 Broker 模式]
    MCP <-->|JSON-RPC stdio| APP[Codex App Server]
    MCP <-->|原子快照 + 文件锁| STORE[(~/.codex-orchestrator-data<br/>config.json / state.json)]
    APP --> DEV[dev 线程<br/>代码实现与修复]
    APP --> REV[review 线程<br/>只读独立审查]
    APP --> RES[research 线程<br/>只读调研分析]
```

## 快速开始

### 前置要求

- **Node.js** 22+ 与 **pnpm**
- 已安装并完成登录认证的 **Codex CLI**（支持 `codex app-server`）
- **Antigravity**（IDE 或 CLI）

### 1. 克隆并构建

```bash
git clone <your-repo-url> codex-orchestrator
cd codex-orchestrator
pnpm install
pnpm build
```

### 2. 配置插件（可选自定义路径）

默认 `hooks.json` 与 `mcp_config.json` 已使用 `node`、`${PLUGIN_ROOT}` 和 `codex`（从 `PATH` 查找）。若你的 GUI 环境未包含 Node.js（如 nvm）或 Codex 所在目录，可将以下配置中的 `node` 和 `CODEX_BIN` 改为绝对路径：

```json
{
  "mcpServers": {
    "codex-orchestrator": {
      "command": "node",
      "args": [
        "${PLUGIN_ROOT}/dist/mcp-server.js"
      ],
      "env": {
        "CODEX_BIN": "codex"
      }
    }
  }
}
```

### 3. 启用与使用

在 Antigravity 中加载插件后，可直接通过对话委派任务，或使用 `codex_session(action="enable")` / `codex_config` 管理启用状态与默认模型。建议先运行 `codex_models` 查看当前 Codex 环境可用模型，再用 `codex_config(action="set_role", ...)` 配置各角色模型。

## 内置角色与默认分工

| 角色 | 职责定位 | 默认沙箱策略 | 默认审批策略 |
| :--- | :--- | :--- | :--- |
| `dev` | 编码实现、测试调试、按裁决修复缺陷 | `danger-full-access` | `untrusted` |
| `review` | 只读独立代码审查、输出结构化缺陷 | `read-only` | `never` |
| `research` | 只读代码库调研与技术分析 | `read-only` | `never` |

> 各角色的 `model`、`reasoningEffort`、`sandbox`、`approvalPolicy` 均可通过 `codex_config` 工具动态调整，并持久化至 `config.json`。

## MCP 工具一览

除全局工具 `codex_models` 与 `codex_config` 外，其余工具均需显式传入当前会话的 `conversation_id`（`PreToolUse` Hook 也会在宿主提供上下文时自动补全或校正）。

| 工具 | 作用 |
| :--- | :--- |
| `codex_turn` | 向指定角色（默认 `dev`）派发任务；支持 `context_files`、`request_id`、`async: true` 与 `timeout_sec`。 |
| `codex_review` | 在只读 `review` 线程中发起独立审查（支持 `custom` / `uncommittedChanges` / `baseBranch` / `commit` 目标）。 |
| `codex_reply` | 响应挂起的交互请求（`awaiting_interaction`），提交审批决定、权限授予或用户选择。 |
| `codex_session` | 管理会话生命周期与可选受管工作流（见下表）。 |
| `codex_steer` | 向已确认处于活跃状态的 Turn 追加纠偏指令（需提供 `expected_turn_id` 与 `request_id`）。 |
| `codex_result` | 读取已记录的任务结果；支持默认摘要或 `full: true` 读取完整输出。 |
| `codex_models` | 查询当前 Codex App Server 支持的模型列表。 |
| `codex_config` | 查看或更新全局配置、角色默认参数、启用工作区白名单、高风险命令正则与实验特性开关。 |

### `codex_session` 常用动作

- **基础会话管理**：`enable` / `disable`（启停当前会话编排）、`status`（查看角色绑定、Token 用量与挂起交互）、`wait`（同步等待切片，默认 60s，上限 90s）、`interrupt`（按用户要求中断任务）。
- **线程绑定管理**：`attach`（绑定已有 Codex 线程，校验归属、空闲态、工作区与配置）、`fork`（基于现有角色线程派生子线程）、`reset`（需 `confirm_reset: true`，解绑空闲角色槽位但保留历史线程与结果）。
- **可选受管验收**：`set_contract`（注册/升级任务契约与工作区基线）、`adjudicate`（记录审查发现裁决 `ACCEPT` / `REJECT` / `DEFER` / `NEEDS_EVIDENCE`）、`verify_scope`（核对当前 diff 是否超出预期范围）、`list_tasks` / `switch_task` / `update_task` / `close_managed`。

## 并发模型与故障恢复

### 并发与幂等语义

- **幂等提交**：为每次新意图分配唯一的 `request_id`；重试时复用相同 `request_id` 与负载可安全重放，负载变化则返回 `IDEMPOTENCY_CONFLICT`。`fork` / `attach` 同样支持会话级 `request_id`。
- **锁边界**：
  - `THREAD_BUSY`：目标线程或角色槽位已有活跃/保留中的任务或绑定变更。
  - `CONVERSATION_BUSY`：同一会话内已有其他角色在运行（单会话同时最多一个活跃 Turn，防止 Dev 与 Review 并发冲突）。
  - **跨会话并发**：不设置全局工作区排他锁；不同会话即使打开同一个仓库根目录（例如各自在独立的 `git worktree` 中工作），也可以并发执行任务与绑定操作。

### 不确定派发与异常恢复

- **`DISPATCH_UNKNOWN`**：表示请求可能已发往 Codex App Server 但尚未收到确认。请保留原 `job_id` 与 `request_id`，在所属会话窗口中通过 `codex_session(action="wait")` 或 `codex_result` 对账，不要盲目重发或重置。
- **后台等待**  在原会话后台执行返回的 `waitCommand`。命令通过 `--data-dir` 定位任务快照，已有结果可直接读取。运行中的任务通过 Unix Domain Socket 或 Windows 命名管道连接到负责该任务的 MCP 或 Broker。连接意外断开时重新核对快照，仍在运行时最多重连一次。若返回 `DISPATCH_UNKNOWN`，保留原任务 ID 并按上面的步骤对账。
- **存储短暂不可用**：若终端落盘或目录 `fsync` 失败，恢复存储访问后在原会话窗口重试 `wait` / `result` 即可补齐落盘。
- **锁清理与备份**：记录了已退出进程 PID 的快照锁会自动回收；无归属锁或损坏的 JSON 请先备份原文件并确认相关 MCP / Codex 进程状态后再手动恢复。
- **跨版本升级与旧版迁移**：在升级或回滚前，请先等待活跃任务结束并停止所有共用同一数据目录的 MCP 与 App Server 进程，同时备份数据目录。若存在历史 `conversations.default` 绑定，可在所有写入进程停止后，先核验并迁移至真实 `conversationId` 再重启。

## 配置与环境变量

数据目录按以下优先级解析，内部存放 `config.json` 与 `state.json`：

1. `CODEX_ORCHESTRATOR_DATA_DIR`
2. `PLUGIN_DATA`
3. `~/.codex-orchestrator-data`（默认）

| 环境变量 | 说明 |
| :--- | :--- |
| `CODEX_BIN` | Codex 可执行文件路径（默认 `/usr/local/bin/codex`）。 |
| `CODEX_APP_SERVER_CMD` | 覆盖启动 App Server 的命令（默认读取 `CODEX_BIN`）。 |
| `CODEX_APP_SERVER_ARGS` | JSON 数组格式，自定义传递给 App Server 的启动参数。 |
| `CODEX_ORCHESTRATOR_DATA_DIR` | 自定义状态与配置存储目录。 |
| `CODEX_ORCHESTRATOR_EVENT_DIR` | 指定长文本输出文件目录，保留原环境变量名。 |
| `CODEX_ORCHESTRATOR_USE_BROKER` | 设为 `1` 时启用本地 Broker 复用模式。 |
| `CODEX_ORCHESTRATOR_BROKER_SOCKET` | 显式指定 Broker 通信 Socket / 命名管道路径。 |
| `CODEX_ORCHESTRATOR_RPC_TIMEOUT_MS` | 自定义单次 App Server RPC 超时时间（毫秒）。 |

## 本地开发与验证

```bash
pnpm install
pnpm build
npm test
agy plugin validate .
```

- **离线回归测试（`npm test`）**：完全离线运行，基于 `scripts/mock-app-server.mjs` 与临时工作区执行，涵盖 Hooks、审批交互、存储与传输故障恢复、收敛规则、受管验收、多任务/Broker 以及 12 组可靠性测试，不产生任何上游 API 请求。
- **手动真机 E2E（可选）**：仅限手动发布前验证，需显式开启 `--allow-live` 或 `CODEX_ORCHESTRATOR_ALLOW_LIVE=1`：

```bash
node scripts/test-e2e.mjs live --allow-live \
  --codex-bin /path/to/codex \
  --expected-version <codex-version>
```

- **协议类型更新**：若升级了本机 Codex CLI 协议版本，可重新生成 TypeScript 协议定义：

```bash
pnpm run generate-protocol
pnpm build
```

## 目录结构

```text
.
├── src/                      # TypeScript 源码（MCP Server、App Server 客户端、存储锁、受管验收、Broker、Hooks）
├── dist/                     # 编译产物
├── skills/codex-orchestrator/# Antigravity 编排工作流 Skill（SKILL.md）
├── rules/AGENTS.md           # 编排角色分工与收敛规则
├── scripts/                  # Mock App Server、单元/可靠性/故障恢复/受管模式测试脚本
├── docs/                     # 设计文档与验证记录
├── hooks.json                # Antigravity Hooks 配置
├── mcp_config.json           # MCP Server 启动配置
├── plugin.json               # Antigravity 插件清单
└── LICENSE                   # MIT 开源协议
```

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。

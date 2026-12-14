# Codex Orchestrator

面向 **Antigravity（AGY）和 Pi** 的 Codex 任务管理工具。两种宿主可共用一个独立 Broker，通过持久化的 Codex App Server 线程执行调研、开发与审查。每个会话独立接收任务结果和审批请求。

## 从 GitHub 安装 Pi 插件

macOS Apple Silicon 和 Windows x64 共用同一份插件。请先安装 Git、Pi 和 Codex CLI，并运行 `codex login` 完成登录。Pi 1.7.0 需要 Node.js 22.19 或更新版本。安装插件无需安装 AGY、单独配置 MCP 或手动编译。

**macOS 终端**

```bash
pi install git:github.com/am391144374/codex-orchestrator
pi list
```

**Windows PowerShell**

```powershell
pi.cmd install git:github.com/am391144374/codex-orchestrator
pi.cmd list
```

如果使用原生 `pi.exe`，将 `pi.cmd` 换成 `pi.exe`。安装后重新打开 Pi，或在当前会话执行 `/reload`。输入 `/codex-jobs`，看到当前会话的任务列表或未结束任务数，即表示插件已加载。

## 核心特性

- **多角色持久线程**：内置 `dev`（实现）、`review`（只读独立审查）、`research`（只读调研）角色，各角色维护独立的 Codex Thread，避免调研、开发与审查互相污染上下文。
- **瘦协调器与零轮询唤醒**：
  - 通过 `context_files` 按文件路径传参，避免在 Prompt 中粘贴大段源码或日志。
  - Pi 原生扩展自动订阅任务事件。AGY 通过原生 MCP 后台任务接收完成、失败、中断和交互通知。等待期间不轮询，也无需在 AGY 沙箱中启动 Shell 监听脚本。
  - 超长输出默认压缩并持久化落盘（`outputTruncated: true` + `fullOutputPath`），可按需通过 `codex_result(full=true)` 读取完整内容。
- **交互审批与安全门禁**：
  - 完整承接 Codex 原生交互请求（命令审批、文件变更审批、权限授予、用户输入、Elicitation）。
  - AGY 通过 `SessionStart` / `PreInvocation` / `PreToolUse` Hooks 自动注入会话标识并拦截主会话直接改写工作区代码（Markdown 文档 `.md` / `.mdx` / `.markdown` 仍允许直接编辑）。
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
    AGY -->|MCP Tool Calls| MCP[MCP Server]
    U --> PI[Pi 主会话]
    PI <-->|原生工具与 Socket 通知| B[共享 Broker]
    MCP <-->|本地 IPC| B
    B <-->|JSON-RPC stdio| APP[Codex App Server]
    B <-->|原子快照 + 文件锁| STORE[(config.json / state.json)]
    B <-->|SSE 进度与配置接口| UI[桌面客户端 / 浏览器]
    APP --> DEV[dev 线程<br/>代码实现与修复]
    APP --> REV[review 线程<br/>只读独立审查]
    APP --> RES[research 线程<br/>只读调研分析]
```

## 快速开始

### 前置要求

- **Node.js** 22+（从源码构建时另需 **pnpm**）
- 已安装并完成登录认证的 **Codex CLI**（支持 `codex app-server`）
- **Pi** 或 **Antigravity**（IDE 或 CLI），可单独安装

### 从本地目录安装 Pi 插件（可选）

如果已经从 GitHub 安装，请跳过此步。要使用本地源码，请进入包含 `pi/index.js` 和 `dist/` 的仓库根目录，按平台执行以下命令。

**macOS 终端**

```bash
pi install "$PWD"
pi list
```

**Windows PowerShell**

```powershell
pi.cmd install (Get-Location).Path
pi.cmd list
```

本地安装会引用当前目录，请保留它。卸载时在同一目录执行 `pi remove "$PWD"`（macOS）或 `pi.cmd remove (Get-Location).Path`（Windows）。

### 在 Pi 中使用

Windows 使用本地命名管道，无需 WSL。`CODEX_BIN` 可指向原生 `codex.exe` 或官方 npm 安装的 `codex.cmd`。后者通过 Node 直接运行相邻安装目录中的 `@openai/codex/bin/codex.js`。macOS 使用 Unix Socket，从 Finder 打开监控时也会为 Codex 补充当前 Node 可执行文件的目录。

首次接入时，如果 Pi 的 `mcp.json` 已经配置了同名 MCP，建议停用该条目。原生扩展会阻止旧的 `mcp__codex_orchestrator__*` 调用，避免重复派发。AGY 继续使用自己的 MCP 与 Hooks。已有 Broker 需要先升级，详见下文。

- 在 Pi 中输入“委派 Codex 的 research 角色只读调研当前仓库的启动入口，完成后总结”。扩展为 `codex_turn`、`codex_review` 自动绑定当前会话和目录，强制异步派发。等待期间只保留本地 Socket，不执行后台命令、不轮询、不调用模型。完成、失败或中断时以 `followUp` 通知原会话，Pi 空闲后继续推理。可用 `codex_result` 读取结果。
- 可用 `codex_session` 管理合同、查看状态或中断任务，`codex_steer` 补充说明，`codex_models` 和只读的 `codex_config` 查询配置。Pi 不提供模型可直接调用的 `codex_reply`。Codex 发出的命令与文件审批请求均由 Pi 用户交互处理，AGY 的低风险自动批准开关仅适用于 AGY。实际是否发起审批仍由 Codex 角色的沙箱与审批策略决定。
- 选择题、命令、文件、额外权限等请求会弹出原生对话框。取消选择会保留请求。`/codex-reply` 重新打开交互，`/codex-jobs` 显示最近任务并恢复等待。无交互界面时请在交互式 Pi 中恢复原会话。秘密输入问题不会通过普通文本框收集，无法继续时请中断任务。
- 切换会话或退出只关闭本地订阅。恢复保存的原会话会重新连接未结束任务，并根据当前分支中的回执补发遗漏的结果。`--no-session` 无法跨进程恢复。Broker 异常退出时若返回 `DISPATCH_UNKNOWN`，请保留任务 ID 并核对结果，扩展不会自动重派。
- 当前会话有 Codex 写任务运行时，Pi 的 `write`、`edit` 会被拦截。此保护不覆盖任意 Shell 命令或其他进程。已有 `/dev-flow` 和子代理的编排方式保持原样。

### 从源码构建（开发时使用）

```bash
git clone https://github.com/am391144374/codex-orchestrator.git
cd codex-orchestrator
pnpm install
pnpm build
```

### 在 Antigravity 中配置插件

默认 `hooks.json` 与 `mcp_config.json` 已使用 `node`、`${PLUGIN_ROOT}` 和 `codex`（从 `PATH` 查找）。若你的 GUI 环境未包含 Node.js（如 nvm）或 Codex 所在目录，可将以下配置中的 `node` 和 `CODEX_BIN` 改为绝对路径：

```json
{
  "mcpServers": {
    "codex-orchestrator": {
      "command": "node",
      "args": [
        "${PLUGIN_ROOT}/dist/mcp-server.js"
      ],
      "timeoutSeconds": -1,
      "tools": {
        "codex_turn": { "eager": true, "background": "always" },
        "codex_review": { "eager": true, "background": "always" },
        "codex_reply": { "eager": true, "background": "always" },
        "codex_watch": { "eager": true, "background": "always" }
      },
      "env": {
        "CODEX_ORCHESTRATOR_AGY_NATIVE": "1",
        "CODEX_BIN": "codex",
        "CODEX_ORCHESTRATOR_USE_BROKER": "1"
      }
    }
  }
}
```

### AGY 原生事件唤醒

新版模板将派发、审查、审批回复和恢复订阅配置为 [AGY 原生 MCP 后台工具](https://antigravity.google/docs/mcp/)。旧安装请一起更新上面的 `tools`、`timeoutSeconds`、`env` 及插件 Hooks，保留本机的 Node 和 Codex 路径。任务结束后再升级共享 Broker，重新启动 AGY，并确认工具列表出现 `codex_watch`。

1. AGY 调用 `codex_turn` 或 `codex_review` 后即可结束当前轮次。宿主负责后台任务，插件的 MCP 进程将请求异步交给 Broker 并订阅对应任务的 Socket。完成、失败、中断或等待审批时，MCP 返回结果，AGY 负责恢复原会话。
2. 需要用户操作时，AGY 用 `ask_question` 展示选项。提交 `codex_reply` 后自动等待下一次交互或最终结果。无需设置 `async`、`timeout_sec` 或执行 `waitCommand`。
3. 取消 AGY 后台任务或关闭窗口仅会断开监听。重新打开原会话后，先查一次 `codex_session(action="status")`，根据 `activeJobs` 和 `recentJobs` 找回任务 ID。已有待审批事项时优先处理。确认原监听已丢失且任务仍在运行时，调用一次 `codex_watch(conversation_id=..., job_id=...)`。已结束的任务用 `codex_result` 读取。停止 Codex 执行需要单独使用 `interrupt`。

`timeoutSeconds: -1` 按 AGY 的服务器级配置同时关闭该 MCP 的连接、工具列表和工具调用超时。插件内部的派发、连接检查仍有超时限制，等待事件本身没有截止时间。仅在支持原生后台工具的宿主上启用这组配置。通用 MCP 安装保留原来的 8 个工具和命令行等待方式。Pi 扩展直接使用 Broker，不读取这份 AGY 配置。

### 启用 Antigravity 插件

在 Antigravity 中加载插件后，可直接通过对话委派任务，或使用 `codex_session(action="enable")` / `codex_config` 管理启用状态与默认模型。建议先运行 `codex_models` 查看当前 Codex 环境可用模型，再用 `codex_config(action="set_role", ...)` 配置各角色模型。

### 打开 Codex Monitor

在仓库根目录完成构建后，按需选择一个入口。

| 命令 | 用途 |
| --- | --- |
| `pnpm monitor` | 在默认浏览器中打开本机监控面板。 |
| `pnpm desktop` | 使用 Rust、Tao 和 Wry 启动独立窗口。需要 Rust 工具链及系统 WebView。 |
| `pnpm desktop:mac` | 在 macOS 上生成 `desktop/target/release/Codex Monitor.app`。采用本地签名，运行时仍需本机 Node.js 22+ 和 Codex。 |
| `pnpm desktop:win` | 构建 Windows x64 便携包，输出到 `desktop/target/<目标平台>/release/Codex-Monitor-windows-x64.zip`。 |

AGY 模板已启用共享 Broker，旧安装需在 MCP 的 `env` 设置 `CODEX_ORCHESTRATOR_USE_BROKER=1`。Pi 原生扩展默认使用 Broker。可用 `codex_session(action="status")` 返回的 `host`、`statePath` 核对宿主和数据目录。若设置自定义 Socket，请确保各入口一致。

- 第一个调用方启动 Broker，后续窗口共用。仅首次打开面板时监听 `127.0.0.1` 的随机端口，通过本地 IPC 取得访问凭据。请从启动器打开，避免分享启动链接。关闭窗口不会中断任务。升级前等待任务结束并正常停止旧 Broker。
- 任务监控通过 SSE 接收当前 Broker 的事件。仅展示命令类别、文件名、计划步骤状态和用量等摘要，隐藏原始参数、提示词和消息正文。每个任务最多显示 60 条最近动态，重启后只从快照恢复历史结果摘要。独立 MCP 的在途任务不会被接管。
- 模型与路由页可读取 Codex 模型目录，按角色保存模型与强度，或设置简单、常规、复杂三级覆盖。仅显式传入 `risk_tier` 或受管任务有分级时命中规则。已有线程保留绑定模型，普通轮次可以覆盖强度。配置保存到共享的 `config.json`，页面无法执行命令、审批或修改沙箱权限。

### 推理强度与运行环境

打开「模型与路由」后，角色和难度的推理强度选项来自当前 Codex 的模型目录。部分模型支持 `max`、`ultra` 或 `persistent`。切换模型时，原强度若不再受支持，页面会保留原值并提示重新选择。选择「模型默认」可清除角色的强度覆盖，MCP 对应 `reasoning_effort: null`。自定义模型缺少目录信息时显示常用档位。

难度路由继承模型时，列表会汇总模型目录里的档位。可通过路由预览检查具体角色。显式请求扩展档位时，派发端会对照实际模型，模型目录明确不支持时返回 `UNSUPPORTED_REASONING_EFFORT`。监控显示传给 App Server 的档位，具体模型请求由 Codex 转换。

页面底部的「运行环境」显示 Broker 连接的 App Server 版本、启动路径和插件协议版本。版本信息来自握手，点击「读取模型」可刷新。版本不同仍可能正常通信。升级 CLI 后，已运行的 Broker 可能仍连接旧进程，请在任务结束后重启 Broker 并重新打开监控窗口。

### 选择模型速度

进入「模型与路由」或「开发流程」时，面板会读取一次本机模型目录。可用「读取模型」刷新。速度独立于推理强度，优先级为流程阶段、已启用的难度路由、角色默认值、Codex 线程设置。

| 速度 | 效果 |
| --- | --- |
| 继承 | 跟随上一级。所有层都继承时沿用 Codex 线程设置。 |
| 标准 | 强制标准速度，即使上一级已启用 Fast。 |
| Fast | 请求 `priority`。 |
| UltraFast | 请求 `ultrafast`，仅部分模型可用。 |

调研、开发和修复通过 `turn/start.serviceTierForTurn` 指定本轮速度。原生审查使用独立的模型和速度线程。监控显示请求档位，实际处理速度和额度消耗以服务商为准。模型未声明支持请求的加速档位时，派发会返回 `UNSUPPORTED_SERVICE_TIER`。请选择该模型支持的档位或切换为标准。

MCP 可通过 `codex_models` 查看 `serviceTiers`。角色配置示例为 `codex_config(action="set_role", role="dev", service_tier="priority")`。用 `default` 关闭加速，`inherit` 清除角色覆盖。难度配置使用 `routing_tiers.normal.serviceTier`，流程模式使用 `serviceTiers` 对象，键为 `research`、`implement`、`review`、`fix`。难度和流程省略速度字段即可继承。

### Windows x64 使用方式

完整解压 ZIP，保留同目录的资源和 DLL，双击 `Codex Monitor.exe`。需要 Windows 10/11 x64、[WebView2 Evergreen Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)、PATH 中的 Node.js 22+ 和已登录的 Codex CLI。支持 PATH 中的 `codex.exe` 和 npm 全局安装的 `@openai/codex`。自定义路径可将 `CODEX_BIN` 指向原生 exe。应用和 AGY 通过同一数据目录确定 Windows 命名管道。WebView2 缓存位于 `%LOCALAPPDATA%\Codex Monitor\WebView2`。

在 Windows 上从源码打包需要 Rust MSVC x64、Visual Studio C++ 构建工具、Windows SDK 和系统 tar。安装项目依赖后运行 `pnpm desktop:win`。macOS 交叉打包需要 Rust 的 `x86_64-pc-windows-gnu` 目标、cargo-zigbuild、Zig、LLVM 工具和 bsdtar。GNU 包附带 WebView2Loader.dll，MSVC 静态链接加载器。打包后运行 `pnpm test:desktop:win` 可核对 PE 架构，并在隔离目录使用包内 Node 脚本验证面板、模拟派发和结果读取。

### 为当前会话选择流程

| 宿主 | 什么时候选 | 如何切换 |
| --- | --- | --- |
| Pi | 新建交互会话后、首次输入前，终端显示选择框 | 输入 `/codex-flow`，底部显示当前模式 |
| AGY | 输入首个委派需求后，主模型根据 SessionStart 提示调用 `ask_question` | 告诉 AGY “切换本会话的 Codex 流程” |

可选「智能编排」、任意已保存的模式或「关闭流程」。Pi 选中后可预览简单、常规和复杂任务的阶段、角色、模型、推理强度、速度和审批策略。AGY 可通过 `codex_session(action="workflow_options")` 获取同一份预览。Pi 选择器和难度估算均在本地运行。AGY 的启动 Hook 只注入提示，选择框依赖主模型调用工具。

- 默认仅对当前会话生效。「记住此项目」让同一宿主在相同工作目录下新开的窗口直接使用该流程。Pi 可再次选择并清除项目偏好，AGY 可在对话中要求忘记此项目的偏好。
- Monitor → 开发流程 → 启动偏好可分别设置 Pi、AGY 是否询问及默认流程，还可设置恢复会话、记住项目和显示提示。修改后点击「保存流程」。已有合同固定使用登记时的快照，切换仅影响后续新任务。新任务依次采用会话选择、该宿主的项目偏好、宿主默认和全局默认。
- Pi 按 Esc 暂缓首次选择后，运行 `/codex-flow` 继续。待选期间 Broker 拒绝新的委派和合同登记，仍可读取结果、答复审批和中断已有任务。恢复会话默认沿用已选模式。已删除的模式需要重新选择。
- Pi 的 RPC、非交互模式和可识别的子代理跳过启动选择。AGY 的 Hook 并不保证传入交互模式或父会话信息。对 `agy -p`、无人值守脚本或未标识的子代理，请在启动进程前设置 `CODEX_ORCHESTRATOR_SKIP_PICKER=1`，或在面板中关闭相应宿主的「新会话询问」。该开关不会清除已在等待选择的会话。

### 配置开发流程

在「开发流程」中选择固定模式或按难度自动选择。可新增、复制、重命名、删除自定义模式，修改难度映射后点击「保存流程」。全局默认值为「关闭流程」，新交互会话默认询问。启用流程后，开发任务必须通过 `codex_session(action="set_contract")` 登记。宿主按返回的流程派发各阶段，Broker 负责校验阶段、模型绑定和轮数。面板显示任务采用的模式、当前阶段和已用次数。

| 默认映射 | 模式 | 先调研 | 审查上限 | 修复上限 |
| --- | --- | --- | --- | --- |
| 简单 | 快速交付 | 否 | 0 | 0 |
| 常规 | 标准开发 | 否 | 2 | 1 |
| 复杂 | 先调研再开发 | 是 | 3 | 2 |

- 自动选择优先使用 `risk_tier`。未指定时，本地根据目标、预期范围和验收项估算。权限、迁移、并发等高风险关键词或范围、验收项任一达到 5 项时按复杂处理。单个 md、txt、rst 文档且验收项不超过 2 项的低风险修改可判为简单，其余默认常规。无需额外模型请求。
- 可为调研、开发、审查、修复分别指定模型，留空时沿用分级路由和角色默认值。流程按角色与模型复用独立线程。切换模型时宿主需要提供必要上下文。
- 关闭审查对应 `maxReviews=0`，验收证据仍须有效。开启后初审和复审均计数，修复前需要留出一次复审。每次派发修复算一轮，重复请求和派发前被拒的作业不重复计数。达到上限仍有未解决项时停下处理。阻断项裁决仍需用户确认。
- `codex_config(action="get")` 返回 `config.workflows`。使用 `set_workflows` 一次保存 `selection`（off、auto 或模式 ID）、`byTier`、`profiles` 和可选的 `startup`。登记时通常省略 `workflow_id`，指定值与会话或项目选择冲突时须先切换流程。每个合同版本固定所选模板和难度，`codex_session(action="status")` 的 `managed.workflow` 返回该版本的配置、已用轮数及下一步建议。

## 内置角色与默认分工

| 角色 | 职责定位 | 默认沙箱策略 | 默认审批策略 |
| :--- | :--- | :--- | :--- |
| `dev` | 编码实现、测试调试、按裁决修复缺陷 | `danger-full-access` | `untrusted` |
| `review` | 只读独立代码审查、输出结构化缺陷 | `read-only` | `never` |
| `research` | 只读代码库调研与技术分析 | `read-only` | `never` |

> 各角色的 `model`、`reasoningEffort`、`sandbox`、`approvalPolicy` 均可通过 `codex_config` 工具动态调整，并持久化至 `config.json`。

## MCP 工具一览

AGY 的 MCP 调用中，除全局工具 `codex_models` 与 `codex_config` 外，其余工具均需显式传入当前会话的 `conversation_id`（`PreToolUse` Hook 也会在宿主提供上下文时自动补全或校正）。

| 工具 | 作用 |
| :--- | :--- |
| `codex_turn` | 向指定角色（默认 `dev`）派发任务，支持 `context_files` 和 `request_id`。AGY 原生模式自动后台执行。 |
| `codex_watch` | 仅在 AGY 原生模式提供。按会话和任务 ID 恢复监听，无需重新派发。 |
| `codex_review` | 在只读 `review` 线程中发起独立审查（支持 `custom` / `uncommittedChanges` / `baseBranch` / `commit` 目标）。 |
| `codex_reply` | 响应挂起的交互请求（`awaiting_interaction`），提交审批决定、权限授予或用户选择。 |
| `codex_session` | 管理会话生命周期与可选受管工作流（见下表）。 |
| `codex_steer` | 向已确认处于活跃状态的 Turn 追加纠偏指令（需提供 `expected_turn_id` 与 `request_id`）。 |
| `codex_result` | 读取已记录的任务结果；支持默认摘要或 `full: true` 读取完整输出。 |
| `codex_models` | 查询当前 Codex App Server 支持的模型列表。 |
| `codex_config` | 查看或更新全局配置、角色默认参数、启用工作区白名单、高风险命令正则与实验特性开关。 |

### `codex_session` 常用动作

- **会话流程**　`status.workflowChoice` 显示选择、来源和待选状态。AGY 在用户明确选择后调用 `set_workflow`，传入 `workflow_id`、`confirm_workflow=true` 和 `workflow_scope`（默认 `session`，记住项目用 `project`，清除项目偏好用 `forget`）。Pi 仅通过交互命令修改。

- **基础会话管理**：`enable` / `disable`（启停当前会话编排）、`status`（查看角色绑定、Token 用量与挂起交互）、`wait`（通用 MCP 兼容模式的同步等待切片，默认 60s，上限 90s）、`interrupt`（按用户要求中断任务）。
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

- **`DISPATCH_UNKNOWN`**：表示请求可能已发往 Codex App Server 但尚未收到确认。请保留原 `job_id` 与 `request_id`，在所属会话窗口中通过 `codex_session(action="status")` 和 `codex_result` 对账，不要盲目重发或重置。
- **通用 MCP 兼容模式**  未开启 AGY 原生模式时，可传入 `async: true` 并在有权限连接本地 Socket 的终端执行返回的 `waitCommand`。命令通过 `--data-dir` 定位任务快照，已有结果可直接读取。运行中的任务通过 Unix Domain Socket 或 Windows 命名管道连接到负责该任务的 MCP 或 Broker。连接意外断开时重新核对快照，仍在运行时最多重连一次。若返回 `DISPATCH_UNKNOWN`，保留原任务 ID 并按上面的步骤对账。
- **存储短暂不可用**：若终端落盘或目录 `fsync` 失败，恢复存储访问后在原会话窗口重试 `wait` / `result` 即可补齐落盘。
- **锁清理与备份**：记录了已退出进程 PID 的快照锁会自动回收；无归属锁或损坏的 JSON 请先备份原文件并确认相关 MCP / Codex 进程状态后再手动恢复。
- **跨版本升级与旧版迁移**：在升级或回滚前，请先等待活跃任务结束并停止所有共用同一数据目录的 MCP 与 App Server 进程，同时备份数据目录。若存在历史 `conversations.default` 绑定，可在所有写入进程停止后，先核验并迁移至真实 `conversationId` 再重启。

## 配置与环境变量

AGY、Pi、桌面端和独立运行的 `node dist/broker.js` 使用相同的目录选择规则。`config.json` 存放共享配置，`state.json` 记录任务、合同与线程绑定，`outputs/` 保存长文本副本。

1. 显式设置的 `CODEX_ORCHESTRATOR_DATA_DIR` 优先，其次是指向自定义路径的 `PLUGIN_DATA`。如需覆盖，请为所有入口设置相同目录。
2. 依次查找已有配置、状态、Broker Socket 或状态锁的 `~/.codex-orchestrator/`、`~/.gemini/antigravity-cli/plugin_data/codex-orchestrator/`、`~/.codex-orchestrator-data/`。AGY 自动注入的标准 `PLUGIN_DATA` 路径同样遵循此顺序。
3. 全新安装在 macOS 默认使用 `~/.codex-orchestrator/`，Windows 默认使用 `%USERPROFILE%\.codex-orchestrator\`。启动时不移动旧数据。多个历史目录不会自动合并。

AGY 保留原会话 ID，Pi 使用 `pi:<sessionId>`。`pi:` 前缀由 Pi 保留。线程绑定、合同、审批、结果与幂等请求按会话隔离。监控面板与模型配置由同一操作系统用户共享。宿主标签用于路由，无法防御具有同一用户文件和 Socket 访问权限的其他进程。

### 升级与可选离线迁移

Pi 在派发前核对 Broker 的宿主能力和数据目录。如果已有旧版 Broker，请先等待所有任务结束，关闭旧客户端，正常停止旧 Broker，并升级共用该目录的 AGY 和客户端。下一次从新版 Pi、AGY 或监控面板发起调用时自动启动新版 Broker。首个启动方的 Codex 路径与环境会被共用。

需要迁到独立目录时，先备份所有旧目录，确认没有运行中的宿主、Broker 或单独的 MCP，再在仓库根目录选择一个来源。

```bash
pnpm migrate:data --from agy           # 只预览
pnpm migrate:data --from agy --apply   # 来源也可选 legacy
```

`agy` 表示 AGY 标准目录，`legacy` 表示 `~/.codex-orchestrator-data/`。脚本校验并复制配置、状态文件，保留原始 ID、线程绑定和原目录。不会把旧 MCP 的无前缀会话猜测为某个新 Pi 会话。运行中的 Broker、未结束任务、未处理交互、待提交绑定、已有目标目录或自定义路径覆盖会阻止执行。长文本副本保留在原位置，可通过 `codex_result(full=true)` 重新读取持久化结果。回滚时先停止所有写入，备份新目录，再将各入口的 `CODEX_ORCHESTRATOR_DATA_DIR` 指回旧目录。迁移后的新增任务只保存在新目录。

### 环境变量

| 环境变量 | 说明 |
| :--- | :--- |
| `CODEX_BIN` | Codex 可执行文件路径。Unix 优先 `/usr/local/bin/codex`，缺失时使用 PATH 中的 `codex`，Windows 使用 `codex.exe`。 |
| `CODEX_APP_SERVER_CMD` | 覆盖启动 App Server 的命令（默认读取 `CODEX_BIN`）。 |
| `CODEX_APP_SERVER_ARGS` | JSON 数组格式，自定义传递给 App Server 的启动参数。 |
| `CODEX_ORCHESTRATOR_DATA_DIR` | 自定义状态与配置存储目录。 |
| `CODEX_ORCHESTRATOR_EVENT_DIR` | 指定长文本输出文件目录，保留原环境变量名。 |
| `CODEX_ORCHESTRATOR_USE_BROKER` | 设为 `1` 时按需启动并复用本地 Broker。删除该设置和 Socket 覆盖可恢复独立 MCP 模式。 |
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
- `pnpm test:compat` 在当前操作系统上测试 CLI 启动、跨宿主任务、真实 Pi 安装、监控和工作流。`pnpm test:platform` 同时覆盖两种系统的路径解析，并用当前平台的 IPC 机制执行任务。Windows 测试还会创建目录联接和模拟 npm 启动器。可设置 `PI_BIN` 指向 Pi 的 CLI JavaScript 入口。
- GitHub 的 `Pi and desktop compatibility` 工作流仅手动触发，分别在 macOS ARM64 和 Windows x64 上运行 `test:compat` 并构建对应的桌面包。Windows 包还会解压验证。此检查不包含桌面窗口交互或真实上游推理。
- `pnpm test:pi` 验证多宿主隔离、离线迁移、审批与恢复。`pnpm test:pi:install` 另需本机 Pi CLI，在临时目录用真实 `pi install` 和 RPC 测试跨进程恢复及回执去重，两个模型端均使用本地模拟服务。
- **手动真机 E2E（可选）**：仅限手动发布前验证，需显式开启 `--allow-live` 或 `CODEX_ORCHESTRATOR_ALLOW_LIVE=1`：

```bash
node scripts/test-e2e.mjs live --allow-live \
  --codex-bin /path/to/codex \
  --expected-version <codex-version>
```

- **协议类型更新**：当前协议已用 Codex CLI `0.177.4` 重新生成并核对，类型定义与 `0.177.3` 一致。重新生成时先用 `codex --version` 确认 PATH 中的版本，同时更新 `src/app-server-transport.ts` 中的 `CODEX_PROTOCOL_VERSION` 及对应测试。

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

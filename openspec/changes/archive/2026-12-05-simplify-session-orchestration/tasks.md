# Tasks

各项按当前工作区实现核验。已有实现满足场景时，复用已有用例或补齐缺失的回归覆盖后勾选。

## 1. 日常会话与完成职责

- [x] 1.1 精简 `rules/AGENTS.md` 和 Skill 首页，将受管操作和阶段 C 选项移入按需章节；用静态检查覆盖简单任务显式要求 Review、普通任务独立 Review、复杂任务先核验及定向修复的边界。
- [x] 1.2 在隔离 Mock 会话验证未受管的内联契约可以派发 Dev、执行 custom Review、裁决和返回证据，全程无需 `set_contract`、`switch_task`、`update_task`。

- [x] 1.3 在独立 Review 报告阻塞项时增加 AGY 裁决后的人工审核，覆盖等待批准、无阻塞照常验收和裁决变化后重新审核。规则静态检查及已安装插件严格校验通过。

## 2. 契约、幂等和裁决

- [x] 2.1 在契约登记事务核实版本、不可变内容和 `supersedes`；验证同内容重试、同版本冲突、缺失覆盖声明及 v1 → v2 → 迟到 v1，检查活动引用和已存历史。
- [x] 2.2 在请求幂等比较中涵盖显式 `risk_tier`，用新旧记录测试原样重读、路由冲突和未知 Job 重试，断言不会重复派发。
- [x] 2.3 将裁决和修复授权绑定实际 Review 目标，保留可重读的历史及阻塞项关闭依据；通过旧版本、迟到 Job、错误来源、同版本目标变化和重启重读用例。

## 3. 范围与验收证据

- [x] 3.1 核验 `workspace-scope` 的 Git 根目录及子目录换算；覆盖既有脏文件、新文件、重叠修改、未变化用户文件和旧指纹失效。
- [x] 3.2 让快照读取失败和扫描不完整可辨识；用受限非 Git 工作区和读取失败夹具验证 `mark_verified` 不能将不完整结果置为有效。
- [x] 3.3 在 Dev 报告校验中按契约 AC 核实状态、对应命令结果或人工证据；用 `NOT_RUN`、失败、无关命令、合理非适用项、可核验 diff 和证据过期分别断言结果。
- [x] 3.4 在 `update_task(phase="completed")` 合并使用上述证据和裁决；验证便笺直达完成、缺少必要 Review、未关闭阻塞项、活动或未知写入 Job 均被拦截，全部满足后可完成并重读。

## 4. 只读执行与可选 Broker

- [x] 4.1 核验研究任务使用绑定 Thread 的实际 sandbox；通过可写旧绑定、只读旧绑定和新只读 Thread 三组用例，并检查拒绝发生在 `turn/start` 之前。
- [x] 4.2 独立核验 Broker 启动和关闭时的端点所有权；用临时 socket 测试重复启动后原连接仍可用、确认陈旧后恢复、状态不明时保留及退出时路径已换主。

## 5. 离线集成验收

- [x] 5.1 用隔离状态目录验证旧 Job、旧裁决和已有 Thread 的兼容读取，覆盖审批、互斥、异步等待及 `DISPATCH_UNKNOWN` 对账，记录观察到的 Job 与 Task 状态。
- [x] 5.2 运行 `npm run build`、`npm run test:unit`、`npm run test:reliability`，记录各命令结果、跳过项和限制；另行授权前，真实任务对照保留为未运行。

## Verification

- `npm run build`、`npm run test:unit` 和 `npm run test:reliability` 均退出 0。故障恢复 162/162、可靠性 12/12，阶段 A/B/C 离线套件全部通过。
- 历史请求重放返回原 Job 和 Thread。旧裁决可读，缺少目标指纹时需要重新核验。活动和 `DISPATCH_UNKNOWN` Job 保持预留并阻止完成，完成回执重启后可查。
- 本机 macOS 已运行实际本地 Unix socket 的 Broker 回归。Windows 命名管道和真实 AGY/Codex 对照为 `NOT_RUN`。

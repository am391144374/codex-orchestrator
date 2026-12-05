# broker-endpoint Specification

## Purpose

供启用了独立 Broker 的本地客户端通过稳定端点接续原会话。即使两个实例先后启动或退出，已有任务及后续客户端也应能找到仍然拥有端点的服务实例。

## Requirements

### Requirement: 保留活动端点

Broker SHALL 在确认所有权和端点状态后处理启动冲突，同时保留现有实例继续服务的能力。

#### Scenario: 第二个实例尝试使用同一端点

- **WHEN** 同一路径上已有活动 Broker，或当前无法可靠判明其状态
- **THEN** 新实例报告占用或无法确认，并保留现有端点；已有客户端可继续访问活动实例。

#### Scenario: 陈旧 Unix socket 已确认

- **WHEN** 启动时确认端点属于已退出的实例，且清理时仍是同一陈旧 socket
- **THEN** 新实例可恢复服务；普通文件、已换主或归属不明的端点受保护。

### Requirement: 仅清理本实例的端点

Broker SHALL 在退出时核对其绑定的端点仍由本实例持有。

#### Scenario: 路径已由后续实例接管

- **WHEN** 较早的实例退出，原路径已指向新实例
- **THEN** 新端点继续接受连接；旧实例仅释放自己的资源。

# ADR-0007 — 三个工作台服务

[English](0007-three-service-deployment.md) · 简体中文

> **有一处已被取代，其余仍然有效。** 关于 Browser 访问控制的那一段，描述的是用自定义初始化脚本注入 Nginx 规则来拒绝直连 Selkies 控制面。Selkies 2.3 已从该镜像移除 Nginx：它是自行监听端口的 Rust 二进制，并在自身路由表中拒绝同样的请求。网络拓扑、CDP 中继、容器信任边界，以及默认关闭的 Agent 工具均未改变。[ADR-0005 的适用之处](0005-release-held-input-at-selkies.zh-CN.md#在-selkies-23-上仍适用之处)

完整 Compose 运行 Runtime、Gateway 和 Browser，并复用操作者已有的 Traefik。Go 控制台、Provider 和 Selkies 输入门禁作为独立进程运行在同一个 Gateway 容器。Provider 控制端口和输入门禁只绑定 Gateway 回环接口。工作台网络直接使用 Compose 服务名 `runtime`、`gateway` 和 `browser`，需要凭据的 MCP 端点为 `gateway:8080`。Traefik 用 `dsh-workstation-gateway-edge` 选择 Gateway 的代理网接口，HTTP 和 MCP 因此可分别在各自接口上使用 8080 端口。[Issue #36](https://github.com/sagehou/dsh-workstation/issues/36) · [Issue #43](https://github.com/sagehou/dsh-workstation/issues/43)

单个操作者共用 DSH 与 Chromium 状态，因此 Runtime、Gateway 和 Browser 共用 `workstation`。Traefik 在这张网访问 DSH 和 Selkies HTTP，通过现有代理网连接 Gateway。`workstation` 上可以访问 Selkies 的静态资源。Browser 的自定义初始化脚本在 Nginx 的两个监听端口上将 Selkies 数据 WebSocket 和令牌管理限制为来自 Gateway 工作台地址的请求。Selkies 本身只监听 Browser 回环。[Issue #37](https://github.com/sagehou/dsh-workstation/issues/37) · [LinuxServer 自定义脚本](https://docs.linuxserver.io/general/container-customization/#custom-scripts) · [固定的 Nginx 模板](https://github.com/linuxserver/docker-baseimage-selkies/blob/6379480bcbd4ba42c1f5d4ab5eca49304fdedf83/root/defaults/default.conf) · [固定的 Selkies 启动脚本](https://github.com/linuxserver/docker-baseimage-selkies/blob/6379480bcbd4ba42c1f5d4ab5eca49304fdedf83/root/etc/s6-overlay/s6-rc.d/svc-selkies/run)

LinuxServer 通过 `/custom-services.d` 启动 CDP 中继。中继使用 Chromium 的 `abc` 账户并写入 Unix socket，Gateway 只读挂载。Chromium 的 TCP 调试端口只监听 Browser 回环。[LinuxServer 自定义服务](https://docs.linuxserver.io/general/container-customization/#custom-services) · [固定的 Chromium 源码](https://github.com/linuxserver/docker-chromium/tree/4ec00555069627093b9110daff841d363f9a95f8)

Gateway 与浏览器辅助进程共享一个容器信任边界。重启 Gateway 会关闭代理和 MCP 连接。浏览器配置、Gateway SQLite 数据及 Provider 的恢复标记沿用已有卷。生产 Compose 默认禁用 Agent 浏览器工具，完整 CI 在测试环境显式启用 MCP 以验证租约和实际输入门禁。[输入门禁设计](0005-release-held-input-at-selkies.zh-CN.md)

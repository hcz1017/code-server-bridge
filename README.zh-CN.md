# Code Server Bridge

[English](README.md) | **简体中文**

<img width="1932" height="896" alt="image" src="https://github.com/user-attachments/assets/d88a65a2-4cdf-415c-8594-73a641779879" />


用**桌面版 VS Code** 连接远程 **code-server** 实例，并把远端端口转发到本地。

本扩展**不使用 SSH**，也**不使用 Microsoft tunnel**。它连接到 code-server 内部已经运行的 VS Code Server，使用 code-server 自己的认证 WebSocket 端点；端口转发也复用 code-server 内置的 `/proxy/<port>/` 路由。

> **非官方项目。** 本项目与 Microsoft、Coder 均无关联，也未获得其认可。它使用 VS Code 的私有 remote-agent 协议和需要显式开启的 proposed API；版本升级可能导致它失效。专有的 `vsda` 模块从用户本机已安装的 VS Code 中加载，本项目不会重新分发该模块。 

> 当前状态：早期预览版。code-server 会在 `product.json` 中嵌入自己的 git commit，因此和任何官方 VS Code 客户端的 commit 都不一致。桥接会改写握手里的这个字段；当 code-server 没有 signer 时，还会用本机 VS Code 的 `vsda` 模块为服务端 challenge 签名。两者都跟随上游版本，跨版本支持只能尽力而为。

## 功能

- 用桌面版 VS Code 打开远程 code-server 上的文件夹：
  - 远程扩展宿主（扩展运行在 code-server 机器上）；
  - 远程文件系统、终端、任务和调试；
  - 使用与 code-server 网页版相同的 VS Code Server。
- 端口转发：
  - 显式命令 **Code Server: Forward Port** → code-server 的 `/proxy/<port>/`（HTTP/WebSocket）；
  - 内置 **Ports** 视图 → `ConnectionType.Tunnel`（本地转发，裸 TCP 为尽力支持）；
  - 转发规则持久化、自动启动、树视图管理。
- 密码认证和 `auth: none`。
- 自签名 TLS 支持（`verifyTls: false`）。
- 可选 base path（code-server 位于反向代理后面时使用）。

## 环境要求

- 桌面版 VS Code 的版本应尽可能接近 code-server 内置的 VS Code 版本。commit **不需要**相同，桥接会改写 commit；但 remote 协议受上游固定，跨版本兼容性只能尽力而为。
- 必须在 `argv.json` 中启用 proposed `resolvers` API：

```json
{
  "enable-proposed-api": ["hcz1017.code-server-bridge"]
}
```

用 `Preferences: Configure Runtime Arguments` 打开该文件。

> 为什么扩展不能自己启用？`enable-proposed-api` 是 VS Code 的**启动**白名单，在加载任何扩展之前读取。重新安装或更新扩展只会改变扩展的 `enabledApiProposals` *请求*，不能替自己批准。这是有意为之：proposed API 不稳定，否则任何扩展都能静默启用内部 API。其他方案见 `docs/why-proposed-api.md`。

- code-server 前面的反向代理必须允许 WebSocket Upgrade。

## 安装

> **扩展 ID：** `hcz1017.code-server-bridge`。如果之前安装过本地测试版 `local.code-server-bridge`，请卸载旧版，并把 `argv.json` 里的 ID 换成新 ID。

1. 安装 VSIX：
   ```bash
   code --install-extension code-server-bridge-0.2.1.vsix
   ```
2. 把 proposed API 条目加入 `argv.json`，然后重启 VS Code。
3. 如果需要说明，运行 **Code Server: Configure Proposed API**。
4. 运行 **Code Server: Add Server**：
   - URL：`https://code.example.com`（如果反向代理使用了路径前缀，也包含在 URL 中）；
   - 显示名称；
   - 密码（保存在 VS Code Secret Storage 中）。
5. 运行 **Code Server: Connect to Server**，输入远程文件夹，例如 `/home/coder/project`。

要修改已有服务器而不删除它，在 **Servers** 视图中悬停服务器并点击铅笔图标，或者右键 → **Edit Server**。可以修改 URL、名称、默认文件夹、TLS 校验和密码。

客户端现在会在 code-server 会话过期时自动重新登录，并在建立新的上游连接前刷新 code-server commit。端口转发在重新登录后会重试一次 HTTP 请求。已有的长连接仍由 VS Code 自己的重连逻辑处理。

兼容性提示基于 **VS Code 版本号**，而不是 commit。code-server 4.145.2 内置 VS Code 1.145.3；如果桌面端也是 1.145.3，commit 会被静默改写。如果 minor 版本不同，**Connect** 命令会在打开远程窗口前询问；直接打开已保存的 remote URI 时则会显示非阻塞警告。选择 **Try Compatibility Mode** 会为该服务器记录显式确认。

## 端口转发

1. 运行 **Code Server: Forward Port**。
2. 输入远端端口，例如 `3000`。
3. 接受本地端口（默认与远端相同）。
4. 打开 `http://127.0.0.1:3000`。

显式的 **Code Server: Forward Port** 命令只支持 HTTP/WebSocket，因为它使用 code-server 的 `/proxy/<port>/` 路由。

裸 TCP（PostgreSQL、Redis、原始调试适配器）请使用内置 **Ports** 面板的 **Forward a Port**。该路径通过同一个桥接使用 VS Code 的 `ConnectionType.Tunnel`，目前是尽力支持，仓库中也还没有端到端测试。**Share Port / 公网共享**仍需要中继，不支持。

## 设置

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `codeServer.profiles` | `[]` | 服务器列表。密码保存在 Secret Storage，不在这里。 |
| `codeServer.versionPolicy` | `ask` | `strict`、`ask` 或 `compat`。提示基于 VS Code minor 版本。 |
| `codeServer.connectTimeout` | `15000` | 登录/版本查询的超时时间（毫秒）。 |
| `codeServer.portForward.autoStart` | `true` | 扩展激活时自动启动已保存的转发。 |
| `codeServer.logLevel` | `info` | 输出通道的日志级别。 |

## 另一种方式：product.json 白名单（便携版）

`product.json` 中的分发者级白名单可以按扩展 ID 批准 proposed API。这对便携版 VS Code 很有用，可以同时避开 `argv.json` 和启动参数：

```bash
node scripts/enable-proposed-api-product-json.mjs /path/to/VSCode/resources/app
```

例如：

```bash
node scripts/enable-proposed-api-product-json.mjs /opt/visual-studio-code/resources/app
```

脚本会创建 `product.json.bak`，然后加入：

```json
"extensionEnabledApiProposals": {
  "hcz1017.code-server-bridge": ["resolvers"]
}
```

之后重启 VS Code。该操作会修改 VS Code 安装文件，升级时可能被覆盖；需要时重新执行。

## 不修改 argv.json 的启动方式

关闭所有 VS Code 窗口，然后用下面的方式启动：

```bash
/usr/share/code/code --enable-proposed-api hcz1017.code-server-bridge
```

该参数是**进程启动**参数，已经运行的 VS Code 不会读取它。仓库提供了包装脚本 `scripts/launch-vscode-with-bridge.sh`：

```bash
./scripts/launch-vscode-with-bridge.sh
```

## 端口转发与端口共享

- **Forward a Port / 本地转发**可用：我们自己的转发使用 `/proxy/<port>/`（HTTP/WebSocket），内置 Ports 面板使用 `ConnectionType.Tunnel`（裸 TCP）。
- **Share Port / 公网端口共享**不可用。该功能需要 Microsoft dev-tunnel 中继，而 code-server 不提供。如果需要公网 URL，请在 VS Code 外使用 SSH、反向代理或隧道。
- 我们的转发只绑定 `127.0.0.1`；建议使用 `http://127.0.0.1:<port>`，而不是 `localhost`，以避免系统把 localhost 解析为 `::1`。
- 不要同时用本扩展的 Ports 视图和内置 Ports 面板转发同一个本地端口，否则会本地端口冲突。

## 配置与 Settings Sync

`codeServer.profiles` 位于用户设置中，所以 VS Code Settings Sync 会把服务器列表复制到另一台机器。密码保存在 Secret Storage 中，不属于这些设置。若要让服务器列表仅保留在本机：

```json
"settingsSync.ignoredSettings": ["codeServer.profiles"]
```

## 已知限制

- remote 协议绑定到 VS Code commit，只支持较窄的版本范围。`codeServer.checkCompatibility` 可以报告版本映射。
- `ConnectionType.Tunnel` / 内置 Ports 直接复用 VS Code 的实现，仓库中还没有连接真实 code-server 的端到端测试。
- 修改服务器使用 `settings.json` 或 Edit Server 命令；仍存在一些只能通过设置修改的字段。
- `verifyTls` 和 `defaultPath` 可以通过 Edit Server 修改，但新增向导中不会询问。
- 不支持 code-server 的 `--connection-token`；桥接假定使用默认的无 connection-token 配置。

## code-server 内置 Copilot Chat 导致扩展宿主被 SIGKILL

一些 code-server 构建内置了 `GitHub.copilot-chat` 扩展，但其 bundle 不完整。当桌面版 VS Code 登录了 GitHub 时，认证会话会共享给远程扩展宿主，Copilot Chat 会在远端激活，并可能把容器内存耗尽。随后内核以 `SIGKILL` 杀掉扩展宿主；VS Code 会循环报告 "Extension host terminated unexpectedly"，C++、语言扩展等无关扩展会抛出后续错误。

该内置扩展无法从 code-server 的 Extensions UI 中禁用。可行的规避方式：

1. 使用远程窗口时在桌面版 VS Code 退出 GitHub 登录；
2. 为这个远程连接使用单独的 VS Code profile，且不登录 GitHub：
   `code --profile code-server-remote`；
3. 如果部署允许，用服务端 `disable-extension` 参数重启 code-server，或者移除/升级损坏的内置 bundle。

在容器内确认是否 OOM：

```bash
cat /sys/fs/cgroup/memory.events | grep oom
grep -i "Extension Host Process exited" ~/.local/share/code-server/coder-logs/code-server-stdout.log | tail
```

`signal: SIGKILL` 表示内核/cgroup 杀掉了进程，不是桥接断线。

## 安全说明

- 本地桥接和转发的端口只监听 `127.0.0.1`。
- 桥接持有 code-server 的会话 Cookie，并把它注入上游请求。任何能连接桥接端口的本机进程都可能使用该会话，因此不要把桥接端口暴露出去。
- 密码通过 VS Code Secret Storage 保存，不会写入输出通道。

## 为什么扩展会死但文件和终端正常

management 连接承载远程文件系统和终端。workspace 扩展运行在单独的**远程扩展宿主进程**中；该进程会基于客户端发送的 init data 再做一次 commit 校验，与 WebSocket 握手相互独立。code-server 内嵌 commit 与官方 VS Code 不同，所以桥接还会改写扩展宿主 init data 中的 `commit`。如果不改写，扩展宿主会以 `VersionMismatch` 退出，所有 workspace 扩展停止，而终端和文件服务继续工作。

## 故障排查

- **“proposed 'resolvers' API is not enabled”**：使用 **Code Server: 自动启用 Proposed API**（提示中的默认操作），或者把条目加入 `argv.json` 并完全重启 VS Code。详见 `docs/why-proposed-api.md`。
- **侧边栏扩展图标缺失**：桥接会把 `vscode-remote-resource` 的 HTTP 请求代理到 code-server，并先剥掉客户端的 product path 前缀（`/stable-<clientCommit>/`）。如果图标仍失败，检查 `Bridge HTTP ... -> status` 日志，以及远端是否存在对应的扩展资源文件。
- **“Client refused: version mismatch”**：兼容模式未启用，或改写没有发生。运行 **Code Server: Check Compatibility** 后重新连接。
- **“Refused to connect to unsupported server”**：本机 `vsda` 模块加载失败，官方 VS Code 客户端拒绝了 code-server 的未签名 challenge。检查输出通道。没有 `vsda` 的 Code-OSS/VSCodium 客户端不需要签名。
- **连接后版本不匹配/扩展宿主错误**：桌面版 VS Code 与 code-server 内置 VS Code 版本差距过大。请安装更接近 code-server 版本的 VS Code。
- **`/proxy` 返回 403**：code-server 启动了 `--disable-proxy`。
- **反向代理后面的 WebSocket 失败**：在反向代理中启用 Upgrade/Connection 转发。

## 发布流程

GitHub Actions 提供两个工作流：

- **CI**：在 push 和 pull request 时运行 typecheck、测试和打包；
- **Build and Release**：手动触发。在 Actions 中运行 **Build and Release**，输入版本号（例如 `0.2.1` 或 `v0.2.1`）。它会设置 package 版本、运行测试、构建 VSIX、上传 workflow artifact，并创建或更新对应的 GitHub Release（`v<version>`）。

## 构建

```bash
npm install --cache .npm-cache
npm test
npm run package
```

`npm run package` 会生成 `code-server-bridge-0.2.1.vsix`。

## 发布与法律说明

- 本项目不是官方 VS Code Remote、Remote-SSH 或 code-server 软件。
- 它运行时从本机 VS Code 安装中加载专有的 `vsda` 模块；该模块不包含在 VSIX 或仓库中。
- VS Code remote-agent 协议未公开且与版本绑定，兼容性只能尽力而为。
- 用户需要自行遵守 VS Code、code-server 以及所使用的扩展的许可证和条款。

## 许可证

[AGPL-3.0-only](LICENSE)

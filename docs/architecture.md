# 它是怎么工作的

先说结论：**远端其实有 VS Code Server，只是它由 code-server 带着跑。**
code-server 不是“另一个 IDE”，它是 VS Code Web 的服务端发行版：浏览器里的
Workbench 是客户端，文件、终端、扩展宿主、语言服务都在 code-server 进程里。
我们做的事情不是“在远端再装一个 VS Code”，而是让**官方桌面 VS Code 成为
code-server 内嵌 VS Code Server 的另一个客户端**。

```text
┌────────────────────── 本地 ──────────────────────┐
│ 桌面 VS Code                                      │
│   │ vscode-remote://code-server+<profile>/path    │
│   ▼                                               │
│ code-server-bridge 扩展                           │
│   ├─ RemoteAuthorityResolver → 127.0.0.1:<port>   │
│   ├─ 本地 TCP/HTTP 代理                           │
│   │    ├─ 改写 handshake commit                   │
│   │    ├─ 改写 extension host init data commit    │
│   │    ├─ 用本机 vsda 签 server challenge         │
│   │    └─ 转发 WebSocket 帧 / 裸 TCP              │
│   └─ 端口转发（/proxy HTTP/WS、原生 Tunnel TCP）  │
└───────────────────────┬───────────────────────────┘
                        │ HTTPS / WSS（带 code-server Cookie）
                        ▼
┌────────────────────── code-server 容器 ──────────────────────┐
│ code-server 进程                                              │
│   ├─ 登录、Cookie、/proxy/<port> 反向代理                     │
│   └─ 内嵌 VS Code Server                                      │
│        ├─ Management 连接（文件、终端、搜索…）                │
│        ├─ Extension Host 连接（workspace 扩展）               │
│        └─ Tunnel 连接（原生端口转发）                         │
└───────────────────────────────────────────────────────────────┘
```

## 为什么浏览器能用、桌面要桥接

浏览器客户端就是 code-server 自己服务出来的那一份 Workbench，和 Server
同源、同 commit、同签名环境，所以直接连。

官方桌面 VS Code 是另一个二进制，它只认：

1. 注册到 `vscode.workspace.registerRemoteAuthorityResolver` 的 authority；
2. 一个 host:port；
3. 一套以 VS Code commit 为版本的私有 remote agent 协议。

code-server 又把 product.json 的 commit 改成了**自己的 git commit**，并且
OSS 构建通常没有微软的 `vsda` 签名模块。所以桌面客户端直接连会被两道门拦住：

- `Client refused: version mismatch`
- `Refused to connect to unsupported server`

桥接层就是补这两道门，并把 code-server 的 WebSocket/HTTP 端点包装成桌面
客户端以为的“远端 host:port”。

## 三个关键改写

1. **握手 commit**：客户端 `connectionType` 消息里的 commit 换成 code-server
   的 `/version` 返回值。
2. **扩展宿主 init data commit**：扩展宿主进程启动后还会再比一次 init data
   里的 commit；不改这里，宿主会以 `VersionMismatch` 退出。文件/终端还活着，
   但所有 workspace 插件会“死掉”。
3. **vsda 签名**：code-server OSS 没有 `vsda` signer，会给客户端一个随机
   UUID；官方客户端校验失败。桥接加载**本机 VS Code 自带的 vsda**，替
   code-server 把客户端 challenge 签掉。

桥接不执行扩展代码，也不改扩展内容；它只改协议头里的这两个字段和签名。

## 端口转发

- 我们自己的“转发端口”走 code-server 的 `/proxy/<port>/`，适合 HTTP/WebSocket
  dev server；
- VS Code 底部原生“端口”面板走 `ConnectionType.Tunnel`，由桥接透传，理论上
  支持裸 TCP（数据库、调试器）。原生面板的检测/生命周期由 VS Code 负责。

## 限制

- 客户端 VS Code 版本必须尽量接近 code-server 内置的 VS Code 版本；commit
  可以改写，但 RPC 协议仍然是 commit-pinned，跨大版本不保证。
- code-server 必须允许 WebSocket Upgrade，并且没有 `--disable-proxy`（端口转发）。
- 依赖 VS Code 的 proposed `resolvers` API。
- vsda 是微软的专有模块，本项目只从本机安装中加载，不重新分发。

## 开源建议（简要）

- **建议开源**：这个桥接会接触登录 Cookie、remote 协议和本机 vsda，用户需要
  可审计；code-server 用户也确实缺一个桌面客户端方案。
- 用 AGPL-3.0-only 发布自己的代码，**不要打包 vsda**，只做可选加载。
- 不要发布到 Microsoft Marketplace；用 GitHub Releases + VSIX 分发。
- 明确声明“非 Microsoft/Coder 官方项目，使用未公开协议，版本升级可能失效”。
- 维护一份 code-server ↔ VS Code 版本矩阵和 mock 协议测试，否则 issue 会很多。

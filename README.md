# Code Server Bridge

**English** | [简体中文](README.zh-CN.md)

<img width="1932" height="896" alt="image" src="https://github.com/user-attachments/assets/db035d19-8dc8-40cf-a06d-89aa80f983b2" />


Use your **desktop VS Code** with a remote **code-server** instance, and forward remote ports to `localhost`.

This extension does **not** use SSH and does **not** use a Microsoft tunnel. It connects to the VS Code server that is already running inside code-server, using code-server's own authenticated WebSocket endpoint. It also uses code-server's built-in `/proxy/<port>/` route for port forwarding.

> **Unofficial project.** This is not affiliated with or endorsed by Microsoft or Coder. It uses VS Code's private remote-agent protocol and an opt-in proposed API; version upgrades can break it. The proprietary `vsda` module is loaded from the user's installed VS Code and is not redistributed.

> Status: early preview. code-server embeds its own git commit in `product.json`, which differs from every stock VS Code client's commit. The bridge rewrites that handshake field. It also signs the server's handshake challenge with the desktop VS Code `vsda` module when code-server does not have a signer. Both are version-pinned upstream, so cross-version support is best effort.

## Features

- Open a folder on a remote code-server instance from desktop VS Code:
  - remote extension host (extensions run on the code-server machine),
  - remote filesystem, terminal, tasks and debugging,
  - the same server that the code-server web UI uses.
- Port forwarding:
  - explicit **Code Server: Forward Port** → code-server's `/proxy/<port>/` (HTTP/WebSocket),
  - built-in **Ports** view → `ConnectionType.Tunnel` (local forwarding, raw TCP best effort),
  - persisted forwards, auto-start, tree view.
- Password authentication and `auth: none`.
- Self-signed TLS support (`verifyTls: false`).
- Optional base path (code-server behind a reverse proxy).

## Requirements

- The desktop VS Code version should be as close as possible to the VS Code version bundled by code-server. It does **not** have to match the commit: the bridge rewrites the commit. But the remote protocol is commit-pinned upstream, so cross-version compatibility is best effort.
- The proposed `resolvers` API must be enabled in `argv.json`:

```json
{
  "enable-proposed-api": ["hcz1017.code-server-bridge"]
}
```

Open `Preferences: Configure Runtime Arguments` to edit this file.

> Why can't the extension enable this itself? `enable-proposed-api` is a VS Code **startup** allowlist, read before any extension loads. Reinstalling or updating an extension only changes the extension's `enabledApiProposals` *request*; it cannot approve itself. This is deliberate: proposed APIs are unstable and would otherwise let any extension opt into internal APIs silently. See `docs/why-proposed-api.md` for the alternatives.

- The code-server reverse proxy must allow WebSocket upgrades.

## Install

> **Extension ID:** `hcz1017.code-server-bridge`. If you previously installed the local test build `local.code-server-bridge`, uninstall it and replace that ID in `argv.json` with the new one.

1. Install the VSIX:
   ```bash
   code --install-extension code-server-bridge-0.2.1.vsix
   ```
2. Add the proposed API entry to `argv.json` and restart VS Code.
3. Run **Code Server: Configure Proposed API** if you need instructions.
4. Run **Code Server: Add Server**:
   - URL: `https://code.example.com` (include a path prefix if your reverse proxy uses one),
   - display name,
   - password (stored in VS Code Secret Storage).
5. Run **Code Server: Connect to Server** and enter the remote folder, for example `/home/coder/project`.

To change a server without deleting it, hover it in the **Servers** view and click the pencil, or right-click → **Edit Server**. You can change the URL, name, default folder, TLS verification, and password.

The client now re-authenticates when a code-server session expires, and refreshes the code-server commit before new upstream connections. Forwards retry an HTTP request once after re-authentication. Existing long-lived connections still reconnect through VS Code's normal reconnect logic.

Compatibility prompts are based on the **VS Code version**, not the commit. code-server 4.145.2 bundles VS Code 1.145.3; if your desktop is also 1.145.3, the commit is rewritten silently. If the minor versions differ, the **Connect** command asks before opening the remote window; opening a saved remote URI directly shows a non-blocking warning. Choosing **Try Compatibility Mode** records an explicit confirmation for that server.

## Port forwarding

1. Run **Code Server: Forward Port**.
2. Enter the remote port, for example `3000`.
3. Accept the local port (defaults to the same number).
4. Open `http://127.0.0.1:3000`.

The explicit **Code Server: Forward Port** command only supports HTTP/WebSocket because it uses code-server's `/proxy/<port>/` route.

For raw TCP (PostgreSQL, Redis, raw debug adapters), use the built-in **Ports** panel and **Forward a Port**. That path uses VS Code's `ConnectionType.Tunnel` through the same bridge. It is best effort and currently lacks an end-to-end test in this repository; **Share Port / public sharing** still needs a relay and is not supported.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `codeServer.profiles` | `[]` | Servers. Passwords are stored separately in Secret Storage. |
| `codeServer.versionPolicy` | `ask` | `strict`, `ask`, or `compat`. Prompts are based on VS Code minor versions. |
| `codeServer.connectTimeout` | `15000` | Timeout for login/version requests. |
| `codeServer.portForward.autoStart` | `true` | Start saved forwards on activation. |
| `codeServer.logLevel` | `info` | Output channel verbosity. |

## Alternative: product.json allowlist (portable installs)

The distributor-level allowlist in `product.json` can approve proposals per
extension ID. This is useful for a portable VS Code install and avoids both
`argv.json` and the launch flag:

```bash
node scripts/enable-proposed-api-product-json.mjs /path/to/VSCode/resources/app
```

For example:

```bash
node scripts/enable-proposed-api-product-json.mjs /opt/visual-studio-code/resources/app
```

It creates `product.json.bak`, then adds:

```json
"extensionEnabledApiProposals": {
  "hcz1017.code-server-bridge": ["resolvers"]
}
```

Restart VS Code afterwards. This modifies the installation and may be
overwritten by a VS Code update; re-apply if needed.

## Alternative to editing argv.json

Close all VS Code windows, then start it with:

```bash
/usr/share/code/code --enable-proposed-api hcz1017.code-server-bridge
```

The flag is a **process startup** flag, so an already-running VS Code will not pick it up. A wrapper script is included at `scripts/launch-vscode-with-bridge.sh`:

```bash
./scripts/launch-vscode-with-bridge.sh
```

## Port forwarding vs port sharing

- **Forward a Port / local forwarding** works: our own forward uses
  `/proxy/<port>/` (HTTP/WebSocket), and the built-in Ports panel uses
  `ConnectionType.Tunnel` (raw TCP).
- **Share Port / public port sharing** does not work. That feature needs a
  Microsoft dev-tunnel relay, which code-server does not provide. Use a normal
  SSH/reverse-proxy/tunnel outside VS Code if you need a public URL.
- Our forward binds `127.0.0.1`; use `http://127.0.0.1:<port>` rather than
  `localhost` if your system resolves localhost to `::1`.
- Do not forward the same local port with both our Ports view and the built-in
  Ports panel; that is a local bind conflict.

## Profiles and Settings Sync

`codeServer.profiles` lives in user settings, so VS Code Settings Sync will copy
the server list to another machine. Passwords are kept in Secret Storage and are
not part of the settings. To keep the list machine-local:

```json
"settingsSync.ignoredSettings": ["codeServer.profiles"]
```

## Known limitations

- The remote protocol is pinned to a VS Code commit; only a narrow version
  window is supported. `codeServer.checkCompatibility` reports the mapping.
- `ConnectionType.Tunnel`/built-in Ports is used as-is; it is not covered by an
  end-to-end test against a real code-server in this repository.
- Profile editing is done through `settings.json`; there is no edit dialog yet.
- `verifyTls` and `defaultPath` are currently settings-only (no add-profile UI).
- code-server `--connection-token` is not supported; the bridge expects the
  default no-connection-token setup.

## Built-in Copilot Chat can SIGKILL the extension host

Some code-server builds ship a built-in `GitHub.copilot-chat` extension whose
bundle is incomplete. When the desktop VS Code has a GitHub session, the auth
session is shared with the remote extension host, Copilot Chat activates there
and can push the container over its memory limit. The kernel then kills the
extension host with `SIGKILL`; VS Code reports "Extension host terminated
unexpectedly" in a loop, and unrelated extensions (C++, language extensions, ...) throw
follow-up errors.

The built-in extension is not disableable from the code-server Extensions UI.
Practical workarounds:

1. Sign out of GitHub in the desktop VS Code while using this remote, or
2. Use a dedicated VS Code profile for this remote without a GitHub session:
   `code --profile code-server-remote`, or
3. Restart code-server with the server-side `disable-extension` argument if
   your deployment allows it, or remove/upgrade the broken built-in bundle.

Check for OOM inside the container:

```bash
cat /sys/fs/cgroup/memory.events | grep oom
grep -i "Extension Host Process exited" ~/.local/share/code-server/coder-logs/code-server-stdout.log | tail
```

`signal: SIGKILL` means the kernel/cgroup killed the process, not that the
bridge disconnected.

## Security notes

- The local bridge and forwarded ports listen on `127.0.0.1` only.
- The bridge holds the code-server session cookie and injects it into upstream requests. Any local process that can connect to the bridge port could use that session. Do not expose the bridge port.
- Passwords are stored with VS Code Secret Storage and are never written to the output channel.

## Why extensions die but files/terminal work

The management connection carries the remote filesystem and terminal. Workspace extensions run in a separate **remote extension host process**. That process performs its own commit check against the init data sent by the client, independently of the WebSocket handshake. code-server's embedded commit differs from a stock VS Code commit, so 0.1.6 also rewrites `commit` in the extension host init data. Without it the extension host exits with `VersionMismatch` and all workspace extensions stop, while the terminal and file services keep working.

## Troubleshooting

- **“proposed 'resolvers' API is not enabled”**: use **Code Server: 自动启用 Proposed API** (default action in the prompt), or add the entry to `argv.json` and fully restart VS Code. See `docs/why-proposed-api.md`.
- **Sidebar extension icons missing**: the bridge proxies `vscode-remote-resource` HTTP requests to code-server and strips the client product-path prefix (`/stable-<clientCommit>/`) before forwarding, because code-server uses its own product segment. If icons still fail, check the `Bridge HTTP ... -> status` lines and whether the file exists on the code-server host.
- **“Client refused: version mismatch”**: compatibility mode was not enabled or the rewrite did not happen. Run **Code Server: Check Compatibility**, then reconnect.
- **“Refused to connect to unsupported server”**: the local `vsda` module could not be loaded, so the official VS Code client rejected code-server's unsigned challenge. Check the output channel. A Code-OSS/VSCodium client without `vsda` does not need signing.
- **Version mismatch / extension host errors after connecting**: the desktop VS Code and code-server's VS Code version are too far apart. Install a VS Code version closer to the code-server release.
- **`/proxy` returns 403**: code-server was started with `--disable-proxy`.
- **WebSocket fails behind a reverse proxy**: enable Upgrade/Connection forwarding in the proxy.

## Release workflow

GitHub Actions provides two workflows:

- **CI** runs typecheck, tests, and packaging on pushes and pull requests.
- **Build and Release** is manual. In Actions, run **Build and Release** with a
  version such as `0.2.1` (or `v0.2.1`). It sets the package version, runs the
  tests, builds the VSIX, uploads it as a workflow artifact, and creates or
  updates the matching GitHub Release (`v<version>`).

## Build

```bash
npm install --cache .npm-cache
npm test
npm run package
```

`npm run package` produces `code-server-bridge-0.2.1.vsix`.

## Publishing and legal notes

- This project is not official VS Code Remote, Remote-SSH, or code-server software.
- It loads the proprietary `vsda` module from the local VS Code installation at runtime. The module is not bundled in the VSIX or repository.
- The VS Code remote-agent protocol is undocumented and version-pinned. Compatibility is best effort.
- Users are responsible for complying with the licenses and terms of VS Code, code-server, and any extensions they use.

## License

[AGPL-3.0-only](LICENSE)

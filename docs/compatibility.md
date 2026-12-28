# Version and compatibility notes

## Why the commit check fails

code-server builds the VS Code server with `BUILD_SOURCEVERSION=$(git rev-parse HEAD)` (code-server's own commit). That value is written into the embedded `product.json` and is what the server compares against the desktop client's commit:

```ts
// src/vs/server/node/remoteExtensionHostAgentServer.ts
if (rendererCommit !== myCommit) {
  return rejectWebSocketConnection('Client refused: version mismatch');
}
```

A stock VS Code desktop client sends its own commit, so it normally **always** mismatches code-server, even when the VS Code versions are close.

The bridge can replace the `commit` field in the client's `connectionType` control message before it reaches code-server. It gets the expected value from code-server's authenticated `GET /version` endpoint. Only that field is changed; the rest of the handshake and protocol is untouched.

## Existing projects

| Project | Mechanism | Applies to us? |
| --- | --- | --- |
| `open-remote-ssh` `serverValidation=force` | Rewrites the **remote** server's `product.json` commit | Needs remote shell and a writeable server install |
| `open-remote-ssh` `serverValidation=skip` | Starts the remote server with `--disable-client-validation` | Needs control over the server process |
| VSCodium `00-remote-disable-client-validation.patch` | Server-side patch | Not applicable to a running code-server |
| `xaberus/vscode-remote-oss` | Resolver only; documents commit pinning | No bypass |
| GitHub search | No client-side handshake rewriter found | We implement it here |

The bridge implements the client-side variant because code-server is already running and we only have its HTTP/WebSocket endpoint.

## Signing (vsda)

The commit check is not the only version guard. The handshake also has a challenge/signature step:

```text
client -> auth { data: <client challenge> }
server -> sign { data: <server challenge>, signedData: <signature> }
client -> connectionType { commit, signedData: <signature over server challenge> }
```

The official VS Code desktop client validates `signedData` with the proprietary `vsda` module. code-server is built from VS Code OSS and normally has no `vsda` signer, so it sends a random UUID. The official client rejects it with *Refused to connect to unsupported server*.

The bridge loads the local desktop VS Code's own `vsda` module (`vscode.env.appRoot/node_modules/vsda`), signs the client's challenge, and replaces the UUID. It leaves real signatures alone. A Code-OSS/VSCodium client without `vsda` does not require this step.

If the output channel says `vsda signer not found`, the bridge could not load the module. Use the official VS Code install or check the app root path.

## Version-based prompts

Comparing commits is not useful for prompting: code-server always embeds its own commit, so the commit differs even when the VS Code versions match perfectly. The bridge therefore:

1. always rewrites the commit when a code-server commit is present,
2. compares `code-server 4.<minor>.<patch>` with the desktop `1.<minor>.<patch>`,
3. only warns/prompts when the minor versions differ.

`compatModeConfirmed` is set only after the user explicitly accepts the prompt, so upgrading from an older build that auto-enabled compatibility will still show the prompt once.

## Risks

- The commit check is the only thing being bypassed. The RPC protocol is still version-pinned upstream; unrelated VS Code versions may have incompatible extension-host messages.
- Keep the desktop VS Code version close to the code-server release. If the remote window connects but extensions/terminals fail, install a matching VS Code version.
- `codeServer.versionPolicy`:
  - `strict`: never rewrite; use only for debugging.
  - `ask`: prompt once per server and remember the answer.
  - `compat`: always rewrite when the commits differ.
- The output channel logs when a rewrite happens. It never logs cookies or signed handshake data.

## Recommended setup

1. Match the desktop VS Code major/minor version to the VS Code version bundled by code-server as closely as possible.
2. Use compatibility mode.
3. If the remote window fails, run **Code Server: Check Compatibility** and include the output channel lines in the report.

## Why the proposal approval is user-level

`enable-proposed-api` is processed by VS Code's main process at startup, before the extension host and before any extension is loaded. An extension cannot grant it to itself by shipping a new version: updating the VSIX only changes `package.json#enabledApiProposals`, which is a request, not an approval. If extensions could self-approve, any extension could silently use unstable internal APIs.

The practical options are:

1. Add the extension ID to `argv.json` once and restart (permanent).
2. Start VS Code with `--enable-proposed-api hcz1017.code-server-bridge` (per process launch).
3. Use a VS Code build that pre-approves the proposal (for example some VSCodium builds). Official VS Code requires one of the two options above.

Without the `resolvers` proposal there is no public API for a custom `vscode-remote://` authority. A local extension cannot implement the remote client otherwise.

## Extension host init data

The WebSocket handshake is not the only commit check. After the extension host
connection is established, the client sends JSON init data over the same
connection, and `extensionHostProcess.ts` compares its `commit` with the
server's product commit. If it differs, the extension host exits with
`ExtensionHostExitCode.VersionMismatch` (55). The management connection keeps
working, which is why the terminal and filesystem stay usable while every
workspace extension appears dead.

The bridge therefore rewrites `commit` in **both** places for fresh
ExtensionHost connections:
1. the `connectionType` control message,
2. the first regular init-data message.

Reconnections are not rewritten because the running extension host already has
its init data.

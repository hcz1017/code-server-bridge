# Why `enable-proposed-api` must be approved by the user

## It is a startup allowlist, not an extension setting

VS Code reads `enable-proposed-api` from `argv.json` (or the
`--enable-proposed-api <extension-id>` command-line switch) in the main
process, before the extension host starts. The extension's own
`package.json#enabledApiProposals` only declares what it wants to use; it is a
request, not an approval.

That is why updating or reinstalling the extension cannot remove this step:

- updating the VSIX replaces the extension's request,
- but the approval lives in the user's VS Code startup configuration.

This is deliberate. Proposed APIs are unstable and may change without notice;
if an extension could approve itself, any extension could silently depend on
internal APIs and break the editor.

## Consequences for this extension

Opening a custom `vscode-remote://` authority requires the proposed
`resolvers` API. There is no stable public API for it. Without the approval,
the extension can still register commands and forward ports, but it cannot
register a remote authority or open a remote window.

## Options

1. Add the extension ID to `argv.json` once (permanent):

   ```json
   {
     "enable-proposed-api": ["hcz1017.code-server-bridge"]
   }
   ```

   Restart VS Code.

2. Start VS Code with the flag (per process):

   ```bash
   /usr/share/code/code --enable-proposed-api hcz1017.code-server-bridge
   ```

   Close all VS Code windows first; the flag is not applied to an already
   running instance. The repository includes
   `scripts/launch-vscode-with-bridge.sh` for this.

3. Use a VS Code build that pre-approves the proposal (some VSCodium builds).
   Official VS Code requires option 1 or 2.

The extension provides **Code Server: Configure Proposed API** to open
`argv.json` and copy the exact snippet.

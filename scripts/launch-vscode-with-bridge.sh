#!/usr/bin/env bash
# Launch official VS Code with the proposed "resolvers" API enabled for this
# extension. This is an alternative to adding the extension ID to argv.json.
#
# Close every VS Code window first: --enable-proposed-api is a process startup
# flag and is not applied to an already-running instance.
set -euo pipefail
VSCODE_BIN="${VSCODE_BIN:-/usr/share/code/code}"
exec "${VSCODE_BIN}" --enable-proposed-api hcz1017.code-server-bridge "$@"

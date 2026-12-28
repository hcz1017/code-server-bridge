import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { LogLevel, Logger } from "./logger";
import { ProfileStore } from "./config";
import { parseBaseUrl } from "./url";
import { CodeServerRuntime } from "./codeServer/runtime";
import { PortForwardManager } from "./ports/manager";
import {
  codeServerVsCodeMinor,
  isVersionMismatch,
  localProduct,
  openRemoteFolder,
  registerAuthorityResolver,
} from "./remote/authority";
import { PortsProvider, ServersProvider } from "./ui/tree";
import { ForwardRule, Profile } from "./types";
import { t } from "./i18n";
import { EXTENSION_ID, enableProposedApi } from "./proposedApi";

let logger: Logger;
let store: ProfileStore;
let runtime: CodeServerRuntime;
let portManager: PortForwardManager;
let serversProvider: ServersProvider;
let portsProvider: PortsProvider;
let resolverReady = false;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const channel = vscode.window.createOutputChannel("Code Server Bridge");
  logger = new Logger(channel, vscode.workspace.getConfiguration().get<LogLevel>("codeServer.logLevel", "info"));
  store = new ProfileStore(context);
  runtime = new CodeServerRuntime(store, logger);
  portManager = new PortForwardManager(store, runtime, logger);
  serversProvider = new ServersProvider(store);
  portsProvider = new PortsProvider(store, portManager);

  context.subscriptions.push(channel);
  context.subscriptions.push(
    vscode.window.createTreeView("codeServerServers", {
      treeDataProvider: serversProvider,
      showCollapseAll: false,
    }),
  );
  context.subscriptions.push(
    vscode.window.createTreeView("codeServerPorts", {
      treeDataProvider: portsProvider,
      showCollapseAll: false,
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("codeServer.addProfile", () => addProfile()),
    vscode.commands.registerCommand("codeServer.editProfile", (profile?: Profile) =>
      editProfile(profile),
    ),
    vscode.commands.registerCommand("codeServer.removeProfile", (profile?: Profile) =>
      removeProfile(profile),
    ),
    vscode.commands.registerCommand("codeServer.login", (profile?: Profile) => login(profile)),
    vscode.commands.registerCommand("codeServer.connect", (profile?: Profile) => connect(profile)),
    vscode.commands.registerCommand("codeServer.openFolder", (profile?: Profile) =>
      openFolder(profile),
    ),
    vscode.commands.registerCommand("codeServer.forwardPort", (profile?: Profile) =>
      forwardPort(profile),
    ),
    vscode.commands.registerCommand("codeServer.removeForward", (rule?: ForwardRule) =>
      removeForward(rule),
    ),
    vscode.commands.registerCommand("codeServer.openForward", (rule?: ForwardRule) =>
      openForward(rule),
    ),
    vscode.commands.registerCommand("codeServer.copyForwardUrl", (rule?: ForwardRule) =>
      copyForwardUrl(rule),
    ),
    vscode.commands.registerCommand("codeServer.checkCompatibility", () => checkCompatibility()),
    vscode.commands.registerCommand("codeServer.configureProposedApi", () =>
      configureProposedApi(),
    ),
    vscode.commands.registerCommand("codeServer.enableProposedApi", () =>
      enableProposedApiAutomatically(),
    ),
    vscode.commands.registerCommand("codeServer.showLog", () => logger.show()),
    vscode.commands.registerCommand("codeServer.refresh", () => {
      serversProvider.refresh();
      portsProvider.refresh();
    }),
  );

  const resolver = registerAuthorityResolver(store, runtime, logger);
  resolverReady = !!resolver;
  if (resolver) {
    context.subscriptions.push(resolver);
  } else {
    void vscode.window.showWarningMessage(
      t(
        "Code Server Bridge: the proposed 'resolvers' API is not enabled. Run 'Code Server: Configure Proposed API' and restart VS Code.",
        "Code Server 桥接：proposed 'resolvers' API 未启用。请运行“Code Server: 配置 Proposed API”并重启 VS Code。",
      ),
    );
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("codeServer")) {
        logger.setLevel(
          vscode.workspace.getConfiguration().get<LogLevel>("codeServer.logLevel", "info"),
        );
        serversProvider.refresh();
        portsProvider.refresh();
      }
    }),
  );

  if (vscode.workspace.getConfiguration().get<boolean>("codeServer.portForward.autoStart", true)) {
    void autoStartForwards();
  }

  logger.info("Code Server Bridge activated.");
}

export async function deactivate(): Promise<void> {
  await portManager?.stopAll();
  await runtime?.stopAll();
}

async function autoStartForwards(): Promise<void> {
  for (const rule of store.getForwards()) {
    try {
      await portManager.start(rule);
      logger.info(`Auto-started forward for remote port ${rule.remotePort}.`);
    } catch (error) {
      logger.warn(
        `Could not auto-start forward ${rule.remotePort}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  portsProvider.refresh();
}

async function requireResolver(): Promise<boolean> {
  if (resolverReady) {
    return true;
  }
  const configure = t("Configure Proposed API", "配置 Proposed API");
  const action = await vscode.window.showErrorMessage(
    t(
      "The proposed 'resolvers' API is not enabled, so remote connections cannot start. Add hcz1017.code-server-bridge to argv.json and restart VS Code.",
      "proposed 'resolvers' API 未启用，无法建立远程连接。请把 hcz1017.code-server-bridge 加入 argv.json 并重启 VS Code。",
    ),
    configure,
  );
  if (action === configure) {
    await configureProposedApi();
  }
  return false;
}

async function prepareCompatibility(profile: Profile): Promise<boolean> {
  let commit: string;
  let codeServerVersion: string | undefined;
  try {
    const info = await runtime.getServerInfo(profile);
    commit = info.commit;
    codeServerVersion = info.codeServerVersion;
  } catch (error) {
    void vscode.window.showErrorMessage(
      t(
        `Could not log in to ${profile.name}: ${error instanceof Error ? error.message : String(error)}`,
        `无法登录 ${profile.name}：${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    return false;
  }
  const local = localProduct();
  if (!local.commit || commit === local.commit) {
    return true;
  }
  const policy = vscode.workspace.getConfiguration().get<string>("codeServer.versionPolicy", "ask");
  if (policy === "strict") {
    void vscode.window.showErrorMessage(
      t(
        `Version mismatch: local VS Code ${local.version} is not compatible with code-server ${
          codeServerVersion ?? `commit ${commit.slice(0, 12)}`
        }. Set codeServer.versionPolicy to "ask" or "compat" to allow the compatibility rewrite.`,
        `版本不一致：本地 VS Code ${local.version} 与 code-server ${
          codeServerVersion ?? `commit ${commit.slice(0, 12)}`
        } 不匹配。请把 codeServer.versionPolicy 设为 "ask" 或 "compat" 以启用兼容改写。`,
      ),
    );
    return false;
  }
  const versionMismatch = isVersionMismatch(codeServerVersion, local.version);
  if (versionMismatch === false) {
    // Same VS Code minor: the commit still differs because code-server embeds
    // its own commit, but the protocol should match. Rewrite silently.
    return true;
  }
  if (policy === "compat" || profile.compatModeConfirmed) {
    return true;
  }
  const tryText = t("Try Compatibility Mode", "尝试兼容模式");
  const cancelText = t("Cancel", "取消");
  const expectedMinor = codeServerVsCodeMinor(codeServerVersion);
  const mismatchText =
    versionMismatch === true
      ? t(
          `code-server ${codeServerVersion} bundles VS Code 1.${expectedMinor}, but this desktop is VS Code ${local.version}. ` +
            `The bridge can rewrite the handshake commit, but extension-host RPC differences between those VS Code versions can break features. ` +
            `For full functionality, install VS Code 1.${expectedMinor}.x.`,
          `code-server ${codeServerVersion} 内置 VS Code 1.${expectedMinor}，而本地是 VS Code ${local.version}。` +
            `桥接可以改写握手 commit，但两个 VS Code 版本之间的扩展宿主 RPC 差异可能导致部分功能异常。` +
            `要完整使用，请安装 VS Code 1.${expectedMinor}.x。`,
        )
      : t(
          `code-server reports commit ${commit.slice(0, 12)}, but this VS Code is ${local.version} (${local.commit.slice(0, 12)}). ` +
            `Compatibility mode rewrites the handshake commit; cross-version protocol support is best effort.`,
          `code-server 报告的 commit 是 ${commit.slice(0, 12)}，而本地 VS Code 是 ${local.version}（${local.commit.slice(0, 12)}）。` +
            `兼容模式会改写握手 commit；跨版本协议兼容性只能尽力而为。`,
        );
  const choice = await vscode.window.showWarningMessage(
    mismatchText,
    { modal: true },
    tryText,
    cancelText,
  );
  if (choice !== tryText) {
    return false;
  }
  profile.compatMode = true;
  profile.compatModeConfirmed = true;
  await store.updateProfile(profile);
  return true;
}

async function pickProfile(profile?: Profile): Promise<Profile | undefined> {
  if (profile) {
    return profile;
  }
  const profiles = store.getProfiles();
  if (profiles.length === 0) {
    const addText = t("Add Server", "添加服务器");
    const add = await vscode.window.showInformationMessage(
      t("No code-server profiles configured yet.", "还没有配置 code-server。"),
      addText,
    );
    if (add === addText) {
      await addProfile();
    }
    return undefined;
  }
  if (profiles.length === 1) {
    return profiles[0];
  }
  const picked = await vscode.window.showQuickPick(
    profiles.map((p) => ({ label: p.name, description: p.url, profile: p })),
    { placeHolder: t("Select a code-server", "选择 code-server") },
  );
  return picked?.profile;
}

async function promptPassword(profile: Profile): Promise<string | undefined> {
  const value = await vscode.window.showInputBox({
    prompt: t(`Password for ${profile.name}`, `请输入 ${profile.name} 的密码`),
    password: true,
    ignoreFocusOut: true,
    placeHolder: t(
      "Leave empty if authentication is disabled",
      "如果服务端未启用认证，可留空",
    ),
  });
  if (value === undefined) {
    return undefined;
  }
  await store.setPassword(profile.id, value);
  return value;
}

async function addProfile(): Promise<void> {
  const rawUrl = await vscode.window.showInputBox({
    prompt: t(
      "code-server URL (including any path prefix)",
      "code-server 地址（包含可能存在的路径前缀）",
    ),
    placeHolder: "https://code.example.com",
    ignoreFocusOut: true,
    validateInput: (value) => {
      try {
        parseBaseUrl(value);
        return undefined;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
  });
  if (!rawUrl) {
    return;
  }
  let url: URL;
  try {
    url = parseBaseUrl(rawUrl);
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    return;
  }
  const name = await vscode.window.showInputBox({
    prompt: t("Display name", "显示名称"),
    value: url.host,
    ignoreFocusOut: true,
  });
  if (!name) {
    return;
  }
  const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const profile: Profile = {
    id,
    name,
    url: url.toString().replace(/\/+$/, ""),
    basePath: "",
    verifyTls: true,
    defaultPath: "/home/coder",
    compatMode: false,
    compatModeConfirmed: false,
  };
  await store.addProfile(profile);
  const password = await promptPassword(profile);
  if (password === undefined) {
    serversProvider.refresh();
    return;
  }
  try {
    const commit = await runtime.getServerCommit(profile);
    await vscode.window.showInformationMessage(
      t(
        `Added ${profile.name}. code-server commit: ${commit.slice(0, 12)}.`,
        `已添加 ${profile.name}。code-server commit：${commit.slice(0, 12)}。`,
      ),
    );
  } catch (error) {
    void vscode.window.showWarningMessage(
      t(
        `Profile saved, but login failed: ${error instanceof Error ? error.message : String(error)}`,
        `配置已保存，但登录失败：${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }
  serversProvider.refresh();
}

async function editProfile(profile?: Profile): Promise<void> {
  const picked = await pickProfile(profile);
  if (!picked) {
    return;
  }

  const rawUrl = await vscode.window.showInputBox({
    prompt: t("code-server URL (including any path prefix)", "code-server 地址（包含可能存在的路径前缀）"),
    value: picked.url,
    ignoreFocusOut: true,
    validateInput: (value) => {
      try {
        parseBaseUrl(value);
        return undefined;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
  });
  if (rawUrl === undefined) {
    return;
  }
  let url: URL;
  try {
    url = parseBaseUrl(rawUrl);
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    return;
  }

  const name = await vscode.window.showInputBox({
    prompt: t("Display name", "显示名称"),
    value: picked.name,
    ignoreFocusOut: true,
  });
  if (!name) {
    return;
  }

  const defaultPath = await vscode.window.showInputBox({
    prompt: t("Default remote folder", "默认远程文件夹"),
    value: picked.defaultPath || "/home/coder",
    ignoreFocusOut: true,
  });
  if (defaultPath === undefined) {
    return;
  }

  const tlsChoice = await vscode.window.showQuickPick(
    [
      {
        label: t("Verify TLS certificate", "校验 TLS 证书"),
        description: t("Recommended for HTTPS", "HTTPS 推荐"),
        value: true,
      },
      {
        label: t("Allow self-signed / invalid certificate", "允许自签名/无效证书"),
        description: t("Disables certificate verification", "会关闭证书校验"),
        value: false,
      },
    ],
    {
      placeHolder: t(
        `TLS verification: ${picked.verifyTls === false ? "disabled" : "enabled"}`,
        `TLS 校验：${picked.verifyTls === false ? "已关闭" : "已开启"}`,
      ),
    },
  );
  if (!tlsChoice) {
    return;
  }

  const passwordChoice = await vscode.window.showQuickPick(
    [
      { label: t("Keep current password", "保留当前密码"), value: "keep" as const },
      { label: t("Set a new password", "设置新密码"), value: "new" as const },
    ],
    { placeHolder: t("Password", "密码") },
  );
  if (!passwordChoice) {
    return;
  }

  const updated: Profile = {
    ...picked,
    name,
    url: url.toString().replace(/\/+$/, ""),
    defaultPath: defaultPath || "/home/coder",
    verifyTls: tlsChoice.value,
  };
  const endpointChanged =
    updated.url !== picked.url || updated.verifyTls !== picked.verifyTls;
  if (endpointChanged) {
    // A different server/TLS setup invalidates the previous compatibility
    // confirmation and any cached client.
    updated.compatMode = false;
    updated.compatModeConfirmed = false;
  }

  const activeRules = store
    .getForwards()
    .filter((rule) => rule.profileId === picked.id && portManager.isActive(rule.id));
  const needsReconnect = endpointChanged || passwordChoice.value === "new";

  if (passwordChoice.value === "new") {
    const password = await promptPassword(updated);
    if (password === undefined) {
      return;
    }
  }

  if (needsReconnect) {
    for (const rule of store.getForwards().filter((r) => r.profileId === picked.id)) {
      await portManager.stop(rule.id);
    }
    await runtime.stopProfile(picked.id);
  }

  await store.updateProfile(updated);
  serversProvider.refresh();
  portsProvider.refresh();

  if (needsReconnect) {
    for (const rule of activeRules) {
      try {
        await portManager.start(rule);
      } catch (error) {
        logger.warn(
          `Could not restart forward ${rule.remotePort} after editing the profile: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    portsProvider.refresh();
  }

  void vscode.window.showInformationMessage(
    t(`Updated ${updated.name}.`, `已更新 ${updated.name}。`),
  );
}

async function removeProfile(profile?: Profile): Promise<void> {
  const picked = await pickProfile(profile);
  if (!picked) {
    return;
  }
  const removeText = t("Remove", "移除");
  const confirm = await vscode.window.showWarningMessage(
    t(
      `Remove ${picked.name} and all of its port forwards?`,
      `移除 ${picked.name} 及其所有端口转发？`,
    ),
    { modal: true },
    removeText,
  );
  if (confirm !== removeText) {
    return;
  }
  for (const rule of store.getForwards().filter((r) => r.profileId === picked.id)) {
    await portManager.stop(rule.id);
    await store.removeForward(rule.id);
  }
  await runtime.stopProfile(picked.id);
  await store.removeProfile(picked.id);
  serversProvider.refresh();
  portsProvider.refresh();
}

async function login(profile?: Profile): Promise<void> {
  const picked = await pickProfile(profile);
  if (!picked) {
    return;
  }
  const password = await promptPassword(picked);
  if (password === undefined) {
    return;
  }
  await runtime.stopProfile(picked.id);
  try {
    const client = await runtime.getClient(picked);
    await client.login();
    const commit = await runtime.getServerCommit(picked);
    await vscode.window.showInformationMessage(
      t(
        `Logged in to ${picked.name}. code-server commit: ${commit.slice(0, 12)}.`,
        `已登录 ${picked.name}。code-server commit：${commit.slice(0, 12)}。`,
      ),
    );
  } catch (error) {
    void vscode.window.showErrorMessage(
      t(
        `Login failed: ${error instanceof Error ? error.message : String(error)}`,
        `登录失败：${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }
}

async function connect(profile?: Profile): Promise<void> {
  if (!(await requireResolver())) {
    return;
  }
  const picked = await pickProfile(profile);
  if (!picked) {
    return;
  }
  try {
    await runtime.ensureLogin(picked);
  } catch (error) {
    const loginText = t("Login", "登录");
    const retry = await vscode.window.showErrorMessage(
      t(
        `Could not log in to ${picked.name}: ${error instanceof Error ? error.message : String(error)}`,
        `无法登录 ${picked.name}：${error instanceof Error ? error.message : String(error)}`,
      ),
      loginText,
    );
    if (retry === loginText) {
      await login(picked);
    }
    return;
  }
  if (!(await prepareCompatibility(picked))) {
    return;
  }
  const remotePath = await vscode.window.showInputBox({
    prompt: t("Remote folder path", "远程文件夹路径"),
    value: picked.defaultPath || "/home/coder",
    ignoreFocusOut: true,
  });
  if (remotePath === undefined) {
    return;
  }
  await openRemoteFolder(picked, remotePath);
}

async function openFolder(profile?: Profile): Promise<void> {
  if (!(await requireResolver())) {
    return;
  }
  const picked = await pickProfile(profile);
  if (!picked) {
    return;
  }
  if (!(await prepareCompatibility(picked))) {
    return;
  }
  const remotePath = await vscode.window.showInputBox({
    prompt: t("Remote folder path", "远程文件夹路径"),
    value: picked.defaultPath || "/home/coder",
    ignoreFocusOut: true,
  });
  if (remotePath === undefined) {
    return;
  }
  await openRemoteFolder(picked, remotePath);
}

async function forwardPort(profile?: Profile): Promise<void> {
  const picked = await pickProfile(profile);
  if (!picked) {
    return;
  }
  const remotePortText = await vscode.window.showInputBox({
    prompt: t("Remote port to forward", "要转发的远端端口"),
    placeHolder: "3000",
    ignoreFocusOut: true,
    validateInput: (value) => validatePort(value),
  });
  if (!remotePortText) {
    return;
  }
  const remotePort = Number(remotePortText);
  const localPortText = await vscode.window.showInputBox({
    prompt: t("Local port (blank = same as remote)", "本地端口（留空则与远端相同）"),
    value: String(remotePort),
    ignoreFocusOut: true,
    validateInput: (value) => (value ? validatePort(value) : undefined),
  });
  if (localPortText === undefined) {
    return;
  }
  const localPort = localPortText ? Number(localPortText) : remotePort;
  const rule: ForwardRule = {
    id: crypto.randomUUID().replace(/-/g, "").slice(0, 12),
    profileId: picked.id,
    remotePort,
    localPort,
  };
  try {
    const actual = await portManager.start(rule);
    await store.addForward({ ...rule, localPort: actual });
    portsProvider.refresh();
    const openText = t("Open", "打开");
    const copyText = t("Copy URL", "复制地址");
    const open = await vscode.window.showInformationMessage(
      t(
        `Forwarding remote ${remotePort} to http://127.0.0.1:${actual}.`,
        `已把远端 ${remotePort} 转发到 http://127.0.0.1:${actual}。`,
      ),
      openText,
      copyText,
    );
    if (open === openText) {
      await vscode.env.openExternal(vscode.Uri.parse(`http://127.0.0.1:${actual}`));
    } else if (open === copyText) {
      await vscode.env.clipboard.writeText(`http://127.0.0.1:${actual}`);
    }
  } catch (error) {
    void vscode.window.showErrorMessage(
      t(
        `Could not forward port: ${error instanceof Error ? error.message : String(error)}`,
        `端口转发失败：${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }
}

function validatePort(value: string): string | undefined {
  if (!/^\d+$/.test(value)) {
    return t("Enter a port number.", "请输入端口号。");
  }
  const port = Number(value);
  if (port < 1 || port > 65535) {
    return t("Port must be between 1 and 65535.", "端口必须在 1 到 65535 之间。");
  }
  return undefined;
}

async function pickForward(rule?: ForwardRule): Promise<ForwardRule | undefined> {
  if (rule) {
    return rule;
  }
  const forwards = store.getForwards();
  if (forwards.length === 0) {
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    forwards.map((entry) => {
      const profile = store.getProfile(entry.profileId);
      return {
        label: `${entry.remotePort} -> ${entry.localPort}`,
        description: profile?.name ?? entry.profileId,
        rule: entry,
      };
    }),
    { placeHolder: t("Select a forwarded port", "选择要操作的转发端口") },
  );
  return picked?.rule;
}

async function removeForward(rule?: ForwardRule): Promise<void> {
  const picked = await pickForward(rule);
  if (!picked) {
    return;
  }
  await portManager.stop(picked.id);
  await store.removeForward(picked.id);
  portsProvider.refresh();
}

async function openForward(rule?: ForwardRule): Promise<void> {
  const picked = await pickForward(rule);
  if (!picked) {
    return;
  }
  let localPort = portManager.getLocalPort(picked.id) ?? picked.localPort;
  if (!portManager.isActive(picked.id)) {
    try {
      localPort = await portManager.start(picked);
      portsProvider.refresh();
    } catch (error) {
      void vscode.window.showErrorMessage(
        t(
          `Could not start forward: ${error instanceof Error ? error.message : String(error)}`,
          `启动端口转发失败：${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      return;
    }
  }
  await vscode.env.openExternal(vscode.Uri.parse(`http://127.0.0.1:${localPort}`));
}

async function copyForwardUrl(rule?: ForwardRule): Promise<void> {
  const picked = await pickForward(rule);
  if (!picked) {
    return;
  }
  let localPort = portManager.getLocalPort(picked.id);
  if (!localPort) {
    try {
      localPort = await portManager.start(picked);
      portsProvider.refresh();
    } catch (error) {
      void vscode.window.showErrorMessage(
        t(
          `Could not start forward: ${error instanceof Error ? error.message : String(error)}`,
          `启动端口转发失败：${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      return;
    }
  }
  await vscode.env.clipboard.writeText(`http://127.0.0.1:${localPort}`);
  void vscode.window.showInformationMessage(
    t(`Copied http://127.0.0.1:${localPort}`, `已复制 http://127.0.0.1:${localPort}`),
  );
}

async function checkCompatibility(): Promise<void> {
  const picked = await pickProfile();
  if (!picked) {
    return;
  }
  try {
    const info = await runtime.getServerInfo(picked);
    const productPath = path.join(vscode.env.appRoot, "product.json");
    let localCommit = "";
    try {
      localCommit = (JSON.parse(fs.readFileSync(productPath, "utf8")) as { commit?: string }).commit ?? "";
    } catch {
      // ignore
    }
    const policy = vscode.workspace.getConfiguration().get<string>("codeServer.versionPolicy", "ask");
    const serverMinor = codeServerVsCodeMinor(info.codeServerVersion);
    const versionMismatch = isVersionMismatch(info.codeServerVersion, vscode.version);
    const expectedVsCode = serverMinor !== undefined ? `1.${serverMinor}.x` : "unknown";
    const message = t(
      `code-server: ${info.codeServerVersion ?? "unknown"}\n` +
        `code-server embedded VS Code: ${expectedVsCode}\n` +
        `Desktop VS Code: ${vscode.version} (${localCommit})\n` +
        `Version match: ${versionMismatch === false ? "yes" : versionMismatch === true ? "no" : "unknown"}\n` +
        `Version policy: ${policy}\n` +
        `Compatibility mode: ${picked.compatModeConfirmed ? "confirmed" : picked.compatMode ? "enabled (not confirmed)" : "disabled"}\n\n` +
        `code-server embeds its own commit, so the commit is always rewritten. ` +
        `The version comparison decides whether a compatibility warning is necessary.`,
      `code-server：${info.codeServerVersion ?? "未知"}\n` +
        `code-server 内置 VS Code：${expectedVsCode}\n` +
        `本地 VS Code：${vscode.version}（${localCommit}）\n` +
        `版本匹配：${versionMismatch === false ? "是" : versionMismatch === true ? "否" : "未知"}\n` +
        `版本策略：${policy}\n` +
        `兼容模式：${picked.compatModeConfirmed ? "已确认" : picked.compatMode ? "已启用（未确认）" : "未启用"}\n\n` +
        `code-server 使用自己的 commit，所以 commit 总会改写；` +
        `是否提示兼容性由 VS Code 版本号比较决定。`,
    );
    const copyText = t("Copy Details", "复制详情");
    const action = await vscode.window.showInformationMessage(message, { modal: true }, copyText);
    if (action === copyText) {
      await vscode.env.clipboard.writeText(message);
    }
  } catch (error) {
    void vscode.window.showErrorMessage(
      t(
        `Compatibility check failed: ${error instanceof Error ? error.message : String(error)}`,
        `兼容性检查失败：${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }
}

async function configureProposedApi(): Promise<void> {
  const autoText = t("Enable Automatically", "自动写入 argv.json");
  const openText = t("Open argv.json", "打开 argv.json");
  const copyText = t("Copy Snippet", "复制配置片段");
  const message = t(
    `This extension needs the proposed "resolvers" API.\n\n` +
      `The easiest option is to let the extension add this to argv.json automatically:\n\n` +
      `{\n  "enable-proposed-api": ["${EXTENSION_ID}"]\n}\n\n` +
      `Then fully quit and restart VS Code.`,
    `此扩展需要 proposed "resolvers" API。\n\n` +
      `最简单的方式是让扩展自动写入 argv.json：\n\n` +
      `{\n  "enable-proposed-api": ["${EXTENSION_ID}"]\n}\n\n` +
      `然后完全退出并重新启动 VS Code。`,
  );
  const action = await vscode.window.showInformationMessage(
    message,
    { modal: true },
    autoText,
    openText,
    copyText,
  );
  if (action === autoText) {
    await enableProposedApiAutomatically();
    return;
  }
  if (action === copyText) {
    await copyProposedApiSnippet(openText);
    return;
  }
  if (action === openText) {
    await openArgvJson(openText);
  }
}

async function copyProposedApiSnippet(openText: string): Promise<void> {
  await vscode.env.clipboard.writeText(`"enable-proposed-api": ["${EXTENSION_ID}"]`);
  const followup = await vscode.window.showInformationMessage(
    t(
      `Snippet copied. Paste it at the top level of argv.json, save, then fully quit and restart VS Code.\n\nOpening argv.json is the next step if you have not done it yet.`,
      `配置片段已复制。请把它粘贴到 argv.json 的顶层，保存后完全退出并重新启动 VS Code。\n\n如果还没打开 argv.json，请点下面的按钮。`,
    ),
    openText,
  );
  if (followup === openText) {
    await openArgvJson(openText);
  }
}

async function openArgvJson(openText: string): Promise<void> {
  let opened = false;
  try {
    await vscode.commands.executeCommand("workbench.action.configureRuntimeArguments");
    opened = true;
  } catch {
    // fall through to the manual instructions
  }
  const copyText = t("Copy Snippet", "复制配置片段");
  const message = opened
    ? t(
        `argv.json is open. Add this at the top level, save, then fully quit and restart VS Code:\n\n{"enable-proposed-api": ["${EXTENSION_ID}"]}`,
        `argv.json 已打开。请在顶层加入下面这一行，保存后完全退出并重新启动 VS Code：\n\n{"enable-proposed-api": ["${EXTENSION_ID}"]}`,
      )
    : t(
        `Open argv.json manually: Command Palette -> Preferences: Configure Runtime Arguments.\n\nAdd {"enable-proposed-api": ["${EXTENSION_ID}"]}, save, then fully quit and restart.`,
        `请手动打开 argv.json：命令面板 → 首选项：配置运行时参数。\n\n加入 {"enable-proposed-api": ["${EXTENSION_ID}"]}，保存后完全退出并重新启动。`,
      );
  const action = await vscode.window.showInformationMessage(message, copyText);
  if (action === copyText) {
    await copyProposedApiSnippet(openText);
  }
}

async function enableProposedApiAutomatically(): Promise<void> {
  const result = enableProposedApi(EXTENSION_ID, vscode.env.appRoot);
  if (result.errors.length > 0) {
    const copyText = t("Copy Manual Snippet", "复制手动配置片段");
    const action = await vscode.window.showErrorMessage(
      t(
        `Could not update argv.json automatically:\n${result.errors.join("\n")}`,
        `无法自动修改 argv.json：\n${result.errors.join("\n")}`,
      ),
      copyText,
    );
    if (action === copyText) {
      await vscode.env.clipboard.writeText(`"enable-proposed-api": ["${EXTENSION_ID}"]`);
    }
    return;
  }
  const files = result.files.join("\n");
  const quitText = t("Quit VS Code", "退出 VS Code");
  const laterText = t("Later", "稍后");
  const action = await vscode.window.showInformationMessage(
    result.changed
      ? t(
          `Updated:\n${files}\n\nFully quit VS Code and start it again for the change to take effect.`,
          `已修改：\n${files}\n\n请完全退出 VS Code 后重新启动，配置才会生效。`,
        )
      : t(
          `The entry already exists in:\n${files}\n\nFully quit VS Code and start it again if it is not active yet.`,
          `配置已存在于：\n${files}\n\n如果尚未生效，请完全退出并重新启动 VS Code。`,
        ),
    quitText,
    laterText,
  );
  if (action === quitText) {
    await vscode.commands.executeCommand("workbench.action.quit");
  }
}

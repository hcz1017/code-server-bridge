import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { LogSink } from "../logging";
import { ProfileStore } from "../config";
import { CodeServerRuntime } from "../codeServer/runtime";
import { Profile } from "../types";
import { t } from "../i18n";
import { loadVsdaSigner, VsdaSigner } from "../codeServer/signing";
import { codeServerVsCodeMinor, isVersionMismatch } from "../version";

export const AUTHORITY_PREFIX = "code-server";

export function remoteAuthority(profileId: string): string {
  return `${AUTHORITY_PREFIX}+${profileId}`;
}

export { codeServerVsCodeMinor, isVersionMismatch, versionMinor } from "../version";

export function localProduct(): { version: string; commit: string } {
  try {
    const productPath = path.join(vscode.env.appRoot, "product.json");
    const product = JSON.parse(fs.readFileSync(productPath, "utf8")) as {
      version?: string;
      commit?: string;
    };
    return { version: product.version ?? vscode.version, commit: product.commit ?? "" };
  } catch {
    return { version: vscode.version, commit: "" };
  }
}

function remoteAuthorityError(message: string): Error {
  const anyVscode = vscode as unknown as {
    RemoteAuthorityResolverError?: {
      NotAvailable: (message: string) => Error;
    };
  };
  if (anyVscode.RemoteAuthorityResolverError) {
    return anyVscode.RemoteAuthorityResolverError.NotAvailable(message);
  }
  return new Error(message);
}

export class AuthorityResolver {
  private readonly signer?: VsdaSigner;

  constructor(
    private readonly store: ProfileStore,
    private readonly runtime: CodeServerRuntime,
    private readonly logger: LogSink,
  ) {
    this.signer = loadVsdaSigner(vscode.env.appRoot, logger);
  }

  async resolve(authority: string, context?: { resolveAttempt?: number }): Promise<unknown> {
    const id = authority.startsWith(`${AUTHORITY_PREFIX}+`)
      ? authority.slice(AUTHORITY_PREFIX.length + 1)
      : authority;
    const profile = this.store.getProfile(id);
    if (!profile) {
      throw remoteAuthorityError(t(`Unknown code-server profile: ${id}`, `未知的 code-server 配置：${id}`));
    }

    this.logger.info(`Resolving remote authority for ${profile.name} (attempt ${context?.resolveAttempt ?? 1})`);
    let commit: string;
    let codeServerVersion: string | undefined;
    try {
      const info = await this.runtime.getServerInfo(profile);
      commit = info.commit;
      codeServerVersion = info.codeServerVersion;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw remoteAuthorityError(
        t(`Could not log in to ${profile.name}: ${message}`, `无法登录 ${profile.name}：${message}`),
      );
    }

    const local = localProduct();
    let rewrite = false;
    const policy = vscode.workspace
      .getConfiguration()
      .get<string>("codeServer.versionPolicy", "ask");
    if (!local.commit) {
      this.logger.warn("Could not read the local VS Code commit from product.json.");
      if (policy !== "strict") {
        rewrite = true;
      }
    } else if (commit !== local.commit) {
      if (policy === "strict") {
        throw remoteAuthorityError(
          t(
            `Version mismatch: local VS Code commit ${local.commit.slice(0, 12)} (${local.version}) != code-server commit ${commit.slice(0, 12)}. ` +
              `code-server embeds its own commit, so a stock VS Code client will normally differ. ` +
              `Set codeServer.versionPolicy to "compat" or "ask" to allow the compatibility rewrite.`,
            `版本不一致：本地 VS Code commit ${local.commit.slice(0, 12)}（${local.version}）与 code-server commit ${commit.slice(0, 12)} 不同。` +
              `code-server 使用自己的 commit，官方 VS Code 客户端默认一定会不同。` +
              `请把 codeServer.versionPolicy 设为 "compat" 或 "ask" 以启用兼容改写。`,
          ),
        );
      }
      // Never show a modal dialog from inside resolve(): it runs while the
      // remote window is starting and a hidden/queued modal can block the
      // authority forever. The "connect" command asks the user beforehand.
      rewrite = policy !== "strict";
      const versionMismatch = isVersionMismatch(codeServerVersion, local.version);
      if (rewrite && versionMismatch === true && !profile.compatModeConfirmed) {
        // Non-blocking warning: do not await UI from resolve().
        const detailsText = t("Details", "详情");
        void vscode.window
          .showWarningMessage(
            t(
              `code-server ${codeServerVersion ?? "unknown"} bundles VS Code 1.${codeServerVsCodeMinor(
                codeServerVersion,
              ) ?? "?"}, but this desktop is VS Code ${local.version}. Compatibility mode is enabled; cross-version features may break.`,
              `code-server ${codeServerVersion ?? "未知版本"} 内置 VS Code 1.${
                codeServerVsCodeMinor(codeServerVersion) ?? "?"
              }，而本地是 VS Code ${local.version}。已启用兼容模式；跨版本功能可能异常。`,
            ),
            detailsText,
          )
          .then((choice) => {
            if (choice === detailsText) {
              void vscode.commands.executeCommand("codeServer.checkCompatibility");
            }
          });
      }
      this.logger.warn(
        rewrite
          ? `Commit mismatch: compatibility rewrite enabled (code-server ${codeServerVersion ?? "unknown"}, local VS Code ${local.version}).`
          : "Commit mismatch: connection may be rejected.",
      );
    }

    const bridge = await this.runtime.getBridge(profile, rewrite, this.signer);
    this.logger.info(`Remote bridge ready on 127.0.0.1:${bridge.port} (rewrite=${rewrite})`);
    // Show the built-in Ports view. Its default tunnel service uses
    // ConnectionType.Tunnel through the same bridge, which also supports raw
    // TCP ports (not just HTTP/WebSocket).
    void vscode.commands
      .executeCommand("setContext", "forwardedPortsViewEnabled", true)
      .then(undefined, () => undefined);
    const ResolvedAuthority = (vscode as unknown as {
      ResolvedAuthority?: new (host: string, port: number, token?: string) => unknown;
    }).ResolvedAuthority;
    if (!ResolvedAuthority) {
      throw remoteAuthorityError(
        "This VS Code build does not expose vscode.ResolvedAuthority. Enable the proposed 'resolvers' API in argv.json.",
      );
    }
    return new ResolvedAuthority("127.0.0.1", bridge.port, "00000000000000000000");
  }

  getCanonicalURI(uri: vscode.Uri): vscode.Uri {
    return uri;
  }
}

export function registerAuthorityResolver(
  store: ProfileStore,
  runtime: CodeServerRuntime,
  logger: LogSink,
): vscode.Disposable | undefined {
  const workspace = vscode.workspace as unknown as {
    registerRemoteAuthorityResolver?: (
      authorityPrefix: string,
      resolver: AuthorityResolver,
    ) => vscode.Disposable;
  };
  if (!workspace.registerRemoteAuthorityResolver) {
    logger.error(
      "vscode.workspace.registerRemoteAuthorityResolver is unavailable. Enable the proposed 'resolvers' API in argv.json.",
    );
    return undefined;
  }
  try {
    const resolver = new AuthorityResolver(store, runtime, logger);
    const disposable = workspace.registerRemoteAuthorityResolver(AUTHORITY_PREFIX, resolver);
    const workspaceAny = vscode.workspace as unknown as {
      registerResourceLabelFormatter?: (formatter: unknown) => vscode.Disposable;
    };
    const formatter = workspaceAny.registerResourceLabelFormatter?.({
      scheme: "vscode-remote",
      authority: `${AUTHORITY_PREFIX}+*`,
      formatting: {
        label: "${path}",
        separator: "/",
        tildify: true,
        workspaceSuffix: "code-server",
      },
    });
    return formatter ? vscode.Disposable.from(disposable, formatter) : disposable;
  } catch (error) {
    logger.error(
      t(
        `Could not register the remote authority resolver: ${error instanceof Error ? error.message : String(error)}`,
        `注册远程 authority 失败：${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    return undefined;
  }
}

export async function openRemoteFolder(
  profile: Profile,
  remotePath: string,
): Promise<void> {
  let folder = remotePath.trim();
  if (!folder) {
    folder = profile.defaultPath || "/home/coder";
  }
  if (!folder.startsWith("/")) {
    folder = "/" + folder;
  }
  const uri = vscode.Uri.from({
    scheme: "vscode-remote",
    authority: remoteAuthority(profile.id),
    path: folder,
  });
  await vscode.commands.executeCommand("vscode.openFolder", uri, { forceNewWindow: true });
}

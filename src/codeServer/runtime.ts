import * as vscode from "vscode";
import { LogSink } from "../logging";
import { ProfileStore } from "../config";
import { Profile } from "../types";
import { CodeServerClient } from "./client";
import { RemoteBridgeServer } from "./bridge";
import { VsdaSigner } from "./signing";

interface ProfileRuntime {
  client: CodeServerClient;
  commit?: string;
  codeServerVersion?: string;
  bridge?: RemoteBridgeServer;
  bridgeRewrite?: boolean;
  infoAt?: number;
}

function connectTimeout(): number {
  const value = vscode.workspace
    .getConfiguration("codeServer")
    .get<number>("connectTimeout", 15000);
  return typeof value === "number" && value > 0 ? value : 15000;
}

export class CodeServerRuntime {
  private readonly runtimes = new Map<string, ProfileRuntime>();

  constructor(
    private readonly store: ProfileStore,
    private readonly logger: LogSink,
  ) {}

  async getClient(profile: Profile): Promise<CodeServerClient> {
    let runtime = this.runtimes.get(profile.id);
    if (runtime) {
      return runtime.client;
    }
    const password = (await this.store.getPassword(profile.id)) ?? "";
    const timeout = connectTimeout();
    const client = new CodeServerClient(profile, password, this.logger, timeout);
    runtime = { client };
    this.runtimes.set(profile.id, runtime);
    return client;
  }

  async ensureLogin(profile: Profile): Promise<CodeServerClient> {
    const client = await this.getClient(profile);
    await client.ensureSession();
    return client;
  }

  async getServerCommit(profile: Profile): Promise<string> {
    return (await this.getServerInfo(profile)).commit;
  }

  async getServerInfo(
    profile: Profile,
    force = false,
  ): Promise<{ commit: string; codeServerVersion?: string }> {
    const client = await this.ensureLogin(profile);
    const current = this.runtimes.get(profile.id);
    if (
      !force &&
      current?.commit &&
      current.infoAt &&
      Date.now() - current.infoAt < 5000
    ) {
      return { commit: current.commit, codeServerVersion: current.codeServerVersion };
    }
    const commit = await client.getServerCommit();
    let codeServerVersion: string | undefined;
    try {
      codeServerVersion = await client.getCodeServerVersion();
    } catch (error) {
      this.logger.debug(
        `Could not read code-server version: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!codeServerVersion && current?.codeServerVersion) {
      // Keep the last known version across a transient failure instead of
      // downgrading a known compatibility result to "unknown".
      codeServerVersion = current.codeServerVersion;
    }
    if (current) {
      current.commit = commit;
      current.codeServerVersion = codeServerVersion;
      current.infoAt = Date.now();
    }
    return { commit, codeServerVersion };
  }

  async getBridge(profile: Profile, rewriteCommit: boolean, signer?: VsdaSigner): Promise<RemoteBridgeServer> {
    const client = await this.ensureLogin(profile);
    const commit = await this.getServerCommit(profile);
    let runtime = this.runtimes.get(profile.id);
    if (!runtime) {
      runtime = { client };
      this.runtimes.set(profile.id, runtime);
    }
    if (runtime.bridge && runtime.bridgeRewrite === rewriteCommit) {
      // The port stays stable across reconnects, but the embedded commit can
      // change when code-server is restarted or upgraded.
      runtime.bridge.updateServerCommit(commit);
      return runtime.bridge;
    }
    if (runtime.bridge) {
      await runtime.bridge.stop();
      runtime.bridge = undefined;
    }
    let bridge: RemoteBridgeServer;
    const prepare = async () => {
      const latest = await this.getServerInfo(profile);
      bridge.updateServerCommit(latest.commit);
    };
    const refresh = async () => {
      const latest = await this.getServerInfo(profile, true);
      bridge.updateServerCommit(latest.commit);
    };
    bridge = new RemoteBridgeServer({
      client,
      serverCommit: commit,
      rewriteCommit,
      signer,
      logger: this.logger,
      handshakeTimeoutMs: connectTimeout(),
      prepare,
      refresh,
    });
    await bridge.start();
    runtime.bridge = bridge;
    runtime.bridgeRewrite = rewriteCommit;
    return bridge;
  }

  async stopProfile(profileId: string): Promise<void> {
    const runtime = this.runtimes.get(profileId);
    if (!runtime) {
      return;
    }
    await runtime.bridge?.stop();
    this.runtimes.delete(profileId);
  }

  async stopAll(): Promise<void> {
    for (const [id] of this.runtimes) {
      await this.stopProfile(id);
    }
  }
}

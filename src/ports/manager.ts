import { LogSink } from "../logging";
import { ProfileStore } from "../config";
import { ForwardRule } from "../types";
import { CodeServerRuntime } from "../codeServer/runtime";
import { PortForwardProxy } from "./proxy";

export interface ActiveForward {
  rule: ForwardRule;
  localPort: number;
}

export class PortForwardManager {
  private readonly proxies = new Map<string, PortForwardProxy>();
  private readonly ports = new Map<string, number>();

  constructor(
    private readonly store: ProfileStore,
    private readonly runtime: CodeServerRuntime,
    private readonly logger: LogSink,
  ) {}

  getActive(): ActiveForward[] {
    const result: ActiveForward[] = [];
    for (const rule of this.store.getForwards()) {
      const localPort = this.ports.get(rule.id);
      if (localPort) {
        result.push({ rule, localPort });
      }
    }
    return result;
  }

  isActive(id: string): boolean {
    return this.proxies.has(id);
  }

  getLocalPort(id: string): number | undefined {
    return this.ports.get(id);
  }

  async start(rule: ForwardRule): Promise<number> {
    const existing = this.proxies.get(rule.id);
    if (existing) {
      return existing.actualLocalPort;
    }
    const profile = this.store.getProfile(rule.profileId);
    if (!profile) {
      throw new Error(`Unknown code-server profile: ${rule.profileId}`);
    }
    const client = await this.runtime.ensureLogin(profile);
    const proxy = new PortForwardProxy({
      client,
      remotePort: rule.remotePort,
      localPort: rule.localPort,
      logger: this.logger,
    });
    const localPort = await proxy.start();
    this.proxies.set(rule.id, proxy);
    this.ports.set(rule.id, localPort);
    if (localPort !== rule.localPort) {
      rule.localPort = localPort;
      await this.store.addForward(rule);
    }
    return localPort;
  }

  async stop(id: string): Promise<void> {
    const proxy = this.proxies.get(id);
    this.proxies.delete(id);
    this.ports.delete(id);
    if (proxy) {
      await proxy.stop();
    }
  }

  async stopAll(): Promise<void> {
    for (const id of Array.from(this.proxies.keys())) {
      await this.stop(id);
    }
  }
}

import * as vscode from "vscode";
import { ForwardRule, Profile } from "./types";
import { normalizeBasePath } from "./url";

const PROFILES_KEY = "codeServer.profiles";
const FORWARDS_KEY = "codeServer.forwards";
const PASSWORD_PREFIX = "codeServer.password.";

export { normalizeBasePath, parseBaseUrl } from "./url";

export function profileBasePath(profile: Profile): string {
  return normalizeBasePath(profile.basePath);
}

export class ProfileStore {
  constructor(private readonly context: vscode.ExtensionContext) {}

  getProfiles(): Profile[] {
    const raw = vscode.workspace.getConfiguration().get<Profile[]>(PROFILES_KEY, []);
    if (!Array.isArray(raw)) {
      return [];
    }
    // Settings Sync or a manual edit can put malformed entries here. Ignore
    // them instead of crashing every tree/command.
    return raw.filter(
      (profile): profile is Profile =>
        !!profile &&
        typeof profile.id === "string" &&
        typeof profile.name === "string" &&
        typeof profile.url === "string",
    );
  }

  getProfile(id: string): Profile | undefined {
    return this.getProfiles().find((p) => p.id === id);
  }

  async saveProfiles(profiles: Profile[]): Promise<void> {
    await vscode.workspace
      .getConfiguration()
      .update(PROFILES_KEY, profiles, vscode.ConfigurationTarget.Global);
  }

  async addProfile(profile: Profile): Promise<void> {
    const profiles = this.getProfiles().filter((p) => p.id !== profile.id);
    profiles.push(profile);
    await this.saveProfiles(profiles);
  }

  async updateProfile(profile: Profile): Promise<void> {
    const profiles = this.getProfiles();
    const index = profiles.findIndex((p) => p.id === profile.id);
    if (index === -1) {
      profiles.push(profile);
    } else {
      profiles[index] = profile;
    }
    await this.saveProfiles(profiles);
  }

  async removeProfile(id: string): Promise<void> {
    await this.saveProfiles(this.getProfiles().filter((p) => p.id !== id));
    await this.context.secrets.delete(PASSWORD_PREFIX + id);
  }

  async getPassword(id: string): Promise<string | undefined> {
    return this.context.secrets.get(PASSWORD_PREFIX + id);
  }

  async setPassword(id: string, password: string): Promise<void> {
    await this.context.secrets.store(PASSWORD_PREFIX + id, password);
  }

  async deletePassword(id: string): Promise<void> {
    await this.context.secrets.delete(PASSWORD_PREFIX + id);
  }

  getForwards(): ForwardRule[] {
    const raw = this.context.globalState.get<ForwardRule[]>(FORWARDS_KEY, []);
    if (!Array.isArray(raw)) {
      return [];
    }
    return raw.filter(
      (rule): rule is ForwardRule =>
        !!rule &&
        typeof rule.id === "string" &&
        typeof rule.profileId === "string" &&
        typeof rule.remotePort === "number" &&
        typeof rule.localPort === "number",
    );
  }

  async saveForwards(forwards: ForwardRule[]): Promise<void> {
    await this.context.globalState.update(FORWARDS_KEY, forwards);
  }

  async addForward(rule: ForwardRule): Promise<void> {
    const forwards = this.getForwards().filter((f) => f.id !== rule.id);
    forwards.push(rule);
    await this.saveForwards(forwards);
  }

  async removeForward(id: string): Promise<void> {
    await this.saveForwards(this.getForwards().filter((f) => f.id !== id));
  }
}

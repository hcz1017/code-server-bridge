import * as vscode from "vscode";
import { ProfileStore } from "../config";
import { ForwardRule, Profile } from "../types";
import { PortForwardManager } from "../ports/manager";

export class ServersProvider implements vscode.TreeDataProvider<Profile> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(private readonly store: ProfileStore) {}

  refresh(): void {
    this.changed.fire();
  }

  getTreeItem(element: Profile): vscode.TreeItem {
    const item = new vscode.TreeItem(element.name, vscode.TreeItemCollapsibleState.None);
    item.description = element.url;
    item.tooltip = `${element.name}\n${element.url}\nDefault path: ${element.defaultPath || "/home/coder"}`;
    item.contextValue = "codeServerProfile";
    item.iconPath = new vscode.ThemeIcon("remote");
    item.command = {
      command: "codeServer.connect",
      title: "Connect",
      arguments: [element],
    };
    return item;
  }

  getChildren(): Profile[] {
    return this.store.getProfiles();
  }
}

interface ForwardNode {
  rule: ForwardRule;
  profile?: Profile;
  active: boolean;
  localPort: number;
}

export class PortsProvider implements vscode.TreeDataProvider<ForwardNode> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(
    private readonly store: ProfileStore,
    private readonly manager: PortForwardManager,
  ) {}

  refresh(): void {
    this.changed.fire();
  }

  getTreeItem(element: ForwardNode): vscode.TreeItem {
    const label = `${element.rule.remotePort} -> ${element.localPort}`;
    const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
    item.description = element.active
      ? element.profile?.name ?? element.rule.profileId
      : `${element.profile?.name ?? element.rule.profileId} (stopped)`;
    item.tooltip = `Remote 127.0.0.1:${element.rule.remotePort}\nLocal http://127.0.0.1:${element.localPort}\nProfile: ${
      element.profile?.name ?? element.rule.profileId
    }`;
    item.contextValue = "codeServerForward";
    item.iconPath = new vscode.ThemeIcon(element.active ? "plug" : "debug-disconnect");
    item.command = {
      command: "codeServer.openForward",
      title: "Open",
      arguments: [element.rule],
    };
    return item;
  }

  getChildren(): ForwardNode[] {
    const active = new Map(this.manager.getActive().map((entry) => [entry.rule.id, entry.localPort]));
    return this.store.getForwards().map((rule) => ({
      rule,
      profile: this.store.getProfile(rule.profileId),
      active: active.has(rule.id),
      localPort: active.get(rule.id) ?? rule.localPort,
    }));
  }
}

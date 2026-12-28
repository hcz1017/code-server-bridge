import assert from "node:assert/strict";
import { test } from "node:test";

class Disposable {
  static from(..._items: unknown[]): Disposable {
    return new Disposable();
  }
  dispose(): void {
    // noop
  }
}

class ResolvedAuthority {
  constructor(
    public readonly host: string,
    public readonly port: number,
    public readonly token?: string,
  ) {}
}

class TreeItem {
  description?: string;
  tooltip?: string;
  contextValue?: string;
  iconPath?: unknown;
  command?: unknown;
  constructor(
    public label: string,
    public collapsibleState?: number,
  ) {}
}

class EventEmitter<T = unknown> {
  readonly event = (_listener: (value: T) => unknown) => new Disposable();
  fire(_value?: T): void {
    // noop
  }
}

class ThemeIcon {
  constructor(public readonly id: string) {}
}

const commands = new Map<string, (...args: unknown[]) => unknown>();
const settings = new Map<string, unknown>();
let capturedResolver:
  | { prefix: string; resolver: { resolve: (authority: string, context?: unknown) => Promise<unknown> } }
  | undefined;

const mockVscode = {
  version: "1.133.0",
  Disposable,
  EventEmitter,
  ResolvedAuthority,
  TreeItem,
  ThemeIcon,
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  RemoteAuthorityResolverError: {
    NotAvailable: (message: string) => new Error(message),
  },
  env: {
    appRoot: "/usr/share/code/resources/app",
    openExternal: async () => true,
    clipboard: { writeText: async () => undefined },
  },
  Uri: {
    from: (components: unknown) => components,
    parse: (value: string) => ({ toString: () => value }),
  },
  window: {
    createOutputChannel: () => ({
      appendLine: () => undefined,
      show: () => undefined,
      dispose: () => undefined,
    }),
    createTreeView: () => new Disposable(),
    showInformationMessage: async () => undefined,
    showWarningMessage: async () => undefined,
    showErrorMessage: async () => undefined,
    showInputBox: async (): Promise<unknown> => undefined,
    showQuickPick: async (): Promise<unknown> => undefined,
    withProgress: async (_options: unknown, task: () => unknown) => task(),
  },
  workspace: {
    getConfiguration: () => ({
      get: (key: string, fallback: unknown) => (settings.has(key) ? settings.get(key) : fallback),
      update: async (key: string, value: unknown) => {
        settings.set(key, value);
      },
    }),
    onDidChangeConfiguration: () => new Disposable(),
    registerRemoteAuthorityResolver: (prefix: string, resolver: unknown) => {
      capturedResolver = {
        prefix,
        resolver: resolver as {
          resolve: (authority: string, context?: unknown) => Promise<unknown>;
        },
      };
      return new Disposable();
    },
    registerResourceLabelFormatter: () => new Disposable(),
  },
  commands: {
    registerCommand: (id: string, callback: (...args: unknown[]) => unknown) => {
      commands.set(id, callback);
      return new Disposable();
    },
    executeCommand: async () => undefined,
  },
};

test("extension activates and registers its commands and resolver", async () => {
  const Module = require("module") as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const originalLoad = Module._load;
  Module._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === "vscode") {
      return mockVscode;
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const extension = require("../src/extension.ts") as {
      activate: (context: unknown) => Promise<void>;
      deactivate: () => Promise<void>;
    };
    const context = {
      subscriptions: [] as Disposable[],
      secrets: {
        get: async () => undefined,
        store: async () => undefined,
        delete: async () => undefined,
      },
      globalState: {
        get: (_key: string, fallback: unknown) => fallback,
        update: async () => undefined,
      },
    };
    await extension.activate(context);
    assert.equal(capturedResolver?.prefix, "code-server");
    assert.ok(commands.has("codeServer.addProfile"));
    assert.ok(commands.has("codeServer.editProfile"));
    assert.ok(commands.has("codeServer.connect"));
    assert.ok(commands.has("codeServer.forwardPort"));
    assert.ok(commands.has("codeServer.checkCompatibility"));
    assert.ok(context.subscriptions.length > 0);

    // Edit-profile flow: URL, name, default path, TLS choice, keep password.
    const existing = {
      id: "profile-1",
      name: "old",
      url: "https://old.example.com",
      verifyTls: true,
      defaultPath: "/home/coder",
    };
    settings.set("codeServer.profiles", [existing]);
    let inputStep = 0;
    const inputs = ["https://new.example.com", "new", "/workspace"];
    mockVscode.window.showInputBox = async () => inputs[inputStep++];
    let pickStep = 0;
    mockVscode.window.showQuickPick = async () => {
      pickStep += 1;
      return pickStep === 1 ? { value: false } : { value: "keep" };
    };
    await commands.get("codeServer.editProfile")!(existing);
    const saved = settings.get("codeServer.profiles") as Array<Record<string, unknown>>;
    assert.equal(saved[0].url, "https://new.example.com");
    assert.equal(saved[0].name, "new");
    assert.equal(saved[0].defaultPath, "/workspace");
    assert.equal(saved[0].verifyTls, false);

    await extension.deactivate();
  } finally {
    Module._load = originalLoad;
    commands.clear();
    settings.clear();
    capturedResolver = undefined;
  }
});

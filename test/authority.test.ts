import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const localRoot = fs.mkdtempSync(path.join(os.tmpdir(), "code-server-bridge-test-"));
fs.writeFileSync(
  path.join(localRoot, "product.json"),
  JSON.stringify({ version: "1.133.0", commit: "c".repeat(40) }),
);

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

let policy = "ask";
let promptAnswer: string | undefined = "Try Compatibility Mode";
let promptCount = 0;

const mockVscode = {
  version: "1.133.0",
  env: { appRoot: localRoot },
  Disposable,
  ResolvedAuthority,
  workspace: {
    getConfiguration: () => ({
      get: (key: string, fallback: unknown) => (key === "codeServer.versionPolicy" ? policy : fallback),
    }),
  },
  commands: {
    executeCommand: async () => undefined,
  },
  window: {
    showWarningMessage: async () => {
      promptCount++;
      return promptAnswer;
    },
  },
  RemoteAuthorityResolverError: {
    NotAvailable: (message: string) => new Error(message),
  },
};

function loadAuthorityModule(): typeof import("../src/remote/authority") {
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
    return require("../src/remote/authority") as typeof import("../src/remote/authority");
  } finally {
    Module._load = originalLoad;
  }
}

function makeHarness(serverCommit: string) {
  const profile = {
    id: "test",
    name: "test",
    url: "https://code.example.com",
    compatMode: false,
  };
  const store = {
    getProfile: (id: string) => (id === "test" ? profile : undefined),
    updateProfile: async (updated: typeof profile) => {
      Object.assign(profile, updated);
    },
  };
  let bridgeRewrite: boolean | undefined;
  const runtime = {
    getServerInfo: async () => ({ commit: serverCommit, codeServerVersion: "4.145.2" }),
    getBridge: async (_profile: unknown, rewrite: boolean) => {
      bridgeRewrite = rewrite;
      return { port: 4321 };
    },
  };
  const { AuthorityResolver } = loadAuthorityModule();
  const logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  return {
    resolver: new AuthorityResolver(store as never, runtime as never, logger),
    profile,
    getBridgeRewrite: () => bridgeRewrite,
  };
}

test("enables compatibility rewrite and warns without blocking resolve", async () => {
  policy = "ask";
  promptAnswer = "Try Compatibility Mode";
  promptCount = 0;
  const harness = makeHarness("d".repeat(40));
  const result = (await harness.resolver.resolve("code-server+test", { resolveAttempt: 1 })) as ResolvedAuthority;
  assert.equal(result.host, "127.0.0.1");
  assert.equal(result.port, 4321);
  assert.equal(promptCount, 1);
  assert.equal(harness.getBridgeRewrite(), true);
});

test("does not rewrite in strict mode", async () => {
  policy = "strict";
  promptCount = 0;
  const harness = makeHarness("e".repeat(40));
  await assert.rejects(
    () => Promise.resolve(harness.resolver.resolve("code-server+test", { resolveAttempt: 1 })),
    /Version mismatch/,
  );
  assert.equal(promptCount, 0);
  assert.equal(harness.getBridgeRewrite(), undefined);
});

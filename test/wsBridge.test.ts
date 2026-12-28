import assert from "node:assert/strict";
import * as http from "http";
import { test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { CodeServerClient } from "../src/codeServer/client";
import { RemoteBridgeServer } from "../src/codeServer/bridge";

const SERVER_COMMIT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CLIENT_COMMIT = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const UUID = "123e4567-e89b-12d3-a456-426614174000";

function frame(message: unknown, type = 2): Buffer {
  const data = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.alloc(13);
  header[0] = type;
  header.writeUInt32BE(data.length, 9);
  return Buffer.concat([header, data]);
}

function parseFrames(buffer: Buffer): Array<{ type: number; message?: unknown }> {
  const frames: Array<{ type: number; message?: unknown }> = [];
  let offset = 0;
  while (offset + 13 <= buffer.length) {
    const length = buffer.readUInt32BE(offset + 9);
    const end = offset + 13 + length;
    if (end > buffer.length) {
      break;
    }
    const type = buffer[offset];
    const data = buffer.subarray(offset + 13, end);
    frames.push({ type, message: type === 2 ? JSON.parse(data.toString("utf8")) : undefined });
    offset = end;
  }
  return frames;
}

const logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

test("WebSocket transport: signs server challenge and rewrites commit", async () => {
  let upstreamUrl = "";
  let upstreamCookie = "";
  let serverCommitSeen = "";

  const server = http.createServer((req, res) => {
    if (req.url === "/login") {
      res.writeHead(302, { "Set-Cookie": "code-server-session=test-session; Path=/", Location: "/" });
      res.end();
      return;
    }
    if (req.url === "/version") {
      res.end(SERVER_COMMIT);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  server.on("upgrade", (req, socket, head) => {
    upstreamUrl = req.url ?? "";
    upstreamCookie = String(req.headers.cookie ?? "");
    wss.handleUpgrade(req, socket, head, (ws) => {
      let incoming = Buffer.alloc(0);
      ws.on("message", (data) => {
        const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        incoming = Buffer.concat([incoming, chunk]);
        for (;;) {
          if (incoming.length < 13) {
            break;
          }
          const length = incoming.readUInt32BE(9);
          if (incoming.length < 13 + length) {
            break;
          }
          const frameBuffer = incoming.subarray(0, 13 + length);
          incoming = incoming.subarray(13 + length);
          if (frameBuffer[0] !== 2) {
            continue;
          }
          const message = JSON.parse(frameBuffer.subarray(13).toString("utf8")) as {
            type?: string;
            data?: string;
            commit?: string;
          };
          if (message.type === "auth") {
            ws.send(frame({ type: "sign", data: "server-challenge", signedData: UUID }), { binary: true });
          } else if (message.type === "connectionType") {
            serverCommitSeen = message.commit ?? "";
            ws.send(frame({ type: "ok" }), { binary: true });
          }
        }
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const client = new CodeServerClient(
    { id: "test", name: "test", url: `http://127.0.0.1:${address.port}`, verifyTls: true },
    "password",
    logger,
  );
  await client.login();
  const bridge = new RemoteBridgeServer({
    client,
    serverCommit: SERVER_COMMIT,
    rewriteCommit: true,
    signer: (data) => `signed:${data}`,
    logger,
  });
  const port = await bridge.start();

  const clientWs = new WebSocket(
    `ws://127.0.0.1:${port}/stable-client?reconnectionToken=abc&reconnection=false&skipWebSocketFrames=false`,
  );
  const received: Buffer[] = [];
  clientWs.on("message", (data) => {
    received.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
  });
  await new Promise<void>((resolve, reject) => {
    clientWs.once("open", () => resolve());
    clientWs.once("error", reject);
  });
  clientWs.send(frame({ type: "auth", auth: "0000", data: "client-challenge" }), { binary: true });

  await waitFor(
    () =>
      parseFrames(Buffer.concat(received)).some(
        (entry) => (entry.message as { type?: string; signedData?: string })?.signedData === "signed:client-challenge",
      ),
    2000,
  );
  clientWs.send(
    frame({
      type: "connectionType",
      commit: CLIENT_COMMIT,
      signedData: "signed-server-challenge",
      desiredConnectionType: 1,
    }),
    { binary: true },
  );
  await waitFor(() => serverCommitSeen === SERVER_COMMIT, 2000);
  assert.equal(serverCommitSeen, SERVER_COMMIT);
  assert.match(upstreamUrl, /skipWebSocketFrames=false/);
  assert.equal(upstreamCookie, "code-server-session=test-session");

  clientWs.terminate();
  await bridge.stop();
  wss.close();
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test("retries the upstream WebSocket once after a session refresh", async () => {
  let rejectUpgrade = true;
  let refreshCount = 0;
  let serverCommitSeen = "";
  const server = http.createServer((req, res) => {
    if (req.url === "/login") {
      res.writeHead(302, { "Set-Cookie": "code-server-session=retry-session; Path=/", Location: "/" });
      res.end();
      return;
    }
    if (req.url === "/version") {
      res.end(SERVER_COMMIT);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  server.on("upgrade", (req, socket, head) => {
    if (rejectUpgrade) {
      rejectUpgrade = false;
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      let incoming = Buffer.alloc(0);
      ws.on("message", (data) => {
        const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        incoming = Buffer.concat([incoming, chunk]);
        for (;;) {
          if (incoming.length < 13) break;
          const length = incoming.readUInt32BE(9);
          if (incoming.length < 13 + length) break;
          const frameBuffer = incoming.subarray(0, 13 + length);
          incoming = incoming.subarray(13 + length);
          if (frameBuffer[0] !== 2) continue;
          const message = JSON.parse(frameBuffer.subarray(13).toString("utf8")) as {
            type?: string;
            data?: string;
            commit?: string;
          };
          if (message.type === "auth") {
            ws.send(frame({ type: "sign", data: "server-challenge", signedData: UUID }), { binary: true });
          } else if (message.type === "connectionType") {
            serverCommitSeen = message.commit ?? "";
            ws.send(frame({ type: "ok" }), { binary: true });
          }
        }
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const client = new CodeServerClient(
    { id: "test", name: "test", url: `http://127.0.0.1:${address.port}`, verifyTls: true },
    "password",
    logger,
  );
  await client.login();
  const bridge = new RemoteBridgeServer({
    client,
    serverCommit: SERVER_COMMIT,
    rewriteCommit: true,
    signer: (data) => `signed:${data}`,
    logger,
    refresh: async () => {
      refreshCount += 1;
    },
  });
  const port = await bridge.start();
  const clientWs = new WebSocket(
    `ws://127.0.0.1:${port}/stable-client?reconnectionToken=abc&reconnection=false&skipWebSocketFrames=false`,
  );
  const received: Buffer[] = [];
  clientWs.on("message", (data) => {
    received.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
  });
  await new Promise<void>((resolve, reject) => {
    clientWs.once("open", () => resolve());
    clientWs.once("error", reject);
  });
  clientWs.send(frame({ type: "auth", auth: "0000", data: "client-challenge" }), { binary: true });
  await waitFor(
    () =>
      parseFrames(Buffer.concat(received)).some(
        (entry) => (entry.message as { signedData?: string })?.signedData === "signed:client-challenge",
      ),
    3000,
  );
  clientWs.send(
    frame({
      type: "connectionType",
      commit: CLIENT_COMMIT,
      signedData: "signed-server-challenge",
      desiredConnectionType: 1,
    }),
    { binary: true },
  );
  await waitFor(() => serverCommitSeen === SERVER_COMMIT, 3000);
  assert.equal(refreshCount, 1);
  assert.equal(serverCommitSeen, SERVER_COMMIT);

  clientWs.terminate();
  await bridge.stop();
  wss.close();
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}

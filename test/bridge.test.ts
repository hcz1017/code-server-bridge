import assert from "node:assert/strict";
import * as http from "http";
import * as net from "net";
import { Duplex } from "stream";
import { test } from "node:test";
import { CodeServerClient } from "../src/codeServer/client";
import { RemoteBridgeServer } from "../src/codeServer/bridge";

const SERVER_COMMIT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CLIENT_COMMIT = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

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

async function createMockCodeServer(): Promise<{
  url: string;
  close: () => Promise<void>;
  seen: { url?: string; headers?: http.IncomingHttpHeaders };
}> {
  const seen: { url?: string; headers?: http.IncomingHttpHeaders } = {};
  const sockets = new Set<Duplex>();
  const server = http.createServer((req, res) => {
    if (req.url === "/login") {
      res.writeHead(302, {
        "Set-Cookie": "code-server-session=test-session; Path=/",
        Location: "/",
      });
      res.end();
      return;
    }
    if (req.url === "/version") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(SERVER_COMMIT);
      return;
    }
    if (req.url?.startsWith("/vscode-remote-resource")) {
      if (!req.headers.cookie) {
        res.writeHead(401);
        res.end("missing cookie");
        return;
      }
      res.writeHead(200, { "Content-Type": "image/svg+xml" });
      res.end("icon-data");
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    seen.url = req.url;
    seen.headers = req.headers;
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        "Sec-WebSocket-Accept: dummy\r\n\r\n",
    );
    socket.on("data", (chunk) => socket.write(chunk));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
      server.closeAllConnections?.();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
    seen,
  };
}

test("bridge rewrites the client handshake commit and forwards the session cookie", async () => {
  const mock = await createMockCodeServer();
  const client = new CodeServerClient(
    {
      id: "test",
      name: "test",
      url: mock.url,
      verifyTls: true,
    },
    "password",
    logger,
  );
  await client.login();
  assert.equal(await client.getServerCommit(), SERVER_COMMIT);

  const bridge = new RemoteBridgeServer({
    client,
    serverCommit: SERVER_COMMIT,
    rewriteCommit: true,
    logger,
  });
  const bridgePort = await bridge.start();

  const icon = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    http
      .get(`http://127.0.0.1:${bridgePort}/vscode-remote-resource?path=%2Ftmp%2Ficon.svg`, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      })
      .on("error", reject);
  });
  assert.equal(icon.status, 200);
  assert.equal(icon.body, "icon-data");

  const iconWithProductPath = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    http
      .get(
        `http://127.0.0.1:${bridgePort}/stable-${CLIENT_COMMIT}/vscode-remote-resource?path=%2Ftmp%2Ficon.svg`,
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
          );
          res.on("error", reject);
        },
      )
      .on("error", reject);
  });
  assert.equal(iconWithProductPath.status, 200);
  assert.equal(iconWithProductPath.body, "icon-data");

  const socket = net.connect(bridgePort, "127.0.0.1");
  const chunks: Buffer[] = [];
  socket.on("data", (chunk) => chunks.push(chunk));

  const upgradeRequest =
    "GET ws://localhost/stable-client?reconnectionToken=abc&reconnection=false&skipWebSocketFrames=true HTTP/1.1\r\n" +
    "Connection: Upgrade\r\n" +
    "Upgrade: websocket\r\n" +
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
    "\r\n";
  const clientFrames = Buffer.concat([
    frame({ type: "auth", auth: "0000", data: "abc" }),
    frame({
      type: "connectionType",
      commit: CLIENT_COMMIT,
      signedData: "signed",
      desiredConnectionType: 1,
    }),
  ]);
  socket.write(Buffer.concat([Buffer.from(upgradeRequest, "utf8"), clientFrames]));

  await waitFor(() => chunks.length > 0 && Buffer.concat(chunks).includes("\r\n\r\n"), 2000);
  const received = Buffer.concat(chunks);
  const headerEnd = received.indexOf("\r\n\r\n");
  assert.ok(headerEnd >= 0);
  const headers = received.subarray(0, headerEnd).toString("utf8");
  assert.match(headers, /101 Switching Protocols/);

  await waitFor(
    () => parseFrames(received.subarray(headerEnd + 4)).length >= 2,
    2000,
  );
  const frames = parseFrames(received.subarray(headerEnd + 4));
  assert.equal(frames.length, 2);
  assert.equal((frames[1].message as { commit: string }).commit, SERVER_COMMIT);
  assert.match(mock.seen.url ?? "", /skipWebSocketFrames=true/);
  assert.equal(mock.seen.headers?.cookie, "code-server-session=test-session");
  assert.ok(mock.seen.headers?.host);

  socket.destroy();
  await bridge.stop();
  await mock.close();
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

test("signs the server challenge and rewrites the connectionType commit end to end", async () => {
  const SERVER = "f".repeat(40);
  const CLIENT = "e".repeat(40);
  const UUID = "123e4567-e89b-12d3-a456-426614174000";
  let serverCommitSeen = "";

  const server = http.createServer((req, res) => {
    if (req.url === "/login") {
      res.writeHead(302, { "Set-Cookie": "code-server-session=s; Path=/", Location: "/" });
      res.end();
      return;
    }
    if (req.url === "/version") {
      res.end(SERVER);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const mockUpgradeSockets = new Set<Duplex>();
  server.on("upgrade", (req, socket) => {
    mockUpgradeSockets.add(socket);
    socket.once("close", () => mockUpgradeSockets.delete(socket));
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: dummy\r\n\r\n",
    );
    let incoming = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      incoming = Buffer.concat([incoming, chunk]);
      for (;;) {
        if (incoming.length < 13) {
          break;
        }
        const len = incoming.readUInt32BE(9);
        if (incoming.length < 13 + len) {
          break;
        }
        const frameBuffer = incoming.subarray(0, 13 + len);
        incoming = incoming.subarray(13 + len);
        if (frameBuffer[0] !== 2) {
          continue;
        }
        const message = JSON.parse(frameBuffer.subarray(13).toString("utf8")) as {
          type?: string;
          data?: string;
          commit?: string;
        };
        if (message.type === "auth") {
          socket.write(frame({
            type: "sign",
            data: "server-challenge",
            signedData: UUID,
          }));
        } else if (message.type === "connectionType") {
          serverCommitSeen = message.commit ?? "";
          socket.write(frame({ type: "ok" }));
        }
      }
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
    serverCommit: SERVER,
    rewriteCommit: true,
    signer: (data) => `signed:${data}`,
    logger,
  });
  const port = await bridge.start();

  const socket = net.connect(port, "127.0.0.1");
  const chunks: Buffer[] = [];
  socket.on("data", (chunk) => chunks.push(chunk));
  const upgrade =
    "GET ws://localhost/stable-client?reconnectionToken=abc&reconnection=false&skipWebSocketFrames=true HTTP/1.1\r\n" +
    "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n";
  socket.write(
    Buffer.concat([
      Buffer.from(upgrade),
      frame({ type: "auth", auth: "0000", data: "client-challenge" }),
    ]),
  );

  await waitFor(() => Buffer.concat(chunks).includes('"type":"sign"') && Buffer.concat(chunks).includes("signed:client-challenge"), 2000);
  socket.write(
    frame({
      type: "connectionType",
      commit: CLIENT,
      signedData: "signed-server-challenge",
      desiredConnectionType: 1,
    }),
  );
  await waitFor(() => serverCommitSeen === SERVER, 2000);
  assert.equal(serverCommitSeen, SERVER);

  socket.destroy();
  await bridge.stop();
  for (const mockSocket of mockUpgradeSockets) {
    mockSocket.destroy();
  }
  mockUpgradeSockets.clear();
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

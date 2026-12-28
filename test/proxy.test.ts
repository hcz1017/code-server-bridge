import assert from "node:assert/strict";
import * as http from "http";
import * as net from "net";
import { Duplex } from "stream";
import { test } from "node:test";
import { CodeServerClient } from "../src/codeServer/client";
import { PortForwardProxy } from "../src/ports/proxy";

const SERVER_COMMIT = "cccccccccccccccccccccccccccccccccccccccc";

const logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

async function createMockCodeServer(): Promise<{
  url: string;
  close: () => Promise<void>;
  wsHeaders?: http.IncomingHttpHeaders;
}> {
  const state: { wsHeaders?: http.IncomingHttpHeaders } = {};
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
    if (req.url?.startsWith("/proxy/3000/redirect")) {
      res.writeHead(302, { Location: "/proxy/3000/target" });
      res.end();
      return;
    }
    if (req.url?.startsWith("/proxy/3000/")) {
      if (req.headers.cookie !== "code-server-session=test-session") {
        res.writeHead(401);
        res.end("missing cookie");
        return;
      }
      const body = JSON.stringify({
        path: req.url.replace("/proxy/3000", ""),
        cookie: req.headers.cookie,
        host: req.headers.host,
      });
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": "app-cookie=1; Path=/proxy/3000/",
      });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    state.wsHeaders = req.headers;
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
    get wsHeaders() {
      return state.wsHeaders;
    },
  };
}

async function get(url: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        res.on("error", reject);
      })
      .on("error", reject);
  });
}

test("forwards HTTP through code-server's /proxy route and rewrites cookies/redirects", async () => {
  const mock = await createMockCodeServer();
  const client = new CodeServerClient(
    { id: "test", name: "test", url: mock.url, verifyTls: true },
    "password",
    logger,
  );
  await client.login();
  const proxy = new PortForwardProxy({
    client,
    remotePort: 3000,
    localPort: 0,
    logger,
  });
  const port = await proxy.start();
  const result = await get(`http://127.0.0.1:${port}/hello?x=1`);
  assert.equal(result.status, 200);
  const body = JSON.parse(result.body) as { path: string; cookie: string; host: string };
  assert.equal(body.path, "/hello?x=1");
  assert.equal(body.cookie, "code-server-session=test-session");
  assert.ok(body.host.includes("127.0.0.1"));
  assert.deepEqual(result.headers["set-cookie"], ["app-cookie=1; Path=/"]);

  const redirect = await get(`http://127.0.0.1:${port}/redirect`);
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.location, "/target");

  await proxy.stop();
  await mock.close();
});

test("forwards WebSocket upgrades through /proxy", async () => {
  const mock = await createMockCodeServer();
  const client = new CodeServerClient(
    { id: "test", name: "test", url: mock.url, verifyTls: true },
    "password",
    logger,
  );
  await client.login();
  const proxy = new PortForwardProxy({
    client,
    remotePort: 3000,
    localPort: 0,
    logger,
  });
  const port = await proxy.start();

  const socket = net.connect(port, "127.0.0.1");
  const chunks: Buffer[] = [];
  socket.on("data", (chunk) => chunks.push(chunk));
  socket.write(
    "GET /ws HTTP/1.1\r\n" +
      "Host: 127.0.0.1\r\n" +
      "Connection: Upgrade\r\n" +
      "Upgrade: websocket\r\n" +
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
      "Sec-WebSocket-Version: 13\r\n" +
      "\r\n",
  );
  await waitFor(() => Buffer.concat(chunks).includes("\r\n\r\n"), 2000);
  const headerEnd = Buffer.concat(chunks).indexOf("\r\n\r\n");
  assert.ok(Buffer.concat(chunks).subarray(0, headerEnd).toString("utf8").includes("101"));
  socket.write("hello-through-proxy");
  await waitFor(() => Buffer.concat(chunks).includes("hello-through-proxy"), 2000);
  assert.equal(mock.wsHeaders?.cookie, "code-server-session=test-session");

  socket.destroy();
  await proxy.stop();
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

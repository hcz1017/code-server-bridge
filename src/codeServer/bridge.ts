import * as crypto from "crypto";
import * as http from "http";
import * as https from "https";
import * as net from "net";
import { URL } from "url";
import { RawData, WebSocket, WebSocketServer } from "ws";
import { LogSink } from "../logging";
import { CodeServerClient, isAuthFailureStatus } from "./client";
import { CommitRewriter } from "./handshakeRewriter";
import { SignRewriter } from "./signRewriter";
import { VsdaSigner } from "./signing";

export interface RemoteBridgeOptions {
  client: CodeServerClient;
  serverCommit: string;
  rewriteCommit: boolean;
  signer?: VsdaSigner;
  logger: LogSink;
  handshakeTimeoutMs?: number;
  /** Validate/refresh session and server commit before accepting a connection. */
  prepare?: () => Promise<void>;
  /** Force-refresh session/commit after an upstream handshake failure. */
  refresh?: () => Promise<void>;
}

function requestPath(target: string): string {
  if (/^wss?:\/\//i.test(target)) {
    const url = new URL(target);
    return `${url.pathname}${url.search}`;
  }
  if (target.startsWith("/")) {
    return target;
  }
  return `/${target}`;
}

/**
 * The client builds remote resource URLs with its own product segment
 * (/stable-<clientCommit>/...). code-server's product segment is its own
 * commit, so this prefix must be removed before forwarding.
 */
function stripServerProductPath(target: string): string {
  const pattern = /^\/[^/]+-[0-9a-f]{40}(?=\/|$)/i;
  try {
    const url = new URL(target, "http://localhost");
    const pathname = url.pathname.replace(pattern, "") || "/";
    return `${pathname}${url.search}`;
  } catch {
    const stripped = target.replace(pattern, "");
    return stripped || "/";
  }
}

function isReconnectionPath(target: string): boolean {
  try {
    const url = new URL(target, "http://localhost");
    return url.searchParams.get("reconnection") === "true";
  } catch {
    return target.includes("reconnection=true");
  }
}

function hasSkipTrue(target: string): boolean {
  try {
    const url = new URL(target, "http://localhost");
    return url.searchParams.getAll("skipWebSocketFrames").includes("true");
  } catch {
    return target.includes("skipWebSocketFrames=true");
  }
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data);
  }
  return Buffer.from(data as ArrayBuffer);
}

/**
 * Terminates the desktop client's connection, connects to code-server, and
 * rewrites the handshake.
 *
 * Two transports are supported:
 *  - raw: the desktop client sends a raw HTTP upgrade and then raw
 *    PersistentProtocol bytes (query skipWebSocketFrames=true),
 *  - WebSocket: the desktop client sends real WebSocket frames (query
 *    skipWebSocketFrames=false and Sec-WebSocket-Version).
 * Both are forwarded with the matching upstream mode.
 */
export class RemoteBridgeServer {
  private server?: http.Server;
  private readonly wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  private readonly clientSockets = new Set<net.Socket>();
  private readonly upstreamSockets = new Set<net.Socket>();
  private readonly clientWebSockets = new Set<WebSocket>();
  private readonly upstreamWebSockets = new Set<WebSocket>();
  port = 0;

  constructor(private readonly options: RemoteBridgeOptions) {}

  /** Update the commit used by future connections without changing the port. */
  updateServerCommit(commit: string): void {
    this.options.serverCommit = commit;
  }

  async start(): Promise<number> {
    if (this.server) {
      return this.port;
    }
    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res).catch((error) => {
        this.options.logger.error(
          `Bridge HTTP handler failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        }
        res.end();
      });
    });
    server.on("upgrade", (req, socket, head) => {
      const netSocket = socket as net.Socket;
      this.clientSockets.add(netSocket);
      netSocket.once("close", () => this.clientSockets.delete(netSocket));
      void this.handleUpgrade(req, netSocket, head).catch((error) => {
        this.options.logger.error(
          `Bridge could not handle upgrade: ${error instanceof Error ? error.message : String(error)}`,
        );
        netSocket.destroy();
      });
    });
    server.on("clientError", (_error, socket) => {
      (socket as net.Socket).destroy();
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.removeListener("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(0, "127.0.0.1");
    });
    this.server = server;
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Could not determine bridge port.");
    }
    this.port = address.port;
    this.options.logger.info(`Remote bridge listening on 127.0.0.1:${this.port}`);
    return this.port;
  }

  async stop(): Promise<void> {
    for (const ws of this.clientWebSockets) {
      ws.terminate();
    }
    this.clientWebSockets.clear();
    for (const ws of this.upstreamWebSockets) {
      ws.terminate();
    }
    this.upstreamWebSockets.clear();
    for (const socket of this.clientSockets) {
      socket.destroy();
    }
    this.clientSockets.clear();
    for (const socket of this.upstreamSockets) {
      socket.destroy();
    }
    this.upstreamSockets.clear();
    try {
      this.wss.close();
    } catch {
      // ignore
    }
    const server = this.server;
    this.server = undefined;
    this.port = 0;
    if (server) {
      (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  /**
   * The desktop client fetches remote extension resources (icons, walkthrough
   * assets) over plain HTTP to the resolved authority host:port. Proxy those
   * requests to code-server with the session cookie so sidebar icons and
   * extension assets load.
   */
  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      await this.options.prepare?.();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.logger.warn(`Bridge HTTP prepare failed: ${message}`);
      res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`code-server session is not available: ${message}`);
      return;
    }
    this.forwardHttp(req, res, 0);
  }

  private forwardHttp(req: http.IncomingMessage, res: http.ServerResponse, attempt: number): void {
    const logger = this.options.logger;
    let target = req.url ?? "/";
    if (/^https?:\/\//i.test(target)) {
      try {
        const parsed = new URL(target);
        target = `${parsed.pathname}${parsed.search}`;
      } catch {
        // keep as-is
      }
    }
    if (target.startsWith("/vscode-remote-resource")) {
      logger.info(`Bridge HTTP ${req.method ?? "GET"} ${target}`);
    }
    const normalizedTarget = stripServerProductPath(target);
    const path = this.options.client.buildPath(normalizedTarget);
    const headers: http.OutgoingHttpHeaders = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) {
        continue;
      }
      const lower = key.toLowerCase();
      if (
        lower === "host" ||
        lower === "cookie" ||
        lower === "connection" ||
        lower === "proxy-connection" ||
        lower === "upgrade" ||
        lower.startsWith("sec-websocket-")
      ) {
        continue;
      }
      headers[key] = value;
    }

    let upstream: http.ClientRequest;
    try {
      upstream = this.options.client.createRequest(path, {
        method: req.method,
        headers,
        timeoutMs: 60_000,
      });
    } catch (error) {
      res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`code-server request failed: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }

    upstream.on("response", (upstreamRes) => {
      upstream.setTimeout(0);
      const status = upstreamRes.statusCode ?? 502;
      if (
        attempt === 0 &&
        isAuthFailureStatus(status, true) &&
        (req.method === "GET" || req.method === "HEAD")
      ) {
        upstreamRes.resume();
        logger.warn(`Bridge HTTP got ${status}; re-authenticating and retrying once.`);
        void this.options.client
          .reauthenticate()
          .then(() => this.forwardHttp(req, res, 1))
          .catch((error) => {
            if (!res.headersSent) {
              res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
              res.end(
                `code-server re-authentication failed: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            } else {
              res.destroy();
            }
          });
        return;
      }
      if (normalizedTarget.startsWith("/vscode-remote-resource")) {
        logger.info(`Bridge HTTP ${target} -> ${status} (upstream ${normalizedTarget})`);
        if (status >= 400) {
          logger.warn(`Bridge HTTP remote resource failed with ${status}: ${normalizedTarget}`);
        }
      }
      res.writeHead(status, upstreamRes.statusMessage, upstreamRes.headers);
      upstreamRes.pipe(res);
      upstreamRes.on("error", () => res.destroy());
    });
    upstream.on("timeout", () => upstream.destroy(new Error("Upstream timed out.")));
    upstream.on("error", (error) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      logger.debug(`Bridge HTTP proxy error for ${target}: ${error.message}`);
      res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`code-server request failed: ${error.message}`);
    });
    req.pipe(upstream);
  }

  private async handleUpgrade(
    req: http.IncomingMessage,
    socket: net.Socket,
    head: Buffer,
  ): Promise<void> {
    if (this.options.prepare) {
      try {
        await this.options.prepare();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.options.logger.warn(`Bridge upgrade prepare failed: ${message}`);
        safeEnd(
          socket,
          `HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${message}`,
        );
        return;
      }
    }
    const target = req.url ?? "/";
    const path = requestPath(target);
    const isWebSocket =
      req.headers["sec-websocket-version"] !== undefined && !hasSkipTrue(target);
    if (isWebSocket) {
      this.options.logger.info(`Bridge WebSocket upgrade -> ${path}`);
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.clientWebSockets.add(ws);
        ws.once("close", () => this.clientWebSockets.delete(ws));
        this.handleWebSocket(ws, path);
      });
      return;
    }
    this.options.logger.info(`Bridge raw upgrade -> ${path}`);
    this.handleRawUpgrade(req, socket, head, path);
  }

  private handleWebSocket(clientWs: WebSocket, path: string): void {
    const logger = this.options.logger;
    const isReconnection = isReconnectionPath(path);
    const url = new URL(this.options.client.origin + this.options.client.buildPath(path));
    url.protocol = this.options.client.isTls ? "wss:" : "ws:";
    url.searchParams.delete("skipWebSocketFrames");
    url.searchParams.set("skipWebSocketFrames", "false");

    const state: { authData?: string } = {};
    const commitRewriter = new CommitRewriter({
      serverCommit: this.options.serverCommit,
      rewriteCommit: this.options.rewriteCommit,
      rewriteInitData: !isReconnection,
      onAuth: (data) => {
        state.authData = data;
      },
      onRewrite: ({ clientCommit, serverCommit }) => {
        logger.warn(
          `Compatibility mode: rewrote handshake commit ${clientCommit.slice(0, 12)} -> ${serverCommit.slice(0, 12)}`,
        );
      },
      onWarning: (message) => logger.warn(message),
    });
    const signRewriter = new SignRewriter({
      signer: this.options.signer,
      getAuthData: () => state.authData,
      onRewrite: () => logger.warn("Signed the code-server handshake challenge with the local vsda signer."),
      onWarning: (message) => logger.warn(message),
    });

    const pendingOutbound: Buffer[] = [];
    let activeUpstream: WebSocket | undefined;
    let attempt = 0;
    let retrying = false;

    commitRewriter.on("data", (chunk: Buffer) => {
      if (activeUpstream?.readyState === WebSocket.OPEN) {
        activeUpstream.send(chunk, { binary: true });
      } else {
        pendingOutbound.push(Buffer.from(chunk));
      }
    });
    signRewriter.on("data", (chunk: Buffer) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(chunk, { binary: true });
      }
    });

    clientWs.on("message", (data) => commitRewriter.write(toBuffer(data)));
    clientWs.on("error", (error) => {
      logger.error(`Bridge client WebSocket error: ${error.message}`);
      activeUpstream?.terminate();
    });
    clientWs.on("close", () => activeUpstream?.terminate());

    const connect = () => {
      retrying = false;
      const headers: Record<string, string> = {};
      const cookie = this.options.client.getCookieHeader();
      if (cookie) {
        headers.Cookie = cookie;
      }
      logger.info(`Bridge upstream WebSocket -> ${url.toString()}`);
      const upstream = new WebSocket(url.toString(), {
        headers,
        rejectUnauthorized: this.options.client.tlsRejectUnauthorized,
        perMessageDeflate: false,
        handshakeTimeout: this.options.handshakeTimeoutMs ?? 15000,
      });
      activeUpstream = upstream;
      this.upstreamWebSockets.add(upstream);
      upstream.once("close", () => this.upstreamWebSockets.delete(upstream));
      const isCurrent = () => activeUpstream === upstream;

      upstream.on("message", (data) => signRewriter.write(toBuffer(data)));
      upstream.on("open", () => {
        if (!isCurrent()) {
          return;
        }
        logger.info("Bridge upstream WebSocket open.");
        for (const chunk of pendingOutbound) {
          upstream.send(chunk, { binary: true });
        }
        pendingOutbound.length = 0;
      });
      upstream.on("unexpected-response", (_request, response) => {
        if (!isCurrent()) {
          return;
        }
        const status = response.statusCode;
        if (
          attempt === 0 &&
          this.options.refresh &&
          isAuthFailureStatus(status, true)
        ) {
          attempt += 1;
          retrying = true;
          response.resume();
          activeUpstream = undefined;
          logger.warn(
            `Bridge upstream WebSocket got HTTP ${status}; refreshing session and retrying once.`,
          );
          try {
            upstream.terminate();
          } catch {
            // ignore
          }
          void this.options
            .refresh()
            .then(() => {
              if (clientWs.readyState === WebSocket.OPEN) {
                connect();
              }
            })
            .catch((error) => {
              logger.error(
                `Bridge session refresh failed: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
              clientWs.terminate();
            });
          return;
        }
        logger.error(
          `Bridge upstream WebSocket handshake returned HTTP ${status} ${response.statusMessage ?? ""}`,
        );
      });
      upstream.on("error", (error) => {
        if (!isCurrent() || retrying) {
          return;
        }
        logger.error(`Bridge upstream WebSocket error: ${error.message}`);
        clientWs.terminate();
      });
      upstream.on("close", (code) => {
        if (!isCurrent() || retrying) {
          return;
        }
        logger.info(`Bridge upstream WebSocket closed (${code}).`);
        clientWs.close();
      });
    };

    connect();
  }

  private handleRawUpgrade(
    req: http.IncomingMessage,
    clientSocket: net.Socket,
    clientHead: Buffer,
    path: string,
  ): void {
    const logger = this.options.logger;
    const isReconnection = isReconnectionPath(path);
    let upstreamPath = path;
    if (!/[?&]skipWebSocketFrames=true(?:&|$)/.test(upstreamPath)) {
      upstreamPath += upstreamPath.includes("?") ? "&skipWebSocketFrames=true" : "?skipWebSocketFrames=true";
    }
    const headers: http.OutgoingHttpHeaders = {
      Host: this.options.client.hostHeader,
      Connection: "Upgrade",
      Upgrade: "websocket",
      "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key":
        (req.headers["sec-websocket-key"] as string | undefined) ??
        crypto.randomBytes(16).toString("base64"),
      Accept: "*/*",
    };
    const cookie = this.options.client.getCookieHeader();
    if (cookie) {
      headers.Cookie = cookie;
    }
    if (req.headers["sec-websocket-protocol"]) {
      headers["Sec-WebSocket-Protocol"] = req.headers["sec-websocket-protocol"];
    }

    logger.info(`Bridge upstream raw -> ${this.options.client.origin}${this.options.client.buildPath(upstreamPath)}`);
    let request: http.ClientRequest;
    try {
      request = this.options.client.createRequest(upstreamPath, {
        method: "GET",
        headers,
        timeoutMs: this.options.handshakeTimeoutMs ?? 15000,
      });
    } catch (error) {
      safeEnd(clientSocket, "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      logger.error(`Could not create upstream request: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }

    let settled = false;
    const fail = (message: string) => {
      if (settled) {
        return;
      }
      settled = true;
      logger.error(`Bridge upstream failed: ${message}`);
      safeEnd(
        clientSocket,
        `HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${message}`,
      );
    };

    request.on("upgrade", (response, upstreamSocket, upstreamHead) => {
      settled = true;
      logger.info(`Bridge raw upstream 101 -> ${upstreamPath}`);
      this.upstreamSockets.add(upstreamSocket);
      upstreamSocket.once("close", () => this.upstreamSockets.delete(upstreamSocket));
      upstreamSocket.setNoDelay(true);
      upstreamSocket.setTimeout(0);
      clientSocket.setTimeout(0);
      const accept = response.headers["sec-websocket-accept"];
      let responseHeaders =
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n";
      if (accept) {
        responseHeaders += `Sec-WebSocket-Accept: ${accept}\r\n`;
      }
      if (response.headers["sec-websocket-protocol"]) {
        responseHeaders += `Sec-WebSocket-Protocol: ${response.headers["sec-websocket-protocol"]}\r\n`;
      }
      responseHeaders += "\r\n";
      clientSocket.write(responseHeaders);

      const state: { authData?: string } = {};
      const commitRewriter = new CommitRewriter({
        serverCommit: this.options.serverCommit,
        rewriteCommit: this.options.rewriteCommit,
        rewriteInitData: !isReconnection,
        onAuth: (data) => {
          state.authData = data;
        },
        onRewrite: ({ clientCommit, serverCommit }) => {
          logger.warn(
            `Compatibility mode: rewrote handshake commit ${clientCommit.slice(0, 12)} -> ${serverCommit.slice(0, 12)}`,
          );
        },
        onWarning: (message) => logger.warn(message),
      });
      const signRewriter = new SignRewriter({
        signer: this.options.signer,
        getAuthData: () => state.authData,
        onRewrite: () => logger.warn("Signed the code-server handshake challenge with the local vsda signer."),
        onWarning: (message) => logger.warn(message),
      });

      clientSocket.pipe(commitRewriter).pipe(upstreamSocket);
      upstreamSocket.pipe(signRewriter).pipe(clientSocket);
      if (upstreamHead.length > 0) {
        signRewriter.write(upstreamHead);
      }
      if (clientHead.length > 0) {
        commitRewriter.write(clientHead);
      }

      const destroyBoth = (reason: string) => {
        logger.debug(`Bridge raw connection closed: ${reason}`);
        clientSocket.destroy();
        upstreamSocket.destroy();
      };
      clientSocket.on("error", (error) => destroyBoth(`client ${error.message}`));
      upstreamSocket.on("error", (error) => destroyBoth(`upstream ${error.message}`));
      clientSocket.on("close", () => upstreamSocket.destroy());
      upstreamSocket.on("close", () => clientSocket.destroy());
    });

    request.on("response", (response) => {
      if (settled) {
        response.resume();
        return;
      }
      settled = true;
      logger.warn(`Bridge upstream returned HTTP ${response.statusCode}, expected 101.`);
      const headersText = Object.entries(response.headers)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(", ") : value}`)
        .join("\r\n");
      clientSocket.write(
        `HTTP/1.1 ${response.statusCode ?? 502} ${response.statusMessage ?? "Bad Gateway"}\r\n${headersText}\r\n\r\n`,
      );
      response.pipe(clientSocket);
    });

    request.on("timeout", () => {
      request.destroy(new Error("Timed out waiting for the code-server upgrade response."));
    });
    request.on("error", (error) => fail(error.message));
    request.end();
  }
}

function safeEnd(socket: net.Socket, text: string): void {
  if (socket.destroyed) {
    return;
  }
  try {
    socket.end(text);
  } catch {
    socket.destroy();
  }
}

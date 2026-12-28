import * as http from "http";
import * as net from "net";
import { Duplex } from "stream";
import { LogSink } from "../logging";
import { CodeServerClient, isAuthFailureStatus } from "../codeServer/client";

export interface PortForwardOptions {
  client: CodeServerClient;
  remotePort: number;
  localPort: number;
  logger: LogSink;
}

/**
 * Exposes a remote port through code-server's built-in /proxy/<port>/ route.
 *
 * This is deliberately a plain HTTP/WebSocket reverse proxy: code-server's
 * proxy is HTTP based, so raw TCP protocols (Postgres, Redis, debug adapters)
 * are not supported by this class.
 */
export class PortForwardProxy {
  private server?: http.Server;
  private readonly sockets = new Set<Duplex>();
  actualLocalPort = 0;

  constructor(private readonly options: PortForwardOptions) {}

  async start(): Promise<number> {
    if (this.server) {
      return this.actualLocalPort;
    }
    const server = http.createServer((req, res) => this.handleHttp(req, res));
    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
    server.on("upgrade", (req, socket, head) => {
      void this.handleUpgrade(req, socket, head).catch((error) => {
        this.options.logger.warn(
          `Local proxy upgrade failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        socket.destroy();
      });
    });
    server.on("clientError", (error, socket) => {
      this.options.logger.debug(`Local proxy client error: ${error.message}`);
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    });

    const startPort = this.options.localPort;
    const maxTries = 30;
    let lastError: Error | undefined;
    for (let i = 0; i < maxTries; i++) {
      const port = startPort + i;
      if (port > 65535) {
        break;
      }
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (error: NodeJS.ErrnoException) => {
            server.removeListener("listening", onListening);
            reject(error);
          };
          const onListening = () => {
            server.removeListener("error", onError);
            resolve();
          };
          server.once("error", onError);
          server.once("listening", onListening);
          server.listen(port, "127.0.0.1");
        });
        this.server = server;
        const address = server.address();
        const actualPort =
          address && typeof address !== "string" ? address.port : port;
        this.actualLocalPort = actualPort;
        this.options.logger.info(
          `Forwarding 127.0.0.1:${actualPort} -> remote 127.0.0.1:${this.options.remotePort} via /proxy/`,
        );
        return actualPort;
      } catch (error) {
        lastError = error as Error;
        if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") {
          break;
        }
      }
    }
    throw lastError ?? new Error("Could not bind a local port for forwarding.");
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.actualLocalPort = 0;
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
    if (server) {
      (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  private upstreamPath(requestUrl: string): string {
    const suffix = requestUrl.startsWith("/") ? requestUrl : `/${requestUrl}`;
    return `/proxy/${this.options.remotePort}${suffix}`;
  }

  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    this.forwardHttp(req, res, 0);
  }

  private forwardHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    attempt: number,
  ): void {
    const path = this.upstreamPath(req.url ?? "/");
    const headers: http.OutgoingHttpHeaders = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) {
        continue;
      }
      const lower = key.toLowerCase();
      if (
        lower === "host" ||
        lower === "cookie" ||
        lower === "origin" ||
        lower === "connection" ||
        lower === "proxy-connection"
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
      this.writeError(res, 502, error instanceof Error ? error.message : String(error));
      return;
    }

    upstream.on("response", (upstreamRes) => {
      upstream.setTimeout(0);
      const status = upstreamRes.statusCode ?? 502;
      const location = upstreamRes.headers.location;
      const authRedirect =
        (status === 302 || status === 303) &&
        typeof location === "string" &&
        /(^|\/)login(?:[/?]|$)/i.test(location);
      if (
        attempt === 0 &&
        (req.method === "GET" || req.method === "HEAD") &&
        (isAuthFailureStatus(status) || authRedirect)
      ) {
        upstreamRes.resume();
        this.options.logger.warn(
          `Port forward got HTTP ${status}; re-authenticating and retrying once.`,
        );
        void this.options.client
          .reauthenticate()
          .then(() => this.forwardHttp(req, res, 1))
          .catch((error) => {
            this.writeError(
              res,
              502,
              `code-server re-authentication failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          });
        return;
      }
      const responseHeaders = this.rewriteResponseHeaders(upstreamRes.headers);
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, responseHeaders);
      upstreamRes.pipe(res);
      upstreamRes.on("error", () => res.destroy());
    });
    upstream.on("timeout", () => upstream.destroy(new Error("Upstream timed out.")));
    upstream.on("error", (error) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      this.writeError(res, 502, `code-server proxy error: ${error.message}`);
    });
    req.pipe(upstream);
  }

  private async handleUpgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    try {
      await this.options.client.validateSession();
    } catch (error) {
      socket.end(
        `HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return;
    }
    const path = this.upstreamPath(req.url ?? "/");
    const headers: http.OutgoingHttpHeaders = {
      Host: this.options.client.hostHeader,
      Connection: "Upgrade",
      Upgrade: "websocket",
      "Sec-WebSocket-Version": req.headers["sec-websocket-version"] ?? "13",
      "Sec-WebSocket-Key":
        req.headers["sec-websocket-key"] ?? require("crypto").randomBytes(16).toString("base64"),
    };
    if (req.headers["sec-websocket-protocol"]) {
      headers["Sec-WebSocket-Protocol"] = req.headers["sec-websocket-protocol"];
    }
    const cookie = this.options.client.getCookieHeader();
    if (cookie) {
      headers.Cookie = cookie;
    }

    let upstream: http.ClientRequest;
    try {
      upstream = this.options.client.createRequest(path, {
        method: "GET",
        headers,
        timeoutMs: 60_000,
      });
    } catch (error) {
      socket.end(
        `HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\n\r\n${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }

    let settled = false;
    upstream.on("upgrade", (response, upstreamSocket, upstreamHead) => {
      settled = true;
      upstreamSocket.setNoDelay(true);
      upstreamSocket.setTimeout(0);
      (socket as unknown as { setTimeout?: (ms: number) => void }).setTimeout?.(0);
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
      socket.write(responseHeaders);
      if (upstreamHead.length > 0) {
        socket.write(upstreamHead);
      }
      if (head.length > 0) {
        upstreamSocket.write(head);
      }
      socket.pipe(upstreamSocket);
      upstreamSocket.pipe(socket);
      socket.on("error", () => upstreamSocket.destroy());
      upstreamSocket.on("error", () => socket.destroy());
      socket.on("close", () => upstreamSocket.destroy());
      upstreamSocket.on("close", () => socket.destroy());
    });

    upstream.on("response", (response) => {
      if (settled) {
        response.resume();
        return;
      }
      settled = true;
      const headerText = Object.entries(response.headers)
        .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(", ") : value}`)
        .join("\r\n");
      socket.write(
        `HTTP/1.1 ${response.statusCode ?? 502} ${response.statusMessage ?? "Bad Gateway"}\r\n${headerText}\r\n\r\n`,
      );
      response.pipe(socket);
    });
    upstream.on("timeout", () => upstream.destroy(new Error("Upstream WebSocket timed out.")));
    upstream.on("error", (error) => {
      if (!settled) {
        settled = true;
        socket.end(
          `HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\n\r\n${error.message}`,
        );
      } else {
        socket.destroy();
      }
    });
    upstream.end();
  }

  private rewriteResponseHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
    const result: http.OutgoingHttpHeaders = { ...headers };
    const base = this.options.client.basePath;
    const prefixes = [
      `${base}/proxy/${this.options.remotePort}`,
      `${this.options.client.origin}${base}/proxy/${this.options.remotePort}`,
      `/proxy/${this.options.remotePort}`,
    ];

    const location = headers.location;
    if (typeof location === "string") {
      for (const prefix of prefixes) {
        if (location.startsWith(prefix)) {
          result.location = location.slice(prefix.length) || "/";
          break;
        }
      }
    }

    const setCookie = headers["set-cookie"];
    if (setCookie) {
      const cookies = Array.isArray(setCookie) ? setCookie : [setCookie];
      result["set-cookie"] = cookies.map((cookie) => {
        let value = cookie.replace(/;\s*Domain=[^;]*/gi, "");
        for (const prefix of prefixes) {
          value = value.replace(
            new RegExp(`;\\s*Path=${escapeRegExp(prefix)}(?:/|;|$)`, "gi"),
            "; Path=/",
          );
        }
        return value;
      });
    }

    delete result["content-length"];
    if (headers["content-length"]) {
      result["content-length"] = headers["content-length"];
    }
    return result;
  }

  private writeError(res: http.ServerResponse, statusCode: number, message: string): void {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(statusCode, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(message);
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

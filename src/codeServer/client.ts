import * as http from "http";
import * as net from "net";
import * as https from "https";
import { URL } from "url";
import { normalizeBasePath, parseBaseUrl } from "../url";
import { LogSink, redact } from "../logging";
import { Profile } from "../types";

export interface HttpResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export interface RequestOptions {
  method?: string;
  headers?: http.OutgoingHttpHeaders;
  body?: Buffer | string;
  timeoutMs?: number;
}

function joinPath(prefix: string, path: string): string {
  const right = path.startsWith("/") ? path : "/" + path;
  return `${prefix}${right}` || "/";
}

function normalizeUrlPath(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed === "" ? "" : trimmed;
}

function extractCookiePairs(setCookie: string[] | undefined): string[] {
  return (setCookie ?? [])
    .map((cookie) => cookie.split(";", 1)[0]?.trim())
    .filter((cookie): cookie is string => !!cookie);
}

/** Status codes code-server uses when a session is missing or expired. */
export function isAuthFailureStatus(status: number | undefined, includeRedirect = false): boolean {
  if (status === 401 || status === 403) {
    return true;
  }
  return includeRedirect && (status === 302 || status === 303);
}

/**
 * Minimal authenticated client for a code-server instance.
 *
 * It deliberately uses node:http/https rather than fetch so that we can:
 *  - keep redirects manual during login,
 *  - support self-signed certificates,
 *  - reuse the same cookie for HTTP and WebSocket upgrades.
 */
export class CodeServerClient {
  readonly base: URL;
  readonly prefix: string;
  readonly timeoutMs: number;
  private readonly password: string;
  private readonly logger: LogSink;
  private cookieHeader = "";
  private noAuth = false;
  private sessionCheckedAt = 0;
  private loginInFlight?: Promise<void>;
  private readonly rejectUnauthorized: boolean;

  constructor(profile: Profile, password: string, logger: LogSink, timeoutMs = 15000) {
    this.base = parseBaseUrl(profile.url);
    this.prefix =
      normalizeBasePath(profile.basePath) + normalizeUrlPath(this.base.pathname);
    this.password = password;
    this.logger = logger;
    this.timeoutMs = timeoutMs;
    this.rejectUnauthorized = profile.verifyTls !== false;
  }

  get isTls(): boolean {
    return this.base.protocol === "https:";
  }

  get hostname(): string {
    return this.base.hostname;
  }

  get port(): number {
    if (this.base.port) {
      return Number(this.base.port);
    }
    return this.isTls ? 443 : 80;
  }

  get hostHeader(): string {
    return this.base.host;
  }

  get origin(): string {
    return `${this.base.protocol}//${this.base.host}`;
  }

  get hasSession(): boolean {
    return !!this.cookieHeader || this.noAuth;
  }

  get tlsRejectUnauthorized(): boolean {
    return this.rejectUnauthorized;
  }

  get basePath(): string {
    return this.prefix;
  }

  buildPath(path: string): string {
    return joinPath(this.prefix, path);
  }

  getCookieHeader(): string {
    return this.cookieHeader;
  }

  /** Login with the password from Secret Storage. Concurrent callers share one attempt. */
  async login(): Promise<void> {
    if (this.loginInFlight) {
      return this.loginInFlight;
    }
    const attempt = this.doLogin().finally(() => {
      this.loginInFlight = undefined;
    });
    this.loginInFlight = attempt;
    return attempt;
  }

  private async doLogin(): Promise<void> {
    if (!this.password) {
      // auth: none (or a reverse proxy already authenticated us). Probe with
      // the same endpoint we need anyway instead of posting an empty password.
      const probe = await this.request("/version", { method: "GET", timeoutMs: this.timeoutMs });
      if (probe.statusCode === 200 && /^[0-9a-f]{7,64}$/i.test(probe.body.toString("utf8").trim())) {
        this.noAuth = true;
        this.sessionCheckedAt = Date.now();
        this.logger.info("No password stored and /version is reachable; assuming authentication is disabled.");
        return;
      }
      throw new Error("No password stored for this server. Run 'Code Server: Login' first.");
    }

    const body = `password=${encodeURIComponent(this.password)}`;
    this.logger.info(`Logging in to ${this.origin}${this.prefix}`);
    const response = await this.request("/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": Buffer.byteLength(body),
        Accept: "text/html,application/xhtml+xml",
      },
      body,
      timeoutMs: this.timeoutMs,
    });

    const cookies = extractCookiePairs(response.headers["set-cookie"]);
    if (cookies.length > 0) {
      this.cookieHeader = cookies.join("; ");
      this.sessionCheckedAt = Date.now();
      this.logger.info("Login succeeded.");
      return;
    }

    if (response.statusCode >= 300 && response.statusCode < 400) {
      // auth: none, or a reverse proxy already authenticated us.
      this.noAuth = true;
      this.sessionCheckedAt = Date.now();
      this.logger.info("Login redirect without a session cookie; assuming auth is disabled or handled upstream.");
      return;
    }

    if (response.statusCode === 429) {
      throw new Error("code-server rate-limited the login attempt. Wait a minute and try again.");
    }
    if (response.statusCode === 200) {
      const text = response.body.toString("utf8");
      const message = text.match(/<div class="error">([\s\S]*?)<\/div>/i)?.[1];
      throw new Error(
        message
          ? `Login failed: ${message.replace(/<[^>]+>/g, "").trim()}`
          : "Login failed. Check the password.",
      );
    }
    throw new Error(`Login failed with HTTP ${response.statusCode}.`);
  }

  async ensureSession(): Promise<void> {
    if (this.hasSession) {
      return;
    }
    await this.login();
  }

  /** Drop the cached Cookie and log in again. */
  async reauthenticate(): Promise<void> {
    this.cookieHeader = "";
    this.noAuth = false;
    this.sessionCheckedAt = 0;
    await this.login();
  }

  /**
   * Validate a cached session at most once per maxAgeMs. This catches cookie
   * expiry and code-server restarts before a new upstream connection is made.
   * For auth:none servers this is a no-op.
   */
  async validateSession(maxAgeMs = 5000): Promise<void> {
    if (this.noAuth) {
      return;
    }
    if (!this.cookieHeader) {
      await this.login();
      return;
    }
    if (Date.now() - this.sessionCheckedAt < maxAgeMs) {
      return;
    }
    let response: HttpResponse;
    try {
      response = await this.request("/version", { method: "GET", timeoutMs: this.timeoutMs });
    } catch (error) {
      this.logger.debug(
        `Session validation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    if (response.statusCode === 200) {
      this.sessionCheckedAt = Date.now();
      return;
    }
    if (isAuthFailureStatus(response.statusCode, true)) {
      this.logger.warn("code-server session expired; logging in again.");
      await this.reauthenticate();
    }
  }

  /** Fetch the code-server commit that the embedded VS Code server checks. */
  async getServerCommit(): Promise<string> {
    await this.ensureSession();
    let response = await this.request("/version", { method: "GET", timeoutMs: this.timeoutMs });
    if (response.statusCode === 401 || response.statusCode === 403 || response.statusCode === 302 || response.statusCode === 303) {
      this.cookieHeader = "";
      this.noAuth = false;
      await this.login();
      response = await this.request("/version", { method: "GET", timeoutMs: this.timeoutMs });
    }
    if (response.statusCode !== 200) {
      throw new Error(`GET /version returned HTTP ${response.statusCode}.`);
    }
    this.sessionCheckedAt = Date.now();
    const commit = response.body.toString("utf8").trim();
    if (!/^[0-9a-f]{7,64}$/i.test(commit)) {
      throw new Error(`GET /version did not return a commit: ${commit.slice(0, 120)}`);
    }
    this.logger.info(`code-server commit: ${commit}`);
    return commit;
  }

  /**
   * code-server version from the workbench HTML (for example "4.145.2").
   * The embedded VS Code version is not exposed directly, but code-server
   * 4.X.Y tracks VS Code 1.X.Z, so X is a reliable compatibility hint.
   */
  async getCodeServerVersion(): Promise<string | undefined> {
    await this.ensureSession();
    await this.validateSession();
    const response = await this.request("/?ew=1", {
      method: "GET",
      headers: { Accept: "text/html" },
      timeoutMs: this.timeoutMs,
    });
    if (response.statusCode !== 200) {
      return undefined;
    }
    const match = response.body
      .toString("utf8")
      .match(/"codeServerVersion"\s*:\s*"([^"]+)"/);
    return match?.[1];
  }

  /** Buffered request used for login and /version. */
  async request(path: string, options: RequestOptions = {}): Promise<HttpResponse> {
    const req = this.createRequest(path, options);
    return new Promise<HttpResponse>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("response", (res) => {
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 16 * 1024 * 1024) {
            res.destroy(new Error("Response too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on("error", reject);
      });
      req.on("error", reject);
      req.on("timeout", () => req.destroy(new Error("Request timed out")));
      if (options.body) {
        req.write(options.body);
      }
      req.end();
    });
  }

  /**
   * Create a request against code-server. The caller is responsible for
   * attaching response/upgrade/error listeners and ending the request.
   */
  createRequest(path: string, options: RequestOptions = {}): http.ClientRequest {
    const fullPath = this.buildPath(path);
    const headers: http.OutgoingHttpHeaders = {
      Accept: "*/*",
      ...options.headers,
    };
    if (this.cookieHeader && !headers.Cookie && !headers.cookie) {
      headers.Cookie = this.cookieHeader;
    }
    if (!headers.Host && !headers.host) {
      headers.Host = this.hostHeader;
    }

    const requestOptions: https.RequestOptions = {
      protocol: this.base.protocol,
      hostname: this.hostname,
      port: this.port,
      path: fullPath,
      method: options.method ?? "GET",
      headers,
      rejectUnauthorized: this.rejectUnauthorized,
      servername: net.isIP(this.hostname) ? undefined : this.hostname,
      timeout: options.timeoutMs ?? this.timeoutMs,
    };

    this.logger.debug(`${requestOptions.method} ${this.origin}${fullPath}`);
    if (this.isTls) {
      return https.request(requestOptions, undefined);
    }
    return http.request(requestOptions, undefined);
  }

  /** Log a response in a redacted way. */
  logResponse(statusCode: number, headers: http.IncomingHttpHeaders): void {
    this.logger.debug(`response ${statusCode} ${redact(JSON.stringify(headers))}`);
  }
}

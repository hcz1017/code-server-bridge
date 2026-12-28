import { Transform, TransformCallback } from "stream";

const HEADER_LENGTH = 13;
const CONTROL_MESSAGE = 2;
const REGULAR_MESSAGE = 1;

export interface CommitRewriteEvent {
  clientCommit: string;
  serverCommit: string;
}

export interface CommitRewriterOptions {
  /** Commit reported by code-server's /version endpoint. */
  serverCommit: string;
  /** Set to false to only capture the auth challenge, not rewrite the commit. */
  rewriteCommit?: boolean;
  /**
   * Rewrite the commit inside the extension host init data (the first regular
   * message after an ExtensionHost connectionType). Default true for fresh
   * extension host connections; false for reconnections.
   */
  rewriteInitData?: boolean;
  /** Called once when a commit is actually replaced. */
  onRewrite?: (event: CommitRewriteEvent) => void;
  /** Called with the client's auth challenge data, used for vsda signing. */
  onAuth?: (data: string) => void;
  /** Called for malformed frames/JSON. The frame is forwarded unchanged. */
  onWarning?: (message: string) => void;
  /** Safety limit while looking for the handshake/init-data messages. */
  maxBufferedBytes?: number;
}

interface ControlMessage {
  type?: unknown;
  commit?: unknown;
  data?: unknown;
  desiredConnectionType?: unknown;
}

/**
 * Handles the client -> server side of the VS Code remote handshake:
 *  - captures the client's auth challenge (used to sign the server reply),
 *  - replaces the `commit` in the connectionType message,
 *  - for a fresh extension host connection, also replaces the `commit` in
 *    the extension host init data. The extension host process itself checks
 *    that commit and exits with VersionMismatch otherwise, even though the
 *    WebSocket handshake was rewritten.
 *
 * Wire format (PersistentProtocol):
 *   [type:u8][id:u32be][ack:u32be][dataLength:u32be][data...]
 */
export class CommitRewriter extends Transform {
  private buffer: Buffer = Buffer.alloc(0);
  private done = false;
  private awaitingInitData = false;
  private readonly serverCommit: string;
  private readonly rewriteCommit: boolean;
  private readonly rewriteInitData: boolean;
  private readonly onRewrite?: (event: CommitRewriteEvent) => void;
  private readonly onAuth?: (data: string) => void;
  private readonly onWarning?: (message: string) => void;
  private readonly maxBufferedBytes: number;

  constructor(options: CommitRewriterOptions) {
    super();
    this.serverCommit = options.serverCommit;
    this.rewriteCommit = options.rewriteCommit !== false;
    this.rewriteInitData = options.rewriteInitData !== false;
    this.onRewrite = options.onRewrite;
    this.onAuth = options.onAuth;
    this.onWarning = options.onWarning;
    // Extension host init data can be large (extension snapshot), so allow more
    // than a handshake-sized message here.
    this.maxBufferedBytes = options.maxBufferedBytes ?? 16 * 1024 * 1024;
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    if (this.done) {
      this.push(chunk);
      callback();
      return;
    }

    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= HEADER_LENGTH) {
      const dataLength = this.buffer.readUInt32BE(9);
      const frameLength = HEADER_LENGTH + dataLength;
      if (dataLength > this.maxBufferedBytes) {
        const preview = this.buffer.subarray(0, 48).toString("hex");
        this.warn(
          `Oversized protocol frame (${dataLength} bytes); first bytes=${preview}; passing through without rewrite.`,
        );
        this.done = true;
        break;
      }
      if (this.buffer.length < frameLength) {
        break;
      }

      const frame = this.buffer.subarray(0, frameLength);
      this.buffer = this.buffer.subarray(frameLength);

      if (frame[0] === CONTROL_MESSAGE) {
        const text = frame.subarray(HEADER_LENGTH).toString("utf8");
        const message = this.parseControl(text);
        if (message?.type === "auth" && typeof message.data === "string") {
          this.onAuth?.(message.data);
        } else if (message?.type === "connectionType") {
          if (
            this.rewriteCommit &&
            typeof message.commit === "string" &&
            message.commit !== this.serverCommit
          ) {
            const rewritten = this.rewriteCommitMessage(message);
            if (rewritten !== undefined) {
              this.pushFrame(frame, rewritten);
            } else {
              this.push(frame);
            }
          } else {
            this.push(frame);
          }

          if (message.desiredConnectionType === 2 && this.rewriteInitData) {
            // Fresh ExtensionHost connection: the next regular message is the
            // init data, which contains another commit check.
            this.awaitingInitData = true;
            continue;
          }

          this.done = true;
          this.push(this.buffer);
          this.buffer = Buffer.alloc(0);
          callback();
          return;
        }
      } else if (frame[0] === REGULAR_MESSAGE && this.awaitingInitData) {
        const text = frame.subarray(HEADER_LENGTH).toString("utf8");
        if (!this.looksLikeInitData(text)) {
          // The first regular message is normally the init data, but do not
          // assume it: an early RPC message must not end the rewrite window.
          this.push(frame);
          continue;
        }
        const rewritten = this.rewriteInitDataMessage(text);
        if (rewritten !== undefined) {
          this.pushFrame(frame, rewritten);
        } else {
          this.push(frame);
        }
        this.done = true;
        this.push(this.buffer);
        this.buffer = Buffer.alloc(0);
        callback();
        return;
      }

      this.push(frame);
    }

    if (this.buffer.length > this.maxBufferedBytes) {
      this.warn("Buffered handshake exceeded the safety limit; passing through without rewrite.");
      this.done = true;
      this.push(this.buffer);
      this.buffer = Buffer.alloc(0);
    }

    callback();
  }

  override _flush(callback: TransformCallback): void {
    if (this.buffer.length > 0) {
      this.push(this.buffer);
      this.buffer = Buffer.alloc(0);
    }
    callback();
  }

  private parseControl(text: string): ControlMessage | undefined {
    try {
      return JSON.parse(text) as ControlMessage;
    } catch {
      return undefined;
    }
  }

  /** Build the rewritten connectionType message, or undefined if unchanged. */
  private rewriteCommitMessage(message: ControlMessage): string | undefined {
    if (typeof message.commit !== "string" || message.commit === this.serverCommit) {
      return undefined;
    }
    const clientCommit = message.commit;
    message.commit = this.serverCommit;
    this.onRewrite?.({ clientCommit, serverCommit: this.serverCommit });
    return JSON.stringify(message);
  }

  private looksLikeInitData(text: string): boolean {
    try {
      const message = JSON.parse(text) as {
        commit?: unknown;
        parentPid?: unknown;
        environment?: unknown;
        version?: unknown;
      };
      return (
        typeof message.commit === "string" &&
        (message.parentPid !== undefined ||
          message.environment !== undefined ||
          message.version !== undefined)
      );
    } catch {
      return false;
    }
  }

  /**
   * The extension host init data is a JSON regular message. Only rewrite when
   * it really looks like init data (not an arbitrary RPC payload).
   */
  private rewriteInitDataMessage(text: string): string | undefined {
    let message: { commit?: unknown; version?: unknown; parentPid?: unknown; environment?: unknown };
    try {
      message = JSON.parse(text) as typeof message;
    } catch {
      return undefined;
    }
    if (
      typeof message.commit !== "string" ||
      message.commit === this.serverCommit ||
      (message.parentPid === undefined &&
        message.environment === undefined &&
        message.version === undefined)
    ) {
      return undefined;
    }
    const clientCommit = message.commit;
    message.commit = this.serverCommit;
    this.onRewrite?.({ clientCommit, serverCommit: this.serverCommit });
    return JSON.stringify(message);
  }

  private pushFrame(originalFrame: Buffer, text: string): void {
    const data = Buffer.from(text, "utf8");
    const header = Buffer.alloc(HEADER_LENGTH);
    originalFrame.copy(header, 0, 0, 9);
    header.writeUInt32BE(data.length, 9);
    this.push(header);
    this.push(data);
  }

  private warn(message: string): void {
    this.onWarning?.(message);
  }
}

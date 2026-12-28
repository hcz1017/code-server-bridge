import { Transform, TransformCallback } from "stream";
import { VsdaSigner } from "./signing";

const HEADER_LENGTH = 13;
const CONTROL_MESSAGE = 2;

export interface SignRewriterOptions {
  getAuthData: () => string | undefined;
  signer?: VsdaSigner;
  onRewrite?: () => void;
  onWarning?: (message: string) => void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Rewrites the server's `sign` control message when code-server does not have
 * a vsda signer.
 *
 * Protocol flow:
 *   client -> auth { data: <client challenge message> }
 *   server -> sign { data: <server challenge>, signedData: <signature|uuid> }
 *
 * A stock code-server (VS Code OSS) has no proprietary vsda module, so it
 * returns a random UUID in signedData. The official VS Code client validates
 * signedData with its own vsda validator and rejects the UUID. We sign the
 * client's challenge message with the desktop client's own vsda module.
 */
export class SignRewriter extends Transform {
  private buffer: Buffer = Buffer.alloc(0);
  private done = false;

  constructor(private readonly options: SignRewriterOptions) {
    super();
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
      if (dataLength > 4 * 1024 * 1024) {
        this.options.onWarning?.(
          `Oversized server frame (${dataLength} bytes); first bytes=${this.buffer
            .subarray(0, 48)
            .toString("hex")}; passing through.`,
        );
        this.done = true;
        this.push(this.buffer);
        this.buffer = Buffer.alloc(0);
        callback();
        return;
      }
      if (this.buffer.length < frameLength) {
        break;
      }
      const frame = this.buffer.subarray(0, frameLength);
      this.buffer = this.buffer.subarray(frameLength);

      if (frame[0] === CONTROL_MESSAGE) {
        const text = frame.subarray(HEADER_LENGTH).toString("utf8");
        if (text.includes('"type":"sign"')) {
          const rewritten = this.tryRewrite(text);
          if (rewritten !== undefined) {
            const newLength = Buffer.byteLength(rewritten, "utf8");
            const header = Buffer.alloc(HEADER_LENGTH);
            frame.copy(header, 0, 0, 9);
            header.writeUInt32BE(newLength, 9);
            this.push(header);
            this.push(Buffer.from(rewritten, "utf8"));
            this.done = true;
            this.push(this.buffer);
            this.buffer = Buffer.alloc(0);
            callback();
            return;
          }
          // Once the sign message is seen, there is nothing else to rewrite.
          this.done = true;
          this.push(frame);
          this.push(this.buffer);
          this.buffer = Buffer.alloc(0);
          callback();
          return;
        }
      }
      this.push(frame);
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

  private tryRewrite(text: string): string | undefined {
    let message: { type?: unknown; data?: unknown; signedData?: unknown };
    try {
      message = JSON.parse(text) as typeof message;
    } catch {
      this.options.onWarning?.("Could not parse the server sign message.");
      return undefined;
    }
    if (message.type !== "sign") {
      return undefined;
    }
    if (typeof message.signedData !== "string" || !UUID.test(message.signedData)) {
      // A real vsda signature is not a UUID; leave the server's signature alone.
      return undefined;
    }
    const authData = this.options.getAuthData();
    if (!authData) {
      this.options.onWarning?.("Saw the server sign message before the client auth message.");
      return undefined;
    }
    const signer = this.options.signer;
    if (!signer) {
      this.options.onWarning?.(
        "The server sent an unsigned challenge but no vsda signer is available; the official client may reject the connection.",
      );
      return undefined;
    }
    let signedData: string;
    try {
      signedData = signer(authData);
    } catch (error) {
      this.options.onWarning?.(
        `vsda signing failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
    message.signedData = signedData;
    this.options.onRewrite?.();
    return JSON.stringify(message);
  }
}

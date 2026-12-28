import * as path from "path";
import { LogSink } from "../logging";

/**
 * The proprietary vsda module ships with the official VS Code desktop build.
 * It is used to sign/validate the remote handshake. code-server is built from
 * VS Code OSS and normally has no vsda signer, so it answers the client's
 * challenge with a random UUID. The official desktop client rejects that.
 *
 * When the module is available, the bridge signs the client's challenge with
 * the same module the client uses, which makes the handshake succeed.
 */
export type VsdaSigner = (data: string) => string;

export function loadVsdaSigner(appRoot: string, logger: LogSink): VsdaSigner | undefined {
  // Resolve only from the running VS Code installation. Never fall back to a
  // bare "vsda" require: that could resolve a module from the extension host's
  // search path instead of the trusted VS Code installation.
  const candidates = appRoot ? [path.join(appRoot, "node_modules", "vsda")] : [];
  for (const candidate of candidates) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const loaded = require(candidate) as {
        signer?: new () => { sign(data: string): string };
        default?: { signer?: new () => { sign(data: string): string } };
      };
      const vsda = loaded.default ?? loaded;
      if (vsda && typeof vsda.signer === "function") {
        // Create a fresh signer per call; the native object is cheap and this
        // avoids sharing state if the module has any.
        return (data: string) => new vsda.signer!().sign(data);
      }
      logger.debug(`vsda candidate ${candidate} has no signer.`);
    } catch (error) {
      logger.debug(
        `Could not load vsda from ${candidate}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  logger.warn(
    "vsda signer not found. If the code-server build has no vsda signer, an official VS Code client may reject the handshake. A Code-OSS/VSCodium client without vsda is not affected.",
  );
  return undefined;
}

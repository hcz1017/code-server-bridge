/**
 * code-server releases use 4.<minor>.<patch> and bundle VS Code
 * 1.<minor>.<patch> (for example code-server 4.145.2 == VS Code 1.145.3).
 */
export function codeServerVsCodeMinor(version: string | undefined): number | undefined {
  if (!version) {
    return undefined;
  }
  const match = /^(\d+)\.(\d+)\./.exec(version.trim());
  if (!match || Number(match[1]) !== 4) {
    return undefined;
  }
  return Number(match[2]);
}

export function versionMinor(version: string | undefined): number | undefined {
  if (!version) {
    return undefined;
  }
  const match = /^\d+\.(\d+)\./.exec(version.trim());
  return match ? Number(match[1]) : undefined;
}

/** true = known mismatch, false = same VS Code minor, undefined = unknown. */
export function isVersionMismatch(
  codeServerVersion: string | undefined,
  localVsCodeVersion: string,
): boolean | undefined {
  const serverMinor = codeServerVsCodeMinor(codeServerVersion);
  const localMinor = versionMinor(localVsCodeVersion);
  if (serverMinor === undefined || localMinor === undefined) {
    return undefined;
  }
  return serverMinor !== localMinor;
}

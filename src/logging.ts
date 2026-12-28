export interface LogSink {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** Remove anything that must never reach the log file. */
export function redact(value: string): string {
  return value
    .replace(/(code-server-session[^=;\s]*=)[^;\s]+/gi, "$1<redacted>")
    .replace(/(password=)[^&\s]+/gi, "$1<redacted>")
    .replace(/(cookie:\s*)[^\r\n]+/gi, "$1<redacted>");
}

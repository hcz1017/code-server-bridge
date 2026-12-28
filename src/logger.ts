import * as vscode from "vscode";
import { LogSink, redact } from "./logging";

export type LogLevel = "debug" | "info" | "warn" | "error";

const order: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export { redact };

export class Logger implements LogSink {
  private readonly channel: vscode.OutputChannel;
  private level: LogLevel = "info";

  constructor(channel: vscode.OutputChannel, level: LogLevel = "info") {
    this.channel = channel;
    this.level = level;
  }

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  private write(level: LogLevel, message: string): void {
    if (order[level] < order[this.level]) {
      return;
    }
    const time = new Date().toISOString();
    this.channel.appendLine(`[${time}] [${level.toUpperCase()}] ${message}`);
  }

  debug(message: string): void {
    this.write("debug", message);
  }
  info(message: string): void {
    this.write("info", message);
  }
  warn(message: string): void {
    this.write("warn", message);
  }
  error(message: string): void {
    this.write("error", message);
  }

  show(): void {
    this.channel.show(true);
  }
}

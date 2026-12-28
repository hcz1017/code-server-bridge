import * as vscode from "vscode";

export function isChinese(): boolean {
  return (vscode.env.language || "").toLowerCase().startsWith("zh");
}

/** Small runtime translation helper: English first, Chinese second. */
export function t(english: string, chinese: string): string {
  return isChinese() ? chinese : english;
}

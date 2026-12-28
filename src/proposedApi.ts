import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export const EXTENSION_ID = "hcz1017.code-server-bridge";

export interface EnableResult {
  files: string[];
  changed: boolean;
  errors: string[];
}

export function argvCandidates(appRoot?: string): string[] {
  const home = os.homedir();
  const candidates: string[] = [];
  if (appRoot) {
    // Portable VS Code keeps user data (including argv.json) under
    // <portable-root>/data. appRoot is <portable-root>/resources/app.
    const portableRoot = path.resolve(appRoot, "..", "..");
    const portableData = path.join(portableRoot, "data");
    if (fs.existsSync(portableData)) {
      candidates.push(path.join(portableData, "argv.json"));
    }
  }
  if (process.env.VSCODE_PORTABLE) {
    candidates.push(path.join(process.env.VSCODE_PORTABLE, "data", "argv.json"));
    candidates.push(path.join(process.env.VSCODE_PORTABLE, "argv.json"));
  }
  candidates.push(
    path.join(home, ".vscode", "argv.json"),
    path.join(home, ".vscode-insiders", "argv.json"),
    path.join(home, ".vscode-oss", "argv.json"),
  );
  return candidates;
}

/**
 * Add an entry to a JSON-with-comments argv.json while preserving comments.
 * Throws if the result is not valid JSONC.
 */
export function enableProposedApiInContent(content: string, id = EXTENSION_ID): string {
  const arrayMatch = content.match(/"enable-proposed-api"\s*:\s*\[([\s\S]*?)\]/);
  let next: string;
  if (arrayMatch) {
    const existing = Array.from(arrayMatch[1].matchAll(/"([^"]+)"/g)).map((match) => match[1]);
    if (existing.includes(id)) {
      return content;
    }
    const insertAt = (arrayMatch.index ?? 0) + arrayMatch[0].length - 1;
    const inside = arrayMatch[1].trim();
    next =
      content.slice(0, insertAt) +
      (inside ? `, "${id}" ` : `"${id}"`) +
      content.slice(insertAt);
  } else {
    const close = content.lastIndexOf("}");
    if (close === -1) {
      next = `{\n\t"enable-proposed-api": ["${id}"]\n}\n`;
    } else {
      const before = content.slice(0, close);
      const trimmed = before.trimEnd();
      const needsComma = trimmed.length > 0 && !trimmed.endsWith("{") && !trimmed.endsWith(",");
      next =
        trimmed +
        (needsComma ? "," : "") +
        `\n\t"enable-proposed-api": ["${id}"]\n` +
        content.slice(close);
    }
  }
  validateJsonc(next);
  return next;
}

export function enableProposedApi(id = EXTENSION_ID, appRoot?: string): EnableResult {
  const files: string[] = [];
  const errors: string[] = [];
  let changed = false;
  const existing = argvCandidates(appRoot).filter((file) => {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  });
  const targets = existing.length > 0 ? existing : [argvCandidates(appRoot)[0]];
  for (const file of targets) {
    try {
      const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "{}";
      const next = enableProposedApiInContent(original, id);
      if (next !== original) {
        if (fs.existsSync(file)) {
          fs.copyFileSync(file, `${file}.bak`);
        } else {
          fs.mkdirSync(path.dirname(file), { recursive: true });
        }
        fs.writeFileSync(file, next, "utf8");
        changed = true;
      }
      files.push(file);
    } catch (error) {
      errors.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { files, changed, errors };
}

function validateJsonc(content: string): void {
  const withoutComments = stripJsonComments(content);
  JSON.parse(withoutComments.replace(/,\s*([}\]])/g, "$1"));
}

function stripJsonComments(input: string): string {
  let output = "";
  let inString = false;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    const next = input[i + 1];
    if (lineComment) {
      if (char === "\n") {
        lineComment = false;
        output += char;
      }
      continue;
    }
    if (blockComment) {
      if (char === "*" && next === "/") {
        blockComment = false;
        i++;
      }
      continue;
    }
    if (!inString) {
      if (char === "/" && next === "/") {
        lineComment = true;
        i++;
        continue;
      }
      if (char === "/" && next === "*") {
        blockComment = true;
        i++;
        continue;
      }
      if (char === '"') {
        inString = true;
      }
      output += char;
      continue;
    }
    output += char;
    if (escaped) {
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (char === '"') {
      inString = false;
    }
  }
  return output;
}

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  codeServerVsCodeMinor,
  isVersionMismatch,
  versionMinor,
} from "../src/version";

test("maps code-server 4.x to VS Code 1.x minor", () => {
  assert.equal(codeServerVsCodeMinor("4.145.2"), 145);
  assert.equal(codeServerVsCodeMinor("4.104.0"), 104);
  assert.equal(codeServerVsCodeMinor("3.12.0"), undefined);
});

test("compares VS Code minors", () => {
  assert.equal(versionMinor("1.145.3"), 145);
  assert.equal(isVersionMismatch("4.145.2", "1.145.3"), false);
  assert.equal(isVersionMismatch("4.145.2", "1.133.0"), true);
  assert.equal(isVersionMismatch(undefined, "1.145.3"), undefined);
});

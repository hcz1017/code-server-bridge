import assert from "node:assert/strict";
import { test } from "node:test";
import { enableProposedApiInContent } from "../src/proposedApi";

test("adds the entry to a JSONC argv.json and preserves comments", () => {
  const input = `// comment
{
  // another comment
  "locale": "zh-cn"
}
`;
  const output = enableProposedApiInContent(input, "hcz1017.code-server-bridge");
  assert.match(output, /"enable-proposed-api": \["hcz1017\.code-server-bridge"\]/);
  assert.match(output, /\/\/ comment/);
  assert.match(output, /"locale": "zh-cn",/);
});

test("adds to an existing array", () => {
  const input = `{
  "enable-proposed-api": ["other.extension"]
}`;
  const output = enableProposedApiInContent(input, "hcz1017.code-server-bridge");
  assert.match(output, /"other\.extension", "hcz1017\.code-server-bridge"/);
});

test("is idempotent", () => {
  const input = `{
  "enable-proposed-api": ["hcz1017.code-server-bridge"]
}`;
  assert.equal(enableProposedApiInContent(input, "hcz1017.code-server-bridge"), input);
});

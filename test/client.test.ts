import assert from "node:assert/strict";
import * as http from "node:http";
import { test } from "node:test";
import { CodeServerClient } from "../src/codeServer/client";
import { Profile } from "../src/types";

const COMMIT = "abcdef1234567890abcdef1234567890abcdef12";

const logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

test("re-authenticates and retries when the code-server session expires", async () => {
  let validCookie = "cookie-1";
  let loginCount = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/login") {
      loginCount += 1;
      validCookie = `cookie-${loginCount}`;
      res.writeHead(302, {
        "Set-Cookie": `code-server-session=${validCookie}; Path=/; HttpOnly`,
        Location: "/",
      });
      res.end();
      return;
    }
    if (req.url === "/version") {
      if ((req.headers.cookie ?? "").includes(`code-server-session=${validCookie}`)) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(COMMIT);
      } else {
        res.writeHead(302, { Location: "/login" });
        res.end();
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const profile: Profile = {
    id: "test",
    name: "test",
    url: `http://127.0.0.1:${address.port}`,
    verifyTls: true,
  };
  const client = new CodeServerClient(profile, "password", logger, 2000);

  try {
    assert.equal(await client.getServerCommit(), COMMIT);
    assert.equal(loginCount, 1);
    assert.match(client.getCookieHeader(), /cookie-1/);

    // Invalidate the session behind the client's back.
    validCookie = "expired";
    assert.equal(await client.getServerCommit(), COMMIT);
    assert.equal(loginCount, 2);
    assert.match(client.getCookieHeader(), /cookie-2/);

    // validateSession(0) must force a check and log in again.
    validCookie = "expired-again";
    await client.validateSession(0);
    assert.equal(loginCount, 3);
    assert.match(client.getCookieHeader(), /cookie-3/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

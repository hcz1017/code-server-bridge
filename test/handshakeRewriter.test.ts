import assert from "node:assert/strict";
import { test } from "node:test";
import { CommitRewriter } from "../src/codeServer/handshakeRewriter";

const CLIENT_COMMIT = "1111111111111111111111111111111111111111";
const SERVER_COMMIT = "2222222222222222222222222222222222222222";

function frame(message: unknown, type = 2): Buffer {
  const data = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.alloc(13);
  header[0] = type;
  header.writeUInt32BE(data.length, 9);
  return Buffer.concat([header, data]);
}

function parseFrames(buffer: Buffer): Array<{ type: number; message?: unknown }> {
  const result: Array<{ type: number; message?: unknown }> = [];
  let offset = 0;
  while (offset + 13 <= buffer.length) {
    const length = buffer.readUInt32BE(offset + 9);
    const end = offset + 13 + length;
    assert.ok(end <= buffer.length, "frame should be complete");
    const type = buffer[offset];
    const data = buffer.subarray(offset + 13, end);
    result.push({
      type,
      message: type === 1 || type === 2 ? JSON.parse(data.toString("utf8")) : undefined,
    });
    offset = end;
  }
  assert.equal(offset, buffer.length, "no trailing bytes");
  return result;
}

async function run(chunks: Buffer[]): Promise<Buffer> {
  const rewriter = new CommitRewriter({ serverCommit: SERVER_COMMIT });
  const output: Buffer[] = [];
  rewriter.on("data", (chunk: Buffer) => output.push(chunk));
  for (const chunk of chunks) {
    rewriter.write(chunk);
  }
  rewriter.end();
  await new Promise<void>((resolve) => rewriter.on("end", () => resolve()));
  return Buffer.concat(output);
}

test("rewrites the commit in a connectionType control message", async () => {
  const rewritten: Array<{ clientCommit: string; serverCommit: string }> = [];
  const rewriter = new CommitRewriter({
    serverCommit: SERVER_COMMIT,
    onRewrite: (event) => rewritten.push(event),
  });
  const output: Buffer[] = [];
  rewriter.on("data", (chunk: Buffer) => output.push(chunk));
  rewriter.end(
    Buffer.concat([
      frame({ type: "auth", auth: "0000", data: "abc" }),
      frame({
        type: "connectionType",
        commit: CLIENT_COMMIT,
        signedData: "signed",
        desiredConnectionType: 1,
      }),
    ]),
  );
  await new Promise<void>((resolve) => rewriter.on("end", () => resolve()));
  const frames = parseFrames(Buffer.concat(output));
  assert.equal(frames.length, 2);
  assert.equal((frames[1].message as { commit: string }).commit, SERVER_COMMIT);
  assert.deepEqual(rewritten, [{ clientCommit: CLIENT_COMMIT, serverCommit: SERVER_COMMIT }]);
});

test("handles frames split across arbitrary chunks", async () => {
  const full = Buffer.concat([
    frame({ type: "auth", auth: "0000", data: "abc" }),
    frame({
      type: "connectionType",
      commit: CLIENT_COMMIT,
      signedData: "signed",
      desiredConnectionType: 2,
    }),
    frame({ type: "regular", value: 42 }, 1),
  ]);
  const chunks: Buffer[] = [];
  for (let i = 0; i < full.length; i += 5) {
    chunks.push(full.subarray(i, i + 5));
  }
  const frames = parseFrames(await run(chunks));
  assert.equal((frames[1].message as { commit: string }).commit, SERVER_COMMIT);
});

test("passes regular frames through unchanged", async () => {
  const message = { hello: "world", value: 123 };
  const frames = parseFrames(await run([frame(message, 1)]));
  assert.equal(frames[0].type, 1);
});

test("does not rewrite when commits are already equal", async () => {
  const rewriter = new CommitRewriter({ serverCommit: CLIENT_COMMIT });
  const output: Buffer[] = [];
  rewriter.on("data", (chunk: Buffer) => output.push(chunk));
  rewriter.end(
    frame({
      type: "connectionType",
      commit: CLIENT_COMMIT,
      signedData: "signed",
      desiredConnectionType: 1,
    }),
  );
  await new Promise<void>((resolve) => rewriter.on("end", () => resolve()));
  const frames = parseFrames(Buffer.concat(output));
  assert.equal((frames[0].message as { commit: string }).commit, CLIENT_COMMIT);
});

test("rewrites the commit in extension host init data", async () => {
  const frames = parseFrames(
    await run([
      frame({ type: "auth", auth: "0000", data: "abc" }),
      frame({
        type: "connectionType",
        commit: CLIENT_COMMIT,
        signedData: "signed",
        desiredConnectionType: 2,
      }),
      frame(
        {
          version: "1.145.3",
          commit: CLIENT_COMMIT,
          parentPid: 123,
          environment: { appName: "Visual Studio Code" },
        },
        1,
      ),
    ]),
  );
  assert.equal((frames[1].message as { commit: string }).commit, SERVER_COMMIT);
  assert.equal((frames[2].message as { commit: string }).commit, SERVER_COMMIT);
});

test("keeps waiting for init data when an early regular message arrives first", async () => {
  const frames = parseFrames(
    await run([
      frame({ type: "auth", auth: "0000", data: "abc" }),
      frame({
        type: "connectionType",
        commit: CLIENT_COMMIT,
        signedData: "signed",
        desiredConnectionType: 2,
      }),
      frame({ hello: "early" }, 1),
      frame(
        {
          version: "1.145.3",
          commit: CLIENT_COMMIT,
          parentPid: 123,
          environment: { appName: "Visual Studio Code" },
        },
        1,
      ),
    ]),
  );
  assert.deepEqual(frames[2].message, { hello: "early" });
  assert.equal((frames[3].message as { commit: string }).commit, SERVER_COMMIT);
});

test("does not rewrite extension host init data on reconnection", async () => {
  const rewriter = new CommitRewriter({
    serverCommit: SERVER_COMMIT,
    rewriteInitData: false,
  });
  const input = Buffer.concat([
    frame({ type: "auth", auth: "0000", data: "abc" }),
    frame({
      type: "connectionType",
      commit: CLIENT_COMMIT,
      signedData: "signed",
      desiredConnectionType: 2,
    }),
    frame(
      {
        version: "1.145.3",
        commit: CLIENT_COMMIT,
        parentPid: 123,
        environment: {},
      },
      1,
    ),
  ]);
  const output: Buffer[] = [];
  rewriter.on("data", (chunk: Buffer) => output.push(chunk));
  rewriter.end(input);
  await new Promise<void>((resolve) => rewriter.on("end", () => resolve()));
  const frames = parseFrames(Buffer.concat(output));
  assert.equal((frames[2].message as { commit: string }).commit, CLIENT_COMMIT);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { SignRewriter } from "../src/codeServer/signRewriter";
import { loadVsdaSigner } from "../src/codeServer/signing";

const SIGNED = "285WptbYz/ZW+JhlDpUfyKnyfhG5H7PwtaarPjTd6+BCQM=";
const UUID = "123e4567-e89b-12d3-a456-426614174000";

function frame(message: unknown, type = 2): Buffer {
  const data = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.alloc(13);
  header[0] = type;
  header.writeUInt32BE(data.length, 9);
  return Buffer.concat([header, data]);
}

function parse(buffer: Buffer): Array<{ type: number; message?: unknown }> {
  const result: Array<{ type: number; message?: unknown }> = [];
  let offset = 0;
  while (offset + 13 <= buffer.length) {
    const length = buffer.readUInt32BE(offset + 9);
    const end = offset + 13 + length;
    assert.ok(end <= buffer.length);
    const type = buffer[offset];
    const data = buffer.subarray(offset + 13, end);
    result.push({ type, message: type === 2 ? JSON.parse(data.toString("utf8")) : undefined });
    offset = end;
  }
  return result;
}

async function run(
  input: Buffer[],
  options: ConstructorParameters<typeof SignRewriter>[0],
): Promise<Buffer> {
  const rewriter = new SignRewriter(options);
  const output: Buffer[] = [];
  rewriter.on("data", (chunk: Buffer) => output.push(chunk));
  for (const chunk of input) {
    rewriter.write(chunk);
  }
  rewriter.end();
  await new Promise<void>((resolve) => rewriter.on("end", () => resolve()));
  return Buffer.concat(output);
}

test("replaces a UUID signedData with a vsda signature over the client challenge", async () => {
  let rewrites = 0;
  const output = await run(
    [frame({ type: "sign", data: "server-challenge", signedData: UUID })],
    {
      getAuthData: () => "client-challenge",
      signer: (data) => (data === "client-challenge" ? SIGNED : "wrong"),
      onRewrite: () => {
        rewrites++;
      },
    },
  );
  const frames = parse(output);
  assert.equal(frames.length, 1);
  assert.equal((frames[0].message as { signedData: string }).signedData, SIGNED);
  assert.equal(rewrites, 1);
});

test("leaves a real signature alone", async () => {
  const output = await run(
    [frame({ type: "sign", data: "server-challenge", signedData: SIGNED })],
    { getAuthData: () => "client-challenge", signer: () => "should-not-be-used" },
  );
  const frames = parse(output);
  assert.equal((frames[0].message as { signedData: string }).signedData, SIGNED);
});

test("forwards the sign message when no signer is available", async () => {
  const output = await run(
    [frame({ type: "sign", data: "server-challenge", signedData: UUID })],
    { getAuthData: () => "client-challenge" },
  );
  const frames = parse(output);
  assert.equal((frames[0].message as { signedData: string }).signedData, UUID);
});

test("passes non-control frames through", async () => {
  const output = await run([frame({ hello: "world" }, 1)], {
    getAuthData: () => "client-challenge",
    signer: () => SIGNED,
  });
  const frames = parse(output);
  assert.equal(frames[0].type, 1);
});

test("real vsda signer produces a signature accepted by the local validator", async () => {
  const appRoot = "/usr/share/code/resources/app";
  const logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
  const signer = loadVsdaSigner(appRoot, logger);
  if (!signer) {
    return;
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const vsda = require(appRoot + "/node_modules/vsda") as {
    validator: new () => {
      createNewMessage(value: string): string;
      validate(value: string): "ok" | "error";
    };
  };
  const validator = new vsda.validator();
  const original = "123e4567-e89b-12d3-a456-426614174000";
  const authData = validator.createNewMessage(original);
  const rewriter = new SignRewriter({
    getAuthData: () => authData,
    signer,
  });
  const output: Buffer[] = [];
  rewriter.on("data", (chunk: Buffer) => output.push(chunk));
  rewriter.end(frame({ type: "sign", data: "server", signedData: UUID }));
  await new Promise<void>((resolve) => rewriter.on("end", () => resolve()));
  const signedData = (parse(Buffer.concat(output))[0].message as { signedData: string }).signedData;
  assert.equal(validator.validate(signedData), "ok");
});

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { createApp } from "../src/index.ts";
import { createRedactingLogStream } from "../src/observability/logging.ts";

function collectingStream(chunks: string[]): Writable {
  return new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString("utf8"));
      callback();
    },
  });
}

describe("redacting log stream", () => {
  it("redacts secret patterns from every complete line and flushes the tail", () => {
    const chunks: string[] = [];
    const stream = createRedactingLogStream(collectingStream(chunks));
    const fakeKey = `sk_live_${"a".repeat(24)}`;
    stream.write(`{"msg":"oops key=${fakeKey}"}\n{"msg":"clean line"}\n`);
    stream.write(`{"msg":"tail key=${fakeKey}"}`); // no trailing newline
    stream.end();
    const out = chunks.join("");
    assert.equal(out.includes(fakeKey), false, "the secret must never reach the target");
    assert.match(out, /\[REDACTED:STRIPE_KEY\]/);
    assert.match(out, /"msg":"clean line"/);
    assert.equal(out.trim().split("\n").length, 3, "all three lines must survive");
  });
});

describe("structured logs with request id (R6)", () => {
  let app: Awaited<ReturnType<typeof createApp>>["app"];
  let repo: Awaited<ReturnType<typeof createApp>>["repo"];
  const chunks: string[] = [];
  const previousLogLevel = process.env.LOG_LEVEL;

  before(async () => {
    process.env.LOG_LEVEL = "info";
    const deps = await createApp({ logStream: collectingStream(chunks) });
    app = deps.app;
    repo = deps.repo;
    await app.ready();
  });

  after(async () => {
    if (previousLogLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = previousLogLevel;
    await app.close();
    await repo.close();
  });

  it("logs every request as JSON carrying the same request id as the response", async () => {
    chunks.length = 0;
    const res = await app.inject({ method: "GET", url: "/v1/health/deep" });
    const requestId = res.headers["x-request-id"];
    assert.ok(requestId, "response must carry x-request-id");
    const lines = chunks.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    const withId = lines.filter((l) => l.reqId === requestId);
    assert.ok(withId.length > 0, `expected a log line with reqId ${requestId}, saw: ${chunks.join("").slice(0, 400)}`);
    assert.ok(withId.every((l) => typeof l.level === "number" && typeof l.time === "number"), "lines must be structured JSON");
  });

  it("redacts secrets that appear in log messages", async () => {
    chunks.length = 0;
    const fakeKey = `sk_live_${"b".repeat(24)}`;
    app.log.info({ token: fakeKey }, "probe");
    await new Promise((r) => setTimeout(r, 50));
    const out = chunks.join("");
    assert.equal(out.includes(fakeKey), false, "the secret must never reach the log target");
    assert.match(out, /\[REDACTED:STRIPE_KEY\]/);
  });
});

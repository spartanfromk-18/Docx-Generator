import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { createSentryClient, redactDeep } from "../src/observability/sentry.ts";

let server: Server;
let received: { url?: string; auth?: string; body: string }[] = [];

before(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const auth = req.headers["x-sentry-auth"];
      received.push({ url: req.url, auth: typeof auth === "string" ? auth : undefined, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
});

after(() => server.close());

function dsn(): string {
  const { port } = server.address() as AddressInfo;
  return `http://testkey123@127.0.0.1:${port}/42`;
}

describe("Sentry adapter (R6)", () => {
  it("is a no-op when the DSN is unset or malformed", () => {
    for (const bad of ["", "   ", "not-a-url", "ftp://key@host/1"]) {
      const client = createSentryClient(bad);
      assert.equal(client.enabled, false, `dsn "${bad}" must be disabled`);
      client.capture(new Error("boom")); // must not throw
    }
  });

  it("sends a redacted envelope to the store API", async () => {
    received = [];
    const client = createSentryClient(dsn());
    assert.equal(client.enabled, true);
    const fakeKey = `sk_live_${"c".repeat(24)}`;
    client.capture(new Error(`payment failed with key ${fakeKey}`), { requestId: "req-1", tags: { route: "/v1/x" } });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(received.length, 1, "exactly one envelope request");
    assert.equal(received[0].url, "/api/42/envelope/");
    assert.match(String(received[0].auth), /sentry_key=testkey123/);
    const lines = received[0].body.trim().split("\n");
    assert.equal(lines.length, 3, "envelope = header + item + payload");
    const event = JSON.parse(lines[2]) as Record<string, unknown>;
    const exception = (event.exceptions as { type: string; value: string }[])[0];
    assert.equal(exception.type, "Error");
    assert.equal(exception.value.includes(fakeKey), false, "the secret must be redacted before sending");
    assert.match(exception.value, /\[REDACTED:STRIPE_KEY\]/);
    const tags = event.tags as Record<string, string>;
    assert.equal(tags.request_id, "req-1");
    assert.equal(tags.route, "/v1/x");
  });

  it("redactDeep redacts strings at any nesting depth", () => {
    const fakeKey = `sk_test_${"d".repeat(24)}`;
    const out = redactDeep({ a: [{ b: `token ${fakeKey}` }], n: 5 }) as { a: { b: string }[]; n: number };
    assert.equal(out.a[0].b.includes(fakeKey), false);
    assert.equal(out.n, 5);
  });

  it("never throws when the endpoint is unreachable (fire and forget)", async () => {
    const client = createSentryClient("http://testkey@127.0.0.1:1/1"); // port 1: closed
    client.capture(new Error("boom"));
    await new Promise((r) => setTimeout(r, 200));
    // reaching here without an unhandled rejection is the assertion
  });
});

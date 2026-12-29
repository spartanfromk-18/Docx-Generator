import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { createApp } from "../src/index.ts";
import { seed } from "../src/seed.ts";

let app: FastifyInstance;
let repo: Awaited<ReturnType<typeof createApp>>["repo"];

before(async () => {
  const deps = await createApp();
  app = deps.app;
  repo = deps.repo;
  await seed(deps.repo); // /v1/health/deep reports 200 only with demo data present
  await app.ready();
});

after(async () => {
  await app.close();
  await repo.close();
});

describe("security headers (R6)", () => {
  const expected: [string, string][] = [
    ["x-content-type-options", "nosniff"],
    ["x-frame-options", "DENY"],
    ["referrer-policy", "no-referrer"],
    ["content-security-policy", "default-src 'none'; frame-ancestors 'none'"],
    ["permissions-policy", "camera=(), microphone=(), geolocation=()"],
  ];

  it("sets the baseline headers on successful responses", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/health/deep" });
    assert.equal(res.statusCode, 200, res.body);
    for (const [name, value] of expected) {
      assert.equal(res.headers[name], value, `${name} header mismatch`);
    }
  });

  it("sets the baseline headers on error responses too", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/definitely-not-a-route" });
    assert.equal(res.statusCode, 404);
    for (const [name, value] of expected) {
      assert.equal(res.headers[name], value, `${name} header mismatch on 404`);
    }
  });

  it("does not add HSTS outside production", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/health/deep" });
    assert.equal(res.headers["strict-transport-security"], undefined);
  });
});

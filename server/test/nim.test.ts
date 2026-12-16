import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { z } from "zod";
import {
  assertNimStartup,
  NIMProvider,
  NimModelRetiredError,
  type NimCompletionRequest,
} from "../src/llm/nim.ts";
import { LLMGateway } from "../src/llm/gateway.ts";
import type { MockContext } from "../src/llm/mockContent.ts";
import type { RunRow } from "../src/types.ts";

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/nim/${name}`, import.meta.url), "utf8"));

const completionRequest: NimCompletionRequest = {
  system: "Return JSON.",
  user: "Return ok=true.",
  maxTokens: 8192,
  json: true,
  runId: "fixture-run",
  stage: "PRD",
};

const run = {
  id: "fixture-run",
  tokens_in: 0,
  max_input_tokens: 10_000,
} as RunRow;

const schema = z.object({ ok: z.boolean() });

interface FixtureServer {
  baseUrl: string;
  close(): Promise<void>;
  requests: Array<{ path: string; body: Record<string, unknown> }>;
}

async function startFixtureServer(
  handler: (
    path: string,
    body: Record<string, unknown>,
    requestNumber: number,
  ) => { status: number; body: unknown },
): Promise<FixtureServer> {
  const requests: FixtureServer["requests"] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({ path: request.url ?? "", body });
      const result = handler(request.url ?? "", body, requests.length);
      response.writeHead(result.status, { "content-type": "application/json" });
      response.end(JSON.stringify(result.body));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture server did not bind");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

function provider(baseUrl: string, model: string): NIMProvider {
  return new NIMProvider({
    apiKey: "fixture-key",
    baseUrl,
    model,
    reasoningEffort: "none",
    maxOutputTokens: 8192,
    timeoutMs: 2000,
  });
}

async function generate(gateway: LLMGateway) {
  return gateway.generateStructured({
    run,
    stage: "PRD",
    schema,
    mock: {} as MockContext,
    prompt: { system: "Return JSON.", user: "Return ok=true.", maxTokens: 8192 },
  });
}

describe("NVIDIA NIM model hygiene", () => {
  let server: FixtureServer;

  before(async () => {
    server = await startFixtureServer((path, body) => {
      if (path === "/models") return { status: 200, body: fixture("models.json") };
      if (body.model === "fixture/retired") return { status: 404, body: fixture("retired.json") };
      return { status: 200, body: fixture("success.json") };
    });
  });

  after(async () => {
    await server.close();
  });

  it("treats a retired model as non-retryable for that model", async () => {
    const retired = provider(server.baseUrl, "fixture/retired");
    await assert.rejects(
      retired.complete(completionRequest),
      (error: unknown) => error instanceof NimModelRetiredError,
    );
    assert.equal(server.requests.filter((request) => request.body.model === "fixture/retired").length, 1);
  });

  it("fails over to the fallback model and logs only model retired", async () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    try {
      const gateway = new LLMGateway([], [
        provider(server.baseUrl, "fixture/retired"),
        provider(server.baseUrl, "fixture/fallback"),
      ]);
      const result = await generate(gateway);
      assert.equal(result.model, "fixture/fallback");
      assert.deepEqual(result.data, { ok: true });
    } finally {
      console.warn = originalWarn;
    }
    assert.match(warnings.join("\n"), /model retired/);
    assert.doesNotMatch(warnings.join("\n"), /fixture reasoning|fixture-key/);
  });

  it("requires NIM_MODEL and refuses a configured model missing from startup /models", async () => {
    await assert.rejects(
      assertNimStartup({
        ...process.env,
        LLM_PROVIDER_ORDER: "nim",
        NVIDIA_API_KEY: "fixture-key",
        NIM_MODEL: "",
      }),
      /NIM_MODEL is required/,
    );

    await assert.rejects(
      assertNimStartup({
        ...process.env,
        LLM_PROVIDER_ORDER: "nim",
        NVIDIA_API_KEY: "fixture-key",
        NIM_MODEL: "fixture/missing",
        NIM_BASE_URL: server.baseUrl,
      }),
      /NIM model is not available: fixture\/missing/,
    );
  });

  it("retries HTTP 429 and then succeeds", async () => {
    let attempts = 0;
    const rateLimited = await startFixtureServer(() => {
      attempts += 1;
      return attempts === 1
        ? { status: 429, body: fixture("rate-limited.json") }
        : { status: 200, body: fixture("success.json") };
    });
    try {
      const gateway = new LLMGateway([], [provider(rateLimited.baseUrl, "fixture/rate-limited")]);
      const result = await generate(gateway);
      assert.deepEqual(result.data, { ok: true });
      assert.equal(attempts, 2);
    } finally {
      await rateLimited.close();
    }
  });

  it("retries null content with finish_reason=length and then succeeds", async () => {
    let attempts = 0;
    const nullContent = await startFixtureServer(() => {
      attempts += 1;
      return attempts === 1
        ? { status: 200, body: fixture("null-content-length.json") }
        : { status: 200, body: fixture("success.json") };
    });
    try {
      const gateway = new LLMGateway([], [provider(nullContent.baseUrl, "fixture/null-content")]);
      const result = await generate(gateway);
      assert.deepEqual(result.data, { ok: true });
      assert.equal(attempts, 2);
    } finally {
      await nullContent.close();
    }
  });

  it("always sends reasoning_effort and caps max_tokens below 262144", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const limits = await startFixtureServer((_path, body) => {
      captured.push(body);
      return { status: 200, body: fixture("success.json") };
    });
    try {
      const nim = new NIMProvider({
        apiKey: "fixture-key",
        baseUrl: limits.baseUrl,
        model: "fixture/limits",
        reasoningEffort: "none",
        maxOutputTokens: 262144,
        timeoutMs: 2000,
      });
      const response = await nim.complete({ ...completionRequest, maxTokens: 262144 });
      assert.equal(captured[0].reasoning_effort, "none");
      assert.equal(captured[0].max_tokens, 32768);
      assert.notEqual(captured[0].max_tokens, 262144);
      assert.equal("reasoning_content" in response, false);
    } finally {
      await limits.close();
    }
  });

  it("feeds retired-model failures into the model circuit breaker", async () => {
    const retiredBefore = server.requests.filter((request) => request.body.model === "fixture/retired").length;
    const fallbackBefore = server.requests.filter((request) => request.body.model === "fixture/fallback").length;
    const originalWarn = console.warn;
    console.warn = () => undefined;
    try {
      const gateway = new LLMGateway([], [
        provider(server.baseUrl, "fixture/retired"),
        provider(server.baseUrl, "fixture/fallback"),
      ]);
      for (let index = 0; index < 9; index += 1) await generate(gateway);
    } finally {
      console.warn = originalWarn;
    }
    const retiredAfter = server.requests.filter((request) => request.body.model === "fixture/retired").length;
    const fallbackAfter = server.requests.filter((request) => request.body.model === "fixture/fallback").length;
    assert.equal(retiredAfter - retiredBefore, 8);
    assert.equal(fallbackAfter - fallbackBefore, 9);
  });
});

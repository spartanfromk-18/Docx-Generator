/**
 * SpecForge API server — Fastify 5 entrypoint.
 * Zero-config boot: memory DB + mock LLM provider unless env vars say otherwise.
 *
 * `createApp()` builds and wires the full application (repo, engine, gateway,
 * hub, guards, limiter, idempotency, every route) and returns the app plus its
 * dependencies. It does NOT listen or seed — callers (including tests) control
 * the listen port and lifecycle. `main()` is the direct-run entrypoint.
 */
import { pathToFileURL } from "node:url";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { env } from "./env.js";
import { createRepo } from "./db/repo.js";
import { registerErrorHandling } from "./errors.js";
import { makeGuards } from "./auth/guards.js";
import { assertAuthKeyConfig } from "./auth/keys.js";
import { RateLimiter, makeRateLimitHooks } from "./middleware/rateLimit.js";
import { registerIdempotency } from "./middleware/idempotency.js";
import { LLMGateway } from "./llm/gateway.js";
import { assertNimStartup } from "./llm/nim.js";
import { EventHub } from "./realtime/hub.js";
import { Engine } from "./pipeline/engine.js";
import { PipelineRunner } from "./pipeline/runner.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerOAuthRoutes } from "./routes/oauth.js";
import { registerOrgRoutes } from "./routes/orgs.js";
import { registerProjectRoutes } from "./routes/projects.js";
import { registerSourceRoutes } from "./routes/sources.js";
import { registerRunRoutes } from "./routes/runs.js";
import { registerDocumentRoutes } from "./routes/documents.js";
import { registerExportRoutes } from "./routes/exports.js";
import { registerShareRoutes } from "./routes/share.js";
import { registerBillingRoutes } from "./routes/billing.js";
import { assertBillingConfig, resolveBillingConfig } from "./services/payments.js";
import { assertProductionBootConfig } from "./productionGuards.js";
import { createRedactingLogStream } from "./observability/logging.js";
import { registerApiKeyRoutes } from "./routes/apiKeys.js";
import { registerHealthRoutes } from "./routes/health.js";
import { seed } from "./seed.js";

export interface AppDeps {
  app: Fastify.FastifyInstance;
  repo: Awaited<ReturnType<typeof createRepo>>;
  engine: Engine;
  hub: EventHub;
}

export interface CreateAppOptions {
  /** Test seam: structured logs go here instead of stdout (already-redacted). */
  logStream?: NodeJS.WritableStream;
}

/** Build and wire the full application without listening or seeding. */
export async function createApp(options: CreateAppOptions = {}): Promise<AppDeps> {
  // Fail fast on insecure production configuration (R6): memory DB, weak JWT
  // secret, loopback CORS, mock-only LLM chain, short-DB-password escape hatch,
  // dev-login override. Subsystem-specific guards run right after.
  assertProductionBootConfig({
    nodeEnv: env.nodeEnv,
    useMemoryDb: env.useMemoryDb,
    jwtSecret: env.jwtSecret,
    corsOrigin: env.corsOrigin,
    llmProviderOrder: env.llmProviderOrder,
    allowShortDbRolePasswords: (process.env.ALLOW_SHORT_DB_ROLE_PASSWORDS ?? "").trim() === "1",
    devLoginOverrideEnabled: ["1", "true", "yes", "on"].includes((process.env.SPECFORGE_ENABLE_DEV_LOGIN ?? "").toLowerCase()),
  });

  // Validate configured NIM models before accepting traffic.
  await assertNimStartup(process.env);

  // Fail fast on insecure production configuration (billing guard: BILLING_ENABLED=true
  // requires PAYMENT_PROVIDER + its webhook secret; mock/test adapters refused in production).
  const billing = resolveBillingConfig(process.env);
  assertBillingConfig(env.nodeEnv, billing);

  // Fail fast in production when JWT_PRIVATE_KEY_B64 is absent/invalid.
  await assertAuthKeyConfig();

  // R6: structured logs (pino JSON lines, request id on every request log).
  // Level is read at call time so tests can raise it; info in production,
  // warn elsewhere to keep development quiet. Every line passes through the
  // secret redactor before it reaches the target stream.
  const logLevel = (process.env.LOG_LEVEL ?? "").trim() || (env.nodeEnv === "production" ? "info" : "warn");
  const app = Fastify({
    logger: { level: logLevel, stream: createRedactingLogStream(options.logStream ?? process.stdout) },
    bodyLimit: 2 * 1024 * 1024,
    requestIdHeader: "x-request-id",
    genReqId: () => crypto.randomUUID(),
  });

  // Preserve the exact webhook payload bytes for signature verification while keeping
  // ordinary JSON parsing for every route.
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    if (request.url.startsWith("/v1/webhooks/")) {
      (request as typeof request & { rawBody?: Buffer }).rawBody = Buffer.from(body);
    }
    if (body.length === 0) {
      done(null, undefined);
      return;
    }
    try {
      done(null, JSON.parse(body.toString("utf8")));
    } catch (error) {
      const parseError = error as SyntaxError & { statusCode?: number };
      parseError.statusCode = 400;
      done(parseError, undefined);
    }
  });

  await app.register(cors, {
    origin: env.corsOrigin.length > 0 ? env.corsOrigin : true,
    credentials: true,
    exposedHeaders: ["ETag", "RateLimit-Limit", "RateLimit-Remaining", "RateLimit-Reset"],
  });

  // R6: baseline security headers on every response (existing headers win, so
  // route-level Cache-Control/ETag handling is untouched). The API serves JSON,
  // so a locked-down CSP is correct; HSTS only where TLS is mandatory anyway.
  app.addHook("onSend", async (request, reply, payload) => {
    // Echo the request id so clients and logs can be correlated (R6).
    if (!reply.hasHeader("x-request-id")) reply.header("x-request-id", String(request.id));
    if (!reply.hasHeader("X-Content-Type-Options")) reply.header("X-Content-Type-Options", "nosniff");
    if (!reply.hasHeader("X-Frame-Options")) reply.header("X-Frame-Options", "DENY");
    if (!reply.hasHeader("Referrer-Policy")) reply.header("Referrer-Policy", "no-referrer");
    if (!reply.hasHeader("Content-Security-Policy")) reply.header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    if (!reply.hasHeader("Permissions-Policy")) reply.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (env.nodeEnv === "production" && !reply.hasHeader("Strict-Transport-Security")) {
      reply.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    return payload;
  });

  const repo = await createRepo();
  const hub = new EventHub();
  hub.startHeartbeat(15_000);
  const gateway = new LLMGateway();
  const engine = new Engine({ repo, hub, gateway });
  engine.start();

  const guards = makeGuards(repo);
  const limiter = new RateLimiter();
  const rate = makeRateLimitHooks(limiter);
  const runner = new PipelineRunner({ repo, hub, gateway });

  registerErrorHandling(app);
  app.addHook("onRequest", async (request, reply) => {
    if (request.url.startsWith("/v1/health")) return;
    rate.generalByRequest(request, reply);
  });
  registerIdempotency(app, repo);

  const deps = { repo, guards, limiter, rate, hub, engine, runner, gateway, billing };

  registerAuthRoutes(app, deps);
  registerOAuthRoutes(app, deps);
  registerOrgRoutes(app, deps);
  registerProjectRoutes(app, deps);
  registerSourceRoutes(app, deps);
  registerRunRoutes(app, deps);
  registerDocumentRoutes(app, deps);
  registerExportRoutes(app, deps);
  registerShareRoutes(app, deps);
  registerBillingRoutes(app, deps);
  registerApiKeyRoutes(app, deps);
  registerHealthRoutes(app, { repo, hub, engine, startedAt: Date.now() });

  return { app, repo, engine, hub };
}

async function main(): Promise<void> {
  const { app, repo, engine, hub } = await createApp();

  const shutdown = async (signal: string) => {
    console.log(`[boot] ${signal} received — shutting down`);
    await engine.stop().catch(() => undefined);
    hub.stopHeartbeat();
    await app.close().catch(() => undefined);
    await repo.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  try {
    await app.listen({ port: env.port, host: env.host });
  } catch (err) {
    console.error("[boot] failed to start:", err);
    process.exit(1);
  }

  const health = await repo.health();
  console.log(`[boot] SpecForge API ready — http://localhost:${env.port} (db: ${repo.kind}, ${health.ok ? "healthy" : health.detail})`);
  console.log(`[boot] Web (dev): http://localhost:5173 · Demo login: demo@specforge.dev`);

  try {
    const result = await seed(repo);
    if (result.seeded) console.log("[seed] Seeded demo org 'specforge-demo' with a completed project (demo@specforge.dev).");
  } catch (err) {
    console.warn("[seed] seed skipped:", (err as Error).message);
  }
}

// Only run the server when this file is executed directly, not when imported
// (e.g. by the smoke test, which starts the app itself on port 0).
const isDirectExecution = pathToFileURL(process.argv[1] ?? "").href === import.meta.url;
if (isDirectExecution) {
  void main();
}

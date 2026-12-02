/**
 * Stripe webhook tests (A4): production boot guard + valid / invalid /
 * duplicate webhook handling with real HMAC-SHA256 signature verification.
 *
 * Runs against the in-memory DB (USE_MEMORY_DB default); the webhook route
 * reads STRIPE_WEBHOOK_SECRET at request time, so the test sets it explicitly.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createApp } from "../src/index.ts";
import { assertStripeWebhookConfig } from "../src/routes/billing.ts";

const SECRET = "whsec_test_secret_0123456789";
// Unique per test process so re-runs against a persistent database stay green.
const RUN = Math.random().toString(36).slice(2, 10);

let app: Awaited<ReturnType<typeof createApp>>["app"];
let repo: Awaited<ReturnType<typeof createApp>>["repo"];
let engine: Awaited<ReturnType<typeof createApp>>["engine"];
let token = "";
let orgId = "";

function sign(rawBody: string, timestamp: number): string {
  const mac = createHmac("sha256", SECRET).update(`${timestamp}.${rawBody}`).digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

function webhookEvent(id: string) {
  return {
    id,
    type: "checkout.session.completed",
    created: Math.floor(Date.now() / 1000),
    data: { object: { client_reference_id: orgId, kind: "pack", credits: 30 } },
  };
}

async function postWebhook(rawBody: string, signature?: string) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signature) headers["stripe-signature"] = signature;
  return app.inject({ method: "POST", url: "/v1/webhooks/stripe", headers, payload: rawBody });
}

async function balance(): Promise<number> {
  const res = await app.inject({ method: "GET", url: "/v1/billing/credits", headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, res.body);
  return Number(res.json().balance);
}

before(async () => {
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  ({ app, repo, engine } = await createApp());
  const login = await app.inject({
    method: "POST",
    url: "/v1/auth/dev-login",
    headers: { "content-type": "application/json" },
    payload: JSON.stringify({ email: "stripe-test@specforge.dev", display_name: "Stripe Test" }),
  });
  assert.equal(login.statusCode, 200, login.body);
  token = login.json().access_token;
  orgId = login.json().org.id;
});

after(async () => {
  delete process.env.STRIPE_WEBHOOK_SECRET;
  try { await app.close(); } catch { /* best effort */ }
  try { await repo.close(); } catch { /* best effort */ }
  try { await engine.stop(); } catch { /* best effort */ }
});

describe("production boot guard", () => {
  it("refuses production without STRIPE_WEBHOOK_SECRET", () => {
    assert.throws(() => assertStripeWebhookConfig("production", ""), /STRIPE_WEBHOOK_SECRET/);
    assert.throws(() => assertStripeWebhookConfig("production", "   "), /STRIPE_WEBHOOK_SECRET/);
    assert.throws(() => assertStripeWebhookConfig("production", undefined), /STRIPE_WEBHOOK_SECRET/);
  });

  it("allows production with a secret, and any mode without one when not production", () => {
    assert.doesNotThrow(() => assertStripeWebhookConfig("production", "whsec_abc"));
    assert.doesNotThrow(() => assertStripeWebhookConfig("development", ""));
    assert.doesNotThrow(() => assertStripeWebhookConfig("test", ""));
  });
});

describe("stripe webhook signature verification", () => {
  it("accepts a validly signed webhook and grants credits once", async () => {
    const before = await balance();
    const event = webhookEvent(`evt_valid_${RUN}`);
    // Stripe signs the exact bytes, including whitespace—not a reserialized object.
    const raw = JSON.stringify(event, null, 2);
    const res = await postWebhook(raw, sign(raw, 1_800_000_000));
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { received: true });
    const after = await balance();
    assert.equal(after - before, 30, "pack purchase grants 30 credits");
  });

  it("rejects an invalid signature and changes nothing", async () => {
    const before = await balance();
    const event = webhookEvent(`evt_invalid_${RUN}`);
    const raw = JSON.stringify(event);
    const bad = `t=1800000000,v1=${"0".repeat(64)}`;
    const res = await postWebhook(raw, bad);
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(res.json().received, false);
    assert.equal(await balance(), before, "no credits granted for a forged event");
  });

  it("rejects a missing signature header when the secret is configured", async () => {
    const raw = JSON.stringify(webhookEvent(`evt_nosig_${RUN}`));
    const res = await postWebhook(raw);
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(res.json().received, false);
  });

  it("rejects a signature over a tampered payload", async () => {
    const event = webhookEvent(`evt_tamper_${RUN}`);
    const raw = JSON.stringify(event);
    const sig = sign(raw, 1_800_000_001);
    const tampered = JSON.stringify({ ...event, data: { object: { client_reference_id: orgId, kind: "pack", credits: 999999 } } });
    const res = await postWebhook(tampered, sig);
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(res.json().received, false);
  });

  it("returns duplicate:true for a replayed event id and grants nothing again", async () => {
    const before = await balance();
    const event = webhookEvent(`evt_dup_${RUN}`);
    const raw = JSON.stringify(event);
    const sig = sign(raw, 1_800_000_002);
    const first = await postWebhook(raw, sig);
    assert.equal(first.statusCode, 200);
    assert.deepEqual(first.json(), { received: true });
    const grantedOnce = (await balance()) - before;

    const replay = await postWebhook(raw, sign(raw, 1_800_000_003));
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json(), { received: true, duplicate: true });
    assert.equal(await balance(), before + grantedOnce, "replay must not grant credits again");
  });

  it("deduplicates at the repository level by (provider, provider_event_id)", async () => {
    const row = {
      id: "11111111-1111-7111-8111-111111111111",
      provider: "stripe" as const,
      provider_event_id: `evt_repo_dup_${RUN}`,
      event_type: "ping",
      payload: {},
      status: "received" as const,
      attempts: 0,
      error: null,
      received_at: new Date().toISOString(),
      processed_at: null,
    };
    assert.equal(await repo.insertWebhookEvent(row), true);
    assert.equal(await repo.insertWebhookEvent({ ...row, id: "22222222-2222-7222-8222-222222222222" }), false);
  });
});

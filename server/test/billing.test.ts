/**
 * Provider-neutral billing tests (R3-replacement).
 *
 * Runs against the in-memory DB (USE_MEMORY_DB default) with the generic signed 'test'
 * adapter, so CI never depends on a real payment provider. Covers: boot guard, valid /
 * invalid / missing / tampered / expired signatures, duplicate replay, out-of-order
 * delivery, amount-mismatch, refund policy, dispute freeze, admin grant, and
 * redirect-alone-grants-nothing.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createApp } from "../src/index.ts";
import { assertBillingConfig } from "../src/services/payments.ts";
import { requireRole } from "../src/routes/helpers.ts";
import type { AuthContext } from "../src/types.ts";

const SECRET = "whsec_test_secret_0123456789";
const PROVIDER = "test";
const RUN = Math.random().toString(36).slice(2, 10);

let app: Awaited<ReturnType<typeof createApp>>["app"];
let repo: Awaited<ReturnType<typeof createApp>>["repo"];
let engine: Awaited<ReturnType<typeof createApp>>["engine"];
let token = "";
let orgId = "";
let projectId = "";

function sign(rawBody: string, timestamp: number): string {
  const mac = createHmac("sha256", SECRET).update(`${timestamp}.${rawBody}`).digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

const nowSec = () => Math.floor(Date.now() / 1000);

function envelope(id: string, type: string, created: number, object: Record<string, unknown>) {
  return { id, type, created, data: { object } };
}

function checkoutCompleted(id: string, created: number, overrides: Record<string, unknown> = {}) {
  return envelope(id, "checkout.completed", created, {
    client_reference_id: orgId,
    kind: "pack",
    credits: 30,
    amount_total_cents: 1000,
    currency: "usd",
    ...overrides,
  });
}

// Each unauthenticated call gets its own X-Forwarded-For so the per-IP general limiter
// (burst 20) is never the reason a test fails — the limiter keys on x-forwarded-for ?? ip.
let anonSeq = 0;
function anonHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { "x-forwarded-for": `10.9.${Math.floor(anonSeq / 250)}.${(anonSeq++ % 250) + 1}`, ...extra };
}

async function postWebhook(rawBody: string, signature?: string) {
  const headers: Record<string, string> = anonHeaders({ "content-type": "application/json" });
  if (signature) headers["x-payment-signature"] = signature;
  return app.inject({ method: "POST", url: `/v1/webhooks/${PROVIDER}`, headers, payload: rawBody });
}

async function signedEvent(event: unknown) {
  const raw = JSON.stringify(event, null, 2); // signature covers exact bytes, whitespace included
  return postWebhook(raw, sign(raw, nowSec()));
}

// Balance/ledger are read through the repo directly so the test stays well under the
// free-plan general rate limit (burst 20/min); the HTTP endpoint itself is asserted once below.
async function balance(): Promise<number> {
  return Number((await repo.getCreditAccount(orgId)).balance);
}

async function ledger() {
  return (await repo.listLedger(orgId, 200)) as unknown as { entry_type: string; ledger_key: string; amount: number }[];
}

before(async () => {
  process.env.BILLING_ENABLED = "true";
  process.env.PAYMENT_PROVIDER = PROVIDER;
  process.env.PAYMENT_WEBHOOK_SECRET = SECRET;
  ({ app, repo, engine } = await createApp());
  const login = await app.inject({
    method: "POST",
    url: "/v1/auth/dev-login",
    headers: { "content-type": "application/json" },
    payload: JSON.stringify({ email: "billing-test@specforge.dev", display_name: "Billing Test" }),
  });
  assert.equal(login.statusCode, 200, login.body);
  token = login.json().access_token;
  orgId = login.json().org.id;
  // The HTTP endpoint reports billing_enabled and the ledger shape.
  const credits = await app.inject({ method: "GET", url: "/v1/billing/credits", headers: { authorization: `Bearer ${token}` } });
  assert.equal(credits.statusCode, 200, credits.body);
  assert.equal(credits.json().billing_enabled, true);
  assert.ok(Array.isArray(credits.json().ledger));
  assert.equal(Number(credits.json().balance), 3, "3 free credits on signup");
});

after(async () => {
  delete process.env.BILLING_ENABLED;
  delete process.env.PAYMENT_PROVIDER;
  delete process.env.PAYMENT_WEBHOOK_SECRET;
  delete process.env.MAX_USERS;
  try { await app.close(); } catch { /* best effort */ }
  try { await repo.close(); } catch { /* best effort */ }
  try { await engine.stop(); } catch { /* best effort */ }
});

describe("billing boot guard (BILLING_ENABLED)", () => {
  it("refuses BILLING_ENABLED=true without PAYMENT_PROVIDER", () => {
    assert.throws(() => assertBillingConfig("development", { enabled: true, providerName: "", webhookSecret: "x" }), /PAYMENT_PROVIDER/);
  });
  it("refuses BILLING_ENABLED=true without the provider webhook secret", () => {
    assert.throws(() => assertBillingConfig("development", { enabled: true, providerName: PROVIDER, webhookSecret: "  " }), /PAYMENT_WEBHOOK_SECRET/);
  });
  it("refuses unknown providers (payments deferred)", () => {
    assert.throws(() => assertBillingConfig("development", { enabled: true, providerName: "acme-pay", webhookSecret: "x" }), /not implemented/);
  });
  it("refuses mock/test adapters in production", () => {
    assert.throws(() => assertBillingConfig("production", { enabled: true, providerName: PROVIDER, webhookSecret: "x" }), /disabled when NODE_ENV=production/);
    assert.throws(() => assertBillingConfig("production", { enabled: true, providerName: "mock", webhookSecret: "x" }), /disabled when NODE_ENV=production/);
  });
  it("requires no payment secrets when BILLING_ENABLED=false (default)", () => {
    assert.doesNotThrow(() => assertBillingConfig("production", { enabled: false, providerName: "", webhookSecret: "" }));
    assert.doesNotThrow(() => assertBillingConfig("development", { enabled: false, providerName: "", webhookSecret: "" }));
  });
  it("allows dev with the test provider and a secret", () => {
    assert.doesNotThrow(() => assertBillingConfig("development", { enabled: true, providerName: PROVIDER, webhookSecret: SECRET }));
  });
});

describe("payment webhook signature verification", () => {
  it("accepts a validly signed webhook and grants credits once (price-table match)", async () => {
    const beforeBal = await balance();
    const res = await signedEvent(checkoutCompleted(`evt_valid_${RUN}`, nowSec()));
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().status, "processed");
    assert.equal((await balance()) - beforeBal, 30, "pack purchase grants 30 credits");
  });

  it("rejects an invalid signature and changes nothing", async () => {
    const beforeBal = await balance();
    const raw = JSON.stringify(checkoutCompleted(`evt_invalid_${RUN}`, nowSec()));
    const res = await postWebhook(raw, `t=${nowSec()},v1=${"0".repeat(64)}`);
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(res.json().received, false);
    assert.equal(await balance(), beforeBal);
  });

  it("rejects a missing signature header", async () => {
    const raw = JSON.stringify(checkoutCompleted(`evt_nosig_${RUN}`, nowSec()));
    const res = await postWebhook(raw);
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(res.json().received, false);
  });

  it("rejects a signature over a tampered payload", async () => {
    const event = checkoutCompleted(`evt_tamper_${RUN}`, nowSec());
    const raw = JSON.stringify(event);
    const sig = sign(raw, nowSec());
    const tampered = JSON.stringify({ ...event, data: { object: { ...event.data.object, amount_total_cents: 1, credits: 999999 } } });
    const res = await postWebhook(tampered, sig);
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(res.json().received, false);
  });

  it("rejects an expired timestamp", async () => {
    const raw = JSON.stringify(checkoutCompleted(`evt_expired_${RUN}`, nowSec()));
    const res = await postWebhook(raw, sign(raw, nowSec() - 400));
    assert.equal(res.statusCode, 400, res.body);
    assert.match(res.json().error, /tolerance/);
  });

  it("returns duplicate:true for a replayed event id and grants nothing again", async () => {
    const beforeBal = await balance();
    const event = checkoutCompleted(`evt_dup_${RUN}`, nowSec());
    const raw = JSON.stringify(event);
    const first = await postWebhook(raw, sign(raw, nowSec()));
    assert.equal(first.statusCode, 200);
    const grantedOnce = (await balance()) - beforeBal;
    assert.equal(grantedOnce, 30);

    const replay = await postWebhook(raw, sign(raw, nowSec()));
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json(), { received: true, duplicate: true });
    assert.equal(await balance(), beforeBal + grantedOnce, "replay must not grant credits again");
  });

  it("ignores an event whose amount/currency does not match our price table", async () => {
    const beforeBal = await balance();
    const res = await signedEvent(checkoutCompleted(`evt_mismatch_${RUN}`, nowSec(), { amount_total_cents: 999999 }));
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().status, "ignored");
    assert.equal(res.json().ignored, "amount_mismatch");
    assert.equal(await balance(), beforeBal, "no credits for a mismatched amount");
  });

  it("deduplicates at the repository level by (provider, provider_event_id)", async () => {
    const row = {
      id: "11111111-1111-7111-8111-111111111111",
      provider: PROVIDER,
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

describe("out-of-order delivery", () => {
  it("ignores subscription events older than the last applied event", async () => {
    const base = nowSec();
    // Newer event first: upgrade to pro.
    const up = await signedEvent(envelope(`evt_sub_new_${RUN}`, "subscription.updated", base, {
      client_reference_id: orgId, customer: `cus_${RUN}`, subscription: `sub_${RUN}`, plan: "pro", status: "active",
    }));
    assert.equal(up.statusCode, 200, up.body);
    assert.equal(up.json().status, "processed");
    assert.equal((await repo.findOrgById(orgId))?.plan, "pro");

    // Older event arriving later: must be ignored, state unchanged.
    const stale = await signedEvent(envelope(`evt_sub_old_${RUN}`, "subscription.deleted", base - 100, {
      client_reference_id: orgId, customer: `cus_${RUN}`, subscription: `sub_${RUN}`, status: "canceled",
    }));
    assert.equal(stale.statusCode, 200, stale.body);
    assert.equal(stale.json().status, "ignored");
    assert.equal(stale.json().ignored, "out_of_order");
    assert.equal((await repo.getSubscription(orgId))?.status, "active");
    assert.equal((await repo.findOrgById(orgId))?.plan, "pro", "stale delete must not cancel the plan");

    // Then the newer delete applies.
    const del = await signedEvent(envelope(`evt_sub_del_${RUN}`, "subscription.deleted", base + 100, {
      client_reference_id: orgId, customer: `cus_${RUN}`, subscription: `sub_${RUN}`, status: "canceled",
    }));
    assert.equal(del.json().status, "processed");
    assert.equal((await repo.getSubscription(orgId))?.status, "canceled");
    assert.equal((await repo.findOrgById(orgId))?.plan, "free");
  });
});

describe("refund policy (debit unspent purchased credits, never below reserved)", () => {
  it("debits only what is unspent and unreserved, exactly once per event", async () => {
    // Current state: 3 free + 30 pack - 30 dup... recompute from actual balance.
    const beforeBal = await balance();
    const before = await repo.getCreditAccount(orgId);
    await repo.reserveCredits(orgId, 20); // simulate an in-flight run holding 20
    const debited = await signedEvent(envelope(`evt_refund_${RUN}`, "charge.refunded", nowSec(), {
      client_reference_id: orgId, credits: 30, amount_refunded_cents: 1000, currency: "usd",
    }));
    assert.equal(debited.json().status, "processed");
    const after = await repo.getCreditAccount(orgId);
    // available was (beforeBal - 20); debit = min(30, beforeBal - 20); balance never below reserved (20)
    const expectedDebit = Math.min(30, beforeBal - 20);
    assert.equal(Number(after.balance), beforeBal - expectedDebit);
    assert.ok(Number(after.balance) >= Number(after.reserved), "balance must never drop below reserved");
    const entries = (await ledger()).filter((l) => l.ledger_key === `refund:${PROVIDER}:evt_refund_${RUN}`);
    assert.equal(entries.length, 1, "audited refund ledger entry");
    assert.equal(entries[0].entry_type, "refund");

    // Replay: nothing more debited.
    const replay = await signedEvent(envelope(`evt_refund_${RUN}`, "charge.refunded", nowSec(), {
      client_reference_id: orgId, credits: 30, amount_refunded_cents: 1000, currency: "usd",
    }));
    assert.equal(replay.json().duplicate, true);
    assert.equal(Number((await repo.getCreditAccount(orgId)).balance), Number(after.balance));
    await repo.releaseCredits(orgId, null, 20, `smoke-release:${RUN}`);
  });
});

describe("dispute policy (freeze new runs, flag org)", () => {
  it("freezes run creation for the org after dispute.created", async () => {
    const proj = await app.inject({
      method: "POST",
      url: "/v1/projects",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: JSON.stringify({ name: "Dispute Project", idea_text: "an idea long enough to pass validation" }),
    });
    assert.equal(proj.statusCode, 201, proj.body);
    projectId = proj.json().id;

    const res = await signedEvent(envelope(`evt_dispute_${RUN}`, "dispute.created", nowSec(), { client_reference_id: orgId }));
    assert.equal(res.json().status, "processed");
    assert.equal((await repo.findOrgById(orgId))?.runs_frozen, true, "org is flagged");

    const run = await app.inject({
      method: "POST",
      url: `/v1/projects/${projectId}/runs`,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: JSON.stringify({ mode: "idea", idea: "an idea long enough to pass validation", documents: ["PRD"] }),
    });
    assert.equal(run.statusCode, 409, run.body);
    assert.equal(run.json().error.code, "RUNS_FROZEN");
  });
});

describe("checkout redirect alone grants nothing", () => {
  it("checkout creates a session (202, granted:false); the success redirect grants nothing; only the webhook grants", async () => {
    const beforeBal = await balance();
    const checkout = await app.inject({
      method: "POST",
      url: "/v1/billing/checkout",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: JSON.stringify({ kind: "pack", credits: 30 }),
    });
    assert.equal(checkout.statusCode, 202, checkout.body);
    const session = checkout.json();
    assert.equal(session.granted, false);
    assert.ok(session.url.includes("session_id="));
    assert.equal(await balance(), beforeBal, "creating a checkout session must not grant credits");

    const success = await app.inject({
      method: "GET",
      url: `/v1/billing/checkout/success?session_id=${session.session_id}`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(success.statusCode, 200, success.body);
    assert.equal(success.json().granted, false);
    assert.equal(await balance(), beforeBal, "the success redirect must not grant credits");

    // Only the verified webhook grants:
    const hook = await signedEvent(checkoutCompleted(`evt_after_redirect_${RUN}`, nowSec()));
    assert.equal(hook.json().status, "processed");
    assert.equal((await balance()) - beforeBal, 30, "verified webhook grants the pack");
  });
});

describe("admin-only manual credit grant (audited, exactly-once)", () => {
  it("grants with an 'adjust' ledger entry; duplicate idempotency_key grants nothing", async () => {
    const beforeBal = await balance();
    const grant = await app.inject({
      method: "POST",
      url: "/v1/billing/grant",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: JSON.stringify({ amount: 5, reason: "beta user goodwill", idempotency_key: `beta-grant-${RUN}` }),
    });
    assert.equal(grant.statusCode, 200, grant.body);
    assert.equal(grant.json().granted, true);
    assert.equal((await balance()) - beforeBal, 5);
    const entries = (await ledger()).filter((l) => l.ledger_key === `adjust:beta-grant-${RUN}`);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].entry_type, "adjust");

    const replay = await app.inject({
      method: "POST",
      url: "/v1/billing/grant",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: JSON.stringify({ amount: 5, reason: "beta user goodwill", idempotency_key: `beta-grant-${RUN}` }),
    });
    assert.equal(replay.json().granted, false, "same idempotency_key must not grant twice");
    assert.equal(await balance(), beforeBal + 5);
  });

  it("requires authentication and the admin role", async () => {
    const anon = await app.inject({
      method: "POST",
      url: "/v1/billing/grant",
      headers: anonHeaders({ "content-type": "application/json" }),
      payload: JSON.stringify({ amount: 5, reason: "nope" }),
    });
    assert.equal(anon.statusCode, 401, anon.body);
    assert.throws(
      () => requireRole({ role: "editor" } as AuthContext, "admin"),
      (err: unknown) => (err as { code?: string }).code === "ROLE_REQUIRED",
    );
  });
});

describe("MAX_USERS sign-up cap", () => {
  it("stops new sign-ups at the cap but lets existing users log in", async () => {
    process.env.MAX_USERS = "1"; // exactly one user exists in this app's DB
    try {
      const closed = await app.inject({
        method: "POST",
        url: "/v1/auth/dev-login",
        headers: anonHeaders({ "content-type": "application/json" }),
        payload: JSON.stringify({ email: `closed-${RUN}@specforge.dev` }),
      });
      assert.equal(closed.statusCode, 403, closed.body);
      assert.equal(closed.json().error.code, "SIGNUPS_CLOSED");

      const existing = await app.inject({
        method: "POST",
        url: "/v1/auth/dev-login",
        headers: anonHeaders({ "content-type": "application/json" }),
        payload: JSON.stringify({ email: "billing-test@specforge.dev" }),
      });
      assert.equal(existing.statusCode, 200, existing.body);
    } finally {
      delete process.env.MAX_USERS;
    }
  });

  it("MAX_USERS=0 closes sign-ups (emergency switch) but lets existing users log in", async () => {
    process.env.MAX_USERS = "0";
    try {
      const closed = await app.inject({
        method: "POST",
        url: "/v1/auth/dev-login",
        headers: anonHeaders({ "content-type": "application/json" }),
        payload: JSON.stringify({ email: `emergency-${RUN}@specforge.dev` }),
      });
      assert.equal(closed.statusCode, 403, closed.body);
      assert.equal(closed.json().error.code, "SIGNUPS_CLOSED");

      const existing = await app.inject({
        method: "POST",
        url: "/v1/auth/dev-login",
        headers: anonHeaders({ "content-type": "application/json" }),
        payload: JSON.stringify({ email: "billing-test@specforge.dev" }),
      });
      assert.equal(existing.statusCode, 200, existing.body);
    } finally {
      delete process.env.MAX_USERS;
    }
  });

  it("an unset or empty MAX_USERS means unlimited sign-ups", async () => {
    for (const value of [undefined, ""]) {
      if (value === undefined) delete process.env.MAX_USERS;
      else process.env.MAX_USERS = value;
      const open = await app.inject({
        method: "POST",
        url: "/v1/auth/dev-login",
        headers: anonHeaders({ "content-type": "application/json" }),
        payload: JSON.stringify({ email: `open-${RUN}-${value === undefined ? "unset" : "empty"}@specforge.dev` }),
      });
      assert.equal(open.statusCode, 200, `MAX_USERS=${JSON.stringify(value)}: ${open.body}`);
    }
    delete process.env.MAX_USERS;
  });
});

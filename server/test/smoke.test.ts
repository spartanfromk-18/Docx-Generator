/**
 * API smoke tests — self-contained: starts the SpecForge server itself
 * (memory DB + mock LLM) on a random free port before the tests and stops it
 * after. Verifies the TRD §2.4 contract end to end.
 *
 * Run:  npm run test --workspace server   (no server needs to be running)
 */
import { describe, it, before, after } from "node:test";
import assertStrict from "node:assert/strict";
import { createApp } from "../src/index.ts";

let token = "";
let orgId = "";
let projectId = "";

let app: Awaited<ReturnType<typeof createApp>>["app"];
let repo: Awaited<ReturnType<typeof createApp>>["repo"];
let engine: Awaited<ReturnType<typeof createApp>>["engine"];
let BASE = "";

const LONG_IDEA =
  "A personal finance dashboard that auto-categorizes transactions, sets monthly budgets, and alerts when spending exceeds 90% of budget, with CSV export and multi-account support. Users link bank accounts, transactions are categorized by a rules engine, and weekly digest emails summarize spending by category.";

async function req(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers ?? {});
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return fetch(`${BASE}${path}`, { ...init, headers });
}

async function json(path: string, init: RequestInit = {}): Promise<any> {
  const res = await req(path, init);
  const text = await res.text();
  assertStrict.ok(res.ok, `${init.method ?? "GET"} ${path} → ${res.status}: ${text}`);
  return JSON.parse(text);
}

function serverPort(): number {
  const addr = app.server.address();
  if (addr === null || typeof addr === "string") {
    // Unix socket path or no listener — neither is expected here.
    throw new Error(`Unexpected socket address: ${String(addr)}`);
  }
  return addr.port;
}

before(async () => {
  ({ app, repo, engine } = await createApp());
  await app.listen({ port: 0, host: "127.0.0.1" });
  BASE = `http://127.0.0.1:${serverPort()}/v1`;

  // Seed demo data so /v1/health/deep reports seed.ok === true.
  const { seed } = await import("../src/seed.js");
  await seed(repo);
});

after(async () => {
  try {
    await app.close();
  } catch {
    /* best effort */
  }
  try {
    await repo.close();
  } catch {
    /* best effort */
  }
  try {
    await engine.stop();
  } catch {
    /* best effort */
  }
});

describe("SpecForge API smoke", () => {
  it("dev-login issues a JWT and grants 3 credits", async () => {
    const body = await json("/auth/dev-login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "smoke@specforge.dev", display_name: "Smoke Tester" }),
    });
    token = body.access_token;
    orgId = body.org.id;
    assertStrict.ok(token.startsWith("eyJ"), "JWT issued");
    assertStrict.equal(body.org.plan, "free");
    assertStrict.ok(orgId);
  });

  it("repeated dev-login never duplicates the free grant", async () => {
    const before = await json("/me");
    const login = await json("/auth/dev-login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "smoke@specforge.dev", display_name: "Smoke Tester" }),
    });
    token = login.access_token;
    const after = await json("/me");
    assertStrict.equal(after.credits.balance, before.credits.balance);
    const user = await repo.findUserByEmail("smoke@specforge.dev");
    assertStrict.ok(user?.free_credits_granted_at, "one-time grant marker is recorded");
  });

  it("GET /v1/me returns credits", async () => {
    const me = await json("/me");
    assertStrict.equal(me.email, "smoke@specforge.dev");
    assertStrict.ok(me.credits.balance >= 0);
    assertStrict.equal(me.org.plan, "free");
  });

  it("creates a project and lists projects", async () => {
    const p = await json("/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Smoke Project", idea_text: LONG_IDEA }),
    });
    projectId = p.id;
    assertStrict.equal(p.name, "Smoke Project");
    assertStrict.equal(p.org_id, orgId);

    const list = await json("/projects");
    assertStrict.ok(list.items.some((x: any) => x.id === projectId));
  });

  it("top up credits (direct ledger grant — billing is off by default) then create an Idea Mode run", async () => {
    // Billing is disabled by default (BILLING_ENABLED=false); the checkout route must refuse,
    // and credits for the smoke run come from a ledger grant, not from any redirect/webhook.
    const checkout = await req("/billing/checkout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "pack", credits: 30 }),
    });
    assertStrict.equal(checkout.status, 403, "checkout must be disabled while BILLING_ENABLED=false");
    const granted = await repo.grantCredits(orgId, 30, `smoke:topup:${Date.now()}`, { reason: "smoke_topup" });
    assertStrict.equal(granted, true);

    const run = await json(`/projects/${projectId}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "idea", idea: LONG_IDEA, documents: ["PRD", "TRD", "UIUX", "SCHEMA"] }),
    });
    assertStrict.ok(run.id);
    assertStrict.equal(run.mode, "idea");
    assertStrict.equal(run.status, "queued");
    assertStrict.equal(run.credit_cost, 4);

    // poll until terminal
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const st: any = await json(`/runs/${run.id}`);
      const last = st.stages?.[st.stages.length - 1] ?? {};
      if (st.run.status !== "queued" && st.run.status !== "running") {
        assertStrict.ok(
          st.run.status === "reviewed" || st.run.status === "reviewed_with_warnings",
          `run ended ${st.run.status}`,
        );
        assertStrict.ok(
          st.stages.every((s: any) => s.status === "succeeded"),
          "every stage should succeed",
        );
        assertStrict.equal(st.documents.length, 4, "four documents produced");
        return;
      }
    }
    assertStrict.fail("run did not reach terminal state within 80s");
  });

  it("GET /v1/health/deep is ok", async () => {
    const h = await json("/health/deep");
    assertStrict.equal(h.status, "ok");
    assertStrict.equal(h.checks.database.ok, true);
    assertStrict.equal(h.checks.engine.ok, true);
    assertStrict.equal(h.checks.seed.ok, true);
  });
});

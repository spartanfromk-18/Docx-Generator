/**
 * Cost controls (R6): the operator kill-switch and the per-org daily spend cap.
 * Both are read at request time, so tests toggle them via process.env.
 */
import { after, before, describe, it } from "node:test";
import assertStrict from "node:assert/strict";
import { createApp } from "../src/index.ts";

const IDEA =
  "A personal finance dashboard that auto-categorizes transactions, sets monthly budgets, and alerts when spending exceeds 90% of budget, with CSV export and multi-account support. Users link bank accounts, transactions are categorized by a rules engine, and weekly digest emails summarize spending by category.";

let app: Awaited<ReturnType<typeof createApp>>["app"];
let repo: Awaited<ReturnType<typeof createApp>>["repo"];
let token = "";
let orgId = "";
let projectId = "";

let prevKillSwitch: string | undefined;
let prevCap: string | undefined;

before(async () => {
  prevKillSwitch = process.env.SPECFORGE_KILL_SWITCH;
  prevCap = process.env.MAX_DAILY_CREDITS_PER_ORG;
  delete process.env.SPECFORGE_KILL_SWITCH;
  delete process.env.MAX_DAILY_CREDITS_PER_ORG;

  ({ app, repo } = await createApp());
  const login = await app.inject({
    method: "POST", url: "/v1/auth/dev-login",
    payload: { email: "cost-caps@specforge.dev", display_name: "Cost Caps" },
    headers: { "content-type": "application/json", "x-request-id": "cost-caps-test" },
  });
  assertStrict.equal(login.statusCode, 200, login.body);
  token = login.json().access_token;
  orgId = login.json().org.id;

  const project = await app.inject({
    method: "POST", url: "/v1/projects",
    payload: { name: "Cost Caps Project", idea_text: IDEA },
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-request-id": "cost-caps-test" },
  });
  assertStrict.equal(project.statusCode, 201, project.body);
  projectId = project.json().id;
});

after(async () => {
  if (prevKillSwitch === undefined) delete process.env.SPECFORGE_KILL_SWITCH;
  else process.env.SPECFORGE_KILL_SWITCH = prevKillSwitch;
  if (prevCap === undefined) delete process.env.MAX_DAILY_CREDITS_PER_ORG;
  else process.env.MAX_DAILY_CREDITS_PER_ORG = prevCap;
  await app.close();
  await repo.close();
});

async function createRun() {
  return app.inject({
    method: "POST",
    url: `/v1/projects/${projectId}/runs`,
    payload: { mode: "idea", idea: IDEA, documents: ["PRD", "TRD", "UIUX", "SCHEMA"] },
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-request-id": "cost-caps-test" },
  });
}

describe("operator kill-switch and daily spend cap (R6)", () => {
  it("refuses new run creation when the kill-switch is on (cancel/retry still work)", async () => {
    process.env.SPECFORGE_KILL_SWITCH = "1";
    const res = await createRun();
    assertStrict.equal(res.statusCode, 503, res.body);
    assertStrict.match(res.json().error.message, /kill-switch/);
    delete process.env.SPECFORGE_KILL_SWITCH;
  });

  it("refuses new run creation when the org's daily spend cap is exhausted", async () => {
    process.env.MAX_DAILY_CREDITS_PER_ORG = "1"; // run costs 4 -> cap must trip
    const res = await createRun();
    assertStrict.equal(res.statusCode, 429, res.body);
    assertStrict.equal(res.json().error.code, "DAILY_SPEND_CAP");
    assertStrict.equal(res.json().error.details.cap, 1);
    delete process.env.MAX_DAILY_CREDITS_PER_ORG;
  });

  it("creates a run normally when neither control is engaged", async () => {
    // top up credits so the reservation itself succeeds
    const granted = await repo.grantCredits(orgId, 20, `cost-caps:topup:${Date.now()}`, { reason: "cost_caps_test" });
    assertStrict.equal(granted, true);
    const res = await createRun();
    assertStrict.notEqual(res.statusCode, 503);
    assertStrict.notEqual(res.statusCode, 429, res.body);
    assertStrict.ok(res.json().id, res.body);
  });
});

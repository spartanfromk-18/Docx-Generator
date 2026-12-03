import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { env } from "../src/env.ts";
import { PostgresRepo } from "../src/db/postgres.ts";
import { InsufficientCredits } from "../src/db/repo.ts";
import { plannedStageRow } from "../src/routes/runHelpers.ts";
import { nowIso, uuidv7 } from "../src/util.ts";
import type {
  DocumentRow,
  DocumentSectionRow,
  DocumentVersionRow,
  ProjectRow,
  RunRow,
  SourceRow,
} from "../src/types.ts";

const requiresPostgres = process.env.USE_MEMORY_DB !== "false";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const tenantTables = [
  "memberships",
  "api_keys",
  "projects",
  "reference_sources",
  "crawl_pages",
  "design_extractions",
  "generation_runs",
  "run_stages",
  "documents",
  "document_versions",
  "document_sections",
  "exports",
  "share_links",
  "idempotency_keys",
  "credit_accounts",
  "usage_ledger",
  "subscriptions",
  "failed_jobs",
  "outbox_events",
  "audit_logs",
] as const;

describe("PostgreSQL database safety", { skip: requiresPostgres ? "requires USE_MEMORY_DB=false" : false }, () => {
  let admin: Pool;
  let apiPool: Pool;
  let repo: PostgresRepo;
  let orgA = "";
  let orgB = "";
  let orgC = "";
  let userA = "";
  let userB = "";
  let userC = "";
  let projectC = "";
  let projectB = "";
  let sourceB = "";
  let runB = "";
  let documentB = "";
  let versionB = "";
  let sectionB = "";
  let exportB = "";
  let shareB = "";
  let apiKeyB = "";
  let idemKeyB = "";
  let settlement: Parameters<PostgresRepo["completeStageSucceeded"]>[4];

  before(async () => {
    admin = new Pool({ connectionString: env.databaseUrl });
    repo = await PostgresRepo.create();
    const database = new URL(env.databaseUrl);
    apiPool = new Pool({
      user: "app_api",
      password: env.dbRolePasswordApi,
      host: database.hostname,
      port: Number(database.port || 5432),
      database: database.pathname.replace(/^\//, ""),
      max: 2,
    });

    const suffix = uuidv7().replaceAll("-", "").slice(0, 12);
    const now = nowIso();
    userA = uuidv7();
    userB = uuidv7();
    await repo.insertUser({
      id: userA,
      email: `db-a-${suffix}@example.test`,
      email_verified_at: now,
      display_name: "Tenant A",
      idp_subject: `test:a:${suffix}`,
      locale: "en",
      risk_score: 0,
      free_credits_granted_at: null,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    });
    await repo.insertUser({
      id: userB,
      email: `db-b-${suffix}@example.test`,
      email_verified_at: now,
      display_name: "Tenant B",
      idp_subject: `test:b:${suffix}`,
      locale: "en",
      risk_score: 0,
      free_credits_granted_at: null,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    });
    orgA = (await repo.createOrgWithOwner({ id: uuidv7(), name: "Tenant A", slug: `tenant-a-${suffix}`, plan: "free", data_region: "us", is_personal: false }, userA)).id;
    orgB = (await repo.createOrgWithOwner({ id: uuidv7(), name: "Tenant B", slug: `tenant-b-${suffix}`, plan: "free", data_region: "us", is_personal: false }, userB)).id;
    // A second member of org A, to prove org-A context exposes exactly org-A members.
    userC = uuidv7();
    await repo.insertUser({
      id: userC,
      email: `db-c-${suffix}@example.test`,
      email_verified_at: now,
      display_name: "Tenant A second member",
      idp_subject: `test:c:${suffix}`,
      locale: "en",
      risk_score: 0,
      free_credits_granted_at: null,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    });
    await admin.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'editor')", [orgA, userC]);

    // Org C with exactly 10 credits, for the concurrent-reservation test.
    orgC = (await repo.createOrgWithOwner({ id: uuidv7(), name: "Tenant C", slug: `tenant-c-${suffix}`, plan: "free", data_region: "us", is_personal: false }, userC)).id;
    await repo.grantCredits(orgC, 10, `concurrency:${suffix}`, { reason: "credit_pack" });
    projectC = uuidv7();
    await repo.insertProject({
      id: projectC,
      org_id: orgC,
      created_by: userC,
      name: "Tenant C concurrency project",
      description: null,
      idea_text: null,
      language: "en",
      created_at: now,
      updated_at: now,
      deleted_at: null,
    } satisfies ProjectRow);

    const freeResults = await Promise.all([
      repo.grantCredits(orgB, 3, `free:${userB}`, { reason: "signup_grant", user_id: userB }),
      repo.grantCredits(orgB, 3, `free:${userB}`, { reason: "signup_grant", user_id: userB }),
    ]);
    assert.deepEqual(freeResults.filter(Boolean), [true], "concurrent duplicate free grants settle once");
    await repo.markFreeCreditsGranted(userB);
    await repo.grantCredits(orgB, 10, `test-pack:${suffix}`, { reason: "credit_pack" });

    projectB = uuidv7();
    await repo.insertProject({
      id: projectB,
      org_id: orgB,
      created_by: userB,
      name: "Tenant B secret project",
      description: "must not cross the tenant boundary",
      idea_text: "confidential",
      language: "en",
      created_at: now,
      updated_at: now,
      deleted_at: null,
    } satisfies ProjectRow);

    sourceB = uuidv7();
    await repo.insertSource({
      id: sourceB,
      org_id: orgB,
      project_id: projectB,
      url: "https://example.com/",
      host: "example.com",
      status: "preview_ready",
      failure_code: null,
      attested_by: userB,
      attested_at: now,
      max_pages: 1,
      stats: {},
      crawl_started_at: now,
      crawl_finished_at: now,
      confirmed_at: null,
      reuse_until: null,
      created_at: now,
      updated_at: now,
    } satisfies SourceRow);
    await repo.insertCrawlPages([{
      id: uuidv7(),
      org_id: orgB,
      source_id: sourceB,
      url: "https://example.com/",
      url_sha256: sha256("https://example.com/"),
      depth: 0,
      state: "captured",
      skip_reason: null,
      http_status: 200,
      title: "Tenant B page",
      template_cluster: null,
      thumbnail_s3_key: null,
      content_sha256: sha256("tenant b"),
      a11y_summary: {},
      created_at: now,
    }]);
    await repo.upsertDesignExtraction({
      id: uuidv7(),
      org_id: orgB,
      source_id: sourceB,
      tokens: {},
      components: [],
      information_arch: {},
      flows: [],
      tech_hints: {},
      injection_suspected: false,
      schema_version: 1,
      model: "test",
      created_at: now,
      updated_at: now,
    });

    runB = uuidv7();
    const run: RunRow = {
      id: runB,
      org_id: orgB,
      project_id: projectB,
      source_id: null,
      created_by: userB,
      mode: "idea",
      status: "queued",
      input: { idea: "Tenant B confidential idea" },
      language: "en",
      doc_types: ["PRD"],
      glossary: { canonical: {}, entities: [] },
      credit_cost: 1,
      credits_reserved: 1,
      credits_settled: 0,
      max_input_tokens: 1000,
      max_output_tokens: 1000,
      max_repair_attempts: 0,
      tokens_in: 0,
      tokens_out: 0,
      llm_calls: 0,
      injection_suspected: false,
      cancel_requested_at: null,
      error_code: null,
      started_at: null,
      finished_at: null,
      created_at: now,
      updated_at: now,
      consistency: null,
    };
    await repo.createRunWithReservation(run, [plannedStageRow(orgB, runB, "INTAKE_VALIDATE")], 1);

    documentB = uuidv7();
    versionB = uuidv7();
    sectionB = uuidv7();
    const doc: DocumentRow = {
      id: documentB,
      org_id: orgB,
      project_id: projectB,
      run_id: runB,
      template_id: null,
      doc_type: "PRD",
      title: "Tenant B PRD",
      current_version_id: versionB,
      latest_version_no: 1,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };
    const version: DocumentVersionRow = {
      id: versionB,
      org_id: orgB,
      document_id: documentB,
      version_no: 1,
      author_type: "ai",
      author_id: null,
      change_note: null,
      content_md: "## Secret\n\nTenant B only",
      content_sha256: sha256("Tenant B only"),
      sections_count: 1,
      model: "test",
      tokens_in: 1,
      tokens_out: 1,
      created_at: now,
    };
    const section: Omit<DocumentSectionRow, "org_id" | "version_id" | "created_at" | "updated_at"> = {
      id: sectionB,
      ordinal: 0,
      anchor: "secret",
      heading: "Secret",
      body_md: "Tenant B only",
      status: "done",
      error_code: null,
    };
    settlement = {
      ledger: { amount: 1, ledger_key: `settle:${runB}:INTAKE_VALIDATE:1`, entry_type: "settle" },
      documents: [{ doc, version, sections: [section] }],
    };
    const claimed = await repo.claimStage(orgB, runB, "INTAKE_VALIDATE", "db-safety-test", 60);
    assert.equal(claimed?.attempt, 1);
    assert.equal(await repo.completeStageSucceeded(orgB, runB, "INTAKE_VALIDATE", 1, {
      output_ref: {}, tokens_in: 1, tokens_out: 1, credits_settled: 1, provider: "test", model: "test",
    }, settlement), true);

    exportB = uuidv7();
    await repo.insertExport({
      id: exportB,
      org_id: orgB,
      document_id: documentB,
      run_id: null,
      requested_by: userB,
      format: "docx",
      status: "ready",
      s3_key: "tenant-b.docx",
      size_bytes: 123,
      error_code: null,
      expires_at: null,
      created_at: now,
      updated_at: now,
    });
    shareB = uuidv7();
    await repo.insertShareLink({
      id: shareB,
      org_id: orgB,
      document_id: documentB,
      created_by: userB,
      token_hash: sha256(`share:${suffix}`),
      password_hash: null,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      revoked_at: null,
      view_count: 0,
      last_viewed_at: null,
      created_at: now,
      updated_at: now,
    });
    apiKeyB = uuidv7();
    await repo.insertApiKey({
      id: apiKeyB,
      org_id: orgB,
      created_by: userB,
      name: "Tenant B key",
      prefix: `test${suffix}`,
      secret_hash: sha256(`api:${suffix}`),
      scopes: ["projects:read"],
      last_used_at: null,
      expires_at: null,
      revoked_at: null,
      created_at: now,
      updated_at: now,
    });
    idemKeyB = `idem-${suffix}`;
    await repo.insertIdempotencyInProgress({
      id: uuidv7(),
      org_id: orgB,
      idem_key: idemKeyB,
      method: "POST",
      path: "/v1/test",
      request_hash: sha256(`idem:${suffix}`),
      state: "in_progress",
      response_status: null,
      response_body: null,
      created_at: now,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    await repo.upsertSubscription({
      id: uuidv7(),
      org_id: orgB,
      provider_customer_id: `cus_test_${suffix}`,
      provider_subscription_id: `sub_test_${suffix}`,
      plan: "pro",
      status: "active",
      current_period_end: null,
      cancel_at_period_end: false,
      last_event_at: now,
      created_at: now,
      updated_at: now,
    });
  });

  after(async () => {
    await apiPool?.end();
    await repo?.close();
    await admin?.end();
  });

  it("org A cannot read org B through any tenant-scoped repository read", async () => {
    const reads: [string, () => Promise<unknown>][] = [
      ["getProject", () => repo.getProject(orgA, projectB)],
      ["listProjects", () => repo.listProjects(orgA, { limit: 100 })],
      ["projectSummaries", () => repo.projectSummaries(orgA, [projectB])],
      ["getSource", () => repo.getSource(orgA, sourceB)],
      ["listSourcesByProject", () => repo.listSourcesByProject(orgA, projectB)],
      ["listCrawlPages", () => repo.listCrawlPages(orgA, sourceB)],
      ["getDesignExtraction", () => repo.getDesignExtraction(orgA, sourceB)],
      ["getRun", () => repo.getRun(orgA, runB)],
      ["listRunsByProject", () => repo.listRunsByProject(orgA, projectB, 100)],
      ["listStages", () => repo.listStages(orgA, runB)],
      ["countActiveRuns", () => repo.countActiveRuns(orgA)],
      ["getDocument", () => repo.getDocument(orgA, documentB)],
      ["listDocumentsByProject", () => repo.listDocumentsByProject(orgA, projectB)],
      ["getDocumentVersion", () => repo.getDocumentVersion(orgA, documentB, "current")],
      ["listVersions", () => repo.listVersions(orgA, documentB)],
      ["getSectionWithDocument", () => repo.getSectionWithDocument(orgA, sectionB)],
      ["getExport", () => repo.getExport(orgA, exportB)],
      ["listApiKeys", () => repo.listApiKeys(orgA)],
      ["getIdempotency", () => repo.getIdempotency(orgA, idemKeyB)],
      ["getCreditAccount", () => repo.getCreditAccount(orgA)],
      ["listLedger", () => repo.listLedger(orgA, 100)],
      ["getSubscription", () => repo.getSubscription(orgA)],
      ["listMembers", () => repo.listMembers(orgA)],
      ["listOrgsForUser", () => repo.listOrgsForUser(userA)],
      ["exportUserData", () => repo.exportUserData(orgA, userB)],
    ];

    for (const [name, read] of reads) {
      const value = await read();
      const serialized = JSON.stringify(value);
      assert.ok(!serialized.includes(projectB), `${name} leaked org B project id`);
      assert.ok(!serialized.includes(sourceB), `${name} leaked org B source id`);
      assert.ok(!serialized.includes(runB), `${name} leaked org B run id`);
      assert.ok(!serialized.includes(documentB), `${name} leaked org B document id`);
      assert.ok(!serialized.includes(orgB), `${name} leaked org B id`);
      assert.ok(!serialized.includes("Tenant B"), `${name} leaked org B content`);
    }
    assert.equal(Number((await repo.getCreditAccount(orgA)).balance), 0);
    assert.equal(await repo.getSubscription(orgA), null);
  });

  it("RLS returns no org B rows to org A on every tenant table", async () => {
    const client = await apiPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.org_id', $1, true)", [orgA]);
      for (const table of tenantTables) {
        const result = await client.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgB]);
        assert.equal(result.rows[0].n, 0, `${table} exposed org B rows to org A`);
      }
      const organizations = await client.query("SELECT count(*)::int AS n FROM organizations WHERE id = $1", [orgB]);
      assert.equal(organizations.rows[0].n, 0);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });

  it("org A cannot write org B through repository methods or RLS WITH CHECK", async () => {
    assert.equal(await repo.updateProject(orgA, projectB, { name: "cross-tenant write" }), null);
    assert.equal(await repo.softDeleteProject(orgA, projectB), false);
    assert.equal(await repo.updateSource(orgA, sourceB, { status: "failed" }), null);
    assert.equal(await repo.updateRun(orgA, runB, { status: "cancelled" }), null);
    assert.equal(await repo.updateExport(orgA, exportB, { status: "failed" }), null);
    assert.equal(await repo.revokeShareLink(orgA, shareB), false);
    assert.equal(await repo.revokeApiKey(orgA, apiKeyB), false);
    assert.equal(await repo.createNewVersion(orgA, documentB, 1, new Map(), {
      changeNote: "cross-tenant write", authorId: userA, authorType: "user",
    }), "CONFLICT");
    assert.equal(await repo.completeStageSucceeded(orgA, runB, "INTAKE_VALIDATE", 1, {
      output_ref: {}, tokens_in: 0, tokens_out: 0, credits_settled: 0, provider: null, model: null,
    }, { ledger: { amount: 0, ledger_key: "cross-tenant", entry_type: "settle" } }), false);

    const client = await apiPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.org_id', $1, true)", [orgA]);
      await assert.rejects(
        client.query("INSERT INTO projects (id, org_id, name) VALUES ($1, $2, 'cross-tenant')", [uuidv7(), orgB]),
        (error: { code?: string }) => error.code === "42501",
        "RLS WITH CHECK must reject inserting an org B row in an org A transaction",
      );
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    assert.equal((await repo.getProject(orgB, projectB))?.name, "Tenant B secret project");
  });

  it("duplicate settlement key and duplicate free grant change nothing", async () => {
    const beforeAccount = await repo.getCreditAccount(orgB);
    const beforeLedger = await repo.listLedger(orgB, 100);
    const beforeVersions = await repo.listVersions(orgB, documentB);
    const duplicate = await repo.completeStageSucceeded(orgB, runB, "INTAKE_VALIDATE", 1, {
      output_ref: { duplicate: true }, tokens_in: 999, tokens_out: 999, credits_settled: 1, provider: "test", model: "test",
    }, settlement);
    assert.equal(duplicate, false);
    const afterAccount = await repo.getCreditAccount(orgB);
    const afterLedger = await repo.listLedger(orgB, 100);
    assert.equal(Number(afterAccount.balance), Number(beforeAccount.balance));
    assert.equal(Number(afterAccount.reserved), Number(beforeAccount.reserved));
    assert.deepEqual(afterLedger.map((row) => row.id), beforeLedger.map((row) => row.id));
    assert.equal(afterLedger.filter((row) => row.ledger_key === settlement.ledger.ledger_key).length, 1);
    assert.equal((await repo.listVersions(orgB, documentB)).length, beforeVersions.length);
    assert.equal(Number((await repo.getCreditAccount(orgB)).balance), 12, "3 free + 10 pack - 1 settled");
    assert.equal((await repo.findUserById(userB))?.free_credits_granted_at !== null, true);
    assert.equal((await repo.listLedger(orgB, 100)).filter((row) => row.ledger_key === `free:${userB}`).length, 1);
  });

  it("app_api cannot UPDATE or DELETE the append-only usage ledger", async () => {
    const before = await admin.query("SELECT count(*)::int AS n FROM usage_ledger WHERE org_id = $1", [orgB]);
    const client = await apiPool.connect();
    try {
      for (const operation of ["UPDATE", "DELETE"] as const) {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.org_id', $1, true)", [orgB]);
        const sql = operation === "UPDATE"
          ? "UPDATE usage_ledger SET amount = 0 WHERE org_id = $1"
          : "DELETE FROM usage_ledger WHERE org_id = $1";
        await assert.rejects(client.query(sql, [orgB]), (error: { code?: string }) => error.code === "42501");
        await client.query("ROLLBACK");
      }
    } finally {
      client.release();
    }
    const after = await admin.query("SELECT count(*)::int AS n FROM usage_ledger WHERE org_id = $1", [orgB]);
    assert.equal(after.rows[0].n, before.rows[0].n);
  });

  it("missing app.org_id returns zero rows on every tenant table", async () => {
    const client: PoolClient = await apiPool.connect();
    try {
      await client.query("RESET app.org_id");
      for (const table of tenantTables) {
        const result = await client.query(`SELECT count(*)::int AS n FROM ${table}`);
        assert.equal(result.rows[0].n, 0, `${table} returned rows without app.org_id`);
      }
      const organizations = await client.query("SELECT count(*)::int AS n FROM organizations");
      assert.equal(organizations.rows[0].n, 0);
    } finally {
      client.release();
    }
  });

  it("app_api sees zero users without tenant context and only current-org members with one", async () => {
    const client = await apiPool.connect();
    try {
      await client.query("RESET app.org_id");
      const none = await client.query("SELECT count(*)::int AS n FROM users");
      assert.equal(none.rows[0].n, 0, "users must return zero rows without app.org_id");

      await client.query("BEGIN");
      await client.query("SELECT set_config('app.org_id', $1, true)", [orgA]);
      const inA = await client.query("SELECT id FROM users ORDER BY id");
      const idsA = inA.rows.map((r) => r.id);
      assert.ok(idsA.includes(userA), "own row must be visible in own org");
      assert.ok(idsA.includes(userC), "org member must be visible in own org");
      assert.ok(!idsA.includes(userB), "org B member must not be visible in org A context");
      await client.query("ROLLBACK");

      await client.query("BEGIN");
      await client.query("SELECT set_config('app.org_id', $1, true)", [orgB]);
      const inB = await client.query("SELECT id FROM users");
      assert.deepEqual(inB.rows.map((r) => r.id), [userB], "org B context must see only org B members");
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    // Repo-level regression guard: listMembers still resolves users through app_api RLS.
    const members = await repo.listMembers(orgB);
    assert.deepEqual(members.map((m) => m.user.id), [userB]);
  });

  it("app_api cannot UPDATE or DELETE users, not even another org's row", async () => {
    const before = await admin.query("SELECT id, display_name FROM users ORDER BY id");
    const client = await apiPool.connect();
    try {
      // One transaction per statement: a rejected command aborts its transaction (25P02).
      for (const [sql, params, message] of [
        ["UPDATE users SET display_name = $1 WHERE id = $2", ["pwned", userB], "UPDATE users must be denied for app_api"],
        ["DELETE FROM users WHERE id = $1", [userB], "DELETE users must be denied for app_api"],
      ] as const) {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.org_id', $1, true)", [orgA]);
        await assert.rejects(
          client.query(sql, [...params]),
          (error: { code?: string }) => error.code === "42501",
          message,
        );
        await client.query("ROLLBACK");
      }
      await assert.rejects(
        client.query("UPDATE users SET display_name = $1 WHERE id = $2", ["pwned", userA]),
        (error: { code?: string }) => error.code === "42501",
        "UPDATE users must be denied even without tenant context",
      );
    } finally {
      client.release();
    }
    const after = await admin.query("SELECT id, display_name FROM users ORDER BY id");
    assert.deepEqual(after.rows, before.rows, "no user row may change");
  });

  it("app_api has no access at all to webhook_events; app_system ingestion still works", async () => {
    const client = await apiPool.connect();
    try {
      const statements = [
        "SELECT count(*) FROM webhook_events",
        "INSERT INTO webhook_events (provider, provider_event_id, event_type, payload) VALUES ('test', 'evt_safety_x', 'test', '{}')",
        "UPDATE webhook_events SET status = 'processed'",
        "DELETE FROM webhook_events",
      ];
      for (const sql of statements) {
        // One transaction per statement: a rejected command aborts its transaction (25P02).
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.org_id', $1, true)", [orgB]);
        await assert.rejects(client.query(sql), (error: { code?: string }) => error.code === "42501", `app_api must be denied: ${sql}`);
        await client.query("ROLLBACK");
      }
    } finally {
      client.release();
    }
    const row: Parameters<PostgresRepo["insertWebhookEvent"]>[0] = {
      id: uuidv7(),
      provider: "test",
      provider_event_id: `evt_safety_${uuidv7()}`,
      event_type: "test.ping",
      payload: {},
      status: "received",
      attempts: 0,
      error: null,
      received_at: nowIso(),
      processed_at: null,
    };
    assert.equal(await repo.insertWebhookEvent(row), true, "app_system must still insert webhook events");
    assert.equal(await repo.insertWebhookEvent({ ...row, id: uuidv7() }), false, "duplicate provider event id must be rejected");
  });

  it("50 concurrent run reservations never take balance below 0 or reserved above balance", async () => {
    const cost = 1;
    const attempts = 50;
    const now = nowIso();
    const runs: RunRow[] = Array.from({ length: attempts }, () => ({
      id: uuidv7(),
      org_id: orgC,
      project_id: projectC,
      source_id: null,
      created_by: userC,
      mode: "idea",
      status: "queued",
      input: { idea: "concurrency probe" },
      language: "en",
      doc_types: ["PRD"],
      glossary: { canonical: {}, entities: [] },
      credit_cost: cost,
      credits_reserved: 0,
      credits_settled: 0,
      max_input_tokens: 1000,
      max_output_tokens: 1000,
      max_repair_attempts: 0,
      tokens_in: 0,
      tokens_out: 0,
      llm_calls: 0,
      injection_suspected: false,
      cancel_requested_at: null,
      error_code: null,
      started_at: null,
      finished_at: null,
      created_at: now,
      updated_at: now,
      consistency: null,
    }));
    const results = await Promise.allSettled(
      runs.map((run) => repo.createRunWithReservation(run, [plannedStageRow(orgC, run.id, "INTAKE_VALIDATE")], cost)),
    );
    const succeeded = results.filter((r): r is PromiseFulfilledResult<RunRow> => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    assert.equal(succeeded.length, 10, "exactly the 10 available credits can be reserved");
    assert.equal(rejected.length, attempts - 10);
    for (const r of rejected) {
      assert.ok(r.reason instanceof InsufficientCredits, `rejection must be InsufficientCredits, got ${r.reason}`);
    }
    const account = await repo.getCreditAccount(orgC);
    const balance = Number(account.balance);
    const reserved = Number(account.reserved);
    assert.ok(balance >= 0, "balance must never go below 0");
    assert.ok(reserved <= balance, "reserved must never exceed balance");
    assert.equal(balance, 10);
    assert.equal(reserved, 10, "reserved must equal the number of successful reservations");
    const ledger = await repo.listLedger(orgC, 200);
    assert.equal(ledger.filter((row) => row.entry_type === "reserve").length, 10, "exactly one reserve ledger entry per successful reservation");
    for (const run of runs) {
      const stored = await repo.getRun(orgC, run.id);
      if (succeeded.some((s) => s.value.id === run.id)) assert.ok(stored, "successful reservation must persist the run");
      else assert.equal(stored, null, "rejected reservation must not persist a run");
    }
  });
});

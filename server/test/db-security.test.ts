import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { env } from "../src/env.ts";
import { PostgresRepo } from "../src/db/postgres.ts";
// @ts-expect-error -- the migration runner is an intentional plain-ESM operational script.
import { runMigrations } from "../../scripts/migrate.mjs";
// @ts-expect-error -- the db-roles script is an intentional plain-ESM operational script.
import { roleLogin, verifyLogin } from "../../scripts/db-roles.mjs";

// Empty string when unset: the suite is skipped in that case, so before()/after()
// never run and no code path ever connects with an empty URL.
const migrationUrl = process.env.MIGRATION_DATABASE_URL ?? "";
const requiresMigrations = !migrationUrl;
const repositoryMigrations = fileURLToPath(new URL("../../migrations", import.meta.url));
const dbRolesScript = fileURLToPath(new URL("../../scripts/db-roles.mjs", import.meta.url));

// Tables that must NOT have an app_system policy, with the written reason (A5).
const EXEMPT_TABLES: Record<string, string> = {
  projects: "tenant-scoped only; the system path never reads or writes projects (app_api + tenant_isolation RLS)",
  templates: "tenant-scoped only; global/tenant templates are served to app_api via templates_read/templates_write policies",
  idempotency_keys: "tenant-scoped only; per-request idempotency runs inside org transactions as app_api",
  design_extractions: "tenant-scoped only; extraction upserts run inside org transactions as app_api",
  document_versions: "tenant-scoped only; immutable versions are read/written through org transactions",
  document_sections: "tenant-scoped only; sections are read/written through org transactions",
  exports: "tenant-scoped only; export rows are created and read within org transactions",
  schema_migrations: "migration runner bookkeeping; no app-role privileges (revoked in 0001)",
};

function assertDisposableDatabase(databaseUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error("Refusing destructive migration tests with an invalid database URL.");
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, "")).toLowerCase();
  const localHost = ["localhost", "127.0.0.1", "::1"].includes(hostname);
  if (!localHost) throw new Error("Refusing destructive migration tests against a non-local database.");
  if (databaseName !== "specforge_b" && !databaseName.includes("test")) {
    throw new Error("Refusing destructive migration tests against a non-test database.");
  }
}

async function resetPublicSchema(client: pg.Client): Promise<void> {
  await client.query("DROP SCHEMA IF EXISTS public CASCADE");
  await client.query("CREATE SCHEMA public");
  await client.query("GRANT ALL ON SCHEMA public TO postgres");
}

describe("runtime database roles", { skip: requiresMigrations ? "requires MIGRATION_DATABASE_URL" : false }, () => {
  let admin: pg.Client;

  before(async () => {
    assertDisposableDatabase(migrationUrl);
    admin = new pg.Client({ connectionString: migrationUrl });
    await admin.connect();
    await resetPublicSchema(admin);
    await runMigrations({ databaseUrl: migrationUrl, migrationsDir: repositoryMigrations });
  });

  after(async () => {
    if (admin) {
      await resetPublicSchema(admin);
      await runMigrations({ databaseUrl: migrationUrl, migrationsDir: repositoryMigrations });
      await admin.end();
    }
  });

  it("runtime roles are not superuser and have no BYPASSRLS", async () => {
    const r = await admin.query(
      "SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN ('app_api','app_system') ORDER BY rolname",
    );
    assert.equal(r.rowCount, 2);
    for (const row of r.rows) {
      assert.equal(row.rolsuper, false, `${row.rolname} must not be superuser`);
      assert.equal(row.rolbypassrls, false, `${row.rolname} must not have BYPASSRLS`);
    }
    const worker = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = 'app_worker'");
    assert.equal(worker.rowCount, 0, "the unused app_worker role must be gone");
  });

  it("runtime roles cannot CREATE TABLE, CREATE ROLE or CREATE SCHEMA, and have no schema CREATE", async () => {
    for (const [label, pw] of [["app_api", env.dbRolePasswordApi], ["app_system", env.dbRolePasswordSystem]] as const) {
      const url = new URL(env.databaseUrl);
      const client = new pg.Client({
        host: url.hostname, port: Number(url.port || 5432),
        database: decodeURIComponent(url.pathname.replace(/^\//, "")), user: label, password: pw,
      });
      await client.connect();
      try {
        const attrs = await client.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user");
        assert.equal(attrs.rows[0].rolsuper, false);
        assert.equal(attrs.rows[0].rolbypassrls, false);
        const canCreate = await client.query("SELECT has_schema_privilege(current_user, 'public', 'CREATE') AS c");
        assert.equal(canCreate.rows[0].c, false, `${label} must not have CREATE on schema public`);
        await assert.rejects(client.query("CREATE TABLE public.r9c_probe (id integer)"), (e: { code?: string }) => e.code === "42501");
        await assert.rejects(client.query("CREATE ROLE r9c_probe NOLOGIN"), (e: { code?: string }) => e.code === "42501");
        await assert.rejects(client.query("CREATE SCHEMA r9c_probe"), (e: { code?: string }) => e.code === "42501");
        // Cleanup in case a statement unexpectedly succeeded.
        await client.query("DROP TABLE IF EXISTS public.r9c_probe").catch(() => undefined);
        await client.query("DROP ROLE IF EXISTS r9c_probe").catch(() => undefined);
        await client.query("DROP SCHEMA IF EXISTS r9c_probe").catch(() => undefined);
      } finally {
        await client.end();
      }
    }
  });

  it("only app_system can execute maintain_partitions (app_api and anon cannot)", async () => {
    const ok = await admin.query("SELECT public.maintain_partitions()");
    assert.equal(ok.rowCount, 1);

    const url = new URL(env.databaseUrl);
    const api = new pg.Client({
      host: url.hostname, port: Number(url.port || 5432),
      database: decodeURIComponent(url.pathname.replace(/^\//, "")),
      user: "app_api", password: env.dbRolePasswordApi,
    });
    await api.connect();
    try {
      await assert.rejects(api.query("SELECT public.maintain_partitions()"), (e: { code?: string }) => e.code === "42501");
    } finally {
      await api.end();
    }

    await admin.query("SET ROLE anon");
    try {
      await assert.rejects(admin.query("SELECT public.maintain_partitions()"), (e: { code?: string }) => e.code === "42501");
    } finally {
      await admin.query("RESET ROLE");
    }
  });

  it("every base table has RLS and an app_system policy, or a written exemption (A5)", async () => {
    const tables = await admin.query(`
      SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND NOT c.relispartition
       ORDER BY c.relname`);
    const policies = await admin.query(`
      SELECT polrelid::regclass::text AS table_name FROM pg_policy WHERE polname = 'app_system_all'`);
    const withPolicy = new Set(policies.rows.map((r) => String(r.table_name)));

    let checked = 0;
    for (const row of tables.rows) {
      const name = String(row.relname);
      checked += 1;
      if (name === "schema_migrations") {
        // Runner bookkeeping, not tenant data: no RLS needed, but the runtime roles must have no access at all.
        for (const role of ["app_api", "app_system"]) {
          const priv = await admin.query(
            "SELECT has_table_privilege($1, 'public.schema_migrations', 'SELECT,INSERT,UPDATE,DELETE') AS p", [role]);
          assert.equal(priv.rows[0].p, false, `${role} must have no privileges on schema_migrations`);
        }
        continue;
      }
      assert.equal(row.relrowsecurity, true, `${name} must have RLS enabled`);
      if (name in EXEMPT_TABLES) {
        assert.equal(withPolicy.has(name), false, `${name} is exempt and must not carry an app_system policy`);
        continue;
      }
      assert.ok(withPolicy.has(name), `${name} needs an app_system_all policy or a written exemption`);
      assert.equal(row.relforcerowsecurity, true, `${name} must FORCE row-level security`);
    }
    assert.ok(checked >= 24, `expected at least the 24 base tables, saw ${checked}`);
    for (const name of Object.keys(EXEMPT_TABLES)) {
      assert.ok(tables.rows.some((r) => String(r.relname) === name), `exemption list references missing table ${name}`);
    }
  });

  it("partition children carry no privileges for the runtime roles", async () => {
    const children = await admin.query(`
      SELECT c.relname FROM pg_class c JOIN pg_inherits i ON i.inhrelid = c.oid
       WHERE c.relkind = 'r' LIMIT 5`);
    assert.ok((children.rowCount ?? 0) > 0);
    for (const row of children.rows) {
      const name = String(row.relname);
      for (const role of ["app_api", "app_system"]) {
        const r = await admin.query(
          "SELECT has_table_privilege($1, $2, 'SELECT') AS s, has_table_privilege($1, $2, 'INSERT') AS i",
          [role, name],
        );
        assert.equal(r.rows[0].s, false, `${role} must not SELECT from partition child ${name}`);
        assert.equal(r.rows[0].i, false, `${role} must not INSERT into partition child ${name}`);
      }
    }
  });

  it("keeps at least 60 days of daily partitions and routes future rows to a named partition (A1)", async () => {
    const ahead = await admin.query(`
      SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE 'outbox_events_2%'`);
    assert.ok(ahead.rows[0].n >= 60, `expected >= 60 daily outbox partitions, saw ${ahead.rows[0].n}`);

    const probe = await admin.query(`
      INSERT INTO outbox_events (org_id, aggregate_type, aggregate_id, event_type, payload, created_at)
      VALUES (NULL, 'r9c', gen_random_uuid(), 'r9c.probe', '{}'::jsonb, now() + interval '45 days')
      RETURNING id, tableoid::regclass::text AS landing`);
    const landing = String(probe.rows[0].landing);
    assert.notEqual(landing, "outbox_events_default", "45-day-future rows must land in a named partition");
    await admin.query("DELETE FROM outbox_events WHERE id = $1", [probe.rows[0].id]);
  });

  it("default partitions act as a safety net for out-of-window rows", async () => {
    const probe = await admin.query(`
      INSERT INTO outbox_events (org_id, aggregate_type, aggregate_id, event_type, payload, created_at)
      VALUES (NULL, 'r9c', gen_random_uuid(), 'r9c.default', '{}'::jsonb, now() + interval '400 days')
      RETURNING id, tableoid::regclass::text AS landing`);
    assert.equal(String(probe.rows[0].landing), "outbox_events_default");
    // Maintenance still succeeds with a non-empty default partition (loud warning, no crash).
    const ok = await admin.query("SELECT public.maintain_partitions()");
    assert.equal(ok.rowCount, 1);
    await admin.query("DELETE FROM outbox_events WHERE id = $1", [probe.rows[0].id]);
  });

  it("db:roles rotates passwords, verifies the login, and never prints secrets (A3)", async () => {
    const originalApi = env.dbRolePasswordApi;
    const originalSystem = env.dbRolePasswordSystem;
    const rotatedApi = "rotated-api-password-1";
    const rotatedSystem = "rotated-system-pass-2";
    const url = new URL(env.databaseUrl);

    const runScript = (api: string, system: string) =>
      spawnSync(process.execPath, [dbRolesScript], {
        encoding: "utf8",
        env: { ...process.env, MIGRATION_DATABASE_URL: migrationUrl, DB_ROLE_PASSWORD_API: api, DB_ROLE_PASSWORD_SYSTEM: system, NODE_ENV: "development" },
      });

    const login = (user: string, password: string) => {
      const client = new pg.Client({
        host: url.hostname, port: Number(url.port || 5432),
        database: decodeURIComponent(url.pathname.replace(/^\//, "")), user, password,
      });
      return client.connect().then(() => client.query("SELECT 1").then(() => client.end().then(() => true), () => client.end().then(() => false)), () => false);
    };

    // A3 only means something when the server actually checks passwords: with
    // trust authentication every login succeeds and "old password stops working"
    // can never hold (it fails as a confusing "true !== false"). Probe first.
    const probe = new pg.Client({
      host: url.hostname, port: Number(url.port || 5432),
      database: decodeURIComponent(url.pathname.replace(/^\//, "")),
      user: "app_api", password: "definitely-wrong-password",
      connectionTimeoutMillis: 5000,
    });
    const trusted = await probe.connect().then(() => true, () => false);
    await probe.end().catch(() => undefined);
    assert.ok(!trusted,
      "the server accepted a wrong password for app_api, so authentication is 'trust'. " +
      "This test needs password checking for the runtime roles: edit pg_hba.conf so the lines " +
      "for app_api and app_system use scram-sha-256 (for example " +
      "'host <database> app_api 127.0.0.1/32 scram-sha-256'), reload PostgreSQL, then re-run " +
      "db:roles and this suite.");

    try {
      const rotated = runScript(rotatedApi, rotatedSystem);
      assert.equal(rotated.status, 0, `db:roles failed: ${rotated.stderr || rotated.stdout}`);
      assert.ok(!rotated.stdout.includes(rotatedApi) && !rotated.stderr.includes(rotatedApi), "db:roles must not print the API password");
      assert.ok(!rotated.stdout.includes(rotatedSystem) && !rotated.stderr.includes(rotatedSystem), "db:roles must not print the system password");

      assert.equal(await login("app_api", rotatedApi), true, "new API password must work");
      assert.equal(await login("app_system", rotatedSystem), true, "new system password must work");
      assert.equal(await login("app_api", originalApi), false, "old API password must stop working after rotation");
    } finally {
      const restored = runScript(originalApi, originalSystem);
      assert.equal(restored.status, 0, `failed to restore role passwords: ${restored.stderr || restored.stdout}`);
    }
  });

  it("verifyLogin connects as the role itself, preserving the migration URL (A3b)", async () => {
    const currentUser = await verifyLogin(migrationUrl, "app_api", env.dbRolePasswordApi);
    assert.equal(currentUser, roleLogin(migrationUrl, "app_api"),
      "verifyLogin must log in as the runtime role, not the migration user");
  });

  it("migrations and a PostgresRepo startup emit zero SQL errors (A7)", async () => {
    const captured: string[] = [];
    const originalError = console.error;
    const originalWarn = console.warn;
    console.error = (...args: unknown[]) => captured.push(args.map(String).join(" "));
    console.warn = (...args: unknown[]) => captured.push(args.map(String).join(" "));
    let repo: PostgresRepo | null = null;
    try {
      await runMigrations({ databaseUrl: migrationUrl, migrationsDir: repositoryMigrations });
      repo = await PostgresRepo.create();
      await repo.health();
    } finally {
      console.error = originalError;
      console.warn = originalWarn;
      await repo?.close();
    }
    const sqlErrors = captured.filter((line) =>
      /syntax error|does not exist|permission denied|violates|aborted|undefined_(table|column|function)|could not/i.test(line),
    );
    assert.deepEqual(sqlErrors, [], `expected zero SQL errors, saw: ${sqlErrors.join(" | ")}`);
  });
});
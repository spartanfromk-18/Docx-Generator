import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
// @ts-expect-error -- the migration runner is an intentional plain-ESM operational script.
import { runMigrations } from "../../scripts/migrate.mjs";

const migrationUrl = process.env.MIGRATION_DATABASE_URL;
const requiresMigrations = !migrationUrl;
const repositoryMigrations = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "migrations",
);

async function ensureRole(client: pg.Client, role: "anon" | "authenticated"): Promise<void> {
  const existing = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
  if (existing.rowCount === 0) {
    await client.query(`CREATE ROLE ${role} NOLOGIN`);
  }
}

describe("Supabase public-schema hardening", { skip: requiresMigrations ? "requires MIGRATION_DATABASE_URL" : false }, () => {
  let admin: pg.Client;

  before(async () => {
    admin = new pg.Client({ connectionString: migrationUrl });
    await admin.connect();
    await ensureRole(admin, "anon");
    await ensureRole(admin, "authenticated");
    await runMigrations({
      databaseUrl: migrationUrl,
      migrationsDir: repositoryMigrations,
    });
  });

  after(async () => {
    await admin?.end();
  });

  it("gives anon and authenticated no table or sequence read privilege", async () => {
    for (const role of ["anon", "authenticated"] as const) {
      const tables = await admin.query(
        `SELECT count(*)::int AS n
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
            AND has_table_privilege($1, c.oid, 'SELECT')`,
        [role],
      );
      assert.equal(tables.rows[0].n, 0, `${role} must not have table SELECT privilege`);

      const sequences = await admin.query(
        `SELECT count(*)::int AS n
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_sequence s ON s.seqrelid = c.oid
          WHERE n.nspname = 'public'
            AND has_sequence_privilege($1, c.oid, 'SELECT')`,
        [role],
      );
      assert.equal(sequences.rows[0].n, 0, `${role} must not have sequence SELECT privilege`);

      await admin.query(`SET ROLE ${role}`);
      try {
        await assert.rejects(
          admin.query("SELECT count(*) FROM public.organizations"),
          (error: { code?: string }) => error.code === "42501",
          `${role} must receive permission denied when reading a table`,
        );
      } finally {
        await admin.query("RESET ROLE");
      }
    }
  });

  it("gives anon and authenticated no function execute privilege", async () => {
    for (const role of ["anon", "authenticated"] as const) {
      const functions = await admin.query(
        `SELECT count(*)::int AS n
           FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public'
            AND has_function_privilege($1, p.oid, 'EXECUTE')`,
        [role],
      );
      assert.equal(functions.rows[0].n, 0, `${role} must not have function EXECUTE privilege`);

      await admin.query(`SET ROLE ${role}`);
      try {
        await assert.rejects(
          admin.query("SELECT public.current_org()"),
          (error: { code?: string }) => error.code === "42501",
          `${role} must receive permission denied when executing a function`,
        );
      } finally {
        await admin.query("RESET ROLE");
      }
    }
  });
});

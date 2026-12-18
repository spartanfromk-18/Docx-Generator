import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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

async function resetPublicSchema(client: pg.Client): Promise<void> {
  await client.query("DROP SCHEMA IF EXISTS public CASCADE");
  await client.query("CREATE SCHEMA public");
  await client.query("GRANT ALL ON SCHEMA public TO postgres");
}

describe("versioned SQL migration runner", { skip: requiresMigrations ? "requires MIGRATION_DATABASE_URL" : false }, () => {
  let admin: pg.Client;

  before(async () => {
    admin = new pg.Client({ connectionString: migrationUrl });
    await admin.connect();
    await resetPublicSchema(admin);
  });

  after(async () => {
    if (admin) {
      await resetPublicSchema(admin);
      await runMigrations({
        databaseUrl: migrationUrl,
        migrationsDir: repositoryMigrations,
      });
      await admin.end();
    }
  });

  it("runs twice without error and records the applied version", async () => {
    await runMigrations({ databaseUrl: migrationUrl, migrationsDir: repositoryMigrations });
    await runMigrations({ databaseUrl: migrationUrl, migrationsDir: repositoryMigrations });

    const versions = await admin.query(
      "SELECT version FROM public.schema_migrations ORDER BY version",
    );
    assert.ok(versions.rows.some((row) => row.version === "0001"));
    const organizations = await admin.query("SELECT to_regclass('public.organizations') AS table_name");
    assert.equal(organizations.rows[0].table_name, "organizations");
  });

  it("refuses an already-applied migration whose file changed", async () => {
    const temporaryDir = await mkdtemp(path.join(tmpdir(), "specforge-migrations-"));
    try {
      const source = path.join(repositoryMigrations, "0001.sql");
      const changed = path.join(temporaryDir, "0001.sql");
      await copyFile(source, changed);
      const sql = await readFile(changed, "utf8");
      await writeFile(changed, `${sql}\n-- changed after application\n`, "utf8");

      await assert.rejects(
        runMigrations({ databaseUrl: migrationUrl, migrationsDir: temporaryDir }),
        /Applied migration 0001 has changed/,
      );
      const tracked = await admin.query(
        "SELECT checksum FROM public.schema_migrations WHERE version = '0001'",
      );
      assert.equal(tracked.rowCount, 1);
    } finally {
      await rm(temporaryDir, { recursive: true, force: true });
    }
  });

  it("rolls back a failed migration and does not track it", async () => {
    const temporaryDir = await mkdtemp(path.join(tmpdir(), "specforge-migrations-"));
    try {
      await writeFile(
        path.join(temporaryDir, "9999_bad.sql"),
        "CREATE TABLE public.migration_rollback_probe (id integer); SELECT 1 / 0;",
        "utf8",
      );
      await assert.rejects(
        runMigrations({ databaseUrl: migrationUrl, migrationsDir: temporaryDir }),
        /division by zero/,
      );
      const table = await admin.query("SELECT to_regclass('public.migration_rollback_probe') AS table_name");
      assert.equal(table.rows[0].table_name, null);
      const tracked = await admin.query(
        "SELECT 1 FROM public.schema_migrations WHERE version = '9999_bad'",
      );
      assert.equal(tracked.rowCount, 0);
    } finally {
      await rm(temporaryDir, { recursive: true, force: true });
    }
  });
});

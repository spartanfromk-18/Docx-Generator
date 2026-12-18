import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";

const { Client } = pg;
const MIGRATION_LOCK_NAME = "specforge:sql-migrations";
const DEFAULT_MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "migrations",
);

function checksum(sql) {
  return createHash("sha256").update(sql).digest("hex");
}

function migrationVersion(fileName) {
  return fileName.replace(/\.sql$/i, "");
}

export async function runMigrations(options = {}) {
  const databaseUrl = options.databaseUrl ?? process.env.MIGRATION_DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("MIGRATION_DATABASE_URL is required to run migrations.");
  }

  const migrationsDir = path.resolve(
    options.migrationsDir ?? process.env.MIGRATION_DIR ?? DEFAULT_MIGRATIONS_DIR,
  );
  const files = (await readdir(migrationsDir))
    .filter((fileName) => /^\d{4}[A-Za-z0-9_-]*\.sql$/i.test(fileName))
    .sort((left, right) => left.localeCompare(right));
  if (files.length === 0) {
    throw new Error(`No SQL migrations found in ${migrationsDir}.`);
  }

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  let locked = false;
  try {
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [MIGRATION_LOCK_NAME]);
    locked = true;
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const appliedResult = await client.query(
      "SELECT version, checksum FROM public.schema_migrations ORDER BY version",
    );
    const applied = new Map(
      appliedResult.rows.map((row) => [String(row.version), String(row.checksum)]),
    );

    for (const fileName of files) {
      const version = migrationVersion(fileName);
      const sql = await readFile(path.join(migrationsDir, fileName), "utf8");
      const digest = checksum(sql);
      const previousChecksum = applied.get(version);
      if (previousChecksum) {
        if (previousChecksum !== digest) {
          throw new Error(
            `Applied migration ${version} has changed; create a new migration instead.`,
          );
        }
        console.log(`[migrate] skip ${version} (already applied)`);
        continue;
      }

      console.log(`[migrate] apply ${version}`);
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO public.schema_migrations (version, checksum) VALUES ($1, $2)",
          [version, digest],
        );
        await client.query("COMMIT");
        applied.set(version, digest);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    if (locked) {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [MIGRATION_LOCK_NAME]).catch(
        () => undefined,
      );
    }
    await client.end();
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (invokedPath === import.meta.url) {
  try {
    await runMigrations();
  } catch (error) {
    console.error(`[migrate] failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

/**
 * Sets up the runtime database roles (app_api, app_system): enables LOGIN,
 * enforces no-superuser / no-BYPASSRLS, and sets the passwords from
 * DB_ROLE_PASSWORD_API / DB_ROLE_PASSWORD_SYSTEM. Idempotent — safe to run
 * after every `npm run db:migrate` and to rotate passwords (the password is
 * always set to the current environment value).
 *
 * Never prints passwords, passwords-derived values, or any URL.
 * Passwords shorter than 16 characters are rejected; in CI/local they may be
 * allowed explicitly with ALLOW_SHORT_DB_ROLE_PASSWORDS=1 (never honored in
 * NODE_ENV=production).
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";

const { Client } = pg;

function passwordPolicyOk(label, password) {
  if (!password) throw new Error(`${label} is required (non-empty)`);
  if (password.length >= 16) return;
  const isProduction = process.env.NODE_ENV === "production";
  const allowed = !isProduction && process.env.ALLOW_SHORT_DB_ROLE_PASSWORDS === "1";
  if (!allowed) {
    throw new Error(
      `${label} is shorter than 16 characters. Production never accepts this; ` +
        "for CI/local set ALLOW_SHORT_DB_ROLE_PASSWORDS=1 explicitly.",
    );
  }
  console.warn(`[db-roles] ${label}: using short password (allowed only because ALLOW_SHORT_DB_ROLE_PASSWORDS=1 in a non-production environment)`);
}

/** Supabase pooler logins are `<role>.<project-ref>`; derive from the migration URL user. */
function roleLogin(migrationUrl, role) {
  const user = decodeURIComponent(new URL(migrationUrl).username);
  const dot = user.indexOf(".");
  return dot === -1 ? role : `${role}.${user.slice(dot + 1)}`;
}

async function applyRole(client, role, password) {
  // format(%L) handles all quoting/escaping of the password value safely.
  const build = await client.query(
    "SELECT format('ALTER ROLE %I LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD %L', $1::text, $2::text)",
    [role, password],
  );
  await client.query(build.rows[0].format);
  const attrs = await client.query(
    "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1",
    [role],
  );
  const row = attrs.rows[0];
  if (!row || row.rolsuper || row.rolbypassrls) {
    throw new Error(`role ${role} must not be superuser or BYPASSRLS after applying`);
  }
}

async function verifyLogin(migrationUrl, role, password) {
  const url = new URL(migrationUrl);
  const login = roleLogin(migrationUrl, role);
  const client = new Client({
    host: url.hostname,
    port: Number(url.port || 5432),
    database: decodeURIComponent(url.pathname.replace(/^\/+/, "")) || "postgres",
    user: login,
    password,
    connectionTimeoutMillis: 5000,
  });
  try {
    await client.connect();
    await client.query("SELECT 1");
  } finally {
    await client.end().catch(() => undefined);
  }
}

export async function runDbRoles(options = {}) {
  const migrationUrl = options.migrationUrl ?? process.env.MIGRATION_DATABASE_URL;
  if (!migrationUrl) throw new Error("MIGRATION_DATABASE_URL is required to run db:roles.");
  const passwords = {
    app_api: options.passwordApi ?? process.env.DB_ROLE_PASSWORD_API,
    app_system: options.passwordSystem ?? process.env.DB_ROLE_PASSWORD_SYSTEM,
  };
  passwordPolicyOk("DB_ROLE_PASSWORD_API", passwords.app_api);
  passwordPolicyOk("DB_ROLE_PASSWORD_SYSTEM", passwords.app_system);

  const client = new Client({ connectionString: migrationUrl });
  await client.connect();
  try {
    for (const role of ["app_api", "app_system"]) {
      await applyRole(client, role, passwords[role]);
      // Verify the login works with the new password (rotation check).
      await verifyLogin(migrationUrl, role, passwords[role]);
      console.log(`[db-roles] ${role}: LOGIN enabled, password set and verified`);
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (invokedPath === import.meta.url) {
  try {
    await runDbRoles();
  } catch (error) {
    console.error(`[db-roles] failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

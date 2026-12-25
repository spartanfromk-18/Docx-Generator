/**
 * Runtime database connection config for the two least-privilege pools
 * (app_api / app_system). Never builds a connection string containing a
 * password and never logs credentials; callers log only `safeDescription`.
 */
import { readFileSync } from "node:fs";
import type { PoolConfig } from "pg";

export type DbRole = "app_api" | "app_system";

export interface RuntimeConnection {
  config: PoolConfig;
  /** Safe to log: user@host:port/database — never includes the password. */
  safeDescription: string;
}

export interface RuntimeDbEnv {
  databaseUrl: string;
  dbRolePasswordApi: string;
  dbRolePasswordSystem: string;
  nodeEnv: string;
  databaseSslCa?: string;
}

/** Supabase pooler logins are `<role>.<project-ref>`; derive them from the
 *  DATABASE_URL username. Local/self-hosted URLs (`specforge`, `postgres`)
 *  have no suffix, so the plain role name is used. */
export function deriveRoleLogin(baseUser: string, role: DbRole): string {
  const dot = baseUser.indexOf(".");
  return dot === -1 ? role : `${role}.${baseUser.slice(dot + 1)}`;
}

function loadCa(value: string): string {
  const trimmed = value.trim();
  if (trimmed.includes("BEGIN CERTIFICATE")) return trimmed;
  return readFileSync(trimmed, "utf8");
}

const DEV_DEFAULT_PASSWORDS = new Set(["app_api_dev", "app_system_dev"]);

function sslOptions(sslmode: string | null, host: string, ca?: string): PoolConfig["ssl"] | undefined {
  switch ((sslmode ?? "").toLowerCase()) {
    case "":
      return undefined; // no explicit sslmode: plain TCP (allowed only outside production)
    case "disable":
      return false;
    case "allow":
    case "prefer":
    case "require":
      // Verified TLS always — certificate is checked against public CAs (or DATABASE_SSL_CA).
      return { rejectUnauthorized: true, ...(ca ? { ca } : {}) };
    case "verify-ca":
      if (!ca) throw new Error("sslmode=verify-ca requires DATABASE_SSL_CA (path or PEM content)");
      return { rejectUnauthorized: true, ca };
    case "verify-full":
      if (!ca) throw new Error("sslmode=verify-full requires DATABASE_SSL_CA (path or PEM content)");
      return { rejectUnauthorized: true, ca, servername: host };
    default:
      throw new Error(`Unsupported sslmode "${sslmode}" in DATABASE_URL (expected disable|allow|prefer|require|verify-ca|verify-full)`);
  }
}

export function runtimePoolConfig(env: RuntimeDbEnv, role: DbRole): RuntimeConnection {
  let url: URL;
  try {
    url = new URL(env.databaseUrl);
  } catch {
    throw new Error("DATABASE_URL is not a valid URL");
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new Error("DATABASE_URL must use the postgresql:// scheme");
  }
  const password = role === "app_api" ? env.dbRolePasswordApi : env.dbRolePasswordSystem;
  const passwordVar = role === "app_api" ? "DB_ROLE_PASSWORD_API" : "DB_ROLE_PASSWORD_SYSTEM";
  if (!password) throw new Error(`${passwordVar} is required when USE_MEMORY_DB=false`);
  if (env.nodeEnv === "production") {
    if (password.length < 16 || DEV_DEFAULT_PASSWORDS.has(password)) {
      throw new Error(`${passwordVar} is too weak for production (min 16 chars, never the built-in dev default)`);
    }
  }
  const sslmode = url.searchParams.get("sslmode");
  const caRequested = Boolean(env.databaseSslCa?.trim());
  if (caRequested && (sslmode ?? "").toLowerCase() === "disable") {
    throw new Error("DATABASE_SSL_CA is set but DATABASE_URL selects sslmode=disable");
  }
  const ca = caRequested ? loadCa(env.databaseSslCa) : undefined;
  const ssl = sslOptions(sslmode, url.hostname, ca);
  if (env.nodeEnv === "production" && (ssl === undefined || ssl === false)) {
    throw new Error("NODE_ENV=production requires TLS in DATABASE_URL (set sslmode=require at minimum)");
  }
  const user = deriveRoleLogin(decodeURIComponent(url.username), role);
  const database = decodeURIComponent(url.pathname.replace(/^\//, "")) || "postgres";
  const port = Number(url.port || 5432);
  return {
    config: {
      user,
      host: url.hostname,
      port,
      database,
      password,
      max: role === "app_api" ? 5 : 3,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      ...(ssl !== undefined ? { ssl } : {}),
    },
    safeDescription: `${user}@${url.hostname}:${port}/${database} sslmode=${sslmode ?? "unset"}`,
  };
}

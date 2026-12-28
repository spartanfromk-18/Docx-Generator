import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { deriveRoleLogin, runtimePoolConfig, type RuntimeDbEnv } from "../src/db/connection.ts";
// @ts-expect-error -- the db-roles script is an intentional plain-ESM operational script.
import { roleLogin, verifyLoginConnectionString } from "../../scripts/db-roles.mjs";

const baseEnv: RuntimeDbEnv = {
  databaseUrl: "postgresql://postgres@localhost:5432/specforge",
  dbRolePasswordApi: "test-password-aaaa",
  dbRolePasswordSystem: "test-password-bbbb",
  nodeEnv: "development",
};

describe("deriveRoleLogin", () => {
  it("uses the plain role name for local/self-hosted users", () => {
    assert.equal(deriveRoleLogin("specforge", "app_api"), "app_api");
    assert.equal(deriveRoleLogin("postgres", "app_system"), "app_system");
  });
  it("appends the Supabase project-ref suffix for pooler logins", () => {
    assert.equal(deriveRoleLogin("postgres.abcdefghijklmnop", "app_api"), "app_api.abcdefghijklmnop");
    assert.equal(deriveRoleLogin("supabase_admin.xyz123", "app_system"), "app_system.xyz123");
  });
  it("only splits on the first dot", () => {
    assert.equal(deriveRoleLogin("u.a.b", "app_api"), "app_api.a.b");
  });
});

describe("db:roles verifyLogin connection string", () => {
  const poolerUrl =
    "postgresql://postgres.abcdefghijklmnop@aws-0-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=require";

  it("swaps in the role login and password but preserves every URL option", () => {
    const parsed = new URL(verifyLoginConnectionString(poolerUrl, "app_api", "role-pw"));
    assert.equal(parsed.username, "app_api.abcdefghijklmnop");
    assert.equal(parsed.password, "role-pw");
    assert.equal(parsed.hostname, "aws-0-eu-west-1.pooler.supabase.com");
    assert.equal(parsed.port, "5432");
    assert.equal(parsed.pathname, "/postgres");
    assert.equal(parsed.searchParams.get("sslmode"), "require", "sslmode must survive");
  });

  it("keeps extra options such as CA settings", () => {
    const parsed = new URL(
      verifyLoginConnectionString(
        "postgresql://postgres.xyz@db.example.com:6543/db?sslmode=verify-full&sslrootcert=%2Fetc%2Fca.pem&options=project%3Dxyz",
        "app_system",
        "role-pw",
      ),
    );
    assert.equal(parsed.username, "app_system.xyz");
    assert.equal(parsed.searchParams.get("sslmode"), "verify-full");
    assert.equal(parsed.searchParams.get("sslrootcert"), "/etc/ca.pem");
    assert.equal(parsed.searchParams.get("options"), "project=xyz");
  });

  it("produces a plain role login for local URLs (same rule as deriveRoleLogin)", () => {
    const parsed = new URL(verifyLoginConnectionString("postgresql://postgres@localhost:5432/db", "app_api", "pw"));
    assert.equal(parsed.username, roleLogin("postgresql://postgres@localhost:5432/db", "app_api"));
    assert.equal(parsed.username, "app_api");
  });
});

describe("runtimePoolConfig", () => {
  it("derives the Supabase login from the URL user and keeps host/port/db", () => {
    const cfg = runtimePoolConfig(
      { ...baseEnv, databaseUrl: "postgresql://postgres.abcdefgh@pooler.example.test:6543/postgres" },
      "app_api",
    );
    assert.equal(cfg.config.user, "app_api.abcdefgh");
    assert.equal(cfg.config.host, "pooler.example.test");
    assert.equal(cfg.config.port, 6543);
    assert.equal(cfg.config.database, "postgres");
    assert.equal(cfg.config.max, 5);
  });

  it("keeps small pools and the default port for local URLs", () => {
    const cfg = runtimePoolConfig(baseEnv, "app_system");
    assert.equal(cfg.config.user, "app_system");
    assert.equal(cfg.config.port, 5432);
    assert.equal(cfg.config.max, 3);
  });

  it("requires the role password", () => {
    assert.throws(
      () => runtimePoolConfig({ ...baseEnv, dbRolePasswordApi: "" }, "app_api"),
      /DB_ROLE_PASSWORD_API is required/,
    );
  });

  it("carries sslmode=require with certificate verification (never disabled)", () => {
    const cfg = runtimePoolConfig({ ...baseEnv, databaseUrl: "postgresql://u@h:5432/db?sslmode=require" }, "app_api");
    assert.deepEqual(cfg.config.ssl, { rejectUnauthorized: true });
  });

  it("sslmode=disable stays plain outside production", () => {
    const cfg = runtimePoolConfig({ ...baseEnv, databaseUrl: "postgresql://u@h/db?sslmode=disable" }, "app_api");
    assert.equal(cfg.config.ssl, false);
  });

  it("sslmode=verify-full requires and uses DATABASE_SSL_CA", () => {
    assert.throws(
      () => runtimePoolConfig({ ...baseEnv, databaseUrl: "postgresql://u@h/db?sslmode=verify-full" }, "app_api"),
      /DATABASE_SSL_CA/,
    );
    const pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
    const cfg = runtimePoolConfig(
      { ...baseEnv, databaseUrl: "postgresql://u@h/db?sslmode=verify-full", databaseSslCa: pem },
      "app_api",
    );
    const ssl = cfg.config.ssl as { rejectUnauthorized?: boolean; ca?: string; servername?: string };
    assert.equal(ssl.rejectUnauthorized, true);
    assert.equal(ssl.ca, pem);
    assert.equal(ssl.servername, "h");
  });

  it("rejects an unsupported sslmode", () => {
    assert.throws(
      () => runtimePoolConfig({ ...baseEnv, databaseUrl: "postgresql://u@h/db?sslmode=bogus" }, "app_api"),
      /Unsupported sslmode/,
    );
  });

  it("production requires TLS", () => {
    assert.throws(
      () => runtimePoolConfig({ ...baseEnv, nodeEnv: "production", dbRolePasswordApi: "a-strong-enough-pass", dbRolePasswordSystem: "b-strong-enough-pass" }, "app_api"),
      /requires TLS/,
    );
    assert.throws(
      () => runtimePoolConfig({ ...baseEnv, nodeEnv: "production", databaseUrl: "postgresql://u@h/db?sslmode=disable", dbRolePasswordApi: "a-strong-enough-pass", dbRolePasswordSystem: "b-strong-enough-pass" }, "app_api"),
      /requires TLS/,
    );
  });

  it("production rejects weak or built-in default passwords", () => {
    assert.throws(
      () => runtimePoolConfig({ ...baseEnv, nodeEnv: "production", dbRolePasswordApi: "short", dbRolePasswordSystem: "b-strong-enough-pass" }, "app_api"),
      /too weak for production/,
    );
    assert.throws(
      () => runtimePoolConfig({ ...baseEnv, nodeEnv: "production", dbRolePasswordApi: "app_api_dev", dbRolePasswordSystem: "b-strong-enough-pass" }, "app_api"),
      /too weak for production/,
    );
  });

  it("rejects DATABASE_SSL_CA combined with sslmode=disable", () => {
    assert.throws(
      () => runtimePoolConfig({ ...baseEnv, databaseUrl: "postgresql://u@h/db?sslmode=disable", databaseSslCa: "x" }, "app_api"),
      /sslmode=disable/,
    );
  });

  it("rejects a non-postgres URL scheme", () => {
    assert.throws(
      () => runtimePoolConfig({ ...baseEnv, databaseUrl: "mysql://u@h/db" }, "app_api"),
      /postgresql:\/\/ scheme/,
    );
  });

  it("logs only a safe description (never the password)", () => {
    const cfg = runtimePoolConfig({ ...baseEnv, databaseUrl: "postgresql://u@h:5432/db?sslmode=require" }, "app_api");
    assert.equal(cfg.safeDescription, "app_api@h:5432/db sslmode=require");
    assert.ok(!cfg.safeDescription.includes(String(cfg.config.password)), "safeDescription must not contain the password");
    // The pg config object carries the password (pg needs it); nothing else does.
    const withoutPassword = { ...cfg.config, password: undefined };
    assert.ok(!JSON.stringify(withoutPassword).includes(String(cfg.config.password)));
  });
});

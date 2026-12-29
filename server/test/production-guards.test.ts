import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { productionGuardProblems, type ProductionGuardInput } from "../src/productionGuards.ts";

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function baseInput(overrides: Partial<ProductionGuardInput> = {}): ProductionGuardInput {
  return {
    nodeEnv: "production",
    useMemoryDb: false,
    jwtSecret: "x".repeat(48),
    corsOrigin: ["https://app.example.com"],
    llmProviderOrder: ["anthropic"],
    allowShortDbRolePasswords: false,
    devLoginOverrideEnabled: false,
    ...overrides,
  };
}

describe("production boot guards (R6)", () => {
  it("development mode ignores every production problem", () => {
    const problems = productionGuardProblems(baseInput({
      nodeEnv: "development", useMemoryDb: true, jwtSecret: "dev-only-change-me",
      corsOrigin: ["http://localhost:5173"], llmProviderOrder: ["mock"],
      allowShortDbRolePasswords: true, devLoginOverrideEnabled: true,
    }));
    assert.deepEqual(problems, []);
  });

  it("a clean production configuration has no problems", () => {
    assert.deepEqual(productionGuardProblems(baseInput()), []);
  });

  it("refuses the memory database in production", () => {
    const problems = productionGuardProblems(baseInput({ useMemoryDb: true }));
    assert.equal(problems.length, 1);
    assert.match(problems[0], /USE_MEMORY_DB/);
  });

  it("refuses a default or short JWT_SECRET but accepts a long unique one", () => {
    assert.match(productionGuardProblems(baseInput({ jwtSecret: "dev-only-change-me" })).join(), /JWT_SECRET/);
    assert.match(productionGuardProblems(baseInput({ jwtSecret: "short" })).join(), /JWT_SECRET/);
    assert.equal(productionGuardProblems(baseInput({ jwtSecret: "y".repeat(32) })).length, 0);
  });

  it("refuses loopback CORS origins in production", () => {
    for (const origin of ["http://localhost:5173", "http://127.0.0.1:8787", "http://[::1]:5173"]) {
      assert.match(productionGuardProblems(baseInput({ corsOrigin: [origin] })).join(), /CORS_ORIGIN/);
    }
    assert.equal(productionGuardProblems(baseInput({ corsOrigin: ["https://app.example.com"] })).length, 0);
  });

  it("refuses a mock-only LLM chain in production", () => {
    assert.match(productionGuardProblems(baseInput({ llmProviderOrder: ["mock"] })).join(), /LLM_PROVIDER_ORDER/);
    assert.match(productionGuardProblems(baseInput({ llmProviderOrder: [] })).join(), /LLM_PROVIDER_ORDER/);
    assert.equal(productionGuardProblems(baseInput({ llmProviderOrder: ["mock", "anthropic"] })).length, 0);
  });

  it("refuses the short-password escape hatch and the dev-login override", () => {
    assert.match(productionGuardProblems(baseInput({ allowShortDbRolePasswords: true })).join(), /ALLOW_SHORT_DB_ROLE_PASSWORDS/);
    assert.match(productionGuardProblems(baseInput({ devLoginOverrideEnabled: true })).join(), /SPECFORGE_ENABLE_DEV_LOGIN/);
  });

  it("reports every problem at once, without echoing secret values", () => {
    const secret = "leak-me-short"; // also short, so the JWT guard fires
    const problems = productionGuardProblems(baseInput({
      useMemoryDb: true, jwtSecret: secret, corsOrigin: ["http://localhost:5173"],
      llmProviderOrder: ["mock"], allowShortDbRolePasswords: true, devLoginOverrideEnabled: true,
    }));
    assert.equal(problems.length, 6);
    assert.equal(problems.some((p) => p.includes(secret)), false, "the guard message must never contain the secret");
  });
});

describe("production boot guards — process exit (R6)", () => {
  it("refuses to boot in production with an insecure configuration", () => {
    const res = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts"], {
      cwd: serverRoot,
      env: {
        ...process.env,
        NODE_ENV: "production",
        USE_MEMORY_DB: "true",
        JWT_SECRET: "dev-only-change-me",
        CORS_ORIGIN: "http://localhost:5173",
        LLM_PROVIDER_ORDER: "mock",
        SPECFORGE_ENABLE_DEV_LOGIN: "1",
        ALLOW_SHORT_DB_ROLE_PASSWORDS: "1",
      },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.notEqual(res.status, 0, "the server must refuse to boot");
    const output = `${res.stdout}${res.stderr}`;
    assert.match(output, /production configuration refused/);
    assert.match(output, /USE_MEMORY_DB/);
    assert.match(output, /SPECFORGE_ENABLE_DEV_LOGIN/);
  });
});

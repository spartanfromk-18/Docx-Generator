/**
 * Production boot guards (R6). Called from createApp before any wiring.
 *
 * Complements the guards that live next to their subsystem:
 *  - DATABASE_URL without TLS ............ runtimePoolConfig (db/connection.ts)
 *  - "nim" without LLM_ALLOW_NIM_FREE_TIER  assertNimStartup (llm/nim.ts)
 *  - BILLING_ENABLED without provider ..... assertBillingConfig (services/payments.ts)
 *  - missing JWT_PRIVATE_KEY_B64 .......... assertAuthKeyConfig (auth/keys.ts)
 * This module covers the rest: memory DB, weak JWT_SECRET, localhost CORS,
 * mock-only LLM chain, ALLOW_SHORT_DB_ROLE_PASSWORDS, dev-login override.
 */

export interface ProductionGuardInput {
  nodeEnv: string;
  useMemoryDb: boolean;
  jwtSecret: string;
  corsOrigin: string[];
  llmProviderOrder: string[];
  allowShortDbRolePasswords: boolean;
  devLoginOverrideEnabled: boolean;
}

/** Origins that must never appear in a production CORS allow-list. */
function isLoopbackOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0";
  } catch {
    return /localhost|127\.0\.0\.1|::1|0\.0\.0\.0/i.test(origin);
  }
}

/** Pure check: returns every production problem found (empty array = boot may continue). */
export function productionGuardProblems(input: ProductionGuardInput): string[] {
  if (input.nodeEnv !== "production") return [];
  const problems: string[] = [];
  if (input.useMemoryDb) {
    problems.push("USE_MEMORY_DB=true is refused in production (data would be lost on restart)");
  }
  if (!input.jwtSecret || input.jwtSecret.length < 32) {
    problems.push("JWT_SECRET must be a unique value of at least 32 characters (the built-in default is refused)");
  }
  for (const origin of input.corsOrigin) {
    if (isLoopbackOrigin(origin)) {
      problems.push(`CORS_ORIGIN contains the loopback origin "${origin}"; production must use the public web URL`);
    }
  }
  const realProviders = input.llmProviderOrder.filter((p) => p !== "mock");
  if (realProviders.length === 0) {
    problems.push("LLM_PROVIDER_ORDER must include at least one real provider in production (mock-only is refused)");
  }
  if (input.allowShortDbRolePasswords) {
    problems.push("ALLOW_SHORT_DB_ROLE_PASSWORDS must never be set in production");
  }
  if (input.devLoginOverrideEnabled) {
    problems.push("SPECFORGE_ENABLE_DEV_LOGIN must never be set in production");
  }
  return problems;
}

/** Throws with every problem listed, so one boot attempt fixes them all. */
export function assertProductionBootConfig(input: ProductionGuardInput): void {
  const problems = productionGuardProblems(input);
  if (problems.length > 0) {
    throw new Error(`[boot] production configuration refused:\n- ${problems.join("\n- ")}`);
  }
}

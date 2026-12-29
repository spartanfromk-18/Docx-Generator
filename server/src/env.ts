/** Typed environment configuration with working dev defaults (zero-config boot). */

function str(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}
function int(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) ? v : fallback;
}
function num(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) ? v : fallback;
}
function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}
function firstNonEmpty(...names: string[]): string {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return "";
}

export const env = {
  nodeEnv: str("NODE_ENV", "development"),
  port: int("PORT", 8787),
  host: str("HOST", "0.0.0.0"),
  corsOrigin: str("CORS_ORIGIN", "http://localhost:5173")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  publicApiUrl: str("PUBLIC_API_URL", "http://localhost:8787").replace(/\/+$/, ""),
  webUrl: str("WEB_URL", "http://localhost:5173").replace(/\/+$/, ""),

  // --- database ---
  useMemoryDb: bool("USE_MEMORY_DB", true),
  databaseUrl: str(
    "DATABASE_URL",
    "postgresql://specforge:specforge_pwd@localhost:5432/specforge",
  ),
  dbRolePasswordApi: str("DB_ROLE_PASSWORD_API", "app_api_dev"),
  dbRolePasswordSystem: str("DB_ROLE_PASSWORD_SYSTEM", "app_system_dev"),
  // Optional PEM CA bundle for managed Postgres (path to a file, or the PEM itself).
  databaseSslCa: str("DATABASE_SSL_CA", ""),

  // --- auth ---
  jwtSecret: str("JWT_SECRET", "dev-only-change-me"),
  jwtPrivateKeyB64: str("JWT_PRIVATE_KEY_B64", ""),
  accessTokenTtlSec: int("ACCESS_TOKEN_TTL_SEC", 15 * 60),
  refreshTokenTtlSec: int("REFRESH_TOKEN_TTL_SEC", 30 * 24 * 60 * 60),

  // --- LLM ---
  llmProviderOrder: str("LLM_PROVIDER_ORDER", "mock,anthropic,openai")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  anthropicApiKey: str("ANTHROPIC_API_KEY", ""),
  anthropicModel: str("ANTHROPIC_MODEL", "claude-sonnet-4-20250514"),
  openaiApiKey: str("OPENAI_API_KEY", ""),
  openaiModel: str("OPENAI_MODEL", "gpt-4o"),

  // --- LLM: NVIDIA NIM provider (OpenAI-compatible POST /chat/completions) ---
  nimApiKey: firstNonEmpty("NVIDIA_API_KEY", "NIM_API_KEY"),
  nimBaseUrl: str("NIM_BASE_URL", "https://integrate.api.nvidia.com/v1").replace(/\/+$/, ""),
  nimModel: str("NIM_MODEL", ""),
  nimModelFallback: str("NIM_MODEL_FALLBACK", ""),
  nimTemperature: num("NIM_TEMPERATURE", 0.3),
  nimMaxOutputTokens: int("NIM_MAX_OUTPUT_TOKENS", 8192),
  nimReasoningEffort: str("NIM_REASONING_EFFORT", "none").toLowerCase(),
  nimReviewReasoningEffort: str("NIM_REVIEW_REASONING_EFFORT", "none").toLowerCase(),
  nimRequestsPerMinute: int("NIM_REQUESTS_PER_MINUTE", 30),
  nimTimeoutMs: int("NIM_TIMEOUT_MS", 120_000),
  /** Production refuses the "nim" provider unless this is 1. */
  llmAllowNimFreeTier: bool("LLM_ALLOW_NIM_FREE_TIER", false),

  // --- pipeline demo controls ---
  mockSpeed: int("SPECFORGE_MOCK_SPEED", 1),
  faults: str("SPECFORGE_FAULTS", ""), // e.g. "provider_outage"

  // --- billing (provider-neutral; resolved at createApp time from process.env in services/payments.ts) ---
  // BILLING_ENABLED (default false), PAYMENT_PROVIDER (mock|test), PAYMENT_WEBHOOK_SECRET, MAX_USERS (unset = unlimited; 0 = sign-ups closed)

  // --- exports ---
  dataDir: str("SPECFORGE_DATA_DIR", new URL("../.data/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
} as const;

export type Env = typeof env;

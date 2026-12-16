const DEFAULT_BASE_URL = "https://integrate.api.nvidia.com/v1";
const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
const MAX_NIM_OUTPUT_TOKENS = 32768;
const DEFAULT_TIMEOUT_MS = 120_000;

export interface NimCompletionRequest {
  system: string;
  user: string;
  maxTokens: number;
  json: boolean;
  runId: string;
  stage: string;
}

export interface NimCompletionResponse {
  text: string;
  tokensIn: number;
  tokensOut: number;
  provider: "nim";
  model: string;
}

export interface NimProviderOptions {
  apiKey: string;
  baseUrl?: string;
  model: string;
  reasoningEffort?: string;
  reviewReasoningEffort?: string;
  maxOutputTokens?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** A configured model is unavailable and must not be retried. */
export class NimModelRetiredError extends Error {
  readonly model: string;

  constructor(model: string) {
    super(`NIM model retired or not found: ${model}`);
    this.name = "NimModelRetiredError";
    this.model = model;
  }
}

/** A transient NIM failure that may be retried. */
export class NimRetryableError extends Error {
  readonly model: string;

  constructor(model: string, message: string) {
    super(`NIM request failed for ${model}: ${message}`);
    this.name = "NimRetryableError";
    this.model = model;
  }
}

export interface NimConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  fallbackModel: string;
  reasoningEffort: string;
  reviewReasoningEffort: string;
  maxOutputTokens: number;
  timeoutMs: number;
}

function firstNonEmpty(source: NodeJS.ProcessEnv, ...names: string[]): string {
  for (const name of names) {
    const value = source[name]?.trim();
    if (value) return value;
  }
  return "";
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Resolve and validate NIM configuration without ever including the API key in an error. */
export function resolveNimConfig(source: NodeJS.ProcessEnv): NimConfig | null {
  const order = (source.LLM_PROVIDER_ORDER ?? "mock,anthropic,openai")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  if (!order.includes("nim")) return null;

  const model = source.NIM_MODEL?.trim() ?? "";
  if (!model) {
    throw new Error('[boot] NIM_MODEL is required when "nim" is in LLM_PROVIDER_ORDER.');
  }

  const apiKey = firstNonEmpty(source, "NVIDIA_API_KEY", "NIM_API_KEY");
  if (!apiKey) {
    throw new Error('[boot] NVIDIA_API_KEY is required when "nim" is in LLM_PROVIDER_ORDER.');
  }

  const nodeEnv = source.NODE_ENV?.trim().toLowerCase() ?? "development";
  const allowFreeTier = ["1", "true", "yes", "on"].includes(
    (source.LLM_ALLOW_NIM_FREE_TIER ?? "").trim().toLowerCase(),
  );
  if (nodeEnv === "production" && !allowFreeTier) {
    throw new Error("[boot] Production refuses the NIM provider unless LLM_ALLOW_NIM_FREE_TIER=1.");
  }

  return {
    apiKey,
    baseUrl: (source.NIM_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, ""),
    model,
    fallbackModel: source.NIM_MODEL_FALLBACK?.trim() ?? "",
    reasoningEffort: source.NIM_REASONING_EFFORT?.trim().toLowerCase() || "none",
    reviewReasoningEffort: source.NIM_REVIEW_REASONING_EFFORT?.trim().toLowerCase() || "none",
    maxOutputTokens: Math.min(
      positiveInt(source.NIM_MAX_OUTPUT_TOKENS, DEFAULT_MAX_OUTPUT_TOKENS),
      MAX_NIM_OUTPUT_TOKENS,
    ),
    timeoutMs: positiveInt(source.NIM_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
  };
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Fetch model ids. Response bodies and the API key are never logged or returned. */
export async function listNimModelIds(options: {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<string[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  let response: Response;
  try {
    response = await fetchWithTimeout(
      fetchImpl,
      `${baseUrl}/models`,
      { headers: { authorization: `Bearer ${options.apiKey}` } },
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
  } catch {
    throw new Error("NIM model check failed: unable to reach the models endpoint.");
  }

  if (!response.ok) {
    throw new Error(`NIM model check failed with HTTP ${response.status}.`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("NIM model check failed: invalid JSON from the models endpoint.");
  }

  const rows = (payload as { data?: unknown })?.data;
  if (!Array.isArray(rows)) {
    throw new Error("NIM model check failed: invalid models response.");
  }

  const ids = rows
    .map((row) => (row as { id?: unknown })?.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  if (ids.length === 0) {
    throw new Error("NIM model check failed: no model ids returned.");
  }
  return [...new Set(ids)];
}

/** Startup guard: validate configuration and verify every configured model is offered. */
export async function assertNimStartup(
  source: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<NimConfig | null> {
  const config = resolveNimConfig(source);
  if (!config) return null;

  const available = await listNimModelIds({
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    timeoutMs: config.timeoutMs,
    fetchImpl,
  });
  const missing = [config.model, config.fallbackModel].filter(
    (model) => model && !available.includes(model),
  );
  if (missing.length > 0) {
    throw new Error(`[boot] NIM model is not available: ${missing.join(", ")}`);
  }
  return config;
}

function modelRetired(body: string): boolean {
  const normalized = body.toLowerCase();
  if (normalized.includes("model_not_found") || normalized.includes("model-not-found")) return true;
  return /model[^.\n]{0,160}(?:not found|does not exist|not available|no longer available|deprecated|retired|end[- ]of[- ]life)/.test(
    normalized,
  );
}

function cappedMaxTokens(requested: number, configured: number): number {
  const safeRequested = Number.isFinite(requested) ? Math.floor(requested) : configured;
  return Math.max(1, Math.min(safeRequested, configured, MAX_NIM_OUTPUT_TOKENS));
}

/** NVIDIA NIM OpenAI-compatible chat-completions adapter. */
export class NIMProvider {
  readonly name = "nim" as const;
  readonly breakerKey: string;
  readonly model: string;

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly reasoningEffort: string;
  private readonly reviewReasoningEffort: string;
  private readonly maxOutputTokens: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: NimProviderOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.model = options.model;
    this.breakerKey = `nim:${options.model}`;
    this.reasoningEffort = options.reasoningEffort?.trim().toLowerCase() || "none";
    this.reviewReasoningEffort = options.reviewReasoningEffort?.trim().toLowerCase() || "none";
    this.maxOutputTokens = Math.min(
      positiveInt(String(options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS), DEFAULT_MAX_OUTPUT_TOKENS),
      MAX_NIM_OUTPUT_TOKENS,
    );
    this.timeoutMs = positiveInt(String(options.timeoutMs ?? DEFAULT_TIMEOUT_MS), DEFAULT_TIMEOUT_MS);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  available(): boolean {
    return this.apiKey.length > 0 && this.model.length > 0;
  }

  async complete(request: NimCompletionRequest): Promise<NimCompletionResponse> {
    const maxTokens = cappedMaxTokens(request.maxTokens, this.maxOutputTokens);
    const reasoningEffort =
      request.stage === "REVIEW" ? this.reviewReasoningEffort : this.reasoningEffort;

    let response: Response;
    try {
      response = await fetchWithTimeout(
        this.fetchImpl,
        `${this.baseUrl}/chat/completions`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify({
            model: this.model,
            messages: [
              { role: "system", content: request.system },
              { role: "user", content: request.user },
            ],
            max_tokens: maxTokens,
            reasoning_effort: reasoningEffort,
            ...(request.json ? { response_format: { type: "json_object" } } : {}),
          }),
        },
        this.timeoutMs,
      );
    } catch {
      throw new NimRetryableError(this.model, "network error");
    }

    const body = await response.text();
    if (!response.ok) {
      if (modelRetired(body)) {
        throw new NimModelRetiredError(this.model);
      }
      if (response.status === 429 || response.status >= 500) {
        throw new NimRetryableError(this.model, `HTTP ${response.status}`);
      }
      throw new Error(`NIM request failed with HTTP ${response.status}.`);
    }

    let payload: {
      choices?: {
        message?: { content?: string | null };
        finish_reason?: string | null;
      }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    try {
      payload = JSON.parse(body) as typeof payload;
    } catch {
      throw new NimRetryableError(this.model, "invalid JSON response");
    }

    const choice = payload.choices?.[0];
    const content = choice?.message?.content;
    if (content === null || content === undefined) {
      const finishReason = choice?.finish_reason ?? "unknown";
      if (finishReason === "length") {
        throw new NimRetryableError(this.model, "null content with finish_reason=length");
      }
      throw new Error(`NIM returned empty content (finish_reason=${finishReason}).`);
    }

    return {
      text: content,
      tokensIn: payload.usage?.prompt_tokens ?? 0,
      tokensOut: payload.usage?.completion_tokens ?? 0,
      provider: this.name,
      model: this.model,
    };
  }
}

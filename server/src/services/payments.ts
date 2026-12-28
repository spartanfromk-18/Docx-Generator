/**
 * Provider-neutral payments (payments are DEFERRED — no real provider is implemented).
 *
 * One small PaymentProvider interface is kept because the provider is genuinely open:
 *   createCheckout        — hosted checkout redirect (no card data ever touches our server)
 *   verifyAndParseWebhook — verify the signature over the RAW body and parse the envelope
 *
 * The only adapters are HMAC-signed ones: 'mock' (dev) and 'test' (CI/tests, so CI never
 * depends on a real provider). Both are refused in production by assertBillingConfig.
 *
 * Credits are granted ONLY from a verified webhook, never from the success redirect.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { CREDIT_PACKS, PLANS } from "./credits.js";
import { uuidv7 } from "../util.js";

export interface CheckoutRequest {
  orgId: string;
  kind: "plan" | "pack";
  plan?: "pro" | "team";
  credits?: number;
  successUrl: string;
  cancelUrl: string;
}

export interface CheckoutSession {
  url: string;
  providerSessionId: string;
}

export interface ParsedWebhook {
  providerEventId: string;
  eventType: string;
  payload: Record<string, unknown>;
  createdAtSec: number;
}

export interface PaymentProvider {
  readonly name: string;
  createCheckout(req: CheckoutRequest): Promise<CheckoutSession>;
  verifyAndParseWebhook(rawBody: Buffer, signatureHeader: string | undefined): ParsedWebhook;
}

export class WebhookVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookVerificationError";
  }
}

const webhookEnvelopeSchema = z.object({
  id: z.string().min(3).max(256),
  type: z.string().min(3).max(128),
  created: z.number().int().positive(),
  data: z.object({ object: z.record(z.string(), z.unknown()).optional() }).passthrough().optional(),
});

/** Signature scheme: header `t=<unix-seconds>,v1=<hex HMAC-SHA256 of `${t}.${rawBody}`>`. */
export class HmacSignedPaymentProvider implements PaymentProvider {
  constructor(
    readonly name: string,
    private readonly secret: string,
    private readonly toleranceSec = 300,
    private readonly nowSec: () => number = () => Math.floor(Date.now() / 1000),
  ) {}

  async createCheckout(req: CheckoutRequest): Promise<CheckoutSession> {
    // Mock/test hosted checkout: a redirect URL only. It grants NOTHING — fulfilment happens
    // exclusively in the verified webhook handler.
    const sid = `${this.name}_cs_${uuidv7().replaceAll("-", "")}`;
    return {
      url: `${req.successUrl}?session_id=${encodeURIComponent(sid)}&provider=${encodeURIComponent(this.name)}`,
      providerSessionId: sid,
    };
  }

  verifyAndParseWebhook(rawBody: Buffer, signatureHeader: string | undefined): ParsedWebhook {
    if (!signatureHeader) throw new WebhookVerificationError("missing signature");
    const parts = Object.fromEntries(signatureHeader.split(",").map((p) => p.split("=") as [string, string]));
    const t = parts.t ?? "";
    const v1 = parts.v1 ?? "";
    if (!/^\d+$/.test(t)) throw new WebhookVerificationError("malformed signature");
    if (Math.abs(this.nowSec() - Number(t)) > this.toleranceSec) {
      throw new WebhookVerificationError("timestamp outside tolerance");
    }
    const expected = createHmac("sha256", this.secret).update(`${t}.`).update(rawBody).digest("hex");
    const provided = Buffer.from(v1);
    const wanted = Buffer.from(expected);
    if (provided.length !== wanted.length || !timingSafeEqual(provided, wanted)) {
      throw new WebhookVerificationError("invalid signature");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString("utf8"));
    } catch {
      throw new WebhookVerificationError("invalid JSON payload");
    }
    const env = webhookEnvelopeSchema.safeParse(parsed);
    if (!env.success) throw new WebhookVerificationError("invalid webhook envelope");
    return {
      providerEventId: env.data.id,
      eventType: env.data.type,
      payload: (env.data.data?.object ?? {}) as Record<string, unknown>,
      createdAtSec: env.data.created,
    };
  }
}

/** Providers that exist today. A real provider is added here when payments go live. */
const KNOWN_PROVIDERS = new Set(["mock", "test"]);

export function createPaymentProvider(name: string, webhookSecret: string): PaymentProvider {
  if (!KNOWN_PROVIDERS.has(name)) {
    throw new Error(`PAYMENT_PROVIDER "${name}" is not implemented (payments are deferred; only 'mock'/'test' exist).`);
  }
  return new HmacSignedPaymentProvider(name, webhookSecret);
}

export interface BillingConfig {
  enabled: boolean;
  providerName: string;
  webhookSecret: string;
  provider: PaymentProvider | null;
}

/** Resolved at createApp() time (not import time) so tests can set env in before(). */
export function resolveBillingConfig(p: NodeJS.ProcessEnv): BillingConfig {
  const enabled = ["1", "true", "yes", "on"].includes((p.BILLING_ENABLED ?? "").trim().toLowerCase());
  const providerName = (p.PAYMENT_PROVIDER ?? "").trim();
  const webhookSecret = p.PAYMENT_WEBHOOK_SECRET ?? "";
  if (!enabled) return { enabled: false, providerName, webhookSecret, provider: null };
  return { enabled, providerName, webhookSecret, provider: createPaymentProvider(providerName || "mock", webhookSecret) };
}

/**
 * Boot guard: with BILLING_ENABLED=false no payment secrets are required anywhere.
 * With BILLING_ENABLED=true the server refuses to start without PAYMENT_PROVIDER and that
 * provider's webhook secret, and refuses mock/test adapters in production.
 */
export function assertBillingConfig(nodeEnv: string, cfg: { enabled: boolean; providerName: string; webhookSecret: string }): void {
  if (!cfg.enabled) return;
  if (!cfg.providerName) {
    throw new Error("PAYMENT_PROVIDER is required when BILLING_ENABLED=true (refusing to start with billing on and no provider).");
  }
  if (!cfg.webhookSecret.trim()) {
    throw new Error("PAYMENT_WEBHOOK_SECRET is required when BILLING_ENABLED=true (refusing to start with unverified webhooks).");
  }
  if (!KNOWN_PROVIDERS.has(cfg.providerName)) {
    throw new Error(`PAYMENT_PROVIDER "${cfg.providerName}" is not implemented (payments are deferred; only 'mock'/'test' exist).`);
  }
  if (nodeEnv === "production") {
    throw new Error(`The '${cfg.providerName}' payment provider is a mock/test adapter and is disabled when NODE_ENV=production.`);
  }
}

export interface ExpectedCharge {
  amountCents: number;
  currency: "usd";
  kind: "plan" | "pack";
  plan?: string;
  credits?: number;
  monthlyCredits?: number;
}

/** Our price table: a webhook may only grant what matches it (amount AND currency). */
export function expectedCharge(kind: unknown, plan?: unknown, credits?: unknown): ExpectedCharge | null {
  if (kind === "plan" && (plan === "pro" || plan === "team")) {
    const p = PLANS[plan];
    return { amountCents: Math.round(p.priceUsd * 100), currency: "usd", kind, plan, monthlyCredits: p.monthlyCredits };
  }
  if (kind === "pack") {
    const pack = CREDIT_PACKS.find((pk) => pk.credits === credits);
    if (pack) return { amountCents: Math.round(pack.priceUsd * 100), currency: "usd", kind, credits: pack.credits };
  }
  return null;
}

/** Webhook event types the provider may send us. */
export const WEBHOOK_EVENT_TYPES = [
  "checkout.completed",
  "invoice.payment_failed",
  "subscription.updated",
  "subscription.deleted",
  "charge.refunded",
  "dispute.created",
] as const;

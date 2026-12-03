/**
 * Billing routes — provider-neutral (payments are DEFERRED; only the mock/test adapters exist).
 *
 * - GET  /v1/billing/credits              balance + ledger + plans/packs + billing_enabled
 * - POST /v1/billing/checkout             hosted-checkout redirect ONLY — never grants credits
 * - GET  /v1/billing/checkout/success     success redirect — grants NOTHING by design
 * - POST /v1/billing/grant                admin-only audited manual credit grant ('adjust')
 * - POST /v1/webhooks/:provider           verified webhook ingestion — the ONLY credit source
 *
 * Fulfilment is idempotent on the provider event id (UNIQUE (provider, provider_event_id))
 * and additionally on the ledger key (`purchase|plan|refund:<provider>:<eventId>`).
 */
import type { FastifyInstance } from "fastify";
import { adminGrantSchema, checkoutSchema } from "../schemas.js";
import type { Repo } from "../db/repo.js";
import type { RouteDeps } from "./deps.js";
import { parseBody, requireAuth, requireRole } from "./helpers.js";
import { forbidden } from "../errors.js";
import { CREDIT_PACKS, PLANS } from "../services/credits.js";
import { writeAudit, auditEntry } from "../services/audit.js";
import { expectedCharge, WebhookVerificationError, type ParsedWebhook } from "../services/payments.js";
import { uuidv7, nowIso } from "../util.js";
import type { Plan, SubscriptionRow } from "../types.js";

/** Apply a verified webhook. Out-of-order events (older than the org's last applied event) are ignored. */
async function fulfilWebhook(repo: Repo, providerName: string, event: ParsedWebhook): Promise<{ status: "processed" | "ignored"; ignored?: string }> {
  const obj = event.payload;
  const meta = (obj.metadata ?? {}) as Record<string, unknown>;
  const orgId = (obj.client_reference_id ?? meta.org_id ?? obj.org_id) as string | undefined;
  const eventAt = new Date(event.createdAtSec * 1000).toISOString();

  switch (event.eventType) {
    case "checkout.completed": {
      if (!orgId) return { status: "ignored", ignored: "missing_org" };
      // Amount and currency must match our price table, else the event is ignored (no grant).
      const charge = expectedCharge(obj.kind, obj.plan, obj.credits);
      const amountCents = Number(obj.amount_total_cents);
      const currency = (obj.currency as string | undefined) ?? "usd";
      if (!charge || amountCents !== charge.amountCents || currency !== charge.currency) {
        return { status: "ignored", ignored: "amount_mismatch" };
      }
      if (charge.kind === "pack" && charge.credits) {
        await repo.grantCredits(orgId, charge.credits, `purchase:${providerName}:${event.providerEventId}`, {
          entry_type: "purchase",
          reason: "credit_pack",
          provider_event_id: event.providerEventId,
        });
      } else if (charge.kind === "plan" && charge.plan) {
        const existing = await repo.getSubscription(orgId);
        await repo.upsertSubscription({
          id: existing?.id ?? uuidv7(),
          org_id: orgId,
          provider_customer_id: (obj.customer as string) ?? existing?.provider_customer_id ?? `cus_${providerName}_${orgId.slice(0, 8)}`,
          provider_subscription_id: (obj.subscription as string) ?? `sub_${providerName}_${event.providerEventId}`,
          plan: charge.plan as Plan,
          status: "active",
          current_period_end: new Date(event.createdAtSec * 1000 + 30 * 86_400_000).toISOString(),
          cancel_at_period_end: false,
          last_event_at: eventAt,
          created_at: existing?.created_at ?? nowIso(),
          updated_at: nowIso(),
        } satisfies SubscriptionRow);
        await repo.updateOrgPlan(orgId, charge.plan as Plan);
        await repo.grantCredits(orgId, charge.monthlyCredits ?? 0, `plan:${charge.plan}:${providerName}:${event.providerEventId}`, {
          entry_type: "purchase",
          reason: "plan_purchase",
          plan: charge.plan,
          provider_event_id: event.providerEventId,
        });
      }
      return { status: "processed" };
    }
    case "invoice.payment_failed":
    case "subscription.updated":
    case "subscription.deleted": {
      if (!orgId) return { status: "ignored", ignored: "missing_org" };
      const sub = await repo.getSubscription(orgId);
      // Out-of-order delivery must not corrupt state: ignore events older than the last applied one.
      if (sub && event.createdAtSec * 1000 < Date.parse(sub.last_event_at)) {
        return { status: "ignored", ignored: "out_of_order" };
      }
      const deleted = event.eventType === "subscription.deleted";
      const failed = event.eventType === "invoice.payment_failed";
      await repo.upsertSubscription({
        id: sub?.id ?? uuidv7(),
        org_id: orgId,
        provider_customer_id: (obj.customer as string) ?? sub?.provider_customer_id ?? `cus_${providerName}_${orgId.slice(0, 8)}`,
        provider_subscription_id: (obj.subscription as string) ?? sub?.provider_subscription_id ?? null,
        plan: (obj.plan as Plan) ?? sub?.plan ?? "free",
        status: deleted ? "canceled" : failed ? "past_due" : ((obj.status as SubscriptionRow["status"]) ?? sub?.status ?? "active"),
        current_period_end: obj.current_period_end ? new Date(Number(obj.current_period_end) * 1000).toISOString() : (sub?.current_period_end ?? null),
        cancel_at_period_end: Boolean(obj.cancel_at_period_end ?? sub?.cancel_at_period_end ?? false),
        last_event_at: eventAt,
        created_at: sub?.created_at ?? nowIso(),
        updated_at: nowIso(),
      });
      if (deleted) {
        await repo.updateOrgPlan(orgId, "free");
      } else if (obj.plan) {
        // Plan changes ride the subscription event itself.
        await repo.updateOrgPlan(orgId, obj.plan as Plan);
      }
      return { status: "processed" };
    }
    case "charge.refunded": {
      if (!orgId) return { status: "ignored", ignored: "missing_org" };
      // Refund policy: debit only unspent purchased credits via an audited ledger entry
      // ('refund'); never take the balance below credits already reserved (debitCredits caps
      // the debit at balance - reserved and is exactly-once per event id).
      const requested = Number(obj.credits ?? 0);
      await repo.debitCredits(orgId, requested, `refund:${providerName}:${event.providerEventId}`, {
        entry_type: "refund",
        reason: "charge_refunded",
        provider_event_id: event.providerEventId,
        requested_credits: requested,
        amount_refunded_cents: Number(obj.amount_refunded_cents ?? 0),
        currency: obj.currency ?? "usd",
      });
      return { status: "processed" };
    }
    case "dispute.created": {
      if (!orgId) return { status: "ignored", ignored: "missing_org" };
      // Dispute policy: freeze new runs for the org and flag it (audited).
      await repo.setOrgRunsFrozen(orgId, true, `dispute:${event.providerEventId}`);
      await writeAudit(repo, [
        auditEntry({
          org_id: orgId,
          actor_user_id: null,
          actor_type: "system",
          action: "billing.dispute_frozen",
          resource_type: "org",
          resource_id: orgId,
          metadata: { provider_event_id: event.providerEventId },
        }),
      ]);
      return { status: "processed" };
    }
    default:
      return { status: "ignored", ignored: "unknown_event_type" };
  }
}

export function registerBillingRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { repo } = deps;

  app.get("/v1/billing/credits", async (request) => {
    const auth = await requireAuth(deps, request);
    const account = await repo.getCreditAccount(auth.orgId);
    const ledger = await repo.listLedger(auth.orgId, 50);
    const subscription = await repo.getSubscription(auth.orgId);
    const plans = Object.entries(PLANS).map(([id, p]) => ({
      id,
      label: p.label,
      priceUsd: p.priceUsd,
      monthlyCredits: p.monthlyCredits,
      concurrentRuns: p.concurrentRuns,
      maxPages: p.maxPages,
    }));
    return {
      balance: account.balance,
      reserved: account.reserved,
      available: Math.round((account.balance - account.reserved) * 100) / 100,
      billing_enabled: deps.billing.enabled,
      plans,
      packs: CREDIT_PACKS,
      subscription,
      ledger,
    };
  });

  /** Hosted checkout redirect. Grants NOTHING — only the verified webhook may grant credits. */
  app.post("/v1/billing/checkout", async (request, reply) => {
    const auth = await requireAuth(deps, request);
    requireRole(auth, "admin");
    if (!deps.billing.enabled || !deps.billing.provider) {
      throw forbidden("BILLING_DISABLED", "Billing is not enabled on this deployment — purchases are coming soon.");
    }
    const body = parseBody(checkoutSchema, request.body);
    const origin = `${request.protocol}://${request.headers.host ?? "localhost"}`;
    const session = await deps.billing.provider.createCheckout({
      orgId: auth.orgId,
      kind: body.kind,
      plan: body.plan,
      credits: body.credits,
      successUrl: `${origin}/app/billing?checkout=success`,
      cancelUrl: `${origin}/app/billing?checkout=cancel`,
    });
    await writeAudit(repo, [
      auditEntry({
        org_id: auth.orgId,
        actor_user_id: auth.userId,
        actor_type: auth.via === "api_key" ? "api_key" : "user",
        action: "billing.checkout_created",
        resource_type: "org",
        resource_id: auth.orgId,
        metadata: { kind: body.kind, plan: body.plan ?? null, credits: body.credits ?? null, session_id: session.providerSessionId },
      }),
    ]);
    reply.code(202).send({ session_id: session.providerSessionId, url: session.url, granted: false });
  });

  /** Success redirect target. By design it grants NOTHING — credits come only from the verified webhook. */
  app.get("/v1/billing/checkout/success", async (request) => {
    await requireAuth(deps, request);
    return {
      granted: false,
      note: "Checkout success acknowledged. Credits are granted only by the verified payment webhook.",
    };
  });

  /** Admin-only, audited manual credit grant for beta users (ledger entry type 'adjust'). */
  app.post("/v1/billing/grant", async (request) => {
    const auth = await requireAuth(deps, request);
    requireRole(auth, "admin");
    const body = parseBody(adminGrantSchema, request.body);
    const ledgerKey = `adjust:${body.idempotency_key ?? uuidv7()}`;
    const granted = await repo.grantCredits(auth.orgId, body.amount, ledgerKey, {
      entry_type: "adjust",
      reason: body.reason,
      actor_user_id: auth.userId,
      via: "admin_grant",
    });
    await writeAudit(repo, [
      auditEntry({
        org_id: auth.orgId,
        actor_user_id: auth.userId,
        actor_type: auth.via === "api_key" ? "api_key" : "user",
        action: "billing.admin_grant",
        resource_type: "org",
        resource_id: auth.orgId,
        metadata: { amount: body.amount, reason: body.reason, granted, ledger_key: ledgerKey },
      }),
    ]);
    const account = await repo.getCreditAccount(auth.orgId);
    return { granted, amount: body.amount, balance: account.balance, reserved: account.reserved };
  });

  /**
   * Payment webhook. Signature is verified over the RAW body by the provider adapter;
   * fulfilment is idempotent on the provider event id.
   */
  app.post("/v1/webhooks/:provider", async (request, reply) => {
    const { provider } = request.params as { provider: string };
    const billing = deps.billing;
    if (!billing.provider || provider !== billing.provider.name) {
      return reply.code(404).send({ received: false, error: "unknown payment provider" });
    }
    const rawBody = (request as typeof request & { rawBody?: Buffer }).rawBody ?? Buffer.from(JSON.stringify(request.body ?? {}));
    let event: ParsedWebhook;
    try {
      event = billing.provider.verifyAndParseWebhook(rawBody, request.headers["x-payment-signature"] as string | undefined);
    } catch (err) {
      if (err instanceof WebhookVerificationError) {
        return reply.code(400).send({ received: false, error: err.message });
      }
      throw err;
    }

    const webhookId = uuidv7();
    const inserted = await repo.insertWebhookEvent({
      id: webhookId,
      provider: billing.provider.name,
      provider_event_id: event.providerEventId,
      event_type: event.eventType,
      payload: event.payload,
      status: "received",
      attempts: 0,
      error: null,
      received_at: nowIso(),
      processed_at: null,
    });
    if (!inserted) {
      return reply.code(200).send({ received: true, duplicate: true });
    }

    const result = await fulfilWebhook(repo, billing.provider.name, event);
    await repo.updateWebhookEvent(webhookId, {
      status: result.status === "processed" ? "processed" : "ignored",
      attempts: 1,
      error: result.ignored ?? null,
      processed_at: nowIso(),
    });
    return reply.code(200).send({ received: true, ...result });
  });
}

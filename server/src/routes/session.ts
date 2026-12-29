/** Shared user-session creation for development login and verified OAuth identities. */
import type { FastifyRequest } from "fastify";
import { signAccessToken, signRefreshToken } from "../auth/keys.js";
import { scopesForRole } from "../auth/guards.js";
import { forbidden } from "../errors.js";
import { writeAudit, auditEntry } from "../services/audit.js";
import { env } from "../env.js";
import { uuidv7, nowIso, hostOf } from "../util.js";
import type { RouteDeps } from "./deps.js";

interface LoginOptions {
  email: string;
  displayName?: string;
  idpSubject: string;
  action: string;
  metadata?: Record<string, unknown>;
}

// OAuth state is process-local and supports one API instance. Serialize same-email first logins
// here too, so concurrent callbacks cannot create duplicate personal workspaces before the
// database unique-email recovery below gets a chance to run.
const emailLoginLocks = new Map<string, Promise<void>>();

async function serializeEmailLogin<T>(email: string, fn: () => Promise<T>): Promise<T> {
  const previous = emailLoginLocks.get(email) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  emailLoginLocks.set(email, current);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (emailLoginLocks.get(email) === current) emailLoginLocks.delete(email);
  }
}

function isUniqueEmailViolation(error: unknown): boolean {
  const pgError = error as { code?: string; constraint?: string; message?: string };
  return pgError?.code === "23505"
    && (pgError.constraint === "users_email_key" || /users_email_key/.test(pgError.message ?? ""));
}

export async function completeUserLogin(deps: RouteDeps, request: FastifyRequest, opts: LoginOptions) {
  const email = opts.email.trim().toLowerCase();
  const normalizedOpts = { ...opts, email, displayName: opts.displayName?.trim().slice(0, 120) || undefined };
  return serializeEmailLogin(email, () => completeSerializedUserLogin(deps, request, normalizedOpts));
}

async function completeSerializedUserLogin(deps: RouteDeps, request: FastifyRequest, opts: LoginOptions) {
  const { repo } = deps;
  let user = await repo.findUserByEmail(opts.email);
  if (user?.deleted_at) throw forbidden("ACCOUNT_DISABLED", "This account is not available.");
  if (!user) {
    // Free-beta cost protection: MAX_USERS stops new sign-ups once reached.
    // Unset or empty = unlimited. MAX_USERS=0 is the documented emergency switch:
    // it closes sign-ups for every new identity, while existing users keep logging in.
    const rawMaxUsers = process.env.MAX_USERS?.trim();
    if (rawMaxUsers) {
      const maxUsers = Number(rawMaxUsers);
      if (Number.isFinite(maxUsers) && maxUsers >= 0 && (await repo.countUsers()) >= maxUsers) {
        throw forbidden("SIGNUPS_CLOSED", "Sign-ups are temporarily closed.");
      }
    }
    try {
      user = await repo.insertUser({
        id: uuidv7(),
        email: opts.email,
        email_verified_at: nowIso(),
        display_name: opts.displayName ?? opts.email.split("@")[0],
        idp_subject: opts.idpSubject,
        locale: "en",
        risk_score: 0,
        free_credits_granted_at: null,
        created_at: nowIso(),
        updated_at: nowIso(),
        deleted_at: null,
      });
    } catch (error) {
      if (!isUniqueEmailViolation(error)) throw error;
      // Another first sign-in may have committed the same verified email after our initial read.
      // Re-read and continue as that user instead of turning a normal race into a 500 response.
      user = await repo.findUserByEmail(opts.email);
      if (!user) throw forbidden("ACCOUNT_DISABLED", "This account is not available.");
    }
  }
  if (user.deleted_at) throw forbidden("ACCOUNT_DISABLED", "This account is not available.");

  let orgs = await repo.listOrgsForUser(user.id);
  if (orgs.length === 0) {
    const base = opts.displayName ? `${opts.displayName}'s Workspace` : `${user.email.split("@")[0]}-workspace`;
    // Keep the readable prefix short enough to leave room for the unique suffix (36-char uuidv7)
    // within the 63-char slug CHECK constraint: base <= 26 + "-" + 36 = 63. The unique suffix is
    // ALWAYS appended (never just checked before insert): a read-then-insert check races
    // concurrent first-sign-ins with the same display name, and uuidv7 time-prefixed ids
    // generated in the same millisecond share their first characters.
    const baseSlug = base.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 26) || "workspace";
    const slug = `${baseSlug}-${user.id}`;
    const org = await repo.createOrgWithOwner(
      { id: uuidv7(), name: base, slug, plan: "free", data_region: "us", is_personal: true },
      user.id,
    );
    orgs = [{ org, role: "owner" }];
  }
  const { org, role } = orgs[0];

  // Re-check activation before issuing tokens, and grant exactly 3 credits once. The ledger key
  // enforces uniqueness; the per-email serialization prevents duplicate personal organizations.
  const fresh = await repo.findUserById(user.id);
  if (!fresh || fresh.deleted_at) throw forbidden("ACCOUNT_DISABLED", "This account is not available.");
  user = fresh;
  if (!fresh.free_credits_granted_at) {
    await repo.grantCredits(org.id, 3, `free:${user.id}`, { reason: "signup_grant", user_id: user.id });
    await repo.markFreeCreditsGranted(user.id);
  }

  const scopes = scopesForRole(role);
  const { token: accessToken } = await signAccessToken({
    sub: user.id,
    org: org.id,
    role,
    plan: org.plan,
    scope: scopes.join(" "),
    email: user.email,
  });
  const refreshToken = await signRefreshToken(user.id, org.id);
  await writeAudit(repo, [
    auditEntry({
      org_id: org.id,
      actor_user_id: user.id,
      actor_type: "user",
      action: opts.action,
      resource_type: "user",
      resource_id: user.id,
      ip: request.ip,
      user_agent: request.headers["user-agent"] ?? null,
      metadata: { host: hostOf(request.headers.host ?? ""), ...opts.metadata },
    }),
  ]);

  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: "Bearer",
    expires_in: env.accessTokenTtlSec,
    user: { id: user.id, email: user.email, display_name: user.display_name },
    org: { id: org.id, name: org.name, slug: org.slug, plan: org.plan, role },
    orgs: orgs.map((o) => ({ id: o.org.id, name: o.org.name, slug: o.org.slug, plan: o.org.plan, role: o.role })),
  };
}

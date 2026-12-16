/** Shared user-session creation for development login and verified OAuth identities. */
import type { FastifyRequest } from "fastify";
import { signAccessToken, signRefreshToken } from "../auth/keys.js";
import { scopesForRole } from "../auth/guards.js";
import { forbidden } from "../errors.js";
import { writeAudit, auditEntry } from "../services/audit.js";
import { env } from "../env.js";
import { uuidv7, nowIso, hostOf } from "../util.js";
import type { RouteDeps } from "./deps.js";

export async function completeUserLogin(
  deps: RouteDeps,
  request: FastifyRequest,
  opts: {
    email: string;
    displayName?: string;
    idpSubject: string;
    action: string;
    metadata?: Record<string, unknown>;
  },
) {
  const { repo } = deps;
  let user = await repo.findUserByEmail(opts.email);
  if (!user) {
    // Free-beta cost protection: MAX_USERS stops new sign-ups once reached.
    const maxUsers = Number(process.env.MAX_USERS ?? "0");
    if (Number.isFinite(maxUsers) && maxUsers > 0 && (await repo.countUsers()) >= maxUsers) {
      throw forbidden("SIGNUPS_CLOSED", "Sign-ups are temporarily closed (user limit reached).");
    }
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
  }

  let orgs = await repo.listOrgsForUser(user.id);
  if (orgs.length === 0) {
    const base = opts.displayName ? `${opts.displayName}'s Workspace` : `${user.email.split("@")[0]}-workspace`;
    let slug = base.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "workspace";
    if (await repo.findOrgBySlug(slug)) slug = `${slug}-${user.id.slice(0, 6)}`;
    const org = await repo.createOrgWithOwner(
      { id: uuidv7(), name: base, slug, plan: "free", data_region: "us", is_personal: true },
      user.id,
    );
    orgs = [{ org, role: "owner" }];
  }
  const { org, role } = orgs[0];

  // Exactly-once free signup grant (3 credits) — the ledger key enforces uniqueness.
  const fresh = await repo.findUserById(user.id);
  if (fresh && !fresh.free_credits_granted_at) {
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

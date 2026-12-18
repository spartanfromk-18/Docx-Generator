/** Auth routes: dev-login, refresh, org switch, me, JWKS. */
import type { FastifyInstance } from "fastify";
import { getJwks, signAccessToken, signRefreshToken, verifyRefreshToken } from "../auth/keys.js";
import { scopesForRole } from "../auth/guards.js";
import { devLoginSchema, refreshSchema, switchOrgSchema } from "../schemas.js";
import { parseBody, requireAuth } from "./helpers.js";
import { forbidden, unauthorized, notFound } from "../errors.js";
import { completeUserLogin } from "./session.js";
import type { RouteDeps } from "./deps.js";

export function registerAuthRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { repo, limiter, rate } = deps;
  /** Development login shares the exact-once grant and account-safety path with OAuth. */
  app.post("/v1/auth/dev-login", async (request, reply) => {
    const body = parseBody(devLoginSchema, request.body);
    if (process.env.NODE_ENV === "production") {
      throw forbidden("DEV_LOGIN_DISABLED", "Development login is disabled in production.");
    }

    // Brute-force guard: 5 attempts per (ip, email) per 10 minutes.
    const emailHash = Buffer.from(body.email.toLowerCase()).toString("base64url").slice(0, 16);
    rate.guardResult(reply, limiter.login(request.ip, emailHash), 30);

    const session = await completeUserLogin(deps, request, {
      email: body.email,
      displayName: body.display_name,
      idpSubject: `dev:${body.email}`,
      action: "auth.dev_login",
    });
    reply.code(200).send(session);
  });

  app.post("/v1/auth/refresh", async (request, reply) => {
    const body = parseBody(refreshSchema, request.body);
    const claims = await verifyRefreshToken(body.refresh_token);
    const user = await repo.findUserById(claims.sub);
    if (!user || user.deleted_at) throw unauthorized("USER_NOT_FOUND", "User no longer exists.");
    let orgs = await repo.listOrgsForUser(user.id);
    if (orgs.length === 0) throw notFound("User has no organizations.");
    const current = orgs.find((o) => o.org.id === claims.org) ?? orgs[0];
    const scopes = scopesForRole(current.role);
    const { token: accessToken } = await signAccessToken({
      sub: user.id,
      org: current.org.id,
      role: current.role,
      plan: current.org.plan,
      scope: scopes.join(" "),
      email: user.email,
    });
    const refreshToken = await signRefreshToken(user.id, current.org.id);
    reply.send({
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: "Bearer",
      expires_in: 900,
      user: { id: user.id, email: user.email, display_name: user.display_name },
      org: { id: current.org.id, name: current.org.name, slug: current.org.slug, plan: current.org.plan, role: current.role },
      orgs: orgs.map((o) => ({ id: o.org.id, name: o.org.name, slug: o.org.slug, plan: o.org.plan, role: o.role })),
    });
  });

  app.post("/v1/auth/switch-org", async (request, reply) => {
    const auth = await requireAuth(deps, request);
    if (!auth.userId) throw unauthorized("USER_REQUIRED", "Organization switching requires user authentication.");
    const body = parseBody(switchOrgSchema, request.body);
    const membership = await repo.findMembership(body.org_id, auth.userId);
    if (!membership) throw forbidden("NOT_A_MEMBER", "You are not a member of that organization.");
    const org = await repo.findOrgById(body.org_id);
    if (!org || org.deleted_at) throw notFound("Organization not found.");
    const user = await repo.findUserById(auth.userId);
    if (!user) throw unauthorized();
    const orgs = await repo.listOrgsForUser(user.id);
    const scopes = scopesForRole(membership.role);
    const { token: accessToken } = await signAccessToken({
      sub: user.id,
      org: org.id,
      role: membership.role,
      plan: org.plan,
      scope: scopes.join(" "),
      email: user.email,
    });
    const refreshToken = await signRefreshToken(user.id, org.id);
    reply.send({
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: "Bearer",
      expires_in: 900,
      user: { id: user.id, email: user.email, display_name: user.display_name },
      org: { id: org.id, name: org.name, slug: org.slug, plan: org.plan, role: membership.role },
      orgs: orgs.map((o) => ({ id: o.org.id, name: o.org.name, slug: o.org.slug, plan: o.org.plan, role: o.role })),
    });
  });

  app.get("/v1/me", async (request, reply) => {
    const auth = await requireAuth(deps, request);
    if (!auth.userId) {
      reply.send({
        id: null,
        email: null,
        org: { id: auth.orgId, plan: auth.plan, role: auth.role },
        scopes: auth.scopes,
        via: auth.via,
      });
      return;
    }
    const user = await repo.findUserById(auth.userId);
    if (!user) throw unauthorized();
    const orgs = await repo.listOrgsForUser(user.id);
    const current = orgs.find((o) => o.org.id === auth.orgId);
    const account = await repo.getCreditAccount(auth.orgId);
    reply.send({
      id: user.id,
      email: user.email,
      display_name: user.display_name,
      locale: user.locale,
      risk_score: user.risk_score,
      created_at: user.created_at,
      org: current ? { id: current.org.id, name: current.org.name, slug: current.org.slug, plan: current.org.plan, role: current.role } : null,
      orgs: orgs.map((o) => ({ id: o.org.id, name: o.org.name, slug: o.org.slug, plan: o.org.plan, role: o.role })),
      credits: {
        balance: account.balance,
        reserved: account.reserved,
        available: Math.round((account.balance - account.reserved) * 100) / 100,
      },
      scopes: auth.scopes,
      via: auth.via,
    });
  });

  app.get("/.well-known/jwks.json", async (_request, reply) => {
    reply.header("Cache-Control", "public, max-age=3600");
    reply.send(await getJwks());
  });
}

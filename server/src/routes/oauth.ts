/** GitHub/Google OAuth browser flow and one-time session-code exchange. */
import type { FastifyInstance, FastifyReply } from "fastify";
import { ApiError, badRequest, unauthorized } from "../errors.js";
import { env } from "../env.js";
import {
  authorizeUrl,
  callbackUrl,
  consumeLoginCode,
  consumeState,
  createLoginCode,
  createState,
  exchangeCode,
  fetchProfile,
  oauthClientCredentials,
  pkcePair,
  providerConfig,
  type OAuthProviderConfig,
} from "../auth/oauth.js";
import { oauthExchangeSchema } from "../schemas.js";
import { parseBody } from "./helpers.js";
import { completeUserLogin } from "./session.js";
import type { RouteDeps } from "./deps.js";

function httpOrigin(value: string, variable: string): string {
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${variable} must use http(s).`);
  }
  return url.origin;
}

export function assertOAuthWebUrlAllowed(): void {
  const webOrigin = httpOrigin(env.webUrl, "WEB_URL");
  httpOrigin(env.publicApiUrl, "PUBLIC_API_URL");
  const allowed = env.corsOrigin.some((origin) => {
    try {
      return httpOrigin(origin, "CORS_ORIGIN") === webOrigin;
    } catch {
      return false;
    }
  });
  if (!allowed) throw new Error("WEB_URL must match an allowed CORS_ORIGIN.");
}

function requireProvider(name: string): OAuthProviderConfig {
  const cfg = providerConfig(name);
  if (!cfg) throw badRequest("OAUTH_PROVIDER_UNSUPPORTED", "Unsupported identity provider.");
  return cfg;
}

function callbackRedirect(reply: FastifyReply, params: { code?: string; error?: string }): void {
  const url = new URL(`${env.webUrl}/auth/callback`);
  url.hash = new URLSearchParams(params.code ? { code: params.code } : { error: params.error ?? "OAUTH_FAILED" }).toString();
  reply.header("Cache-Control", "no-store").redirect(url.toString(), 302);
}

function callbackError(reply: FastifyReply, error: unknown): void {
  const code = error instanceof ApiError && /^[A-Z0-9_]+$/.test(error.code) ? error.code : "OAUTH_FAILED";
  callbackRedirect(reply, { error: code });
}

export function registerOAuthRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { limiter, rate } = deps;
  // OAuth is browser-facing, so reject an unsafe deployment before accepting traffic.
  assertOAuthWebUrlAllowed();

  app.get("/v1/auth/oauth/:provider/start", async (request, reply) => {
    const { provider } = request.params as { provider: string };
    const cfg = requireProvider(provider);
    rate.guardResult(reply, limiter.login(request.ip, `oauth-start:${cfg.name}`), 30);
    const creds = oauthClientCredentials(cfg);
    if (!creds) throw new ApiError(503, "OAUTH_NOT_CONFIGURED", "This identity provider is not configured.");

    const { verifier, challenge } = pkcePair();
    const state = createState(cfg.name, verifier);
    const redirectUri = callbackUrl(cfg.name, env.publicApiUrl);
    const location = authorizeUrl(cfg, {
      clientId: creds.clientId,
      redirectUri,
      state,
      codeChallenge: challenge,
    });
    reply.redirect(location, 302);
  });

  app.get("/v1/auth/oauth/:provider/callback", async (request, reply) => {
    const { provider } = request.params as { provider: string };
    const cfg = requireProvider(provider);
    try {
      rate.guardResult(reply, limiter.login(request.ip, `oauth-callback:${cfg.name}`), 30);
      const query = request.query as Record<string, unknown>;
      // Provider error descriptions are deliberately ignored; only a fixed local code is exposed.
      if (typeof query.error === "string") {
        throw unauthorized("OAUTH_PROVIDER_DENIED", "The identity provider did not authorize sign-in.");
      }
      if (typeof query.code !== "string" || !query.code || typeof query.state !== "string" || !query.state
        || query.code.length > 4096 || query.state.length > 4096) {
        throw badRequest("OAUTH_CALLBACK_INVALID", "The identity provider callback is invalid.");
      }
      const verifier = consumeState(query.state, cfg.name);
      if (!verifier) throw unauthorized("OAUTH_STATE_INVALID", "The sign-in state is invalid or expired.");

      const creds = oauthClientCredentials(cfg);
      if (!creds) throw new ApiError(503, "OAUTH_NOT_CONFIGURED", "This identity provider is not configured.");
      const redirectUri = callbackUrl(cfg.name, env.publicApiUrl);
      const accessToken = await exchangeCode(cfg, creds, query.code, redirectUri, verifier);
      const profile = await fetchProfile(cfg, accessToken);
      if (!profile.subject) {
        throw unauthorized("OAUTH_SUBJECT_INVALID", "The identity provider returned an invalid account identifier.");
      }
      const email = profile.email?.trim().toLowerCase() ?? "";
      if (!profile.emailVerified || !email || email.length > 254) {
        throw unauthorized("OAUTH_EMAIL_UNVERIFIED", "A verified email address is required to sign in.");
      }

      const session = await completeUserLogin(deps, request, {
        email,
        displayName: profile.displayName ?? undefined,
        idpSubject: `${cfg.name}:${profile.subject}`,
        action: "auth.oauth_login",
        metadata: { provider: cfg.name },
      });
      callbackRedirect(reply, { code: createLoginCode(session) });
    } catch (error) {
      callbackError(reply, error);
    }
  });

  app.post("/v1/auth/oauth/exchange", async (request, reply) => {
    rate.guardResult(reply, limiter.login(request.ip, "oauth-exchange"), 30);
    const { code } = parseBody(oauthExchangeSchema, request.body);
    const session = consumeLoginCode<Awaited<ReturnType<typeof completeUserLogin>>>(code);
    if (!session) throw unauthorized("OAUTH_EXCHANGE_CODE_INVALID", "The sign-in code is invalid or expired.");
    reply.header("Cache-Control", "no-store").send(session);
  });
}

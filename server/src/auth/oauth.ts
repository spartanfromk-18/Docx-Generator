/**
 * OAuth 2.0 authorization-code flow with PKCE (S256) + state for GitHub and Google.
 *
 * Security properties:
 * - `state` is single-use, TTL 10 min, bound to the provider, and stored server-side with the
 *   PKCE verifier (in-memory; this deployment is a single API instance).
 * - `code_verifier` never leaves the server; the provider sees only the S256 challenge.
 * - A verified email is REQUIRED (GitHub: primary+verified entry of /user/emails; Google:
 *   email_verified claim of the userinfo endpoint). Unverified emails are rejected.
 * - Accounts are linked by verified email: an existing user with that email is signed in
 *   instead of creating a duplicate account.
 * - Sessions cross the browser boundary only as a single-use, 60-second code in the URL fragment.
 *   Both in-memory stores require a single API instance.
 *
 * Provider endpoints are overridable via env (OAUTH_<PROVIDER>_*_URL) so tests can point them
 * at a mocked provider and CI never depends on GitHub/Google.
 */
import { createHash, randomBytes } from "node:crypto";
import { unauthorized } from "../errors.js";

export type OAuthProviderName = "github" | "google";

export interface OAuthProviderConfig {
  name: OAuthProviderName;
  clientIdEnv: string;
  clientSecretEnv: string;
  authorizeUrlEnv: string;
  tokenUrlEnv: string;
  profileUrlEnv: string;
  emailsUrlEnv: string; // github only
  scope: string;
  defaults: { authorize: string; token: string; profile: string; emails: string };
}

export const OAUTH_PROVIDERS: Record<OAuthProviderName, OAuthProviderConfig> = {
  github: {
    name: "github",
    clientIdEnv: "GITHUB_CLIENT_ID",
    clientSecretEnv: "GITHUB_CLIENT_SECRET",
    authorizeUrlEnv: "OAUTH_GITHUB_AUTHORIZE_URL",
    tokenUrlEnv: "OAUTH_GITHUB_TOKEN_URL",
    profileUrlEnv: "OAUTH_GITHUB_USER_URL",
    emailsUrlEnv: "OAUTH_GITHUB_EMAILS_URL",
    scope: "read:user user:email",
    defaults: {
      authorize: "https://github.com/login/oauth/authorize",
      token: "https://github.com/login/oauth/access_token",
      profile: "https://api.github.com/user",
      emails: "https://api.github.com/user/emails",
    },
  },
  google: {
    name: "google",
    clientIdEnv: "GOOGLE_CLIENT_ID",
    clientSecretEnv: "GOOGLE_CLIENT_SECRET",
    authorizeUrlEnv: "OAUTH_GOOGLE_AUTHORIZE_URL",
    tokenUrlEnv: "OAUTH_GOOGLE_TOKEN_URL",
    profileUrlEnv: "OAUTH_GOOGLE_USERINFO_URL",
    emailsUrlEnv: "",
    scope: "openid email profile",
    defaults: {
      authorize: "https://accounts.google.com/o/oauth2/v2/auth",
      token: "https://oauth2.googleapis.com/token",
      profile: "https://openidconnect.googleapis.com/v1/userinfo",
      emails: "",
    },
  },
};

export const OAUTH_FETCH_TIMEOUT_MS = 10_000;
export const OAUTH_STATE_TTL_MS = 10 * 60_000;
export const OAUTH_LOGIN_CODE_TTL_MS = 60_000;

export function envStr(name: string, fallback = ""): string {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

export function providerConfig(name: string): OAuthProviderConfig | null {
  return (OAUTH_PROVIDERS as Record<string, OAuthProviderConfig>)[name] ?? null;
}

/** Client credentials read at request time (tests set env before createApp). */
export function oauthClientCredentials(cfg: OAuthProviderConfig): { clientId: string; clientSecret: string } | null {
  const clientId = envStr(cfg.clientIdEnv);
  const clientSecret = envStr(cfg.clientSecretEnv);
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

export function authorizeUrl(cfg: OAuthProviderConfig, params: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  extra?: Record<string, string>;
}): string {
  const url = new URL(envStr(cfg.authorizeUrlEnv, cfg.defaults.authorize));
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", cfg.scope);
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  for (const [k, v] of Object.entries(params.extra ?? {})) url.searchParams.set(k, v);
  return url.toString();
}

export function callbackUrl(provider: string, baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/v1/auth/oauth/${provider}/callback`;
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

// ===== in-memory, single-use stores (single API instance only) =====
interface StateEntry {
  provider: OAuthProviderName;
  verifier: string;
  exp: number;
}
interface LoginCodeEntry {
  session: unknown;
  exp: number;
}
const states = new Map<string, StateEntry>();
const loginCodes = new Map<string, LoginCodeEntry>();

function sweepExpiredStates(): void {
  const now = Date.now();
  for (const [k, v] of states) if (v.exp <= now) states.delete(k);
  for (const [k, v] of loginCodes) if (v.exp <= now) loginCodes.delete(k);
}

export function createState(provider: OAuthProviderName, verifier: string): string {
  if (states.size > 10_000) sweepExpiredStates();
  const state = randomBytes(24).toString("base64url");
  states.set(state, { provider, verifier, exp: Date.now() + OAUTH_STATE_TTL_MS });
  return state;
}

/** Single-use: the entry is deleted on first read, even if it turns out invalid. */
export function consumeState(state: string, provider: OAuthProviderName): string | null {
  const entry = states.get(state);
  if (!entry) return null;
  states.delete(state);
  if (entry.exp <= Date.now() || entry.provider !== provider) return null;
  return entry.verifier;
}

/** The session stays server-side; only this opaque, single-use code enters the URL fragment. */
export function createLoginCode<T>(session: T): string {
  if (loginCodes.size > 10_000) sweepExpiredStates();
  const code = randomBytes(32).toString("base64url");
  loginCodes.set(code, { session, exp: Date.now() + OAUTH_LOGIN_CODE_TTL_MS });
  return code;
}

/** A code is consumed on every lookup, including an expired or otherwise invalid attempt. */
export function consumeLoginCode<T>(code: string): T | null {
  const entry = loginCodes.get(code);
  if (!entry) return null;
  loginCodes.delete(code);
  if (entry.exp <= Date.now()) return null;
  return entry.session as T;
}

// ===== token exchange + profile (all provider fetches have a 10-second timeout) =====

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

async function responseJson(res: Response, failureCode: string): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    throw unauthorized(failureCode, "The identity provider returned an invalid response.");
  }
}

export async function exchangeCode(
  cfg: OAuthProviderConfig,
  creds: { clientId: string; clientSecret: string },
  code: string,
  redirectUri: string,
  verifier: string,
): Promise<string> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    code_verifier: verifier,
  });
  let res: Response;
  try {
    res = await fetch(envStr(cfg.tokenUrlEnv, cfg.defaults.token), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: body.toString(),
      signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
    });
  } catch {
    throw unauthorized("OAUTH_PROVIDER_UNREACHABLE", "The identity provider could not be reached.");
  }
  const payload = record(await responseJson(res, "OAUTH_CODE_EXCHANGE_FAILED"));
  if (!res.ok || !payload || typeof payload.access_token !== "string" || !payload.access_token) {
    // Never echo provider error descriptions or response bodies to the browser.
    throw unauthorized("OAUTH_CODE_EXCHANGE_FAILED", "The authorization code could not be exchanged.");
  }
  return payload.access_token;
}

export interface OAuthProfile {
  subject: string;
  email: string | null;
  emailVerified: boolean;
  displayName: string | null;
}

async function getJson(url: string, headers: Record<string, string>): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS) });
  } catch {
    throw unauthorized("OAUTH_PROVIDER_UNREACHABLE", "The identity provider could not be reached.");
  }
  const payload = await responseJson(res, "OAUTH_PROVIDER_INVALID_RESPONSE");
  if (!res.ok) {
    throw unauthorized("OAUTH_PROFILE_FAILED", "The identity provider profile could not be loaded.");
  }
  return payload;
}

function githubSubject(value: unknown): string {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9]\d*$/.test(value)) return value;
  return "";
}

/**
 * Fetch the provider profile. GitHub: /user + /user/emails; ONLY an entry that is BOTH
 * primary and verified is accepted, with no public-email or other-email fallback. Its subject
 * is exclusively the numeric GitHub id (never login). Google: userinfo sub + email_verified.
 */
export async function fetchProfile(cfg: OAuthProviderConfig, accessToken: string): Promise<OAuthProfile> {
  if (cfg.name === "github") {
    const authHeaders = {
      authorization: `Bearer ${accessToken}`,
      "user-agent": "specforge-api",
      accept: "application/vnd.github+json",
    };
    const user = record(await getJson(envStr(cfg.profileUrlEnv, cfg.defaults.profile), authHeaders));
    if (!user) throw unauthorized("OAUTH_PROFILE_INVALID", "The identity provider returned an invalid profile.");
    const subject = githubSubject(user.id);
    const displayName = typeof user.name === "string" && user.name
      ? user.name
      : (typeof user.login === "string" ? user.login : null);
    const raw = await getJson(envStr(cfg.emailsUrlEnv, cfg.defaults.emails), authHeaders);
    const emails = Array.isArray(raw) ? raw : [];
    const primaryVerified = emails.find((entry) => {
      const email = record(entry);
      return email?.primary === true && email.verified === true
        && typeof email.email === "string" && Boolean(email.email.trim());
    });
    const chosen = record(primaryVerified);
    return {
      subject,
      email: typeof chosen?.email === "string" ? chosen.email : null,
      emailVerified: Boolean(chosen),
      displayName,
    };
  }

  const info = record(await getJson(envStr(cfg.profileUrlEnv, cfg.defaults.profile), {
    authorization: `Bearer ${accessToken}`,
    accept: "application/json",
  }));
  if (!info) throw unauthorized("OAUTH_PROFILE_INVALID", "The identity provider returned an invalid profile.");
  const email = typeof info.email === "string" ? info.email : null;
  const verified = info.email_verified === true || info.email_verified === "true";
  return {
    subject: typeof info.sub === "string" ? info.sub.trim() : "",
    email,
    emailVerified: verified && Boolean(email?.trim()),
    displayName: typeof info.name === "string" && info.name ? info.name : null,
  };
}

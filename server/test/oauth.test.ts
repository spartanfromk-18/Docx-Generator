/** R4 OAuth integration tests with a local mocked GitHub/Google provider (no real provider calls). */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyRequest } from "fastify";
import type { RouteDeps } from "../src/routes/deps.ts";

const RUN = Math.random().toString(36).slice(2, 10);
const WEB_URL = "https://app.specforge.test";
const PUBLIC_API_URL = "https://api.specforge.test";
process.env.PUBLIC_API_URL = PUBLIC_API_URL;
process.env.WEB_URL = WEB_URL;
process.env.CORS_ORIGIN = WEB_URL;
process.env.GITHUB_CLIENT_ID = "github-test-client";
process.env.GITHUB_CLIENT_SECRET = "github-test-secret";
process.env.GOOGLE_CLIENT_ID = "google-test-client";
process.env.GOOGLE_CLIENT_SECRET = "google-test-secret";

// env.ts is intentionally imported only after trusted public URLs are configured.
const { createApp } = await import("../src/index.ts");
const { completeUserLogin } = await import("../src/routes/session.ts");
const {
  OAUTH_FETCH_TIMEOUT_MS,
  OAUTH_LOGIN_CODE_TTL_MS,
  OAUTH_STATE_TTL_MS,
} = await import("../src/auth/oauth.ts");
const { env } = await import("../src/env.ts");
const { assertOAuthWebUrlAllowed } = await import("../src/routes/oauth.ts");

let app: Awaited<ReturnType<typeof createApp>>["app"];
let repo: Awaited<ReturnType<typeof createApp>>["repo"];
let engine: Awaited<ReturnType<typeof createApp>>["engine"];
let provider: Server;
let providerBase = "";
let anonSeq = 0;

type ProviderName = "github" | "google";
let githubUser: Record<string, unknown>;
let githubEmails: unknown;
let googleInfo: Record<string, unknown>;
let behavior: { down: boolean; tokenStatus: number; profileStatus: number };
let tokenRequests: { provider: ProviderName; body: URLSearchParams }[];

function resetProvider(): void {
  githubUser = {
    id: 1234567,
    login: "octo-test",
    name: "Octo Test",
    email: `public-${RUN}@example.com`,
  };
  githubEmails = [{ email: `github-${RUN}@example.com`, primary: true, verified: true }];
  googleInfo = {
    sub: `google-subject-${RUN}`,
    email: `google-${RUN}@example.com`,
    email_verified: true,
    name: "Google Test",
  };
  behavior = { down: false, tokenStatus: 200, profileStatus: 200 };
  tokenRequests = [];
  // No sign-up cap for these tests. MAX_USERS=0 now means "sign-ups closed"
  // (the emergency switch), so "unlimited" is expressed by leaving it unset.
  delete process.env.MAX_USERS;
  process.env.NODE_ENV = "development";
  delete process.env.SPECFORGE_ENABLE_DEV_LOGIN;
}

function json(res: import("node:http").ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

async function mockProviderRequest(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
  const path = req.url ?? "";
  if (behavior.down) {
    req.socket.destroy();
    return;
  }
  const providerName = path.startsWith("/github/") ? "github" : path.startsWith("/google/") ? "google" : null;
  if (!providerName) {
    json(res, 404, { error: "unknown mock route" });
    return;
  }
  if (path === `/${providerName}/token`) {
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    tokenRequests.push({ provider: providerName, body: new URLSearchParams(raw) });
    if (behavior.tokenStatus !== 200) {
      json(res, behavior.tokenStatus, { error: "provider-secret-token-text", error_description: "do not echo this" });
      return;
    }
    json(res, 200, { access_token: `${providerName}-provider-access-token`, token_type: "bearer" });
    return;
  }
  if (behavior.profileStatus !== 200) {
    json(res, behavior.profileStatus, { error: "provider-secret-profile-text" });
    return;
  }
  if (path === "/github/user") {
    json(res, 200, githubUser);
    return;
  }
  if (path === "/github/emails") {
    json(res, 200, githubEmails);
    return;
  }
  if (path === "/google/userinfo") {
    json(res, 200, googleInfo);
    return;
  }
  json(res, 404, { error: "unknown mock route" });
}

function anonHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { ...extra };
}

let remoteSeq = 0; // kept separate from the general anonymous test headers

function uniqueRemote(): string {
  remoteSeq += 1;
  return `203.0.113.${(remoteSeq % 250) + 1}`;
}

async function start(providerName: ProviderName, remoteAddress = uniqueRemote()) {
  const res = await app.inject({
    method: "GET",
    remoteAddress,
    url: `/v1/auth/oauth/${providerName}/start`,
    headers: anonHeaders({ host: "attacker-controlled.invalid" }),
  });
  assert.equal(res.statusCode, 302, res.body);
  const location = new URL(res.headers.location as string);
  assert.equal(location.origin, providerBase);
  return { res, location, state: location.searchParams.get("state") as string };
}

async function callback(providerName: ProviderName, state: string, code = "provider-authorization-code", remoteAddress = uniqueRemote()) {
  return app.inject({
    method: "GET",
    remoteAddress,
    url: `/v1/auth/oauth/${providerName}/callback?${new URLSearchParams({ state, code })}`,
    headers: anonHeaders(),
  });
}

function callbackFragment(res: { statusCode: number; headers: Record<string, unknown>; body: string }): URLSearchParams {
  assert.equal(res.statusCode, 302, res.body);
  const location = new URL(res.headers.location as string);
  assert.equal(location.origin, WEB_URL);
  assert.equal(location.pathname, "/auth/callback");
  assert.equal(location.search, "", "no handoff data in the query string");
  const serialized = location.toString();
  assert.ok(!serialized.includes("provider-access-token"), "provider token never enters the browser URL");
  assert.ok(!serialized.includes("access_token") && !serialized.includes("refresh_token"), "session tokens never enter the URL");
  return new URLSearchParams(location.hash.replace(/^#/, ""));
}

function callbackError(res: { statusCode: number; headers: Record<string, unknown>; body: string }): string {
  const fragment = callbackFragment(res);
  assert.ok(fragment.get("error"), res.body);
  assert.equal(fragment.get("code"), null);
  return fragment.get("error") as string;
}

async function exchange(callbackRes: { statusCode: number; headers: Record<string, unknown>; body: string }, remoteAddress = uniqueRemote()) {
  const code = callbackFragment(callbackRes).get("code");
  assert.ok(code, "callback returns a one-time code in the fragment");
  return app.inject({
    method: "POST",
    remoteAddress,
    url: "/v1/auth/oauth/exchange",
    headers: anonHeaders({ "content-type": "application/json" }),
    payload: JSON.stringify({ code }),
  });
}

async function completeOAuth(providerName: ProviderName) {
  const { state } = await start(providerName);
  const callbackRes = await callback(providerName, state);
  const exchangeRes = await exchange(callbackRes);
  assert.equal(exchangeRes.statusCode, 200, exchangeRes.body);
  return { session: exchangeRes.json(), callbackRes, code: callbackFragment(callbackRes).get("code") as string };
}

async function devLogin(email: string) {
  const res = await app.inject({
    method: "POST",
    remoteAddress: uniqueRemote(),
    url: "/v1/auth/dev-login",
    headers: anonHeaders({ "content-type": "application/json" }),
    payload: JSON.stringify({ email, display_name: "Linked User" }),
  });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
}

function fakeRequest(): FastifyRequest {
  return { ip: "127.0.0.1", headers: { host: "api.specforge.test", "user-agent": "oauth-test" } } as FastifyRequest;
}

before(async () => {
  resetProvider();
  provider = createServer((req, res) => {
    void mockProviderRequest(req, res).catch(() => json(res, 500, { error: "mock failure" }));
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  providerBase = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  process.env.OAUTH_GITHUB_AUTHORIZE_URL = `${providerBase}/github/authorize`;
  process.env.OAUTH_GITHUB_TOKEN_URL = `${providerBase}/github/token`;
  process.env.OAUTH_GITHUB_USER_URL = `${providerBase}/github/user`;
  process.env.OAUTH_GITHUB_EMAILS_URL = `${providerBase}/github/emails`;
  process.env.OAUTH_GOOGLE_AUTHORIZE_URL = `${providerBase}/google/authorize`;
  process.env.OAUTH_GOOGLE_TOKEN_URL = `${providerBase}/google/token`;
  process.env.OAUTH_GOOGLE_USERINFO_URL = `${providerBase}/google/userinfo`;
  ({ app, repo, engine } = await createApp());
});

beforeEach(() => resetProvider());

after(async () => {
  try { await app.close(); } catch { /* best effort */ }
  try { await repo.close(); } catch { /* best effort */ }
  try { await engine.stop(); } catch { /* best effort */ }
  if (provider) {
    provider.closeAllConnections();
    await new Promise<void>((resolve) => provider.close(() => resolve()));
  }
  delete process.env.MAX_USERS;
  delete process.env.SPECFORGE_ENABLE_DEV_LOGIN;
});

describe("OAuth happy paths and trusted redirects", () => {
  it("signs in with GitHub using numeric id, primary+verified email, PKCE S256, and config redirect URIs", async () => {
    const { state, location } = await start("github");
    assert.ok(state.length >= 32);
    assert.equal(location.searchParams.get("client_id"), "github-test-client");
    assert.equal(location.searchParams.get("redirect_uri"), `${PUBLIC_API_URL}/v1/auth/oauth/github/callback`);
    assert.equal(location.searchParams.get("code_challenge_method"), "S256");
    const challenge = location.searchParams.get("code_challenge");
    assert.ok(challenge);

    const callbackRes = await callback("github", state);
    const exchangeRes = await exchange(callbackRes);
    assert.equal(exchangeRes.statusCode, 200, exchangeRes.body);
    const session = exchangeRes.json();
    assert.equal(session.user.email, `github-${RUN}@example.com`);
    assert.ok(session.access_token.startsWith("eyJ"));
    assert.ok(session.refresh_token.startsWith("eyJ"));

    assert.equal(tokenRequests.length, 1);
    const tokenBody = tokenRequests[0].body;
    assert.equal(tokenBody.get("code"), "provider-authorization-code");
    assert.equal(tokenBody.get("client_id"), "github-test-client");
    assert.equal(tokenBody.get("client_secret"), "github-test-secret");
    assert.equal(tokenBody.get("redirect_uri"), `${PUBLIC_API_URL}/v1/auth/oauth/github/callback`);
    const verifier = tokenBody.get("code_verifier") as string;
    assert.ok(verifier);
    assert.equal(createHash("sha256").update(verifier).digest("base64url"), challenge);

    const user = await repo.findUserByEmail(session.user.email);
    assert.equal(user?.idp_subject, "github:1234567");
    assert.equal(Number((await repo.getCreditAccount(session.org.id)).balance), 3);
    assert.equal(OAUTH_FETCH_TIMEOUT_MS, 10_000, "all provider fetch calls use the 10-second timeout constant");
  });

  it("signs in with Google and returns a usable session", async () => {
    const { session } = await completeOAuth("google");
    assert.equal(session.user.email, `google-${RUN}@example.com`);
    const user = await repo.findUserByEmail(session.user.email);
    assert.equal(user?.idp_subject, `google:google-subject-${RUN}`);
    const me = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: { authorization: `Bearer ${session.access_token}` },
    });
    assert.equal(me.statusCode, 200, me.body);
    assert.equal(me.json().id, session.user.id);
    assert.equal(Number((await repo.getCreditAccount(session.org.id)).balance), 3);
  });

  it("rejects WEB_URL when it does not match an allowed CORS origin", () => {
    const mutableEnv = env as unknown as { webUrl: string };
    const original = mutableEnv.webUrl;
    try {
      mutableEnv.webUrl = "https://not-allowed.specforge.test";
      assert.throws(() => assertOAuthWebUrlAllowed(), /WEB_URL must match an allowed CORS_ORIGIN/);
    } finally {
      mutableEnv.webUrl = original;
    }
  });
});

describe("state and one-time exchange-code protections", () => {
  it("rejects replayed state", async () => {
    const { state } = await start("github");
    const first = await callback("github", state);
    assert.ok(callbackFragment(first).get("code"));
    assert.equal(callbackError(await callback("github", state)), "OAUTH_STATE_INVALID");
  });

  it("rejects expired state", async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const { state } = await start("github");
    now += OAUTH_STATE_TTL_MS;
    assert.equal(callbackError(await callback("github", state)), "OAUTH_STATE_INVALID");
  });

  it("rejects wrong-provider state and consumes it", async () => {
    const { state } = await start("github");
    assert.equal(callbackError(await callback("google", state)), "OAUTH_STATE_INVALID");
    assert.equal(tokenRequests.length, 0, "wrong-provider state fails before a token request");
    assert.equal(callbackError(await callback("github", state)), "OAUTH_STATE_INVALID");
  });

  it("rejects a bad exchange code", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/auth/oauth/exchange",
      headers: anonHeaders({ "content-type": "application/json" }),
      payload: JSON.stringify({ code: "not-a-real-one-time-code-1234567890" }),
    });
    assert.equal(res.statusCode, 401, res.body);
    assert.equal(res.json().error.code, "OAUTH_EXCHANGE_CODE_INVALID");
  });

  it("makes the exchange code single-use", async () => {
    const { callbackRes, code } = await completeOAuth("github");
    assert.ok(code);
    const replay = await exchange(callbackRes);
    assert.equal(replay.statusCode, 401, replay.body);
    assert.equal(replay.json().error.code, "OAUTH_EXCHANGE_CODE_INVALID");
  });

  it("expires the exchange code after 60 seconds", async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const { state } = await start("github");
    const callbackRes = await callback("github", state);
    assert.ok(callbackFragment(callbackRes).get("code"));
    now += OAUTH_LOGIN_CODE_TTL_MS;
    const res = await exchange(callbackRes);
    assert.equal(res.statusCode, 401, res.body);
    assert.equal(res.json().error.code, "OAUTH_EXCHANGE_CODE_INVALID");
  });
});

describe("OAuth login-class rate limiting", () => {
  it("rate-limits repeated starts per client IP, matching login routes", async () => {
    const remoteAddress = uniqueRemote();
    for (let i = 0; i < 5; i++) await start("github", remoteAddress);
    const limited = await app.inject({
      method: "GET",
      remoteAddress,
      url: "/v1/auth/oauth/github/start",
    });
    assert.equal(limited.statusCode, 429, limited.body);
    assert.equal(limited.json().error.code, "RATE_LIMITED");
  });

  it("rate-limits repeated callbacks and exchange attempts per client IP", async () => {
    const remoteAddress = uniqueRemote();
    for (let i = 0; i < 5; i++) {
      const res = await callback("github", `not-a-valid-state-${i}`, "provider-authorization-code", remoteAddress);
      assert.equal(res.statusCode, 302, res.body); // invalid state redirects but consumes the attempt
    }
    const limited = await callback("github", "not-a-valid-state-final", "provider-authorization-code", remoteAddress);
    assert.equal(callbackError(limited), "RATE_LIMITED");

    for (let i = 0; i < 5; i++) {
      const res = await app.inject({
        method: "POST",
        remoteAddress,
        url: "/v1/auth/oauth/exchange",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ code: `not-a-real-one-time-code-${i}` }),
      });
      assert.equal(res.statusCode, 401, res.body);
    }
    const limitedExchange = await app.inject({
      method: "POST",
      remoteAddress,
      url: "/v1/auth/oauth/exchange",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ code: "not-a-real-one-time-code-final" }),
    });
    assert.equal(limitedExchange.statusCode, 429, limitedExchange.body);
    assert.equal(limitedExchange.json().error.code, "RATE_LIMITED");
  });
});

describe("provider identity and failure handling", () => {
  it("rejects GitHub when no email entry is both primary and verified (no public/secondary fallback)", async () => {
    githubEmails = [
      { email: `secondary-${RUN}@example.com`, primary: false, verified: true },
      { email: `primary-unverified-${RUN}@example.com`, primary: true, verified: false },
    ];
    const beforeCount = await repo.countUsers();
    const { state } = await start("github");
    assert.equal(callbackError(await callback("github", state)), "OAUTH_EMAIL_UNVERIFIED");
    assert.equal(await repo.countUsers(), beforeCount);
    assert.equal(await repo.findUserByEmail(`public-${RUN}@example.com`), null);
  });

  it("rejects an unverified Google email", async () => {
    googleInfo.email_verified = false;
    const { state } = await start("google");
    assert.equal(callbackError(await callback("google", state)), "OAUTH_EMAIL_UNVERIFIED");
  });

  it("rejects an empty GitHub numeric id instead of falling back to login", async () => {
    const email = `invalid-subject-${RUN}@example.com`;
    githubUser.id = null;
    githubUser.login = "must-not-be-the-subject";
    githubEmails = [{ email, primary: true, verified: true }];
    const { state } = await start("github");
    assert.equal(callbackError(await callback("github", state)), "OAUTH_SUBJECT_INVALID");
    assert.equal(await repo.findUserByEmail(email), null);
  });

  it("handles a provider outage with a clean fixed error", async () => {
    behavior.down = true;
    const { state } = await start("github");
    const res = await callback("github", state);
    assert.equal(callbackError(res), "OAUTH_PROVIDER_UNREACHABLE");
    assert.ok(!((res.headers.location as string).includes("provider-secret")));
  });

  it("does not echo provider token or profile error text", async () => {
    behavior.tokenStatus = 400;
    const first = await start("github");
    const tokenRes = await callback("github", first.state);
    assert.equal(callbackError(tokenRes), "OAUTH_CODE_EXCHANGE_FAILED");
    assert.ok(!(tokenRes.headers.location as string).includes("provider-secret-token-text"));

    behavior.tokenStatus = 200;
    behavior.profileStatus = 500;
    const second = await start("github");
    const profileRes = await callback("github", second.state);
    assert.equal(callbackError(profileRes), "OAUTH_PROFILE_FAILED");
    assert.ok(!(profileRes.headers.location as string).includes("provider-secret-profile-text"));
  });
});

describe("account creation, linking, and login policy", () => {
  it("grants exactly 3 free credits once across repeated OAuth sign-ins", async () => {
    const first = await completeOAuth("github");
    const second = await completeOAuth("github");
    assert.equal(second.session.user.id, first.session.user.id);
    assert.equal(second.session.org.id, first.session.org.id);
    const account = await repo.getCreditAccount(first.session.org.id);
    assert.equal(Number(account.balance), 3);
    const ledger = await repo.listLedger(first.session.org.id, 100);
    assert.equal(ledger.filter((entry) => entry.ledger_key === `free:${first.session.user.id}`).length, 1);
  });

  it("links OAuth to an existing account by case-insensitive verified email", async () => {
    const email = `linked-${RUN}@example.com`;
    const existing = await devLogin(email);
    googleInfo = { ...googleInfo, sub: `new-google-${RUN}`, email: email.toUpperCase(), email_verified: true };
    const { session } = await completeOAuth("google");
    assert.equal(session.user.id, existing.user.id);
    assert.equal(session.org.id, existing.org.id);
    assert.equal(session.orgs.length, 1);
    assert.equal(Number((await repo.getCreditAccount(existing.org.id)).balance), 3);
  });

  it("keeps MAX_USERS sign-ups closed for new identities", async () => {
    await devLogin(`cap-existing-${RUN}@example.com`);
    googleInfo.email = `closed-${RUN}@example.com`;
    process.env.MAX_USERS = String(await repo.countUsers());
    const { state } = await start("google");
    assert.equal(callbackError(await callback("google", state)), "SIGNUPS_CLOSED");
    assert.equal(await repo.findUserByEmail(googleInfo.email as string), null);
  });

  it("recovers from a concurrent first-sign-in unique-email violation by re-reading", async () => {
    const email = `race-recovery-${RUN}@example.com`;
    const existing = await devLogin(email);
    const mutableRepo = repo as unknown as {
      findUserByEmail(email: string): Promise<unknown>;
      insertUser(user: unknown): Promise<unknown>;
    };
    const originalFind = mutableRepo.findUserByEmail.bind(repo);
    const originalInsert = mutableRepo.insertUser.bind(repo);
    let reads = 0;
    let inserts = 0;
    try {
      mutableRepo.findUserByEmail = async (value: string) => {
        reads++;
        return reads === 1 ? null : originalFind(value);
      };
      mutableRepo.insertUser = async () => {
        inserts++;
        const error = new Error('duplicate key value violates unique constraint "users_email_key"') as Error & {
          code?: string;
          constraint?: string;
        };
        error.code = "23505";
        error.constraint = "users_email_key";
        throw error;
      };
      const session = await completeUserLogin({ repo } as RouteDeps, fakeRequest(), {
        email,
        idpSubject: `github:race-recovery-${RUN}`,
        action: "auth.oauth_login",
      });
      assert.equal(session.user.id, existing.user.id);
      assert.equal(session.org.id, existing.org.id);
      assert.equal(inserts, 1);
      assert.ok(reads >= 2);
    } finally {
      mutableRepo.findUserByEmail = originalFind;
      mutableRepo.insertUser = originalInsert;
    }
  });

  it("serializes concurrent first logins into one user, workspace, and 3-credit grant", async () => {
    const email = `concurrent-${RUN}@example.com`;
    const deps = { repo } as RouteDeps;
    const opts = { email, idpSubject: `github:concurrent-${RUN}`, action: "auth.oauth_login" };
    const [first, second] = await Promise.all([
      completeUserLogin(deps, fakeRequest(), opts),
      completeUserLogin(deps, fakeRequest(), opts),
    ]);
    assert.equal(first.user.id, second.user.id);
    assert.equal(first.org.id, second.org.id);
    assert.equal((await repo.listOrgsForUser(first.user.id)).length, 1);
    assert.equal(Number((await repo.getCreditAccount(first.org.id)).balance), 3);
    const ledger = await repo.listLedger(first.org.id, 100);
    assert.equal(ledger.filter((entry) => entry.ledger_key === `free:${first.user.id}`).length, 1);
  });

  it("creates distinct personal workspaces for people sharing a display name", async () => {
    const deps = { repo } as RouteDeps;
    const emailA = `same-name-a-${RUN}@example.com`;
    const emailB = `same-name-b-${RUN}@example.com`;
    const [first, second] = await Promise.all([
      completeUserLogin(deps, fakeRequest(), { email: emailA, displayName: "Shared Display Name", idpSubject: `github:same-name-a-${RUN}`, action: "auth.oauth_login" }),
      completeUserLogin(deps, fakeRequest(), { email: emailB, displayName: "Shared Display Name", idpSubject: `github:same-name-b-${RUN}`, action: "auth.oauth_login" }),
    ]);
    assert.notEqual(first.org.id, second.org.id);
    assert.notEqual(first.org.slug, second.org.slug);
    assert.equal(first.orgs.length, 1);
    assert.equal(second.orgs.length, 1);
  });

  it("does not allow a soft-deleted user to sign in again", async () => {
    const email = `deleted-${RUN}@example.com`;
    const user = await repo.insertUser({
      id: crypto.randomUUID(),
      email,
      email_verified_at: new Date().toISOString(),
      display_name: "Deleted User",
      idp_subject: `dev:deleted-${RUN}`,
      locale: "en",
      risk_score: 0,
      free_credits_granted_at: null,
      deleted_at: null,
    });
    if (repo.kind === "memory") {
      user.deleted_at = new Date().toISOString();
    } else {
      const systemPool = (repo as unknown as { systemPool: { query(sql: string, params: unknown[]): Promise<unknown> } }).systemPool;
      await systemPool.query("UPDATE users SET deleted_at = now() WHERE id = $1", [user.id]);
    }
    googleInfo.email = email;
    const { state } = await start("google");
    assert.equal(callbackError(await callback("google", state)), "ACCOUNT_DISABLED");
  });

  it("disables dev-login in production even with the legacy override", async () => {
    process.env.NODE_ENV = "production";
    process.env.SPECFORGE_ENABLE_DEV_LOGIN = "1";
    const res = await app.inject({
      method: "POST",
      url: "/v1/auth/dev-login",
      headers: anonHeaders({ "content-type": "application/json" }),
      payload: JSON.stringify({ email: `prod-dev-${RUN}@example.com` }),
    });
    assert.equal(res.statusCode, 403, res.body);
    assert.equal(res.json().error.code, "DEV_LOGIN_DISABLED");
  });
});

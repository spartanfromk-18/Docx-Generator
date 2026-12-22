import { createPublicKey, type KeyObject } from "node:crypto";
import { SignJWT, generateKeyPair, jwtVerify } from "jose";
import type { JWK } from "jose";
import { env } from "../env.js";
import { ApiError, unauthorized } from "../errors.js";
import { randomToken } from "../util.js";
import { derivePublicJwk, importPrivateKeyFromBase64, type PublicJwk } from "./env-key.js";

/**
 * RS256 JWT signing per TRD 2.6: 15-minute access tokens with claims
 * { sub, org, role, plan, scope, jti }, plus 30-day refresh tokens.
 * The private key comes from JWT_PRIVATE_KEY_B64 (base64 of a PKCS8 PEM, see
 * scripts/gen-keys.mjs). Production refuses to start without it; elsewhere an
 * ephemeral in-memory key is generated. No key material is ever read from or
 * written to disk.
 */

let privateKey: KeyObject | null = null;
let publicKey: KeyObject | null = null;
let publicJwk: PublicJwk | null = null;
let kid = "";

interface AccessClaims {
  sub: string;
  org: string;
  role: string;
  plan: string;
  scope: string;
  jti: string;
  email?: string;
  typ: "access";
}
interface RefreshClaims {
  sub: string;
  org: string;
  jti: string;
  typ: "refresh";
}

async function ensureKeys(): Promise<void> {
  if (privateKey && publicKey && publicJwk) return;
  const fromEnv = env.jwtPrivateKeyB64;
  if (fromEnv) {
    // Throws a sanitized error (never includes key material) when invalid.
    privateKey = await importPrivateKeyFromBase64(fromEnv);
  } else if (env.nodeEnv === "production") {
    throw new Error(
      "JWT_PRIVATE_KEY_B64 is required in production (base64 of a PKCS8 PEM; generate one with scripts/gen-keys.mjs)",
    );
  } else {
    const generated = await generateKeyPair("RS256", { modulusLength: 2048 });
    privateKey = generated.privateKey as KeyObject;
  }
  publicKey = createPublicKey(privateKey);
  publicJwk = await derivePublicJwk(privateKey);
  kid = publicJwk.kid;
}

/** Fail-fast boot check: loads (or generates, outside production) the signing key. */
export async function assertAuthKeyConfig(): Promise<void> {
  await ensureKeys();
}

export async function getJwks(): Promise<{ keys: JWK[] }> {
  await ensureKeys();
  return { keys: [{ ...(publicJwk as PublicJwk) }] };
}

export async function signAccessToken(claims: Omit<AccessClaims, "typ" | "jti">): Promise<{ token: string; jti: string }> {
  await ensureKeys();
  const jti = randomToken(12);
  const token = await new SignJWT({ ...claims, typ: "access", jti })
    .setProtectedHeader({ alg: "RS256", kid })
    .setIssuedAt()
    .setIssuer("specforge")
    .setAudience("specforge-api")
    .setExpirationTime(`${env.accessTokenTtlSec}s`)
    .sign(privateKey!);
  return { token, jti };
}

export async function signRefreshToken(userId: string, orgId: string): Promise<string> {
  await ensureKeys();
  return new SignJWT({ sub: userId, org: orgId, jti: randomToken(12), typ: "refresh" })
    .setProtectedHeader({ alg: "RS256", kid })
    .setIssuedAt()
    .setIssuer("specforge")
    .setAudience("specforge-api")
    .setExpirationTime(`${env.refreshTokenTtlSec}s`)
    .sign(privateKey!);
}

export async function verifyAccessToken(token: string): Promise<AccessClaims> {
  await ensureKeys();
  try {
    const { payload } = await jwtVerify(token, publicKey!, {
      issuer: "specforge",
      audience: "specforge-api",
    });
    if (payload.typ !== "access") throw new Error("wrong token type");
    return payload as unknown as AccessClaims;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("exp") || msg.includes("timestamp check")) {
      throw new ApiError(401, "TOKEN_EXPIRED", "Access token expired.", null, true);
    }
    throw unauthorized("UNAUTHENTICATED", "Invalid access token.");
  }
}

export async function verifyRefreshToken(token: string): Promise<RefreshClaims> {
  await ensureKeys();
  try {
    const { payload } = await jwtVerify(token, publicKey!, {
      issuer: "specforge",
      audience: "specforge-api",
    });
    if (payload.typ !== "refresh") throw new Error("wrong token type");
    return payload as unknown as RefreshClaims;
  } catch {
    throw unauthorized("UNAUTHENTICATED", "Invalid refresh token.");
  }
}

export function decodeJwtExp(token: string): number | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: number };
    return typeof payload.exp === "number" ? payload.exp : null;
  } catch {
    return null;
  }
}

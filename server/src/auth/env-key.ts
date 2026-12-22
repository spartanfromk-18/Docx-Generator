/**
 * Load the RS256 private key from the JWT_PRIVATE_KEY_B64 environment value
 * (base64 of a PKCS8 PEM, as produced by scripts/gen-keys.mjs).
 * Error messages never include the value or any key material.
 */
import type { KeyObject } from "node:crypto";
import { importPKCS8 } from "jose";
import { decodeCanonicalBase64 } from "./base64.js";

const PEM_BODY_LINE_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function assertPem(pem: string): void {
  const lines = pem.split(/\r?\n/);
  if (lines[0] !== "-----BEGIN PRIVATE KEY-----") {
    throw new Error("JWT_PRIVATE_KEY_B64 does not contain a PKCS8 PEM private key");
  }
  if (lines[lines.length - 1] === "") lines.pop();
  if (lines[lines.length - 1] !== "-----END PRIVATE KEY-----") {
    throw new Error("JWT_PRIVATE_KEY_B64 does not contain a PKCS8 PEM private key");
  }
  const body = lines.slice(1, -1);
  if (body.length === 0) {
    throw new Error("JWT_PRIVATE_KEY_B64 does not contain a PKCS8 PEM private key");
  }
  for (const line of body) {
    if (!PEM_BODY_LINE_RE.test(line) || line.length % 4 !== 0) {
      throw new Error("JWT_PRIVATE_KEY_B64 does not contain a PKCS8 PEM private key");
    }
  }
}

export async function importPrivateKeyFromBase64(b64: string): Promise<KeyObject> {
  const der = decodeCanonicalBase64(b64, "JWT_PRIVATE_KEY_B64");
  const pem = der.toString("utf8");
  assertPem(pem);
  let key: unknown;
  try {
    key = await importPKCS8(pem, "RS256");
  } catch {
    throw new Error("JWT_PRIVATE_KEY_B64 does not contain a valid PKCS8 private key");
  }
  if ((key as KeyObject).asymmetricKeyType !== "rsa") {
    throw new Error("JWT_PRIVATE_KEY_B64 must contain an RSA private key");
  }
  return key as KeyObject;
}

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createPublicKey } from "node:crypto";
import { calculateJwkThumbprint, importJWK } from "jose";
import { derivePublicJwk, importPrivateKeyFromBase64 } from "../src/auth/env-key.js";

const { privateKey: rsaPem } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const VALID_B64 = Buffer.from(rsaPem, "utf8").toString("base64");

describe("importPrivateKeyFromBase64", () => {
  it("imports a PKCS8 RSA key produced by gen-keys.mjs format", async () => {
    const key = await importPrivateKeyFromBase64(VALID_B64);
    assert.equal(key.asymmetricKeyType, "rsa");
    assert.equal(key.asymmetricKeyDetails?.modulusLength, 2048);
    assert.ok(createPublicKey(key));
  });

  it("rejects non-base64 input without leaking the value", async () => {
    const bad = "not valid base64!!!";
    await assert.rejects(importPrivateKeyFromBase64(bad), (err: Error) => {
      assert.equal(err.message.includes(bad), false);
      return true;
    });
  });

  it("rejects base64 that is not a PEM", async () => {
    const b64 = Buffer.from("hello world, not a pem", "utf8").toString("base64");
    await assert.rejects(importPrivateKeyFromBase64(b64), /PKCS8 PEM/);
  });

  it("rejects base64 of a truncated PEM", async () => {
    const b64 = Buffer.from("-----BEGIN PRIVATE KEY-----\nQUJD\n", "utf8").toString("base64");
    await assert.rejects(importPrivateKeyFromBase64(b64), /PKCS8 PEM/);
  });

  it("rejects base64 of a valid but non-RSA key", async () => {
    const { privateKey: ecPem } = generateKeyPairSync("ec", {
      namedCurve: "P-256",
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const b64 = Buffer.from(ecPem, "utf8").toString("base64");
    await assert.rejects(importPrivateKeyFromBase64(b64), /RSA|PKCS8/);
  });

  it("rejects public-key PEMs presented as private keys", async () => {
    const { publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const b64 = Buffer.from(publicKey, "utf8").toString("base64");
    await assert.rejects(importPrivateKeyFromBase64(b64));
  });

  it("rejects well-formed PEM envelope whose DER is not a key", async () => {
    const fake = "-----BEGIN PRIVATE KEY-----\nQUI=\n-----END PRIVATE KEY-----\n";
    const b64 = Buffer.from(fake, "utf8").toString("base64");
    await assert.rejects(importPrivateKeyFromBase64(b64), /valid PKCS8/);
  });
});

describe("derivePublicJwk", () => {
  it("exposes public fields only, never private JWK members", async () => {
    const key = await importPrivateKeyFromBase64(VALID_B64);
    const jwk = await derivePublicJwk(key);
    assert.deepEqual(Object.keys(jwk).sort(), ["alg", "e", "kid", "kty", "n", "use"]);
    for (const priv of ["d", "p", "q", "dp", "dq", "qi", "oth"]) {
      assert.equal(priv in jwk, false, `private member ${priv} must not be present`);
    }
    assert.equal(jwk.kty, "RSA");
    assert.equal(jwk.alg, "RS256");
    assert.equal(jwk.use, "sig");
  });

  it("produces a stable kid equal to the RFC 7638 thumbprint of the public JWK", async () => {
    const key = await importPrivateKeyFromBase64(VALID_B64);
    const first = await derivePublicJwk(key);
    const second = await derivePublicJwk(key);
    assert.equal(first.kid, second.kid);
    const expected = await calculateJwkThumbprint({ kty: "RSA", n: first.n, e: first.e }, "sha256");
    assert.equal(first.kid, expected);
  });

  it("derived JWK imports cleanly and contains only public parameters", async () => {
    const key = await importPrivateKeyFromBase64(VALID_B64);
    const jwk = await derivePublicJwk(key);
    const imported = await importJWK(jwk, "RS256");
    assert.ok(imported);
  });
});

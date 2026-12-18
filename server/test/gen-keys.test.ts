import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createPrivateKey } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

describe("JWT key generation script", () => {
  it("prints one base64-encoded RS256 PKCS8 private key", () => {
    const stdout = execFileSync(
      process.execPath,
      [path.join(repositoryRoot, "scripts", "gen-keys.mjs")],
      { encoding: "utf8" },
    );
    const lines = stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, 1);
    const match = /^JWT_PRIVATE_KEY_B64=([A-Za-z0-9+/]+={0,2})$/.exec(lines[0]);
    assert.ok(match, "output must be a JWT_PRIVATE_KEY_B64 assignment");

    const pem = Buffer.from(match[1], "base64").toString("utf8");
    assert.match(pem, /^-----BEGIN PRIVATE KEY-----\n/);
    assert.match(pem, /-----END PRIVATE KEY-----\n?$/);
    assert.equal(stdout.includes(pem), false, "the raw PEM must not be printed");

    const key = createPrivateKey(pem);
    assert.equal(key.asymmetricKeyType, "rsa");
    assert.equal(key.asymmetricKeyDetails?.modulusLength, 2048);
  });
});

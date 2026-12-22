import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decodeCanonicalBase64 } from "../src/auth/base64.js";

const PEM = "-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----\n";
const CANONICAL = Buffer.from(PEM, "utf8").toString("base64");

describe("decodeCanonicalBase64", () => {
  it("decodes canonical base64", () => {
    assert.equal(decodeCanonicalBase64(CANONICAL, "JWT_PRIVATE_KEY_B64").toString("utf8"), PEM);
  });

  it("accepts unpadded-length multiples of 4 with == and = padding", () => {
    assert.equal(decodeCanonicalBase64("QQ==").toString("utf8"), "A");
    assert.equal(decodeCanonicalBase64("QUI=").toString("utf8"), "AB");
    assert.equal(decodeCanonicalBase64("QUJD").toString("utf8"), "ABC");
  });

  it("rejects whitespace anywhere", () => {
    for (const bad of ["QU JD", "QUJD\n", " QUJD", "QU\tJD", `QU\r\nJD`]) {
      assert.throws(() => decodeCanonicalBase64(bad, "JWT_PRIVATE_KEY_B64"), /whitespace|canonical/);
    }
  });

  it("rejects bad padding and non-canonical input", () => {
    for (const bad of ["QQ=", "Q===", "QU==JD==", "AB=C", "QUJ", "A", "====", "QUJ_"]) {
      assert.throws(() => decodeCanonicalBase64(bad, "JWT_PRIVATE_KEY_B64"));
    }
  });

  it("rejects base64url alphabet characters", () => {
    const b64url = Buffer.from([0xfb, 0xff, 0xbe]).toString("base64url");
    assert.throws(() => decodeCanonicalBase64(b64url, "JWT_PRIVATE_KEY_B64"));
  });

  it("rejects empty input", () => {
    assert.throws(() => decodeCanonicalBase64("", "JWT_PRIVATE_KEY_B64"));
  });

  it("never includes the input value in the error message", () => {
    const secretish = "c2VjcmV0LWRhdGE=";
    try {
      decodeCanonicalBase64(`${secretish}\n`, "JWT_PRIVATE_KEY_B64");
      assert.fail("should have thrown");
    } catch (err) {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes(secretish), false);
    }
  });
});

/**
 * Strict canonical base64 decoding for secrets supplied via environment.
 * Node's Buffer decoder is lenient (ignores whitespace, accepts base64url
 * alphabets and bad padding), so we validate the alphabet, length and
 * padding explicitly and round-trip to guarantee canonicity.
 * Error messages never include the input value.
 */

const CANONICAL_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function decodeCanonicalBase64(value: string, name = "value"): Buffer {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${name} must be a non-empty base64 string`);
  }
  if (value !== value.trim() || /\s/.test(value)) {
    throw new Error(`${name} must not contain whitespace`);
  }
  if (value.length % 4 !== 0) {
    throw new Error(`${name} has invalid base64 length`);
  }
  if (!CANONICAL_BASE64_RE.test(value)) {
    throw new Error(`${name} is not canonical base64`);
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) {
    throw new Error(`${name} is not canonical base64`);
  }
  return decoded;
}

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(serverRoot, "..");
const keysUrl = pathToFileURL(path.join(serverRoot, "src", "auth", "keys.js")).href;

function newKeyB64(): string {
    const { privateKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    return Buffer.from(privateKey, "utf8").toString("base64");
}

// env.ts reads process.env at import time, so each scenario runs in a fresh process.
function runLoader(script: string, overrides: Record<string, string | undefined>) {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.JWT_PRIVATE_KEY_B64;
    for (const [k, v] of Object.entries(overrides)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
    }
    return spawnSync(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", script],
        { cwd: serverRoot, env, encoding: "utf8", timeout: 60_000 },
    );
}

const FULL_FLOW = `
const m = await import(${JSON.stringify(keysUrl)});
await m.assertAuthKeyConfig();
const jwks = await m.getJwks();
const { token } = await m.signAccessToken({ sub: "u1", org: "o1", role: "owner", plan: "free", scope: "*" });
const claims = await m.verifyAccessToken(token);
const header = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString("utf8"));
console.log(JSON.stringify({ jwks, kid: header.kid, sub: claims.sub }));
`;

const PRIVATE_JWK_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"];

describe("JWT key loader (environment key)", () => {
    it("signs and verifies tokens with a key from JWT_PRIVATE_KEY_B64", () => {
        const res = runLoader(FULL_FLOW, { NODE_ENV: "production", JWT_PRIVATE_KEY_B64: newKeyB64() });
        assert.equal(res.status, 0, res.stderr);
        const out = JSON.parse(res.stdout.trim().split("\n").pop() as string);
        assert.equal(out.sub, "u1");
    });

    it("serves a public-only JWKS whose kid matches the token header and is stable across processes", () => {
        const b64 = newKeyB64();
        const run = () => {
            const res = runLoader(FULL_FLOW, { NODE_ENV: "production", JWT_PRIVATE_KEY_B64: b64 });
            assert.equal(res.status, 0, res.stderr);
            return JSON.parse(res.stdout.trim().split("\n").pop() as string);
        };
        const a = run();
        const b = run();
        assert.equal(a.jwks.keys.length, 1);
        const jwk = a.jwks.keys[0];
        for (const member of PRIVATE_JWK_MEMBERS) assert.equal(member in jwk, false, `JWKS leaks ${member}`);
        assert.equal(jwk.kty, "RSA");
        assert.equal(jwk.alg, "RS256");
        assert.equal(a.kid, jwk.kid);
        assert.equal(a.jwks.keys[0].kid, b.jwks.keys[0].kid, "kid must be stable for the same key");

        const other = runLoader(FULL_FLOW, { NODE_ENV: "production", JWT_PRIVATE_KEY_B64: newKeyB64() });
        assert.notEqual(JSON.parse(other.stdout.trim().split("\n").pop() as string).kid, a.kid);
    });

    it("refuses to start in production when JWT_PRIVATE_KEY_B64 is missing", () => {
        const res = runLoader(FULL_FLOW, { NODE_ENV: "production" });
        assert.notEqual(res.status, 0);
        assert.match(res.stderr, /JWT_PRIVATE_KEY_B64 is required in production/);
    });

    it("refuses to start in production when the key is invalid, without echoing it", () => {
        const secretLooking = "c2VjcmV0LW5vdC1hLWtleS12YWx1ZS0xMjM0NTY3ODkw";
        for (const bad of ["not base64 !!", secretLooking]) {
            const res = runLoader(FULL_FLOW, { NODE_ENV: "production", JWT_PRIVATE_KEY_B64: bad });
            assert.notEqual(res.status, 0);
            assert.match(res.stderr, /JWT_PRIVATE_KEY_B64/);
            assert.equal(res.stderr.includes(bad), false, "error output must not echo the configured value");
            assert.equal(res.stdout.includes(bad), false);
        }
    });

    it("generates an ephemeral key in development and writes nothing to disk", () => {
        const dataDir = mkdtempSync(path.join(os.tmpdir(), "specforge-keys-"));
        try {
            const res = runLoader(FULL_FLOW, { NODE_ENV: "development", SPECFORGE_DATA_DIR: dataDir });
            assert.equal(res.status, 0, res.stderr);
            assert.deepEqual(readdirSync(dataDir), [], "no key file may be written to the data directory");
        } finally {
            rmSync(dataDir, { recursive: true, force: true });
        }
    });

    it("does not print key material on a successful load", () => {
        const b64 = newKeyB64();
        const pem = Buffer.from(b64, "base64").toString("utf8");
        const res = runLoader(FULL_FLOW, { NODE_ENV: "production", JWT_PRIVATE_KEY_B64: b64 });
        assert.equal(res.status, 0, res.stderr);
        for (const stream of [res.stdout, res.stderr]) {
            assert.equal(stream.includes(b64), false);
            assert.equal(stream.includes("BEGIN PRIVATE KEY"), false);
            assert.equal(stream.includes(pem.split("\n")[1]), false);
        }
    });

    it("no source or script references the old jwt-keys.json file", () => {
        const offenders: string[] = [];
        const walk = (dir: string) => {
            for (const name of readdirSync(dir)) {
                if (name === "node_modules" || name === "dist") continue;
                const full = path.join(dir, name);
                if (statSync(full).isDirectory()) walk(full);
                else if (/\.(ts|mjs|js|jsx)$/.test(name) && readFileSync(full, "utf8").includes("jwt-keys")) {
                    offenders.push(path.relative(repoRoot, full));
                }
            }
        };
        walk(path.join(serverRoot, "src"));
        walk(path.join(repoRoot, "scripts"));
        assert.deepEqual(offenders, []);
    });
});
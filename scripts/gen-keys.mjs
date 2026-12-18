import { generateKeyPairSync } from "node:crypto";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const encoded = Buffer.from(privateKey, "utf8").toString("base64");
process.stdout.write(`JWT_PRIVATE_KEY_B64=${encoded}\n`);

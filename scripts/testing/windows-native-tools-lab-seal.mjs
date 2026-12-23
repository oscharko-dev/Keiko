// Seals one lab report for the lab's owner (#3897): AES-256-GCM under a fresh key, that key under
// the RSA key below. The hosted job's artifacts are public; the readings are for review first.
import { constants, createCipheriv, publicEncrypt, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";

const OWNER_KEY = `-----BEGIN PUBLIC KEY-----
MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEAnue5m33j5qVPQeJW/eJ8
K8ZsHEveAhmLIVBvnYNa1H0d89tQqf2D4Gzw0yyQcvp5UYZuvKbym+EWurGu3uoT
zOM5jnAQekeHYP50+prgNYUTqLMnqk8pwZHuIgV0YboGfxOZhWcM88LgbcKC10t3
ZPhy9nANfbKwTsfFULi4VQAcV5FHAOXdPFGpEBr/cPkrmT0FbwDplhVqrYCarS10
+mBRfcs1QG4oGbhfTZOC1MfDyL0t9ZA8DKFFZqHzFGedsv/60MeBFB87ZBx6oBvL
ckllq7ofJ9EjT+QmaqFBVPS3vCr5B4miQKHYQs5idykME8+Mb+T3mcCtpLYJl08h
98uzBD6FlG3SZlJHmN6ABT4QXoNH4qIr/S3v1qlZesfB14UupXxcaoM3sCW3Trwn
vHEKnZL2baaHn4IBZYdR3keqzVyJ71wQ6d4oextiw490wI4qi9Mdo0vb7KLS2CNc
fdwJEgXdOPNAHE2WMdM9kFqHBBNjACqxkn5a+aHyLWD9AgMBAAE=
-----END PUBLIC KEY-----
`;

// A third argument names the public key of another reader.
const [source, target, keyFile] = process.argv.slice(2);
const owner = keyFile === undefined ? OWNER_KEY : readFileSync(keyFile, "utf8");
const key = randomBytes(32);
const iv = randomBytes(12);
const cipher = createCipheriv("aes-256-gcm", key, iv);
const body = Buffer.concat([cipher.update(readFileSync(source)), cipher.final()]);
const wrapped = publicEncrypt(
  { key: owner, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
  key,
);
writeFileSync(
  target,
  JSON.stringify({
    key: wrapped.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    body: body.toString("base64"),
  }),
);
process.stdout.write("sealed\n");

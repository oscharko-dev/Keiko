import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { redactAskHumanFormState } from "@oscharko-dev/keiko-mcp";
import { isLocalProof, newLocalProof } from "./capabilities.js";

type Credential = "http" | "elicitation";

function read(db: DatabaseSync, purpose: Credential): string | undefined {
  const row = db.prepare("SELECT value FROM credentials WHERE purpose = ?").get(purpose);
  return typeof row?.value === "string" ? row.value : undefined;
}

function getOrCreate(db: DatabaseSync, purpose: Credential, issue: () => string): string {
  const existing = read(db, purpose);
  if (existing !== undefined) return existing;
  db.prepare("INSERT OR IGNORE INTO credentials (purpose, value) VALUES (?, ?)").run(
    purpose,
    issue(),
  );
  const persisted = read(db, purpose);
  if (persisted === undefined) throw new Error("Ask Human could not initialize its credential.");
  return persisted;
}

export function httpSecret(db: DatabaseSync): string {
  const secret = getOrCreate(db, "http", newLocalProof);
  if (!isLocalProof(secret)) throw new Error("Invalid Ask Human HTTP credential.");
  return secret;
}

export function rotateHttpSecret(db: DatabaseSync): string {
  const secret = newLocalProof();
  db.prepare(
    `
    INSERT INTO credentials (purpose, value) VALUES ('http', ?)
    ON CONFLICT (purpose) DO UPDATE SET value = excluded.value
  `,
  ).run(secret);
  return secret;
}

export function formSigningKey(db: DatabaseSync): Uint8Array {
  const credential = getOrCreate(db, "elicitation", () => randomBytes(32).toString("base64url"));
  const bytes = Buffer.from(credential, "base64url");
  if (bytes.length !== 32 || bytes.toString("base64url") !== credential)
    throw new Error("Invalid Ask Human form signing credential.");
  return bytes;
}

/** Reduce the standalone server's own transport credentials at the owner's credential floor. */
export function redactLocalProof(text: string): string {
  return redactAskHumanFormState(text).replace(/ah1_[A-Za-z0-9_-]{43}/gu, "[redacted]");
}

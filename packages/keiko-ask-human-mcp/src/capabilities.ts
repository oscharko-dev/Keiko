import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AskHumanFormTicket } from "@oscharko-dev/keiko-mcp";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { withAskHumanTransaction } from "./database.js";

const LINK_LIFETIME_MS = 10 * 60 * 1000;
const BROWSER_LIFETIME_MS = 30 * 60 * 1000;
const LOCAL_PROOF_PATTERN = /^ah1_[A-Za-z0-9_-]{43}$/u;

export type PageLinkRefusal = "used-link" | "expired-link";

export interface ServingProcess {
  readonly instance: string;
  readonly port: number;
}

interface Capability {
  readonly purpose: "link" | "browser" | "elicitation";
  readonly scope: string;
  readonly digest: string;
  readonly requestId: string;
  readonly expires: number;
  readonly verifier?: string;
}

export interface BrowserGrant {
  readonly route: string;
  readonly cookie: string;
  readonly requestId: string;
}

export function newLocalProof(): string {
  return `ah1_${randomBytes(32).toString("base64url")}`;
}

export function isLocalProof(text: string): boolean {
  return LOCAL_PROOF_PATTERN.test(text);
}

export function readServingProcess(db: DatabaseSync): ServingProcess | undefined {
  const row = db.prepare("SELECT instance, pid, port FROM serving_process WHERE slot = 1").get();
  if (
    typeof row?.instance !== "string" ||
    typeof row.port !== "number" ||
    typeof row.pid !== "number"
  )
    return undefined;
  // The stored process row can survive a crash. The terminal verifies the listener separately.
  return { instance: row.instance, port: row.port };
}

export function publishServingProcess(db: DatabaseSync, server: ServingProcess): void {
  withAskHumanTransaction(db, () => {
    db.exec("DELETE FROM capabilities WHERE purpose IN ('link', 'browser')");
    db.prepare(
      `
      INSERT INTO serving_process (slot, instance, pid, port) VALUES (1, ?, ?, ?)
      ON CONFLICT (slot) DO UPDATE SET instance = excluded.instance, pid = excluded.pid, port = excluded.port
    `,
    ).run(server.instance, process.pid, server.port);
  });
}

export function withdrawServingProcess(db: DatabaseSync, instance: string): void {
  withAskHumanTransaction(db, () => {
    db.prepare("DELETE FROM serving_process WHERE instance = ?").run(instance);
    db.prepare("DELETE FROM capabilities WHERE scope = ?").run(instance);
  });
}

function insert(db: DatabaseSync, capability: Capability): boolean {
  const { purpose, digest, scope, requestId, expires, verifier } = capability;
  const { changes } = db
    .prepare(
      `
    INSERT INTO capabilities (purpose, digest, scope, request_id, expires, verifier)
    SELECT ?, ?, ?, id, ?, ? FROM requests WHERE id = ? AND surface = 'standalone' AND settled = 0
  `,
    )
    .run(purpose, digest, scope, expires, verifier ?? null, requestId);
  return changes === 1;
}

function cleanOldCapabilities(db: DatabaseSync, now: number): void {
  db.prepare("DELETE FROM capabilities WHERE expires <= ?").run(now);
}

export function issuePageLink(
  db: DatabaseSync,
  process: ServingProcess,
  requestId: string,
  now: number,
): string | undefined {
  const token = newLocalProof();
  return withAskHumanTransaction(db, () => {
    const current = readServingProcess(db);
    if (current?.instance !== process.instance || current.port !== process.port) return undefined;
    cleanOldCapabilities(db, now);
    const issued = insert(db, {
      purpose: "link",
      digest: sha256Hex(token),
      scope: process.instance,
      requestId,
      expires: now + LINK_LIFETIME_MS,
    });
    return issued ? `http://127.0.0.1:${String(process.port)}/link/${token}` : undefined;
  });
}

function consumeLink(
  db: DatabaseSync,
  instance: string,
  token: string,
  now: number,
): { readonly requestId: string } | { readonly refusal: PageLinkRefusal } {
  const row = db
    .prepare(
      `
    DELETE FROM capabilities WHERE purpose = 'link' AND scope = ? AND digest = ?
    RETURNING request_id, expires
  `,
    )
    .get(instance, sha256Hex(token));
  if (typeof row?.request_id !== "string" || typeof row.expires !== "number")
    return { refusal: "used-link" };
  if (row.expires <= now) return { refusal: "expired-link" };
  return { requestId: row.request_id };
}

export function exchangePageLink(
  db: DatabaseSync,
  instance: string,
  token: string,
  now: number,
): BrowserGrant | { readonly refusal: PageLinkRefusal } {
  return withAskHumanTransaction(db, () => {
    const link = consumeLink(db, instance, token, now);
    if ("refusal" in link) return link;
    const route = newLocalProof();
    const cookie = newLocalProof();
    const created = insert(db, {
      purpose: "browser",
      digest: sha256Hex(route),
      verifier: sha256Hex(cookie),
      scope: instance,
      requestId: link.requestId,
      expires: now + BROWSER_LIFETIME_MS,
    });
    return created ? { route, cookie, requestId: link.requestId } : { refusal: "used-link" };
  });
}

export function browserRequestId(
  db: DatabaseSync,
  instance: string,
  route: string,
  cookie: string,
  now: number,
): string | undefined {
  const row = db
    .prepare(
      `
    SELECT request_id FROM capabilities
    WHERE purpose = 'browser' AND scope = ? AND digest = ? AND verifier = ? AND expires > ?
  `,
    )
    .get(instance, sha256Hex(route), sha256Hex(cookie), now);
  return typeof row?.request_id === "string" ? row.request_id : undefined;
}

export function issueFormTicket(
  db: DatabaseSync,
  ticket: AskHumanFormTicket,
  expires: number,
  now: number,
): boolean {
  return withAskHumanTransaction(db, () => {
    cleanOldCapabilities(db, now);
    return insert(db, {
      purpose: "elicitation",
      scope: ticket.argumentsDigest,
      digest: sha256Hex(ticket.nonce),
      requestId: ticket.requestId,
      expires,
    });
  });
}

export function claimFormTicket(
  db: DatabaseSync,
  ticket: AskHumanFormTicket,
  now: number,
): boolean {
  const { changes } = db
    .prepare(
      `
    DELETE FROM capabilities
    WHERE purpose = 'elicitation' AND digest = ? AND scope = ? AND request_id = ? AND expires > ?
  `,
    )
    .run(sha256Hex(ticket.nonce), ticket.argumentsDigest, ticket.requestId, now);
  return changes === 1;
}

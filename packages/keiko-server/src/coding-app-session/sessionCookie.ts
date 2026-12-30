// Session cookie serialization and reading for the authenticated app-session channel (ADR-0141 D4).
//
// The cookie is the only bearer. It is `HttpOnly` (unreadable by page script, so not extractable
// browser storage), `SameSite=Strict` (never sent cross-site), and scoped only to API surfaces that
// consume it. It is
// marked `Secure` only when the request arrived over TLS, because loopback HTTP — a browser-designated
// secure context — cannot carry a `Secure` cookie. The value never appears in a URL or any log.

import { isBrowserApprovalOrigin } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import type { IncomingMessage } from "node:http";

/** Cookie name for the app session. Kept stable so it can be cleared reliably. */
export const APP_SESSION_COOKIE_NAME = "keiko_coding_app_session";

/** Masks a session credential in pasted text, even when it has no Cookie header or name. */
export function redactAppSessionProof(text: string): string {
  return text.replaceAll(/sess_[a-f0-9]{24}\.[A-Za-z0-9_-]{43}/gu, "[REDACTED]");
}
/** Advisory browser hygiene only; server-side expiry in the registry is the authoritative bound. */
export const APP_SESSION_COOKIE_MAX_AGE_SECONDS = 12 * 60 * 60;
/**
 * Browser route scopes. The runtime endpoints share the loopback listener and receive no browser
 * cookie projection. Path is browser hygiene (RFC 6265 §8.6); the BFF verifies the bearer.
 */
export const APP_SESSION_COOKIE_PATH = "/api/coding-workbench";
export const APP_SESSION_GIT_COOKIE_PATH = "/api/git";
/** Where a window's renewal cookie is sent: pairing, proving a key and signing out. */
export const APP_SESSION_RENEWAL_COOKIE_PATH = "/api/coding-workbench/app-session";
export const APP_SESSION_FILES_COOKIE_PATH = "/api/files";
export const APP_SESSION_EDITOR_COOKIE_PATH = "/api/editor";
export const APP_SESSION_RUNTIME_COOKIE_PATH = "/api/runtime";
export const APP_SESSION_RUNS_COOKIE_PATH = "/api/runs";
export const APP_SESSION_WORKSPACES_COOKIE_PATH = "/api/workspaces";
export const APP_SESSION_DESKTOP_COOKIE_PATH = "/api/desktop/chat";
export const APP_SESSION_TASK_WORKSPACES_COOKIE_PATH = "/api/task-workspaces";
export const APP_SESSION_CLONE_COOKIE_PATH = "/api/repositories/clone";
export const APP_SESSION_SUPPORT_REPORT_COOKIE_PATH = "/api/diagnostics/report";
/** Explicit normal Chat activity consumes the existing session without requiring or minting one. */
export const APP_SESSION_GROUNDED_SEND_COOKIE_PATH = "/api/chats/messages/grounded";
/** Private library and per-chat selection require the existing paired app-session bearer. */
export const APP_SESSION_SKILLS_COOKIE_PATH = "/api/skills";
export const APP_SESSION_SKILL_DRAFT_COOKIE_PATH = "/api/prompt-enhancement";
export const APP_SESSION_CHATS_COOKIE_PATH = "/api/chats";
/** Central MCP configuration and discovery consume the same paired browser authority. */
export const APP_SESSION_MCP_COOKIE_PATH = "/api/mcp";
/** GitHub Settings and Pod management use the paired browser's authority. */
export const APP_SESSION_GITHUB_CONNECTOR_COOKIE_PATH = "/api/github-connectors";
/**
 * Removing a repository together with its Coding History destroys content that only the paired
 * session may read, so the destructive request proves the same pairing.
 */
export const APP_SESSION_PROJECTS_COOKIE_PATH = "/api/projects";
/**
 * Chat review observation (GET) and decision (POST) revalidate a paired app session.
 * The route carries the approval id as its last segment, so this prefix contains exactly those two
 * routes (pinned by `chatWriteApprovalCookieScope.test.ts`). The generic connector approval routes
 * get their own projection and are admitted only by the paired human ingress.
 */
export const APP_SESSION_CHAT_APPROVAL_COOKIE_PATH =
  "/api/atlassian-connectors/chat-write-approval";

// Issuance and revocation use one list so a new consuming route cannot retain a stale bearer.
const APP_SESSION_ACTIVE_COOKIE_PATHS = [
  APP_SESSION_COOKIE_PATH,
  APP_SESSION_GIT_COOKIE_PATH,
  APP_SESSION_FILES_COOKIE_PATH,
  APP_SESSION_EDITOR_COOKIE_PATH,
  APP_SESSION_RUNTIME_COOKIE_PATH,
  APP_SESSION_RUNS_COOKIE_PATH,
  APP_SESSION_WORKSPACES_COOKIE_PATH,
  APP_SESSION_DESKTOP_COOKIE_PATH,
  APP_SESSION_TASK_WORKSPACES_COOKIE_PATH,
  APP_SESSION_SUPPORT_REPORT_COOKIE_PATH,
  APP_SESSION_CLONE_COOKIE_PATH,
  APP_SESSION_GROUNDED_SEND_COOKIE_PATH,
  APP_SESSION_SKILLS_COOKIE_PATH,
  APP_SESSION_SKILL_DRAFT_COOKIE_PATH,
  APP_SESSION_CHATS_COOKIE_PATH,
  APP_SESSION_MCP_COOKIE_PATH,
  APP_SESSION_GITHUB_CONNECTOR_COOKIE_PATH,
  APP_SESSION_PROJECTS_COOKIE_PATH,
  APP_SESSION_CHAT_APPROVAL_COOKIE_PATH,
  "/api/atlassian-connectors/action-approvals",
  "/api/atlassian-connectors/credentials",
  "/api/atlassian-connectors/human-inputs",
  "/api/atlassian-connectors/jira-drafts",
  "/api/atlassian-connectors/jira-reports",
  "/api/atlassian-connectors/sync-jobs",
  "/api/browser",
  "/api/coding-sidecar/gateway/profile",
  "/api/commands",
  "/api/config",
  "/api/containers",
  "/api/desktop/chats",
  "/api/diagnostics/client",
  "/api/evidence",
  "/api/figma",
  "/api/gateway",
  "/api/git-change",
  "/api/git-delivery",
  "/api/local-knowledge",
  "/api/memory",
  "/api/models",
  "/api/native-file-dialog",
  "/api/quality-intelligence",
  "/api/relationships",
  "/api/terminal",
  "/api/update",
  "/api/voice",
  "/api/workflows",
  "/api/workspace",
] as const;

/** Count of live route projections; retired cookies are not successful session repairs. */
export const APP_SESSION_ACTIVE_COOKIE_COUNT = APP_SESSION_ACTIVE_COOKIE_PATHS.length;

export interface SessionCookieOptions {
  readonly secure: boolean;
  readonly maxAgeSeconds: number;
}

function baseAttributes(secure: boolean, path: string): string {
  const attributes = [`Path=${path}`, "HttpOnly", "SameSite=Strict"];
  if (secure) attributes.push("Secure");
  return attributes.join("; ");
}

/** Serialize the `Set-Cookie` value that issues a session. */
export function serializeSessionCookie(cookieToken: string, options: SessionCookieOptions): string {
  const maxAge = Math.max(0, Math.floor(options.maxAgeSeconds));
  return `${APP_SESSION_COOKIE_NAME}=${cookieToken}; ${baseAttributes(options.secure, APP_SESSION_COOKIE_PATH)}; Max-Age=${String(maxAge)}`;
}

/**
 * The broad `Path=/api` cookie this release replaced. A browser that paired before the narrowing
 * still holds it under the SAME name, so it keeps riding along on unrelated `/api` requests until
 * it expires on its own, and a sign-out that only clears the narrow paths would not remove it.
 * Every issuance and every clear therefore also emits an expired projection for it.
 */
const APP_SESSION_LEGACY_COOKIE_PATH = "/api";
const APP_SESSION_RETIRED_LOCAL_HISTORY_COOKIE_PATH = "/api/editor/local-history";

function expiredCookie(secure: boolean, path: string): string {
  return `${APP_SESSION_COOKIE_NAME}=; ${baseAttributes(secure, path)}; Max-Age=0`;
}

/** Serialize narrowly scoped projections consumed by authenticated reads and explicit Chat sends. */
export function serializeSessionCookies(
  cookieToken: string,
  options: SessionCookieOptions,
): readonly string[] {
  const maxAge = Math.max(0, Math.floor(options.maxAgeSeconds));
  const projection = (path: string): string =>
    `${APP_SESSION_COOKIE_NAME}=${cookieToken}; ${baseAttributes(options.secure, path)}; Max-Age=${String(maxAge)}`;
  return [
    ...APP_SESSION_ACTIVE_COOKIE_PATHS.map(projection),
    // Retire both predecessor projections. Otherwise a browser may send the old, narrower cookie
    // alongside the new editor projection under the same name and leave ordering browser-dependent.
    expiredCookie(options.secure, APP_SESSION_RETIRED_LOCAL_HISTORY_COOKIE_PATH),
    expiredCookie(options.secure, APP_SESSION_LEGACY_COOKIE_PATH),
  ];
}

/** Serialize the `Set-Cookie` value that clears a session on sign-out. */
export function clearSessionCookie(secure: boolean): string {
  return `${APP_SESSION_COOKIE_NAME}=; ${baseAttributes(secure, APP_SESSION_COOKIE_PATH)}; Max-Age=0`;
}

/** Clear every scoped browser projection when the shared server-side session is revoked. */
export function clearSessionCookies(secure: boolean): readonly string[] {
  const expire = (path: string): string =>
    `${APP_SESSION_COOKIE_NAME}=; ${baseAttributes(secure, path)}; Max-Age=0`;
  return [
    ...APP_SESSION_ACTIVE_COOKIE_PATHS.map(expire),
    expire(APP_SESSION_RETIRED_LOCAL_HISTORY_COOKIE_PATH),
    expire(APP_SESSION_LEGACY_COOKIE_PATH),
  ];
}

function presentedSessionProofs(req: IncomingMessage): readonly string[] {
  const header = req.headers.cookie;
  if (typeof header !== "string") return [];
  const values: string[] = [];
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const separator = trimmed.indexOf("=");
    if (separator > 0 && trimmed.slice(0, separator) === APP_SESSION_COOKIE_NAME)
      values.push(trimmed.slice(separator + 1));
  }
  return values;
}
/** The secret is returned separately from the count-only request observation. */
export function readSessionCookieObservation(req: IncomingMessage): {
  readonly cookieToken: string | undefined;
  readonly presentedProofCount: number;
  readonly distinctProofCount: number;
} {
  const values = presentedSessionProofs(req);
  // RFC 6265 §4.2.2 leaves duplicate-name ordering undefined, so the reading never depends on it:
  // repeated copies of one proof and empty retired projections are ignored, and two different
  // non-empty proofs are a conflict that authenticates nothing.
  const distinct = [...new Set(values.filter((candidate) => candidate.length > 0))];
  return {
    cookieToken: distinct.length === 1 ? distinct[0] : undefined,
    presentedProofCount: values.length,
    distinctProofCount: distinct.length,
  };
}
/** Read the app-session cookie value without exposing it to diagnostics. */
export function readSessionCookie(req: IncomingMessage): string | undefined {
  return readSessionCookieObservation(req).cookieToken;
}

/** A browser's renewal cookie for one open window; see windowGrants.ts. */
export function serializeRenewalCookie(
  cookie: { readonly name: string; readonly token: string },
  options: SessionCookieOptions,
): string {
  const maxAge = Math.max(0, Math.floor(options.maxAgeSeconds));
  return `${cookie.name}=${cookie.token}; ${baseAttributes(options.secure, APP_SESSION_RENEWAL_COOKIE_PATH)}; Max-Age=${String(maxAge)}`;
}

/** The value of one cookie by name; a name presented twice proves nothing. */
export function readNamedCookie(req: IncomingMessage, name: string): string | undefined {
  const header = req.headers.cookie;
  if (typeof header !== "string") return undefined;
  const values = header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`))
    .map((part) => part.slice(name.length + 1));
  return new Set(values).size === 1 ? values[0] : undefined;
}

/** Whether the request arrived over TLS, gating the `Secure` cookie attribute. */
export function requestIsSecure(req: IncomingMessage): boolean {
  // A plain (non-TLS) socket has no `encrypted` field; Node types a `TLSSocket`'s as the literal
  // `true`, so read through a widened shape to keep the comparison meaningful for both.
  const socket = req.socket as { readonly encrypted?: boolean };
  return socket.encrypted === true;
}

/** Bind to the actual transport and Host, never the routing URL's placeholder authority. */
export function requestOrigin(req: IncomingMessage): string | undefined {
  const origin = req.headers.origin;
  const scheme = requestIsSecure(req) ? "https" : "http";
  return isBrowserApprovalOrigin(origin) && origin === `${scheme}://${req.headers.host ?? ""}`
    ? origin
    : undefined;
}

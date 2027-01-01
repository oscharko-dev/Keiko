// Shared request guards for the governed local Git delivery execution routes (Issue #475, Epic #470).
//
// The #473 action-sheet route established the BFF request-hardening shape (bounded body read, allowed-
// key whitelist, credential-shape scan, unsafe-format-char scan, content-free error envelope). The
// #475 execution routes (branch / staging / commit) share that exact discipline; this module is the
// single home for those guards so the new routes never duplicate the boundary logic.
//
// CSRF + JSON content-type are enforced CENTRALLY by server.ts for POST, so they are NOT re-checked
// here — these guards run AFTER that central gate.

import type { IncomingMessage } from "node:http";
import { containsCredentialShape } from "@oscharko-dev/keiko-security";
import { containsForbiddenSecretShape } from "../qualityIntelligence/connectorErrors.js";

export const GIT_DELIVERY_MAX_BODY_BYTES = 64 * 1024;

export class GitDeliveryBodyTooLargeError extends Error {
  public constructor() {
    super("Request body exceeds the git-delivery route cap");
    this.name = "GitDeliveryBodyTooLargeError";
  }
}

export const readGitDeliveryBody = (req: IncomingMessage): Promise<string> =>
  new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let capped = false;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > GIT_DELIVERY_MAX_BODY_BYTES) {
        if (!capped) {
          capped = true;
          chunks.length = 0;
          reject(new GitDeliveryBodyTooLargeError());
          req.resume();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!capped) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });

// Reads the bounded body and JSON-parses it, mapping the two failure modes — body cap exceeded
// (onTooLarge) and unreadable / non-JSON body (onBadRequest) — to the caller's typed error result.
// The #476–#479 execution routes each inlined this identical read-then-parse discipline; this is the
// single shared implementation. Generic over the error result so this module stays free of any
// route-envelope coupling.
export type GitDeliveryParsedBody<R> =
  { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly result: R };

export const readParsedGitDeliveryBody = async <R>(
  req: IncomingMessage,
  onTooLarge: () => R,
  onBadRequest: () => R,
): Promise<GitDeliveryParsedBody<R>> => {
  let raw: string;
  try {
    raw = await readGitDeliveryBody(req);
  } catch (error) {
    return {
      ok: false,
      result: error instanceof GitDeliveryBodyTooLargeError ? onTooLarge() : onBadRequest(),
    };
  }
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, result: onBadRequest() };
  }
};

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const hasOnlyAllowedKeys = (
  obj: Readonly<Record<string, unknown>>,
  allowed: ReadonlySet<string>,
): boolean => {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
};

// The HUMAN-AUTHORED free-text fields of the governed git-delivery envelopes: a commit message and
// a pull-request title / body / description. Every other leaf is a structural operand — a branch
// name, remote alias, pathspec, owner/repo slug, project id, opaque approval token — which has no
// legitimate reason to contain a header word at all, so those keep the strict connector-payload scan
// (`containsForbiddenSecretShape`, whose case-variant coverage is pinned by Issue #281).
//
// Applying that strict scan to prose is what made ordinary commit messages unfilable: it is a
// case-insensitive substring test for "bearer ", "basic ", "apikey", "api_key", "cookie:",
// "set-cookie", "authorization:" and "x-api-key", so "feat: add basic retry to the sync worker" and
// "docs: describe the api_key rotation runbook" were both rejected as carrying credentials. Free
// text is instead scanned for an actual credential SHAPE (`containsCredentialShape`) — a scheme or
// key followed by a credential-length value, or a self-identifying issuer-prefixed token — which
// still detects every real secret the substring list detected, plus Google / Stripe / URL-userinfo
// credentials that it never did.
export const GIT_DELIVERY_FREE_TEXT_KEYS: ReadonlySet<string> = new Set([
  "body",
  "description",
  "instruction",
  "message",
  "messageDraft",
  "title",
]);

// Free-text treatment applies ONLY to a string leaf sitting DIRECTLY under a free-text key. It is
// never inherited into a nested object or array, so a structural operand can never be smuggled past
// the strict scan by nesting it under a key named `message`.
const scanNode = (value: unknown, freeText: boolean): boolean => {
  if (typeof value === "string") {
    return freeText ? containsCredentialShape(value) : containsForbiddenSecretShape(value);
  }
  if (Array.isArray(value)) return value.some((entry) => scanNode(entry, false));
  if (isPlainObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (scanNode(entry, typeof entry === "string" && GIT_DELIVERY_FREE_TEXT_KEYS.has(key))) {
        return true;
      }
    }
    return false;
  }
  return false;
};

export const scanForbiddenStrings = (value: unknown): boolean => scanNode(value, false);

// Zero-width, bidi-control, and BOM format characters. Branch names / refs / pathspecs in these
// content-free requests never legitimately contain them; a U+202E override or zero-width char would
// spoof the displayed action target (Trojan-Source). Reject fail-closed at the boundary.
export const GIT_DELIVERY_UNSAFE_FORMAT_CHAR =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/u;

export const scanUnsafeFormatChars = (value: unknown): boolean => {
  if (typeof value === "string") return GIT_DELIVERY_UNSAFE_FORMAT_CHAR.test(value);
  if (Array.isArray(value)) return value.some(scanUnsafeFormatChars);
  if (isPlainObject(value)) return Object.values(value).some(scanUnsafeFormatChars);
  return false;
};

export const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

// C0 control characters (incl. TAB/LF/CR/NUL) and DEL. A pathspec in these content-free requests never
// legitimately contains them; rejecting fail-closed keeps the pathspec guard symmetric with the
// network-ref control-char guard (GIT_DELIVERY_REF_CONTROL_CHAR / isSafeGitRef below). Pathspecs are
// already literalized as
// :(literal)<value> after a "--" sentinel at the adapter, so this is defence-in-depth, not a live fix.
// eslint-disable-next-line no-control-regex -- intentionally matches control chars to REJECT them
export const GIT_DELIVERY_PATHSPEC_CONTROL_CHAR = /[\u0000-\u001f\u007f]/;

// A staged/unstaged pathspec must be a relative path that cannot escape the repository working tree:
// no absolute path, no leading "-" (flag injection — also guarded at the adapter), no ".." traversal
// segment, and no NUL / C0 control / DEL char. Defence-in-depth above git's own working-tree containment.
export const isContainedPathspec = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length === 0) return false;
  if (GIT_DELIVERY_PATHSPEC_CONTROL_CHAR.test(value)) return false;
  if (value.startsWith("-") || value.startsWith("/") || value.startsWith("\\")) return false;
  if (/^[A-Za-z]:/u.test(value)) return false; // Windows drive-qualified
  const segments = value.split(/[\\/]+/);
  return !segments.includes("..");
};

// C0 control characters (incl. TAB/LF/CR/NUL) and DEL — same class as the pathspec guard above.
// eslint-disable-next-line no-control-regex -- intentionally matches control chars to REJECT them
const GIT_DELIVERY_REF_CONTROL_CHAR = /[\u0000-\u001f\u007f]/u;

// A git ref / remote alias operand: non-empty, no whitespace, no leading "-" (flag-injection guard),
// no ":" (refspec-injection guard), and no NUL / C0 control / DEL char. Defence-in-depth above the
// gateway's own argv assertions so a malformed ref is a clean 400 rather than an internal execution
// error. Shared by the publish / pull-request / merge / sync routes (#476–#479).
export const isSafeGitRef = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length === 0) return false;
  if (/\s/.test(value)) return false;
  if (value.startsWith("-")) return false;
  if (GIT_DELIVERY_REF_CONTROL_CHAR.test(value)) return false;
  if (value.includes(":")) return false;
  return true;
};

// A GitHub "owner/repo" slug — shared by every PR-lifecycle route (create/update, mark-ready) so the
// pattern is asserted exactly once (#3389: factored out of prRoutes.ts to break the import cycle a
// prMarkReadyExecution.ts -> prRoutes.ts dependency would otherwise create).
const OWNER_AND_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

export const isOwnerAndRepo = (value: unknown): value is string =>
  typeof value === "string" && OWNER_AND_REPO_RE.test(value);

// A GitHub provider-assigned PR number, always carried as a decimal-digit string on the wire.
const PR_NUMBER_RE = /^[1-9]\d{0,9}$/;

export const isPrNumberString = (value: unknown): value is string =>
  typeof value === "string" && PR_NUMBER_RE.test(value);

/** The person's own click states itself with `true`; anything else but absence is malformed. */
export function isValidUserInitiatedMarker(value: unknown): value is true | undefined {
  return value === undefined || value === true;
}

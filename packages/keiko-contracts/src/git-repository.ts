// Read-only Git repository status/diff wire contract (Issue #1386, Epic #1491).
// Pure types + validation helpers only: no filesystem, no process, no clock, no crypto.

import { isGitDiffLineTotals, type GitDiffLineTotals } from "./git-editor.js";

export const GIT_REPOSITORY_SCHEMA_VERSION = "1" as const;

// The one git ref-name predicate in the repository. It used to live only in keiko-tools, where the
// packages that validate a ref BEFORE it reaches git — contracts among them — could not reach it,
// because contracts is the dependency leaf (ADR-0019). A second, weaker copy grew there and
// accepted refs (`main/`, `main.`, `.hidden`) that git itself refuses, so a snapshot could pass
// contract validation and then be rejected at the git boundary. Consolidated here so both sides
// share one formula; keiko-tools imports it rather than restating it.
//
// Deliberately stricter than `git check-ref-format`: anything that could read as an option, a
// traversal, or a refspec/glob metacharacter is refused. It is NOT limited to the shapes Keiko
// derives, because a base branch is the user's own ref: the first allowlist accepted only
// `[A-Za-z0-9._/-]`, refused the customer branch `feat(GDZ-917)/...` as unsafe, and made the Coding
// Workbench unusable on that repository. The allowlist below adds the punctuation ordinary branch
// conventions use and that is inert everywhere a ref travels here: git receives every ref as one
// argv element, never through a shell, and these characters are neither URL syntax nor markup.
// Shell, URL and markup syntax stays refused even where git itself would accept it.
const SAFE_REF_CHARACTERS = /^[A-Za-z0-9._\-/()+@=,]+$/u;
const UNSAFE_REF_PREFIXES: readonly string[] = ["-", "/"];
const UNSAFE_REF_SUFFIXES: readonly string[] = ["/", "."];
const UNSAFE_REF_SUBSTRINGS: readonly string[] = ["..", "//", "@{"];
// Rules git applies to every slash-separated component rather than to the ref as a whole: no
// component may begin with a dot (`feature/.hidden`) or end with `.lock` (`a.lock/b`). Checking
// `.lock` against the whole ref only accepted `a.lock/b`, `x.lock/y/z` and `refs/heads/a.lock/b`,
// all of which `git check-ref-format --allow-onelevel` refuses. The trailing-dot rule is NOT in
// this list on purpose: git applies it to the whole ref only (`a.` is refused, `a./b` is not).
const UNSAFE_REF_COMPONENT_PREFIXES: readonly string[] = ["."];
const UNSAFE_REF_COMPONENT_SUFFIXES: readonly string[] = [".lock"];

function hasControlOrNul(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if ((value.codePointAt(index) ?? 0) <= 0x1f) return true;
  }
  return false;
}

function isUnsafeRefComponent(component: string): boolean {
  return (
    UNSAFE_REF_COMPONENT_PREFIXES.some((prefix) => component.startsWith(prefix)) ||
    UNSAFE_REF_COMPONENT_SUFFIXES.some((suffix) => component.endsWith(suffix))
  );
}

export function isSafeGitRefName(value: string): boolean {
  if (value.length === 0 || value.length > 255 || hasControlOrNul(value)) return false;
  if (UNSAFE_REF_PREFIXES.some((prefix) => value.startsWith(prefix))) return false;
  if (UNSAFE_REF_SUFFIXES.some((suffix) => value.endsWith(suffix))) return false;
  if (UNSAFE_REF_SUBSTRINGS.some((part) => value.includes(part))) return false;
  if (!SAFE_REF_CHARACTERS.test(value) || value === "@") return false;
  if (value.split("/").some(isUnsafeRefComponent)) return false;
  return !/[~^:?*[\\ ]/u.test(value);
}

/** The Git operations that leave a repository half-finished until the person ends them. */
export const GIT_OPERATIONS_IN_PROGRESS = ["merge", "rebase", "cherry-pick", "revert"] as const;
export type GitOperationInProgress = (typeof GIT_OPERATIONS_IN_PROGRESS)[number];

export function isGitOperationInProgress(value: unknown): value is GitOperationInProgress {
  return GIT_OPERATIONS_IN_PROGRESS.includes(value as GitOperationInProgress);
}

/** A complete immutable Git object identity, never a ref, abbreviation or revision expression. */
export function isGitObjectId(value: unknown): value is string {
  return typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value);
}

export const GIT_REPOSITORY_STATES = ["available", "unavailable", "unsafe", "error"] as const;
export type GitRepositoryState = (typeof GIT_REPOSITORY_STATES)[number];

export const GIT_UNAVAILABLE_REASONS = [
  "not-a-repository",
  "git-missing",
  "repository-root-outside-root",
  "unknown",
] as const;
export type GitUnavailableReason = (typeof GIT_UNAVAILABLE_REASONS)[number];

// Common reasons shared by Git reads, sync and client retry diagnostics.
export type GitWireUnavailableReason = GitUnavailableReason | "unsafe-repository" | "git-error";

const GIT_WIRE_UNAVAILABLE_REASONS: ReadonlySet<string> = new Set([
  ...GIT_UNAVAILABLE_REASONS,
  "unsafe-repository",
  "git-error",
]);

export function isGitWireUnavailableReason(value: unknown): value is GitWireUnavailableReason {
  return typeof value === "string" && GIT_WIRE_UNAVAILABLE_REASONS.has(value);
}

/** Read responses and retry diagnostics distinguish a deadline. Sync keeps its own reasons. */
export type GitReadUnavailableReason = GitWireUnavailableReason | "timeout";

export function isGitReadUnavailableReason(value: unknown): value is GitReadUnavailableReason {
  return value === "timeout" || isGitWireUnavailableReason(value);
}

export const GIT_MESSAGE_MAX_CHARS = 1_024 as const;

/**
 * An optional Git message must be a nonempty string within the character limit and free of NUL.
 * The server chooses safe explanations for status, history and summary. Raw stderr can pass this
 * shape check even when it contains sensitive data.
 */
export function isBoundedGitMessage(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "string" &&
      value.length > 0 &&
      value.length <= GIT_MESSAGE_MAX_CHARS &&
      !value.includes("\u0000"))
  );
}

export type GitStatusCode = " " | "M" | "A" | "D" | "R" | "C" | "U" | "?" | "!";

// KEIKO-0310: the runtime table for GitStatusCode used to exist only as a private copy inside
// editor-agent.ts (QUERY_GIT_STATUS_CODES) -- the type itself had no shared, exported runtime
// source of truth, so validateChange below validated indexStatus/worktreeStatus as bare strings.
// Exported from this file, the type's home module; editor-agent.ts now imports this instead of
// keeping its own copy that could silently drift from the type it is meant to enumerate.
export const GIT_STATUS_CODES: readonly GitStatusCode[] = [
  " ",
  "M",
  "A",
  "D",
  "R",
  "C",
  "U",
  "?",
  "!",
] as const;

function isGitStatusCode(value: unknown): value is GitStatusCode {
  return typeof value === "string" && (GIT_STATUS_CODES as readonly string[]).includes(value);
}

export interface GitChangedFile {
  readonly path: string;
  readonly oldPath?: string | undefined;
  /** A literal pathspec for this row would also select hidden descendants. */
  readonly containsHiddenKeikoFiles?: boolean | undefined;
  readonly indexStatus: GitStatusCode;
  readonly worktreeStatus: GitStatusCode;
  readonly staged: boolean;
  readonly unstaged: boolean;
  readonly untracked: boolean;
  readonly conflicted: boolean;
}

export interface GitRepositoryStatusResponse {
  readonly schemaVersion: typeof GIT_REPOSITORY_SCHEMA_VERSION;
  readonly root: string;
  readonly repositoryRoot?: string | undefined;
  readonly state: GitRepositoryState;
  readonly available: boolean;
  readonly reason?: GitReadUnavailableReason | undefined;
  readonly message?: string | undefined;
  readonly branch?: string | undefined;
  readonly detached: boolean;
  /** The commit HEAD names; absent on an unborn branch. A detached HEAD is named by it. */
  readonly headCommit?: string | undefined;
  /** The merge, rebase, cherry-pick or revert the repository is in the middle of, if any. */
  readonly operationInProgress?: GitOperationInProgress | undefined;
  readonly clean: boolean;
  readonly stagedCount: number;
  readonly unstagedCount: number;
  readonly untrackedCount: number;
  readonly conflictedCount: number;
  readonly changes: readonly GitChangedFile[];
  /** Git window only. Complete records excluded before maxChanges, a lower bound on byte cuts. */
  readonly hiddenKeikoCount?: number | undefined;
  /** True when Git reports the selected directory itself as ignored. */
  readonly selectedRootIgnored?: boolean | undefined;
  /** Fully untracked directories, omitted when either source listing is incomplete. */
  readonly untrackedDirectories?: readonly string[] | undefined;
  /** Opaque identity of this verified checkout for a paired Git window's private draft. */
  readonly commitDraftOwner?: string | undefined;
  /**
   * SHA-256 over Git's raw listing of the staged changes (modes, object ids and paths, never their
   * content), so the same path staged again with other content is told apart. Omitted when nothing
   * is staged or the listing is unavailable.
   */
  readonly stagedDigest?: string | undefined;
  readonly truncated: boolean;
  readonly maxChanges: number;
  /**
   * The exact number of changed files Git listed, counted past `maxChanges`, so a bounded list can
   * say how many it left out. Absent when Git's own output was cut short (the total is then
   * unknown) and on responses from older servers.
   */
  readonly totalChanges?: number | undefined;
}

export type GitDiffScope = "all" | "worktree" | "staged";

export interface GitRepositoryDiffResponse {
  /** Exact counts for the last, clipped file section, when Git could count it. */
  readonly lineTotals?: GitDiffLineTotals;
  readonly schemaVersion: typeof GIT_REPOSITORY_SCHEMA_VERSION;
  readonly root: string;
  readonly repositoryRoot?: string | undefined;
  readonly state: GitRepositoryState;
  readonly available: boolean;
  readonly reason?: GitReadUnavailableReason | undefined;
  readonly path?: string | undefined;
  readonly scope: GitDiffScope;
  readonly diff: string;
  readonly truncated: boolean;
  readonly maxBytes: number;
}

export interface GitRepositoryValidationOk {
  readonly ok: true;
}

export interface GitRepositoryValidationFail {
  readonly ok: false;
  readonly reasons: readonly string[];
}

export type GitRepositoryValidation = GitRepositoryValidationOk | GitRepositoryValidationFail;

function isRecord(input: unknown): input is Readonly<Record<string, unknown>> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

function isString(input: unknown): input is string {
  return typeof input === "string";
}

function isBoolean(input: unknown): input is boolean {
  return typeof input === "boolean";
}

function isNonNegativeInteger(input: unknown): input is number {
  return typeof input === "number" && Number.isInteger(input) && input >= 0;
}

const TEXT_ENCODER = new TextEncoder();

// The producer clamps `diff` to `maxBytes` by cutting the ENCODED byte buffer at an arbitrary
// offset and decoding it back to a string (Buffer.subarray(0, maxBytes).toString("utf8")), which
// can land inside a multi-byte UTF-8 sequence. The WHATWG UTF-8 decoder replaces an incomplete
// trailing sequence at end-of-input with exactly one U+FFFD replacement character, never more --
// that is the decoder's defined behaviour, not this codebase's own formula, so it cannot drift the
// way a hand-derived number could. U+FFFD itself encodes to 3 UTF-8 bytes (EF BF BD). The smallest
// number of bytes an "incomplete" trailing sequence can consist of is 1 (a lone leading byte of a
// 2/3/4-byte sequence): fewer than 1 byte isn't a sequence at all. So the worst case is a 1-byte
// remnant, still counted against maxBytes, replaced by the 3-byte replacement character on
// re-encode -- an overage of (replacement bytes) - (minimum remnant bytes).
const UTF8_REPLACEMENT_CHARACTER_BYTES = 3; // U+FFFD = EF BF BD
const MIN_INCOMPLETE_UTF8_SEQUENCE_BYTES = 1;
export const GIT_DIFF_TRUNCATION_MAX_OVERAGE_BYTES =
  UTF8_REPLACEMENT_CHARACTER_BYTES - MIN_INCOMPLETE_UTF8_SEQUENCE_BYTES;

function validateChange(input: unknown, reasons: string[], index: number): void {
  if (!isRecord(input)) {
    reasons.push(`changes[${String(index)}] must be an object`);
    return;
  }
  if (!isString(input.path)) reasons.push(`changes[${String(index)}].path must be a string`);
  for (const key of ["indexStatus", "worktreeStatus"] as const) {
    if (!isGitStatusCode(input[key])) {
      reasons.push(`changes[${String(index)}].${key} must be one of the closed git status codes`);
    }
  }
  for (const key of ["staged", "unstaged", "untracked", "conflicted"] as const) {
    if (!isBoolean(input[key])) reasons.push(`changes[${String(index)}].${key} must be a boolean`);
  }
  validateChangeOptionals(input, reasons, index);
}

function validateChangeOptionals(
  input: Readonly<Record<string, unknown>>,
  reasons: string[],
  index: number,
): void {
  if (input.containsHiddenKeikoFiles !== undefined && !isBoolean(input.containsHiddenKeikoFiles)) {
    reasons.push(
      `changes[${String(index)}].containsHiddenKeikoFiles must be a boolean when present`,
    );
  }
  if (input.oldPath !== undefined && !isString(input.oldPath)) {
    reasons.push(`changes[${String(index)}].oldPath must be a string when present`);
  }
}

// The five read responses share a closed reason and optional repository root.
// Only status, history and summary also carry a bounded message (KEIKO-0310).
export function validateGitReadOptionals(
  input: Readonly<Record<string, unknown>>,
  reasons: string[],
  options: { readonly checkMessage: boolean },
): void {
  if (input.reason !== undefined && !isGitReadUnavailableReason(input.reason)) {
    reasons.push("reason invalid");
  }
  if (options.checkMessage && !isBoundedGitMessage(input.message)) {
    reasons.push("message must be a bounded string when present");
  }
  if (input.repositoryRoot !== undefined && !isString(input.repositoryRoot)) {
    reasons.push("repositoryRoot must be a string when present");
  }
}

/** Status and summary share an optional branch name and three required flags. */
export function validateGitBranchState(
  input: Readonly<Record<string, unknown>>,
  reasons: string[],
): void {
  if (input.branch !== undefined && !isString(input.branch)) {
    reasons.push("branch must be a string when present");
  }
  if (!isBoolean(input.available)) reasons.push("available must be a boolean");
  if (!isBoolean(input.detached)) reasons.push("detached must be a boolean");
  if (!isBoolean(input.clean)) reasons.push("clean must be a boolean");
}

function validateStatusCounters(input: Readonly<Record<string, unknown>>, reasons: string[]): void {
  for (const key of [
    "stagedCount",
    "unstagedCount",
    "untrackedCount",
    "conflictedCount",
    "maxChanges",
  ] as const) {
    if (!isNonNegativeInteger(input[key])) reasons.push(`${key} must be a non-negative integer`);
  }
  if (!isBoolean(input.truncated)) reasons.push("truncated must be a boolean");
  if (input.hiddenKeikoCount !== undefined && !isNonNegativeInteger(input.hiddenKeikoCount)) {
    reasons.push("hiddenKeikoCount must be a non-negative integer");
  }
  validateHeadState(input, reasons);
}

/** Shared by the status and summary validators: the head commit and the operation in progress. */
export function validateHeadState(
  input: Readonly<Record<string, unknown>>,
  reasons: string[],
): void {
  if (input.headCommit !== undefined && !isGitObjectId(input.headCommit)) {
    reasons.push("headCommit must be a complete commit id when present");
  }
  if (
    input.operationInProgress !== undefined &&
    !isGitOperationInProgress(input.operationInProgress)
  ) {
    reasons.push("operationInProgress invalid");
  }
}

// The producer (keiko-server gitRoutes.ts collectStatusChanges) never pushes past maxChanges --
// `if (changes.length < maxChanges) changes.push(...)` hard-caps the array -- so exceeding it is
// always invalid. Unlike git-history's entries/limit, hitting the cap here does NOT reliably imply
// `truncated: true`: computeStatusTruncated compares the raw NUL-separated porcelain record count
// (which over-counts by one extra record per rename/copy entry) against maxChanges, so a status with
// exactly maxChanges real changes and zero renames legitimately reports `truncated: false`. Only the
// one-directional bound is safe to enforce here.
function validateChangesArray(input: Readonly<Record<string, unknown>>, reasons: string[]): void {
  if (!Array.isArray(input.changes)) {
    reasons.push("changes must be an array");
    return;
  }
  input.changes.forEach((change, index) => {
    validateChange(change, reasons, index);
  });
  if (isNonNegativeInteger(input.maxChanges) && input.changes.length > input.maxChanges) {
    reasons.push("changes.length must not exceed maxChanges");
  }
  if (
    input.totalChanges !== undefined &&
    (!isNonNegativeInteger(input.totalChanges) || input.totalChanges < input.changes.length)
  ) {
    reasons.push("totalChanges must be a non-negative integer not below changes.length");
  }
}

function validateStatusPresentation(
  input: Readonly<Record<string, unknown>>,
  reasons: string[],
): void {
  if (input.selectedRootIgnored !== undefined && !isBoolean(input.selectedRootIgnored)) {
    reasons.push("selectedRootIgnored must be a boolean when present");
  }
  if (
    input.untrackedDirectories !== undefined &&
    (!Array.isArray(input.untrackedDirectories) ||
      !input.untrackedDirectories.every(isString) ||
      (isNonNegativeInteger(input.maxChanges) &&
        input.untrackedDirectories.length > input.maxChanges))
  ) {
    reasons.push("untrackedDirectories must be a bounded string array when present");
  }
  validateStatusDigest(input.commitDraftOwner, "commitDraftOwner", reasons);
  validateStatusDigest(input.stagedDigest, "stagedDigest", reasons);
}

function validateStatusDigest(value: unknown, key: string, reasons: string[]): void {
  if (value !== undefined && (!isString(value) || !/^[a-f0-9]{64}$/u.test(value))) {
    reasons.push(key + " must be a SHA-256 hex digest when present");
  }
}

// Git status is a compact wire envelope with several required counters and flags; keeping the
// validator in one place makes failure messages predictable for tests and callers.
export function validateGitRepositoryStatusResponse(input: unknown): GitRepositoryValidation {
  const reasons: string[] = [];
  if (!isRecord(input)) return { ok: false, reasons: ["response must be an object"] };
  if (input.schemaVersion !== GIT_REPOSITORY_SCHEMA_VERSION) reasons.push("schemaVersion invalid");
  if (!isString(input.root)) reasons.push("root must be a string");
  if (!GIT_REPOSITORY_STATES.includes(input.state as GitRepositoryState)) {
    reasons.push("state invalid");
  }
  validateGitReadOptionals(input, reasons, { checkMessage: true });
  validateGitBranchState(input, reasons);
  validateStatusCounters(input, reasons);
  validateChangesArray(input, reasons);
  validateStatusPresentation(input, reasons);
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

// The producer (keiko-server gitRoutes.ts handleGitDiff) always pre-clamps `diff` to at most
// `maxBytes` UTF-8 bytes before it reaches the wire, so this can only fire on a hostile or
// otherwise non-conforming payload -- which is exactly the point (git-editor.ts applies the
// identical truncated-vs-maxBytes consistency rule for its own diff/blame responses). Measured in
// UTF-8 bytes via TextEncoder, matching maxBytes' own unit -- `diff.length` (UTF-16 code units) is
// never greater than the UTF-8 byte count for the same string, so comparing length directly against
// a byte cap would silently under-detect for any non-ASCII diff content.
function validateDiffTruncationConsistency(
  input: Readonly<Record<string, unknown>>,
  reasons: string[],
): void {
  if (!isString(input.diff) || !isNonNegativeInteger(input.maxBytes)) return;
  const actualBytes = TEXT_ENCODER.encode(input.diff).length;
  if (actualBytes > input.maxBytes && input.truncated !== true) {
    reasons.push("truncated must be true when diff exceeds maxBytes");
  }
  // `truncated: true` describes that the SOURCE was cut, not a waiver on the OUTPUT bound: a
  // hostile response could otherwise claim truncated: true and carry a diff of any size. The
  // producer's own truncation can legitimately overshoot maxBytes by at most
  // GIT_DIFF_TRUNCATION_MAX_OVERAGE_BYTES (see its derivation above); anything past that is not a
  // truncation artifact.
  if (actualBytes > input.maxBytes + GIT_DIFF_TRUNCATION_MAX_OVERAGE_BYTES) {
    reasons.push(
      `diff must not exceed maxBytes by more than ${String(GIT_DIFF_TRUNCATION_MAX_OVERAGE_BYTES)} bytes`,
    );
  }
}

function validateDiffRequiredFields(
  input: Readonly<Record<string, unknown>>,
  reasons: string[],
): void {
  if (!isBoolean(input.available)) reasons.push("available must be a boolean");
  if (!["all", "worktree", "staged"].includes(String(input.scope))) reasons.push("scope invalid");
  if (!isString(input.diff)) reasons.push("diff must be a string");
  if (!isBoolean(input.truncated)) reasons.push("truncated must be a boolean");
  if (!isNonNegativeInteger(input.maxBytes))
    reasons.push("maxBytes must be a non-negative integer");
}

function validateDiffEnvelopeFields(
  input: Readonly<Record<string, unknown>>,
  reasons: string[],
): void {
  validateGitReadOptionals(input, reasons, { checkMessage: false });
  if (input.path !== undefined && !isString(input.path)) reasons.push("path must be a string");
  if (
    input.lineTotals !== undefined &&
    (input.truncated !== true || !isGitDiffLineTotals(input.lineTotals))
  ) {
    reasons.push("lineTotals invalid");
  }
  validateDiffRequiredFields(input, reasons);
}

export function validateGitRepositoryDiffResponse(input: unknown): GitRepositoryValidation {
  const reasons: string[] = [];
  if (!isRecord(input)) return { ok: false, reasons: ["response must be an object"] };
  if (input.schemaVersion !== GIT_REPOSITORY_SCHEMA_VERSION) reasons.push("schemaVersion invalid");
  if (!isString(input.root)) reasons.push("root must be a string");
  if (!GIT_REPOSITORY_STATES.includes(input.state as GitRepositoryState)) {
    reasons.push("state invalid");
  }
  validateDiffEnvelopeFields(input, reasons);
  validateDiffTruncationConsistency(input, reasons);
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

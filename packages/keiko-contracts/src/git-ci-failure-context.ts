import { isGitObjectId } from "./git-repository.js";
import { GITHUB_ISSUE_NUMBER_MAX } from "./github-issue-reference.js";
import { isGitHubConnectorRepositorySlug } from "./github-connectors.js";
import {
  gitDeliveryObservationFailure,
  isGitDeliveryObservationFailure,
  isGitDeliveryReadCompleteness,
  type GitDeliveryObservationFailure,
  type GitDeliveryReadCompleteness,
} from "./git-delivery-observation.js";

/** The bounds one failure context never exceeds, whichever host assembled it. */
export const GIT_CI_FAILURE_MAX_BYTES = 16_384;
export const GIT_CI_FAILURE_MAX_INPUT_BYTES = 262_144;
export const GIT_CI_FAILURE_MAX_ENTRIES = 32;
export const GIT_CI_FAILURE_MAX_SOURCES = 4;
export const GIT_CI_FAILURE_MAX_PAGES = 20;

export interface GitCiFailureContextEntry {
  /** `log` is an excerpt of a failed workflow job's own log, read from GitHub's log storage. */
  readonly kind: "check-summary" | "annotation" | "job" | "step" | "log";
  readonly sourceKind: "check-run" | "workflow-run";
  readonly sourceId: number;
  readonly jobId?: number;
  readonly title: string;
  readonly text: string;
  readonly path?: string;
  readonly startLine?: number;
  readonly endLine?: number;
}
/** Transient model data only. Neither this object nor its text is a persistence/log payload. */
export interface BoundedGitCiFailureContext {
  readonly schemaVersion: "1";
  readonly trust: "untrusted-provider-content";
  readonly usage: "diagnostic-data-only";
  readonly repository: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly sourceCount: number;
  readonly entries: readonly GitCiFailureContextEntry[];
  readonly completeness: GitDeliveryReadCompleteness;
}
export type GitCiFailureContextResult =
  | { readonly status: "observed"; readonly context: BoundedGitCiFailureContext }
  | { readonly status: "unavailable"; readonly failure: GitDeliveryObservationFailure };

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function closed(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  return (
    required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => required.includes(key) || optional.includes(key))
  );
}
function count(value: unknown, max = Number.MAX_SAFE_INTEGER, min = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}
function text(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= max &&
    new TextEncoder().encode(value).byteLength <= max &&
    !/[\p{Cf}\p{Cc}]/u.test(value.replace(/[\n\t]/gu, ""))
  );
}
function absent(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every((key) => !Object.hasOwn(value, key));
}
function annotationShape(value: Record<string, unknown>): boolean {
  return (
    value.sourceKind === "check-run" &&
    absent(value, ["jobId"]) &&
    text(value.path, 256) &&
    count(value.startLine, Number.MAX_SAFE_INTEGER, 1) &&
    count(value.endLine, Number.MAX_SAFE_INTEGER, value.startLine)
  );
}
function jobShape(value: Record<string, unknown>): boolean {
  return (
    value.sourceKind === "workflow-run" &&
    count(value.jobId, Number.MAX_SAFE_INTEGER, 1) &&
    absent(value, ["path", "startLine", "endLine"])
  );
}
function entryShape(value: Record<string, unknown>): boolean {
  switch (value.kind) {
    case "check-summary":
      return (
        value.sourceKind === "check-run" && absent(value, ["jobId", "path", "startLine", "endLine"])
      );
    case "annotation":
      return annotationShape(value);
    case "job":
    case "step":
    case "log":
      return jobShape(value);
    default:
      return false;
  }
}
function entry(value: unknown): value is GitCiFailureContextEntry {
  return (
    object(value) &&
    closed(
      value,
      ["kind", "sourceKind", "sourceId", "title", "text"],
      ["jobId", "path", "startLine", "endLine"],
    ) &&
    count(value.sourceId, Number.MAX_SAFE_INTEGER, 1) &&
    text(value.title, 256) &&
    text(value.text, 2048) &&
    entryShape(value)
  );
}
const CONTEXT_KEYS = [
  "schemaVersion",
  "trust",
  "usage",
  "repository",
  "prNumber",
  "headSha",
  "baseSha",
  "sourceCount",
  "entries",
  "completeness",
] as const;
function contextIdentity(value: Record<string, unknown>): boolean {
  return (
    value.schemaVersion === "1" &&
    value.trust === "untrusted-provider-content" &&
    value.usage === "diagnostic-data-only" &&
    typeof value.repository === "string" &&
    isGitHubConnectorRepositorySlug(value.repository) &&
    count(value.prNumber, GITHUB_ISSUE_NUMBER_MAX, 1) &&
    isGitObjectId(value.headSha) &&
    isGitObjectId(value.baseSha)
  );
}
function contextCompleteness(
  value: unknown,
  entries: readonly GitCiFailureContextEntry[],
): boolean {
  return (
    isGitDeliveryReadCompleteness(value) &&
    value.entries === entries.length &&
    value.pages <= GIT_CI_FAILURE_MAX_PAGES &&
    value.bytes <= GIT_CI_FAILURE_MAX_INPUT_BYTES &&
    (value.complete || value.failure.reason === "output-truncated")
  );
}
function context(value: unknown): value is BoundedGitCiFailureContext {
  if (!object(value) || !closed(value, CONTEXT_KEYS) || !contextIdentity(value)) return false;
  if (
    !count(value.sourceCount, GIT_CI_FAILURE_MAX_SOURCES) ||
    !Array.isArray(value.entries) ||
    value.entries.length > GIT_CI_FAILURE_MAX_ENTRIES ||
    !value.entries.every(entry)
  )
    return false;
  const sources = new Set(
    value.entries.map(
      (item: GitCiFailureContextEntry) => `${item.sourceKind}:${String(item.sourceId)}`,
    ),
  );
  return (
    sources.size <= value.sourceCount && contextCompleteness(value.completeness, value.entries)
  );
}
/** This validator admits bounded diagnostic data; it never grants authority to its contents. */
export function isGitCiFailureContextResult(value: unknown): value is GitCiFailureContextResult {
  if (!object(value)) return false;
  if (value.status === "unavailable")
    return closed(value, ["status", "failure"]) && isGitDeliveryObservationFailure(value.failure);
  if (
    value.status !== "observed" ||
    !closed(value, ["status", "context"]) ||
    !context(value.context)
  )
    return false;
  return utf8Length(JSON.stringify(value.context)) <= GIT_CI_FAILURE_MAX_BYTES;
}

/**
 * Pure assembly of a failure context from already-read provider rows. Hosts own how rows are read
 * (a CLI, a REST client); this layer owns how they are cleaned, bounded and shaped, so every host
 * produces the same untrusted, bounded diagnostic data that `isGitCiFailureContextResult` admits.
 */
export interface GitCiFailureCollection {
  readonly entries: GitCiFailureContextEntry[];
  truncated: boolean;
}
export function createGitCiFailureCollection(): GitCiFailureCollection {
  return { entries: [], truncated: false };
}
/** What a host must supply for text it cannot clean here: terminal sequences and credentials. */
export interface GitCiFailureTextPolicy {
  /** Removes terminal control sequences (for example ANSI colors) before anything else runs. */
  readonly stripTerminal: (value: string) => string;
  /** Redacts credentials. It runs over the complete value, before truncation can split one. */
  readonly redact: (value: string) => string;
}
export interface GitCiFailureSourceRef {
  readonly kind: "check-run" | "workflow-run";
  readonly id: number;
}
export function isGitCiRecord(value: unknown): value is Record<string, unknown> {
  return object(value);
}
export function isGitCiPositive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
const FAILED_CONCLUSIONS: ReadonlySet<string> = new Set([
  "failure",
  "timed_out",
  "action_required",
  "startup_failure",
  "error",
]);
export function isGitCiFailedCompletion(value: Record<string, unknown>): boolean {
  return (
    value.status === "completed" &&
    typeof value.conclusion === "string" &&
    FAILED_CONCLUSIONS.has(value.conclusion)
  );
}
function boundedText(text: string, bytes: number, collection: GitCiFailureCollection): string {
  if (utf8Length(text) <= bytes) return text;
  collection.truncated = true;
  let result = "";
  let size = 0;
  for (const character of text) {
    size += utf8Length(character);
    if (size > bytes - 3) break;
    result += character;
  }
  return `${result}…`;
}
function keepLayout(character: string): string {
  return character === "\n" || character === "\t" ? character : "";
}
function cleanText(
  value: unknown,
  policy: GitCiFailureTextPolicy,
  collection: GitCiFailureCollection,
  cap = 2_048,
): string {
  if (value === null || value === undefined) return "";
  if (typeof value !== "string") throw new TypeError("Malformed CI diagnostic text");
  const clean = policy.stripTerminal(value).replace(/[\p{Cc}\p{Cf}]/gu, keepLayout);
  // Strip controls and redact the complete value BEFORE truncation can split a credential.
  return boundedText(policy.redact(clean), cap, collection);
}
/**
 * Which entries give way first when the context is full: an annotation repeats what a log or a
 * check says, so it goes before a check's summary, a step, a job's log and the failed job itself,
 * which names the run. Whatever order the entries arrive in, a full context keeps the job, step
 * and log rows (#4659 review).
 */
const GIVES_WAY_FIRST: Readonly<Record<GitCiFailureContextEntry["kind"], number>> = {
  annotation: 4,
  "check-summary": 3,
  step: 2,
  log: 1,
  job: 0,
};

/** The last entry that gives way before an entry of `kind`, if any does. */
function yieldingEntry(
  entries: readonly GitCiFailureContextEntry[],
  kind?: GitCiFailureContextEntry["kind"],
): number | undefined {
  let found: number | undefined;
  let rank = kind === undefined ? -1 : GIVES_WAY_FIRST[kind];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entryRank = GIVES_WAY_FIRST[entries[index]?.kind ?? "job"];
    if (entryRank > rank) {
      found = index;
      rank = entryRank;
    }
  }
  return found;
}

function append(collection: GitCiFailureCollection, item: GitCiFailureContextEntry): void {
  if (collection.entries.length < GIT_CI_FAILURE_MAX_ENTRIES) {
    collection.entries.push(item);
    return;
  }
  collection.truncated = true;
  const yielding = yieldingEntry(collection.entries, item.kind);
  if (yielding === undefined) return;
  collection.entries.splice(yielding, 1);
  collection.entries.push(item);
}
export function appendGitCiCheckSummary(
  value: Record<string, unknown>,
  source: GitCiFailureSourceRef,
  policy: GitCiFailureTextPolicy,
  collection: GitCiFailureCollection,
): void {
  const title = cleanText(value.title, policy, collection, 256);
  const summary = cleanText(value.summary, policy, collection);
  const detail = cleanText(value.text, policy, collection);
  const content = boundedText([summary, detail].filter(Boolean).join("\n"), 2_048, collection);
  if (title.length + content.length > 0)
    append(collection, {
      kind: "check-summary",
      sourceKind: source.kind,
      sourceId: source.id,
      title,
      text: content,
    });
}
const ANNOTATION_LEVELS: ReadonlySet<string> = new Set(["failure", "warning", "notice"]);
export function appendGitCiAnnotation(
  raw: unknown,
  source: GitCiFailureSourceRef,
  policy: GitCiFailureTextPolicy,
  collection: GitCiFailureCollection,
): void {
  if (
    !object(raw) ||
    !isGitCiPositive(raw.startLine) ||
    !isGitCiPositive(raw.endLine) ||
    raw.endLine < raw.startLine
  )
    throw new TypeError("Malformed CI annotation location");
  // GitHub serves a null level or message; only a failure is kept, and a missing message is empty.
  if (!annotationIsFailure(raw.level)) return;
  if ((raw.message !== null && typeof raw.message !== "string") || typeof raw.path !== "string")
    throw new TypeError("Malformed CI annotation text");
  const item: GitCiFailureContextEntry = {
    kind: "annotation",
    sourceKind: source.kind,
    sourceId: source.id,
    title: cleanText(raw.title, policy, collection, 256),
    text: boundedText(
      [cleanText(raw.message, policy, collection), cleanText(raw.details, policy, collection)]
        .filter(Boolean)
        .join("\n"),
      2_048,
      collection,
    ),
    path: cleanText(raw.path, policy, collection, 256),
    startLine: raw.startLine,
    endLine: raw.endLine,
  };
  append(collection, item);
}

function annotationIsFailure(level: unknown): boolean {
  if (level === null || level === undefined) return false;
  if (typeof level !== "string" || !ANNOTATION_LEVELS.has(level))
    throw new TypeError("Malformed CI annotation level");
  return level === "failure";
}
const RUN_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "waiting",
  "in_progress",
  "completed",
  "pending",
  "requested",
]);
const RUN_CONCLUSIONS: ReadonlySet<string> = new Set([
  "success",
  "failure",
  "skipped",
  "cancelled",
  "neutral",
  "timed_out",
  "action_required",
  "stale",
  "startup_failure",
  "error",
]);
function validState(raw: Record<string, unknown>): boolean {
  if (typeof raw.status !== "string" || !RUN_STATUSES.has(raw.status)) return false;
  if (raw.status !== "completed") return raw.conclusion === null;
  return typeof raw.conclusion === "string" && RUN_CONCLUSIONS.has(raw.conclusion);
}
function validNameState(raw: Record<string, unknown>): boolean {
  return typeof raw.name === "string" && raw.name.length > 0 && validState(raw);
}
const JOB_STEPS_MAX = 100;

/** A job's steps, the first hundred of them; a longer job is marked as read in part. */
function jobSteps(
  raw: unknown,
  collection: GitCiFailureCollection,
): readonly Record<string, unknown>[] {
  if (!Array.isArray(raw)) throw new TypeError("Malformed CI job steps");
  if (raw.length > JOB_STEPS_MAX) collection.truncated = true;
  const values: unknown[] = raw.slice(0, JOB_STEPS_MAX);
  const numbers = new Set<number>();
  return values.map((value) => {
    if (
      !object(value) ||
      !isGitCiPositive(value.number) ||
      numbers.has(value.number) ||
      !validNameState(value)
    )
      throw new TypeError("Malformed CI job step identity");
    numbers.add(value.number);
    return value;
  });
}
export function appendGitCiJob(
  raw: Record<string, unknown>,
  source: GitCiFailureSourceRef,
  policy: GitCiFailureTextPolicy,
  collection: GitCiFailureCollection,
): void {
  if (!isGitCiPositive(raw.id) || !validNameState(raw))
    throw new TypeError("Malformed CI job identity");
  const items = jobSteps(raw.steps, collection);
  const title = cleanText(raw.name, policy, collection, 256);
  if (!isGitCiFailedCompletion(raw)) return;
  append(collection, {
    kind: "job",
    sourceKind: source.kind,
    sourceId: source.id,
    jobId: raw.id,
    title,
    text: "Required workflow job failed.",
  });
  for (const step of items) {
    const name = cleanText(step.name, policy, collection, 256);
    if (isGitCiFailedCompletion(step))
      append(collection, {
        kind: "step",
        sourceKind: source.kind,
        sourceId: source.id,
        jobId: raw.id,
        title,
        text: name,
      });
  }
}
/** The most an excerpt of one job's log may hold, after cleaning and redaction. */
export const GIT_CI_FAILURE_LOG_EXCERPT_BYTES = 2_048;

/**
 * An excerpt of a failed job's log: untrusted provider text, cleaned and redacted over the complete
 * excerpt like every other entry, then bounded. The caller chooses the lines; this keeps their end,
 * where a failure is reported, when the cleaned text still exceeds the bound.
 */
export function appendGitCiLog(
  excerpt: string,
  job: { readonly id: number; readonly name: unknown },
  source: GitCiFailureSourceRef,
  policy: GitCiFailureTextPolicy,
  collection: GitCiFailureCollection,
): void {
  if (source.kind !== "workflow-run" || !isGitCiPositive(job.id))
    throw new TypeError("Malformed CI log identity");
  const title = cleanText(job.name, policy, collection, 256);
  const text = cleanText(excerpt, policy, collection, Number.MAX_SAFE_INTEGER);
  append(collection, {
    kind: "log",
    sourceKind: source.kind,
    sourceId: source.id,
    jobId: job.id,
    title,
    // Keeping the excerpt's end is its design, so a cut excerpt does not make the context partial.
    text: gitCiTailText(text, GIT_CI_FAILURE_LOG_EXCERPT_BYTES),
  });
}
/**
 * The end of `text` within `bytes` of UTF-8, after a leading "…" when its start was cut: the part
 * of a log where a failure is reported. A bound below the mark's own size leaves nothing.
 */
export function gitCiTailText(text: string, bytes: number): string {
  if (utf8Length(text) <= bytes) return text;
  if (bytes < utf8Length("…")) return "";
  const characters = Array.from(text);
  let size = utf8Length("…");
  let start = characters.length;
  while (start > 0) {
    const next = utf8Length(characters[start - 1] ?? "");
    if (size + next > bytes) break;
    size += next;
    start -= 1;
  }
  return `…${characters.slice(start).join("")}`;
}
export interface GitCiFailureContextFacts {
  readonly repository: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly sourceCount: number;
  readonly pages: number;
  readonly bytes: number;
}
/**
 * Builds the context and drops entries, those that give way first and the latest of them first,
 * until it fits the serialized byte bound.
 */
export function boundGitCiFailureContext(
  facts: GitCiFailureContextFacts,
  collection: GitCiFailureCollection,
): BoundedGitCiFailureContext {
  const make = (): BoundedGitCiFailureContext => ({
    schemaVersion: "1",
    trust: "untrusted-provider-content",
    usage: "diagnostic-data-only",
    repository: facts.repository,
    prNumber: facts.prNumber,
    headSha: facts.headSha,
    baseSha: facts.baseSha,
    sourceCount: facts.sourceCount,
    entries: [...collection.entries],
    completeness: {
      pages: facts.pages,
      entries: collection.entries.length,
      bytes: facts.bytes,
      ...(collection.truncated
        ? { complete: false as const, failure: gitDeliveryObservationFailure("output-truncated") }
        : { complete: true as const }),
    },
  });
  let result = make();
  while (utf8Length(JSON.stringify(result)) > GIT_CI_FAILURE_MAX_BYTES) {
    const yielding = yieldingEntry(collection.entries);
    if (yielding === undefined) break;
    collection.entries.splice(yielding, 1);
    collection.truncated = true;
    result = make();
  }
  return result;
}

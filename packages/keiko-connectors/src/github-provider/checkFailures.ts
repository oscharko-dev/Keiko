import { stripVTControlCharacters } from "node:util";
import {
  GIT_CI_FAILURE_MAX_INPUT_BYTES,
  GIT_CI_FAILURE_MAX_PAGES,
  GIT_CI_FAILURE_MAX_SOURCES,
  appendGitCiAnnotation,
  appendGitCiCheckSummary,
  appendGitCiJob,
  appendGitCiLog,
  boundGitCiFailureContext,
  createGitCiFailureCollection,
  isGitCiFailedCompletion,
  isGitCiFailureContextResult,
  isGitCiPositive,
  type BoundedGitCiFailureContext,
  type GitCiFailureCollection,
  type GitCiFailureSourceRef,
  type GitCiFailureTextPolicy,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery-provider";
import { redact } from "@oscharko-dev/keiko-security/redaction";
import { projectGitHubAuthoredText } from "./authoredText.js";
import { githubPullSnapshot } from "./fileListSnapshot.js";
import { GITHUB_CHECK_FAILURE_LOG_READS } from "./registry.js";
import type { GitHubReadRefusal } from "./refusals.js";
import type { GitHubRestReadRequest } from "./requests.js";
import type { GitHubRepository } from "./repositoryScope.js";
import {
  gitHubJsonObject,
  gitHubReviewReadReply,
  type GitHubReviewRead,
  type GitHubReviewReadRefusal,
} from "./reviewPull.js";

/** The failure context of a pull request's head, read from GitHub and bounded like Git Delivery's. */
export interface GitHubCheckFailures {
  readonly context: BoundedGitCiFailureContext;
  /** Failed check runs seen at this head, whether or not their detail fit the bounds. */
  readonly failedCheckCount: number;
  /** Workflow job steps could not be read with this connection's permissions. */
  readonly jobDetailUnavailable: boolean;
  /** A failed job's log could not be read, or more failed jobs had a log than one read covers. */
  readonly logUnavailable: boolean;
  /** The check-run list was read to its end, so `failedCheckCount` is the real count. */
  readonly checkCountKnown: boolean;
  /** Legacy commit statuses that are red at this head (failure or error), bounded. */
  readonly failedStatuses: readonly GitHubFailedStatus[];
  /** The head's commit statuses could not be read completely. */
  readonly statusUnavailable: boolean;
  /** The transport's own test for text that spells its credential. */
  readonly confidential: (text: string) => boolean;
  /** Files the pull request changes, as GitHub listed them; Keiko relates annotations to them. */
  readonly changedFiles: ReadonlySet<string>;
  /** The changed-file list was read to its end, so a path outside it is truly outside. */
  readonly changedFilesKnown: boolean;
}
interface GitHubFailedStatus {
  readonly context: string;
  readonly description: string;
  /** Where GitHub says the details are, as host and path only. Untrusted text, never a link. */
  readonly details?: string;
}
export type GitHubCheckFailureOutcome = GitHubCheckFailures | GitHubReviewReadRefusal;

const BAD = { reason: "github-response-unavailable" } as const;
const STATUS_LIMIT = 100;
const FAILED_STATES: ReadonlySet<unknown> = new Set(["failure", "error"]);
const ACTIONS_APP = "github-actions";
/** Reads past this are not made: the last one is kept for the pull request's final identity check. */
const CONTENT_CALLS = GIT_CI_FAILURE_MAX_PAGES - 1;
/**
 * Page limits are shares of the shared call budget, never fixed numbers: the check-run list may
 * use up to half of the content calls, the changed-file list a quarter, and annotations split
 * what is left between the failed runs. Whatever the budget cannot cover is reported as incomplete.
 */
const CHECK_PAGES = Math.floor(CONTENT_CALLS / 2);
const FILE_PAGES = Math.floor(CONTENT_CALLS / 4);
/** One read excerpts the logs of at most this many failed jobs; each costs one content call. */
const LOG_EXCERPTS = GITHUB_CHECK_FAILURE_LOG_READS;
/** An excerpt is the failure's last lines: the lines up to GitHub's last error mark, or the end. */
const LOG_EXCERPT_LINES = 40;
// GitHub prefixes each log line with its time; the excerpt keeps the text.
const LOG_LINE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z /u;
/**
 * A changed-file page carries patches, which GitHub sends in full: a large pull request's page can
 * pass the transport's size cap. Keiko only reads names from it, so it asks for few files at once.
 */
const FILE_PAGE_SIZE = "30";
/** These refusals leave the rest of the context readable; any other ends the read. */
const DEGRADABLE: ReadonlySet<GitHubReadRefusal> = new Set([
  "access-forbidden",
  "github-target-not-found",
  "missing-permission",
  "repository-unavailable",
]);
// What concerns only a job's log or its storage: the rest of the context still answers. A rate
// limit, a reflected credential or a changed connection refuse the whole read with their reason.
const LOG_DEGRADABLE: ReadonlySet<GitHubReadRefusal> = new Set([
  ...DEGRADABLE,
  "github-response-unavailable",
  "github-unavailable",
  "redirect-refused",
  "target-refused",
  "tls-untrusted",
  "unreachable",
]);

// What concerns only the optional changed-file list: a page the transport had to cut included.
const FILE_LIST_DEGRADABLE: ReadonlySet<GitHubReadRefusal> = new Set([
  ...DEGRADABLE,
  "github-response-unavailable",
]);

/**
 * The connection's own credential in a text, as GitHub sent it or as Chat would show it once
 * hidden comments and formatting are gone, which can join a credential split around them.
 */
export function spellsGitHubCredential(floor: (text: string) => boolean, value: string): boolean {
  return (
    floor(value) || floor(projectGitHubAuthoredText(value, undefined, Number.MAX_SAFE_INTEGER).text)
  );
}

/**
 * Terminal sequences go first. The complete value is then tested for the connection's own
 * credential and redacted, before any truncation can split a credential and hide it from a test.
 */
function textPolicy(session: Session): GitCiFailureTextPolicy {
  return policyWith(session);
}

/**
 * A job log, an annotation and a status are plain text that may still hold key-value data. GitHub
 * writes "***" for a step's masked secret, which read as YAML is an alias that does not parse: the
 * refused projection would mask the rest of the excerpt, the error mark included. A value that is
 * only the mark is shown as redacted; every other "***" (`make: *** [test] Error 1`) is held out of
 * the projection and given back unchanged, so a block scalar's value (`password: |`) is masked too
 * and an ordinary failure line keeps its words.
 */
function logTextPolicy(session: Session): GitCiFailureTextPolicy {
  return policyWith(session, projectLogText);
}

// A value YAML would read as an alias: GitHub's mark alone after `key: ` or `- `, or on a line.
const MASKED_VALUE = /(^|:[ \t]+|-[ \t]+)\*\*\*(?=[ \t]*$)/gmu;
const GITHUB_MASK = "***";
const HELD_MASK = "KEIKOHELDGITHUBMASK";

/** Projects plain log text: GitHub's mask is never read as YAML, and is kept where it is not a value. */
function projectLogText(value: string): string {
  const held = value.replace(MASKED_VALUE, "$1[REDACTED]").replaceAll(GITHUB_MASK, HELD_MASK);
  return redact(held, []).replaceAll(HELD_MASK, GITHUB_MASK);
}

function policyWith(
  session: Session,
  project: (value: string) => string = (value) => redact(value, []),
): GitCiFailureTextPolicy {
  return {
    stripTerminal: stripVTControlCharacters,
    redact: (value): string => {
      const floors = [...session.floors];
      if (floors.some((floor) => spellsGitHubCredential(floor, value)))
        session.credentialSeen = true;
      return project(value);
    },
  };
}

interface Session {
  readonly read: GitHubReviewRead;
  readonly repository: GitHubRepository;
  readonly collection: GitCiFailureCollection;
  readonly sources: Set<string>;
  readonly floors: Set<(text: string) => boolean>;
  readonly changedFiles: Set<string>;
  changedFilesKnown: boolean;
  /** Failed runs after the one being read, whose annotations are still to be read. */
  runsLeft: number;
  calls: number;
  bytes: number;
  jobDetailUnavailable: boolean;
  logsRead: number;
  logUnavailable: boolean;
  /** The check-run list stopped before its end (page or call bound). */
  listIncomplete: boolean;
  /** Failed check runs on the pages read, whether or not their detail fit the byte bound. */
  failedSeen: number;
  failedStatuses: GitHubFailedStatus[];
  statusUnavailable: boolean;
  /** A complete text spelled the connection's credential before any truncation. */
  credentialSeen: boolean;
}
interface Page {
  readonly body: unknown;
  readonly more: boolean;
}

function restRead(
  repository: GitHubRepository,
  path: string,
  query: Readonly<Record<string, string>>,
): GitHubRestReadRequest {
  return {
    kind: "rest",
    accept: "json",
    path: `/repositories/${String(repository.id)}/${path}`,
    query: new URLSearchParams(query),
  };
}

/**
 * What a read is charged against the content byte bound. `content` pages are charged whole.
 * `identity` reads bracket the content and are exempt, so a full content budget never turns a
 * truncated context into a refusal. `index` pages (the check-run list and the commit status) are
 * an index over many rows that analysis drops: GitHub sends about 3.6 KB per row, so a realistic
 * page of 70 rows would pass the bound on its own and lose every failed run. They are not charged
 * here; the caller charges only the rows it keeps, with `chargeKept`, so the bound still limits
 * what reaches the context.
 */
type ReadKind = "content" | "identity" | "index";

/** Charges the bytes a caller keeps from an index page; `false` means they no longer fit. */
function chargeKept(session: Session, kept: unknown): boolean {
  const size = Buffer.byteLength(JSON.stringify(kept), "utf8");
  if (session.bytes + size > GIT_CI_FAILURE_MAX_INPUT_BYTES) return false;
  session.bytes += size;
  return true;
}

/** One bounded read. `undefined` means the call or byte bound was reached and the page is not used. */
async function fetchPage(
  session: Session,
  path: string,
  query: Readonly<Record<string, string>>,
  kind: ReadKind = "content",
): Promise<Page | { readonly reason: GitHubReadRefusal } | undefined> {
  const identity = kind === "identity";
  if (session.calls >= (identity ? GIT_CI_FAILURE_MAX_PAGES : CONTENT_CALLS)) return undefined;
  session.calls += 1;
  const reply = gitHubReviewReadReply(
    await session.read(restRead(session.repository, path, query)),
  );
  if ("reason" in reply) return reply;
  if (kind === "content") {
    const size = Buffer.byteLength(JSON.stringify(reply.body), "utf8");
    if (session.bytes + size > GIT_CI_FAILURE_MAX_INPUT_BYTES) return undefined;
    session.bytes += size;
  }
  if (reply.exposesCredential !== undefined) session.floors.add(reply.exposesCredential);
  return { body: reply.body, more: reply.more === true };
}

function rowsOf(value: unknown): readonly Record<string, unknown>[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const rows = value.map(gitHubJsonObject);
  return rows.every((row) => row !== undefined) ? rows : undefined;
}

/** The part of a failed check-run row that analysis reads; the rest of the row is dropped. */
interface FailedRun {
  readonly id: number;
  readonly output: {
    readonly title: unknown;
    readonly summary: unknown;
    readonly text: unknown;
    readonly annotationCount: unknown;
  };
  readonly actions: boolean;
}

function failedRun(row: Record<string, unknown>, head: string): FailedRun | undefined {
  if (!isGitCiPositive(row.id) || row.head_sha !== head || !isGitCiFailedCompletion(row))
    return undefined;
  const app = gitHubJsonObject(row.app);
  const output = gitHubJsonObject(row.output);
  return {
    id: row.id,
    output: {
      title: output?.title,
      summary: output?.summary,
      text: output?.text,
      annotationCount: output?.annotations_count,
    },
    actions: app?.slug === ACTIONS_APP,
  };
}

/**
 * Every failed run is counted. Its detail is kept while it fits the byte bound; a run whose detail
 * no longer fits stays in the count and marks the context incomplete.
 */
function keptRuns(session: Session, failed: readonly FailedRun[]): readonly FailedRun[] {
  session.failedSeen += failed.length;
  const kept = failed.filter((run) => chargeKept(session, run));
  if (kept.length < failed.length) session.collection.truncated = true;
  return kept;
}

async function failedRuns(
  session: Session,
  head: string,
): Promise<readonly FailedRun[] | { readonly reason: GitHubReadRefusal }> {
  const runs = await failedRunPages(session, head, 1, []);
  return "reason" in runs ? runs : [...runs].sort((left, right) => left.id - right.id);
}

/** Pages are read one after another: whether the next is read depends on this one. */
async function failedRunPages(
  session: Session,
  head: string,
  page: number,
  runs: readonly FailedRun[],
): Promise<readonly FailedRun[] | { readonly reason: GitHubReadRefusal }> {
  const result = await fetchPage(
    session,
    `commits/${head}/check-runs`,
    { filter: "latest", per_page: "100", page: String(page) },
    "index",
  );
  if (result === undefined) return stopList(session, runs);
  // A page above the transport cap is not read: the list stops here and says it is incomplete.
  if ("reason" in result) return pageCut(result.reason) ? stopList(session, runs) : result;
  const rows = rowsOf(gitHubJsonObject(result.body)?.check_runs);
  if (rows === undefined) return BAD;
  const failed = rows.flatMap((row) => failedRun(row, head) ?? []);
  const found = [...runs, ...keptRuns(session, failed)];
  if (!result.more) return found;
  if (page === CHECK_PAGES) return stopList(session, found);
  return failedRunPages(session, head, page + 1, found);
}

/** The transport cut a page above its size cap: the page is left out, the rest still answers. */
function pageCut(reason: GitHubReadRefusal): boolean {
  return reason === "github-response-unavailable";
}

/** The list ends here unread: the context says so and no failed count is stated for it. */
function stopList(session: Session, runs: readonly FailedRun[]): readonly FailedRun[] {
  session.collection.truncated = true;
  session.listIncomplete = true;
  return runs;
}

function annotationRow(raw: unknown): Record<string, unknown> {
  const row = gitHubJsonObject(raw);
  if (row === undefined) throw new TypeError("Malformed CI annotation");
  return {
    path: row.path,
    startLine: row.start_line,
    endLine: row.end_line,
    level: row.annotation_level,
    message: row.message,
    title: row.title,
    details: row.raw_details,
  };
}

function readAnnotations(
  session: Session,
  run: FailedRun,
): Promise<{ readonly reason: GitHubReadRefusal } | undefined> {
  const count = run.output.annotationCount;
  return typeof count !== "number" || count < 1
    ? Promise.resolve(undefined)
    : annotationPages(session, run, 1, annotationPageLimit(session, run));
}

/** This run's share of the calls left, after the one its job read needs. */
function annotationPageLimit(session: Session, run: FailedRun): number {
  const share = Math.floor((CONTENT_CALLS - session.calls) / (session.runsLeft + 1));
  return Math.max(1, share - (run.actions ? 1 : 0));
}

/** Pages are read one after another: whether the next is read depends on this one. */
async function annotationPages(
  session: Session,
  run: FailedRun,
  page: number,
  limit: number,
): Promise<{ readonly reason: GitHubReadRefusal } | undefined> {
  const result = await fetchPage(session, `check-runs/${String(run.id)}/annotations`, {
    per_page: "50",
    page: String(page),
  });
  if (result === undefined) {
    session.collection.truncated = true;
    return undefined;
  }
  if ("reason" in result) {
    if (!pageCut(result.reason)) return result;
    session.collection.truncated = true;
    return undefined;
  }
  const rows = rowsOf(result.body);
  if (rows === undefined) return BAD;
  for (const row of rows)
    appendGitCiAnnotation(
      annotationRow(row),
      { kind: "check-run", id: run.id },
      logTextPolicy(session),
      session.collection,
    );
  if (!result.more) return undefined;
  if (page >= limit) {
    session.collection.truncated = true;
    return undefined;
  }
  return annotationPages(session, run, page + 1, limit);
}

const ITEM_LINE = /^\s*-\s/u;
const COMMENT_LINE = /^\s*#/u;
const BLOCK_SCALAR_HEADER = /^[|>][+-]?\d?[+-]?$/u;
const COMMENT_START = /\s#/u;

/**
 * A `key:` line, or `key: |` / `key: >` with chomping or indent marks and an optional comment. A
 * scan rather than one expression: an end-anchored pattern over the key and its tail backtracks
 * super-linearly on a long line that is not a key.
 */
function isKeyLine(line: string): boolean {
  // A list item needs no own branch: its "-" may start the key, which runs to the first colon.
  const rest = line.trimStart();
  const first = rest.charAt(0);
  if (first === "" || first === ":" || first === "#") return false;
  const colon = rest.indexOf(":");
  if (colon === -1) return false;
  const tail = rest.slice(colon + 1).trim();
  if (tail.startsWith("#")) return true;
  const comment = tail.search(COMMENT_START);
  const value = withoutNodeProperties(comment === -1 ? tail : tail.slice(0, comment).trimEnd());
  return value === "" || BLOCK_SCALAR_HEADER.test(value);
}

/**
 * The value without the anchor (`&name`) and tag (`!tag`, `!!str`) words before it, so
 * `key: &pw` reads as a bare key and `key: !!str |` as a block marker. A multi-line quoted scalar
 * (`key: "first`) has no marker and stays a documented limit.
 */
function withoutNodeProperties(value: string): string {
  const words = value.split(/\s+/u);
  let index = 0;
  while (index < words.length && /^[&!]/u.test(words[index] ?? "")) index += 1;
  return words.slice(index).join(" ");
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/**
 * The lines above a window that can own its first line: the chain of less indented `key:` or
 * `key: |` lines up to the top level, and the key of a list at the window's own indent when the
 * window starts with `- ` items. A less indented line that is no key (the first line of a block
 * scalar) is walked past and lowers the indent the next key must stay below, so a key above
 * unrelated top-level lines never owns the window.
 */
function owningKeys(lines: readonly string[], start: number): readonly string[] {
  const first = lines.slice(start).find((line) => line.trim() !== "");
  if (first === undefined) return [];
  let indent = indentOf(first);
  let listItems = ITEM_LINE.test(first);
  const chain: string[] = [];
  for (let index = start - 1; index >= 0 && (indent > 0 || listItems); index -= 1) {
    const line = lines[index] ?? "";
    if (!ownsLine(line, indent, listItems)) {
      // Any indented line between key and window ends the key's reach: only a less indented
      // line (a block value's first line) may be walked past, and only down to its own indent.
      // A plain line at or left of the list's own indent ends the list: its key cannot be above it.
      if (line.trim() !== "") {
        listItems &&= !endsList(line, indent);
        indent = Math.min(indent, indentOf(line));
      }
      continue;
    }
    chain.unshift(line);
    indent = indentOf(line);
    listItems = false;
  }
  return chain;
}

/** A line that is no item and no comment of the window's list, at or left of its indent. */
function endsList(line: string, indent: number): boolean {
  return indentOf(line) <= indent && !ITEM_LINE.test(line) && !COMMENT_LINE.test(line);
}

/** A key line above a window line at `indent`: less indented, or the key of the window's own list. */
function ownsLine(line: string, indent: number, listItems: boolean): boolean {
  if (line.trim() === "" || !isKeyLine(line)) return false;
  const own = indentOf(line);
  return own < indent || (listItems && own === indent && !ITEM_LINE.test(line));
}

/**
 * The end of a failed job's log that explains it: the last lines up to GitHub's last `##[error]`
 * mark, or the log's last lines when it has none. Line times are dropped; the text stays untrusted.
 * `project` sees the window and the keys that own its first line (a key above the window,
 * `password: |`, still makes the value inside it a secret); text far from the window never
 * decides what the window shows.
 */
export function gitHubJobLogExcerpt(
  log: string,
  project: (text: string) => string = (text) => text,
): string {
  const lines = log.split("\n").map((line) => line.replace(/\r$/u, "").replace(LOG_LINE_TIME, ""));
  while (lines.length > 0 && lines.at(-1)?.trim() === "") lines.pop();
  let end = lines.length;
  while (end > 0 && !(lines[end - 1] ?? "").startsWith("##[error]")) end -= 1;
  if (end === 0) end = lines.length;
  const start = Math.max(0, end - LOG_EXCERPT_LINES);
  const prefix = owningKeys(lines, start);
  const input = [...prefix, ...lines.slice(start, end)];
  const projected = project(input.join("\n")).split("\n");
  // A refused block collapses lines: the prefix can then no longer be told from the window.
  return (projected.length === input.length ? projected.slice(prefix.length) : projected).join(
    "\n",
  );
}

function logRead(repository: GitHubRepository, job: number): GitHubRestReadRequest {
  return {
    kind: "rest",
    accept: "log",
    path: `/repositories/${String(repository.id)}/actions/jobs/${String(job)}/logs`,
    query: new URLSearchParams(),
  };
}

/**
 * Reads a failed job's log end. A log that cannot be read, or whose storage cannot, leaves the rest
 * of the context intact; any other refusal ends the read with its own reason.
 */
async function readJobLog(
  session: Session,
  job: { readonly id: number; readonly name: unknown },
  source: GitCiFailureSourceRef,
): Promise<GitHubReviewReadRefusal | undefined> {
  if (session.logsRead >= LOG_EXCERPTS || session.calls >= CONTENT_CALLS) {
    session.logUnavailable = true;
    return undefined;
  }
  session.calls += 1;
  session.logsRead += 1;
  const reply = gitHubReviewReadReply(await session.read(logRead(session.repository, job.id)));
  if ("reason" in reply && !LOG_DEGRADABLE.has(reply.reason)) return reply;
  if ("reason" in reply || typeof reply.body !== "string") {
    session.logUnavailable = true;
    return undefined;
  }
  if (reply.exposesCredential !== undefined) session.floors.add(reply.exposesCredential);
  const excerpt = gitHubJobLogExcerpt(reply.body, (text) =>
    projectLogText(stripVTControlCharacters(text)),
  );
  keepLogExcerpt(session, excerpt, job, source);
  return undefined;
}

function keepLogExcerpt(
  session: Session,
  excerpt: string,
  job: { readonly id: number; readonly name: unknown },
  source: GitCiFailureSourceRef,
): void {
  if (excerpt === "") return;
  if (!chargeKept(session, excerpt)) {
    session.collection.truncated = true;
    return;
  }
  appendGitCiLog(excerpt, job, source, logTextPolicy(session), session.collection);
}

function jobOf(body: unknown, run: FailedRun, head: string): Record<string, unknown> | undefined {
  const row = gitHubJsonObject(body);
  if (
    row?.id !== run.id ||
    row.head_sha !== head ||
    !isGitCiPositive(row.run_id) ||
    !(Array.isArray(row.steps) || row.steps === null || row.steps === undefined)
  )
    return undefined;
  return { ...row, steps: row.steps ?? [] };
}

async function readJob(
  session: Session,
  run: FailedRun,
  head: string,
): Promise<{ readonly reason: GitHubReadRefusal } | undefined> {
  const result = await fetchPage(session, `actions/jobs/${String(run.id)}`, {});
  if (result === undefined) {
    session.collection.truncated = true;
    return undefined;
  }
  if ("reason" in result) {
    if (!DEGRADABLE.has(result.reason)) return result;
    session.jobDetailUnavailable = true;
    return undefined;
  }
  const job = jobOf(result.body, run, head);
  if (job === undefined || !isGitCiPositive(job.run_id)) return BAD;
  const key = `workflow-run:${String(job.run_id)}`;
  if (!session.sources.has(key) && session.sources.size >= GIT_CI_FAILURE_MAX_SOURCES) {
    session.collection.truncated = true;
    return undefined;
  }
  session.sources.add(key);
  const source = { kind: "workflow-run", id: job.run_id } as const;
  appendGitCiJob(job, source, textPolicy(session), session.collection);
  return isGitCiFailedCompletion(job)
    ? readJobLog(session, { id: run.id, name: job.name }, source)
    : undefined;
}

async function readRun(
  session: Session,
  run: FailedRun,
  head: string,
): Promise<{ readonly reason: GitHubReadRefusal } | "full" | undefined> {
  const key = `check-run:${String(run.id)}`;
  if (session.sources.size >= GIT_CI_FAILURE_MAX_SOURCES) {
    session.collection.truncated = true;
    return "full";
  }
  session.sources.add(key);
  session.runsLeft -= 1;
  const { output } = run;
  appendGitCiCheckSummary(
    { title: output.title, summary: output.summary, text: output.text },
    { kind: "check-run", id: run.id },
    textPolicy(session),
    session.collection,
  );
  const annotations = await readAnnotations(session, run);
  if (annotations !== undefined) return annotations;
  return run.actions ? readJob(session, run, head) : undefined;
}

async function pullSnapshot(
  session: Session,
  number: number,
): Promise<ReturnType<typeof githubPullSnapshot> | { readonly reason: GitHubReadRefusal }> {
  // The pull request's own identity is read last too, so it always has its reserved call.
  const result = await fetchPage(session, `pulls/${String(number)}`, {}, "identity");
  if (result === undefined) return BAD;
  if ("reason" in result) return result;
  return githubPullSnapshot(result.body) ?? BAD;
}

/**
 * The head's combined status: red legacy statuses are failures GitHub never lists as check runs.
 * A read that is refused for permissions, or does not reach the end, is stated, not hidden.
 */
async function readStatuses(
  session: Session,
  head: string,
): Promise<{ readonly reason: GitHubReadRefusal } | undefined> {
  const result = await fetchPage(
    session,
    `commits/${head}/status`,
    { per_page: String(STATUS_LIMIT) },
    "index",
  );
  if (result === undefined) {
    session.statusUnavailable = true;
    return undefined;
  }
  if ("reason" in result) {
    if (!DEGRADABLE.has(result.reason)) return result;
    session.statusUnavailable = true;
    return undefined;
  }
  const rows = rowsOf(gitHubJsonObject(result.body)?.statuses);
  if (rows === undefined) return BAD;
  const policy = logTextPolicy(session);
  const failed = rows.flatMap((row) => failedStatus(row, policy) ?? []);
  // A status read before the list stopped is kept; the rest is stated as unread.
  const kept = failed.filter((entry) => chargeKept(session, entry));
  session.failedStatuses.push(...kept);
  if (kept.length < failed.length || result.more) session.statusUnavailable = true;
  return undefined;
}

/**
 * A legacy status's context and description are provider text like a check run's: terminal
 * sequences are stripped, the whole value is tested for the connection's credential and redacted
 * with the same policy before anything bounds it.
 */
function failedStatus(
  row: Record<string, unknown>,
  policy: GitCiFailureTextPolicy,
): GitHubFailedStatus | undefined {
  if (!FAILED_STATES.has(row.state) || typeof row.context !== "string" || row.context === "")
    return undefined;
  const description = typeof row.description === "string" ? row.description : "";
  const clean = (text: string): string => policy.redact(policy.stripTerminal(text));
  const details = statusDetailsPlace(row.target_url);
  return {
    context: clean(row.context),
    description: clean(description),
    ...(details === undefined ? {} : { details: clean(details) }),
  };
}

/**
 * The files the pull request changes, read from its own file list. The list is kept only as names
 * to relate annotations to the change; a list that is refused for permissions or not read to its
 * end leaves a path outside it unknown rather than outside the change.
 */
function keepFileNames(session: Session, rows: readonly Record<string, unknown>[]): void {
  for (const row of rows)
    for (const name of [row.filename, row.previous_filename])
      if (typeof name === "string") session.changedFiles.add(name);
}

async function readChangedFiles(
  session: Session,
  number: number,
  page = 1,
): Promise<{ readonly reason: GitHubReadRefusal } | undefined> {
  const result = await fetchPage(
    session,
    `pulls/${String(number)}/files`,
    { per_page: FILE_PAGE_SIZE, page: String(page) },
    "index",
  );
  if (result === undefined) return undefined;
  // The list only serves the optional `inChange` hint: whatever keeps it from being read leaves
  // the paths unknown, never the whole explanation refused.
  if ("reason" in result) return FILE_LIST_DEGRADABLE.has(result.reason) ? undefined : result;
  const rows = rowsOf(result.body);
  if (rows === undefined) return BAD;
  keepFileNames(session, rows);
  if (result.more)
    return page >= FILE_PAGES ? undefined : readChangedFiles(session, number, page + 1);
  session.changedFilesKnown = true;
  return undefined;
}

/** Where a status's details are: host and path only, no scheme, credentials, query or fragment. */
function statusDetailsPlace(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048 || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  return `${url.hostname}${url.pathname === "/" ? "" : url.pathname}`;
}

async function collectRuns(
  session: Session,
  head: string,
): Promise<{ readonly runs: number } | { readonly reason: GitHubReadRefusal }> {
  const runs = await failedRuns(session, head);
  if ("reason" in runs) return runs;
  session.runsLeft = runs.length;
  const refused = await readRunsFrom(session, runs, 0, head);
  return refused ?? { runs: session.failedSeen };
}

/** Runs are read one after another: the session's call, source and byte bounds are shared. */
async function readRunsFrom(
  session: Session,
  runs: readonly FailedRun[],
  index: number,
  head: string,
): Promise<{ readonly reason: GitHubReadRefusal } | undefined> {
  const run = runs[index];
  if (run === undefined) return undefined;
  const outcome = await readRun(session, run, head);
  if (outcome === "full") return undefined;
  if (outcome !== undefined) return outcome;
  return readRunsFrom(session, runs, index + 1, head);
}

type Snapshot = NonNullable<ReturnType<typeof githubPullSnapshot>>;

/** The head of the pull request after the read must be the head the read started at. */
async function unchangedSince(
  session: Session,
  number: number,
  first: Snapshot,
): Promise<{ readonly reason: GitHubReadRefusal } | undefined> {
  const last = await pullSnapshot(session, number);
  if (last === undefined) return BAD;
  if ("reason" in last) return last;
  return last.head === first.head && last.base === first.base
    ? undefined
    : { reason: "pull-request-changed" };
}

function statusSpellsCredential(session: Session): boolean {
  return session.failedStatuses.some((entry) =>
    [...session.floors].some(
      (floor) =>
        spellsGitHubCredential(floor, entry.context) ||
        spellsGitHubCredential(floor, entry.description) ||
        spellsGitHubCredential(floor, entry.details ?? ""),
    ),
  );
}

async function observe(
  session: Session,
  number: number,
): Promise<GitHubCheckFailures | { readonly reason: GitHubReadRefusal }> {
  const first = await pullSnapshot(session, number);
  if (first === undefined) return BAD;
  if ("reason" in first) return first;
  const unread = await readStatuses(session, first.head);
  if (unread !== undefined) return unread;
  const files = await readChangedFiles(session, number);
  if (files !== undefined) return files;
  const collected = await collectRuns(session, first.head);
  if ("reason" in collected) return collected;
  const moved = await unchangedSince(session, number, first);
  if (moved !== undefined) return moved;
  if (session.credentialSeen || statusSpellsCredential(session))
    return { reason: "credential-reflected" };
  const context = boundGitCiFailureContext(
    {
      repository: `${session.repository.owner}/${session.repository.name}`,
      prNumber: number,
      headSha: first.head,
      baseSha: first.base,
      sourceCount: session.sources.size,
      pages: session.calls,
      bytes: session.bytes,
    },
    session.collection,
  );
  if (!isGitCiFailureContextResult({ status: "observed", context })) return BAD;
  const { floors } = session;
  return {
    context,
    failedCheckCount: collected.runs,
    jobDetailUnavailable: session.jobDetailUnavailable,
    logUnavailable: session.logUnavailable,
    checkCountKnown: !session.listIncomplete,
    failedStatuses: session.failedStatuses,
    statusUnavailable: session.statusUnavailable,
    confidential: (text) => [...floors].some((floor) => floor(text)),
    changedFiles: session.changedFiles,
    changedFilesKnown: session.changedFilesKnown,
  };
}

/**
 * Reads why the checks of one pull request failed, at the head it has now. The provider owns how
 * rows are read; `keiko-contracts` owns how they are cleaned and bounded, which is the same code
 * Git Delivery's CI observation uses. The result is untrusted diagnostic data.
 */
export async function readGitHubCheckFailures(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  number: number,
): Promise<GitHubCheckFailureOutcome> {
  const session: Session = {
    read,
    repository,
    collection: createGitCiFailureCollection(),
    sources: new Set(),
    floors: new Set(),
    changedFiles: new Set(),
    changedFilesKnown: false,
    runsLeft: 0,
    calls: 0,
    bytes: 0,
    jobDetailUnavailable: false,
    logsRead: 0,
    logUnavailable: false,
    listIncomplete: false,
    failedSeen: 0,
    failedStatuses: [],
    statusUnavailable: false,
    credentialSeen: false,
  };
  try {
    return await observe(session, number);
  } catch (error) {
    // A row of the wrong shape is a malformed response, not a defect of this process.
    if (error instanceof TypeError) return BAD;
    throw error;
  }
}

import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { ManagedMcpToolResult } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import {
  GIT_CI_FAILURE_LOG_EXCERPT_BYTES,
  gitCiTailText,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery-provider";
import { projectGitHubAuthoredText } from "./authoredText.js";
import { spellsGitHubCredential, type GitHubCheckFailures } from "./checkFailures.js";
import { GITHUB_READ_MAX_ITEMS } from "./registry.js";
import { fitGitHubResult } from "./resultFit.js";
import { githubReadRefusal } from "./refusals.js";

const JOB_LEVEL_PATH = ".github";
/** The shared context cuts a path at 256 bytes, with a mark; a path this long may be cut. */
const PATH_MAY_BE_CUT_BYTES = 240;
const JOB_TEXT = "Workflow job failed.";
const JOB_DETAIL_NOTE =
  "Workflow job steps could not be read with this connection's permissions. Name the missing detail.";

const LOG_NOTE =
  "Not every failed job's log could be excerpted, so some last log lines are missing. Name the missing detail.";

const STATUS_NOTE =
  "Commit statuses could not be read completely, so more checks may have failed. Name the missing detail.";

const LEFT_OUT_NOTE =
  "Some failure rows or text were left out to fit the size limit, so more may have failed. Name the missing detail.";

type TextFormat = "markdown" | "plain";
type Entry = GitHubCheckFailures["context"]["entries"][number];

interface TextBudget {
  remaining: number;
  hidden: number;
  trimmed: boolean;
}

/**
 * A check summary is Markdown. An annotation or a status is plain text, where `<!--` is ordinary
 * text and an unterminated one must not cut off everything after it, as in a job log.
 */
function shown(
  value: string,
  budget: TextBudget,
  cap: number,
  format: TextFormat = "markdown",
): string {
  const fact = projectGitHubAuthoredText(
    value,
    undefined,
    Math.min(budget.remaining, cap),
    format === "plain" ? { markdown: false } : {},
  );
  budget.remaining -= Buffer.byteLength(fact.text);
  budget.hidden += fact.hiddenContentCount;
  budget.trimmed ||= fact.trimmed;
  return fact.text;
}

/** A log excerpt keeps its end within the budget: the lines where the failed step says why. */
function shownTail(value: string, budget: TextBudget): string {
  const fact = projectGitHubAuthoredText(value, undefined, Number.MAX_SAFE_INTEGER, {
    markdown: false,
  });
  const text = gitCiTailText(
    fact.text,
    Math.max(0, Math.min(budget.remaining, GIT_CI_FAILURE_LOG_EXCERPT_BYTES)),
  );
  budget.remaining -= Buffer.byteLength(text);
  budget.hidden += fact.hiddenContentCount;
  budget.trimmed ||= text !== fact.text;
  return text;
}

function entryText(entry: Entry, budget: TextBudget): string {
  // The shared text of a job states that a required job failed; this read does not assess requirements.
  if (entry.kind === "job") return JOB_TEXT;
  if (entry.kind === "log") return shownTail(entry.text, budget);
  return shown(entry.text, budget, 2048, entryFormat(entry));
}

function entryFormat(entry: Entry): TextFormat {
  return entry.kind === "annotation" ? "plain" : "markdown";
}

/**
 * The id of the entry's source under the name of what it is. A job, step or log belongs to a
 * workflow run, whose id `github.rerun-failed-jobs` takes; a check summary or annotation belongs to
 * a check run, whose id is a different number that is never a run id.
 */
function sourceId(entry: Entry): { readonly runId: number } | { readonly checkRunId: number } {
  return entry.sourceKind === "workflow-run"
    ? { runId: entry.sourceId }
    : { checkRunId: entry.sourceId };
}

function entryItem(
  entry: Entry,
  budget: TextBudget,
  failures: GitHubCheckFailures,
): CatalogJsonObject {
  return {
    type: entry.kind,
    ...sourceId(entry),
    title: shown(entry.title, budget, 256, entryFormat(entry)),
    text: entryText(entry, budget),
    ...(entry.path === undefined ? {} : { path: shown(entry.path, budget, 256, "plain") }),
    ...(entry.startLine === undefined ? {} : { line: entry.startLine }),
    ...relation(entry, failures),
    untrusted: true,
  };
}

/** Whether an annotation's file is among the files the pull request changes, computed here. */
function relation(
  entry: Entry,
  failures: GitHubCheckFailures,
): { readonly inChange: "inside" | "outside" | "unknown" } | Record<string, never> {
  if (entry.kind !== "annotation" || entry.path === undefined) return {};
  // GitHub puts a job-level annotation, one about the job rather than a file, on this path.
  if (entry.path === JOB_LEVEL_PATH) return { inChange: "unknown" };
  // A cut path names no file: it is compared whole or not at all.
  if (Buffer.byteLength(entry.path) >= PATH_MAY_BE_CUT_BYTES) return { inChange: "unknown" };
  if (failures.changedFiles.has(entry.path)) return { inChange: "inside" };
  return { inChange: failures.changedFilesKnown ? "outside" : "unknown" };
}

function statusItem(
  entry: GitHubCheckFailures["failedStatuses"][number],
  budget: TextBudget,
): CatalogJsonObject {
  const title = shown(entry.context, budget, 256, "plain");
  return {
    type: "status",
    id: title,
    title,
    text: shown(entry.description, budget, 2048, "plain"),
    ...(entry.details === undefined ? {} : { details: shown(entry.details, budget, 512, "plain") }),
    untrusted: true,
  };
}

const GAP_NOTES = [
  ["left-out", LEFT_OUT_NOTE],
  ["status", STATUS_NOTE],
  ["job-detail", JOB_DETAIL_NOTE],
  ["log", LOG_NOTE],
] as const;

/**
 * The closed flags of what this read could not cover, in the order the model is told. The card
 * localises them; the model reads the English note.
 */
function summaryGaps(
  failures: GitHubCheckFailures,
  leftOut: boolean,
): readonly (typeof GAP_NOTES)[number][0][] {
  const present = {
    "left-out": leftOut,
    status: failures.statusUnavailable,
    "job-detail": failures.jobDetailUnavailable,
    log: failures.logUnavailable,
  };
  return GAP_NOTES.flatMap(([gap]) => (present[gap] ? [gap] : []));
}

function summaryNote(gaps: readonly (typeof GAP_NOTES)[number][0][]): string | undefined {
  const notes = GAP_NOTES.flatMap(([gap, note]) => (gaps.includes(gap) ? [note] : []));
  return notes.length === 0 ? undefined : notes.join(" ");
}

function spellsCredential(failures: GitHubCheckFailures): boolean {
  const texts = [
    ...failures.context.entries.flatMap((entry) => [entry.title, entry.text, entry.path ?? ""]),
    ...failures.failedStatuses.flatMap((entry) => [
      entry.context,
      entry.description,
      entry.details ?? "",
    ]),
  ];
  return texts.some((text) => spellsGitHubCredential(failures.confidential, text));
}

/** A count is stated only when every list it comes from was read to its end. */
function countIsKnown(failures: GitHubCheckFailures): boolean {
  return failures.checkCountKnown && !failures.statusUnavailable;
}

function summaryItem(
  failures: GitHubCheckFailures,
  countKnown: boolean,
  leftOut: boolean,
): CatalogJsonObject {
  const gaps = summaryGaps(failures, leftOut);
  const note = summaryNote(gaps);
  return {
    type: "summary",
    commit: failures.context.headSha,
    base: failures.context.baseSha,
    ...(countKnown
      ? { checkCount: failures.failedCheckCount + failures.failedStatuses.length }
      : {}),
    status:
      failures.context.completeness.complete && countKnown && !leftOut ? "complete" : "incomplete",
    ...(note === undefined ? {} : { text: note, gaps: [...gaps] }),
  };
}

type Row =
  | { readonly kind: "entry"; readonly entry: Entry }
  | { readonly kind: "status"; readonly entry: GitHubCheckFailures["failedStatuses"][number] };

/**
 * What the explanation cannot lose comes first: the job and its steps carry the workflow run id a
 * re-run takes, the log says why it failed; then the check summaries, the red statuses and last
 * the annotations, which are the most numerous.
 */
function priority(row: Row): number {
  if (row.kind === "status") return 3;
  switch (row.entry.kind) {
    case "job":
    case "step":
      return 0;
    case "log":
      return 1;
    case "annotation":
      return 4;
    default:
      return 2;
  }
}

/** The rows in the order they are shown, and how many did not fit the schema's row bound. */
function selectedRows(failures: GitHubCheckFailures): {
  readonly rows: readonly Row[];
  readonly dropped: number;
} {
  const all: readonly Row[] = [
    ...failures.context.entries.map((entry): Row => ({ kind: "entry", entry })),
    ...failures.failedStatuses.map((entry): Row => ({ kind: "status", entry })),
  ];
  // One row is the summary; the rest is cut by priority, never by position.
  const room = GITHUB_READ_MAX_ITEMS - 1;
  const kept = new Set(
    all
      .map((row, index) => ({ index, rank: priority(row) }))
      .sort((left, right) => left.rank - right.rank || left.index - right.index)
      .slice(0, room)
      .map(({ index }) => index),
  );
  return { rows: all.filter((_, index) => kept.has(index)), dropped: all.length - kept.size };
}

function rowItem(row: Row, budget: TextBudget, failures: GitHubCheckFailures): CatalogJsonObject {
  return row.kind === "status"
    ? statusItem(row.entry, budget)
    : entryItem(row.entry, budget, failures);
}

/**
 * The failure context as a Chat read: counts and a trusted summary row first, then each bounded
 * provider entry as untrusted data. A credential the transport recognises refuses the whole read.
 * Text is budgeted by priority so annotations never starve the job and log rows, and the rows
 * stay within the result schema's bound; anything left out is said in the summary.
 */
export function checkFailuresResult(
  failures: GitHubCheckFailures,
  limits: { readonly maxTextBytes: number; readonly maxResultBytes: number },
): ManagedMcpToolResult {
  const { context } = failures;
  if (spellsCredential(failures)) return githubReadRefusal("credential-reflected");
  const budget: TextBudget = { remaining: limits.maxTextBytes, hidden: 0, trimmed: false };
  const { rows, dropped } = selectedRows(failures);
  const byPriority = rows
    .map((row, index) => ({ row, index }))
    .sort((left, right) => priority(left.row) - priority(right.row) || left.index - right.index);
  const built = byPriority.map(({ row, index }) => ({
    index,
    item: rowItem(row, budget, failures),
  }));
  // Back into the order GitHub listed the rows; the array is this function's own.
  built.sort((left, right) => left.index - right.index);
  const entries = built.map(({ item }) => item);
  const leftOut = dropped > 0 || budget.trimmed;
  const countKnown = countIsKnown(failures);
  const summary = summaryItem(failures, countKnown, leftOut);
  const data = {
    outcome: "succeeded",
    operation: "github.check-failures",
    repository: context.repository,
    hiddenContentCount: budget.hidden,
    nativeRefused: false,
    truncated:
      leftOut || !context.completeness.complete || !countKnown || failures.jobDetailUnavailable,
    revision: context.headSha,
    baseRevision: context.baseSha,
  };
  const fitted = fitGitHubResult(data, [summary, ...entries], limits.maxResultBytes);
  return fitted === undefined
    ? githubReadRefusal("github-response-unavailable", { truncated: true })
    : { data: fitted };
}

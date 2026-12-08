import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { ManagedMcpToolResult } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import {
  GIT_CI_FAILURE_LOG_EXCERPT_BYTES,
  gitCiTailText,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery-provider";
import { projectGitHubAuthoredText } from "./authoredText.js";
import { spellsGitHubCredential, type GitHubCheckFailures } from "./checkFailures.js";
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

interface TextBudget {
  remaining: number;
  hidden: number;
  trimmed: boolean;
}

function shown(value: string, budget: TextBudget, cap: number): string {
  const fact = projectGitHubAuthoredText(value, undefined, Math.min(budget.remaining, cap));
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

function entryText(
  entry: GitHubCheckFailures["context"]["entries"][number],
  budget: TextBudget,
): string {
  // The shared text of a job states that a required job failed; this read does not assess requirements.
  if (entry.kind === "job") return JOB_TEXT;
  return entry.kind === "log" ? shownTail(entry.text, budget) : shown(entry.text, budget, 2048);
}

/**
 * The id of the entry's source under the name of what it is. A job, step or log belongs to a
 * workflow run, whose id `github.rerun-failed-jobs` takes; a check summary or annotation belongs to
 * a check run, whose id is a different number that is never a run id.
 */
function sourceId(
  entry: GitHubCheckFailures["context"]["entries"][number],
): { readonly runId: number } | { readonly checkRunId: number } {
  return entry.sourceKind === "workflow-run"
    ? { runId: entry.sourceId }
    : { checkRunId: entry.sourceId };
}

function entryItem(
  entry: GitHubCheckFailures["context"]["entries"][number],
  budget: TextBudget,
  failures: GitHubCheckFailures,
): CatalogJsonObject {
  return {
    type: entry.kind,
    ...sourceId(entry),
    title: shown(entry.title, budget, 256),
    text: entryText(entry, budget),
    ...(entry.path === undefined ? {} : { path: shown(entry.path, budget, 256) }),
    ...(entry.startLine === undefined ? {} : { line: entry.startLine }),
    ...relation(entry, failures),
    untrusted: true,
  };
}

/** Whether an annotation's file is among the files the pull request changes, computed here. */
function relation(
  entry: GitHubCheckFailures["context"]["entries"][number],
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
  const title = shown(entry.context, budget, 256);
  return {
    type: "status",
    id: title,
    title,
    text: shown(entry.description, budget, 2048),
    ...(entry.details === undefined ? {} : { details: shown(entry.details, budget, 512) }),
    untrusted: true,
  };
}

function summaryNote(failures: GitHubCheckFailures): string | undefined {
  const notes = [
    ...(failures.statusUnavailable ? [STATUS_NOTE] : []),
    ...(failures.jobDetailUnavailable ? [JOB_DETAIL_NOTE] : []),
    ...(failures.logUnavailable ? [LOG_NOTE] : []),
  ];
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

function summaryItem(failures: GitHubCheckFailures, countKnown: boolean): CatalogJsonObject {
  const note = summaryNote(failures);
  return {
    type: "summary",
    commit: failures.context.headSha,
    base: failures.context.baseSha,
    ...(countKnown
      ? { checkCount: failures.failedCheckCount + failures.failedStatuses.length }
      : {}),
    status: failures.context.completeness.complete && countKnown ? "complete" : "incomplete",
    ...(note === undefined ? {} : { text: note }),
  };
}

/**
 * The failure context as a Chat read: counts and a trusted summary row first, then each bounded
 * provider entry as untrusted data. A credential the transport recognises refuses the whole read.
 */
export function checkFailuresResult(
  failures: GitHubCheckFailures,
  limits: { readonly maxTextBytes: number; readonly maxResultBytes: number },
): ManagedMcpToolResult {
  const { context } = failures;
  if (spellsCredential(failures)) return githubReadRefusal("credential-reflected");
  const budget: TextBudget = { remaining: limits.maxTextBytes, hidden: 0, trimmed: false };
  const entries = [
    ...context.entries.map((entry) => entryItem(entry, budget, failures)),
    ...failures.failedStatuses.map((entry) => statusItem(entry, budget)),
  ];
  const countKnown = countIsKnown(failures);
  const summary = summaryItem(failures, countKnown);
  const data = {
    outcome: "succeeded",
    operation: "github.check-failures",
    repository: context.repository,
    hiddenContentCount: budget.hidden,
    nativeRefused: false,
    truncated:
      budget.trimmed ||
      !context.completeness.complete ||
      !countKnown ||
      failures.jobDetailUnavailable,
    revision: context.headSha,
    baseRevision: context.baseSha,
  };
  const fitted = fitGitHubResult(data, [summary, ...entries], limits.maxResultBytes);
  return fitted === undefined
    ? githubReadRefusal("github-response-unavailable", { truncated: true })
    : { data: fitted };
}

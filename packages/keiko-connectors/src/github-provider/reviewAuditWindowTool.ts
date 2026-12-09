import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { ManagedMcpToolResult } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type { GitHubReadBinding } from "./provider.js";
import type { GitHubRepository } from "./repositoryScope.js";
import {
  auditGitHubPullReviews,
  type GitHubDismissalsGapCounts,
  type GitHubAuditTemplate,
  type GitHubReviewAudit,
} from "./reviewAudit.js";
import { withRecordedTemplates } from "./reviewAuditHistory.js";
import {
  operationRequest,
  pagedRows,
  readDismissals,
  readPull,
  type Refused,
  type Rows,
} from "./reviewAuditReads.js";
import {
  observation,
  resultData,
  type GitHubReviewAuditObservation,
  type WindowedPull,
} from "./reviewAuditResult.js";
import {
  addToTally,
  listedReviewers,
  mergedDecision,
  parseAuditWindow,
  type GitHubAuditTally,
  type GitHubAuditWindow,
  type GitHubAuditWindowEcho,
  type GitHubWindowEntry,
} from "./reviewAuditWindow.js";
import {
  GITHUB_AUDIT_LIST_PART_SIZES,
  continuationCursor,
  isWindowCursor,
  readWindowChunk,
  startOfWindow,
  windowFingerprint,
  type createWindowMemo,
  type WindowReads,
} from "./reviewAuditWindowRun.js";
import type { GitHubReviewRead } from "./reviewPull.js";

const WINDOW_KEYS = ["since", "until", "mergedOnly", "author", "reviewer", "cursor"] as const;

export function windowed(args: CatalogJsonObject): boolean {
  return WINDOW_KEYS.some((key) => args[key] !== undefined);
}

/**
 * A continuation lives in Keiko's memory only: a restart, many newer questions or a changed
 * filter leaves its cursor unknown. The model starts the question again instead of retrying it.
 */
const CURSOR_NOT_HELD =
  "This continuation is no longer held, or belongs to another question. Start the audit again with the same filters and without a cursor.";

export type WindowMemo = ReturnType<typeof createWindowMemo>;

export interface Audited {
  readonly repository: GitHubRepository;
  readonly binding: GitHubReadBinding;
  readonly read: GitHubReviewRead;
  readonly templates: readonly GitHubAuditTemplate[];
  /** Milliseconds since the epoch; where a question's first call started. */
  readonly now: () => number;
}

/**
 * One page of GitHub's list, the most recently active first. Every window lists all states, so a
 * pull request that is reopened or closed during a walk never leaves the list and shifts its rows.
 */
async function listWindowPage(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  page: number,
): Promise<Rows | Refused> {
  return await pagedRows(
    read,
    (at, size) => {
      const request = operationRequest(
        "github.pull-requests",
        repository,
        { state: "all", page: at },
        size,
      );
      if (request?.kind === "rest") {
        request.query.set("sort", "updated");
        request.query.set("direction", "desc");
      }
      return request;
    },
    page,
    GITHUB_AUDIT_LIST_PART_SIZES,
  );
}

function echoOf(args: CatalogJsonObject, window: GitHubAuditWindow): GitHubAuditWindowEcho {
  const { since, until } = args;
  return {
    mergedOnly: window.mergedOnly,
    ...(typeof since === "string" ? { since } : {}),
    ...(typeof until === "string" ? { until } : {}),
    ...(window.author === undefined ? {} : { author: window.author }),
    ...(window.reviewer === undefined ? {} : { reviewer: window.reviewer }),
  };
}

/**
 * What the dates of a result mean, so a count is never read against another range: a pull request
 * is placed by its merge date for a merged-only question and by its last activity otherwise; a bare
 * day is a UTC day; the reviewers are counted over every review of a matching pull request, whenever
 * it was written.
 */
function dateBasis(window: GitHubAuditWindow): Record<string, string> {
  return {
    placedBy: window.mergedOnly ? "merged_at" : "updated_at",
    bareDays: "utc",
    reviews: "all-dates",
  };
}

/**
 * What the merge decisions mean, so the model never reads `noApproval` as "merged without any
 * approval": an approval counts only when written on the merged commit, and a reviewer's request
 * for changes blocks whichever commit it was written on until they decide again or it is dismissed.
 */
const DECISION_BASIS = {
  approval: "on-merged-commit",
  changesRequested: "latest-decision-any-commit",
} as const;

function windowFacts(
  echo: GitHubAuditWindowEcho,
  tally: GitHubAuditTally,
  complete: boolean,
  window: GitHubAuditWindow,
): Record<string, unknown> {
  const { decisions } = tally;
  return {
    ...echo,
    dateBasis: dateBasis(window),
    decisionBasis: DECISION_BASIS,
    scanned: tally.scanned,
    pulls: tally.matched,
    merged: tally.merged,
    notMerged: tally.notMerged,
    decisions: {
      approved: decisions.approved,
      changesRequested: decisions["changes-requested"],
      noApproval: decisions["no-approval"],
      unverified: decisions.unverified,
    },
    ...listedReviewers(tally),
    reviewsIncomplete: tally.reviewsIncomplete,
    reviewerUnknown: tally.reviewerUnknown,
    outsideDecisions: tally.outsideDecisions,
    complete,
  };
}

function windowObservation(
  audit: GitHubReviewAudit,
  templates: number,
  tally: GitHubAuditTally,
  complete: boolean,
): GitHubReviewAuditObservation {
  const { decisions } = tally;
  return {
    ...observation(audit, templates),
    truncated: tally.truncated || !complete || tally.reviewsIncomplete > 0,
    windowed: true,
    merged: tally.merged,
    approved: decisions.approved,
    changesRequested: decisions["changes-requested"],
    noApproval: decisions["no-approval"],
    unverified: decisions.unverified,
    reviewers: tally.reviewers.size,
    complete,
    reviewsIncomplete: tally.reviewsIncomplete,
    reviewerUnknown: tally.reviewerUnknown,
    outsideDecisions: tally.outsideDecisions,
    dismissalsRefused: tally.dismissalsGaps.refused,
    dismissalsPageBound: tally.dismissalsGaps["page-bound"],
    dismissalsUnreadable: tally.dismissalsGaps["unreadable-row"],
  };
}

function windowedPulls(
  audit: GitHubReviewAudit,
  entries: readonly GitHubWindowEntry[],
): readonly WindowedPull[] {
  return audit.pulls.map((pull, index) => {
    const entry = entries[index];
    if (entry?.listed.mergedAt === undefined) return { ...pull, merged: false };
    const { head, mergedAt } = entry.listed;
    return { ...pull, merged: true, decision: mergedDecision(entry.pull, head, mergedAt) };
  });
}

/**
 * Where a windowed call stands: the progress it starts from, or the start of the window. A cursor
 * is a continuation of this very question that Keiko still holds; any other is refused.
 */
function windowStart(
  args: CatalogJsonObject,
  fingerprint: string,
  memo: WindowMemo,
  now: () => number,
): ReturnType<typeof startOfWindow> | undefined {
  if (args.cursor === undefined) return startOfWindow(now(), fingerprint);
  if (!isWindowCursor(args.cursor)) return undefined;
  const progress = memo.find(args.cursor);
  return progress?.question === fingerprint ? progress : undefined;
}

interface Collected {
  readonly window: GitHubAuditWindow;
  readonly fingerprint: string;
  readonly from: ReturnType<typeof startOfWindow>;
  readonly entries: readonly GitHubWindowEntry[];
  readonly scanned: number;
  readonly evaluated: readonly number[];
  readonly reviewsIncomplete: number;
  readonly reviewerUnknown: number;
  readonly dismissalsGaps: GitHubDismissalsGapCounts;
  readonly next: ReturnType<typeof startOfWindow>["position"] | undefined;
  readonly audit: GitHubReviewAudit;
}

/** Reads the next chunk of the window and audits it against the templates its reviews recorded. */
async function collect(
  setup: Audited,
  args: CatalogJsonObject,
  memo: WindowMemo,
): Promise<Collected | Refused> {
  const { repository, binding, templates } = setup;
  const window = parseAuditWindow(args);
  if (window === undefined || args.page !== undefined) return { refused: "invalid-arguments" };
  const scope = {
    restUrl: binding.endpoints.restUrl,
    accountId: binding.accountId,
    repositoryId: repository.id,
  };
  const fingerprint = windowFingerprint(scope, window);
  const from = windowStart(args, fingerprint, memo, setup.now);
  if (from === undefined) return { refused: "invalid-arguments", message: CURSOR_NOT_HELD };
  let spent = 0;
  const read: GitHubReviewRead = (query) => {
    spent += 1;
    return setup.read(query);
  };
  const reads: WindowReads = {
    listPage: (page) => listWindowPage(read, repository, page),
    readPull: (number) => readPull(read, repository, number),
    readDismissals: (pull) => readDismissals(read, repository, pull),
    spent: () => spent,
  };
  const chunk = await readWindowChunk(from, window, reads);
  if ("refused" in chunk) return chunk;
  const pulls = chunk.entries.map(({ pull }) => pull);
  const recorded = await withRecordedTemplates(read, pulls, templates);
  if ("refused" in recorded) return recorded;
  const audit = auditGitHubPullReviews(recorded.pulls, recorded.templates);
  return { window, fingerprint, from, audit, ...chunk };
}

export async function auditWindow(
  setup: Audited,
  args: CatalogJsonObject,
  memo: WindowMemo,
): Promise<
  { readonly result: ManagedMcpToolResult; readonly seen: GitHubReviewAuditObservation } | Refused
> {
  const collected = await collect(setup, args, memo);
  if ("refused" in collected) return collected;
  const { window, fingerprint, from, entries, audit, next } = collected;
  const { repository, templates } = setup;
  const tally = addToTally(from.tally, {
    entries,
    scanned: collected.scanned,
    evaluated: collected.evaluated,
    reviewsIncomplete: collected.reviewsIncomplete,
    reviewerUnknown: collected.reviewerUnknown,
    dismissalsGaps: collected.dismissalsGaps,
    audit,
    reviewer: window.reviewer,
  });
  const complete = next === undefined;
  const cursor = next === undefined ? undefined : continuationCursor(fingerprint, next);
  if (cursor !== undefined && next !== undefined)
    memo.keep(cursor, { position: next, tally, startedAt: from.startedAt, question: fingerprint });
  const data = resultData(audit, {
    repository: `${repository.owner}/${repository.name}`,
    page: 1,
    more: false,
    templates: templates.length,
    windowed: {
      pulls: windowedPulls(audit, entries),
      extra: {
        totals: tally.templates,
        window: windowFacts(echoOf(args, window), tally, complete, window),
        // Once a pull request was read in part, every later result says so too.
        truncated: tally.truncated || !complete || tally.reviewsIncomplete > 0,
        ...(cursor === undefined ? {} : { nextCursor: cursor }),
      },
    },
  });
  return { result: { data }, seen: windowObservation(audit, templates.length, tally, complete) };
}

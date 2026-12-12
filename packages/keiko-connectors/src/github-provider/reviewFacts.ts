import type { GitHubReviewLanguage } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { isGitObjectId } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { compareGitHubText, projectGitHubAuthoredText } from "./authoredText.js";
import type { GitHubReadRefusal } from "./refusals.js";
import type { GitHubReadBinding } from "./provider.js";
import { gitHubReviewCodeSpan } from "./reviewProse.js";
import { countedDelta, readGitHubReviewDelta, type GitHubReviewDelta } from "./reviewSince.js";
import {
  fetchFactPages,
  fetchThreadFacts,
  type FactReadFailure,
  type FactRow,
  type NativeRows,
} from "./reviewFactsReads.js";
import {
  gitHubJsonObject,
  isGitHubReviewWriter,
  readGitHubReviewPull,
  sameGitHubReviewBase,
  type GitHubReviewPull,
  type GitHubReviewRead,
} from "./reviewPull.js";

type CheckState = "passed" | "failed" | "pending" | "skipped" | "unknown";
type CheckCounts = Readonly<Record<CheckState, number>>;

export interface GitHubReviewEvidenceLink {
  readonly id: string;
  readonly label: string;
  readonly href: string;
}

export interface GitHubReviewFacts {
  readonly url: string;
  readonly head: string;
  readonly fileCount: number;
  readonly additions: number;
  readonly deletions: number;
  readonly areas: readonly { readonly name: string; readonly files: number }[] | null;
  readonly checkCounts: CheckCounts | null;
  readonly threads: { readonly open: number; readonly resolved: number } | null;
  readonly decisions: GitHubReviewDecisions | null;
  /** Present only when the viewing person has an earlier review on another revision. */
  readonly sinceReview?: GitHubReviewSince;
  readonly evidence: readonly GitHubReviewEvidenceLink[];
  readonly gaps: GitHubReviewFactGaps;
  readonly partial?: readonly ReviewPartialCount[];
}

interface GitHubReviewDecisions {
  readonly approved: number;
  readonly changesRequested: number;
  /** People whose latest decision is on an earlier revision and who did not decide on this one. */
  readonly approvedEarlier: number;
  readonly changesRequestedEarlier: number;
  /** Decisions on this revision by accounts GitHub does not show as a writer: not in the counts above. */
  readonly outsideApproved: number;
  readonly outsideChangesRequested: number;
}

interface GitHubReviewSince {
  /** The revision the viewing person last reviewed. */
  readonly commit: string;
  /** Absent when the comparison could not be read. */
  readonly delta?: GitHubReviewDelta;
}

type ReviewSource = "files" | "runs" | "statuses" | "reviews" | "threads";
interface ReviewPartialCount {
  readonly source: ReviewSource;
  readonly readCount: number;
}

export type GitHubReviewFactGaps = Readonly<
  Partial<Record<ReviewSource, FactReadFailure["reason"]>>
>;

type FactResult<T> = T | FactReadFailure;

function available<T extends object>(result: FactResult<T>): T | undefined {
  return "reason" in result ? undefined : result;
}

function gap<T extends object>(result: FactResult<T>): FactReadFailure["reason"] | undefined {
  return "reason" in result ? result.reason : undefined;
}

function cleanLabel(value: string): string {
  return projectGitHubAuthoredText(value, undefined, 256).text.replaceAll(/\s/gu, " ");
}

function fileEvidence(
  files: NativeRows | undefined,
  count: number,
  url: string,
): Pick<GitHubReviewFacts, "areas" | "evidence"> {
  if (files?.all.length !== count) return { areas: null, evidence: [] };
  const counts = new Map<string, number>();
  const evidence: GitHubReviewEvidenceLink[] = [];
  for (const { filename } of files.all) {
    if (typeof filename !== "string" || files.confidential(filename))
      return { areas: null, evidence: [] };
    const slash = filename.indexOf("/");
    const name = slash < 0 ? "" : cleanLabel(filename.slice(0, slash));
    counts.set(name, (counts.get(name) ?? 0) + 1);
    const hash = sha256Hex(filename);
    evidence.push({
      id: `file-${hash}`,
      label: cleanLabel(filename),
      href: `${url}/files#diff-${hash}`,
    });
  }
  const areas = [...counts].map(([name, count]) => ({ name, files: count }));
  areas.sort((left, right) => compareAreas(left.name, right.name));
  return { areas, evidence };
}

function compareAreas(left: string, right: string): number {
  if (left === "") return 1;
  if (right === "") return -1;
  return compareGitHubText(left, right);
}

const CONCLUSIONS = new Map<unknown, CheckState>([
  ["success", "passed"],
  ["failure", "failed"],
  ["timed_out", "failed"],
  ["cancelled", "failed"],
  ["action_required", "failed"],
  ["startup_failure", "failed"],
  ["error", "failed"],
  ["neutral", "skipped"],
  ["skipped", "skipped"],
  ["stale", "failed"],
  ["pending", "pending"],
  ["queued", "pending"],
  ["in_progress", "pending"],
  ["requested", "pending"],
  ["waiting", "pending"],
]);

function checkState(row: FactRow, kind: "run" | "status"): CheckState {
  const runState = row.status === "completed" ? row.conclusion : row.status;
  const state = kind === "status" ? row.state : runState;
  return CONCLUSIONS.get(state) ?? "unknown";
}

type NativeCheckSource = "run" | "status";

interface CheckEntry {
  readonly state: CheckState;
  readonly link?: GitHubReviewEvidenceLink;
  readonly identity?: string;
}

function sharedCheckIdentity(row: FactRow, kind: NativeCheckSource): string | undefined {
  const name = kind === "run" ? row.name : row.context;
  const target = kind === "run" ? row.details_url : row.target_url;
  if (typeof name !== "string" || name.length === 0 || typeof target !== "string") return undefined;
  // The APIs have no shared native ID. An exact label and HTTPS target identify a check that a
  // provider publishes through both APIs. A label shared by unrelated targets means two checks.
  if (!target.startsWith("https://") || target.length > 2048) return undefined;
  return JSON.stringify([name, target]);
}

function checkEntries(
  rows: NativeRows,
  url: string,
  kind: NativeCheckSource,
): readonly CheckEntry[] {
  return rows.all.map((row) => {
    const name = kind === "run" ? row.name : row.context;
    const label = typeof name === "string" && !rows.confidential(name) ? cleanLabel(name) : "";
    const identity = sharedCheckIdentity(row, kind);
    const entry = { state: checkState(row, kind), ...(identity === undefined ? {} : { identity }) };
    if (label === "" || typeof row.id !== "number" || !Number.isSafeInteger(row.id) || row.id < 1)
      return entry;
    const id = String(row.id);
    return {
      ...entry,
      link: {
        id: `${kind}-${id}`,
        label,
        href: kind === "run" ? `${url}/checks?check_run_id=${id}` : `${url}/checks`,
      },
    };
  });
}

function checkEvidence(
  runs: NativeRows | undefined,
  statuses: NativeRows | undefined,
  url: string,
): Pick<GitHubReviewFacts, "checkCounts" | "evidence"> {
  if (runs === undefined || statuses === undefined) return { checkCounts: null, evidence: [] };
  const runEntries = checkEntries(runs, url, "run");
  const runIdentities = new Set(runEntries.map(({ identity }) => identity));
  const distinctStatuses = checkEntries(statuses, url, "status").filter(
    ({ identity }) => identity === undefined || !runIdentities.has(identity),
  );
  const checks = [...runEntries, ...distinctStatuses];
  const checkCounts = { passed: 0, failed: 0, pending: 0, skipped: 0, unknown: 0 };
  for (const check of checks) checkCounts[check.state] += 1;
  return {
    checkCounts,
    evidence: checks.flatMap(({ link }) => (link === undefined ? [] : [link])),
  };
}

type Decision = "APPROVED" | "CHANGES_REQUESTED";

/** An approval or request for changes by an owner, member or collaborator: the audit's rule. */
function decisionOf(row: Readonly<Record<string, unknown>>): Decision | undefined {
  return row.state === "APPROVED" || row.state === "CHANGES_REQUESTED" ? row.state : undefined;
}

function placeDecision(
  row: Readonly<Record<string, unknown>>,
  head: string,
): { user: number; decision: Decision; onHead: boolean; writer: boolean } | undefined {
  const user = gitHubJsonObject(row.user)?.id;
  const decision = decisionOf(row);
  if (typeof row.commit_id !== "string" || typeof user !== "number" || decision === undefined)
    return undefined;
  return {
    user,
    decision,
    onHead: row.commit_id === head,
    writer: isGitHubReviewWriter(row.author_association),
  };
}

function decisions(reviews: NativeRows | undefined, head: string): GitHubReviewFacts["decisions"] {
  if (reviews === undefined) return null;
  const current = new Map<number, Decision>();
  const earlier = new Map<number, Decision>();
  const outside = new Map<number, Decision>();
  for (const row of reviews.all) {
    const placed = placeDecision(row, head);
    if (placed === undefined) continue;
    if (placed.writer) (placed.onHead ? current : earlier).set(placed.user, placed.decision);
    // A non-writer decides nothing, but a review on this revision is never dropped unmentioned.
    else if (placed.onHead) outside.set(placed.user, placed.decision);
  }
  for (const user of current.keys()) {
    earlier.delete(user);
    outside.delete(user);
  }
  const approved = countOf(current, "APPROVED");
  const approvedEarlier = countOf(earlier, "APPROVED");
  const outsideApproved = countOf(outside, "APPROVED");
  return {
    approved,
    changesRequested: current.size - approved,
    approvedEarlier,
    changesRequestedEarlier: earlier.size - approvedEarlier,
    outsideApproved,
    outsideChangesRequested: outside.size - outsideApproved,
  };
}

function countOf(decided: ReadonlyMap<number, Decision>, state: Decision): number {
  return [...decided.values()].filter((value) => value === state).length;
}

/**
 * A review row with the state `COMMENTED` and no text holds only line comments: those of a
 * "Comment" review, a one-off "Add single comment", or a reply in an existing thread. Its text says
 * nothing about the pull request as a whole, so the row alone does not make it the point the person
 * last reviewed; what it holds decides (`reviewedCommit`).
 */
function isLineCommentOnly(row: Readonly<Record<string, unknown>>): boolean {
  return row.state === "COMMENTED" && (typeof row.body !== "string" || row.body.trim() === "");
}

/** The commit a review row of this person names, when it is a review of the pull request as a whole. */
function reviewedCommit(
  row: Readonly<Record<string, unknown>>,
  accountId: number,
  authored: ReadonlySet<number>,
): string | undefined {
  if (gitHubJsonObject(row.user)?.id !== accountId || row.state === "PENDING") return undefined;
  // A comment-only row counts when a top-level line comment was written under it: a "Comment"
  // review made of line comments, and a one-off "Add single comment" too, which GitHub records as
  // the same kind of review and no read can tell apart; both comment on the code of that revision.
  // A row holding only replies in existing threads comments on a conversation, not the revision.
  if (isLineCommentOnly(row) && !(typeof row.id === "number" && authored.has(row.id)))
    return undefined;
  return typeof row.commit_id === "string" && isGitObjectId(row.commit_id)
    ? row.commit_id
    : undefined;
}

function earlierReviewCommit(
  reviews: NativeRows | undefined,
  accountId: number,
  head: string,
  authored: ReadonlySet<number>,
): string | undefined {
  let latest: string | undefined;
  for (const row of reviews?.all ?? []) latest = reviewedCommit(row, accountId, authored) ?? latest;
  return latest === head ? undefined : latest;
}

/** The ids of the person's line-comment-only reviews, which only their line comments can classify. */
function bareCommentReviewIds(reviews: NativeRows | undefined, accountId: number): number[] {
  return (reviews?.all ?? []).flatMap((row) =>
    gitHubJsonObject(row.user)?.id === accountId &&
    isLineCommentOnly(row) &&
    typeof row.id === "number"
      ? [row.id]
      : [],
  );
}

/** Review ids under which a top-level line comment (not a thread reply) was written. */
async function reviewsWithOwnLineComments(
  read: GitHubReviewRead,
  pull: GitHubReviewPull,
  reviews: NativeRows | undefined,
  accountId: number,
): Promise<ReadonlySet<number>> {
  const candidates = bareCommentReviewIds(reviews, accountId);
  if (candidates.length === 0) return new Set();
  const comments = await fetchFactPages(read, pull, "github.review-comments");
  if ("reason" in comments) return new Set();
  return new Set(
    comments.all.flatMap((row) =>
      typeof row.pull_request_review_id === "number" &&
      candidates.includes(row.pull_request_review_id) &&
      (row.in_reply_to_id === undefined || row.in_reply_to_id === null)
        ? [row.pull_request_review_id]
        : [],
    ),
  );
}

async function readSinceReview(
  read: GitHubReviewRead,
  pull: GitHubReviewPull,
  commit: string | undefined,
): Promise<GitHubReviewSince | undefined> {
  if (commit === undefined) return undefined;
  const delta = await readGitHubReviewDelta(read, pull.repository, {
    base: commit,
    head: pull.snapshot.head,
  });
  return "reason" in delta ? { commit } : { commit, delta };
}

function threadCounts(states: readonly boolean[] | undefined): GitHubReviewFacts["threads"] {
  if (states === undefined) return null;
  const resolved = states.filter(Boolean).length;
  return { open: states.length - resolved, resolved };
}

async function sinceReview(
  read: GitHubReviewRead,
  pull: GitHubReviewPull,
  accountId: number,
  reviews: NativeRows | undefined,
): Promise<GitHubReviewSince | undefined> {
  const authored = await reviewsWithOwnLineComments(read, pull, reviews, accountId);
  return readSinceReview(
    read,
    pull,
    earlierReviewCommit(reviews, accountId, pull.snapshot.head, authored),
  );
}

export async function readGitHubReviewFacts(
  read: GitHubReviewRead,
  binding: GitHubReadBinding,
  pull: GitHubReviewPull,
): Promise<GitHubReviewFacts | { readonly reason: GitHubReadRefusal }> {
  const files = await fetchFactPages(read, pull, "github.pull-request-files");
  const runs = await fetchFactPages(read, pull, "github.check-runs", "check_runs");
  const statuses = await fetchFactPages(read, pull, "github.commit-status", "statuses");
  const reviews = await fetchFactPages(read, pull, "github.reviews");
  const threads = await fetchThreadFacts(read, pull);
  const after = await readGitHubReviewPull(read, pull.repository, pull.number);
  if ("reason" in after) return after;
  if (pull.snapshot.head !== after.snapshot.head || !sameGitHubReviewBase(pull, after))
    return { reason: "pull-request-changed" };
  const since = await sinceReview(read, pull, binding.accountId, available(reviews));
  const url = `${binding.endpoints.webUrl}/${pull.repository.owner}/${pull.repository.name}/pull/${String(pull.number)}`;
  const changes = fileEvidence(available(files), pull.files, url);
  const checks = checkEvidence(available(runs), available(statuses), url);
  const gaps = gapFields({
    files: changes.areas === null ? (gap(files) ?? "github-response-unavailable") : undefined,
    runs: gap(runs),
    statuses: gap(statuses),
    reviews: gap(reviews),
    threads: gap(threads),
  });
  const partial = partialCounts({ files, runs, statuses, reviews, threads });
  return {
    url,
    head: pull.snapshot.head,
    fileCount: pull.files,
    additions: pull.additions,
    deletions: pull.deletions,
    areas: changes.areas,
    checkCounts: checks.checkCounts,
    threads: threadCounts(available(threads)?.all),
    decisions: decisions(available(reviews), pull.snapshot.head),
    ...(since === undefined ? {} : { sinceReview: since }),
    evidence: [...changes.evidence, ...checks.evidence].sort((a, b) =>
      compareGitHubText(a.id, b.id),
    ),
    gaps,
    ...(partial.length === 0 ? {} : { partial }),
  };
}

function partialCounts(
  sources: Readonly<Record<ReviewSource, object | FactReadFailure>>,
): readonly ReviewPartialCount[] {
  const keys: readonly ReviewSource[] = ["files", "runs", "statuses", "reviews", "threads"];
  return keys.flatMap((source) => {
    const result = sources[source];
    return "readCount" in result && typeof result.readCount === "number"
      ? [{ source, readCount: result.readCount }]
      : [];
  });
}

function gapFields(
  gaps: Readonly<Record<keyof GitHubReviewFactGaps, FactReadFailure["reason"] | undefined>>,
): GitHubReviewFactGaps {
  return Object.fromEntries(Object.entries(gaps).filter((entry) => entry[1] !== undefined));
}

const COPY = {
  en: {
    files: "Changed files",
    additions: "Lines added",
    deletions: "Lines removed",
    areas: "Files by folder",
    root: "repository root",
    moreAreas: "more folders",
    failed: "Checks are failing",
    pending: "Checks are still running",
    passed: "Checks are green",
    skipped: "Checks were skipped or neutral",
    none: "GitHub reports no checks",
    unknown: "Check result unavailable",
    passedCount: "passed",
    failedCount: "failed",
    pendingCount: "pending",
    skippedCount: "skipped or neutral",
    unknownCount: "unknown",
    threads: "Review conversations",
    open: "open",
    resolved: "resolved",
    approvals: "Approvals on this revision",
    changeRequests: "Requests for changes on this revision",
    decisions: "Review decisions",
    earlierDecisions: "On an earlier revision, not counted above",
    earlierApprovals: "approvals",
    earlierChangeRequests: "requests for changes",
    readiness: "At a glance",
    failingChecks: "failing checks",
    approvalsNow: "approvals on this revision",
    openThreads: "open review conversations",
    since: "Changed since the same reviewer's previous review at commit",
    sinceRewritten: "History was rewritten since the same reviewer's previous review at commit",
    sinceUnavailable:
      "Changes since the same reviewer's previous review could not be read, previously reviewed commit",
    sinceCommits: "commits",
    sinceGone: "no count of changes is given, reviewed commits no longer on the branch",
    sinceTooLarge: "the change is too large to count",
    sinceFiles: "files",
    unavailable: "unavailable",
    read: "Keiko read",
    atLeast: "At least",
    moreRows: "GitHub has additional results",
    sources: {
      files: "file entries",
      runs: "check runs",
      statuses: "statuses",
      reviews: "reviews",
      threads: "threads",
    },
  },
  de: {
    files: "Geänderte Dateien",
    additions: "Hinzugefügte Zeilen",
    deletions: "Entfernte Zeilen",
    areas: "Dateien pro Ordner",
    root: "Repository-Stamm",
    moreAreas: "weitere Ordner",
    failed: "Prüfungen sind fehlgeschlagen",
    pending: "Prüfungen laufen noch",
    passed: "Prüfungen sind grün",
    skipped: "Prüfungen wurden übersprungen oder waren neutral",
    none: "GitHub meldet keine Prüfungen",
    unknown: "Prüfergebnis fehlt",
    passedCount: "bestanden",
    failedCount: "fehlgeschlagen",
    pendingCount: "ausstehend",
    skippedCount: "übersprungen oder neutral",
    unknownCount: "unbekannt",
    threads: "Review-Diskussionen",
    open: "offen",
    resolved: "gelöst",
    approvals: "Freigaben für diesen Stand",
    changeRequests: "Änderungswünsche für diesen Stand",
    decisions: "Review-Entscheidungen",
    earlierDecisions: "Für einen früheren Stand, oben nicht mitgezählt",
    earlierApprovals: "Freigaben",
    earlierChangeRequests: "Änderungswünsche",
    readiness: "Auf einen Blick",
    failingChecks: "fehlgeschlagene Prüfungen",
    approvalsNow: "Freigaben für diesen Stand",
    openThreads: "offene Review-Diskussionen",
    since: "Geändert seit dem vorigen Review derselben Person bei Commit",
    sinceRewritten:
      "Der Verlauf wurde seit dem vorigen Review derselben Person neu geschrieben, Commit",
    sinceUnavailable:
      "Änderungen seit dem vorigen Review derselben Person konnten nicht gelesen werden, zuvor geprüfter Commit",
    sinceCommits: "Commits",
    sinceGone: "keine Änderungszahl, nicht mehr auf dem Branch vorhandene geprüfte Commits",
    sinceTooLarge: "die Änderung ist zu groß, um sie zu zählen",
    sinceFiles: "Dateien",
    unavailable: "nicht verfügbar",
    read: "Keiko hat",
    atLeast: "Mindestens",
    moreRows: "GitHub hat weitere Ergebnisse",
    sources: {
      files: "Dateieinträge gelesen",
      runs: "Prüfläufe gelesen",
      statuses: "Statusmeldungen gelesen",
      reviews: "Reviews gelesen",
      threads: "Diskussionen gelesen",
    },
  },
} as const;

type Copy = (typeof COPY)[GitHubReviewLanguage];

/** The label of decisions on this revision by accounts GitHub does not show as a writer. */
const OUTSIDE_DECISIONS: Readonly<Record<GitHubReviewLanguage, string>> = {
  en: "Not counted above, by accounts GitHub does not show as a writer",
  de: "Oben nicht mitgezählt, von Konten, die GitHub nicht als Schreibberechtigte zeigt",
};
const CHECK_STATE_PRIORITY = ["failed", "pending", "unknown", "passed", "skipped"] as const;
const DEFAULT_AREA_PAGE = Object.freeze({ offset: 0, size: 50 });

function lowerBoundText(partial: readonly ReviewPartialCount[], copy: Copy): string {
  return partial
    .map(({ source, readCount }) => `${copy.atLeast} ${String(readCount)} ${copy.sources[source]}`)
    .join(". ");
}

function checksText(counts: CheckCounts | null, copy: Copy): string {
  if (counts === null) return copy.unknown;
  if (Object.values(counts).every((count) => count === 0)) return copy.none;
  const state = copy[CHECK_STATE_PRIORITY.find((key) => counts[key] > 0) ?? "skipped"];
  return `${state} (${String(counts.passed)} ${copy.passedCount}, ${String(counts.failed)} ${copy.failedCount}, ${String(counts.pending)} ${copy.pendingCount}, ${String(counts.skipped)} ${copy.skippedCount}, ${String(counts.unknown)} ${copy.unknownCount})`;
}

export function renderGitHubReviewFacts(
  facts: GitHubReviewFacts,
  language: GitHubReviewLanguage,
  areaPage: { readonly offset: number; readonly size: number } = DEFAULT_AREA_PAGE,
): string {
  const copy = COPY[language];
  const partial = facts.partial ?? [];
  const threads = facts.threads;
  const threadText =
    threads === null
      ? copy.unavailable
      : `${String(threads.open)} ${copy.open}, ${String(threads.resolved)} ${copy.resolved}`;
  const choices = facts.decisions;
  const partsOfChecks = partial.filter(({ source }) => source === "runs" || source === "statuses");
  const partsOfThreads = partial.filter(({ source }) => source === "threads");
  return [
    readinessText(facts, copy),
    `${copy.files}: ${String(facts.fileCount)}. ${copy.additions}: ${String(facts.additions)}. ${copy.deletions}: ${String(facts.deletions)}.`,
    `${copy.areas}: ${areasText(facts.areas, areaPage, copy)}.`,
    factLine(checksText(facts.checkCounts, copy), partsOfChecks, copy),
    factLine(`${copy.threads}: ${threadText}`, partsOfThreads, copy),
    decisionsText(choices, copy, OUTSIDE_DECISIONS[language]),
    ...(facts.sinceReview === undefined ? [] : [sinceText(facts.sinceReview, copy)]),
    ...partial
      .filter(({ source }) => source === "files" || source === "reviews")
      .map(
        ({ source, readCount }) =>
          `${copy.read} ${String(readCount)} ${copy.sources[source]}. ${copy.moreRows}.`,
      ),
  ].join("\n");
}

function decisionsText(
  choices: GitHubReviewFacts["decisions"],
  copy: Copy,
  outsideLabel: string,
): string {
  if (choices === null) return `${copy.decisions}: ${copy.unavailable}.`;
  const now = `${copy.approvals}: ${String(choices.approved)}. ${copy.changeRequests}: ${String(choices.changesRequested)}.`;
  const earlier =
    choices.approvedEarlier === 0 && choices.changesRequestedEarlier === 0
      ? ""
      : ` ${copy.earlierDecisions}: ${copy.earlierApprovals} ${String(choices.approvedEarlier)}, ${copy.earlierChangeRequests} ${String(choices.changesRequestedEarlier)}.`;
  const outside =
    choices.outsideApproved === 0 && choices.outsideChangesRequested === 0
      ? ""
      : ` ${outsideLabel}: ${copy.earlierApprovals} ${String(choices.outsideApproved)}, ${copy.earlierChangeRequests} ${String(choices.outsideChangesRequested)}.`;
  return `${now}${earlier}${outside}`;
}

function sinceText(since: GitHubReviewSince, copy: Copy): string {
  const commit = since.commit.slice(0, 7);
  const { delta } = since;
  if (delta === undefined) return `${copy.sinceUnavailable} ${commit}.`;
  const counts = countedDelta(delta);
  if (counts === undefined)
    return delta.rewritten
      ? `${copy.sinceRewritten} ${commit}: ${copy.sinceGone} ${String(delta.behindBy)}.`
      : `${copy.since} ${commit}: ${copy.sinceTooLarge}.`;
  const prefix = counts.filesAtLeast ? `${copy.atLeast.toLowerCase()} ` : "";
  const files = `${prefix}${String(counts.files)}`;
  return `${copy.since} ${commit}: ${copy.sinceCommits} ${String(counts.commits)}, ${copy.sinceFiles} ${files}.`;
}

function readinessText(facts: GitHubReviewFacts, copy: Copy): string {
  const failed = facts.checkCounts === null ? copy.unavailable : String(facts.checkCounts.failed);
  const approved = facts.decisions === null ? copy.unavailable : String(facts.decisions.approved);
  const open = facts.threads === null ? copy.unavailable : String(facts.threads.open);
  return `${copy.readiness}: ${copy.failingChecks} ${failed}, ${copy.approvalsNow} ${approved}, ${copy.openThreads} ${open}.`;
}

function factLine(text: string, partial: readonly ReviewPartialCount[], copy: Copy): string {
  return partial.length === 0
    ? `${text}.`
    : `${text}. ${lowerBoundText(partial, copy)}. ${copy.moreRows}.`;
}

function areasText(
  areas: GitHubReviewFacts["areas"],
  page: { readonly offset: number; readonly size: number },
  copy: Copy,
): string {
  if (areas === null) return copy.unavailable;
  const visible = areas.slice(page.offset, page.offset + page.size);
  const labels = visible.map(
    ({ name, files }) => `${name === "" ? copy.root : gitHubReviewCodeSpan(name)} ${String(files)}`,
  );
  const omitted = areas.length - visible.length;
  if (omitted > 0) labels.push(`+${String(omitted)} ${copy.moreAreas}`);
  return labels.join(", ");
}

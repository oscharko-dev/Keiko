import { randomUUID } from "node:crypto";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import type { GitHubReadRefusal } from "./refusals.js";
import {
  NO_DISMISSALS_GAPS,
  withDismissalsGap,
  type GitHubAuditPull,
  type GitHubDismissalsGapCounts,
} from "./reviewAudit.js";
import {
  emptyTally,
  listEndsBefore,
  listedPull,
  listedPullMatches,
  needsDismissals,
  reviewedBy,
  type GitHubAuditTally,
  type GitHubAuditWindow,
  type GitHubListedPull,
  type GitHubWindowEntry,
} from "./reviewAuditWindow.js";

/** Pull requests one call audits and shows. A larger window continues across calls. */
export const GITHUB_AUDIT_WINDOW_PULLS_PER_CALL = 30;
/**
 * Reads one call may spend: list pages, review pages and template history. The budget is what ends
 * a call, never a cap on the window: the rest is reported as left out with a cursor to continue.
 */
export const GITHUB_AUDIT_WINDOW_READS_PER_CALL = 120;
/**
 * Rows of one list page. A pull request row carries its whole body and both repositories, and the
 * audit needs only five of its fields, which the list cannot be asked to leave out. Measured on
 * GitHub, a page of 100 was 3.6 MB and a page of 30 was 1.2 MB, over the transport's 1,000,000-byte
 * cap, which refuses the read. Ten rows pass it for ordinary bodies. A page the transport cuts is
 * read again in parts of {@link GITHUB_AUDIT_LIST_PART_SIZES}, down to single rows, so that even
 * the largest body GitHub allows (65,536 characters, 196,608 bytes in UTF-8) is read and one
 * extreme row never refuses the whole audit. Page numbers stay those of ten rows.
 */
export const GITHUB_AUDIT_LIST_PAGE_SIZE = 10;
/** The sizes a list page is read in, each dividing the one before it. */
export const GITHUB_AUDIT_LIST_PART_SIZES = [GITHUB_AUDIT_LIST_PAGE_SIZE, 5, 1] as const;
const CURSOR = /^aw-([0-9a-f]{32})-([1-9]\d{0,4})-(\d{1,2})$/u;
/** Continuations kept in memory, oldest dropped first. */
const MEMO_MAX = 32;
/** The shape of a continuation as the catalog accepts it. */
export const GITHUB_AUDIT_CURSOR_PATTERN = "^aw-[0-9a-f]{32}-[1-9][0-9]{0,4}-[0-9]{1,2}$";

export interface Refused {
  readonly refused: GitHubReadRefusal;
  /** What the model does next, when the refusal has a remedy of its own. */
  readonly message?: string;
  /** GitHub's timing facts of a rate limit (`resetAt`, `retryAfterSeconds`). */
  readonly facts?: CatalogJsonObject;
}

/** One page of GitHub's pull request list. */
interface ListPage {
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly more: boolean;
}

/** What the run needs from the tool: reads, and how many were spent so far. */
export interface WindowReads {
  readonly listPage: (page: number) => Promise<ListPage | Refused>;
  readonly readPull: (number: number) => Promise<GitHubAuditPull | Refused>;
  /** The dismissal times of a merged pull request whose merge decision needs them. */
  readonly readDismissals: (pull: GitHubAuditPull) => Promise<GitHubAuditPull | Refused>;
  readonly spent: () => number;
}

interface Offset {
  readonly page: number;
  readonly index: number;
}

interface Verification {
  readonly page: number;
  readonly anchors: readonly string[];
  /** Continue a run of tied timestamps across the per-call read budget. */
  readonly overlapSince?: number | "unknown";
}

/** The cursor names the main list position. The server also remembers an interrupted pass. */
export interface WindowPosition extends Offset {
  readonly pass?:
    | { readonly kind: "catch-up" | "closing"; readonly offset: Offset }
    | ({ readonly kind: "verify" } & Verification)
    | { readonly kind: "main" };
}

/** What was carried from the earlier calls of one question; held by Keiko, never by the model. */
export interface WindowProgress {
  readonly position: WindowPosition;
  readonly tally: GitHubAuditTally;
  /** Milliseconds since the epoch at which the question's first call started. */
  readonly startedAt: number;
  /** The fingerprint of the question this progress belongs to. */
  readonly question: string;
}

export interface WindowChunk {
  readonly entries: readonly GitHubWindowEntry[];
  readonly scanned: number;
  /** Every pull request this chunk read, counted or not. */
  readonly evaluated: readonly number[];
  /** Of those, the ones whose reviews were not all read. */
  readonly reviewsIncomplete: number;
  /** Of those, the ones a reviewer filter could neither keep nor drop. */
  readonly reviewerUnknown: number;
  /** Pull requests whose dismissal events were not read completely, by reason. */
  readonly dismissalsGaps: GitHubDismissalsGapCounts;
  /** Where to continue, or nothing when the whole window was read. */
  readonly next: WindowPosition | undefined;
}

interface Walk {
  readonly page: number;
  readonly index: number;
  readonly rows: ListPage | undefined;
  readonly entries: readonly GitHubWindowEntry[];
  readonly scanned: number;
  readonly evaluated: readonly number[];
  readonly reviewsIncomplete: number;
  readonly reviewerUnknown: number;
  readonly dismissalsGaps: GitHubDismissalsGapCounts;
}

/** Identifies the question a continuation belongs to: the connection, the repository, the filters. */
export function windowFingerprint(
  scope: { readonly restUrl: string; readonly accountId: number; readonly repositoryId: number },
  window: GitHubAuditWindow,
): string {
  return sha256Hex(canonicalise({ scope, window })).slice(0, 32);
}

function windowCursor(fingerprint: string, position: WindowPosition): string {
  return `aw-${fingerprint}-${String(position.page)}-${String(position.index)}`;
}

/**
 * A continuation's cursor. Its token is drawn for this one continuation, never derived from the
 * question alone: two runs of one question, or a retried call, never share a cursor, so neither
 * can pick up the other's tally.
 */
export function continuationCursor(fingerprint: string, position: WindowPosition): string {
  const token = sha256Hex(canonicalise({ fingerprint, nonce: randomUUID() })).slice(0, 32);
  return windowCursor(token, position);
}

/** Whether a value has the shape of a continuation cursor. */
export function isWindowCursor(cursor: unknown): cursor is string {
  return typeof cursor === "string" && CURSOR.test(cursor);
}

/** Earlier calls of a question, by cursor. A restart or eviction makes a cursor unknown: refused. */
export function createWindowMemo(): {
  readonly find: (cursor: string) => WindowProgress | undefined;
  readonly keep: (cursor: string, progress: WindowProgress) => void;
} {
  const kept = new Map<string, WindowProgress>();
  return {
    find: (cursor): WindowProgress | undefined => kept.get(cursor),
    keep: (cursor, progress): void => {
      kept.delete(cursor);
      kept.set(cursor, progress);
      for (const oldest of kept.keys()) {
        if (kept.size <= MEMO_MAX) break;
        kept.delete(oldest);
      }
    },
  };
}

export function startOfWindow(startedAt: number, question: string): WindowProgress {
  return { position: { page: 1, index: 0 }, tally: emptyTally(), startedAt, question };
}

/**
 * Pull requests updated this long before a question started still count as updated since: the
 * list is GitHub's clock, the start is Keiko's.
 */
const GITHUB_AUDIT_CLOCK_MARGIN_MS = 600_000;

function stopped(walk: Walk, next: WindowPosition | undefined): WindowChunk {
  return {
    entries: walk.entries,
    scanned: walk.scanned,
    evaluated: walk.evaluated,
    reviewsIncomplete: walk.reviewsIncomplete,
    reviewerUnknown: walk.reviewerUnknown,
    dismissalsGaps: walk.dismissalsGaps,
    next,
  };
}

/** Where a walk stands, as a cursor can carry it: past the last row of a page is the next page. */
function parkedAt({ page, index }: Offset): Offset {
  return index >= GITHUB_AUDIT_LIST_PAGE_SIZE ? { page: page + 1, index: 0 } : { page, index };
}

function overBudget(walk: Walk, reads: WindowReads): boolean {
  return (
    walk.entries.length >= GITHUB_AUDIT_WINDOW_PULLS_PER_CALL ||
    reads.spent() >= GITHUB_AUDIT_WINDOW_READS_PER_CALL
  );
}

/**
 * One pass over the list from page 1 or from a position. The main pass reads the window; the front
 * pass re-reads the newest rows, because a pull request updated while the walk ran jumps to the
 * front, into a part the walk already left.
 */
interface Lane {
  /** Whether the row is past what this pass covers. */
  readonly ends: (listed: GitHubListedPull) => boolean;
  /** The pass is over; `at` is where a later call resumes a pass that ends here. */
  readonly done: (walk: Walk, at: WindowPosition) => Promise<WindowChunk | Refused> | WindowChunk;
  /** Where a call that runs out of budget here continues. */
  readonly parked: (walk: Walk) => WindowPosition;
}

/** What every step of one walk shares: the filters, the tally of earlier calls and the reads. */
interface Base {
  readonly window: GitHubAuditWindow;
  readonly tally: GitHubAuditTally;
  readonly reads: WindowReads;
  readonly startedAt: number;
}

interface Context extends Base {
  readonly lane: Lane;
}

function restart(walk: Walk, at: WindowPosition): Walk {
  return { ...walk, page: at.page, index: at.index, rows: undefined };
}

/** The page is read out: the next one, or the end of the list. */
function afterPage(walk: Walk, context: Context): Promise<WindowChunk | Refused> | WindowChunk {
  if (walk.rows?.more !== true) return context.lane.done(walk, { page: walk.page + 1, index: 0 });
  return step({ ...walk, page: walk.page + 1, index: 0, rows: undefined }, context);
}

function alreadyRead(number: number, walk: Walk, context: Context): boolean {
  return context.tally.evaluated.has(number) || walk.evaluated.includes(number);
}

/** Only a merged pull request whose verdict depends on a dismissed review reads its issue events. */
function withDismissals(
  pull: GitHubAuditPull,
  listed: GitHubListedPull,
  reads: WindowReads,
): Promise<GitHubAuditPull | Refused> | GitHubAuditPull {
  const needed =
    listed.mergedAt !== undefined &&
    !pull.reviewsTruncated &&
    needsDismissals(pull, listed.mergedAt);
  return needed ? reads.readDismissals(pull) : pull;
}

async function visit(
  row: Readonly<Record<string, unknown>>,
  walk: Walk,
  context: Context,
): Promise<WindowChunk | Refused> {
  const { window, reads, lane } = context;
  const listed = listedPull(row);
  if (listed === undefined) return { refused: "github-response-unavailable" };
  const advance = { ...walk, index: walk.index + 1 };
  if (lane.ends(listed)) return lane.done(walk, { page: walk.page, index: walk.index });
  if (!listedPullMatches(window, listed) || alreadyRead(listed.number, walk, context))
    return step(advance, context);
  const listedPullRead = await reads.readPull(listed.number);
  if ("refused" in listedPullRead) return listedPullRead;
  const pull = await withDismissals(listedPullRead, listed, reads);
  if ("refused" in pull) return pull;
  const match = reviewedBy(pull, window.reviewer, listed.author);
  const read = {
    ...advance,
    scanned: walk.scanned + 1,
    evaluated: [...walk.evaluated, listed.number],
    reviewsIncomplete: walk.reviewsIncomplete + Number(pull.reviewsTruncated),
    reviewerUnknown: walk.reviewerUnknown + Number(match === "unknown"),
    dismissalsGaps: withDismissalsGap(walk.dismissalsGaps, pull),
  };
  if (match !== "match") return step(read, context);
  return step({ ...read, entries: [...walk.entries, { pull, listed }] }, context);
}

/**
 * Walks the list one pull request after another from a position: a read depends on the one before
 * it, and the budget decides where a call ends. Everything it did not reach is `next`.
 */
async function step(walk: Walk, context: Context): Promise<WindowChunk | Refused> {
  if (overBudget(walk, context.reads)) return stopped(walk, context.lane.parked(walk));
  if (walk.rows === undefined) {
    const page = await context.reads.listPage(walk.page);
    if ("refused" in page) return page;
    return step({ ...walk, rows: page }, context);
  }
  const row = walk.rows.rows[walk.index];
  return row === undefined ? afterPage(walk, context) : visit(row, walk, context);
}

/**
 * The newest rows once more, from page 1 down to the first one last updated before the question
 * started, then `done`. Reading a pull request twice is ruled out by what was already evaluated,
 * so a repeat of this pass changes nothing.
 */
function front(
  walk: Walk,
  base: Base,
  parked: Offset,
  kind: "catch-up" | "closing",
  from?: Offset,
): Promise<WindowChunk | Refused> {
  const since = base.startedAt - GITHUB_AUDIT_CLOCK_MARGIN_MS;
  const lane: Lane = {
    ends: (listed) =>
      listEndsBefore(base.window, listed) ||
      (listed.updatedAt !== undefined && listed.updatedAt < since),
    done: (last) => (kind === "closing" ? settle(last, base, parked) : main(last, base, parked)),
    parked: (at) => ({ ...parked, pass: { kind, offset: parkedAt(at) } }),
  };
  return step(restart(walk, from ?? { page: 1, index: 0 }), { ...base, lane });
}

/**
 * Whether a page of the list holds a pull request of the window that was updated since the
 * question started and is not read yet. Any update moves a pull request to the very front, so one
 * that moved while the last front pass ran is found here.
 */
function movedToFront(page: ListPage, walk: Walk, base: Base): boolean {
  const since = base.startedAt - GITHUB_AUDIT_CLOCK_MARGIN_MS;
  return page.rows.some((row) => {
    const listed = listedPull(row);
    if (listed === undefined) return true;
    const recent = listed.updatedAt === undefined || listed.updatedAt >= since;
    return (
      recent &&
      listedPullMatches(base.window, listed) &&
      !base.tally.evaluated.has(listed.number) &&
      !walk.evaluated.includes(listed.number)
    );
  });
}

/**
 * Whether a page may be followed by more rows updated since the question started: a pull request
 * that moved to the front can sit behind a whole page of others that moved there before it.
 */
function runsOnRecent(page: ListPage, base: Base): boolean {
  const last = page.more ? page.rows.at(-1) : undefined;
  const listed = last === undefined ? undefined : listedPull(last);
  if (listed === undefined) return false;
  const since = base.startedAt - GITHUB_AUDIT_CLOCK_MARGIN_MS;
  return (
    (listed.updatedAt === undefined || listed.updatedAt >= since) &&
    !listEndsBefore(base.window, listed)
  );
}

/**
 * A saved row proves that newer updates sorted ahead of it. Other updates in its
 * second can still follow it, even on another page. Check through that second
 * before skipping the rest of the verified prefix. Keep only a bounded set of
 * page markers and the time boundary if the tie itself spans several calls.
 */
function overlapStart(list: ListPage, anchors: readonly string[]): Verification["overlapSince"] {
  for (const row of list.rows) {
    const pull = listedPull(row);
    if (pull !== undefined && anchors.includes(canonicalise(pull)))
      return pull.updatedAt ?? "unknown";
  }
  return undefined;
}

function keepAnchor(
  anchors: readonly string[],
  page: number,
  last?: GitHubListedPull,
): readonly string[] {
  return last !== undefined && page <= GITHUB_AUDIT_WINDOW_READS_PER_CALL
    ? [...anchors, canonicalise(last)]
    : anchors;
}

function pastOverlap(last: GitHubListedPull | undefined, since: number | "unknown"): boolean {
  return since !== "unknown" && last?.updatedAt !== undefined && last.updatedAt < since;
}

function nextVerification(
  list: ListPage,
  current: Verification,
  resume?: Verification,
): Verification {
  const { page, anchors } = current;
  const last = listedPull(list.rows.at(-1) ?? {});
  const kept = keepAnchor(anchors, page, last);
  const following = { page: page + 1, anchors: kept };
  // Past the verified prefix the tie's boundary travels on, so a later call can tell it continues.
  if (resume === undefined)
    return current.overlapSince === undefined
      ? following
      : { ...following, overlapSince: current.overlapSince };
  const since = current.overlapSince ?? overlapStart(list, resume.anchors);
  if (since === undefined) return following;

  // If the tie itself spans a full read budget, reserve half of the next call
  // for a fresh front check and half for progress. A paginated list provides no
  // snapshot guarantee for changes behind pages already checked during that pass.
  const continuing =
    resume.overlapSince === since && page >= GITHUB_AUDIT_WINDOW_READS_PER_CALL / 2;
  if (!pastOverlap(last, since) && !continuing) return { ...following, overlapSince: since };
  return {
    page: Math.max(page + 1, resume.page),
    anchors: [...kept, ...resume.anchors.slice(page)],
    overlapSince: since,
  };
}

async function settle(
  walk: Walk,
  base: Base,
  at: Offset,
  resume?: Verification,
  verification?: Verification,
): Promise<WindowChunk | Refused> {
  const current = verification ?? { page: 1, anchors: [] };
  if (overBudget(walk, base.reads))
    return stopped(walk, { ...at, pass: { kind: "verify", ...current } });
  const list = await base.reads.listPage(current.page);
  if ("refused" in list) return list;
  if (movedToFront(list, walk, base)) return front(walk, base, at, "closing");
  if (!runsOnRecent(list, base)) return stopped(walk, undefined);
  const next = nextVerification(list, current, resume);
  return settle(walk, base, at, next.page < (resume?.page ?? 0) ? resume : undefined, next);
}

/** The window itself from a position; once read out, the front is read again before it is done. */
function main(walk: Walk, base: Base, from: WindowPosition): Promise<WindowChunk | Refused> {
  const lane: Lane = {
    ends: (listed) => listEndsBefore(base.window, listed),
    done: (last, at) => front(last, base, at, "closing"),
    parked: (at) => {
      const next = parkedAt(at);
      // A long catch-up can consume the whole budget before the first main row.
      return next.page === from.page && next.index === from.index
        ? { ...next, pass: { kind: "main" } }
        : next;
    },
  };
  return step(restart(walk, from), { ...base, lane });
}

/** The next chunk of the window after the tally so far. */
export function readWindowChunk(
  from: WindowProgress,
  window: GitHubAuditWindow,
  reads: WindowReads,
): Promise<WindowChunk | Refused> {
  const base: Base = { window, tally: from.tally, reads, startedAt: from.startedAt };
  const start: Walk = {
    page: 1,
    index: 0,
    rows: undefined,
    entries: [],
    scanned: 0,
    evaluated: [],
    reviewsIncomplete: 0,
    reviewerUnknown: 0,
    dismissalsGaps: NO_DISMISSALS_GAPS,
  };
  const { page, index, pass } = from.position;
  const at = { page, index };
  if (pass?.kind === "verify") return settle(start, base, at, pass);
  if (pass?.kind === "main") return main(start, base, at);
  if (pass !== undefined) return front(start, base, at, pass.kind, pass.offset);
  return page > 1 || index > 0 ? front(start, base, at, "catch-up") : main(start, base, at);
}

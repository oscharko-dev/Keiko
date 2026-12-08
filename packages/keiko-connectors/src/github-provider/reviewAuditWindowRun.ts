import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import type { GitHubReadRefusal } from "./refusals.js";
import type { GitHubAuditPull } from "./reviewAudit.js";
import {
  emptyTally,
  listEndsBefore,
  listedPull,
  listedPullMatches,
  reviewedBy,
  type GitHubAuditTally,
  type GitHubAuditWindow,
  type GitHubWindowEntry,
} from "./reviewAuditWindow.js";

/** Pull requests one call audits and shows. A larger window continues across calls. */
export const GITHUB_AUDIT_WINDOW_PULLS_PER_CALL = 30;
/**
 * Reads one call may spend: list pages, review pages and template history. The budget is what ends
 * a call, never a cap on the window: the rest is reported as left out with a cursor to continue.
 */
export const GITHUB_AUDIT_WINDOW_READS_PER_CALL = 120;
/** GitHub's largest list page. */
export const GITHUB_AUDIT_LIST_PAGE_SIZE = 100;
const CURSOR = /^aw-([0-9a-f]{32})-([1-9]\d{0,4})-(\d{1,2})$/u;
/** Continuations kept in memory, oldest dropped first. */
const MEMO_MAX = 32;
/** The shape of a continuation as the catalog accepts it. */
export const GITHUB_AUDIT_CURSOR_PATTERN = "^aw-[0-9a-f]{32}-[1-9][0-9]{0,4}-[0-9]{1,2}$";

export interface Refused {
  readonly refused: GitHubReadRefusal;
}

/** One page of GitHub's pull request list. */
export interface ListPage {
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly more: boolean;
}

/** What the run needs from the tool: reads, and how many were spent so far. */
export interface WindowReads {
  readonly listPage: (page: number) => Promise<ListPage | Refused>;
  readonly readPull: (number: number) => Promise<GitHubAuditPull | Refused>;
  readonly spent: () => number;
}

export interface WindowPosition {
  readonly page: number;
  readonly index: number;
}

/** What was carried from the earlier calls of one question; held by Keiko, never by the model. */
export interface WindowProgress {
  readonly position: WindowPosition;
  readonly tally: GitHubAuditTally;
}

export interface WindowChunk {
  readonly entries: readonly GitHubWindowEntry[];
  readonly scanned: number;
  /** Where to continue, or nothing when the whole window was read. */
  readonly next: WindowPosition | undefined;
}

interface Walk {
  readonly page: number;
  readonly index: number;
  readonly rows: ListPage | undefined;
  readonly entries: readonly GitHubWindowEntry[];
  readonly scanned: number;
}

/** Identifies the question a continuation belongs to: the connection, the repository, the filters. */
export function windowFingerprint(
  scope: { readonly restUrl: string; readonly accountId: number; readonly repositoryId: number },
  window: GitHubAuditWindow,
): string {
  return sha256Hex(canonicalise({ scope, window })).slice(0, 32);
}

export function windowCursor(fingerprint: string, position: WindowPosition): string {
  return `aw-${fingerprint}-${String(position.page)}-${String(position.index)}`;
}

/** The position a cursor names, when it belongs to this very question. */
export function cursorPosition(cursor: unknown, fingerprint: string): WindowPosition | undefined {
  if (typeof cursor !== "string") return undefined;
  const match = CURSOR.exec(cursor);
  if (match?.[1] !== fingerprint) return undefined;
  return { page: Number(match[2]), index: Number(match[3]) };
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

export function startOfWindow(): WindowProgress {
  return { position: { page: 1, index: 0 }, tally: emptyTally() };
}

function stopped(walk: Walk, next: WindowPosition | undefined): WindowChunk {
  return { entries: walk.entries, scanned: walk.scanned, next };
}

function overBudget(walk: Walk, reads: WindowReads): boolean {
  return (
    walk.entries.length >= GITHUB_AUDIT_WINDOW_PULLS_PER_CALL ||
    reads.spent() >= GITHUB_AUDIT_WINDOW_READS_PER_CALL
  );
}

/** What every step of one walk shares: the filters, the tally of earlier calls and the reads. */
interface Context {
  readonly window: GitHubAuditWindow;
  readonly tally: GitHubAuditTally;
  readonly reads: WindowReads;
}

/** The page is read out: the next one, or the end of the list. */
function afterPage(walk: Walk, context: Context): Promise<WindowChunk | Refused> | WindowChunk {
  if (walk.rows?.more !== true) return stopped(walk, undefined);
  return step({ ...walk, page: walk.page + 1, index: 0, rows: undefined }, context);
}

async function visit(
  row: Readonly<Record<string, unknown>>,
  walk: Walk,
  context: Context,
): Promise<WindowChunk | Refused> {
  const { window, tally, reads } = context;
  const listed = listedPull(row);
  if (listed === undefined) return { refused: "github-response-unavailable" };
  const advance = { ...walk, index: walk.index + 1 };
  if (listEndsBefore(window, listed)) return stopped(walk, undefined);
  if (!listedPullMatches(window, listed) || tally.seen.has(listed.number))
    return step(advance, context);
  const pull = await reads.readPull(listed.number);
  if ("refused" in pull) return pull;
  const scanned = { ...advance, scanned: walk.scanned + 1 };
  if (!reviewedBy(pull, window.reviewer)) return step(scanned, context);
  return step({ ...scanned, entries: [...walk.entries, { pull, listed }] }, context);
}

/**
 * Walks the list one pull request after another from a position: a read depends on the one before
 * it, and the budget decides where a call ends. Everything it did not reach is `next`.
 */
async function step(walk: Walk, context: Context): Promise<WindowChunk | Refused> {
  if (overBudget(walk, context.reads)) return stopped(walk, { page: walk.page, index: walk.index });
  if (walk.rows === undefined) {
    const page = await context.reads.listPage(walk.page);
    if ("refused" in page) return page;
    return step({ ...walk, rows: page }, context);
  }
  const row = walk.rows.rows[walk.index];
  return row === undefined ? afterPage(walk, context) : visit(row, walk, context);
}

/** The next chunk of the window after the tally so far. */
export function readWindowChunk(
  from: WindowProgress,
  window: GitHubAuditWindow,
  reads: WindowReads,
): Promise<WindowChunk | Refused> {
  const { page, index } = from.position;
  return step(
    { page, index, rows: undefined, entries: [], scanned: 0 },
    { window, tally: from.tally, reads },
  );
}

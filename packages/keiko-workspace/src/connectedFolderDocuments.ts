import { createHash } from "node:crypto";
import {
  CONNECTED_CONTEXT_SCHEMA_VERSION,
  type EvidenceAtom,
} from "@oscharko-dev/keiko-contracts/connected-context";
import { compareStrings } from "@oscharko-dev/keiko-contracts/runtime/comparators";
import type {
  ConnectedFolderSearchMode,
  ConnectedFolderToolFailureReason,
} from "@oscharko-dev/keiko-contracts/runtime/connected-folder-tool";
import { visitWorkspaceFiles } from "./discovery.js";
import { WorkspaceReadError } from "./errors.js";
import type { WorkspaceFs } from "./fs.js";
import { workspaceFsWithOperationRootIdentity } from "./realpath.js";
import type { SearchScope } from "./repoSearch.js";
import { naturalLanguageContentTermGroups } from "./repoSearchMatchers.js";
import { evidenceAtomStableId } from "./stableId.js";
import {
  executionControlledWorkspaceFs,
  structuralExecutionStopped,
  StructuralExecutionStoppedError,
  type StructuralExecutionControl,
} from "./structuralExecution.js";

// Documents (PDF, Word, Excel) inside a connected folder (#4757). Their bytes are not text, so the
// text search and the excerpt reader cannot use them. The owner of the tool injects a reader that
// returns a document's extracted, already redacted text; this module finds the documents of a scope,
// splits their text into citable lines and ranks those lines for a query. Containment, the deny-list
// and ignore rules are those of the shared directory walk; the reader checks its path again.

/** A document's extracted text, or the closed reason why there is none. */
export type ConnectedDocumentRead =
  | { readonly ok: true; readonly text: string; readonly truncated: boolean }
  | {
      readonly ok: false;
      readonly reason: ConnectedFolderToolFailureReason;
      readonly cause?: unknown;
    };

export interface ConnectedFolderDocuments {
  /** Lower-case file extensions without the dot whose files this reader owns. */
  readonly extensions: readonly string[];
  readonly read: (
    path: string,
    control: StructuralExecutionControl,
  ) => Promise<ConnectedDocumentRead>;
}

/** One document's text as the lines a citation counts. */
export interface ConnectedDocumentText {
  readonly path: string;
  readonly lines: readonly string[];
}

export interface RankedDocumentLine {
  readonly path: string;
  /** 1-based. */
  readonly line: number;
  readonly score: number;
  /** Share of the query's notions this line and its neighbours hold, above 0 up to 1. */
  readonly share: number;
}

export interface UnreadableDocument {
  readonly path: string;
  readonly reason: ConnectedFolderToolFailureReason;
}

export interface ConnectedDocumentQuery {
  readonly mode: ConnectedFolderSearchMode;
  readonly query: string;
}

export interface ScopeDocumentSearch {
  readonly ranked: readonly RankedDocumentLine[];
  /** Documents whose text was searched, in path order. */
  readonly searched: readonly string[];
  /** Documents whose text could not be extracted, in path order. */
  readonly unreadable: readonly UnreadableDocument[];
  /** Files of any kind below the scope, documents included. */
  readonly fileCount: number;
  /** Not every document of the scope was read: the document, time or caller bound ended it. */
  readonly incomplete: boolean;
}

const LINE_CHARS_MAX = 1023;
const DOCUMENTS_MAX = 300;

export function handlesDocument(documents: ConnectedFolderDocuments, path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot >= 0 && documents.extensions.includes(name.slice(dot + 1).toLowerCase());
}

/** Where a too wide line is cut: after its last space, or at the bound without splitting a pair. */
function lineCut(text: string, start: number): number {
  const bound = start + LINE_CHARS_MAX;
  // Only this line's second half is searched: from the bound back to the start of the page, a page
  // without spaces costs the square of its length.
  const half = start + Math.ceil(LINE_CHARS_MAX / 2);
  const space = text.slice(half, bound).lastIndexOf(" ");
  if (space >= 0) return half + space + 1;
  const last = text.codePointAt(bound - 1) ?? 0;
  return last > 0xffff ? bound - 1 : bound;
}

/**
 * The lines of an extracted document. A page without line breaks arrives as one line that no bounded
 * window could carry, so it is split; the split is a pure function of the text, which keeps a cited
 * line range reproducible.
 */
export function connectedDocumentLines(text: string): readonly string[] {
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    let start = 0;
    while (line.length - start > LINE_CHARS_MAX) {
      const end = lineCut(line, start);
      lines.push(line.slice(start, end));
      start = end;
    }
    lines.push(line.slice(start));
  }
  return lines;
}

/** Each group is one notion of the query: any of its spellings counts once. */
function queryTermGroups(request: ConnectedDocumentQuery): readonly (readonly string[])[] {
  return request.mode === "literal"
    ? [[request.query.toLowerCase()]]
    : naturalLanguageContentTermGroups(request.query, false);
}

interface LineMatches {
  readonly path: string;
  readonly lineCount: number;
  /** The term groups of every line that holds one, by line index. */
  readonly lines: ReadonlyMap<number, ReadonlySet<number>>;
}

type TermGroups = readonly (readonly string[])[];

function matchedGroups(text: string, groups: TermGroups): ReadonlySet<number> {
  const lower = text.toLowerCase();
  const matched = new Set<number>();
  groups.forEach((terms, index) => {
    if (terms.some((term) => lower.includes(term))) matched.add(index);
  });
  return matched;
}

function documentMatches(
  document: ConnectedDocumentText,
  request: ConnectedDocumentQuery,
  groups: TermGroups,
): LineMatches {
  const lines = new Map<number, ReadonlySet<number>>();
  document.lines.forEach((line, index) => {
    const matched = matchedGroups(line, groups);
    if (matched.size > 0) lines.set(index, matched);
  });
  // A question often names the document, not a word inside it: its name counts for the first line.
  const named = request.mode === "keywords" ? matchedGroups(document.path, groups) : [];
  const first = new Set([...(lines.get(0) ?? []), ...named]);
  if (first.size > 0) lines.set(0, first);
  return { path: document.path, lineCount: document.lines.length, lines };
}

/** A word that stands on fewer lines says more about where the answer is. */
function groupWeights(matches: readonly LineMatches[], groupCount: number): readonly number[] {
  const lineCounts = new Array<number>(groupCount).fill(0);
  let total = 0;
  for (const document of matches) {
    total += document.lineCount;
    for (const line of document.lines.values()) {
      for (const index of line) lineCounts[index] = (lineCounts[index] ?? 0) + 1;
    }
  }
  return lineCounts.map((count) => (count === 0 ? 0 : Math.log(1 + total / count)));
}

const NEARBY = [-1, 0, 1] as const;

/** A matching line also counts the words of its neighbours, because a sentence wraps. */
function lineRelevance(
  document: LineMatches,
  index: number,
  own: ReadonlySet<number>,
  weights: readonly number[],
): { readonly score: number; readonly share: number } {
  const near = new Set(NEARBY.flatMap((offset) => [...(document.lines.get(index + offset) ?? [])]));
  let score = 0;
  for (const group of near) score += (weights[group] ?? 0) * (own.has(group) ? 1 : 0.5);
  return { score, share: near.size / Math.max(1, weights.length) };
}

function compareRanked(left: RankedDocumentLine, right: RankedDocumentLine): number {
  return (
    right.score - left.score || compareStrings(left.path, right.path) || left.line - right.line
  );
}

function rankMatches(
  matches: readonly LineMatches[],
  groupCount: number,
): readonly RankedDocumentLine[] {
  const weights = groupWeights(matches, groupCount);
  const ranked = matches
    .flatMap((document) =>
      [...document.lines].map(([index, own]) => ({
        path: document.path,
        line: index + 1,
        ...lineRelevance(document, index, own, weights),
      })),
    )
    .sort(compareRanked);
  const taken = new Set<string>();
  return ranked.filter(({ path, line }) => {
    if (NEARBY.some((offset) => taken.has(`${String(line + offset)}:${path}`))) return false;
    taken.add(`${String(line)}:${path}`);
    return true;
  });
}

/** The matching lines of all documents, best first; a line next to a better one is left out. */
export function rankConnectedDocumentLines(
  documents: readonly ConnectedDocumentText[],
  request: ConnectedDocumentQuery,
): readonly RankedDocumentLine[] {
  const groups = queryTermGroups(request);
  return rankMatches(
    documents.map((document) => documentMatches(document, request, groups)),
    groups.length,
  );
}

interface ScopeDocumentPaths {
  readonly paths: readonly string[];
  readonly fileCount: number;
  readonly incomplete: boolean;
}

// One reader lives for one turn. The walk of a large folder is the expensive part of a search, so
// the calls of a turn share it; every read still checks its own path.
const discoveredPaths = new WeakMap<ConnectedFolderDocuments, Map<string, ScopeDocumentPaths>>();

/**
 * Walks the scope. A directory that cannot be listed ends the walk, not the request: the files seen
 * so far stay usable and the result says that it is incomplete.
 */
async function visitScope(
  scope: SearchScope,
  fs: WorkspaceFs,
  control: StructuralExecutionControl,
  onPath: (path: string) => void,
): Promise<{ readonly fileCount: number; readonly incomplete: boolean }> {
  let fileCount = 0;
  const onFile = (file: { readonly relativePath: string }): Promise<void> => {
    fileCount += 1;
    onPath(file.relativePath);
    return Promise.resolve();
  };
  try {
    const { workspace, relativePaths } = scope;
    const stats = await visitWorkspaceFiles(workspace, relativePaths, true, fs, control, {
      onFile,
    });
    return { fileCount: stats.filesDiscovered, incomplete: stats.ioErrors > 0 };
  } catch (error) {
    if (!(error instanceof WorkspaceReadError)) throw error;
    return { fileCount, incomplete: true };
  }
}

/** Every document below the scope, in path order and bounded. */
async function discoverScopeDocuments(
  scope: SearchScope,
  documents: ConnectedFolderDocuments,
  fs: WorkspaceFs,
  control: StructuralExecutionControl,
): Promise<ScopeDocumentPaths> {
  const known = discoveredPaths.get(documents) ?? new Map<string, ScopeDocumentPaths>();
  discoveredPaths.set(documents, known);
  const key = JSON.stringify([scope.workspace.root, scope.relativePaths]);
  const earlier = known.get(key);
  if (earlier !== undefined) return earlier;
  const paths: string[] = [];
  const bound = executionControlledWorkspaceFs(workspaceFsWithOperationRootIdentity(fs), control);
  const stats = await visitScope(scope, bound, control, (path) => {
    if (handlesDocument(documents, path)) paths.push(path);
  });
  paths.sort(compareStrings);
  const found = {
    paths: paths.slice(0, DOCUMENTS_MAX),
    fileCount: stats.fileCount,
    incomplete: paths.length > DOCUMENTS_MAX || stats.incomplete,
  };
  // A walk that failed midway is not remembered: the next look-up of the turn tries again.
  if (!stats.incomplete) known.set(key, found);
  return found;
}

interface MutableSearch {
  readonly matches: LineMatches[];
  readonly searched: string[];
  readonly unreadable: UnreadableDocument[];
  fileCount: number;
}

/** Reads one document after another and keeps only its matches, never all texts at once. */
async function collectDocumentMatches(
  inputs: ScopeDocumentSearchInputs,
  groups: TermGroups,
  found: MutableSearch,
): Promise<boolean> {
  const { scope, documents, fs, control, request } = inputs;
  const discovered = await discoverScopeDocuments(scope, documents, fs, control);
  found.fileCount = discovered.fileCount;
  for (const path of discovered.paths) {
    if (structuralExecutionStopped(control)) return true;
    const read = await documents.read(path, control); // NOSONAR typescript:S9382 -- one document at a time bounds the memory its bytes and its parser hold
    if (!read.ok) {
      found.unreadable.push({ path, reason: read.reason });
      continue;
    }
    found.searched.push(path);
    found.matches.push(
      documentMatches({ path, lines: connectedDocumentLines(read.text) }, request, groups),
    );
  }
  return discovered.incomplete;
}

export interface ScopeDocumentSearchInputs {
  readonly scope: SearchScope;
  readonly documents: ConnectedFolderDocuments;
  readonly request: ConnectedDocumentQuery;
  readonly fs: WorkspaceFs;
  readonly control: StructuralExecutionControl;
}

/**
 * Searches the text of every document below the scope. The deadline in `control` ends the reading,
 * not the search: what was read by then is ranked and the result is reported as incomplete.
 */
export async function searchScopeDocuments(
  inputs: ScopeDocumentSearchInputs,
): Promise<ScopeDocumentSearch> {
  const groups = queryTermGroups(inputs.request);
  const found: MutableSearch = { matches: [], searched: [], unreadable: [], fileCount: 0 };
  let incomplete: boolean;
  try {
    incomplete = await collectDocumentMatches(inputs, groups, found);
  } catch (error) {
    if (!(error instanceof StructuralExecutionStoppedError) || error.reason !== "timeout") {
      throw error;
    }
    incomplete = true;
  }
  return {
    ranked: rankMatches(found.matches, groups.length),
    searched: found.searched,
    unreadable: found.unreadable,
    fileCount: found.fileCount,
    incomplete,
  };
}

/** The evidence of a window of a document's extracted lines. */
export function connectedDocumentAtom(
  scope: SearchScope,
  path: string,
  lineRange: { readonly startLine: number; readonly endLine: number },
  nowMs: number,
): EvidenceAtom {
  const provenance = {
    kind: "document-extract",
    tool: "repo.documentExtract",
    queryFingerprint: createHash("sha256")
      .update(JSON.stringify([path, lineRange.startLine, lineRange.endLine]))
      .digest("hex")
      .slice(0, 16),
  } as const;
  return {
    schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
    stableId: evidenceAtomStableId({
      scopeId: scope.scopeId,
      scopePath: path,
      lineRange,
      provenanceKind: provenance.kind,
      provenanceTool: provenance.tool,
      queryFingerprint: provenance.queryFingerprint,
    }),
    scopePath: path,
    lineRange,
    score: 1,
    provenance,
    redactionState: "redacted",
    emittedAtMs: nowMs,
    ledgerRef: undefined,
  };
}

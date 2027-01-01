// What one search knows about the passages it may read: how many there are, how many hold a word and
// which exact terms are rare. Every number covers the whole searched scope, all of its Knowledge Pods
// together, so evidence from different pods is weighed on one scale. Each is counted on first use
// and at most once per search, however many legs, passes and pods the search has.

import { UNPUBLISHED_LEXICAL_DOCUMENTS_SQL } from "../capsule-answerability.js";
import type { KnowledgeStore } from "../store.js";

import { isRareExactTerm, type ExactScanScope } from "./exact-lexical-scan.js";
import {
  chunkFilterClause,
  chunkParams,
  podScopesClause,
  podScopesParams,
  type PodScope,
} from "./scope-sql.js";

/**
 * What the keyword side of one search did, in counts only; see `search.knowledge-pod.ranked`. The
 * weighed groups and passages and the exact-term passages are work done: every part of a question
 * and every query variant adds its own, so a passage that two parts weigh counts twice. Count
 * queries and rare terms are looked up once per search.
 */
export interface LexicalActivity {
  countQueries: number;
  weightedGroups: number;
  excessiveGroupCounts: number;
  weighedPassages: number;
  /** Weighings in which rare words lifted a passage's coverage above the plain share of the question. */
  weightRaisedPassages: number;
  exactTermPassages: number;
  exactReadsAtBound: number;
  rareExactTerms: number;
  /** The keyword lane's passes that ended on an index or store error. */
  failedPasses: number;
  /** The closed kind of the first such error; never its message. */
  failureKind?: string;
}

// One search shares this allowance across pods and rewrites. A different subset per passage
// must not turn a bounded candidate pool into hundreds of full-text counts.
export const MAX_JOINT_COUNTS = 12;

export interface LexicalScope {
  readonly passages: ExactScanScope;
  /** The passages of the scope, or those that match one keyword-index query. */
  readonly count: (matchQuery?: string) => number;
  readonly countJoint: (query: string) => number | undefined;
  readonly isRare: (exactTerm: string) => boolean;
  readonly activity: LexicalActivity;
}

function countPassages(scope: ExactScanScope, matchQuery: string | undefined): number {
  const matched = matchQuery !== undefined;
  const row = scope.store._internal.db
    .prepare(
      [
        "SELECT COUNT(*) AS n",
        matched
          ? "FROM chunk_lexical_fts JOIN chunk_lexical_index AS li ON li.rowid = chunk_lexical_fts.rowid"
          : "FROM chunk_lexical_index AS li",
        `WHERE ${matched ? "chunk_lexical_fts MATCH :match" : "1"}`,
        podScopesClause(scope.pods, "li."),
        chunkFilterClause(scope.chunkFilter, "li."),
        `AND (li.capsule_id, li.document_id) NOT IN (${UNPUBLISHED_LEXICAL_DOCUMENTS_SQL})`,
      ].join(" "),
    )
    .get({
      ...(matched ? { match: matchQuery } : {}),
      ...podScopesParams(scope.pods),
      ...chunkParams(scope.chunkFilter),
    });
  return typeof row?.n === "number" ? row.n : 0;
}

function once<K, V>(compute: (key: K) => V): (key: K) => V {
  const known = new Map<K, V>();
  return (key) => {
    const existing = known.get(key);
    if (existing !== undefined) return existing;
    const value = compute(key);
    known.set(key, value);
    return value;
  };
}

export function lexicalScope(
  store: KnowledgeStore,
  pods: readonly PodScope[],
  chunkFilter: readonly string[] | undefined,
): LexicalScope {
  const passages: ExactScanScope = { store, pods, chunkFilter };
  const activity: LexicalActivity = {
    countQueries: 0,
    weightedGroups: 0,
    excessiveGroupCounts: 0,
    weighedPassages: 0,
    weightRaisedPassages: 0,
    exactTermPassages: 0,
    exactReadsAtBound: 0,
    rareExactTerms: 0,
    failedPasses: 0,
  };
  const count = once((matchQuery: string | undefined) => {
    activity.countQueries += 1;
    return countPassages(passages, matchQuery);
  });
  const intersections = new Map<string, number>();
  const countJoint = (query: string): number | undefined => {
    const known = intersections.get(query);
    if (known !== undefined) return known;
    if (intersections.size >= MAX_JOINT_COUNTS) return undefined;
    const rows = count(query);
    intersections.set(query, rows);
    return rows;
  };
  const isRare = once((term: string) => {
    const rare = isRareExactTerm(passages, term);
    if (rare) activity.rareExactTerms += 1;
    return rare;
  });
  return { passages, count: (matchQuery) => count(matchQuery), countJoint, isRare, activity };
}

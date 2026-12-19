// Multi-way-duplicate review-item emission. Pure function.
//
// A cluster of three or more near-duplicate records becomes one ReviewItem proposing a `merge`
// with the newest member as winner and all older members as losers. Multi-way consolidation is
// always operator-reviewed; the engine never auto-merges three or more records (loss of provenance
// lineage is too easy to do silently).
//
// Whether two records contradict each other is not read here: no word of any language (a negation
// particle, a "database is" key) decides it (#4205 L5). A two-member cluster gets a `derived-from`
// edge or a duplicate review from the orchestrator; a contradiction is the model's to name when it
// learns the newer fact (fact-relation.ts), and the model's own operations take it over in #4205
// step 5.

import { compareRecordsByAge, compareReviewItems } from "./_ordering.js";
import type { DuplicateCluster } from "./dedupe.js";
import type { ProposedAction, ReviewItem } from "./types.js";

export interface ConflictsOptions {
  readonly nowMs: number;
  readonly newReviewItemId: () => string;
}

function buildMultiWayItem(cluster: DuplicateCluster, options: ConflictsOptions): ReviewItem {
  const sorted = [...cluster.members].sort(compareRecordsByAge);
  const winner = sorted.at(-1);
  const losers = sorted.slice(0, -1);
  if (winner === undefined) {
    // Caller guards on cluster.members.length > 2; this branch is unreachable structurally.
    throw new Error("buildMultiWayItem: empty cluster (unreachable)");
  }
  const action: ProposedAction = {
    kind: "merge",
    winner: winner.id,
    losers: losers.map((m) => m.id),
  };
  return {
    id: options.newReviewItemId(),
    reason: "multi-way-duplicate",
    relatedMemoryIds: sorted.map((m) => m.id),
    sourceMemoryIds: sorted.map((m) => m.id),
    proposedAction: action,
    ...(cluster.evidence !== undefined && cluster.evidence.length > 0
      ? { evidence: cluster.evidence }
      : {}),
    detectedAt: options.nowMs,
  };
}

// Public entry. Returns review items sorted by (reason, related-ids, id) for byte-stable output.
export function detectConflicts(
  clusters: readonly DuplicateCluster[],
  options: ConflictsOptions,
): readonly ReviewItem[] {
  const items: ReviewItem[] = [];
  for (const cluster of clusters) {
    if (cluster.members.length > 2) items.push(buildMultiWayItem(cluster, options));
  }
  return items.sort(compareReviewItems);
}

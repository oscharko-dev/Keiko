// How a follow-up search of the Knowledge Pods looked for passages (FU-1217-03.3). A search that
// matched keywords only misses a passage in other words, so its "nothing found" is weaker than that
// of a search by meaning. The model and the Activity Log are told which of them ran.

import type { SearchOutcome } from "@oscharko-dev/keiko-local-knowledge";

export const KNOWLEDGE_RETRIEVAL_MODES = ["hybrid", "keyword-only", "partly-keyword-only"] as const;
export type KnowledgeRetrievalMode = (typeof KNOWLEDGE_RETRIEVAL_MODES)[number];

type Diagnostics = SearchOutcome["diagnostics"];
type Lane = NonNullable<Diagnostics["embeddingLanes"]>[number];

// A pod refused for its embedding model is searched in no way; `somePodsNeedReindex` names it.
function searchedLanes(diagnostics: Diagnostics): readonly Lane[] {
  const refused = new Set((diagnostics.refusedCentralEmbeddingCapsuleIds ?? []).map(String));
  return (diagnostics.embeddingLanes ?? []).filter((lane) => {
    // A lane without vectors only searched the pods with keyword rows in this scope.
    const searched =
      lane.status === "no-vectors" ? (lane.keywordOnlyCapsuleIds ?? []) : lane.capsuleIds;
    return searched.some((capsuleId) => !refused.has(String(capsuleId)));
  });
}

// One pod with vectors makes a lane "searched"; a pod beside it without any was reached by keywords only.
function searchedByMeaning(lane: Lane): boolean {
  return lane.status === "searched" && (lane.keywordOnlyCapsuleIds ?? []).length === 0;
}

/**
 * Read from what every lane did, not from the configuration: a missing model, a model that did not
 * answer, a pod policy, an index too large to scan and a pod without vectors all leave keywords
 * alone. Only a lane that reports a complete search by meaning for all its pods counts as one.
 */
export function knowledgeRetrievalMode(
  outcomes: readonly { readonly diagnostics: Diagnostics }[],
): KnowledgeRetrievalMode {
  const lanes = outcomes.flatMap(({ diagnostics }) => searchedLanes(diagnostics));
  const complete = lanes.filter(searchedByMeaning);
  if (complete.length > 0 && complete.length === lanes.length) return "hybrid";
  return lanes.some(
    (lane) =>
      lane.status === "searched" || lane.denseSearchRan === true || lane.denseCandidateCount > 0,
  )
    ? "partly-keyword-only"
    : "keyword-only";
}

const LIMIT_NOTE: Readonly<Record<KnowledgeRetrievalMode, string | undefined>> = {
  hybrid: undefined,
  "keyword-only":
    "This search matched keywords only, not meaning: passages in other words may be missing.",
  "partly-keyword-only":
    "Some of the Knowledge Pods were searched by keywords only, not by meaning: passages in other words may be missing.",
};

/** The next step with what the search could not see, whatever it found. */
export function withRetrievalLimit(nextStep: string, mode: KnowledgeRetrievalMode): string {
  const note = LIMIT_NOTE[mode];
  return note === undefined ? nextStep : `${note} ${nextStep}`;
}

# ADR-0036: Equal-weight hybrid grounding via reciprocal-rank fusion over a shared evidence budget

## Status

Proposed (2026-06-08). Refines the hybrid merge layer introduced in
[ADR-0034](ADR-0034-hybrid-multi-source-grounding.md) (`runHybridGroundedAsk`,
`grounded-qa-hybrid.ts`). Does not change either retrieval engine; only the post-retrieval
selection and budget allocation stage.

## Context

[ADR-0034](ADR-0034-hybrid-multi-source-grounding.md) established that a chat can simultaneously
bind N connected folder scopes (`chat.connectedScopes[]`, lexical retrieval, Epic #177/#532) and N
Local Knowledge connector scopes (`chat.localKnowledgeScopes[]`, vector retrieval, Epic #189). The
dispatcher in `handleGroundedAsk`
([`packages/keiko-server/src/grounded-qa.ts:887–902`](../../packages/keiko-server/src/grounded-qa.ts))
routes any mixed combination to `runHybridGroundedAsk`
([`packages/keiko-server/src/grounded-qa-hybrid.ts`](../../packages/keiko-server/src/grounded-qa-hybrid.ts))
for a merged answer.

The hybrid merge as it stands assigns each side its own independent, never-reconciled budget:

- **Folder side**: the full `DEFAULT_EXPLORATION_BUDGET` (excerptBytesMax = 131 072 bytes), split
  only by the number of connected folders. A single folder can inject up to 131 KB of evidence.
- **Connector side**: each connector independently receives a flat
  `topK = MAX_PROMPT_REFERENCES = 16` slots × `MAX_EXCERPT_CHARS = 900` characters ≈ 14.4 KB per
  connector.

These two budgets are structurally incommensurable and are concatenated folder-first. In any
mixed chat the folder side can contribute up to ~9× more bytes per source than the connector side.
A user who connects a single folder alongside a large-document connector (the canonical knowledge-
worker scenario) will find connector evidence structurally drowned out regardless of relevance.

The root cause is that the two engines produce native scores on incomparable scales — folder
retrieval returns a clamped lexical token-overlap value in \[0, 1\]; connector retrieval returns a
cosine, dot-product, or negativeEuclidean similarity whose numeric range is model- and
metric-dependent. Direct comparison of raw scores to decide which candidates win the shared budget
is therefore not meaningful.

## Decision

### 1. Introduce a unified shared evidence budget

Replace the two independent budgets with a single shared pool defined by a pair of configurable
`GroundingLimits`:

- `hybridMaxCandidates` — maximum number of candidates (from either engine) that may enter the
  selection stage.
- `hybridMaxExcerptBytes` (default 524,288) — maximum total UTF-8 bytes for the selected evidence.
  The default gives a selection of 100 Knowledge Pod passages about 5,000 bytes per passage.

Both limits are sourced from the `grounding` block of `keiko.config.json` (and the corresponding
`KEIKO_GROUNDING_*` environment variables) so operators can tune them without code changes.

### 2. Fuse cross-engine candidates by Reciprocal Rank Fusion

Candidates from both engines compete for shared-budget slots using **Reciprocal Rank Fusion
(RRF)**:

```
fused_score(candidate) = Σ  1 / (k + rank_in_engine_i)
```

where the sum runs over each engine that returned the candidate, and `k = 60` (the standard
constant from Cormack, Clarke & Buettcher 2009, validated broadly in hybrid IR benchmarks).

RRF is chosen over direct score comparison because it fuses retrievers by **rank**, which is
meaningful and comparable across engines regardless of the numeric scale of their native scores.
A folder candidate ranked 1st by the lexical engine and a connector candidate ranked 1st by the
vector engine receive the same RRF contribution from their respective engine, resolving the
incommensurability problem.

Candidates are sorted descending by fused score. The top-N candidates that fit within
`hybridMaxCandidates` and whose cumulative byte size stays within `hybridMaxExcerptBytes` form the
selected set. Selection consumes candidates in fused-score order until both caps are exhausted.

### 3. Assign a single global citation marker set over the selected candidates

The existing dual citation arrays are preserved: folder evidence continues to populate
`citations: GroundedEvidenceCitation[]` and connector evidence continues to populate
`knowledgeCitations: LocalKnowledgeEvidenceCitation[]`, keeping their native provenance shapes
(`file:line` vs. `document/page/chunk`). Within the selected set, citation markers (`[1]`, `[2]`,
…) are assigned in fused-score order across both kinds, so the prompt the model receives has a
single consistent numeric sequence and the client renders them in the order they appear in the
answer text.

### 4. Apply redaction uniformly in the new builder

The prompt builder in `runHybridGroundedAsk` applies the gateway redactor to every selected
excerpt at the point of prompt construction, regardless of which engine produced it. The existing
per-engine redaction paths in the folder and connector sub-runners are unchanged; the hybrid
builder adds a second uniform pass over the merged set so that no unredacted content from either
engine reaches the gateway call.

### 5. Single-kind paths are unchanged

The `handleGroundedAsk` dispatcher routes folder-only chats to the existing `#532` multi-source
lexical path and connector-only chats to the existing `#189` vector path, before the hybrid merge
stage is reached. RRF and the shared budget are applied exclusively in the hybrid case. No
existing behaviour changes for single-kind chats.

## Consequences

### Positive

- **Removes structural folder dominance.** The folder side no longer holds a byte-budget
  advantage by construction. Both sides compete for the same slots on equal rank-footing.
- **Deterministic.** RRF with a fixed `k` is deterministic given a fixed retrieval ordering from
  each engine; no randomness is introduced.
- **Parameter-light.** A single constant `k = 60` is the only RRF parameter; it has a decades-
  long empirical basis and no per-deployment tuning is required.
- **Engine-agnostic.** Adding a third retrieval engine (e.g., a future graph retriever) requires
  only that it return a ranked list; the fusion formula extends naturally.
- **Operator-configurable.** The shared budget caps are in the `grounding` config block alongside
  existing grounding limits; no code change is needed to tune for deployment scale.

### Negative

- **Rank-fair, not relevance-absolute.** RRF equalises the influence of ranks, not relevance
  scores. A folder candidate ranked 1st by a weak lexical match receives the same fusion
  contribution as a connector candidate ranked 1st by a strong semantic match. Without a cross-
  encoder that can score both kinds on a common semantic scale (which does not exist in the current
  stack), this is the best attainable fairness guarantee.
- **Total evidence volume may decrease** for chats that previously benefited from both full
  independent budgets. Operators who need larger context windows should raise `hybridMaxExcerptBytes`.
- **Per-source caps are relaxed.** The shared-budget model does not enforce a minimum evidence
  floor per source; a source that ranks poorly across all its candidates may contribute nothing to
  the selected set. This is the intended behaviour (relevance wins), but operators who require
  "always include at least one excerpt from each connected source" must implement a per-source
  minimum in a future configuration extension.

### Neutral

- The two citation arrays (`citations` and `knowledgeCitations`) remain separate to preserve
  renderer compatibility; merged evidence appears as one interleaved prompt section despite the
  separate arrays.
- The `hybridMaxCandidates` / `hybridMaxExcerptBytes` defaults require empirical calibration
  against the existing per-engine ceilings; the initial defaults should be validated against live
  sessions before being declared stable.

## Alternatives Considered

### Alternative 1: Re-embed all candidates on a shared cosine scale

All candidates (folder excerpts and connector chunks) are re-embedded using a single embedding
model, and their cosine similarities to the query vector are used to select and rank the merged
set.

- **Pros**: produces a genuine semantic score on a common scale; a cross-encoder variant could
  distinguish "highly relevant but short folder excerpt" from "moderately relevant but long
  connector chunk."
- **Cons**:
  1. Connector excerpt text is a character-range slice of an indexed chunk; re-embedding the
     slice does NOT reproduce the vector stored for the whole chunk, so the new score is not a
     meaningful comparison to the original indexed similarity.
  2. Capsules can be configured with different embedding models (different providers, different
     vector dimensions) and different similarity metrics (`cosine`, `dot`, `negativeEuclidean`).
     No single query vector is valid across heterogeneous capsules, and dimension mismatches
     would require projection layers that do not exist.
  3. Re-embedding all N folder candidates and M connector candidates adds N+M synchronous
     embedding API calls per grounded ask, with no batch-array input available on the current
     `EmbeddingAdapter`. Under realistic loads this adds latency in the hundreds-of-milliseconds
     to seconds range.
  4. A homogeneous single-model case (one capsule, one embedding model, cosine similarity) is
     the only scenario where this approach is sound. It is retained as a guarded future
     enhancement: when ALL connectors in a hybrid chat share one embedding model and one metric,
     the fusion stage MAY fall through to cosine reranking; otherwise it falls back to RRF.
- **Why rejected**: not generally applicable given heterogeneous capsule configurations; adds
  latency and embedding API cost on every hybrid ask; the slice-re-embedding semantic mismatch
  undermines the value even in the homogeneous case.

### Alternative 2: Fixed equal quota per source

The shared budget is divided equally among all connected sources (folders + connectors), and each
source fills its quota from its top-ranked candidates.

- **Pros**: every source is guaranteed representation; simple to implement; no fusion constant to
  tune.
- **Cons**: ignores relevance entirely. A folder with no relevant content still consumes its full
  quota, displacing high-relevance connector candidates. A connector that returns highly relevant
  results cannot claim budget beyond its fixed share even when other sources are exhausted. The
  result is consistent misrepresentation of the actual relevance distribution across sources.
- **Why rejected**: RRF is strictly better when the goal is to maximise relevance of the
  selected evidence set; equal quotas optimise source coverage at the expense of relevance.

### Alternative 3: Score normalisation (min-max or z-score per engine)

Each engine's native scores are normalised to \[0, 1\] within the current retrieval response, and
the normalised scores are compared directly to rank merged candidates.

- **Pros**: preserves intra-engine score spread; no new constant.
- **Cons**: normalisation is response-local (min and max change with every query), so the scale
  is only consistent within one engine's single response — not across engines. A connector with
  scores \[0.95, 0.94, 0.93\] normalises to \[1.0, 0.47, 0.0\] and a folder with scores
  \[0.4, 0.3, 0.1\] normalises to \[1.0, 0.67, 0.0\]; the top candidates in each engine score
  identically and the spread information is destroyed. Cross-engine comparisons remain
  uninformative for similar-score lists.
- **Why rejected**: normalisation does not solve the incommensurability problem for retrieval
  lists with similar score spreads (the common case); RRF uses rank position directly, which is
  the stable signal that normalisation approximates.

## Amendment (2026-07-06): weighted lexical OR-fallback discount

The Local Knowledge cross-space retrieval path (`scoped-vector-search.ts`, Epic #1818) reuses this
ADR's RRF formula and `k = 60` constant for its own lane-local and cross-lane fusion, as required by
Epic #1818's reuse gate. A later performance pass (#2049) introduced
`LEXICAL_OR_FALLBACK_RRF_WEIGHT = 0.5`: a lexical candidate that only matched because its capsule's
strict AND-match lexical query fell back to an OR match contributes at half its reciprocal-rank
weight (`lexicalFusionWeight(candidate) * rrf(rank)`) instead of the full weight used by a strict
AND match.

This is a narrower, intentional refinement, not a change to the "equal-weight" principle this ADR
establishes:

- It applies only **within** the lexical/BM25 lane's own candidate set, to distinguish a strict
  match from a lower-confidence OR-fallback match. It does not touch cross-engine weighting (dense
  vs. lexical) or cross-space dense-lane fusion, both of which remain unweighted per this ADR.
- Without the discount, a weak OR-fallback match and a strict AND match at the same rank would
  receive identical fusion credit, which is what regression #2052 fixed after a chained/decomposed
  query let a fallback match on one leg silently outrank a strict match relevant to a different leg.
- The constant is applied uniformly (not per-deployment-tunable) and is covered by a dedicated
  regression test (`scoped-vector-search.test.ts`, "does not discount a strict lexical match when a
  different chained-question leg needed the OR fallback").

"Equal-weight" as used elsewhere in this ADR continues to mean: no source is structurally favored by
budget or raw-score comparison, and RRF rank contributions are otherwise unweighted. It does not mean
every candidate within a single engine's lane is assumed equally confident.

## Amendment (2026-12-17): lexical contributions weighted by question coverage

Measurement on public retrieval controls (#4781, #4798, epic #4797) showed the Local Knowledge
fusion ranking below dense search alone: a passage sharing one word of a long question, or holding
an exact term but nothing else of the question, entered the lexical lane at full reciprocal-rank
weight, and exact-only hits were ordered by text length.

Each lexical candidate now carries its **coverage**, the share of the query's term groups it
contains (`lexicalGroupCoverage`, measured on the same index terms the keyword index stores; a
strict AND match covers every group by construction). The lexical lane is ordered by coverage first,
and every lexical fusion increment is `lexicalFusionWeight(candidate) * coverage * rrf(rank)`. A
candidate that covers nothing adds nothing and never enters fusion on its own.

Exact-only hits (an exact term but no keyword score of their own) rank by the share of the
question they hold, never by length.

**Dense-leader floor (#4882).** Passages that resemble the question rank high in both lanes and
collect credit twice. A question that names a source ("as reported by TechCrunch") fills the
lexical lane with such passages, and they pushed the dense lane's answer, which never names the
source, out of the results (reference Mac run, MultiHop inference questions, Hits@10 99.0 % on
1.5.18 against 97.8 %). Fusion therefore keeps a floor for the dense lane's leaders: the candidate
with best dense rank r (r <= 3; with several query variants, the first such candidate in fused
order) never falls below fused position 2r, and a lift never takes the first position. The lifted
score lies between its two new neighbours, so the later score sort keeps the order; diversity
selection may still reorder the final references. In lexical-only and dense-only mode the floor
changes nothing. The count 3 and the slot 2r are the one deliberate constant of this amendment,
chosen as the smallest floor that keeps a dense answer in a four-reference answer. An earlier repair
that gave source-name hits the 1.5.18 length order cost 3.7 points of MultiHop Hits@4 on the
reference Mac and was replaced by this floor. The number of lifted leaders is reported as
`denseLeaderLiftCount` in the retrieval diagnostics and the `search.citations.reconciled` Activity
Log line.

This keeps the principle above: no new constant and no per-deployment weight. Dense and lexical
lanes still fuse by rank; coverage only states how much of the question a lexical hit actually
matched, so a weak coincidence cannot outrank a clearly better semantic hit, while a passage matching
the whole question keeps full weight. Regression tests: `scoped-vector-search.test.ts` ("keeps a
keyword-only passage that shares one word of a long question behind the best semantic hit", "orders
exact-term passages by the share of the question they contain, not by their length", "keeps the
dense answer in the top ranks when the question's exact term is held by more passages than the
keyword lane carries", "keeps a dense leader that shares no keyword with the question above its
fused floor"), `keep-dense-leaders.test.ts` (with a seeded property test of the floor) and the seeded property test `lexical-normalization.property.test.ts`.

## Amendment (2026-12-22): exact terms are read best first and counted over the whole scope

**One read, best first (#4842).** Identifiers and quoted phrases are found by one keyword-index read
over all pods of the scope, ordered by relevance to the whole question before it is cut off at
`MAX_SCAN_ROWS` passages (`exact-lexical-scan.ts`). The read used to run per pod and to stop in the
order of the passage ids, so in a pod with many holders of a term the passage that answered the
question could stay unread because of its document's name. Every passage read is still verified on
word boundaries.

**One scale.** How rare a term is, and how much a word of the question weighs, is counted once per
search over every admitted pod together (`lexical-scope.ts`). A term is rare when at most three
passages of the scope hold it; a read that ends at its bound proves nothing and never makes a term
rare. A passage verified to hold an exact term covers that term's groups even where its text splits
into other index tokens, and the short words of a quoted phrase count as well.

**A rare exact term counts in full.** A passage verified to hold a rare exact term of the question
enters fusion at the full weight of its keyword rank, not at its coverage. "Where is E410 mentioned?"
shares only the identifier with the passage it asks for; scaled by coverage, that passage fell behind
passages that merely resemble the question, which cost 2.3 points of Hits@1 against release 1.5.18 on
the local track that asks where an identifier is mentioned (300 questions, one pod). Coverage still
orders the keyword lane and scales every other passage.

**Independence stays.** Coverage adds the weights of the words a passage holds as if they occurred
independently. Counting how many passages hold the words together was measured as a replacement on
the same track: Hits@1 fell by 4.7 points (95 % interval 2.4) and Hits@4 by 5.7 (2.6). It was not
adopted.

**Copies of one passage.** Several parts of a question can find the same passage. The copy whose match
weighs more keeps the credit, where a recovered match adds nothing to a passage the dense lane found
too. A passage with a rare exact term counts in full either way, so its best-ranked copy is kept.

**Follow-up searches (#4799).** The passages a model's own search words bring in are reranked against
those words, as the question's passages are against the question. The merged prompt uses the whole
window the answer may carry; new passages take at most half of it, and a full window drops the
weakest earlier passages, not the last ones shown. Scores of two searches measure different things,
so strength is a passage's place in the search that found it. Where the model may answer without
evidence, from its own assessment or governed context, the search is also offered when the question
itself found nothing, unless the scope holds nothing a search may read.

**What leaves for the embedding provider.** A model's search words may carry text from the turn, so
they pass the Chat's content redactor before they are embedded, and a pod whose model-use policy
denies `externalEmbeddings` is not asked by vector for them either. There is deliberately no third,
separate policy for embedding input: one policy per content and one per pod decide it.

Each search reports what these rules did in the `search.knowledge-pod.ranked` Activity Log line.
Regression tests: `exact-lexical-scan.test.ts`, `ranking-activity-log.test.ts`,
`follow-up-search.test.ts` and the follow-up searches in
`local-knowledge-grounded-qa.rescue.test.ts`.

## Amendment (2026-12-17): one central embedding model, no cross-space pod fusion

The owner decided that every Knowledge Pod question is answered with ONE central embedding model
(#4821). Cross-space dense-lane fusion therefore no longer combines pods indexed with different
models: when the caller names the central model (`centralEmbeddingModel`, which every server
Knowledge Pod retrieval path passes), a pod of any other model is refused as a whole, keyword lane
included, and reported `identity-incompatible`. The retrieval activity names refused pods via
evidence-safe labels and provides the route to re-indexing in the Knowledge Pods overview. The guard
records one `search.central-embedding-refused` warning under the search correlation for each otherwise
reachable pod whose index model differs. It carries a `capsuleIdDigest`, the closed refusal reason
`index-model-mismatch` and the query's total `refusedPodCount`. Lane-local fusion remains for the
one admitted embedding space. Callers that name no central model (offline evaluation) keep the earlier
per-identity lanes. Regression tests: `scoped-vector-search.test.ts` ("one central embedding
model (#4821)").

Each cutover advances an epoch in the same store transaction as the active model and indexes.
A grounded Chat pins the epoch and active identity across its initial Pod retrieval and
`knowledge.documents` follow-ups. The retrieve tool checks the same epoch for every scope group
and again before it publishes passages. If a cutover interrupts hybrid acquisition, Keiko can
repeat the connector reads under the new epoch while keeping independent folder results. After
acquisition, each answer, citation judgment and reranker batch checks the epoch at physical
dispatch, including retries. The canonical turn checks the epoch again before enriching the answer
with memory and immediately before making the assistant message visible. A change discards the
staged answer and citations, even if a second cutover has returned to the original model.
Retrieval and model-use audit lines record work that already occurred. A new question starts with
the current indexes.

The central model is the store's **active** model. Questions select it without writing to the
store, including on first use. Pod management records the initial selection. Both use the most
common model of the existing pods, or the configured one while the store has no pods and no
change in progress. A changed configuration names only the target. The pods are re-embedded
into a shadow table while the old index answers. One transaction moves all chosen pods and
makes the target active, so no question ever combines the two spaces (`embedding-migration.ts`, `local-knowledge-embedding-migration.ts`).

Before a cutover publishes the shadow rows it compares their whole embedding space with the target:
provider, model, dimensions, metric, normalization (the writer's L2 default where the target names
none), instruction, endpoint fingerprint and dimensions parameter. Foreign rows are discarded and the
cutover waits for a retry, which embeds only those passages again. The model revision is not compared
there, because replicas behind one route may name different ones. The guard on live vectors stays at
provider, model and dimensions on purpose: a refresh that meets a new fingerprint keeps vectors of
both states until no earlier one remains (`embedding-space-pin.ts`), and a failed document keeps its
previous version.

Every indexing run holds its pod from start to end (`indexing/active-runs.ts`), and a cutover never
touches a held pod. Every change of the central model has its own identity, which a stop must name. The
recorded model of a pod that has an index moves to another vector space only in the transaction that puts its complete replacement index in
service, or drops an index whose stored text cannot be read (`indexing.pod.model-replaced`), so its
identity names the model its vectors were made with. A document whose text the new model rejects as
input is left out of the replacement and recorded as failed; a rejected key, a missing model, an
unreadable answer or a model that refuses most documents leaves the old index in service. A pod that
is processed again stays answerable while it is on the active model and the run that holds it, in this
process, vouches for a complete index of every document: a new version
of a document is published only together with all its vectors (`indexing/document-version.ts`). One
predicate (`capsule-answerability.ts`) serves Chat, hybrid grounding, the project search and
the pod summary.

## Related

- [ADR-0034](ADR-0034-hybrid-multi-source-grounding.md): establishes the hybrid merge layer and
  the `HybridGroundedAnswer` contract that this ADR refines.
- [ADR-0022](ADR-0022-connected-context-privacy.md): privacy contract for grounded answers and
  evidence retention; the uniform redaction pass in §4 upholds this contract in the hybrid case.
- Cormack, G. V., Clarke, C. L. A., & Buettcher, S. (2009). _Reciprocal rank fusion outperforms
  Condorcet and individual rank learning methods._ SIGIR 2009.
  <https://dl.acm.org/doi/10.1145/1571941.1572114>
- Luan, Y. et al. (2022). _Sparse, Dense, and Attentional Representations for Text Retrieval._
  TACL 10. (Contextualises hybrid retrieval tradeoffs in production IR systems.)

## Date

2026-06-08

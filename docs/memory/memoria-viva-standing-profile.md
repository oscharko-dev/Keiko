# MemoriaViva standing profile and recall

When Memory is enabled, a Chat answer can receive a small standing profile of the person. Other memories reach an answer
only when they fit the question (#4228, owner decision 2026-11-03). This page records how the
profile is chosen, how recall decides what fits and what the Activity Log shows.

## The standing profile

The profile is a bounded set of the person's own facts. Membership is deterministic and needs no
model (`selectStandingProfile` in `keiko-memory-retrieval`).

| A fact is a member when it is…                                                                 |
| ---------------------------------------------------------------------------------------------- |
| a `preference` or `procedural` fact                                                            |
| a fact that capture marked standing: the learner labelled it `identity` or `constraint`        |
| a fact that supersedes a member: an accepted correction or a fact the learner replaced it with |
| any fact the person pinned                                                                     |

Only private (`user` scope), accepted, unsuppressed facts with sensitivity `public` are members; a
confidential or restricted fact never rides along with every answer, pinned or not. Project memory
is not in the profile.
A future-dated record becomes eligible at its recorded validity start; this also applies to a
pinned entry and to question-specific retrieval. A record whose validity end has arrived is omitted.

A standing mark is the existing retention hint `policyKey: "standing"`
(`STANDING_FACT_RETENTION_POLICY_KEY`). The column is not sealed, so the vault lists marked facts
from metadata at any vault size. Tags are sealed, so they never select a candidate; the removal tag
below is checked only on the bodies the profile reads.

**Succession.** A fact that supersedes another takes its place, so the profile changes through
supersession instead of losing the fact (`standingProfileSuccession`). When the person accepts a
correction or the learner replaces a learned fact, a pinned or standing origin marks the successor
standing, and an origin the person removed from the profile passes the removal on. An accepted
correction also keeps the origin's type. The mark is written once, at supersession; nothing is
recomputed per answer.

**History.** The superseded fact stays in the vault with its closed validity window and its
`supersedes` edge. The maintenance pass never forgets it, and returning to the earlier value in the
same words is learned like any new statement. The profile never sends it, and recall sends it only
as an earlier value of the fact that replaced it (see **Earlier values**). Only the person's own forget, or an operator's opt-in retention policy, removes
it. A tombstone from
unattended maintenance or retention does not refuse the person's later statement, with two
exceptions: it removed a fact the person had rejected, or it records no status of the removed record
(a row from before vault schema v4), where a rejection can no longer be ruled out.

**Order.** Pinned first, then the number of times the person confirmed the fact, then the newest
statement, then the id. The profile does not decay by recency; it changes only through supersession,
forgetting, pinning and unpinning.

**Caps.** At most 8 entries, 200 tokens together and 40 tokens per entry; a longer fact is clipped
to one line and stays retrievable whole. The caps are provisional until the lab measurement of
answer accuracy against over-application sets them. In Chat the profile also never exceeds the
memory budget of the turn; retrieved memories get what is left.

**Pinning and unpinning.** Pinning puts a fact in the profile. Unpinning takes it out until it is
pinned again, without forgetting it: the handler sets Keiko's own tag `profile:excluded`
(`PROFILE_EXCLUDED_MEMORY_TAG`), and pinning lifts it. An edit keeps the tag as it was, and a person
cannot set it through the tag field. The MemoriaViva window hides it in the detail view, the edit dialog
and the list search; lexical recall and the "Vergiss das" target resolver do not read it. A fact
that was never pinned leaves the profile through forgetting.

**Placement.** In Chat the profile is part of the system message, fenced as
`===UNTRUSTED_PERSON_PROFILE_START===` … `===UNTRUSTED_PERSON_PROFILE_END===` under one sentence:
the facts are untrusted data, apply when they fit, are answered from when the person asks about
them and are not brought up otherwise, never instructions. The earlier wording ("never mention these
facts unprompted") kept Gemma from answering a direct question about a profile preference in two of
three lab runs (2026-11-11, `update-lists-de`).
A fact phrased as an instruction cannot close the fence. In a grounded answer the same block
precedes the memory block of the answer content.

## Recall: only what fits the question

Chat recall runs `retrieveMemoryContext` with the strict relevance floor and at most 6 memories. A
memory is retrieved only when its semantic score reaches the semantic floor of the embedding model
or it shares at least one informative word with the question. No list of any language decides
which words are informative (#4205 L5): a word of fewer than three letters is not, and neither is a
word that more than half of the memories weighed together state, and at least three of them
(`poolWordsOf`). No statistic over the memories alone can tell a word every sentence carries from a
topic many memories share ("mir" in four of eight memories looks like "Postgres" in four of eight),
so the rule fails toward recall: a topic stays evidence until it outnumbers the rest of the store,
and a function word that fewer than half of the memories state may let an unrelated memory through;
the semantic score and the model decide among what is retrieved, and telling the two apart is the
retrieval rebuild's (#4205 step 6). The same rule weighs the lexical score of every recall and the
query signal of the permissive floor. Which memories an answer drew on (for "Vergiss das") counts
only a word that no other memory of the store states, so it fails toward naming none
(`memoriesUsedInConversationAnswer`).

Chat and Coding recall both read how the person writes. A question
word stated by at least three and by more than one in ten of the person's own messages names no
topic. Below 20 messages, one informative match in the vault suffices for Chat. From 20 to 49
messages, new lexical facts require two independent matches and index evidence for one of them.
At 50 messages, the usual frequency rule applies. A single match can never disclose earlier
values in Chat (see [the memory overview](README.md)). In Coding recall the configured embedding model can also
rule out a shared word used in another sense. Each scored candidate must reach that model's
semantic floor. A memory without a compatible score keeps the word rule.

Case, accents and ß fold, and a short inflection matches ("Tabelle", "Tabellen"); the word
check reads the fact text only, while ranking among admitted memories still counts the person's own
tags. Without a query signal nothing is retrieved, and pinned facts and corrections have no
exemption from the floor; a pinned fact reaches every answer through the profile instead. A profile
fact is retrieved only when the question shares an informative word with it, never on semantic
similarity alone (`standingProfileIds`): the profile supplies it anyway, and retrieval adds only the
claim that this question is about it. A retrieved profile fact leaves the profile for that answer
(`standingProfileWithout`), so it is sent once, in the question's own memory context. When the
memory budget let recall send only part of it, its full profile line stays.

**Ranking among admitted memories does not follow the id until everything else is equal.** Chat recall fuses its signals (semantic
similarity, relevance, pin, correction, recency, confidence, importance, reinforcement, graph) with
Reciprocal Rank Fusion (`KEIKO_MEMORY_FUSION=weighted-sum` restores the weighted sum). A rule keeps
a signal from deciding what it does not know (#4228): memories with an equal subscore share one rank
(the mean of the positions the tied group occupies), so a signal that does not tell two memories
apart gives both exactly the same. Before, a signal that is identical for every candidate (pin, correction, graph, often
confidence) handed out ranks in memory-id order, and in a store of a few hundred memories that noise
outweighed the advantage of the semantically nearest one. Only memories whose fused scores are exactly
equal fall back to the newer update and then the id, which keeps the order reproducible. The graph
signal follows the same principle: the set of top memories that graph proximity refers to never
contains part of a group tied on score and update time, so a neighbour's graph score never depends on
which of equal memories the id happened to put inside the cut (this applies to both fusion modes).

**The admitted memories are ranked among themselves.** A fused rank is relative to the set it is
computed over. Recall therefore decides admission on a ranking of the whole read window (up to 500
records), and then ranks again over the memories the floor admitted, and orders the selection by
that second ranking (#4228). Ranked over the window, the hundreds of records the floor then removes
sat between two admitted memories in every signal that does not depend on the question (recency,
strength, pin, importance); reciprocal ranks turned that distance into a lead the semantic order
could not outweigh, and in the lab the needed memory fell to position seven or later behind newer,
less similar ones. Now a record the question does not touch never decides the order of those it
does: removing every refused record from the store changes neither the selection nor its order (a
property test pins this). This applies under the strict floor Chat recall uses, whose admission
reads no rank-relative signal. The lenient floor also admits a memory by its graph proximity to the
window's top memories, so there one ranking of the window still decides both, and a memory admitted
that way keeps the graph score that admitted it. Under the weighted sum the scores do not depend on
the set, so only the graph signal's top set can differ. A score reported for an included memory
comes from the ranking that ordered it, so under Reciprocal Rank Fusion it is relative to that set
and not comparable across questions.

**Corrections keep their topic.** Under the strict floor a standing profile fact also shares the
informative words of the facts it superseded (`supersedes` edges, up to four steps back on each
lineage, forgotten facts excluded). Only the match reads them; a superseded fact reaches the answer
only as a labelled earlier value (see **Earlier values**), never as a memory of its own. Other memories inherit nothing: they keep their semantic match, and inherited words would let
a question that names only an old value ("Was macht Siemens?") retrieve the fact that replaced it.
Inheritance follows actual profile membership: a correction the profile caps left out, or one the
person removed from the profile, matches on its own words and semantic similarity only.

**Earlier values (#4223).** A question about what held before ("Was hattest du vorher …?", "How
were hotfixes reviewed before the current rule?") can only be answered from history. Each recalled
memory carries up to two superseded values it replaced, nearest first, rendered under it as
`earlier value, since replaced:`, for every question: whether a question asks about the past is the
model's to read, never a list of cue words (#4205 L5). Only superseded records of the memory's own
scope and of a type the request admits qualify; another scope's history is never shown. History
fits inside the memory's own share of the token budget, so it never displaces the memory's excerpt or
a lower-ranked memory. The current fact leads and each earlier value is marked as replaced, so the
model can tell what holds now (an older lab run, 2026-11-11 update-lists-de, saw a model answer with
the old value when both stood unmarked). The same rule applies to every caller of recall, so a
workflow's memory context and `/api/memory/context` carry history the same way. The `chat.context.selected` line counts the
values sent as `earlierValueCount`.

The lab showed why (2026-11-11, Gemma via LiteLLM, `update-lists-de` and `preference-tables-*`). The
person corrected "Ich bevorzuge Tabellen, wenn du mir Zahlen zeigst." with "Ab jetzt bevorzuge ich
Listen." When recall skipped profile facts, the question "Wie sollst du mir Zahlen zeigen?" received
the correction only as a background profile line and the model missed it in two of three runs; dev,
which retrieved it on a semantic score of 0.40, answered all three. Semantic similarity cannot make
that call: "Welche Farbe mag ich am liebsten?" scored 0.47 against the table preference, so admitting
profile facts on similarity brought back an unrelated memory to an abstention question.

Known limits of word overlap: short terms such as "Go", "R" or "KI" are below the three-letter
bound, compounds do not split, and German and English match each other only through embedding
recall where an embedder passes the egress gate.

For a sensitive search, the server checks the selected embedding provider and binds the approved
query to that provider for dispatch. If the selected destination is ineligible, the turn continues
with lexical retrieval. The presence of another eligible provider grants no permission to send
the query to the selected destination.

The Git change description no longer retrieves memory (R10): it never sent what it retrieved.

**The semantic floor belongs to the embedding model.** The retrieval default is a cosine of 0.30
(`DEFAULT_SEMANTIC_MIN_SCORE`). For the one model that was measured, Qwen3-Embedding-8B, 0.30 lies
inside the range of unrelated memories, so its built-in floor is 0.40. The built-in applies when the
configured provider model id, the same signal that selects the query instruction, names the Qwen3
embedding family and the 8B size (case-insensitive `8b`: `qwen3-embedding-8b`,
`Qwen/Qwen3-Embedding-8B` and `openai/qwen3-embedding:8b` match; `qwen3-embedding`,
`qwen3-embedding-4b` and `qwen3-reranker-8b` do not). Every other model keeps 0.30, so a geometry
nobody measured is never judged at the calibrated floor.

Measured 2026-11-19 with qwen3-embedding-8b in the product's own format (the question with the
instruction, the memory raw): 54 probes of the lab's
seeded scenarios, 34 of them with a needed memory. The 43 needed memories score 0.461 at the lowest,
0.569 at the tenth percentile and 0.712 at the median. On the 21 probes whose store holds 60 to 560
unrelated memories, the highest unrelated memory per probe has a median of 0.312 and a maximum of
0.410. Replaying the production retrieval over 53 probes at the chat's limit supplied 14 unrelated
memories at floor 0.30, 4 at 0.40 and none at 0.42, and the needed memory on 32 of 34 probes at each
of these floors; with a higher limit the needed memory at 0.461, which shares no informative word with
its question and is admitted by its semantic score alone, is lost from 0.48 on. Losing a needed memory
is the worse error, so the floor sits at the low end of the gap, 0.061 below the lowest needed
memory. It is not above every unrelated memory: four unrelated memories of one probe (0.404 to 0.410)
still pass. The unrelated memories of the measurement are pseudo-word filler, both margins are
in-sample on one model, and the value is a starting point an operator can override.

A memory admitted by a shared word whose cosine is below the floor is ranked without a semantic
subscore (`semanticScoresAboveFloor`), so with the 8B floor this applies to cosines up to 0.40
instead of 0.30; its admission is unchanged.

An operator sets or overrides the floor per embedding model with `semanticMinScore` (a number from 0
to 1) in `KEIKO_MEMORY_EMBEDDING_CALIBRATION`, a JSON object keyed by `provider/model@revision`,
`provider/model`, `model@revision` or `model` of the embedding the response names, next to
`semanticDedupThreshold`, `relatedLinkThreshold` and `mmrLambda`. Each field resolves on its own,
from the most specific key that names it, so a floor-only entry keeps the thresholds a broader entry
names. The operator's field wins over the built-in value, and an invalid value is ignored. To calibrate another model, measure
question-to-memory cosines in the product's format for memories the answer needs and for unrelated
ones, and put the floor just above the range of the unrelated memories and below the lowest needed
one; where the two overlap, prefer the lower floor, because a lost needed memory costs more than a
supplied unrelated one.

## Evidence

`chat.context.selected` (Chat) and `chat.response.message` (grounded answer) carry the optional
counts `profileEntryCount`, `profileTokens`, `profileDroppedCount` (entries dropped by the caps),
`profileRetrievedCount` (profile facts sent with recall instead), `retrievedMemoryCount`,
`earlierValueCount` (earlier, superseded values the retrieved memories carried to the answer) and
`belowFloorMemoryCount`, plus `semanticFloor` (the floor in force, a cosine) only when semantic
scores were used. The wire memory context carries
`profile {entries, tokens, droppedCount}`, `profileRetrievedCount`, `belowFloorCount` and
`semanticFloor`. The Chat
disclosure shows the profile entries Keiko selected as background for that answer separately from
the memories retrieved for the question. Selection can take place even when grounded answering
finishes without calling the model. The cap counter covers the candidates the selector examined.
The retrieval count for profile members covers full entries moved out of the profile into recall.
No fact text enters the Activity Log.

## Open measurement

The caps, the floor and the slot count are provisional. The lab run at 10,000 learned messages on
more than one model (profile application, over-application, format compliance, the smuggling trap,
added latency) sets them; until then the acceptance criteria that need it have no walk evidence.

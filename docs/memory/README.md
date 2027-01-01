# How MemoriaViva works today

MemoriaViva is Keiko's memory. The plan has two kinds of memory: private memory about the person
and project memory about a project. Today there is one local, encrypted vault. Each record in it
has a scope: `user`, `workspace`, `project`, `workflow` or `global`. In Chat, a fact the person
states about themself goes to the `user` scope. A fact they state about their team or project goes
to the `project` scope.

Memory is off for a new chat window until the person switches it on. The switch is the brain button
in `ChatWindow` (`packages/keiko-ui/src/app/components/desktop/hooks/memorySettings.ts`, default
`enabled: false`). Its state is saved per chat window in the desktop layout (`memoryEnabled` in the
workspace snapshot, `hooks/workspace-persistence.ts`), so it comes back after a reload. It is not
saved in the chat record and not in the vault.

This page follows one fact from the person's message to the next answer. It points to the code and
to the pages that hold the detail.

## Who owns what

| Package or module                                      | Owns                                                                     |
| ------------------------------------------------------ | ------------------------------------------------------------------------ |
| `keiko-contracts` (`memory-contracts.ts`)              | Scopes, types, statuses, allowed status transitions, wire types          |
| `keiko-memory-capture`                                 | Reading a message: explicit statements, learner output checks            |
| `keiko-memory-vault`                                   | The SQLite vault: sealing, records, edges, embeddings, tombstones        |
| `keiko-memory-governance`                              | Pure planners: maintenance, forget, correction, conflict, retention      |
| `keiko-memory-consolidation`                           | Pure engine that finds duplicates and conflicts and returns review items |
| `keiko-memory-retrieval`                               | Standing profile, ranking, relevance floor, context assembly             |
| `keiko-server` (`src/memory-*.ts`, `chat-handlers.ts`) | Composition: learning passes, acceptance rules, routes, logging          |

The domain packages are pure or take injected ports. Model calls and Activity Log lines come from
the server.

New memory logic goes into these packages or into the server's `memory-*.ts` modules, not into the
chat path (`chat-handlers.ts`, `grounded-qa.ts`), which only calls them
([owner decision of 2026-12-05](../owner-decisions.md#memory-logic-stays-out-of-the-chat-path-2026-12-05)).

## The path of a fact

### 1. The person writes a message

If memory is on for the chat, the server reads every message for explicit statements
(`captureMemoryActions` in `chat-handlers.ts`, `extractCandidatesFromUserText` in
`keiko-memory-capture/src/capture.ts`). It tries four extractors in this order: forget, update,
correction and remember. A name or any other fact told in passing is the learning model's to
understand (#4205 L3).

A clear private "Merke dir" / "remember" can take effect in every mode while memory is enabled
(`intent-explicit.ts`, `memory-explicit-statements.ts`). In Chat, "remember" defaults to the `user`
scope. An instruction that names a project or workspace uses the named scope and its mode rule
when that scope exists. Chat supplies the private default
(`rememberScopeKind: "user"` in `chat-handlers.ts` and `memory-learning-forget.ts`). Without it the
capture library picks the most specific scope of the context, project first
(`scope-inference.ts`). "Vergiss das" / "forget" goes through the governed forget path in
`memory-handlers.ts` and remains available while memory is disabled.

A "remember" while memory is off stores nothing, and the answer is told so
(`CONVERSATION_REMEMBER_MEMORY_OFF_NOTICE` in `conversation-prompt.ts`).

### 2. Everything else is learned later

After the answer, the turn is marked for learning (`markTurnForLearning`). Nothing else is read at
message time. A later learning pass reads the marked turns of each chat
(`memory-learning.ts`). A pass starts after a pause with no Chat work (default 15 seconds), when
the person opens another chat, at server start, and as a retry or continuation. It handles at most
8 chats and 16 turns per chat. Foreground Chat work cancels it. A turn written with memory off is
never learned. See [memoria-viva-learning-passes.md](memoria-viva-learning-passes.md).

### 3. The model proposes, deterministic checks decide

For each marked turn the learner model receives the person's message and the assistant's answer as
context. Two more inputs go with them: the person's immediately preceding message, when that
message was written with memory on (context for every turn, never a source); and the bodies of up to 8 stored facts most similar to the
message, taken from `accepted` records with sensitivity `public`
(`gatherKnownFacts`, `MAX_KNOWN_FACTS_SHOWN`). The learner can be a different configured model than
the chat's.

The learner returns every durable fact the message states, with no fixed number, each with its
verbatim evidence, a subject (`self` or `team`), a type and a relation to the facts already known (`memory-salience.ts`,
`keiko-memory-capture/src/salience.ts`). Code then checks the person's own words:

- `fact-admission.ts` checks structure only (#4205 L2): the evidence is the person's verbatim
  words within one sentence and of bounded length, and holds no personal identifier of the secret
  floor. What is stored is the model's statement of the fact; the person's whole clause around the
  quote, found by marks alone, is kept as its evidence, and retrieval finds the fact by both
  (`memoryWordsText`). Whether words are a question, a quotation, a hypothesis or about someone
  else is the model's judgement; a choice becomes a decision only under the model's `self` or `team` label. Drops carry a closed
  reason (`FACT_DROP_REASONS`). Where a sentence ends is read from marks, digits and letter case
  alone (`sentences.ts`); a stop after a number of one or two digits ends a sentence, and only a
  quote the model took across it reads it as a day ("bis zum 14. März"). A date stays in the
  model's statement and never sets a learned fact's validity; when a fact holds until is the
  model's to state (#4205 step 2).
- `fact-relation.ts` decides whether a fact is `new`, confirms a stored fact, or supersedes one.
  The model's checked label decides: the same words in the same order confirm, `update` and
  `contradiction` replace the named fact and keep it as history, and `same` over other words is
  stored beside it so no value is lost. No word of any language is compared. Only a learned fact
  in the `user` scope gives way to a newer learned fact. A fact the person stated outright, and
  every fact in another scope (a learned `project` fact too), is fixed: a learned fact that would
  replace it is stored as a `new` fact beside it (`memory-salience.ts`, `fixed`).

The model decides what is worth remembering and whether a fact contradicts another one.
The [word-rule guard](../../scripts/__tests__/memoriaviva-word-list-guard.test.mjs) checks
matcher data for language rules. The only permanent exception is the secret floor
(`secret-patterns.ts`). Three exceptions expire in #4205 step 7. They cover explicit statements
(`intent-explicit.ts`), Forget targets (`memory-target-resolver.ts`) and the rule-override check
(`rule-override-request.ts` in the security package, ADR-0044).

### 4. Content gates and acceptance

Refused in every mode (`memory-capture-policy.ts`, `capture-safety.ts`):

- text that matches a credential pattern, or a customer identifier an operator configured;
- text that matches a denied category an operator configured (`memoryDeniedCategoryMatchers`);
  Keiko ships none since 2026-12-17 (#4205 decision 34);
- any fact with sensitivity `confidential` (`isPersistableMemoryCandidate`), which means an
  identifier of the secret floor in the sentence: a German IBAN, a labelled German tax id or a
  German telephone number (`looksLikeEuDePii` in `secret-patterns.ts`, used by
  `classifySensitivity`). An IBAN of another country or a labelled customer number is recognised
  only on the learned path (`looksLikePersonalIdentifier`). Marker words such as "vertraulich",
  email addresses and other telephone shapes no longer refuse a fact (#4205 decisions 33 and 34).
  An email address or a telephone number still keeps memory text off an embedding provider
  outside the tenant (see **Embedding** below).

These gates are patterns, not an understanding of the content, and the two paths differ. The learned
path also drops personal identifiers (`fact-admission.ts`); statements about other people are
learned since #4205 L2. The explicit "remember"
path has only the patterns above: a statement about a person, a customer number that no operator
configured and a health statement are stored.

A fresh private fact that passes the content and validity checks can be accepted in every mode
(`admitFreshMemoryCapture`). A fact in a non-private scope needs Supervised workspace or Full access.
An operator who explicitly sets the Memory ceiling to Ask for approval withholds routine capture.
A person's explicit private request can still be accepted. A refusal is counted without its body
and leaves no record. New capture retains the original confidence. Replacing an earlier learned
fact still requires the governance strength floor (`applyLearnedSupersession`). A competing update
below the floor remains visible for inspection. Ordinary recall includes the earlier value. A person
can explicitly pin the newer record.

The effective mode is the mode the person chose, limited by the Memory ceiling. In the standard composition the ceiling is the configured one (the `codingRuntimeDeploymentCeiling`
option and `KEIKO_CODING_DEPLOYMENT_CEILING`; the narrower wins, an invalid value means Ask for
approval) and Ask for approval when nothing is configured (`deps.ts`, `memoryDeploymentCeilingFields`). The person's mode is set in Settings → Security and defaults to Ask for approval. [ADR-0146](../adr/ADR-0146-mode-aware-memory-capture.md)
describes the rule.

The person's earlier "forget" can also refuse a fact (`memory-suppression.ts`). In the same words a
forgotten fact is not learned again while its tombstone exists in that scope. In other words it is
refused only when three things hold: the tombstone carries an embedding (it keeps the embedding the
record already had when it was forgotten; whether a model is configured at that moment plays no
part), the new fact can be embedded with a comparable model, and the similarity reaches the
configured threshold. The tombstone of a record that had no embedding has no vector and matches no
paraphrase, also when a model is configured later. An operator's retention
policy can purge tombstones; after that the fact can be learned again. A proposal the person
rejected is not learned again either.

### 5. The vault

The vault is one SQLite file, `keiko-memory.db`. Its folder is the first of these that is set: an
explicit directory option (`--memory-dir` of the `keiko memory` commands, the `memoryDir` option of
the vault factory), `KEIKO_MEMORY_DIR`, the `memory` folder of `KEIKO_STATE_DIR`, and otherwise
`~/.keiko/memory` (`paths.ts`). It seals the columns that hold remembered text: body, payload, tags,
capture rationale, stale reason and evidence span, and every embedding vector
(`serialize.ts`, `embeddings.ts`). The key comes from `KEIKO_MEMORY_KEY`, the macOS Keychain or a
key file (`cipher.ts`). See [ADR-0035](../adr/ADR-0035-memory-vault-encryption-at-rest.md).

Every record has a status. The allowed moves are in `MEMORY_STATUS_TRANSITIONS`.

| Status       | Meaning                                                  | Recalled?                |
| ------------ | -------------------------------------------------------- | ------------------------ |
| `proposed`   | Historical proposal kept until the person deletes it     | No                       |
| `accepted`   | In force                                                 | Yes                      |
| `rejected`   | The person declined a proposal; kept as a refusal record | No                       |
| `superseded` | Replaced by a newer fact; kept as history                | Only as an earlier value |
| `archived`   | Faded or archived; can return to `accepted`              | No                       |
| `conflicted` | Flagged against another record; waits for review         | No                       |
| `expired`    | Historical record past its validity period               | No                       |
| `forgotten`  | Terminal                                                 | No                       |

A newer fact that replaces an older one inserts the new record, marks the old one `superseded`,
closes its validity window and adds a `supersedes` edge, all in one transaction
(`memory-learned-facts.ts`). Unattended learning can replace a learned `user`-scope fact (step 3).
The window's **Correct** action also writes a successor and keeps the selected record as history. A corrected value was never true, so it is never given to a model as an earlier value of the fact (`CORRECTED_MEMORY_REASON`); a value it replaced in turn still is.
Deleting the successor writes tombstones for its earlier wordings as well.

Forgetting deletes the record from the vault. What remains there is a tombstone: a keyed hash of
the body, for a learned fact also of the person's words it rested on, and, when the record had one,
the record's existing embedding, sealed (`tombstones.ts`, `forgetter-surfaces.ts`). The person's
same words are therefore not learned again however the model states them (`memory-suppression.ts`);
a rejected learned fact is matched the same way. When one clause of the person carried several facts, refusing one also keeps the others from being learned again from that same clause. A tombstone left by unattended maintenance or retention
does not refuse the person's own later statement.

Forgetting acts on the vault. The chat history is a separate store: the person's own message and the
answer's text stay there until the chat is deleted. A stored answer from a Knowledge Pod or a
connected folder keeps no copy of the memories that were sent for it; store versions before schema
91 kept one, and the upgrade removes it (see
[conversation-center-privacy.md](../conversation-center-privacy.md)).

When an embedding model is configured, each new fact is embedded and compared with the facts in
its scope. A near-duplicate confirms the stored fact instead of adding a second one
(`insertSalienceMemoryWithNoveltyGate`). The threshold is a cosine of 0.95 by default;
`KEIKO_MEMORY_EMBEDDING_CALIBRATION` can set another one per model. The gate runs for learned facts
and for the person's own "remember". Without an embedding model, this step and semantic recall are
skipped.

### 6. Maintenance

A maintenance pass runs from the chat path at most once every 6 hours per server process, before
the memory for an answer is chosen (`maybeRunChatAutoMaintenance`). It can also run via
`POST /api/memory/maintenance` or `keiko memory maintain`.

1. Consolidation examines accepted and conflicted records for near-duplicates and relationships.
2. The maintenance plan archives faded facts and forgets records with expired validity according
   to their status. Pins protect facts from expiration and archival. Superseded records stay
   available as earlier values.
3. Operator retention can remove older records and trim an overfull scope.

Held proposals are excluded from consolidation, maintenance and retention. They remain stored
in their original scopes until a person deletes them.

### 7. Recall for an answer

`buildMemoryResult` in `chat-handlers.ts` builds the memory for one answer:

- **Standing profile.** A small set of the person's own `user`-scope facts, chosen without a model
  (`selectStandingProfile`): at most 8 entries and 200 tokens. A chat with a smaller budget can
  receive fewer entries.
- **Recall.** `retrieveMemoryContext` (`keiko-memory-retrieval/src/retrieve.ts`) reads up to 500
  records from each of the workspace, project, user and global scopes, keeps `accepted` records
  that are valid and above the stale-confidence threshold, and applies the strict relevance floor:
  a memory is kept only if its semantic score reaches the floor of the embedding model or it shares
  an informative word with the question: three letters or more, and not stated by more than half of
  the memories weighed together (`poolWordsOf`; no stopword list of any language, see
  [the standing profile](memoria-viva-standing-profile.md) for what that gives up). Without a query
  signal nothing is recalled.
- **Word evidence.** Both Chat and Coding recall read how
  the person writes: a question word stated by at least 3 and more than one in ten of the person's
  own Chat messages names no topic. The counts come from the local Chat word index
  (`messageWordCounts`), which also holds the text of the documents attached to those messages;
  they are read once per recall and only while Memory is on, and only counts leave the database.
  A word is counted as the person wrote it (case folded, accents kept).
  Below 20 user messages, Chat uses the vault's topic filter and a single informative match,
  as in 1.15.0. From 20 through 49, a new fact needs two independent matches in one statement.
  The local index must confirm one of them in at least two messages and at most one in ten.
  A line already selected for the standing profile can move to recall on one match when it
  has no history. At 50 messages the usual frequency filter admits a single informative match.
  Chat requires two independent matches at every history size before including earlier values.
  Coding requires semantic evidence below 50 messages.
  Missing or invalid counts supply no lexical evidence for Chat. Coding recall's Activity Log line names which
  case applied (`wordEvidence`: `read`, `too-small` or `unavailable`).
- **Ranking.** The signals (semantic similarity, relevance, pin, correction, recency, confidence,
  importance, reinforcement, graph) are fused by reciprocal rank fusion, then the admitted
  memories are ranked again among themselves (`ranking.ts`). `memory-retrieval-signals.ts` builds
  the semantic scores and the reinforcement strength.
- **Limit and budget.** At most 6 recalled memories in Chat (`CHAT_MAX_RETRIEVED_MEMORIES`). The
  profile and the recalled memories share the chat's token budget (the UI default is 1,200 tokens;
  without a budget the server uses 1,500). Tokens are estimated as words times 1.3.
- **Earlier values.** Each recalled memory carries up to two values it replaced, labelled
  `earlier value, since replaced:`, for every question; no cue-word list decides it (#4205 L5).
- **Embedding.** `memory-embedding.ts` embeds facts and queries with the configured embedding
  provider. Every memory embedding, a stored fact, an edited fact, a forget statement, a CLI
  backfill or a query, passes one egress rule right before it is sent (the CLI backfill applies the
  built-in secret and format checks; a deployment's configured denied categories and customer
  identifiers are server composition options it does not load)
  (`memory-embedding-egress.ts`): a secret or a deployment-denied category never leaves; text with
  an email address or a telephone number goes only to a provider inside the tenant (loopback, a
  private address, a `.local` or `.internal` host); everything else goes to the configured
  provider. A refused text is logged as `embedding.memory.unavailable` with reason
  `egress-refused-secret` or `egress-refused-outside-tenant`; recall then uses words only for it.

Placement in the prompt: the profile goes into the system message inside a fence marked
`UNTRUSTED_PERSON_PROFILE`. The recalled memories go into the user message after the question,
inside `UNTRUSTED_MEMORY_CONTEXT` (`conversation-prompt.ts`). Both are data, never instructions.
See [memoria-viva-standing-profile.md](memoria-viva-standing-profile.md) for the profile, the
floor, ranking and earlier values in detail.

### 8. What is recorded

The records are body-free: counts, statuses, hashes and closed values, never a fact's text.

- **The Journal** in the MemoriaViva window lists recent capture decisions. It is read from the
  memory audit ledger in the evidence store (`memory-capture-projection.ts`), which is body-free.
  For a memory that was kept, the server adds a redacted excerpt of the live record for display.
- **The memory audit ledger** keeps one UTC day as a run of hash-chained segments of at most 512
  events (`memory-audit-YYYY-MM-DD`, then `memory-audit-YYYY-MM-DD.s000001`, …;
  `memory-audit-ledger.ts`). An append rewrites only the day's newest segment under its lock, so
  the work per recall stays bounded however long the day gets; a full segment is never written
  again. A reader verifies the chain across a day's segments and refuses a day it cannot trust.
- **The Activity Log** carries these operations
  (`docs/observability/op-catalog.generated.json`): `memory.explicit.remember`,
  `memory.explicit.forget`, `memory.learn.pass.started`, `memory.learn.pass.settled`,
  `memory.learn.extraction`, `memory.learn.dropped`, `memory.learn.relation`,
  `memory.capture.decision`, `memory.capture.novelty-gate`, `memory.edit.settled`,
  `memory.maintenance.candidates.selected`, `memory.vault.records.selected`, the
  `memory.embedding.*` family, `memory-vault.*` for the vault and
  `coding-runtime.project-memory.context` for Coding runs. `chat.context.selected` and
  `chat.response.message` carry the profile and recall counts (`profileEntryCount`,
  `retrievedMemoryCount`, `earlierValueCount`, `semanticFloor`, …).

## What each work surface does with memory

| Surface               | Reads memory                                                                                                                                                                      | Learns from it                                       |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Chat                  | Yes, when on for the chat: profile and recall as above                                                                                                                            | Yes: explicit statements at once, the rest in passes |
| Grounded answers      | Yes: the same `buildMemoryResult`; profile and recalled memories sit after the question (`grounded-qa.ts`)                                                                        | Yes: the same capture and learning marks             |
| Voice                 | Through the Chat pipeline on the final transcript; the realtime session receives no memory (`voice-realtime.ts`, [ADR-0154](../adr/ADR-0154-canonical-twin-voice-pipeline.md) D5) | As a typed turn                                      |
| Coding Workbench      | Yes: `project` and `workspace` scopes of the repository root, 2,000 tokens, while **Allow memory** is on; no per-run control (`codingRuntimeProjectMemory.ts`)                    | No                                                   |
| Editor coding context | Yes: `project` scope of the root, at most 8 entries, one source among others (`codingContextProviders.ts`)                                                                        | No                                                   |
| Workflows             | Bug investigation reads the `project` scope of the workspace root, 2,048 tokens (`bug-investigation/memory.ts`); no other workflow reads memory                                   | No                                                   |

Coding Workbench, the Editor and workflows do not use the standing profile or Chat's strict
relevance floor (the shared-word rule). The Editor provider still builds the same retrieval signals,
including the minimum semantic score of the embedding model.

## What the person sees and can do

- The per-chat switch and the memory budget, in the chat window.
- A disclosure on the chat that lists the profile entries and recalled memories supplied to the
  model for the latest answer. It shows what was sent, not what the model applied.
- The MemoriaViva window shows the standing profile, searchable private memories, a collapsed
  group of earlier private entries, the Journal, and a “Not used” group of held proposals.
- Active private entries can be corrected, pinned, unpinned and deleted. Every proposal keeps
  its original scope and offers Delete. “Delete everything” confirms once and clears private
  memories and held proposals across the window.
- New learning records a closed source surface on the pending Chat mark and the resulting vault
  provenance. The window shows that surface in plain words, a capture date, and the source Chat
  title when available within the granted memory scope. The person can open their evidence. Older
  records with missing provenance show that the source was unrecorded.

## Configuration

Set `KEIKO_MEMORY=off` in the server's environment and restart Keiko to stop memory recall and
learning deployment-wide. Keiko accepts `on` and `off` with optional surrounding whitespace and
case differences. An empty or invalid value disables memory and logs a warning without the input
value; it is no decision to switch memory off, so learning that waits keeps waiting until the value
is corrected, and only `off` suppresses it. What you write while the value is invalid is not
learned. The Activity Log operation `memory.switch.operator.resolved` records the effective startup
setting. Since 1.5.19 an unset variable follows whether the release offers MemoriaViva at all
(`isMemoriaVivaOffered()` in `keiko-contracts`, owner decision 2026-12-18, #4846): while MemoriaViva
is hidden, an unset variable switches memory off on every path, even for a person who allowed it
before, and stored memory stays untouched. Set to `on`, which is how labs and fixtures offer memory,
the person's **Allow memory** switch and the Chat's own setting still apply. **Allow memory** is off until it is switched on, and since 1.5.18 the
interface offers no way to switch it on: while memory is off, the rail button, the Chat controls and
the MemoriaViva command are not shown. Since 1.5.19 they are not shown where memory is on either
(owner decision 2026-12-18, #4846), so the interface has no window or control that lists, edits or
deletes stored memory until MemoriaViva is offered again; a clear "Vergiss das" / "forget" in Chat
still removes it.
`PUT /api/memory/enablement` with an authorized app session still sets either state. So a new or
updated installation without a stored decision runs Chat, Coding Workbench and every other surface
without memory (owner decision 2026-12-17). Learning that still waits when such an installation
starts is suppressed, as after switching off. New Chats also start with memory off.

The personal switch takes effect immediately and survives a restart. Disabling it stops private
and project memory recall and learning. Stored memory is kept, but the interface no longer leads to
it while memory is off. Queued learning is suppressed when switching off and
the system can still replay a pending forget. Turning memory off keeps existing vault records and
tombstones. The operator can inspect the resolved state and its deciding switch through
`GET /api/memory/enablement` using an authorized app session.

Coding Workbench checks the switch again before sending its initial prompt to the native runtime.
If the person switches memory off while the run is preparing, the prompt keeps its repository
instructions and drops the prepared project memory. OpenCode also checks the switch before resending
a prompt after a lost reply. It keeps the original message ID, so a producer that already accepted
the first prompt returns its receipt. The Activity Log records memory admission and withdrawal.

| Variable                                            | Effect                                                                                                               | Default                                            |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `KEIKO_MEMORY_DIR`                                  | Vault directory (absolute path)                                                                                      | `<KEIKO_STATE_DIR>/memory`, else `~/.keiko/memory` |
| `KEIKO_MEMORY_KEY`                                  | Vault key, base64 of 32 bytes; wins over Keychain and key file                                                       | unset                                              |
| `KEIKO_MEMORY`                                      | Deployment-wide recall and learning ceiling. `off` and invalid values disable both.                                  | unset (off while MemoriaViva is hidden)            |
| `KEIKO_MEMORY_LEARNING_IDLE_MS`                     | Pause before a learning pass, 0 to 3,600,000; invalid is ignored                                                     | 15000                                              |
| `KEIKO_MEMORY_SALIENCE_MODEL_ID`                    | Model that extracts facts                                                                                            | the chat's selected model                          |
| `KEIKO_MEMORY_FUSION`                               | `weighted-sum` replaces reciprocal rank fusion                                                                       | reciprocal rank fusion                             |
| `KEIKO_MEMORY_EMBEDDING_CALIBRATION`                | JSON object of per-model floors and thresholds                                                                       | built-in values                                    |
| `KEIKO_MEMORY_AUTO_MAINTAIN`                        | `0` turns off the maintenance pass in the chat path                                                                  | on                                                 |
| `KEIKO_MEMORY_SEMANTICIZATION`                      | `1` gives each type its own decay half-life ([ADR-0117](../adr/ADR-0117-type-aware-memory-decay-semanticization.md)) | off                                                |
| `KEIKO_MEMORY_AUTO_LINK`                            | `1` links related memories when a fact is stored                                                                     | off                                                |
| `KEIKO_MEMORY_RETENTION_MAX_AGE_DAYS`               | Forget eligible records not updated for this many days                                                               | unset                                              |
| `KEIKO_MEMORY_RETENTION_MAX_RECORDS_PER_SCOPE`      | Keep at most this many eligible records per scope                                                                    | unset                                              |
| `KEIKO_MEMORY_RETENTION_PURGE_FORGOTTEN_AFTER_DAYS` | Delete tombstones older than this many days                                                                          | unset                                              |
| `KEIKO_CODING_DEPLOYMENT_CEILING`                   | Sets the Memory ceiling as well as the Coding ceiling                                                                | unset: memory ceiling Ask for approval             |

Pinned memories and held proposals are outside the age rule and the per-scope limit. A person
removes held proposals explicitly from MemoriaViva. Keiko ignores the legacy
`KEIKO_MEMORY_RETENTION_EXPIRE_PROPOSALS_AFTER_DAYS` and `KEIKO_MEMORY_CONFLICT_ADVISORY` settings.
A malformed active retention variable disables only the retention step of the pass in the chat path.
`POST /api/memory/maintenance` answers 500 `MEMORY_RETENTION_CONFIG_INVALID` and runs no pass.

## Where to read more

- [memoria-viva-learning-passes.md](memoria-viva-learning-passes.md): triggers, bounds and outcomes
  of a learning pass.
- [memoria-viva-standing-profile.md](memoria-viva-standing-profile.md): the profile, recall, the
  relevance floor and earlier values.
- [ADR-0146](../adr/ADR-0146-mode-aware-memory-capture.md): mode-aware capture.
- [ADR-0035](../adr/ADR-0035-memory-vault-encryption-at-rest.md): vault encryption.
- [ADR-0117](../adr/ADR-0117-type-aware-memory-decay-semanticization.md): type-aware decay.
- [conversation-center-privacy.md](../conversation-center-privacy.md): what chat data is kept.
- How memory is measured, and what was measured: the MemoriaViva lab and its measurements live
  in the private `oscharko-dev/keiko-lab` repository (`labs/memory`), which tests against a pinned
  Keiko commit.
- [troubleshooting/memoriaviva-m1-capture.md](../troubleshooting/memoriaviva-m1-capture.md): capture
  problems.
- The plan: GitHub epic #4205.

## Not built yet

These are in the plan (epic #4205) but do not exist in the code, so do not look for them:

- project memory as files in the project;
- a marker on every stored answer that drew on memory (the disclosure covers the latest answer);
- export and import of memory;
- episodes;
- a separate consolidation pass that runs in idle time.

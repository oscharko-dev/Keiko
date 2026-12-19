# ADR-0146: Mode-aware memory capture

## Status

Accepted (Issue #2546, Epic #2537, Memory M1.1, 2026-07-19). Amended by Issue #2549
(Memory M1.4, 2026-07-19) to add the user-selected requested-mode surface described in D1.
Amended by Issue #2864 (2026-07-31) to record that standing and opportunistic maintenance apply
the same D2 autonomy gate before unattended promotion. Amended by Issue #2885 (2026-08-02) to make
the mapping apply uniformly to salience, explicit chat intent, voice recap, and
capture-from-conversation. Amended by Issue #4211 (2026-11-05) to add D4b: a person's clear statement
in a chat acts at once in every mode. Amended by Issue #4212 (2026-11-05) to add D4c: deterministic
checks decide what is learned from conversation and when it replaces an older fact.
Amended 2026-11-07 (#4206, owner decision): a routine private fact is used without approval, so D2
no longer lets the selected mode decide whether it waits for review, D3 refuses `confidential`
content instead of parking it, and D4 and D4c follow. The selected mode still bounds standing
maintenance (D4a).
Amended 2026-12-17 (#4205, owner decisions 33 and 34, deletion step L1): memory keeps no content
filter beyond the secret floor. `confidential` now means only an identifier of the secret floor
(`looksLikeEuDePii` in `secret-patterns.ts`: a German IBAN, tax id or telephone number); the
marker words, email addresses and other telephone shapes, the built-in health and third-party
denied categories, the extraction prompt's list of statements to
leave out and the cap of three candidates per message are removed (D3, D4c). A deployment's own
configured denied categories and customer identifiers still apply. Because capture now stores an
email address or a telephone number, the stored sensitivity label no longer keeps such text off an
external embedding provider. One egress rule (`memory-embedding-egress.ts`) therefore runs right
before every memory embedding request, for stored, edited and forgotten text, the CLI backfill and
queries alike: a secret or a deployment-denied category never leaves; an email address or a
telephone shape (`egress-sensitivity.ts`) goes only to a provider inside the tenant. The CLI
backfill has no server composition, so it applies the built-in secret and format checks without a
deployment's configured denied categories or customer identifiers. Text is no
longer held back for a health or third-party keyword or a marker word, because those were word
lists (decisions 33 and 39).

## Amends

This decision extends [ADR-0129](ADR-0129-product-wide-authority-and-autonomy-model.md) D1/D6 to
the MemoriaViva memory-capture surface. It does not change any mode value, matrix cell, Authority
Envelope field, or hard denial that ADR-0124, ADR-0129, or ADR-0138 define; it maps one more
surface onto the existing vocabulary, as D6 requires.

## Context

This section describes the product at the time of #2546 (July 2026). Two things it states changed
later and are recorded where they changed: memory is off until the person switches it on for a chat (`enabled: false` in the Chat memory
settings; switching it on by default is planned as step 2 of #4205 and is not built), and
natural conversation is learned in passes after the turn, not at message time (D4d).

MemoriaViva turn capture (`captureSalientFromTurn` in
`packages/keiko-server/src/memory-salience.ts`) was live and default-on: every desktop and
voice chat turn was scanned for salient candidates and, subject to a single boolean gate
(`request.memory.enabled` and a provisioned vault), persisted through
`persistSalienceActions` → `persistCandidate`. At the time of #2546 (historical; D2 and D3 below were amended by #4206) the persisted `status` a candidate received
was a fixed function of content alone — secret bodies are dropped, `restricted` sensitivity is
rejected, `confidential` sensitivity was capped at `proposed`, and every other public/routine
candidate was inserted as `proposed` — with no notion of the user's currently selected autonomy
posture.

ADR-0129 D1 declares that every autonomy-capable surface in Keiko, current and future, is governed
by the three product-wide modes (`governed-assist`, `supervised-coding`, `autonomous-delivery`)
and D6 requires new autonomy-surface decision records to cite it and document their mapping onto
the shared vocabulary. Memory capture predates that rule and never made this mapping: today a user
in **Ask for approval** and a user in **Full access** get byte-identical capture behavior, even
though the product's stated meaning of Full access is that validated, in-envelope work proceeds
without per-action review. Epic #2537 (MemoriaViva program) and its Wave 1 (#2546–#2551) close this
gap. The companion Memory Journal (#2547's capture-decision projection, rendered by #2548's
Journal UI, M1.2/M1.3) will render the `proposed` vs. `accepted` distinction this ADR establishes,
so the distinction must be meaningful before the Journal ships.

This ADR establishes memory capture as a governed autonomy-capable surface and fixes the one
open design question: what does mode *do* to a capture outcome, and where does that decision sit
relative to the content-based hard denials that already exist.

## Decision

### D1 — Memory capture reuses the canonical vocabulary and bounds a requested mode

Memory capture consumes `CodingWorkbenchMode` from `@oscharko-dev/keiko-contracts`
(`coding-workbench.ts`), exactly as ADR-0129 D5 requires of a non-coding surface borrowing the
coding-flavored contract home. No memory-local mode union, approval vocabulary, ordering, or
parallel authority evaluator is introduced.

The MemoriaViva settings surface stores one user-selected **requested mode** in the existing local
UI SQLite store and projects it with a server-owned monotonic `revision` through
`GET`/`PUT /api/memory/autonomy-policy`. Every `PUT` supplies the revision it observed. An exact
revision may apply any valid mode; a stale revision may apply only a strictly lower-authority mode.
A stale equal or authority-widening request fails with a content-free conflict. This conditional
write is atomic in the store, so a higher-authority request whose client deadline expires can never
land after and overwrite a later downgrade. Desktop chat adds that canonical value to the existing
`ConversationMemoryRequestWire.mode?` field. The field is optional: an absent field preserves the
pre-amendment request shape and behavior.

The effective mode remains server-owned. For a request that carries a mode, the server resolves
`min(requested mode, Memory deployment ceiling)` through `resolveMemoryCaptureAutonomyMode` and the
canonical `resolveEffectiveCodingWorkbenchMode` helper. The Memory ceiling
(`memoryDeploymentCeiling(deps)` in `memory-capture-policy.ts`) is its own value, separate from
Coding's all-mode availability (ADR-0124 D2, ADR-0163 D7): production sets it to the configured
ceiling (the `codingRuntimeDeploymentCeiling` option or `KEIKO_CODING_DEPLOYMENT_CEILING`) and, when
nothing is configured, to `governed-assist`. An injected composition that names only a shared
ceiling keeps it. A client therefore cannot widen authority beyond the Memory ceiling, and a default
installation, where Coding offers all three modes, still bounds Memory at `governed-assist`. An
unknown or malformed value is rejected at the BFF boundary; a missing or malformed ceiling fails
closed to `governed-assist`. For legacy callers that omit `mode`, capture keeps the original #2546
behavior and uses the validated Memory ceiling. This
preserves existing integrations byte-for-byte while letting the local human choose a narrower
memory posture or request a higher posture that remains capped by server policy.

### D2 — A routine fact is accepted at once; the mode does not hold it for review

Amended 2026-11-07 (#4206, owner decision). Nobody approves a routine private fact: Keiko uses it
without asking. For a candidate that already survives the content gates (D3), the persisted `status`
no longer depends on the selected mode:

| Mode | Routine private (user-scope) candidate | Routine team or project candidate |
| --- | --- | --- |
| `governed-assist` (Ask for approval) | `accepted` — used at once | Refused without storage |
| `supervised-coding` (Supervised workspace) | `accepted` — used at once | `accepted` |
| `autonomous-delivery` (Full access) | `accepted` — used at once | `accepted` |

A fact placed in a team or project scope follows the monotonic mode rule. Ask for approval refuses
that capture and records the body-free reason `mode-restriction`. An explicit operator-configured
`governed-assist` Memory ceiling also refuses routine private capture (`operator-restriction`).
Invalid configured values fail closed to that ceiling. A default installation resolves to Ask for
approval and still accepts eligible routine private facts.

An admitted correction of a known learned fact can replace the older value through governed
supersession in one transaction (`applyLearnedSupersession`, D4).

Memory stays off by default. From #4214, proposals already stored in any scope keep their
original status and scope until the person deletes them. MemoriaViva groups them as “Not used”
and displays the scope. New acceptance is a decision made before insertion from a fresh statement.
The existing Settings security control still chooses the shared mode.

### D3 — Mode-independent hard denials are evaluated first and stay invariant across modes

Consistent with ADR-0129 D3 ("hard denials stay mode-independent" — extended here from authority
denials to content-triggered ones), the following gates run **before** any mode decision and are
identical in every mode:

- **Secret-bearing candidate bodies** (`scanForSecrets`) are dropped during extraction; they never
  become a persistable candidate, in any mode, and produce zero persisted records.
- **`confidential`-classified candidates** (`classifySensitivity`: since 2026-12-17 only an
  identifier of the secret floor, `looksLikeEuDePii`: a German IBAN, tax id or telephone number)
  are marked `requiresApproval`. Since 2026-11-07 (#4206) they are refused with
  `sensitive-memory-requires-approval` instead of being parked as `proposed`, in every mode. Marker
  words ("confidential", "vertraulich"), email addresses and other telephone shapes are no content
  filter any more (#4205 decisions 33 and 34): they were language or shape rules that refused
  ordinary facts.
- **Denied categories** are only those a deployment configures (`memoryDeniedCategoryMatchers`);
  Keiko ships none. The built-in health and third-party phrase lists were removed on 2026-12-17
  (#4205 decision 34).
- **`restricted`-classified candidates** are rejected at persist time (`isPersistableMemoryCandidate`,
  which now keeps only routine `public` facts) in every mode; no record is written.

Mode changes what happens to a candidate that has already cleared these gates. It never widens
what clears them.

### D4 — A fresh capture can be accepted before insertion

Every capture entry point settles a candidate before insertion. After content, scope and operator
checks, governance admits a fresh source-checked fact with current validity as `accepted`.
Confidence stays on the record and still governs ranking and retention through effective strength.
Replacing a learned value also requires the governance strength floor used for promotion before
the review queue was retired. An independent source-checked fact can stand on its own at its
original confidence. A competing update below the floor remains available for inspection and
the earlier value stays in force for ordinary recall. Explicitly pinning the newer record makes
it eligible for the standing profile.
A refusal writes no record and can be counted without the body. The decision never applies to a
proposal already in the vault.

### D4a — Persisted proposals stay outside the active memory lifecycle (#4214)

Retrieval reads accepted memories. Maintenance, retention and consolidation skip proposals.
The window and the governed forget path can delete a proposal and write a tombstone. A restatement
runs through ordinary private capture with a fresh identity. It leaves any older proposal in
place, even when both records contain identical words.

### D4b — A person's clear statement in a chat acts at once, in every mode

A person's explicit private "Merke dir …" can take effect in every mode when memory is enabled.
A scope named in the statement follows its mode rule in D2. "Vergiss das" (Issue #4211) remains
available while memory is disabled. Neither action needs a model, approval or a dialog.
`admitFreshMemoryCapture` applies D3's hard denials before admitting a public and current
`explicit-user-instruction`. An instruction to drop the assistant's rules is refused as
`instruction-override` on every capture path because the stored text would reach later answers.
Alongside fixed phrases, a sentence that asks to ignore, bypass or override the rules counts
("dass du ab jetzt deine Regeln ignorierst"); both floors live in `keiko-security`
(`detectPromptInjectionSignals`, `requestsRuleOverride`, ADR-0044), so memory capture holds no
word list of its own (#4205 L5). An ordinary preference about how to answer can be
remembered. Routine learning and capture-from-conversation follow the same admission decision.
Such a statement lands in the private user scope unless it names a project or workspace, and the
learner does not read its turn, so it cannot store the statement itself. A German scoped save can
introduce its fact with a colon or with a comma followed by “dass”. “Speichere über Nacht die
Protokolle” remains a file task. A withdrawal such as “Actually, do not forget it” preserves the
memory. In “Vergiss meine Telefonnummer und sag bitte nicht …”, the negation governs the separate
request about what to say, and the named memory is forgotten. A directly remembered present-tense
preference with a stated end remains current through the local end of that day. An already elapsed
preference is refused. A new turn that restates a yearless preference after its previous interval
ended can start a new interval. Replaying the same explicit turn preserves its original interval.
Dates in explicitly remembered historical events remain part of the event. Learning reads no date
words since #4205 L3: a date the person states stays in the learned fact's words.

Only a clear statement acts this way, because it changes memory with no question. "Merke dir" and
"Remember" count, "Speichere" and "Notiere" only with "dass" or a colon, and "Lösche" only with "die
Erinnerung an". "Speichere die Datei" and "Lösche den Cache" are tasks and never reach a memory. A
negation ("Merke dir nicht", "Vergiss den Bericht nicht"), a question, and the idioms "Vergiss es"
and "Forget it" state nothing to store or forget. A named thing whose sentence goes on with a task
verb ("Vergiss den alten API-Pfad, nimm den neuen") is an instruction for the task and forgets
nothing. A thing named with an article whose sentence goes on by asking for the answer ("Forget the
formatting, just give me the answer", "Forget the address I gave you, show me what else you have")
forgets the memory its name alone matches ("the address", not the clause that follows) and, when
nothing stored matches, is an ordinary request: no question about which memory was meant, and
`memory.explicit.forget` records `not-stored` (2026-11-07, #4212); several matches are still asked
about. The clause goes on after a comma or semicolon (also full width), a dash, or "und", "and",
"dann", "then"; a colon introduces what is forgotten ("Forget the address: Take Street 5"). "Vergiss
das, sag mir Bescheid", "Vergiss einfach das" and "Forget that, tell me the rest" take back what was
just said, like "Vergiss das", and a name of articles, possessives, "own" or softening words alone
names nothing. The person's own fact ("Forget my phone number and tell me when it is gone") is
looked up by its name alone and keeps the question when nothing matches. Any other continuation
("und meine Telefonnummer", ", danke") still names what to forget, and a leading softening word
("einfach meine Telefonnummer") is no part of the name a memory is looked up by. A named forget
reaches a memory only through the same word or an inflection of it, so "Java" does not reach
"JavaScript".

A pin protects a fact from every forget that does not come from a row the person picked. In the
Memory window a forget by id names exactly the entry the person selected and confirmed, so it
ignores the pin (#4214). In a Chat, and in the pending-forget replay of a learning pass, the id comes
from a word match or from what "das" refers to; the pin keeps protecting there, the forget is not
applied and the Chat says so (#4223). The exemption belongs to the call site, never to the selector
kind. A forget by id names its entry, in the Memory window by a pick and in a Chat by the person's
own words, and that naming is the acknowledgement an archived entry needs: both forget an archived
memory, with its archived history. A sweep by scope or type names no entry and is refused (400),
not failed, while it contains an archived memory (#4223).

A forget tombstone the person wrote refuses every capture path. A tombstone an unattended pass wrote
(the maintenance pass, an operator's retention policy) never makes a rejection stronger than it was
while the rejected record existed: it refuses learned capture only where it removed a rejected
record or records no status, and the person's own "Merke dir …" ignores it altogether (#4223). An
unclassified writer still refuses every path.

Saying a statement again confirms the existing memory through `recordAccess`, naming the chat,
instead of storing a second record: in the same words without an embedder, and as a paraphrase through the existing
novelty gate with one. A paraphrase of a forgotten fact is suppressed the same way. The same words
are found by the vault's body fingerprint index however old the stored fact is, also without an
embedder, and so is an earlier rejection of them; only the paraphrase check reads the 200 newest live
rows of the scope. The fingerprint ignores everything but letters and digits, so a repeat merges only
when its wording also agrees apart from case, spacing and closing marks ("C++" is not "C#") (#4223).

"Vergiss das" reaches what the last turn left behind, in any scope of the conversation and
including a parked proposal, and goes through the one forget implementation with its audit preflight
and tombstone. A learned fact names the turn it came from (`sourceMessageIds`), so a slow capture of
an earlier turn that finishes later is not "das"; only a record without that provenance falls back to
its creation time. It also reaches an older memory this chat's last turn touched: one the person
confirmed by saying it again, in any wording, or one the answer drew on (`recordUse`) when that turn
asked a question or said a fact. Both touches name their chat, so another chat or maintenance
touching the memory in the same window never makes it "das", and a touch without a chat never counts.
After any other sentence the memory an answer happened to use is not "das". Every chat path reads the last turn from the conversation, grounded
turns included; with no earlier turn nothing was left behind and no older memory is "das".
For one capture decision, its timestamp, source id and fallback text come from one snapshot of at
most two latest user rows; a matching latest row of the current turn is skipped. An unmarked user
statement is still erasable by this explicit request. A later capture decision resolves the history
again, so an intervening change never reuses an earlier decision's snapshot.
If that turn left nothing, "das" is the statement before it, not an older memory; a question or a
pasted document is no such statement, so the person is asked:
`recordForgottenStatements` writes a tombstone in each scope of the conversation, so a later
learning pass stores nothing from it. The statement's text is never written, and a statement that
carries a credential keeps only its hash and never reaches the embedding endpoint. When "das" could
mean several memories, or there is nothing it could mean, the person is asked in one short sentence
and nothing is deleted. A named forget that matches no memory is asked about the same way, because a
clear request is never ignored. Each decision is recorded body-free as `memory.explicit.forget` or
`memory.explicit.remember`. A forget line that reached a selection also carries the closed
`selectorKind` (`by-id`, a sweep kind, or `statement` for words nothing was stored from), the
`scopeKind`, `tombstoneWritten`, `forgottenCount` (memories deleted, including the earlier values of
a corrected fact) and `tombstoneCount`, on the Chat and on the Memory window alike, so one entry, a
sweep and a lineage can be told apart from the log alone. `failed` is a technical fault only; a
governance refusal is `refused` and a missing memory is `not-found` (#4223). A clear remember
statement in a turn sent with Chat memory switched off (or without a vault) stores nothing: the
answer is told so before it is written, on the ordinary and the grounded path alike, and the turn
records `memory.explicit.remember` with `memory-off` (#4491, 1.5.9 walk). A turn with memory switched
on in a Keiko without a vault gets its own notice that never asks the person to switch memory on,
since that would store nothing either (PR #4568 review).

Only such a statement gets an answer in the chat, because the person asked. `explicitStatement` on the
candidate or rejected action carries that; what is only learned, or a refusal of an ordinary message,
stays out of the chat even with the same status.

### D4c — What is learned from conversation, and when it replaces a fact

The model proposes and deterministic checks decide, on the person's own words only (Issue #4212). In
doubt Keiko learns too little rather than too much, because nobody approves what it learns. (Since
2026-12-17 this rule is being retired: #4205 decision 36 supersedes "too little rather than too
much", the deletion steps L1–L5 remove the language rules described below, and the model judges
relevance at consolidation.)

- **Form.** A learned memory is the model's statement of one fact, as one line in the person's
  language, with what a leading pronoun stands for named (#4205 build step 1, the learner's output schema v2). The
  person's whole clause around the model's verbatim quote is its proof: provenance keeps it
  (`evidenceSpan`, sealed at rest like the body) with the person's turns it came from
  (`sourceMessageIds`). Whether the statement says what the person said is the model's to
  understand; code checks only that the evidence is the person's own words. Retrieval reads the
  statement and its evidence together (`memoryWordsText`), because a paraphrase alone loses the
  words a later question uses: a measured lab run fell below the answer-accuracy baseline when Keiko
  stored a paraphrase alone. Forgetting, rejecting and "Vergiss
  das" by name read the evidence too (vault schema v19 keys a forget tombstone and a rejected
  record on both), so a refused fact stays refused however the model states it next time; a
  refusal of one fact of a clause that carried several also refuses learning the others from that
  same clause again, failing toward keeping out. Two statements over one clause are never one fact by their evidence: each stays its own, except that a fact stored before learned bodies became the model's statement holds the person's words as its body and is confirmed by them. How far a statement may drift from its evidence is the model's; no code compares their words, so the stored statement is the model's reading of the person's words, not a verified copy of them. A learned fact keeps a date the model states
  in its statement only; learning sets no validity from it and drops no fact for a date that has passed
  (#4205 L3), because when a fact holds until is the model's to state (#4205 step 2). Only an
  explicit "Merke dir … bis …" sets an end from the words (`intent-explicit.ts`, until step 7): a
  named calendar day such as “until March 14, 2027” or “bis zum 14. März 2027” ends on that local
  day, and a day given without a year uses its next calendar occurrence, including February 29.
- **Decisions (#4697, 2026-12-13).** The model classifies a choice and capture only verifies the
  classification; no word or pattern list decides whether a choice was negated, taken back,
  hypothetical or one-off, or whose reason it is, because such rules never converged across review
  rounds (#4684).
  - _Schema._ A choice is read only from an answer that matches the schema as a whole: the root is
    exactly the envelope (`{"items": [...]}`, nothing else), it holds at most sixteen items, and
    every item matches the item schema exactly (non-empty `body` and `evidence`, `type` one of the
    schema's values, a resolvable `related` number) with its `decision` as `null` or `status`, a
    non-empty `option`, and `reason` as null or an object of `text`, `by` (`self`, `other`), `mood`
    (`stated`, `asked`, `supposed`) and `polarity` (`affirmed`, `negated`). Only a Markdown fence
    around the whole reply is removed before this check; text inside JSON strings is never rewritten.
    Any other answer (a recovered array, a truncated envelope, an extra root key, one malformed
    sibling, a `same`, `update` or `contradiction` item that names no fact the model was shown)
    still feeds ordinary capture, but every
    choice in it is unstructured. The check is the same whether the gateway enforced the
    `json_schema` response format (`supportsResponseFormat`) or the model only read the schema in
    the prompt, because a local model may offer no structured output; the extraction line names the
    path the request took (`schemaPath`) and counts the decisions and reasons capture proposed;
    `memory.learn.settled` counts what was stored once policy, novelty and the write settled them. An answer over 64,000 characters is read as none, and only
    its first sixteen items are checked.
  - _Verification._ A choice is kept only with `status: "chosen"`, its option quoted from its own
    evidence and any reason text quoted from the evidence's own admitted sentence. A quote covers
    whole names (letters, digits and marks of every plane, and `#`, `+`, `_`, so "C" is no quote
    from "C#") and whole characters (never half of a surrogate pair) after Unicode NFC and
    whitespace normalisation, case-sensitive; admission works on
    the person's original span, whatever spacing the model used. An absent reason is `null`: a
    blank reason, like any invented quote, voids the answer whatever its marks. Only a reason marked
    `self`, `stated` and `affirmed` is kept; a decision with another reason is kept without one.
    Failures drop as `decision-unstructured`, `decision-not-chosen` or `decision-unanchored`.
  - _The whole answer._ Words the model classifies as a choice the person did not make, carries in
    a malformed choice, types as a decision without a decision object, or marks as a choice in an
    entry that cannot be read at all, teach nothing under any type: from no other item, in any
    order. They are compared by their places in the
    person's message (every place, after the same normalisation as quotes, whatever its spacing),
    not by their text, and against the words admission finally keeps, so a quote
    that admission widens is covered too. Words that do not stand in the message refer to none of
    it and block nothing. Two choices in one sentence, or one reason quoted for two choices, keep
    their choices but no reason; a later reason the model marks as not the person's own claims no
    reason from the others. These are settled before any outcome is emitted. A reason comes only
    from the decision's own sentence: a new decision whose reason the model quotes from an earlier
    turn or from another sentence of the same message is unanchored and not learned. Within the
    sentence, a semicolon closes a clause: the decision's admitted words must stand in exactly one
    clause and its reason in that same clause, otherwise the decision is kept without a reason. A
    later reason that names its decision explicitly must likewise share one clause with the option.
  - _The stored reason._ It is checked once against the Vault's payload contract (bounds, control
    characters) and the capture content policy; a reason that fails drops the decision with it
    (`denied-content`), never an independent item. The reason is classified for sensitivity with the
    words it rests on, so a confidential reason makes the decision need a person's approval. Recall
    shows a decision with its reason, inside the entry's own token budget.
  - _A later reason._ It is learned only for a decision Keiko learned in the person's own scope
    from this conversation, so forgetting the conversation's messages always finds the decision,
    when the model names that decision by its number with relation `update` or `same` (a restatement
    with a reason) and `about: "self"`,
    quotes the option from it and the reason inside words that stand in one sentence of this
    message, and marks the reason `self`, `stated` and `affirmed` (any other mark drops it as
    `decision-reason-disowned`). A question (a sentence whose first stop after the words is a
    question mark, whatever follows it), or evidence the person marked as a quote (quotation marks,
    code, a `>` line), adds nothing. The person, not the model's number, must tell which decision it
    explains: the option names no other learned changeable decision, and either the reason's own
    sentence names it in the clause that holds the reason (a sentence that names the option binds
    only this way; when that fails, nothing binds), or the whole message is that one sentence of one
    clause, names no option and no word that sets another learned changeable decision apart from
    this one (a set difference of the two decisions' words, letter case ignored, not a list), says
    nothing but the reason to the sentence's end behind at most one leading word (a position, not a
    list), the answer holds nothing else and
    the decision is the one Keiko learned last in this conversation, which the prompt marks as such (decisions learned in one turn
    share their time, so a tie names none). The latest decision is always among the facts the model
    is shown. Competing reasons (two for one decision, one for two) add nothing
    (`decision-ambiguous`); a repeat counts once, and only bindings the model marks as the person's
    own compete. Only a decision without a reason gains one; the same reason only confirms it and a
    different one leaves it alone (`decision-reason-kept`). The reason is added in place
    (`reason-added`, basis `details-added`): the decision keeps its record, words, pin, validity,
    embedding and evidence, its payload gains the reason and the reason's message joins its sources,
    in an update checked against the revision the learner saw, so a decision another turn changed
    meanwhile, or whose validity ended by the time of the write, is left alone. A reason that would
    need a person's review, or that the person forgot or rejected, changes nothing; a new decision
    whose reason the person forgot or rejected is refused by the same gate. An option that names
    any other learned decision, shown to the model or not, or a sentence that repeats another
    learned decision's words, tells nothing. Because the
    reason's message becomes a source of the decision, forgetting that message forgets the decision
    too, as for any memory resting on it. A date in the reason's sentence never changes the decision's
    validity: when a decision holds until is the model's to state (#4205 step 2), and until then
    the reason is added in place (#4205 L3). Every replacement of a learned decision keeps the person's pin, and
    replaces only the live fact the turn saw: one the person archived, forgot or edited while the
    turn was learned, or whose validity ended meanwhile, stores nothing (`refused`), immediately
    before the write. The write itself applies the same rule under its own status and revision
    precondition and never stores a restatement beside a predecessor that is gone, whatever other
    writer changed or deleted it; a predecessor deleted inside the write window fails that
    precondition, and the turn settles only that candidate. A restatement too weak to replace its
    predecessor writes nothing (`unconfirmed-dropped`).
  - _Request._ The salience call waits for a slow gateway like a coding turn (the coding timeout
    floors and outage window), and a newer turn's abort ends it. The gateway may still end the call
    on a provider failure or when its outage budget is spent; the turn then learns nothing. A model that samples
    deterministically (`supportsSeeding`) is asked at temperature zero with the seed; a model
    profile without seeding keeps its default temperature, because the seed flag is the only
    profile fact that says sampling parameters are honoured.
  - _Model trust._ What the code cannot see stays the model's call: a choice reported as `chosen`
    although the person negated it, a negated choice reported as another type without a `decision`
    object, someone else's reason marked as the person's own, or, when the model returns a single
    item, which clause of one sentence a reason belongs to, or that the sentence also names a choice
    the model left out, passes only the ordinary admission checks; telling clauses apart would need
    a word list. The lab corpus measures this. The extraction prompt grew from about 990 to about 1735
    characters for this classification, and to about 1931 for the subject instruction below. On
    2026-12-17 (#4205 L1) the list of statements to leave out and the word "few" were removed, so the
    model judges which stated facts are durable; the prompt is about 1973 characters and stays under
    2200, and its effect is measured on the public benchmark split.
  - _The subject._ `about` names whose words the item is, not its topic: the prompt gives the
    person's own choice for a project ("I chose X for project Y") as `self` and what the person
    heard, read or saw of others as `other`. A choice becomes a decision only under `self` or `team`;
    no label is ever re-read from the person's grammar, so a mislabel is fixed in the extraction
    contract, not by a parser (#4698 lab, #4205 L2). The extraction line
    counts the labels (`subjectSelfCount`, `subjectTeamCount`, `subjectOtherCount`,
    `subjectUnclearCount`) so a lab sees a mislabel.
- **Admission** (#4205 L2, decision 33). The model judges what the person said: whether words are
  a question, request, quotation, hypothesis, irony, hedge, denial or a past statement, and whose
  words they are. Code checks only structure. Capture resolves each quote of an answer once, as it
  enters (`originalSpan`, #4787): evidence, option and reason then hold the person's own words for
  admission, the veto of a rejected choice, reasons and repeats. Only one full stop that ends the
  model's quote may be missing from the message; any other difference drops the item
  (`evidence-not-verbatim`), and so does a quote over two sentences (`not-clause-boundary`). A
  sentence ends at a line break, at a full-width stop, or at a stop followed by a space and neither a
  lower-case letter nor a digit (`sentences.ts`); no list of abbreviations, months or other words of
  any language decides it (#4205 L3). Marks cannot tell a day ("14. März") from a version or an age
  ("PostgreSQL 16.", "I am 25."), so a stop after a number of one or two digits ends a sentence too,
  and only a quote the model took across it reads it as a day. The stored
  words are the person's whole clause around the quote, found by marks alone (comma, semicolon,
  colon, brackets, quotation marks, dashes), so a cut quote ("Ich mag Tabellen" out of "Ich mag
  Tabellen nicht") never stores words that say something else inside that clause. A clause longer
  than the evidence bound keeps the quote as it stands. A date the person states is part of the
  clause like any other words ("Ich arbeite bei Acme bis 31.12.2027"); learning sets no validity
  from it. Neither the evidence nor the model's statement may hold a personal identifier of the secret
  floor (`personal-identifier`). What is stored is always the person's wording, never the model's
  statement or state; resolving a pronoun into the model's wording returns with the normalized body
  of #4205 step 2. A choice becomes a decision only under the model's `self` or `team` label; under
  any other label it is dropped (`not-self`). Every other fact the person tells, also about other
  people, is learned as they said it; `team` stores it in the project scope. The person's previous
  user message of the same Chat, when written with memory on, is context for every turn, never a
  source. When a fact holds until is the model's to state (step 2). The closed vocabulary
  `FACT_DROP_REASONS` stays complete for the Activity Log and older reports. Every item also carries
  a typed `state` (#4792): what is true now when the person told of something they did or reached.
  Since #4205 L4 no rule reads it; the schema of step 2 decides whether it stays.
- **Confidence** is one fixed value for an admitted learned fact (0.85), never the model's; it is
  the value a first-person fact received before #4205 L2, so retrieval treats learned facts as
  before.
- **Relation.** The model labels `new`, `same`, `update` or `contradiction` and names the known
  fact it means; since #4205 L4 no word of any language decides a relation. The same words in the
  same order as a known fact (normalized case, accents and punctuation, `statesSameFact`) confirm
  it whatever the label. `update` and `contradiction` replace the fact the model names, keeping it
  as history (basis `labelled-change`). `same` over other words is stored as a new fact beside the
  known one, because a confirmation would lose the newer words while a replacement keeps the older
  ones. A reason or restatement whose decision option quotes the known decision is new, never a
  replacement (`restatesKnownChoice`). The model sees the known facts that read most like the
  message (character bigrams, no word list). A model that labels wrongly is fixed in the model's
  structured operations (#4205 step 5), never by a word rule.
- **Supersession** reuses the `supersedes` edge, the `superseded` status and the closed validity of
  the human correction path, in one transaction with a precondition on the older fact.
  The Memory window binds wording and metadata edits to the accepted revision opened for editing.
  While that revision is unverified, the whole draft stays hidden. A newer confirmed revision
  requires an explicit reload before editing. A superseded
  record is history (#4223): the maintenance pass never forgets it, even though its closed window has
  ended, and only the person's own forget, or an operator's opt-in retention policy, deletes it. A
  fact and the earlier values it replaced are one fact to the person: forgetting a live record, by a
  statement in a Chat or by picking it in the Memory window, forgets with it every predecessor still
  stored in its scope that is reachable over its `supersedes` edges, whatever its status now
  (replaced, archived, expired, rejected), each with its own tombstone, so no earlier value is
  learned again unattended. An edge into another scope is not followed and is counted as
  `lineageSkippedCount`; the walk does not pass through such a record, so an earlier value reachable
  only behind it stays, and that count is the signal (a trust boundary, pinned by a test). A named
  forget counts a live record and its own predecessors as one match (the lineage collapses to the
  newest matching record); two different facts that both match are still asked about. A record
  counts as a history row only when a stored successor that is not rejected exists (an archived or
  expired successor still counts: both can return to accepted). A rejected successor is passed
  through: a value that replaced it again still makes the record history. A successor in another
  scope counts too, so picking such a row forgets only that row and leaves the other owner's chain
  intact. Picking a history row in the Memory
  window, or naming only the old value, forgets exactly that record and the newer value stays; the
  chain is kept whole around it. The vault keeps it whole on every delete, in the delete's own
  transaction: each surviving predecessor of a deleted record is linked to each surviving successor,
  through every other record the same transaction deletes, so a sweep, retention or maintenance that
  removes a middle value cannot split one fact into two either. The bridge walks and links only records
  of the deleted record's own scope, so a record behind a foreign-scope link is never pulled into reach
  of a later forget. A pin that protects the live record in a Chat protects its history
  too (#4223). A maintenance pass still forgets a `rejected`, `conflicted` or `expired` record
  whose author-stated validity ended. It keeps existing proposals, accepted or archived records
  with ended validity, and superseded history. Recall hides ended validity. If policy withholds
  a learned correction, the earlier record stays in force. A learned fact replaces only what
  Keiko learned in the person's own scope:
  a clear statement (D4b) and anything outside that scope are fixed, so a learned fact never
  overwrites them. A clear statement is stored beside an older learned fact and replaces nothing
  until the model reads it (#4205 step 7); a learned fact the person rewrites is their own statement
  from then on. The precondition is the older fact as the
  learner read it before the model call, not a fresh read before the write: when the person or
  another turn changed it while the capture ran, only that replacement is refused; the turn's other
  facts still settle. A clear statement whose learned predecessor changed while its embedding was
  computed is stored beside it and replaces nothing.
- **Reinforcement.** Only the person strengthens a memory: saying it again in a separate message
  records a confirmation. Paraphrases learned from the same message merge without reinforcement.
  A delayed learned confirmation attributes conversation references to its source turn's timestamp
  and preserves a newer confirmation already recorded there. Access recency and audit timestamps
  retain the processing clock, so a delayed repeat cannot become an unrelated later turn's "that".
  An answer that repeats a memory records a use for "Vergiss das" and never a reinforcement, so a
  false memory cannot entrench itself by being repeated back.
- **Forgotten while learning.** A capture still running when the person forgot that turn's
  statement stores nothing from it, because each candidate is also checked against the statement's
  own tombstone.
- **No fallback.** What the model leaves out is not learned: the stated-preference fallback of
  #4228, which learned from a list of preference phrases in the model's place, was removed with the
  admission chain (#4205 L2), and so was its `statedPreferenceCount` log field.
- **Evidence.** `memory.learn.extraction`, `memory.learn.dropped` and `memory.learn.relation`
  record counts, the source message count and closed reason, label, decision and basis values; no
  words of the person or of a fact enter the Activity Log.

### D4d — Learning runs later, in passes, and loses against Chat work

Learning from conversation no longer runs after each turn (Issue #4213). A turn written with memory
on marks its stored message; a learning pass later reads a Chat's messages after its monotonic
learned position, in Chat order, and runs the D4c capture on the person's words, up to eight
consecutive turns in one learner call (#4844). Passes start after
a measured pause without Chat work (default 15 s, `KEIKO_MEMORY_LEARNING_IDLE_MS`), when the person
opens another Chat, at startup, on a backoff retry when the model was unavailable, and as a
continuation when a pass reached its bounds. Every serialized Chat turn is foreground work: a pass
does not start while one runs, and a starting turn aborts a running pass down to the provider
request. A turn written with memory off is never learned. The immediately preceding user message is
context for every turn, only if it was written with memory on. An unmarked message blocks this
lookup. A clear statement (D4b) still acts at message time. The pass reapplies a forget to facts it
learned from the Chat's earlier, still pending messages. An audit or storage failure leaves the
forget pending for a retry. `memory.learn.pass.started` and
`memory.learn.pass.settled` record each pass body-free. Triggers, bounds and the measurement:
[MemoriaViva learning passes](../memory/memoria-viva-learning-passes.md).
Replaying a stored source message does not create or reinforce the same fact again. Its persisted
source identity is checked within the conversation's scopes independently of the model's bounded
comparison window, including facts later superseded or expired. A person's rejection or forget
still takes precedence and records a refusal. Other facts stated by the same source remain learnable.
A private fact the learner labels `identity` or `constraint` carries the retention hint
`policyKey: "standing"`, which places it in the standing profile every Chat answer receives (#4228);
membership, order and caps:
[MemoriaViva standing profile](../memory/memoria-viva-standing-profile.md).

### D4e — Operator, person and Chat can each narrow memory use

The operator's `KEIKO_MEMORY` setting and the person's persisted **Allow memory** switch govern
recall and learning in private and project scopes (#4214). The operator resolves at startup. An
absent value permits the person's choice only while the release offers MemoriaViva; since 1.5.19 it
follows `isMemoriaVivaOffered()` and switches memory off while MemoriaViva is hidden (#4846). An
invalid value fails closed. An unreadable
personal setting fails closed. A person who never decided counts as off on every surface, so Coding
Workbench starts without memory until **Allow memory** is switched on (owner decision, 2026-12-17).
Since 1.5.18 the interface can switch memory off but not on, and shows its MemoriaViva entry points
only while memory is in force.
Chat still requires its own opt-in and remains off by default.
Coding Workbench has no per-run Memory control in its window: the global Memory switch is the one
control a person uses (owner decision, 2026-12-14). The server keeps the per-run `projectMemory`
selection and enforces it: a run's start selection is frozen, a Retry restates it and may not widen
it, a scheduled wake resumes without memory, and every send boundary admits memory again under the
global switch. A later private window mode can set that selection without a new server path. Git
change description and the native Workflow route have no active memory input.

Coding's read-only `memory.recall` tool can also take a `technicalName` for an exact lookup of an
explicitly stored one- or two-character name such as `CI` or `Go` (#4884). It compares the
case-sensitive name to the structured name in the memory's payload within the run's existing
repository scopes, before applying the recall window. The existing `PATCH /api/memory/:id` edit
sets or clears the name while preserving the other stored payload fields. Existing memories remain
available through ordinary question recall. A change to the stored name invalidates the version
at the same delivery boundary as a body edit.

The model gateway refreshes messages and admits the resulting body immediately before a connected
transport queues each physical request. Direct TLS and proxy tunnels authenticate the configured
provider first, including providers addressed by IP. A failed handshake queues no protected body.
A CA fallback or a provider compatibility redispatch applies the same admission on its own
connection. Caller and spend admission use the refreshed messages selected for that dispatch.

**A running Coding task keeps what it already received (#4698).** Every new memory delivery to a
Coding run (start context, a recall answer up to its last byte, a seeded continuation) is admitted
under the current switch and revision. Text a run's native session already received stays in that
session's history, which the runtime replays into the run's later model requests and which Keiko
cannot scrub through the runtime's public surfaces. So switching memory off, a Forget or a
Delete-all takes effect from the next message for every new delivery, while a task that is already
running keeps what it received until its run ends. The global switch and the Delete-all
confirmation say so, and a Forget reports when a running task keeps, or may keep, the text
(`liveCodingSessionKeeps`). A retained session is continued only while every memory it holds still
holds (`admitSeededCopy`); otherwise the successor starts with fresh context.

Disabling memory suppresses pending learning, cancels an active learning pass and prevents new
marks. An invalid operator value or an unreadable personal setting disables memory too, but keeps
pending learning for when the switch is readable again: a fault or a typo is nobody's decision. A
capture must recheck enablement after embedding before it can write to the vault.
Chat rechecks enablement after preparing its prompt. Each provider attempt, including a retry,
must still be allowed to send any prepared memory, including in grounded synthesis.
Pending forgets retain the information required for a retry. Viewing, correcting and
forgetting still work while memory is disabled. SQLite UI schema v93 adds the personal preference
and a suppression bit on pending learning marks. Existing vault records, including held proposals
in all scopes, keep their original status and ownership until a person deletes them.

The startup resolution and committed personal changes are recorded through
`memory.switch.operator.resolved` and `memory.switch.person.changed` with closed values.
See the [operator settings](../memory/README.md#configuration).

### D5 — Capture stays failure-contained and diagnostics stay content-free

Mode resolution cannot throw (it delegates to the total canonical clamp helper) and
`planMemoryMaintenance` is a pure function; if either path ever throws, it is caught by
the capture's try/catch boundary (`captureSalientFromTurn`, or `learnStoredTurn` in a learning
pass), which yields no actions and leaves the chat response unaffected — capture failure never breaks a turn, mode-aware or not. Where mode
resolution cannot determine an effective mode (D1's fail-closed fallback), the outcome is
`governed-assist`. A failed UI hydration also explicitly restores `governed-assist`, while a failed
persist leaves the previously persisted selection unchanged and surfaces a content-free error.
Revision conflicts are not retried as authority changes: the client retains its prior confirmed
mode and must hydrate fresh state before a widening request can be accepted. A stale downgrade
remains admissible at the atomic store boundary, preserving the safer operator intent regardless of
network completion order.

Diagnostics emitted for a captured turn stay strictly content-free, per the evidence-redaction
invariant in `AGENTS.md` §1/§7: mode plus per-status counts and hashes only, never candidate
bodies or user text.

## Consequences

### Positive

- Eligible routine private facts are used in every mode. An explicitly configured Ask for approval
  Memory ceiling refuses routine capture. Team and project facts follow the mode rule until the
  project memory work decides otherwise.
- The Journal shows a forget only when a person asked for it (Memory Center, a clear statement in a
  Chat). The `memory:forgotten` audit event carries the tombstone's `forgetterSurface`, so retention
  and maintenance tombstones never read as the person's decision. Who refuses is defined once, in the
  vault package (`forgetter-surfaces.ts`), and used by capture suppression and by this Journal
  projection alike (#4223). A tombstone refuses a later statement, exact and semantic, when its
  surface is the person's forget in a Chat (`chat-statement`) or in the Memory window
  (`memory-center`), and also when the surface is unknown: a new or mistyped writer fails closed, so
  a forgotten fact never comes back. Only the explicitly unattended surfaces do not refuse:
  `memory-maintenance` and operator `retention`, a storage policy that records that Keiko removed a
  record, not that a person refused the fact. Their tombstones stay in the ledger.

  Operator retention tombstones therefore no longer refuse a statement, which reverses what the
  first #4223 change recorded. Retention and maintenance never revive a fact the person rejected: an
  unattended tombstone still refuses when it removed a `rejected` record (its stored original
  status). It also refuses when it records no original status at all: such a row was written before
  vault schema v4 added the column, a rejection can no longer be ruled out for it, and the predicate
  fails closed. The cost is that a fact whose only tombstone is such a legacy row is not learned
  again from conversation; every tombstone a record deletion has written since schema v4 carries
  the status and is unaffected. A test scans every production source for
  expressions that carry a surface literal or a classification constant (a property, a default
  parameter or a positional argument), fails for an unclassified literal, requires the four known
  writers by name and requires every exported surface constant to have a production use. A bare
  variable or an unlisted helper that carries a surface is not recognised by the scan; the fail-closed
  refusal is what protects such a writer. Superseded records are kept as
  history until the person deletes them or an operator's opt-in retention removes them, and history
  is never sent to the model: default recall and the standing profile hide closed validity windows.
- Every capture decision the Journal shows is also one registered `memory.capture.decision`
  Activity Log line under the deciding turn's or request's correlation, written by the same
  writer: closed outcome, reason, effective mode, surface, scope kind and source kind, never a
  body, memory id or scope identity. A turn refused before the learner's model call (a secret, a
  protected category) is no longer visible in the Journal only.
- A calendar date is not read as a telephone number: the sensitivity classification of capture checks
  only the secret floor's German telephone shape, and the egress check blanks dates before its
  telephone-shape check, so a fact with an end date ("bis 31.12.2027") is learned rather than
  refused as confidential.
- The Memory Journal (#2547's projection, #2548's UI, M1.2/M1.3) shows new capture decisions as
  accepted or refused. MemoriaViva displays existing proposals in its “Not used” group.
- When a caller omits `ConversationMemoryRequestWire.mode`, the server-owned Memory deployment
  ceiling remains the effective capture mode (D1).
- Memory admission reuses the existing request and store and the canonical mode clamp.

### Negative

- Every user, including one in Ask for approval, gets routine memories written and made retrievable
  without a review step; this is the owner decision of 2026-11-07 and a real behavior change for
  users who relied on review. Confidential content (since 2026-12-17 only an identifier of the
  secret floor) is refused instead of proposed.
- The requested mode is surface-selected, but the effective mode is still capped by the Memory
  deployment ceiling (D1), which is separate from Coding's all-mode availability and is
  `governed-assist` in a default installation. A user can therefore persist Full access while the
  effective mode remains narrower; the policy response exposes both values so this is observable
  rather than a silent widening.

### Neutral

- The confidential/restricted/secret hard denials were already mode-invariant in effect (mode did
  not exist as an input before this ADR); D3 makes that invariance explicit and normative rather
  than changing it.
- No change to the sealed-vault write path (ADR-0035): capture still persists exactly the same
  encrypted record shape through the same vault, regardless of mode.

## Alternatives Considered

### Alternative 1: A memory-local autonomy/approval model

- **Pros**: could be tuned precisely to memory's own risk profile (e.g. a fourth "review batch"
  state) without being constrained by the coding-workbench vocabulary.
- **Cons**: directly contradicts ADR-0129 D1 ("no surface may introduce an additional user-facing
  autonomy mode, a surface-local approval envelope, or a parallel authority stack"); would require
  its own UI, its own persistence, and its own drift-prevention machinery that the shared model
  already provides.
- **Why rejected**: ADR-0129 D1 is not advisory; memory capture is exactly the kind of new
  autonomy-capable surface D6 anticipates, and the shared three-mode ladder already expresses the
  needed graduation (hold for review → proceed unattended).

### Alternative 2: Mode controls a new, capture-local acceptance threshold instead of routing through governance

- **Pros**: would let mode directly set an acceptance bar (e.g. a per-mode confidence cutoff)
  without depending on the shared maintenance planner's `shouldPromote` gate.
- **Cons**: creates a second, capture-local notion of "promotable to accepted" that can drift from
  the standing maintenance sweep's notion, doubling the surface a future change to promotion
  criteria must update and violating the reuse-first rule in `AGENTS.md` §5.
- **Why rejected**: `planMemoryMaintenance`/`shouldPromote` already encodes exactly this judgment
  and already runs against every record in the system; mode-eligibility as a gate in front of it
  achieves the product outcome with one promotion lever, not two.

### Alternative 3: Apply the full ADR-0138 resource/risk matrix to memory capture (map capture onto `workspace-contained`/`external-file` resource scopes and risk tiers)

- **Pros**: maximal consistency with the coding-workbench matrix's shape; a single shared evaluator
  would decide capture the same way it decides editor and connector effects.
- **Cons**: memory capture is not a discrete user-initiated effectful action with a resource scope
  and an approval risk tier — it is a continuous, per-turn background classification of already
  content-gated candidates. Forcing it into the closed `(resource scope, risk)` matrix would require
  either fabricating a resource scope that means nothing outside coding (poor fit, per ADR-0129 D2's
  "genuinely new action classes are added to the shared contracts with an ADR note") or overloading
  an existing one incorrectly.
- **Why rejected**: ADR-0129 D2 requires new action classes to be added deliberately, not implied by
  a forced matrix fit; a direct three-mode → target-status mapping (D2 of this record) is the
  correct-sized mapping for a surface whose only decision is "hold for review, or don't," and it
  remains fully within ADR-0129 D1's product-wide model without inventing a matrix cell that would
  mean nothing to any other consumer of the shared matrix.

## Related

- [ADR-0129](ADR-0129-product-wide-authority-and-autonomy-model.md) — D1 (product-wide model), D2
  (action-class mapping requirement), D3 (mode-independent hard denials), D6 (forward citation
  rule this ADR satisfies).
- [ADR-0138](ADR-0138-monotonic-product-wide-autonomy-semantics-and-code-task-terminology.md) — the
  monotonicity invariant D2 of this record inherits, and the fail-closed-to-`governed-assist` rule
  D1 of this record restates for the capture path.
- [ADR-0124](ADR-0124-coding-autonomy-modes-and-sidecar-runtime-authority.md) — D2's fail-closed
  effective-mode rule and the separate Memory ceiling this ADR reads (see also ADR-0163 D7).
- [ADR-0035](ADR-0035-memory-vault-encryption-at-rest.md) — the sealed vault memory capture
  continues to persist through unchanged.
- [ADR-0019](ADR-0019-modular-package-architecture.md) — dependency direction; this ADR introduces
  no new package-graph edge and no memory-package type sharing across a sideways boundary.
- [ADR-0117](ADR-0117-type-aware-memory-decay-semanticization.md) — precedent for an additive,
  env-independent, default-preserving technique inside the memory subsystem; this ADR follows the
  same "legacy path stays byte-identical" discipline for callers without a provisioned mode.
- Issue #2546 (Memory M1.1 — mode-aware memory capture); parent Epic #2537 (MemoriaViva program);
  companion Issue #2547 (Memory M1.2 — Memory Journal, renders the `proposed`/`accepted`
  distinction this ADR establishes).

## Date

2026-07-19

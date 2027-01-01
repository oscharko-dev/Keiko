# Local Knowledge: Knowledge Pods

Status: implementation note for Epic #1815, embedding-space governance in Epic #1818,
and sealed model-use policy in Epic #1819.

## Product term

**Knowledge Pod** is the user-facing name for the existing Local Knowledge capsule
capability. **Knowledge Pod Set** is the user-facing name for an existing capsule set.

The rename is a product and contract projection only. It does not rename persisted
tables, route parameters, internal discriminants, issue-era source kinds, or stored ids:

| User-facing term  | Existing internal term | Persisted state                                       |
| ----------------- | ---------------------- | ----------------------------------------------------- |
| Knowledge Pod     | capsule                | `<runtime-state>/local-knowledge/*/capsules.db`       |
| Knowledge Pod Set | capsule set            | `schema_meta` payload plus `capsule_set_members` rows |
| Pod source        | `KnowledgeSource`      | existing source rows and scope records                |
| Pod readiness     | capsule lifecycle      | existing lifecycle state and indexing jobs            |
| Pod evidence      | counts/status summary  | derived from existing local metadata                  |

Keeping the internal terms stable avoids a state migration, keeps existing Local Knowledge
payloads compatible, and preserves older clients that still consume `capsules` and
`capsuleSets` response fields.

## UX model

Knowledge Pods are selected and managed through the existing Local Knowledge surfaces.
The first release does not add a second app area or a second registry.

- **Discover** — users open Local Knowledge and see Knowledge Pods and Knowledge Pod
  Sets instead of low-level capsule terminology. Each pod row emphasizes its name and
  workspace action; details and disconnect use the existing pod actions menu. Indexing
  actions appear once a source is attached, and cancellation remains available while indexing.
  The next required action remains visible: an empty pod offers **Add documents**, an
  unindexed source offers **Index**, and a ready pod offers its workspace action without an
  initial-indexing button. Detailed lifecycle badges and embedding guidance remain in the
  detail view (`design-system/components.html`).
  Embedded Jira Live Pods use the same compact list treatment; connection metadata remains
  in connector settings, while actionable connection problems keep their repair controls.
- **Create** — the ordinary Create Knowledge Pod dialog asks only for a name. It creates
  an existing Local Knowledge capsule under the hood, using the server's existing `standard`
  model-use policy default. Successful creation opens that exact pod's source setup;
  connecting a source and indexing remain separate actions: a successful connect keeps the pod view
  on screen, confirms the connected source and moves focus to **Index now**. Switching pods clears the source
  form's old selection, and late detail reads from a previous pod cannot replace the active
  pod's view.
  Creating a pod set still creates a capsule set over existing pod ids. The separate **Add HTML
  manual** creation feature is retired; HTML files remain supported through ordinary file/folder
  sources, and existing indexed manual pods retain their refresh and citation paths.
- **Inspect** — the detail page shows pod readiness, connected sources, document
  counts, indexing state, diagnostics, and actions through the current BFF routes.
  Failed documents remain explicit even when every indexed chunk has an embedding;
  that percentage describes indexed chunks, not coverage of all source files. The existing
  **Repair failed files** action retries failures while keeping successfully indexed documents.
  A completed job with file errors is labelled accordingly using that job's own counts;
  older errors do not relabel a later successful repair. The underlying lifecycle is unchanged.
  The window's saved layout holds the reference of the open pod page, never its content. A reload
  returns to that page, or to the list when none was open. A `/local-knowledge` link always opens
  the list. A pod deleted meanwhile is reported on its page, with **All pods** as the way back.
- **Attach** — Conversation Center, the existing source picker, Quality Intelligence, and voice
  grounding surfaces refer to selected local knowledge as Knowledge Pods while keeping
  existing `capsule` and `capsule-set` wire discriminants.
  Attached scopes also expose document inventory, scoped search, source reading and semantic
  review through the existing managed MCP host. Local Knowledge tools do not require a Jira
  connection. Their read authority is bound to the current actor, Chat and selected scopes;
  changing the selection invalidates that authority. Document inventory and paged source reads
  cover the supported file and folder sources, independently of retrieval's ranked answer window.
- **Remove** — deleting a pod deletes the local pod index only; source files on disk
  are not deleted. Removing a pod from a set preserves the underlying pod.

Synthetic task examples:

- **Vendor Review** — create local pods for security questionnaire answers, signed
  architecture notes, and approved legal responses, then compose them into a Vendor
  Review Knowledge Pod Set for grounded answer drafting.
- **Project Architecture** — group ADRs, design-system guidance, and package-boundary
  notes into one Knowledge Pod Set so engineering review prompts attach the same local
  evidence without copying vectors or documents.
- **Compliance Pack** — collect audit procedure notes, control-mapping references, and
  release-readiness criteria as separate local pods, then attach the composed set to a
  review chat or Quality Intelligence run.

These examples use only local pods over the existing `capsules.db` store. The owner decision
of 2026-11-04 keeps Knowledge Pods local, with no sharing roadmap or sharing placeholders.
The creation dialog has no Access or Model use choice. Local pod storage does not imply
local model providers: the installation's central gateway configuration controls model routing.

Product vocabulary:

| Product vocabulary   | Meaning                                                                     | Current behavior                    |
| -------------------- | --------------------------------------------------------------------------- | ----------------------------------- |
| Local Knowledge Pod  | A pod backed by the local `capsules.db` store                               | Supported                           |
| Knowledge Pod Set    | A logical composition over existing local pods                              | Supported                           |
| Sealed Knowledge Pod | A pod whose reconstructive content follows the Local Knowledge store policy | Documented posture; no new UI badge |

Private local documents and project documentation fit the same product vocabulary by
changing the source, not the retrieval registry. Supported local pod sources include the
`folder`, `repository`, and `files` source kinds. Existing compatibility vocabulary for
unsupported pod variants does not advertise planned features or add choices to creation.

## Compatibility contract

The additive compatibility surface is:

- `KnowledgePodSummary` in `@oscharko-dev/keiko-contracts`.
- `listKnowledgePodSummaries()` in `@oscharko-dev/keiko-local-knowledge`.
- Optional `knowledgePods` fields on the BFF list responses when callers pass
  `includeKnowledgePods=1` or `knowledgePods=1`, returned alongside the existing
  `capsules` and `capsuleSets` fields.
- Primary Knowledge Pod list and selection surfaces request those opt-in summaries and
  prefer the summary display name for user-facing labels, so path-shaped or secret-shaped
  legacy display metadata falls back to redacted Knowledge Pod names.

This additive package and route direction follows
[ADR-0019](../adr/ADR-0019-modular-package-architecture.md): contract types live in
`keiko-contracts`, summary production reuses `keiko-local-knowledge`, and the BFF emits
only redacted contract-owned wire shapes.

The summary contract records compatibility explicitly:

- `compatibility.migrationRequired: false`
- `persistedStateRenamed: false`
- `compatibility.backingKind: "knowledge-capsule"` or `"capsule-set"`
- `governance.locationKind: "local"`
- `governance.sealingPosture: "local-store-policy"` for a standard local pod, or
  `"sealed-pod-policy"` when the model-use policy seals an operation
- `governance.policyPosture: "not-declared"` for a legacy or default pod, or `"policy-pack"`
  when an explicit model-use policy is present
- `governance.managedServiceDependency: false`

Opening Keiko after this change must not require reindexing, vector regeneration, store
repair, or a one-time migration. Existing Local Knowledge stores remain authoritative.

For task-ready Knowledge Pod Sets, `KnowledgePodSummary` also exposes an optional
`setReadiness` object on `kind: "pod-set"` summaries. It is derived from member pod
projections and contains only nonnegative counts plus closed reason codes: ready,
draft, degraded, unavailable, denied, indexing, stale, error, missing, and the safe
reasons that explain those buckets. It intentionally does not include member document
names, source roots, paths, endpoints, raw diagnostics, excerpts, or vector scores.

## Redacted evidence shape

Knowledge Pod summaries are designed for manifest-producing surfaces, release notes,
review ledgers, and UI selectors. They are body-free and path-safe by construction.

Allowed summary evidence:

- stable ids and safe display names;
- pod kind, legacy compatibility kind, readiness, and lifecycle;
- counts for documents, chunks, vectors, sources, and pod-set members;
- source kinds such as `folder`, `repository`, `files`, `policy`, `remote`,
  `federated`, `ephemeral`, or `unknown`;
- retrieval capability booleans and embedding identity metadata after safety checks;
- privacy flags that describe whether raw bodies, vectors, source paths, or diagnostics
  are included;
- governance posture fields for local/remote, sealed/policy, and managed-service status.

Forbidden summary evidence:

- document bodies, chunk text, excerpts, vectors, model prompts, model outputs, or raw
  diagnostics;
- absolute local paths, private home-directory paths, repository roots, URLs with query
  tokens, credentials, API keys, or PII;
- raw vector scores mixed across embedding spaces.

Unsafe display metadata is redacted before a summary is emitted. When redaction happens,
the mapper falls back to stable generic names such as `Knowledge Pod` or
`Knowledge Pod Set`.

Audit checklist:

- Validate every browser-facing summary with `validateKnowledgePodSummary()`.
- Confirm `privacy.rawContentExposed` and `privacy.privatePathsExposed` remain `false`.
- Confirm `compatibility.migrationRequired` and `compatibility.persistedStateRenamed`
  remain `false` for the initial release.
- Confirm source scope roots and document paths are represented only by source kind and
  counts, never by raw path strings.
- Confirm endpoint-like values with query tokens and secret-shaped strings are rejected
  or redacted before emission.

## Retrieval and score semantics

Knowledge Pods reuse the existing Local Knowledge retrieval and grounding path. A pod can
advertise lexical and vector availability, but it does not introduce a second retrieval
engine or a hosted retrieval service. Pod sets compose existing pods and do not duplicate
vectors.

Raw vector scores remain comparable only inside one embedding space, and two embedding spaces
are never combined in one answer: the [central model guard](#one-central-embedding-model)
refuses a Pod from another space. Retrieval across the admitted Pods must continue to use rank
fusion, metadata, and optional text-level reranking rather than direct score mixing.

Embedding-space governance adds a redacted profile layer over the existing
`EmbeddingModelIdentity` metadata. A summary may expose:

- `embeddingProfileKey` after evidence-safe validation;
- `embeddingCompatibilityStatus` as `same`, `unknown`, `incompatible`, `unavailable`,
  or `opaque`;
- `embeddingCompatibilityReason` as a closed Keiko-owned reason code;
- `reindexRecommended` when compatibility is unknown or incompatible;
- `queryEmbeddingAllowed` when policy allows semantic query embedding for the profile.

The profile reports `unknown` when legacy metadata lacks fields such as normalization,
instruction version or an embedding-space fingerprint. For Knowledge Pod answers, the
[central model guard](#one-central-embedding-model) decides admission before either
retrieval lane runs. It compares old indexes without an endpoint fingerprint by their
stored model ID. A Pod that fails that central check contributes neither keyword nor
vector results.

An admitted Knowledge Pod uses the active central model. Reciprocal rank fusion combines
the dense and keyword ranks. Raw vector scores are meaningful only within one embedding
space, as recorded in ADR-0036.

The retrieval diagnostics include redacted embedding lane evidence: lane id, participating
pod ids, vector count, dense candidate count, query-embedding participation, and a closed
lane status such as `searched`, `identity-incompatible`, `embedding-failed`, or
`no-vectors`. Lane ids are opaque and do not expose provider endpoints, source paths, raw
queries, vectors, or scores.

## Keiko's own assessment

A Knowledge Pod answer cites what the pod's sources say. A question about Keiko's own view, such as
"Which Java version do you suggest?" after the documents set none, gets a source-backed part and
then Keiko's own assessment. The chat shows the assessment apart from the cited text under the label
"Keiko's own assessment · not from the sources". The assessment is never cited or treated as
evidence (ADR-0144). The operator sets the policy in `keiko.config.json`:

```json
{ "groundedAnswers": { "ownAssessment": "disabled" } }
```

`allowed` is the default. `disabled` keeps answers to the sources only; a block the model writes
anyway is dropped. Any other value fails the configuration load. The Activity Log records each answer's outcome on `search.answer.assessed`
(sizes only, never the text).

## Project document formats

Chat can inspect an attached Pod through the existing managed MCP catalog. `knowledge.documents`
pages a document inventory, literal searches and source reads across the formats below; inventory
also names files whose extraction failed. It does not substitute a ranked excerpt set for the
document inventory. Overlapping Pod and Pod Set connections enumerate each document once. Every
read rechecks the attached scope, lifecycle and model-use policy, and revision-bound cursors refuse
changed sources. While a Pod is processed, a read, search, follow-up search or review keeps its
result as long as the documents it returns and the person's selection are unchanged; a search or
follow-up search then says that it is not complete. The inventory is bounded to 10,000 document descriptors and the existing complete
text reader to 4,000,000 characters per document; exclusions remain explicit.

### Follow-up search inside a turn

A pod answer is not one-shot. `knowledge.documents` view `retrieve` takes the model's own question
(`query`, up to 200 characters) and ranks passages of the attached Pods as the first answer does:
Keiko's hybrid retrieval, then the configured reranker unless a Pod refuses it. One result holds as many of the best passages as a grounded
answer is written from (at most 20), at least 8 where the reading model's window is small, and only
as many as fit its 50,000-byte result limit. The same words again return the next best passages. Each passage
comes with a stable `passageId`, the document name, its `documentScope` for a
following `read`, a page or section location, the passage as untrusted text, and `isNew`
when the turn has not seen it (#4799). A passage shortened to fit carries `shortened: true`.
Passages in documents beyond the whole-document limit can still be read by citation. Keiko reads
the indexed span with neighboring text for redaction and checks it again before returning it.
A passage whose excerpt cannot be shown safely carries
`sourceUnavailable: true` instead of `text` and has no `cite` number, because no excerpt of it
reached the model. The model can search again with other words as often as it needs. A turn (or
Coding run) has 24 searches as a runaway guard, every successful search names `remainingSearches`
(the `no-new-evidence` and `retrieval-budget-spent` refusals carry only `reason` and `nextStep`),
and two searches in a row that add no new passage end the follow-ups with the closed refusal
`no-new-evidence`; a spent budget refuses with `retrieval-budget-spent`. A search that finds nothing
answers `evidence: "none-found"`, the closed signal a later central "Ask Human" tool acts on; this
view never asks the person itself. Every successful search names its `retrievalMode`: `hybrid` when
all searched Pods were searched by meaning and words, `keyword-only` when none was searched by
meaning, `partly-keyword-only` when some were not. For the last two, `nextStep` says that passages
in other words may be missing, and an empty search never tells the model that the documents do not
contain the answer. When the attached documents changed while the search ran, it may
have missed one: the result then carries `coverage.searchComplete: false`, never `none-found`, asks
the model to search again, and an empty one does not count toward the two searches that end the
follow-ups. Every search uses the central embedding model and the pod guard
above, the same scope, policy and redaction as the other views, and keyword search alone when no
embedding model is configured. `knowledge.documents.operation` records `operation: "retrieve"` with
`newPassageCount`, `remainingSearchCount` and `retrievalMode`. When bounded citations reach the
model, it also records their `boundedPassageCount`. It records no query or passage text.

On the first search for a broad question, Chat asks the selected model for short search variants.
The original question and its deterministic parts always take priority. If the rewrite reaches
its 750 ms deadline, Chat searches those terms directly and skips the optional call for that
model on that connection for one minute. The next eligible question then tries again. Cancelling
a turn or receiving an earlier error leaves the next question eligible. The Activity Log records
the number of distinct searches in `search.knowledge-pod.ranked` as `queryVariantCount`, including
the original question and any deterministic parts.

A model without a knowledge tool turn (no verified tool calling) gets the same second chance in
plain text, as long as the chat asks Knowledge Pods only: with a folder connected beside them, an MCP
server switched on, or a Jira Pod or GitHub Pod bound, the turn needs tools, and such a model is
refused with the reason. Its answer prompt offers up to 2 further searches: a reply that is exactly one line
`SEARCH: <words>` makes Keiko run the same scoped hybrid retrieval with those words, without the
broad-query rewrite, put up to half a window of new passages in front of the earlier ones and ask
again, saying how many searches are left. A search that repeats an earlier one (case, spacing and
punctuation aside), finds no new passage or fails ends the searching, and the last request tells
the model to answer from what it has. A citation repair never carries the offer. A reply that is
still a search request is never shown as an answer: Keiko's own not-found notice stands instead.
`search.citations.reconciled` records the search count, the added passage count and the closed
outcome, never the search words.

When a document or review call refuses a stale continuation, changed source or no-longer-selected
document, Chat renders the canonical refusal in the selected UI language and explains how to restart
from the current Pod inventory. It never treats the refusal as a successful read, replays a call,
or displays arbitrary provider recovery instructions. The saved receipt retains this explanation
after reload. `knowledge.documents.operation` records the closed `sourceRefusal` reason without
document text, scope references or cursor values (#4405).

Before synthesis, each accepted Chat tool turn with selected Pods records one metadata inventory
page through that same managed tool, authority and cancellation path. The first model request
receives up to 20 document descriptors, the total count and any next cursor; the visible transcript
marks the call as runtime initiated. The inventory consumes the normal tool budget. If it exhausts
that budget, the turn returns a partial result without a model call. Larger inventories retain their
pagination and incomplete-coverage facts. This step reads no source text, runs no semantic review
and supplies no evidence for claims about document contents; further reads and reviews use explicit
tool calls.

`knowledge.requirements` retains the deterministic requirement and source acceptance-criterion
inventory. `knowledge.review` is a separate, explicit model call over one 6,000-character source
window, using the active Chat model and its existing turn budget and cancellation. Its output
reserve follows the model's canonical context profile, provider capacity and context fit; its
managed invocation uses the gateway's normal buffered bound without a second, shorter deadline.
A complete outer JSON code fence is normalized before strict schema and anchor validation;
partial responses, surrounding prose and multiple blocks remain invalid. It returns
source-anchored **proposals** for missed obligations, acceptance criteria, conflicts, omissions and
targeted questions. It never changes the source or silently turns a proposed criterion into an
original requirement. Successful reviews are cached by document text revision, model configuration
and content projection; no review runs during Pod connection or ordinary requirement paging.
Finding bodies have a bounded cache; separate bounded window coverage retains the fact that a
review completed after its cached body is evicted. The model's review is not proof of semantic
exhaustiveness, and an invalid, unavailable, truncated or unanchored review does not count as a
completed window. Body-free Activity Log evidence records each inventory, search, read and review.

Chat displays observed read gaps and incomplete requested reviews as a separate, localized result
notice. Server and browser use the same pure projection of the existing durable tool receipts;
streaming, cancellation, failed turns and reload retain those receipts. A complete document
inventory does not request a semantic review, and the review denominator includes only documents
explicitly requested for review. The application does not append an English coverage footer to the
model's answer. As with existing grounded-answer notices, copying the answer copies its text;
the result notice remains a separate part of the turn.

A pod indexes the text of Word (`.docx`), Excel (`.xlsx`), CSV, PowerPoint (`.pptx`) and PDF
files, with the source location a citation points at: the paragraph or sheet row, the slide
(`Slide N: <title>`, including table rows, chart and SmartArt text, and speaker notes) or the page.
Images and other embedded objects are not read. Picture files are recognized only when a local
Tesseract is configured (`KEIKO_LOCAL_KNOWLEDGE_OCR_ENGINE=tesseract`). Tesseract reads no PDF
files, so scanned PDF pages are not recognized.

A PDF stores glyph runs, not paragraphs, so its pages are rebuilt from the layout: reading order
of rows, columns and table cells, the paragraph a wrapped line belongs to, also across a page
break, list items, headings as sections, and page headers and footers a document repeats are
removed with a count. Where the layout gives no evidence, a line stays a line.

Every format follows one block rule in the stored text: a blank line ends a block, and only the
items of one list and the rows of one table stay on adjacent lines. Retrieval and the requirement
inventory rely on this rule, so a new or changed parser has to keep it.

Content a person does not see is reported, never silently dropped or passed off as visible: hidden
Word text, unfilled placeholders and HTML marked `hidden` or `display:none` are excluded with a
count, Word comments are not indexed with a count, and hidden Excel sheets, rows and columns and
hidden slides stay indexed with a count.

A repeated page line whose only change is a page counter (`Seite 3 von 12`, `Page 3`) counts as the
same page furniture; a line whose number changes without a page word stays document text. JSON
records keep their nested fields and exact number spellings within one object budget. CSV, Excel and
the other formats share one parse deadline per document, and every Office container, Excel included,
passes the same ZIP controls.

The stored text is what a parser made of a file, so a refresh reads an unchanged file again when
its parser has changed since and records `PARSER_VERSION_CHANGED`. A repaired parser therefore
reaches existing pods without touching the files.

A file the parser cannot accept is named by a closed reason. A recognition attempt can also report
which pages it could read and keep that partial coverage.

| Condition                                                                              | Diagnostic code                                                                       |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Protected Word, Excel or PowerPoint file, or an old Office format under a current name | `ENCRYPTED_DOCUMENT`                                                                  |
| PDF protected by a password, a certificate or an unknown method                        | `ENCRYPTED_PDF`                                                                       |
| Corrupt, truncated or empty file; unsupported structure                                | `MALFORMED_INPUT`                                                                     |
| File larger than the parser byte limit                                                 | `OVERSIZED_FILE`                                                                      |
| Recognition not configured, input refused, engine failed, or recognition timed out     | `OCR_CAPABILITY_UNAVAILABLE`, `OCR_INPUT_REFUSED`, `OCR_ENGINE_FAILED`, `OCR_TIMEOUT` |

A password-protected Office file is not a ZIP package: Office wraps it in an OLE2 compound file
(signature `D0 CF 11 E0 A1 B1 1A E1`), which the shared OOXML reader recognizes before it opens
the archive. Files of the old Office formats have the same signature. Save an unprotected copy in a
current format and reindex it. The diagnostic message is fixed text; it
never carries the file name, path or content.

## Model-use policy

Knowledge Pods carry an additive `modelUsePolicy` contract that resolves to a body-free
operation matrix. The ordinary creation dialog submits only `{ displayName }`; the existing
server-side create handler supplies `standard`. An indexed pod can then use the installation's
configured embedding, reranking and answer models without a per-pod settings step. Model
selection and routing remain in the central gateway configuration. These providers may be
local or external; the location of the pod store does not determine provider locality.

API and connector create requests that omit the policy receive the same `standard` default.
When you connect a source, a typed path that names one file (in Add documents or through the API)
becomes a source with that file only. A typed path with include or exclude globs stays a folder
source, and a repository source is not converted: a path that names one file is refused there. A
path that does not exist, or that Keiko cannot look up, is refused with "Source path does
not exist or is not accessible."
Existing explicit policies and their enforcement remain supported. Legacy persisted rows
without an explicit policy resolve as `sealed-local`; removing the creation choices does
not change those rows or relax their guards. Containment, authentication and body-free audit
evidence are unchanged.

The sealed-local default denies:

- external embedding generation for indexing and query-time dense retrieval;
- external reranking over pod excerpts;
- answer synthesis and raw-content release to a model context.

It allows local embeddings, local reranking, and redacted evidence persistence so future
local-only implementations can reuse the same contract without relaxing the boundary.
When a capsule set or hybrid grounded answer combines multiple pods, deny wins per
operation. A single sealed pod disables shared external reranking for the combined
candidate set to avoid leaking sealed excerpts through a cross-source reranker.

Sealed-local also denies `rawContentRelease`, and that single operation gates both
retrieval lanes: the dense lane's per-capsule policy check and the lexical/BM25 lane's
`collectLexicalCandidatesForCapsule` check both key off it. Combined with `localEmbeddings`
having no runtime consumer today (it is reserved forward-compatible surface, like
`localReranking` above), a sealed-local pod out of the box is **not searchable or citable
at all** — neither dense nor lexical evidence is ever surfaced, even for a purely local
query that never leaves the device. This is a maximally conservative default, not a
partial one: "locally searchable, not externally released" requires an explicit `custom`
policy with `rawContentRelease: "allow"` (see the `standardPodModelUsePolicy()` preset for
the fully-open comparison and the custom-policy composition test in
`scoped-vector-search.test.ts`), not the `sealed-local` preset.

Policy denial is surfaced through closed reason codes only. Indexing emits
`POLICY_DENIED`; retrieval diagnostics use `policy-denied` lanes; grounded answers and
retrieval activity render denied or degraded pod states with `local-only` and `sealed`
modes. These projections do not include source text, excerpts, model prompts, provider
endpoints, or raw diagnostics.

Semantic reranker diagnostics follow the same rule. The browser-facing
`GroundedRerankerDiagnostics` object carries only a closed status, a closed mode
(`none`, `local-only`, or `provider-backed`), candidate/document/kept counts, optional
latency, and a closed failure kind such as `not-configured`, `policy-denied`, `timeout`,
`transport`, or `invalid-response`. It must not contain the user query, candidate
excerpts, provider payloads, endpoints, credentials, paths, or free-form error text.
If a reranker is not configured, denied by policy, unavailable, times out, throws, or
returns an invalid mapping, Keiko preserves the fused retrieval order and records the
redacted no-op/degraded diagnostics instead of failing the grounded answer.
A reranker that leaves a call unanswered until its deadline is not asked again for five minutes, so
it holds one answer and not every one after it; those answers keep the fused order. After the pause
one call asks it again. The readiness check asks it at any time, and an answer ends the pause.

During that pause the Knowledge Pod reference reranker skips reading and preparing excerpts.
For a configured Pod reranker, `candidateCount` is the bounded pool considered for the provider,
`documentCount` counts the excerpts prepared for a request, and `keptCount` counts the passages the
selection returns. A paused provider can therefore show 64 candidates, zero documents and 16 kept
in the original order. Delivery to the provider is a separate step. A disabled or policy-denied
reranker reports the initial candidate count and zero prepared documents.
The reported `latencyMs` measures transport, including admission to the gateway spend budget.
The Activity Log operation duration includes local preparation and final selection too. Both
measurements cover only the ranking stage.

When the search model does not answer a question, the Pod is searched by keywords only. The answer
says so with a calm notice that leads to Settings → Models.

Three clarifications on the current behavior:

- `mode: "local-only"` on a policy-denied result does not mean a local reranker executed.
  Keiko ships no local reranker yet, so a sealed or reranking-denied pod falls back to a
  redacted no-op that preserves the fused retrieval order — this is a policy denial,
  reported via the `policy-denied` reason code, not a degradation. The `localReranking`
  policy operation is reserved forward-compatible surface for a future local reranker and
  has no runtime consumer today; only `externalReranking` currently gates the provider
  call.
- A reranker that is simply not configured is a fully-supported state, though not always the
  default one: Gateway Setup discovers the rerank models the gateway hosts (a declared
  `mode: "rerank"`, or an id that names one, such as `bge-reranker-v2-m3`) and wires the first
  that passes a live two-document probe as the retrieval reranker, unless a reranker is already
  configured. On such a gateway reranking is active after setup; `not-configured` remains the
  state when the gateway hosts no reranker or none passes the probe. It is reported as
  `status: "disabled"` with failure kind `not-configured` and is treated as an ordinary searched
  pod, not a degraded one, on both the single-scope and hybrid grounding paths. Only genuine
  failures (unavailable, timeout, transport, invalid-response) degrade the pod activity row.
- The reranker speaks the Cohere rerank shape by default (`POST {baseUrl}/rerank` with
  `documents` and `top_n`, answered by `results[]`), which LiteLLM, vLLM, llama.cpp, Jina, Infinity
  and Cohere serve. A Hugging Face Text Embeddings Inference endpoint needs `reranker.api: "tei"`
  (or `KEIKO_RERANKER_API=tei`): `texts` in, a bare `[{ index, score }]` array out. Any other
  response shape is `invalid-response` and keeps the fused order (#4821).
- Reranker input is bounded by the grounding budgets. On the Knowledge Pod path a configured
  reranker judges up to `maxRerankCandidates` fused passages (default 64, ceiling 100, never
  fewer than `maxPromptReferences`), each cut to `maxExcerptChars`, and the answer keeps the
  reranker's best `maxPromptReferences`. The pool is wider than the answer so the reranker can
  bring a passage that fusion ranked lower into the answer (#4821). Without a reranker the answer
  keeps the first `maxPromptReferences` passages in fused order. The connector+folder hybrid path additionally applies `hybridMaxCandidates` and
  `hybridMaxExcerptBytes` to bound its pre-fusion RRF candidate pool.

### A passage reaches the model whole

Indexing cuts a long text into passages of at most 2,048 characters. A short unit stays one passage,
which padded text can make longer, up to 12,288 characters with the default token estimator. The reranker, the answer
and a follow-up search are handed the whole passage (`maxExcerptChars`, default 12,288).

Passages are shortened only where they do not fit (a small model window, a configured
`maxExcerptChars`, the size limit of a tool result), all to one length:

- A grounded answer cuts its passages down to 900 characters at the least, and only then keeps fewer
  passages. The Activity Log line `search.prompt.window-fitted` records the length
  (`passageCharsLimit`).
- A follow-up search counts the passages actually in the page against about a quarter of the window
  and the result's byte limit. The regular fitting floor is 1,200 characters per passage.
  `knowledge.documents.operation` records the number shortened as `shortenedPassageCount`.

Keiko marks a shortened passage when it cuts the text and tells the model that the omitted text
may hold the answer. Chat shows a notice when a source-backed answer uses shortened passages.
When Chat replaces a plain refusal, it explains that the full documents may still hold the answer.
Coding receives the shortened flag. The tool description tells the model when to read the document.

### One central embedding model

Every Knowledge Pod question is embedded with ONE central embedding model (#4821). There is no
per-pod embedding model or reranker, and the Create dialog still asks only for a name.

#### Configured and active model

The Model Gateway configuration names the central model with
`retrieval.embeddingModelId`; without it, the first embedding model in the preferred order
(cheapest cost class first, the configured order breaking ties) is central. The knowledge store
records the model its pods actually use, the **active** model. The first time a store with pods is
asked, it adopts the model most of its pods were indexed with, so an upgrade never re-points
existing pods. A store with no pods simply follows the configured model. After that, only a
completed change moves the active model: editing the configuration never re-points the query model
on its own.

#### Index guard

Questions are embedded with the active model while it is still configured,
otherwise with the configured one. Retrieval refuses, as a whole, any pod whose index was built with
another model or through another endpoint: neither its dense lane nor its keyword lane contributes,
no question vector is requested for it, its embedding lane reports `identity-incompatible`, and a
question to such pods alone answers with the `incompatible-embedding-identity` re-index state.
Chat names the refused pods with evidence-safe labels, including when another pod can answer. The
**Open Knowledge Pods** action brings the overview forward so the person can choose and confirm
processing again. When a question reaches more Pods than the activity panel can list, it shows
Pods that need processing first and counts any further refusals. Each refusal records the pod
digest, refusal reason and affected count in the Activity Log. Two embedding spaces are never
combined in one answer. Pod health names the cause:
`pinned-model-not-central` when the pod's model is configured but is not the active one,
`gateway-provider-mismatch` when the model id still matches but its endpoint changed,
`pinned-model-not-configured` when the pod's model is no longer configured at all, and
`configured-model-not-embedding` when it is configured but is not an embedding model. A full
re-embed moves it onto the active model.
Pod health also reports `gateway-config-missing` and `no-current-embedding-model` when there is no
model to compare with. The pod page says each of these causes in words, never as its code.
Apart from the model, pod health also reports, among other things, the pod's lifecycle state, whether it still
answers while it is processed, the failed, skipped, unsupported and partly covered documents, the
reasons a format is unsupported, stale reasons, documents that can resume and an interrupted run that
can be recovered. New pods, including connector
pods, bind only the active model after its own preflight, never another configured model in its
place; while the active model has left the configuration and the change is unfinished, a new pod is
refused with a message that points to the Knowledge Pods hub. Pods indexed before the endpoint
fingerprint existed are compared by model id alone, so a changed endpoint is not detected for them.

#### Choosing and changing the model

Choose the search model in **Settings → Models**.
The confirmation shows how many Knowledge Pods and documents are affected. Cancel keeps the
configured model and the existing indexes. Confirm saves the target. For a store with Pods, the
Knowledge Pods hub then names the active model and the target and asks what to do with every Pod.
Choose whether to process each Pod again, delete it, or leave it as it is. Start becomes available
when each Pod has a choice. Deletion requires its own acknowledgement of exactly the selected Pods.

The chosen pods are re-embedded with the new model into a separate shadow table while the old
vectors keep answering. When every chosen pod is complete, one transaction moves them all onto the
new model and makes it active: a question sees either the old model everywhere or the new one
everywhere. Pods left as they are keep their old index. After cutover, the guard refuses those
Pods until they are processed again with the active model. The action in Chat opens the Knowledge
Pods hub, where the person confirms the repair. A Pod whose indexed text changes during or
after embedding rejoins the same run for up to three rounds. A provider refusal keeps its own
reason and requires another start by the person. A Pod that keeps changing at the limit fails with
`changed-during-migration`. A pod deleted meanwhile leaves the change without ending it; a pod
created meanwhile joins it. Stopping the change drops the shadow work, and so does **Discard this
change** for a run that ended. A failed or interrupted run keeps it: a new start with the same model
and connection keeps the finished passages and sends only the rest, while another model or
connection starts over, and so does leaving a pod as it is for that pod. The hub promises to
continue only in the first case. Either way the old model and every old index stay in service. A
second start while one runs is refused. Every run has its own id, and Stop names it, so a stop that
arrives late never ends the run that followed.

At server startup Keiko resumes a confirmed change that was running when the server stopped.
It checks the configured endpoint and verifies the recorded embedding space before sending passages.
Ready Pods keep their shadow rows. The runner continues pending and interrupted work and retries
unexpected failures in the lost round. A provider refusal still needs another start by the person.
An ended run, missing choices, an older record without a confirmed start
or a changed embedding space requires a new confirmation. If every Pod was deleted before the
interruption, startup completes the switch once. Reading the panel leaves the record alone.

The status reports the recorded start time in Unix milliseconds, the run state and the last closed
error category while the change remains open. Model details include the adapter family and known
dimensions and metric. The run names its own verified target. Counts cover all Pods, with work and
document totals restricted to the Pods chosen for processing. The cutover flag previews readiness
at the time of the read. The publication transaction checks each Pod and the shadow vectors again.

The start is bound to the model the dialog showed: the status names the target with a revision over
the model and its connection, and a start whose revision no longer matches is refused, so the dialog
asks again. Stored text goes only to the endpoint
the start verified; if the configuration moves the model to another endpoint, the run stops and the
pods wait for a new start. A pod whose settings do not allow sending its content to an embedding
model is never re-indexed by the change: the dialog does not offer to process it, and a run that
meets one fails it with that reason, exactly as ordinary indexing refuses it.

Opening the store repairs an unreadable active model record from the saved activation or from
its surviving model identity. A store with pods and no verified model identity keeps the index
unavailable until the active record can be restored. An unreadable record of an open change
discards that change and its unused shadow index. The active index stays available and the hub
offers the change again. These outcomes use `knowledge.store.search-model-record-repair`.

#### Processing one pod

A full rebuild reads every file again from its beginning, an unchanged one included, and cuts and
embeds it anew. A full re-embed renews the vectors from the stored text and reads only files that
changed. `indexing.job.started` tells the two apart (`rereadUnchanged`).

A run that also moves the pod onto another search model has embedded every stored text before it reads
the files. A passage that then comes out at the same place with the same text keeps that vector and is
not sent a second time, whatever the size of the document. A passage is sent again when its text or
its place in the document changed, also when it is cut differently or contextual retrieval gives it
another context. So is every passage of a document in which the new model refused a text, and all
passages when the model answers from another vector space than during the move.
`indexing.document.embedded` counts the vectors that were kept (`reusedVectorCount`).
When a large document is processed again on the same verified search model, a passage whose
indexed text and position still match can keep its previous vector. A full rebuild on the same
model generates fresh vectors.

Process now, a refresh of changed files, a full re-embed and a full rebuild
move a pod that is still on another model onto the active one. The replacement index is built beside
the old one, and the pod changes its model only together with the new index, in one transaction
(`indexing.pod.model-replaced`). A run that is stopped or fails before that transaction leaves the pod
on its old model and its old index; after it, the run goes on with the documents and the pod stays on
the new model. A run leaves it on the old one as well when its model was chosen before another change
of the central model completed (`SEARCH_MODEL_CHANGED`). A text the new model rejects as input (HTTP 400, 413 or 422) does not hold the pod back:
its document is left out, and the run records that document as failed. A rejected key, a missing model,
an unreadable answer, more than five refused documents in a row or a refusal of most documents ends the run, and
the pod keeps the index it has. The
one exception is a pod whose stored text cannot be read any more: its old index is dropped and the run
extracts the documents again. A connector sync that fetched none of them has nothing to extract: the
pod is then `stale`, not `ready`, and needs processing until a sync has read its items again. The same holds for
a pod whose only documents with text could not be indexed: a succeeded run does not make it `ready`. A pod whose only source is a
Jira or Confluence connection has no folder a run could read: the interface offers it Start sync in
place of Process now, Try again and Continue. A direct full rebuild or full re-embed of a
connector-only Pod answers HTTP 409 with guidance to use Sync and preserves the existing index.
Sync indexes the passages without generating retrieval context. Technical details explain this
limit in place of the retrieval controls. A contextual retrieval PATCH returns HTTP 409 before
saving any field. Stored preferences stay on record while only Sync fills the Pod. They and the
environment default contribute no rebuild prompts during that time. A
running Sync can be paused from the hub or the Pod page after a window reload or a switch to an
already open window. Both views get the active job for the current Pod connection from the server
and confirm the same job before showing Pause. A change of
the central model never cuts over a pod that a processing run
is writing: it waits for that run, and the status names the waiting pod. A Jira or Confluence sync
moves an older pod to the current search model when it commits a replacement index. It can reuse
the stored text of unchanged items to build the new vectors. Refreshing an HTML manual keeps the
pod's pinned search model. Changing the search model in the Knowledge Pods hub can move a manual pod.

An approved source can be moved to another root while its published index remains available.
Processing the source reads from the new root and publishes each completed replacement.
Removing a source clears its stored progress, including a run left behind by a stopped process.
A live writer still has to finish or be paused before the person can remove its documents.
For a Jira or Confluence Pod, **Remove documents** clears the indexed items and keeps the
approved scope. Start sync can then refill the Pod.

#### One run per pod

A pod is processed by one run at a time. While a run that was started with Process now, Refresh, a
rebuild, Continue or the repair after an update holds the pod, another one of these is refused, also
before the first run has a job row. The routes answer 409, and `indexing.start.refused` names the
reason. Pausing a run that has its job row interrupts exactly that run.

A sync of a connected source and the refresh of a manual are not refused this way. They and the runs
above hold the pod in turn: the later one waits until the earlier one has ended;
`indexing.job.received` is written before the wait.

#### Answers while a pod is processed

A pod with a complete compatible index keeps answering in Chat, in project search and in the tools
while its documents are processed again. Each document's previous version stays searchable until
the replacement's text, passages and vectors can be published together in one transaction.
The summary and the pod page carry `answersWhileIndexing` while that index is available.

After an interrupted run, the pod answers from the previous complete index when it is still usable.
It becomes `ready` if that index is available and the interrupted run cannot continue. If a source
check was interrupted and the result could not be verified, the pod waits for that source to be
checked again before it answers. A pod also waits for processing if its first index is incomplete
or its previous index was dropped.

A pod on another model stays refused by the index guard until its replacement index is in service.

#### While the search model answers

After ten seconds the processing row shows how long the oldest outstanding embedding request
has waited. A new request has its own clock. Completion, failure and cancellation clear the wait.
The next poll restores the ordinary document progress and estimate. The count excludes time
spent reading documents or waiting between retries.

#### A document that cannot be read

Such a document fails alone. The run records it, continues with the next document
and settles; only a failure of the whole source ends the run. The same internal error in five documents
in a row ends the run as well. A changed document that recognition refuses before reading any text
keeps its previous text and vectors. A large PDF keeps its previous reading while the new pages are
read in a staging store. A failed or stopped read does not publish those pages.
The read counts a process exit against the same bytes and reader. A new page or passage gives back
those retries when the next run really resumes beyond it. Staged pages and passages disappear
when the process exits, so they cannot return retries. Pause, Cancel and closing Keiko preserve the
prior count. A read that finishes, changed bytes or a newer reader start a fresh count.

A partial read of different bytes may replace an earlier partial reading. A temporary engine problem
keeps an earlier complete reading until the changed file can be read. For identical bytes, a retry
keeps every page it could read before. A refused page stays eligible for the next update. A successful
reading of a changed file can establish that it has no text. On a first read, an engine failure or
deadline fails the document. An engine that is absent or cannot accept the input records that cause
without publishing any text. Earlier unsupported or partially recognized files are checked on the
next update.

Tesseract recognizes raster images. Keiko does not rasterize PDF pages for Tesseract. A PDF's text
layer can still be extracted, and a refused replacement keeps the previous reading.
A file that is protected now or in an old Office format, that the workspace policy withholds, or that leads out of the
source loses its previous reading. A file the system does not let Keiko open keeps its
text, because a lock or a missing network drive looks the same. A file that disappears during
enumeration waits for a complete later scan before it is considered deleted. In a repository pod,
the indexing walk can preserve a file that the earlier fingerprint scan missed.
A confirmed deletion still leaves the pod when another document in the source fails to index. A transient
manual-page or connector-item failure keeps the last indexed reading. A confirmed withdrawal
removes the affected reading. A progressive page write that fails leaves the last committed
checkpoint available for Continue. The Activity Log gives the store's own result
(`SQLITE_<result>`) when it supplies one.

Changing only the reranker needs no re-index and applies to every pod at once.

The gateway configuration names the central embedding model next to the existing central
reranker. `embeddingModelId` must name a configured provider; a configuration that names none
fails to load:

```json
{
  "retrieval": { "embeddingModelId": "qwen3-embedding-8b" }
}
```

### Embedding many short documents together

Indexing embeds the chunks of several documents in one call when the gateway's transport accepts an
array of inputs (#4780). Chunked documents wait until the indexing batch size (64 chunks by default)
is reached, the source ends, or a large page-windowed document needs the gateway; they are then
embedded together, in discovery order, with the embedding batcher's item, character and token caps
still in force. A document larger than the batch is embedded on its own as before, and a scalar
transport keeps one document per flush. Each document is still finalized on its own.

Document outcomes can arrive in a different order. A later unchanged file, skip or extraction
failure can be reported while an earlier document waits for embedding. Match events by job and
document ID where supplied. Discovery and early failures may identify a source and relative path.
The job's final event closes the stream.

If a shared call fails deterministically, every document it left incomplete is embedded alone, so only the
document whose input is refused fails. `INCOMPATIBLE_EMBEDDING_IDENTITY` fails every document of the
group and is not retried per document; a cancellation of the shared call is batch-wide too, but
settles nothing (each document gets its pre-run state back). A cancellation during the retries alone
keeps the documents already stored; only the documents not yet settled get their pre-run state back.
If the shared call fails only transiently, each document it left incomplete fails, but the failed
call advances the outage breaker once, not once per document; all of them are settled and reported
before the breaker ends the run. One rule (`gateway-evidence.ts`) says what the breaker counts, for
shared calls, documents embedded alone and large page-windowed documents. A call answered in full,
or refused with a deterministic error, ends the streak. A call that fails only transiently counts as
unanswered if it returned vectors for half of its chunks or fewer; if it returned more, it neither
ends nor lengthens the streak, so a gateway that answers most of the work is not given up on. A
shared call is judged by the chunks of all its documents together, so a short document that got
nothing from a mostly answered call changes nothing. A shared call that still answered one document
in full ends the streak first.
`consecutiveTransientEmbedFailures` on `indexing.document.failed` shows the count.
Cancellation and every early end give waiting documents their pre-run state back.
`indexing.document.embedding-started` records `flushDocumentCount`, `flushChunkCount` and
`isolationRetry` for a shared flush.

## Retrieval activity projection

Grounded local-knowledge and hybrid answers may include a `retrievalActivity` object.
The object is an additive, browser-safe projection owned by
`KnowledgePodRetrievalActivity` in `@oscharko-dev/keiko-contracts`; callers that do not
understand it can ignore the field without changing answer content, citations, or
context-pack behavior.

The projection answers a narrow question: which selected Knowledge Pods were searched,
skipped, degraded, denied, unavailable, or not selected for answer context. It is not a
new retrieval engine, evidence store, or manifest format. The server assembles activity
from existing Local Knowledge retrieval diagnostics, selected references, grounded
citations, reranker diagnostics, capsule lifecycle state, and redacted Knowledge Pod
summary counts.

Allowed activity evidence:

- pod id, pod kind, safe display name, safe source ids, and counts;
- state, mode, and reason-code enums owned by `keiko-contracts`;
- dense, lexical, and fused candidate counts;
- selected reference and cited-evidence counts;
- privacy flags that must keep raw content, raw query text, private paths, and direct
  vector score comparisons disabled.

Forbidden activity evidence:

- raw user query text, prompt text, model output beyond the normal answer, source
  bodies, excerpts, vectors, absolute paths, provider endpoints, tokens, API keys, or
  PII-like display metadata;
- raw per-document vector scores or any direct cross-space score comparison;
- provider-specific diagnostic blobs that are not normalized into Keiko-owned reason
  codes.

Current local activity modes are `local-only`, `lexical`, `vector`, `hybrid`, and
`reranked`. `sealed`, `remote`, and `federated` remain reserved compatibility values in the
contract; they do not represent supported remote retrieval or a sharing roadmap.

Server consumers must validate every emitted activity object with
`validateKnowledgePodRetrievalActivity()`. UI consumers should render only the supplied
safe counts and labels. If activity is absent, an answer remains valid and the existing
grounded-evidence disclosure is still canonical.

When a grounded answer is persisted in the UI message store, `retrievalActivity` remains
answer metadata rather than a separate evidence manifest. The store validates the activity
on write and again on read; malformed or unsafe stored metadata is rejected instead of
being silently dropped. Canonical operator evidence still lives in the existing context
packs, retrieval diagnostics, and redacted evidence manifests.

## Everyday GitHub work in Chat

Select the GitHub Pod in the Chat’s connector menu. Ask for issue or PR details, search its
repositories for issues, pull requests or code, or inspect branches, commit history and comparisons.
GitHub is read through tools: while a GitHub Pod is selected, a model without current verified tool
calling is refused with the reason, whatever else the Chat is connected to. Choose another model,
check this one in Settings > Models, or switch the GitHub Pod off. A named repository must belong to this Pod. A search without a repository can continue across
the set; each result page identifies the repository it came from.
If the selected GitHub Pod could not be prepared for the turn, Keiko marks that source as unread at
the start of the answer. The other connected sources can still be used.

In **Ask for approval** and **Supervised workspace**, Chat shows the repository and proposed
arguments before changing an issue, pull request, branch or review thread. In **Full access**, Chat
can execute the exact change requested within the current repository scope. If it needs a decision
about proposed fields, it shows the same approval card. The provider reads each write back from
GitHub. An explicit merge request such as
`Squash merge pull request #42 in example/project` always shows a separate approval with the head,
base and strategy. A blocked or uncertain operation is shown in its result card. If you decline
a change, a review or a reply, it stays declined for the rest of that Chat turn: Chat shows no
second card for that exact change (the same operation with the same details) and reports that
nothing was changed. A different change, on that item or another, still gets its own card.

Every refused write tells the model whether GitHub changed and what it may do next. When a pull
request or its base branch moves after you confirmed a merge, nothing is merged and the model
reports the change instead of asking for the merge again; you ask again in a new message.

When an issue update needs approval and replaces labels, assignees or a milestone, the card lists each
removal. For a milestone it includes GitHub's number and the available title. A label or
assignee name that resembles a credential needs review on GitHub. Keiko reads the current
values again before submitting the update. GitHub's issue update has no version precondition,
so someone can still change a field between that read and the update.

Before deleting a branch, Chat checks its current commit and counts the open pull requests that
use it as their source. If approval is required, the card shows the count and commit. Chat
refuses to delete the default branch, a protected branch or the target of an open pull request.
It checks the branch and affected pull requests again before dispatch. GitHub's reference deletion endpoint has no expected-commit parameter, so a change made
between that last check and GitHub's deletion can still race the request.

When verifying issue and pull request titles, Keiko ignores surrounding whitespace and preserves
internal whitespace and Unicode code points. For descriptions and comments it compares the native
text after converting CRLF line endings to LF. Spaces and tabs, final newlines and Unicode
code-point sequences remain significant, including within inline code.
An explicit empty description may read back as `null`. If GitHub omits an expected field or
returns different content, Chat reports an uncertain outcome and does not repeat the write.

To link a Jira issue to a PR, select both Pods, paste the two links into the same message and ask
to link them in both systems. Keiko verifies the Jira issue and the selected repository's PR before
showing the Jira remote-link confirmation. After you approve it and Jira returns the exact link,
Chat requests the PR comment under the selected access mode. Declining the Jira action ends the
sequence. If you decline a PR comment confirmation, the verified Jira link remains available.

## Local-only scope

Knowledge Pod indexes and state remain local. Remote, federated, ephemeral, shared,
hosted and managed-service pod variants are not offered, and sharing is not on the product
roadmap (owner decision, 2026-11-04). Do not expose Coming soon placeholders for them.
Existing reserved contract values remain compatibility data, not feature promises.
This storage scope does not change supported source connectors or the centrally configured
model providers. Existing model-use policy, source containment and redacted audit boundaries
continue to apply.

Future internal rename or migration work must be its own reviewed issue. It needs an
ADR when it changes persisted state, route contracts, evidence semantics, retrieval
ownership, or package direction. It must also include a rollback and compatibility
plan before any `capsule` storage term is renamed.

## Release impact and limits

Advisory release-note categories for the release owner to encode in governed
[ADR-0099](../adr/ADR-0099-governed-in-app-updates-and-release-impact-contract.md)
metadata are `improvements` for terminology and activity transparency,
`state-or-compatibility-changes` for additive browser-safe contracts, and `ui-polish`
for visible copy updates. Priority is high when a change affects primary Local
Knowledge selection language or grounded-answer evidence disclosure. The structured
release-impact catalog remains the authoritative release source once release-owner
review evidence is recorded; pending entries must not be added if they would make the
machine-checked catalog fail before release-owner approval exists.

Known limits:

- Existing API discriminants and route parameters still use `capsule` and
  `capsule-set` for compatibility.
- Only local pod storage and retrieval are offered; there is no sharing roadmap.
- Remote, hosted, managed-service, policy-pack, federated and ephemeral pod retrieval
  are not implemented; retained compatibility vocabulary is not a planned-feature list.
- No persisted Local Knowledge migration is performed.
- Linux CI remains authoritative for release evidence when platform-specific bundle
  fingerprints differ from a local developer machine.

## Verification anchors

The Knowledge Pod compatibility and redaction behavior is covered by:

- `packages/keiko-contracts/src/local-knowledge-pods.test.ts`
- `packages/keiko-contracts/src/local-knowledge-embedding-profiles.test.ts`
- `packages/keiko-contracts/src/local-knowledge-retrieval-activity.test.ts`
- `packages/keiko-local-knowledge/src/knowledge-pods.test.ts`
- `packages/keiko-local-knowledge/src/retrieval/scoped-vector-search.test.ts`
- `packages/keiko-server/src/local-knowledge-grounded-qa.rescue.test.ts`
- `packages/keiko-server/src/grounded-qa-hybrid.test.ts`
- `packages/keiko-server/src/local-knowledge-handlers.test.ts`
- `packages/keiko-ui/src/app/components/desktop/GroundedAnswer.test.tsx`
- `packages/keiko-ui/src/app/components/desktop/GroundedAnswer.a11y.test.tsx`
- `packages/keiko-ui/src/app/local-knowledge/connector-graph.test.tsx`
- `packages/keiko-ui/src/app/local-knowledge/capsule-set-compose.test.tsx`
- `packages/keiko-ui/src/app/components/desktop/widgets/cards/ConnectorPickerWidget.test.tsx`
- `packages/keiko-ui/src/app/components/desktop/widgets/quality-intelligence/RunLauncher.test.tsx`

The older capsule tests remain relevant because they pin the persisted state and API
backward-compatibility that Knowledge Pods intentionally preserve.

The task-ready Knowledge Pod Set rollout is tracked in
[`knowledge-pod-sets-ledger.md`](knowledge-pod-sets-ledger.md).

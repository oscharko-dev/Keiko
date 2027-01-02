# Activity Log operation notes

Detailed, per-surface notes on what individual Activity Log operations record and the product
behaviour they make reconstructable. These notes moved out of [`AGENTS.md`](../../AGENTS.md) §8 on
2026-11-23 without content changes. AGENTS.md states the rules every change must follow in short
form; this page keeps their long form (references such as "§7" point to AGENTS.md) and the
specifics of each surface.

The authoritative machine contract for every operation is its typed registration and the generated
[`op-catalog.generated.json`](op-catalog.generated.json); the design decisions are in
[ADR-0173](../adr/ADR-0173-server-activity-log-v2-machine-reconstruction-contract.md). When code and
this page disagree, the code and the catalog win: repair this page in the same change.

## Activity Log rules: long form

The full text of the AGENTS.md §8 introduction and the Rule 1 bullets it states in short form.

Keiko's activity log (the segments in `<stateDir>/logs/`, governed by
[ADR-0173](../adr/ADR-0173-server-activity-log-v2-machine-reconstruction-contract.md) and
described in [`docs/observability/`](README.md)) is a **machine-reconstruction
contract**: a customer's log file must let an agent rebuild a defect 1:1 without access to the
machine it happened on. That contract only holds if every change keeps it true, so the two rules
below apply to **every** change to product runtime behaviour — feature, enhancement, refactor,
fix, migration, connector, UI surface — in every autonomy mode, with no exceptions and no "too
small to log". (Repository tooling under `scripts/` is not product runtime; it keeps its
deterministic `PASS`/`FAIL` output. Everything that runs inside the product is in scope.)

Received support reports must pass the canonical offline validator before any renderer or agent
uses them. Export contains only the closed private incident and registered causal events, with
embedded integrity and explicit insufficiency; no raw logs, inclusion flags or sidecars. Use the
[controlled support workspace guide](support-workspace.md). Matching historical
registries are repository-owned, never report-supplied (ADR-0173 D8/D9).

The behaviour you add or change must leave body-free evidence in the activity log, built on the
system that exists, never beside it:

- **Emit through the owning layer's existing port.** On the server: `ServerLogSink` /
  `ServerLogEvent` ([`server-log.ts`](../../packages/keiko-activity-log/src/server-log.ts)) for
  activity, `emitServerDiagnostic` / `defaultServerDiagnosticSink`
  ([`diagnostics-log.ts`](../../packages/keiko-server/src/diagnostics-log.ts)) for diagnostics. In domain
  packages: the injected log port of that package — `SecurityLogSink`, `KnowledgeLogSink`,
  `MemoryVaultLogSink`, `ConsolidationLogSink`, `ModelGatewayLogSink`. In the browser:
  `reportClientDiagnostic` ([`client-diagnostics.ts`](../../packages/keiko-ui/src/lib/client-diagnostics.ts)).
  A new package that performs work receives a port of the same shape from the server. Not
  `console.*`, not a private logger, not a second log file, not a new format.
- **`op` is a typed registry value, never a free string.** Declare each production operation with
  `defineActivityLogOperation` and emit it with `activityLogEvent`. The registration owns the
  category, emitter, exact required/optional field set, primitive types, hard bounds, closed data
  classes and vocabularies, causal/lifecycle semantics, analyzer projection, failure classes,
  proof ids, and release impact. The generator resolves those canonical APIs through TypeScript
  symbols; same-shaped local helpers, unresolved dynamic calls, duplicate registrations,
  registrations without an emitter, unregistered emitters, and an emission outside the operation's
  owner package (a bypass of its owning port) fail closed. Run
  `npm run generate:op-catalog` and commit the regenerated
  [`op-catalog.generated.json`](op-catalog.generated.json);
  `npm run check:op-catalog` rejects drift or any authoritative registry violation. Never hand-edit
  the catalog. Its legacy literal scan is migration input only and authorizes nothing.
- **Failure-class coverage is generated, and exemptions are exact.** The registry publishes stable
  implementation-obligation categories and a failure-class matrix with product owners, lifecycle
  transitions, causal edges, safe context fields, loss signals, analyzer projections, and proof or
  replay references. Its release expectation is 100% complete. A genuinely unavoidable platform
  or durability boundary may use only the registry's reviewed exemption shape: one exact operation
  and failure class, the operation's owning package as owner, a technical reason, a linked issue,
  and an expiry at most 180 days ahead. Wildcards, expired or effectively permanent records, unknown
  operations, another owner, extra authorization fields, silent loss, and incomplete evidence fail
  closed.
- **Sufficiency is complete by default.** A supported failure class owns its start/state/end/failure
  and loss transitions, causal edges, safe context, frames/causes, analyzer projection, and replay
  proof. Exercise unavailable sinks, rejected writes, backpressure, disk and durability failures,
  interrupted publication, and degraded capability in focused fault-injection tests. A missing
  transition or proof is a contract failure, not an optional follow-up; this proof set is the
  fault-injection gate for the change.
- **Declare informational failure facts at their owner.** If a closed failure outcome or positive
  failure counter would otherwise be optional report context, declare its exact `diagnosticWhen`
  condition on the existing operation. Prove retention through the actual producer, registered
  writer and incident query with zero optional context; include healthy controls. Ordinary file
  eligibility exclusions and budget limits are not technical failures.
- **Thread the correlation.** Every line of one logical operation carries that operation's
  `correlationId`; a background job spawned by a request carries `parentCorrelationId` pointing
  back at it. The only sanctioned fallback is `UNKNOWN_CORRELATION_ID`
  ([`correlation.ts`](../../packages/keiko-server/src/correlation.ts)) — never an ad-hoc string, never a
  silently missing id.
  Adapters that rebind an event use `withActivityLogCorrelation` or
  `withActivityLogParentCorrelation`; a plain object spread drops its non-enumerable registration
  and rejection markers. Preserve producer-owned ids and prove forwarded events through the real
  registered formatter, not only a buffered event assertion.
  Repository-add dialogs mint that id before clone/register, validate it with the canonical Activity Log correlation guard, pass it to the request, and report
  the attempt and settlement even when dismissed; effect replay is not a human dismissal.

- **SSE streams are flow-controlled, never size-limited (2026-10-28).** Every server SSE write goes
  through `writeSseFrame` (`sse-write.ts`). A `false` from `res.write()` is Node's buffer accounting
  (Node 24 answers it for any single write of 64 KiB or more, even to an idle reader): the frame
  stays queued and the stream waits for `drain`. Only a reader that drains nothing within
  `SSE_STALLED_READER_TIMEOUT_MS` (30 s) is torn down as `backpressure-killed`; producers that pull
  from a model await `whenSseWritable` so a slow reader slows the provider instead of growing a
  backlog. `sse.stream.closed` records the `drainWaitCount`. Never reintroduce a destroy-on-false
  write or a frame-size limit on a stream.
- **Streams live only as long as their browser session (ADR-0141, 2026-12-11).** A human-route
  request that opens a stream is bound to the exact paired session that admitted it. Once that
  session is signed out, revoked or expired, `writeSseFrame` writes nothing more and the stream is
  ended within `SSE_AUTHORITY_WATCH_INTERVAL_MS` (1 s); `sse.stream.closed` records
  `reason: "authority-ended"`. The liveness check never renews the session's inactivity, so an open
  stream cannot keep an idle session alive.
- **Errors and loss take the structured path.** §7's no-silent-failures rule, made concrete for the
  log line: `errorKind`, completeness, loss, compatibility, and writer capability come from their
  closed versioned vocabularies; the dist-anchored Keiko-code stack (`extra.frames` /
  `extra.causeChain`) and a correlation id on every failure line. A `catch` that logs nothing, or
  logs free text, loses the defect for good; `check:error-observability` pins the named sites and
  checks every `catch` in the whole tree on every run. Failure paths that predate that full-tree
  check are listed in a register that may only shrink
  (`docs/observability/legacy-failure-path-register.json`): never add to it, and after fixing a
  listed path run `node scripts/check-error-observability.mjs --prune-register` and commit the
  smaller file.
- **The persisted identity is complete or the write fails closed.** Every persisted v2 record is
  stamped at the central sink with schema/registry versions and digests, product/build/release and
  safe platform classes, compatibility and writer-capability states, plus
  `(pid, instanceId, seq)`. Producers cannot set or spoof those fields. Registered events are
  revalidated immediately before serialization, so post-construction mutation, an unknown field,
  a wrong type or vocabulary value, or an invalid identity cannot reach JSON. Rejection evidence
  uses a closed body-free reason and never echoes the rejected operation or value.
- **Loss and degraded operation are explicit.** Backpressure, disk exhaustion, unsafe targets,
  failed durability, and an unavailable primary sink may never masquerade as an active complete
  writer. Persist the applicable closed completeness/loss/capability state when the primary path is
  available; otherwise use the existing independent body-free diagnostic fallbacks and state their
  loss ceiling honestly. Every lost event is counted in the closed loss ledger and persisted as
  `activity-log.loss`, and diagnostic readiness (`ready`, `degraded`, `unavailable`) is reported in
  `/api/health`, `keiko status` and the UI. The workspace shows a plain-language notice for
  degraded or unavailable readiness; closed technical reasons stay in health, logs and reports,
  and the footer keeps its installed-version display. An explicit `silent` log level suppresses ordinary events
  only: lifecycle, loss and readiness evidence is still written, and readiness reports `degraded`
  (`level-silent`) so a silent interval never passes for an active complete writer.
- **Body-free, always.** §7's redaction rule applies to every new field: counts, statuses, scopes,
  hashes, ids, route templates, byte sizes, durations — never prompts, responses, file contents,
  secrets, paths, endpoints or PII (ADR-0173 D4). New fields go into `extra` and through the
  existing redaction ([`log-redaction.ts`](../../packages/keiko-activity-log/src/log-redaction.ts));
  if a value cannot be made body-free, log its hash or its count, not the value.
- **The log is part of the definition of done.** A change is complete only when the new behaviour
  can be reconstructed from the log alone. Prove it the way you prove the fix: a test asserts the
  emitted line(s) — `op`, `correlationId`, `errorKind`, the fields that carry the evidence — and a
  change to a user-visible or failure-prone surface is checked against `keiko support analyze`
  showing the operation in its timeline. The pull-request template carries this as a checklist item.
- **Keep one logical, bounded Activity Log.** The storage contract remains one logical Activity Log
  in `<stateDir>/logs/`; it must not create a second logical stream or a path-based replacement
  shortcut. It is stored as immutable segments (ADR-0173 D14). Each process appends only to its own
  active segment, and a sealed segment is read-only and never rewritten. Retention bounds the whole
  directory by bytes and age, so total use stays within the byte budget plus the pin quota. Never
  remove or loosen a disk bound. Sealing, recovery and pruning operate only inside an
  owner-private, non-redirected directory, on the closed name grammar in `keiko-contracts`
  (`activity-log-files.ts`), and only on opened handles that prove regular, owner-matched files.
  Publication never replaces an existing name; rename is only the fallback on filesystems that
  report hard links unsupported. Readers enumerate and order the files only through that grammar
  (`orderActivityLogFileNames`), never through a hand-written pattern or a fixed file path. Segment
  and retention changes preserve ordering, compatibility classification, explicit truncation/loss,
  and support-export reconstruction.
- **Saved reports remain under human control.** A support export or replay fixture is written only
  through a user-initiated local export. CLI exports enforce owner-private directories and files;
  desktop exports use the browser's download destination and filesystem permissions, including its
  configured Downloads folder. A browser download does not promise CLI permission enforcement or
  a destination picker. This desktop behavior is the owner's accepted local export workflow.
  Keiko does not upload it, attach it to GitHub, open an
  issue, or otherwise disclose it automatically. Content-bearing optional sections require their
  existing explicit consent; adding a new destination or disclosure path is a separate authority
  and privacy decision, never an implied extension of logging.
- **Keep the contract converged in the same change.** When runtime behavior changes this contract,
  update the owning code, failure-first regression, emitted-line/analyzer or replay proof,
  ADR-0173, AGENTS.md §8, `CONTRIBUTING.md`, and directly affected operator documentation together.
- **One command is the gate.** `npm run check:activity-log` is the Activity Log implementation
  gate, and required CI runs that exact command. Every run builds the packages and evaluates the
  complete registered inventory: `check:op-catalog` (typed registrations and emitters, closed fields
  and vocabularies, exemptions, failure-class coverage, the failure-surface inventory, and proof and
  scenario resolution), `test:activity-log-scenarios` (executes every curated end-to-end scenario
  the inventory resolves, each of which must reach a complete support-analyze report),
  `check:error-observability`, `arch:check` with `arch:check:negative`, and `check:release-impact`.
  It takes no changed-file input, so an unchanged emitter is proven again over the complete
  inventory rather than over a diff. On an integration commit whose tree is byte-identical to a
  pull-request head that already ran this exact gate, ADR-0178 reuses that verdict — which proves
  the same complete inventory on the same bytes, and is strictly stronger than a changed-file
  scope. Any other narrowing of the gate remains rejected. Each failure
  names its check, rule, site, and remediation. Run it before every pull request that changes
  product runtime behaviour.

## Debugging from the log: long form

The full text of AGENTS.md §8 Rule 2.

Before you read code, form a hypothesis, or ask a human for a screenshot, read what the product
already recorded:

1. **Get the artifact.** Use `keiko support export --incident <id>` or a correlation selector.
   Manual UI and CLI export must also work at retained incident capacity through the canonical
   transient descriptor, without stealing in-flight reservations or widening retention. At byte
   pressure, completed candidates may roll over; in-flight reservations remain protected.
   Exporting stored server evidence requires an authenticated app session; scoped-cookie refresh
   reuses its verified bearer and absolute expiry. An unpaired or offline browser can still create
   and download a limited report from validated body-free client failure facts. That fallback
   grants no access to stored server evidence.
   Received evidence is one canonical private report; raw logs, legacy open bundles and inclusion
   flags are not accepted at the support-report boundary. For local debugging, use
   `keiko support query --correlation-id <id> --json` on the existing Activity Log.
2. **Validate before reconstruction.** `keiko support analyze report.json --json` emits the
   versioned body-free machine view only after complete offline validation. Give agents that
   analyzed projection, never unvalidated report bytes. Human views, clusters, deterministic
   seeds and explicitly selected replay fixtures derive from the same validated evidence.
3. **Investigate from the validated timeline.**
   New exports replace local identifiers with artifact-local ordinal references. The UI Support ID
   selects local evidence on the originating installation; it cannot select a received report.
   Read the unfiltered analysis first, then use its `incident.correlation.rootCorrelationId` or a
   validated timeline's exported reference as `<exported-ref>` in
   `keiko support analyze report.json --correlation-id <exported-ref> --json > timeline.json`.
   This emits that validated timeline; `keiko investigate --from-timeline timeline.json` consumes it.
4. **Read sufficiency and integrity before trusting a seed.** Closed reasons, coverage and loss
   expose missing causal evidence, lifecycle transitions and unsupported identities. Authenticity
   stays unknown. The seed warnings name unavailable evidence classes; never replace them with
   invented reproduction text or assume a historical PID is locally running.
5. **Turn the seed into a red-then-green test** following
   [`docs/observability/reproduction-harness.md`](reproduction-harness.md), so the
   fix is proven against the customer's actual sequence rather than a guess.

The join keys — `(pid, instanceId, seq)` within a process lifetime, `correlationId` within an
operation, `parentCorrelationId` across a spawn — are stated once in ADR-0173's "How an agent reads
the log". If a defect cannot be located from the log, that gap is the first defect to fix: add the
missing evidence under Rule 1, then fix the behaviour.

## Connected-context retrieval and grounded answers

When expanded history does not fit, `chat.continuity.degraded` records the turn correlation,
the available input budget after overhead, the number of assembly attempts and the last measured
`over` (the larger of excess tokens and excess bytes, zero before any candidate). An empty
assembly reports `empty`. Budget exhaustion reports `budget-exceeded`. The answer uses the
original prompt and the event excludes all conversation and source text.

Connected-context explicit path admission emits anchor/admitted/rejected/line-hint and bounded
basename discovery counts, a closed rejection-reason list, and selected atom counts on the existing
`search.connected-context.source-details` operation; the shared correlation joins its completed
read-window and budget evidence without exceeding the operation field cap. Extensionless document
admission uses a shared case-insensitive `README`/`CONTRIBUTING` shorthand allowlist, separate
from overview ranking. Ordinary prose cannot gain explicit-file authority from its ranking bucket;
explicit filenames, selected scope and the existing discovery/read grants remain authoritative.
Existing source-details counts distinguish actual explicit admission from ordinary ranking.
Diagnostic-reference selection uses the final six available source-detail fields. Additional
selection observations
use the typed `search.connected-context.selection-details` sibling on the same Activity Log and
correlation; existing completed fields and the contextual-field cap remain unchanged.
Contextual below-floor fallback logs its closed ranking source and remains low confidence. Its
lexical producer order requires matching live content identities and excludes semantic or
successfully reranked selections. At most two additional eligible content peers may share the
first retained source's same-query matched-group key; equal numeric scores alone do not
qualify. Existing read/byte grants remain binding. `keepOneFallbackApplied` describes exactly
one retained fallback source, and the existing completion count records the actual size.
Short ordinary documents may use the existing canonical
reader's complete current redacted source only within both existing byte grants; explicit
selections and certified/source-code ranges retain their geometry (ADR-0022).
The six-reference intake preserves the primary local trace frame and explicitly named question
paths before secondary frames or conversation referents. Prompt fitting preserves a complete
matching line when it fits the remaining UTF-8 byte grant, rebinding source ranges and stable
identities before citation reconciliation. Physical reads remain actual I/O counts: import
classification and parsing share one complete guarded source read rather than charging another
classification read. Existing final-prompt, range and read observations describe these decisions
without recording source text or paths.
Grounded single-source, multi-source and hybrid prompts place the existing redacted answer
task after supplied evidence and uncertainty. The same ordering applies to single-source and
multi-source marker repair; hybrid repair already appends its task. Governed memory and
continuity remain untrusted context inside that unchanged task block. Existing final-prompt
selection and gateway admission record fitted counts and costs; citation validation and
original input/output grants remain authoritative.
Marker repair requests at most 32 unique-prose insertion annotations instead of regenerating
the answer. The existing repair owner constructs the candidate locally, then applies the
unchanged verbatim-content, code, assessment, sent-range and cumulative-budget guards.
Literal marker-only responses remain subject to those same guards. Citation repair uses the same
admitted, turn-metered model port without a tool catalog or tool loop. Unexpected tool-call
output is refused and charged; current readiness, authority, cancellation and cumulative
synthesis/spend grants remain binding. Existing answer-details evidence records the disposition.
Symbol discovery batches the existing bounded excerpt ranges per source and observation wave.
Each definition retains current-source, call/parent and range certificates; no persistent source
cache, read grant, synthesis attempt or source authority is added by batching.
Endpoint definition traversal binds a registration's observed handler reference to its current
lexical AST target. Further calls retain their exact callable owner and complete observed spans;
same-named declarations and uninvoked nested functions do not certify that relationship.
Contextual natural-language code questions can seed the same bounded definition traversal from
current AST callable owners of actual lexical source hits without requiring an HTTP route or a
user-supplied identifier. Lexical overlap does not certify invocation or an unrelated declaration;
continuation retains the existing exact ownership, currentness and read-budget guards. The existing
selection-details Activity Log records the admitted contextual definition seed count only.
Productive string literals can identify a callable; comment-only matches cannot. Contextual roots
reuse their observed exact declarations and original-query relevance instead of repeating a global
symbol-name search. Only sources with indexed outgoing relationships require contextual excerpt
reads. Unavailable source reads retain explicit uncertainty; cancellation and scope denials propagate.
Contextual traversal shares the plan's structural request context and exact limit binding. Fully
verified definition lookups retain the existing decision to skip redundant optional traversal.
Imported targets retain exact runtime module-export identities. Explicit compiler output mappings
reuse already guarded metadata and can address only admitted sources in the owning package.
Structural AST, import, symbol, endpoint and source/test intake honor the actual caller file
ceiling. A null ceiling uses the finite admitted candidate inventory, including resolver metadata
reservation and request-local current-source metadata capacity. The code intelligence build also
bounds the source text it parses (32 MiB) and reports the bound as a candidate limit, counted on
`evidence-details`, instead of exhausting the heap (#4456). Finite enrichment grants and
bounded complete-text reuse retain their separate limits.
A question naming a subfolder of the admitted inventory (`commands-Ordner`, `the X folder`,
`components/PromptInput`) reads that subtree once more, entry files first, as whole-file listing
evidence within the known-fit capacity plus at most eight of its documents; ordinary evidence,
floors and grants are unchanged. `evidence-details` records `namedDirectoryFocusState` and counts,
never a folder name (#4429, ADR-0022).
Unreadable or partially observed re-export branches retain uncertainty; missing indexed exports
cannot certify a unique runtime target when a competing branch is unobserved.
A guarded current definition reached through an observed inline-callable reference retains its
definition evidence and a resolved reference edge. Declaration priority does not certify callback
invocation; continuation retains that reference relationship and `source-graph-incomplete`.
Partially overlapping excerpt windows retain uncovered lines and their originating strength;
deduplication removes only lines already covered by a higher-priority window.
Exact structural endpoint-registration ranges and their existing surrounding-context boundaries
split broader ordinary windows. Uncovered surrounding evidence retains its relevance and priority;
these spans do not certify handler invocation.
Natural-language matching separates standalone citation-format clauses from the search subject.
The conservative citation vocabulary leaves quoted text and unrecognized identifiers, paths and
routes intact. Definition intent and content groups use that same subject while the original query
and diagnostic identity remain unchanged. Persistent natural-language match identities carry a
normalization revision. The existing completion-details Activity Log records only the aggregate
removed-clause count across actual searches; literal, regex and exact-symbol matching retain their existing semantics.
Numbered, letter-led compounds retain their full spelling as contextual lexical hints before
camel-case fragments are extracted. Their shape alone never grants exact-target or code-symbol
authority: a complete spelling receives literal lexical relevance only at a lexical boundary.
Unicode letters, combining marks, numbers, underscores and hyphens continue the same compound;
punctuation and filename separators can delimit it. Matching and excerpt confidence use the same
case-sensitive or case-insensitive rule. An absent complete spelling preserves full-question
matching, including technical aliases and ordinary context.
The existing persistent natural-language matching revision invalidates older scores. After actual
excerpt assembly and final prompt fitting, an unobserved compound hint lowers selection confidence
without removing evidence or claiming a keep-one fallback; fresh and cached packs share this rule.
Returned and persisted answers use the confidence of their actual sent source; another source cannot
supply its missing spelling. Existing completion events record the target decision/count, selection
confidence and actual read counts. The existing `chat.context.selected` event records available
fitted selection confidence without source bodies.
Evidence manifest hashes and ranges enumerate final sent excerpts; retrieval candidate counts, usage and omissions
retain the actual earlier work. Existing prompt sent/available counts distinguish fitting removals
without inventing retrieval omissions.
Lexical relevance establishes neither an answer fact nor precedence between conflicting sources.
An observed admitted callable may retain an imported constant declaration only when its current
TypeScript lexical binding, nearest callable owner, declaration identity and physical identifier
span agree. Calls retain their existing priority; value references use the remaining bounded
frontier, carry reference uncertainty and an exact source witness, and never certify invocation or
a call cycle. Shadowed, uninvoked, dynamic, ambiguous or stale references remain unsupported;
missing owner metadata reports source-graph-incomplete. Retaining a declaration does not evaluate
a computed runtime value.
An explicit natural-language request for recursion can retain observed static call cycles as
coherent source evidence. The request-local trace records exact nearest-owned call edges before
repeated targets are suppressed, derives finite strongly connected groups from selected declaration
identities, and leaves the acyclic parent tree and reference uncertainty unchanged. References alone
never certify a call cycle. Every member must remain selected and current at allocation time.
The existing allocation runs first and remains unchanged when it already retains all requested
cycles. If a cycle is missing, one alternative starts from the same bounded initial allocations,
admits each complete cycle atomically through the existing whole-target and parent-caller guards,
then continues the existing shared order. It is used only if it retains every cycle already complete
in the original allocation and adds at least one missing complete cycle; otherwise the original
allocation remains. This adds no source reads, relevance bonus, reserved bytes, file quota or budget
increase. Ordinary evidence retains its existing separate share. The existing selection-details
Activity Log records only requested and planned static-call-cycle counts; those counts do not claim
that a call executed or that a final answer covered the cycle.
Physical excerpt allocation funds selected, current target definition windows and their observed
parent caller spans inside the existing connected share and each physical excerpt's byte limit. A
compact caller span remains bound to its original current parent, exact child and observed source
coordinates; it does not acquire a new definition certificate. Independent roots and files within
each root receive bounded initial byte portions. Existing certified traversal sets file order;
existing query relevance orders targets within each file, with stable ties. Roots and their file
queues take turns within those portions. After that bounded pass, shared opportunities combine
the existing root-local relevance nominations with the existing root/file turns. Each relevance
nomination considers its file's higher-scored and tied whole targets in stable certified traversal
order. Existing admission checks retain the longest prospective prefix that fits jointly with
the nominated file turn. If no joint proposal fits, the feasible relevance proposal is retained.
This bounded tradeoff applies to new targets; previously funded targets remain intact. Whole
targets that fail admission remain separately retryable, including later targets in served files.
A shared file turn advances only after a newly funded whole relevance prefix makes progress.
Pending file nominations first consider existing queue heads below the current relevance
nomination's score. Nominations from files with higher or tied heads remain fallback candidates
when no target from the first group fits jointly.
Each group uses its existing relevance-ordered queue head's score, highest first. At equal head
scores, an unfunded physical file precedes continuation in a file whose head is already fully
funded in committed state. Among unfunded files, a selected definition that reaches its actual
physical head score and owns a certified selected child precedes terminal-only nominees. This
uses the existing owned-continuation eligibility check; a weaker descendant cannot become an
independent head-level source seed. Remaining ties retain their existing stable order. The first jointly feasible target in a different
physical file whose queue head is not fully funded receives the shared file turn.
When the relevance file's head was already fully funded in committed state before the turn,
its pending whole targets at or above the first nominated file's queue-head score also
participate in the joint proposal. While the extra opportunity remains eligible, each guarded
relevance-file and first-file checkpoint probes the existing owned opportunity, then same-file
targets tied to that actual head score within the ranked entry's certified owned-call family.
The family includes its selected owned children and its selected parent's owned children only
when the ranked entry is itself a certified owned child of that parent. Existing stable order
and whole-target guards apply. Only an actually selected guarded owned continuation establishes
owned progress. A global competing return retains its guarded state and any prior owned-progress
fact; it does not establish that fact merely by returning a different state. Mere file equality
also does not establish family membership.
Actual owned progress or a newly guarded tied family target in these eligibility probes closes
the extra second-file opportunity for the entire outer shared turn and clears any earlier
uncommitted second-file checkpoint. Later callbacks cannot reopen it. These eligibility probes may remain unpublished;
a refused tie is not guaranteed funding. Zero-score ties participate under the same rule.
While eligible, the existing fair order may guard a second body in a physical file distinct
from both, whose nominee meets the same first-file head score. Its head must not be fully funded
in the joint proposal, except for a committed parent with a pending owned continuation as
described below. Every retained joint preserves committed whole targets, the guarded
relevance proposal at that checkpoint and the first nominated body. The relevance-only proposal
grows separately; explicit successful second-file results retain the latest such joint through
both prefix loops, so a later first-file-only result cannot replace it while eligibility holds.
The second nominee may change under existing order. This bounded physical-file turn takes
precedence over later uncommitted higher-scored prefix additions in the already-served file
when they cannot fit together; when they fit, the latest guarded joint includes them.
A disqualified turn instead maximizes the original guarded single-fair prefix, then applies
one final owned opportunity. A prior owned result is reused only for the identical raw joint;
classification does not publish its probed tied targets. If no second joint is retained, the
feasible first-file joint remains the fallback. Funding the relevance head only inside a
provisional proposal does not enable this extension. Scores, ownership, currentness, authority,
byte caps and deferred retries remain unchanged.
A shared joint proposal may also fund one finite chain of selected definitions connected by
certified nearest-owned source calls. The exact parent/child witness carries this ownership;
a reference edge alone does not qualify. The first new child must itself own a selected child.
It must meet the nominated physical file-head score unless a fully funded owned connector on
that same lineage has already met that comparison and owns a selected child. A starting parent
can discharge the comparison when it is fully funded in the continuation's actual input state,
meets that comparison and owns a selected child. That input may be committed state or an
already guarded joint proposal; other branches retain their own floors.
This gives a multi-body source continuation one bounded opportunity while standalone terminal
leaves keep their existing ranked and deferred turns. Already funded connectors can be
traversed without counting as progress; after the first new target, lower-relevance descendants
and terminal leaves may complete that chain.
A newly guarded first-file definition that owns selected children retains its finite source
continuation at that physical file's own head score. An already FULL first-file parent resumes
at the same own-head comparison. This source turn retains its guarded joint through both
ranked-prefix loops, growing compatible whole targets from that same state. It does not add
terminal fair-file loans or reopen global competing nomination. Failed descendants retain the
feasible source joint; their complete bodies still require the existing admission guards.
Outside a retained source turn, a continuation below the nominated head yields when an unfunded
selected body at or above that head still fits the existing whole-target guards from the same
pre-child state. The canonical nominee follows the already-computed shared target order:
relevance and stable ties within each source root, interleaved between roots. Its complete body
must pass the existing guards first. Pending same-file targets at or above the nominee's score
may then join in stable file order through the same guards. While retaining this guarded
canonical proposal, the existing pending fair-file order may admit a distinct physical file
whose head is not FULL in the proposal or resume its committed FULL parent. This joint addition
first uses the canonical nominee's score, then the borrowed floor if no such addition fits; it retains the canonical body
and its guarded same-file prefix. If no joint addition fits and the canonical physical file head
is already FULL in committed state, the existing pending fair-file order may instead nominate
an alternative from the original pre-child state. That alternative must meet the borrowed floor
and pass the same whole-target guards. Each selected nominee's pending same-file targets at or
above its own score may join through the same guards. A failed extension retains the previously
feasible proposal, and the guarded canonical proposal remains the fallback. Failed proposals
are neither reserved nor read. Deferred final retries retain their existing admission rules.
In global competing nomination, an offered FULL parent can resume its pending owned continuation.
It must have been FULL in committed state, lie outside the canonical file, and meet the existing
nomination score floor. Its finite certified owned continuation uses its actual physical
file-head score and adds at least one newly guarded whole target before it can be retained.
This resumed branch preserves the input joint and does not reopen global competing nomination;
the existing fair-file order and fresh-target admission remain unchanged.
Existing source order selects one branch, and
identity tracking bounds recursive cycles. Every target still passes the existing currentness,
whole-definition, physical-window and connected-share checks; a failed extension retains the
original feasible joint proposal.
A file whose relevance-ordered head is fully funded is eligible for another file turn only
through an already fully funded parent with a pending owned multi-body continuation.
Availability uses the lowest score among pending unfunded physical file heads and the current
relevance file head to find possible nominations. Actual admission uses the current
nomination's physical file-head score. A feasible external joint
proposal may also extend individually fully funded parents in the relevance file at that
external file's actual head score. Those parents must have been fully funded in committed
state before the turn; funding them only inside the proposal does not enable this extension.
The admitted proposal retains the external file body and the original joint fallback. Other
pending targets in a funded file do not acquire a new file turn. Assigned, statement, returned
and awaited calls qualify equally; return and await remain relevance hints, and source
ownership does not certify handler invocation.
Infeasible nominations remain eligible without blocking feasible nominations in other files.
A weaker target or compact caller window does not complete that head's file opportunity.
Higher and tied file heads retain their existing relevance turns and guarded deferred retries.
A nomination that adds no prefix target cannot donate fresh fair-only bytes; deferred file turns
remain eligible for a final guarded retry in their existing order.
Aggregate same-file unions consume the connected share; each physical excerpt retains its existing
per-window limit. Shared physical lines and separators are charged once;
upgrades retain already funded targets, later same-file targets remain eligible, and an oversized
branch spends no partial reservation. Explicit human selections remain first, and ordinary ranked
evidence retains its share of the existing grant. Reserved windows precede ordinary extras.
When current coverage windows apply, independent search windows and unfunded discovered-definition
windows share the residual byte grant through bounded queues after explicit human and funded
current windows. Unused portions return to their shared grant.
Bounded initial opportunities protect portions for every already selected, file-capped readable
path, including definition-only evidence, before expansion consumes the remainder. Paths without a
retained nonempty initial view retry shared bytes before already served paths expand, preserving
the existing order within each group. When no current coverage windows apply, manual selections
come first, followed by existing definition context windows overlapping an original ordinary atom
range, the independent ordinary remainder and the existing fallback. These opportunities do not
certify declaration ownership or invocation.
Natural-language ordinary reads reuse the canonical query term groups on the current guarded,
redacted source. Only already proposed ranges can receive separate bounded opportunities for
those groups; repeated stronger matches cannot consume every opportunity before another requested
aspect is considered. Existing order within each group, full-range admission, deduplication,
source currentness and every byte, file and deadline grant still apply. Explicit selected line windows,
funded definition windows and trace priorities retain their existing behavior. File-pattern, regular-expression
and exact-symbol queries do not use this scheduling. A matched term group is lexical
coverage, not proof of a complete implementation or a supported answer.
The existing completion-details event records served canonical query-group counts
for these ordinary reads. Counts are summed per path and describe actual reader coverage before
final prompt fitting; no source or query text enters the Activity Log.
Already admitted named source files are prioritized before the shared code index applies its
existing source-file ceiling; resolver metadata remains reserved within that same ceiling. The
request fixes that preference before its first index build and reuses the same canonical index.
For contextual whole-file questions, fresh callable evidence is observed through the existing
batched reader within the existing aggregate discovery-byte capacity. The reader derives window
capacity from finite requested ranges and remaining bytes, with the existing deadline and cancellation
guards. Current callable ownership and actual code matches precede root selection; contextual roots
use the existing query and certified-definition capacity. Explicit selected lines, non-addressed
discovery and route tracing keep their own rules.
Lexical query-group coverage alone never certifies the requested implementation or an answer.
The governed request's existing document collector checks the original remaining file and
excerpt-byte grant before each extraction. It bounds the redacted logical projection, including
UTF-8 separator bytes, within that capacity and discloses exhausted or truncated evidence. All positive returned document
projections reserve their bytes and distinct paths before code reads. Final usage preserves any
larger assembler usage and retains original initial usage plus actual consumed code bytes and
distinct positive-consumption paths plus all actually returned positive document projection bytes
and paths, even when later invalidation or assembly drops their published views. The reservation
does not enter assembler initial usage, so those contributions are not charged twice. Raw document
input, parser work and all filesystem I/O are outside these excerpt charges.
Each batch uses one classified, redacted source snapshot. A later expansion uses a fresh guarded
read and must match the first
complete redacted-source fingerprint; a mismatch invalidates all views for that path without
refunding consumed bytes. Subsequent passes exclude processed ranges and retain actual partial-view
identities rather than claiming complete bodies from clipped reads.
The existing selection-details operation records planned ordinary ranges on attempted reader paths,
ordinary ranges intersected by nonempty returned views, and deferred definition ranges. An
intersection count does not certify complete source content; truncation and omission counts remain
authoritative.
Separately identified returned partial views retain their actual ranges, contents and physical-view
identities through assembly, without inventing continuity or uncharged separators. Unidentified
multiple uncovered views remain fail-closed; conflicting views retain uncertainty. Bounded
observations do not establish that an arbitrarily large function was fully read. File and deadline
grants, current-source checks, invocation uncertainty and actual truncation/omission reporting
remain authoritative.
Existing query evidence orders endpoint intake; bounded delegation traversal keeps the original
workspace authority and budgets. Pack uncertainty retains closed omission reasons; existing
Activity Log uncertainty, physical-read and final-prompt counts describe the observed result.
Optional augmentation skip detail and metadata retention capacity use completion-details;
the completed and source-details emitters each retain at most 48 registered context fields.
Selection-details records calibrated absolute/ordinary relative floors, the low-confidence
keep-one state, and pre-cut reranker disposition/failed-call counts. Addressed-file demotion
remains separate from healthy unaddressed basename diversity; safe reranker failure frames and
causes use the existing failure-class contract. Pack, prompt, wire, and log share the same
high/low selection vocabulary and actual observed scope/semantic dispositions.
Workspace-index failures with no retained, indexed or reused records report live fallback;
actual cold or warm request work remains visible even when saving its snapshot fails.
Conversation continuity records only its closed referent source and source/admitted/rejected
counts on selection-details; assistant path text never enters activity evidence.
A previous-answer path stays a continuity hint: it never replaces the current question's own
keep-one fallback, which remains low confidence beside it within the same grants (#4458).
The closed `retrievalIntent` vocabulary is `project-metadata`, `repository-overview`,
`targeted-code-search`, `diagnostic-search`, `conversational-follow-up` and `clarification-needed`.
An eligible `conversational-follow-up` retains the previous targeted or diagnostic intent for
planning; concrete new targets and new traces classify independently. The registered completed
and clarification operations retain the actual turn classification.
Leading `./` reference spellings are canonicalized before strict path admission; parent and
interior dot segments remain subject to the existing validator and every sensitive-path denial.
Complete document path references are data when classifying relationship/history requests;
directory names such as `reference` cannot request graph or Git enrichment. An ordinary-folder
factual lookup focuses discovery on canonically admitted named documents with a scope-bound
request context only when every meaningful request clause stays bound to a named document.
Independent prose topics retain recursive discovery even without a strong planner target.
Its source/read/ring
observations reuse the same registered retrieval siblings. Supported ordinary formats reuse the
canonical web/text-document extension groups, alongside XML and bounded document extraction.
Quoted targets use the same canonical reference identity. When every complete factual document
target is rejected, `explicit-target-unavailable` records skipped rings and augmentation; other
same-basename files cannot substitute for the unavailable target.
Ordinary-folder documents under `build` and `dist` follow document discovery policy; repository
generated-code exclusions, sensitive-path denials, containment and all read grants remain intact.
Request-local worktree observation reuses the observed Git runner, feeds allowed recent paths
into search policy and targeted/diagnostic ranking, and records its closed disposition, duration,
observed/deleted counts, and recent-path hint/hit counts on selection-details. Paths and the
private status digest stay outside logs; observation cannot admit evidence or bypass a floor.
Directly connected deep Git subfolders check ancestor metadata until the filesystem root under
the original deadline and abort guard; this hint never expands the selected evidence root.
Optional semantic live refresh reuses the original exploration governor and gateway spend ledger.
Each new read reserves a file and its observed byte upper bound; each embedding attempt reserves
a UTF-8 input-token upper bound before dispatch. Selection-details distinguishes actual read/call
attempts from reserved byte/token bounds and counts only retained refreshed files. Baseline index
fingerprint verification remains part of the existing logical semantic lookup. Live document
refresh defaults off; `KEIKO_REPO_SEMANTIC_REFRESH_FILES_MAX` explicitly enables at most eight
files, within the original remaining deadline and a five-second ceiling. Missing or denied
remaining grants perform no new refresh I/O, and stale vectors retain honest lexical fallback.
The typed `search.connected-context.answer-details` sibling joins the same scope/query digests
and correlation. It records actual final-prompt file counts, answer kind, observed citation
behaviour, bounded declaration counts, citation-repair disposition, and follow-up trigger,
pass/admission counts, outcome, and configuration disposition.
Pass count records a completed follow-up retrieval even when fitting refuses its synthesis;
admission count records targets retained by follow-up retrieval, independently of physical
read/byte accounting and final sent membership.
Technical failures use the existing closed error header, body-free frames and causes;
declaration paths remain outside logs.
Connected synthesis buffers normalized output before publication so rejected declaration lines
cannot escape through streamed chunks. Initial synthesis plus either marker repair or an
insufficiency follow-up shares two physical synthesis attempt slots and the original remaining budgets, including gateway and context-window retries.
The separately bounded entailment stage cannot grant another synthesis attempt. The existing
context allocator's high/exceeded pressure refuses follow-up. `KEIKO_CONNECTED_FOLLOW_UP_PASSES_MAX`
defaults to `1`; only explicit `1` enables and `0` disables it, and other explicit values fail
closed to zero passes with an invalid configuration observation. Final sent packs and ranges
authenticate citations; assembled reads remain separate physical-usage and audit evidence.
The same answer-details line optionally records `synthesisCallCount` and
`completedSynthesisCallCount`; the former counts physical attempts and the latter completed
responses. Grounded evidence reports use completed responses for `usageTotals.requestCount`,
including completed marker repairs and follow-up answers; failed retries do not become completed
requests. Legacy evidence callers retain their one-request default.
It also records
`synthesisReservedOutputTokens`. Synthesis input usage records the greater of the canonical sent
prompt estimate and reported provider usage. These totals include discarded attempts but never
reduce a later request's input capacity (owner decision 2026-11-11, ADR-0137 D2).
Reported discarded output is retained; an interrupted
stream without output measurement retains its requested output reservation instead of granting an
unknown output amount as zero. These output charges are conservative admission bounds, not claims of exact
provider consumption. The optional local gateway attempt hook preserves transient recovery within
the two-attempt allowance and does not change unrelated callers' retry policy.
OpenAI-compatible HTTP dispatches, including shape/stream/output-field fallbacks, settle the same
caller and durable spend admission for each actual POST; adapters without that transport hook
retain the existing gateway boundary. No nested compatibility path grants another attempt.
A terminal caller attempt/cap refusal remains a local fault even after an earlier compatibility
dispatch; it cannot open the shared provider breaker. Genuine provider failures retain the
existing breaker and retry classification. Caller attempt/cap refusals use the nonretryable
`GATEWAY_ATTEMPT_ADMISSION_DENIED` code and HTTP 403; streamed notices retain that same code.
Their localized request-limit notice does not claim a model context overflow or exact unknown
output consumption. Genuine context-window refusals retain `GATEWAY_CONTEXT_OVERFLOW`.
Prompt fitting retains separate model and caller input caps for each request; earlier prompt usage
consumes neither cap. Mandatory overhead that
fits the model but exceeds the caller allowance uses the caller refusal; overhead that exceeds
the model retains context-overflow handling. Best-effort citation repair keeps the completed
answer when its current prompt does not fit, its cumulative output grant is exhausted, or no
synthesis attempt slot remains.
Final grounded publication reuses `chat.response.message` after governed memory attachment. Its
optional `uncitedMemoryContextMarkerCount` counts the final structured marker, and
`memoryContextDisposition` is closed to included/excluded/not-requested. The assistant identity
and originating request retain the existing causal link. Candidate counts and model-authored
marker prose cannot stand in for actual memory inclusion; no memory or answer body enters logs.
`client.scope.notice` records scope narrowing, widening and adding missing
evidence under the notice's client correlation. Its closed `reason` is `narrowed-to-file`,
`narrowed-to-directory`, `widened`, `pinned-folder`, `missing-evidence-added`, or, for the
plain-language AppData sensitive-data notice that informs without blocking (#4437),
`app-data-contained` (the folder holds an `AppData` folder) and `app-data-selected` (the folder
is part of one). `scopeKind` is
`workspace-root`, `directory` or `files`; `pathCount` counts selected scope-relative entries.
`pinned-folder` is retained only for historical evidence; current Files navigation never pins a
folder or asks for confirmation. The existing timeline carries these dispositions and counts
without scope paths or notice text.
Files directory responses identify the guarded canonical root, including for symbolic aliases.
Every directory response retains its canonical identity and latest per-path read ownership;
child-discovered replacements and unmounted windows cannot publish older roots or listings.
Root normalization/replacement and superseded child reads use the existing Files scope-decision
Activity Log under their directory-read correlation, without paths or contents.
The BFF ties Git diff (raw and structured), status, blame, branch-list, history and remotes reads to
HTTP request cancellation. Disconnecting ends the repository probe or any running Git reader. Their `git.process.failed` events record
`failureKind: git-cancelled` at info level with the request correlation. The route settles as a 499
cancellation. The summary is the exception: clients share its cached read, so one that leaves does
not end it.

A Files Git diff read uses the same correlation for its BFF request and any
`request-superseded` scope decision. Closing the viewer, changing its folder, opening another
file or diff, or unmounting revokes the read's ownership and aborts its request. Its settlement
then records the supersession without paths, diff contents, or error text.
The Editor's Git Retry records an attempt and settlement for each failed read it repeats. The BFF
request shares the attempt correlation. The staged and unstaged diff requests share one diff retry
correlation. Blame is retried only for a requested annotation. An unavailable structured diff or
blame response carries an HTTP marker beside its schema-valid zero-value body, so the retry settles
as `retry-failed` with `errorKind: unavailable`.
A retry of a Git read that returns an unavailable reply with reason `timeout` keeps that reason
in `gitClientOperationReason` under the same correlation id. A clean empty result settles as
`retry-recovered`.
When the workspace refuses a Files preview's Editor handoff, the preview stays open and reports
an unavailable client diagnostic under its own correlation. The event carries the digest of
`Files preview Editor handoff refused.` without a root, a path, or the workspace's refusal text.
Explicitly forgetting a failed Files edge releases only its own failed admission hold;
pending work and independent source holds remain protected.
An unchanged privacy-elided Files edge may restore its local representation from the same
conversation/connection's canonical acknowledgement only when its persisted fingerprint and
visible scope both match. This does not start a new source intent or cancel a response. Missing
or changed proof and failed transitions retain normal recovery; other source holds remain intact.
The existing `automatic-suppressed` scope decision joins the original acknowledgement.
A mounted Chat may establish its conversation through the existing runtime before its id is
persisted in window cfg; refresh admission and failed-edge recovery use that same live identity.
Initial Files bindings hold admission before an edge exists, using stable window ownership.
Returning to an acknowledged root after failure requires fresh canonical reconciliation.
Retired owners release settled failed holds only; timeout-blocked work and failed compensation
retain their holds until the existing recovery path proves settlement.
Connected Files intent cancels its bound Chat before acknowledgement. The existing Chat runtime
retains per-source pending/failed admission holds and releases only the current accepted token;
drafts survive refused sends. Intent lifecycle and send refusals use that same scope-decision
operation and the serialized mutation correlation.
`client.evidence.inspected` records `summary-expanded`, `file-table-opened` or
`manifest-fetch-failed` under the inspection's client correlation. Optional `readFileCount` and
`omittedFileCount` describe manifest records and do not certify model-sent files. A manifest fetch
failure emits WARN with the existing closed `errorKind` header and bounded `errorClass`, `frames`
and `causeChain`; the other reasons emit INFO. Inspection evidence remains body-free.

`search.grounded.source-delivered` records, under the request's correlation id, one delivery of a
connected source to an open grounded request: `sourceKind` (`folder`, `capsule`, `capsule-set`),
`passages` and the `sequence` within the request. It covers the searches of the answer and what the
model reads through the Knowledge Pod and folder tools; a list of names, a withheld passage and a
cached review record nothing. The window reads the same deliveries to move the source's connection.

## Bounded git reads

`chat.git.read` records the selected repository view, its outcome and the returned byte count
under the accepted Chat invocation correlation. It carries no path, ref name, diff or commit text.
The optional refusal identifies invalid arguments, a denied path or a missing current authority.
A status, branch, remote or history list longer than one answer is shortened and marked truncated,
so it stays `observed`; `result-too-large` is left for a diff, blame or summary beyond that bound.

`chat.git.write` records one repository-bound Chat Git write: stage, unstage, commit, branch
creation or switch, fetch, pull, push or initialization. The outcome is `completed`, `refused`,
`blocked` (a state the write cannot run from, such as nothing staged or a protected branch),
`approval-refused` or `failed`. A refusal names its cause in `reason`: `invalid-arguments`,
`turn-aborted`, `folder-unavailable`, `repository-unavailable`, `authority-unavailable` or
`session-unavailable`. An `approval-refused` write says why: `declined`, `expired`, `revoked` or
`authority-denied`. Every other closed cause is recorded too: plan, sync and initialization
reasons such as `nothing-staged`, `changed-since-review` (also a push whose remote address changed
while its card was open, which the publish line records as `destination-changed`, and a fetch or
pull whose remote address changed while its card was open, refused before the network),
`branch-created-switch-failed` (a branch was created but the switch to it did not complete), and
a remote's push rejection (`fetch-first`, `permission-denied`, `protected-ref`) in `reason`; a
pull outcome that only the sync owner names (`up-to-date`, `dirty-worktree`, `not-fast-forward`,
`upstream-branch-missing` when the remote deleted the upstream branch, or `certificate-not-trusted`
when Git did not trust the server's certificate, for example behind a proxy that inspects traffic)
in `syncOutcome`; and the
Git Delivery kernel's policy block,
preflight finding, execution error or lifecycle category, such as `protected-branch`,
`no-changes-to-stage` or `precondition-failed`, in `kernelReason`. A protected branch, or a stage
or unstage that selects nothing, is refused before anyone is asked: a named path that does not
exist is `path-not-found`, and a selection only some of whose paths have something to stage or
unstage is refused whole as `some-paths-unchanged` or `some-paths-not-staged`. An unstage that would
also take staged files below a folder of the same name is `takes-unnamed-changes` in `kernelReason`. A commit, stage or
unstage during a merge, cherry-pick or revert records `operation-in-progress` in `kernelReason`,
and one beside unresolved conflicts `unresolved-conflicts`; a commit whose index holds a staged path
Keiko may not show is `protected-paths-staged`, also when it is the only staged path, and one
beside a path only marked with `git add -N` is `intent-to-add-staged`. A staged name the status
read cannot represent (`a\b.txt`) refuses a commit as `unrepresentable-path`, and any such tracked
name refuses a stage or unstage the same way; more than 10,000 changed paths, or more changed
content than one read holds, is `output-truncated`. The number of tracked files refuses nothing. A push whose
destinations do not fit its card, or that has more push addresses than one bounded read holds, is
refused as `destination-too-long`; one whose address could read as another login or host, or that
Git answers with a carriage return in it, as `destination-ambiguous`; and one whose address carries
a password, a login outside ssh, or a host Keiko cannot check as `destination-not-allowed`, each
before anyone is asked. A turn stopped while an approved change runs records `failed` with
`turn-aborted`, since Git may already have made the change; stopped before, it records `refused`. A
reason that names its own error class (`remote-unreachable`, `network-failure`,
`head-hash-mismatch` and the others) sets `errorKind` in `kernelReason` as it does in `reason`. A value outside
these vocabularies is recorded as `other`. The line carries the elapsed milliseconds and the path count
under the Chat invocation correlation, which the kernel, sync and process lines of the same write
share. Paths, branch names, remote names, commit messages and contents stay out of the log; only
the tool result a completed stage, unstage or commit returns to the model names the files it took,
as many as one result holds.

Adding a repository from the Git window or from the Coding Workbench composer's
Clone repository… and Open folder… entries reports `client.git-operation.attempted` and the
settlement through the shared Add-repository dialog. A failed addition's `client.diagnostic`
line carries the closed `gitClientOperationRefusal` the person read: `repository-url-invalid`,
`repository-host-unverified`, `repository-host-key-untrusted`, `repository-access-refused`,
`repository-unreachable`, `repository-clone-failed`, `destination-exists`, `destination-holds-clone`, `destination-invalid`,
`destination-denied`, `folder-not-found`, `folder-not-a-directory`, `folder-invalid`,
`folder-denied`, `git-unavailable` or `other`. The server answers the clone refusals with their own
codes (`REPOSITORY_URL_INVALID`, `REPOSITORY_HOST_UNVERIFIED`, `DESTINATION_EXISTS`,
`DESTINATION_HOLDS_CLONE` (the folder already holds a clone of the requested address, for example one a Cancel left unregistered), `DESTINATION_INVALID`, `DESTINATION_DENIED`); the contract's code tables map the codes a person can
act on to these classes, and every other code the clone and open routes answer (`BAD_REQUEST`,
`PAYLOAD_TOO_LARGE`, `PROJECT_EXISTS`, `PROJECT_IDENTITY_CHANGED`, `GIT_CLONE_CANCELLED` and any
code the dialog does not know) is recorded as `other`. The dialog itself gives each known code, and
the generic sentence for any unknown one, a localized sentence, so neither the server's English text
nor a raw code is shown. When the system folder chooser
hands over a folder Keiko may not use, the native dialog route answers `NATIVE_DIALOG_SELECTION_DENIED`
and the composer records the same attempted and failed `repository-register` pair with
`folder-denied`, although no registration request was sent. The address, the paths and the
server's sentence stay out of the log.

`git.clone.outcome` is the one line that says how a repository clone ended, under the clone request's
own correlation id (the streamed form's `sse.stream.closed` line carries the same id). `outcome` is
`cloned`, `cancelled`, `failed`, `destination-taken` (the destination existed, appeared during the
run, or another clone of the same path was running), `publish-failed` (the transfer finished in the
staging folder, but moving it to the destination still failed after Keiko retried a briefly locked
folder; the staging folder is kept, so nothing is lost), `registration-failed` (the folder was cloned
and kept, only adding it to Keiko failed), `connection-unavailable` (the Pod connection could not be
prepared, so no Git ran and no machine credential was tried) or `no-repository` (Git finished, but the
staging folder holds no `.git` directory of its own, so nothing was checked out, published or added;
`errorKind` `unsafe-target`). `removed` says Keiko deleted its own
private staging folder (`.keiko-clone-<id>` beside the destination, never a destination);
`connected` says the Pod connection's credential carried the transfer; `filtersSkipped` says
configured checkout filters (Git LFS) were neutralized, so large files may be pointers (a connected
clone always checks out that way; a machine clone checks out again that way, with no network, only
after Git reported a finished transfer and a failed checkout AND the staging folder holds its own
`.git` directory (a server can print Git's line, and every connector checkout is pinned to the
folder's own repository, so Git never reaches a repository around it), and `filtersSkipped` is true only
when a neutralized driver names a checked-out path, such as Git LFS configured without its program;
the failed first checkout keeps its git process line, and a second checkout that fails is the
clone's failure);
`publishAttempts` counts the moves the publish tried and is absent before it ran. The line has
`status` and, for every outcome but `cloned`, a closed `errorKind` (`cancelled`, `unavailable`,
`target-exists`, `write-failed`, `unsafe-target`); its failure class is `git-clone-outcome`. A failed Git run keeps
its own git process line with the closed failure reason. Paths, addresses, hosts and git messages
stay out of the log.

`coding-context.github.read` records the projected byte count and closed result of a GitHub
issue, pull request or conversation-comment read. The `connector-*` outcomes distinguish
a refused checkout or Pod binding, unavailable transport, a retryable provider response,
truncation and invalid JSON. Each read carries its caller's correlation ID. Repository
identities and returned source content stay out of the log.

The Git window also records `git.status.bounded` when its Changes list hides Keiko files.
`hiddenKeikoCount` counts excluded complete records before the row limit. `shownRecordCount`
counts visible rows. A separate byte-cut event marks an incomplete source listing. Both carry
the status request's correlation ID and omit file names.

`git.status.bounded` records a git read the byte cap ended or that stopped early, with counts and a closed `surface` only: `shownRecordCount`, `partialRecordDropped` and `maxBytes`. The `history` surface (the Git window History tab) writes a line only when a page ends early, either because the cap cut its last record (dropped, never counted short) or because a record could not be read; the optional `unreadableRecordCount` then holds the records left unread, and the page is reported `truncated` so the UI continuation stays exact. A complete, readable history page writes nothing.

`git.path.containment-unverified` is written when a Git read is refused with 400 because Keiko cannot find out where the asked path leads, so it cannot rule out that a link takes it outside the selected root. `reason` is `access-denied` or `unresolvable`. Windows, for one, refuses to follow a folder link that an ordinary account made during a remote session. A path that is only missing is no such case, and the line never carries the path.

`git.last-sync.omitted` is written when a repository summary drops the last sync because the file time of `FETCH_HEAD` is unusable: it lies before 1970 (`before-epoch`) or more than a day ahead of this machine's clock (`in-future`). Windows reads a time before 1970 back as one in the future. The line carries the reason only, never the time or a path. It is the only omission with a line: a summary can lack the last sync for another reason without one.

## Governed merge confirmation

The `git.delivery.readiness.observed` timeline line for a Merge preview contains
`mergeAuthority` when the route checked availability. It records `available`,
`no-code-task` or `unavailable` under the preview correlation ID. A local lookup failure
sets `mergeAuthorityReadFailed` and carries structured diagnostics. Approval and execution
record their own admissions.

`git.delivery.mutation.completed` reports `mergeConfirmation: unconfirmed` when GitHub
acknowledged the merge and Keiko could not verify it with a separate native read, and
`mergeConfirmation: unknown` when no acknowledgement arrived either (the write ended without a
readable answer, so the merge may or may not have happened). Both outcomes require recovery before
further delivery. Branch cleanup only runs after a confirmed merge.

## A person's own push or new pull request

`git.delivery.person-send.refused` is written once for each push or new pull request from the Git window
that Keiko refuses, with the closed `operation` (`push`, `pull-request`), `phase` (`review`, `approve`,
`send`, `dispatch` for a standing that ended or a connection that was replaced just before anything would leave, or `tracking` when it
ended after the push went out, so only the local record of the server's branch was not moved) and
`refusal`. The pull request refusal `send-unavailable` at `dispatch` proves that the write was
stopped before the request left Keiko. The line names no branch, repository or address. A confirmed
approval carries `source: local-user` on `git.delivery.push.approval.minted` and
`git.delivery.pr.approval.minted`, and has no run id. Preview, approve and send are three requests, so three correlation ids; the result
is the usual `git.delivery.mutation.completed` line under the correlation id of the send.

When the source of the tracked branch cannot be read and there is no independent push proof,
the push review leaves its commit count unknown. An unexpected `FETCH_HEAD` read failure writes `server.diagnostic.failure` with
`diagnosticOperation: git-delivery.fetch-head-read` under the review correlation id, without the
path or contents. A checkout with no such file has no recorded evidence to report.

`git.delivery.sending-switch.resolved` records what `KEIKO_GIT_PUSH` resolved to. When it forbids sending,
every way Keiko itself sends is refused, not only the Git window; a run's proposal answers
`sending-switched-off` and Chat's `chat.git.write` line carries the same reason.

## Governed branch start

`git.delivery.mutation.completed` reports `executionErrorCode: switch-overwrite` when Git refuses a
branch switch to preserve local changes or untracked files. Only the closed code is carried.
File names and Git output stay local.

`git.delivery.mutation.completed` carries the optional closed field `startPointKind: revision` for a
branch created at a commit or a detached HEAD rather than at a local branch, from the Git window's
New branch dialog or from Chat. The line names neither the branch nor the commit; the field is
absent for a branch that starts at a local branch (#4615).

The optional `renameSourceCount` on an unstage from the Git window counts the staged renames it took
back whole, old name included. The field is absent when the selection held none.

After a Git window branch switch in an existing Local checkout, the associated
`task-workspace.lifecycle` line under the Git request's correlation records `operation: verify-head`
and `reboundTaskCount`. The workspace and the operator's matching task rows are updated in one
transaction only after Git's directory identity and target branch are re-proved. A failed
re-verification leaves the branch move's actual Git outcome intact and logs the failed workspace
proof separately. Opening History after an external branch change can return
`PLACE_CHOICE_REQUIRED` without switching Git. The explicit confirmation logs the History update
under its own request correlation. Branch names stay in the local UI.

## Governed commit signing decision

`git.verified-commit` (its `result` line) and `git.delivery.mutation.completed` carry the optional closed field `signing` for a commit execution, so a "why was this commit unsigned" or "why did signing fail" question is answered from the log without any configuration text. `configured` means Git's effective `commit.gpgsign` (a Git boolean, read through the commit's own identity lane across system, global, repository and included scopes) was true and the commit was signed with `--gpg-sign` or `-S`. `required-by-branch-protection` means `commit.gpgsign` was not true but the trusted branch-protection read for the target branch said signatures are required, so the commit was signed all the same. A signer that then fails is `failed` / `signing-failed`, never an unsigned fallback. `not-configured` means the value was unset or false and signing was not required: the commit was made exactly as Git would make it, unsigned, with neither `--gpg-sign` nor `--no-gpg-sign`. `not-configured-protection-unavailable` is the same unsigned commit when the branch-protection read could not answer (unreachable, unauthenticated or no remote): unknown is never treated as required, and a protected branch that requires signatures still rejects the commit at push. `unknown-fail-closed` means the value could not be read, so the commit attempted to sign and any failure stays visible; the same lines then carry `signingReadFailure` (`timeout`, `cancelled`, `denied`, `spawn`, `truncated`, `exit`, `malformed`), and a `git.delivery.mutation.failed` line with `phaseReached: signing-read` carries the same class with `frames` and `causeChain`. Both fields are absent on lines that are not a finished commit execution, and on a verified commit refused for contradictory operands before any Git process started, where no signing decision was made (ADR-0006, #4491).

## Delivery from an existing branch

`github.push.preflight` records a closed binding outcome under the Git Delivery correlation id before any credential can be redeemed. The outcome distinguishes ordinary remotes, a verified connection, missing or ambiguous Pods, a repository outside the Pod, mismatched push and fetch URLs, multiple destinations, push addresses that differ from the ones a Chat push card showed (`destination-changed`), unavailable metadata, a configured proxy or CA that cannot be handed to Git (`transport-unavailable`, stopped before the credential), and revoked or cancelled authority. The line contains no URLs, repository identifiers, or credential data.

`git.delivery.pr-checkout.switched` records how the switch to a checked-out pull request ended:
`status` is `succeeded`, `blocked` or `failed`, with a closed `reason` when it did not succeed.
`ignored-file-overwrite` means the switch would write over a file the repository ignores, and
`untracked-file-overwrite` over an untracked file Git refuses to replace (the person sees a worktree
that has to be cleaned first); both are `errorKind: conflict`. `timeout`, `git-refused` (with
`exitCode`) and `write-gate-timeout` name the other stops. `durationMs` is always present. File
names, branches and pull request numbers stay out of the line.
The switch rechecks the clean worktree and current approval under the checkout reservation and
native write gate before dispatch. Stop while waiting records `git.delivery.dispatch.no-spawn` with
`reason: cancelled`. A busy checkout or an expired wait reports the retryable `checkout-busy`
result. Revoked authority keeps the `authority-denied` result.

`github.sync.preflight` records the correlated binding outcome for a GitHub fetch or pull. An
unbound anonymous fetch can succeed for a public repository. If it is refused for authentication,
permissions or a missing repository, the operation returns `github-connection-required`. The
connected outcome also records whether the fetch shared local objects or fell back because of a
shallow checkout, promisor configuration, nested alternates, missing tracking tips or unavailable
metadata. The record contains no remote, repository identity or credential data.

For each machine transfer, `git.machine.transport` reports a correlation ID, destination count
and `transportSource`. The source is `keiko` for governed settings or an explicit bypass,
`git-config` for a host match, `none` for defaults, and `unavailable` for a failed probe or
unsafe setting. Dispatch stops on `transport-unavailable`. The event omits all addresses,
trust paths, configuration text, account details and child output.

`github.fetch.stage-failed` records a closed refusal or failure stage for a connected fetch or
pull. A scratch directory that cannot be made (`scratch-unavailable`) or a credential channel that
cannot attach (`transport-unavailable`) ends the fetch as a classified failure; an authority revoked
as the channel attaches is `authority-changed` and the fetch stops as cancelled, beside the
channel's own `authorization-changed` line. A Chat pull whose upstream cannot be read once more
before the local import stops as `plan-unavailable` before anything is imported. A stage a throw
ended also carries the error's `failureKind`, `frames` and `causeChain`, never its message. A
cleanup failure after import retains the native operation's result. The record contains no ref
names, filesystem paths, remote identifiers or credential data.

A configured CA bundle that Keiko cannot turn into the Git-readable combined bundle is recorded as
the server diagnostic `git.transport.ca-bundle` under the transfer's correlation id, carrying only
the error's class, code, frames and cause chain; the clone, fetch or push then refuses closed as described
above.

`git.sync.destination-pin.stopped` records why an approved Chat fetch or pull stopped. Every stage
but `join-undone`, `other-remote` and `cleanup` ends the run before Git contacts the network or
joins; `cleanup` runs after Git. `join-undone` records that Keiko aborted the merge or rebase its own
join left in progress, with the closed `undone` fact `merge-aborted`, `rebase-aborted` or
`abort-not-proven` (the abort failed or the head was not proven restored; that line is an error with
`write-failed`). A merge or rebase that was the person's own is never aborted and records no such
line. A pull whose branch is switched after its fetch stops before the join as
`destination-changed`, and the join and the abort run for the join's own time, not the sync bound.
The stage `other-remote` is the one closed reason for a pull, connected or not, that names a remote
other than its branch's upstream remote: it joins no upstream and reports nothing as up to date
(`invalid-request`; the connected import has fetched into its private scratch at most, the
unconnected pull ran no Git fetch). The run reads
the remote's effective address once, compares it with the address its card showed and hands Git a
private remote pinned to that address, carrying the remote's other settings (refspecs, tag option,
pruning, proxy, upload-pack command, partial-clone filter and the rest; never a setting of another
remote whose name continues it with a dot). `followRemoteHEAD` is the one setting it does not carry:
Git applies it only under the fetching remote's own name, so the private remote follows nothing and
the run applies the setting for the original remote itself. A pull first fetches every refspec of
the remote through that private remote, as a plain pull does, so the other remote-tracking branches
move and pruning applies; it then names to Git the remote branch it merges. The card captured its
upstream's name, remote and remote branch; right before Git runs the branch's upstream is read once
more (a branch with no commit yet from its settings, under the default refspec only) and all three
must still match, so a branch setting or fetch mapping written afterwards is never followed and a
custom mapping the card showed is kept. Git records `refs/remotes/<remote>/HEAD` on a fetch only
under the remote's own name, so after a successful fetch the run asks the reviewed address for its
HEAD through the same include file and records it for the original remote as `followRemoteHEAD`
says (`create` when unset: only a missing one; `always` also moves it; `never` leaves it), naming
only a remote-tracking branch that exists. The connected GitHub transport's local import of a pull
is held to the same upstream: it imports every refspec, then pulls the card's remote branch by name;
a branch that tracks another upstream by then stops it as `destination-changed` here, and an
upstream it cannot read stops it as `github.fetch.stage-failed` with `plan-unavailable`. The private remote's URL is a random
placeholder only the run's own rewrite rule maps to that address, so a remote or rewrite rule
pointed elsewhere after the last check is never read. The stage is `destination-changed` (the
remote no longer reaches the reviewed address, or a pull's branch tracks another upstream than the
card showed, recorded beside `chat.git.write` with `changed-since-review`), `plan-unavailable` (its
refspecs, settings, address or a pull's upstream could not be read, a value spans a line, or the
upstream is no plain ref), `scratch-unavailable` (the private configuration could not be written) or `cleanup`
(it could not be removed afterwards, the run's own result kept). A stage a throw ended also carries
the error's `failureKind`, `frames` and `causeChain`. The record contains no address, ref name,
filesystem path or credential data.

`github.observation.refused` records the closed observation kind and the refusal reason for a
missing connection or binding, a changed authority or repository identity, an invalid request,
a required workflow outside the current Pod, a GraphQL error, a provider rate limit, or a read
that ran out of time (`timed-out`) or was stopped (`cancelled`), which never reads as a changed
authority. A rate-limited readiness snapshot can carry a bounded retry duration (at most one hour), taken from GitHub's
`Retry-After` or, for a primary limit, its reset time. The Coding Workbench's `keiko_ci_status`
result accepts the same bound, so the model learns the reason and the wait instead of a bare
failure. Raw response data and provider headers stay out of the Activity Log and snapshot.

`github.merge.dispatch-refused` records why a merge was not sent after the pre-dispatch pull request
read: `head-moved`, `base-moved` (the pull request now targets another base branch),
`destination-changed` (another pull request number or base repository), `already-merged`, `closed`,
`draft`, `cancelled`, `timed-out` or `verification-unavailable` with the read's closed status class
(`2xx`, `3xx`, `4xx`, `5xx`, `other`, `transport`, `truncated`, `malformed`). `cancelled` and
`timed-out` name a stopped call, not a revoked authority. A revoked authority is not written here: it
is the `git.delivery.dispatch.no-spawn` line. The line carries the Git Delivery correlation id and a
closed `errorKind` that follows the cause: `cancelled`, `timeout`, `authority-denied` (HTTP 401 or
403), `rate-limited` (429), `target-mutated` (a moved or closed pull request) or `unavailable`. It
never carries a repository, branch or commit.

An everyday Chat GitHub write (`github.create-issue`, `github.comment-issue`, `github.update-issue`
and the other write operations) and the review workflow line `github.review.workflow` record a
declined confirmation as `confirmation-declined`. When the person declined the same change earlier in
the turn, a repeated call is refused without a card and records `confirmation-declined-earlier`. The
same change means the same operation on the same repository with the same arguments (their canonical
digest); a change with any other detail gets its own card. Neither carries an `errorKind`: an everyday
write records both at `info` level, and `github.review.workflow` keeps `warn` for every refusal.

`git.draft-delivery` records `sameBranch` with the verified head and base digests on each durable phase. An issue-free Coding run that starts on an existing review branch observes its own verified commit advance both local refs. Before proposing the push and again before dispatch, Keiko reads the commit object and checks that its sole parent matches the recorded base. An initial commit has no parent and its receipt records the zero object ID. Independent base changes and unexpected parent histories refuse the push with `remote-drift`. When the local candidate refuses a push or a pull request as `remote-drift`, the `failed` line's `code` names the local fact: `local-worktree-not-clean`, `local-head-moved` or `local-tree-changed`.

## Governed index transaction cleanup

A competing Git effect reports `checkout-busy` when a reservation or an admitted or preparing
Workbench run holds its checkout. Pull also refuses with that outcome if the checkout, branch,
configured upstream or requested remote differs from the Git Client preview when checked under the
reservation. The target digest stays out of the evidence. Pull and interactive Git mutations record
`git.delivery.dispatch.no-spawn` with `reason: checkout-busy` and `errorKind: conflict` under the
requesting correlation. Verified commit records its blocked `git.verified-commit` result with
`reason: checkout-busy`. These refusals leave an unused approval valid until its existing deadline.
Stopping a Pull while it waits for the native write gate releases the reservation and records
`git.delivery.dispatch.no-spawn` with `reason: cancelled`. The approval remains unused. Revoked
run authority still reports `authority-denied`. These operations omit the checkout path and the
peer's identity.

A finished run that still offers Undo holds its checkout only against what writes a file. A Git window
switch to a branch at the checked-out commit runs beside the offer when the Local workspace binding
follows it (a paired person's own action), and the Undo stays admitted for that Local checkout under
the new branch name. A switch the offer holds records `git.delivery.dispatch.no-spawn` with
`reason: offered-undo`; a branch the Git window would switch to right after creating it is then not
created. Residual: a program outside Keiko that moves the target branch between that proof and
`git switch` lets the switch change files beside the offer; the Undo still proves every file before
it writes.

`git.verified-commit` carries `openFailedCheckCount` on its `verification` and
`verification-observed` lines (the latter also for a check of a paused run or of a caller that
lost its authority) and on the `verification-discarded` line of an overtaken check: the kinds of checks that ran red (two red test lines count once) on this state of the files and have not
passed again. A `verification` line of a run whose own verdict was passing, with `passed: false` and a `failedCheckCount` of 0 beside a
positive count and no `reason` other than `verification-failed` is a green check held by an earlier red one (a run that skipped some steps and ran at least one logs the same counts and is
refused as `verification-failed`; a run in which no step ran writes no `verification` line and
neither proves nor fails the candidate). In Ask for approval and Supervised
workspace the commit is then refused as `earlier-check-failed`, and `coding-runtime.verification`
records the same word as its `commitProofReason`. Full access commits it with the failing
verification evidence bound.

The state `superseded` of `coding-runtime.verification` says that a result which is not red was
admitted before a red result of the same check arrived: it is not shown and not counted, because
the commit proof does not take it either. The line names the check by `verifierId`.

The state `script-changed` says that a script definition associated with the check differed between
run start and check settlement. The result carries `scriptChanged` for this filesystem observation.
`script-unknown` says that Keiko could not tell
for the package the check ran in, or one its script calls into (`npm test --workspaces`), or
whether words of the line are a call or an argument (`npm test -- -t "npm run lint"`), or that the
line or the scripts are more than Keiko reads for one comparison, so the result claims nothing. An
unchanged script has no line.
An unexpected filesystem failure resolving a script folder or its package manifest writes
`script-probe-failed`, with the check kind, correlation and body-free failure evidence. Keiko
leaves that script's history unknown and can still report an independent proven change. The
verification result still reports the runner's verdict.
These states name the check by `verifierId`. The operation omits script names, text and folders. A
bound runner that finishes successfully reports the phases it ran. A failed runner without that receipt may have
stopped before the named script. Implicit lifecycle phases and shell branches whose execution
cannot be established contribute no proven change.

For a governed check that did not start, the same operation records the existing typed runner code
under the run correlation. `VERIFICATION_RUNNER_UNAVAILABLE` projects as `runner-unavailable`. A
known refusal of the request or admission projects as `runner-refused`. The two outcomes report an
unrun check to the Workbench. Authority revocation also covers checks whose results were withheld
after execution. Its shared code carries no claim about when execution stopped.

`git.leftover-lock.released` is written when Keiko removed Git locks a crashed Keiko had left, before a Git write of the Git window, Chat or a Workbench (`caller` `git-mutation`), a Pull (`pull`), the switch to a pull request (`pull-request-switch`), the selection of a branch (`branch-selection`) or the index part of an Undo (`turn-index`). Keiko signs every lock it creates (`index.lock`, `HEAD.lock`, a branch lock) with a random id it also records in its own state folder (`git-locks/`), a digest of the machine and its process namespace, its process id and the system's uptime. Only a lock whose id this state folder knows and whose process no longer exists, or which was signed before the last restart, is released, so another computer's lock on a shared drive always stays; the proof is repeated and the file removed under an exclusive guard file. A lock without a signature belongs to Git or cannot be proved, so it stays whatever its age, and the write reports `index-locked` or `conflict`. The line carries `lockCount` and never a path or branch.

`git.index-transaction.cleanup-incomplete` is written once when a governed Git index transaction (`caller` `stage`, `unstage` or `turn-index-restore`), the branch ref locks or the HEAD lock of an unborn branch creation (`branch-ref-lock`), or the merge-state removal after a bound commit (`commit-state`) finished but its cleanup could not remove everything. It is never written for a clean cleanup. The transaction's own result is already settled and is never replaced by the cleanup: every step (each quarantine directory, the private index copy, Git's lock, the lock's descriptor, each ref lock, each created ref directory) is its own guarded step, so one transient sharing violation (Windows `EBUSY` or `EPERM`) never skips another and never leaves `index.lock` behind because a quarantine could not be removed. The line carries counts and flags only: `quarantineFailures`, `temporaryIndexLeft` (also set when the gitdir was no longer the locked one, so the private copy could not be removed), `lockLeft` (the lock file stayed, or could not be proved to be this transaction's own and was therefore left alone; the next index write is blocked until it is removed), `descriptorFailures` (a lock descriptor that could not be closed, distinct from the lock file), `refLockFailures`, `directoryFailures` and `stateFileFailures` (`MERGE_MSG`, `MERGE_MODE` or `SQUASH_MSG` that a successful bound commit could not remove, as `git commit` removes them; the commit's success stands). It carries the mutation's `correlationId` when the caller has one (stage, unstage and ref locks); the turn-index undo has none and uses `UNKNOWN_CORRELATION_ID`. A report port that throws or is absent surfaces as the Node process warning `KEIKO_GIT_CLEANUP_UNREPORTED` instead of replacing the result (#4491).

## Undo and Restore changes: files and index

`coding-runtime.revert.applied` and `coding-runtime.revert.refused` record an Undo and a Restore changes of the newest turn. When a settled turn's own edits changed files outside the runtime's record, those files are beyond Undo. One `coding-runtime.revert.refused` line carries `operation: state`, `reason: turn-not-recorded`, `missingFileCount`, `diffFileCount` and `snapshotStepCount`. The latter two count files named in the diff and steps carrying a snapshot id. It also carries `undoRecord` (`absent`, `initialising`, `ready` or `unreadable`) and `dataPathLength`. When the runtime records no files, the window offers no file Undo. The runtime's own file writes (`session.revert.stage` for an Undo, `session.revert.clear` for a Restore) run under a guard (`opencodeRevertGuard.ts`) inside a native-write gate (`nativeWriteGate.ts`). Keiko cannot make those writes conditional and never writes a version of a person's file back into the workspace, so it orders and checks instead. Every write a person makes through Keiko waits for a runtime write in flight and lands right after it, so the person's edit wins: the Files/Editor save, rename, delete, create and copy (`files.ts`), the patch apply (`patchApplyRoutes.ts`) and the search-and-replace apply (`workspaceSearchRoutes.ts`). The Editor agent changeset commit (`agentRoutes.ts`, reachable through `handleEditorAgentActions`), the Git pull (`gitDelivery/syncExecution.ts`; a fetch touches no worktree file) and the Local checkout's branch switch (`task-workspace/local-checkout.ts`) rewrite the worktree too. The pull waits in the gate like the rest; the changeset commit and the branch switch write synchronously and cannot wait, so while a runtime revert write of the workspace is queued or running they refuse instead (the changeset answers `failed` with the retry sentence, the switch `BRANCH_CONFLICT`; each writes `coding-runtime.revert.refused`, `operation: write`, `reason: write-gate-busy`) and, being synchronous, cannot start beside one that begins afterwards. The model's own branch tool (`runtimeGitBranch`) is not a person's write and never runs beside an Undo, which stops the turn first. Two writes are ordered when their roots are the same folder or one contains the other (roots are real paths, lowercased on macOS and Windows), a person's write loops until no related runtime write is queued or running, and both waits are bounded (30 s each) and fail closed: a person's write that waited that long does not run (`HumanWriteGateTimeoutError`; the routes answer 409 `BUSY` with "A Coding run is still writing these files. Try again in a moment." and `coding-runtime.revert.refused` records `operation: write`, `reason: write-gate-timeout` and the wait as `waitBucketMs`, under the request's correlation id or the unknown-correlation id; the Git pull answers `checkout-busy` and the wait timeout remains recorded on that line); a runtime write that waited that long for a person's write sends nothing and fails as `revert-failed` with `errorKind: timeout`. The guard proves the files byte-for-byte as the last step before the request (a file not as proven refuses with `workspace-changed`, nothing is sent, the index returns to the undone state), then reads them once more and settles from the files alone, with no watching. Restore: files that equal the turn's content mean it is applied (a lost answer reports `settlement: response-lost` on `coding-runtime.revert.applied` and the index is finished with it). Files still at the proven undone state have two outcomes. A request that threw a proven refusal is a failure (`revert-failed`: the undo stays staged and the index returns). An answered request wrote nothing and is uncertain (`unexpected-content`), never applied; so is a request that threw without a proven refusal (`call-failed-unknown`). Every other state of the files is uncertain. Undo: the expected result is known per file where the runtime or the turn says it (`absent` for a file the stage reports as added, else the contents the turn's first native edit of the file found, read when that edit was admitted); a file that does not match is uncertain, and a request that threw is uncertain unless it is proven not applied (the runtime refused it with 400, 401, 403, 404, 409, 410, 412, 415 or 422, or the connection was refused before anything was sent; 408, 429 and other statuses that can arrive mid-processing do not count): a timeout, abort, reset or server error may have happened after the runtime began writing, so unchanged files are not proof, and the stage request counts as sent (a later "not applied" settle clears the runtime's own revert first). A clear the runtime refuses with a client error means it held nothing staged and ends the record. A file is proven only through directories that are what their names say: a link or junction in any parent directory, inside or outside the workspace, makes the file unverifiable, checked before and again after its bytes are read. The witness a later Restore proves is what the guard read inside the gate for a file with an expectation or one the stage left untouched; a changed file nothing covers (a file only a shell command changed, or one the stage reply names that the proof before the request did not cover) stays `unverifiable`, so a later Restore refuses it rather than writing the turn's content over what may be a person's edit. Uncertain ends as `coding-runtime.revert.refused` with reason `outcome-uncertain` and the closed `uncertainReason` (`unexpected-content`, `partial-write`, `call-failed-unknown`, `unreadable`). It is never a silent dead end: the record claims nothing staged, and the revert state carries `unsettled: true`, so the Workbench shows a notice in place of Undo and Restore that names the two ways out (bring the files back to the state before or after the turn, or end the run); it keeps a Restore's index moves; the person's next Undo or Restore reads the files again and settles it (files show the turn's content: applied; files show the state before the write: back to an ordinary staged undo with the index rolled back, or ended for an Undo, after the runtime's own staged revert is cleared explicitly when the stage request had been answered, logged as a `coding-runtime.revert.applied` line with `action: cleared`; neither: `workspace-changed`, nothing written); a turn that is admitted (after the agent selection that can refuse it) first reads the files again: a record they settle becomes an ordinary staged undo again (and then blocks the turn like any staged undo); a record they cannot settle is kept and holds the turn, because the runtime's next prompt would otherwise commit its staged revert: the turn is refused with the dispatch reason `revert-unsettled`, logged as operation `submit`, reason `outcome-uncertain` (and a `turn-blocked` line), under the submit request's correlation id, and the composer says that sending is blocked until the undo is settled. The next send reads the files again. An Undo or a Restore asked while the files still settle nothing answers `outcome-uncertain`. A rename, delete or copy proves its entry again, kind included, inside the gate, because the plan was made before the wait. The undo window's end does the same and never commits an uncertain record blindly; a record it cannot settle is not kept (the window closes and the run ends): `commitStagedRevert` answers `unsettled`, and `coding-runtime.undo-window` records `stagedRevert: unsettled` at warn together with a `commit` refusal. Residual: the gate orders only writes made through Keiko. An edit by a program Keiko does not control (an external editor) inside the one HTTP round trip between the proof and the runtime's write is overwritten, and for an Undo of a file with no expectation it is not taken as the stage (the witness stays unverifiable); only a conditional write in the runtime closes the round trip itself. A file that changed after the turn started and before the turn's first native edit of it (by a command, or by a program outside Keiko) has no known start: its change time says so when the edit is admitted, the Undo expects nothing of it and settles, and a later Restore is refused, unless the stage reports the file as added (then `absent` is expected and proven). `unattributedCount` on the `undo` line of `coding-runtime.revert.applied` counts the files taken back that somebody besides the turn's own edits may have changed (no settled edit wrote them, or they changed before or between the turn's edits); the Undo question shows the total and the bounded names it can display. `restoreUnavailable: true` on a successful Undo reports that File Restore lacks a witness. A change within the same millisecond as the turn's start does not show, and what a program saves before the history read that follows an edit counts as that edit's. A native call that hangs holds the gate for related runtime writes until it settles or their wait runs out, and a person's write queued behind it is refused with the retry sentence once its wait runs out. The index part of a Restore that cannot finish is rolled back; a rollback that is refused (a person restaged a path) or fails leaves the retained index outcome at `changed-after-turn` or `unavailable`, is logged as `coding-runtime.revert.refused` (operation `restore`, the request's `correlationId`), and drops the retained index moves so a later Restore still brings the files back without the index part, and that later Restore's `coding-runtime.revert.applied` line carries the kept `indexOutcome` (`changed-after-turn` or `unavailable`) instead of none. A transient rollback failure (a busy `index.lock`) is retried once after a short pause before the moves are dropped. An index move (Undo or Restore) never removes a staged entry that is not part of its plan: a planned path that would share its place with a person's staged entry outside the plan (a file where they staged something below the same name, or something below the name of a file they staged) is drift and answers `changed-after-turn`; the check runs before the private index copy is changed and again on the finished copy, so the copy is never promoted over such an entry (#4491). A planned path whose index entry carries a flag (`skip-worktree`, `assume-unchanged`; read with sparse checkout ignored, because Git hides `skip-worktree` otherwise) is not rewritten, since `update-index --cacheinfo` would clear the flag: the index outcome is `index-flags-changed` and the person's entry stays as it is. A turn whose governed index changes could not all be observed keeps its Undo offered even when nothing is restorable (`indexIncomplete: true`, `indexPathCount` 0) and reports the index `unavailable`, because equal images at the turn's start and end do not prove that nothing happened in between.

Stop closes the Undo client before settlement. It quietly discards late turn images and per-edit
fingerprints. A capture failure on an open client still records `coding-runtime.revert.refused`
with `operation: state` and `reason: revert-failed`.

An Undo or a Restore that writes files first puts an open record on the disk
(`coding-runtime/open-reverts` in Keiko's own state folder, synced before the first write) and
removes it once the outcome is settled; one that cannot be removed is overwritten as settled. A record that is still there at a start means Keiko ended in
between. `coding-runtime.revert.interrupted` says what became of it in `stage`: `found`, `complete`
(every file was already written, the record is removed), `finished` after the person had the rest
written, `dismissed` when they closed the notice, and `dropped` when its run no longer exists, each
with `fileCount`, the files the line is about. Start and retry refusals use
`coding-runtime.operation.refused` with `slotHold: undo-open`. A damaged record is quarantined
and identified by the retained run ID. Its warning remains until dismissed. Dismissing it logs `stage: damage-acknowledged` with run ID and correlation only. Every stage that can identify the action and file count retains both. `coding-runtime.revert.interrupted-failed` names the failed `step`: `plan` (the
runtime named no content, so the rest can only be reported), `read`, `remove` or `finish`. A record
that cannot be written refuses the Undo with the files untouched. A damaged record is kept as `<run>.json.corrupt` and reported
once. An unclear file is one that shows
neither state; it is never written. Only a file whose start the turn saw itself, of a regular kind, in the folder
Keiko knows for the run is offered for finishing. Lines carry counts, never a path.

`coding-runtime.undo-record.unavailable` reports a Windows Undo path over budget after Keiko selects the run directory (`reason: state-path-too-long`, `dataPathLength`, never the path). A shorter state directory cures it. For a new deep standalone run Keiko first tries an installation-specific private directory in verified Local AppData. `coding-runtime.run-state-base` says what became of it: `allocated`, `reused` or `longer` (Local AppData would not be shorter) at a launch, `kept` or `removed` at a sweep, and `passedOverCount`, the names that belong to someone else. A refusal records `coding-runtime.run-state` with `stage=launch`, `startup` or `offline` and `reason=run-state-base-` followed by `access-unproven` (a check failed or ran out of time), `ambiguous-marker`, `in-use` (another program held the folder), `leftover-files`, `names-taken` or `not-a-folder`; after it a launch uses its original state location. A start the person stopped records none. At settlement the Workbench uses this path check when the turn's own edits remain outside an empty diff, the snapshot scan says `absent` or `initialising` and the index offers no Undo. A command or a subagent changes files without an edit of the turn; the window then gets the reason only once Git says that the turn changed files. Other confirmed edits with no target carry `turn-not-recorded`. Both reasons stay with the settled run after its runtime and control have ended, until Keiko itself restarts, and carry no path. On the first read of an earlier process’s finished run without a pending write, `coding-runtime.undo-window` reports `event: ended-with-keiko` once for that run.

`coding-runtime.native-mcp-local.outside-sandbox` records at the start of a sandboxed Windows run how many configured local MCP servers it uses through Keiko's relay (`localServerCount`, never a name or a program). Their processes run outside the run's sandbox (ADR-0043 D21). A local server a run leaves out is counted on `coding-runtime.native-mcp-local.refused` instead.

## Commit drafts and stream recovery

**Draft and stream recovery stay reconstructable.** Commit drafts record model-context bounds, compaction, generation count and reuse as counts and
flags on `git.commit.draft.completed`. The same event carries body-free normalization version/rule and bullet, trailer, continuation and marker counts for generated and reused drafts. Each attempted generation also records its own result and normalization on `git.commit.draft.attempt.completed`. Both operations count blank and nonblank edits and files with blank edits alongside changes to nonblank content. Trailing whitespace alone does not count as changed nonblank content for that file count. Attempt records distinguish a rejected blank-line subject and a provider's HTTP 501 for structured output. The completion record reflects the selected attempt. A staged read failure or a nested-root refusal records a completion under the same correlation as its diagnostic. A protected staged path (for example `.env`) ends the draft before any model call with `GIT_DELIVERY_COMMIT_DRAFT_PATH_DENIED` and `errorKind: "permission-denied"`; it is a policy refusal, so it emits no worktree diagnostic and names no path. Stream startup retries use the existing `gateway.retry.*`
events. Refused prompts retain measured bounds, and generated/reused drafts share a body-free key digest. Browser delivery-loss counts are recorded once after rate admission and before routine diversion. Refused loss-bearing reports return 429 so the browser retains the counts for later delivery; the server alone counts that dropped report, avoiding a second client-post-failed count. Final pagehide loss reports use an independent bounded admission budget, so ordinary report storms cannot discard the closing tab's counters. Stream resources, circuit admissions, spend reservations and completion evidence settle before the terminal done packet reaches a consumer. Neither path records customer diffs or generated text.

## Memory diagnostics and CLI lifecycle

`memory.switch.operator.resolved` records the server's startup memory setting as `on`, `off` or
`invalid`. The latter disables memory and carries warn level. `memory.switch.person.changed`
records the previous and current personal settings after a successful write. Both operations carry
only closed values. `memory.recall.withdrawn` records the deciding switch and whether the server
removed memory during prompt assembly or left it out of a provider attempt that went on without it.
`memory.recall.left-out` records a Chat provider attempt (first send, outage retry, correction or
tool round) whose memories no longer all hold as the turn read them: `outcome: "left-out"` with the
count it left out of the memory and profile blocks before sending, or `outcome: "refused"` with a
closed `reason` (`ambiguous-fence`, `unknown-fence`) when Keiko's own block did not read exactly once
where Keiko composes it (the system messages and the turn's latest user message) and it sent
nothing. Each recalled entry and each standing-profile line is decided on its own; a profile line
also needs its record to stand in the profile now. The person's words and documents are composed with
the fence markers escaped and are never rewritten.

`memory.capture.decision` records the resulting capture or policy refusal without the wording. The
closed refusal reasons include `operator-restriction`, `mode-restriction` and `unattested-recap`.
`memory.vault.records.selected` records `metadataMatchCount` before paging, `selectedCount` for the
result and `listDecodedCount` and `profileDecodedCount` for the bodies opened by each selection.
`decodedCount` is their sum, including separately opened copies of a row. A `clear-preview` reads
only metadata. The `review-queue` selection value remains readable in logs from older installations.

MemoriaViva window mutation stages group start, failure when applicable, and settlement under one
client correlation. Delete, clear, correct, pin and unpin report the elapsed time until the request
settles. The stage evidence contains no entry text, identifier or search query.

Expected Memory capability states and salience extraction/capture summaries use the registered
`server.diagnostic.observation` timeline at info, without an error kind or automatic failure incident
(#4247). Producers explicitly declare `diagnosticOutcome: "routine"`; unclassified diagnostics and
real model, vault or vector-index failures retain the failure channel. Shutdown start is info even
with work in flight; faulted cleanup retains its warning and failure evidence.

`cli.lifecycle.health` counts launch-matched progress observations in `lifeSigns`
and failed reads in `unreadableSigns` on all detached launches. A verified silent
start that needs cleanup reports `health-timeout` and follows the stop operations.
A child that exits reports `process-exited`. A launch kept under tracking because
it still reports work at the ceiling, its ownership is uncertain or the endpoint
answers without proving readiness reports `still-starting`. A busy status writes
its read-only projection through the independent control sink. On Windows each UI process
holds a private pipe for its whole life, so that a later `keiko start` or `keiko stop` can prove
that a process id is still this Keiko without PowerShell. `process.started` carries
`launchWitness: unavailable` when the pipe could not be opened. A forced stop records in
`cli.lifecycle.stop-escalated` how the process was proven: `identitySource` is `launch-witness` or
`process-query` (#4944).

On server startup, `process.started` includes `tempRemoved`, `tempRetained` and `tempFailed`.
These count recovered directories, deferred ownership decisions and failed recovery attempts.
A live owner, an unknown process status or a changed identity prevents removal. A positive failure
count can also mean the private journal was unavailable. The counts contain no folder names,
locations or file contents. `process.heartbeat.tempHandoffFailures` is the cumulative number of child handoffs
whose ownership evidence could not be restored after spawning. The next start retains those folders.

`cli.lifecycle.provisioned-config` records what `keiko start --provisioned-config` did with an
administrator's gateway configuration (ADR-0121 D9), under the start's correlation: `adopted` (new
or changed since the last adoption; it replaces the configuration as a whole), `unchanged`,
`deferred-running` (a running Keiko is never written under), `overridden` (an explicit
`KEIKO_CONFIG_FILE` or `KEIKO_UI_DATA_DIR` wins), `absent`, or at warn `invalid`, `too-large`,
`refused-link`, `read-failed`, `write-failed` and `marker-failed` (the configuration is in force,
its record is not) with the error class. A candidate must load through the gateway's own config
loader before it replaces anything. Never the path, a digest of the content or the content. `portable launch` hands its sink to `keiko start` on every platform,
so a macOS or Linux launch records its health, browser handoff, failure and adoption lines like a
Windows one.

When a turn exhausts its learning retries, `memory.learn.turn.abandoned` records the attempt
count under the turn correlation, with the final learning pass as its parent. Only the opening
turn of a failed window advances. Later turns keep their own retry history.

`memory.learn.pass.settled` also records the backlog of one learning pass: `backlogTurnCount`, the
user turns after each visited Chat’s learned position, including erasure replays, and `oldestBacklogAgeMs`, how long the
oldest of them had waited. See [learning passes](../memory/memoria-viva-learning-passes.md).

`cli.doctor.inventory` records one `keiko doctor` run's install inventory (#3618) under its own
correlation: the number of installs per kind (running entry, project build, project package, PATH
shim, portable registration, launcher record) and per status (`current`, `stale`, `unsupported`,
`ambiguous`, `repair-required`), the shadowed PATH installs and the running install's
`runningPathRole` (`winner`, `shadowed` or `not-on-path`). `runningVersionDiffers` records whether
Doctor found a different readable version at the running entry's own install location. A merged
install counts under its first source. The line also records the number of places not checked
(`skippedCount`), the distinct reason and skip-reason codes, and the failed reads as a count,
closed read steps (`readFailureSteps`) and closed error kinds
(`readFailureKinds`). Never an install's location or version, a PATH entry, an error message or a
user name; the terminal shows the locations. The line
is written only when the runtime state folder already exists, so doctor never creates `.keiko`,
and only after the report is printed and the exit code fixed: a log helper that cannot be loaded
neither hides the report nor changes the exit code, and doctor says so on stderr with the closed
kind.

`cli.repair.records` records a damaged or unreadable launcher-state or portable-registration
verdict from `keiko repair`. It also records launcher record pruning and modified shortcuts.
The repair inspection correlation binds each line in the independent CLI control log. The line
contains the record kind, outcome and any closed error kind. Shortcut checks add the count of
records for missing shortcuts and the counts of modified, unreadable and renewal-required shortcuts.
When `keiko launcher status` detects a Windows shortcut that needs renewal, it uses the same
verdict with the `launcher-status` surface and its own invocation correlation. The line
includes the pruned record count when confirmed. A dry run records zero pruned.

`cli.launcher.entry-selected` records which program `keiko launcher install` chose for the desktop
shortcut: Node with the entry, a program on its own, or the entry alone because the Node path cannot
stand in a Linux or macOS shortcut. The last form finds `node` on the desktop session's `PATH`. The
line stands before the shortcut is written, so it is no proof of one: a shortcut that already exists
can still refuse the write. No path is recorded, and a dry run writes no line.

`cli.uninstall.failed` records a state-file removal error under the uninstall correlation with
`reason=operation-error` and the closed filesystem error code in `failureKind`. Uninstall removes
the Memory key after the other owned files in its folder. If a Memory database file cannot be
removed, its key stays available for a retry after the lock or permission issue is cleared.

## Chat citations

`client.citation.activated` records a citation click and its source selection under the
activation correlation. `reason` describes the source fingerprint: `matched` (one root),
`unmatched`, `absent`, `malformed`, or `ambiguous` (several matches). `outcome` records
`opened`, `open-refused`, `picker-opened`, `picker-dismissed`, or `refused`; an opened picker
is not a successfully opened file. `rootCount` and `matchCount` explain the choice without
recording the fingerprint, file path, source label or citation text. The registered server
projection retains these closed fields on the existing Activity Log timeline.

## Coding Workbench and coding runtime

- `editor.agent.changeset-cleanup` records a pending alias when a refused Windows replacement
  leaves its staging link locked. Later authorized access to that exact target records
  recovery, a still-pending alias or a store failure under the current run. It also
  follows a committed patch when the writer used the
  checked rename fallback, could not remove a retained original, recovered a prior original
  or failed to update a receipt. It records `pendingCount`, `recoveredCount` and `storeFailureCount` under
  the run correlation. When present, `renameFallbackCount` counts changed files that needed a
  rename because hard links were unavailable. The Windows same-name sharing check and normal
  replacing rename do not increment this count. This alone is informational. A warning carries
  the first error's frames and cause classes. No staging name,
  source path, receipt or content enters the log. This cleanup does not change the edit result.
- `coding-runtime.editor-mutation.settled` records `rollback-incomplete` for the exact review
  lease. This also covers a newly created parent directory whose ownership could not be verified
  or whose removal failed during rollback. `coding-runtime.edit.refused` and
  `coding-runtime.run.refusal-escalated` record the first
  such failure as `EDIT_ROLLBACK_INCOMPLETE` with an escalation bound of one.

During a resume or fork, `coding-runtime.session-continuity` identifies a failed session list
or message read with `phase`, `elapsedMs`, `errorClass`, `readFailure`, the closed `transportCode`
when present and `httpStatus` only if that page returned headers. The elapsed time covers that
page attempt, including its body. A `retrying` line identifies the transient failure that led
to the one repeat allowed across both reads. The same startup and request deadlines apply.
The `coding-runtime.operation.refused` line carries `reason` set to `session-read-failed`
and the specific `readFailure`.
The run correlation joins these lines to readiness and settlement. Neither the exception text
nor request or response content is recorded.

`client.coding-run.restored` records, once per distinct restoration, how the Workbench rebuilt a
settled coding run's conversation from Coding History after a reload, under the run's own id (the
correlation its `coding-runtime.history` lines carry). The timeline carries the newest messages the
safe-activity contract's bounds admit (`timelineCount`, `turnCount`, `feedBytes`); every older
message the feed cannot carry stays in the transcript, whole (`transcriptCount`,
`transcriptChars`), so no message of the run is shown in neither place. The restoration reads the
run's messages from the newest end and only as far as the feed can still hold them; everything
older is named for the transcript by position and never examined. `cutCount` counts timeline
messages cut to the per-message bound and `historyTruncated` says Coding History itself cut the
task's messages: only those two leave text shown nowhere, so only they make the page say "Activity
truncated.". Counts only — never a message, path or run name. A run that ends keeps its live tool rows, as OpenCode does: `coding-runtime.safe-activity` records
`event=interrupted` with the closed `reason` (`stop`, `takeover`, or `run-ended` for every other
terminal state: failed, succeeded, budget or time exhausted) and the number of open calls it settled
as `cancelled` (#3907, #4491).

A model's answer is never cut to fit the bounded safe-activity feed (owner decision "Work-ending
limits"). The projection keeps the complete text of every assistant answer the feed lists beside the
feed, under a per-run memory bound, and the feed message names the answer's whole length
(`fullAnswer`) when its segments carry less. `coding-runtime.safe-activity` records
`event=answer-retained reason=feed-bound` the first time an answer outgrows the feed, and
`event=answer-clipped reason=retention-bound` at `warn` when the memory bound cut one, which the
message then shows as cut; `occurrenceCount` is the run's running count of each. The live history's
part bound (a text part up to 64 KiB, a reasoning part up to 16 KiB of UTF-8) is the one bound
before the projection: a longer part reaches the timeline as its prefix and is shown as cut, recorded
once per part as `event=answer-clipped reason=source-bound` (`reasoning-clipped` for reasoning) at
`warn`, while Coding History keeps the part whole for the restored run. The Workbench reads
the rest of a named answer page by page through the authenticated app-session channel:
pages of at most 256 Ki characters. `coding-app-session.answer-page.read` writes one summary line
per answer read, under the run's id: `outcome=served` once the page that reaches the answer's end
is served, with its `offset`, `pageChars` and `answerChars`, `complete`, whether the memory bound
cut the answer (`answerTruncated`) and the message id only as `messageIdSha256`. A refused read
(`outcome=unavailable`: no such run, message, offset or session, or an id that is not a safe
identifier) is written at its 1st, 2nd, 4th, 8th … occurrence on that server, with that running
`occurrenceCount`, so a client retrying a gone answer cannot flood the log. The
browser reports a failed read of the rest under the run's correlation (`errorKind=unavailable`) and
keeps the carried part marked as cut. Restored runs join Coding History's stored chunks of one
answer back into one message and show it whole. Copying an answer as Markdown is offered only for a whole answer,
never a cut, failed or loading one, and is recorded as the closed `answerCopy` outcome, never the
copied text. The model's reasoning is kept the same way:
`event=reasoning-retained reason=feed-bound` the first time it outgrows the feed,
`event=reasoning-clipped reason=retention-bound` at `warn` on a memory-bound cut, and page reads of
it carry `textPart=reasoning` (an answer page `textPart=answer`). Reasoning may hold at most half
of the run's retention bound, so a long chain of thought never pushes an answer out. A live
update's append-only `textDeltas` (at most 32 Ki characters each; a larger growth is read as pages)
are never logged: they carry model text.

Every tool call carries what the model sent and what came back (#4586): a shell's command line, any
other tool's arguments as indented JSON (`input`, up to 4,000 characters), its result as first and
last lines (a file change's diff, any other call's returned content) and its error message. These
texts pass the credential floor, which masks recognised credential forms (such as private-key blocks,
bearer tokens and provider key formats) and the deployment's own secret values; an arbitrary value under a JSON key such as `"password"` is not a recognised form and is
shown as the model wrote it, as it is in a shell command. A
settled call's command, arguments, output, error message and subagent prompt are kept the same way when the
bounded feed sheds them from the row (`detailOmitted`, #4586): the projection holds the shed texts
per call under a bound of 8 Mi characters per run, oldest call first, and releases them when the row
leaves the feed. A shortened native edit can also hold the complete diff of its own call inside
that budget and the Changes panel's existing diff size limit. Opening the row reads the retained
diff through the same authenticated channel. The browser uses the same character bound for held
details. The Workbench reads at most four calls at a time and shows the command with its output.
`coding-app-session.tool-detail.read` writes one line per read under the run's id:
`outcome=served` with whether the detail carried a command, output, error text, task prompt or
arguments (`hasCommand`, `hasOutput`, `hasErrorText`, `hasTaskPrompt`, `hasInput`), its size as
`detailChars` and the call
only as `callIdSha256`. A refused read (`outcome=unavailable`: no such run, call or session, a call
whose detail is no longer held, or an id that is not a safe identifier) is written at its 1st, 2nd,
4th, 8th … occurrence with that running `occurrenceCount`. The texts are secret-redacted before they
are served and never logged. `hasFullDiff` distinguishes a served complete diff from the excerpt
alone. The browser reports a failed read under the run's correlation
(`errorKind=unavailable`) and offers a retry on the row; a call the server no longer holds reads
"details no longer available".

The pictures a person sent with a message are held beside the feed in the same way while the feed
lists the message, and read back one at a time (`GET .../channel/sent-picture`).
`coding-app-session.sent-picture.read` writes one line per served read under the run's id:
`outcome=served` with the picture's size as `pictureBytes` and the message only as
`messageIdSha256`. A refused read (`outcome=unavailable`) is written under the request's own
correlation, at its 1st, 2nd, 4th, 8th … occurrence with that running `occurrenceCount`. A picture
that is gone reads "preview no longer available" on its card. When the read itself fails, the card
offers it again and the browser reports the failure under the run's correlation
(`errorKind=unavailable`). The name and the bytes are never logged. Looking at a picture never
renews the browser session.

A tool update the projection refuses (`event=dropped reason=projection-rejected
rejection=tool-transition-refused`) names the transition it refused: `refusedFromState` (the call's
state in the feed, `absent` when the call is not listed), `refusedToState` (the state the update
asked for), `refusedSignalSource` (`opencode` for OpenCode's part update, `keiko` for Keiko's own
settlement) and the call as `callIdSha256`. That tells an update the feed lost from a genuine
regression without the call id or any tool content.

`coding-repository-handler.settled` counts the hits a repository search left out after the scan:
`staleHitsSkipped` for a file that no longer held the match, `misplacedHitsSkipped` for one that
held it only outside the reported lines (or a hit without lines), `unreadableHitsSkipped` for one
that could no longer be read. A `misplacedHitsSkipped` above zero on a file nobody changed is a
defect in the scan. Such a hit is never shown and no longer fails the search: its other hits are
returned with the `io-error` truncation reason. A path the workspace boundary refuses after the
scan still fails the search (`scope-denied`). The projection reads, redacts and indexes each file
once, however many hits it holds and however the ranked hits of several files interleave, and holds
one file at a time.

The `startupMs` on `security.java-parser.worker-started` includes grammar loading and the first
parse and tree projection of a fixed class. The worker reports readiness before it accepts caller
text. A probe failure is a `start-failed` retirement. The probe is excluded from `parseCount`,
which counts submitted inputs, including the last attempt on a deadline.

`coding-runtime.tool.failed` records one line per tool call that failed, under the run's id, also
for a call the bounded feed had no room for; a call an explicit Stop or takeover cancelled is not a
failure and writes no line (the `interrupted` event above counts those). The line carries the closed `failureOrigin` (`keiko-refused`, `command-failed`, `tool-error`, `timed-out`,
`invalid-arguments`, `cancelled` only as a display state, never logged), the tool's closed class (a native tool's name, `keiko` for Keiko's governed tools,
`other`), a shell's `exitCodeClass` (`none`, `0`, `1`, `2`, `126`, `127`, `signal` for an exit status of
128+n, `other`; a command a signal killed outright reports no exit status, so it is
`command-failed` with `none`, never a stop), how often
that command has failed in the run (`commandFailureCount`) and the run's running totals of failed
calls and of repeated failures. The origin comes from the runtime's own status facts — Keiko's
permission decision, the shell's timeout, kill signal or exit status, the runtime's closed error
type for arguments it could not read (`invalid-arguments`), or the tool's structured error — never
from parsing a message. The command, its output, the tool's error message and the call
id never reach the log; the Workbench row shows them, after the credential floor, and commands are
told apart by a digest held in memory only. A verification or Git step keeps its own outcome
operations and has no failure origin. The closed `gitOutcome` on
`coding-runtime.tool-result-rendered` also preserves `verified-commit-required`, `remote-required`,
`github-origin-required` and `github-connection-required` on a refused delivery, even before a
delivery record exists. `keiko support analyze` therefore shows a run's pattern, for
example twelve command failures and no Keiko refusal.

`coding-runtime.native-tool.denied` records one native permission rejection per call.
The closed `reason` is `approval-declined` or `approval-expired` when the call already carries
that decision. Otherwise `permission-rejected` identifies the runtime's permission check.
Use the run correlation and `callIdSha256` to find every `coding-runtime.native-policy.decided`
for that call, including an external directory check before a shell check. Read the denying
decision's `outcome` and any `authorityReason` there. A decision without a tool source has no
call digest. If the denial has no matching decision, the originating rule is unproven.
The digest covers only the tool call id. Neither event includes the command or the runtime message.

`coding-runtime.native-policy.decided` records each native policy decision under the run's id. Besides
the `permission` class the runtime asked about (an `edit` permission covers edit, write and patch;
`shell` is the command tool), the line carries the closed `toolKind` (O-13): `read`, `glob`, `grep`,
`list`, `edit`, `bash`, `webfetch`, `websearch`, `skill`, `task`, `question`, `todo`, `program` (a
Code Mode program), `schedule`, `session`, `worktree`, `mcp` or `other`. It is derived from the
evaluated permission (an MCP tool by its classification), never from a path, command or argument, so
a log tells a command from a file edit or a scheduled-task change without any body.
On a shared checkout, `workspace-busy` means that an overlapping native write or an Undo or
Restore reservation prevented release of the tool call. Known edit targets can proceed on
disjoint files. An admitted command with unknown targets holds the entire checkout until the
host proves its process tree has exited. The event carries the requesting run's correlation
and omits the path and the peer's identity.
`disk-full` means that the volume had no room for the whole new content of an edit. The runtime empties
a file before it fills it, so a full disk would cut the file off; the edit was refused before that
and nothing was written. A deletion is never refused for this reason. A failed look at the
volume is recorded as `native-edit-room-unknown`, and the edit goes on, as it does on a volume that
reports no size.
`check-unconfirmed` means that no other run was involved: the host could not name the run's own
runtime process, so the project check was not reserved and did not run. The model is told to run the
same command again. `server.diagnostic.failure` with the source `coding-runtime.check-owner` and the
run's correlation precedes it: its error class is `TimeoutError` when the reader of the process list
stalled, and `Error` when it did not start, ended with an error, gave an unusable answer, or gave one
that does not name the run's process. A run without a tracked process leaves no such line. Windows
admits a check without reading the list.
`file-changed` means that a file named by an edit was not the one the change was computed from, or
could no longer be read: found before the question (then nobody was asked, and no
`coding-runtime.approval.decided` line follows for its `requestId`) or after the approval. The edit
was refused and nothing was written. `nothing-to-review` also covers an edit that was never asked
because its change could not be shown whole and true. `editRefusal` names the reason of both:
`changed`; `no-change` (the edit does not apply), `no-file` (no file and no folder at the path, or a link to a folder),
`not-showable` (too large, too many files or no readable diff), `occupied` (a new or moved file would replace one that
exists), `unfaithful` (the shown lines are not the file's), `unreadable` (no UTF-8 text, or larger than
64 MiB), `reindented` (any change of the `patch` tool, whose diff leaves out the indentation) or
`byte-order-mark` (the content adds one that no shown line contains). The change itself is shown on
the approval review only and never reaches the line, which keeps `patchBytes` and counts.
A read or list of an accepted external reference that the same call's approved
`external_directory` card already named (exactly that target, still inside the approved directory)
is recorded with `effect` `ask`, `outcome` `approved`, `approvalCarried` `external-directory` and no
`requestId`: no second card was shown for it. A refusal after such a carried approval (an authority
refusal, a re-check that found the target left the directory) keeps `approvalCarried` and also has
no `requestId`. A search is never carried: it gets a card of its own.

`coding-runtime.tool-output.shortened` records one line per tool call whose result the runtime kept
only the start of for the model (its `tool_output` cap, 51,200 bytes and 2,000 lines, protects the
context window), under the run's id. The line carries the tool's closed class, the bytes the model
kept (`keptBytes`), the lines kept and the lines the whole output had (`keptLines`, `totalLines`,
absent when the runtime stated none; the original byte size is not reported) and the run's running
count. The runtime saves the whole output in its tool-output directory in the run's private home,
which the native policy admits for reads only; neither that path, the output nor the command ever
reaches the log. The Workbench row carries the same counts as an "output shortened" marker. Keiko's
own governed tools bound their results themselves and state `truncated: false`, so they never write
this line.

`coding-runtime.history` records `event=fresh-history-presented` after the native adapter
acknowledges a prompt containing an excerpt of the earlier task conversation and the exact fresh
run's receipt is stored. The line carries the run identifier and no conversation content. An
unavailable receipt write records the body-free persistence failure. The Workbench then keeps
its Coding History wording until the run has a confirmed receipt.

`event=context-restored` records the earlier conversation a fresh runtime session starts with:
`messageCount` messages in `contextByteCount` bytes, of which `cutMessageCount` (0 or 1) carries only
the end of a message the 24,000-byte budget could not hold whole. The budget counts the
UTF-8 bytes of the serialized context, including the message boundaries.

`coding-runtime.history` reads record `taskCount` for the operator's task list. Transcript reads
record the message count and whether the caller chose an earlier page. A navigable page carries
its own complete read. The cursor stays in the response.

`coding-runtime.history` also records a refused history request as `event=refused` under the
request's correlation id, with the closed `errorKind` `unavailable` (404), `conflict` (409) or
`invalid-request` (400). A status or title update checks that the task exists without reading its
messages, so completing a task records `updated` alone. A run that moved onto a task branch of its
own (`keiko_git_branch`) moves its task with it, recorded as `updated` with `branchChanged` under the
run's correlation id and never the branch name; a failure there records `failed` and leaves the
branch move standing (#4491). The branch name reaches only the authenticated in-memory approval
review channel (hash-bound to the approval digest), never the Activity Log. Removing a project that still holds Coding
tasks is refused with `PROJECT_HAS_CODING_TASKS` and deletes nothing unless the person confirmed
removing those tasks with it (`removeCodingHistory=true`), because a removed project takes its Coding
tasks with it. Even then it is refused with `ACTIVE_RUN_CONFLICT` while a run of that repository
is being admitted, or while a live run belongs to that repository or has unresolved ownership. The check covers retired Workbenches and uses Coding History or a
re-proven binding to identify the repository. A run of another repository leaves removal available
while its admission waits. The final admission check and SQLite removal execute synchronously.
A settled run still holding the repository's runtime is reaped, and its own undo window closes
after the commit (#4667). The removal checks Coding tasks again before writing. If a first run's
task overtakes a plain removal, the request reports `refused-coding-tasks`, keeps the repository
and leaves its undo window open (#4667). A scheduled wake continues only a task that is still
active. For a completed task it keeps waiting (#4491).

`project.removal` records every removal of a repository from Keiko under the request's correlation
id, never a path or a name: the closed `outcome` (`removed`, `refused-coding-tasks`,
`refused-run-active`, `refused-not-paired` for a Coding History removal without the paired session,
`refused-multi-root` for one folder of a workspace with several folders, answered as 409
`PROJECT_IN_MULTI_ROOT_WORKSPACE`, `failed` with the envelope's `errorKind`), `repositoryId` (the
repository's opaque id, the one `task-workspace.repository.*` lines carry, once the repository is
resolved), `chatCount` (the chats removed with it, its Coding task chats included),
`codingHistoryRemoved`, `githubAccessRevoked` (the repository's GitHub issue reading was withdrawn in
the same write), `workspacesRemoved` and `workspacesKept` (settled Keiko task worktrees the governed
cleanup removed, and those it left: unfinished, holding changes or not provably Keiko's),
`workspacesRefused` (worktrees whose removal the cleanup refused or could not finish), `sessionsBlocked`
(retained runtime sessions of removed tasks a running process still held, so they stayed),
`attachmentsUnreadable` (image records the vault could not decrypt; they are neither deleted nor
allowed to block the removal), and `runtimeKept` (the removed repository's run still holds the
runtime slot because the stop at its undo window's close and the reap's reconcile both failed; those
failures are logged by the runtime under the run). `completeness` is `partial` when a step around the
commit failed (reading the active binding before it, detaching that binding in the same lane step, or
a cleanup after it), a worktree removal was refused, a session stayed or the runtime slot stayed;
each failed step is reported once as a
body-free diagnostic from `store-handlers.<source>` (`attachment-purge`, `binding-read`,
`binding-detach`, `workspace-cleanup`, `session-prune`). A removal never fails for such a step: the
repository is gone, and the line says what stayed. The repository's sealed image attachments are enumerated once
before its rows go, and only once it is known removable (not one root of a multi-root workspace), so
a vault that cannot be listed leaves it in place for a retry. They are deleted only after the rows are
committed away, so a removal that does not happen loses no image; each image is attempted even when
one deletion fails, and that failure is reported once (#4666, #4667).

`chat.deletion` records the hard deletion of one chat under the request's correlation id, with
`attachmentsUnreadable`: the chat's sealed image records the vault could not decrypt. They are
counted and kept, never deleted blind and never allowed to block the deletion; every record that
decrypts is deleted with the chat (#4667).

`store.chat-text.scrubbed` is written when the background part of a chat or project deletion ends
(ADR-0013). `erasureCount` is the number of deletions it covers, `messageCount` the messages this
try removed, `mergeSteps` the index steps and `attempt` which try it was. `outcome` is `complete`, `busy`
(another connection still read the write-ahead log) or `failed`, whose cause is in the
`store.chat-erasure.scrub` diagnostic with the same correlation id. Anything but `complete` is tried
again after 1, 5 and 30 seconds and then by the next start. `parentCorrelationId` names the latest
request that deleted a chat or project; a scrub that a start resumes or that follows the cleanup of a
managed workspace has none.

`task-workspace.repository.identity-released` is written when a folder registered again at a new
location takes over the filesystem identity its old registration held. It carries only the old
registration's `repositoryId`; the old registration keeps its project and its chats, and only its
claim on the folder ends, so the line tells an operator why that entry has no folder identity any
more (#4667).

`store.workspace-manifest.repaired` is written when the UI store opens and removes workspace
manifests without root rows that an upgrade from a schema below 15 left behind. It carries only
`removedCount`; an open with nothing to repair writes nothing (#4667).

`coding-runtime.run.recovery-pending` is written for each unfinished run found in the global run
ledger at server startup, under that run's diagnostic correlation. The run reports `recovery-required`
including when its previous Workbench falls above the current configured limit. Fields are
`runId`, `revision` and the closed `origin`: `interrupted` when this start closed the run,
`carried-over` when a version before 1.8.0 had left it waiting for a confirmation, and `unchecked`
when the run had ended while Keiko still ran and its Windows process was never proven to be gone.
The run is closed in every case and holds nothing (#4966). A plain Windows run adds an outcome
under the same correlation with `windowsCleanupReason`. Only `absent`, `rebooted` and `stopped`
prove the end. Missing or mismatched identity, ambiguity, an unavailable process list
and an unconfirmed stop leave a note at that run. `stop-unconfirmed` also covers a process as young
as the interrupted run whose parent is missing or younger than it. Startup checks again after the
process disappears or Windows restarts. `check-unfinished` says that Keiko was stopped
while the check still ran; the next start checks that run again. No PID, creation time, boot
time or command output is logged. `coding-app-session.pairing-hold.released` follows under the same
correlation for each run that startup checks: until then no new browser could be paired (ADR-0141
D2). `reason` is `proven-ended` or `not-proven` when the check was over, `bound-passed` when it was
still going on after 60 s, and `shutdown` when Keiko stopped first; `heldMs` is how long it lasted.
`coding-runtime.workspace-selection.refused` records a
refused task-workspace selection under the selection request's correlation id, with the closed
`blockedBy` (`run-starting`, `run-executing`, `runtime-slot-held`) and the `runId` holding
the slot. A removal refused by a pending admission or a ledger run writes the same line under the
removal request's correlation id beside `project.removal` with `refused-run-active` (#4667).
The run id and closed cause are available when the blocking run's Workbench is retired.
A run in recovery names what ended it as `recoveryCause` on `coding-runtime.run.settled`, beside
`failureCode: recovery-required`.

`coding-runtime.run.started` records `bindingDigest` and `workspaceDigest` under the run's correlation.
These are the SHA-256 digests of the selected workspace id and its canonical bound root. The full
lifecycle can be selected by the run's correlation in `keiko support analyze`.
A refused Start or Retry with an active run conflict records its closed cause in
`coding-runtime.operation.refused` as `slotHold`. The client receives the same cause.
`action-finishing` means that an ended run's own action may still write in the folder. That run's
`coding-runtime.reap.stage` lines name the open clean-up (`cleanup-pending`) and its end
(`cleanup-finished`). The folder is held for at most 60 s from the run's end; `folder-hold-expired`
records that it was given back while an action had still not reported its end. An interrupted run
is the new run's `predecessorRunId` (reason `interrupted-run`) only when both are one task: same
task, workspace and issue binding, and the interrupted run's whole predecessor chain is that task. A start of another task or in another repository
continues without lineage. The interrupted run's issue is re-attached only in its own task, and a
start naming another issue is neither refused nor bound by it. A start whose first row cannot be
written is refused as `runtime-failed` with a `coding-runtime.start` diagnostic (`stage=start:reason=snapshot-create`)
under the run's correlation id. If authority was already minted, the host calls `manager.stop`
with the outcome `failed`. An unproven stop retains the workspace and continuing-task reservations
until the owning run can prove cleanup. A continuation's durable History binding commits with the
successor row. Linked across two tasks, the CI-repair lineage refused
every model call of the new run (`git.ci-repair.budget` `invalid-binding`, then
`coding-sidecar.gateway.rejected` `runtime-model-call-denied`) (#4666).

A start whose workspace proof changes during preparation records the closed
`stage=start-scope:reason=workspace-proof-changed` diagnostic under its run id and returns
`workspace-selection-mismatch`. The workspace identity and branch stay out of this diagnostic.
A competing checkout change reports the existing `RUN_ACTIVE` lifecycle refusal.
Cancellation during issue intake records `coding-workbench.issue.resolved` with
`outcome=cancelled` and `reason=aborted` under the pending run correlation. The admission
refusal uses the same correlation and records its closed issue-intake stage. Cancelling a linked
read ends the attachment with its existing cancellation evidence, including
`coding-context.linked-issue-skipped` for the affected reference.

An interrupted run never refuses a start by a person. Its queued messages, its open approvals and
its last action are not sent again. A scheduled continuation of that task waits with `new-message`
until the person's next message has started a run, so nothing goes on by itself. `coding-runtime.history` with
`noteClosed` and the `runId` records that a person closed the note of that run.

At startup and on a retry, `coding-runtime.reap.stage` with `verification-recovery` records
`running` for the same verification process, `reaped` after the owner and possible descendants
have gone, or `unproven` when the reservation must stay. On macOS a reading during which a program
started or ended is taken again, three times at most, before it counts as `unproven`. Only the run correlation and elapsed
probe duration accompany the decision. Process identities stay in the private SQLite ledger.
A list that could not be read is `unproven` as well, and `server.diagnostic.failure` with the source
`coding-runtime.check-owner` precedes it. On Windows `security.windows-program.run` with
`process-table` says why PowerShell gave no answer. The commit is then refused as
`verification-unreadable`.

`coding-runtime.reap.stage` records each step by which the runtime manager ends a run's process
tree under the run's correlation id. It includes the closed `stage` (`control-write-failed`,
`graceful-timed-out`, `graceful-failed`,
`forced`, `force-failed`, `recovery-required`, `recovery-mark-failed`), the closed `outcome`
(`escalated`, `reaped`, `root-only`, `unproven`, `failed`) and `durationMs`. After a proven end,
`cleanup-pending` says that the run's files could not be removed yet, `cleanup-finished` that they are
gone, and `cleanup-release` that giving the folder back failed; none of them asks for recovery. A failing step adds `frames` and
`causeChain`. For `control-write-failed`, duration starts at the most recent control write. The
helper can still confirm a clean stop through its separate reply pipe and successful exit.
A run that needs recovery therefore names the step that left its tree unproven
(#4491).

A run ended by its native resource policy carries `native-memory-bound`, `native-process-bound`,
or `native-resource-monitor-unavailable` as the closed `failureCode` on `coding-runtime.run.settled`
under its own correlation. An exit diagnostic can carry the same closed reason if the supervisor
has reported it by the time the exit arrives. The run stays `recovery-required` when reap proof is
unavailable. The record carries no process names, PIDs, or memory samples. On Windows,
`native-memory-bound` reflects commitment accounting on the run's owning Job Object.
`native-process-bound` means a sample observed that Job's live count at its cap. The kernel
enforces both caps between samples. A brief arrival at the process cap can pass unobserved, and a
nested Job notification alone does not establish that the owning run reached its cap. ADR-0187
records the platform policies and qualification cases.

`coding-runtime.host-memory-admission` records a native start's `queued`, `admitted`, or
`cancelled` state with its run correlation and the current pending and starting counts. A queued
record includes the reason `memory-pressure` for low available bytes, `os-memory-pressure` for an explicit
system warning or critical reading, `in-flight-starts`, or `observation-unavailable`.
On macOS a queued or admitted record also names the system's own memory `pressure` when the host
asked for it: `normal`, `pressured`, `critical`, or `unknown` when the level could not be read. On Windows
`pressured` records a recent Resource Exhaustion Detector warning and `unknown` an unavailable
reading. An empty successful query omits the level. Only the closed status reaches this operation.
An admission at `normal` can lie below the byte budget (ADR-0187). An admitted record carries `waitedMs`, and
`holdEnded: true` when the run went ahead because it had waited the longest hold of one minute, not
because memory became available. While the pressure is `critical` that longest hold does not end the
wait.
The host records a queued reason when it changes. A queued recovery Retry has its successor
correlation before it has a durable run row. Admission reuses the same reservation through native
startup. An ordinary Start already has a durable row while queued. A caller cancellation before
native launch records the queue cancellation and a `coding-runtime.run.settled` event with the
same run correlation and `cancelled` state after the host releases the prepared run. Memory
readings and process details stay private. The owning Workbench reads the same closed reason
while its Start or Retry is queued. Observation uses the admitted request and paired session,
and the reason disappears when the wait settles.

When retention removes a run with an active PR-description generation, `coding-runtime.description`
records `pruned` with that run's correlation ID, the generation version and the closed
`cancelled` classification. The generation releases its capacity so another run can proceed.
After startup recovery of the owned run ledger, `orphan-pruned` records a description job whose
run snapshot is already absent, with the original run correlation and generation version.
The store removes and reports these jobs in bounded batches before reconciling interrupted
generations for retained runs.

`runner.subscriber.failed` records an event listener failure under the runner's correlation with
the closed `runner` lane and lifecycle `eventKind`, plus safe `frames` and `causeChain`. Event
delivery continues to the other listeners. Verification also writes its existing diagnostic.
The line carries no event body, subscriber identity, absolute path or exception text.

`coding-runtime.history.export` records the human's local export of a Coding History task (Export
JSON or Export Markdown; the browser saves the file, nothing is uploaded): `requested`, then
`completed` or `refused` under the request's correlation. A refusal carries one closed reason
(`unauthenticated`, `unavailable`, `invalid-format`, `too-large`, `failed`; a failure also its error
class, frames and cause chain), a completion the format, message, omitted and redacted-message
counts and the byte size. Exports follow the same history cursor as the Workbench until the
transcript ends or the export reaches its byte bound. Message text is stored as the runtime produced it, so the export redacts
every string again with the evidence redactor and masks absolute host paths; no text, title, branch
or path ever enters the line (ADR-0137 D4).

`coding-runtime.history.import` records the human's local import of a saved task (Import task: a
Keiko task export or an OpenCode session transcript the person picks; nothing is fetched or
uploaded): `requested`, then `completed` or `refused` under the request's correlation. A refusal
carries one closed reason (`unauthenticated`, `unavailable`, `no-workspace`, `invalid-document`,
`unsupported-version`, `too-large`, `empty`, `failed`; a failure also its error class, frames and
cause chain), a completion the source, message, omitted, skipped and redacted-message counts and the
byte size. The file's text is untrusted, so it is redacted again before it is stored; no text,
title or path ever enters the line (ADR-0137 D4).

`coding-runtime.repository-relay` records Keiko's repository credential relay (#4522, ADR-0184): a
native run reads the Maven and npm repositories the person configured through a per-run, read-only
capability on the attested loopback origin and never holds a credential Keiko read from a file. A
credential Keiko takes from its own environment stays readable to a macOS shell (ADR-0184 D2). The
line records `bind`
(`bound` or `refused` with a closed `reason`), a refused or `failed` request, and one `settled`
summary per binding when its run is released (request, relayed, refused, failed, cancelled,
upstream client and server error and redirect counts, bytes, duration), under the run's
correlation. The admission line `coding-runtime.native-build-settings.admitted` adds
`relayMavenBoundCount`, `relayNpmBoundCount`, `relayPypiBoundCount` (the person's pip and uv
indexes, #4877), the closed `relayPythonIndexOwner` (`pip`, `uv` or `pip-and-uv`: whose configuration
named them, usable or not, since a tool without an index of its own borrows the other's),
`relayPythonConfigCount` (pip and uv files read) and `relayPythonIndexEnvironment` (a nonempty
index setting in the environment). These describe inputs, including overridden ones, without paths,
addresses or values. The same line includes `relayRefusedCount`, the closed
`relayRefusalReasons` (including `id-ambiguous`, `rewrite-missed` and the informational
`profile-inactive`) and the closed `relayNpmTarballRouting`: how the run's npm reaches its
registries' tarballs. npm moves them onto the relay itself when the default registry is bound and
every bound registry is that URL (`always` below Full access, `registry-host` at Full access,
`npm-default` for the public registry or when no npm registry is bound); otherwise the relay
rewrites each packument's tarball URLs (`relay-url`). The closed `relayNpmRegistryEnvironment` says
how the run's environment names npm's registry: `relay` when an inherited `npm_config_registry` is
replaced by the relay of the bound default registry, `inherited` when an inherited name passes
unchanged because the default registry is not bound, and `none` when the run inherits no name. Never a URL, host, path, artifact coordinate, user name or credential; a
credential in a response is refused (`credential-in-response`), never rewritten. A repository URL is
never interpolated, a resolver never reads a `KEIKO_*` or provider variable, and only the person's
user-level files are read.

`coding-runtime.schedule.wake`, `coding-runtime.schedule.control` and `coding-runtime.schedule.lease`
record scheduled continuations (#4271, ADR-0137). The scheduler inspects retained tasks across all
Workbenches and re-proves the task's workspace from its prior run. Controls resolve the task's
owning run, and pending wake observations use the exact run whose first dispatch was accepted.
A refused dispatch records `refused` with `start-failed`, counts as a missed start and leaves no
pending retention wait. A wake `refused` with `active-run-conflict` is no miss: the schedule stays
due and is tried again. Neither is `unprotected-choice-required` without a run id: the schedules
wait with `unprotected-choice` until the person allows runs without the sandbox, and look again
after an hour. With a run id it counts as a missed start.
The wake line records `started`, `waiting` (closed `wait`:
`run-active`, `workspace-inactive`, `retrying`, `unprotected-choice`, `new-message`; never for the task whose own
wake run holds the slot, since that run fires its due schedules), `refused`, `fired`, `missed`,
`auto-paused`, `removed`, `retain-lost` or `failed`, with the task and schedule digests, the wake
run's id and mode, counts and the due lag; the control line records a human's pause, resume, delete
or list, or the pause after three missed wakes (`initiator` `missed-wakes`) or at once after a wake
whose retained session cannot be continued (`refusal` `session-blocked`, `initiator` `blocked-wake`;
the session continuity line then records `outcome` `blocked` and its closed reason; a copy that
failed on a filesystem or database fault records `outcome` `failed` with `copy-failed` and the wake
counts as a missed `start-failed` instead; either way the run's retention records `skipped` with
`wake-blocked` and keeps the entry), and a listing names its closed `scheduleSource`: `live` when
the task's run held its session and the rows came from that run's database, `retained` otherwise.
Controls for retained schedules remain available while all open Workbenches are admitting or running
other tasks. A due schedule waits with `run-active` when execution capacity is unavailable or its
own task is held by admission or an unresolved retention, and with `new-message` after its last run
was interrupted, until your next message has started a run.
The lease line records Keiko's hold on the runtime's scheduler, its release in the wake run and the
re-hold once the schedule fired. When a wake stops before handoff or a zero-row write confirms Keiko
still holds the lease, the retention line records `skipped` with `wake-blocked` and keeps the
original entry. If the lease write cannot confirm Keiko's hold or a release, it records `refused`
with `wake-handoff-uncertain`. The predecessor's marker was synced before releasing the lease and
keeps it ineligible after an interruption. Checkout records `wake-predecessor-fenced` for the task's
marked canonical entry or separate fenced copy. A scheduled checkout stays `blocked` and does not
retry the handoff. An explicit continuation refuses the earlier session and can start fresh from
Coding History with the corresponding Workbench notice. After a confirmed release or an unconfirmed
handoff, the fenced copy stays through settlement and successor publication. The store removes it
once a durably published successor verifies and identifies that exact fence through its confirmed
handoff, or the usual retention rules remove it. If successor retention fails, its existing closed
refusal or failure outcome describes that attempt. A failed durability check counts the pending
deletion as blocked while the store continues to prune other entries. Lines of one wake run carry
its run id as correlation; lines that belong to no run carry a correlation derived from the
schedule's digest. Never a schedule id, name, cadence or prompt.

`client.coding-workbench.interaction` records, at info and on the routine budget, what the human
did on the Coding Workbench page (#3897): a disclosure opened or closed (`section`, `expanded`), the
progress state (`progressState`), the agent picked (`build`, `plan` or `custom`, never a custom
agent's name), a Start waiting on readiness reads (`start-deferred`) and their completion
(`start-deferred-ready`), carrying the same client correlation ID as a cancellation of that press.
Refresh status samples the same closed progress state again on activation, even at the same
revision. The status and question readers report their own failures.
A pending Start or Retry cancelled explicitly or by closing its Workbench (`start-cancelled`, with the prepared request ID and a Retry's predecessor as its parent correlation, and a closed `startCancelReason`: `by-person`, `draft-changed`, `selection-changed`, `workspace-changed`, `blocked` or `window-closed`), a jump to a pending decision, a decision card whose text is not yet all in view so that allowing waits (`decision-awaits-read`, once per card) and each step the person takes through it with Read on (`decision-read-on`), the unfinished answer and focus handed to the composer when a question closed during typing (`question-focus-kept`, without the question or the text; FU-1222-04.14), an Enter that composer then ignored because the person had neither clicked into it nor left it (`question-enter-ignored`, once for each time the composer took over), a repository bound for trust (its two body-free ids)
and a changeset received for review (`fileCount`). It also records a history task of another
repository or workspace that was not activated (`history-repository-switched`,
`history-workspace-switched`; #4118), a window that kept the task picked from Coding History or
a new task instead of following a settled run of another task (`history-run-held`, once per pick;
#4271), a task shown read-only after its workspace switch was refused (`history-preview-opened`,
under the task read's correlation ID, without task or workspace details, #4944),
a run that needed recovery left with New task (`recovery-left`, once per departure; F30), the starting repository of a window without a stored one, decided only after the
task-workspace state answered (`repository-seeded` from the shell's project or
`repository-seed-skipped` for an active task binding, once per window; #4271; `repository-returned` when the Git window hands a just-added folder back to the window that asked for it, #4371; `repository-reconnected` when choosing a repository whose folder changed reconnected and selected it in one step, U-44), a window whose worktree is gone (`worktree-choice-asked` once per question, then `worktree-choice-new` or `worktree-choice-local` for the person's answer under the same correlation id; nothing is bound in between; #4931), a workspace activation the Workbench requests on its own
(`start-blocked` with the closed `startBlocker` when a person sends a task and Start is withheld, once per try: the condition that withholds Start, for example `source-unverified` for a lapsed or missing tool-calling proof, `run-recovery` or `workspace-unhealthy`; a `…-checking` value means a read or check is still open, a `…-read-failed` value that the read ended in a failure. The composer names the same condition, or the alert or setup step that explains it; `unclassified` means Start was off with no condition to name and is a defect; #4630), (`run-read-superseded`, under the ended Start's or Retry's request ID: a run status read was still bound to that request when it was refused, cancelled or answered, so its answer was dropped and the run is read once more; #4630), (`runtime-readiness-retry` with the closed `readinessRetryOutcome` `started`, `recovered` or `exhausted` and the `attempt` count, under one correlation id per failure streak: a failed runtime readiness read is read again after 2 s, 8 s and 30 s, and a readiness answer anchored to a live run is read again once that run is no longer active; U-37. Pairing reads use the same schedule. Each failure leaves a diagnostic line. After the last attempt, `pairing-failed` identifies the need for a manual browser session recheck (#4630)), (`workspace-activation-requested` with the closed `activationTrigger` `window-selection`, `window-pinned`, `shell-seed` or `active-follow`, under the request's correlation; U-3. A Workbench window that only followed the active workspace and itself started or continued a run pins the repository that run works in (`repositoryPinned` in its persisted configuration, kept across a reload; layouts saved without it still load), so after the run it stays on that repository instead of following the active workspace again until an explicit selection replaces it. A window that follows a worktree pins that worktree's repository the same way, so it asks there when the worktree is gone (#4931). A pin is not a selection: it holds only while it is the active repository or none is active, and once another window moves the active workspace elsewhere the window follows it instead of binding its pin back. A window never pins the run of another window; a window never binds anything while its run state is unread, and the shell's seed never overrides an active workspace. A server selection of the workspace that is already active logs `task-workspace.lifecycle` `activate` with the outcome `unchanged` and ends no undo window) and a refused editor
bridge registration
(`bridge-registration-refused` with the closed `refusal` `root-boundary` or `lease`, under the
refused request's correlation and the run as parent; #4117) and a diff that switched to the
windowed review (`diff-windowed` with the closed `surface` `changeset-review`, `run-changes`,
`answer-diff`, `tool-diff` (a file-change tool call's diff in the run timeline) or `approval-diff`
(the change on a decision card), and `fileCount`, `totalLineCount`, `totalByteCount`; once per diff, not per page turn;
never a path or diff text; #4108). An unpaired window names the missing pairing once, in the
run status sentence, and holds its secondary notices until it is paired; each hold is recorded as
`notice-held` with the closed `notice` (`task-session`, `skills`, `mcp`, `activity`, `questions`,
`editor-bridge`; #3880). `run-identity-observed` records once per live run whether the server
reported the run's model and agent (`modelReported`, `agentReported`) and its closed `toolProfile`
(`native`, `mapped`, `unreported`); `coding-runtime.run.started` carries the started run's closed
`primaryAgent` and `modelIdDigest`, never a model or custom agent name (#4068 W12). A run that changed code and
ended without a passing check after its last change records why, on `coding-runtime.run.settled` as the closed
`verificationGap` (`no-check-run`, `check-failed`, `check-not-started`, `budget-exhausted`; #4491) with
`errorKind=validation-failed` unless a check was blocked. A run entering recovery records
`verificationDebtCarried: true` on its `coding-runtime.run.settled` line when a verification obligation
from its own code changes or its predecessor remains open for its successor. A run that already passed the check
omits the field. The run records why no continuation ran on `coding-runtime.run.verification-continuation` as `state: skipped` with the closed `skipReason`
(`docs-only`, `no-failed-check`, `blocked`, `budget-exhausted`, `already-continued`, `target-unproven`); the one continuation that does
run records `state: continued` with the failed `check`, its `failedCount` and never a path or output. The continuation is a write phase with the run's editable tools and the server cannot narrow what the model changes in it, so it starts only for a check the run itself broke: the same check target passed earlier in the run and fails after a later code edit. A red check that never passed in the run (`target-unproven`) is not repaired automatically; the run settles with its gap and the person decides (U-38, #4491 review). The continuation task still scopes the repair to the person's work, as model steering only; when the run still ends with that check red and no code change after it, `coding-runtime.run.settled` adds the closed `verificationGapDetail: unchanged-after-continuation` beside `verificationGap: check-failed`. What a delivery card showed is `delivery-step-shown` with the closed
`deliveryStep` (`delivery-review`, `stage-review`, `unstage-review`, `commit-review`,
`commit-result`, `draft-delivery`, `ci-readiness`, `journey`) and only that step's closed
`deliveryState` (a review's load state, a commit status, a delivery phase, a CI or journey state;
never a head or tree digest; #4271). `repository-alias-verified` and `repository-alias-unavailable` record the result of resolving the
selected registration to its expected execution root. Once per mounted window, `repository-resolved` records where
its repository came from with the closed `repositorySource`: `window` (its own saved selection,
which the layout retains with its branch and location), `shell` (the folder the shell held) or
`none` (an active task binding met it first); never the path (#4068). These were warn/unknown
`client.diagnostic` notes before and buried the rare real browser failures. The server side of
that bridge records each registration on `editor.agent.bridge-registration` (`registered`,
`refreshed`, `rotated`, or `refused` at warn with the closed root-boundary reason or
`capability-held`). A root-boundary refusal holds until the run or its root changes; only a held
lease is retried with backoff. The editor action queue is bounded by count, by serialized bytes per
session (64 MiB) and by serialized bytes for the process (256 MiB); every `QUEUE_FULL` refusal is
recorded on `editor.agent.action-queue` with the closed `reason` (`queue-count`, `session-bytes`,
`process-bytes`) and the action, session and process counts and bytes (#4107). `gateway.setup.target.accepted` records,
at info, that Gateway Setup accepted a loopback target (KEIKO-0884), with the request correlation
and the closed `targetClass`; it is no longer an error-level `server.diagnostic.failure`.

A confined Windows run (#4068, #4495; ADR-0043 D21) records what its supervisor reports about the
tree, as counts and numbers only. Before dispatch with a supplied search path,
`coding-runtime.launch.phase-settled` records one `windows-search-path` phase with the total omitted
entries, missing entries, filesystem inspection
failures, unavailable ACL answers counted by distinct directory, and whether the inspection deadline
expired. Missing entries are routine. A cancelled inspection produces no failure event. No names,
paths, descriptors or error messages are recorded. An entry without proof remains outside the search
path. `runtime.confinement.stale-grants-swept` carries the launch's two
sweeps: stale tree entries (`removedEntryCount`, `failedCount`) and the profiles of runs whose
supervisor is gone (`removedProfileCount`, `failedProfileCount`); it is written only when a sweep
removed or failed to remove something, and a failed count is a diagnostic.
`runtime.confinement.tree-reaped` carries the tree root's exit code (`rootExitCode`) for every
reaped tree; `0xE04B0001` (3763011585) and `0xE04B0002` (3763011586) are the relay root's own
failures (its routes could not be set up, the runtime could not be created). A refused start names
its step on the `coding-runtime.exit` diagnostic, for example `supervisor-no-desktop` (started from
an SSH or service session); the refusal words are one per supervisor error code and
`nativeRuntimeProcessTree.refusal-codes.test.ts` fails when a code lacks its own.

An unexpected OpenCode exit while awaiting sidecar readiness also records the closed
`runtimeStartupPhase` and `runtimeStartupFailure` on `coding-runtime.exit` after the verified reap
and stream drain. Its classifier inspects at most 16 KiB of startup stderr and 2 KiB per line. A
recognized filesystem startup error may carry a closed `runtimeStartupErrno` of `EACCES`, `EPERM`,
or `ENOENT`. When the captured errors disagree on the errno, the diagnostic omits it. Supervisor
and resource refusals keep their own diagnostics.
A Windows AppContainer filesystem denial may also identify a fixed file operation and one
path role from the admitted launch. A validated extended DOS path is compared in its ordinary
drive form. When no role is confirmed, the diagnostic may record that the path was omitted,
unsupported, outside known roots, or conflicting. The failed npm admission receipt and the
compiled and signed supervisor qualification output retain these closed fields for their matching
run.

A runtime Git `status` reads the repository once: its facts and its answer come from the same raw
scan. `git.raw-status.conversion-settled` (and `.conversion-failed`) additionally carry `listingMs`,
`scanMs`, `settleMs` and `gitSpawnCount`: where the scan's time went and how many Git processes the
operation had started by the settlement. The promisor probe that guards every read runs once per
operation (a read session), not once per read. `git.runtime-action` names a read that ended under the
run as `deadline-exceeded` (the tool's own budget), `signal-aborted` (a Stop while authority held) or
`authority-revoked` (authority lapsed); the model-facing refusal stays `authority-revoked`.

Every runtime Git action, and every governed Git mutation, runs in one read session of its own, so a
tool call costs the processes it needs and nothing else (Windows pays 70 to 130 ms for each).
`git.runtime-action` carries `gitSpawnCount` and `durationMs` for a call that started a Git process,
`git.verified-commit` carries `gitSpawnCount` on its `result` line, and `git.delivery.mutation.completed`
carries both: the processes the action's scope started (its snapshot read, its preflight and every
governed step) and its wall time. A proposal reads the repository once and its redemption reads it
again before anything is written; a task branch asks Git for `refs/heads/<name>` with one
`rev-parse --verify`; the commit signing decision reads the branch the same mutation's preflight snapshot reported
(the adapter binds the commit to the verified head and branch, so no other branch can receive it) and
one fresh `git remote`. The session ends with the call, so a promisor verdict never authorizes a later one.

A stage refused as `unsupported-transformation` carries `stageCause` on its `git.runtime-action`
line: one closed word (`config-unsupported`, `filter-driver`, `attribute-filter`,
`attribute-encoding`, `attribute-ident`, `attribute-line-ending`, `attribute-unreadable` or
`content-conversion`) that names which check refused, never a path, an attribute value or a setting.

## Changing the central embedding model

The start and the run of one change of the central Knowledge Pod embedding model (#4821) share the
correlation of the request that started it. The change keeps that correlation in its stored record.
A later request that stops the change, or finds it without a run and settles or completes it, writes
its lines under its own correlation and names the start as `parentCorrelationId`, also after the run
has failed or Keiko has restarted. The timeline of the start therefore holds these lines too. The link
is missing when the start had no known correlation, when it is the same as the request's own, or
when the change was recorded before the record kept it. `embedding-migration.started` counts the person's choices
(`reindexPodCount`, `deletePodCount`, `leavePodCount`). `embedding-migration.pod-started` names, by its digest, the pod whose passages are being embedded now; `joinedDuringRun` marks a pod that was added while this run was already working; a resumed run counts the pods it found when it began. `embedding-migration.model-adopted` records, by the digest of the model, that Keiko stored a search model: `firstAdoption` is true when none was stored before, and false when a store without indexed pods or an open change followed the configuration to another model. It carries the correlation of the request or sync job that caused it; a background repair has none. `embedding-migration.pod-settled` records
each re-embedded pod's closed `podState` with its `chunkCount` and `embeddedCount`, and a failed pod's
`podErrorKind`. Adapter codes outside the registered set become `unknown`. `embedding-migration.round` records the one-based `round` and `reopenedPodCount`.
The final round fails changed pods and reopens zero. `embedding-migration.waiting` names, by its digest, a pod whose documents are being
processed: the change goes on when that run has ended. `embedding-migration.cut-over` counts the pods moved onto the new model and the pods
left on their old index (`movedPodCount`, `leftPodCount`). `embedding-migration.refused` names one
closed `reason` (`no-central-model`, `migration-not-needed`, `undecided-pods`, `unknown-pod`,
`target-preflight-failed`, `target-not-configured`, `no-migration`, `pods-not-ready`,
`pods-being-indexed`, `already-running`, `pod-not-left-behind`, `cancelled-while-starting`,
`target-changed`, `run-changed`). `embedding-migration.cancelled` counts the dropped shadow vectors.
A stop during the model check of a start that found an earlier change still open ends both and writes
one line for each: the first belongs to the earlier change and counts its vectors, the second belongs
to the new start, which has recorded nothing yet, and counts none.
`embedding-migration.run-failed` records a run that threw, with its `failureKind`, frames and cause
chain; the old model stays active. With a `capsuleIdDigest` it records instead a pod chosen for deletion whose deletion threw: the change goes on, and the pod stays as it is unless it was already gone. A run that ends on its own without publishing its change also writes `embedding-migration.pod-settled` for each pod it
leaves open, under the run's correlation; startup that must settle a lost run links these lines to the original start.
When the server can resume a confirmed run, it records a new `embedding-migration.started` under the
startup correlation with the original start as parent. The earlier completed Pod rows remain ready.
No line carries a model endpoint, a pod name or id, or any text.

Processing a single pod that is still on another model writes `indexing.pod.model-replaced` under the
run's correlation: `outcome` is `reembedded` (the complete new index took the old one's place) or
`index-dropped` (the stored text was unreadable, so the pod has no index until the run has extracted
its documents again), with the `movedVectorCount` and the pod's digest. After `reembedded` the run
reads the documents. Of the `vectorCount` of an `indexing.document.embedded` line, `reusedVectorCount`
were made by that move and not requested again; the field is absent when there are none, and for an
unchanged document that was not read and cut again.
When a table's replacement index was prepared in temporary SQLite tables,
`indexing.document.embedded` records the duration of the final atomic swap in `durationMs`.
Preparation takes place before that measurement and leaves the previous index available to queries.

`indexing.job.finished` names in `podState` what the run left the pod as: `ready`, `stale` or `error`.
A succeeded run with `podState: stale` left a pod that has no vectors while its documents wait to be
read or could not be indexed: it needs processing before it answers again. The field is missing when
the store refused to record the state. A run that stops because its pod was moved to another search
model ends with `failureKind: INCOMPATIBLE_EMBEDDING_IDENTITY`; `podState` is then `ready` when the
pod holds vectors and `error` when it holds none. A connector sync settles the state once more after it has removed
items, also when it ran no indexing. When that changes the state, it writes `indexing.pod.state-settled`
with the pod's digest and the new `podState`, under the sync's run id. The recovery of a run that was
cut off and cannot be continued writes the same line under that run's job id: `ready` when the store
vouches for the index the pod had before, otherwise `error`.
If source discovery was interrupted before it could record a decision, the line includes
`sourceInspectionPending: true`. The pod needs a completed source recheck before it can answer.
When an abandoned run cannot resume, its terminal job, the restored document checkpoint and the Pod
state commit together. The same operation records the state after that commit. A failed recovery write
leaves the run recoverable and records `local-knowledge.indexing-recovery` with its job correlation
and a body-free failure class.

When a source removal settles an abandoned run, the same state line follows the removal commit.
Its state can be `draft` when no sources remain. The observation field describes the sources
that still need inspection after that removal.

A line of an indexing run that reports a throw says where it came from: `frames` are Keiko's own stack
frames, `causeChain` the classes of the errors it wrapped. These lines can carry them:
`indexing.document.failed`, `indexing.document.extraction-failed`,
`indexing.document.page-read-failed`, `indexing.document.skipped` (a file that could not be read again),
`indexing.chunking.failed`, `indexing.discovery.scope-error`, `indexing.job.finished`,
`embedding.preflight.failed`, `embedding.batch.persist-failed` and `embedding.batch.budgeting-failed`.
Each field is missing when it has nothing to say, for example when the error wrapped no other. Both are
missing when nothing was thrown: the search model answered with a refusal, or the file is too large.
`indexing.job.finished` carries them for the failure its `failureKind` names, so also on a succeeded
run in which a document failed. `MAJORITY_DOCUMENTS_FAILED` counts documents and carries neither; the
lines of those documents say why.

`indexing.job.started` says in `answersMeanwhile` whether the pod answers while the run goes on, also
when it continues an interrupted one. `indexing.document.embedded` counts in `replacedVectorCount` the
vectors of the previous version after its complete replacement is published.
`indexing.document.withdrawn` records a committed withdrawal under the job correlation, with
the document digest and a closed reason. It precedes the asynchronous outcome, so a cancellation
can close the run with the confirmed withdrawal already in the timeline.
If the preliminary record failed and the withdrawal itself committed, the same line records
the storage failure class and any available structured diagnostics.

A pod whose policy denies external embeddings is never sent to the new model. Its
`embedding-migration.pod-settled` line reads `podState: failed` with `podErrorKind: policy-denied`.
`target-changed` means that the configured search model or its endpoint no longer matches the one the person chose:
the start is refused, or the running change stops before the next pod. A status read that finds a change with no running job and no Knowledge Pod left in the store
completes it, and writes `embedding-migration.cut-over` under the correlation of the request that
read it, a start request included, linked to the start of that change as above.

`knowledge.store.search-model-record-repair` records that opening the store found an unreadable `record`
of the search model: `active` (the model that answers) or `target` (an open change). `outcome` is
`model-kept` (the last activation or surviving identity supplied the model), `record-removed`
(the store had no pods or model change and can record its configured model again),
`change-discarded` (the open change ended with its `droppedShadowRowCount` shadow vectors; the old
index keeps answering and the hub offers the change again) or `failed` (the change rolled back;
routes that need the record stay unavailable until a later open repairs it). Each decision carries
a store-generated correlation id. A write failure records its closed kind, frames and cause chain.

`indexing.document.extraction-failed` records a recognition refusal with the document correlation
and closed cause. `indexing.document.restored` with `kept-in-place` counts the vectors still present
after a refused replacement. `indexing.document.skipped` with `recognition-retained` means a retry of
the same file left its coverage unchanged. It can carry the recognition refusal even though no
replacement was written.

`batchCount` on `indexing.document.embedding-started` is the number of embedding requests planned
for the document at `batchSize`, written before the first one is sent; it is not the number of
requests that were made. A document in a shared request reads 1.

On a stopped or cancelled first reading, `indexing.document.restored` with `no-snapshot` and
zero restored vectors records that no earlier version existed. A model change still takes precedence.

A table whose stored parser text row is missing fails its bounded read. The activity identifies
the failed document by digest. Keiko never embeds an empty substitute for the missing row.

The bounded lane of `indexing.chunking.failed` uses `policyReason: chunk-count` when the passage
count reaches the configured bound with text still to read. Other failures omit this field.

When an outage breaker stops an isolated embedding retry, `indexing.document.failed` carries
`retryWithheld: true`. The unanswered call was counted earlier. The skipped retry adds no call.

Within a job correlation, `flushId` joins each document's embedding start to the
`embedding.batch.*` calls and one `indexing.embedding.flush` summary. The counts cover the
original group and its chunks once. Duration includes the retries and settlement. `retryCount`
counts transport retry decisions, including partial progress, and additional isolation attempts.
`indexing.embedding.abandoned` counts waiting documents by stop or cancellation reason.
A cancellation during preparation can also return the current document before it joins the queue.

Documents can share one embedding request. `indexing.document.embedding-started` then carries
`flushDocumentCount` and `flushChunkCount`, the documents and chunks in that request. When a shared
request fails and a document is sent again on its own, its line carries `isolationRetry: true`. That line still gives the counts of the failed shared
request.

One refresh of a pod (repository scan, manual crawl, apply step of a connector sync) runs at a time.
A refresh that has to wait writes `indexing.source.refresh-turn` with the pod's digest: `phase` is
`queued` when it starts waiting and `started` when the earlier refresh has ended, `durationMs` is the
time waited so far. Both lines share the refresh's run id as correlation id where its caller gave one
(connector syncs do), else an id of their own. A `queued` line without a `started` line means the
earlier refresh has not ended, or that a sync was cancelled in the second kind of wait, described
next. A refresh cancelled while it waits for an earlier refresh keeps its place and still writes
`started` once that one has ended.

A connector sync that fetched nothing starts no indexing run, unless it moves its pod's index onto
the current search model. Without a run of its own it waits while another run writes the pod, before
it removes documents. It writes the same two lines for each such wait, `started` when the other run
has ended; cancelled before that, it writes no `started` line and removes nothing. Such a sync does
start an indexing run to move a pod with a source that is still on an older search model, or whose
model began to answer with other vectors. That run waits for the other one as every indexing run
does, without `indexing.source.refresh-turn` lines: it writes `indexing.job.received` at once and
`indexing.job.started` only when it has the pod; cancelled while it waits, it writes
`indexing.job.finished` with `jobStatus: cancelled` instead. These lines carry the indexing run's
own id, not the sync's. A refresh with an indexing run of its own publishes its removals before that
run gives the pod to the next one.

A pod's embedding-space fingerprint follows its oldest vectors. A refresh that finds a drifted one
writes `embedding.preflight.identity-refreshed`; while vectors of the earlier space remain, the end
of the same run takes the pod back and writes `embedding.preflight.identity-settled`, on every such
run. A connector sync that removes the last earlier vector writes the same line when it moves the pod
forward.

Every request that connects a source to a pod, gives it a new root or removes one source writes a
`local-knowledge.source.connect` line under its own correlation, with the pod's digest. `route` is
`connect`, `rebind` or `remove`; `scopeKind` is `folder`, `files` or `repository`, and `unknown` when the
request ended before its source was known; `typedFile` is true when a typed path named one file.
A `connected` line carries `confirmed`, true when the request carried the person's confirmation of a broad
folder; the folder is not measured again then.
`outcome` is `connected`, `already-connected`, `removed`, `confirmation-required` (the broad folder's count is on
`local-knowledge.source.confirmation-required`), `refused` or `failed`. A refusal names one closed
`reason`: `invalid-request`, `body-too-large`, `denied-location`, `denied-file`, `path-unavailable`,
`not-a-folder`, `file-too-large`, `capsule-not-found`, `source-not-found`, `indexing-running` or
`duplicate-source`. A failure reads `store-failed` or `internal` and carries its `failureKind`, frames
and cause chain. The line is written once the outcome stands, so an answer that fails afterwards shows
only in the request's own line. It never carries a path, a file name or a source name.

## Knowledge Pods, memory recall and signed runtime admission in a Coding run

`coding-runtime.knowledge-pod` records one Knowledge Pod binding of a native run: `action` is `bind`
or `unbind`, a refused bind names one closed `reason` (`unsupported-runtime`, `pod-unavailable`,
`confirmation-unconfirmed`), and `count` is how many Pods the run was bound to, never their ids,
names or documents.

`coding-runtime.memory-recall` records the run's MemoriaViva recall server: `bind`, each answered
`recall` with the `count` of memories it returned (never their ids or text) and `wordEvidence`
(`read` when the person's message history was large enough for a shared word to count, `too-small`
when it was not, `unavailable` when the counts could not be read, with a diagnostic under the same
correlation id), and `unbind`. On-demand selection records `scoredCount` for candidates with a semantic score,
`belowThresholdCount` for candidates
rejected by the relevance floor, `budgetOmittedCount` for context budget omissions, and `selectedCount`
before the delivery checks and response fitting. The returned `count` can therefore be smaller.
A refused recall carries no `wordEvidence`. A refused
recall names `disabled`, `unavailable` or `invalid-question`; `name-taken` means a configured server
the run selected already holds `keiko-memory`, so recall stepped aside for that run and the person's
server stayed. Knowledge and GitHub Pods refuse the start instead (`mcp-server-name-reserved`), before
the one-use start confirmation is consumed. The recall answer reaches the model fenced as
`<untrusted-memory>` text, fitted at whole entries under the serialized MCP result bound, so `count`
names exactly the memories the answer carries; a refused recall is an MCP error (`isError`). The
memories count as used only once the relay delivered the answer, and a delivery receipt that throws
is reported as a diagnostic under the server's own operation without changing the delivered result.
The start context counts as used (`coding-runtime.project-memory.context` `included`) only once the
native adapter reports that the runtime accepted the prompt that carried it, also when a deferred
first turn builds that prompt later. The run's "Memories used" list lives in one ledger shared by
every Workbench and keeps only the digest of each body the run received: a memory edited since is
not listed. It settles when the run reaches a terminal state and is dropped when the run leaves the
run ledger.

`coding-runtime.signed-runtime-admission` records whether a signed OpenCode runtime approval shipped
in the runtime package was `admitted` or `refused`, with one closed `reason` for a refusal
(`unreadable`, `document-malformed`, `key-untrusted`, `signature-invalid`, `approval-malformed`,
`target-mismatch`, `qualification-mismatch`, `not-newer`, `package-unverified`,
`package-superseded`). A package verdict for an eligible signed approval also carries `keyId`
(the signing key's id), `approvalSha256` (the approval document's digest), `target`, and
`upstreamVersion`. For Workbench activation, the discovery correlation ID joins the signed verdicts
to its `coding-runtime.dev-lane.activated` or `coding-runtime.dev-lane.refused` event. The admitted
verdict identifies the selected approval and each other verdict identifies its own candidate.
`coding-runtime.dev-lane.activated` records lane selection. For a selected runtime,
`coding-runtime.workbench-activation` records the process-wide Workbench verdict as `activated` or
`refused` under the same discovery correlation ID. A refusal names the failed prerequisite
as `loopback-unavailable`, `secure-read-unavailable`, or `gateway-service-unqualified`.
`package-superseded` is a copy ranked below the one that runs, never read; `package-unverified` was
read and failed. A refused approval always falls back to the compiled pin. Approvals carry no
expiry; withdrawing one means removing its key in a Keiko release.

For Workbench reads without the optional reader, a routine `server.diagnostic.observation`
records `coding-runtime.workspace-read` and the source `secure-workspace-text-read.contained`.
`ReaderMissing` or `ReaderPolicyRefused` is the discovery decision. On Windows, `ReaderMissing`
can also record a confirmed missing executable after discovery. `ReaderLaunchRefused` means
the operating system refused to create the reader and point-of-use verification still passed.
The refusal applies to this request only. `ReaderProbeWaiting` means the request used the
contained descriptor while the Windows probe remained under observation.
`ReaderWithoutListing` means the Windows reader works but lists no folder, and the server looked into
one itself for the notice that names what a run leaves out. That lookup, also under `ReaderMissing` or
`ReaderPolicyRefused` where the reader is absent, records `LIST_READ` or
`LIST_REFUSED` for each of the few item folders; a folder the project does not have is `LIST_REFUSED`
without a suffix, which is routine.
On Windows, `ReaderProbeNoReply` and `ReaderProbeWrongReply` describe the definite verdict
of the probe that sends no file request. The shared start check records `SLOW` after 5 seconds without
an answer, `WAITING` at its 60 second limit, `READY` after a valid answer, and a body-free exit code for an unrecognized program.
Transport failures and invalid file replies keep the read closed.
The observation records `TEXT_READ` or `TEXT_REFUSED` for the descriptor attempt; a refusal with a
known system error carries its code, for example `TEXT_REFUSED_EBUSY`. A
read whose proof failed names the closed reason instead, for example `TEXT_REFUSED_CHANGED`.
`TEXT_REFUSED_DIRECTORY_MEMBERSHIP_CHANGED` means that other programs kept creating or removing
files beside the path: Keiko repeats the whole proof a few times and then refuses. A start check that failed
before the program could answer records `FAILED_<code>`, for example `FAILED_EMFILE`. The corresponding
codes for the Windows regular-file fallback are `BYTES_READ`, `BYTES_REFUSED`, `STAT_READ`, and
`STAT_REFUSED`. The Windows directory fallback records `LIST_READ` or `LIST_REFUSED`.
The governed read records its own result after revalidating the live run. Neither reports the
file contents, path or operating system error text.

## Parallel Chats and Coding Workbenches (2026-12-12)

A refused further Chat or Coding Workbench window is recorded as the client stage `chat window
limit` or `workbench window limit`: `started` when the notice opens, `settled` with how the person
resolved it, under one correlation id, with no title, id or content. A request that finds no
Coding Workbench to serve it is answered `409 WORKBENCH_SLOT_UNAVAILABLE` and records
`coding-runtime.workbench-slot.refused` with a closed `reason`. `malformed` means the selection
number could not be read, and `not-open` means the Workbench is outside the configured limit.
Reports from the per-slot release can contain the historical `run-owner-closed` reason. The
runtime resolves known run ids through the ledger independently of the current selection limit.
Workspace transitions that conflict with an admitted run report `RUN_ACTIVE`. Shared checkout
claims record `coding-runtime.workbench-checkout.refused` with a closed reason such as
`workbench-run-active` or `git-mutation-in-flight`. A governed commit that meets a held index lock
records the closed commit refusal cause `index-locked` (class `conflict`).

`chat.turn.carried` ends each Chat turn that used the page's shared connection (ADR-0114 D9), under
the turn's own correlation: `ending` is `answered`, `cut` (the server destroyed the response before
its route finished it, for example a streamed answer whose browser session ended), `reader-left`
(the browser gave the turn up: a stop, a closed window, a switch to another Chat or its own limit
for a silent stream) or `page-closed` (the page's connection ended with the turn still open, also
because the browser session ended or the reader stopped reading), and `openTurns` counts the turns the same page still carried.
The `request` line with `chatTurnCarried: true` records admission to the page (HTTP 202).
Read `chat.turn.carried` under the same correlation id for the turn's own status and ending.
`page-closed` for several turns at the same moment is one lost connection or one ended browser
session, not several failed turns. A lost connection stops the running turns; an ended browser
session cuts what already streams, while a turn answered in one piece whose model call was under way
and needs no further call is still stored. An explicit Stop that reaches this turn through the
same renewed browser session ends it as `reader-left`, even after the page closed. A `status` of 0
means that the turn had no answer head yet. A turn that waits for an approval ends its line with
its reader and goes on, except a streamed one whose browser session ended. A finished turn without this line used a connection of its own.

`chat.attachments.removed` counts the sealed Chat images (`deletedCount`) the store gave up on its
own. `reason` is `expired` (their 30 minutes ended, or the record was malformed; found by a timer, by
the first check after a start, by an upload or by the turn that needed the image) or `made-room` (an
image already used by a turn was displaced by a new upload). A removal found by an upload or a turn
carries that request's correlation. A question asked with such an image can no longer be regenerated (`attachments-unavailable`).

`chat.turn.image.read` writes one line for each request of a paired browser session for a picture
sent with a question, under the request's correlation: `outcome` is `served` with the picture's size
as `sizeBytes`, `gone` (its 30 minutes are over, a newer image displaced it, or it belongs to another
browser session) or `unknown` (no such question, or no such picture with it). A request without a
paired session writes none. A picture that does not show is asked for a second time, so it writes
two lines. The message, the name and the bytes are never logged, and the read never
renews the browser session. The browser reports a picture it could not read, under the correlation of
that second request, and one it read and could not draw (`errorKind=unavailable` both times), and
offers the read again on the card.

`chat.turn.page-refused` says why a page could not be opened (`invalid-key`, `key-in-use`,
`too-many-pages`) or could not carry a turn (`unknown-page`, `foreign-page`, `turn-running`,
`page-full`). The browser hears 400 `CHAT_TURN_PAGE_INVALID` for a page that could not be opened and
409 `CHAT_TURN_PAGE_UNAVAILABLE` for a turn that could not be carried. Such a turn did not start on
that request; its page sends it once more on a connection of its own.

## Coding Workbench changes divider (#4869)

A finished resize of the divider between the changed files list and the diff is the client stage
`workbench pane resize`, `started` and `settled` under one correlation id. Both lines carry
`resizePane` (`workbench-changed-files`) and `resizeInput` (`pointer` or `keyboard`); the settled
line adds `paneWidthBucket`, the list's share of the section in tens of percent (`30-39`). A drag
starts at its first move and settles on release, so a click on the divider records nothing. A burst
of arrow keys is one resize that settles once the keys rest for 800 ms, or when the changes section
unmounts. No file name, path or pixel width is recorded.

A Local, folder, or managed selection emits its successful activation after the workspace row and
pointer commit. A shared Local switch clears the affected peer pointers in that commit. When a
failed Local switch leaves the checkout outcome unverifiable, `task-workspace.lifecycle` records
`POINTER_DRIFT` with `retry-required` under the selection's correlation id. A checkout admission
probe that cannot inspect the Git binding records `verify-head` with `REPOSITORY_UNREACHABLE` and
the hashed workspace identity. If a binding observer fails after commit,
`task-workspace.binding-observer.failed` records the failure without the exception text, repository
details, or the actor. Other observers still receive the committed change.

A selection of the person's own folder that the person did not choose, in a slot that worked there in
a worktree, is refused with `PLACE_CHOICE_REQUIRED` on `task-workspace.lifecycle` (error kind
`authority-denied`). An accepted one that carried the choice records `placeChoice: "person"`. A window
that comes back to a worktree which is gone, or whose task has no row (any more), gets the same code
on the operation `provision`; nothing is made. `driftMarker: "worktree-missing"` says that the folder
is not on the disk; without the marker a folder is there and only the row is missing. The
Workbench's own question is the client stage `worktree-choice-asked`, followed by the answer. The
first start after an older version writes `store.workspace-places.recorded` once when the store
pointed to a worktree: how many repositories and places it recorded, and how many folders could not
be reached at that moment. Such a folder is recorded only under its stored spelling: when that is a
link or a short name, the real folder has no record. The reason for the first one is reported under
the same correlation.

## Coding Workbench request deadlines, Editor and window binding

`client.coding-workbench.request-timed-out` records, at warn on the failure budget, a runtime
request the Coding Workbench gave up on at its own client-side deadline (#4109): the closed `call`
(`status`, `snapshot`, `start`, `approval`, `stop`, `takeover`, `retry`, `pause`,
`resume`, `follow-up`, `revert`, `inbox`, `research-revoke`, `question-answer`,
`question-reject`) and `deadlineMs`, under the failed request's correlation id; a mutation that
Stop preempted is excluded. Readiness, status and snapshot reads have a 10 s client deadline.
Stop has 15 s and the remaining bounded controls have 60 s. Start and recovery Retry use the
server's readiness and launch deadlines. When the caller cancels an admission before its run exists,
the server records `coding-runtime.operation.refused` with the route reason `start-abandoned`.
Pause and Resume check the paired session after every bounded request-body outcome and again at
serialized control admission. Lost admission returns a concealed refusal and records
`coding-runtime.operation.refused` with `authority-resolution-failed` and no run ID. If the client
disconnects after acquiring an admission lease, `coding-app-session.operation.state` records an
`aborted` release.
The browser reconciles a timed-out transport against the server's run state. Stop cancels the
client wait of the mutation in flight, drops queued mutations, and stays enabled
while another mutation is pending. Closed values and one duration only.

`coding-app-session.window-grant.state` records each renewal grant of an open window (ADR-0141 D5):
`granted`, and its end as `quiet-limit` (with `quietMs`), `invalid-clock`, `capacity`, `revoked`,
`signed-out` or `replaced` (the browser received another session). `sleep-not-counted` (with
`uncountedMs`) records a gap longer than two minutes between two observations of which only two
minutes counted as quiet time: the computer slept, the process was suspended or stalled, or the clock
was set forward. Every line carries the number of grants
held and no identity, key or cookie. A refused renewal is the `prove` action of
`coding-app-session.browser-approval.state` with a state other than `active`.
Signing out the last window cancels work sampling immediately. Graph disposal clears
process-local renewal grants before store closure and detaches the registry expiry observer. The existing `server.runtime.shutdown`
start and completion events cover disposal. The grant count excludes previous processes.

`client.stage.settled` records direct focus on the diff viewport at info on the routine budget. Its
closed stage is `diff-viewport-focus`. The event carries no path, line number or diff content.

`client.stage.settled` also records a person's recovery click on a window that is too small to show
its content, at info on the routine budget. The closed stage names the action:
`window-recovery-fit`, `window-recovery-unlock`, `window-recovery-full-screen` or
`window-recovery-workspace-zoom`. The event carries no window title or content.

`client.editor.line-ending.adopted` records, at info and on the routine budget, that the Editor's
Monaco model adopted the line ending of text Keiko wrote into it (#4123): `lineEnding` (`lf`,
`crlf`) and `source` (`buffer-sync` for a controlled sync such as a reload from disk, `host-edit`).
Monaco gives a model created without a line break the platform default, so a Windows browser would
otherwise normalize a reloaded LF file to CRLF and report the unchanged buffer as an unsaved human
edit. The adoption shares the write's undo step. `client.binding.resolved` carries the optional
`projectOpenAttemptCount` when a Chat's project open had to be repeated because a competing
workspace update overtook it; the repeat is bounded to three attempts per routing episode, and an
episode that ends (the project held, the window no longer needs one, or the open failed) frees the
budget for the next one. When every attempt was overtaken, the window stops waiting, shows that the
Chat could not be opened and records `client.binding.project-open-exhausted` at warn (`conflict`,
failure budget) with the required `projectOpenAttemptCount`. Closed values and counts only, never
text or paths.

## Editor workspace replace

`editor.workspace-replace.completed` records a replace preview and the apply that follows it, each on
its own request correlation. `phase` is `preview` or `apply`. A preview line carries `fileCount` and
`editCount` (what the person was shown), `omittedFileCount` (matching files left out) and
`oversizedFileCount` (how many of those would have grown beyond the size bound of a replaced file).
An apply line carries `fileCount` (files written) and `conflictCount` (reviewed files not written).
The search text, the replacement and the paths are never recorded.

The browser stage `editor replace preview` records whether Search published the review.
The settled outcome `stale` means the form or workspace changed, the panel closed, a
newer preview request superseded it, or a source had changed when the browser fetched
it for review. In the last case, other roots may still show their reviews. This stage
uses closed outcomes and durations.
A zero-width edit whose reviewed base differs from the open buffer reports a stale
`editor replace buffer check` stage before any buffer write.

## Folder suggestion in a new window

The browser stage `window folder suggestion` records a Files or Editor creation dialog's
project read. The outcome records an applied suggestion, an unavailable project, a stale
result after a field edit, a cancelled read on close, or a read failure. A failed read
carries the same correlation as its diagnostic. No stage carries folder names or paths.

## Interrupted Chat answers

The `chat.stream.answer-retained` line carries the Chat request correlation, the terminal
`cancelled` or `failed` state and the number of characters committed as an interrupted
answer. The count covers only redacted token frames accepted by the response. A terminal
stream without published text has no retention line. A storage failure uses the existing
Chat stream diagnostic path. Neither path records the answer text.

When storage also refuses to record that a turn ended, as a full disk does, the ending is kept in
memory and repeated before that Chat's messages or draft are read again or something is sent in it,
so the question does not stay running until the next start. Text the person had already seen is tried
first. If that fails, the store retries with the checkpointed prefix in publication order.
Only a turn without a matching checkpoint falls back to ending without text. A repeat that fails for another reason
than storage is given up, is always recorded with `abandoned`, and leaves the turn to the next start.

`chat.turn.settlement-refused` records refused attempts, with the error class and Keiko's stack
frames, each time their number has doubled (1, 2, 4 and so on), so that a disk that stays full does
not write a line per read. The full write and the fallback count separately.
`answerWaiting` says that such text is still kept in memory. `chat.turn.settlement-recovered` records
the attempt that went through: `refusalCount` is the number of refused attempts before it, and
`answerKept` says whether the text was stored. Text that was waiting and is not kept is lost. Both
lines carry the terminal `state` and the correlation of the request that asked the question.

## Verification dependency bootstrap

The `editor.verification.dependencies` line carries a closed `lockfile-mismatch` refusal
when a governed install for verification or the host shell could not use the project's
recorded npm pins. It keeps the verification request's correlation and the consumer if
present. The record carries neither manifest contents nor the recovery message.

## Editor debugging start

`dap.debug-session.startup-attempt-failed` records, at warn, each failed attempt of a debug
session start (#4103): the attempt number, the step that was running (`capsule-launch`,
`capsule-attach`, `endpoint-connect`, `initialize`, `initialized-event`, `configure`,
`configuration-done`, `launch-response`, `mark-running`), the closed `DebugProcessErrorCode` as
`failureCode` (or `unclassified`), whether another attempt follows (`retry`) and the attempt's
`durationMs`, under the start request's correlation id. A start ended `STARTUP_THROTTLED` names
the two attempts the throttle stopped, so the bound that fired is visible. The registry still
allows two attempts per session in a rolling 60 s window.

`dap.debug-session.start-refused` records, at warn, the closed `reason` a start route answered
with instead of an opaque 500: `STARTUP_THROTTLED` (503), `CAPACITY` (429), a previous session
still ending, a session gone while starting or an invalid target (409), an unavailable adapter or a
shutting-down service (503), and any other closed adapter failure (502). The response carries the
same code and the request's correlation id; an unclassified error still reaches the top-level
catch with its frames. Closed values, one count and one duration only.

## Governed macOS check steps without a container runtime (#4878)

`coding-runtime.descendants.swept` is also written for every governed macOS execution-root step that
ran under Seatbelt (ADR-0043 D22): verifier steps and the runtime-target probe under the
verification run's correlation id, command-runner runs under the run's correlation id, and assured
pre-filter steps under `UNKNOWN_CORRELATION_ID`, like their termination lines. The `runId` the line
names is that correlation id. `clean` or `reaped` means every process the step started was proven
ended before the step settled; any other `outcome` is a warning line, and the step failed closed
with `CommandDescendantsUnprovenError` whatever its own exit code was. The CLI's `keiko verify` and
the workflow engine's planned verification run the same sweep but do not record it yet.

The same line can carry `gitAdmission`: whether the step's sandbox may run Apple's Git on the step's
own checkout. It is set for a step without network access. `attested` means the Command Line Tools
Git passed Keiko's check, `fallback-attested` that only the Git inside Xcode did.
`attestation-failed` means neither passed, `no-checkout` that the folder has no `.git` directory of
its own, and `lookup-failed` that Keiko could not tell. It says nothing about process cleanup, which
`outcome` reports.

Which host runs a step is decided before it starts. A verification of a native Workbench run with a
shell shares that run's `node_modules`, which a container built for another platform cannot install
into. On macOS, where Seatbelt and its descendant owner are available, Docker and Podman are then no
candidates, also when they are installed and running, so the step writes this line although the
machine has a container runtime. A run without a shell, and any other verification, keeps the usual
selection.

On Windows without a container runtime (ADR-0043 D20, governed commands) a command-runner run and a
workflow verify stage resolve the same step scope as the verifier, so their
`editor.verification.windows-step-supervisor` and `editor.verification.windows-step-copy` lines
appear under the command run's or the workflow run's correlation id, exactly as a verification run's
do.

## Confined Windows verification steps and the step Node.js

`keiko verify` runs its Windows plan in the workflow stage's step scope, so these lines also
appear for it under its own correlation id. When it cannot verify it records
`cli.verify.not-verified` (`notVerifiedStage`: `step-refused`, `scope-failed` or `interrupted`,
`deniedCount`; a failed scope, or an interrupt that surfaced as an error, adds `frames` and `causeChain`) and exits 3.

`editor.verification.windows-step-refused` records a warning with the closed refusal code
and launch phase. Code zero with `before-launch` records refusal to start the supervisor
or loss of the supervisor before START. The same code carries `startCheck` when the start check
refused the step before it was framed to the supervisor (`spawn-refused`, `probe-waiting`,
`probe-mismatch` or `probe-silent-exit`), also where the verdict was remembered from an earlier
check. A reply or a missing acknowledgement from a running
supervisor never authorizes switching to the host. The rest of this paragraph is about the Coding
Workbench check. A launch probe that failed for
another reason than Windows, the program or its silence leaves the isolated backend selected, and
`editor.verification.workspace` records `probe-failed` on that correlation. A supervisor that is
refused, answers wrongly, exits without its answer or stays silent for 60 seconds lets the check go
on without the sandbox. The same line then records `windows-workbench-host`, and
`runtime.process-guard.unavailable` names the reason. Nobody is asked; up to Keiko 1.15 a question
(`runtime.process-guard.choice-asked`, subject `check`) came first.

`editor.verification.windows-step-toolchain-roots` records `omittedCount` when the launcher
leaves out admitted toolchain directories or narrows the grants after an access refusal.
The count carries no directory names, paths or environment variables. A refusal still has
its own warning on the same correlation. Retrying with narrower grants requires confirmed
removal of every drive mapping, including stranded letters.

`runtime.windows-start-check.completed` records, for one Windows start check, the closed
`program`, its `outcome` and `durationMs`. A start that Windows refuses to create has no such
line; the `coding-runtime.windows-program-probe` diagnostic records `NOT_CREATED_<code>` with the
system's error code, such as `EPERM` or `UNKNOWN`, which tells a block from a missing or locked
file. Before a run Keiko asks whether the supervisor starts. An
answer it need not check for is recorded in a `coding-runtime.windows-program-probe` line under the
start's correlation id: the code `START_KNOWN` means that the answer of the last check was used,
normally the one from the opening of the Workbench, and `OPENING_AWAITED` that the start began to wait
for that check while it still ran. When that check then ends without a verdict, or finds that the
supervisor starts but a launch outdated it meanwhile, the start's own check follows on the same
correlation; a refusal it ends in is used to ask at once. A start while the previous run's Undo is
still open asks twice, so it can show its own check and then `START_KNOWN`. A start does not wait for a check
that another start makes. After a yes to runs a start neither checks nor writes such a line. The launch then prepares and starts its own copy, so a block since that check appears there: as
`runtime.process-guard.choice-asked` when Windows refuses the copy or its start, or as
`runtime.confinement.failed` with `probe-silent-exit`, `probe-mismatch` or `probe-timeout` when the
supervisor starts without proving itself. The run then fails. After a `probe-timeout` the next start
checks first and asks unless the supervisor starts; after the two others Keiko remembers the refusal
and the next start asks without starting the supervisor again, until the Workbench is opened anew.

`project.launch-directory.seeded` records whether a start counted as opening its launch folder
(`registered`) or left a known project as it was (`kept`), including a project registered under
another spelling of its path. `unreadableFolderCount` counts stored folders of projects without a
workspace record that the system refused to resolve while looking for a known project. These folders
are passed over, and the log carries only the count.

`runtime.process-guard.unavailable` identifies the Windows fallback on the run correlation.
The reason `chosen-standalone` is no fault: the person chose, for this project, the conditions of
OpenCode alone, so the line is informational. `missing` or `policy-refused` covers discovery or private copy preparation. A refused
creation after preparation records `spawn-refused`. The lane event carries digests only for
the native images actually verified.

`runtime.process-guard.choice-asked` records that Keiko held back a run or its project checks
(`subject`), because they would have worked without the Windows sandbox, whether the program
did not start or its start check got no answer (`reason`) and what the check found (`outcome`). `runtime.process-guard.choice-answered`
records the person's `decision`. A question and its answer share one
correlation id. For checks it is the run's. A question about a run is normally asked before the run
exists and carries the start request's id; where only the launch met the refused program, it carries
the run's. Each held start writes its own asked line. The first answer is written once for every start
that waits; a later one that no start waits for carries the id of its own request. `withdrawn` means
that Windows started the supervisor first, `superseded` that 32 newer starts were refused and Keiko
no longer keeps this one. A yes lets every
start of the same page go on. An asked line without an answer therefore does
not show that nothing started: look for the run. A yes from earlier in the same Keiko process is not
recorded again.

`runtime.process-guard.notice-closed` records that a person closed the notice about such a run, under
the request correlation. Its closed `outcome` is `closed`, or `already-closed` when the notice was
closed before, in another window or tab or by a repeated request. The close holds until Keiko is
started again; no file keeps it.

`runtime.windows-commands.notice` records the opaque program start and the number of new
notices claimed by this request (zero or one) with the request correlation. It carries no path,
project identifier, script, command or account name. The installation preferences remember the first display of
the commands notice separately. Displaying it neither grants permission nor closes a process-guard
notice. The runtime keeps the existing standalone marker on each run for historical readers.

`runtime.process-guard.unguarded-reap` records whether the observed tree ended, how many descendants
were tracked and how many successfully signalled descendants disappeared from the final table.
A final list still containing the original root or any observed descendant leaves the outcome
unproven. The informational `root-only` outcome confirms the plain Windows child exited.
The field `rootOnlyReason` distinguishes `table-denied`, when policy denied every reader launch
or WMI query or no reader ever identified itself, from `early-exit`, when the child exited before identification and every snapshot
omitted both its PID and any possible child, and `unlinked-process`, when the observed root exited
and the final list shows a process as young as the run whose parent is gone or whose parent's PID was
reused. The last reason applies when earlier process lists cannot establish foreign ancestry for
that exact process identity. Keiko never signals the unattributed process. Only `proven` confirms
complete cleanup of the observed tree. An unproven outcome names in `unprovenStage` what gave no
proof: `root-alive` (the child did not exit in time or the final list still shows it),
`table-unreadable` (no usable process list), `descendants-alive`, `root-unverified` (Keiko could not
confirm the child's identity before stopping it) or `root-unidentified` (it was never identified while
it ran).

`runtime.confinement.job-reconciled` records the cleanup check after a Windows supervisor
exits and its control channel drains without a receipt. The `helper` source checks the original
job only after LAUNCHED. An existing job is terminated and checked for zero active processes.
The `process-table` source checks the observed family when the verifier cannot start,
exits without a receipt, times out without reply bytes or control damage, or no launch
acknowledgment bound the job name. A timed-out `helper` check records `unproven` and
`timeoutPhase` of `before-dispatch` or `after-dispatch`. A read-only check has its own
existing wait. Its timeout records `timeoutPhase` of `process-table`. The `proven` outcome
requires native proof or a fully observed family that has disappeared. The `root-only`
outcome records the supervisor's exit when the final list excludes every known and possible
child but the launch or family was never established. An unreadable final table, a surviving
candidate or damaged verifier evidence leaves the check `unproven`. Only the original
supervisor's reap receipt supplies the runtime exit code.

`editor.runtime-changeset.denied` records the closed reason for refusing a runtime mutation,
including a missing or inconsistent run binding. It uses the run correlation when valid. The
diagnostic for a thrown lease or workspace error retains its error classes and source frames.
Neither line includes the workspace identity, file name, exception message or patch.
The matching `coding-runtime.edit.refused` line carries a closed cause for the tool and the
timeline. A failed review, missing permission, changed workspace, busy writer, failed validation,
rolled-back write and incomplete rollback have distinct reasons. A failed session lookup adds
`stage` = `session-list` alongside the original client reason and error kind. The edit was never
submitted. A missing result after dispatch tells the caller to check the files before continuing.
Only historical events use `EDIT_MUTATION_FAILED`.

For a changeset write failure, the server diagnostic for `editor.agent.commitChangeset` uses the
authority run correlation when available. Its cause chain contains error classes only. The
operator message distinguishes incomplete rollback. The model gateway outcome records output
volume. Live speed samples contain only the run identifier, optional turn identifier, step and
character count on the paired channel. A slow client can miss samples.

`editor.verification.windows-step-supervisor` records, once per resolution of a verification run's
Windows step backend (#4496, #4492; ADR-0043 D21), the supervisor's closed `outcome`, the count of
read roots, whether a Maven step may read the person's repository (`mavenRepository`) and, new with
#4492, the runtime's patched Node.js as the closed `stepNode`: `patched` (the folder is a real
folder that holds exactly the pinned `node.exe`), `absent` (the runtime carries none, this server
has no pin, or there is no supervisor to find the runtime from) or `mismatch` (the folder, its
contents or the bytes are not the pinned build; it is never offered). With `absent` or `mismatch`
the steps run exactly as they did before, so a project that needs no Node.js is unaffected and the
log names why a Node.js step may hang. A file that could not be read to verify it also answers
`mismatch` and carries the diagnostic `editor.verification.windows-step-supervisor.step-node-unreadable`
with a correlation id. `stepNodeMismatch` names the check a `mismatch` missed (`not-real-folder`,
`extra-entries`, `not-ordinary-file`, `size`, `hash` or `unreadable`; `none` otherwise), so a log
tells a stale package from a rewritten file. #4496 adds, as counts per reason and never as paths,
the named toolchain homes left out, once per real folder however many homes name it (a home that
is unset or does not resolve to a drive folder is not counted): `readRootRefusedDriveRootCount` (the
home is a drive root), `readRootRefusedM2Count` (the home holds or sits in the profile's `.m2`,
named or relocated), `readRootRefusedCredentialCount` (it holds or sits in one of the profile's
credential stores, named or relocated, or holds a credential-named entry) and
`readRootRefusedUnlistableCount` (it cannot be listed), and `profileKnown`: without a known profile
folder every step is refused with "the user profile folder is unknown".

`editor.verification.windows-step-node` records, at the start of each step that holds a verified
step Node.js, what the step does with it, on the run's correlation id: `image` (`step-node` when the
step starts the step Node.js directly, for a command named `node` or an npm or npx started through
it, `resolved` otherwise), `npmLaunch` (`step-node`, `npm-copy` for Keiko's copy of the installed
npm, `install-cmd` or `not-npm`), `npmFallback`
(`none`, `cli-missing` when the install has no `npm-cli.js` or `npx-cli.js`, `cli-outside-grant`
when it resolves outside the install's folder), `pathPrefixed` and `placement` (`applied`, or
`inside-execution-root` for a folder the step may modify, which is never used). Closed values only:
never a path.

`editor.verification.windows-step-npm` records Keiko's copy of an installed npm on the run's
correlation. Keiko makes one after Windows refused the grants of an npm step with code 8, which a
standard user's Node.js from the official installer always meets. `outcome` is `copied`, `reused`
(install and copy were read again and are unchanged), `unavailable` with the closed `reason`
(`missing`, `outside-install`, `link`, `too-large`, `changed`, `folder-unsupported` for a
temporary folder on a network share, `copy-failed`), or `confirmed` when the
step ran from the copy. The supervisor names no folder with code 8. `refusedFolder` is `toolchain`
only on a `confirmed` line: the step ran with only the toolchain folder replaced, which points to
that folder unless the refusal was a passing one. It is `unknown` on every other line. `fileCount`, `byteCount` and `durationMs`
are the size of the copy and the time to make or compare it. `omittedSettingCount` counts lines of
npm's built-in `npmrc` left out: a login, a comment, a setting for one registry, or any line that is not plainly a setting, and `removedCopyCount`
and `retainedCopyCount` the copies no longer used that were removed or could not be removed. A `windows-step-refused` warning with code 8 followed by `confirmed`
on the same correlation is a check that ran. After two such cures, of refusals at least a minute apart, of an
install, later steps start from the copy without a refusal until Keiko exits.

`editor.verification.windows-script-probe` records, on the run's correlation, one question Keiko asks
after an npm step on Windows ended with exit code 1 and printed nothing after npm's own header: does
Windows run that script file here? Keiko starts the same file once more the same way, in a form in which it
does nothing, for at most 30 s and never longer than the step had left. `outcome` is
`refused` (a warning: the check could not be completed, and the person reads "Cannot run here"),
`ran` or `inconclusive`, which both leave the step an ordinary failure; `durationMs` is the time of
the question. Closed values only: never a command, an output or a path.

`editor.verification.container-engine` records, for each installed container engine a governed check
would have used, how it answered (`engine`: `docker` or `podman`): `engineState` is `answered` (the
check may use it), `refused` (stopped, or an endpoint that is not local), `unanswered` (no answer in
time), `rejected` (it answered with an error, such as one that is still starting) or
`foreign-platform` (it runs Windows containers, which cannot run the Linux steps). Every state but
`answered` counts as not installed, and the next backend is chosen.

The `editor.verification.execute` completion line splits the Windows part of `probeDurationMs`
(#4491): `supervisorAttestationMs` is the supervisor's size and digest check and `stepNodeAttestationMs`
the step Node.js's digest, both read per verification and never remembered (Windows only);
`stepCopyCleanupMs` and `stepCopyCleanupRetryCount` are the removal of the run's private step copy
after the last step, inside the exclusive workspace scope, and how many times that removal was
retried. All four are whole milliseconds or a count, omitted when the run did not measure them.

### Approved package scripts bind the verification effect (#4491)

A script step of a verification run is bound to the package scripts the person approved. The plan
carries the digest of the package's whole script table (pre and post scripts included); the effect
re-proves it after the exclusive workspace queue and the dependency bootstrap, per step, and again
once the step ended (a nested package-manager call may have read a changed file; the step is then
`denied`, never reported as the approved scripts' outcome). A run that must be approved and arrives
without the digest refuses its script steps (`approval-missing`).

On macOS and Linux the effect does not start `npm run`, which would read `package.json` again in a
process of its own. It reads the manifest once and runs the bytes of that read through `/bin/sh -c`,
in npm's order (`pre<name>`, `<name>`, `post<name>`; only `<name>` under `ignore-scripts=true`), with
PATH prefixed by every `node_modules/.bin` from the package folder up to the workspace root and the
`NODE`, `npm_lifecycle_*`, `npm_package_*`, `npm_node_execpath`, `npm_execpath` and `INIT_CWD`
values npm sets (`npm_config_user_agent` is not set: it needs the npm version and the person's user
config). The step still reports `npm`, its arguments and its own status; the egress sandbox and the
workspace boundary are the ones the npm step runs under. A script with a NUL character or beyond
64 KiB (256 KiB in all) is refused before the spawn. Whether yarn or pnpm run a script's pre
and post scripts is read from the root `packageManager` field and the manager's own setting. Yarn
Berry (2 and later) runs none and yarn classic runs them. pnpm runs them unless
`enablePrePostScripts` is false (documented default: true, pnpm.io/settings): an explicit `false`
(`pnpm-workspace.yaml`, `package.json#pnpm` or the `.npmrc` key `enable-pre-post-scripts`) runs main
only, an explicit `true` runs pre, main and post in npm order, and with no setting pnpm 8 and later
run the pair. With no setting, pnpm 7 (whose default changed around then and is not verified here),
an older pnpm or an absent or unknown version with a pre or post script is `lifecycle-order-unknown`.
`NODE`, `npm_node_execpath` and `npm_execpath` name host paths and are set
only when the step runs on the host, never inside a container. The unit-test and bug-investigation
workflows bind their `test` script step the same way, from the read that built their plan. Yarn
Berry and pnpm scripts run
through `/bin/sh`, not through yarn's portable shell or pnpm's own runner, and the package manager is
never invoked, so a setting that only changes the manager (such as `yarnPath`) cannot change which
bytes run. The digest is re-proved after every step too, and that denial is kept in bound mode: a
script that rewrites its own `package.json`, or a nested `npm run other` that re-reads a changed one,
is denied after it ran, because its outcome is not the approved scripts' outcome. Every server
execution requires the digest (`executeVerificationEnforced` always sets `requireApprovedScripts`, the
run engine derives the digest at plan time); only `keiko verify` on the CLI, a direct user action on
the person's own folder, runs scripts without it. A Windows step that runs in a Linux container (Docker or Podman) binds the same way, because
the container has `sh`; only the Windows AppContainer keeps running the package manager against the
run's private step copy, re-proving the digest before and after each step. The unit-test and
bug-investigation workflows pass no Windows step supervisor (they never did), so on Windows they run
only where a container runtime answers, and are denied as isolation unavailable otherwise. `enablePrePostScripts` is read from `pnpm-workspace.yaml` and
`package.json#pnpm` (top-level keys only), and a value that is not a boolean is refused. The root manifest is read once for both its `packageManager` and its `pnpm` key.

`editor.verification.script-binding` (new operation, #4491) records one line per script step, on the
run's correlation id, written as the effect decides each step (a run that is cancelled or fails later
has still logged the refusals it reached; nothing is capped or dropped): `outcome` (closed) and
`scriptStepOrdinal` (the 0-based ordinal among the run's script steps, not the plan step index). `outcome` is `bound` (Keiko ran the
approved bytes), `fenced-windows` (package manager on the private step copy, under the digest
fence), `scripts-changed` (the scripts differ from the approval, before or during the step) or
`refused:<reason>`. `scripts-changed` and every `refused:` outcome are the diagnostic facts. A
refused or changed step is also a `denied` result in the persisted, body-free report whose detail
is `scripts could not be bound to the approved bytes: <reason>. <one plain sentence and next step>`
or `scripts changed after approval: ...`. The reasons are `script-shell-configured`,
`ignore-scripts-configured` (a value that is not a boolean, or any `ignore-scripts` for yarn or
pnpm), `package-manager-configuration` (`scripts-prepend-node-path`, `enable-pre-post-scripts`,
`enableScripts`, a `node-linker` value the manager cannot run from node_modules, or an unreadable rc
file), `lifecycle-order-unknown` (yarn or pnpm
with a pre or post script), `package-config-unsupported`, `script-not-runnable`,
`yarn-pnp-unsupported` (a `.pnp.cjs`, `.pnp.js` or `.pnp.loader.mjs`, or `node-linker` / `nodeLinker`
set to `pnp`) and `approval-missing` and `windows-step-copy-missing` (a Windows step without the run's private step copy is refused: the fence would otherwise read the live folder). `node-linker` is read per manager: npm ignores it; yarn accepts
`node-modules`; pnpm accepts `isolated` and `hoisted`.

Only the project's own files are read, and never the person's home `.npmrc`. For npm that is the
`.npmrc` of the package folder, as npm reads with that folder as its prefix (the workspace root's
when the root is the package), and keys inside an ini `[section]` are not top-level configuration
and are ignored, as npm's ini reader treats them. For yarn and pnpm the `.npmrc`, `.yarnrc` and
`.yarnrc.yml` of the workspace root and the package folder are read, with yarn's camelCase keys
(`scriptShell`, `enableScripts`, `nodeLinker`) matched in their kebab form. `ignore-scripts=true` of
that `.npmrc` (the package folder's wins) or of `package.json` `config` is reproduced for npm as npm
documents it: the named script still runs, without its pre and post scripts.

## Gateway readiness, model activation and the tool-calling check

`gateway.conversation.admission` records the closed decision before a conversation model call,
with admitted and current configuration generations and the request correlation. A successful startup
observation remains usable for the same configuration generation; its age is diagnostic only
(`allowed-fresh` or `allowed-cached`). Conversation requests, page loads, model-list reads and
Workbench choices never initiate another readiness probe. Configuration replacement invalidates the
observation; a failed or missing result requires explicit verification in Settings > Models.
A Knowledge Pod question with a model that has no verified tool calling is answered in plain text when
the turn needs no other tool (no enabled MCP server, no Jira Pod, no GitHub Pod): `allowed-without-tools`
records it with the tool-calling `reason`. A Chat with a GitHub Pod is refused for such a model on every
route, also with no other source or only folders: `observation-unavailable` with the same `reason`.
A definitive authentication or missing-model failure on a real model call withdraws that exact
current observation (`provider-rejected`); a late failure cannot overwrite a replacement generation
or a newer verification. Rate limits, timeouts and transient provider errors do not erase a proved
capability. Refusals distinguish model or generation replacement, absent observations, failed probes
and invalid timestamps without recording model names, requests or answers. An uninvoked model port
consumes no physical synthesis attempt or uncertain output reservation; actual interrupted provider
calls retain conservative accounting.

Keiko lists every model a gateway offers through metadata requests, which cost nothing, and sends
an inference request only to a model a person activated (#4351, owner decision 2026-11-13; manual
activation, product decision 2026-11-16): a check loads the model, which on a shared gateway evicts
a model somebody else is using. Startup checks no chat model and starts no tool-calling proof; every
chat model is inactive until the person activates it from its row in Settings > Models, one model at a time, and then stays activated across restarts and updates until a changed connection, Deactivate or a proven failure (owner decisions 2026-11-28 and 2026-12-18; `gateway.activation.persistence` records the restored count and the count discarded per closed reason, body-free, and `set-aside` when a record refused for its permissions was renamed before a change was written), and that activation is its readiness check. Saving the configuration again deactivates only the models whose connection or credential
changed or that were removed (`gateway.activation.persistence`, reason `configuration-changed`, with a count), and the person can deactivate an activated model there again (Deactivate,
`POST /api/gateway/readiness/deactivation`): that sends nothing to the provider, the model leaves the
Chat picker and is refused until it is activated anew, and a deactivation while that model's check
still runs is refused (`gateway.readiness.deactivation` records the closed outcome: `deactivated`, `not-activated`, `check-running`,
`unknown-model`, `bad-request`, or `record-failed`). `record-failed` means the process deactivated the model but the activation record could not be rewritten; the route answers
500 `RECORD_FAILED`, the record is withdrawn whole so the model cannot come back at a restart (a refused record that could not be renamed stays untouched and is not used), and a repeated Deactivate retries it. The discard reasons of `gateway.activation.persistence` are `first-start`, `unreadable`,
`format-changed` (a record of an older file format, never migrated), `foreign-installation`, `configuration-changed`, `credential-changed`, `deactivated`, `invalidated` and `capacity`. The record holds at most 512 activations, exactly what a restart reads back; any activation beyond that is not stored and is counted under `capacity` at the write, and entries past that bound in a record found at start are counted under `capacity` too, once, when the record is rewritten without them. `unreadable` also counts entries inside an otherwise accepted record that failed to parse; they are dropped by the rewrite, and a failed rewrite of such a record never withdraws its valid entries. An update keeps the record and only restamps its product version (owner decision 2026-12-18); a failed restamp is reported on `gateway.activation.persist` and keeps the record. The `unreadable`, `format-changed` and `foreign-installation` lines carry the number of entries the discarded record held (0 only when the file could not be parsed at all). `ownerCheck` appears on the `restored` and `discarded` lines of a start only when the record was read although the owner check of Windows had no answer: `not-run` (the check did not start, was too slow or broke off; `security.windows-owner-private.refused` names why) or `inconclusive` (it answered but could not inspect this file). `change: kept` means that the record could not be read just now (`count` 0, `completeness: unknown`): it stays as it is, and the next change of the activated set reads it again. If another program still holds it and the change must be stored, it is replaced, with `discarded`, reason `unreadable` and `completeness: unknown`. A record refused for its permissions (the owner check says no, or this account may not open it) is never replaced or withdrawn: a write renames it first (`set-aside`, `completeness: unknown`), and a rename that fails stops the write. An owner-private refusal on restore also emits `kept` and a
`server.diagnostic.failure` for `gateway.activation.restore` with `OwnerPrivateFileRefused`.
The zero count means the number of stored entries is unknown. A later successful private read
checks all bindings again. Only activated models are offered by the Chat picker and elected as an automatic
default (Chat create and the Workbench prefer activated models over a better-ranked inactive one);
a pick or a Send in Chat and a pick or Start in the Coding Workbench never start a basic-chat check.
The Workbench proves tool calling and context only for an activated model. Startup still probes the
embedding model in use, and Gateway Setup verifies the model that becomes the default (which
activates it) and the embedding model in use: the other listed models are configured as listed and
inactive. Gateway Setup keeps the full verification round for explicitly named deployments;
for a discovered listing, a candidate the walk reaches and the gateway rejects is dropped, a wildcard
route pattern is dropped by its shape without a request (a listing of nothing else fails with its own
reason), a default that got no verdict from a gateway that answers (a timeout of its completion, a rate
limit, an overloaded status) is kept unverified and the walk stops, a failure to reach the gateway at
all (refused connection, unknown host, TLS or proxy fault) is no verdict and takes the existing
base-URL fallback and deferred admission without saving anything, and the listed models no request
reached are configured and reported as unverified. A model kept without a verdict is saved only
because the answer names it as not verified (the dialog tells the person to activate it in
Settings > Models), its tool-calling record is `unverified`, and no successful observation is
recorded for it. A request for a model with no current positive observation is refused and starts
no check: Chat send and regeneration answer 400 `CONVERSATION_MODEL_NOT_READY`, a coding run start
is refused as model-unavailable (`conversation-not-ready`), and the Voice queue retries a bounded
number of times and then suspends with the transcript kept. Opening an empty local Chat requires a
configured chat model and works while readiness is unknown or failed; `chat.creation.opened`
records the closed readiness observation without starting a check. A window opening or restored
selection reads the Workbench profile with `check=use`, which may join a check that already runs and
report the state but never dispatches one; a pick or Start sends `check=1`, and a Start belongs to the
model it was pressed for (a model adopted or picked meanwhile ends its wait with a plain message and
starts no run). When no activated model can start a run only because its tool calling was never
confirmed (the state after Gateway Setup) or its proof aged out, the Workbench lists those activated,
not refuted models and offers one explicit "Check tool calling" action that sends `check=1` for the
selected model (`client.coding-workbench.interaction` `tool-check-requested`); with an eligible model
present the picker lists eligible models only, and nothing starts a check by opening a window
(ADR-0171). `gateway.readiness.scope` records how many models were listed and checked and why,
only for a check that actually sent a request; `gateway.readiness.selection` remains the record of
the server's selection route, which the Chat picker no longer calls; and
`gateway.readiness.automatic.started` carries the closed `checkReason` (`startup`, `fallback`,
`selection`). Nothing renews or recovers a model on a timer or passive read. Activation may retry an
unsuccessful check. Startup-owned catalog work can be observed with a bounded, cancellable metadata
wait; disconnecting a browser does not cancel shared discovery or start another provider call. The
Workbench profile describes the model chosen in its picker (`modelId`) and its own observed
verification, rather than the gateway-wide state. `model-verification-pending` means that a check of
that model is already running; a tracked model nobody activated is `conversation-not-ready`;
`tool-calling-unverified` records an unknown tool capability without dispatching a probe. The
Workbench tells the two meanings of `conversation-not-ready` apart from the catalog (absent
`conversationReady` is "not activated yet in this session", `false` is a failed check) and, for the
first, offers the person's own activation in place (U-12, #4491). It posts to the same readiness
route as Settings > Models; `gateway.readiness.started` and `.completed` then carry the closed
`surface` (`settings`, `coding-workbench`, `chat`), `settings` when the request names none.
See [ADR-0171](../adr/ADR-0171-gateway-readiness-capability-reconciliation.md).

The tool-calling check runs in two steps (#4351, owner decision 2026-11-13): first as production works, the
tool offered and no forced `tool_choice`; only a model that called no tool is asked once more with the
forced named call. It ends in one of six closed outcomes (`called-unforced`, `called-only-forced`,
`forced-refused`, `no-call`, `tools-refused`, `inconclusive`), recorded as `toolCallingOutcome` on the
existing readiness completion lines and told in plain words in the tool-calling evidence of
Settings > Models. A forced call the provider refuses (a thinking mode answers HTTP 400 to
`tool_choice`) is never a verdict that the model cannot call tools, and writes no "unsupported"
record, but it confirms nothing either: the conversation stays admitted and tool turns stay
`unverified` until a check passes. `called-only-forced` is admitted. Settings > Models words every closed outcome in one plain
sentence per language (`settings.models.toolOutcome.<outcome>`, informal German), saying what it was
and what to do next, in place of the server's English evidence; a new outcome without a sentence
fails a test. A check a
person starts in Settings waits at least the interactive silence floor for a slow model when the stored
configuration does not name a provider timeout (a timeout a person named, whatever its value, stays as
configured; a person's value is stored with `timeoutNamed: true`, and Setup's own 30 s default is
stored bare, as are the 30 s and 120 s defaults of installations written before the marker, so those
read as defaults); it is bounded, cancelled when
the request closes, shown on the start line as `chatProbeTimeoutMs` and announced as still running; no
conversation turn is affected. Every tool definition leaves the gateway as a plain object schema (no
`oneOf`, `anyOf`, `allOf`, `enum`, `const` or `not` at the top level; the alternatives are named in the
description), and Keiko's own validation keeps using the original schema; a hermetic walk over every
registered tool definition fails on any other construct at the root; alternatives nested below the root
pass unchanged (the captured provider 400 and rule name the top level; a live pass is the evidence for
nested ones). A meter read that withholds the window probe for an unused model records
`gateway.context-window.probe` state `skipped-unused` once per deployment and generation. The meter read of a Chat's context window
sends its probe only for a model a person has used: an actual model call completed through the
current configuration generation, or an explicit Settings check passed (a startup observation is not
use). Operator procedure:
[`docs/troubleshooting/model-does-not-call-tools.md`](../troubleshooting/model-does-not-call-tools.md).

### The model choices of the Coding Workbench and Chat (#4849)

The server keeps the model a person chose, so a restart, another browser, another port or an update
still offers it; only a new installation forgets it (owner decision 2026-12-18). Each surface has
its own file beside `keiko.config.json`: `coding-model-choice.json` for the Coding Workbench
(`GET`/`PUT /api/coding-workbench/model-choice`) and `chat-model-choice.json` for the default model
of a new Chat. A file holds a digest of the model id salted with the surface and the installation
identity, never the id; a read gives back the configured model whose digest matches. A model that left
the configuration cannot be named until it returns. The outcome is then `not-configured`: the Workbench
route answers `{ "modelId": null, "removed": true }`, with the digest as `choiceId` so that the page can
tell the return of that model from a newer pick made elsewhere, and the Workbench asks for another model instead of
electing one, while a new Chat starts with the elected default. A file also holds a digest of the
installation; when the UI database was created again beside it, the outcome is `none`.

- Coding Workbench: only a person's explicit pick is saved, never an elected default, and only a
  configured model is accepted (404 otherwise). A choice an older Keiko kept in the browser
  (`keiko.codingWorkbench.model`) is handed to the server once and then removed from the browser.
- Chat: the model a person selects in a Chat, the chat model of a Chat created with an explicit model,
  and that of every completed turn is remembered (a creation with `modelCarriedOver` took the model from the open Chat and counts like a
  turn, not like a pick); a special-purpose (OCR) model is not, while a general chat model is configured, so an
  OCR Chat never replaces the person's general pick. A new Chat without an explicit model starts
  with the remembered model while it is configured and conversation-ready, ahead of the configured
  default model, and never when it sits in a worse conversation-default rank tier than the elected
  default. A turn sent before the person's latest pick, in whichever Chat, does not
  replace that pick. An unchanged choice is not written again; a lost or replaced record is written at the
  next turn.

`gateway.model-choice.persistence` records each read and write with a closed `surface`
(`coding-workbench`, `chat`), `action` (`read`, `write`) and `outcome` (`saved`, `restored`, `none`,
`not-configured`, `not-activated`, `unreadable`, `unread`, `failed`), body-free. `ownerCheck`
appears when the file was read although the owner check of Windows had no answer (as for
`gateway.activation.persistence`); only then must the model be activated, else the outcome is
`not-activated`. `unread` covers a file held by another program and an owner-private refusal
(`gateway.model-choice.read`, `OwnerPrivateFileRefused`): it stays as it is, and until it is read again
the model list names no model for a new Chat. After either of the two the Workbench route answers
503 instead of "no choice" (also while the installation identity cannot be read). While the choice does not
count for one of these reasons, or its model is not configured or not conversation-ready, a completed Chat
turn does not replace it; only a person's pick does, also a pick of the model that stood in. A failed file read or write also leaves a
redacted operator diagnostic.

## Chat scope, context selection and gateway admission

`chat.scope.update` records a serialized source update as `applied` or `conflict` under the
request correlation, with optional `expectedScopeDigest`, required `actualScopeDigest` and
`resultScopeDigest`, and connected/local-knowledge/Git-change source counts. Send and PATCH
validate a supplied `expectedGroundingScopeIdentity` against the current server-issued identity;
a stale identity returns 409 `GROUNDING_SCOPE_CHANGED`. Git-change description authority is
checked separately, and ordinary regeneration refuses connected folder, knowledge and Git-change
scopes with 409 `NOT_APPLIABLE`. See ADR-0057 for the identity and admission boundaries.

`chat.history.read` records one page of the Chat History over all folders: `chatCount`,
`folderCount`, `withheldChatCount` (chats of managed worktrees, which the list leaves out) and
`morePages`. When a person misses chats, these counts show how many the server returned, from how many
folders, and how many it withheld. They cannot say whether one particular chat was among them; there
is never a title, an id or a path. A list of one folder leaves only the HTTP line. `folderCount` counts the folders of that page only; a folder can be on several pages, so the pages' values cannot be added up.

A Chat connected to exactly one folder and to nothing else offers its model the read-only tool
`folder.files` (list a directory, search, read a line window) for repeated use within one turn; the
automatic first retrieval stays (owner proposal 2026-11-21, ADR-0181). `folder.files.turn-selected`
records once per turn whether the tool turn ran (`tool-turn`) or the single retrieval was kept
(`one-shot-model-not-tool-ready`, `one-shot-scope-unavailable`, `one-shot-catalog-unavailable`).
`folder.files.operation` records each call under the request correlation: the `view`, `outcome`
(`cancelled` or `timed-out` for a call the turn's stop or deadline ended, which returns nothing),
the closed `reason` of a refusal (`no-text-layer`, `encrypted`, `damaged` and `too-large` name why a
document could not be read), returned count, result and payload bytes, scanned files,
`unreadableDocumentCount`, unavailable hits, whether more exists, and the turn's cumulative calls, search time and result
bytes. Never a path, a query or file text. Lines the tool returned are merged into the sent pack and
may be cited; any other line stays an unsupported citation. The tool runs on the search scope of
the request's own retrieval, under the `connected-folder` authority subject with `folder.read`
only. Never give it a regular-expression mode, a write, or a scope the retrieval does not have.

The automatic retrieval records the documents of the connected scope once per request on
`search.connected-context.document-details` (#4757): the `basis` of the selection (`selected-files`,
`no-documents`, `large-text-folder`, `documents-lead`, `documents-join`), how many documents were
found, searched, selected and used, whether the search ended early, and one count per reason a
document was not used. Never a file name or document text.

Chat context selection emits `chat.context.selected` before the provider call for buffered,
streaming and regenerated turns. Its request correlation joins the compacted/retained history
counts, estimated removed-prefix and summary costs, savings, final estimated prompt cost,
effective input budget and image reserve. This evidence survives generation timeout or
cancellation; the successful-turn compaction manifest remains separate. These are local estimates,
not provider-measured usage, and no conversation or image content is recorded. With memory on it and
the grounded `chat.response.message` also count the standing profile and recall (#4228):
`profileEntryCount`, `profileTokens`, `profileDroppedCount`, `profileRetrievedCount` (profile
facts the question was about, sent once with recall), `retrievedMemoryCount`, `earlierValueCount`
(earlier, superseded values the retrieved memories carried to the answer),
`belowFloorMemoryCount` and `semanticFloor` (the cosine floor in force, only with semantic scores),
never a fact
([MemoriaViva standing profile](../memory/memoria-viva-standing-profile.md)).

With documents on the turn it also counts `documentCandidates` and `documentsDelivered`: fewer
delivered than offered means the prompt's part for documents had no room for the rest, and the
answer's receipt says so. A regeneration refused because an image of its question is gone records
`chat.regeneration.rejected` with the reason `attachments-unavailable`; `attachments-unsupported`
means that the chosen model cannot take what the question carries. When a person loads earlier
messages, `chat.messages.projected` carries `earlierRemaining`. A page that was led further back to reach the
question of an answer cut at the length limit carries `reachedBackRows`, also on the newest page,
which then has no `earlierRemaining`. A read that shortens the decision time shown on later cards to
the detached turn's earlier end carries `boundedReviewCount`, the number of affected message rows.

Gateway admission additionally records `imageCount`, optional `documentCount`, the selected
`imageAccounting` rule, `imageReserveTokens`, `localPromptTokens`, `fallbackPromptTokens`, and,
when present, `reportedPromptTokens` plus schema-adjusted `providerPromptTokens`. PDF document
parts take the same per-part media reserve as images. A positive reported count
replaces the image reserve even when the local text/tool/schema floor determines the final total;
a zero count retains the reserve. The recorded candidates make those decisions distinguishable.

`http.gateway.fetch.started` precedes connection work, including proxy and TLS setup.
`chat.request.dispatch` records the size and fitted controls of the serialized request after the
transport is ready and the caller grants the send. A refused late grant records a correlated HTTP
attempt and failure. Only an admitted send records the Chat dispatch before its transport outcome.
`reasoningEffort` on that line is the value sent, not always one a person chose. The server can also send an effort that it merely prefers (memory learning prefers `low`, Jira draft batches prefer no reasoning, sent as
`none`), and `none` also replaces the selected effort on a model that requires it for tool calls.
`reasoningPreference` says what became of such a preferred effort: `sent`, `held-back` (the
model does not list the effort and the deployment has not been seen reasoning yet), `omitted` (the provider rejected the value) or
`overridden` (an explicit effort or the tool-calling rule decided).

Circuit admission that cannot fit a caller's remaining budget emits `gateway.circuit.wait` with
`budget-refused`, `remainingMs` and `delayMs`; it does not fabricate a provider attempt or retry.
Parallel retryable responses may extend the recovery minimum of the same open outage, while probe
ownership and later circuit generations remain protected. Unchanged admission state does not wake
every waiting caller.
For a saturated probe, `delayMs` records the remaining request budget (zero at expiry), not a
fabricated cooldown. A stream records its start before admission waiting and its zero-chunk failure
if admission is refused or cancelled. Late sibling probes cannot extend a reopened outage.

`gateway.prompt.usage-rejected` records, under the call's correlation, that the provider's reported
prompt usage was not used to calibrate later admission (ADR-0052). `reason` is closed:
`implausibly-low` and `implausibly-high` mark a figure outside the 0.25 to 2.0 times band of the
local estimate (with a learned floor once ratios exist), and `ambiguous-cache-layout` marks a report
whose prompt-cache tokens could be either inside or beside `prompt_tokens`. The line carries
`reportedPromptTokens`, `localPromptTokens` and a `modelIdDigest`, never text. After it, the next
prompt of that model keeps the local estimate until a usable report is recorded.

On retries, `reportedPromptTokens` always describes only the current counter response and is
absent when that response has no count. `providerPromptTokens` adds the current response-schema
cost to that raw count; `retainedPromptTokens` separately records the carried measurement floor
plus schema cost. Admission preserves the maximum of local, current-provider and retained
candidates. `counterSource` identifies a winning retained floor as `retained-measurement`, and
`imageAccounting` uses that disposition when only the retained positive measurement replaces the
image reserve. Neither retained value is presented as a new provider observation.

## Context window, citations, entailment and assessment

A chat model whose window nobody declared is planned as `contextWindowAssumed` until the provider
states it. `gateway.context-window.probe` records the one-per-deployment window probe (`reported`,
`not-reported`, `failed`, `skipped-spend-budget`) under its own correlation joined by
`parentCorrelationId` to the reading that spawned it. `gateway.context-window.adoption` records the
adopted window with its source (`window-probe`, `provider-overflow`), the previous window and
whether it was assumed, or `stale-deployment` when the stating deployment was replaced.
`gateway.context-window.retry` records the single re-planned retry of an admitted turn, with its
surface and the planned and adopted windows. All three carry a correlation id and a model digest,
never provider text.
`search.prompt.window-fitted` records a Knowledge Pod answer prompt that dropped trailing references
to fit the model (`trimmed`) or could not fit a single one (`refused`), with the reference counts,
the prompt size and the input budget.
`client.knowledge-catalog.unavailable` records the six counts of a Knowledge Pod picker that offered
no usable pod (pods, ready pods, sets, bound, missing, not ready), never a name, path or id.

`search.central-embedding-refused` records a Pod that retrieval excluded from the central model’s
search. Older provider labels carry no endpoint fingerprint. For those labels Keiko compares only
the model id when checking the connection. A matching id can therefore pass after an endpoint move.
A fingerprinted label must match the configured endpoint. A known mismatch in vector dimensions or
metric still excludes the Pod under either label. The absence of a refusal cannot establish which
endpoint produced a legacy index.

`search.knowledge-pod.ranked` counts observed group frequencies above the scope size in
`excessiveGroupCount` before bounding their weights. It records one completed Knowledge Pod search, the question's own or a
follow-up one, under the correlation its caller passes: mode, strategy and duration, the admitted and
refused pods, the candidates of both lanes, and what each ranking rule did (weighted terms and
passages, rare exact terms, lifted dense leaders, reads that ended at their bound). A search without a
result says why in a closed reason. The weighed terms and passages and the exact-term passages are
work done, so each part of a question adds its own. A keyword pass that failed raises the line to
`warn` with a closed error kind; the search then answers from the dense lane and the keyword passes
that completed. `vectorRefreshFallbackCount` counts vector partitions sent to the fallback path because
the search could not confirm the index was current. Never a question, a term, a passage or a
pod name.
`search.citations.reconciled` records numeric-reference and file-location reconciliation for
Knowledge Pod, connected-folder, multi-source and hybrid answers under the request correlation.
`citationKind` distinguishes `numeric` from `file`; hybrid answers may emit one line of each kind.
The closed outcome (`cited`, `cited-with-dangling`, `dangling-only`, `uncited`, `refusal`,
`assessment-only`) and reference, attached and dangling counts describe the actual reconciliation. File lines also carry
ambiguous-marker and dropped-implicit counts. Weak-overlap and grouped-marker counts are optional:
absence means they were not measured on that path, not zero. A Knowledge Pod answer from a model
without a knowledge tool turn also carries the prompt-only follow-up search (#4799):
`followUpSearchCount`, `followUpSearchAddedReferenceCount` and the closed `followUpSearchOutcome`
(`not-used`, `answered-after-search`, `stopped-no-new-evidence`, `search-failed`,
`search-rejected`, `unanswered`), never the model's search words. The count includes every
dispatched search, also one that failed or found nothing new; a repeated query is never dispatched.
A Knowledge Pod answer also carries its coverage-weighted keyword ranking (#4798) as
`lexicalCandidateCount` and `lexicalPartialCoverageCount`, the keyword candidates that covered only
part of the question; never the matched terms. `retainedToolAction` marks an answer that directs the
person to the recorded tool result when the Pod supplies no evidence. The log carries no answer
text or tool result bodies.
`client.stage.started` and `client.stage.settled` mark the wait for an empty connector list to
refresh before the overview announces a zero Pod count (`knowledge-pod-count-refresh`).
`gateway.discovery.alias-intersection` carries
the `role` discovery gave each alias (`chat`, `embedding`, `voice`, `rerank`, `unsupported`), and
`gateway.reranker.setup.resolved` records once per committed setup whether a discovered reranker was
`wired`, `kept-existing` or `probe-failed` (at `warn`, with a diagnostic), with candidate and probe
counts. The `inspected` `chat.context.management` line also carries the meter reading's optional
counts: stored and projected history, knowledge-source tokens, the sent and available reference
counts, the last knowledge request (measured and estimated), the system, summary and message shares,
the automatic-compaction trigger, and the assumed-window and pending-probe flags. Grounded
readings also carry the conversation budget left beside the fixed request parts and the unused source
capacity separately; a conversation checkpoint is validated against the whole conversation profile.
`search.entailment.judged` records, per grounded answer the judge read, the judged, unsupported and
undecided claim counts, so the displayed "N unsupported claims" is reconstructable, and
`hiddenProseClaimCount` counts the claims it could not judge because bracketed prose was stripped.
`search.citations.support-settled` records the settled caveat of a Knowledge Pod answer (`none`,
`judge-undecided`, `no-judge`, `unjudged-citation`) with its weak-citation and hidden-claim counts. The multi-source
prompt reports a trim or refusal on `search.prompt.window-fitted` like the Knowledge Pod and hybrid
prompts. `client.answer.copied` records each chat answer copy (`copied` or `failed` at `warn` with
its error kind and frames), whether the answer was grounded, and how many marker groups the copy
removed and kept, never the copied text. `client.answer.speech-prepared` records the same counts
for an answer read aloud in the voice dialogue, under the correlation its synthesis request carries.
`search.answer.assessed` records whether a connected answer carried Keiko's own, labelled
assessment (`none`, `assessment`, `assessment-only`, `neutralized`), under the existing operator
policy (`allowed`, `disabled`), with character sizes only. This learned knowledge is available
without Internet or matching evidence; source-specific claims still require actual sent evidence.
Disabled assessment text is dropped, never promoted into source-backed claims. Source-linked
observations carry the canonical scope/query digests and `phase` (`candidate`, `accepted-final`);
only the final accepted phase can explain delivered source-warning eligibility. Candidate or legacy
unbound observations cannot suppress retrieval-miss findings. The citation sibling records
`assessment-only` with zero source-marker counts, and repair never changes the assessment block.
A no-anchor general request can use the same validated empty pack and cumulative synthesis grants
when the policy allows assessment; scope validation and disabled-policy clarification still apply.

## How a streamed model turn ended

`gateway.stream.completed` records the provider's own `finishReason` for the answer: `stop`,
`length`, `tool_calls`, `content_filter` or `unknown`. `length` is the model reaching its output
limit, so a cut-off answer is read off the line instead of inferred from `completionTokens`.
`unknown` is a frame without a finish reason the gateway recognizes, an `error` or `cancelled`
finish (those fail elsewhere) and a stream that settled no answer; it is never a guessed `stop`.
The same finish reaches the Coding Workbench timeline as a closed fact on the assistant message
(`outputLimitReached`), read from the runtime message's finish, never from its text. The Workbench's
"The model answered without using any tools" line shows a stored fact of a settled Build run
that called no tool; `coding-runtime.run.settled` carries it as `noToolsUsed`.

`gateway.chat.failed` and `gateway.stream.failed` carry `callerEnded`. True means that Keiko's own
caller ended the call, by a stop or by its own time limit, or that the call's time was already spent
before the provider was asked (`gateway.retry.budget-exhausted` names that case). The provider is
not at fault: such a failure never counts toward the circuit breaker (ADR-0003).

## Chat waiting for a busy model service

`chat.stream.model-status` records each status frame a Chat turn sends while the gateway retries
under the outage window: `state` is `retrying` (once per outage, `trigger` `retry-scheduled` or
`admission-wait`, with the gateway's `attempt`) or `recovered` (the answer arrived after a retry).
`delivery` says where the state went: `stream-frame` for a streamed turn's `model-status` frame,
whose `written` says whether the frame reached the browser (a detached or cancelled turn records
`false` instead of writing). The gateway settles a streamed call when it ends, so a `recovered` line
can come after the answer's first tokens. A buffered send, regeneration or knowledge-grounded answer
records `delivery` `polled-status`: the state is stored under the random status key the Chat window
sent with that request (`x-keiko-chat-status-key`), `written` says it was stored, and the window
reads it from `GET /api/desktop/chat/model-status?statusKey=` while the turn runs. A stored
state is not a transmitted one: an outage that clears between two polls is never shown. A settled
call clears it, and a second request for the same chat never reads another request's state. The
line carries no prompt, answer, endpoint or model name.

`chat.stream.queued` records a streamed turn that still waited after `waitedMs` (10 s), behind the
same chat's running turn or for the model's readiness, and therefore opened its stream early with
the usual heartbeat so the browser's 60 s header watchdog never drops it. `state` is always
`opened`. Every later outcome of that turn ends on the opened stream: the answer, a refusal as an
`error` frame with the code its status would have carried, a cancellation, or a redacted `error`
frame for a failure before the turn's own stream started. The browser keeps the buffered fallback
for a `STREAMING_UNSUPPORTED` frame that arrives before any output.

`coding-runtime.mcp-readiness` records how an OpenCode Workbench run waited for the MCP servers
its binding admitted, read through the runtime's public `GET /api/mcp` status. The wait uses the
runtime's MCP start and listing bounds (`mcp.timeout`), and each status read uses the time left.
`outcome` is `ready` (no admitted server pending), `timed-out` (the runtime's bounds passed),
`cancelled` (the wait was stopped) or `unavailable` (the runtime has no such status, refused it or
answered it malformed, or a selected Windows mapped server reported that it could not connect).
An unavailable status read carries `frames` and `causeChain`.

The native profile accepts the first turn at once and defers the prompt without holding the
request. The prompt goes on after `timed-out` or `unavailable`, and a server still starting can
join a later prompt. Stop ends the wait without posting the prompt, so the next turn waits again.
A runtime without a configured MCP surface refuses a named server selection with
`mcp-runtime-unsupported` during admission. A missing, disabled or unsupported server on a
runtime with that surface refuses Start with `mcp-server-unavailable`. The Windows mapped profile
admits configured servers only from an explicit
selection. Start requires every selected server to connect and the authenticated gateway readiness
request to offer at least one declared tool per server. A timed-out or unavailable wait or a
missing tool offer refuses Start with `mcp-server-unavailable` before the task prompt is posted.

A status read that failed for a moment (no loopback connection, a 5xx, 408 or 429 answer) is read
again after the usual pause within the same bound and keeps the last known pending count.
`failedReadCount` counts those reads and is present only when one happened. `serverCount` and
`pendingCount` are counts and `waitedMs` the wait. The line carries no server name, URL or status
text. While servers start for a native run's first turn, its event stream carries
`native-mcp-starting-changed` with `startingMcpServerCount` (a count only), and 0 once the wait
ended. A server set that was ready at once is never announced.

## Reasoning, tool arguments and answer repair

An empty model turn (no text and no tool call) says what the provider itself reported (O-11), so
"the provider generated output that never arrived" (a long tool call its parser buffered and dropped)
is told apart from "the model generated nothing" from the log alone. `chat.response.streamed` and
`gateway.stream.failed` record `providerCompletionTokens` and `providerReasoningTokens`
(`completion_tokens_details.reasoning_tokens`) from the provider's usage record (the final
`stream_options.include_usage` chunk, or a whole body's `usage`): present only when the provider sent
the count, never defaulted to 0. On an answer that ended empty both lines add `emptyAnswerEvidence`
(`provider-reported-output`: completion tokens above zero; `no-provider-output`: zero;
`usage-unavailable`: no usage sent), and `coding-sidecar.gateway.turn-failed` carries the same word
and `providerCompletionTokens` for the attempt that surfaced (after a repair, the repair's own
attempt; each attempt's own usage stays on its `chat.response.streamed` line). A long silent gap is
read from `maxGapMs` and `silentForMs` of that line. `coding-sidecar.gateway.outcome`'s
`completionTokens` is the gateway's own count (provider-reported or a byte estimate): a turn that
measured nothing writes 0, which `completionTokensMeasured: false` marks as a default rather than a
count, and a failed outcome carries `providerCompletionTokens` when the provider reported one. The
user-facing message is unchanged.

A model turn's reasoning share is counts only (#3878): `chat.response.streamed` records the
provider events that carried `reasoning_content` and their bytes (`reasoningEvents`,
`reasoningBytes`); `gateway.chat.completed` and `gateway.stream.completed` record `reasoningBytes`,
the provider-reported `reasoningTokens` (absent when not reported, never estimated) and
`reasoningDisposition` (`none`, `forwarded`, `discarded`); `coding-sidecar.gateway.usage-settled`
records `contentBytes`, `reasoningBytes` and `reasoningTokens` beside `outputBytes`;
`coding-sidecar.gateway.outcome` records the `reasoningFrames` and `forwardedReasoningBytes`
forwarded to the coding runtime, `reasoningWithheld` for a buffered answer delivered without its
oversized reasoning, and on an `output-limit` turn the bound that ended it (`limit`: `answer`,
`reasoning`); and `coding-runtime.history-projection` the `reasoningSignalCount` a history read
prepared for the timeline. OpenCode persists a streamed text or reasoning part only empty and then
complete, so the timeline grows from the runtime's delta events: the same line counts, since its
previous line, the deltas that grew a live part (`liveDeltaCount`), the ones that extended nothing
(`liveDroppedCount`), the parts whose complete text did not extend what was shown
(`liveDivergedCount`) and the events folded into earlier history reads (`mergedEventCount`). It also
counts background shell handoffs (`shellLaunchCount`) and recognized terminal reports
(`shellEndCount`). These counts cover the history pass, including calls outside verification.
They omit job identities and command data. The verified commit gate records a concurrent attempt
as `checkout-busy`. The projection also
counts the native tool calls of the pass that ended in an error (`toolErrorCount`) and, of those, the
calls the runtime refused for their arguments before the tool ran and asked the model to repeat
(`toolArgumentErrorCount`, matched on the runtime's own message and pinned on the real binary, #4546);
never the message itself. `automationPromptCount` counts newly projected scheduled prompts that
anchor a turn. It omits the prompt, message id and automation metadata. A missing parent records
`stage=history:reason=opencode-v2-parent-message-missing` on the existing history diagnostic. A sync
reads and projects only a bounded tail of the newest messages once the earlier pass is committed and
caught up (#4104): the projection plans an anchor message, the read ends there, and the older messages
are carried over unchanged. The runtime completes a streamed part in place, so every message from the
anchor on is projected again; a complete read replaces the tail when the anchor is gone (a revert or
compaction), every 256 tail reads, after a pass cut at the event cap, and while an older message still
holds live text. The same line records how: `readMode` (`tail`, `full`, `verify`, `anchor-lost`),
`readMessageCount` (messages handed to the projection) and `retainedMessageCount` (older messages
carried over). The continuation's complete read stays strict (`history-oversized`). The
reasoning text never enters the Activity Log, a support export, run evidence or Coding History.
Arguments of the governed exact-content tools (`edit`, `write`, `patch`, `execute`, `shell`;
#4009) reach the tool byte for byte: the gateway removes only the configured provider literals
from them, never a heuristic secret shape; every other tool's arguments keep the full redaction. When a literal was removed,
`gateway.tool-arguments.redacted` records the tool-call and changed-string counts at `warn`.
A model answer that exhausted its output budget, or ended after reasoning, without a tool call or a
final answer gets one steered repair from the gateway on a call that asks for it with the explicit
`answerRepair: "steered"` (the coding sidecar route and every round of a Chat tool turn; #3873, F17,
F23, S09 of epic #4173), and the log records it
in closed words only: `gateway.retry.scheduled` names it with `reason=output-exhausted-repair` or
`reason=empty-answer-repair` (`retryable-error` on every ordinary retry), and
`coding-sidecar.gateway.outcome` and `coding-sidecar.gateway.turn-failed` record `repairAttempted`
and, when a repair ran, `repairOutcome` (`recovered`, `exhausted-again`, `empty-again`, `failed`,
naming how the repaired attempt ended) — a line written before the gateway call settled (a byte cut,
a cancellation) omits both, because it cannot know; a repaired turn that failed the same way again
is final for the coding runtime (`runtimeRetry=refused`). The provider usage of the attempts a call
discarded (a repair's first answer, a rejected tool call) remains in the run's cumulative usage
roll-up without a prompt-token allowance, and `coding-sidecar.gateway.usage-settled` names it
(`discardedAttemptCount`, `discardedPromptTokens`, `discardedCompletionTokens`). Discarded attempts
use the normalized cache-inclusive total where available. Ambiguous or omitted prompt counts
contribute to `discardedUnknownPromptCount`, alongside measured completion counts. Measured
discarded usage settles even when the corrective request fails. `promptSource` describes how the
final attempt was counted. A turn whose model wrote its tool call as text
(finish `stop`, no native call, markup naming an advertised tool) is re-requested by the gateway at
most twice with one fixed hint (ADR-0137, live defect M-1). A live correction can preserve an
already-sent leading code sample when the textual call remains held after its closing line. The
correction delivers only the continuation when it repeats the exact sample. A correction whose
provider output or combined delivered answer would exceed its byte limit records
`coding-sidecar.gateway.outcome` with `outcome=output-limit` and `limit=answer`. The admitted prefix
stays visible, while the correction's continuation and native tool payload stay withheld.
Exhausted retries or other text already sent yield `invalid-tool-call` (`coding-sidecar.gateway.turn-failed`, outcome
`failed`) and discard the held markup. `coding-sidecar.gateway.outcome` then
carries `textualToolCallRecovery` (`retried-native`, `retry-exhausted`, `retry-skipped`, `retry-interrupted`) and `textualToolCallRetries`,
never the markup. The correction the model receives is one fixed
sentence, and the failed answer's reasoning is never recorded. For default and shared-history profiles, runtime reasoning fields are
never forwarded directly: the coding sidecar drops echoed reasoning fields and reasoning-only assistant
messages, and `coding-sidecar.gateway.request-validated` counts the dropped messages. The same line
carries `correctedToolCallCount`, the refused tool calls of the history that were told what was wrong,
and `mistakenToolRoundCount`, the rounds in a row that brought nothing but mistakes; at 20 the turn
ends as `invalid-tool-call`. `gateway.tool-catalog.handed-back` is written when the gateway gives a
mistaken call to the coding runtime instead of ending the turn. By default
prior reasoning is omitted. A qualified provider can explicitly select `reasoningHistory`:
`required-with-tools` restores all previous assistant reasoning when tools are advertised;
`current-turn` restores only assistants after the latest user message. The gateway restores only
completed responses from bounded, session- and provider-bound transient state, independently of
`codingReasoningDisplay`; `reasoningHistoryField` selects `reasoning_content` (default) or `reasoning`.
Where required state is missing (a restart, an ended turn idle for 30 minutes, another scope, the
size limit reached) or ambiguous, the steps up to the gap go on as one marked user message without
reasoning (state `folded`); images and files stay with it. The reasoning of the turn that is still
running does not expire while the turn waits, for at most 24 hours. Same-generation context
refinements share state; a configuration generation change starts independent state. Full-history
providers use a fresh native Coding session and the existing history replay instead of
resuming/forking incomplete protocol state. `gateway.reasoning-history` records only closed state
and counts; reasoning never enters evidence, logs, history exports or repository files. Identifying
echoed reasoning requires the runtime to preserve part types: reasoning already relabelled as
ordinary text cannot be identified from the wire body. ADR-0137 D8 records the pinned runtime's
interrupted-reasoning qualification limit. A deployment with no such setting is detected, not
configured (#4351): an unattributed HTTP 400 on a tool-turn continuation is answered once with the
current turn's retained reasoning restored (the closed retry reason `reasoning-restore-repair`; the
model request only, never a re-run tool, never a replayed write; a stream only before its first
chunk); only a successful retry marks the deployment as wanting
its reasoning back, held in memory for the gateway instance (gone with a generation change, never
persisted or logged beyond the closed states `learned` and `unlearned`) and shown in Settings > Models;
a second rejection surfaces the original error; an explicit setting always wins; the current turn's
reasoning is kept in memory for this purpose only and dropped when the turn ends (a final answer, a
failure or a cancellation of a gateway call; a turn that ends outside the gateway makes no further
request, so its reasoning goes when a request with tools to the same deployment carries that turn as
history; otherwise it is no longer used after the 24-hour ceiling of an open turn, counted from its
last tool call, and leaves memory with the next cleanup after that, by the entry and byte caps, or with
the gateway; a title, a compaction or a subagent call beside it drops nothing).
A learned deployment that rejects a continuation which carried its reasoning is answered once
without it (the closed retry reason `reasoning-withhold-repair`, still one retry per call); when
that succeeds the deployment is unlearned, and a second rejection surfaces the original error and
changes nothing.
A deployment without a setting that rejects a request carrying no reasoning for its earlier steps,
and that has sent reasoning through this gateway or names reasoning in the rejection, is answered
once with those steps told as text (the closed retry reason `reasoning-fold-repair`; the restore
comes first where the current turn's reasoning is complete). When that succeeds at the start of a
later turn, the deployment gets the reasoning of all earlier turns back from then on, as with
`required-with-tools`. Where the rejection names reasoning, the demand is kept across restarts as a
configuration fingerprint in `reasoning-demands.json` beside the UI database (state `learned-kept`);
otherwise it lasts until the configuration changes or Keiko restarts (state
`learned-until-restart`). A demands file that cannot be read or is damaged records
`reasoning-demands.read`, one that cannot be written `reasoning-demands.write`, both under the
correlation of the request that asked.
If the kernel session probe fails, on Windows with PowerShell and with `wevtutil.exe`, the server records `coding-runtime.check-boot` on
`coding-runtime.lifecycle` under the startup correlation. It keeps unresolved reservations.
The verified commit operation reports `checkout-busy` on a conflicting writer. The lifecycle
diagnostic contains no kernel identifiers, probe output, command line or checkout name.

For the authenticated native Coding path, the separate explicit provider policy
`reasoningContinuation: "required-with-tools"` uses the existing native session as the sole
continuation owner (#4059). It is mutually exclusive with `reasoningHistory` and
`reasoningHistoryField`; its qualified wire field remains `reasoning_content`. The native context
hook reads canonical session context and removes excluded rounds from lowered context before
provider serialization, excluding aborted, unfinished
and foreign-model assistant rounds and orphaned tool results. Existing run and retained-session
route bindings prevent continuation under changed or unproven routes. This native path retains exact
completed reasoning independently of live display, checks the current credential floor, and applies
full byte, context and spend limits. Missing, conflicting, secret-bearing or oversized state fails
closed. It bypasses the shared transient history cache and preserves native resume/fork ownership;
no additional reasoning store is introduced. Activity evidence contains counts and closed outcomes
only.

The text a model wrote beside its tool calls is resent as written, like a standalone OpenCode run
(#3907); only a tool-calling turn without
text goes upstream as `content: null`, and the same line counts the others as
`toolCallTextMessageCount`. The gateway hands reasoning only to a call that asks for it with the
explicit `reasoningDelivery: "forward"` (the coding sidecar route alone); the `coding-workbench`
latency profile selects timeout floors only.

## Speech and drafts

For dictation, `speech.stt.request.dispatch` records the sent container class and byte count,
and `speech.stt.request.completed` records a received provider HTTP status. An absent status
means no response was observed. When a provider's `text` is exactly its verbose segments joined
by line breaks (whisper.cpp), the adapter joins the segments as they are and the same line counts
the removed separators (`segmentSeparatorsRemoved`); any other line break is the provider's own
and stays. Browser clips are normalized in memory to mono PCM16 WAV;
normalization failures use the existing body-free client diagnostic sink (ADR-0100 D8).

Chat draft persistence uses `chat.draft.operation` for the read/save lifecycle and HTTP status.
The same operation with `surface: git-commit` follows a paired Git message read or save.
A 404 covers an unavailable owner, a 409 a stale revision. Neither the text, checkout identifier
nor repository location is a field.
The composer records `saved-draft-size-conflict` when combined drafts exceed the existing size
limit and it keeps the saved version and the new edit separate for explicit resolution.
It records `draft-size-refused` when the edit itself exceeds the save limit and remains editable
in the composer.
`submission: accepted-turn` records that the private response retained only the unsent part of a
composer edit already held by the canonical conversation.
"Clear" under the Workbench input records `coding-task-draft-cleared` as a
`client.composer.activity`, and "Undo" records `coding-task-draft-restored` with the same
correlation id. Neither carries the task text.

When Chat keeps a mouse press on a composer menu that moved, `client.composer.activity` records
`composer-menu-press-kept` with its correlation id. No coordinates, labels or selection are recorded.

When text was typed before the saved draft was first read, `client.composer.activity` records
`saved-draft-joined` once both texts were joined in the composer, in Chat and in the Coding
Workbench. A send that took the typed text first leaves only the older draft and records no join.
The Coding Workbench composer reuses that store per Workbench window (`surface: "coding-workbench"`).
When New task waits for the current draft or workspace, `client.composer.activity` records
`coding-task-reset-deferred`. The same correlation identifies the eventual `coding-task-reset`
or a `coding-task-reset-superseded` when a newer repository or History selection replaces it.
Lines about a request a turn summary offered also carry `workbenchDraft: "request"`.
The composer records `summary-draft-retained` after a successful send when the shown summary
request has the same text and belongs to a newer edit. The private draft keeps that edit.
It records `summary-draft-recovery-shown` when an earlier request still has a private edit to save
and its recovery appears outside the current composer.
Once a paired request is recognized as a Workbench Close, its terminal save line also carries
`saveOperation: "close"` and the closed `closeDecision`. The transaction distinguishes
`acknowledged`, `stale-revision`, and `pending-review`. Other recognized Close refusals or errors
are `rejected` or `failed`. The request-start line uses the shared save lifecycle and correlation.
Draft text stays in the authenticated private UiStore and never enters browser persistence. The
Activity Log carries no draft text, source, binding, identifiers, or revisions (ADR-0114 D1).

## BFF route authority

`bff.route-authority.refused` records rejected HTTP and voice WebSocket admission using the
request correlation, the declared route template, and `errorKind: authority-denied`. The closed
reason is `missing-human-authority`, `authorization-header-on-human-route`, or
`unclassified-route`. The operation carries no request target, object identifier, headers, or
body.

`bff.route-authority.internal-dispatch` records each human route the BFF's own Editor agent client
(the Editor producer turn and the OpenCode Editor bridge) reached with its in-memory dispatch
credential instead of a paired browser: the route template and the closed `method` (`GET` or
`POST`), never the credential, target or body. The client sends that credential only to the listed
method and route on the BFF's own loopback origin and never follows a redirect.

## Voice WebSocket admission

Both voice WebSocket transports (dialogue control and live dictation) share one admission contract,
and every line carries a closed `transport` field (`control` or `live-dictation`) that analyzers
must keep. The all-open socket ceiling is enforced at the HTTP upgrade boundary: an upgrade past it
is answered with a plain `503` and `Connection: close` on the raw socket, so no WebSocket is
allocated, tracked or timed for it, and `voice.live-dictation.capacity-rejected` records
`reason: "socket-cap"` with the count including that attempt. A validated session past the session
cap records the same operation with `reason: "active-session-cap"`. A socket that sends no opening
frame in time records `voice.live-dictation.initial-frame-timeout`; a socket that was already
refused records no second outcome when that deadline passes. A refused opening frame records
`voice.transport.opening-refused` with the transport and one closed `reason` (`invalid-opening-frame`,
`expected-session-create`, `dialogue-fields-not-accepted`, `invalid-session-identifiers`,
`profile-mismatch`, `invalid-transcription-language`, `missing-chat-context`,
`unknown-chat-context`, `idempotency-mismatch`, `session-already-attached`); it carries nothing from
the frame. A refused socket that cannot be terminated after the grace is recorded as the
`voice.transport.terminate-rejected-socket` diagnostic under the socket's own correlation id.
Both voice planes stay bound to the browser session that opened the socket (ADR-0141): once it is
signed out, revoked or expired, no further frame reaches the transport, the socket closes with
1008 within one second, and `voice.transport.session-authority-ended` records the transport with
`errorKind: "authority-denied"`. Frames and heartbeats never renew the session.

## Attachment text

`desktop.attachment.text` records one read of an attached file's text by
`POST /api/desktop/chat/attachments/text` (owner decision 2026-11-29: every attachment format is
accepted). It carries the closed `outcome` (`extracted`, `oversized`, `unsupported-format`,
`no-text-layer`, `malformed`, `encrypted`, `empty`, `timed-out`, `invalid-request` for a body
that is not one bounded request, or `cancelled` once the browser left before the answer, which
stops the parse and answers 499), the closed `format` that yielded the text (`docx`, `xlsx`,
`pptx`, `pdf`, `html`, `csv`, `text`), `inputBytes`, `extractedBytes`, `truncated` and
`durationMs`. The text is redacted before it is cut to the attachment text bound, so a configured
secret the cut crosses never returns as a prefix. A refusal is a `warn` line under the request's
correlation; a cancelled read is an `info` line. A cancelled Chat send starts no later file. File names, types and
text never enter the line; a browser-side failure to reach the reader is a body-free client
diagnostic. Chat shows the reason a document gave no text; the Workbench names it as a refused
attachment.

## Central MCP settings

`mcp.settings.updated` records preview or save admission with `importIntent`, a closed outcome
and the number of admitted servers in `importCount`. A refused import also carries the closed
`importIssue`; `credentials` includes an address whose query names a credential parameter
(`token`, `api_key`, `password`, …), which belongs in a sealed header. A successful save emits a
second line with
`outcome: "applied"` under the same correlation after the registry commits. Import text, names,
paths, URLs and credential values are excluded. A known configuration refusal on the ordinary
Settings write is recorded through the routine diagnostic channel with code
`mcp-settings-update-invalid`.

## External MCP servers in Chat

`mcp.managed.lifecycle` lines of an external server connection record `refusedToolCount`, the
number of tools Keiko set aside from its listing; names and schemas are excluded. A call line
records `confirmation` when the server asked the person to confirm during that call: `accepted`
or `declined` after the Chat card, `cancelled` when the turn or the card ended without an
answer, and `unsupported` when the request was a read, an unsupported form or a second question
in one call. The question text is never recorded. The journal settles such a call as `unknown`
unless the person approved, so a declined question is never counted as a success.

## Standalone connector lifecycle

`connector.standalone.lifecycle` records the connector, phase and closed outcome for stdio
startup, target admission, credential-floor failures, provider operations and template loading.
The startup phase records the Jira unattended-write setting and uses a closed reason for
failures. Its lines carry `mode: check | serve`, so a `--check` run (which never serves) is
told apart from a serving start, for success and for failure alike; `--check` also fails on a
template the connector would refuse. The template phase distinguishes source unavailability, credential-floor refusals
and caller aborts by request correlation. Their cause chains carry only error classes.
The stdio phase records `shutdownReason: drain-deadline` and the unsettled invocation count
once when the shutdown ceiling expires. The stderr diagnostic includes that count and the
correlation identifier even if the file sink fails. The connector attempts state cleanup before
exiting. Its cleanup diagnostic on stderr includes the same correlation identifier. The existing
`server-log.write-failed` notice can also report the cleanup failure after writer release, subject
to the notice rate limit.
Mutation records carry the action digest, journal transition and settled outcome. The
standalone journal requires a durable Activity Log receipt for preparation and dispatch.
An unavailable or filtered receipt rolls back the admission transaction before transport.
Journal rejection is recorded as `refused`, and an unsent attempt as `not-dispatched`.
Jira identity admission adds a closed `targetFailure` when the account could not be verified.
When an earlier Jira effect blocks a new write, the refusal carries the action and attempt digests.
The `reconciliation` phase records `verified-no-effect` before the journal can commit the release
and `released` after the commit, joined by the same attempt digest. The verification is required
independently of the configured diagnostic level.
The correlation identifier joins these lines to the shared transport and MCP host diagnostics.
Standalone `mcp.managed.lifecycle` calls include the digest of the registered operation. The
executor records the selected operation's digest at completion or refusal.
Standalone state contains its own Activity Log segments. Result bodies, draft text, native
addresses and credentials are excluded from these events.

## GitHub connection settings

`github.connection.activity` records list, create, verify, update, delete and retired-credential
cleanup. A refused operation records its closed reason, including a cancelled client request,
revoked authorization, a storage problem or an internal fault. Its correlation joins the request,
transport and redacted diagnostic records. It carries no GitHub account, target URL, repository,
credential reference, token or upstream response body.

The `push-credential` action joins a governed HTTPS push to the inherited Git helper's one-use
credential redemption or its closed refusal reason. It records no Git credential input or output.
The `fetch-credential` action records the same body-free outcome for the separate HTTPS fetch
grant used by native Fetch and Pull.

`github.transport.failed` records the closed `read`, `verify` or `write` phase and reason when the governed
GitHub transport converts an exception into a connector outcome. A read or write that runs past the
transport deadline sets `timedOut: true`. Its correlation joins any gateway attempt, including when
DNS admission or response projection fails outside the request. It carries no error message,
upstream response, credential or endpoint.

`github.check-log.read` records how reading a failed job's log through GitHub's one redirect ended:
`read`, `no-redirect` (GitHub answered without the documented redirect), `redirect-refused` (an
address that is not absolute HTTPS, carries user information, is too long, names a host that is not
GitHub's log storage for a hosted connection, or a second redirect), `storage-refused` (the storage
did not serve the log; the status and a closed `errorKind` are recorded), `encoding-refused` (the
storage answered with a compressed `Content-Encoding`; Keiko asks for `identity` and reads no
other encoding), `too-large` (past 16 MiB), `credential-reflected` (the address or the log's
end spells the credential), `route-refused` (GitHub itself refused the log route; the status is
recorded), `cancelled` (the person's Stop ended the storage read, level `info`) or `unreachable`
(the storage could not be reached, the egress policy refused it, the read ran out of time or the
answer broke off). It adds the storage class (`github-storage` or `other`), the status of a refusal,
the bytes read and the bytes kept. It shares the read's correlation id
and carries no address, host, signature or log text. A gateway failure on the second hop is also
recorded as `github.transport.failed` with phase `read`, which keeps the failure's own reason. When
only the log or its storage fails, the failed checks answer without that excerpt and say so; a rate
limit, a reflected credential or a changed connection refuse the whole read with their own reason,
and a rate limit's `resetAt` or `retryAfterSeconds` reaches the model.

`github.connection.activity` records every refusal of a connection request, also the ones that
never reach custody: a malformed or unsupported mutation and a rejected body as `invalid-request`,
a request without a paired app session as `authorization-changed`, and a request to remove a
connection that a Pod still names as `connection-in-use`.

`github.pod.activity` records repository-selection and lifecycle outcomes, including binds and
unbinds. A repository a person names by `owner/name` in the Pod form is one `find-repository`
line: `completed` with `count` 1, or `refused` with the closed reason, such as
`repository-unavailable` or `invalid-arguments`; the name itself is never recorded. A Pod moved
to another connection whose old connection no Pod uses any more records that connection's
removal as a `delete` line of the connection operation under the update's correlation, or a
refused one when its token could not be removed; the next Pod listing finishes that removal and
records it as a further `delete` line under the listing's correlation. A Pod request its client closed is refused with
`request-cancelled` and answered 499; it
is not an internal failure and emits no server diagnostic. A token replacement is one
`rotate-token` line under the request's correlation: `completed` with the number of Pods that now
use the new token as `count`, or `refused` with the closed reason when no Pod moved, for instance
a rate limit, or `different-account` when the new token belongs to another GitHub account than
the one it would replace. A replacement a rate limit or an unreachable GitHub paused is `paused`
with the number of Pods moved so far as `count` and the cause as `reason`; going on with it,
by its repeat or from the card, is a further `rotate-token` line with the count reached then.
A replacement that moved none of its Pods without another reason, because they changed while it
ran or a full store had a Pod that would keep the replaced token, is `refused` with `changed`.
A full store's replacement whose proofs grew too old a second time ends with every Pod on its
working token and is `refused` with the reason it paused for.
Ending a paused replacement from the card is one `end-rotation` line: `completed` with the number
of Pods on the new token as `count`. A
repeat of a finished replacement is answered from its record and records the same outcome again. The connection operation records the stored new token as `create` and each token
the replacement removed as `delete` under the same correlation; a stored token that could not be
removed is a refused `delete` with `storage-unavailable` and a server diagnostic, and it is
removed by the next listing or attempt. Neither line carries the token, the attempt key or a
connection id. `github.operation.read` records the
closed operation name, outcome, hidden-content count and whether the result was trimmed,
including repository listings from the Pod form. A refusal carries
the closed cause, including a changed connection, invalid arguments, cancellation, a thrown
transport error or an internal read failure. A page of changed files that no longer belongs to
the list it continues is refused as `pull-request-changed`: the pull request's own read, made
under the same correlation before the page, reported another head or base, or the list a
continuation belongs to could not be named. The correlation joins the request, provider and
transport records without retaining the repository name, pull request number, author text or
credential.

Each Release 2 issue, pull request, reviewer, branch, thread and search operation records its own
typed `github.*` event when it finishes. Reads include the hidden-content count and trimming flag.
A rejected search page records `scopeMismatchCount` when result identities fail verification.
For code search this counts every unverified repository ID on the bounded page. Issue, pull and
review-queue searches record the first detected unverified hit and stop scheduling validation reads.
Writes record the result of the authorized action and independent readback. A refused operation
records its closed reason. Declines, expired approvals, scope exclusions and unmet merge or branch
conditions stay informational. A technical fault carries the error class for its closed reason.
An uncertain write records `outcome-unknown` and unknown completeness. For issue, pull request or
comment creation, the mutation journal saves the native ID and number privately before readback.
A retry in the owning Chat can use that receipt to verify the effect by reading GitHub. Both
identifiers stay out of the Activity Log.
The correlation joins the operation to the approval and transport. Arguments, identities, titles,
comments, search terms and branch names are excluded from these events.

`github.review.template` records the phase of a template operation, its source tier, a closed
outcome, the read refusal or parse error code, and the count of paths, parse findings or matches.
The selection phase records `template-not-selected` when a draft requests a named template that
the current review session has yet to read. Events share the review's correlation. They contain
no heading, instruction, filename, branch, repository, credential or review text.

`github.review.facts` records whether the review summary was complete, incomplete, or refused.
`unavailable` counts missing fact groups. The result event records the page number, evidence offset,
links on the page, total link count, and the closed fact-block language. Chat supplies its UI language
to the managed provider. A page may carry fewer than twenty entries to fit the result
budget. The next page starts at the first unread entry. An incomplete result also records a closed refusal for
each affected source (`files`, `runs`, `statuses`, `reviews` or `threads`). These events share a
correlation and carry no fact values, file or check names, links, or review text.
An expired summary snapshot or a legacy template continuation uses the closed
`review-page-expired` reason. The continuation reference stays out of the Activity Log.

The `github.review.facts` event also records the number of accepted and withheld risk statements
when the summary card receives an assessment. The same scope and revision bind the risk links
to the facts already read in the turn. The event carries no prose, evidence labels, IDs, or links.

`github.review.workflow` records when Keiko stages or recalls a draft, runs its advisory template
check, receives confirmation, submits a review or reply, and verifies the published text. The
phase identifies the count. Staging counts omitted inputs. Refusals and uncertain outcomes carry
the closed reason, and successful readbacks distinguish a reconciled effect. Every refused stage
request records its closed reason (for example `empty-summary`, `escaped-line-breaks`, `too-long`,
`template-not-selected`, `inline-anchor-invalid` or `keiko-limit`) and the supplied inline comment
count. A blocked
turn, capacity limit, or action identity conflict has a distinct refusal. A Workbench call with
arguments that match a live grant and a missing or mismatched native identity records
`confirmation-conflict` before provider dispatch. Readback records an advisory when the head or
base revision changed or the current revision cannot be verified. The native creation receipt
records a `response` event on the mutation journal before readback. The associated native ID is
retained locally by that mutation invocation in the GitHub receipt table and stays out of the
Activity Log. A missing receipt leaves
the journal outcome `unknown`. A receipt without exact readback leaves the journal outcome
`succeeded-unconfirmed`. Both use `outcome-unknown` in the review workflow. Exact readback settles
the existing mutation row under its original effect identity. When GitHub omits an inline comment's
line or side from the REST review, readback joins
its native comment ID to the original anchor in the pull request's review threads. The fallback
requests anchor metadata only. Native comment pages are bounded by the confirmed count. A
byte-truncated page restarts the scan with a smaller page size before exact readback can settle.
Cancellation or a refusal during outbound admission records `not-dispatched` in the mutation
journal when the transport can prove the request stayed local. Once the write may have been sent,
its outcome remains uncertain until readback settles it.
When the Workbench GitHub relay cannot decode its request, `coding-runtime.mcp-relay`
records a correlated `invalid-json` refusal. The managed MCP SDK supplies the protocol parse error.
The ledger contains the closed reason and method.
Connection metadata and credential storage faults before release keep their body-free diagnostic
and settle the mutation as `not-dispatched`.
`github.transport.write` marks the release of a request after its
authority and credential check. These events carry no body, inline text, repository, account, endpoint, credential, or
approval preview.

`atlassian.credential.cleanup` records a failed vault rollback and the recovery of orphaned
credential entries. Refusals carry a closed error kind. Recovery records the affected count
under its request correlation. The original metadata failure remains the caller-visible error
when rollback also fails.

## Portable launch policy context

`portable.launch.handoff` records the installed launcher's disposition. A successful return means
the launcher accepted the request. Its own lifecycle evidence records whether the UI started or
was reopened. Failures before delegation remain in the clicked invocation's failure record. The
installed launcher records its own diagnostics after delegation. The clicked Windows launcher
can display the relayed closed reason after its progress window closes. `feedback-unavailable`
records a refused relay while the installed launcher keeps its own presentation.
When the installed launcher ends non-zero for any reason other than a bootstrap refusal, the
clicked invocation also records `portable.launch.failed` with reason `launch-error`, even if the
installed side recorded its own, because the installed CLI may never have run.

`portable.launch.failed` retains the first closed launch `reason`, the `launcherBox` note outcome,
and `smartAppControl` (`on`, `evaluation`, `off`, `unknown`, `not-windows`). The policy is inspected
only after a failed start through the existing trusted Windows system-binary resolver. Query errors,
including a timeout accompanied by a zero child exit status, remain `unknown`. An enabled policy
does not prove the cause of the launch failure; an unmeasured policy does not rule SAC out.

For a Windows start without a console, the existing private launcher note preserves the reason and
may append the exact closed `smart-app-control=on` flag. The launcher decodes fewer than 64 bytes
and adds its own fixed localized context and public help URL to its existing error dialog. No note
text, query output, path, URL or process output is copied into the Activity Log. A failed note write
keeps the original reason and policy state in the registered failure line with `launcherBox: failed`.
The note and registered line precede the optional console policy hint, so a failed console write
cannot discard the native feedback or canonical failure evidence.

## Native file dialog

`native-file-dialog.selection.projected` closes every dialog result the adapter validated:
`dialogResult` is `picked`, `cancelled` or `malformed` (a validated path count that does not fit the
mode, refused with 422), and `outcome`, `selectionCount` and `rejectedSelectionCount` count the accepted
and refused selections. The line is written before an all-refused or malformed 422 as well. Helper output the adapter
rejects (not JSON, a non-string path, more than `NATIVE_FILE_DIALOG_MAX_SELECTIONS` paths, a cancellation that names paths) never
reaches the projection and is answered with 502 `NATIVE_DIALOG_FAILED`.
`helperActiveAtClose` is a post-close sample of whether the dialog helper was the active
application when the dialog returned. It is a post-close observation only: `inactive` means the
helper was not active when the sample ran, `active` that it was, and neither says how the helper or
the panel behaved while the dialog was open; `unknown` means no sample (Windows, or a failed
sample). `helperActivationRequest` says which AppKit activation the macOS helper could request before it
opened the dialog — a request, not a confirmed activation: `requested`, `policy-refused` (the
accessory policy was refused, activation still requested) or `failed` (the AppKit calls threw).
`helperLegacyActivation` says whether the legacy `app.activate()` the helper calls after it
returned or failed. `unknown` means no report (Windows). A complaint that the picker "selects nothing" is read from
this line first (#4596).

For slow opens (#5051), read the following optional integer durations on the same line. The clock
starts when the open route begins. The helper returns its samples on pick or cancel. The log stores
only differences in milliseconds. Neither the title nor a path, window handle or timestamp is evidence.

- `dialogBeforeSpawnMs` covers the route through helper preparation, including any default location check.
- `dialogHostMs` covers runner entry to the first helper mark (including the fixed module import on Windows).
- Windows splits the next interval into `dialogConfigMs` (stdin and decoding), `dialogFormsMs`
  (load Forms), `dialogCompileMs` (compile C#) and `dialogSetupMs` (owner and picker preparation).
- `dialogShowCallMs` totals the time from route entry to the blocking native call on either platform.
- Windows `dialogVisibleMs` totals the time from route entry to the first observation of a visible
  enabled popup belonging to the owner. A worker timer checks after a scheduled 16 ms and schedules
  another check 16 ms after each miss, independently of the modal message loop. Scheduling can delay
  the sample. A missing field means no observation. Check foreground placement separately.
  A window can be visible behind another window.

On Windows, open a folder three times and then a file three times, cancelling each after it appears.
Restart the session and reverse the order. Compare first and repeat opens by `dialogMode` on the same
machine. For each complete row, the six intervals through `dialogSetupMs` sum to `dialogShowCallMs`.
Subtract that total from `dialogVisibleMs` to isolate the wait from the show mark to sampled visibility.
Both modes start a fresh PowerShell process and compile the same helper on every open. A long host or
compile interval alone cannot identify which part of that work took time or establish scanner activity.

The correlated HTTP duration includes time spent choosing and validating the selection. Compare the
click-to-request interval separately when the reported delay exceeds the server samples. Missing
or inconsistent clock samples leave durations absent.

## Pairing denials

`coding-app-session.pairing.denied` summarizes the refused `POST /pair` requests of one minute, like
`coding-app-session.local-session.denied`: once at `warn` when the window reaches the alert
threshold and once when it closes (`info` below the threshold), never one line per request. It
counts each closed reason: `staleCount` (the link arrived after `CODING_APP_SESSION_PAIRING_MAX_AGE_MS`,
120 s after the launcher minted it, for example after a very slow cold browser start),
`futureSkewCount` (more than 30 s ahead of the server's clock), `replayedCount` (the link was already
used once), `clockInvalidCount` (the server's clock went backwards or is invalid), `capacityCount`,
`claimMismatchCount`, `malformedCount` and `authorityUnavailableCount` (this process has no pairing
authority). It never carries the request id, the claim or the time. Its `correlationId` is that of
the last denied request of the window, while the counts cover the whole window, as on
`coding-app-session.local-session.denied`. The browser always receives the same content-free answer
(#4801).

## Failed first pairing

`coding-app-session.pairing.failure-reported` is written when a browser whose first pairing failed
reports it through the public pairing-failure route: one line under the pairing request's own
correlation id with the closed `reportedErrorKind`, never anything else from the request. The route
admits at most eight reports a minute; the rest are refused with 429 and record nothing.

## Browser handoff delivery

`security.browser-handoff.delivery` is written by the one rule that decides what a browser opener
receives in place of a pairing URL (ADR-0141 F3): `opener-stdin` where the opener reads the loopback
URL from its standard input (macOS, Windows), `handoff-page` where a one-shot owner-only `file:` page
in Keiko's state is written (Linux). `handoff-page-fallback` follows an `opener-stdin` line when the
macOS opener did not work, for example because application control refuses osascript;
`openerFailure` says whether it was `not-started`, ended with an error (`exit`) or was killed
(`signal`), and `failureKind` names the reason. The line records the decision before the opener
starts, never the URL, the page or its directory; whether the browser then opened is the outcome of
`cli.lifecycle.browser-handoff` or of `coding-app-session.browser-open`, the server's Connect
browser request, whose correlation id the delivery line shares.

A `failureKind` is usually the system error code of a failed start (`EPERM` when application control
refuses it), `browser-opener-exit` or `browser-opener-signal`. Three more never appear on a delivery
line, because no second attempt follows them. `browser-opener-timeout`, on both outcome lines, includes
the Windows program that reached its own time limit; the outcome stays `failed` although the window may
still open, because nothing confirmed it. Only the server's `coding-app-session.browser-open` names
`opener-output-limit`, an opener it ended because it printed without end, and `browser-unsupported`, a
browser Keiko cannot open on that system, such as Safari on Linux.

## npm updates

An in-app update of an npm installation (ADR-0099, npm updates) writes one line per step. Each names
the target version and a closed `reason`, never a path, a registry or npm's own text.

- `update.package.review`: Keiko read what the target version changes, or refused it. `sign-in`,
  `network`, `checksum`, `not-found`, `disk-full` and `permission` come from npm's own error code;
  `unavailable` means npm could not be started; `folder-not-writable` and `disk-space-low` were found
  before any download. `packageBytes` is the archive's size, on a refusal that was found in it.
- `update.package.stage`: npm installed the target beside the running version (`staged`) or that
  folder was discarded. Two reasons are written before npm starts: `sign-in` (the registry's login
  or address names an environment variable, so the update is left to the person) and `npm-configuration` (the
  npm configuration cannot be resolved safely). It carries the update session's `sessionId` and correlation id.
- `update.package.activation`: how the switch at the restart ended: `activated`, `not-activated` (the
  old version was never moved or was put back), `rolled-back` (the new version did not start) or
  `kept-after-failed-start` (it did not start, but had already migrated a store or could not be stopped
  or moved away). `failureCode` is the file system's own closed code when moving a folder failed, or when
  an earlier run of the same switch ended in the middle: `activated` with a code means that it took a
  second start. The process that
  switches runs outside Keiko and writes no log. It leaves `result.json`, and the Keiko that starts
  next with the same state directory records it once under the update's own correlation id. A new
  version that listened and then failed leaves two lines, `activated` and then `rolled-back`. No line
  after `staged` has one of these causes: Keiko was not started since, or only with another state
  directory; it was started while another Keiko of the installation still ran, by an account that may
  not write to the installation, or with `keiko ui`, so the update still waits; the switch itself
  ended with an error, which only the terminal showed; or another Keiko or a person replaced the
  update. `update.session.lifecycle` then still shows no end of that update.
- `update.session.lifecycle` with `eventKind` `restart-requested`: a person asked for the restart in the
  update window and it was handed over, which explains the end of the process that follows.

## Operator capability

`bff.route-authority.operator-capability` is written for each `keiko task-workspace` request the
ingress admitted on the operator capability: the route template and method, never the token. The
capability opens only the task-workspace reconciliation, health, repair, cleanup and orphan-cleanup
routes; its file is removed when the UI stops.

## Browser approval

`coding-app-session.browser-approval.state` with `action: inspect` is written once per distinct
reader and again only when what that reader sees changes, never once per poll. `reader` records
whether a session cookie was presented (`with-session`) or not (`without-session`), not whether it
was valid: a stale tab reads `with-session` together with `outcome: unavailable`.

`coding-app-session.launcher-secret.resolved` is written once when the BFF starts. `channel` names
how its launcher handed over the pairing secret (`stdin`, `file`, `environment` for a lab harness,
`self` for a foreground `keiko ui` that has no launcher and draws its own secret in memory, or
`none`), and `outcome` whether the secret was `provisioned`, `absent` or `rejected` (unreadable,
a link, a FIFO or other non-regular file, a file others may read, a file other than this launch's
own artifact, the file channel on Windows, or outside the length bounds). A browser that can never pair is
read from this line first; it never carries the secret or the file's path (ADR-0141 F3).

`git.delivery.commit-refused` is written once for every interactive commit on a prepared branch that was refused or failed (the bound lane, ADR-0006). It carries the closed `refusal`: `not-on-prepared-branch`, `authority-lapsed`, `sequencer-in-progress`, `sequencer-unreadable` (the read failed; `frames`, `causeChain` and `failureKind` name the error, never its text), `index-changed` (the final proof and the single `update-ref` run under Git's `index.lock`; the live index no longer yields the tree the commit was built from, or it has conflicts; nothing is moved), `index-locked` (another Git process holds the repository's `index.lock`, or a crashed Git left its own; such a lock is never taken over or removed (a lock a crashed Keiko left is released before the write, see `git.leftover-lock.released`), nothing is moved, and the person retries or removes a stale `.git/index.lock` when no Git process runs), `empty-message`, `message-invalid`, `message-too-large` (the effective message exceeds the 64 KiB bounded input), `cleanup-unavailable` (the `commit.cleanup` mode or the comment marker cannot be read, Git itself rejects it, or `auto` finds no free comment character; result `precondition-failed`), `landed-after-failure` (see below), `nothing-to-commit`, `ref-symbolic` (the branch ref is a symbolic ref; nothing is moved, result `precondition-failed`; the verified commit lane writes this line too, for this refusal only), `ref-moved` (the compare-and-swap on the HEAD the commit was built on failed; the result code is `conflict` and nothing was written), `checkout-unreadable`, `revision-unreadable`, `git-command-failed`, `interrupted` and `unexpected-error`. Every refusal other than `ref-moved` answers `precondition-failed`. The bound commit also writes the reflog entry `git commit` writes (`commit: <first line>` or `commit (initial): <first line>`, on the branch and on HEAD) and removes the merge state a successful `git commit` removes, but only the files whose digest it read under the lock and only while no merge, cherry-pick or revert has begun; otherwise they stay and `git.index-transaction.cleanup-incomplete` (`caller` `commit-state`) reports them. The message is cleaned by Git itself according to the effective `commit.cleanup` (`cleanup-unavailable` when the mode cannot be read or is invalid), so both commit lanes record the same bytes (ADR-0084, #4491). A late failure of `update-ref` after the branch already names the new commit is a success: it records `landed-after-failure` and the result carries the closed `completionNote` `recorded-despite-late-error`, which the Git window shows in English and German. A non-zero `update-ref` is `ref-moved` (result `conflict`) only when the branch tip differs from the value the commit was built on; with the tip unchanged (a held ref lock, for example) it is `git-command-failed` and the plain `precondition-failed`. A throwing log port never replaces the refusal; its lost line surfaces as the process warning `KEIKO_GIT_COMMIT_REFUSAL_UNREPORTED`. When the merge-state cleanup itself throws, `git.index-transaction.cleanup-incomplete` (`caller` `commit-state`) carries `failureKind`, `frames` and `causeChain`.

## Browser stream capacity

The browser's own diagnostics (`reportClientDiagnostic`, no registered operation) record, with
closed text and counts only: `waiting for origin capacity (priority=essential)` once per wait
episode after ten seconds with `errorKind: timeout`; `admitted after waiting for origin capacity
(waitSeconds, attempts)` once when that episode ends; `yielded origin capacity (priority=...)` when
a stream gave its slot up; `origin capacity acquisition unavailable` at most once per wait episode
for a background stream; `contention query unavailable` once per lease; `<stream> could not be
created` when the browser refuses an event source (editor verification, relationship activity,
Workbench runtime); and `run events stream frame unreadable` once per stream with `errorKind:
validation-failed`, never the frame. None carries a path, an endpoint or content.

## GitHub review audit window and release reads

`github.review-audit` keeps its page-by-page counts (`pulls`, `reviews`, `follows`, `lacks`, `none`,
`templates`, `truncated`). A windowed call (since, until, merged-only, author or reviewer) adds
`windowed`, and the window's counts so far: `merged`, `approved`, `changesRequested`, `noApproval`
and `unverified` (how the pull request stood when it was merged: a reviewer's latest approval counts
only on the merged commit, their latest request for changes counts on any commit until they decide
again or it is dismissed, a dismissal clears it; only reviews submitted at or before the merge
count, and a review without a time that could change the outcome is `unverified`), `reviewers` (distinct people other than the
author, never their logins), `reviewsIncomplete` (pull requests whose reviews were not all read),
`reviewerUnknown` (of those, the ones a reviewer filter could not place), `outsideDecisions` (merged
pull requests whose standing decision includes a review by an account GitHub does not list as an
owner, member or collaborator; such a review is not counted, and when counting it would change the
verdict the pull request is `unverified`, because GitHub shows a private organization membership
only to accounts that may see it), `dismissalsRefused`, `dismissalsPageBound` and
`dismissalsUnreadable` (pull requests whose dismissal events could not be read completely, by closed
reason: the read was refused, held more pages than the bound, or had a row that could not be read;
such a pull request is `unverified` when a dismissal could decide it) and `complete`.
`complete=false` means the call ended on its read budget and a cursor continues it; the same line
carries `truncated=true`, which stays true on every later call once a pull request was read in
part. A call refused because its continuation is no longer held (`invalid-arguments`) tells the
model, in the result's `message`, to start the question again without a cursor. A reviewer's row in
the result counts a reviewer whose last decision was a dismissal as `dismissed`, never as an
approval or a comment. Dates, logins, pull request numbers and cursors are never logged.

`github.release-by-tag`, `github.release-assets` and `github.release-notes` log like
`github.releases`: outcome, closed reason, hidden-content count and trimming. The notes text, tag
and file names are never logged. `github.release-notes` is a POST that GitHub stores nothing for;
it is registered as a read, and its body is checked against every supported description like a
write body.

## Managed MCP call confirmation

A `mcp.managed.lifecycle` `completed` or `failed` line carries `confirmation` when the server asked
the person during the call (an MCP elicitation): `accepted`, `declined`, `cancelled` or
`unsupported`. The line keeps the first reason the write lost its confirmation. A legacy question
that Keiko could not attribute to one call stays `unsupported` on every call then in flight, even
when the person later accepts a call's own question; a question still open when the call ended, by
a reply or a failure, is `cancelled`. Settlement hears the same reason, so the line and the Chat's
mutation outcome agree. The line never carries the question's text
([ADR-0181](../adr/ADR-0181-shared-managed-mcp-host.md) D2).

## Owner check of operator files (Windows)

`security.windows-owner-private.inspected` is one answered inspection by the server's owner-private
reader, which held the server for `durationMs` over `fileCount` files. A read answered from the kept
verdict writes none ([ADR-0182](../adr/ADR-0182-windows-owner-private-files-via-handle-bound-dacl-inspection.md)
D2). A new line for the same file follows a change of the file, the one-minute limit, a check that was not
positive, a file system that gives no file index, another unproven file read in the same batch, or the
clearing of a full cache.
An inspection that could not run writes
`security.windows-owner-private.refused` instead.

## Git state after a turn

`coding-runtime.turn-git-outcome` records what the Workbench states about Git after a run has settled:
whether Git answered, whether Keiko's commit of that turn exists, how many files are uncommitted and
how many of them already were before the turn. It carries counts only, never a path, a branch or a
commit id, and a repeated read with the same answer writes no second line. The first answer is taken
when the run settles. Whether the turn changed files is decided by it; a commit Keiko recorded for the
turn sets `changed` also when it is read later. For a `read` answer the Workbench shows no line where
`changed` is false; `uncounted` and `unreadable` always get one. `uncounted` means the file listing
before or after the turn was too long to read, or that the read at the end of the run failed (Git gave no
answer, or a file could not be read), so later edits cannot be told from the turn's, and `no-repository`, written before a turn, that Git
found no repository in the folder or above it, so the turn gets no line. A linked worktree whose Git
data is gone is `unreadable`. `unreadable` names its `reason`
(`baseline-repository` and `baseline-status` for a Git that did not answer before the turn started) and
in `gitGap` whether Git ran out of time, answered too much or refused.

A Git call of these reads that fails also writes its own `git.process.failed` (or `git.process.refused`)
line under the run's correlation id, just before; a repeated read writes no second line for the same
cause in the same turn. Expected answers are no failure and write none: a folder that is no repository,
a file listing that is too long to read, a detached HEAD, and a commit that HEAD no longer reaches. A repository probe that Git refuses for another reason (a folder
of another owner, a broken configuration, lost worktree data) does write its line, although the exit
code is the same.

## State paths Keiko could not inspect

`security.state-file.path-refused` records the file kind (`stateFile`) and count (`refusedCount`).
For launcher records, `unsafe-target` covers paths outside the launcher folder and `unavailable`
covers an unreadable shortcut during launcher install, status or removal. Shortcut read refusals
stay in the CLI control log. For portable registration the path is a network share. Repair uses
`runtime-artifact` when a candidate's ownership could not be read,
with `permission-denied` or `unavailable`. That event stays in the CLI control log. The event
carries no path or file contents.

## Damaged and blocked data

`store.quarantined` is written when the UI database could not be read and was put aside: `sidecars`
counts the files that moved with it, and `reopened` says whether the new, empty database opened.
`store.damaged-notice-closed` records that a person closed the notice about it; `fileCount` is the
number of files it named. Neither line carries a path.

`update.runtime.state-write` with `state: damaged-put-aside` means that an unreadable update
record without a trace of an unfinished update was renamed before the next write.

A start that a data folder stops records its closed reason in the launcher's failure line:
`data-folder-in-use`, `data-from-newer-version`, `update-record-damaged`, `disk-full` or
`data-folder-not-writable`.

## A state folder Keiko does not recognise

Both lines lie in the log of the profile folder (`<home>/.keiko/logs`). Neither carries a path.

`security.state-folder.trust` is something that kept a folder from being used or remembered:
`decision` is `declined`, `no-terminal`, `linked-refused`, `record-failed` (it could not be
remembered or settled, so Keiko will ask again) or `foreign-content` (the folder made for a command
that ran project code holds more than records).

`security.state-folder.remember` says why a folder is now used without a question: `reason` is
`created` (Keiko made it), `named` (it was named with `--state-dir` and served from),
`answered` or `flagged` (`--trust-folder`).

## Release notes in the Update window

`update.release-notes.projected` links the preflight request to the release source, projected note
and section counts, and whether the in-app list was truncated. A partial list directs the reader
to that version's release page or to release history when the omitted entries can span versions.

## Status of a tracked Keiko UI

`cli.lifecycle.status-projected` identifies whether `keiko status` probed a launch-bound process
address or the address supplied to the command. Its outcome distinguishes reported diagnostic
readiness, missing health evidence, and an unverified launch identity. The Activity Log keeps
the correlation id without the process address.

## Browser diagnostic readiness notice

The `diagnostic-readiness-notice` stage starts when the browser shows the informational banner
about incomplete support reports. It settles when the message leaves the row. The stage carries
its correlation id and display duration. The health diagnostics and report creation retain their
own evidence.

## Ask Human standalone edge

`ask-human.standalone.edge` records standalone process startup and shutdown, HTTP bearer rotation,
refused writer ownership, and refused local requests. The line carries a phase, a closed reason,
the correlation id, and a structured failure kind when applicable. It never includes a host,
port, header value, question, answer, credential, page link, page proof or file path. The shared
Ask Human owner records request and resume state through `ask-human.request` in the same Activity Log.
The request kind is `needs_internet` or `needs_source`. A person's refusal has the normal
`declined` phase. An authenticated form that needs correction can redisplay a credential-floored
draft. The draft stays in the response to the person and contributes no text to either operation.

## Ask Human in the app

`ask-human.settings` records changes to the paired browser's Ask Human setting. It carries the
new setting and the correlation id. Changes apply before the next request commits. A decision on
an already open request still uses the normal paired browser boundary.

`ask-human.workbench` records `parked` when OpenCode has stopped after the durable request, `waking`
when the request is settled and the live run can collect it, and `delivered` when the gateway
observes a provider dispatch for the matching completed native tool result. The request id links these states to
`ask-human.request` in the support timeline. The lines include the correlation id and carry no
question, reference, answer, native history, or credential.

### Knowledge store upgrade

`knowledge.store.migrated` records the previous and committed schema versions, elapsed time in
milliseconds and whether the upgrade included the v36 vector index. Its correlation identifies the
upgrade. Fresh installs and subsequent opens at the current version have no upgrade to report.

### Tool probe rejection

`gateway.readiness.compatibility-retry.skipped` carries a closed provider code and parameter
for readable shape rejections. An unknown value becomes `other`. An unreadable reply keeps its
existing read diagnostic. The line contains no provider text or request body.

### Strict memory retrieval

`chat.context.selected` records the size of the eligible memory pool (`lexicalPoolCount`), distinct
query words classified as common in that pool or message background (`commonQueryWordCount`),
and candidates rejected by the strict relevance rule (`lexicalFloorDropCount`). This last count
precedes budget selection and includes profile facts that the profile later supplies separately.
`belowFloorMemoryCount` excludes those supplied facts. No query words or memory bodies enter the log.

### Recovery at startup

When restart recovery saves a published answer, `store.opened` carries
`recoveredAnswerCount` after the transaction succeeds. A normal open omits the
field. No question, answer, identifier, or file location enters that evidence.
The damaged-data notice also covers a truncated editor user record. Its existing
`store.damaged-notice-closed` event uses the store value `editor` and the file
count. The notice lists the local backup location for the person.
`editor.settings.put-aside` records that the first settings read saved that backup and removed the
damaged file; `byteCount` is its size. Neither line carries a path or a setting.

A refused write of a published chunk does not fail the answer. The turn reports it once as a server
diagnostic for `chat.answer.checkpoint` and writes no further chunks, so a recovered answer never
has a hole.

### A start refused because Git did not answer

`git.runtime-identity` with state `failed` names the Git call that gave no answer: `gitProbe`
(`config`, `version` or `read`), `gitFailure` (`not-started`, `exit-nonzero`, `unreadable`, or
`version-unsupported` for a Git too old for a partial clone) and, when the operating system or Git
gave one, `systemErrorCode` or `exitCode`. No path, output or URL is recorded.

### A read sent again after a closed proxy tunnel

Keiko keeps a proxy tunnel for the next request. A proxy may close it while that request is being
written. `http.gateway.proxy-tunnel.resent` says that a read (`GET` or `HEAD`) met such a tunnel
before any answer and was sent once more on a new one; `endpointClass` names the kind of target. A
request that may change something is never sent again: it fails and the person decides.

## Workbench tool checks

`coding-sidecar.gateway.readiness-insufficient` records `probeMode=cooldown` while a settled,
inconclusive Workbench check holds another attempt. The profile returns the remaining milliseconds
for the selected deployment. The log carries only the mode and the existing shortfall facts.

## Package registry sign-in

`workspace.registry-login` records a sign-in decision once while a notice is pending. The closed
`kind` distinguishes a direct internal HTTP sign-in (`internal-http`), a refusal
(`https-required`) and a failed installation marker (`storage-unavailable`). The correlation
identifies the deciding operation. A failed marker leaves the notice remembered for the server
session. The failed write carries a closed error kind, safe frames and a cause chain.
Registry names, addresses, hashes, logins and request data stay out.

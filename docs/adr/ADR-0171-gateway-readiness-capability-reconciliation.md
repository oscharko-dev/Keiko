# ADR-0171: Gateway readiness observations and capability reconciliation

## Status

Accepted (Issue #2885, 2026-08-02). Amended by PR #3452 (2026-09-11): D5. Amended 2026-11-01
(customer 1.3.4, owner decision): D2 checks each model once per connection and on demand, with no
background renewal or recovery; D4 scopes the Workbench profile's verification to its chosen model.
Amended 2026-11-05 (owner decision): D2 retains basic-chat readiness for the configured connection
and current process; Chat operations and passive reads never initiate readiness probes. Explicit
Settings verification and connection replacement remain the refresh boundaries. Passive browser
reloads also reuse completed catalog discovery and never restart an exhausted startup burst.
Amended 2026-11-08: interactive tool-calling refusals distinguish unsupported capability from
missing, expired or configuration-invalidated proof through the existing error and admission owners.
Amended 2026-11-13 (owner decision, #4351): D2 checks only models a person uses. Listing a gateway's
models stays free; every check sends an inference request and makes the gateway load the model, so
startup checks the elected default (walking the election order only after a definitive refusal),
and a person's first explicit pick of a model without a current observation starts one check of it.
Amended 2026-11-16 (product decision, manual activation): startup checks no chat model and starts no
tool-calling proof. Every chat model is inactive in each server process until the person activates
it in Settings > Models, and that activation is its readiness check; a pick or a Send in Chat and a
pick or Start in the Coding Workbench no longer start a basic-chat check. Only activated models are
offered and elected as an automatic default, and the Workbench proves tool calling only for them.
Clarified 2026-11-27 (U-12, #4491): the person may start that same activation from the Coding
Workbench's own notice for a model that is not activated yet. It is the same route and check as
Settings > Models, started only by that person's click; activation stays manual, per process and
unprobed in the background. The log records the starting surface.
Amended 2026-11-28 (owner decision): an activation is remembered across restarts and supersedes the
per-process part of the 2026-11-16 amendment. A successful activation is persisted in the server's
state directory (`model-activations.json`, private, written through the existing atomic private-JSON
writer) bound to the installation identity, the model's configuration (endpoint,
protocol, model id, deployment identity) and a digest of its credential salted with the installation
identity, never the credential. At the next start a record whose whole binding still holds restores
the model as activated WITHOUT any request to a model (startup still loads no model, 2026-11-13);
only the basic-chat proof is restored, so a tool-calling proof is never claimed from the record: the
Workbench proves tool calling lazily at first use of the activated model, as before, and the proof
already stored with the configuration keeps its own configuration fingerprint. An update keeps the
record and only restamps the product version it carries (owner decision 2026-12-18); a model that
fails after an update is discarded by that proven failure. Any mismatch (first start, changed
endpoint, model or credential) discards the record and the model is inactive until a person activates it again; so does Deactivate and a failed
check that invalidated the observation. Saving the configuration again keeps every activation whose
per-model binding and credential are unchanged and discards only the models whose binding changed or
that were removed (only the basic-chat proof is carried, never a feature proof). Evidence is `gateway.activation.persistence`: a count of
restored records and a count discarded per closed reason (`first-start`, `unreadable`, `format-changed`,
`foreign-installation`, `configuration-changed`, `credential-changed`, `deactivated`,
`invalidated`, `capacity`). The record stores at most 512 activations (exactly what a restart reads back; the
rest is counted under `capacity`), and a change that failed midway persists what it removed but never what it
added. The credential is stored as a per-installation scrypt derivation, never a plain hash, and a
record whose removal cannot be written is withdrawn whole and reported as a failed Deactivate.
Amended 2026-12-23 (models forgotten on Windows): Keiko reads three files without an answer of the
owner check of Windows, and this list is complete: the record of activated models
(`model-activations.json`) and the model chosen last, one file per surface
(`coding-model-choice.json`, `chat-model-choice.json`). A PC may refuse, delay or stop PowerShell at every start,
and a person's models must survive that. The check has no answer when it could not run, and also when
it ran but could not inspect this file: both say nothing about the file, and leaving the second case
unused would keep an entry on disk that a later start could bring back after the person deactivated
the model. The files hold digests only. An activation counts only while the installation, the
connection and the credential match, a choice only while its model is configured and, where the
check gave no answer, also activated, and in the default location whoever can write these files can
also write `keiko.config.json` beside them. A file the check found not private is refused as before,
and so is every other file that needs the check. A file that could not be read just now, for example
because a virus scanner holds it, is read again and left as it is: the record of activated models is
read again before the next change of the activated set. Only when it is still unreadable then, and
that change must reach the disk (an activation, a failed check, Deactivate, or a removed or changed
connection), is it replaced, so that no model comes back that failed or
was deactivated. A choice that could not be read, or that is held back because its model must be
activated first, is replaced by a model the person picked, not by a turn with the default that stood
in for it, and not by a new Chat that only carries that default over from the open one. Once a new Chat
has read that the choice counts again, or after a restart, the usual rule holds: the model of the last
answered turn is remembered, unless the person picked another model after that turn was sent. A listing that reads it changes nothing about that.

Amended 2026-12-30 (Windows backup restore): an owner-private refusal leaves the activation
record and both choices unread. A copy can inherit a wider DACL even when every byte matches.
A refusal gives no evidence of a malformed record or a model failure. The server keeps the bytes
and restores nothing from them. Within that process the same path needs a positive check before
the reader can use it again, including after a later inspection gap. The retry, mandatory removal
and explicit pick rules above still apply; a
write they require first renames the refused file, so it is never overwritten or deleted. Recovery uses a trusted permission-preserving copy
([Windows restore](../trust/support-and-updates.md#restore-a-windows-backup-with-its-permissions)).
Ownership alone cannot establish who could have written the bytes before a repair.

## Context

Gateway setup persists declared and discovered `ModelCapability` values. Readiness probes measure
what one configured model can do at one point in time. Previously, the probe report exposed rich
field results to its caller but retained only one coarse whole-gateway verification state. A
categorical disagreement such as a rejected tool-calling request therefore had no queryable
per-model record and no governed reconciliation path.

A failed or unsupported probe is not by itself proof that a model can never support a feature. It
may reflect transient transport failure, rate limiting, provider parser configuration, or the
specific probe shape. Automatically rewriting configuration from probe traffic would silently
downgrade every consumer and violate the human-control invariant.

## Decision

### D1 — Readiness observations are separate from configured capability

`RuntimeGatewayConfig` owns a per-model, per-field observation ledger alongside its existing coarse
verification state. Passed categorical probes record `true`; only the categorical `unsupported`
result records `false`. Failed and skipped probes record no field value. A run with categorical
evidence replaces the model's complete usable observation set for that generation, so an omitted
field cannot survive a narrower categorical result as stale evidence. A chat-only run can update
actual serving readiness while retaining uncontradicted feature evidence with its original
`checkedAt`; its separate `conversationCheckedAt` dates the actual chat result. A chat failure
records unavailable serving without refreshing retained feature proof. Executed contradictory
feature probes replace or clear their evidence through the existing reconciliation owner.
Observations contain no response body, endpoint,
credential, or customer content.

A successful long-context probe proves only that the model accepted at least the tested token count.
It does not establish the exact context window and is therefore displayed as readiness evidence but
is never recorded or offered as a configurable `contextWindow` replacement.

Configured `GatewayConfig.capabilities` remains the durable product configuration and is never
mutated merely because readiness ran.

### D2 — Observations bind to one live configuration generation

Every readiness run captures the runtime configuration generation before asynchronous work begins.
Late results for a superseded generation are dropped, with one exception for the unchanged
connection: a basic-chat check that was still answering when a replacement kept its provider entry
(startup discovery adding another model) answers for that same connection. The new generation
joins it (`gateway.readiness.automatic.joined`) instead of seeing no check, and its chat-only
conclusion lands in the current generation while that generation holds no basic-chat answer yet,
so it never overwrites a newer verification. Feature proofs keep the generation they started in.
Without this a configured model stayed unverified for the whole process (lab run, 2026-11-08).
Replacing configuration resets the coarse
verification state and clears the field observations of every provider that was changed or removed;
an unchanged provider keeps its observations under the new generation, including when the list was
only reordered (D3). Observations intentionally survive separate HTTP requests in the current
process; a basic-chat activation also survives a restart while its persisted binding holds (amended
2026-11-28). Because a replacement resets the coarse verification state, no chat model is checked
after a restart or a replacement until the person activates it in Settings > Models (amended
2026-11-16); a matching restart restores the activation without a check. Successful
credential-setup chat checks populate the same generation-bound ledger and are reused. Chat send,
streaming send, regeneration and grounded questions may join an already running initialization.
Opening an empty local Chat requires a configured conversation model and remains available while
its readiness is unknown or a check failed. This makes the composer and model picker reachable
before the first activation. Creation records `chat.creation.opened` with a closed readiness
observation and a model digest. A successful result remains usable for that configured connection and current
process; elapsed age alone never invalidates it. Malformed or future successful timestamps remain
unknown. Configuration initialization checks no chat model (amended 2026-11-16); the person
activates each model in Settings > Models. The batch owner keeps its rules for an explicit batch
check: the elected default, through the same generation/model in-flight map and two slots, and only
a definitive refusal of that model walks the election order one model at a time and stops at the
first ready model; a check that ended without a verdict (timeout, busy or unreachable gateway) moves
nothing on, because it says nothing against the model. A pick of a chat model in the Chat or Coding
Workbench picker starts no basic-chat check: the Chat picker offers only activated models, an
automatic default prefers activated models over a better-ranked inactive one, and the Workbench
proves tool calling only for an activated model (a definitively refused proof is followed by one basic-chat check, so a refused credential or a removed deployment is not recorded as a missing capability). The server's selection route keeps its single-model
rules but is no longer called by the Chat picker. Startup probes only the embedding model in use, and Gateway Setup verifies only
the model that becomes the default and the embedding model in use; the other listed models are
configured as listed and inactive. The typed `gateway.readiness.scope` operation records, with
closed values and counts, how many models were listed and checked and why (`startup`, `fallback`,
`selection`), only for a check that sent a request; `gateway.readiness.automatic.started` carries
the same `checkReason`, and `gateway.readiness.selection` records each pick's outcome under its own
correlation id. The batch walk uses Chat's own election (`electConversationDefault`) and stops at a
refused credential and at a check without a verdict; startup starts no tool-calling proof. A restored
selection, a pick, a Send or a Start never checks a model; a window opening reads the Workbench
profile with `check=use` (it dispatches nothing) while a pick or Start reads with `check=1`, which
proves tool calling only for an activated model. A check without a verdict may be repeated by
activation after the not-ready cooldown has passed; an explicit Settings verification that answers
definitively ends the walk's pause. Chat keeps the model selectable after a basic-chat timeout or
transient overload: the existing generation-bound observation retains `conversationReady: false`
plus a closed transient failure marker, while `/api/models` and the Chat and Knowledge default
elections treat that transient observation as unknown (#4415). A timeout does not demote the
selected default or move the server's election away from the picker. Inference admission still
reads the strict observation. Activation may check it once more after the same cooldown; passive
reads start no work. Definitive
refusals, including HTTP 401/403/404, remain observed not-ready. The marker follows unchanged
connections and disappears with a changed connection or a later definitive observation; it is never
persisted as provider configuration or accepted by inference admission. Gateway Setup keeps
the full round for explicitly named deployments; for a discovered listing a candidate the walk
rejects is dropped, a wildcard route pattern is dropped by its shape (a listing of nothing else fails
with its own reason), a default without a verdict from a gateway that answers (a timeout of its
completion, a rate limit, an overloaded status) is kept unverified and ends the walk, a failure to
reach the gateway at all (refused connection, unknown host, TLS or proxy fault) is no verdict and
takes the existing base-URL fallback and deferred admission without saving anything, and listed models
no request reached are configured and reported unverified. A model kept without a verdict is saved
only because the answer names it as not verified (with what to do), its tool-calling record is
`unverified` and no successful observation is recorded for it. A request for a model with no current
positive observation is refused and starts no check: Chat send and regeneration answer 400
`CONVERSATION_MODEL_NOT_READY`, a coding run start is refused as model-unavailable
(`conversation-not-ready`), and the Voice
queue retries a bounded number of times and then suspends with the transcript kept. A window's
opening or restored selection reads with `check=use`, which may join a check that runs and report
the state but never dispatches one; only a person's pick or Start sends `check=1`, and a Start
belongs to the model it was pressed for. When no activated model is eligible for a coding run because
its tool calling was never confirmed (the state after Gateway Setup, whose tool-calling step may end
without a verdict, or after an activation whose own step did) or its proof aged out, the Workbench
lists the activated, not refuted models of that kind instead of an empty picker and offers one
explicit action, "Check tool calling" (amended 2026-11-19). The action sends `check=1` for the
selected model, exactly as a pick does. A status notice names the action. Opening a window, a timer or
a passive read never starts a tool check. When another model is ready, the picker keeps the
selected model if its proof expired in this window. It also keeps an explicitly saved model
whose proof expired between visits. Both cases require a fresh check before Start or Retry.
The person can select a ready alternative. Other expired entries stay out of the picker.
A saved choice under renewal waits for the existing check. Once a window adopts a model,
selecting a different one in a peer changes the preference for future windows only.
As in Chat, a model the person chose (a pick or the saved choice) is never replaced. While the
gateway lists it but it cannot be used (nobody activated it, a check failed, it is no coding model),
it stays selected with its reasoning effort, Start waits, and the notice of that model says what to
do. When the gateway lists it no longer, nothing is selected and the setup hint asks for another
model while other coding models are offered. The window asks until the model is listed again, then
takes it back by itself, or until the person picks one; a pick in another window does not answer for
this one. While a run works with the removed model it stays selected; the window asks once the run has
settled. The same holds after a reload, a restart and in a new tab: the server keeps only a digest of
the choice, so it answers `removed` instead of a name, never "no choice", and names the model again once
it is configured. In Chat a new Chat starts with the elected default meanwhile, and no turn with it
replaces the choice; only a pick does. Only a default the window elected itself gives way to another default. A saved choice that could not be read is unknown, not absent: the window elects a default in its place, reads the choice again when the session or the person returns and with the next model list, and then takes the choice, but never during a run. A reloaded window cannot tell who
chose the model of its live run, so it asks there too.
During an explicit check the Workbench shows progress for the selected model and keeps the
draft. A passive source refresh alone does not announce a tool check.
The press is recorded as `client.coding-workbench.interaction`
`tool-check-requested` (no fields). A window left open past the proof's 24 hours judges the proof by
its own catalog entry: although its source was read while the proof was fresh, it names the lapsed
proof and offers the same action, and never says that a check is running when none is (#4630). A
connection is the provider entry
with its credential; a proof another model's check persists advances the generation without
changing the connection, so it repeats no check. Startup and explicit readiness probes share the
interactive gateway's silence floor (#4038; fifteen minutes since the 2026-11-24 owner decision,
five before), preserving larger configured timeouts. Interactive inference admission may join a
running startup check for the selected model for up to that floor. Its deadline only stops that
caller's wait and never authorizes an unverified model or cancels the configuration-owned probe.

Chat creation uses the stored result as a default-model preference. Send, regeneration, grounded
questions, model lists, page loads and passive Workbench profile reads consume the stored result
without scheduling provider readiness work. People request checks through activation or rechecking
in Settings > Models, or explicitly check tool calling in the Workbench.
This includes
old failed results and unavailable observations. A passive profile read does not await background
verification. Failed startup remains visible until explicit Settings verification, connection
replacement or a process restart performs another check; the person can therefore retry a
provider that was still starting without a hidden request-time loop. The existing cooldown bounds
the internal initialization/retry helper, while the explicit Settings readiness operation remains
available. Actual inference requests surface their real provider failures and do not add a
preflight health request. The first browser catalog read joins only catalog discovery already owned
by startup, then returns its current projection without repeating discovery or awaiting conversation
and Coding verification. Explicit Settings operations retain their separate discovery and
verification paths.
Chat windows share the initial catalog read and consume existing configuration-change,
readiness-update and explicit catalog-refresh notifications thereafter. If that first snapshot
reports already-running conversation checks, one shared passive follow-up joins their settlement
and adopts the current verdict. It starts no probes and has no retry loop; configuration replacement
or the last subscriber leaving aborts the read. Both server and browser bound this metadata wait
to ten minutes independently of provider and MCP execution bounds. A failed wait remains visible
until an explicit refresh. Time passing, tab visibility
and window focus do not schedule catalog reads. A failed read remains an honest failed observation
until an explicit refresh or a configuration/readiness notification supplies a new result.
Native Node HTTP cancellation wraps the signal reason in `AbortError` with `ABORT_ERR`; readiness
unwraps its `DOMException` reason before classification and diagnostics. Deadline expiry and owner
cancellation remain inconclusive, including on the native transport, and never become a conclusive
capability rejection. The existing readiness completion event
records the inconclusive-probe count without request or response bodies.
The Coding Workbench's tool-calling and long-context probes follow the same rule (customer 1.3.4).
A probe the gateway never answered is no verdict: it gets no six-hour cooldown, does not count as
pending once it settled, and the profile reports `tool-calling-unverified`, never
`no-tool-calling`. Configuration startup no longer initializes these capability checks; they run only
for activated models (amended 2026-11-16), and a tracked model nobody activated is reported
`conversation-not-ready` instead of a pending check. A Workbench
profile that explicitly asks (`check=1`, sent when the Workbench opens or a model is chosen) may
request or join tool-calling and long-context verification after the existing one-minute quiet. The Workbench profile projects the remaining
quiet time for that deployment on an unverified tool proof. The button counts down locally
and becomes available again without sending a check.
Passive profile reads, ordinary page loads and timers never retry them. A proof completed against
a replaced configuration stays stale; current-connection initialization or an explicit check can
verify the replacement. None of these paths starts another basic-chat readiness probe. The startup
timer retries only an unreachable catalog.
A busy provider is no verdict on a model already proved ready (#4115, 2026-10-28). When the chat
probe only times out or receives a transient overload status, a same-generation positive basic-chat
observation is kept with its fields and renewed at the probe's time, so a single-slot local model that
is still serving another generation stays selectable and admitted, as standalone OpenCode waits for
it. The gateway verification state is left unchanged, the probe diagnostic is a `provider-busy` warning
instead of an error, and `gateway.readiness.busy-retained` records the closed busy signal and model
digest. An unreachable provider, a model never proved ready and a replaced configuration keep the
ordinary not-ready recording.
A coding run's accepted answer is serving evidence for its model (#3907 AC3, 2026-10-30). When it
finished with `stop`, `tool_calls` or `length` under the configuration the holder still serves, the
sidecar updates the serving timestamp of an already-positive same-generation observation while
preserving its original readiness `checkedAt`. It never establishes readiness, repairs a failed
observation or crosses a replaced configuration. Elapsed age alone does not invalidate basic-chat
readiness, so this observation is not a TTL extension and starts no competing probe.
The legacy `coding-sidecar.gateway.outcome.readinessRenewal` field remains for log compatibility:
`renewed` means serving evidence was updated; `not-renewable` means the accepted answer could not
update an eligible positive observation. The Workbench profile describes the model chosen in its picker (`modelId` query; an id
the gateway does not configure falls back to the elected default). Choosing a model reads it with
`check=1`, sent when the Workbench opens and on selection changes: this may explicitly request the
separate tool-calling/context capability verification and join a running startup chat check, but
never starts another basic-chat readiness check. Passive profile reads only describe the current
cached state and return without waiting for provider verification. An observed chat failure is
`conversation-not-ready`; `model-verification-pending` applies exactly while that model has a check
running. A never-settled observation is `unverified`; elapsed age alone does not change a successful
observation or disable Start. A coding run start may await existing configuration-owned readiness
before the unchanged positive-result admission. The profile's `verification` is that model's own
current basic-chat observation (`verified`, `failed`, `unverified`), never the gateway-wide result
last overwritten by another model. The Workbench narrates an actual pending check as progress,
never as an unavailable source or an alert.

Every conversation provider dispatch checks the current generation-bound cached observation.
The model id, configuration generation, positive result and valid non-future timestamp must still
match. Cleared observations, explicit failed probes, replacement, a different requested model and
cancellation deny dispatch. A long call or bounded follow-up needs no completion witness or
additional provider health request merely because five minutes elapsed. This never extends the
caller's deadline, attempt or token grants, nor weakens tool-calling capability or task authority.
The legacy five-minute age boundary is diagnostic only: admission records `allowed-fresh` or
`allowed-cached` for the same valid success. Skill selection and authority refusals are evaluated
before waiting for model initialization and again at turn admission after asynchronous work, so
an already-known refusal neither waits on provider work nor persists a user turn.
`gateway.conversation.admission` records the closed decision and admitted/current generations under
the request correlation. A known refusal before the model port is invoked incurs no physical
synthesis attempt or uncertain output reservation.

Configured embedding connections likewise initialize their default profile's capability and
embedding-space identity once at startup or connection replacement. A genuinely different stored
embedding profile (dimensions parameter, instruction or normalization) obtains its own proof once
on first active use; a default profile never grants another embedding space access. Retrieval
consumes that same connection-owned proof;
elapsed time, Chat creation, focus and reload never renew it. Metadata-only refinements retain the
adapter and proof within the current configuration generation. Each pod still checks its own stored
embedding identity and dimensions locally, and actual query responses retain the existing finite-vector,
normalization, dimension and model validation. A hard credential, model, response or identity failure
retires the positive proof without scheduling passive retries. A transient query transport failure,
timeout, rate limit or HTTP 5xx still refuses that query but retains the already verified identity;
the next actual query may dispatch normally without another capability or fingerprint probe.
A same-alias provider swap with unchanged dimensions and no changed response model or revision
cannot be detected from ordinary query vectors: the measured space fingerprint remains the
connection's observation until explicit Settings verification or connection replacement. This is
the deliberate limit of startup-only verification; no elapsed-time or passive probe is scheduled.
Changed response dimensions, model/revision and invalid vectors still encounter the actual-query
identity/response guards. A stale Pod identity alone refuses that Pod and does not retire another
Pod's otherwise valid connection proof.
An unsuccessful initial capability check retains its original closed failure reason and remains
unavailable until explicit recovery. A caller's cancellation never records provider failure and
cancels only that caller's wait on shared startup work. Explicit Settings model verification (whose
standard probes include the selected retrieval embedding connection) renews its default proof and,
after success, permits failed custom profiles to verify once on their next active use. Connection
replacement and process restart also provide recovery. The existing correlated readiness lifecycle and embedding request operations record startup,
explicit verification and failures without source bodies or credentials. No separate health store or
periodic embedding check is introduced.

A Chat's saved model choice is replaced only by the person. While the model list is loading, could
not be read, or does not offer the model (not ready, removed or structurally ineligible), the choice
stays remembered and unsendable and is restored as soon as the list offers it again. This holds on
every path that reaches a chat: start, creating or opening it, a metadata upsert from another window,
and the rollback of a model change that could not be saved. While a list that was read is current, a refused
send or regeneration says whether the model is temporarily or no longer available. Ready
alternatives remain selectable. A new chat starts with an automatic choice when the open chat's
model was removed from the last list that was read or is no longer a conversation model there. The
one exception is a choice Keiko itself elected in the running window, for a chat created without a
model or before any chat is open: once a list with ready models was read, it may still fall back to
a ready alternative, and the picker shows it.
In-flight requests are coalesced; a configuration or readiness notification invalidates the prior
catalog before adopting its new result. Changed catalogs notify the existing window bus, so an
already open Coding Workbench refreshes its source and runtime posture. This notification adopts
the catalog already read; it neither invalidates the picker nor triggers a recursive catalog fetch.
Recognized LiteLLM connections reuse setup discovery at startup and explicit Settings operations to reconcile their
active inventory and declared context limits. Setup records whether a model was automatically
discovered or explicitly selected by the human; legacy configurations without this evidence keep
their unspecified origin. A complete runtime listing removes omitted automatically discovered
models and admits newly listed models through the existing provider parser on the same accepted
connection. Explicit selections remain closed, and unspecified legacy rows are not removed merely
because a listing omits them. A truncated listing can add valid rows but cannot remove omitted
rows; malformed entries reject the complete update. Complete empty runtime listings are valid,
while fresh onboarding still requires a usable model.

The existing runtime configuration holder retains the accepted connection source separately from
its active inventory, including when the last active model disappears. Discovery continues from
that accepted source; metadata persistence retains its credential vault and cannot resurrect
inactive models. A human configuration replacement remains authoritative. Inventory commits require
the captured generation, reject stale credential responses, and preserve only truly unchanged live
observations with their original measurement time. Context refinements use the current
configuration and existing monotonic window-adoption rule, preserving declared ceilings and
concurrent refinements. Declared input and output ceilings retain their actual metadata provenance
independently; later metadata cannot replace a smaller accepted or concurrently refined ceiling.
Capability application clears carried observations before restoring only retained fields at their
original feature and conversation measurement times, so an unrelated tool-only proof cannot grant
conversation readiness. Missing refinement support fails as retryable rather than reporting an
applied catalog update. Existing connections and policy are retained. A bounded serial queue verifies missing or expired
tool-call proofs of activated models when the Workbench asks; startup no longer enqueues it
(amended 2026-11-16). Behind a gateway that is not a
recognised LiteLLM connection the same targets, including a chat model nobody has proven (#3578),
are verified through that queue when the Workbench reads its profile (ADR-0124 D5; ADR-0173). A
refuted proof and a model that is no chat model are never targets. Unknown context windows use the
existing context proof. Inconclusive discovery and tool checks share a finite three-step
initialization burst with exponential startup backoff capped at five minutes. The existing timer
and ordinal belong to the captured configuration generation: a replacement resets that burst,
and an older completion cannot clear or attribute its retry. Passive reloads never restart an
exhausted burst or reset an in-flight retry; they consume the current configuration-owned result.
Explicit Settings discovery and connection replacement remain available for recovery. Conversation readiness keeps its own startup and explicit-verification
path (D2); the burst never re-checks basic chat. Rejected credentials and
conclusive invalid catalog responses stop scheduled discovery until the connection changes or an
explicit Settings operation requests a new check. Startup catalog
completion records the applied, unchanged, stale, cancelled or failed disposition and the
configured, changed, added, removed and redeployed model counts under a fresh correlation linked to
the triggering request. A changed count includes the added and removed models; a redeployed model is
one whose observed deployment identity (D5) was first recorded or replaced. Real
completions include the current initialization ordinal and generation. An explicitly tagged
retry-decision phase on the same operation records scheduling, delay/deadline, exhaustion,
coalescing and cache-skip dispositions without claiming another catalog request. Failed completion
and exhausted-burst evidence remain diagnostic through the original incident reader. Catalog retries retain a connection-bound deadline across readiness refinements, so a
successful probe cannot trigger immediate repeated discovery during a catalog outage. Successful
discovery is reused until the connection changes or an explicit Settings operation requests a new
check. The compatibility `refresh=1` workspace model request joins already-running startup catalog
discovery, returns the current projection and records the cached discovery disposition without
starting provider work or awaiting a scheduled retry. Concurrent
reloads share configuration-owned startup state, retry deadlines remain effective, and projection
reads never trigger another gateway discovery. Completion uses the existing correlated, body-free
catalog operation. Completed discovery is reused across nonconnection bounds refinements through
the existing connection comparator, independent of representative model identity or ordering;
endpoint, credentials, effective protocol, credential header
and API-version changes invalidate it. Automatic onboarding treats the key-scoped `/models` listed IDs as the model
inventory and uses management metadata only to enrich exact matching IDs; a successful management
response cannot invent a selectable deployment or replace a forbidden or empty model list.
This listing does not prove a live deployment: LiteLLM may retain names from key/team grants after
a router deployment is removed. Live reachability remains a separate readiness observation.
New Coding run admission and the passive Coding profile use the original selector over the same
current holder's positively observed serving candidates. An explicit failed chat observation yields
`conversation-not-ready`; unknown, malformed or future successful observations remain unverified.
`model-verification-pending` describes actual in-flight verification. This check occurs when the new run's context is minted. An already
admitted gateway request retains its captured profile and admission-time feature proof (F73), so
elapsed basic-chat observation age does not strand its task. The Coding picker excludes only explicit negative
serving observations, preserves selected or saved unknown choices as pending, and elects a default
over ready candidates only when no human choice remains, with the election Chat uses
(`electConversationDefault`: gateway-declared chat models first, special-purpose engines last,
wire order only as the tie-break). A human choice whose forced tool-call proof lapsed or was
withdrawn is also kept pending while the server renews it: the models wire reports
`toolCallingRenewalPending` for a LiteLLM chat model whose automatic verification is open, and the
browser distinguishes this state (`isCodingWorkbenchProofRenewing`) from an expired choice held
for an explicit check under D2. A refuted, never proven, non-chat or unready model still falls
back to a usable alternative. The retired wire field `conversationReadinessStale` is removed from the contract:
cached success stays ready. `CONVERSATION_READINESS_CACHED_AFTER_MS` distinguishes fresh and cached
admission evidence only; it is not an expiry. Explicit verification or a changed connection can
replace that result. A definitive authentication or missing-model failure on an actual model call
records `conversationReady: false` for the exact observation that admitted dispatch. A late failure
cannot overwrite a new generation or a newer verification. Rate limits, timeouts and transient
provider failures preserve positive readiness. The refusal uses the closed
`CONVERSATION_MODEL_NOT_READY` code and names explicit Settings verification; it never initiates a
probe. Ordinary model-list reads join startup discovery for at most one second and then return the
current projection with `startupReadinessPending`; the existing settlement read retains its absolute
600-second deadline across generation changes. Browser cancellation stops only the reader's wait,
never shared startup work. `gateway.catalog.metadata.wait` records closed outcomes and elapsed time. Repeated pending-profile timer reads reuse the catalog
already held; existing configuration, readiness and explicit-refresh notifications deliver subsequent
catalog changes through the window bus.
Catalog adoption, held/restored/fallback/refused selections and profile refresh use the existing
routine client-stage transport. Decisions carry closed outcomes and actual bounded catalog counts;
selection identity uses an optional digest. Profile reads carry their actual HTTP correlation,
validated original catalog parent, measured elapsed time and whether a catalog reread was requested,
skipped or absent; they cannot invent model counts. The first bootstrap requests discovery once
per document lifetime, and an unchanged catalog does not rebroadcast an update. A
managed new Start requires an actual selected model. Pending readiness evidence retains the closed
stored shortfall as well as its pending projection.
Explicit human deployment selections preserve their metadata-only setup path for gateways without
a models route. Disabled Coding and subscription sources never initiate these tool checks.
Disposal aborts active requests, clears retries, and unsubscribes
the configuration listener.
At most two probes run concurrently per configuration holder, including across replacements;
queued probes of superseded generations are discarded. Ready models are never rechecked per
question. Settings-triggered background work carries a child correlation linked to the request
that changed the configuration. Manual Settings checks remain available. This prevents stale point-in-time evidence from becoming
durable configuration truth and removes an extra model request from interactive Chat traffic.

### D3 — Reconciliation is explicit and server-validated

Settings compares the current model capability with the readiness report, renders each categorical
disagreement, and offers an explicit **Apply verified values** action. The UI asks the local human
for confirmation in an accessible in-app dialog. The PATCH request contains only the selected
disagreeing fields; it cannot expand an inherited/default capability set into unrelated explicit
overrides.

The server accepts a field only when its exact value exists in the current generation's observation
ledger for that model. The handler parses the asynchronous request body first, then captures and
re-checks the current configuration object and generation immediately before the synchronous durable
write and runtime replacement. Missing, stale, invented, mismatched, or concurrently superseded
values fail closed. The `json_schema` observation reconciles both `structuredOutput` and the
provider-facing `supportsResponseFormat` flag because both describe the same verified request shape.
The observation is consumed only after the credential-safe atomic writer succeeds, so a storage
failure remains retryable without another provider call. A successful write that only refines the
`capability` metadata of the same ordered connections (same model ids, endpoints, credentials and
every other connection field) keeps the runtime generation, the coarse verification state and the
remaining observations, then consumes the applied fields; a conversation turn admitted against those
connections stays admitted (#4175: a readiness proof landing mid-turn refused the turn as
`generation-changed`). A write that changes any connection field, the model list or its order
replaces the runtime generation and resets the coarse verification state. It clears the remaining
observations only of providers that were changed or removed; an unchanged provider keeps its
observations under the new generation, including when the list was only reordered.

### D4 — Whole-gateway verification remains independent

The existing coarse `GatewayVerificationState` continues to drive reachability-oriented editor
surfaces. It is neither replaced by nor inferred from the per-field ledger. Every probe of any model
overwrites it, so it never describes one model: the Coding Workbench profile instead publishes its
chosen model's own basic-chat observation (D2). The two
signals answer different questions: whether the configured gateway answered, and which model fields
were specifically observed.

The forced tool-call readiness request follows the model's configured production response path:
streaming models are requested with streaming enabled, buffered models without it. Readiness uses
the production gateway assembler for fragmented native tool calls and final usage, checks the
expected function and exact probe arguments, and retains the existing strict-stream compatibility
fallbacks. A successful ordinary check needs one model request, not separate buffered and streamed
tool probes. A proxy returning a complete JSON answer to a streamed request remains the same
supported fallback as in productive calls; it is not evidence of incremental streaming. Historical
tool-call proofs retain their original timestamp and scope; changing the probe implementation does
not silently refresh them or claim a tool/result-cycle proof.

Embedding verification describes the independently selected configured retrieval model, not the
report's selected chat model. Each executed embedding probe carries its own `modelId`, and a
successful result includes `embeddingModelId` with dimensions and the norm after Keiko's existing
adapter normalization. These fields are report evidence and never add embedding capability to a
chat model or select a new route. The copied report names that retrieval model, and older reports
without its identity say so. The settings completion operation records only its model-id digest
and measured dimensions. A nonzero vector proves endpoint shape, not semantic search quality.

### D5 — An admitted coding run judges the tool-calling proof as of its admission

A forced tool-call proof (`toolCallingVerification`, probe `gateway-tool-calling-v1`) expires 24
hours after its probe (`TOOL_CALLING_VERIFICATION_MAX_AGE_MS`). A model whose proof has expired cannot
be chosen for a new Coding Workbench run, and the sidecar profile names that state
`tool-calling-unverified`, never `non-coding-capable`, because the remedy is a new probe rather
than another model. A run admitted with a fresh proof keeps its model for the life of its runtime
capability: each sidecar call judges the proof as of the instant the capability was issued, which
the capability store records. The capability's own expiry and revocation still bound the run's
access. Until PR #3452 every call judged the proof as of the call, so coding run 24 (2026-09-11),
admitted 3.5 minutes before its proof aged out, had every later call refused and could not recover.
A rule that judges an instant other than now takes it as `{ nowMs }`, never as a bare number, and
`isCodingWorkbenchModel` takes the capability alone: handed point-free to `Array.filter`, a numeric
instant receives each element's index, and coding run 25 (2026-09-11) found the Coding Workbench
judging every model as of the epoch and offering none (F76).

A proof is also bound to the deployment the gateway reports behind the alias. Alias, endpoint and
protocol do not name it: a gateway can re-point `gemma` to another underlying model without moving
any of the three. Discovery therefore digests the management record of every replica of the alias
(its deployment id, underlying model, provider and backend) into one order-independent value that
the provider records as `deploymentIdentitySha256` and the proof fingerprint
(`toolCallingConfigurationFingerprint`) includes once it is observed. A catalog refresh that
observes a different value withdraws the proof the same way a lapsed one is withdrawn: the alias
stays `tool-calling-unverified`, and the readiness queue renews it under a probe key that already
changed with the fingerprint, so the six-hour cooldown of the previous deployment's probe does not
apply. Only digests are stored or logged. A source that states no deployment (the serving list, a
group summary) never clears a recorded identity. The first observation on a provider that had none
also withdraws its proof once, because nothing proves the earlier proof was issued for the
deployment now reported. A gateway declaration such as `supports_function_calling` never grants
`toolCalling`: only the forced live probe does.

Interactive tool-calling admission preserves the closed reason `unsupported`, `unverified`, `stale`
or `configuration-changed` in its existing server error and body-free
`gateway.conversation.admission` record. An unsupported tool-calling capability maps to the existing
`CONVERSATION_UNAVAILABLE_MODEL` error code and tells the person to choose a model that supports the
required capabilities. The other three reasons map to `CONVERSATION_MODEL_NOT_READY` and direct the
person to **Settings > Models** to run the readiness check. The EN/DE notice says the check is
missing, no longer valid or failed; it does not turn missing proof into evidence of unsupported
capability. These existing codes preserve the remedy through the UI's saved-error round trip,
alongside the existing support correlation. No new error-wire schema, inferred classification from
provider prose or request-time readiness probe is introduced. Basic-chat readiness retains D2's
connection/process lifetime; `stale` does not create a new age limit for that observation.

## Consequences

- Capability consumers keep using deliberate persisted configuration rather than transient traffic.
- Operators can see and reconcile contradictions without editing local files.
- A stale browser or delayed probe cannot apply values measured against another configuration.
- A failed persistence attempt leaves the generation-bound observation available for an identical
  retry; it can never cross a configuration replacement.
- A context-window lower bound cannot silently shrink a correctly configured model capacity.
- No chat model is checked at initialization (amended 2026-11-16). After a first start, a product
  update or a connection replacement every affected model is inactive until the person activates it
  in Settings > Models (a restart alone keeps an activated model activated, amended 2026-11-28);
  successful credential-setup checks still count as activation. The person can deactivate an
  activated model there again: deactivation forgets the observation of the current generation without
  a provider request, so Chat no longer offers or elects the model and a send or coding start is
  refused until it is activated anew. A deactivation while that model's check still runs is refused,
  so the check's later result cannot reactivate it unasked. Requests and passive reads consume
  that result without age-based renewal or automatic recovery traffic; actual provider requests
  report runtime failures normally.
- Passive Workbench profile reads return the current projection immediately, even when a provider
  verification is still running. Capability proof, configuration and authority denials remain intact.
- A coding run admitted with a fresh tool-calling proof is not stranded when the proof ages out
  mid-run; a new run still needs a fresh proof.

## References

- [ADR-0003](ADR-0003-model-gateway-boundary.md)
- [ADR-0129](ADR-0129-product-wide-authority-and-autonomy-model.md)
- [Issue #2885](https://github.com/oscharko-dev/Keiko/issues/2885)

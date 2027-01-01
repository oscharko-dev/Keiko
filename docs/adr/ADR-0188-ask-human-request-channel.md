# ADR-0188: Ask Human request channel

- Status: Accepted
- Date: 2026-12-22
- Issues: #4839 (feature), #4953 (epic), #4954 (this package)

## Context

In regulated environments a model can lack internet access or access to documents and systems.
Ask Human lets it ask the person to retrieve one piece of information it needs. The person supplies
text or refuses. The card survives loss of its worker and the person can reuse a saved answer after a restart.

The same request has to work in the Chat, the Workbench, a Project Pod and a standalone MCP server
(#4955), across restarts and across processes. One owner with one contract keeps these surfaces
from growing four request channels with four sets of rules.

## Decisions

### D1 — One owner package behind ports

`@oscharko-dev/keiko-ask-human` owns every Ask Human rule. It depends only on `keiko-contracts` and
`keiko-security` (`adr-0188-ask-human-only-contracts-security` in `.dependency-cruiser.cjs`,
`check-package-graph.mjs`) and has no file, database, process or network capability of its own
(`adr-0188-ask-human-no-io` in `check-import-policy.mjs`).

A composition binds five ports:

- `AskHumanStore`: runs and requests with compare-and-set revisions. A record starts at revision 1;
  a write without an expected revision must create a record that does not exist yet. A commit
  writes the run and its requests together or not at all.
- `HumanChannel`: `present` shows a request to the person and resolves once the card is delivered,
  never when the person answers, so `ask` returns `pending` at once. `withdraw` takes its cards away
  when the run ends, the person stops asking, or the request is settled from any process or window.
  A card taken away again later (after a late `present`, or a stale card that is used) carries the
  reason its request was settled with.
- `AskHumanLogSink`: receives bound Activity Log events.
- `MaterialSink` (optional): saves material the person chose to keep, in a Knowledge Pod in Keiko.
- clock and id source, injected for tests; ids default to `randomUUID`.

`createAskHumanOwner` exposes `ask`, `respond`, `resume`, `stopAsking`, `endRun` and `recover`. The
owner keeps no state between calls: everything is in the store, so any process holding the store
can serve any call.

`./scenarios` exports a table of behaviour scenarios and a runner. Every composition runs the same
table against its own store, with the default limits and the runner's recording channel, log, clock
and id source, which a composition passes through unchanged; the package runs it against the
in-memory store (`./testing`). Every scenario starts on an empty store. Each call step states its
log lines and the cards it shows and takes away (a step that names none has none), and every call
that returns a result states that result. The
table covers isolation between runs and surfaces, the order of `recover`, and every rule after a
restart.

Next to the runner, `./scenarios` exports the store contract: checks that a store conflicts on a
stale revision and on a second create, writes nothing of a commit of which one part conflicts, reads
every field back as written (also after a restart), keeps `findSettled` to its run, surface and
digest, and lists the open requests of one surface oldest first; a request settled by an update
leaves the open list and becomes the latest settled one. A composition runs these checks before the
table; the package proves each check against a deliberately broken store. The checks write as the
owner does, so a store may hold the owner's write rules as constraints: a commit that creates a
request also writes its run with that request open, a run has at most one unsettled request, a
commit that settles a request also writes its run without that request open, and a new run or
request starts at revision 1 and every write moves it by one. A store reports a revision conflict
before it applies these rules: a write a check expects to conflict is the only exception. The checks
send both kinds of stale revision, one the record has not reached and one it has already left.

### D2 — Wire contract and closed results

`@oscharko-dev/keiko-contracts/runtime/ask-human` holds the tool name, the description, the JSON
input schema, the limits, the closed vocabularies and every result type. The tool definition stays
under 8 KiB serialized.

Ask Human has two kinds. `needs_internet` asks for information on the internet.
`needs_source` asks for information in a document or system that the model cannot access. The
model checks the tools it already has, including files, Knowledge Pods and retrieval. The call
identifies the information, the likely source and why it is needed. The person supplies text or
refuses. The model credits information supplied by the person.

A general question tool could clarify a task or ask the person to pick an option, but would
combine two different jobs and make decisions easy to mistake for facts. OpenCode already owns
native question and choice controls. Reusing the approval path for information would give a
meaning to the answer that it cannot carry. Keep retrieval, native questions and approvals on
their respective paths.

A call returns `pending`, `answered`, `declined`, `dismissed`, `budget_exhausted`, `duplicate`,
`run_ended` or `refused`. `refused` is a structured result for a malformed call. It reports field
names and problem codes without the input values. The call never reaches the person or counts
against the limit. Every terminal outcome without information directs the model to continue,
state what information is missing, and avoid inventing it or asking for it again in other words.
`pending` and `duplicate` point to an existing open request the person can still answer.

Validation is structural: required fields, types, the closed kind, no unknown fields, lengths,
well-formed Unicode (`malformed-text` for a lone surrogate) and no control characters other than
tab and line breaks (C0, DEL, C1, and the bidi embedding, override and isolate controls are
`control-character`). A maximum counts the value as sent, in code points, as JSON Schema
`maxLength` does; emptiness is judged after trimming. The schema states the same minimum lengths,
so a call that matches it is never refused as empty. Every rule reads a plain-data snapshot of the
call taken once without calling a getter or trap: an accessor, any proxy or a non-plain object is
refused as `wrong-type`, and a parsed `__proto__` key is an unknown field.

### D3 — Pending, single delivery and the cost of waiting

`ask` stores the request before it shows it and returns `pending` with the request id. The run
continues or pauses as its surface decides; the request has no timeout.

`resume(requestId)` returns `pending` until the person settles the request. After that, at most one
caller gets `resumed: true` through a compare-and-set claim; every other call gets the same result
with `resumed: false`, so retrying clients see one answer. A repeated question that returns the
earlier result (D5) always answers its own call and takes the same claim, so no `resume` gets
`resumed: true` once the repeat has claimed the request.

`resume` keys on the request id. The caller's run id does not have to match, so a standalone client
can collect an answer from a later MCP session after a restart. The surface must match: a request
of one surface is unknown to every other surface.

`respond` also keys on the request id and its surface. It assumes nothing about the process that
called `ask`. The person may answer from another process, such as a command-line answer next to a
running server. The first settlement wins; every later one gets `already_settled`.

### D4 — Trust rules

- Every answer carries `authority: "none"`, regardless of its words. An action requiring consent
  goes through the normal approval process.
- Answer text, material and material titles pass the credential floor (`redactContent`, default
  `preserve`) before reaching the model. The same floor applies to the model's question, why and
  reference before storage and display. The repeat digest uses the original call. Material carries
  `human-supplied` provenance, a digest, byte size and whether the floor changed its text or title.
- The tool instructs the model to keep credentials out of requests. The human channels keep
  passwords, keys and tokens out of replies, and the floor removes credential shapes that arrive.
- The question, why, reference and `context.asker` labels are untrusted plain text. A surface
  displays these as text. It loads no referenced content. Labels that exceed their length, Unicode
  or control-character bounds are left off. Ask Human logs carry none of this text.
- Request ids are unguessable (`randomUUID`). An id identifies a request on its surface. Collecting
  it uses an authorized client, and answering requires the authority of the human channel.
- No call depends on the process that made an earlier call. Channel `present` and `withdraw` must
  therefore be idempotent and must not depend on the process that asked.

### D5 — One open request, repeats, limit and stop

Rules apply in this fixed order:

1. An ended run answers `run_ended`.
2. A run where the person chose "stop asking" answers `declined` with reason `stopped_asking`.
3. A repeated question returns the earlier settled result with `repeat: true` and claims it as
   `resume` does (D3). The repeat digest covers kind, question and reference. It normalizes NFC
   and whitespace, preserves case, and excludes why. A different reference can identify different
   information. The no-information instruction tells the model to respect a refusal even when it
   could rephrase the request.
4. While a request is open, a further call answers `duplicate` with the open request id.
5. A run that has reached its limit answers `budget_exhausted` (default 20 requests per run).

Before these rules, every valid `ask` of a run shows the run's open request again if no channel has
accepted it yet; `resume` of a pending request and `recover` do the same. A refused call shows
nothing.

Material is bounded: at most 8 pieces, 2 MiB each and 8 MiB per answer. Material outside these
bounds is rejected as a whole with `material_rejected`, and the request stays open. Answer text is
bounded like one piece of material (2 MiB); longer text is refused as `invalid_response`, and the
request stays open.

A composition may raise the requests per run, the material bounds and the answer bound, and never
lower one below its default (owner decision "no work-ending limits"); `createAskHumanOwner` refuses
a lower value. The other limits (question, why, reference and title length) are fixed by the contract.
Only the package's own tests reach lower limits, through a seam that the package entry does not
export.

### D6 — Activity Log and failure kinds

`ask-human.request` records each phase: requested, answered, declined, dismissed, duplicate,
budget-exhausted, run-ended, resumed, saved-to-pod, refused (a malformed call), response-refused
(with the closed `refusal` `unknown_request`, `already_settled` or `invalid_response`),
resume-refused (always `unknown_request`), and recovered (with the open and unshown counts).
Stopping or ending a run without an open request still writes its declined or run-ended line, with
an open count of 0. Stopping a run that is already stopped or ended, or ending a run that is already
ended, writes no line; ending a stopped run writes its run-ended line. A saved-to-pod line is
written whenever the person asked to save material, with `savedToPod: false` when nothing was saved,
also when the composition binds no `MaterialSink`. `ask-human.request.failed` records eight closed
failure kinds:

| Failure kind        | Error kind          | Level | What happens                                                                                            |
| ------------------- | ------------------- | ----- | ------------------------------------------------------------------------------------------------------- |
| `store-read`        | `read-failed`       | error | A store read failed; the call throws `AskHumanUnavailableError`.                                        |
| `store-write`       | `write-failed`      | error | A commit failed; the call throws `AskHumanUnavailableError`; an unstored request is never shown.        |
| `store-contention`  | `conflict`          | error | Concurrent writers kept winning past the retry bound; the call throws `AskHumanContentionError`.        |
| `resume`            | `unavailable`       | error | Any store failure while resuming; the call throws `AskHumanUnavailableError`.                           |
| `material-rejected` | `validation-failed` | warn  | The response is refused; the request stays open.                                                        |
| `channel-present`   | `unavailable`       | warn  | The request stays pending and is shown again on the next call of its run, a resume or recover.          |
| `channel-withdraw`  | `unavailable`       | warn  | The settlement, run end or stop stands; another card may stay until somebody uses it, which withdraws again. |
| `material-sink`     | `write-failed`      | warn  | The answer stands; the saved-to-pod line says not saved.                                                |

A failed `present` or a failed write marking a shown request rechecks the request. If another
call settled it, the card is withdrawn. The original failure and any cleanup failure are recorded
through the normal Activity Log operation and keep the request correlation. A withdraw that failed is tried again when somebody uses the stale
card: `respond` on a settled request withdraws its cards once more before it answers
`already_settled`.
Any other unexpected failure inside a call (a throwing clock, id source or floor) is also logged as
`store-write`, because it stops the call before its change is complete.

Lines carry ids, digests, closed kinds, counts and durations, never the question, the why, the
answer, the reference, titles, file names, paths or URLs, and never a request id a caller chose for
an unknown request. A line's correlation id is always the call that writes it, and its parent is
that call's own parent, so every line of a turn stays in the turn's closure. A call about a request
that another call asked and that has no parent of its own (respond, resume, recover, or a run change
outside a turn) takes the asking call's correlation id as parent, so the request's later lines join
the turn that asked. The asking call, recognised by its correlation id, keeps the parent stored with
the request. A failure of a call that has read its request (a repeating ask, respond, resume, stop
asking, end run) is logged on that request's lines, and a target or recovery scope lends only its
correlation id; `requestId` joins every line of one request. A failing log sink never fails the
request; the loss is counted as `port-sink-failed`. Cause-chain entries are written in the class
shape the log keeps, which drops each entry that does not fit (a code such as `ERR_SQLITE_ERROR`
becomes `ErrSqliteError`). A hostile error only shortens the cause chain; the failure line is still
written. The failure class `ask-human-request` binds both operations, and a fault-injection test
proves each failure kind with a persisted line.

The `requestDigest` is an unsalted SHA-256 of the normalized call without its why (D5). It joins the
lines of one request and must stay stable across processes, so it is not salted; it is a digest,
never text.

### D7 — Distribution name

The standalone MCP server of #4955 ships as `@oscharko-dev/keiko-mcp-ask-human` with the bin
`keiko-mcp-ask-human`. Its private composition package is `keiko-ask-human-mcp`. The owner package
stays private. The product bundle includes it through `keiko-server`, and the standalone
composition keeps its independent entry point.

### D8 — Owner-private state helpers (option A)

The standalone server keeps SQLite state in a private directory. It uses
`@oscharko-dev/keiko-security/owner-private-state` for configuration, directory custody and its
serving lock. The package also uses the shared SQLite path and Windows owner-private checks for
existing data files. An unattested Windows directory or a present data file without confirmed
confidentiality refuses startup. Configure a separate, owner-private directory for the standalone
server's state. The private preview schema marker rejects an older preview before opening its
requests. A new private directory preserves the earlier files and avoids translating a choice or
consent request into an information request.

## Standalone composition

A stdio process is one run. A Streamable HTTP serving start is one run across all authenticated
requests. The 2026-07-28 protocol uses per-request exchanges, so a connection or a header cannot
supply a stable run budget. Using a lifetime run for the state directory would retain the budget
across unrelated starts. Each start gets a new run identity. Open requests stay in the database
after the process stops, and the next serving process can collect an answer by request id.

HTTP is available on IPv4 loopback with an exact Host and Origin check. A per-directory bearer
survives restarts and the terminal can rotate it. Per-launch credentials would require client
configuration changes after every restart. The bearer is a credential of the operator's client.
The client keeps it away from its model.

The two tool definitions come from the contract. The normal tool result contains only model-facing
data. A form-enabled client receives the input request on its interactive protocol channel.
Entering the form channel is a choice in the operator's configuration for a trusted client that
keeps protocol state outside the model's tools and renders the question as text. The SDK signs that
state with a per-directory key and binds it to the caller's authority, the original call and the
request. The store expires and consumes the ticket. Legacy stdio uses a request-related form while
the client is connected. If it fails, or a legacy HTTP client has no form exchange, the person can
answer through the other local channels. The form translates its labels when the client supplies
its language preference. The model's words stay as supplied.

The terminal command checks both input and output for a terminal, shows the question and then
reads a response. The terminal list issues a random browser link when a process is serving. The
database stores only the link digest, bound to that process and request with an expiry. Opening
the link consumes it and redirects to a separate random answer path with a path-scoped HttpOnly,
SameSite cookie and form proof. The answer POST also requires the serving origin. The page uses
local design tokens and native controls under a strict content security policy. After an
unsuccessful authenticated answer it redisplays a transient draft computed by the owner from
valid, credential-floored fields. Rejected material is discarded as a block. A model with
arbitrary command execution as the owner account shares that account's authority. The trust
boundary assumes separation of the model from the operator's account and interactive channels.

The composition writes body-free edge events through the existing Activity Log. The shared owner
writes the request, response and resumption lines. The bundle contains the reachable packages and
a pinned shrinkwrap. Keiko's bundled product will compose the owner separately.

## Keiko composition

These decisions describe the integration to build after the server, Chat and Workbench base is
pinned. The existing Workbench question port handles transient OpenCode forms, and the current Chat
approval continuation retains workers in a process-local map with a bounded lease. The integration
uses the existing human session, run and turn identity checks with durable request and decision records.

### Workbench delivery

The authenticated gateway adds the fixed Ask Human instruction to the last system message
before estimating the prompt, creating a system message if needed. The round must offer the
exact request action. Native OpenCode requires an enabled product and a current session bound
to the run. The direct profile requires the run's mapped MCP action. A status offer alone
receives no instruction.

A live run waits on a durable checkpoint keyed by its run, native session, turn and tool call.
The run dispatches no further model work while waiting for information. The local status step and
the provider delivery receipt belong to this particular live run. A retry of an ambiguous send
could repeat an effect, so it remains fenced.

For native OpenCode, use the tool call recorded in the bound root session. It must be the only
tool in its step. The authenticated gateway finishes the step locally with zero provider usage,
and the run waits after OpenCode records the completed tool part and becomes idle. The follow-up
uses one native message id chosen before the original tool returns. After the person acts, the
verified gateway requests `ask_human_status` in another local step with zero provider usage.
The relay delivers the decision only to that tool call in the same root session. The gateway
checks the completed native tool part and its matching tool result before admitting the next
provider attempt. This carries the original tool history forward and leaves consent with the
existing approval path.

An app restart interrupts execution. Workbench keeps its existing interrupted-run note.
The native session cannot wake an interrupted request after the app starts again.

### Chat delivery

A capable Chat model receives `ask_human` in the turn's governed tool catalog, alongside its
configured sources. A conversation that would otherwise use no tools gets only the information
request. A paired browser must remain current when the owner commits or the catalog returns the
information. A paired human browser supplies the decision through the owner. The existing approval
ports still decide action consent, including a write proposed after the person answers “yes”.
Grounded synthesis keeps its existing source-evidence requirement. A refusal supplies no
observation, and supplied information remains attributed to the person. A disconnected reader can
retain the worker under the existing bounded delivery lease while the exact accepted turn has an
open request. The originating browser session must remain live. A paired Stop validates this
lease, aborts the worker, and closes its request. The lease keeps the original turn deadline.

Keeping the live worker makes ordinary delivery use the original accepted message, tool-call
identity, and budgets. A separate local catalog for the request inside every turn would create
a second dispatcher and lose the original catalog's admission and accounting. Treating the
information as a new Chat message would start another turn and risk repeating earlier tools.
Startup keeps the ordinary failed Chat turn. Other messages follow their normal recovery rules.

### Waiting for a person and the right to continue

Owner decision, 2026-12-29. A saved answer is information. A decision about access to a tool,
a model, a connector or a repository still belongs to the original authority checks. Chat issues
its envelope at the accepted message timestamp for at most 480 minutes. An installation can
shorten this duration. Workbench uses the absolute expiry of its own admitted envelope.

Execution metering stops during a published information wait and carries forward the amount
already consumed. Neither the personal response nor the wait adds time to any permission. The
native runtime releases the pending tool step before parking. In Chat the provider call that
asked has already returned. Only the local settlement observer waits, and the original wall-time
boundary still releases the worker and any detached reader. A short wait can continue only after
the original authorities, session and effect checks all admit the next step.

Once the permission expires, the old worker cannot deliver an answer or start another action.
The paired person can still answer the local card. The database binds a late answer to the same
personal, one-edition draft protocol used after interruption. Refusal ends the interaction.
A person starts a new run by reviewing and sending a message. The normal admission process
applies again. Stop still ends an unanswered question. Startup retires open questions and keeps
a saved answer. Ambiguous or acknowledged dispatch cannot manufacture another draft.

Using the general tool-decision pause would also renew Workbench capabilities. Rewriting the
Chat admission timestamp would change the identity and validity of prior calls. Keeping the
original deadline for grants and a separate active execution clock avoids both effects.

### Restart in either window

An open question ends when its run is interrupted by an app restart. Keep the question readable
and close its answer form. For an interrupted run with a recorded answer, the person can expand
the card to read the complete saved text. Start again prepares one editable draft in the same
window. It contains a single line naming the question followed by the answer. Preserve any
existing input. The person reviews, edits and sends with the ordinary composer. A sent draft is
recorded on the source card and cannot be offered again.

This is a new human message under fresh admission. It supplies information only. Any subsequent
action still needs the ordinary authorization for that action. Keiko never resubmits the old
turn, replays a tool, or sends the saved text to the provider on startup. A server continuation
would require transferring authority between runs. A general effect ledger would introduce
replay rules for unrelated tools. A person-reviewed draft avoids both changes.

### Question custody

Keep durable Ask Human question, why and reference text locally in the owner-private UI database
under the credential floor. The signed-in person can see the data. Logs, support exports and run
evidence use ids, counts, states and digests. Apply the same floor to the person's text before
storage or model delivery.

In both windows, reads observe the paired browser session without renewing inactivity. Decision
routes refuse credentials issued to the runtime, run relay or internal dispatch. The browser
session generation must still be current when SQLite writes the decision. Checking only at request
admission, even after reading the body, leaves time for expiry or rotation during the owner's reads
and credential reduction. The decision transaction checks that generation before it writes and
leaves the request open if the browser's authority has ended. Before returning a refusal, the route
also checks that session so a late expiry reveals no request state.

Transient Ask Human text would leave a recovered request without the prompt the person needs.
A separate content store would create another custody and recovery path. Keeping credential-floored
content with the request lets a single store recover the card and apply its access and retention rules.

### OpenCode forms

OpenCode's native question tool keeps its existing path for clarification and choices. Its
`codingRuntimeQuestionPort.ts` contract still prohibits retaining question text. Native forms
keep their current presentation and response handling. The managed `ask_human` tool uses its own
request and continuation for inaccessible information.

Routing native forms through Ask Human would make choices and clarification part of an information
request. A native form projection in the durable store would also change the question port's text
custody. The separate paths preserve both the native interaction and the information purpose.

## Consequences

- Chat, Workbench, Project Pod and the standalone server compose one owner and run one scenario
  table, so a rule changes in one place.
- A composition supplies a durable store; the in-memory store serves tests and the scenario table
  only.
- Surfaces still need their own presentation and persistence (#4955 onward); this package adds no
  UI, server route or database.

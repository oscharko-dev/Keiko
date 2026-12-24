# ADR-0188: Ask Human request channel

- Status: Accepted
- Date: 2026-12-22
- Issues: #4839 (feature), #4953 (epic), #4954 (this package)

## Context

A model that lacks knowledge, internet access, a permission or a clear task currently guesses or
stops. #4839 specifies an `ask_human` tool: the model asks the person, says why, and receives an
answer, a decline or material such as a pasted page. The person answers whenever they come back;
waiting must never end the work.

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

A call ends in exactly one of these results: `pending`, `answered`, `declined`, `dismissed`,
`budget_exhausted`, `duplicate`, `run_ended` or `refused`. `refused` is its own status, not a tool
error. It lists one issue per field (field and problem, never the value), so one retry can fix
every field. A refused call never counts against the limit and never reaches the person.

Validation is structural: required fields, types, the closed kind, no unknown fields, lengths,
well-formed Unicode (`malformed-text` for a lone surrogate) and no control characters other than
tab and line breaks (C0, DEL, C1, and the bidi embedding, override and isolate controls are
`control-character`). A maximum counts the value as sent, in code points, as JSON Schema
`maxLength` does; emptiness is judged after trimming. The schema states the same minimum lengths,
so a call that matches it is never refused as empty. Every rule reads a plain-data snapshot of the
call taken once without calling a getter or trap: an accessor, any proxy or a non-plain object is
refused as `wrong-type`, and a parsed `__proto__` key is an unknown field.

Every outcome of a `needs_permission` request carries `permission: "not_granted"` and the
instruction that a permission still goes through the normal approval path: an answer, a decline, a
dismissal, stopping asking, the limit and the run's end. An outcome that tells the model to go on
with assumptions says both. A `duplicate`, `pending` or `refused` result is no outcome of the
request and carries no notice. A `needs_permission` call may not offer options
(`not-for-kind`), and its answer type has no picked option, so nothing in the result reads as
"yes, go ahead".

### D3 — Pending, resume exactly once, and waiting that never ends work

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

- An answer grants no authority. Every answered result carries `authority: "none"`, and a free-text
  "yes" to `needs_permission` never becomes consent.
- Answer text, material and material titles pass the credential floor (`redactContent`, default
  policy `preserve`) before the model sees them. The model-written question, why, reference and
  options pass the same floor before they are stored and shown, so option labels in an answer are
  floored too; the repeat digest is taken from the call as the model sent it. Material carries the
  provenance `human-supplied`, a digest, its size and whether the floor changed its text or title.
- The person never types credentials into a request. The description says so, and the floor removes
  credential shapes that arrive anyway.
- The question, the why, the reference, option labels and `context.asker` labels are untrusted plain
  text. A surface shows them as text, never as markup or links, and never logs them. Asker labels
  (for example the MCP `clientInfo` name and version, or the model's display name) are dropped when
  they are too long, blank, not well-formed or carry control characters, and pass the credential
  floor before they are stored.
- Request ids are unguessable (`randomUUID`); knowing an id is no authority beyond answering on its
  own surface.
- No call depends on the process that made an earlier call. Channel `present` and `withdraw` must
  therefore be idempotent and must not depend on the process that asked.

### D5 — One open request, repeats, limit and stop

Rules apply in this fixed order:

1. An ended run answers `run_ended`.
2. A run where the person chose "stop asking" answers `declined` with reason `stopped_asking`.
3. A repeated question returns the earlier settled result with `repeat: true` and claims it as
   `resume` does (D3). The repeat digest covers the kind, the question, the reference and the
   options, never the why. It normalizes text by NFC and by collapsing whitespace only, and keeps
   upper and lower case, so the same question about another reference or with other options is
   asked again.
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
a lower value. The other limits (lengths, option count, title length) are fixed by the contract.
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

A failed write that only marks a shown request as shown is logged as `store-write`, and the call
goes on: the person already sees the card. The request is read again first, and a card for a request
settled meanwhile is taken away. A withdraw that failed is tried again when somebody uses the stale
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
stays private and is not part of the root bundle until a product composition uses it.

### D8 — Owner-private state helpers (option A)

The standalone server keeps its store in a private state directory. The shared helpers for that
directory belong in `keiko-security`, not in the Ask Human packages. `keiko-security` already
exports `readOwnerPrivateFile` (`./owner-private-file`) and `acquireSqliteFileGuard`. What remains
is the private-directory check and the configuration loading. A maintainer moves them into
`keiko-security` in a separate change before #4955 starts. #4954 and #4955 do not own that move.

## Consequences

- Chat, Workbench, Project Pod and the standalone server compose one owner and run one scenario
  table, so a rule changes in one place.
- A composition supplies a durable store; the in-memory store serves tests and the scenario table
  only.
- Surfaces still need their own presentation and persistence (#4955 onward); this package adds no
  UI, server route or database.

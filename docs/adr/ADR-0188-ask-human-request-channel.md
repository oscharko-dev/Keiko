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

- `AskHumanStore`: runs and requests with compare-and-set revisions; revision 0 means absent. A
  commit writes the run and its requests together or not at all.
- `HumanChannel`: `present` shows a request to the person, `withdraw` takes a card away.
- `AskHumanLogSink`: receives bound Activity Log events.
- `MaterialSink` (optional): saves material the person chose to keep in a Project Pod.
- clock and id source, injected for tests; ids default to `randomUUID`.

`createAskHumanOwner` exposes `ask`, `respond`, `resume`, `stopAsking`, `endRun` and `recover`. The
owner keeps no state between calls: everything is in the store, so any process holding the store
can serve any call.

`./scenarios` exports a table of behaviour scenarios and a runner. Every composition runs the same
table against its own store and channel; the package runs it against the in-memory store
(`./testing`).

### D2 — Wire contract and closed results

`@oscharko-dev/keiko-contracts/runtime/ask-human` holds the tool name, the description, the JSON
input schema, the limits, the closed vocabularies and every result type. The tool definition stays
under 8 KiB serialized.

A call ends in exactly one of these results: `pending`, `answered`, `declined`, `dismissed`,
`budget_exhausted`, `duplicate`, `run_ended` or `refused`. `refused` is its own status, not a tool
error. It lists every input issue at once (field and problem, never the value), so one retry can
fix the call. A refused call never counts against the limit and never reaches the person.

`needs_permission` answers carry `permission: "not_granted"` and an instruction to request
permission through the normal approval path.

### D3 — Pending, resume exactly once, and waiting that never ends work

`ask` stores the request before it shows it and returns `pending` with the request id. The run
continues or pauses as its surface decides; the request has no timeout.

`resume(requestId)` returns `pending` until the person settles the request. After that, exactly one
caller gets `resumed: true` through a compare-and-set claim; every later call gets the same result
with `resumed: false`, so retrying clients see one answer.

`resume` keys on the request id. The caller's run id does not have to match, so a standalone client
can collect an answer from a later MCP session after a restart. The surface must match: a request
of one surface is unknown to every other surface.

`respond` also keys on the request id and its surface. It assumes nothing about the process that
called `ask`. The person may answer from another process, such as a command-line answer next to a
running server. The first settlement wins; every later one gets `already_settled`.

### D4 — Trust rules

- An answer grants no authority. Every answered result carries `authority: "none"`, and a free-text
  "yes" to `needs_permission` never becomes consent.
- Answer text, option labels, material and material titles pass the credential floor
  (`redactContent`, default policy `preserve`) before the model sees them. Material carries the
  provenance `human-supplied`, a digest, its size and whether the floor changed it.
- The person never types credentials into a request. The description says so, and the floor removes
  credential shapes that arrive anyway.
- The question, the why, the reference, option labels and `context.asker` labels are untrusted plain
  text. A surface shows them as text, never as markup or links, and never logs them. Asker labels
  (for example the MCP `clientInfo` name and version, or the model's display name) are dropped when
  they are too long, blank or carry control characters.
- Request ids are unguessable (`randomUUID`); knowing an id is no authority beyond answering on its
  own surface.
- No call depends on the process that made an earlier call. Channel `present` and `withdraw` must
  therefore be idempotent and must not depend on the process that asked.

### D5 — One open request, repeats, limit and stop

Rules apply in this fixed order:

1. An ended run answers `run_ended`.
2. A run where the person chose "stop asking" answers `declined` with reason `stopped_asking`.
3. A repeated question returns the earlier settled result with `repeat: true`. The repeat digest
   covers the kind, the question, the reference and the options. It normalizes text by NFC and by
   collapsing whitespace only, and keeps upper and lower case, so the same question about another
   reference or with other options is asked again.
4. While a request is open, a further call answers `duplicate` with the open request id. If that
   request was never shown, it is shown again.
5. A run that has reached its limit answers `budget_exhausted` (default 20 requests per run,
   configurable with a positive integer).

Material is bounded: at most 8 pieces, 2 MiB each and 8 MiB per answer. Material outside these
bounds is rejected as a whole with `material_rejected`, and the request stays open.

### D6 — Activity Log and failure kinds

`ask-human.request` records each phase: requested, answered, declined, dismissed, duplicate,
budget-exhausted, run-ended, resumed, saved-to-pod and refused. `ask-human.request.failed` records
six closed failure kinds:

| Failure kind        | Error kind          | What happens                                                    |
| ------------------- | ------------------- | --------------------------------------------------------------- |
| `store-write`       | `write-failed`      | The call throws `AskHumanUnavailableError`; nothing is shown.   |
| `resume`            | `unavailable`       | The call throws `AskHumanUnavailableError`.                     |
| `material-rejected` | `validation-failed` | The response is refused; the request stays open.                |
| `channel-present`   | `unavailable`       | The request stays pending and is shown on the next ask/recover. |
| `channel-withdraw`  | `unavailable`       | The run still ends or stops.                                    |
| `material-sink`     | `write-failed`      | The answer stands; the saved-to-pod line says not saved.        |

Lines carry ids, digests, closed kinds, counts and durations, never the question, the why, the
answer, the reference, titles, file names, paths or URLs. All lines of one request share the
correlation id of the call that asked. A failing log sink never fails the request; the loss is
counted as `port-sink-failed`. The failure class `ask-human-request` binds both operations, and a
fault-injection test proves each failure kind with a persisted line.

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

# Observability: the server activity log

Keiko configures one operator-readable activity log for every local install. `KEIKO_LOG_LEVEL`
controls its threshold. `silent` suppresses ordinary events but never the log's own lifecycle,
loss and readiness evidence, and a silent interval is reported as degraded readiness rather than
passing for an active writer. This page documents the
log itself, how its lines join together across a request's lifecycle, and how to read it with
`keiko support export` / `keiko support analyze`. It is the consumer-facing counterpart to
[ADR-0173](../adr/ADR-0173-server-activity-log-v2-machine-reconstruction-contract.md), which records
the design decisions behind everything described here. The writer, segmented store, and support
reader engine live in `@oscharko-dev/keiko-activity-log`; server routes and diagnostics plus CLI
argument parsing, rendering, and publication remain their composition owners
([ADR-0179](../adr/ADR-0179-activity-log-package-boundary.md)).

What individual operations record, surface by surface, is in
[operation-notes.md](operation-notes.md).

## Create a report in the browser

Choose **Create error report** beside a failed editor load, window crash, file-tree load, or
degraded local-history save. An uncaught browser failure offers the same action in the workspace
alert area and remains visible until dismissed. The footer keeps the centered product version.
Each action selects that failure's correlation. Keiko downloads one `keiko-support-v1-*.json.gz`
attachment whose decompressed bytes are the canonical report.
Attach it to your usual support channel; Keiko does not upload it or require a CLI command.

The local paired app session authorizes reports containing stored server evidence. A limited
client-only report requires no paired session and grants no access to that stored evidence.
The browser cannot select a state directory. One worker performs bounded, read-only evidence scans with a 30-second deadline and a
256 MiB heap ceiling. The existing Activity Log owner thread alone creates the incident and retention
pin. Disconnecting cancels the worker. Incident resolution, query selection and canonical JSON
validation are shared with CLI export; incomplete evidence stays explicitly incomplete.

A downloaded report contains body-free evidence, build/registry identities, causal timelines and
sufficiency reasons. It does not include file contents or raw workspace paths. The report requires
the local server to respond; a stopped server cannot create an export through this endpoint.

For report delivery, `support.report.ui.delivered.reportBytes` is the canonical JSON size;
`transportBytes` is the compressed attachment size. `parentCorrelationId` joins the creating
request and `reportDigest` identifies the artifact. Response completion and
`client.support-report.download-started` show transport completion and manual initiation,
respectively; neither acknowledges an operating-system save. Download refusals use
`support.report.ui.download-refused` with `no-session`, `other-session` or `expired-or-unknown`
and the actual HTTP status. Unknown references and other sessions return 404; an existing protected
reference without a valid session returns 403.

Browser preparation records artifact quality in `client.support-report.prepared.reportCompleteness`
and `reportLoss`. The event's own `completeness: complete` and `loss: none` mean that this state
was recorded successfully, not that the report contains complete server evidence. Closed
`evidenceScope` and `availabilityReason` describe that distinction without report contents.

`client.files-scope.decision` joins source ownership and grounding-queue decisions to their actual
actions. Current queue/retry records identify `mutationSurface` as `files`, `local-knowledge` or
`git-change`. The shared closed decision vocabulary covers restoration, release, ambiguity,
acknowledgement, conflict retries, suppression, timeout and supersession. A `timeout-rejected`
record belongs to the refused attempt and names the blocker in `parentCorrelationId`;
`timeout-recovered.rejectionCount` summarizes the exact number refused, including zero, under the
original action. Source/candidate counts and binding fingerprints contain no paths or source bodies.

`gateway.setup.metadata.resolved` distinguishes available, unavailable, cancelled and failed
discovery. `selectedModelCount` is the known number of explicit chat/embedding selections.
Successful discovery additionally reports `metadataEnrichedModelCount`, `roleMismatchModelCount`
and `notDiscoveredModelCount`. Compatible selections with no metadata are outside those three
subsets; the counts are not guaranteed to sum to the selection count. Unknown result counts are
omitted after failure or cancellation, and discovery without explicit selections omits selection
counts entirely. These counts do not establish a model's context window or expose model names. The
closed `discoverySource` and per-route outcomes distinguish management metadata, model-list
fallback and injected discovery. Unattempted routes stay `not-attempted`; a successful fallback
retains earlier timeout, HTTP, transport or unusable-answer outcomes. The existing 30-second
setup discovery budget reserves five seconds for each remaining fallback, rather than dividing
it equally before the first management request. Answered but unusable discovery is classified as
`validation-failed`; upstream HTTP status is `extra.httpStatus`, separate from the local envelope.
Failure evidence retains the original reduced Keiko frames and cause classes without messages,
credentials or endpoint addresses.

## File location, segments, and retention

Normal runtime activity lives in `<stateDir>/logs/`. `<stateDir>` is `./.keiko` by default, or
wherever `--state-dir` / `KEIKO_STATE_DIR` points. Commands that must audit or remove that selected
tree write their own lifecycle evidence to a fixed per-user CLI control-state log directory:

| Platform | CLI control-state log directory                     |
| -------- | --------------------------------------------------- |
| Linux    | `~/.local/state/keiko/control/logs/`                |
| macOS    | `~/Library/Application Support/Keiko/control/logs/` |
| Windows  | `%USERPROFILE%\AppData\Local\Keiko\control\logs\`   |

The control path accepts no environment override and may not be at or below the selected audit or
uninstall target. `keiko audit local-state` therefore cannot mutate the forensic tree it reads, and
`keiko uninstall --state` cannot delete or asynchronously recreate the store that holds its own
result. If the primary control root overlaps the target or cannot be validated or opened, the
command emits a body-free terminal refusal before any sink opens. It does not create an independent
fallback log root inside an unproved trust boundary. Any Activity Log file from a control-state log
directory is read by the local query engine. Received reports use the strict canonical validator.

One correlation id joins install-layout normalization to audit or uninstall start, subordinate
forced-stop activity, and completion/failure. Audit and uninstall events carry SHA-256 identities
for their selected targets instead of paths. Uninstall also logs dry runs and scripts-only work, and
its completion records the state disposition plus body-free affected and retained counts.

Each log is JSON Lines: one `JSON.stringify`-serialized object per line, written synchronously so
that the last line on disk before a hang or a crash is the last line the process actually reached.

When a state directory is configured, failure to create or open its log directory aborts startup
with a closed safe-artifact error. Keiko never silently substitutes a null sink for a configured
activity log; an in-memory/null sink exists only where a caller explicitly selected one, such as a
unit test that installs the test writer (see [Writer wiring](#writer-wiring-loss-accounting-and-readiness)).

### Segments

The directory holds one logical log, stored as immutable segments:

| File                                                     | Meaning                                                       |
| -------------------------------------------------------- | ------------------------------------------------------------- |
| `activity-<start>-<pid>-<instance>-<index>.active.jsonl` | The segment one running process writes. Only it appends here. |
| `activity-<start>-<pid>-<instance>-<index>.jsonl`        | A sealed segment: read-only, never changed again.             |
| `server.log`, `server-YYYY-MM-DD.log`                    | Legacy files from earlier releases. Read-only; they age out.  |
| `pin-<id>.json`                                          | A retention pin that protects segments from deletion.         |

`<start>` is the segment's UTC start time. `<pid>` and `<instance>` identify the writing process, as
its lines do, and `<index>` counts that process's segments. The logical order is the legacy archives
by day, then `server.log`, then the segments by start time. `keiko support export` reads them in that
order for you.

A process seals its active segment in four cases:

- the next line would exceed the segment size;
- the segment reaches its maximum age;
- the process shuts down;
- a pin is requested.

The seal writes a final `activity-log.segment.sealed` line with the seq range (ending with its own seq), the line count and bytes of the lines before it, the duration and the dropped-event count. It then drops `.active` from the name and makes the file
read-only.

If a process crashes, its active segment stays behind. The next Keiko process seals it as it is, at
startup or before opening its next segment. A partial last line is kept and reported by
`activity-log.segment.recovered` with `tailState: "truncated"` and `truncatedBytes`. Complete lines
are never rewritten.

### Retention and limits

Retention runs at startup and before every new segment. It counts every file in the directory,
including legacy files and other processes' active segments. It deletes the oldest unprotected
sealed and legacy files first: those older than the retention age, then as many more as the byte
budget requires. Each pass is recorded as `activity-log.retention.pruned`. Total disk use stays
within the byte budget plus the pin quota — the ONE governing budget below, shared by every
cooperating process, never each process's own unreconciled view (#3554).

| Variable                    | Default | Meaning                                                                          |
| --------------------------- | ------- | -------------------------------------------------------------------------------- |
| `KEIKO_LOG_SEGMENT_BYTES`   | 8 MiB   | Seal a segment before it exceeds this size. At least 32 KiB, at most 1/4 budget. |
| `KEIKO_LOG_SEGMENT_SECONDS` | 3600    | Seal a segment after this many seconds, from 1 to 604800.                        |
| `KEIKO_LOG_RETENTION_BYTES` | 256 MiB | Byte budget for every unpinned file. At least 64 KiB.                            |
| `KEIKO_LOG_RETENTION_DAYS`  | 14      | Delete sealed and legacy files older than this, from 1 to 3650 days.             |
| `KEIKO_LOG_PIN_QUOTA_BYTES` | 64 MiB  | Extra space reserved for pinned segments.                                        |

Each value must be a positive whole number within its range. Anything else falls back to the
default, so a typo never removes the bound.

Several cooperating processes can share one directory — a long-running server plus a one-off CLI
invocation, or two server instances across a restart — and each reads the five variables above from
its own environment. One closed-grammar record, `store-policy.json` (never log content), holds the
retention/pin-quota values every cooperating process actually enforces: the first process to find no
valid record publishes its own; every later process applies the STORED values regardless of its own
env, and records one `activity-log.policy.conflict` line when they differ. A process may replace a
stale or corrupt record only while it is the directory's sole live writer, which is what lets a
changed `KEIKO_LOG_RETENTION_BYTES` take effect on the next clean restart. Every retention pass reads
the record again before it deletes anything, so a process that was running idle when the record was
replaced applies the new values from its next pass on.

A pin protects a time window, or named segments, from retention until it expires, within the pin
quota. `activity-log.pin.created` and `activity-log.pin.expired` record its lifecycle; a pin released before its expiry is recorded with `expiryReason: "released"`. A pin that
the quota cannot hold is still recorded, with `quotaStatus: "exceeded"`. One
`activity-log.pin.quota-exhausted` line then states how much evidence stays unprotected.

When storage runs short, `activity-log.pressure` records the transition. The states are
`low-disk-space`, `disk-full`, `backpressure`, `budget-exceeded` and `retention-blocked`, plus
`cleared` when the condition ends. The line carries the dropped-event count and the used, budget,
pin-quota and free bytes, so a gap in the log is never silent.

### Filesystem boundary

The filesystem boundary is the operating-system user. The selected state and log directories must
be owner-matched, non-redirected, and owner-only (`0700` on POSIX; the selected owner's inherited
ACL on Windows). Keiko rechecks their device/inode identity around every link, rename, and unlink,
and never lists, recovers, or prunes through a redirected directory.

Before a seal or a deletion, an opened handle must prove that the target is a regular,
owner-matched, private, single-link file that still names the checked pathname. Every link, rename,
and unlink also carries its source file's device/inode, taken from a descriptor held open until the
mutation returns. The mutation helper acts on the name only while it still has that identity, so a
process can never delete or publish a file that replaced the verified one. Holding the descriptor
matters because Linux reuses a freed inode number immediately.

Sealing publishes the sealed name with a hard link, which never replaces an existing name, and then
removes the active name. Only errors that state the filesystem does not support hard links permit
the guarded rename fallback. That fallback first claims the destination with an exclusive no-follow
create. A failed, unsafe, or ambiguous mutation leaves the file in place, is recorded as body-free
evidence, and never escapes into the caller.

There is a documented residual same-user race. Node has no portable descriptor-relative
link/rename/unlink API, and filesystems that lack hard links offer no no-replace rename, so the
fallback relies on its exclusive name claim. A process already running as the same OS user can act
between pathname checks. The implementation narrows that window with owner-private directories,
held directory and file handles, pre/post identity checks, and the non-replacing hard link. This
residual risk does not justify removing or postponing bounded retention.

### Upgrading from daily files

Earlier releases wrote one shared `server.log` and daily `server-YYYY-MM-DD.log` archives. After
the upgrade those files stay where they are, as read-only legacy segments. They are exported and
analyzed like segments, count toward the byte budget, and are deleted by the same retention once
they age out. `server-log.rotation` and `server-log.capacity-warning` are no longer written; old
lines that carry them stay readable.

## Log level

`KEIKO_LOG_LEVEL` gates volume, not content: an event below the configured threshold returns
before any string or JSON work happens at all, so a quiet level is also the cheap one. Accepted
values are `debug`, `info` (the default when unset or unrecognized), `warn`, and `error`, plus the
threshold-only `silent` to turn ordinary events off. A handful of common aliases are also
accepted (`trace`/`verbose` → `debug`, `warning` → `warn`, `fatal`/`critical` → `error`,
`off`/`none` → `silent`); a typo falls back to `info` rather than crashing the process or silently
disabling the log the operator is trying to read.

The log's own evidence is written at every level, `silent` included: `process.started`,
`process.exiting`, `process.fatal`, `activity-log.readiness`, `activity-log.loss`, and every
operation registered with `lifecycle: "loss"`. A quieted log therefore still says that it was
quieted (readiness reason `level-silent`) and whether it lost anything.

## Writer wiring, loss accounting, and readiness

**Every process writes, or says that it cannot.** A process resolves its log directory the way the
CLI does: a non-empty `KEIKO_STATE_DIR`, resolved against the working directory when relative,
otherwise `<cwd>/.keiko`. Commands that never set the variable (`keiko run`, `keiko memory`,
`keiko evaluate`, `keiko update`) therefore write the same log that `keiko start` in that directory
would. When the directory cannot be opened, the logger counts every event it receives as lost
(`logger-unavailable`) and tries again on the next event. A writer that discards events exists only
in tests, where the vitest setup files install it explicitly.

**Domain packages write through the process sink.** Each domain package owns an injected log port
(`SecurityLogSink`, `KnowledgeLogSink`, `MemoryVaultLogSink`, `ConsolidationLogSink`,
`ModelGatewayLogSink`), and the server and CLI composition roots pass every port the process sink.
A port catches its own sink failures and counts every one of them. A new package follows the same
pattern; ADR-0173 D6 states it as five rules.

**The UI process has no second log.** `keiko start` ignores the UI process's stdout and stderr,
because every diagnostic already reaches this log. Earlier versions copied that raw output into
`<stateDir>/ui.log`. An existing `ui.log` is left in place, never read into a support report, and
removed with the rest of the runtime state by `keiko uninstall --state`. When the UI does not become
healthy, `keiko start` names a closed outcome (`process-exited` or `health-timeout`), and a crash is
recorded as `process.fatal`.

**Loss is counted under a closed reason.** Every place that loses an event counts it in one bounded,
process-wide ledger:

| Reason                                                                                                                           | Counted when                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `logger-write-failed`                                                                                                            | The logger caught a failure while building or writing an event.                           |
| `logger-unavailable`                                                                                                             | No writable log directory existed for the process.                                        |
| `schema-rejected`                                                                                                                | The sink's registry validation refused an event.                                          |
| `persistence-failed`                                                                                                             | The file sink dropped an event after a failed append.                                     |
| `diagnostic-sink-failed`                                                                                                         | A server diagnostic record could not be delivered.                                        |
| `port-sink-failed`                                                                                                               | A domain package's log port threw. Every failure counts, not only the first.              |
| `port-unwired`                                                                                                                   | A domain package's log port had no sink wired, so the event went nowhere.                 |
| `client-rejected`, `client-rate-suppressed`                                                                                      | The BFF refused a malformed or oversized browser report, or its rate limiter dropped one. |
| `client-buffer-evicted`, `client-post-throttled`, `client-post-failed`, `client-rejection-suppressed`, `client-error-suppressed` | The browser reported loss on its own side of the transport.                               |
| `collector-dropped`                                                                                                              | The CLI's deferred security-event collector dropped events.                               |
| `summary-write-failed`                                                                                                           | The loss summary itself could not be written.                                             |

The counters are persisted as an `activity-log.loss` summary, one count field per reason that lost
anything. A heartbeat writes a summary only when the counters changed; the exit summary is always
written, so a clean shutdown also proves that nothing was lost. A summary that cannot be written only increments
`summary-write-failed`, so the accounting never recurses into a failing sink. The browser sends its
counts with its next report, and once more when the page is hidden.

**Readiness says whether this log can be trusted right now.** Each process evaluates a closed state:

- `ready`: every check passed.
- `degraded`: evidence is being recorded, with a named gap.
- `unavailable`: the registry identity is incoherent, or the log cannot be written at all.

The reasons are closed too: `catalog-mismatch`, `sink-unwritable`, `storage-pressure`,
`budget-exceeded`, `port-unwired`, `level-silent` and `storage-check-failed` (the storage could not
be inspected at all, for example an unlistable `logs/` directory; readiness reports it as degraded
and never passes the underlying error, which can name a path, to any surface). The startup check
runs before the server listens and persists an `activity-log.readiness` line through the real
append path. The heartbeat re-evaluates it and logs every transition.

Readiness covers the segment store through its health report: writability, the byte budget and
storage pressure, including blocked retention. Segment manifests are not a readiness input. They
are derived metadata that a query rebuilds whenever one is missing or stale, and they are never on
the path that writes or reads evidence, so their state cannot make evidence unwritable or
unreadable. `keiko support manifest verify` reports it.

| Where to read it                   | What it shows                                                                                                                                |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `keiko status`                     | `Diagnostic evidence: <state> (<reasons>); lost events: N.`                                                                                  |
| `keiko ui` (foreground)            | A line naming the state and reasons when readiness is not `ready`.                                                                           |
| `keiko support export`             | The exported directory's readiness, after the report is written.                                                                             |
| `GET /api/health`                  | The `diagnostics` block: state, reasons, writer kind, lost events.                                                                           |
| The desktop workspace              | A plain-language notice and report action when readiness is `degraded` or `unavailable`; technical reasons stay in health, logs and reports. |
| The log (`activity-log.readiness`) | The startup state and every later transition.                                                                                                |

## The op catalog

[`op-catalog.generated.json`](op-catalog.generated.json) is the single generated registry. Its
`typedRegistry.operations` array is the authoritative production contract: each operation is a
literal `defineActivityLogOperation` declaration bound to an `activityLogEvent` emitter through
TypeScript symbol resolution. Non-literal registrations, duplicate operations, unregistered
emissions, and registrations with no emitter are closed violations with an exact source site and
corrective action.

The root `entries`/`operations` arrays remain only as a non-authoritative migration input for code
that still uses the predecessor's bracket scanner. Their `<dynamic>` and `unknown` values are
reported in `legacyDiscovery`; they can neither register nor authorize a production operation.
Producers move into the authoritative array operation by operation, without adding a second
catalog or treating heuristic inference as contract truth.

A file can begin with `// @activity-log-sites symbols` to identify legacy entries by enclosing
top-level function, operation and occurrence within that function. This keeps the indexing
orchestrator's entries stable across unrelated edits. Registrations, typed emissions, diagnostics,
dynamic operations, invalid names and entries outside named functions keep their exact lines.
The failure-surface inventory already tracks proof files independently of source line numbers.

Each authoritative entry defines the exact flattened fields a producer may emit, including their
primitive types, maximum lengths/counts, closed values and safe data classes. It also records the
causal and lifecycle role, analyzer projection, supported failure classes, executable proof ids,
and release impact. The runtime event constructor derives its TypeScript shape from that entry and
the physical sink validates the same contract again immediately before serialization. A caller
therefore cannot add arbitrary metadata, widen a field after construction, or use an unregistered
operation as an escape hatch.

The generated contracts runtime exports those complete safe operation schemas and the derived
failure-class coverage alongside the identity digests. Every schema receives mandatory
`completeness` and `loss` fields centrally; emitters get the safe defaults `complete` and `none` and
override them only when they observed partial evidence or a known loss.

`typedRegistry.obligationCategories` is the stable machine vocabulary for future implementation
gates. `typedRegistry.failureClassCoverage` groups the same operation declarations into a generated
matrix of owning product surfaces, lifecycle transitions, causal edges, safe context fields,
frame/cause availability, loss signals, analyzer projections, and executable proof or replay
references. The release expectation is `100%-complete`; a class missing required completeness,
loss, or proof evidence is an authoritative registry violation.

`typedRegistry.exemptions` is governed by its adjacent `exemptionSchema`. The list is intentionally
empty by default. A reviewed entry may cover only one exact registered operation/failure-class
pair at an unavoidable platform or durability boundary, and must include an owner, technical
reason, linked issue, and expiry. Unknown or broad scope, stale/expired records, and extra keys that
attempt to authorize fields, prohibited data, silent loss, or incomplete evidence fail closed.

A registration never declares `frames` or `causeChain` required
(`ACTIVITY_LOG_OMITTED_WHEN_EMPTY_FIELD_NAMES`): redaction omits an empty array, so a required one
would reject every failure line without Keiko frames or a cause. The generator reports it as
`registration-omitted-field-required`.

## Proofs, the failure-surface inventory, and sufficiency

Three generated or derived views turn the registry into executable evidence. None of them is a
second catalog: each is computed from the typed registry and the sources.

**Executable proofs.** Every proof id is `<op>.<suffix>`. It resolves only when a test in the
operation's owning package calls one of these helpers with the id as a string literal:

- `expectActivityLogProof("<proof id>", line)` checks a line the production file sink persisted, or
  an event passed through `formatActivityLogProofLine(event)`. That function is the real
  `formatRegisteredServerLogLine`, so it revalidates the registration, the fields, and this build's
  v2 identity.
- `expectActivityLogStderrProof("<proof id>", line)` checks the emergency stderr notice the sink
  writes when it cannot persist.

Both helpers live in `tests/support/activity-log-proof.ts`. A captured event object alone cannot
satisfy them. The generator finds the calls with the TypeScript parser, so a commented-out call or a
call spelled inside a string does not count. The following are violations:

- a proof call in another package;
- a non-literal or unregistered proof id;
- a registered proof id that no test resolves.

**The failure-surface inventory.**
[`failure-surface-inventory.generated.json`](failure-surface-inventory.generated.json) is written by
`generate:op-catalog` and pinned byte for byte by `check:op-catalog`. It carries only what the
catalog does not, and it joins the catalog by operation name.

- A closed rule table in `scripts/lib/activity-log-failure-surfaces.mjs` maps each owner package and
  emitter-module prefix to one of nine surfaces: `ui`, `bff`, `client-diagnostics`,
  `model-gateway`, `tools-workflows`, `memory-knowledge`, `editor-delivery`, `lifecycle-crash` and
  `runtime-packages`. An unmapped operation, an ambiguous rule, or an unused rule is a violation.
  So is a surface with no operation.
- Each surface lists its owners, the log ports they emit through, its operations, and its
  scenarios.
- Each failure class maps to `<surface>.<mode>`. The mode is one of `rejection`,
  `dependency-failure`, `crash` and `loss`. It comes from a registered loss lifecycle or from closed
  operation-name tokens.
- `proofs` and `scenarios` name the test files that resolve them. An empty list means unresolved.
- The autonomy mode is recorded as closed context: it is not a matrix multiplier. The inventory
  lists the operations that carry it.

The same op-to-surface map is generated into the contracts runtime as
`ACTIVITY_LOG_OPERATION_SURFACES` and `ACTIVITY_LOG_FAILURE_SURFACES`.

**Per-failure-class sufficiency.** `keiko support analyze` projects every failure class an artifact
observed to `complete`, `degraded` or `insufficient`. The reasons come from the closed
`DIAGNOSTIC_SUFFICIENCY_REASONS` in the contracts. The projection is derived generically from the
registry's lifecycle and causal declarations, in `support-analyze-sufficiency.ts`:

- **Insufficient** means required evidence is missing: corrupt lines, a parent-correlated operation
  without its parent, an end or failure without its class's causal start on the same correlation,
  or no registered evidence at all.
- **Degraded** means localization remains possible, but there is a closed warning or a bounded loss:
  - truncated, unsupported or incomplete lines;
  - a duplicate, decreasing or reset sequence (a gap alone is not degraded, because it can be a
    write to another state directory);
  - a failure line without a known correlation;
  - an emitter that declared its own line partial;
  - Activity Log evidence loss.
- **Evidence loss** is attributed as precisely as its loss line allows:
  - a line that names the dropped operation affects that operation's classes;
  - a port sink failure affects the owning package's classes in the same process;
  - any other loss affects every class in the same process.

  The `activity-log.loss` summary propagates only its Activity Log counters. The browser-side
  `client*` counts do not propagate, because the client-diagnostic loss lines evidence them.

- A product loss that its own registered loss line fully evidences keeps the report complete. A
  rate-limited client report and a bounded discovery are examples.

The projection appears in several places:

- the `--json` output, as `sufficiency` on the whole artifact and on a single timeline;
- every `--seed`, narrowed to the timeline's classes;
- the `support.analyze.classified` line, as `sufficiency`, `sufficiencyReasons` and the class
  counts.

**The scenario matrix.** `tests/activity-log-scenarios/*.test.ts` drive production entry points of
every surface into each applicable failure mode. The real file writer runs under a temporary
`KEIKO_STATE_DIR`. Each scenario then calls
`expectActivityLogScenario("<surface>.<mode>", { stateDir, startedAtMs, expectedOps })` from
`tests/support/activity-log-scenario.ts`. That call reconstructs the persisted log with the analyzer
and asserts five things:

- only supported evidence;
- the expected operations in causal order;
- a failure class that the inventory maps to the scenario;
- a `complete` projection;
- (#3533 acceptance) the local incident candidate the scenario's failure creates through the same
  production trigger (`recordRegisteredFailureIncident`, or `recordUserReportedIncident` for a
  scenario whose only evidence is an uncorrelated state signal, never itself a registered failure
  op) pins a window whose #3531 query-engine selection (`keiko support query --incident`) contains
  every line of that failure's own registered causal closure, proven against the same engine's
  direct `--correlation-id` selection for that one correlation.

Every failure class maps to the scenario of its surface and mode. There is no separate journey per
class.

**One command runs the whole gate.** `npm run check:activity-log` builds the packages and then
runs `check:op-catalog`, the scenario matrix, `check:error-observability`, `arch:check`,
`arch:check:negative` and `check:release-impact`. The catalog, proof and scenario checks cover the
full registered inventory on every run, and `check:error-observability` checks every `catch` in the
whole tree, never only a diff. Failure paths older than that check are listed in
`legacy-failure-path-register.json`, which may only shrink: a failure path outside it fails the
gate wherever it is, and an entry whose path is gone fails it too until
`node scripts/check-error-observability.mjs --prune-register` removes it. Required CI runs the gate
on every pull request.

## Redaction scope, stated honestly

Every field this log can carry passes through `redactLogFields` before it reaches disk. That
guarantee has an honest, stated limit, reused verbatim from the redaction test suite's own header
(`packages/keiko-activity-log/src/log-redaction.test.ts`) rather than restated in looser
words here:

> Scope, stated honestly: the guarantee is over CONTENT SHAPES (prose, markup/JSON, control
> characters, credential formats, filesystem paths, over-long strings), not over arbitrary short
> opaque tokens. A caller who base64-encodes a body into a 20-character identifier defeats any
> redactor, and no policy that still admits `errorCode: "INVALID_CAPSULE_PLAN"` can distinguish
> the two. Everything a real body, prompt, document or key actually looks like is covered.

Nothing in this log is ever a prompt, a response, document text, a secret, or an absolute
filesystem path that could carry an operator's username — only counts, closed-vocabulary labels,
hashes, and shapes.

## Joining lines across a request's lifecycle

Every successfully persisted v2 line carries `schemaVersion`, `registryVersion`, the schema and
catalog SHA-256 digests, `buildClass`, `releaseClass`, `platformClass`, `productVersion`,
`compatibilityState`, and `writerCapability`. The central sink stamps these fields; producers cannot
supply or override them. A current writer persists normal records only with the exact supported
schema/catalog identity and `supported`/`active` capability.

When validation or persistence fails, the file sink cannot promise to persist a notice about its own
failure. It instead attempts the existing independent body-free fallback chain: stderr first, then
`process.emitWarning`. The notice carries `incomplete`/`unavailable` and an explicit loss state, but
all three channels can be unavailable during the same failure. A later sequence gap can prove that a
write was attempted; after a hard kill or total channel failure, the exact count may be unrecoverable.
This is the loss ceiling, not a complete persisted-notice guarantee.

The line also carries `pid`, `instanceId` (8 hex characters, minted once per process start), and a
process-wide, monotonically allocated `seq`. Together, `(pid, instanceId, seq)` give
a **total order over persisted lines within one process lifetime**. The sequence may contain gaps
when an opening or write attempt fails, and the fallback channels attempt to provide the closed
classification; there is no true cross-process global order. Two different process lifetimes
each count `seq` from their own start, so a `seq` value from one process is not orderable against
the same `seq` value from another by the tuple alone. The wall-clock `ts` field is a best-effort
tiebreak hint only, never a guarantee, and should not be relied on to order lines across processes.

The local Activity Log reader validates the complete identity tuple. It distinguishes supported, legacy,
unsupported, corrupt, truncated, and incomplete evidence and reports
sequence gaps, duplicates, decreasing/reset values, and reorder deterministically for each
`(pid, instanceId)` lifetime. These states are evidence, not warnings to ignore: an unsupported or
incomplete input cannot be treated as a complete reconstruction.

For records matching the selected trusted registry, the analyzer also validates the operation, category, exact flattened
field set, required fields, and closed error kind against the generated runtime schema. A complete
but unknown operation or extra field is corrupt evidence; an absent required field is incomplete
evidence; an unknown registry/schema/catalog identity is unsupported. Received reports must first pass the
strict schema-1 validator; it selects the exact shipped historical registry and rejects raw/legacy
input before rendering. The following matrix describes the local line reader.

### Closed evidence states

These values are the complete current vocabularies; readers reject additions until the versioned
contract, analyzer, and proofs change together.

| Dimension            | Closed values                                                                                | Meaning                                                                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `completeness`       | `complete`, `partial`, `unknown`                                                             | All required evidence is present; a known subset is present; or completeness cannot be established.                                            |
| `loss`               | `none`, `event-dropped`, `event-location-unknown`, `publication-unavailable`                 | No known loss; a record was not persisted; durability/location cannot be proven; or a requested support publication could not be made durable. |
| `writerCapability`   | `active`, `degraded`, `unavailable`                                                          | The primary writer is fully usable; it has an explicit reduced capability; or the primary evidence path cannot write.                          |
| `compatibilityState` | `supported`, `legacy-supported`, `unsupported-version`, `corrupt`, `truncated`, `incomplete` | The writer's declared compatibility; the analyzer still validates the actual record and may lower trust.                                       |

### Compatibility and deprecation matrix

| Input on disk                                                                                                                    | Contract state / analyzer classification | Reader behavior                                                                                | Retirement rule                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Complete v2 identity, current registry/schema/catalog, `supported`/`active`                                                      | `supported`                              | Validate the registered operation, exact fields, vocabularies, bounds, and sequence integrity. | Supported for the current contract; a breaking identity or schema change requires a versioned compatibility change.                                                       |
| Parseable pre-v2 line with no v2 identity                                                                                        | `legacy-supported` / `legacy`            | Preserve it, order it by file position, count it, and emit one legacy warning.                 | Remove only when reviewed release-impact/support baselines and bounded retention prove no supported log can still contain such a line; remove reader/tests/docs together. |
| Unknown schema version or mismatched registry/schema/catalog identity                                                            | `unsupported-version` / `unsupported`    | Preserve the classification, but do not treat the record as trusted current evidence.          | No implicit upgrade or coercion; support requires the matching versioned contract.                                                                                        |
| Invalid JSON away from the terminal fragment, invalid types/ranges, or a current-registry record with an unknown operation/field | `corrupt`                                | Report the defect and exclude it from trusted reconstruction.                                  | Never reclassify as legacy merely because parsing partly succeeded.                                                                                                       |
| An unterminated terminal fragment or explicitly declared truncated evidence                                                      | `truncated`                              | Report truncation and keep the surviving evidence distinguishable from complete input.         | Retained as an explicit loss state; it is not silently normalized away.                                                                                                   |
| Partial v2 identity, missing required evidence, declared `incomplete`, or any non-`active` writer capability                     | `incomplete`                             | Report the missing capability/evidence and do not claim complete reconstruction.               | Becomes supported only after the producer emits a complete current contract; readers never synthesize the missing fields.                                                 |

The predecessor literal scanner is likewise migration-only. It may be removed only after every
production producer is represented by canonical typed registration/emission and authoritative
generation reports no legacy production dependency; remove the scanner, its compatibility tests,
and its documentation in the same change.

Cross-process (and cross-request) causality is instead established through two id fields:

- **`correlationId`** ties every line belonging to one logical operation together — one chat turn,
  one indexing job, one gateway call, one WebSocket session — across the UI, the BFF, the model
  gateway, and back.
- **`parentCorrelationId`** is set on a background operation (a harness run, a workflow event)
  spawned from a request whose id is already known, pointing back at the spawning request's
  `correlationId`. A top-level request has no parent. This is the mechanism for walking from "what
  the customer directly triggered" to "what that triggered in turn" — `correlationId` alone names
  only the current operation, not its ancestry.

Startup is an operation too: one server-bootstrap correlation joins persistent store migrations,
store and memory-vault opening, security/config resolution, gateway initialization, runtime
construction, and task-workspace composition. Detached startup work receives a fresh child
correlation plus the bootstrap id as `parentCorrelationId`. Process lifecycle lines remain
correlation-free and are joined by `(pid, instanceId, seq)`. In-memory/test stores are not wired to
the process sink by default, preventing fixture construction from appearing in the live product log.

Governed updates add two body-free join keys to those envelope ids: `candidateId` binds the exact
preflight offer to its confirmation and session, while `sessionId` binds lifecycle, recovery, and
remediation records after execution begins. `keiko support analyze --json` exposes the resulting
`updateAttempts[]` projection. Each attempt contains its ordered lines and every explicitly linked
request or background correlation id. The analyzer follows `parentCorrelationId` from a bound
request to child work, but never groups by target version, wall-clock proximity, or guessed install
facts. Candidate execution tokens, release-note prose, filesystem paths, and command output are not
update activity fields. Current events are written solely to the Activity Log in `logs/`; existing
`updates/update-audit.jsonl` files are retained historical data, not a second active writer or
recovery authority. Startup attempts a bounded schema-1 snapshot import after recovery/listen and
before `process.started`. Import uses the existing file sink, formatter, redaction and sequence;
records are explicitly historical, retain deterministic legacy identities, and have no invented
candidate/session/request links. A separate `update.runtime.legacy-snapshot-imported` record binds
the source digest, imported-ID-set digest and count after same-descriptor durability checks.

Import is deferred when info logging is filtered, input or destination checks fail, or durability
cannot be established. Non-filtered deferrals emit the closed reason through
`update.runtime.legacy-import-deferred` and a generic body-free stderr notice; startup continues.
Intentional level filtering remains silent. A fresh logging owner inspects and durably delimits an
unterminated current-log tail before retrying, without truncating or crediting the malformed record.
Limits are 1 MiB / 2,048 source events / 8,192 bytes per line and a scan of at
most 16 canonical log files / 32 MiB. The source is always retained: snapshot consistency does not
prove that every older writer has stopped. The current producer is retired; the compatibility
reader and source recognition expire together with updater runtime-state schema-1 migration,
when a reviewed release-impact/support-baseline change excludes every release capable of
writing that state or journal. The current [release-impact policy](../release/release-impact-runbook.md#catalog-rules)
still includes the `0.2.0` baseline, so no removal date or release is asserted. Remove the importer,
CLI startup seam, server exports, tests, operation-catalog entries and historical-input guidance
together at that policy boundary. Physical deletion additionally requires durable import of the
exact unchanged snapshot and exclusion of old writers, or an explicit reviewed retention decision;
the current importer has no deletion authority.
Sequential retries deduplicate deterministic identities; concurrent processes may leave duplicate
physical lines with the same identity, so this is not a cross-process exactly-once guarantee.
Historical records do not become a complete `updateAttempts[]` timeline when their original schema
lacks the required causal joins. The importer passed independent security review; current verification
and remaining limits are recorded in the [repair ledger](../qa/built-in-updater-repair-3405.md).

Read the log in this order for one failure:

1. Find the `correlationId` of the request the customer reported (the UI shows it, or the server's
   error response echoes it back in `X-Keiko-Correlation-Id` / `error.correlationId`).
2. Collect every line sharing that `correlationId` — this is one process lifetime's worth of a
   single logical operation, so `(pid, instanceId, seq)` orders them exactly.
3. Follow any `parentCorrelationId` you find back to the request that spawned it, and repeat.
4. For an error, read `errorKind` for the closed-vocabulary classification, and (when present)
   `extra.frames` / `extra.causeChain` for the dist-anchored Keiko-code stack — see
   [`reproduction-harness.md`](reproduction-harness.md) for how to read a frame against the exact
   product version that produced it.
5. For process-level events (`process.started`, `process.heartbeat`, `process.exiting`), which
   carry no `correlationId` and so never belong to a per-correlation timeline, read
   the validated view's `analysis.processes[]` summary instead, keyed by `(pid, instanceId)`.
6. Before you trust an absence, read that process's `activity-log.readiness` and
   `activity-log.loss` lines. A missing line during a period with a non-zero loss count is lost
   evidence, not proof that nothing happened.

## Validating a received support report

Export one canonical private report with `keiko support export --incident <id>` (or a correlation
selector). The default is `<stateDir>/support-reports/keiko-support-v1-<incident prefix>-<UTC date>.json`.
It contains the private incident and losslessly compacted, registered causal evidence. It never
includes raw logs, config snapshots or arbitrary attachments; no `.sha256` sidecar is produced.
`--max-bytes` lowers the fixed 10 MiB maximum. Missing or oversized evidence is explicitly
insufficient, and a header that cannot fit is refused.

```bash
keiko support analyze keiko-support-v1-0123456789ab-2026-09-30.json --json
keiko support analyze keiko-support-v1-0123456789ab-2026-09-30.json --seed
```

The entire untrusted file is bounded and validated before output. The versioned
`keiko.support.report-analysis` envelope contains the incident, sufficiency, unknown authenticity,
ordered timelines, process summaries, failure clusters and available deterministic seed. It uses
the report's exact recorded registry. A report whose declared minimum analyzer version is newer
names that version; an unknown schema or registry is unsupported. The reader never follows embedded references, accesses a
network, executes content or tests a historical PID on the receiver's machine. Digests prove
self-consistency, not sender authenticity.

Legacy raw logs and open JSONL bundles are refused as received reports. Regenerate on the
originating installation; do not copy legacy config/evidence sections into a new report. Local
log exploration continues through `keiko support query`. See the [controlled support workspace
guide](support-workspace.md) before sharing or giving an artifact to an agent.

### What a validated timeline shows

Connected-folder retrieval also derives optional `retrieval-miss` findings in
`analysis.findings`, each affected timeline's `findings`, and its reproduction seed. Finding
schema version 1 names the correlation, available process/scope/query identities, the closed reason,
and the actual triggering fields. The reader joins source, selection, completion, and answer
siblings within the same process, correlation, and scope. Query-specific ranking and intent facts
stay separate; an answered follow-up disposes the initial unread declaration even when its query
or selection fingerprint changes.

These facts are distributed across typed siblings to retain the contextual-field bound.
`search.connected-context.source-details` carries admission and reference counts;
`selection-details` carries calibrated floors, confidence, addressed-file demotion, reranker
disposition, continuity, worktree and semantic freshness observations. `completion-details` and
the completed operation retain their actual retrieval accounting. `answer-details` carries the
final sent file count (`filesInPrompt`), answer kind, observed citation behaviour, declaration
counts, repair disposition, and the actual follow-up trigger, pass/admission counts, outcome and
configuration disposition. Each joins the original correlation and source/query digests;
`followUpPass` distinguishes the first and second prompt. Changed selection fingerprints do not
erase the first declaration. Assembled file reads remain audit and physical-usage facts and must
not be presented as proof that every excerpt reached the model.

The same `completion-details` event optionally records `excerptServedQueryFacetCount`: the
per-path total of canonical query groups present in actual nonempty returned ordinary source
views. No query terms, source text or paths are recorded. This count describes reader coverage
before final prompt fitting; it does not certify complete functions, answer quality or model-sent
membership. Zero records planned ordinary query-group work with no served group. Absence means
that scheduling did not report an observation, not a measured zero. The complete registration,
including completeness and loss fields, remains within the existing 48-field limit.

Final grounded publication reuses `chat.response.message` after governed memory attachment. Its
optional `uncitedMemoryContextMarkerCount` counts the final structured marker, and
`memoryContextDisposition` is closed to included/excluded/not-requested. The assistant identity
and originating request retain the existing causal link. Candidate counts and model-authored
marker prose cannot stand in for actual memory inclusion; no memory or answer body enters logs.

Follow-up outcomes are `not-needed`, `answered`, `still-insufficient`, `budget-refused`,
`elapsed-refused`, or `disabled`. A substantive second answer can be `answered` while retaining an
uncited-answer warning; this never opens a third synthesis slot. Technical failures retain a closed
error header with reduced frames and causes, without provider messages or declaration paths. The
normal installation enables one follow-up; `KEIKO_CONNECTED_FOLLOW_UP_PASSES_MAX=0` disables it,
and invalid explicit values fail closed with an invalid configuration observation. Initial
synthesis shares its one extra slot with either marker repair or follow-up, within the original
remaining budgets. See [ADR-0180](../adr/ADR-0180-bounded-connected-folder-follow-up.md).

| Reason                            | Triggering evidence                                                                                               |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `declared-unread-in-scope`        | Positive `declaredUnreadInScopeCount` without a confirmed answered follow-up.                                     |
| `explicit-path-rejected`          | Positive `explicitPathRejectedCount`, with observed closed `explicitPathRejectionReasons`.                        |
| `low-confidence-selection`        | `keepOneFallbackApplied: true`.                                                                                   |
| `basename-dedup-demoted-explicit` | Positive `addressedBasenameDedupDemotedCount`; ordinary basename diversity alone is valid.                        |
| `follow-up-still-insufficient`    | Positive `followUpPassCount` with `followUpOutcome: still-insufficient`.                                          |
| `semantic-unavailable-with-miss`  | Semantic provider unavailable/rejected together with an observed miss or an empty targeted/diagnostic selection.  |
| `intent-overview-on-follow-up`    | `retrievalIntent: repository-overview` with a non-`none` `continuityReferentSource` in the same query.            |
| `discovery-dropped-entries`       | A positive locked/protected entry, unreadable or oversized directory, skipped link or unrepresentable path count. |

`discovery-dropped-entries` reads the `discovery*Count` fields of
`search.connected-context.evidence-details` (#4431), so a support report tells a file the walk could
not consider from one it judged irrelevant. Denied and ignored counts are ordinary policy exclusions:
they accompany the finding as context and never establish it on their own.

Missing historical fields remain unknown. An unconfigured semantic provider with a successful
lexical answer produces no finding. Positive general `basenameDedupDemotedCount` does not establish
demotion of an addressed file. When all per-reason omission counters are present, findings carry
`omissionGroups.ranking` and `.eligibility` from the same canonical grouping helper the chat uses.
Partial counters never become a manufactured zero total. Seeds warn that file bodies and retrieval
inputs were never logged; a replay needs a separately supplied allowed fixture. See
[Restore connected-folder file grounding](../troubleshooting/chat-connected-folder-file-not-read.md).

An intentional source-free assessment can dispose only incidental low-confidence selection or an
empty semantic lookup. The actual `search.answer.assessed` observation must carry `policy: allowed`,
`outcome: assessment-only`, zero `sourceBackedChars`, a nonempty assessment, and `phase: accepted-final`.
The reader requires the same process, correlation, scope/query digests and witnessed request
lifecycle. A candidate repair is not accepted-answer authority, and missing starts, overlapping
requests or later partial records cannot inherit an earlier turn's assessment. Historical unbound
fields remain unknown. Explicit source demand, rejected paths, unread declarations and an unresolved
follow-up remain retrieval-miss evidence even when the delivered response also contains learned
knowledge.

`gateway.conversation.admission` records the closed decision before a conversation model call,
with admitted and current configuration generations and the request correlation. A fresh probe
and a turn-local successful-call continuation remain distinct; failed, cancelled or filtered terminal
responses cannot establish that continuation. Refusals distinguish model or
generation replacement, absent observations, failed probes, invalid timestamps and expiry without
recording model names, requests or answers. An uninvoked model port consumes no physical synthesis
attempt or uncertain output reservation; actual interrupted provider calls retain conservative
accounting. See [ADR-0171](../adr/ADR-0171-gateway-readiness-capability-reconciliation.md).

Chat context selection emits `chat.context.selected` before the provider call for buffered,
streaming and regenerated turns. Its request correlation joins the compacted/retained history
counts, estimated removed-prefix and summary costs, savings, final estimated prompt cost,
effective input budget and image reserve. This evidence survives generation timeout or
cancellation; the successful-turn compaction manifest remains separate. These are local estimates,
not provider-measured usage, and no conversation or image content is recorded.

Gateway admission additionally records `imageCount`, the selected `imageAccounting` rule,
`imageReserveTokens`, `localPromptTokens`, `fallbackPromptTokens`, and, when present,
`reportedPromptTokens` plus schema-adjusted `providerPromptTokens`. A positive reported count
replaces the image reserve even when the local text/tool/schema floor determines the final total;
a zero count retains the reserve. The recorded candidates make those decisions distinguishable.

On retries, `reportedPromptTokens` always describes only the current counter response and is
absent when that response has no count. `providerPromptTokens` adds the current response-schema
cost to that raw count; `retainedPromptTokens` separately records the carried measurement floor
plus schema cost. Admission preserves the maximum of local, current-provider and retained
candidates. `counterSource` identifies a winning retained floor as `retained-measurement`, and
`imageAccounting` uses that disposition when only the retained positive measurement replaces the
image reserve. Neither retained value is presented as a new provider observation.

Epic #3384's repository-delivery journey (intake, mutation authority, verified commit, push, draft
PR, CI readiness — including the `pr-mark-ready` draft-to-ready transition (#3389) — description
generation/apply, and the recorded journey outcome) reconstructs on the same per-correlation
timeline as every other operation — `git.delivery.*` (including
`git.delivery.pr-mark-ready.approval.required`/`.minted`/`.executed`/`.drift`),
`git.pr-description`/`git.pr-description.receipt`, `pr-description.chat.turn.admitted`/`.denied`
(Chat's own description-generation admission gate ahead of the Model Gateway),
`coding-runtime.description` (the server-side automatic-description dispatch lifecycle — dispatched,
coalesced, superseded, blocked, generated, failed — named in its own `event` extra field),
`git.journey-observation`/`git.journey-outcome.recorded`, `coding-context.github*` and
`git-change.chat.*` lines simply appear on it like any other line, and `--clusters` groups them the
same way. `keiko support
analyze <report.json> --seed --correlation-id <id>` additionally assembles an `issueToPrJourney` view onto the
`ReproductionSeed`: one step per recognised line, tagged with a closed `phase`
(`intake`/`authority`/`commit`/`push`/`pr`/`readiness`/`description`/`outcome`) and carrying the
emitter's own `status`/`reason` and the digest/id fields (`runId`, `headSha`, `evidenceRef`,
`snapshotDigest`, …) a replay needs — every value copied verbatim off the producer's own
closed-vocabulary `extra`, never invented. Each step's fields are read back through the SAME
`redactLogFields` choke point the activity-log sink itself writes through; a line whose `extra`
carries a body-bearing value under an otherwise-innocuous name is reported by field name under that
step's `redactionViolations` and withheld from the seed instead of rendered, and a `redactionVerified:
false` step (no redactor supplied) carries no content fields at all rather than trusting an
unverified line.

## Local support incidents

Keiko keeps a small, local list of incident candidates, so the evidence of a failure is still there
when someone looks at it. Nothing is ever sent anywhere; a candidate only protects and describes
evidence that is already in the Activity Log.

A candidate is created in two ways:

- **Automatically.** An event logged at level `error` whose operation the registry declares with the
  `failure` lifecycle and at least one supported failure class creates one. There is one open
  automatic candidate per defect fingerprint; a recurrence is logged as
  `support.incident.deduplicated`. Each process evaluates at most one failure per fingerprint every
  60 seconds and at most six per minute; a new defect dropped only because that shared per-minute cap
  was already spent is evidenced as `support.incident.rejected` (`evaluation-rate-limited`), at most
  once per 60-second window so a storm cannot flood the log with one line per dropped evaluation.
- **By you.** `keiko support incident report` records a problem Keiko did not detect. It needs no
  failure event; every report is its own occurrence.

Client operation timeouts are persisted as `client.diagnostic` at `error`, so the existing automatic
trigger can retain their window. Other client warnings keep their warning severity. A browser
diagnostic whose POST never reaches the BFF cannot create a server-side candidate; the browser
transport reports delivery failure and counts the lost evidence. Report export and offline analysis
do not themselves add a desktop notification or recover a blocked server.

Workspace metadata scans yield to the event loop before synchronous capability reads and pause
between short work slices. Baseline and fallback scans share one in-progress guard. Closing the
session or losing all subscribers stops traversal, and excluded native events (including internal
`.keiko` activity) are discarded before repeated authority work. This keeps background observation
from starving HTTP handling; authority is still re-proved at effect boundaries.

The shared browser EventSource manager admits at most three persistent connections and rotates
five-second leases when more streams are subscribed. Pending subscriptions retain their listeners
and replay cursors; reconnect backoff, visibility suspension and interactive reservations still
apply. A body-free budget diagnostic names saturation once per episode. Watch sessions retain their
metadata baseline for a bounded 30-second idle period, and an interrupted baseline can be seeded
again when a subscriber resumes. Finite file reads and diagnostic delivery can therefore use the
remaining HTTP/1.1 connections instead of waiting indefinitely behind editor metadata streams.

Every long-lived browser stream is admitted against one origin-wide ceiling of four persistent
connections (the other two of the browser's six HTTP/1.1 connections stay free for finite reads),
enforced with Web Locks shared by every tab of the origin. All Chat turns of a page share one such
stream, so they take one place in this pool together (ADR-0114 D9). Streams are `essential` (the Workbench run and activity streams, the run events,
the editor verification stream, the editor agent bridge) or `background` (relationship activity,
Browser). A waiting essential stream keeps its queue position and never times out; after ten
seconds it tells its surface, which shows a plain waiting status, and clears it on admission. A
background holder gives its slot up only to a waiter a person can see (a visible document's
essential stream or shared-pool consumer, or a waiter of its own document), never to another
background stream and never to a hidden document's waiter. An essential stream of a hidden document
that is replayable (the run events, the Workbench activity stream and the Workbench run stream,
which reopen from a fresh snapshot or cursor) yields to a visible document's essential waiter while
its own document is hidden. A replayable holder also yields to a waiting stream that matters more:
a non-replayable one of any visible document, or the waiting document's own, or a replayable one of
a higher rank, lowest rank first. The ranks are run events (lowest), activity, then the run stream,
because the run stream carries the run state and pending approvals and loses the most when it is
late; equal ranks never displace each other. A holder looks for a waiter at once when one announces
itself in its own document or, through a constant and body-free `BroadcastChannel` notice of an
essential waiter a person can see, in another one; a missed notice costs one five-second check. A
stream that yields shows the reconnecting state at once, reopens when a slot frees and shows the
waiting status meanwhile, with a hint when another Keiko window holds connections. The Chat
connection of a tab, a Chat turn on a connection of its own, the editor verification stream and the
editor agent bridge never yield, because their servers keep no replay. The four slots are
shared by every document of the origin, so what a visible tab can hold shrinks with every
non-replayable stream another (hidden) document holds. Beside one hidden tab that holds a bridge and
a verification stream a visible tab has two slots left, but only while it holds no non-replayable
stream of its own: with its own bridge and verification it has none left, and its run stream waits
too. Two hidden tabs that each hold both fill all four slots, and a visible tab then waits for
everything (also for a verification run that is starting or reconnecting). Rank displacement works
across documents as well: a visible tab's waiting run stream (rank 2) displaces another window's
run-events (rank 0) or activity (rank 1) holder, even a visible one, and a waiting activity stream
displaces another window's run-events holder; the chain is bounded by 0, 1, 2, so it ends. A
waiter takes exactly one slot: a higher rank checks again after the whole slot stagger and keeps its
slot if a lower rank already served the waiter. The hint that another window holds connections is
read once, when the wait passes its threshold. Keiko does not close another tab's non-replayable stream. "A single
visible tab never starves" therefore holds only while no other document holds non-replayable
streams. The shared pool always keeps one
connection. Without Web Locks the ceiling holds for the current document only.

Each candidate pins the Activity Log from 15 minutes before to 5 minutes after the incident, across
every process, including segments sealed later in that window. For the automatic trigger, that pin is
published synchronously in the same turn as the failure that caused it, before any later maintenance
pass — this process's own next segment admission, or another process sharing the state directory —
can run against the window. The pin expires with the candidate after twenty-four hours; it is released by
`dismiss`, and also when a duplicate or a rejected candidate finds it no longer needs the window its
trigger pre-published. It holds only within `KEIKO_LOG_PIN_QUOTA_BYTES`; the candidate shows
`pinned`, `quota-exceeded` or `rejected`, plus `evidenceLostBeforePin` when a sealed segment inside
the window was already gone by the time the pin actually covered it.

| Command                               | What it does                                                 |
| ------------------------------------- | ------------------------------------------------------------ |
| `keiko support incident list`         | Lists the open candidates.                                   |
| `keiko support incident preview <id>` | Shows the public projection: the fields safe to share.       |
| `keiko support incident show <id>`    | Adds the private, still body-free fields for local analysis. |
| `keiko support incident report`       | Records a problem you noticed.                               |
| `keiko support incident dismiss <id>` | Deletes the candidate and releases its pin.                  |

Every command accepts `--state-dir` and `--json`. Exit codes: `0` success, `1` not found, rejected
or window not resolvable, `2` usage error.

- **Identifiers.** `incidentId` is 128 random bits and names one occurrence. `defectFingerprint` is a
  versioned SHA-256 over the owning surface, the operation, the closed `errorKind` and the normalized
  Keiko module frames. It contains no line, column, build, time, process, host, user or path value,
  so the same defect groups together across builds. Defects that are indistinguishable by those
  inputs share a fingerprint by design.
- **Sufficiency.** A candidate reports `complete`, `degraded` or `insufficient` with closed reasons,
  from the same projection `keiko support analyze` uses. A report whose window holds no registered
  failure is `insufficient` with `no-registered-failure`: an instrumentation gap, never a complete
  record.
- **Store.** Candidates live in `<stateDir>/support-incidents/` (owner-only), one
  `incident-<32 hex>.json` of at most 4 KiB each. The governing Activity Log byte budget
  reserves each record's maximum bytes plus its claims; all automatic candidates may use three
  quarters of this capacity, browser candidates one quarter, and manual reports retain headroom.
  At byte pressure, a durable replacement retires the oldest eligible candidate and releases its
  owned pin and claims (`support.incident.expired`, reason `retention`). In-flight claims are never
  stolen. Manual exports use an unretained descriptor when no slot can be reclaimed. Unreported
  candidates expire after twenty-four hours. Shared Activity Log pin pressure can retire an eligible
  pinned candidate earlier, so byte headroom is not a promise of protected pins.
  `/api/health` reports writer readiness, closed reasons and `lostEvents`; it does not scan or
  measure candidate storage. The retired optional `retainedDiagnosticCount` and
  `diagnosticCapacity` fields are accepted only for wire compatibility and are never produced by
  current servers. Neither readiness nor the compatibility fields represent open customer defects.
- **Cross-process dedup and quotas.** The store also holds `fingerprint-<64 hex>.claim` and
  `slot-<nonnegative safe integer>.claim` files: exclusive-create claims that make "one open automatic candidate per
  defectFingerprint" and the count quotas hold even when two processes hit the identical failure at
  once, not just within one process. Both are released when their incident is dismissed or expires.
  A claim whose record is not written yet, or a record whose bytes are not, belongs to a process
  still publishing it until it is a minute old: a second occurrence of the defect deduplicates onto
  the id the claim names, and nothing removes the file. Only an older one, left by a crash in that
  gap, is swept the way a torn record is.

## Querying the log and selective export

`keiko support query` answers a question about the Activity Log of one state directory without
loading the log. It reads line by line and keeps only what it selects, so a long history needs
bounded memory. There are two kinds of question:

- **A causal closure.** `--correlation-id`, `--incident` or `--defect-fingerprint` selects one
  operation and everything causally connected to it: every ancestor reached over
  `parentCorrelationId` and every descendant, such as a background job the request started.
  Unrelated correlations, siblings included, are never selected. A narrow context is added: the
  uncorrelated process signals (lifecycle, resource, loss, backpressure, disk) of the same process
  lifetimes, within `--context-ms` (0 to 600000, default 5000) of the closure, and each of those
  lifetimes' own `process.started` (its Node version, platform and architecture) wherever it lies,
  even with `--context-ms 0`, so a long-running process keeps its runtime. A process without its
  start whose segments no longer run unbroken from its first, each holding only supported records,
  or whose process recorded losing its own evidence (a browser report the server refused does not
  count), may have lost that start, before or after its first heartbeat, and is insufficient
  (`evidence-not-retained`), with its first retained heartbeat as the proof; a one-shot command
  writes no start, so with its segments intact nothing is missing and the first line of its first
  segment shows that beginning. An incident or fingerprint is resolved through the local support
  incidents. A reported incident also selects its whole pinned window and treats every correlation
  in it as a root. The three selectors exclude each other and do not combine with the event filters.
- **Matching events.** `--parent-correlation-id`, `--op`, `--error-kind`, `--failure-class`, `--from`
  and `--to` select single events and combine with AND. An operation, error kind or failure class
  must be one the registry declares.

| Command                                      | What it does                                                           |
| -------------------------------------------- | ---------------------------------------------------------------------- |
| `keiko support query --correlation-id <id>`  | Prints the causal closure of one operation.                            |
| `keiko support query --incident <id>`        | Prints the causal closure of an incident.                              |
| `keiko support query --op <op> --from <iso>` | Prints the matching events.                                            |
| `keiko support export --correlation-id <id>` | Writes a report with only that closure.                                |
| `keiko support manifest rebuild`             | Derives every segment manifest again and replaces the stored one.      |
| `keiko support manifest verify`              | Derives them without writing and reports stored manifests that differ. |

`keiko support export` also takes `--incident` and `--defect-fingerprint`. The `query` and
`manifest` commands accept `--state-dir` and `--json`. Every result states exactly one diagnostic
sufficiency, `complete`, `degraded` or `insufficient`, with closed reasons, from the same projection
`keiko support analyze` uses. `--json` prints the versioned machine form (`keiko.support.query`,
schema version 1): the provenance (product version, registry version, schema and catalog digests,
manifest schema version), the segments read and skipped, the closure's correlations and edges, and
the integrity, coverage, loss and truncation of the selection. The human output is derived from it.

- **Nothing required is cut to fit.** `--max-bytes` (default 16 MiB) bounds the selection. A closure
  that does not fit returns no events and is `insufficient` with `report-budget-exceeded`. Only the
  optional context may be dropped, and that is declared as `context-truncated` (`degraded`). A
  selection whose evidence retention already removed, or that was never written, is `insufficient`
  with `evidence-not-retained`; a candidate segment that cannot be read makes it `insufficient` with
  `segment-unreadable`. Selective export follows the same rule: a selection that does not fit its
  `--max-bytes` or cannot be found writes nothing, and the command exits 1. The report's manifest
  line states the selection and its sufficiency.
- **Exit codes.** `query` exits `0` when it printed a result, whatever its sufficiency; `1` when the
  selection cannot be resolved, the log cannot be listed, or the query's own evidence cannot be
  written; `2` on a usage error. `manifest rebuild` exits `1` when a segment cannot be read or a
  manifest cannot be written. `manifest verify` exits `1` when a stored manifest differs from its
  segment or a segment cannot be read. A segment that has no manifest yet is not an error: the next
  query builds it.
- **Manifests.** Each sealed segment has a derived, rebuildable manifest in
  `<stateDir>/activity-log-manifests/` (owner-only), one `manifest-<segmentId>.json` of at most
  256 KiB. It holds safe metadata only: the time, process and sequence ranges, the registered
  categories, operations, error kinds and failure classes with counts, the loss and integrity
  state, a Bloom filter over correlation ids (hash bits only), and a SHA-256 digest. A query uses it
  to skip, without opening it, a segment that cannot match. A manifest is computed from the
  segment's bytes and the build's catalog alone, so a rebuild reproduces it byte for byte. The
  Activity Log writer never writes one: query, export and rebuild do, and they remove the manifests
  of segments retention has deleted. A missing, torn or stale manifest is rebuilt, and deleting the
  directory is always safe. Trust is the same OS-user boundary as the segments themselves: a process
  already running as that user could hand-edit a stored manifest and its digest together — a forged
  manifest passes its own self-consistency check because the digest binds it to its own bytes, not
  to the segment it describes — hiding a segment from a routine query. It cannot alter the segment
  itself, and `keiko support manifest verify` detects the forgery by re-deriving every manifest
  directly from its segment and reporting any stored one that differs.
- **Bounds.** Reads use one 64 KiB buffer and hold at most one line of up to 1 MiB. A closure holds
  at most 4096 correlations, a result at most `--max-bytes`. The correlation filter uses about 10
  bits per key (roughly 1% false positives), at most 128 KiB. Scanning a segment retains only bounded
  per-segment state: sequence numbers are kept as one contiguous run plus the values outside it, and
  field validation walks each registration in place. A checked-in long-history test builds 80 MiB of
  history in 40 sealed segments and runs the built command under a 112 MiB heap cap and an 8 MiB V8
  semi-space cap. Peak resident memory may grow by at most 32 MiB over the same command on an empty
  state directory, and instrumented reads prove that segments the manifests rule out are never
  opened. The semi-space cap applies to every run alike. Without it, whether a query commits another
  16 MiB of V8 new space depends on garbage-collection timing, because the empty command already sits
  at V8's growth threshold; with it, a reader that retained even a third of the history still
  exceeds the budget.

  The command loads only `@oscharko-dev/keiko-activity-log`, never the server modules. A same-host
  comparison with `dev` before the extraction (macOS arm64, Node 26.8.1, five alternating rounds over
  the same 80 MiB history, one child process per value, no semi-space cap) measured time and peak
  resident memory:

  | Build                             |              Empty query |                 Cold query |                 Warm query |
  | --------------------------------- | -----------------------: | -------------------------: | -------------------------: |
  | Server modules loaded (before)    | 824–896 ms / 278–281 MiB | 1858–2322 ms / 281–287 MiB | 1023–1085 ms / 281–284 MiB |
  | Activity Log package only (after) |   156–159 ms / 84–87 MiB |   1083–1121 ms / 96–98 MiB |     273–295 ms / 94–95 MiB |

  The empty-state baseline fell from about 0.85 s to about 0.16 s: the server module graph it no
  longer loads.

- **Versioned output.** Query/manifest wire kinds stay at version 1. Canonical report analysis
  emits `keiko.support.report-analysis`, version 1, including its full validated analysis and
  available seed. `--clusters --json` uses that envelope too; scripts select `analysis.clusters`.
  With `--correlation-id`, `--json` emits only that validated timeline as
  `keiko.support.report-timeline`, version 1, the form `keiko investigate --from-timeline` reads.
- **Bounded analysis.** Report file reads use bounded chunks; JSON and decompression have separate
  hard byte, record and depth limits. Validation completes before any human or machine rendering.
  A seed's `sourceArtifact.sha256` is the SHA-256 of the exact received file bytes; section and
  overall report integrity are embedded in the report.
- **Evidence.** `support.query.completed`, `support.query.failed` and `support.manifest.rebuilt`
  record the query class, candidate and result counts, selected bytes, truncation, integrity and
  loss, never the query text, an event body, a name or a path.

## See also

- [ADR-0173](../adr/ADR-0173-server-activity-log-v2-machine-reconstruction-contract.md) — the full
  design record: why each envelope field is reserved, the ordering guarantee's exact limit, the
  redaction escape hatches, and the support report format.
- [`reproduction-harness.md`](reproduction-harness.md) — turning one correlation id's evidence into
  a red-then-green regression test.
- [Troubleshooting guide](../troubleshooting/README.md) — the `logs/` row in the
  "Log locations and debug mode" table, alongside the other operator-facing log files.

### Folder navigation evidence

The existing `client.stage.started` and `client.stage.settled` operations record
`files-directory-load`, `files-directory-navigation`, `files-project-selection`,
`editor-project-selection` and `debug-frame-navigation`. Each pair shares a correlation id and opaque ordinal;
the directory request sends that same correlation id to join its server evidence. A failed
read emits a correlated, body-free client diagnostic and still settles its stage.
Neither paths, filenames, Git details nor document bodies enter these reports.

Desktop workspace manifests are scoped to the requested root immediately on navigation. A previous
workspace cannot retarget a newly selected directory while its manifest fetch is pending. Workspace
watch subscriptions reconcile unattended changes after resuming under fresh subscriber authority.
Editor watch notices use the selected locale; local-history detail and correlation references remain
available in a collapsed Details disclosure.

Routine Memory observations (#4247) use `server.diagnostic.observation` at info; no embedding
configuration, policy blocks and salience summaries do not mean an internal failure. Actual model,
vault and vector-index failures remain on `server.diagnostic.failure`. A normal shutdown starts at
info; faulted cleanup still emits a warning with failure evidence.

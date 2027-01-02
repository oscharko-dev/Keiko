# ADR-0137: Server-owned Coding Workbench runtime contracts and authority

## Status

Accepted (Issue #2252, 2026-07-11).

## Context

The Epic #1982 acceptance audit found that the original Coding Workbench contracts could describe
an Authority Envelope assembled by a browser and a runtime event stream without defining the
trusted aggregate that owns launch intent, active-run state, task-workspace binding, revocation, and
action-bound replay protection. Confirmation of caller-authored authority is not server minting. A runtime
adapter must never receive browser-authored paths, arguments, endpoints, environment, credentials,
deployment ceilings, scopes, budgets, or project roots.

ADR-0124 and ADR-0125 remain correct about the three machine modes, their display semantics, the
resource/risk matrix, separately approved delivery, and editor-agent compatibility. This decision
corrects only the missing runtime ownership and delegation boundary. It does not activate a process,
implement an adapter, execute a connector, or add a browser route.

Production route and orchestrator migration was deferred to Issue #2256, which left the
client-envelope runtime routes unmounted, and Issue #2958 (audit KEIKO-0115/KEIKO-0135) then deleted
them along with the policy and approval store behind them:
`POST /api/coding-workbench/autonomous-delivery/{confirm,execute}` and
`POST /api/editor/agent/authority` no longer exist as code, and `routes.test.ts` pins all three
patterns as unmatched. The single mounted autonomous coding-delivery authority path is
`CODING_RUNTIME_ROUTE_GROUP`, whose envelopes are minted by
`runtimeAuthorityService.confirmStart`; every state-changing Git delivery operation is admitted by
`gitDelivery/runBoundAuthority.authorizeGitDelivery` against that accepted run and gated by the
one-use `gitDelivery/approvalStore`.

## Decision

### D1 — Browser input is intent, never authority

The closed start request contains only a request id, transient task intent, requested mode, and
model source. Stop, takeover, and recovery requests contain only a request id and run id. Exact-key
validation rejects every additional field. Raw task intent is transient model input and is absent
from durable runtime state, events, failures, and evidence.

The pinned OpenCode 2.0.10 V2 launch configuration does not override `agents.build.system` or
`agents.compaction.system`. OpenCode owns the Build prompt, model optimizers, planning, native
iteration and compaction. One generated plugin uses the supported `session.hook("context")` to
append a separate text part with the Keiko tool/authority interface, truthful verification results
and repository-instruction framing. It leaves native system parts, messages and tools intact; it
adds no planner, tool selector or execution loop. The existing readiness operation records only
the configured addendum's SHA-256 and UTF-8 byte count at config materialization. `configDigest`
still identifies the configuration JSON; these configured facts do not claim provider receipt.
An actual request through the pinned executable separately proves native base guidance plus the
exact additive part. Legacy V1 retains its existing prompt/configuration contract.

The start request also states the repository root the Workbench shows (`expectedWorkspace.root`, a
statement and never authority). The server launches in its own global active workspace and, before
it mints authority, a snapshot or history, compares that root with the active workspace's
repository root by folded identity (case, separators, trailing separator); a difference refuses
the start with `workspace-selection-mismatch` (409), so a run starts in exactly the repository the
person sees or not at all. The Workbench answers that refusal by reading its workspace state again
and binding the displayed repository afresh, and reads it again on every new app session.

Issue #3385 adds an optional raw `issueRef` and accepted-preview digest to that intent. A paired
local app session and the selected checkout's existing GitHub reader grant admit preview reads.
The browser receives only the shared preview projection and bounded untrusted excerpts; it cannot
submit a binding or select the issue's base branch. Existing task-workspace provisioning resolves
the default base server-side and rechecks the accepted digest before creating a workspace.

Before minting an issue-bound run, the server resolves the issue again and rejects PRs, closed or
unreadable issues, changed provenance, stale content and missing authority. The immutable GitHub
node id, canonical remote digest, checkout id, issue number, default base and content revision are
bound into the existing execution binding and start confirmation. The same closed issue validator
guards authority, public snapshots and the durable ledger. Retrying revalidates the previous
binding; generic tasks retain their existing behavior. Bounded issue text enters only the initial
model turn through the existing context-pack builder and never enters the durable projections.
The orchestrator keeps the human task intent unchanged and carries labelled untrusted context in a
separate server-only `initialContext` dispatch field. Explicit-skill tracking observes only the
human text. The pinned OpenCode 2.0.10 prompt transport prepends the labelled initial context to the human
text in the existing bounded prompt and carries `keikoContextPresentationV1` metadata naming the
human display text and the hidden context digest. The safe-activity projection verifies that
binding and shows only the human text.

The safe-activity feed (`CodingSafeActivityFeed`) is bounded by bytes, not by step counts (#4491).
OpenCode opens one assistant message per agent step and a run calls a tool per action, so a fixed
16-message or 64-call turn cap evicted the earliest output of every ordinary run ("Activity
truncated."). The per-turn message and tool counts are now 512 each (a message or call serializes to more than 64 bytes, so 512 exceed the 32 KiB turn bound), above what the 32 KiB turn
bound admits, so the byte bounds (message 16 KiB, turn 32 KiB, feed 60 KiB, reasoning 8 KiB) are the
memory guard and the counts only stop a runaway producer of empty shells. A turn still over its byte
bound after retained answer text, tool detail, reasoning, segments and calls were shed gives up
whole events in this order, oldest first, and reads as truncated: (1) an older assistant message
whose calls are all settled, together with those calls (the user anchor and the newest message
stay); (2) single settled calls; (3) the command, output and error text of calls that have not
settled (their rows stay, marked `detailOmitted`); (4) only when a runaway of unsettled calls alone
still exceeds the bound, the oldest such call. A message with a running call is never evicted, and a
running call goes only at step 4. Every message and call removed in steps 1, 2 and 4 is counted and
logged (below); the alternative to step 4 would be a purged feed. A call that carries no message id
is owned by no message and leaves only at step 2 or 4. The
correlation caps in the OpenCode backend (2,048 entries, 128 KiB) hold only calls that
have not settled and remain a memory guard.

Loss is explicit. A whole message or tool row the byte bounds remove (the oldest assistant message
or call of an over-bound turn, or the contents of a turn the feed bound evicts) adds to the feed's
`droppedEventCount` and is recorded by the existing `coding-runtime.safe-activity` `dropped` line
with the closed reason `capacity-rejected` (designed truncation, no error diagnostic); the timeline
shows "Activity truncated." and the omitted-update count. Trimming content inside a kept message or
row (segments, reasoning, tool detail) only sets that item's `truncated` flag. The live feed is a
bounded view. Coding History keeps the conversation in storage chunks of up to 65,536 UTF-16
units and reads it in cursor pages. The "Previous conversation" transcript opens earlier pages
on demand, including messages from the same run that the timeline does not carry.
The combined prompt retains the existing byte ceiling. The Codex control port currently accepts
only text, so its adapter composes the same labelled context after explicit-skill tracking; it never
feeds that composed string back into skill authorization. Follow-up turns carry no implicit context.
The existing body-free `coding-runtime.run.issue-context-attached` event records initial attachment;
raw context stays absent from runtime snapshots, generated runtime configuration and activity logs.

The same server-only `initialContext` field also carries the repository's own working instructions
(2026-10-06). For every run the server reads exactly `AGENTS.md` at the task workspace root — no
other file, no parent directory, no symlink — through the same secure workspace read helper that
answers `keiko_workspace_read`, never a second filesystem path. That read proves the file's path,
type, size and identity, not that its text is free of credentials, so the text then passes the one
canonical model-safe projection of workspace text (`redactWorkspaceSource`, the
`@oscharko-dev/keiko-workspace/source-redaction` subpath) before anything is bounded, attached or
copied; a file that projection cannot handle is `refused` with `redaction-unavailable`, and the
recorded digest stays the file's own (PR #4064 review r4369385467). That helper resolves its root from
the global active pointer, so the read is bracketed by the run's own exact-workspace check before
and after it (`exactWorkspaceRead`, shared with the auxiliary ports): a workspace switch while the
run starts is recorded as `refused` with `workspace-unavailable` and never attaches another
repository's file (#3873 review). On the mapped profiles the model receives the window that read
would answer for the file's first 3,200 lines, cut at a line boundary to 65,536 bytes and to the
bytes the turn still has under the sidecar prompt ceiling; a cut file ends with one explicit line
naming the total line count. That block rides in the first message and is re-sent with every turn,
so the context line records its estimated tokens, its per-turn cost against the run's prompt
allowance. It is framed as
repository-authored, untrusted instructions — conventions and style, and verification guidance that
only selects among the vetted verifiers — that grant no authority: they cannot change the governed
tool rules, the Authority Envelope or the autonomy mode, and when the human intent and the other
context parts already fill the prompt ceiling the instructions yield first. The frame is Keiko's: an
opening and a closing `repository-instructions` tag carrying one nonce drawn after the text exists
and checked against it, so the file cannot close its frame early, and the tag is neutralized in
every other part of the first message (issue, project memory, history), so no other text can forge
the block; the governed system prompt identifies the block by that framing, not by a heading. The
loader is on by default; `KEIKO_CODING_REPOSITORY_INSTRUCTIONS_ENABLED=false` disables it and any
other explicit value fails composition closed. The body-free
`coding-runtime.repository-instructions.context` event records the outcome under the run's
correlation id (`attached`, `truncated`, `absent`, `disabled`, `refused`) with the attached byte and
line counts, the byte bound the read was cut against (`limitByteCount`), the file's total counts and
the bytes left out (`omittedByteCount`) when cut, and the whole-file SHA-256 the read tool reports for
the same file; only a genuine read failure is `refused`, recorded at `warn` with its closed reason,
and it never fails the run. The helper reports a missing root file and a denied one alike, so both
are `absent` with the helper's own reason retained. The helper delivers whole files up to its
content ceiling of 1 MiB, pinned in its wire protocol and its digest-pinned native binary. This
bounded whole-file read admits ordinary large repository instructions and retains the whole-file
digest for edit preconditions. The native helper allocates only the observed file size plus one
growth-detection byte; it still checks final file and directory identity and rejects concurrent
changes. Model-facing read windows remain capped at 64 KiB, and the initial-turn block of the mapped
profiles remains capped at 64 KiB and 3,200 lines (16 KiB and 800 lines until the 2026-11-24 owner decision); the native copy is not (below). A requested model window past that 64 KiB bound is cut to its largest
whole-line prefix and reports `nextStartLine` like a window cut by `maxLines`, so "startLine 1,
maxLines 5000" always answers; only a window whose first line alone exceeds the bound returns the
existing `workspace-read-too-large` refusal (with model-facing guidance to search instead) and a
body-free failed-read event. Files above 1 MiB remain refused; neither a tool argument nor this loader can
override the pinned helper ceiling.

On the native profile the same read reaches the model through OpenCode's session instructions
(#3900 AC3). Keiko writes the verified text under a header that labels it repository-authored and
untrusted and grants no authority. The private configuration directory protects the copy from the
agent. Keiko refreshes it before launch and before every Workbench turn by using the exact-workspace
read, renaming a complete file into place or removing it when nothing is admitted. On native prompt
admission, OpenCode's hook reads that copy and awaits updates to the current session's own
instruction entries. The entry keys are reserved for this copy. Values are split in order when
needed to fit OpenCode's per-entry JSON limit without changing Keiko's copy budget. Unchanged
entries stay in place and obsolete entries are removed. The entries live in OpenCode's private
session database under the existing session custody rules. A missing copy clears the entries. An
unexpected error reading the private copy or updating the entries fails prompt admission, since
the new prompt's instructions cannot be established. OpenCode carries the verified changes into the
next model step, including when a subagent receives a prompt. This is the path for both an edit by
the person and a file created by the guided `init` command, even when file watching is disabled.
On macOS Keiko disables OpenCode's own file watcher at launch. In the approved 2.6.7 runtime,
stopping the macOS event stream can hold the process past the five-second shutdown deadline
after stdin closes. The session hook still refreshes the verified copy before the next turn.
The native qualification covers instructions and `init` with watching explicitly on and off.
Keiko still requires process-tree exit before it reuses runtime state.

The initial turn carries the text once in the native instructions. The mapped profiles keep the
first-message block. The copy carries the whole
credential-masked file, as a standalone run loads its AGENTS.md (2026-10-29): the 64 KiB/3,200-line cut
belongs to the first-message block alone. It is bounded by the helper's 1 MiB ceiling and by a
per-request copy budget, half the model's input window at three bytes per token
(`repositoryInstructionsCopyBudget`, from the geometry the run launches with; about 168 KiB on a
131,072-token window). A file beyond that budget arrives cut at a line boundary with the explicit
truncation line instead of failing every turn on a window it cannot fit, and the context line then
records the bound and the bytes left out. The `instructions` setting is server-owned
and empty, so no layer can name a source the run would read itself. Each refresh records the same
`coding-runtime.repository-instructions.context` line, and a copy that cannot be written is a
`refused` line with the `exception` reason, its frames and cause chain, never a failed turn.

The same copy carries the further sources a standalone run loads (#3900 AC3,
`codingRuntimeInstructionSources.ts`), in the producer's own order: the user's global OpenCode
instructions (`AGENTS.md` in `$XDG_CONFIG_HOME/opencode` or `~/.config/opencode`), the workspace
root's file, every `AGENTS.md` above the workspace up to the producer's stop (the home directory
when the workspace lies inside it, otherwise the repository root that contains it), then each
`instructions` entry of the user's global `opencode.json`/`opencode.jsonc` and of the project's
`opencode.json`. The run reads none of them itself: its kernel profile keeps it inside the
workspace and its project layer stays off. Keiko reads a source outside the workspace as an
owner-private regular file opened without following a link (an ancestor with a second link is
refused), and a workspace entry through the same exact-workspace read, expanding `*`, `?` and `**`
through the secure native listing (bounded; `[...]` and `{...}` are refused, never approximated).
A project entry never names a file outside the workspace; a global entry may name the user's own
file. A remote (`https://`) entry is pulled once per run, only for a run launched in Full access,
through Keiko's egress with no redirect and no loopback or private target; below Full access it is
refused. Every additional source passes the same credential projection and the 64 KiB/3,200-line bound
under a line naming it (only the workspace root's file travels whole); together the additional sources stay within three times that bound (192 KiB), so a source at the bound is never omitted whole, and what does not fit is
omitted and counted. The context line adds per-kind counts (`globalSourceCount`,
`ancestorSourceCount`, `configuredSourceCount`, `remoteSourceCount`) and the refused and omitted
counts; a failed discovery or remote pull is its own `refused` line (`sourceKind`) with frames, and
the root file's copy is kept. `KEIKO_CODING_REPOSITORY_INSTRUCTIONS_ENABLED=false` disables every
source. Keiko switches off the producer's `CLAUDE.md` fallback (`OPENCODE_DISABLE_CLAUDE_CODE`, `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT`), at the root and in the `read` walk (real binary, #4546).

An application upgrade may still resolve the immutable npm runtime 1.1.3. Its previously approved
helper digests remain admitted with their original 64 KiB wire capability; unknown bytes remain
refused. The verified artifact, never a tool argument, selects one of the two closed protocol caps.
A legacy helper response above its own cap is rejected even though the current response codec can
carry 1 MiB. Current helper approvals are rebuilt from the checked-in native source for both macOS
architectures. `coding-runtime.dev-lane.activated` records the selected helper digest and byte cap,
so support can distinguish an old installed helper from the current one. A release that delivers
large-file reads must also publish and select the rebuilt runtime packages; application-only
updates keep the legacy bound rather than breaking ordinary reads.

### D2 — One server aggregate owns runtime authority

The BFF resolves the authenticated local operator and the live active task workspace before minting.
It also resolves project identity/digest, workspace root/digest, task and branch facts, deployment
ceiling, action classes, connector/network scopes, model/runtime sources, command policy, gates,
budgets, and expiry. The effective mode remains the fail-closed minimum from ADR-0124/0125.

The resulting runtime envelope composes the existing `CodingWorkbenchAuthorityEnvelope` with an
immutable execution binding and digests of transient intent and a fresh nonce. It is registered with
the existing editor-agent authority registry; a second authority stack is not introduced. Only an
opaque run id and envelope digest cross into the adapter seam.

Minting requires a server-issued, action-bound, one-use human confirmation. The Authority Envelope
itself is retained for the complete run so the existing registry remains the sole source of
cumulative runtime/tool/patch budgets. One of those bounds is an operator setting, read once at
composition and copied into every newly minted envelope: the envelope duration
`KEIKO_CODING_RUNTIME_MAX_DURATION_MINUTES` (default 480, the maximum; positive decimal integers from 1 to 480),
from which both `budget.maxRuntimeMs` and `expiresAt` derive. An invalid value fails the composition
closed; the setting cannot alter an existing envelope or reset its usage, and a run that exhausts it
still fails closed at its next delegation. The envelope carries no prompt-token bound (owner
decision 2026-11-11, below). The cumulative tool-call allowance `budget.maxToolCalls` is not an
operator setting either: every envelope is minted with 10,000 calls (owner decision 2026-11-24,
below; previously 256), so the duration ends ordinary work and the count stops only a runaway loop. The cumulative patch allowance `budget.maxPatchBytes` is not an operator setting: every
envelope is minted with `CODING_RUNTIME_PATCH_BUDGET_BYTES` (64 MiB, owner decision 2026-10-28;
previously 256 KiB), eight changesets of the per-changeset cap of ADR-0125 D3, charged by the size of
the diff each edit renders. Native context compaction changes subsequent request size, not
cumulative accounting.

The pinned V2 runtime's admitted compaction history projects running, retained-tail, completed, and
failed facts onto the existing `coding-runtime.compaction` Activity Log operation. Native compaction
identifiers are hashed; summary text, retained-tail content, model/provider state, and error bodies
never enter that operational projection. V2's `recent` is serialized content, not a message ID:
only its presence determines the retained-tail boolean, and its unavailable start-ID digest is
omitted. Lifecycle metadata, rather than streaming summary text, drives deduplication. V2 does not
report the V1 overflow boolean: its absence means unavailable and must never be recorded as `false`.
Unknown lifecycle variants, unexpected top-level fields, and missing or malformed required lifecycle
fields fail closed. Optional provider and usage payloads are not decoded or projected by this
observation lane. Compaction failure remains an observation; native execution settlement owns task
completion, so an answer or summary cannot bypass pending tools or verification repair. Automatic
compaction configuration and execution ordering remain native-runtime concerns; the historical
post-answer delay remains open until a reproducible native qualification identifies the cause.

**Keiko does not cap prompt tokens — owner decision (2026-11-11, #4346).** The envelope formerly
carried a cumulative prompt-token allowance (`budget.maxPromptTokens`, operator setting
`KEIKO_CODING_RUNTIME_MAX_PROMPT_TOKENS`, last default 2,000,000) that summed every prompt the
provider processed for the run. Every agent step re-sends the whole conversation, so that sum grows
quadratically with ordinary progress and any fixed allowance ends healthy long runs: the live Gemma
qualification (#3873, run `run-65084062444586162471229658028402064666`) hit the earlier 200,000 after
17 normal turns, and a customer run on a real repository failed "prompt allowance used up" at
2,000,000 while still progressing. The owner removed the allowance rather than raising it: Keiko does
not meter tokens on the operator's behalf, and cost control belongs to the operator-configured Model Gateway spend ceiling,
enforced only where an operator configures one. The removal covers every cumulative prompt quota in
the product: this envelope, the Chat tool turn (ADR-0129), governed agent runs (ADR-0125) and the CI
repair budget. A model call is still admitted only while the run's authority is live, unexpired and
unrevoked and, for a CI repair, its deadline remains (`admitModelCall`); the admission books no
tokens. Per-request context-window fitting, output limits, duration, tool-call and patch budgets are
unchanged. `KEIKO_CODING_RUNTIME_MAX_PROMPT_TOKENS` is no longer read; a legacy envelope or durable
record that still carries a well-formed `maxPromptTokens` validates and is ignored, a malformed one
is still refused. The closed failure code `prompt-allowance-exhausted` stays decodable for runs
stored before the removal and is never produced. Provider-reported usage, including discarded
attempts (`discardedAttemptUsage`, ADR-0003), is still recorded for the run's effort roll-up. A
better guard against a model that loops unnoticed is tracked in #4346; the refused-edit escalation
below already ends the known loop.
A slow self-hosted model (about 24 tokens/s, 1,600 to 4,400 mostly-reasoning completion tokens per
turn) turns a fixed 30-minute duration into a wall that ordinary multi-file tasks hit, so the
duration default was raised to 120 minutes and, on 2026-11-24, to the 480-minute maximum. The minted duration is reported body-free as `maxRuntimeMs` on
`coding-runtime.authority.minted`. Every other bound that must not be shorter than the run follows
the configured duration: the safe-activity projection retains a run's feed for the duration plus a
margin, and the OpenCode adapter bounds one submitted task's whole agent loop by the run's
`maxRuntimeMs`. Per-request provider deadlines (the gateway floors and the child's chunk watchdog)
are unchanged because they bound one model request, not the run.
Each adapter delegation has a fresh idempotency/replay
identity. Before every delegation, the BFF re-resolves live facts and rejects task, workspace,
project, branch, action/connector scope, budget, runtime source, or model source drift. Expiry,
delegation replay, stop, and takeover fail closed. Each Coding Workbench slot permits exactly one
active run; a concurrent start in the same slot returns `active-run-conflict` deterministically.
**Parallel Workbenches — owner decision (2026-12-12, ADR-0187).**
`KEIKO_PARALLEL_SESSION_LIMIT` remains 5 by default and 16 at maximum. Interactive requests name a
Workbench selection with `x-keiko-workbench-slot` or `?workbenchSlot=`. An unavailable selection
answers `409 WORKBENCH_SLOT_UNAVAILABLE`. A start persists the verified workspace identity and
the digests of the binding and canonical root, and subsequent operations re-prove that binding by
workspace id. The server routes capability and run-scoped requests by run identity. One local
implementation of the run-host port owns runtime authority, supervision and per-run evidence. The
Workbench keeps its selection and a serial admission lane. Reading an idle window allocates no
run controller. A new run owns its controller. One RunResolver supplies its browser operations,
content reads and retained record by run id. Coding History checks the requested task's starting or
executing run before completing it. A Jira input advances the originating run's revision after its
prompt is persisted. Process-wide startup recovery, orphan sweep and scheduled continuations use
the whole durable run ledger. Schedule controls use the live session owner or retained task even
when the open Workbenches have no execution capacity. Retained schedule counters settle a wake
only when the retained entry identifies the same run as its producer.
An interrupted run stays addressable by run id and holds no workspace lifecycle guard.
A Retry re-proves that run's workspace before launching its replacement.
An explicit Retry can close an available Workbench lane's Undo window as part of admission.
A scheduled continuation waits for the Undo window to end.
An Undo window holds no workspace against being read: selecting and re-verifying a task worktree
write only Keiko's own records and are admitted, so the task opens and the next message starts while Undo is
still offered. Every write of the worktree stays refused. Another Workbench can open such a task
but not continue it until the window ends; a new task it starts in that worktree leaves the Undo,
which refuses files changed since the turn. Selection transactions publish binding
changes after the workspace record and pointer are durable. A Local branch change invalidates
other selections of the same workspace in that transaction.
A retained Workbench PR description keeps its originating run's workspace proof and proposal
state. Review and apply recheck the exact description grant and keep the existing approval binding.
Grants for the same checkout and snapshot retain the producing run's mode and expiry independently.
Manual and scheduled continuations recover a verified draft through the shared run ledger when its
workspace, task, operator and Coding History conversation identify a unique source. A new
conversation starts with its own draft history.
The run host projects a native memory, process-count, or observation failure from its own
supervisor. It records that cause after a proven reap, including when Stop or takeover joins the
same reap. Shutdown waits for each active or preparing actor before closing MCP connections and
the durable stores. ADR-0187 records the platform-specific
accounting and enforcement rules.

**Default envelope widened — owner decision (2026-10-07, PR #3876; the duration default is superseded below).** Raising the duration
default widens the default Authority Envelope of every installation: four times the duration, and
with `expiresAt` a minted run capability that lives up to 120 minutes instead of 30. The owner
decided to ship 120 minutes for every installation, with `KEIKO_CODING_RUNTIME_MAX_DURATION_MINUTES`
as the operator's opt-down, and a run still fails closed at that bound. (The same decision raised the
prompt-token allowance tenfold; the allowance itself was removed on 2026-11-11, above.) Operators who
need a per-provider cost bound configure a Model Gateway spend ceiling.

**Longest duration and a loop-only tool-call bound — owner decision (2026-11-24).** Keiko runs on
the customer's own models, so a bound that ends healthy work protects nothing. A long analysis on a
self-hosted model reached the 256-call allowance and stopped unfinished; a long ordinary run makes
several hundred to more than a thousand tool calls. The owner decided that every new run gets the
longest supported duration (480 minutes, `DEFAULT_RUNTIME_MAX_DURATION_MINUTES` equals
`MAX_RUNTIME_MAX_DURATION_MINUTES`; the setting remains the operator's opt-down) and a 10,000-call
allowance that only a runaway loop reaches. Both bounds still fail the run's next delegation closed.

The same aggregate answers a budget question without spending: `delegationFits` says whether one
more delegation of a given usage would still fit the run's budget, for the same capability, run and
binding a delegation is admitted on, and reserves neither budget nor replay identity. Approved-skill
discovery (#3417) lists only the skills the remaining budget can serve by asking it; a skill's own
invocation still charges its one delegated read at the existing boundary. The server-approved skill
catalog is the single authority for which skills a run may invoke: it changes only by admitting a
whole next set as one snapshot with a new revision and digest, and a run's skill invocation is
refused once the catalog it discovered is no longer the one in force.

### D3 — Runtime state and failures are closed

The server-owned state vocabulary is exactly `unavailable`, `idle`, `starting`, `ready`, `running`,
`paused`, `awaiting-approval`, `stopping`, `succeeded`, `failed`, `cancelled`, `taken-over`, and
`recovery-required`. Legal transitions are an explicit total table; unknown states and implicit
self-transitions fail closed. Failure codes distinguish authority resolution, expiry, replay,
revocation, concurrency, and each drift axis without carrying raw process or model content.

The additive V2 interface guidance requires requested implementation to use actual edits and
verification, inspect observed failures and verify the repair without weakening assertions.
OpenCode owns that coding loop. A text-only native terminal turn is not semantic proof that
requested work happened (live qualification F29, #3873). Planning-only tasks and read-only answers
remain valid without invented edits or verification. This guidance does not introduce a keyword
classifier or execute model prose. Final qualification must independently prove the requested
read/edit/test journey. The configured addendum digest identifies Keiko's guidance separately from
the launch configuration digest.

**Verification is asked for up front, not nagged for at the end** (#4491). Each profile's own
instructions (the governed system prompt's "Verify" step and both addenda above) tell the model to
verify code changes before it reports them complete, that a change to documentation files alone
needs no check, and that an environment which prevents a check for a reason outside the task is
reported once with its exact cause and never retried in a loop. Keiko no longer dispatches a fixed,
generic "verification is not complete" request at the end of a run. Three facts replace it:

- A change needs a check only when it touched more than documentation. An applied edit carries the
  workspace-relative paths it changed (in memory only, read by the run's effort ledger, never logged,
  persisted or sent to the model) and `editNeedsVerification` (`codingRuntimeDocumentationPaths.ts`)
  decides. A file is documentation by its extension (`.md`, `.mdx`, `.markdown`, `.txt`,
  `.rst`, `.adoc`, `.asciidoc`, plus the extensionless `README`, `LICENSE`, `NOTICE`, `CHANGELOG`,
  `CONTRIBUTING` and `AUTHORS`) unless one of its directory segments, in any letter case, is a directory code or tests read
  (`CODE_READ_DIRECTORIES`: test, spec, resource, fixture, snapshot, mock, prompt, template and skill
  folders, plus `src`, `data`, `i18n`, `locales`, `.claude` and `.github`), because
  `src/test/resources/expected.txt` is a golden file and a prompt or skill `.md` is read by code. A
  conventional documentation name (`README`, `CHANGELOG`, `CONTRIBUTING`, `LICENSE`, `SECURITY` and
  similar) stays documentation under the broad segments (`src/foo/README.md`) but not under the
  strict test, fixture, resource, prompt, template, skill and mock ones. Folders that hold plain
  documentation (`app`, `lib`, `assets`, `public`, `static`) are not listed. A `docs/` folder is deliberately not enough on its own, because
  `docs/conf.py` or an example source file in it is code a check covers, and a CMake list and a pip
  requirements or constraints `.txt` are build input. An edit that names no path reads as code.
  A documentation-only edit demands no verification and leaves earlier check results standing; a run
  that changed documentation alone settles `succeeded`, and its `coding-runtime.run.verification-continuation`
  line says `skipped` with `skipReason: docs-only`.
- At most one automatic continuation per run (`VERIFICATION_CONTINUATION_MAX` is 1), and only when,
  after the run's last code change, a check actually ran and failed and the model ended its turn
  without a passing one. The continuation names that fact and nothing else of the run (which check
  and how many steps failed or timed out, from the governed verifier's closed result or a counted
  shell check; a denied, cancelled or resource-exceeded step never ran to a verdict, is carried
  apart as the summary's `notRunCount`, and makes a summary with no other failure a check that
  could not start)
  and asks to repair the cause and rerun that check, or to state exactly why it cannot. The task is
  scoped to the person's work (U-38): a check Keiko did not see pass at the run's baseline may have
  been red before the run, and repairing an unrelated pre-existing failure is scope creep. The
  continuation therefore tells the model to repair only a failure its own changes caused or the
  person's task asks it to fix, and otherwise to leave every file alone and state once that the
  failure is pre-existing. Keiko cannot decide this deterministically without running the check on
  the unmodified tree (a second verification subsystem) or reading the task text, so the decision
  stays with the model under that instruction. A run that ends with the check still red after that
  one continuation and no code change since (the edit revision at the continuation's dispatch equals
  the revision at settlement) keeps the `check-failed` gap and adds the closed
  `verificationGapDetail: unchanged-after-continuation` (snapshot column `verification_gap_detail`,
  schema version 86; `coding-runtime.run.settled` carries it too). The Workbench's run status says
  so in one sentence: the check is still failing, this run did not change it after Keiko asked, it
  may have failed before the run, and the requested changes stay in the workspace. It never says
  green. It never
  runs when no check ran at all (`no-failed-check`), when a check could not start or was refused or
  blocked (`blocked`, any `CODING_VERIFICATION_BLOCKED_REASONS` member; a check whose script file Windows refused stops only
  its own repair, not that of another check that failed, #4931), when the run's tool-call or
  patch budget refused a delegation (`budget-exhausted`; the budget refusal tells the model to
  finish and report, so a request to verify would contradict it) or when the run already continued
  once (`already-continued`). Each of these decisions is logged as `state: skipped` with its closed
  `skipReason`, so a support analysis sees why no continuation ran.
- A run that changed code and ends without a passing check after its last change settles `failed`
  with `verification-not-evidenced` (the change kept) unless its only gap is that no check ran at
  all (owner decision 2026-11-28): that run, the gap `no-check-run`, keeps the outcome its turn
  reported (`succeeded` stays `succeeded`), carries no failure code, and records the gap body-free as
  the `not-evidenced` continuation line; its task still hands the verification debt to the next
  follow-up. The next actor inherits the outstanding check by the predecessor's run ID. The
  same-process handoff follows the predecessor's retained snapshot across Workbenches and is
  removed with that snapshot. Recovery carries forward an unpaid obligation from either the
  interrupted run's own code changes or its predecessor. An explicit Retry follows its proven
  recovery predecessor even when the request omits
  the conversation ID. A passing check clears the obligation. A different task or fork on the same
  checkout keeps its own verification state. The other gaps settle `failed` as above, and the settlement carries the concrete gap as
  the closed `verificationGap`: `check-failed`, `check-not-started` or `budget-exhausted` (a stored
  row of an older Keiko may still carry `no-check-run`, so the value and its column constraint
  stay), decided with the most concrete fact first: `check-failed`, then
  `check-not-started`, then `budget-exhausted`, then `no-check-run`. A failed check stays the gap when the
  budget ran out afterwards; the continuation is still skipped for the budget. The gap rides the snapshot
  (persisted by the snapshot store's `verification_gap` column, schema version 83), the `status`
  frame, `coding-runtime.run.settled` and the `not-evidenced` continuation line. Without a blocker,
  `coding-runtime.run.settled` classifies such a run `errorKind=validation-failed`, not `internal`:
  the gap is the run's verdict, not a Keiko fault. A blocked check keeps its classification. The Workbench shows
  such a run as the ordinary failed run ("Coding run failed") with one plain sentence that ends with
  what the person can do, in place of the error report. The "Changes not checked" title and the
  "Run the check now" button (de: "Prüfung nachholen") no longer exist (owner decision 2026-11-28);
  an older stored `no-check-run` row renders the same ordinary failed run with its sentence.
- A successful turn can include a request for checks that the environment refused. Each
  summary belongs to its verifier, package directory, target and workspace revision. Native
  shell checks bind the working directory and command scope. A full check of the same script
  or runner can replace an earlier failure with or without a single `CI=1` or `CI=true` prefix,
  including through `env`. The npm test shorthands name one script. A different package, selector,
  coverage option, environment setting or compound line keeps its own target. Unknown scope
  requires the exact command. Keiko's own check and the shell share one target only when the
  shell line is the plain call of the project script that Keiko's check of that kind runs, in the
  run's own directory. That stays so after the script was rewritten: the edit already made every
  earlier result stale, and an identity that followed the script's content would leave a failure
  behind that no later pass could answer. Such a result is logged as
  `coding-runtime.verification` with `state: "shared-target"`. The check summary carries
  `scriptChanged: true` when a relevant package script definition on disk at settlement differs
  from the run's initial snapshot. The observation can cover the named script, its pre and post
  scripts and scripts it calls, each in its resolved package folder. One reader
  (`packageScriptCalls`) examines shell lines and script definitions. A runner receipt can identify
  completed lifecycle phases. An implicit phase stays uncertain when its execution depends on
  package manager settings the result does not establish. The observation describes
  the two workspace snapshots and leaves execution-time contents and authorship unverified. It
  changes no verdict and no verification debt. Where the package is not known (one chosen by name or with
  `--workspaces`, a folder that does not exist, lies outside the workspace or has to be expanded by
  the shell, a search that hit its bound), or where words may be a call or only an argument
  (`npm test -- -t "npm run lint"`), it is never taken for the package around it: the summary claims nothing and
  `coding-runtime.verification` records `state: "script-unknown"`; a change is `script-changed`. The
  reading runs in the server's one thread and is bounded: a line or script above 8,192 characters, a
  command whose programs would read its words too often, and what goes beyond 65,536 characters and
  compared names in one comparison are not known either, unless another script proves a change. Only a current result replaces a measured failure. Keiko keeps
  that identity as a private digest through settlement, including for checks credited to the
  same command. A later edit invalidates earlier evidence, including a check still executing at the time. At settlement
  Keiko reports at most one current measured summary per verifier. A pass for a different target
  cannot erase a failed or stale check. The individual cards remain in the history. A terminal
  status read supplies those results to the status line and run information even after a
  stream interruption or event eviction. Without that evidence, including after server
  restart, the line reports only completion. Run details classify the individual events the
  same way. A denial with no executed checks reads "Not run". An interrupted check without
  a verdict reads "Incomplete". These summaries describe check attempts. Only server
  settlement decides whether the latest change has been verified.

A turn Keiko dispatches itself (the one verification continuation above and the delivery
continuation) is never shown as the person's own message. Its runtime message carries the closed
origin metadata (`keikoTurnOriginV1`: `verification-continuation` or `delivery-continuation`); the
transcript projection reads it from that metadata alone, never from the text, and hands the UI the
closed message origin `keiko`, which the timeline and the Coding History transcript render as a
collapsed note labelled "Keiko" (de: "Hinweis von Keiko").

**A run whose edits keep being refused settles instead of looping** (F5 of the live Gemma
qualification, #3873). A run whose workspace had no connected Workbench logged eleven
`coding-runtime.edit.refused` lines with `NO_ACTIVE_SESSION` until the operator stopped it: nothing
above the edit port counted the refusals, and the model resent an edit no change of its own could
make apply. Each run's tool facade now reports every applied or refused governed edit, as the model
received it, to the orchestrator, which counts the run's refusals since its last applied edit,
whatever their closed reason codes. (The first version counted refusals with the same code and
restarted on any other; a model that alternated two refusals — an edit that does not match, a stale
re-read, an edit that does not match again — repeated no code, was never bounded and spent the whole
prompt allowance of that time: PR #3876 review.) Other tool calls between two refused edits do not interrupt the
streak — re-reading the file is exactly what the refusal guidance asks for — while an applied edit
ends it. A human's rejection of a change in its review is a decision, never a refusal (ADR-0124 D6),
and an edit whose preparation was cancelled says nothing about the edit: neither counts. Refusals
that land while an operator has the run paused are not counted. Two counts run over the streak. The
refusals the model cannot repair by changing its edit — no connected Workbench editor
(`NO_ACTIVE_SESSION`, `NO_ACTIVE_BRIDGE`), lost workspace access, a denied path or policy
(`OUT_OF_SCOPE`, `POLICY_DENIED`, `APPROVAL_REQUIRED`), a buffer only the operator can save, an
editor or transport fault, and an edit the port refused while preparing it for a cause the model
cannot change (below) — settle the run `failed` with `edits-blocked` once three of them stand in the
streak (`UNREPAIRABLE_EDIT_REFUSAL_BOUND`). Every counted refusal contributes to the second bound: an edit that
does not apply (`INVALID_EDITS`), a stale base (`CONTENT_HASH_MISMATCH`, `VERSION_MISMATCH`), a
missing precondition, an invalid changeset, or a refusal that carried no closed code keeps its
guidance, and fifteen refusals of any kind in the streak (six until the 2026-11-24 owner decision)
settle the run with `edit-retries-exhausted` (`REPAIRABLE_EDIT_REFUSAL_BOUND`). A refusal that meets
both bounds at once is named by the unrepairable one: three refusals the environment dictated say
more than fifteen of any kind.

A write refusal with verified unchanged or fully restored files
(`EDIT_WRITE_NOT_APPLIED` or `EDIT_WRITE_ROLLED_BACK`) remains visible to the person and model.
A confirmed sharing lock neither consumes nor clears a refusal streak. Other filesystem failures
count toward the ordinary refusal bound. A fault while preparing a Windows publication records
that no changes were applied and retains the original diagnostic. A pending cleanup is reported
separately. The lease preserves the previous mutation outcome and a later edit requires its own
admission.

A Windows replacement changeset that deletes a file and creates a descendant, or deletes a
descendant and creates its ancestor as a file, is refused before materialization reads or writes.
The same rule applies to the source and destination of a rename. Keiko reports
`EDIT_WRITE_NOT_APPLIED` with the path-conflict evidence and asks the model to split the change
into two edits. This keeps directory creation outside the original-file rollback.

For a Windows sharing refusal proved by a same-name probe, Keiko may retry the same edit
for up to two seconds from the first attempt. Only the wait between synchronous attempts
is asynchronous. No retry follows a pending cleanup, incomplete restoration or ambiguous
rename. Each attempt rechecks the original live claim, root, buffers and file contents.
A Stop interrupts the wait. No approval or authority deadline is extended.

Windows recovery flushes the private reservation before creating a second name. The same
SQLite transaction claim serializes recovery and publication across Keiko processes. Keiko commits
the receipt for a completed batch before discarding any retained original. If publication or
restoration ends before that commit, a retained original that is the only copy stays available for
review, with one exception: where a change of exactly one existing file has no receipt and its record proves the
publication, the sweep removes it as the committed edit would have
(ADR-0006 D4). Cleanup proves the recorded name and identity using the receipt, independently of any later
changes at the original path. It can remove an extra link to a live file while the live name still
points to that same file. Only a remaining link to the live file blocks a later read or write.
Startup, a later read or write, and the asynchronous run-end sweep apply the same rule. The Activity
Log carries counts and failure categories. The authenticated Workbench presentation names the
retained original, with its folder, when restoration is incomplete. On Windows it also names a
temporary file that blocks access. On other systems such a file beside a restored one is counted.

An incomplete rollback requires review after the first occurrence. The editor sends the same
typed outcome through a reviewed mutation lease as on a direct write. The run invalidates its
check evidence and stops with `edits-blocked`. A subsequent success cannot reset this condition.
A pending Undo hold does not delay this stop. Cleanup still requires its own proof.

`EDIT_PREPARE_FAILED` is classified by its cause, not by its code alone: the edit port gives the
facade the closed step that refused the edit before the editor route saw it and, for a failed
governed read of a file the edit names, the closed read reason, and the facade reports both beside
the code — never to the model. Only an invalid changeset (`changeset-invalid`) is the model's own
input. A lost workspace, a guard or producer binding that no longer holds, an editor context or
mutation lease that could not be had, and a read that did not answer (not text, too large, denied, an
unavailable workspace) are conditions no edit the model writes changes. The escalation writes one
`coding-runtime.run.refusal-escalated` line: `reasonCode` is the latest refusal's closed code;
`refusalClass`, `consecutiveCount`, `bound` and `failureCode` describe the count that met its bound
(`unrepairable` at three for `edits-blocked` or one for incomplete rollback, `repairable`
at fifteen for `edit-retries-exhausted`);
`refusalCount` and `unrepairableCount` carry both counts; and `prepareCause` and `readReason` are the
latest refusal's closed words when it had them. The run then settles through the same path as a
failed turn, its runtime stopped and its changes kept in the task workspace, and
`coding-runtime.run.settled` carries the cause with `failureBasis: "refusal-escalation"` and
`refusalReasonCode`. The bounds are fixed: every refused attempt resends the run's growing context,
so a loop spends tokens and time on nothing.

**A used-up budget ends a run that goes on asking** (#4905). A budget does not refill within a run.
Fifteen refusals in a row for a used-up tool-call, patch or CI repair budget, with no admitted call
between, settle the run `failed` with `authority-budget-exceeded`; the escalation line carries
`refusalClass: budget-exhausted`. A repair refusal for another cause does not count.

**A pause holds a run's calls; it never fails them** (#4698 R10). A model call or a governed tool
call that reaches a paused run waits at one place, the run authority's pause hold, and books
nothing while it waits. Resume lets it through the ordinary admission; Stop or any other exit from
the pause makes that admission refuse it; a caller that leaves ends its wait. A pause is the
person's choice, so it is never counted as a failed turn. A pause does not use up the run's working
time: every limit of the run's duration moves by the time it was paused, at most 24 hours in all, and
grants no further action or budget. A tool's wait for a person's decision, such as script trust, stops
the same clock; work of the run that goes on beside it is not counted for that time either, within
the same upper limit and the same call budgets. The runtime limit of a CI repair, which follow-up
runs share, still counts wall time. The hold ends when the run's time limit, moved so, runs out. Every runtime-side bound
on a call the pause may hold (the generated tool clients, the policy and approval asks, OpenCode's
provider header wait) outlasts the longest hold through one rule, `outlastingPauseHold`, so the
server and never the client ends a held call.

The hold is ONE gate per run (`CodingRunPauseGate`, owned by the run authority and woken by every
state change). Every new unit of the run's work passes it before it takes any resource: a model
call at the gateway, a governed tool call at the tool facade, and every relayed MCP `tools/call`
(managed or configured server) at the relay route. A call enters before its body is buffered;
while the run is paused at most `CODING_RUN_PAUSE_GATE_MAX_CALLS` calls hold a place there, and one
more waits for a place with its body unread. The gate never answers busy, so no model or policy
reads its bound as a denial; the generated plugin clients read any other busy answer (429) through
one shared reader that waits its `Retry-After` and asks again. A retry is the same call: the busy
answer hands the call its gate generation (`x-keiko-call-generation`), the reader carries it into
every retry, and the gate places the retry under that generation, so a replaced task's retry that
arrives after the replacement took over is ended like its first attempt; a generation the gate
never handed out is retired. The reader sends a retry only while the caller's signal is open and,
for a V2 governed tool and its ask, while the invocation is still open. Keiko's loopback listeners
(the runtime loopback and the UI listener) receive under one rule, `applyRequestReceiveDeadline` in
`runtime-loopback.ts`, in place of Node's `requestTimeout`: a request is received whole within 30 s
of its arrival or answered 408 and closed, and headers keep Node's 10 s. While a call waits for its
gate place with its body unread, the gate holds that deadline (`holdRequestReceiveDeadline`) for at
most `CODING_RUN_PAUSE_RECEIVE_HOLD_MAX_CALLS` (32) calls per run; a call beyond that waits under the
ordinary deadline, never refused. For a gateway call one hold spans every wait before its body
is read, its gate place and its gateway slot alike. The hold ends with those waits (Resume, Stop,
the run gone, its deadline or the caller leaving), and the request then gets a fresh 30 s to be
received. A call whose run ends while it waits is answered only once its caller leaves, so a Stop
interrupts it rather than failing it. A call a
replacement retired ends without a place and reads no body. A gateway call that waited for its place
met the pause and passes the whole admission again; a pause that begins again while it retakes its
gateway slot holds it again; and its waits end when its run ends. Because a retry is the same
call, a busy answer is not a tool outcome: the tool facade settles no Workbench row for it, and the
call's one terminal outcome comes from the attempt that is answered (or from the run's end).
A held model call gives its gateway slot back while it waits, takes one again when it may go on
(in arrival order as slots free, never answered busy), and passes the whole admission again (run,
live gateway profile, continuation route). A pause that begins while a model call is already in
flight (a provider retry, a wait for provider admission) holds each later physical provider send
through the gateway's `sendGate`, read from the same pass: the route's backstop deadline stands
still and the gateway slot goes to other runs' calls while the send is held. Only new work waits:
once read, a native read's later packets and every MCP message other than `tools/call` pass at
once, so settlement and cancellation keep flowing. While the paused run's main places are all
taken, a request that declares a body of at most `CODING_RUN_PAUSE_LIFECYCLE_MAX_BYTES` is read in
a separate lane of `CODING_RUN_PAUSE_LIFECYCLE_MAX_CALLS` places and classified there: one that only
settles earlier work (an MCP cancel, a native read packet) goes on at once and never waits for
Resume; one that starts work keeps its read body counted until a main place takes it over, in one
of `CODING_RUN_PAUSE_READ_WAIT_MAX_CALLS` read-body places when one is free (so the lane stays free
for settling messages) and in its lane place otherwise. Any other request waits, unread, for a main
place. A paused run therefore buffers at most the main bound of bodies and the lane and read-body
bounds of small bodies of at most `CODING_RUN_PAUSE_LIFECYCLE_MAX_BYTES` each. A freed
place goes to exactly one waiting call, the longest waiting first, in the same step that records it
on that call, so a release racing the hand-over gives the place back; the time a call waited for its
place counts as held time. A pause that ends without Resume first lets the
stopping runtime's own abort end the call, then answers it with the closed code
`CODING_RUN_PAUSE_ENDED`, which the plugin clients read as an interruption. Time the gate held a
call travels with it: a governed ask's runtime stamp and a Web Search grant are moved on by exactly
that time, and the approval window itself still starts at admission. A follow-up that replaces a
paused task keeps the predecessor's calls held until the predecessor's turn is terminal, then ends
every call that entered until that moment, before the replacement is submitted; a refused
replacement returns the run to its pause. Each hold leaves one body-free
`coding-runtime.pause-hold` line (call kind, outcome, held time).

**Relayed work asks the run's authority, and ends with it** (#4698 review). An MCP relay binding
stays registered until the runtime is disposed, so neither the binding nor a call that met no
pause proves the run still stands behind the work. The run authority answers ONE liveness rule
(`watchRun`, `CodingRunLivenessWatches`): a relayed `tools/call` is dispatched only while its run
admits new work (running or awaiting a decision, within its time limit, still this authority's
run), checked after any wait at the gate, and is bound from then on to a signal that ends it once
the run no longer holds its authority (Stop, a terminal state, the run released, its time limit;
a pause holds it). A session's event stream (GET) opens only while the run holds its authority and
ends with it. Protocol cleanup (a cancel, any message other than `tools/call`, a session DELETE)
stays independent of that rule. A refused invocation records `run-not-live` on
`coding-runtime.mcp-relay`; a relay without run authorities refuses it as `binding-revoked`.

**A paused run says what it is waiting for.** `paused` covers two different situations and the
operator has to be able to tell them apart, so the snapshot carries an optional `pauseReason` from a
closed vocabulary. Absent means an operator paused the run from the Workbench, which is what
`paused` meant before. A value names a decision only a local human can make, which a governed tool
has met and is waiting in place for; the run returns to `running` when that wait settles, either
way, because the tool then retries the effect or hands the model its refusal.

Such a decision is deliberately NOT an Authority Envelope approval and does not enter the
`awaiting-approval` plane. The first member, `workspace-script-trust`, is the ADR-0147 D3
package-script grant: a durable workspace record, not a one-use action authority, asked in Ask for
approval and Supervised workspace only. In Full access (`autonomous-delivery`) the validated
Authority Envelope already covers file and command work inside the run's own workspace, so the
verification runner admits the run's own root under the `autonomous-envelope` basis and the tool
never waits (owner decision, 2026-11-02; ADR-0147 D3). Routing the decision through the approval
plane would mint the wrong artifact and, in `governed-assist`, collapse that mode's separate
per-command approval into a workspace trust grant. The wait a governed tool may hold for such a decision is bounded by the governed tool
invocation's own lifetime, so the tool always answers with its own closed refusal rather than an
opaque expiry; a decision that outlives a single tool call leaves the run to report a truthful
failure rather than a silent success.

**An issue-bound delivery run may not report a delivery it cannot evidence.** A GitHub issue linked
in a Workbench prompt supplies validated, untrusted task context but does not itself request a
commit, push, or pull request. The server still checks the preview digest and active repository,
then attaches the issue text and retains its content-free context identity for retries and history
continuations, without creating a delivery obligation. Workbench prompts use this general agent
conversation path, including natural-language requests to commit or open a PR: native OpenCode
executes the requested tools under the same authority; commit, push, and PR tool outcomes retain
their existing receipt checks. Turn completion is not a commit/push/PR claim. The browser does not infer a
structured workflow from free text. A caller explicitly selecting the structured API
`issuePurpose: "delivery"` retains the delivery binding and settles `succeeded` only when durable server-owned evidence
says something was delivered — a successful verified-commit receipt, or a draft delivery record in a
phase that means an artifact exists. The record of an ATTEMPT is not evidence: a commit proposal
refused for want of verification, a push still awaiting approval, and a delivery in recovery all
persist records while delivering nothing. Without evidence the run settles `failed` with
`delivery-not-evidenced`. Ad-hoc runs are exempt, because one legitimately ends with no commit and
inferring delivery intent from free text would turn honest successes into false failures.

**A run on its base branch makes its own task branch (owner decision, 2026-10-31, #3907).** A
Local checkout of `main` or `dev` starts with a task branch equal to its base branch, so the governed
commit is blocked `protected-branch` and a draft delivery would refuse `head-equals-base`. Standalone
OpenCode solves that with `git checkout -b`; Keiko keeps the shell's branch writes reserved
(`RESERVED_GIT_SUBCOMMANDS`) and gives the model one governed tool instead: `keiko_git_branch`
(`keiko.git.branch`, input `{ name }`). `RuntimeGitService.branch` (`runtimeGitBranch.ts`) drives
Keiko's Git kernel twice through `executeGovernedMutation`, the live snapshot, preflight, policy
pack, hardened adapter and evidence ledger of the Git Client's own branch actions: `branch-create` at
the run's current commit, then `branch-switch`; uncommitted changes carry over. It refuses, with a
closed reason on the result and on the `git.runtime-action` line (`phase: branch`), an invalid name
(`isSafeGitRefName`, no leading `-`), a protected name (`dev`, `main`, the default pack's patterns),
an existing branch at another commit or the branch the run stands on (`branch-exists`; a branch at
exactly the current commit is only switched to, which makes a retried step idempotent), a run that
is not on its base branch (`not-on-base`), a workspace that is not a Local checkout
(`not-local-checkout`, which includes managed worktrees and a service composed without the
workspace port) and a checkout with executable Git filters (`executable-filters`), and it reports
the kernel's own policy and preflight blocks (`policy-block`, `preflight-block`,
`authority-denied`). In a repository with no commit yet the branch is created from the unborn HEAD by
re-pointing HEAD at it (no start commit, no object written, #4491); the other refusals apply unchanged. The authority is the facade's alone: Full access creates the branch inside the
validated envelope; Supervised workspace and Ask for approval ask the operator before the branch
is created, on the governed ask lane of `git-fetch`/`git-pull` (action `git-branch`,
`command-execution`, risk `medium`). The ask names the action, not the name: the approval is bound
to `branch:<sha256 of the exact name>`, so it authorizes that one name and no other, and the name is
never in the approval record or the log. Approving a name the card does not show is bounded by what
the step can do at all: a new local branch at the run's current commit, never a protected or
existing name, never a remote, with the base branch unchanged; the name reaches the model in the
tool result. The Authority Envelope stays immutable. What
changes is recorded server-side, only after Keiko's own successful switch, in three places that move
together and undo each other: the run's Git delivery authority projection follows the run to the new
branch with the base unchanged (`rebindGitDeliveryBranch`), the per-run record
(`governedTaskBranches.ts`, bounded to 256 runs, modelled on `governedSyncHeads.ts`) states that this
run stands on that branch, and the Local checkout's workspace instance takes the branch as its task
branch and keeps the old one as its base (`adoptTaskBranch`; a re-selection of the same branch keeps
that base). `trustedBranchMatches` accepts the live instance only through that record, for that run,
that workspace and that base, and from then on never again through the envelope's own branch;
`resolveVerifiedCommitContext` reads both refs from the record, the one seam commit, push, pull
request and CI share. Once all three moved, the run's Coding History task takes the branch too
(`followTaskBranch`, logged as `coding-runtime.history` `updated` with `branchChanged`, never the
name): a task's next message is admitted only on the branch its record names, so a record left on
the base refused every follow-up of a run that made its own task branch (#4491). That step cannot
refuse and needs no undo; the Workbench reads the workspace again when the run settles, so the
branch control names the new branch. If the run cannot adopt the branch, the checkout is switched back to the base
branch and the result is `rebind-failed`; when the kernel cannot switch it back, the result is
`recovery-required` (`execution-uncertain`), never a restored checkout, whether the adoption was
refused or threw and whether the switch back failed or threw; an adoption that threw stays the
logged primary failure, and a Local checkout record that could not be verified as active again goes
back on its base branch. One task-branch step of a run runs at a time: a concurrent call
waits, then reads the live context and head and is refused as `not-on-base`. Open stage and commit proposals, the verification and
draft-delivery proposals are invalidated after a switch. A commit blocked as `protected-branch`
therefore now tells the model to create a task branch with `keiko_git_branch` and commit again; the
operator report remains the fallback when that tool refuses too.

**A run with no issue binding delivers by pushing its own task branch (owner decision,
2026-10-30).** The Coding Workbench works without any issue binding; the binding is a legacy
leftover and is not a delivery precondition. The draft delivery context of such a run resolves like
any other, and `keiko_git_push` proposes pushing the run's verified commit to its own task branch on
`origin`, which may be any Git remote. The proposal is redeemed with `keiko_git_execute`
(`kind: push`) under the existing delivery approval plane (ADR-0085 D1b); protected targets stay
blocked and a force push is never constructed. A pull request never depends on an issue
(ADR-0086 D13): on a verified GitHub origin `keiko_pull_request` opens a draft pull request from
the task branch with no closing line, and an accepted issue only links it; on any other remote it
refuses with `github-origin-required`. Every refusal of the delivery controller is
now written as a `git.draft-delivery` line (`phase: refused`, a closed `reason`, `errorKind`,
the run's correlation id), and the coding tool facade forwards the complete
`CODING_RUNTIME_DELIVERY_UNAVAILABLE_REASONS` vocabulary, including `repository-required`,
`remote-required`, `github-origin-required`, `github-connection-required` (a first push whose GitHub
server is no longer connected) and `issue-binding-required` (the CI observation of a
pull request opened without an issue), with guidance text for the delivery action, so the
model learns the true cause instead of inventing one ("remote inaccessible", live lab 2026-10-30).

**Under Full access, a run that stops one step short is given a bounded continuation first**
(PR #3452, 2026-09-11). In `autonomous-delivery` the operator's accepted Authority Envelope
authorizes delivery without a per-action approval (D4). When an issue-bound run's model ends a turn normally while no delivery is
evidenced, the orchestrator dispatches a fixed, server-authored continuation into the live session
instead of settling — at most `DELIVERY_CONTINUATION_MAX` (2) times per run, each logged as
`coding-runtime.run.delivery-continued`. The turn carries the origin `delivery-continuation`, so it
renders as a Keiko note and never as the person's own message (#4491). The continuation restates only the accepted task's
delivery goal; every effect still goes through the governed tools and nothing widens authority. A
continuation the orchestrator does not send — `coding-runtime.run.delivery-continuation-refused`
with `reason` `dispatch-threw` (with its `errorKind`), `dispatch-refused`, or
`evidence-unreadable` — an exhausted budget, a failed or cancelled turn, and every supervised or ask
run settle exactly as above, and the `delivery-unevidenced` line names how many continuations the
run had. Two outcomes fail safe instead of guessing. Delivery evidence that cannot be read when the
run settles is logged as `coding-runtime.run.delivery-evidence-unreadable` (with its `errorKind`)
and settles the run `recovery-required` rather than `completed` or `delivery-not-evidenced`,
because neither can be established. A continuation whose run an operator stopped or took over while
the dispatch was in flight is abandoned with `reason` `run-superseded`: the run keeps the outcome
the operator's action decided (a stop settles `cancelled`), and the continuation count is
discarded with the run.

**A failed run names the bound or model-call cause that ended it** (F9 of the live Gemma
qualification, #3873). A failed task outcome carries no cause of its own, and settling every one as
`runtime-failed` told an operator "internal error" for runs that had only reached a bound: run
`run-65084062444586162471229658028402064666` used up the prompt allowance of that time (removed
2026-11-11, D2), and run
`run-272120967981827964065820685403290179367` reached its 30-minute envelope with a model call in
flight (`coding-sidecar.gateway.outcome` `cancelled`, `cancellationCause=run-stopped`). At
settlement the orchestrator reads, before it stops the runtime, the facts the owning layers hold:
the runtime authority answers whether the run's time limit ran out (`maxRuntimeMs` after minting or `expiresAt`,
whichever comes first, or the CI repair's own `deadline-exhausted`, which counts the same
`maxRuntimeMs` over the repair), and the control plane's event
hub keeps the closed cause the coding sidecar gateway reported for the run's most recent failed
model call until a later call of the run is answered, with the gateway's own fact that the provider
could not serve that call. In that order, the run settles `envelope-duration-exhausted`, `output-exhausted-repeated` (the gateway's `output-exhausted`, which
ends a run only after the gateway's one steered repair or the runtime's retries exhausted the budget
again), `output-limit-reached` (the gateway itself ended the call at its output bound, a reasoning or
answer stream past its byte bound or a finished answer past the budget, so no repair preceded it; a
finished answer that still exceeds the budget after the gateway's repair ran is the model exhausting
its output again and settles `output-exhausted-repeated`; the cut is kept as the run's last failed call and never counts as an answer), `provider-unavailable`, or `model-turn-failed` (any other failed-call cause, which the
failed turn's own frame names), and `runtime-failed` (the runtime crashed or failed internally) only
when no such cause is on record. `provider-unavailable` is the provider that could not be reached,
stopped answering, or stayed down: the gateway's `stream-incomplete` (a timeout, a refused or
dropped connection, a stream that broke before the answer completed or carried a damaged data line),
or its `provider-failed`
together with the gateway's fact that the call ended on a retryable provider status (408, 429, 5xx),
a rate limit or an open breaker once its outage window had passed (F10). That fact is positively
identified from the error — `provider-failed` alone still names a provider that rejected the turn,
so a 4xx, a refused credential or a configuration error settles `model-turn-failed` — and it is
published beside the cause, never in the public failure frame: the gateway's
`coding-sidecar.gateway.turn-failed` line carries `providerUnavailable` when it holds, so the
settlement can be traced to the call it read. The streamed path no longer files every gateway error
it has no rule for under `stream-incomplete`: a configuration or egress refusal, an unknown model or
a refused credential is `provider-failed` there as on the buffered path (and, being no outage, is
final for the runtime), so it can no longer settle a run "nothing was rejected, check that the
gateway is running" (PR #3876 review). A run whose refused edits escalated (above) comes before all
of these facts: it settles `edits-blocked` or `edit-retries-exhausted` whatever its last model call
reported. It settles so whatever the stopped runtime's terminal result reports as well: the
escalation is Keiko's own decision to end the run, and a runtime stopped mid-turn reports
`cancelled`; only a runtime that did not stop puts the run into `recovery-required` (F26, #3873 live
qualification). A run that is stopped settles `cancelled`, as before. The Workbench says the run was
stopped and that nothing failed, and never who stopped it: the operator's Stop and `shutdown()` —
which ends the live run when the server goes away (an update, a restart, a machine shutdown) — take
the same stop path, so the settled snapshot and its terminal status event are identical, and only
`coding-runtime.run.shutdown` in the server's Activity Log names a shutdown. An earlier text claimed
"You stopped this run" for every `cancelled` run, which blamed the operator for a restart (#3873
review). Nothing is read from OpenCode's error text. `coding-runtime.run.settled` records the cause
with `failureBasis` (`envelope-duration`, `model-call-failure`,
`no-model-call-failure`, or `refusal-escalation` for an escalated run) and `modelCallFailure` (a
`provider-unavailable` run that ended on a retryable status names `provider-failed` there), and an
error class that matches it instead of `internal`.

**A settled run carries its effort roll-up** (#3873), so one line answers how many model turns and
tool calls the run made and where its time went. `coding-runtime.run.settled` adds counts and
durations only, each counted in process where it is observed: `wallDurationMs` (creation to
settlement); `modelTurnCount`, `modelDurationMs` and `promptTokensTotal` at the run's model-gateway
capability, where the sidecar gateway reserves a call's prompt estimate immediately before dispatch
and settles it once the provider answered or failed (the admitted reservation answers an opaque call
identity and the settlement names it, so a call is timed from its own reservation and never from
another call's of the same size: pairing by reservation size alone measured a released call and an
answered one from each other's start, PR #3876 review; a released reservation is no call, and a
settled count equal to the reserved estimate may be that estimate, so `promptTokensTotal` is a
lower bound of provider-reported prompt tokens, never an estimate); `toolInvocationCount`,
`workspaceReadCount`, `editCount` and `editRefusedCount` at the run's tool facade, which reports each
answered call's closed action and status (a malformed edit is a refused edit); and
`verificationCount`, `operatorDecisionCount` (an approval decided, or a decision wait that settled
`accepted` or `denied`) and `operatorWaitMs` (time awaiting an approval or paused on a decision) in
the orchestrator. A count nothing was observed for is 0; a run this process did not start carries
`wallDurationMs` alone. Completion tokens are not rolled up: the gateway's run evidence carries a
completion count without saying whether the provider reported it or it was estimated from output
bytes, and the roll-up never presents an estimate as a provider count.

On the direct profile, OpenCode itself handles questions and the managed MCP aliases offered
to that run. Their committed successful, failed and denied calls enter the same tool accounting by
message and call identity as native completions. A repeated history read adds no call. A
permission request alone adds no completion. A committed permission rejection counts as a
denied call even if no local policy request preceded it. It reports no mutation or successful
execution. Generated Keiko tools still report through the
facade exactly once. Counting a call neither approves it nor reserves a second budget slot.

The runtime adapter port accepts only the opaque authority reference, immutable execution binding,
and closed runtime/model sources. Launch paths, argv, environment, endpoint, and credentials are
adapter-internal server concerns deliberately excluded from the public contract.

### D4 — Runtime confinement, transport, and durable evidence remain server-owned

Long-lived managed runtimes execute only inside the active task-workspace confinement boundary and
communicate with the BFF over authenticated loopback IPC. Runtime permission observations are never
authority: filesystem, command, network, connector and delivery effects must remain inside
Keiko's accepted workspace, authority and evidence boundaries. The native OpenCode service owns
planning, context and the coding loop. Preserve its original tool implementations where supported
native hooks plus the process boundary can enforce those contracts; a mapped Keiko tool is an
integration mechanism, not a requirement to replace every native executor. Production currently
continues to deny native workspace effect tools while these boundaries are being qualified.

V2 mapped tools share one supported plugin setup and declare canonical structured outputs beside
their existing model-facing content. Native Code Mode reuses its outer invocation context for
inner calls, so the adapter captures a distinct bounded identity for each inner invocation before
permission or effect IO. Permission proof, effect request and idempotency use that same identity;
direct invocation identities remain unchanged. Completed-parent and supported Scope disposal
checks reject late calls. Native cancellation does not guarantee an `execute.after` hook; current
server authority and budget checks remain mandatory for every request. Code Mode activation still
requires the exact native execute advertisement, permission, network and lifecycle contracts;
the default direct profile retains `codemode: false`. The captured Code Mode profile registers
the same governed inner tools with `codemode: true` and explicitly permits original `execute`.
Its generated source cache is immutable per closed profile; incoming fields cannot select it.

The inactive explicit Code Mode catalog retains the same seventeen governed inner descriptors and
actual handler coverage, while the original native model advertisement exposes only `question`
and `execute`. Its exact OpenCode 2.0.10 execute schema and description come from the original
snapshot/provider producer. The server captures this distinct profile at registry construction;
an incoming model request cannot select it. Projection and handler identities remain profile-bound,
and mixed direct/Code Mode offers, hidden direct calls, schema drift and expired offers are refused.
The ordinary direct profile remains the default with its existing eighteen visible tools. This
profile prerequisite uses the original native execute producer, but does not activate production
native workspace effects or select an unqualified service transport.

The backend captures the selected profile once from the server-owned readiness registry and exposes
an immutable resolver selection. The resolver captures that selection once again when composing its
run tools; later changes to caller-owned input objects do not change the canonical facade binder.
The same selected projection supplies prepared binding, expiry evidence and dispatch digests.
Unknown profiles fail closed and incoming tool fields cannot select a profile. The existing direct
profile and Chat repository search remain unchanged. The same captured selection reaches native configuration and generated plugin materialization.

Native composition now captures that same profile for history and safe-activity observation.
Only the explicit Code Mode profile recognizes the original `execute` parent. Each inner action
joins that parent's actual session/message/call identity through the existing bounded correlation
maps, with a private admission callback set only when that request reaches its authorized delegate.
Denied duplicates and replays cannot overwrite the executed child's running or terminal facts.
This projects real Keiko effect settlement; it does not invent persisted native child history.

The inactive fixed external host factory uses original ServerFetch, RequestExecutor and Tool
snapshot algorithms through their supported layer decorators. Provider and governed-tool POST
transports capture separate immutable URL/authentication purposes; ambient model fetch is denied.
The pinned Effect producer's bounded paired trace headers are preserved. The same generated parent
owner closes idempotently on native success, typed failure, defect or interruption, including when
no `execute.after` hook occurs. Original planning, output, progress, native instructions and SQLite
ownership remain intact. Generated modules are fixed builder assets, not run-packet source paths.
This factory still grants no production launch or native effect permission. Current authority,
governed native IO and a freshly attested host launch remain required. The existing facade bridge
closes admission and cancels approvals immediately, but proves drainage only after every admitted
actual delegate promise settles. One bounded coalesced drain wait owns cancellation; a timed-out
attempt retains recovery and authority. Disposal rechecks its cancellation signal and exact run
generation after each await before removing private state. Future native IO must enter this same
effect owner before its drainage can be claimed.

The first macOS filesystem foundation composes read-only accepted-workspace access, writable
private per-run native state and read-only immutable runtime/OS support with the existing exact
gateway and runtime/attested-Git executable policy. Both direct and supervisor-prepared launches
use the same policy producer. Accepted workspace resolver identity and Chat search remain unchanged.
Private per-run state may live in the existing `<workspace>/.keiko` application metadata subtree;
that exact subtree is the writable exception to workspace reads. Its root must not contain the
workspace or overlap the immutable runtime. No external state resolver is introduced. The logged
workspace access fact is `read-only-outside-private-state`.
The kernel enforces the union of admitted roots, not the caller's intent within that union: native
runtime state and Git metadata required by the service are also process-readable. A canonical
native permission hook must separately deny model access to sensitive workspace paths, private
state and realpath escapes before any production native Read/Search/Edit/Shell admission. This
foundation is not full native capability parity and grants no workspace write authority.

The optional server-private regular-text snapshot facet reuses the existing governed read's
preflight, secure helper and postflight. Its additive `KSR2/KSS2` response derives size and
modification time from the same verified stable file descriptor as the text; a refused read emits
neither text nor metadata. Both protocol capability and effective byte cap are bound to the
approved helper identity. Existing `KSR1/KSS1` helpers retain their exact contract and report the
new snapshot capability unavailable. Existing workspace-read evidence records only closed native
IO/instruction purposes and refusal reasons. This bounded text prerequisite does not activate a
native host or qualify original Read paging, directories, media or large-file semantics. Its
optional facade port binds the private `keiko.native.workspace.text.snapshot@1` descriptor through
the existing canonical registry, authority, budget and invocation owners. Only the actual completed
current invocation receives transient text; catalog results contain compact body-free receipts,
and receipt-only replay cannot recover text. Same-descriptor modification times retain every finite
value, including dates before 1970. The private profile is never a model selector and leaves public
direct/Code Mode projections and Chat read/search consumers unchanged.

The inactive original-Read invocation facet attaches one lifetime to the existing claimed catalog
record. The original session/message/call context, path and pagination facts are captured before
admission awaits. One actual catalog invocation ID, authority admission, CI lease and effect-gate
reservation cover the logical Read and its hidden byte/stat/list/instruction IO. Each immutable child ordinal
and digest is claimed on that same record; duplicate or conflicting packets execute nothing. Closing
cuts off new child IO immediately, while held raw promises retain the original reservation until
actual settlement. Canonical terminal confirmation remains separate from physical drainage. This
facet now forwards the existing logged native IO primitives through that same lifetime. Its exact
private descriptor and profile bind a server-owned capture codec; the public read-path parser is
unchanged. Native paths accept up to 4,096 UTF-8 bytes and 64 components, including the accepted root
for directory/stat operations. Original zero-based pagination facts and zero limits remain intact.
The physical gate stays reserved until actual helper settlement even after client cancellation.
Actual original Read output, permission and instruction comparisons cover native bytes, paging,
directory/root, long paths and Read-level PNG/PDF results; media normalization/provider acceptance,
the full original Files surface and real service transport require further integration.
It creates no replay cache of file contents and does not activate a native model-visible tool.

The inactive accepted-initialization callback projects one genuinely accepted STARTING lease
through the existing pending-spawn revalidation owner. Its captured envelope, workspace binding,
deadline and cancellation signal remain current before each native instruction read and after
the callback. It supplies only the existing logged byte/stat/list primitives with the fixed
`native-instructions` purpose; it neither invents a tool context nor consumes model tool calls.
The one-shot scope closes when its callback settles or accepted authority is revoked. Pending raw
IO retains the same physical-work reservation until actual settlement, including when transport
timeout or cancellation has already answered. Accessor, inherited and extra request fields are
refused before IO. Technical failures retain the original unavailable instruction state.
The original service host that could enter that callback over closed `native-initialization`
packets on the authenticated tool route was removed with the host (#3897, see "Service host
removed" below); the route no longer recognizes those packets.

The separately inactive original Read-parent transport also uses the existing authenticated tool
route. Closed begin/byte/stat/list/close packets require the existing admitted run's actual ready
state, observed exact session, current accepted root and captured native Read facet. They preserve
the canonical parent identity, replay/ordinal controls and single authority charge. Failed or
cancelled close validates that identity before aborting only its existing admission controller.
Completed close does not cancel unrelated work. Returned settlement joins actual physical work and
the same idempotent slot release, so response disconnection cannot free a still-running reader.
Private controls use genuine authority/Manager admission with hermetic endpoint and supervisor
readiness; they do not activate a native advertisement.
The existing rejection operation records the closed `native-read-refused` reason without bodies.

A separately pinned `KSR3/KSS3` facet supplies bytes, ranges, descriptor metadata and immediate
directory entries to original native file consumers. A verified helper declares it only when its
verified source is the helper source of a current runtime approval
(`secureWorkspaceReadNativeProtocol`). The Windows helper retains text IO. Its Workbench
repository-item scanner uses the bounded candidate listing for the fixed Markdown source folders
and only admits a definition after its own verified secure read (ADR-0163 D5). It reads the fixed
project config files only to retain agent restrictions on this path. A folder exchanged and restored
during enumeration may supply foreign candidate names. The file reader must independently prove
every definition's location before admission. This restores Markdown discovery with the shipped
Windows text reader. The native facet's collected output limit is 64 MiB, matching the pinned
original process-backed Files contract; directory overflow is refused without partial entries.
Existing public text/snapshot limits and consumers retain their contracts.
The existing read/edit port owns its private primitive forwarding, with the same current producer,
authority guard and accepted-root pre/postflight. It records closed outcomes on the existing
`coding-runtime.workspace-read` line; response bytes and rejected content never enter evidence.
It also supplies a private additional currentness veto for physical IO admission. A lost binding
wipes returned bytes before refusal. This facet does not grant a model-visible tool or a native
host ingress. Actual original Read controls retain paging, directory, image/PDF and binary handling;
the original instruction service retains its own loading and deduplication. Initial/global
instruction discovery and complete native service
qualification remain separate requirements. Symlink content, hardlinks and cross-device content
are still refused; Windows native IO and Linux/Intel execution are not qualified by the macOS
controls. Those limits remain open native-parity work rather than permanent capability exclusions.
Private native IO now waits on the same eight physical slots used by public text reads. Its bounded
waiting capacity admits one complete supported ancestor-instruction load. Captured requests retain
their original path, range and cancellation signal; root, artifact and currentness are checked again
after waiting and immediately before physical IO. Cancellation removes waiters, while an admitted
slot remains held until the actual process settles. Public text reads retain their existing busy
result. Overflow is an explicit technical refusal, never partial instruction success.

**Service host removed (#3897, owner decision of 2026-10-24).** An inactive original Node service
host built for OpenCode 2.0.10 (its supplemental artifact identity, the private npm candidate path,
the supplemental disk inspection, the prepared Manager program with its bounded startup packet, and
the `native-initialization` transport) was never selected in production: every native run starts
the original pinned OpenCode binary directly through the ordinary prepare and handshake path. The
host, its contract (`keiko-contracts/runtime/opencode-service-host`), its artifact owner, its private
lock and its CI and supply-chain coupling were removed. `OPENCODE_TOOL_PROFILES` and
`OpenCodeToolProfile` moved to `keiko-tool-catalog`, which already owns the profile concept.
Portable approvals no longer accept a `serviceHost` facet, and the license preflight validates the
root lock alone. The generated plugin sources of ordinary runs are byte-identical before and after
the removal.

Portable CLI discovery derives executable, license and SBOM digests from one fresh, bounded
content pass over stable file descriptors. Those evidence digests and the payload digest belong
to the same before/after tree snapshot; a separately read provenance file is not sufficient.
The existing locale-sorted payload digest remains byte-compatible, including complete paths that
collate equally. Only those ties require the historical directory-enumeration order. Launch uses
a separate fresh pass and never trusts cached discovery evidence for current disk contents.

Codex subscription traffic remains a distinct runtime/model source. Its egress uses Keiko's shared
enterprise proxy and custom-CA path, and any official authentication navigation target is validated
server-side against the closed official-origin policy before the browser may open it. Credentials
never enter browser intent, runtime events, or adapter launch configuration.

Content-bearing live prompt, response, model-reasoning (see the Issue #3878 amendment), diff, and
diagnostic events are transient, bounded, and access-controlled. Durable operational events and
evidence are a separate content-free projection; they carry only ids, digests, counts, booleans,
closed states/codes, and safe labels.

The authenticated live safe-activity tool projection also carries canonical per-call facts
(#3874): a completed read's workspace-relative path, returned-window bytes and whole-file line
count; the actual number of discovery entries returned; a closed edit refusal and the affected
relative path only when materialization identified it; a governed verification's closed outcome
(`passed`, `failed-check`, `waiting-for-trust`, `no-runnable-steps`, `not-run`, #3579, and
`isolation-unavailable` and `scripts-refused`, below); and elapsed
bridge service time. Service time includes governed waits and excludes model generation. These
facts come from the governed producer, remain bounded by the existing aggregate feed limits, and
survive native restatement and immutable replay. Raw arguments/results, unknown refusal strings,
unknown outcomes and unsafe paths are rejected. The verification outcome is derived from the closed
result code the model received (`codingToolVerificationPresentation`), so the timeline shows a
package-script decision still waiting on the operator, a request for which the verifier found
nothing it can run (the selected package or target has no test, lint or build script; the repository
may define others) and a run whose steps were skipped, denied or cancelled as what they were and not as a failed
check; only a check that ran and went red keeps the failed badge, and a timeout, a resource ceiling
or a refusal before the runner claim nothing beyond the generic failure.
Paths never enter Activity Log evidence, model-facing edit refusal replies or Coding History;
the existing tool-result operation records service duration through its standard duration field,
and the existing `coding-runtime.tool-result-rendered` operation records the closed verification
outcome as an optional field, declared `diagnosticWhen` for every outcome but `passed` so a support
report keeps a verification that did not pass.

A verification step the orchestrator denied for want of an enforcing isolation backend (no container
runtime and no verified runtime supervisor on Windows, no bubblewrap, unshare or seatbelt elsewhere;
ADR-0043 D20) is a host condition,
not an authority or policy decision. The denial detail carries the closed prefix
`isolation unavailable: `; the governed tool answers the model with the closed reason
`VERIFICATION_ISOLATION_UNAVAILABLE` (not the generic `VERIFICATION_NOT_RUN`) and the step reason
`isolation-unavailable`, and the Workbench says in one sentence that the computer has no container
runtime (and, on Windows, no verified isolation of Keiko's own), that the change is kept, and that the person can start one and verify again or check the
change themselves. The same reason enters the run's verification ledger as a run-level blocker, so no
verification continuation runs: no model turn can change the host. The denial stays fail closed and
nothing runs unconfined. The run settles through the existing not-verified outcome (`failed` with
`verification-not-evidenced`, the change kept) with `errorKind=unavailable` instead of `internal`, and
`coding-runtime.run.settled` records the closed `verificationBlockedReason`. A continuation for a run
whose tool profile has no shell tool never tells the model to use a shell. A
dedicated failure code for this outcome would need a snapshot-store migration and is not taken.
A native macOS run with a shell is told
`VERIFICATION_NOT_RUN` with the step reason and to run the check in that shell, where its result
counts. For it a governed check whose every unrun step is `isolation-unavailable` or
`native-shell-required` is no evidence either way and no blocker: it enters the ledger with the
`evidence-only` scope, so its empty summary changes no target, an earlier shell pass stands, and a
failing shell check still gets its one fact-based repair continuation instead of settling as blocked
(#4519, 2026-11-22; #4491). Every other unrun step keeps the default `blocks-repair` scope.

A check that began and whose script file Windows did not run (`scripts-refused`, #4931, 2026-12-23)
ends like a failing one: exit code 1. Keiko names it so only when the step printed nothing after
npm's own header and a probe of Keiko's own, in the same sandbox, ended the same way (ADR-0043 D21).
The report stays `failed`, so every delivery decision stays as it is and the outcome is never a pass.
The model reads that it is no failure of the code and gives nothing to repair; the person reads
"Cannot run here" with the reason and the next step. Another check of the same call that really
failed keeps the call on `failed-check`.

On Windows, a Workbench verification step using the host checks the same human script grant as
a targeted test. The mode cannot substitute for that grant. npm test, lint, typecheck, build,
Maven and Gradle wrapper steps use the same wait-for-trust decision before execution, including
after a supervisor non-start. The grant and the run's authority are checked again at dispatch.

The same projection carries a governed Git step's closed outcome (`gitOutcome`: `completed`,
`waiting-for-approval`, `prepared`, `verification-failed`, `verification-missing`, `not-staged`,
`unsaved-changes`, `blocked`, `changed`, `not-done`; lab T37, #4271). The facade answers a refused
stage, unstage, branch, fetch, pull or verified commit as a completed call that carries the
refusal, so the call state alone painted a commit that never happened as "Succeeded".
`codingToolGitPresentation` derives the word from the result the model received (never from a
message or path): a commit's exact cause where the card can name it (a failed check, a change only
partly staged, unsaved editor files), otherwise its status, and a status it does not know fails
closed to `not-done`. A commit proposal answered `approvalDisposition: "ready"` (the policy
authorized it, or the person already approved it) claims `prepared`: it needs no decision and
waits only for its execute step, so it never claims to wait for a human (lab 2026-11-27, Full
access). The asymmetry is deliberate: a ready stage, unstage, push or pull-request proposal claims
nothing at all. The timeline
shows every word but `completed` as not done, prepared or waiting for approval, with a one-line
reason that follows the badge actually shown. A row that still reads waiting in a run that is over
(no ask open any more) reads not done, because a finished run cannot be waiting; a proposal a later
completed execute took up reads prepared. The timeline marks a running or pending tool call
"waiting for approval" only when the pending ask names that exact call (`callId` on the pending
permission, carried by native, governed and Git proposal asks alike; never a guess), and
keeps such a card out of the collapsed group of succeeded steps; a carried-out step adds no
sentence to its badge. The same field is recorded body-free on `coding-runtime.tool-result-rendered`,
declared `diagnosticWhen` for every word but `completed`, `waiting-for-approval` and `prepared`.

An explicit Stop or takeover keeps the run's live safe-activity feed, as standalone OpenCode keeps
the tool steps of an aborted session (owner decision 2026-10-30, #3907 F3). Until then both ends
purged the feed, so a stopped run lost every tool row the human had just watched while the
transcript kept only text. Now the calls that had not settled are shown as `cancelled`, every
settled call keeps its verdict, and a later native restatement of an aborted call cannot replace
that verdict. The feed then expires like any settled run's feed, by its TTL, a workspace switch,
a new run or server shutdown; a recovery retry and the dismissal of an already settled run still
purge. The existing `coding-runtime.safe-activity` operation records the settlement as
`event=interrupted` with the closed `reason` (`stop`, `takeover`) and the number of calls it
settled as `occurrenceCount`; no tool name, argument or path enters the line.

The owner-requested Coding History workflow (#3560) retains the visible user/assistant conversation
in the existing local UI conversation store. Native V2 history is validated and captured continuously
through the armed runtime's capture port, independently of the live display projection's TTL, turn
and byte limits. Replayed messages update the same source binding idempotently; growing responses
preserve their prefix and are chunked at the store's message bound. Display expiry cannot erase
already captured history. Task creation, run binding and the initial intent commit atomically;
a failed continuation preserves the existing task and messages. Dedicated relation tables associate
conversation, task workspace, operator and run. Generic chat routes exclude these records; dedicated
History routes authenticate the paired app session and scope access to the operator. Tool arguments,
results, hidden context, reasoning and authority credentials are not captured. Reads page across saved messages. Model context reads the same
pages until its existing size bound and reports truncation explicitly. The message that crosses the
bound keeps its end, marked `startOmitted` and measured in UTF-8 bytes, so one long message never
leaves the context empty. The existing body-free History
operation records capture source, counts and persistence failures; it never contains conversation text.
After a reload the Workbench rebuilds a settled run's timeline from this History (#3876 review): it
carries the newest messages that the safe-activity contract's bounds admit — per message, per turn,
per turn count and for the whole feed, each measured as the contract measures it — packed into as
many turns as they need, and the transcript above it shows every older message of the run whole, so
no message is shown in neither place. The rebuild reads the run's messages from the newest end and
only as far as the feed can still hold them: nothing older is stripped, dated or measured, it is
left for the transcript. A prompt cut to its own bound makes the activity read as truncated.
Earlier saved pages remain available in the transcript. The body-free
`client.coding-run.restored` line records the counts of this split (ADR-0173).

A model's answer is never cut to a display bound (owner decision "Work-ending limits", 2026-11-24).
The live projection keeps every listed assistant answer's complete text beside its bounded feed,
under a per-run memory bound of 16 Mi UTF-16 code units; the feed message carries a prefix and names
the whole length (`fullAnswer`), and segment shedding for such a message loses nothing. The
Workbench reads the rest page by page (256 Ki characters) through the authenticated app-session
channel, `GET /api/coding-workbench/app-session/channel/answer`, which fails closed to a page-free reply
for an unpaired session, an unknown run, message or offset, or a run or message id that is not a safe
identifier. Only the memory bound, the live history's part bound or a failed read marks an answer as
cut. The live history's part bound is the one bound before the projection (D8): it shows a text part
up to 64 KiB and a reasoning part up to 16 KiB of UTF-8, while the part streams and once it is
finished. A longer part reaches the projection as that prefix and a `text-cut` signal, so the feed
names the answer (or reasoning) as cut (`fullAnswer.truncated`, `fullReasoning.truncated`), its
pages carry exactly that prefix, and the Activity Log records `answer-clipped` or
`reasoning-clipped` with reason `source-bound`. Coding History captures the persisted part whole,
so the restored run shows that answer complete. A text the memory bound left no room for at all is
named with length 0 and marked cut. History detail joins the store's chunks of one answer back into one message
by their binding source id, and the restored timeline shows that answer whole. The display
projection's History capture stores the complete answer, not the feed's prefix, and a later capture
extends the chunks an earlier one stored (upsert); a chunk joins only the start its source id names
by digest. The model's reasoning follows the same rule: it is never cut to a display bound, the
feed carries a prefix and names the whole (`fullReasoning`), its pages are read through the same
route with `part=reasoning`, and only once someone opens it. A deployment that hides reasoning
serves neither its snapshot, its deltas nor its pages. Reasoning holds at most half of the per-run
memory bound, so it never pushes an answer out of it. Memory protection is append-only: a live
update carries what each listed text gained since the previous update as `textDeltas` (at most 64
of at most 32 Ki characters each, inside the snapshot's 64 KiB budget beside the feed); a gain left
out reaches the reader as pages, never as a silent gap, and the reader checks that a delta continues
the text it holds before it appends one. A redaction of the deployment's secrets that makes an
update larger than it was first drops its deltas and then the changed rows' texts (`detailOmitted`),
measured in UTF-8 bytes, so the channel never refuses a whole update over it. A restored answer above the memory bound names the bound and is marked cut.

A tool row's command, arguments, output, error text and task prompt are never lost to the feed's byte budget
(#4586). When the budget sheds them from a row (`detailOmitted`), the projection holds those texts
beside the feed, per call, under a per-run memory bound of 8 Mi UTF-16 code units (the oldest held
detail goes first), releases them with the row and rolls them back with the projection. A newer
update for the call keeps the texts it does not carry. The Workbench reads a shed call's texts
lazily, at most four at a time and again once the row's state moved, through the authenticated
app-session channel, `GET /api/coding-workbench/app-session/channel/tool-detail`. That read applies
the same secret redaction as the feed and fails closed to a detail-free reply for an unpaired
session, an unknown run or call, or a run or call id that is not a safe identifier.

A tool row says what happened and who caused it. The OpenCode history projection carries, beside a
call's closed state, a shell call's command (1 000 characters), any other call's arguments as
indented JSON (`input`, 4 000 characters; a subagent keeps its agent, task and prompt, and a question
carries none, its exchange being the question card's), the first 5 and last 20 lines of what the call
printed or returned with the lines between counted (each part 2 000 characters; a file change shows
the diff the runtime reports in `metadata.diff`, owner decision 2026-11-30), the error message
the tool handed the model (1 000 characters), the call's duration and a closed `failureOrigin`:
`keiko-refused` (Keiko's permission decision, with the closed `refusalCause` when a person declined
or let an approval expire), `command-failed` (the process ran and exited non-zero), `tool-error`,
`timed-out`, `invalid-arguments` (the runtime's closed error type `tool.input-json` or
`tool.input-incomplete`: the call's arguments could not be read, so the tool never ran) or
`cancelled`. An unknown tool or arguments that miss the tool's schema carry only the runtime's
ordinary `tool.execution` type, so they stay `tool-error` and the row shows the runtime's own
message; telling them apart would mean parsing prose. A command a signal killed is `command-failed`; `cancelled` is only the
display state of a call an explicit Stop or takeover settled, which is no failure: it is not counted
and the Activity Log's per-call failure line is not written for it. The origin is derived from the runtime's status facts and the governed
facade's decision, never from prose, and a verification or Git step keeps its own outcome vocabulary
instead. These texts are the person's own workspace output: they keep only the credential floor
(owner decision 2026-11-04) at the source, the deployment's own secret values are removed again when
a live update is presented (a text the source cut also loses a trailing start of such a secret), they are rendered as text, and they never reach the Activity Log, Coding
History or any evidence. The provider's response body and the call's working directory are never
carried, nor the runtime's error type or status or any other metadata field. A call that failed before counts how often the same command failed in the run
(`failureCount`). Under byte pressure a settled call's texts are shed before any message, a success's
before a failure's, and the row says so (`detailOmitted`). The Workbench opens a failed row with its
origin, exit code, the message to the agent and the output's ends; a success stays one line with its
command and duration, and a group of finished steps is summarised in verbs ("Read 3 files · Ran 2
commands"). Amber marks a command or tool failure, red only Keiko's refusal, each with an icon.

A task's History can also leave the machine's UI store, and only by the human's own action (#3904).
Export JSON and Export Markdown in Coding History call `GET /api/coding-workbench/history/:id/export`
(`format` `json` or `markdown`), which is admitted like every other History read: a paired app
session, then the task's operator ownership, an unpaired caller and another operator's task answering
exactly like an unknown one. The server returns the file's exact text and the browser saves it through
its own download path; nothing is uploaded and the server keeps no copy. The History store redacts
only `shortResult` and grounded-answer metadata, not message content, which is stored as the runtime
produced it, so every string of the export (messages, title, branch) is redacted again at this
boundary with the product's evidence redactor (built-in secret shapes plus the live configured
literals). Paths under the task's workspace become workspace-relative, any other absolute path is
masked with the shared `redactAbsolutePaths` (over-redacting path-like text is accepted), and the
repository appears as its folder name only. The `keiko-coding-task-export` document (schema version 2)
carries the Keiko version, the OpenCode version this build pins as a build fact (not an observation
of a running runtime), the task's title, status, branch, timestamps and run ids, and the stored
messages in order with role, text and time. Keiko and scheduled continuations retain their
closed author marker in JSON and their named author in Markdown. Neither the run's mode nor its changed files are in
Coding History, so neither is exported. A file stays within 8 MiB: the newest messages that fit are
kept, the older ones are counted as omitted, and only a file that cannot hold its own header is
refused (413 `CODING_HISTORY_EXPORT_TOO_LARGE`). An unknown `format` is a 400. A saved export is data:
the human may place it in a workspace and attach it to a new task with an `@file` reference, which
admits any UTF-8 text file of at most 64 KiB (`opencodePromptInputs.ts`), or import it, and the file
grants no permission or authority. The body-free `coding-runtime.history.export`
operation records `requested`, then `completed` or `refused` (closed reasons `unauthenticated`,
`unavailable`, `invalid-format`, `too-large`, `failed`) with the format, message, omitted and
redacted-message counts and the byte size, never any text; a failed browser download is reported
through the client diagnostic sink.

Import task in Coding History (#3904 AC4) is the same boundary in the other direction. The human
picks one file on their device; the browser sends it to `POST /api/coding-workbench/history/import`,
admitted behind a paired app session (an unpaired caller answers like an unavailable History and the
file is never read), and the server stores its conversation as a new task of this operator in the
active workspace (409 `CODING_HISTORY_IMPORT_NO_WORKSPACE` without one, or while its identity cannot
be proven). Nothing is fetched or sent anywhere else. Two documents are read: a
`keiko-coding-task-export` of schema version 1 or 2 (closed keys; a newer version is 400
`CODING_HISTORY_IMPORT_UNSUPPORTED_VERSION`), and an OpenCode session transcript, of which only the
visible text parts are kept. Anything else is 400 `CODING_HISTORY_IMPORT_INVALID`, a file without
conversation text 400 `CODING_HISTORY_IMPORT_EMPTY`, and a file above 16 MiB or 131,072 messages 413
`CODING_HISTORY_IMPORT_TOO_LARGE`; a refused file stores nothing. The message bound is what an 8 MiB
export cannot exceed, so a file Keiko exported can always be imported again. Messages an export had
already left out are counted in the import's answer only: exporting the imported task again reports
the omissions of that new export alone. The file's text is as untrusted
as any input, so every title and message is redacted again with the evidence redactor, absolute
paths are masked and unsafe format characters stripped; the title is one line of at most 100
characters, times are kept in order and never in the future, and each conversation message
is retained within the file size bound. Version 2 preserves the closed automatic author markers
when the task is reopened or forked. The task is marked `origin: "imported"` and has no run of its own, so it is never continued
in place: the Workbench forks it as it ended (D10's fork, without a cancel), and the person may fork
before one of its messages instead. The runtime's own session import stays unreachable. The
body-free `coding-runtime.history.import` operation records `requested`, then `completed` (source,
message, omitted, skipped and redacted-message counts, byte size) or `refused` (closed reasons
`unauthenticated`, `unavailable`, `no-workspace`, `invalid-document`, `unsupported-version`,
`too-large`, `empty`, `failed`), never any text; a failed import is reported through the client
diagnostic sink.

Delivery approval, one rule for D3 and D4. In `governed-assist` and `supervised-coding`, commit,
push and pull-request create/update each require their own action-bound, one-use human approval in
addition to runtime authority; no connector scope or earlier start confirmation pre-approves them.
`autonomous-delivery` is the one mode whose accepted Authority Envelope authorizes those three
actions inside the envelope without a per-action approval (ADR-0129 Full access, ADR-0138 D2): the
policy decides `allowed`, every effect still runs through the governed delivery tools, and D3's
delivery-truth rule decides whether the run delivered. Merge and Authority Envelope widening
require their own human approval in every mode (ADR-0087).

A run's runtime database is private per-run state and is removed with the run's state root. A crash
or a disposal that failed can leave that root behind, so the server sweeps it once at startup: every
directory under the owned `<state>/coding-runtime/opencode` base whose run is neither live nor
recoverable (no snapshot, or a settled one) is removed, never following a symbolic link, never
leaving the owned base, and recording only counts on a body-free diagnostic. The live run window
reads the newest 4096 messages of a longer session (marked truncated, never replacing the captured
Coding History conversation) instead of failing every read; the strict complete read above that
bound still refuses a longer session for continuation. The one
runtime state that outlives a run is the retained session entry of D10 (S02, S03, #3904): it is
server-owned under the state directory, outside every workspace and run root, one entry per task
and bounded, and it is never authority, because a later run mints, bounds and approves its own.

### D5 — Process-tree ownership and platform qualification are fail-closed invariants

Each run's local process supervisor owns its complete spawned runtime process tree from the first spawn until
it has observed and recorded that every descendant is reaped. Stop, takeover, runtime crash, Keiko
shutdown, and product update first revoke the run's Authority Envelope and block new delegations,
then terminate the complete tree. The supervisor keeps looking for the proof that the tree has ended,
but a missing proof never keeps the slot: the run ends with its own result and the mark
`processEnd: unconfirmed`, or as `recovery-required` when its own work was cut off, and the next run
may start (see "An ended run never blocks a later one" below).
The proof is about processes only. Once the tree's end is proven, the run settles with its real
result, whatever its clean-up does (#4944): a file another program holds open, or a run directory that
cannot be removed, is no recovery. The clean-up is repeated in the background and the startup sweep
removes what a stop of Keiko leaves behind. Neither takes the slot or the folder. Only an action of
Keiko itself that may still write there keeps the folder, until it ends (ADR-0187). An
interrupted run keeps the cause that cut it off (`recoveryCause`) in the snapshot, on the card and in
the log, so the question about its processes never replaces it. A
runtime that ended by itself while its turn was cut off settles `failed` as `runtime-failed`, never
`cancelled`, which means that a person stopped the run.
Command and verification runners schedule work across run ids so one run's queued work cannot take
every admission opportunity. Keiko bounds its retained per-run evidence and runner output. Native
process confinement follows the qualified platform. Per-tree RSS enforcement remains a qualification
item.

The `starting` state admits the same `stopping` path as an established run. Its server-owned
startup cancellation signal covers asynchronous preparation, handshake and initial context loading;
stop, takeover and shutdown abort it. Immediately before spawning, the manager checks cancellation
again, so late preparation cannot create a tree after a successful stop. A delayed start result
waits for the interruption's teardown result and never dispatches the initial task or replaces its
terminal state. A start stopped this way settles as `cancelled`, also when the end of its processes
is not proven or the host answers late: the late host never receives the task, and the missing proof
stays a mark on the run (F25, #3873, #4965).

Launch attestation uses asynchronous filesystem IO and bounded cooperative yields, so startup
cancellation can run while a large immutable payload is checked. The existing startup deadline,
tree and file bounds still apply. Immediately after that await and before process creation, the
manager verifies the same active start, current workspace, cancellation and accepted authority.
This check neither renews nor widens authority. Discovery retains its synchronous boundary and
does not acquire a new launch deadline. Historical directory enumeration can allocate its native
entry array before a concurrent tree growth is refused; this change makes no stronger allocation
or startup-latency guarantee for that existing owner.

The pinned OpenCode V2 Darwin application-sandbox backend also uses the native `serve --stdio`
stdin-EOF lifetime lease. The verified V2 preparation producer and the existing process backend
must both support it before the manager selects that fixed launch form. The supervisor refuses an
unsupported lease marker, and the backend refuses a missing or closed writable pipe before it
accepts tree ownership. Keiko retains the pipe for the complete runtime lifetime; handshake,
tool dispatch and adapter disposal never end it. OpenCode keeps its authenticated HTTP service
and closes its native server scope when the owner's pipe reaches EOF. Readiness accepts only the
native closed loopback URL record or the existing ordinary-serve line. The existing body-free
confinement-spawn record identifies the selected lifetime form. This does not extend authority,
replace explicit tree reap, or qualify the sealed helper and other platforms by inference.

If the final write after Stop or takeover fails, the owner reads the durable state.
It preserves a committed outcome and publishes a transition whose store reply was
lost. Otherwise it records `recovery-required`, just as for a failed turn settlement.
If storage remains unavailable the live owner keeps the slot. Later reads can retry the
recovery write without issuing another stop.

A Stop whose first write could have committed still reaches the manager when the
store cannot confirm the write. The run stays reserved while Stop is in flight.
Keiko settles the result only against the durable state.

**An ended run never blocks a later one (#4965, #4966, owner decision 2026-12-23).** The write
that records `recovery-required` also closes the row and releases its slot. Nobody confirms it.
Startup closes every row an earlier process or version left open, in the same way. Up to 1.7.2 an
interrupted run held its slot until a person confirmed it, and a clean-up that failed once could
hold it after the confirmation as well.

- **What a run ends as.** Settled work keeps its own result. When the end of a run's processes is
  proven late or never, the run stays `succeeded`, `failed` or `cancelled` and carries
  `processEnd: unconfirmed`. A later proof removes that mark. `recovery-required` is left for a run
  whose own work was cut off.
- **What still holds the folder.** Only an action of Keiko itself that may still write there: an
  edit, a check, a Git step. It holds that one folder, for every Workbench, for a switch and for the
  removal of the worktree, until it has ended and for at most 60 s from the run's end. A file that
  another program holds or an unproven process holds nothing.
- **What is never repeated.** An interrupted run sends no queued message, repeats no action and
  re-uses no approval. A schedule of that task waits until the person's next message has started a
  run. An action without a recorded result counts as open, and the note names it.
- **What the person sees.** Every such run carries a note in its task until it is closed: what
  happened, which action was open, the support report and, when a process may still run, a new
  worktree. Closing the note changes nothing else. The stored time of a confirmation from an earlier
  version reads as a closed note.
- **The remaining risk.** A process whose end was not proven can still write to the folder beside a
  new run. The note says so. Keiko only ever ends a process that it can identify by its number and
  its creation time.

The checks before body parsing and immediately before checkout mutation remain.

A replacement can refer to an interrupted run. If inserting the replacement fails, Keiko releases its newly minted authority and
refuses the start as `runtime-failed`. The interrupted run's row stays as it was.
Two separate rules decide what the replacement takes over from the row (#4666).

- **Issue:** the row's durable issue is re-attached when the replacement names none and both runs are
  one task in one workspace. The active workspace names its task before the launch resolves, so the
  issue intake compares the task as well as the repository. A start of another task or in another
  repository never takes the issue and is never refused by it. A start that names another issue than
  the row's is not the row's work either: it resolves its own issue, and only the same issue with a
  changed identity is refused.
- **Lineage:** the row becomes the replacement's predecessor only when both runs are one task in one
  workspace with the same issue binding and the row's whole predecessor chain is that one task. A
  replacement of another task or in another repository, or a chain an earlier release linked across
  two tasks, starts without that lineage, because a chain spanning two tasks fails the CI-repair
  lineage that admits every model call.

Supported platform names are not sufficient evidence that confinement exists. Runtime availability
uses this release-qualified matrix:

| Platform | Availability requirement | Prohibited assumption |
| --- | --- | --- |
| Linux x64 | The exact release payload carries an offline-verifiable GitHub-OIDC Sigstore qualification receipt for `linux-namespace-gateway`, and the host can create the qualified user/network namespace at launch. | A supported kernel name, source-only namespace test, or network namespace without the anonymous gateway bridge is not release qualification. |
| Windows x64 | The release-qualified Windows confinement and process-tree termination backend passes its qualification evidence. | Killing only the immediate parent process is not descendant termination. |
| macOS arm64 | The release-qualified macOS arm64 confinement and process-tree termination backend passes its qualification evidence. | Shell or inherited session/process-group membership is not proof of containment or descendant ownership. |
| macOS x64 | The release-qualified macOS x64 confinement and process-tree termination backend passes its qualification evidence. | Shell or inherited session/process-group membership is not proof of containment or descendant ownership. |

An unsupported platform, missing backend, unenforceable confinement primitive, stale qualification,
or failed process-tree termination proof makes the runtime source `unavailable` before spawn. Keiko
must not attempt a best-effort launch, downgrade to parent-only termination, or infer support from a
nearby architecture or operating-system family.

Issue #2251 implements the confinement, supervision, revocation-before-termination, and observed-reap
enforcement defined here. Issue #2258 release-qualifies each platform/backend pair and supplies the
evidence that permits availability. This ADR owns the invariant; those issues may implement and prove
it but may not weaken or reinterpret it.

## Reconciliation with accepted decisions

| Existing decision | Treatment in this ADR |
| --- | --- |
| ADR-0124 | Amended only where it allowed the Authority Envelope to exist without a server-owned minting aggregate. The three modes, runtime/model-source separation, content-free evidence, and delivery split are preserved. |
| ADR-0125 | Preserved. The tri-state matrix, V1 editor wire compatibility, existing authority registry, cumulative budgets, and immediate pre-action re-resolution remain authoritative. One-use applies to mint confirmations and action approvals, not the retained run envelope. Runtime authority composes this registry. |
| ADR-0088 through ADR-0093 | Preserved and reused. `WorkspaceInstance`, the singleton active binding, lifecycle health, containment, locks, drift, and recovery remain the task/workspace authority; runtime code does not create another workspace registry. |
| ADR-0059 through ADR-0062 | Preserved. Editor actions retain opaque authority references, the live bridge/session boundary, bounded queueing, stricter-wins governance, and content-free audit. Runtime contracts do not create another editor transport. |
| ADR-0030 and ADR-0048 | Preserved. Durable operational records are content-free and confidentiality/retention controls remain in force; raw task/model/process content is transient and separate. |
| ADR-0121 | Preserved. Portable payload staging, provenance, update verification, activation policy, and the no-rollback/no-downgrade rule remain independent of runtime authority; this ADR does not install, update, locate, or launch a binary. |
| ADR-0080 through ADR-0086 | Preserved. Branch binding does not grant Git mutation, publish, pull-request, or merge authority; those operations still route through their governed preview/approval gateways. |
| ADR-0022, ADR-0034, and ADR-0046 | Preserved. Connector scope in an envelope is an upper bound, not execution authority; connector egress, privacy, and credential custody stay with existing boundaries. |
| ADR-0061 | Preserved. Browser code remains capability-bound and has no filesystem, shell, process, Git, connector, provider, or policy-minting authority. |

## Consequences

- Child runtime work can implement protocol adapters against a stable Keiko-owned port without
  exposing adapter or process details to the browser.
- Existing incomplete live runs are not migrated; operators start a new governed run.
- The initial authority service is intentionally in-memory and single-run. Recovery persistence,
  transport/backpressure, and real-binary execution belong to ordered corrective children and cannot
  be inferred from these contracts. Process-tree ownership and revocation-before-termination are
  normative here; #2251 implements them and #2258 qualifies the platform backends before activation.
- No production traffic was migrated by Issue #2252; Issue #2256 owned route replacement and
  orchestrator wiring because this issue expressly forbade browser-route implementation. Issue #2958
  completed that removal by deleting the unmounted caller-authored authority scaffolding, so no
  second, unreachable delivery front door remains beside the server-owned path. No primitive was
  relocated out of it: the one-use proof store, envelope digest, branch and scope admission, ceiling
  clamp, and operator stop all already had live owners, and the boundary assertions its tests
  carried moved onto `gitDelivery/runBoundAuthority.test.ts`.

## Alternatives considered

### Confirm a browser-authored envelope

Rejected. Validation can prove shape, but cannot make caller-selected roots, scopes, ceilings, or
budgets authoritative.

### Put adapter launch configuration in the shared request

Rejected. It would make browser-safe contracts a process-authority and credential transport.

### Add a coding-specific workspace or editor registry

Rejected. Existing task-workspace and editor-agent authorities already own those invariants.

## Amendment — Issue #2951 makes egress qualification part of runtime qualification (2026-09-12)

Issue [#2951](https://github.com/oscharko-dev/Keiko/issues/2951) corrects D4–D5: process-tree
ownership is necessary but is not proof of network confinement. Every coding-runtime launch now
requires both the existing owned-tree qualification and a policy-specific OS egress decision before
the spawn boundary is crossed.

### D6 — Runtime/model source determines the exact egress profile

`keiko-sidecar` with `keiko-model-gateway` is loopback-only: it may reach the authenticated Keiko
gateway/BFF and never the public network. `codex-cli-adapter` with
`chatgpt-codex-subscription-profile` retains its distinct reviewed enterprise-proxy or explicitly
approved direct-egress policy; it must not be redirected through a nonexistent gateway proxy. A
source/profile mismatch is invalid rather than coerced to a nearby policy.

Environment variables can configure a reviewed proxy, CA identity, or direct-egress decision, but
they are not enforcement. A long-lived runtime is available only when a release-qualified OS backend
can enforce that exact policy and return launch-bound attestation. Missing backend, stale or invalid
policy receipt, wrapper failure, or attestation mismatch prevents spawn. Autonomous delivery cannot
continue without this boundary; less-authoritative modes may expose only their existing no-sidecar or
read-only degraded behavior and never an unsandboxed runtime.

### D7 — Network and tree lifecycles are one supervised lifecycle

The wrapper is the root executable handed to the same native/dev owned-tree supervisor. Stop,
takeover, signal, crash, restart, reconciliation, and cleanup therefore apply to the sandbox wrapper
and all of its descendants; there is no separately owned sidecar outside the tree. Successful launch
returns only content-free attestation binding the backend/platform, runtime/model sources, Authority
Envelope digest, reviewed-egress receipt, and policy/proxy/CA digests.

## Amendment — Issue #3878 shows the model's reasoning in the live timeline (2026-10-06)

Owner decision (2026-10-06): the Coding Workbench timeline shows the model's own reasoning. Until
now the timeline stated that it "never exposes private reasoning", and the model gateway discarded
the reasoning that providers return beside the answer (LiteLLM's `reasoning_content`).

### D8 — Model reasoning is transient live content, labelled, opt-out, and never evidence

- **Default on, operator opt-out.** A coding turn's gateway call, which carries the explicit
  `reasoningDelivery: "forward"` that only the coding sidecar route sets, forwards the model's
  reasoning unless the gateway configuration sets `codingReasoningDisplay: "off"`; with the switch off
  the gateway still parses reasoning and suppresses its display. Other surfaces do not receive it,
  also one that borrows the `coding-workbench` latency profile for its timeout floors (ADR-0003,
  #3873 F23).
- **Qualified protocol continuation, independent of display.** For default and shared-history profiles, the sidecar discards
  runtime-echoed reasoning fields and reasoning-only assistant messages rather than forwarding those
  fields directly (#3873 F23). Providers omit prior reasoning by default. An explicit
  `providers[].reasoningHistory: "required-with-tools"` requires all historical assistant reasoning
  when a tool catalog is advertised; `"current-turn"` retains only assistants after the last human
  message. `reasoningHistoryField` selects the qualified wire field, `reasoning_content` by default
  or `reasoning` for a provider that requires that spelling. No alias-name inference enables it.
  The gateway captures the successful complete response before display suppression; failed,
  cancelled and output-truncated attempts do not supply continuation. Its state is memory-only,
  bounded to 16,384 entries and 128 MiB (reasoning plus assistant payloads; 2,048 and 32 MiB until
  the 2026-11-24 owner decision). A successful restore
  refreshes both expiry and eviction priority; idle entries of an ended turn expire
  after 30 minutes on the next lookup. The turn that is still running does not expire while it waits
  (at most 24 hours, for a turn abandoned outside the gateway). Keys bind the trusted session/run, provider configuration,
  most recent human message and exact assistant payload. Conflicting successful reasoning for
  an identical payload is ambiguous and refused. Chat's split persisted tool pairs may be restored
  only against the exact saved group, including its original prose and parallel calls; fitting old
  tool observations does not change the response identity. Runtime echoes never populate this state.
- **Detected, not configured (amended 2026-11-13, #4351).** A deployment with no `reasoningHistory`
  or `reasoningContinuation` setting is not left to fail. When a provider answers a tool-turn
  continuation with an HTTP 400 that the gateway attributes to no other cause (not a context
  overflow, an admission refusal, an exhausted output budget, an empty answer or a rejected tool-call
  shape), and the current turn holds the retained reasoning of every assistant message, the gateway
  retries that one model request once with the current turn's reasoning restored. The retry is the
  closed steered-repair reason `reasoning-restore-repair` on `gateway.retry.scheduled`, counted
  against attempts and spend like every discarded attempt; it repeats the model request only (a tool
  that already ran is never executed again, a write is never replayed), and a stream is retried only
  before its first chunk. Only a successful retry teaches anything: the deployment is then remembered
  as wanting its reasoning back and behaves as `"current-turn"` from the next request on. A second
  rejection surfaces the original error and learns nothing. A learned deployment can also be wrong
  or change: when it rejects a continuation that carried its reasoning with an unattributed HTTP 400,
  that one retry (the closed reason `reasoning-withhold-repair`, never a second retry for the same
  call) is sent without the reasoning, and its success unlearns the deployment (state `unlearned`);
  a failed retry changes nothing and surfaces the original error. To make the retry possible, the
  reasoning of a tool-calling response is now kept for the CURRENT turn even without a setting (same
  caps, TTL, redaction and binding to the trusted session, provider configuration and generation,
  memory only); it is dropped as soon as the turn ENDS (a final answer, a failure or a cancellation
  of a gateway call), and it is kept beyond the turn only for a
  configured or learned deployment. A turn that ends outside the gateway (a Chat round cap, a tool
  error with no further model call) makes no more requests, so its entries go when a
  request with tools to the same deployment carries that turn as history; otherwise they are no longer
  used after the 24-hour open-turn ceiling and leave memory with the next cleanup after that, by the
  entry and byte caps, or with the gateway. A title, a compaction or a subagent call beside the turn
  drops nothing. The learned
  current-turn fact is one content-free flag per deployment fingerprint, lives with the
  gateway instance (so it is gone with a configuration generation change), is never persisted and is
  never logged beyond the closed `gateway.reasoning-history` states `learned` and `unlearned`. An explicit provider
  setting always wins. Settings > Models shows the fact as "Returns its reasoning on tool turns:
  detected". This replaces the earlier statement that providers omit prior reasoning unless a setting
  says otherwise; no alias name decides anything.
  Provider prompt admission and the token counter include the same reasoning projection as transport.
  Same-generation context-window refinements join state, including in-flight writers; actual
  generation changes start independent state (old admitted references stay pinned). Required state
  that is missing after a restart, expiry or capacity eviction is not replaced by an invented
  placeholder: the steps up to the gap go on as one marked record in a user message, one JSON line
  per entry, without reasoning (state `folded`). A deployment without a setting that
  has sent reasoning through this gateway, or whose rejection names reasoning, is answered once that
  way (`reasoning-fold-repair`); when that happens at the start of a later turn and succeeds, the
  deployment behaves as `"required-with-tools"`. The demand for earlier turns' reasoning is
  remembered beyond a restart, as a configuration fingerprint, where the rejection names reasoning
  (state `learned-kept`); otherwise it lasts until the configuration changes or Keiko restarts
  (state `learned-until-restart`).
  Full-history providers still use the existing fresh Coding session/history replay path for native
  resume and fork requests.
  Every OpenCode V2 startup handshake uses a scratch session. The gateway answers its exact
  probe locally with a short terminal reply, so OpenCode completes the step without sending an
  empty-answer continuation. The handshake verifies that the scratch ID differs from the bound
  working session ID and removes the scratch session before the first task prompt. Model admission
  and the running-only CI-repair recheck retain their usual authority checks.
  The Activity Log records `gateway.reasoning-history` states and byte/message counts only.
  The text beside a tool call remains ordinary assistant content and is preserved (#3907 AC3).
- **Runtime part types require version qualification.** OpenCode's admitted source
  [converts failed or interrupted reasoning to ordinary text](https://github.com/anomalyco/opencode/blob/68bc26b7da1990ce10ffecfbc1e09eb13aa5d824/packages/core/src/session/runner/to-llm-message.ts#L155).
  The inspected upstream snapshot
  [drops those reasoning parts instead](https://github.com/anomalyco/opencode/blob/008619ae06cd00dc21f60e4bdb29c04a60b07b6b/packages/core/src/session/runner/to-llm-message.ts#L142).
  The sidecar cannot recover a part type already lost by the runtime. Qualified profiles reject
  unknown assistant payloads inside their required history window; `current-turn` does not validate
  older ordinary text before a later human message, and the default profile does not restore or
  validate reasoning history. Therefore this contract does not promise removal of failed reasoning
  that a runtime has relabelled as text. A runtime upgrade or repair needs its own failed-turn replay
  qualification; readable-text heuristics must not erase legitimate assistant content.
- **Native session-owned protocol continuation.** The mutually exclusive provider contract
  `reasoningContinuation: "required-with-tools"` uses the authenticated native session rather than
  the shared transient history cache (#4059); `reasoningHistory` and `reasoningHistoryField` cannot
  be combined with it. The qualified field is `reasoning_content`. Its context hook reads canonical
  `session.context` and removes excluded rounds from the lowered context before provider serialization:
  aborted, unfinished and foreign-model rounds with orphan results, and retains valid completed
  length continuations and compaction checkpoints. The run registry and retained manifest bind
  primary and required model routes; changed or unproven routes start fresh. This path preserves
  existing native resume/fork, independently of display, while exact state must pass the current
  credential floor and byte/context/spend admission. Missing, conflicting, secret-bearing or oversized
  state fails closed. Evidence carries only registered counts and closed outcomes. The transient
  history continuity limit and part-type qualification above apply to the shared policy; they do not
  replace this native context qualification.
- **Shown as what it is.** The sidecar hands reasoning to the managed runtime as
  `reasoning_content`; the runtime records it as a reasoning part, and the live safe-activity
  projection carries it beside its assistant message, never inside the answer. The timeline shows
  it as a collapsible "Model reasoning" block labelled as unverified model reasoning, collapsed
  until the reader opens it. The label is the opened block's first line and the timeline's boundary
  copy, not a badge on the summary: the summary sits among tool rows whose badges are statuses, and
  a warning-coloured "Unverified" there read as a failed check on every step (#3897, owner
  feedback 2026-10-27). It stays collapsed also while its turn streams. The session stream is a
  `role="log"`, whose additions a screen reader announces, so up to 8 KiB of unverified reasoning per message
  must not crowd out the answer: a collapsed block exposes only its summary, and an opened block
  keeps its streaming text out of the announcement with a nested `aria-live="off"` (#3873 review;
  an earlier text opened the block while its turn streamed). The boundary copy says what is shown
  instead of promising that reasoning is never exposed.
- **It streams from the runtime's delta events, not from its history.** The pinned OpenCode 2.0.10
  persists a streamed text or reasoning part only twice: empty when its block starts and complete
  when the block ends, which for the OpenAI-compatible protocol is when the whole response finishes.
  The words in between travel only as ephemeral `session.text.delta` and `session.reasoning.delta`
  events; each names its assistant message and an ordinal numbering the parts of its kind in that
  message from zero, and no history read ever returns them. A timeline built from history alone
  would show the reasoning and the answer together, complete, when the response ends (PR #3876
  review; measured against the pinned runtime with a slowly streaming provider). The history
  projection therefore reads each text and reasoning part through a bounded live overlay
  (`opencodeV2LiveText.ts`), fed by every event of the run's session as it arrives and before sync
  hints are coalesced. A part is tracked from its `started` event and grows by its deltas in order;
  the history's n-th part of that kind is the part with ordinal n. A delta for a part that was never
  seen starting, for a part the replaced event stream had been feeding, for a part that reached its
  bound, or that is malformed extends nothing and is counted: a gap in the middle of a text would
  show words the model never wrote in that order, so such a part shows what it has until the history
  shows it complete. Text is bounded by the history's own part bound (64 KiB), reasoning by the
  projection bound, cut on a whole character exactly where the projection cuts the finished part, so
  the live text is always a prefix of what the history later shows; a part that bound cut, live or
  finished, is named to the timeline as cut (the `text-cut` signal), never shown as whole, while
  Coding History keeps the finished part whole; a half surrogate pair waits for
  its other half. When the history shows the part complete and extends what streamed, the persisted
  text takes over and the live text is spent, so nothing is appended twice; a complete text that does
  not extend the shown text keeps the shown text and is counted, because the timeline cannot take
  words back. Coding History records only the persisted part, never the live text, so a turn cut
  short leaves no partial answer and a streaming turn does not rewrite the stored message on every
  delta. A history that grows by suffix on its own is shown as before.
- **Reads are coalesced, and the log says by how much.** A live turn can emit an event for every
  streamed token, and each sync hint costs one history read, so the pump folds the plain hints that
  pile up while a read runs into one, and a control hint's read covers the plain hints queued before
  it (control hints are never dropped and keep their order). Production spaces ordinary history
  reads by at least 100 ms using a monotonic clock, so a fast response cannot force another full
  read for each streamed delta. Control hints, source failure and source end flush immediately;
  every live delta is still observed before coalescing. Every event is therefore a hint
  delivered or an event merged, apart from the hints still queued when the run stops;
  `mergedEventCount` on `coding-runtime.history-projection` is the number merged since the previous
  line, so a timeline that lags or skips an update is explained by how many events one read stood
  for (PR #3876 review).
- **A read follows the newest messages, not the whole run (#4104).** Re-reading and re-projecting the
  session on every hint cost the conversation's length per event. Once the previous pass is
  committed and caught up, the projection plans an anchor — a message a bounded number (32) of
  messages before the end — and the read (`recentMessages` with the anchor) stops there, handing the
  projection only the messages from it on. The runtime completes a streamed part in place, so every
  message from the anchor on is read and projected again, while the older messages, their candidates
  and the conversation Coding History captured from them are carried over. The projection resumes
  with the anchor's own scan state (the prompt answered and the background children launched
  and reported so far), so the output equals a full projection of the same session. A complete read
  takes over, and the line says so with `readMode`, when the anchor is no longer in the session
  (`anchor-lost`: a revert or compaction), every 256 tail reads (`verify`, which catches an edit to
  a message older than the tail), after a pass cut at the 256-event cap or with an uncommitted page
  (`full`), and while a message older than the tail still holds live text the history has not shown
  complete. `readMessageCount` and `retainedMessageCount` count the messages handed over and carried
  over. The continuation's complete read (`mode: "complete"`, 4096 messages, `history-oversized`) is
  unchanged.
- **Bounded, and the first content to go.** Reasoning keeps to half of a message's live byte
  budget, yields room to the answer within its message, and is the first content evicted under turn
  or feed byte pressure; the newest message keeps the reasoning that may still be streaming.
- **Never evidence.** D4's durable rule is unchanged: reasoning never enters Coding History,
  evidence, a support export or the Activity Log. Durable lines record only counts — reasoning
  events, bytes, provider-reported reasoning tokens, frames and a closed disposition — never text.
  The live overlay is counted the same way: `coding-runtime.history-projection` carries
  `liveDeltaCount` (deltas that grew a live part), `liveDroppedCount` (deltas that extended
  nothing) and `liveDivergedCount` (parts whose complete text did not extend what was shown) since
  the previous line, and a pass that changed nothing writes no line, so its counts wait for the next
  one.

## Amendment — the run status names a model gateway that is being retried (2026-10-07)

Review of PR #3876 (F11/F21 of the live qualification, #3873): during a provider outage the coding
sidecar gateway retries for its outage window (ADR-0003, then ten minutes by default, thirty since
2026-11-24), the turn waits
silently, and the run status read "Waiting for the model" for the whole window — the same words as a
slow generation. A second thread of the same review found the same silence before a call's first
attempt, where it is the circuit breaker or a provider cooldown, not a failed attempt, that holds
the call. A third found that the fact was published once per call although the Workbench reads the
newest frame of the replay: a later frame hid the outage while it went on, a call the run cancelled
left the fact standing while the next call generated, and a publication the replay refused was never
repeated.

### D9 — The sidecar route publishes three body-free gateway facts to the run's event replay

- **Where they come from.** `GatewayCallRequest.retryObserver` (ADR-0003) hears a call's outage: a
  failure that says the provider is unavailable (a timeout, a refused connection, a retryable 5xx, a
  rate limit) was met with a scheduled retry, the call's admission began to wait for the circuit
  breaker (open, or its half-open probe slot saturated) or for a cooldown the provider announced, or
  a call it heard settled. The coding sidecar route hands every model call such an observer. The
  first retry or wait of a call is published as `model-gateway-retrying`; the answer that ends the
  outage as `model-gateway-recovered`. The wait matters on its own because a call's first attempt
  follows no failed attempt: a turn the runtime retries after an earlier call outlasted the window,
  or a run whose first turn starts during an outage, queues behind the open breaker or another
  run's probe with no retry to announce. A steered repair or a schema correction answers the
  model's own output, so it is never announced as a retry. A wait that cannot fit the call's window
  never begins and is not announced; that refusal is the turn failure alone.
- **One frame per outage while it is the newest, and again when it is not.** The Workbench reads
  the newest frame of the run (below), so the fact stays one frame per outage only while it is that
  frame. A later frame of the run (a pause or resume, a mode change, a research revoke, a tool
  event) ends the phase on the client while the call keeps retrying; the call's next retry or wait
  then publishes `model-gateway-retrying` again, and the route asks the replay
  (`CodingRuntimeEventHub.modelGatewayRetrying`) rather than remembering its own last publication.
  A publication the replay refused (`published=false`) does not count as published: the call's next
  notice tries again, and an answer that follows only refused facts publishes no recovery, because
  there is nothing on the replay to recover from.
- **A call that ends without an answer.** A call that fails for good (its window refused the wait,
  or it exhausted its retries) publishes no closing fact of its own: its turn-failure frame (D3)
  follows and is the newest frame. A call the run cancels while it is retried or held (the client
  went away, the transport was cut, the route deadline ran out) ends with neither an answer nor a
  turn-failure frame, so `model-gateway-recovered`, which says a call was answered, would be false
  and silence would leave the fact standing while the next call generates. The route therefore
  closes it: when the call ends, after its answer or failure frame has been settled, a call whose
  fact is still the newest frame of the run publishes `model-gateway-retry-stopped`. The route
  decides this when the call ends, not when the observer hears `settled failed`, because only then
  is it known whether a failure frame followed. A run that is no longer live (stopping or settled)
  has no status to show, so nothing is published for it and the gateway's own lines are the record.
- **What they are.** Three SSE-only runtime event kinds of their own
  (`CodingWorkbenchGatewayEventKind`), not adapter events: the runtime never produces them. A frame
  carries no count, text, identifier, failure code, outcome or trust marker, and the contract
  validator refuses any of those on it. They are ordinary, evictable replay frames: never critical,
  never the run's last model-call failure, so a retry is no failure and cannot demote or crowd out a
  real turn failure.
- **What the Workbench does with them.** The newest event the Workbench holds for the run decides:
  while it is `model-gateway-retrying`, the run status names the phase "Model gateway unavailable,
  retrying" instead of "Waiting for the model". The recovery fact, the retry-stopped fact ("Model
  gateway retry stopped" in the run details) and any later event of the run (a failed turn, a
  pause, a settlement) end the phase, so a lost closing frame cannot leave the status claiming an
  outage for good. A decision the run waits for still takes precedence. This is the one phase that
  joins the status sentence itself, which is the polite, atomic live region (`role="status"`): a
  screen reader announces "Running. Revision 4. Model gateway unavailable, retrying." where it had
  read only "Running" for the whole outage, and the status line shows the phase once, not a second
  time beside the sentence. The other phases (waiting for the model, running a tool, running a
  verifier, waiting for a decision) change with every step, so they stay visible beside the
  sentence and are not announced.
- **Evidence.** Each publication, refused or not, leaves one body-free
  `coding-sidecar.gateway.retry-surfaced` line under the run's correlation: the run revision and
  state, the fact (`retrying`, `recovered` or `retry-stopped`), what a `retrying` fact followed —
  the failed provider `attempt` of a retry, or the `waitReason` that held the call's admission
  (`provider-cooldown`, `circuit-cooldown` or `probe-saturated`, the reason of the
  `gateway.circuit.wait` line it joins on) — with the retry policy the call ran under, and whether
  the replay took it (`published`, `publicationReason`). A refused publication is a warning. The
  gateway's own `gateway.retry.scheduled` and `gateway.circuit.wait` lines remain the record of
  every individual retry and wait.
- **Two attempt numbers, on purpose.** The `attempt` of a `retry-surfaced` line (and of the
  observer's notice it comes from) counts the failed provider attempt the retry follows, from 1; a
  steered repair is not a provider attempt and is not counted. The `attempt` of the
  `gateway.retry.scheduled` line of the same retry counts every attempt of the call, the repair
  included. After an exhausted answer that was repaired and then met an unavailable provider, the
  repair is scheduled as attempt 1 and never announced, and the retry after the 503 is scheduled as
  attempt 2 and surfaced as the retry that follows provider attempt 1. Both lines carry the turn
  request's correlation id, so the difference is read, not guessed; the numbering is pinned in
  `gateway.coding-outage.test.ts` and, through the route, in `coding-sidecar-gateway.test.ts`.

## Amendment — the Coding Workbench runs the native OpenCode service (2026-10-23, #3897)

Owner decision, 2026-10-23: the Coding Workbench offers the original OpenCode service as it runs
standalone. Keiko is the foundation around it, not a replacement for its parts. D4's sentence
"production currently continues to deny native workspace effect tools" is superseded by D10 below.

### D10 — The native tool profile binds the autonomy mode through supported hooks

- **One profile selects it.** `productionOpenCodeToolProfile()` in `deps.ts` is the server-owned
  selection of the `native` profile on macOS (`OPENCODE_TOOL_PROFILES`; Linux and Windows map to
  `direct` until a native boundary is qualified there); no request field can select a profile. The mapped `direct` and `code-mode` profiles remain available to tests and to an
  explicit server selection, and the governed `keiko_*` catalog, the tool facade and Chat
  repository search stay in place for the surfaces that use them.
- **Windows qualification (#4068, 2026-10-26).** The task owner explicitly retained the mapped
  `direct` profile for this qualification. Profile selection alone does not establish availability:
  production Windows gateway confinement still refuses before spawn. The
  [Windows record](../qa/opencode-windows-qualification.md) distinguishes executed helper proofs,
  unavailable native capabilities and remaining install/service blockers. No mapped result may be
  labeled native or close unexecuted Windows acceptance criteria.
- **The runtime keeps its own tools, agents and configuration.** The launch configuration of the
  native profile (`opencodeLaunchProfile.ts`) names no ordinary action: it denies only the
  mode-independent `external_directory` escape (admitting the run's own plan directory), keeps
  `update` and `share` off (a session is never published, and OpenCode has no share operation;
  the equivalent is the human's local export and import of a task's Coding History, D4), keeps the single `keiko-runtime` provider behind the Model
  Gateway, and enables native snapshots. A call the producer settles with its closed `permission.rejected` error type (a configured rule such as this escape deny, Keiko's policy hook replying reject, or a person pressing Deny; the token names no origin, and its message is never read) projects as a denied card, live and in Coding History, and `coding-runtime.native-tool.denied` records it once per call (#4271). Its closed reason is a permission rejection unless the call already carries a declined or expired approval. The run correlation and a digest of the tool call id join it to the policy outcome when supplied. A matching `coding-runtime.native-policy.decided` line exists only when Keiko's policy hook made or relayed the decision. The producer appends configured rules after each built-in agent's own
  rules and the last match wins, so any configured rule naming an ordinary action would replace an
  agent's own denial: the earlier blanket `allow` (and a blanket `ask`) let the Plan agent write
  project files in Full access (#3897 review). Without it every built-in agent keeps the producer's
  rules (https://opencode.ai/v2/docs/agents/#builtins): Plan cannot edit project files and may
  write only its plan directory, Explore keeps its read-only `*` denial, General cannot launch
  subagents. The policy hook then narrows whatever an agent's rules allow or ask; an agent's own
  `deny` is final before the hook. Agent selection is therefore independent of the Keiko mode:
  Full access is not Build, and Plan stays read-only in every mode. The real-binary suite
  (`opencodeNativeProjectBoundary.real.test.ts`) pins it with the production plugin and a facade
  that allows everything: Plan's project write leaves the file unchanged without asking the hook,
  its plan-file write and Build's write go through.
- **Machine-wide OpenCode configuration stays out (#4271).** OpenCode reads
  `/Library/Application Support/opencode` and the `ai.opencode.managed` managed preferences and
  lets them win over the configuration Keiko supplies. The native profile runs on macOS only, and
  its kernel read boundary admits neither tree, so a value placed there cannot change a run. A
  backend test pins that boundary. Linux and Windows map to `direct`, whose governed catalog does
  not take its authority from OpenCode configuration; a future native boundary there must close
  `/etc/opencode` and the Windows equivalent before it qualifies.
- **A native run readies only with its governing plugins active.** No configured rule stands in for
  the policy hook, so the fail-closed property lives in readiness: after the protocol digest the
  adapter enters the `policy-plugin` phase, which polls the producer's admitted `GET /api/plugin`
  (`plugin.list`) for at most ten seconds until `keiko.native-policy`, `keiko.native-context` and
  `keiko.native-delivery` are `active` from Keiko's own generated files
  (`opencodeNativePluginReadiness.ts`). A failed or
  unparsable plugin, a required id claimed from another file or twice, or a plugin still missing
  when the bound runs out refuses the start (`runtime-profile-open`) before any session or prompt.
  The real-binary suite shows an absent and an unparsable policy plugin never read as ready and
  the production launch does. A configured `deny` is applied before the hook and cannot be raised
  by it (an `external_directory` read is refused with the facade never asked). Repository text
  decides nothing about authority: the policy hook runs after OpenCode's own rule evaluation.
- **Code Mode stays available (owner decision, 2026-10-23); no rule names its `execute` action.**
  The native profile offers the producer's `execute` tool with the ordinary tools, and its catalog
  lists exactly the eight `tools.opencode.*` management tools (session rename and move, worktree
  create, list and remove, model search, MCP resource listing and reading); `read`, `edit`,
  `shell` and `write` are not callable inside it. **OpenCode 2.6 (#4940):** the producer now runs
  a direct tool from a program when the program names it, although the catalog does not list it.
  The generated policy plugin refuses that: its `execute.before` hook blocks every call made inside
  a program whose tool is registered with `codemode: false` (the producer's own test for what
  belongs to Code Mode), and first asks the policy under the unclassified action
  `codemode_direct_tool`, so the refusal is recorded as `coding-runtime.native-policy.decided`
  (`permission` `other`, `unsupported-action`). The same hook covers Keiko's own tools. 2.6 also
  raised the subagent nesting default to 2 and no longer denies `general` the `subagent` tool;
  Keiko sets `experimental.subagent_depth` to 1, and a child is offered no `subagent` tool. Facts of the pinned producer that the policy
  plugin's governance of Code Mode relies on, each pinned by the same real-binary suite through a
  test-only probe plugin: `tool.hook("execute.before")` fires for the `execute` call (input
  `{ code }`) and for every nested call, under the effective tool name (`opencode_worktree_create`)
  and the nested input, with the outer call's id; the event has no verdict field, a throw blocks
  the call (a nested throw reaches the script as a catchable error whose message is the model's
  result, a throw for `execute` ends the script before it starts with the producer's error
  envelope), and the call's `input` can be replaced while its `tool` cannot be renamed.
  `permission.hook("evaluate")` fires only for the nested tools that assert a permission:
  `opencode_read_mcp_resource`, `opencode_list_mcp_resources` (whose producer default is already
  `allow`) and `worktree_remove` (as `edit` on the worktree directory); worktree creation, session
  moves and renames, model search and the worktree listing assert nothing, and the `execute` call
  itself evaluates no permission. The generated plugin therefore decides the Code Mode program
  itself through `tool.hook("execute.before")`: the policy classifies `execute` as command
  execution, so Ask for approval and Supervised workspace ask before a program starts and a
  refusal blocks it before it runs. The human reviews the program itself: its text, split at line
  breaks into the bounded review resources (64 × 2,048 characters; a longer line is refused as too
  large to review), is the ask's resource and is never logged. A `fetch` inside an admitted program
  asserts the `webfetch` permission since OpenCode 2.2, so the policy decides it like the ordinary
  tool; the kernel egress rule stays underneath (loopback below Full access). The `opencode_session_rename` tool, which asserted no permission and was decided by nothing, is now
  governed like a move: it sets only the title of the run's own session, so it is allowed in every
  mode for that session and refused for another, one line of at most 200 characters. The worktree
  listing and the model search change nothing and stay reads.
  **History (#4359, 2026-11-14):** the retired OpenCode 2.1.4 did not decide a nested `fetch`
  (it produced no `webfetch` decision line; only the kernel egress rule stopped it below Full access
  and Full access reached the open internet), so the program card had to stay while that runtime was
  approved. OpenCode 2.2.5 decided it, and so does 2.4.1, the one runtime Keiko approves (the next
  bullet).
- **The Code Mode program passes without a card on a runtime that decides every nested effect
  (#4359, owner decision of 2026-11-14 with its three conditions).** The program asserts no
  permission and can only call its nested tools, so the card for the program itself reviewed
  nothing the nested decisions do not already decide. The condition is a fact about the runtime, not
  a setting: the runtime's pin in `opencode-runtime-pins.json` carries `decidesNestedEffects`, set
  only after every effect kind was observed live in Ask for approval and Full access
  (`coding-runtime.native-policy.decided`, counts and closed values) on that exact version. On
  2.2.5: session move and rename (own session, inside the workspace), worktree creation (ask in
  every mode), worktree removal (`edit`), MCP resources and every MCP tool including a Jira write
  through the relay (`mcp`), and `fetch` (`webfetch`: refused below Full access, allowed in Full
  access) each reach their own decision; only the worktree listing and the model search, which
  change nothing, decide nothing; edit, write and shell are not callable inside a program and its
  interpreter has no process, module or environment access. For such a runtime the program is a
  plain computation: allowed in every mode and no longer sent for review, so the 64 × 2,048
  character review bounds no longer refuse a long program. A runtime whose pin does not say so
  (absent, false, an unknown version) keeps the card exactly as before and refuses a program that
  offers no text to review: the decision fails closed. Hard denials are unchanged
  (`opencodeCodeModeProgram.test.ts`, one pin per effect kind). Measured 2026-11-14 on OpenCode 2.2.5 from the 1.1.5 npm runtime package (`coding-runtime.native-policy.decided`, closed values only; one program per row and mode, each with the program's own line first), and again on 2.4.1 (2026-11-24, #4546) by the permanent real-binary test in `opencodeNativeQualification.real.test.ts`.
  `fetch` is refused rather than asked below Full access because the run has no route outside the
  machine in those modes: the capability-availability rule of this section's web paragraph and
  ADR-0138 D4 (parity Q5), not a defect. A Jira write is exactly one card: the `mcp` ask is the plain
  Jira write card, bound to the digest of the dispatched arguments (`nativeMcpInvocationId`), so
  changed arguments are never approved by it; a write the template gate refuses is refused before
  any card. Listing and reading the resources of the run's own managed server is the human's own
  grant (the Pod was chosen for the run) and asks nothing.

| Effect a program can cause                      | Permission the policy decides | Ask for approval                 | Full access             |
| ----------------------------------------------- | ----------------------------- | -------------------------------- | ----------------------- |
| Session rename (own session)                    | `opencode_session_rename`     | allow, low                       | allow, low              |
| Session move inside the workspace               | `opencode_session_move`       | allow, low                       | allow, low              |
| Session move outside the workspace              | `opencode_session_move`       | deny (`workspace-escape`)        | deny (`workspace-escape`) |
| Worktree creation                               | `opencode_worktree_create`    | ask, high                        | ask, high               |
| Worktree removal                                | `edit` (the directory)        | ask, medium                      | allow, medium           |
| MCP resource listing and reading (managed Pod)  | `mcp`                         | ask, medium (now allow, see ADR) | allow, medium           |
| MCP tool call, Jira read                        | `mcp`                         | allow                            | allow                   |
| MCP tool call, Jira write                       | `mcp`                         | ask (the one write card)         | allow                   |
| Web fetch                                       | `webfetch`                    | deny (`mode-denied`)             | allow, medium           |
| Worktree listing, model search                  | none (pure reads)             | none                             | none                    |
| File write, edit, patch, shell, sub-agent start | not callable from a program   | not reachable                    | not reachable           |


- **A Code Mode session move stays inside the task workspace (#3903 AC4).** The policy plugin sends
  `opencode_session_move`'s `directory` and the session it names to the policy. The run's own
  session may move to an existing directory inside the task workspace, named by its absolute,
  normalized path with no symbolic link on the way; that is navigation inside the workspace, so it
  is a read in every mode. The run's session tree records the directory before the move happens
  (at most 8), so the child sessions and background jobs the moved session starts are still the
  run's: the runtime lists a job under its session's directory, and the tree's stop reaches it
  there. Another session, a place outside the workspace, a symbolic link, a file, a missing or a
  relative directory are refused (`unsupported-action`, `workspace-escape`) and move nothing. The
  Files root, the Authority Envelope and the task binding stay the task workspace. A moved session
  is not retained for a later continuation: the retention audit finds its directory changed
  (`session-mismatch`), so the follow-up starts a fresh session.
  `opencode_worktree_create` adds a new branch and worktree, so the policy classifies it as a
  delivery-scoped action the human decides in every mode, Full access included; the hook sends the
  name it carries, which must be one plain name (letters, digits, dots, dashes, underscores, at
  most 64). An approved request is provisioned by the existing managed task-workspace owner
  (`opencodeNativeWorktree.ts` over `WorkspaceProvisioningService.provision`): a new task workspace
  from the active workspace's repository, branched from the run's current task branch, recorded
  with the run's correlation. The producer's own call is always blocked, so no unmanaged git
  worktree is ever added; the model reads Keiko's result, labelled creation only, as the call's
  message. The run keeps its
  binding: the new workspace opens as its own task, and the model's own session move into it stays
  refused. The decision line records how it ended (`worktree`: `provisioned`, `resumed`,
  `unavailable`, `workspace-changed`, `provision-failed`).
- **A task continues in a workspace provisioned from its own only as a fork started there (#3903
  AC4, #3902 AC3).** The person switches to the new managed workspace (Task Workspaces) and forks
  the task; the new run is minted, bounded and approved for that workspace like any other, and the
  source run keeps its binding (no live rebinding, no second path). The continuity context names
  the run's provisioning source: the one other settled managed workspace of the same repository
  whose task branch is the run's base branch (`provisioningSource`, `opencodeNativeWorktree.ts`;
  none when there is none or more than one). The retention store admits the fork's entry only when
  its manifest is bound to exactly that source's key (its workspace id and root), only for
  `purpose: "fork"`; any other key stays `workspace-changed` and leaves the entry. The copy passes
  the unchanged audit (no grant, credential, pending input or staged revert) at the source's
  location, and the runtime's own `session.move` (`POST /api/session/{sessionID}/move`, admitted
  for this alone, re-projected pins 2.1.4 `941a8788…` and 2.0.10 `285ecf83…`) places the session at
  the run's root before the fork; a refused move is `move-failed`, a session the move left
  elsewhere `session-mismatch`. The source task's entry is never touched and still resumes in its
  own workspace. Evidence: `coding-runtime.session-continuity` with `relocated: true` on the fork's
  line and the closed reason `move-failed`.
- **Accepted external references are read-only and named before the run (#3900 AC5).** The
  operator names directories in `KEIKO_CODING_EXTERNAL_READ_ROOTS` (absolute, separated like
  `PATH`, at most 8). `opencodeNativeExternalRoots.ts` resolves them once per native run, all or
  none: an entry that is not an existing directory reached without a symbolic link, a top-level or
  home directory, one that overlaps the workspace or the private state, or one inside a denied root
  refuses the whole set (`coding-runtime.native-external-roots.resolved`, closed reason, counts
  only). The one resolution binds the kernel read allowlist (`externalReadRoots`; the denied roots
  and credential names still win inside it), an `external_directory` rule per root that hands each
  read to the policy, and the producer's own local `references` (named `external-1`, …). The
  policy decides each read there as an `external-file` action of the run's mode (asked below Full
  access), keeps the workspace's sensitive-path and hard-link refusals, and refuses every write.
  OpenCode asks `external_directory` and then the tool's own permission from the same call. The
  directory card names the concrete file or directory the call opens: the producer's directory ask
  carries only the directory's pattern, so the policy plugin takes the absolute path a `read` call
  names from the call itself before it runs (a relative path names no target, and the card shows
  the directory). The person's approval covers that call's read or list of exactly that target,
  once, while it still resolves physically inside the approved directory, so one read is one card.
  "Exactly" follows the host's path rules: the call names its path as the system spells it and
  OpenCode writes its resource with `/`, so on Windows two spellings of one absolute path, also in
  another case, are the same target; a spelling with a `.` or `..` segment never is, because the
  system resolves `..` after a link, not by text (parity row C08). A search names a pattern the card did not show, and every other action, file
  or link out of the directory is decided on its own. The decision line names the carried approval
  (`approvalCarried`), a refusal after it too, and carries no request id of its own. The
  Linux mount allowlist names no external root yet, so none is admitted there; repository
  references would leave the machine and stay refused.
- **Web search runs through the search integration the operator admitted (T15, #3903 AC3,
  PR #4064 review).** The pinned `websearch` asks the policy for its query and then calls the
  selected provider of the runtime's websearch service; with no provider selected it waits on the
  user's choice. The generated `keiko.native-delivery` plugin registers Keiko's provider, `keiko`,
  as that service's default (`ctx.websearch`), so the original tool, its permission ask and its
  result formatting stay OpenCode's, while the search runs in the server (`nativeWebSearch.ts`):
  only with an integration the operator admitted (`KEIKO_CODING_WEBSEARCH_ENDPOINT`, an Exa-style
  MCP endpoint, https or a loopback http service; an optional `KEIKO_CODING_WEBSEARCH_API_KEY` that
  never reaches the runtime: the provider receives it in its query string, so every occurrence it
  echoes, as sent, percent-encoded or form-encoded, leaves its answer before a result field is
  read), only for the exact query the run's policy has just allowed for that
  run (a one-use grant), and through the gateway's outbound transport with the deployment's proxy
  and CA, one POST to the configured host, no redirect, bounded time, bytes and results. With an
  integration, `websearch` is an internet action like `webfetch`: Full access allows it, narrower
  modes keep the honest refusal. Without one the policy refuses it at once in every mode
  (`unsupported-action`) and names the alternative, `webfetch` of a known URL, which Full access
  allows through the policy with inherited egress. `coding-runtime.websearch.performed` records the
  outcome, counts, sizes, duration and whether the key had to be removed (`credentialRedacted`),
  never the query, a result, the key or the endpoint. Real binary,
  production composition: a fixture-owned loopback search service answers one Full access search
  the model then reads; Supervised workspace and an unconfigured server search nothing.
- **An unoffered native tool name is the producer's to answer.** The gateway binds a native call
  by name only and grants nothing (ADR-0175 D2). A model that names a tool the request did not
  offer (a hallucinated `bash`, say) reaches OpenCode, which answers with its own unavailable-tool
  result and continues the turn, as standalone; refusing it at the gateway ended the whole turn.
  `gateway.tool-catalog.native-passthrough` counts such calls as `unofferedCount`. The mapped
  profiles do the same since #4944 (ADR-0003). A history row of an unoffered tool is shown as a step
  that failed; a row that says such a tool completed is still refused as `opencode-v2-tool-invalid`.
- **Narrowing cannot outlive the launch egress.** Seatbelt binds a native tree's egress when it
  execs (`openCodeNativeEgress`). A tree launched in Full access keeps inherited egress, so a
  resume that narrows it below Full access is refused (`authority-resolution-failed`, recorded on
  `coding-runtime.native-narrowing.refused`) instead of acknowledged while a shell or a Code Mode
  `fetch` keeps Internet access; narrowing between the modes below Full access applies in place.
  Continuing the same OpenCode session under a relaunched, narrower tree is not implemented.
- **Managed providers (#4089):** [ADR-0181](ADR-0181-shared-managed-mcp-host.md) adds a shared in-process protocol host for governed non-OpenCode consumers. Its server-declared providers do not enter the operator registry below; that registry, relay and OAuth contract remains unchanged. A Coding run reaches the managed Jira provider only for a Jira Pod the human picked in the composer for that run (owner decision 2026-10-30, #3907, `jiraPodId` on the start request): the pick is checked against the caller's own, ready Pods before the start confirmation is consumed, joins that confirmation, and becomes a run-local synthetic `jira` server of the same managed relay. The pick grants the Jira read tools in every mode; the Jira write tools keep following the autonomy mode (ask below Full access, allowed in Full access). A run without a pick has no Jira tools.
- **MCP servers come from the operator's registry, never from the repository (#3903, parity row
  C04, owner decision of 2026-10-24).** `mcp-servers.json` in Keiko's state directory, owned by the
  user Keiko runs as and writable by nobody else, is read for each native run at its launch
  (`mcpServerRegistry.ts`; the grammar is `parseMcpServerRegistry` in `keiko-contracts`, so Chat and
  other components can consume the same registry later). A local server is an absolute executable
  with literal arguments and literal, non-secret variables, a remote server an `https` URL, and every
  tool is named with its declared risk (`read` or `write`); a `{env:…}` or `{file:…}` placeholder is
  refused anywhere, because the runtime resolves it from its own environment and files. A file Keiko
  cannot trust (a link, another owner, group- or world-writable, over 64 KiB, not JSON, an invalid
  entry) admits no server. `opencodeNativeMcp.ts` writes the admitted servers as `mcp.servers` on the
  server-owned binding, always present so no lower layer can add one. The pinned runtime starts a
  local server as its direct child and hands it its whole environment, Keiko's gateway and tool
  capabilities and the service password included (proven on the original executable), so a server
  starts through `/usr/bin/env -i` with a fixed `PATH`, the run's private `HOME` and its own
  variables only. It runs inside the run's sandbox; its executable's install prefix is opened for
  reading under the same toolchain rule as the launcher's `PATH`, and the supervisor's resource
  coalition reaps it with the tree. Only a darwin or linux host has that env-scrubbing launcher; on any
  other platform (Windows today, #4068 W10) `openCodeNativeMcpAdmission` omits every local server not
  reached through the relay, with its tools and grants, rather than start it with the inherited
  environment, and `coding-runtime.native-mcp-local.refused` records the refused count only. A sandboxed
  Windows run keeps the relayed ones (ADR-0043 D21, "Local MCP servers"). This is a
  static refusal, not a Windows launcher and not a Windows qualification pass. A remote server is
  written only for Full access; without an
  operator-named issuer its OAuth stays off.
  The runtime exposes MCP tools through Code Mode, and every nested call reaches the policy as
  `<server>_<tool>`: a named local `read` tool is a vetted command (Ask for approval asks,
  Supervised workspace and Full access allow), a named local `write` tool a risky command (Full
  access allows), a remote server's tool internet use (Full access only), and the resource tools of
  admitted servers are reads of those servers. Every other MCP action stays unsupported. Evidence:
  `mcp.registry.loaded` (consumer, state, counts, a digest of the admitted definitions, the closed
  reason) and `coding-runtime.native-policy.decided` with `permission: mcp`; no server, tool, path
  or URL enters the log. Open: a confidential OAuth client's secret, a registry editor and the
  first consumer outside Coding.
- **A remote MCP server's static credential stays in Keiko, behind its relay (#3903 AC3).** A remote
  registry entry may carry `headers: { "<Name>": { secretEnv, prefix? } }` (at most 8, never with
  `oauth`): each value is read from the named `KEIKO_MCP_SECRET_*` variable of Keiko's own
  environment, so no credential is written in the registry and no other variable can be named;
  transport, connection, cookie and Keiko headers are refused. Keiko never hands the value to the
  run, though on macOS a variable exported into the environment that starts Keiko stays readable
  to a run's shell through `sysctl(KERN_PROCARGS2)` ("Launch secrets leave the exec environment"
  below, ADR-0184 D2). The run's binding addresses `/api/coding-sidecar/mcp/:relayId` on the same attested loopback origin as the
  Model Gateway, with `oauth: false` and two headers the runtime sends on every request,
  `X-Keiko-CSRF` (so the route keeps the ordinary CSRF guard, no exemption) and
  `X-Keiko-Mcp-Relay`, a capability minted for that run and that server (`mcpCredentialRelay.ts`,
  stored as a hash, compared in constant time). Its binding bound is derived in one place
  (`codingRunCeilings.ts`): twice the parallel-session ceiling of live runs, each with the person's
  `MCP_SERVER_MAX` servers plus Keiko's four Pod servers, so every setup the limits allow fits. A
  run's bindings are reserved together (`bindAll`): a relay without room for every server the run
  is bound to refuses the launch as retryable (`host-unavailable`, reason `mcp-relay-capacity`) before any tool
  configuration is published, never a run with part of its tools. The relay refuses a browser
  origin or a wrong capability before any request leaves, adds the credential headers and forwards
  the MCP Streamable HTTP request (GET, POST, DELETE; only `accept`, `content-type`,
  `mcp-session-id`, `mcp-protocol-version` and `last-event-id` pass, 4 MiB request, 32 MiB
  response) to exactly the registered URL through Keiko's egress (no redirect followed, loopback
  and private targets refused); a redirect answers 502. A server can answer with the credential it
  received, so the response is not passed through unread: the relay replaces every spelling of
  each header value and each bare credential that a JSON parser, a URL decoder or a browser turns
  back into it, before the run reads it. Each character may be written as itself, as JSON's
  `\uXXXX` or short escape (once, and again inside a JSON text), percent-encoded, as a form's `+`
  for a space or as an HTML character reference, in any mix; base64 and base64url text holding a
  credential is matched at each byte alignment. HTML references follow the WHATWG grammar a browser
  applies (PR #4064 review): a numeric reference takes every digit, leading zeros included, with or
  without its semicolon, and a named reference is the longest name of the table, case-sensitive,
  the legacy names also without their semicolon; every named reference standing for printable
  ASCII is recognized, and a reference Python's `html.unescape` drops (a control character or a
  noncharacter) counts as standing for nothing inside a spelling. Only text decoding to an exact
  credential is replaced, never a heuristic shape (`createSecretSpellingStreamRedactor` in
  `keiko-security`, which accepts printable ASCII secrets only); text that may still complete a
  spelling across the next chunk waits for it, and a line break never waits, so an event stream
  still flows event by event. A response that keeps a spelling open for more than 256 Ki
  characters, more than the longest credential spelled with its longest references needs, is cut
  off there and nothing it held is published (`credential-spelling-unbounded`). A credential needs
  at least 16 characters (`secret-too-short` otherwise): a shorter one could not be told apart from
  ordinary text, and its base64 core at every alignment has at least 20 characters, so none is
  left unprotected. A forwarded response header is read back by the run as it is (the
  session id is echoed on every request), so a header that spells a credential cannot be rewritten:
  the response is refused (502, `credential-in-response-header`). A server that deliberately
  re-encodes its credential some other way still receives it on every request; the relay keeps the
  credential out of the run's configuration and out of an echo, not out of a hostile server's
  hands. A run's disposal releases its bindings and ends every exchange it
  holds. The server-owned binding (`OPENCODE_CONFIG_CONTENT`) joins the
  shell environment denylist, so an agent's shell cannot read a capability. A server whose secret
  is unset, holds a line break or is shorter than 16 characters is left out with its tools. Evidence: `coding-runtime.mcp-relay`
  (bind: relayed and refused server counts with the first closed reason; request: method, status,
  request/response bytes, the count of replaced credential occurrences (`redactedCount`), duration,
  outcome `relayed`/`cancelled`/`refused`/`failed` with a closed reason and frames on failure);
  never a credential, capability, URL or server name.
- **Production MCP OAuth is centrally owned and relayed.** The shared Settings/connection
  composition described in ADR-0181 owns discovery, sign-in, refresh and encrypted custody for
  both Chat and Coding Workbench. Native runs receive only a run/server-bound relay capability;
  their `mcp.servers` configuration disables native OAuth. Successful sign-in and sign-out rotate
  a durable server credential epoch, invalidating old relays, catalogs and disclosure authority.
  The Workbench opens the central MCP settings to manage sign-in. No external OAuth credential
  is seeded into or harvested from a managed production run.
  The standalone native OAuth adapter and its real-executable proofs remain for explicit legacy
  compatibility without the shared composition. That adapter validates the operator's expected
  issuer, PKCE, resource, public client, unique request parameters and a plain loopback callback;
  its separate credential-seeding/scrubbing and retention guards still apply. These legacy
  proofs do not establish acceptance of the central OAuth browser workflow.
- **The plan tool is on (#3897, parity row T19, owner decision of 2026-10-24).** The pinned 2.1.4
  producer registers its plan tool `todowrite` only under `experimental.todo` (off by default in
  standalone), so a native run used to show no plan card. `createNativeOpenCodeV2Config` sets the
  switch on the native profile. The policy classifies the `todowrite` action as a read in every
  mode, Ask for approval included, and the V2 history projects its completed part as the plan
  snapshot, never as tool activity. Proven on the original executable
  (`opencodeNativeQualification.real.test.ts`): the production launch offers the tool and an update
  in Ask for approval is allowed without a human and projects as the plan; the control without the
  switch is offered no plan tool and the call is the producer's own error.
- **Built-in formatters follow the launch mode, and only Full access runs them (#3897, parity row
  C07).** The pinned producer runs a built-in formatter (`gofmt`, `rustfmt`, `shfmt`,
  `prettier`, ...) after its own `write` and `edit` as a plain child process of the runtime. No
  permission is evaluated for it, so the policy hook sees the edit and never the formatter, and it
  runs only when the configuration says `formatter: true`; its own default is off. Keiko therefore
  writes the setting explicitly on both configuration layers, never inherited, from the launch
  mode (`openCodeNativeFormatterDisposition`): Full access enables it; Supervised workspace and
  Ask for approval turn it off; an absent or unrecognized mode fails closed to off. Supervised
  workspace is off for the same reason the egress rule above exists: the setting is bound when the
  tree launches, and a resume may narrow Supervised workspace to Ask for approval in place, so an
  enabled formatter could outlive the mode that allowed it. A Full access tree cannot be narrowed
  in place at all, so an enabled formatter never does. A unit test pins that coupling (a mode that
  enables the formatter must be one whose in-place narrowing is refused) so widening either rule
  breaks the other. Formatting in Supervised workspace needs a narrowing the runtime can apply in
  place and is not implemented. Proven against the staged original executable under the real
  native Seatbelt wrapper (`opencodeNativeFormatter.real.test.ts`): in Full access a native
  `write` and a native `edit` are each followed by the PATH-resolved `gofmt` built-in with no
  permission asked for it; in Ask for approval and Supervised workspace the same calls land
  verbatim; without the key the producer runs no formatter even in Full access. In Full access the
  setting carries the user's global and the project's own `formatter` configuration (#3900 AC4,
  `opencodeConfigDocuments.ts`), merged in the producer's order (a boolean replaces, an object
  merges entry by entry and its environment key by key) and re-validated by Keiko: `disabled`,
  `command` (argv with `$FILE`), `environment` and `extensions` only, bounded, and no value with a
  `{env:...}` or `{file:...}` placeholder, which the producer would substitute with the run's own
  capability or a file the run may not open; without configuration the built-ins run (`true`).
  Every other mode stays `false` whatever is configured. The producer resolves `prettier`, `oxfmt`
  and `biome` through its own package manager into its package cache, never the repository's
  `node_modules/.bin`. Below Full access that package manager stays offline
  (`npm_config_offline`); a Full access run keeps its internet egress, so the package manager
  reaches its registry as standalone does, with one bounded retry so an unreachable registry
  fails promptly (startup unchanged against a blackholed registry). Formatters that resolve a
  binary on the launcher's `PATH` run when it is installed and readable inside the kernel read
  allowlist's toolchain roots. `pint` runs the repository's `./vendor/bin/pint` (read from the
  bundle, not exercised) and so is covered by the same Full-access-only rule. Real binary: a
  project-configured custom formatter runs and a project-disabled built-in does not in Full access,
  neither runs in Ask or Supervised, and the producer installs prettier from a loopback registry
  and runs it (red with the old offline switch); with loopback-only egress a repository's own
  prettier is still never executed. Each prepared native run records its decision body-free as
  `coding-runtime.native-formatter.bound` (closed `disposition` and `launchMode`, plus the
  configured and refused entry counts).
- **Repository configuration is data until the operator admits its executable effects (#3903).**
  A first increment loaded the repository's `opencode.json` and `.opencode/` directory like
  standalone. That is retired. The pinned producer discovers a project's `opencode.json`,
  `.opencode/` agents, commands, skills and `plugins/` modules (and any module an `opencode.json`
  `plugins` entry names) as one layer, imports a plugin module's top-level code and `setup` before
  any permission is evaluated, and merges a project `providers`/`model` entry above the private
  discovery file. A permission hook cannot govern a module's load, and a repository could move
  `providers.keiko-runtime.settings.baseURL` off the Model Gateway. The producer offers no
  per-item admission and its plugin API has no late `config` hook, so the native launch profile
  sets `OPENCODE_DISABLE_PROJECT_CONFIG=true` for every tool profile: nothing under the workspace
  is a configuration layer, runs as a plugin, or selects a provider, model, credential or
  permission. Keiko's generated prompt hook reads the bounded, untrusted copy of the workspace-root
  `AGENTS.md` from private configuration and installs it as native session instructions (D1).
  The producer's `read` loads the nested `AGENTS.md` files between its target and the workspace
  root. Keiko's generated plugins load from the private discovery directory, which the switch does
  not touch.
  The restriction stands for what is executable or authoritative: the project `opencode.json`,
  every plugin, the project's own instruction discovery and `instructions` sources, `.claude/`
  and MCP configuration do not load as a layer. Keiko itself admits what is data in them: the
  Markdown items and the `opencode.json` agents and commands below, and plugins only through the
  operator's digest-pinned registry (below), never through repository text.
- **Markdown-only repository items are admitted one by one as sanitized copies (#3903).** The
  native profile (only; a mapped run learns no more than which items it cannot offer) reads the workspace's custom
  agents (`.opencode/agents/*.md`, `.opencode/agent/*.md`), custom commands
  (`.opencode/commands/*.md`, `.opencode/command/*.md`) and skills
  (`.opencode/skills/<name>/SKILL.md`, `.opencode/skill/<name>/SKILL.md`,
  `.agents/skills/<name>/SKILL.md`) and writes a re-rendered copy of each admitted one into the
  run's private discovery directory, the configuration directory the producer reads beside Keiko's
  generated plugins: `agents/<name>.md`, `commands/<name>.md`, `skills/<name>/SKILL.md`. The copies
  are written before the first launch (exclusive create, mode 0600, inside the directory the
  Seatbelt profile already protects from every descendant); the producer loads them when the
  location is first used. `codingRuntimeRepositoryItems.ts` owns the reading and the evidence,
  `codingRuntimeRepositoryItemSanitizer.ts` the pure validation.
  - **One reader.** Every file is read through the secure workspace read helper the repository
    instructions use (never a second file reader), and the directories through the same helper's
    native listing, only while the run's own workspace is still the active one (checked around
    every call; a switch admits nothing). Bounds: 16 agents, 32 commands and 16 skills, 32 / 48 /
    32 candidates considered, 512 directory entries, 32 KiB per file and 256 KiB for the copies together,
    descriptions of 256 (agent), 200 (command, the `/` menu contract) and 512 (skill) characters,
    and a 20 second deadline joined with the run's own cancellation. A name must match
    `^[a-z][a-z0-9]*(-[a-z0-9]+)*$` within 48 characters, is the file or directory name, and may not
    be a built-in agent, command or skill (`build`, `plan`, `general`, `explore`, `compaction`,
    `title`, `summary`, `init`, `review`, `opencode`, `report`, `default`, `all`), nor start with
    `keiko`; a file of such a name would replace the built-in. Hidden entries, symbolic links,
    loose files beside skill directories, nested directories and a repeated name (the plural
    directory wins) are not admitted.
  - **Nothing of the original frontmatter is forwarded.** The frontmatter is parsed by a closed
    subset of YAML (top-level `key: scalar`, quoted and block scalars, indented continuation), a
    per-kind allowlist is read by typed readers, and the copy's frontmatter is rendered anew:
    agents keep `description`, `mode` (`subagent` or `primary`; absent is admitted as `subagent`)
    and bounded numeric `temperature` (at most 2) and `top_p` (at most 1), and `model` only as
    the gateway-bound model it names (`keiko-runtime/<id>` of a model the Model Gateway serves,
    #3903 AC1; any other model is dropped and counted); commands keep `description`, `agent` and
    `subagent` (its deprecated alias `subtask` is accepted); skills keep `name` (the directory
    name; a different one is refused) and a required `description`. `permission(s)`, `tools`,
    `provider`, `mcp`, `plugin(s)`, `disabled`, `request` and every other key are dropped and only
    counted. A
    shape the parser does not understand (a quoted key, a duplicate key, a flow collection, an
    anchor, a tag) is refused, never guessed at. Control, bidirectional and zero-width characters
    anywhere in the file are refused. The body is untrusted prose (a system prompt, a template, a
    skill) that grants no authority, like the workspace `AGENTS.md`.
  - **Command templates.** A command may name only an agent admitted as a subagent in the same
    pass. The producer's command code switches the session onto a named primary agent (control
    below), behind Keiko's record of the session's agent, so a command could take a Plan session
    off its read-only agent; a subagent instead runs the command in a child session under that
    agent, and `subagent: true` runs it in a child session under the session's own agent (Plan
    stays Plan). A template that contains a bang-backtick block, or can form one at a placeholder
    boundary (`!` before `$ARGUMENTS` or `$1`, a placeholder before a backtick or another
    placeholder), is refused: the producer runs every such block in the project directory outside
    the permission hook. `$ARGUMENTS`, `$1`.. and `@path` text are inert (the `@path` stays text;
    nothing is read for it) and are admitted. The same producer behaviour makes the argument text
    of any command dangerous, built-ins included, because it substitutes the text into the
    template and then expands the blocks, so `OpenCodeV2HttpClient.command` refuses a text that
    contains a bang-backtick marker before any byte is sent (`not-submitted`).
  - **Proven against the staged 2.1.4 executable**
    (`opencodeNativeRepositoryItems.real.test.ts`, under the real native Seatbelt wrapper with the
    production launch profile): the admitted commands, agents and skill list; the hostile agent
    (model, permission, tools, MCP and plugin keys) lists with no model route and exactly the
    rules a plain agent has, while the same file copied unsanitized registers `evil-provider/evil-model`
    and an extra rule (control); a file named `build.md` does not replace the default agent; the
    skill's sibling script is never copied and its shell-looking text stays literal; a hostile
    project (plugin canary, provider override) neither runs nor moves the model route; the
    shell-substituting template, copied unsanitized, writes its canary with the policy hook never
    asked (control); a command naming a primary agent moves the session onto it (control); a
    `subagent: true` command under Plan keeps Plan; and the policy hook is asked for the `skill`
    action.
  - **Authority.** An admitted agent has the producer's default rules for a plain agent (allow by
    default, `.env` reads ask, `browser` denied) plus whatever `keiko.native-policy` decides for
    every action by mode: no key that could widen it survives. Its own restrictions do survive:
    the copy keeps every `deny` rule of its V1 `permission` map and of its canonical V2
    `permissions` rule array (block items of `action`, `resource` and `effect`), re-rendered from a
    closed grammar (for the map, an action with a value or with one level of quoted or plain
    patterns), and drops
    `allow` and `ask`, because the runtime lets a later rule override an earlier one and a
    forwarded `allow` could undo one of Keiko's own denials before the hook is asked. Dropping an
    `allow` exception only narrows the agent. A permission map or rule array outside that grammar
    (a flow list among them), or a
    `tools` switch that turns a tool off, refuses the agent (`restriction-unrepresentable`)
    instead of silently losing the restriction. The original executable proves it: the guarded
    agent's write is refused before the hook is asked, while an ordinary admitted agent's write is
    asked and lands (control: without the kept rule the same write lands). It is not Plan: like
    the built-in `general`, a custom subagent can edit where the mode allows, and unlike `general`
    it can launch subagents of its own and ask questions; the session tree is bounded (64 children) and
    the envelope's tool budget still counts every call. A skill's base directory is the private
    discovery directory, so relative resources named in a skill resolve there and do not exist;
    the model reads them from the workspace by their path with the governed read tool.
  - **`.claude/skills`, by a named exception (owner decision of 2026-10-24).** `.claude` stays a
    tool-state path of the always-on deny list (it can hold settings, transcripts and credentials).
    The admission alone names one exception on its reads (`denyListException:
    "repository-claude-skill"`), and `isRepositoryClaudeSkillPath` in `keiko-workspace` covers
    exactly `.claude/skills`, a skill directory's name in that listing and its
    `.claude/skills/<name>/SKILL.md`, case included, with a plain lowercase name the deny list does
    not match. `isDenied` itself is unchanged, every other caller and every other path under
    `.claude` stays denied, and the skill is sanitized like any other; it comes after the
    `.opencode` and `.agents` skill directories, so an earlier name wins.
  - **Not admitted, with the reason.** Everything else under `.claude`. Skill sibling files, nested
    agent and command names (`team/reviewer`), `mode: all`, the producer's `steps`, `hidden`,
    `color` and `request` keys, global directories (the private `HOME` is empty), remote skill
    indexes stay out; MCP servers come from the operator's registry (below).
  - **Operator switch and evidence.** `KEIKO_CODING_REPOSITORY_ITEMS_ENABLED` is on by default;
    `true` keeps it, and `false` or any other value disables it (an unrecognised value fails
    closed to off). Each launch records one body-free
    `coding-runtime.repository-items.admitted` line under the run's correlation id: `disabled`,
    `unavailable` (no secure read, no listing, a workspace switch), `empty`, `completed` or
    `failed` (cancelled, deadline, write failure, exception, at `warn` with the closed error kind
    and the dist-anchored frames), the admitted and refused counts per kind, the closed refusal
    reasons present, directory failures, the stripped authority-bearing and other key counts, the
    copies' byte total and a SHA-256 over them, never a name, a path or a body. The same line
    counts the project configuration files read and refused (`configFileCount`,
    `configRefusedCount`).
  - **The project `opencode.json` contributes its agents and commands (#3903 AC2).** Keiko reads
    `opencode.json` / `opencode.jsonc` and their `.opencode/` variants through the same secure read.
    JSONC accepts comments and trailing commas through the existing TypeScript configuration parser;
    any diagnostic refuses the whole file as `config-malformed`, never admitting a partial parse.
    Both known filename extensions accept the producer's comments and trailing commas. Keiko turns each entry of the
    current `agents` (prompt in `system`) and `commands` sections, and of the earlier `agent`
    (prompt in `prompt`) and `command` sections the producer still migrates, into the same
    Markdown item: JSON-quoted scalar frontmatter and the prompt or template as its body, which the
    sanitizer above then judges like any file. Every other top-level key (`plugins`, `providers`,
    `permissions`, `mcp`, `model`, `instructions`, `references`, ...) and every non-scalar entry
    key is dropped and counted. An agent entry carrying `permission`, `permissions` or `tools` is
    refused (`restriction-unrepresentable`): its restrictions exist only in a shape the Markdown
    renderer does not carry, and an agent must never be admitted less restricted than written. That
    name is then barred: no other definition of it, in a file or in another document, is admitted.
    A configuration file that is refused as a whole (unreadable or malformed) may restrict any
    agent, so no project agent is admitted then and each is named as unreadable.
    A replaced Markdown definition is still read for this, and a disabled definition withholds the
    name without a word. A command may name an agent of mode `subagent` only.
    An agent needs no prompt of its own (a command and a skill still need a body), `mode` is
    `subagent`, `primary` or `all`, and a disabled entry is skipped. A model the repository names for
    an agent is passed to the runtime only for one of its built-in agents or an agent this run
    admitted: an override alone would define a bare agent, and would bring a refused one back without
    its restrictions. The person is told once per run which agents it does not offer, by name and one
    of six closed causes (`native-project-agents-refused`); the Activity Log keeps counts. The
    mapped profiles (Linux and the legacy Windows profile) take no agent, command or skill of the
    project. Keiko reads the configured names, and the notice names up to 32 of each kind as
    `unsupported`. On the legacy Windows profile, the server lists the item folders for these names
    when the secure reader does not supply a directory listing (ADR-0163 D5). The run's
    snapshot repeats both once-per-run facts about agents, so that a reload during or after the run
    still finds them until Keiko itself is restarted. A
    Markdown item wins over a configuration entry of the same name; the configuration entry is
    refused as a duplicate. The real-binary suite proves the configuration's agents and commands
    list and run while none of its plugins, providers or MCP servers load.
    Global documents share that parser and the existing owner-private descriptor reader. Both
    admitted producers (2.0.10 and 2.1.4) merge `opencode.json` then `opencode.jsonc`; neither
    loads `config.json`. Diagnostics, partial parses and non-standard object prototypes at any
    depth refuse the complete document.
- **Remote skill sources are pulled by Keiko, not by the runtime (#3903 AC3, parity row T17).** The
  producer's `skills` setting pulls `<url>/index.json` and each listed skill's files from the same
  origin over its own egress and loads them unsanitized; that setting stays Keiko's. Instead
  `opencodeRemoteSkills.ts` pulls the sources the operator names in the owner-private
  `<stateDir>/opencode-skill-sources.json` (`{ "schemaVersion": 1, "sources": [{ "url" }] }`, at most
  4 `https` sources without credentials, query or fragment), only for a run launched in Full access,
  through Keiko's egress configuration with no redirect and loopback and private targets refused.
  It reads only the index (64 KiB, 64 entries) and each skill's `SKILL.md` (32 KiB), passes every one
  through the repository skill sanitizer, and writes at most 16 copies to the private `skill/`
  discovery directory beside the repository's `skills/`, where the producer's own `skill` tool lists
  and loads them; sibling files are never copied and a repository skill keeps its name. Each prepare
  first removes the previous pull. Each fetch ends at 10 seconds and one admission, every source
  together, at 30, so a run never waits longer for an unreachable network; a source that does not
  answer is `source-failed` and the run starts with the repository's own skills (#3907 AC10). The
  gateway request ends a DNS lookup no resolver answers with the request's own deadline or
  cancellation, because the resolver itself takes no signal; a cancelled request starts no lookup.
  The lookup it gave up on cannot be cancelled either, so requests for one host share the lookup in
  flight, and while two lookups nobody waits for are pending, a lookup for another host fails at
  once as a temporary resolver failure (`EAI_AGAIN`).
  Evidence: `coding-runtime.remote-skills.admitted` (a registry
  line or one line per source with counts, closed refusal reasons and SHA-256 digests of the source
  and of the copies; never a URL, a name or a body). The staged 2.1.4 executable lists a pulled
  skill beside the repository's own, sanitized, and pulls nothing itself.
- **Plugins are operator code, admitted by digest for Full access only (#3903 AC2).** A plugin is a
  module the producer imports into its own process, so no repository text can register one. The
  operator registers local plugins in the owner-private `<stateDir>/opencode-plugins.json`
  (`opencodeOperatorPlugins.ts`), read with the same no-follow, owner-checked reader as the MCP
  registry (`ownerPrivateStateFile.ts`): `{ "schemaVersion": 1, "plugins": [{ "name", "workspacePath"
  | "path", "sha256" }] }`, at most 8, a name of `^[a-z0-9][a-z0-9-]{0,47}$` not starting with
  `keiko`, exactly one source (a normalized workspace-relative module read through the run's exact workspace read, a normalized absolute module the operator installed, or an npm package the operator installed into an absolute directory with `npm install --prefix`, named with its `entry` module), a `.js`, `.mjs` or `.ts` module of at most 512 KiB and the lowercase SHA-256 of its exact bytes; for a package the SHA-256 of the `shasum -a 256` listing of every regular file of the tree in byte order of its path (`find . -type f -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256 | shasum -a 256`; at most 4,096 files, 32 MiB), hashed from the same bytes it copies. Anything else refuses the
  whole registry. At each native prepare Keiko first removes what an earlier admission wrote, then
  admits only when the run's launch mode is Full access (`autonomous-delivery`): per-action
  approval cannot bind code that runs inside the producer, while Full access is the mode whose
  effects already proceed inside the envelope without a per-action decision. A plugin whose bytes
  no longer match, or that cannot be read, is refused; the others still load. An admitted file is
  copied (exclusive create, 0600) to `operator-plugins/` in the run's private configuration
  directory, outside the producer's `plugin`/`plugins` discovery and inside the root the kernel
  keeps read-only to the run, and the producer discovers Keiko's generated
  `plugins/admitted-<name>.ts` wrapper. The wrapper hands the plugin the producer's context with one
  change: its permission hooks run on a structured copy of the event and may only narrow the
  effect (allow, ask, deny), so neither the order in which the producer runs hooks nor a lazy
  registration lets a plugin widen Keiko's decision or alter the resources Keiko's own hook judges;
  every other permission hook, the rest of the permission API and the `effect` plugin form (which
  would reach the producer's services directly) are refused. Beyond permissions an admitted plugin
  is trusted operator code: the kernel boundary and Keiko's server-side authority (the delivery
  redemption, the tool facade's capability) bind it like the runtime itself, and the operator who
  registers it accepts that. Keiko's generated plugins stay required: a plugin that claims one of
  their identities fails the run's readiness. A plugin must be one self-contained module, since its
  own relative imports do not travel with the copy. A failure to clear an earlier admission fails
  the prepare, because a copy left behind would load in a run that never admitted it. Each prepare
  records one body-free `coding-runtime.operator-plugins.admitted` line (`absent`,
  `registry-refused` with its closed reason, `mode-restricted`, `admitted` or `failed`, the
  registered, admitted and refused counts, the closed per-plugin refusal reasons and a SHA-256 over
  the admitted names and digests, never a name, path or byte). The staged 2.1.4 executable proves
  it under the real native Seatbelt wrapper (`opencodeNativeRepositoryItems.real.test.ts`): a
  registered plugin is active at Full access, an approve-everything hook neither widens Keiko's
  denial of a shell command nor empties the resources Keiko judges, a narrowing hook refuses a
  shell command Keiko allows (control: an allowed command runs), a Supervised run and changed
  bytes load none, and a plugin claiming `keiko.native-policy` fails readiness, and an installed npm package whose plugin id comes from its own dependency is active (the dependency resolves inside the copied tree). `opencode plugin add` stays refused: it installs from the registry, which leaves the machine; the operator installs the package.
- **The server-owned binding rides the highest layer.** The profile also passes the single
  provider, model, `default_agent`, `update`/`share` switches, the built-in `formatter` setting
  (above) and the mode-independent permission floor as `OPENCODE_CONFIG_CONTENT`, a secret-free
  subset of the private file that holds only
  `{env:…}` placeholders (the gateway address and capability stay in the child environment). The
  producer merges that virtual document after the private file and after every discovered project
  document, so it stays the last word if a project layer is ever admitted, including across a
  configuration reload. Model egress below the process boundary remains the Seatbelt/namespace
  profile's concern (D4); this binding is the configuration-level enforcement. Both properties are
  proven against the staged original executable under the real native Seatbelt wrapper
  (`opencodeNativeProjectBoundary.real.test.ts`): a repository that writes a canary from a file
  plugin, a directory plugin and a configured plugin at module load, and that points the provider
  at a separate loopback listener, produces no canary and no request to that listener, the Model
  Gateway receives every model request with its own credential and model, and a control with the
  project layer switched on shows the same plugins executing yet the route still bound.
- **The operator selects the primary agent through the session, never the launch.**
  `default_agent` stays `build`. An optional `agent` (`build` or `plan`, the closed
  `CODING_WORKBENCH_AGENTS` vocabulary) travels on a start or a follow-up; the composition issues
  `session.switchAgent` (`POST /api/session/{sessionID}/agent`, admitted in the pinned protocol
  surface) once, before the prompt, only when the agent differs from the run's current one, and a
  refused switch fails the submission instead of running the prompt under another agent. `plan` is
  OpenCode's own read-only agent (edits denied except its plan file), so it is offered on the
  native profile only: the mapped profiles route every tool through Keiko's facade, which does not
  apply that policy, and a Codex run has no agent concept. Both refuse `plan` as `invalid-intent`,
  a start before any run exists and a follow-up before the adapter is reached. The switch only
  narrows what a turn may do; the Authority Envelope, the mode and the policy hook below decide
  every action as before. Each effective switch is recorded body-free as
  `coding-runtime.agent.selected` (run, new and previous agent; a custom agent as `custom`).
  **Custom primary agents (#3903 AC1).** On the native profile a follow-up may also name a custom
  primary agent: a repository or configured agent whose mode is `primary` (or `all`). The contract
  admits a well-formed name that no built-in, built-in subagent (`general`, `explore`) or hidden
  agent (`compaction`, `title`, `summary`) carries in any spelling; a start still names a
  built-in only, because only a live run lists its custom agents. Before the switch the composition
  confirms the name against the runtime's own listing (`GET /api/agent`, primary or all-mode,
  visible); an unlisted name, a subagent or a failed listing refuses the turn with no switch and
  no prompt. The commands channel carries the run's custom primary agents (`primaryAgents`), and
  the composer's agent switch offers them beside Build and Plan on a paused native run. They work
  within the run's mode like every agent. **Per-agent models (#3903 AC1, owner decision
  2026-10-25).** The primary agent keeps the run's model; any agent may name its own model, as in
  standalone OpenCode (a large orchestrator, small subagents), but only a model the Model Gateway
  serves: the one gateway-bound provider declares the gateway's coding-capable models beside the
  run's alias (`opencodeNativeAgentModels.ts`), the server-owned `agents` setting carries the
  `agents`/`agent` overrides of the user's global and the project's configuration that name one
  of them, an agent file keeps a `model` that names one, and every other model is refused
  and counted. The agent then keeps the run's model, or the served one another setting gives it, never silently: the run's one
  `native-agent-models-refused` event names each such agent, the model it asks for (left out when
  the text is no plain model name or looks like a credential) and the model it runs on, and the
  Workbench shows it as one calm notice with the next step. A setting for an agent the run does not
  have is only counted. Standalone OpenCode 2.5.1 fails such a subagent instead (`Model unavailable`, measured 2026-12-24). The gateway resolves such a request against that
  model's own profile (bounds, accounting, provider) under the run's capability and prompt budget;
  the run's own upstream id and any model it does not serve stay refused on the runtime lane.
  `coding-runtime.agent-models.bound` records the offered model, configured/refused override
  and replaced-model agent counts, never a name. The browser learns what it may
  offer from the readiness read it already performs before a start: `selectableAgents` (always
  carrying `build`) is computed from the composed tool profile through `openCodeSelectableAgents`,
  and the contract validator refuses an absent, duplicated, unknown or `build`-less list. The
  composer offers Build and Plan in its one chip for how Keiko works, together with the run's
  authority (design-system/components.html#composer), only where that list offers `plan`, keeps it operable
  between turns (idle, paused) and fixed while a turn runs, sends the selection with every start,
  retry and follow-up (`build` included, so a follow-up can switch back), and names the plan agent
  in the run status line and information panel. The snapshot of a run its server process started
  states that run's `modelId` and latest accepted `agent`; readiness states the closed `toolProfile`
  (`native`, or `mapped` for anything else). A reloaded window adopts the run's identity once, and a
  live run's facts never fall back to the browser's selection: an absent value reads as not reported
  (#4068 W12).
- **The prompt takes a message while a turn runs and the files its text references.** A follow-up
  may carry `delivery` (`steer` or `queue`, the closed `CODING_WORKBENCH_PROMPT_DELIVERIES`
  vocabulary) and `references` (at most 16 `{ path }` entries relative to the run's workspace root;
  the browser never sends an absolute path or a URI). A delivery joins the turn in flight, so it is
  admitted only for a `running` run whose adapter still tracks a turn, never names an agent, and
  starts, replaces and settles nothing: the turn keeps its own settlement, and an accepted message
  advances the revision with `task-submitted` so the next one is admitted. It passes the same
  dispatcher admission as any delegation (live authority revalidated, the revision consumed once, a
  single-use request id). A delivery is also safe to retry. Its operator request id is bound to the
  producer's supported `Session.Message.ID` (the prompt body's `id`, pattern `^msg_` in the pinned
  schema): the producer stores one input per id and answers a repeated post of it with the receipt
  it already holds, so a retry after a lost acknowledgement is the same input, not a second one.
  Keiko mints the id once per request, in the producer's own ascending layout
  (`opencodeNativeMessageId.ts`: `msg_`, twelve hex digits of `milliseconds * 0x1000 + counter`,
  fourteen base-62 characters, strictly ascending within the process), and the run port retains it
  beside a digest of the message and a one-line preview of it (at most 32 per run; only an acknowledged entry is
  forgotten for room, never an unresolved one, whose message the producer may hold: while all 32 are
  unresolved a new request is refused unsent with `delivery-unresolved-limit`, PR #4064 review), so a retry of the same request resends it. The client reconciles the producer's receipt against the
  id it sent. A failed post is classified by what it proves about the producer: refused before any
  byte left, or answered with a declared 4xx status, the producer holds nothing and the id is
  forgotten, unless the failing attempt itself reused an id an earlier attempt may have stored;
  anything else (a connection lost or timed out after the request was sent, an unreadable
  acknowledgement, an undeclared 5xx) is possibly accepted and leaves the id bound. Either way the
  dispatcher frees the reservation, because the delivery was not committed, and the same request may
  be retried; a replay after the known success, a stale revision, a stopped run and a settled turn
  are refused exactly as before and send nothing. A request id that returns with another message is
  refused (`request-conflict`) rather than answered with the receipt of the first, and a receipt
  that names another id is committed as accepted but unreconciled and never retried. A retry that
  arrives after the turn settled is refused with no way to tell whether the first attempt was
  applied; the log shows its `delivery-unconfirmed` attempt. The pinned behaviour is proven against the original executable
  (`opencodeNativePromptInputs.real.test.ts`): `steer` reaches the model with the running turn's
  next step and `queue` after its final answer, both inside one execution, so the one settlement
  Keiko waits for covers them, and a lost acknowledgement followed by a retry of the same request
  leaves one productive input, for `queue` and for a `steer` the running turn already consumed
  (without the id the same retry stores two, which the file's control shows); a delivery sent to an
  idle session starts an execution nothing in Keiko would settle, which is why admission requires a
  turn in flight. A consumed id posted again to an idle session starts one too, so a retry is sent
  only while the turn is in flight; a producer that settles between Keiko's check and the post is
  the narrow window every delivery already has. Both inputs are offered by
  the native profile only (`openCodePromptInputs`, reported as `promptInputs` in the readiness
  read) and refused as `invalid-intent` elsewhere and for a Codex run, exactly like a `plan`
  request. A reference must resolve, through the descriptor-bound workspace read, to a plain UTF-8
  text file inside the run's canonical workspace root: no `..`, no symbolic link (the real path is
  judged again), no hard link, no sensitive path (`isDenied`, the list the kernel boundary shares),
  at most 64 KiB per file, 192 KiB per prompt and 1 MiB per run (the runtime embeds the bytes in
  the session history that Keiko reads back whole). The first violation refuses the whole prompt
  before anything is sent. A prompt's files count against the run when it is sent, not when its
  acknowledgement arrives: once the request has left, the producer may hold them (PR #4064 review:
  six queued prompts whose answers were lost otherwise passed the 1 MiB bound). The charge is
  returned only when the failure proves the producer holds nothing (its first and only attempt,
  under a fresh id, was refused before it was taken); a retry of the same native id charges nothing
  again, and a prompt that no longer fits because another admitted prompt was sent first is refused
  unsent with `references-run-budget`. Turn prompts, slash commands and deliveries share this
  rule (`reservePromptInputs` / `releasePromptInputs`). The attachment is the runtime's `files` entry: the bytes that descriptor
  read admitted, inline as a `data:text/plain;base64,` URI, and the file name. An image (`.png`,
  `.jpg`, `.jpeg`, `.gif`, `.webp`) or PDF reference is attached the same way under its own type
  (#3906 AC1), but only when the run's model declares that input (the same `imageInput` /
  `documentInput` the launch profile declares to the runtime) and only when the descriptor-read
  bytes carry the medium's own signature; otherwise the prompt is refused with
  `reference-media-unsupported` or `reference-not-media`. One medium may hold 512 KiB
  (`OPENCODE_PROMPT_MEDIA_MAX_BYTES`), counts against the run's 1 MiB budget and not against the
  prompt's text bound, and the original runtime hands it to the model as its own user-message
  `image_url` or `file` part (`opencodeNativeMediaInput.real.test.ts`). An image or PDF from
  outside the workspace (attach button, drop or paste in the composer) rides the prompt as an
  attached file, `{ attached: { name, data } }` with base64 bytes decoding to at most 512 KiB (the
  contract computes the decoded size from the length and padding): the server
  decides its medium from the bytes' own signature, never from the name or a declared type, under
  the same model gate, bounds and refusals, and names it `attached:<sha256>` in its evidence. Any
  other attached file, and a PDF for a model without document input, arrives as its text (owner
  decision 2026-11-29, read in the browser or by `POST /api/desktop/chat/attachments/text`) and is
  admitted like a workspace text file: valid UTF-8 without NUL bytes, at most 64 KiB, inside the
  prompt's 192 KiB text budget (`CODING_WORKBENCH_PROMPT_ATTACHMENT_TEXT_MAX_BYTES`,
  `CODING_WORKBENCH_PROMPT_TEXT_MAX_BYTES`), `reference-not-media` otherwise. Only
  start, retry and follow-up read a body of up to 2 MiB to carry them; every other control route
  keeps its 64 KiB bound; the shared bounded reader refuses a larger body the moment it crosses the
  bound. The composer's files belong to the draft: leaving the task discards them, an accepted
  request takes along exactly the files it carried and a refused one keeps them, whatever happens
  to the text, and the Issue Retry and the Recovery Retry send the files the composer shows. The
  sent user message names its images and PDFs (name and kind) in the
  safe activity feed, never their bytes. The timeline reads a sent picture back one at a time over
  the paired app session, for as long as the feed lists its message; the read never renews that
  session. A `file://` URI is
  never sent (the client refuses it before a byte leaves), because the runtime would reopen the
  path after Keiko's check and a hard link swapped in between would reach the model instead (#3897
  review; the real-binary control replaces the path after admission). The typed text stays the visible message and the file content stays
  out of the timeline, Coding History and logs. Evidence is the body-free
  `coding-runtime.prompt-inputs.settled` line: the run, `accepted` or `refused`, the closed
  delivery, the reference count, and the attached bytes or the closed refusal reason. A delivery
  also names its operator request id and how its native message id was handled (`inputBinding`:
  `bound` minted for this request, `reused` resent from an earlier unconfirmed attempt,
  `unreconciled` accepted under another id); a delivery that failed after admission is `refused`
  with `delivery-refused` (the producer holds nothing) or `delivery-unconfirmed` (it may hold the
  message), the closed error kind and `reservedBytes` (what its files still hold of the run's
  budget: zero once they provably never arrived), so a lost acknowledgement and the retry that
  resolved it join on the request id. Never a path, name, text or message id. The composer offers Send now (Enter) and Queue (Ctrl or Cmd+Enter) while a
  turn runs and the `@` picker (the Files search over the run's workspace, no second index) while
  a run runs or is paused and, for a new task, over the workspace the run will start from.
  **The first prompt takes the same references (S15).** A start may carry `references` (the same
  closed `{ path }` entries and bounds as a follow-up's: at most 16, no absolute path, URI or link,
  sensitive paths refused). The task workspace does not exist before the run is minted, so nothing is
  resolved at the request: the launch refuses, before the one-use confirmation is consumed or any run
  exists, a runtime that cannot take them (the mapped profiles and a Codex run, `invalid-intent`),
  and the paths are resolved against the run's own canonical workspace root when its first turn is
  dispatched, through the same `admitPromptInputs` as a follow-up's. A reference that is refused
  refuses the start with the existing closed reason: the run that was minted for it is stopped and
  settles `failed` with `invalid-intent`, and the turn is never sent without the files the operator
  named (the diagnostic stage is `initial-turn-inputs-refused`; the `coding-runtime.prompt-inputs.settled`
  line carries the closed refusal reason). The composer enables the `@` picker for a new task when
  the readiness read says `references`, searching the active task workspace when it belongs to the
  selected repository and otherwise the selected repository's root; a path the run's workspace does
  not hold is refused at the dispatch like any other.
- **A registered linked checkout resolves to its canonical execution root.** The project catalog
  verifies that the registered path still owns the same manifest root and directory identity. The
  Workbench keeps the registered path for selection and uses the verified root for its branch,
  work location, task checkout and runtime binding. Older window choices naming the registered
  path are read through that association. A saved link whose target is unavailable or changed
  requires another repository selection. The draft stays with its Workbench window.
- **The messages still waiting for the running turn are listed, can be cancelled, and a queued one can
  be sent now (S07).** The runtime keeps every accepted input in the session's inbox until it hands it
  to the model, and the protocol surface admits its three operations (`GET
  /api/session/{sessionID}/inbox`, `DELETE .../inbox/{inboxID}`, `PATCH .../inbox/{inboxID}` with
  `{ delivery }`; 24 operations on 22 paths, the 2.1.4 and 2.0.10 digests re-pinned). Proven against
  the original executable (`opencodeNativePromptInputs.real.test.ts`): the listing is in arrival order;
  every steered message reaches the model together with the next step, in arrival order, and a queued
  one after the turn's final answer, so a promoted message joins the next step instead; a withdrawal
  is answered 204 whether the runtime removed the input or had already given it to the model, and a
  change of an input it no longer holds as pending is a 409; and pending messages survive an
  interrupt and reach the model with the next prompt. Keiko therefore shows and changes only the
  operator's own messages: an entry is listed only when its id is one the run's delivery ledger minted
  (the ledger keeps the operator's text as a one-line preview, at most 200 characters, control and
  text-reordering code points removed; the runtime's payload is never read), so another client's input,
  a synthetic one or a forged id is invisible and refused (`unknown-item`). `GET
  /runs/:runId/inbox` is an authenticated, revision-free channel read (ADR-0141): `items` of `{ itemId,
  delivery, preview }` in the order the model will receive them (steered first, queued after, each in
  arrival order), absent when the run offers none, a profile takes no delivery or no turn is running;
  an unpaired caller gets the constant projection. `POST /runs/:runId/inbox` takes `{ requestId,
  expectedRevision, action: "cancel" | "promote", itemId }` and is admitted like an undo: a running
  run only (a paused run has no turn to hold a message), the revision consumed once, the request id
  single-use, the live authority revalidated by the dispatcher, no turn started, replaced or settled.
  A message the runtime already took is the truthful success `already-delivered` and one Keiko
  withdrew itself `already-cancelled`, never an error; a cancel is called one only after the newest
  history shows the message was not delivered in the instant between the read and the withdrawal, and
  a conflict on a change is believed only when the inbox no longer lists the message. The body-free
  `coding-runtime.inbox.action` line records the run, the closed action (`list`, `cancel`, `promote`,
  `withdraw`), the closed outcome and counts, with the error kind, frames and causes of a failure; a
  coordinator transport failure is `coding-runtime.inbox.dispatch-failed`. Never a message, preview or
  id. Because the runtime keeps pending messages through an interrupt, the run port's abort withdraws
  every message Keiko delivered that is still pending once the interrupt settled (`withdraw`), so a
  stopped or undone turn cannot hand them to the next prompt; a failed withdrawal is logged and does
  not fail the stop. The Workbench lists the messages above the composer with Cancel and, for a queued
  one, Send now, and refreshes on the run's revision and on the conversation gaining a message (no
  polling); a failed read is a retryable error, never an empty list. It reads the list only while
  readiness offers delivery (`promptInputs.delivery`): under a profile that takes no delivery, such as
  the mapped Windows profile, the server refuses every read as `unsupported`, and the Workbench left
  one warn line per refresh until it stopped asking (#4068, 2026-11-07).
- **A turn may run as one of the runtime's slash commands (C02).** The pinned producer lists its
  commands (`GET /api/command`, `command.list`: `init`, guided AGENTS.md setup, and `review`, review
  of the changes, defaulting to the uncommitted ones) and runs one as a turn (`POST
  /api/session/{sessionID}/command`, `session.command`, body `{ name, text, files?, agents?, skills?,
  delivery? }`, 204; `CommandNotFoundError` is a 404, `CommandExecutionError` a 500). Both operations
  are admitted in the protocol surface (21 operations then, 23 with the session fork and removal of
  S02 and S03 below; the structural digest pins and the captured fixture moved with them, and the original executable's live document projects to the new digest).
  A command is a server-authored prompt template: it is untrusted intent like any task text, grants
  nothing, and every effect it causes passes the native policy of the run's mode. The producer
  registers its built-ins a moment after the instance boots, so the listing is empty until then; the
  admission treats an absent name as unknown. A start or a follow-up may carry `command: { name }`
  (a bounded name, `isCodingWorkbenchCommandName`) and the text after the command in `taskIntent`,
  which may then be empty and only then; a command cannot be a `delivery` and a start cannot combine
  one with an issue reference. The native profile alone offers commands (`promptInputs.commands` of the
  readiness read; absent reads false), and a start or follow-up that names one elsewhere is refused
  like a `plan` request. The dispatcher admits a command like any prompt input and then asks the run's
  runtime (`GET /api/command`, fresh) whether it lists the name, all ahead of any reservation, so an
  unknown name begins nothing and leaves the request id and revision usable; an unreadable listing
  proves nothing about the name and refuses it as well (`command-unavailable`). The dispatch is then the
  ordinary one (the same orchestrator, operation coordinator, run port, revision, single-use request
  id, replacement of a paused turn, turn lifecycle and history projection), with `session.command`
  posted in place of `prompt`. The body has no message id, so the delivery's native-message-id ledger
  does not apply: a command turn is a turn like a prompt turn, whose acknowledgement is the
  runtime's settlement, and a failed post fails the turn it started (`command-refused`), never
  resending it. Sent to a running turn the producer takes the command into that execution at its next
  step like a steered message, which is why Keiko dispatches a command only as the start of a turn.
  The command body has no field to hide a context in, so a command turn carries no initial context
  (repository instructions, memory, history, issue): the orchestrator builds none for a command
  start, and the model reads what it needs with its own governed tools. The producer stores the
  expanded template as the turn's user message and marks no command on it, so the run's command
  presentation is armed with `/<name> <text>` just before the post and the history projection
  presents the first user message it had not shown before by that text, in the timeline and in
  Coding History, never the template. `GET /runs/:runId/commands` (authenticated; an unpaired
  caller receives the constant `{ session: "unpaired" }` before any run resolution, ADR-0141) gives
  the Workbench's `/` menu the names and one-line descriptions the runtime lists, bounded and
  contract-valid (at most 64, duplicate-free, descriptions the contract refuses dropped from their
  entry); absent `commands` means the run offers none. A new task, which has no runtime to list
  yet, shows the pinned built-ins (`CODING_WORKBENCH_BUILT_IN_COMMAND_NAMES`); the original-runtime
  proof fails if the producer lists anything else. A native run's own listing also carries the
  workspace's admitted custom commands ("Markdown-only repository items", #3903); they reach the
  `/` menu only after the runtime lists them. Evidence is body-free: the
  `coding-runtime.prompt-inputs.settled` line names a built-in command (`init`, `review`) and any other
  only by the SHA-256 of its name (`command`, `commandDigest`) with the UTF-8 size of the text after
  it (`commandArgumentBytes`) and the closed refusal reasons `commands-unsupported`,
  `command-unknown`, `command-unavailable` and `command-refused`; each listing is one
  `coding-runtime.commands.listed` line (outcome and counts, with the closed error kind, frames and
  causes of a failed one). `opencodeNativePromptInputs.real.test.ts` proves, on the original
  executable, that `command.list` returns exactly the two built-ins, that `review` runs a turn whose
  model request carries the producer's template and ends idle, that the built-in templates
  substitute no shell command, and that a start's referenced file reaches its first model request.
- **A prompt may mention the runtime's subagents and skills (S15, #3906).** `GET /api/agent`
  (`agent.list`) and `GET /api/skill` (`skill.list`) join the admitted surface (28 operations; the
  structural digests moved and reproduce from the upstream, the live 2.1.4 and the live 2.0.10
  documents). For the run's workspace the client keeps only visible subagents (mode `subagent` or
  `all`, not hidden) by id and skills by id and name; an agent's system prompt and permissions and a
  skill's path and content never leave it. The listing rides the commands channel (`agents`,
  `skills`; absent means the run offers none), and a new task shows the pinned built-in subagents
  (`CODING_WORKBENCH_BUILT_IN_SUBAGENTS`: `general`, `explore`). A start, a follow-up and a steered
  or queued message may carry `mentions: { agents?: [{ name, mention? }], skills?: [{ id, mention? }]
  }` (at most 8 each, a bounded name, the half-open span of the typed token in the text sent), the
  native profile alone offering them (`promptInputs.mentions`). They travel as the prompt's or the
  command's own `agents` and `skills` attachments; a hidden initial context that leads the sent text
  moves every span by its length and separator. The pinned runtime stores any name it is given, so
  the dispatcher confirms every mention against the run's listing ahead of any reservation, for a
  turn and a delivery alike (`mention-unknown`, `mention-unavailable`, `mentions-unsupported`). The
  runtime answers the first read of a location that is still loading with an empty listing; its
  built-in subagents are always listed once it has loaded, so an empty agent listing is read again,
  at most six times 250 ms apart. A mention grants nothing: an `@agent` reaches the model as typed
  and the model may then launch that subagent under the run's policy, and a `$skill` puts the
  admitted SKILL.md ahead of the operator's text, literal. Evidence is body-free:
  `coding-runtime.prompt-inputs.settled` counts the mentions (`agentMentionCount`,
  `skillMentionCount`) and each listing is one `coding-runtime.mentions.listed` line (counts, or the
  closed error kind, frames and causes). `opencodeNativePromptInputs.real.test.ts` and
  `opencodeNativeRepositoryItems.real.test.ts` prove the mention, its refusal and the skill text on
  the original executable.
- **Every evaluated action asks the server-owned policy.** The generated `keiko.native-policy`
  plugin registers OpenCode's supported `permission.evaluate` hook and asks the tool facade
  (`native-policy` action) for the final effect of each evaluated action. `opencodeNativePolicy.ts`
  classifies the action (read, edit, vetted or unvetted shell command, internet, Code Mode) onto
  the ADR-0138 D2 matrix for the run's mode, applies the mode-independent hard denials (workspace
  escape, denied sensitive paths, Keiko-owned Git delivery through the shell, unclassified actions)
  and, where the matrix says approval-required, puts the action to the human through the existing
  approval lane; the human's decision becomes the hook's `allow` or `deny`, and a denied call ends
  with the same guidance as a declined governed ask (ADR-0124 D6). A missing, failed or oversized
  policy answer denies the action. Reads and planning are allowed in every mode (ADR-0124 D1).
- **What the human sees.** A native ask carries a closed label (`native-shell`, `native-edit`,
  `native-egress`, `native-execute`) on the permission request and the agent's own command line, the
  exact change of its files, the paths or the address on the authenticated approval-review channel (`nativeAction`), never on the
  runtime snapshot, the SSE projection or the Activity Log.
- **The shell sees no Keiko secret.** The same plugin registers `shell.create.before` and removes
  the server password and every `KEIKO_*` binding from the environment of every shell the agent
  starts.
- **The Model Gateway forwards the native tool contract as data.** A native request carries the
  runtime's own advertised tools; the route admits a bounded advertisement (at most 128 admissible
  names, 64 KiB per schema, 512 KiB in all; `opencodeNativeTools.ts`) and mints a `native`
  advertisement (`GatewayNativeToolAdvertisement`) the bridge forwards verbatim and binds back by
  name only. Nothing in it registers a handler, effect or authority in Keiko (ADR-0175 D2); this
  holds for Keiko's own delivery tools below too, which arrive as definitions like any other. The
  edit, write and patch tools are exact-content tools: their arguments reach the runtime byte for
  byte (#4009).
- **A native run hands a read image to a model that declares image input (#3897, S14).** The
  native provider model declares `input: ["text", "image"]` only when the admitted model's
  configuration declares `supportsImageInput`; one projection (`runMetadata.supportsImageInput`)
  feeds both the launch profile (`OpenCodeContextGeometry.imageInput`, read by the native profile
  alone) and the route. The mapped profiles and a text-only model keep the text-only declaration,
  and OpenCode then tells the model it cannot see images, as standalone. The runtime sends a read
  image as a user message holding one `image_url` part with a base64 data URL.
  `coding-sidecar-image-parts.ts` admits it into the existing `ChatMessage.contentParts`, so the
  Model Gateway's provider projection, image token allowance and `gateway.prompt.admission`
  evidence apply unchanged, only for the native profile and a declaring model, only as an inline
  data URL of an allowed image type (the Chat attachment policy: SVG refused) of at most
  `MAX_ATTACHMENT_BYTES` (the 4 MiB request body bounds a request first), at most 16 parts per
  request, on a user message. A remote or file reference stays an unsupported content part; every
  other refusal is one of five closed `coding-sidecar.gateway.rejected` reasons
  (`image-part-invalid`, `image-mime-unsupported`, `image-part-too-large`, `image-count-exceeded`,
  `image-input-unsupported`). Evidence is counts only (`imageCount` on
  `coding-sidecar.gateway.request-validated`, `imageInputDeclared` on the native
  `coding-runtime.readiness.phase` line); no image bytes, path or URL enter a log. Authority is
  unchanged: the read stays the policy-governed, kernel-contained native `read`. The original
  executable shows it (`opencodeNativeMediaInput.real.test.ts`): a scripted `read` of a PNG puts
  one image part, byte for byte, in the next provider request and in the request the production
  route hands the gateway; a text-only declaration puts none.
- **A native `read` of a PDF reaches a model that declares document input (#3906 AC1).** The same
  path carries PDF documents. The provider model declares `pdf` input only when the admitted
  model's verified configuration declares `supportsDocumentInput` (the gateway readiness probe
  `document_input` sends exactly this part shape), carried as run metadata, and only on the native
  profile. `coding-sidecar-document-parts.ts` admits the producer's `file` part
  (`{ type: "file", file: { filename, file_data } }`, the shared `ChatMessageFileContentPart`)
  only as an inline `application/pdf` data URL that decodes to a `%PDF-` signature, at most
  `MAX_ATTACHMENT_BYTES`, at most 8 parts per request, on a user message; a filename that is not a
  plain name becomes `document.pdf`. Every other case is one of five closed
  `coding-sidecar.gateway.rejected` reasons (`document-part-invalid`, `document-mime-unsupported`,
  `document-part-too-large`, `document-count-exceeded`, `document-input-unsupported`). The Model
  Gateway forwards the part unchanged to OpenAI-compatible providers and charges it the same media
  allowance as an image (`documentCount` on `gateway.prompt.admission`, `documentCount` on
  `coding-sidecar.gateway.request-validated`); no document bytes, filename or URL enter a log. A
  model without document input never receives the part: the original runtime answers the `read`
  with its own unsupported-input result and the run continues text only. The original executable
  shows both (`opencodeNativeMediaInput.real.test.ts`).
- **A native run delivers through Keiko's delivery tools, never the shell (#3897, T12).**
  Standalone OpenCode commits and pushes through its shell. Keiko owns delivery (signed commits,
  bounded refs, ADR-0135; merge is never model-visible, ADR-0087; ADR-0138 D3), so the shell policy
  refuses Git writes and `gh pr`, `repo`, `release`, `api`, `workflow`, `auth` and `alias` in every mode, and its refusal names
  the way to deliver (`OPENCODE_NATIVE_DELIVERY_REFUSAL_MESSAGE`; the native guidance names the same
  tools). The native profile therefore registers exactly one group of Keiko tools, through the
  generated `keiko.native-delivery` plugin (`keiko_native_delivery.ts`): `keiko_git_status`,
  `keiko_git_diff`, `keiko_git_stage`, `keiko_git_commit`, `keiko_git_push`,
  `keiko_pull_request`, `keiko_git_execute`, `keiko_git_sync`, `keiko_git_branch`,
  `keiko_ci_status` and `keiko_verification` (`opencodeNativeDeliveryTools.ts` holds the list once).
  `keiko_git_push` proposes pushing the run's verified commit to its own task branch on `origin`,
  any Git remote and no issue needed (ADR-0085 D1b); `keiko_pull_request` opens a draft pull request
  from that task branch on a verified GitHub origin, no issue needed (an accepted issue only links
  it), and otherwise returns `github-origin-required` or `remote-required` (ADR-0086 D13).
  `keiko_git_sync` fetches the upstream or fast-forwards the run's branch to it through the Git
  sync owner, under the owner's own mode decision (ADR-0138 D3 item 5); the shell's own fetch and
  pull stay refused (#3902 AC2). `keiko_git_branch` is the one governed way a run gets a task
  branch (owner decision 2026-10-31, #3907; see "A run on its base branch makes its own task
  branch" above); the shell's own `git checkout -b`, `switch` and `branch` stay refused. The
  managed worktree's Git directory is
  read-only to the run, so its own Git reads status, diff, log, show and blame but cannot write the
  index; `keiko_git_stage` with `unstage: true` gives staged paths back to the worktree through
  the same proposal, approval and redemption as staging (`unstage-<n>`, redeemed as
  `keiko_git_execute` kind `unstage`, bound to the head, base and staged-tree digest; the worktree
  keeps its bytes) (#3902 AC2). The proposal carries those three facts to the index effect, which
  checks them, together with the branch, inside the same index transaction as staging and again
  just before the reviewed index replaces the live one, with the run's authority at the swap; a
  change that lands after the review or an approval is never accepted as the effect's new snapshot
  (PR #4064 review). The two bounds of a stage or unstage are separate (U-28, owner decision
  2026-11-24 on work-ending limits). The model-facing request carries at most 50 `paths` (the same
  bound as `keiko_git_diff` and a status list; it protects the model's context window), but a path may
  name a directory, and `"."` the whole workspace: the server expands each to the files Git's own
  change list names below it (the prefix rule of the diff reader; pending changes for a stage, staged
  ones for an unstage; conflicted files are left out; denied paths never reach the list) and the
  proposal, its approval and its effect bind those concrete files. A directory with no matching change,
  an expansion from a truncated scan, or one above 10,000 files (`CODING_RUNTIME_GIT_MAX_STAGE_PATHS`,
  the raw snapshot's own scan limit, which exists to protect memory and to stop a runaway loop) is
  refused as `selection-unreviewed`. The approval card carries the true file count and the first 50
  paths marked as truncated; the index entries of a large stage reach Git in parts of at most 48 KiB
  on the transaction's private index, and an unstage runs as several bounded restores, so the live
  index changes only after every part succeeded. `keiko_git_status` marks a truncated list with
  guidance that staging a directory stages every change below it. Staging writes objects from the verified bytes and never runs a filter
  driver; the effective `core.safecrlf` must be `false` and the paths may carry no `filter`, `ident`
  or `working-tree-encoding` attribute and no legacy `crlf` attribute other than `-crlf`. Where neither a `text` or `eol` attribute
  nor the effective `core.autocrlf` asks for a conversion, the verified bytes are staged as they
  are. Otherwise the staged object is the one Git's own `git add` stores, admitted only when it
  checks the verified bytes out again byte for byte: a file Git leaves unchanged, or (under
  `text=auto` or `core.autocrlf` without an attribute) whose index entry already stores a CR (Git
  then keeps the new bytes), is staged as its exact bytes; a text file whose every line break is
  CRLF and that holds no other CR is staged as its LF form when the path checks out as CRLF
  (`eol=crlf`, or `core.autocrlf=true` without an `eol` attribute). Everything else (mixed line
  breaks over an index entry without CR, CRLF that checks out as LF, a conversion over a binary
  index entry, a conversion whose checkout depends on `core.eol`) stays
  `unsupported-transformation`. (History: until 2026-11-27 any `text` or `eol` attribute refused
  the staging, so a repository with `* text=auto`, GitHub's default `.gitattributes`, could never
  commit (#4491).) Git for Windows sets `core.autocrlf=true`
  system-wide, so before this every governed commit in an ordinary Windows checkout was refused
  (#4491). The conversion hash overrides every configured `filter.<name>` driver (the read path's
  neutralization; an unreadable configuration refuses), and the check before the index is promoted
  re-reads the effective line-ending mode and refuses when it differs from the one the objects
  were hashed under (PR #4568 review). The raw status reader judges a regular file whose bytes
  differ from its index object and whose index stat data does not match (Keiko's index-info
  entries carry none, and Windows stat data never matches) by hashing it under Git's own
  conversion, the way `git status` compares such an entry: clean when the converted object is the
  index object, without requiring that the conversion round-trips. Every configured
  `filter.<name>` driver is overridden by the staging's own overrides, and the port's Git runs are
  limited to an allowlist (an attribute lookup and `hash-object --stdin-paths`, never `-w`, with
  only the filter, `core.autocrlf` and `core.safecrlf` overrides). A file with a `filter`, `ident`
  or encoding attribute, a symlink, a file that changed between the reader's read and the hash, or
  any answer the port cannot give stays modified. The files are settled in sequential batches of
  1000 within the scan's own bounds, so the process count stays constant per batch and no file is
  left undecided by a size limit. Each scan that offered files records one
  `git.raw-status.conversion-settled` line (counts and a closed outcome), or one
  `git.raw-status.conversion-failed` line with the classified error kind when the port failed
  (#4491).
  It is an option of the stage tool rather than a tool of its own, so the catalog's tool count and
  its performance case inventory stay unchanged. `keiko_verification` is a member only because a
  commit proposal requires the commit proof, which `VerifiedCommitService` records solely
  from that tool's verification; without it no native commit could ever be proposed. The plugin is
  the mapped profiles' own generated tool source filtered to those names, so a native call is the
  identical facade request: same capability, wire body, bounds, client deadline and approval
  ask below Full access. **Authority is the facade's alone.** A proposal mutates nothing; the
  operator approves it through the Workbench review per mode (ADR-0124 D6; in Full access the
  existing delivery policy decides, ADR-0138 D3 item 5); `keiko_git_execute` redeems only an
  approved proposal, and merge has no tool. The tools register as the mapped profiles register them
  (`codemode: false`, the `permission` option set to their own name): a Code Mode program cannot
  call them (refused by the policy plugin since OpenCode 2.6, see above), and the producer hides them from an agent whose rules deny them, so
  Explore (`*` denied) is never offered them while Build, General and Plan (`*` allowed) are, as
  they have the shell. The producer evaluates **no permission** for a plugin tool, measured on the pinned
  executable with a probe plugin beside the real policy (`opencodeNativeDelivery.real.test.ts`):
  the policy hook is never asked, so it adds no second approval and charges no second tool call,
  and a permission that did arrive under such a name would be unclassified and refused. A General subagent's
  child session may call them too; its governed asks (`keiko_verification` in Ask for approval,
  `keiko_ci_status` below Full access) are refused, because the approval lane binds the run's
  primary session, while the proposal and redemption tools ask nothing through it. The native
  settlement owner leaves these calls to the facade that settles them, so run effort counts each
  once. A run readies only with the plugin active (above), because the refusal and the guidance
  point to tools it must have.
- **A native check is the run's verification evidence (#3901).** Native tools execute outside the
  facade, so the governed verifier's ledger learned nothing from them and a native run that edited
  and never verified settled as succeeded. The native settlement owner now feeds the same ledger:
  a native `edit`, `write` or `patch` the runtime applied is the run's edit (`observeEditOutcome`),
  and a shell line the policy admitted as a project check (`openCodeNativeVerificationKind`: each
  simple command is a test, typecheck, lint or build invocation or a `cd`) is remembered with the
  edit revision and the admission observer the governed verifier captures at the same point. The
  runtime reports one exit status for the whole line, so only a line whose status is the check's
  own counts: simple commands joined by `&&` alone. `;`, `||`, a pipe, a background `&` or a second
  line lets a later command decide it (`npm test; cd .` exits zero after a failed test). The
  permission check receives the line already split into its commands, without the operators, so
  the history reads the finished part's whole command line (`exitStatusCheck`, body-free) and the
  settlement owner accepts the status only when that line names the admitted check. That exit
  status, which the producer reports as `metadata.exit` on a completed part (a non-zero exit is
  projected as a failed call, and the timeline shows the status, the number alone, as the call's
  `presentation.exitCode`, so a failed command says why it failed), becomes the same `verification-summarized` event, so the
  settlement's verification continuation,
  `verification-not-evidenced`, the human-refusal blocker and the Workbench's verification card
  treat both alike. A refused, backgrounded or unreported check proves nothing; a check admitted
  before the last edit cannot prove it. A line that only prints, lists or plans (`--help`,
  `--version`, `--listTests`, `--list`, `--collect-only`, `--no-run`, `--dry-run`, `make -n`,
  `npx vitest list`, ...) exits zero without checking anything and is no check. The plan agent's
  notes in the run's private plan directory, which the policy classifies as reads, are planning,
  not an edit a check must cover. A child session's workspace edit settles on the child, whose
  history the run does not read, so it counts as the run's edit from its admission
  (`unsettledEdit`, PR #4064 review follow-up). A shell command writes files no tool settlement
  reports: the runtime's own snapshot of each finished step names every workspace file that step
  changed (`snapshot.files`, `openCodeV2StepChanges`), so a step's changes that no native edit of
  the same step named count as the run's edit, once per step, when the history first shows it
  finished. A step of admitted project checks alone changed only what the checks write and counts
  nothing. A check whose admission preceded such a change cannot prove it, because the evidence
  binds the edit revision at admission. `coding-runtime.native-step.changed` records each weighed
  step body-free (outcome, file, uncovered and call counts; never a path). A passing line proves
  every check it ran, not only the one its status is named for (`openCodeNativeCreditedKinds`): an
  `&&` list exits zero only when each command in it did, so each check of the line counts, and so
  does each check a package script it runs chains with `&&`. The lab repository of the Keiko 1.3.1
  qualification documents `npm run check` (`npm run typecheck && npm run lint && npm test`); the
  model ran it after the governed verifier refused its type check, lint and test as
  `native-shell-required`, it passed, and the run still settled `verification-not-evidenced`
  because only its test counted. The task workspace's package.json is read once, at admission,
  through the guarded workspace reader; a body's other commands prove nothing, a `cd` in a body
  leaves its later scripts credited by name only, and a recursion bound stops scripts that run each
  other. A line that changes directory, a script invocation with options of its own
  (`--workspace`, `--prefix`) and a call that named its own `workdir` (`ownWorkdir`, from the
  finished part) credit no script body. A failing line is the named check's failure alone. Each
  credited check publishes its own `verification-summarized` event at the admitted edit revision,
  and `coding-runtime.verification` records it (`state: "credited"`, `verifierId`, `creditedBy`)
  or why the scripts could not be read (`credit-unavailable`, warn, frames and causes).
  The same line also proves the staged commit candidate (#3907 AC3). The ledger credit alone
  never reached the verified commit, so on macOS, where every governed check is
  `native-shell-required`, no native run could commit: each `keiko_git_commit` of the Keiko T6
  parity run settled `verification-failed` with zero failed checks. Admission now opens the
  verified-commit ticket the governed verifier opens before its run, and settlement completes it
  with the line's own result (its checks, exit code and duration; no output) through the same
  service. The ticket opens only for a fully staged, clean candidate and completes only when the
  staged tree is unchanged, so the proof covers exactly the content the check read; a failing line
  records a failed proof, and a line whose status another command decided completes nothing.
  `coding-runtime.verification` records the outcome (`state: "native-proof"`, `verifierId`,
  `stepCount`, `commitProof`, `commitProofReason`). A governed verification run that executed no
  step (each one skipped, denied or `native-shell-required`) says nothing about the candidate: it
  is kept for the run's check list, but no longer completes the ticket as a failed proof, which had
  replaced the passing native proof for the same staged tree and refused every later commit.
  The same parity run then showed a proven, approved commit settling `recovery-required` after
  its signed object already existed: a human who checks out the task branch locally gives the run
  that branch as its own base, and Git refuses a ref transaction that both verifies and updates one
  ref. The governed commit now guards such a branch by the update's own expected old value alone,
  which is equivalent only while the verified base and head agree; when they differ it fails closed
  before any ref update. A distinct base keeps its separate `verify` line in the same atomic
  transaction.
  The first commit of an unborn branch (a fresh repository, #4491) is a root commit: the facts,
  the reviewed precondition and the proof carry an explicit unborn state, never an empty sha, the
  signed object is created without a parent, and its ref is written with the all-zero old value, so
  a branch that appears after the review fails the compare-and-swap; reading HEAD again as born is
  drift like any moved head.
  A red check is the commit gate in Ask for approval and Supervised workspace, and failing
  evidence in Full access (owner decision 2026-10-30, #3907 AC3). The same parity lane asked for a
  branch, commit and push while the repository's own `npm run check` was already red; standalone
  committed and pushed, Keiko refused every commit until the run's deadline. A verification that
  ran every check to its own end (a non-zero exit, no signal, no breached limit) on the unchanged
  staged candidate now forms failing evidence alongside the passing proof. In Full access, whose
  policy already commits without per-action approval, that evidence admits the commit the task
  asked for; the receipt keeps the failing `verificationEvidenceId`, and the `git.verified-commit`
  approval line records `passed: false` beside it, so nothing reports the commit as verified green.
  A denied, cancelled, timed-out, limit-breached run, a run that skipped checks and failed none, a candidate that changed
  during its verification, an unstaged candidate and unsaved editor buffers still refuse. A mode
  lowered after the proposal turns the red checks back into the gate before the Git effect.
  A later passing check never cancels an earlier red one for the same state of the files, meaning
  the same staged candidate, or the same code-edit revision within a run. Only the same check
  releases it, and only from a run that measured as passed. A shell line is released only by
  the same check in the same directory (the shared targets described above). A whole call never releases a line that names files: a
  runner can leave such a file out (a subfolder default, a shard, `test.only`, a changed-files
  setting, the environment), and the configuration that decides is project code. A mistyped file
  name therefore holds until the files change.
  A red result counts from the moment it arrives, whatever the run is doing: paused, its mode
  changed, the check overtaken, or a commit already being written, whose ref update reads the open
  checks once more. A pass answers only the red results that had arrived before it started. A red
  check that was followed by a passing one is such a hold even when it timed out. While a check is open the passing verification is failing evidence: Ask for approval
  and Supervised workspace refuse with `earlier-check-failed` and name the checks, and Full access
  commits and records the failure, and only with evidence that names every red check known at the ref update; one that turned red after
  the proposal refuses with the same word, and the next proposal names it. The pull request's check
  list shows the current run's checks only: a red check owed from an earlier run is in the commit's
  verification evidence but not yet in that list. The server keeps
  the open checks in memory for all its runs, so a restart forgets them together with the proof.
  A pass on another candidate of the same revision lifts a red check for that candidate only. Past
  its bound the server counts the kinds it had to drop as red until a restart. A release before
  1.8.1 cannot read a stored `earlier-check-failed` receipt; Keiko offers no downgrade (ADR-0121).
  Native verification holds a checkout reader before the shell is authorized. The runtime can
  finish its tool at the timeout while the process continues. A committed handoff binds that call to
  one shell job through later prompts. Only the producer's terminal report with an exit status or
  confirmed runtime-tree cleanup retires a background reader. It supplies no verification evidence.
  Cancellation, a missing history entry and a root-only Windows receipt cannot release it. Each
  native reservation also has a token in the private runtime ledger (schema 119), checked at
  approval redemption and execution across server restarts. A lost server can leave a survivor.
  Release requires its own reservation, a qualified process-end receipt for that run, or evidence
  of a kernel restart. Schema 120 also binds a new reservation to the server's direct runtime
  child or supervisor before dispatch. Store its PID and exact kernel start time plus the Darwin
  fork identity. On macOS the host is read once for it, and the child's own row is enough: a program
  that starts or ends during the reading leaves a gap, which is ordinary on a busy host and never
  another run. If the OS cannot identify this direct child, admission answers `check-unconfirmed`
  before the shell can start and the model is told to run the command again, never that another run
  is active. On Windows no process list is read at admission (amended 2027-01-01): it needs
  PowerShell, which a policy may refuse for good and which can need longer than a server may wait. The
  reservation takes the exact creation time that the run's own process tracking has recorded;
  without one it takes the process id that Keiko received at the start, and ten minutes before the
  run was admitted as the earliest possible creation (`>=` in `owner_started`); the margin covers a
  clock that is set back in between. Keiko holds that process open,
  so its id cannot pass to another process while it is tracked. Such a bound never proves that the
  process is the owner, only that it has gone: every holder of the id, child of it or orphan
  created since keeps the reservation. At startup and on a blocked retry, a matching live owner explains the wait. Two
  complete host observations must exclude the original instance and any possible surviving branch
  before the reservation alone is removed. The same applies to a reservation whose run has ended in
  this server without a receipt for its tree. Where the host gives no list, the commit is refused as
  `verification-unreadable`, which names the restart of the computer as the way out; the kernel's
  start is then read with Windows' own `wevtutil.exe` when PowerShell does not answer. `tasklist.exe`
  cannot take the place of the list, because it names neither parents nor creation times, and
  Windows 11 no longer contains `wmic.exe`. A reading with a gap proves no end; it is repeated, three
  times at most. PID reuse grants no right to signal the new holder.
  A timeout or a durable supervisor receipt alone cannot cover a crash before the receipt is
  written. Legacy rows and inconclusive observations retain the prior recovery rules. Releasing
  this reader produces no passing evidence. An uncertain tree keeps verified commits busy on that checkout. Other
  checkouts and ordinary run admission follow their existing rules (#4965, #4966).

  The governed verifications of one run execute one at a time (#3907 AC3, lab lane T6 on the
  task-branch build): every candidate ticket voids the tickets issued before it, so Gemma's
  parallel typecheck, lint and test calls refused one another as `candidate-not-staged` on a fully
  staged tree, and the commit never received its proof while standalone ran the same checks in
  parallel. A queued call opens its ticket and checks the run's liveness only once the call
  before it has settled.
  Untracked files outside the staged candidate follow the same owner decision (#3907 AC3, lab lane
  T17): the model's own `npm install` left an untracked `package-lock.json`, the model rightly kept
  it out of the commit, and every verification answered `candidate-not-staged` until the run's
  deadline while standalone committed the staged change. In Full access a verification of a staged
  candidate with nothing unstaged and no unsaved buffer, beside untracked files, now runs and forms
  evidence that never proves the commit: the `git.verified-commit` verification line records
  `passed: false`, `reason: candidate-not-staged` and the untracked count, the model reads
  `commitProof: "admitted"` with the untracked paths, and the commit carries only the staged tree.
  The proposal, its review and the execution recheck the same staged candidate and leave the
  untracked files out of the comparison; any other mode, an unstaged change, or Full access ending
  before execution still refuses. The same comparison covers untracked files that appear after a
  verification passed on a clean tree (lab lane T19: the model's next pytest run left its cache):
  in Full access the passing proof still describes the unchanged staged tree and the commit
  proceeds; in any other mode the later untracked file remains drift. A Full-access commit proposed
  before any verification of that staged candidate is refused as `verification-missing`, not
  `candidate-not-staged`: the untracked files are admitted, so only the verification is missing (lab
  lane T17, round H: the old answer sent the model to restage the same candidate until the deadline).
  The coding tool facade answers that refusal with one fixed guidance sentence: the change is
  already staged, so verify it (`keiko_verification`, or the repository's own command in the shell
  when the verifier names the shell) and propose the commit again (round I: given only the code,
  the model restaged and re-proposed until the deadline).
  The push of that Full-access commit re-reads the same facts and admits the same untracked files:
  it sends the verified commit alone, so an untracked file beside it is no remote drift. Unstaged
  changes, unsaved buffers and every other mode still refuse the push (round I: the committed run's
  every push was refused as `remote-drift` over the lockfile its own `npm install` left).
- **Process confinement becomes the `keiko-native` profile.** The profile confines the service and
  every descendant it spawns (shells, npm, node, Git), because the native shell tool authorizes its
  working directory and the command as a whole and never routes each file operand through the
  native read guard. The sandbox keeps what the agent's own toolchains need and what standalone
  never guards against, and the kernel boundary is a READ allowlist, not only a write restriction:
  the process reads the task workspace, the run's private state (its `tmp` is the runtime's
  `TMPDIR`), the runtime's own payload, the system software roots and the server-named toolchain
  roots, and nothing else. A toolchain root is a real install prefix that
  `nativeToolchainReadRoots` derives from a `PATH` entry: Homebrew's shared prefix, a prefix
  outside the home, or a directory at least two levels below it (`~/.nvm/versions/node/v24`, a
  JDK, `~/.sdkman/candidates/java/21`). A user-generic bin directory directly under the home
  (`~/bin`, `~/.local/bin`, `~/.cargo/bin`) admits only the bin directory itself, never its
  parent, which holds the user's other state (`~/.local/share/opencode/auth.json`,
  `~/.local/state/gh`, `~/.cargo/credentials.toml`); an executable in it that is a symbolic link
  into a bin directory of a real install prefix additionally admits that prefix. The home
  directory, an ancestor of it and any directory that contains or sits inside a denied location
  are never roots. The developer directory `xcode-select` chose (`/var/db/xcode_select_link`) is a
  toolchain root under the same rule (`nativeDeveloperDirectoryReadRoots`, #4521): macOS runs Git
  from it, through `/usr/bin/git` and in the runtime's own Git lookup, so a versioned or beta Xcode
  (`/Applications/Xcode_16.4.app`) opens as a whole bundle like the fixed `/Applications/Xcode.app`
  system root. Without it Git did not start in the run, the runtime treated the opened folder as no
  repository, kept no snapshots and saw no change a shell made, so such a run required no check and
  offered no undo. `coding-runtime.git-metadata.resolved` records the closed `developerDirectory`
  disposition (`app-bundle`, `directory`, `none`, `refused`). An Xcode bundle's `xcrun` shims
  refuse to run until they read the accepted license version in
  `/Library/Preferences/com.apple.dt.Xcode.plist`, the one file of that directory the profile
  opens; `xcrun_db` in the launch environment keeps `xcrun`'s cache in the run's `tmp`, because
  `xcrun` ignores `TMPDIR`. The
  shared system temporary directories are not admitted: another process's file there is as
  unrelated to the task as any file outside the workspace. Writes are limited to the workspace and
  the private state, except the run's OpenCode configuration directory
  (`<private state>/config/opencode`, named once by `openCodeConfigDirectory` for both the
  environment and the kernel rule): it holds the generated policy plugin and the private
  configuration the runtime only reads, so the filesystem capability's `protectedWriteRoots`
  (bound into the policy digest, strict descendants of a writable root, native profile only) adds a
  final denial of every write operation beneath it (create, overwrite, append, chmod, rename,
  unlink, hard link) and of create and unlink on the intermediate directories, so the directory
  cannot be moved away. A task workspace that is a linked worktree (every managed task workspace,
  created by `git worktree add`) keeps its Git metadata in the repository's common Git directory
  outside the workspace. The server names that directory as the filesystem capability's
  `gitMetadataReadRoots` (bound into the policy digest, outside the workspace and private state,
  native profile only) only after `inspectManagedGitdirIdentity` re-proved the reciprocal worktree
  registration, bound to the managed task's own repository; the kernel re-allows it read-only after
  the denied roots (a repository Keiko cloned may sit in its state directory) and before the
  credential names, so native `status`, `diff`, `log`, `show` and `blame` work while a write to it
  stays refused. Its ancestor directory nodes are readable like the workspace's (entry names only,
  never a file or a sibling subtree): once Git works, the original runtime resolves the repository's
  own working tree with `FileSystem.realPath`, which opens the node, and refused that resolution it
  answers every instance request with HTTP 500 (found by the customer-shape qualification). A forged, stale or misdirected `.git` file names nothing and is recorded as
  `unproven` on `coding-runtime.git-metadata.resolved` (#3897 review). A shell child is refused each of these by the real kernel
  (`runtime-gateway.test.ts`, and through the real runtime's own shell tool in
  `opencodeNativeProjectBoundary.real.test.ts`, whose control without the protected root rewrites
  the plugin), while workspace and private-state writes outside it, and the runtime's loading of
  its plugins, are unaffected. Credential stores (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`,
  `~/.azure`, `~/.docker`, `~/.netrc`, `~/.pgpass`, `~/.git-credentials`, `~/.config/gh`,
  `~/.config/gcloud`, `~/.cargo/credentials` and `credentials.toml`, `~/.local/share/opencode`,
  `~/.local/state/gh`, keychains; one list, `nativeHomeDeniedReadRoots`) and Keiko's own state
  directory are unreadable and unwritable even for a shell, and so
  is every credential-named path inside the allowed trees: `CREDENTIAL_PATH_DENY_PATTERNS` in
  `keiko-contracts` (`.env`, `.env.*` except `.env.example`, keys, certificates, token and history
  files, `.npmrc`, ...) is the single list that the native read tool's `isDenied` and the kernel
  rule both read, and the kernel translates it into the last Seatbelt rule, after every re-allow.
  That rule leaves exactly two kinds of `*.pem` leaf to the earlier rules (#4271): the public
  certificate-authority bundles every TLS client reads (`/private/etc/ssl/cert.pem`, Homebrew's
  `ca-certificates` bundle and the `cert.pem` link of each Homebrew OpenSSL, and an installed
  certifi's `site-packages/certifi/cacert.pem`, also as pip's vendored copy), without which no HTTPS client of a native shell verified a server, and
  the exact files the operator names with `SSL_CERT_FILE` or `NODE_EXTRA_CA_CERTS`
  (`certificateReadFiles`, at the spelled and the real location, read-only, bound into the policy
  digest and recorded as counts on `coding-runtime.native-certificates.admitted`). The event also
  counts admitted custom certificate directories. On macOS, the filesystem's leading `/private`
  prefix is not a private-key directory: a dedicated custom bundle directory under `/private/var`
  or `/private/tmp` can qualify as a read root. Shared temporary roots (`/tmp`, `/var/tmp`, the host's
  resolved temporary directory) and their ancestors never qualify; a selected bundle directly in
  one admits only its exact file. Directory depth uses the logical macOS path without `/private`.
  `/private/etc` and any nested `etc` or `private` component remain excluded with both platform path
  separators and case-insensitive matching; all denied roots and credential-name rules still apply.
  The carve-out
  is a leaf exception only: a credential-named directory above such a file still denies it, every
  other credential name keeps its rule, and whether the file is readable at all stays with the
  read allowlist and the denied roots. The system and Homebrew bundles stay unwritable because they
  lie outside the writable roots; a certifi bundle in the workspace's own `site-packages` stays
  writable, so installing a package into a project environment works. That adds no trust a run
  lacks: the same run already writes the environment's code that names the bundle. A named file is
  admitted by its path alone; Keiko does not inspect its content, so naming a private key there
  would expose it to the run: the operator's own environment owns that choice.
  The tool-state half of `isDenied` (`.git`, `node_modules`, caches, `.gitconfig`, `.config`)
  stays a policy guard only, because Git, npm and the build need those paths. A symlink in the
  workspace to a file outside it, and the `/System/Volumes/Data` spelling of a home path, are
  denied at the resolved path. A hard link is not: it is the same file under a workspace path,
  which no pathname or realpath rule resolves (PR #4064 review). Native admission therefore
  refuses with `linked-file` a read, edit, write or patch of an existing regular file with more
  than one link, and a read when any `AGENTS.md` between its target and the workspace root, which
  the producer's read tool loads as instructions without asking, has more than one link. The
  kernel refuses a sandboxed `link()` to a file the run may not read, so such an alias can only
  predate the run. The kernel profile therefore closes it for every reader at once, whatever the
  runtime reads with (PR #4064 review, #3900 AC2/AC5): before each native launch Keiko scans the
  workspace and every accepted external reference for regular files with more than one link
  (`scanNativeLinkedFiles`) and names them in the filesystem plan (`linkedFiles`, bound into the
  policy digest). Seatbelt then denies each one's contents, extended attributes, writes and links
  to the whole process tree, and create/unlink on the directories between its root and the file,
  so neither the file nor a parent can be renamed onto an undenied name; its metadata stays
  readable, so listings, Git and a search walk still see the entry. The runtime's own search, its
  read tool and a shell child all get `Operation not permitted`; the original 2.1.4 `grep` returns
  the ordinary match and no linked bytes in all three modes. No name or mode exempts a link: an
  outside read-only file linked under a Git object name was readable through it (PR #4064 review),
  so the objects a local `git clone` hard-links are denied too and only counted apart
  (`gitObjectLinkCount`); Git works in such a clone once its objects are its own (`git repack -a
  -d`, or a clone made with `--no-hardlinks`).
  A scan that cannot finish, or that finds more than 1,024 linked files, refuses the launch
  (`workspace-unqualified`, `linked-files-unscanned` or `linked-files-excessive`) instead of
  starting on a partial list; `coding-runtime.linked-files.resolved` records the counts. On macOS
  pnpm and Bun clone package files from their stores by default, so an ordinary install has no
  such links; a project configured to hard-link its store is denied those files. A link another
  process of the same user creates during the run is outside this boundary, as a copy of the same
  bytes would be; the per-action `linked-file` refusal above still covers the native read and edit
  tools. The task workspace and the run's private state are re-allowed after
  the credential-root denials, because the packaged product keeps its managed task workspaces
  inside its own state directory, and the ancestor directory nodes of both are readable (their
  entry names, never their files or sibling subtrees) because the runtime opens the workspace's
  parent to canonicalize it (the 2026-10-23 customer-shape qualification found OpenCode 2.0.10
  unable to `realpath` its workspace otherwise). The runtime's `HOME` is its private state, so no
  user-home dotfile is needed. Executable transitions are inherited. **Process authority is the
  tree's own sandbox (#3901):** the profile starts from `allow default`, so it carries the rule the
  execution-root profile already owns, `OWN_PROCESS_TARGETS_SEATBELT_RULE`:
  `(deny signal process-info*)(allow signal process-info* (target self) (target same-sandbox))`.
  A shell, interpreter or `kill` in the tree signals and reads the process information of itself
  and its descendants (also one reparented to launchd, and process groups of its own children) and
  of no other process of the OS user. The PR audit's `/bin/kill -TERM` against an unsandboxed
  sibling is refused with `Operation not permitted` and the sibling keeps running; another run's
  tree is as foreign as any other process, because each launch is a separate sandbox even when the
  profile text is identical; `proc_pidinfo` of a foreign pid returns nothing. The check is made on
  the sender, so the unsandboxed server still stops the runtime it launched, and the rule is bound
  into the policy digest. It does not hide the sysctl process table (`pgrep`, argument queries);
  `ps` and `top` are setuid and cannot start under any Seatbelt profile, so they are unaffected.
  The kernel proof is `runtime-gateway.test.ts`, with unsandboxed controls for each refusal and for
  the cancellation and toolchain paths that must keep working. **Egress follows the run's
  effective mode and is enforced by the kernel, not only by the per-action policy:** below Full
  access (`governed-assist`, `supervised-coding`) the Seatbelt profile denies all network except
  loopback (the attested Model Gateway, the tool facade and local dev servers), including unix
  sockets and the resolver, so a workspace-approved `npm exec`, `node script.js` or test cannot
  reach a second destination or reuse an ssh-agent or container socket; at Full access
  (`autonomous-delivery`) egress is inherited and stays bounded by the accepted Authority Envelope
  and the per-action policy. An absent disposition means loopback-only (fail closed); the
  disposition is part of the policy digest. Loopback stays open as a whole below Full access
  (decision 2026-11-22, #4521): narrowing it to Keiko's own ports, the rule the mapped profile
  enforces, breaks a project's own checks. A test suite that serves and fetches on an ephemeral port
  and a dev server a second process of the run calls both run natively and are refused `EPERM` under
  that rule (`runtime-gateway.test.ts`, "loopback decision"). What follows is published as a limit:
  below Full access a run's shell can reach any port a program on this machine serves on loopback,
  a local forwarding proxy included, with one kernel exception: the ports that serve Keiko's human
  routes. The model gateway, tool facade, and repository and MCP relays are served on a dedicated
  runtime loopback listener (`KEIKO_RUNTIME_PORT`) that answers runtime routes only and 404 for
  everything else; the run's configuration names only that port. The macOS native profile denies
  the BFF's own port and, in the dev lane, the runner's public proxy port after every network
  allow, in every mode, Full access included; on Windows the supervisor relays a run only to the
  runtime port. At the application level the runtime routes still verify run-bound credentials at
  their own ingress, and the human BFF routes and voice upgrades require a paired browser session
  in every operating mode ([ADR-0141](ADR-0141-authenticated-local-app-session-channel.md)), so the
  authority boundary does not rest on either check alone. The macOS child inherits the launcher's allowlisted
  environment (`PATH`, locale, `TZ`, `TERM`, `SHELL`) with the attested Git directory first, so the
  agent's shell finds the project's toolchains the way it does standalone.
  On Windows the direct profile offers no general shell in 1.8.0. The server withholds the
  gateway binding, shell permission and shell toolchain in every mode, with or without the
  supervisor. Plan stays read-only. Build uses `keiko_verification` for project checks with
  the existing authority and script-trust checks. Selected Knowledge Pods remain available.
  The model receives no instruction to use a shell or claim a shell result as verification.
  Before offering a Windows shell, qualify a fixed interpreter, its command and path syntax,
  delivery restrictions, the workspace boundary and the effect of writes on check evidence.
  On macOS an operator's explicit OpenSSL and FIPS configuration is kept as a
  standalone shell keeps it (#3901 AC4): `OPENSSL_CONF`, `OPENSSL_CONF_INCLUDE` and
  `OPENSSL_MODULES` are inherited, `NODE_OPTIONS` only when it consists of Node's OpenSSL and FIPS
  switches alone, read with Node's own grammar (quotes, escapes inside quotes, `_` for `-`): the
  boolean switches `--openssl-legacy-provider`, `--openssl-shared-config`, `--enable-fips` and
  `--force-fips` in their `--no-` forms too and with any value, which Node ignores, and
  `--openssl-config` with its file inline or as the next option, and the directories they name
  (the configuration file's directory, the include directory, the modules, an
  `--openssl-config=` file's directory) open read-only through `nativeOpenSslReadRoots`, under the
  toolchain root rule: never the user's home or above it, a system prefix or a credential store.
  Build tools in a nested monorepo (#4271) follow the same shape. The build names `JAVA_HOME`,
  `MAVEN_HOME`/`M2_HOME`/`GRADLE_HOME`, `MAVEN_OPTS`, `MAVEN_ARGS`, `GRADLE_OPTS`, the proxy family,
  `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and `npm_config_registry` are inherited
  (`nativeBuildInheritedEnvNames`; a default npm registry bound to the repository credential relay
  replaces the inherited registry with the relay's, ADR-0184 D5) only when the value carries no credential (URL user-info, or a
  Maven/Gradle option naming a password or token); the JDK or build tool they name, and the JDK of the
  first `java` on `PATH`, open read-only through `nativeBuildToolReadRoots` under the toolchain root
  rule, and only when the directory holds the tool's `bin/` executable. The private `HOME` hides the
  user's build settings, so Keiko admits them as sanitized copies (`nativeBuildSettings.ts`, one
  `coding-runtime.native-build-settings.admitted` line per run with closed dispositions and counts
  only): `~/.m2/settings.xml` keeps `mirrors`, `proxies`, `profiles`, `activeProfiles` and
  `pluginGroups` without `servers`, any credential-named element or URL user-info; `~/.npmrc` keeps
  the registry, scoped registries, `strict-ssl`, proxy and fetch settings and none of its `_auth*`,
  token or `//host/:` keys, written to a user-config file whose name is not `.npmrc` and bound with
  `NPM_CONFIG_USERCONFIG` (the kernel denies the name `.npmrc` anywhere, so a sanitized `.npmrc` could
  never be read, and the real file stays denied); `~/.gradle/gradle.properties` keeps proxy and daemon
  keys only. Java takes `user.home` from the account database and ignores `HOME`, so the private
  home reaches every JVM of the run as `-Duser.home` in `JAVA_TOOL_OPTIONS` and Gradle through
  `GRADLE_USER_HOME`; without them Maven and Gradle read the real `~/.m2` and `~/.gradle` and never
  see the sanitized copies. Maven's `localRepository` is always the run's own writable repository,
  because Maven writes into its local repository even offline. Below Full access the sanitized
  Maven settings run `offline`, with the user's `~/.m2/repository` opened as one READ-ONLY root
  (`nativeBuildCacheReadRoots`) and chained behind the run's repository as its tail
  (`-Dmaven.repo.local.tail`, Maven 3.9 and later), so a warm cache builds without a network and a
  run can never poison the user's cache. The Maven wrapper's installed
  distributions (`~/.m2/wrapper/dists`) open the same way (`nativeBuildWrapperReadRoots`) and are
  linked into the private home, so `./mvnw` runs the distribution a standalone shell runs instead of
  trying a download without a network; the Gradle wrapper is not admitted, because it takes a lock
  file inside its installed distribution. At Full access the run resolves into its own writable
  private cache and downloads a wrapper distribution there. Maven splits the tail at commas, so a
  cache path with a comma is not chained (`mavenCache: refused`); Maven interpolates `${...}` in
  settings, so a run home spelling one omits the `localRepository` element and Maven's default,
  `${user.home}/.m2/repository`, names the same private repository. `JAVA_TOOL_OPTIONS` quotes each
  value for HotSpot, which splits at whitespace outside quotes, expands nothing and refuses an
  unmatched quote, so a malformed inherited value stops the JVM instead of absorbing the run's
  options. These settings decide what a build reads and writes by default; the sandbox stays the
  boundary: a project's `.mvn/maven.config` or `MAVEN_OPTS` naming another `user.home` or local
  repository still meets the read-only kernel root. Credentialed repositories are the exception to
  the offline rule above ([ADR-0184](ADR-0184-repository-credential-relay-for-coding-runs.md)): the
  person's mirrors, repositories and npm registries are bound to Keiko's repository credential relay,
  Maven then runs online in every mode (the read-only cache tail stays where it applies), the run's
  settings carry a per-run capability and never the credential, a shell below Full access has its
  `npm_config_offline` lifted only when an npm registry is bound (the runtime's own package manager
  stays offline), and a run with nothing resolved keeps the behaviour described here. The admission line records the cache
  and wrapper dispositions (`mavenCache`, `mavenWrapper`). An in-repo `.npmrc` stays kernel-denied: no sanitized view is
  possible without rewriting a workspace read, and registry routing is available through the user
  config instead. The launch gate that keeps a host secret out of the child compares the
  child env (allowlisted non-secret names plus Keiko's own run projection) against the host values
  whose name says they carry a credential; comparing against every host value refused each
  Full-access run on a host that also exports the deployment ceiling, because the projected mode
  equalled it. On macOS this is the real Seatbelt profile proven by `runtime-gateway.test.ts`
  against the actual kernel (workspace `.env`, an external canary, a symlink to it and the data
  volume alias are refused for a shell child, an interpreter and a descendant; loopback works in
  every mode; a non-loopback destination is refused before traffic below Full access; Git, node
  and npm still run from the workspace; the nested workspace inside the denied state root still
  works). `productionOpenCodeToolProfile` selects the native profile on macOS and Windows. Windows
  limits runs through the AppContainer supervisor (ADR-0043 D21). Linux uses the governed mapped
  profile, and both Linux
  wrappers refuse a native plan (`native-linux-backend-unqualified`). The PR audit executed the
  earlier bubblewrap mount plan in a Linux container: a shell child still read a workspace `.env`
  (credential-named files cannot be named in a mount namespace without enumerating the tree), and
  a fresh network namespace could not reach the host-loopback Model Gateway. A qualified Linux
  boundary must enforce the shared sensitive exclusions for descendants and keep the gateway
  reachable before the native profile is offered there (#3901).
  The spawned-confinement line records `keiko-native`,
  `native-workspace-rw-v1`, `read-write`, `toolchain-inherited` and the `egressDisposition`
  (`loopback-only` or `inherited`).
- **Native asks ride the approval lane without a Keiko action kind.** A policy `ask` reaches the
  orchestrator as a `permission-requested` event whose request names no supervised action kind and
  carries the OpenCode permission it waits on as `nativePermission` (`edit`, `shell`, `webfetch`,
  …), the explicit discriminator `isNativeActionPermissionRequest` reads; commands additionally
  carry a closed `native-*` command label. The run pauses for the human like any ask, and approve
  or deny settle through the permission port alone, with no Keiko authority minted or declined.
  The Workbench enables Approve only once the authenticated review channel shows the action's own
  command, address or, for an edit, the exact change of every file. An ask the orchestrator cannot challenge is recorded as
  `coding-runtime.event.dropped` with `challenge-invalid` instead of vanishing.
- **The policy hook never clips authority input.** A permission request whose resource list
  exceeds the bounds (64 resources, 2,048 characters each) or holds a non-string is denied in the
  generated plugin without asking policy, because OpenCode would execute the complete original
  action. Reserved Git and `gh` delivery commands are recognised through the effective invocation:
  assignments, transparent wrappers (`env`, `exec`, `nohup`, …), program paths, Git's
  value-taking global options and quoted sub-shells. A repository script that delivers internally
  is outside text classification.
- **Every native permission check is revalidated against live authority, and every native tool
  call costs one tool call once.** After the policy (and any human decision) allows an action, the
  bridge admits it through the tool facade's native-effect owner, which takes the same delegation
  path as a governed tool call: the capability is authenticated, the run must be running on its
  tree binding, the envelope's action classes must include the action's class (checked before
  anything is reserved), and the invocation's one tool call of the run's cumulative budget is
  reserved. Reads are tool calls like any other: an earlier read exemption let 100 distinct reads
  through a 10-call envelope (PR #4064 audit). The reservation is keyed by the original invocation
  identity, a digest of the run and the runtime's own session, message and tool-call ids, so the
  several checks one call raises (an edit and the directory it touches, a repeated evaluation)
  revalidate every time but charge once: the authority's replay ledger answers `authority-replayed`
  for the repeat, which the owner reads as already charged. That ledger is the only memory (one
  entry per reserved call, bounded by `maxToolCalls`, dropped with the run's authority record). A
  child session has its own session id and so its own calls on the same run budget. A check that
  names no tool invocation cannot be recognised again and is charged on its own, so such checks can
  only spend the budget faster. A proposed edit also reserves patch bytes on the same reservation
  (PR #4064 audit: native writes were charged no patch bytes at all): the producer attaches its own
  unified diff of the edit to the permission check (`files[].patch`; an older `patch` tool named it
  `diff`), the plugin forwards its UTF-8 size (`patchBytes`), and a budget it would exceed
  refuses the edit before the runtime writes. That is the measure the mapped path charges for a
  materialized patch. An edit the producer attached no diff to cannot apply (no match, or an
  ambiguous one) and spends only its call; a diff the plugin cannot measure is a malformed ask and
  is never allowed. Only these edit effects are measured: a shell command is bounded by the
  tool-call budget and the command policy, and the files it changes are not counted in patch
  bytes. A refused, revoked, expired, exhausted or aborted action is denied and
  recorded as `authority-refused` or `cancelled`; a wiring without the owner refuses every action.
- **An edit is approved as the change it is, not as a file name.** Beside the size the plugin
  forwards the producer's diff itself (`changes`: file, kind of change and text) and the digest of
  every named file, or its absence, at that moment (`base`). The policy accepts the diff only when
  its bytes are the measured ones, and the approval review shows it file by file, complete, on the
  authenticated channel; the Activity Log keeps the counts and sizes only. Every line of the diff
  stays in its place: a credential is replaced inside its line (`masked` says so), invisible and
  reordering characters and spaces that only look like one are written out as code points, and only
  the producer's file header is dropped, which can hold an absolute path. The diff of `write` leaves
  out a byte order mark at the start of the content, so the plugin notes it from the call
  (`byteOrderMark`): a new file shows it on its first line, an existing file without one is not
  asked about. A digest of the raw change belongs to the ask, so two
  different changes never share one question. An edit that would have to be asked but cannot be
  shown as a whole (it does not apply, or it is larger than the governed patch, or it names more
  files than one review holds) is refused at once as `nothing-to-review`, with a message that tells
  the model how to go on. The one edit asked about without a change is the removal of a worktree:
  it names a directory, which no file tool can edit, and its card says that a folder is deleted.
- **A session that moved names its files from its own directory.** OpenCode names a file relative to
  the directory the asking session works in, and `session_move` can change that directory inside the
  workspace. The plugin sends it with the ask (`directory`), and the server rewrites the names of an
  edit or a read and the place of a search once, on arrival (`opencodeNativeSessionDirectory.ts`),
  before the policy judges, the card shows and the disk check compares them. A name that leaves the
  workspace stays outside and is refused as before.
- **The approved change is compared with its files twice.** OpenCode computes the new content before
  it asks and does not read the file again before it writes. Before the question the server
  therefore compares the named files with the digests the plugin sent and the old side of every hunk
  with the file on disk; a file that is to be created, or the target of a move, must not exist yet.
  A file that changed or can no longer be read is refused as `file-changed`. A place that is already
  taken, a change that does not fit its file, a file that is no UTF-8 text and every change of the
  `patch` tool, whose diff leaves out the common indentation, are refused as `nothing-to-review`;
  the decision line names which it was (`editRefusal`). After the approval the digests are compared again, and
  an edit whose file differs is refused as `file-changed` and nothing is written. The mapped profile
  keeps its governed changeset approval unchanged.
- **An edit needs room on the disk before it is let through.** The runtime writes a file in place: it
  empties it and then fills it. In every mode the server therefore compares the free space of the
  volume with the old and the added content right before it releases an edit, and refuses it as
  `disk-full` otherwise (`opencodeNativeEditRoom.ts`). For a recorded turn, Undo stays the way
  back when another program fills the disk between that look and the write.
- **A selected private skill reaches every productive dispatch.** The Markdown skill pinned on a
  Coding conversation (#4025) is bound to the run's task turn when the run begins, through the
  conversation store's existing immutable turn binding. The coding gateway route resolves that
  binding per dispatch, after the readiness challenge, prefixes the skill's instructions to the
  request's first user message and admits the request again with them counted. It is one owner for
  the native and the mapped profile; no private text enters generated plugin source or runtime
  configuration. A replaced skill keeps the bound revision, a deleted one refuses the dispatch
  (`skill-unavailable`), and `coding-sidecar.gateway.skill-attached` records the identity and sizes
  only. The binding is checked again before every physical provider attempt, a gateway or stream
  retry included, through the existing Markdown-skill attempt admission (composed with, never
  replacing, the request's own): a revision deleted after the first attempt, or a run whose
  capability no longer authenticates, sends no further attempt and ends the turn as rejected
  (409 `SKILL_SELECTION_CHANGED` with `skill-unavailable`, or 401 with `capability-invalid`), so
  the runtime does not resend it.
- **A tool call written as text is asked for again, never executed (live defect M-1).** A local
  model (Gemma, Qwen, DeepSeek) sometimes ends a turn with `finish_reason: stop`, no native
  `tool_calls` and text that is tool-call markup (`<shell command="npm test" />`,
  `<tool_call>{"name":"bash",…}</tool_call>`, `<function=name>`, a fenced JSON call). The runtime
  reads that as the end of the turn, so the run used to settle `succeeded` without the requested
  work and the user saw raw markup. The coding sidecar gateway owns the recovery because it alone
  sees the request's tool catalog and both delivery paths. A turn qualifies only when it finished
  `stop` with no native call and its text is essentially markup (at least 85 % of its non-whitespace
  characters, at most 32 KiB, `coding-textual-tool-call.ts`) that names a tool the request advertised
  and has a tool call's shape: an element with attributes, or a body naming one of the tool's
  parameters (a bare `<read>` or `<subagent>text</subagent>` is a word or a template), a wrapper
  element around such a call, a `<function=tool>` tag, or a JSON call. Once such a call is there, the
  well-formed attribute elements beside it (a plan written as `<todo content="…" status="…"/>`
  elements, whatever their name) and the wrapper holding them count toward that share, so the plan a
  model writes before its call does not hide the call; without a call to an advertised tool they
  count for nothing. Matching is case-insensitive over ASCII only, so every offset stays an offset
  into the original text. Markup inside a code fence never
  qualifies, except an unlabelled or tool/XML-labelled fence that is the entire answer (a `json`
  fence is always a sample). Prose, explanations and samples that show markup, prompt templates and
  markup naming no advertised tool never qualify. The gateway then re-requests the model with the
  original request and the one fixed hint to use the native tool-calling interface appended to the
  content of its last message: every earlier byte is unchanged, so the provider's prompt prefix cache
  still serves the retry (a hint in the leading system message would change the first bytes), and no
  message is added or reordered, so the role sequence a chat template sees is unchanged (a late
  system message, or a second consecutive user message, is what Gemma templates behind LiteLLM may
  reject or reorder). Only a last message that cannot carry text (an assistant prefill, a system
  message, content parts) gets a short user message. It is made at most twice per runtime request
  (a loop guard, not a work limit:
  once spent, the call fails as an invalid tool call (`invalid-tool-call`, `runtimeRetry=refused`), so
  the run settles failed with that cause instead of reporting success on a call that never ran, and
  the markup never reaches the runtime; the last attempt is held like the first). The text is never parsed
  into a tool call and nothing is executed from it. A buffered answer is simply discarded. A live
  (streamed) turn holds the part of its answer that might be a call until classification finishes.
  A leading ordinary code sample streams through its closing line. If the held text that follows
  is a textual call, a correction preserves the visible sample and delivers the corrected answer's
  projected deltas after removing an exact repeated sample. Before releasing either correction
  part, the gateway checks the provider output and the combined delivered bytes of the already-sent
  text, the projected continuation and the native tool payload. Ordinary held text is released at
  completion. A hold past 32 KiB is released unexamined. Prose already sent outside the recoverable
  code prefix makes a correction unsafe to deliver. The gateway reports `retry-skipped` and
  `invalid-tool-call` and discards any remaining held markup. The reasoning of a retried live attempt is not
  forwarded (the first attempt's was shown), a discarded attempt's usage is counted beside the final
  answer's (`discardedAttemptUsage`), and when a retry fails or is cancelled the discarded attempts'
  prompt tokens still settle into the run's reservation beside the estimate of the attempt that never
  finished, with `coding-sidecar.gateway.usage-settled` naming them. A model that needs exact
  reasoning continuation keeps the pass-through (its discarded attempt would leave continuation state
  behind). `coding-sidecar.gateway.outcome` records `textualToolCallRecovery` (`retried-native`,
  `retry-exhausted`, `retry-skipped`, `retry-interrupted`) and `textualToolCallRetries` (counts and
  closed words only, never the markup) on a turn that needed it. Every allowed attempt runs under
  the same route, so the turn's route backstop and its tool catalog offer are sized once, by
  `codingSidecarGatewayTurnDeadlineMs`, to a full per-attempt budget for each allowed attempt; a
  first attempt that finishes near its own budget never leaves a correction without time.
- **Native child sessions inherit the parent run.** A subagent's session is admitted only when its
  `parentID` chain, read from the runtime's own session list, reaches the run's session within
  eight steps inside the run's workspace (at most 64 cached children). Its asks take the parent's
  mode, policy, approval lane and budget; any other session is refused. The decision line records
  the closed `sessionRelation` (`primary`, `child`).
- **A run's session tree decides when the run is over, whose questions reach the human and how a
  refused question ends a turn (PR #4064).** `opencodeNativeSessionTree.ts` owns the ancestry above
  and what hangs on it: a session that is not proven a descendant never keeps a run alive, asks its
  human or receives an interrupt. The proof is cached for at most 64 children; the bound is the
  cache's, not the run's ownership, so a descendant asked about once the cache is full is still
  proven from the session list (and proven again on its next appearance). A full cache that skipped
  the proof let a 65th active child read as no activity and the tree as terminal (#3897 review).
  - *Liveness.* The producer keeps a subagent launched with `background: true` working after its
    parent went idle and, when it ends (completed, failed or cancelled), appends a synthetic
    message from `subagent` and runs the parent again to read it
    (https://opencode.ai/v2/docs/tools/#subagent; pinned by
    `opencodeNativeChildLifecycle.real.test.ts`). The adapter's status port therefore answers for
    the whole tree: `activity` (the primary runs), `held` (it is idle and an owned child runs, or
    a background shell job of the run runs) or `terminal`. Background jobs are read from the
    producer's own `shell.list` (`GET /api/shell`, running commands only, each naming the session
    whose tool started it); a job of the primary, of an owned child or of no named session is the
    run's (#3901 AC3). A run that started a dev server or a long job in the background therefore
    stays running until the job ended, and the producer's own notification turn after it is part of
    the run, instead of settling and reaping a job that was still working. A success or an interruption settles only when the tree is quiet, confirmed by a
    fresh read at the moment of settlement even when a live hint said otherwise; a failed verdict
    ends the run at once, because settling reaps the tree. The history projection closes the gap
    between a child's end and its parent's restart without a clock. A parent's idle message is an
    observation, not the end of the work, while a child it called has not reported since that
    call (`heldIdleCount` on the projection line). A call is a completed `subagent` call naming the
    child's session: the pinned 2.4.1 runs every subagent in the background and has no
    `background` parameter, and a follow-up to a child that already reported owes one more report.
    A failed idle stays a terminal failure. A child that no longer runs and whose newest message
    is an assistant step that ended in an error (`finish: "error"`) ended its round without the
    idle after which the runtime reports (2.4.1 does this when a person dismisses the child's
    question). It is silent, owes nothing, and the held idle is released (`silentReleaseCount`,
    `projectNativeParentHistory`, #4546). A step that ended normally is never silence: the runtime
    may stop listing a child a moment before it appends the idle message. The owed children are
    taken from the messages being projected, so the one sync that reads a launch and the idle
    message together can release. A shell command of the current prompt that runs in the
    background (2.3.1 moves one still running at its timeout there; the call completes with a shell
    id and no exit status) is owed the same way until the synthetic message naming its shell id
    arrives, so the gap between the job's end and the runtime's wake turn needs no clock either
    (`backgroundJobHoldCount`, #4546). As `opencode run` does, only the current prompt's commands
    are owed: a user message clears them. Such a check has no exit status, so it never counts as
    verification, not even after it reports a zero. Any other
    child that never reports is bounded by the run's turn deadline (`maxTurnWaitMs`) like any hang. A stop or turn replacement
    interrupts the primary, then every owned child still running, and the primary again when it
    came back to read a report, stops every background job of the run with `shell.remove`
    (`DELETE /api/shell/{id}`), and settles on two consecutive inactive reads; budget exhaustion
    and every settled turn reap the whole process tree through the manager. Evidence:
    `coding-runtime.native-session-tree.observed` (`held`, `released`, `interrupted`, and the
    warning `unsettled` when the interrupt's time ran out first; counts only, `activeShellCount` for
    jobs, a line per change, never per poll).
  - *Questions.* `opencodeNativeQuestions.ts` lists the pending forms of the primary session and of
    its owned children. The producer scopes this list by location: Keiko queries the run's workspace
    and its admitted moved locations explicitly, never the runtime service's default directory.
    It binds an answer or a rejection to the session that asked, and refuses
    instead of routing a stale id or a form of any other session (another parent chain, outside
    the workspace). Run authority and revision checks stay with the callers. The producer's General
    and Explore agents deny `question`, so a child form arises only for an agent whose rules allow
    it; the lane is correct for it either way. Refusing a child's question interrupts the child
    only, and its parent continues with the failed subagent call. The live signal that prompts
    the Workbench to read follows the same proof (#4271): a `form.created` frame of the primary
    signals at once, a frame of another session only once the session tree proves that session an
    owned child, so a subagent's question appears without waiting for the next unrelated read; an
    unproven or foreign session signals nothing. An owned form the lane cannot
    show (more than 32 fields or options, a hidden or conditional field, or a field type no answer
    can be given for) is dismissed through the session that asked, as a refusal would be: the
    runtime would otherwise wait for an answer nobody can give, and the validation bound stays.
    Valid sibling forms stay listed, and a form of another session is never dismissed. Evidence:
    `coding-runtime.native-question.routed` (action, outcome, relation, counts, a closed refusal;
    `dismiss` with `form-unrepresentable`).
  - *Sustained history reconciliation.* Critical projections become evictable from bounded staging
    only after every governing sink returns an applied or duplicate receipt and the prepared
    reconciliation commits. Undelivered critical events remain protected. Acknowledgement does not
    widen the event or byte limits; recent identity/digest checks and committed sequence checkpoints
    continue to refuse conflicts and gaps. Existing `coding-runtime.history-projection` evidence
    records the complete, loss-free history projection across sustained native tool rounds.
  - *A refused primary question.* The producer ends that turn with `session.execution.interrupted`,
    removes the session from the active list and writes an assistant message with
    `error.type = aborted`. History may also carry an idle outcome of `interrupted`.
    That outcome and the live interruption settle alike in either order. A failed idle in the
    armed turn remains a failure, even when it precedes the hint. Unknown outcomes fail closed. The live hint is observed only for an execution the
    turn was seen running (a late interruption of a replaced turn settles nothing); the turn settles
    `interrupted` once the tree is quiet and no later verdict was recorded, and the production turn
    port reports it as `cancelled`, not `failed`. The orchestrator settles that run `cancelled`
    through `stopping`, the way an operator stop does, with no failure code; a cause of Keiko's own
    (an escalation of refused edits) still settles it `failed` with that cause. The next turn is
    armed at once. Evidence:
    `coding-runtime.native-turn.interrupted` (milliseconds since the live hint, zero for history alone).
- **Version-specific history fields are decoded strictly.** OpenCode 2.1.4's failed idle message
  carries `Session.StructuredError`; the history decoder validates its exact producer shape and
  projects only the body-free terminal failure. Readiness evidence hashes the context guidance of
  the profile actually materialized.
- **The request envelope follows the model window.** The coding run's raw request ceiling is 4 MiB
  (`CODING_SIDECAR_MAX_REQUEST_BYTES`), so the model's declared window, not the wire estimate,
  bounds the context OpenCode plans and compacts against.
- **Projections admit OpenCode's own tool ids.** History, safe-activity and protocol projections
  accept any admissible tool id (native, MCP-namespaced or plugin-registered, shape-bounded); logs
  carry a native id as itself and any extension tool as `extension`.
- **A live native run's newest turn can be undone and restored by the human (B3, S04).** The
  Changes panel offers _Undo last request_ and _Restore changes_, each behind a confirmation, through
  `POST /api/coding-workbench/runtime/runs/:runId/revert` (`action` `undo` or `restore`; `GET` on
  the same route reads the revert state). A native run confined in Keiko's Windows sandbox
  reports `unavailable: "windows"` after a settled turn whose own edits left files changed.
  A new standalone Windows run first checks the private Git initialisation budget under
  `<UI state>/oc`. If it overflows, Keiko may use `%LOCALAPPDATA%\Koc\<installation>`
  under the OS account's verified local profile. The random marker and canonical UI state
  location bind the installation. Verify the local volume, account, directory chain, private
  inheritable ACLs and complete ownership digest before use or orphan removal. Reserve this
  namespace in the data-folder and checkout guards. The checks run Windows' own programs beside
  the server's other work and get half of a launch's time at most; launches and the startup sweep
  take turns. A folder that cannot be proven never stops a run: it then starts in its ordinary
  place. Each folder is made and taken away under `<installation>.new` and carries its final name
  only while it is whole, so the next launch or cleanup finishes what an interruption left. A name
  that belongs to anyone else is passed over untouched. A folder under one of its names that names no owner may hold its runs,
  so cleanup leaves it, keeps the marker and says that data stays. The run prepares, launches and disposes in
  the chosen root. Startup sweeps the original bases and this installation with the same
  retention predicate. Offline repair and state uninstall verify the same binding under the
  lifecycle guard, with no search across the account; both go on when data stays and name its
  folder, and uninstall also names data of a folder the person chose with `KEIKO_UI_DATA_DIR`.
  Retained conversations stay in the configured state folder. Undo and Restore depend on the
  original live run; a state backup cannot resume that authority.
  Earlier versions can reopen the durable data without conversion.
  When Keiko verifies a lasting native edit but the runtime has an empty diff and no index
  target, settlement keeps a turn-specific reason through process shutdown. The Workbench
  explains `state-path-too-long` when the Windows snapshot exceeds the path budget and its
  Git record is absent or still initialising. Other such turns report `turn-not-recorded`.
  A command or a subagent changes files without an edit of the turn. When no record is possible,
  the window then gets `state-path-too-long` only once Git says that the turn changed files.
  A run that had settled before Keiko restarted or crashed has no Undo on any platform:
  the proofs of its edits and its live runtime ended with that process. The server then answers
  `keiko-restarted` beside the run, and the window says so where the folder holds open changes.
  A cancelled run in this process reports `run-stopped` because stopping releases the runtime.
  An interrupted write always takes precedence over either notice. Admission checks records in the
  reserved checkout across Workbench windows before launching a start, retry or scheduled wake.
  The server resolves membership from the stored run binding. A quarantined record belongs to the
  run named by the validated filename. It offers only dismissal after manual inspection. No path,
  action or file count is inferred from damaged content. A Git-only reminder allows the next request.
  Only a proven undo target enables the action.
  The legacy mapped Windows profile reports that reason for the whole system and the window
  shows it after Git reports changed files. For an offered Undo, the coordinator admits it
  like a follow-up (app session,
  observed revision, one-use request id, a running or paused run) and the dispatcher revalidates
  the live authority as an operator admission, which a paused run passes; the click is the approval
  in every mode, and only the runtime's own snapshots write files, inside the task workspace. An
  undo stops the turn in flight (the runtime refuses to rewind a busy session), stages
  `session.revert.stage` at the first user message of the newest turn and leaves the run live. A
  turn Keiko itself starts to continue the human's request (the automatic verification or delivery
  continuation) carries `keikoTurnOriginV1` on its prompt metadata and belongs to that request: the
  newest turn, its `session.diff` (`from` its first user message) and its witnesses reach back
  across it to the human's own turn, so a verification-only continuation cannot hide the human's
  edit from the undo (r4368344091). The
  coordinator reserves the next task generation first, so the interrupted turn's cancelled outcome
  does not settle the run. While the run is live Keiko never calls `session.revert.commit`:
  committing, and the next prompt after a staged revert, delete the rewound messages, while the
  history reconciliation is append-only per session, so a new turn is refused (`turn-blocked`)
  while an undo is staged. The
  runtime restores whole files, so Keiko proves each file unchanged by content before it lets the
  runtime write: the SHA-256 of its bytes, read through a descriptor that follows no link. Size and
  timestamps are no witness, since a same-size copy that puts the old modification time back would
  pass them. The targets of each admitted native `edit`, `write` or `patch` call are fingerprinted
  when the call settles, which is the file as the turn itself wrote it. An undo needs every file the
  turn changed to match its edit's image; a file no edit of the turn wrote (one a shell command
  changed) is proven only by the image recorded when the turn settled, and only when a command, a child
  session or a finished Keiko check of that turn could have written it and nobody else was at work in the
  folder: another turn, a check another turn asked for, or a save through Keiko. So a turn still in flight
  cannot prove such a file and its undo is refused (`workspace-changed`) without stopping it. After
  the interrupt of a turn in flight the files are proven once more. A restore
  (`session.revert.clear`) needs every restored file to match the image the undo left. A change
  a program outside Keiko made while a turn ran cannot be told apart from what a command of that turn
  wrote; the runtime's snapshot counts it as the turn's, and the undo takes it back. The revert state
  therefore names such files (`unattributed`: a whole count and up to 100 paths), and the question
  before the undo lists them and promises no Restore (FU-1224-09.12). They are the files no settled
  edit of the turn wrote, and those that had changed since the turn started before its first edit, or
  since its last edit before the next one, read when that edit was admitted. A file changed before
  the first edit has no known start, so the undo of it settles, and a later restore is refused unless
  the file did not exist when the turn started. What a program saves in the moment before Keiko has read
  an edit's result counts as that edit's.
  Evidence is `coding-runtime.revert.applied`, `.refused` and `.dispatch-failed`: counts
  and closed words, never a path, patch or message. A revert-state read that
  a stop overtook (the run disposed under it, #4119, or its session interrupted before the disposal,
  #3907: `abortTask` advances the run's `interruptSeq` around the interrupt) ends like a read of a gone
  run, with no `.refused` line; a failure on a live, uninterrupted run still logs it. A stop closes
  the read before it revokes anything (`OpenCodeLifecycleAdapter.beginStop`, #3907), so a read
  between the revocation and the reaping never reaches the dying runtime. A read already under way
  when a person's Stop begins asks the coordinator, if it fails, whether the run is stopping, ended
  or replaced, and then leaves no `.refused` line either. A run that waits for an approval is live.
- **A healthy settled native run keeps its undo for a bounded window (#3904 AC3).** A run used to settle when its turn ended and to remove its private state,
  snapshots included, so a settled turn could not be undone, unlike standalone OpenCode. Now a
  native run that succeeded or failed with an undoable newest turn (`session.diff` names a file, or an undo
  is staged) is held instead of stopped: `CodingRuntimeManager.hold` runs the same revocation
  barrier as a stop (runtime capabilities, approvals, research grants, in-flight actions) and
  records the run's truthful result (succeeded or failed), but keeps the process tree until a later `stop` reaps it.
  The run settles normally (history captured, evidence settled, slot published as settled); the
  production slot stays claimed, so no run can start over a held runtime. `CodingRuntimeUndoWindow`
  closes the window when the next run starts or is retried, when the human selects another task
  workspace (that selection waits for the close on the same serial lane), after 30 minutes, or at server
  shutdown. A failed model continuation can still have usable original snapshots: it keeps the
  same bounded window without gaining productive authority or becoming successful. Cancelled runs,
  unhealthy runtimes and turns without a usable snapshot still stop as before. This does not add
  durable failed-run retention or interrupted-run restoration (the separate AC1 obligation). While the window is open
  a person can commit, push and open a pull request in that checkout, in the Git window and in Chat:
  these write no file of it. Whatever changes its files (a branch switch, a pull) waits for the
  window to end, and an undo or restore claims the checkout, so it never overlaps such a Git step
  (`CodingCheckoutUse`). An undo or restore after a commit moves the files, never the commit, and leaves
  the index as it is. While the
  window is open
  the coordinator admits undo and restore of the held run, and the counts behind them, under the
  settled snapshot's revision and a one-use request id; the revision advances, the settlement time
  does not. The dispatcher admits them under the current workspace binding
  (`heldWorkspaceMatches`: identity, branch, and for a managed worktree the head Keiko recorded, while
  in a Local checkout every head is the person's own and the proof per file decides) in place of the
  ended run authority and refuses every other
  operation on a held run. When the window closes, an undo left staged is committed with
  `session.revert.commit` (the run is settled and its history captured by then, so no live
  projection depends on the rewound messages), then the runtime is stopped and its session retained
  like any settled run. Evidence is `coding-runtime.undo-window` (`opened`, `closed` with
  `next-run`, `workspace-selected`, `repository-removed` (only for a run of the removed repository,
  and only after the removal committed inside the serial lane, so a removal whose write fails leaves
  the window open), `expired`, `shutdown` or `not-succeeded`,
  the staged-undo outcome and whether the stop
  succeeded) beside the existing `coding-runtime.revert.*` lines (`commit` for the final commit).
  The original executable proves the undo, restore and closing commit of a settled turn and that
  the committed session passes the retention audit (`opencodeNativeRevert.real.test.ts`).
- **Evidence.** `coding-runtime.native-policy.decided` records, per evaluated action, the mode, the
  closed action name, the effect (`allow`, `deny`, `ask`), the closed outcome (allowed, a hard
  denial reason, the human's approved/denied/expired/cancelled/unavailable, or
  `authority-refused`), the session relation, the risk, the resource count and a digest of the
  resources, never a path, command or URL. An admitted check also carries `invocationCharge`
  (`charged`, `already-charged`, `per-check`) and a refusal `authorityReason` (a closed word: the
  budget, expiry, revocation, a resolution failure, a class outside the envelope, a binding drift,
  no owner, or `other`).
- **A native run's effort roll-up counts the calls the runtime executed.** Native tools run outside
  `execute()`, so the facade never answered them. The runtime's validated terminal tool reports
  (history signals `succeeded` and `failed`, ingested after the reconciler committed them) reach
  the same run-effort owner once per call identity (message and call id; at most 4,096 remembered,
  oldest first): a completed `read` is a workspace read, a completed `edit`/`write`/`patch` an edit,
  and a failure is a refused edit or a failed call, a policy refusal a `denied` one. Approval is
  never counted, and a replayed history read or a reconnect counts a call once. Only the primary
  session's history is read, so a subagent's own calls are not counted (the `subagent` call is).
  The orchestrator's edit outcome (verification requirement and refusal escalation) is not fed: it
  belongs to Keiko's governed verifier, which a native run calls only to record the commit proof of
  a delivery.


- **A settled task's runtime session is retained, and the next run may resume or fork it (S02, S03,
  #3904).** Before this, every run started an empty runtime session and a follow-up replayed up to
  24,000 characters of Coding History as hidden context. The pinned 2.0.10 and 2.1.4 producers admit
  `session.fork` (`POST /api/session/{sessionID}/fork`, body `{ before? }` naming a message) and
  `session.remove` (`DELETE /api/session/{sessionID}`); both are in the digest-pinned protocol
  surface (30 operations). Original session state is retained for the native, direct and code-mode
  profiles alike: a mapped tool profile is not a reason to discard the original session. Every run
  still generates its own tool configuration and capability bindings; old message ids are excluded
  from new tool-receipt projection. Both profile families bind the current model through the owned
  provider alias and reset the resumed agent to `build`. Linux keeps its mapped tools and its
  existing namespace boundary; graceful Linux shutdown uses the owned stdin lifetime, and uncertain
  reaping denies retention. The authenticated service control route uses ADR-0043 D12's bounded
  private-IPC forwarding. This does not qualify or enable native Linux tools.
  The design keeps authority out of the persisted state:
  - **Retention.** When an original runtime run ends `succeeded`, `failed` or `cancelled` through a settled stop
    (the manager passes the lifecycle settlement only for `stop()`, and the composition audits after
    the runtime process was reaped; an unsettled kill or timeout retains nothing) the run's `opencode.db`
    is copied with SQLite `VACUUM INTO` (a consistent, compacted copy) to
    `<stateDir>/coding-runtime/retained-sessions/<sha256(task)>/`, outside every workspace and run
    root. Every write to a staged copy (the dropped process-lifetime rows such as the MCP tool cache,
    and a schedule edit) runs with `PRAGMA secure_delete = ON`, so no deleted cell or freed page
    keeps connector-provided content when the copy is hashed and published; a SQLite that does not
    turn it on fails the stage. The MCP tool-cache scrub only deletes keys whose `mcp/tools/` prefix
    is followed by a complete lowercase SHA-256 digest. Other keys under that prefix go through the
    unknown-row audit. One entry per task; a new entry replaces the previous one and a run that retains nothing
    removes it. The manifest binds the database's sha256 and size, the task, a digest of the workspace
    identity, the session id, the runtime version and the input window the history was built under.
    The copy must hold exactly one top-level session, the run's own, and no row in any grant,
    credential or pending table, no suspended or archived session, no staged revert and an empty
    permission ruleset; an unknown schema is refused rather than guessed. Every other session is a
    subagent session the run's turns spawned: its parent chain reaches the run's session within the
    live session tree's depth bound (`NATIVE_SESSION_ANCESTRY_MAX_DEPTH`) and it passes the same
    checks, so a task that delegated to a subagent keeps its native session (#4546). A subagent
    whose own session carries a permission ruleset leaves the task unretained (`grant-present`),
    the same refusal its parent would get; the built-in `general` and `explore` subagents carry
    none (`opencodeNativeSessionResume.real.test.ts`). A resumed run accepts the same tree from the
    runtime's session list: one root, the retained session, unique ids, and descendants of it only.
    A fork removes its source together with the subagent sessions under it, so a forked run starts
    with one session. A run stopped while a subagent still works is not retained: the runtime leaves the child's
    job `running` with a recovery record and both sessions suspended, and a resumed runtime could
    restart that job without the person (`job-rows`, lab T24 on 2.4.1). Its next run starts fresh
    from Coding History instead. Because the whole database crosses this
    boundary, its schema is bound to the producer's persistence contract
    (`opencodePersistenceContract.ts`, #3908 AC4): exactly the tables and columns each admitted
    runtime's own migrations create for the session's runtime version, derived from genuine
    databases of the admitted producers and proven against real settled runs
    (`opencodeNativeSessionResume.real.test.ts`, with `KEIKO_OPENCODE_REAL_VERSION` selecting the
    admitted producer). The pin, schema and history layouts of 2.0.10 were retired once the 2.1.4
    runtime packages had replaced its published packages (#4271); a different runtime version
    still cannot resume a session. An
    added table or column (even an empty one), a view, a trigger, a missing one, or a version with no
    contract is refused as `schema-unknown` with the audit check `schema-drift`, so a producer
    upgrade cannot carry unexamined persisted state forward. A new runtime version needs its own
    producer-derived contract before its state is retained. Bounds: 128 MiB an entry, 512 MiB and 32
    entries in all, 14 days, 3,000 messages; the store prunes on startup and on every retain, and an
    entry whose task Coding History no longer holds is removed. `KEIKO_CODING_SESSION_RETENTION=off`
    retains, resumes and forks nothing; any other unknown value fails closed to off.
    Every retain, checkout, prune and remove validates the configured retention root as an actual
    directory, rejecting a symbolic link or Windows junction before traversing its entries. A root
    replaced between operations is not trusted because a prior retention succeeded. Invalid roots
    propagate through the existing `coding-runtime.session-continuity` failed/copy-failed event;
    startup pruning leaves their targets untouched. Each retained entry must also be an actual
    directory before its manifest is read. Stored manifests and databases must be regular files
    with a single hard link; final symbolic links and multiply linked files are refused before
    reading or copying them. A redirected entry or linked stored file is an integrity refusal,
    and removal unlinks the store entry without changing external file contents. Startup pruning
    reports removed invalid entries through the existing count-only continuity event. The
    runtime-owned source database keeps its existing read-only input semantics. These pathname
    checks do not attest Windows ACL privacy, ancestor containment or atomic protection against
    replacement during an operation.
  - **Resume.** The orchestrator declares the intent before it launches; the composition's prepare
    step checks the entry out into the new run's own state root (exclusive copy, then the digest and
    the audit again, workspace, runtime version and window checked against the new run), so the
    retained entry is never written by a run. After the handshake the composition binds the run to
    the one top-level session the database holds, resets its agent to Build (the launch profile's default,
    which a fresh run also starts under; a read-only Plan run must not silently turn the next task
    into one), and the orchestrator skips the history replay for a resumed run. The gateway readiness challenge of a
    continued run runs in a scratch session that is removed afterwards, so the probe's prompt is not
    in the resumed history. The history projection and capture filter the messages the database held
    at the start by id (the baseline), so a persisted message is neither re-emitted into the timeline
    nor recorded in Coding History twice. The run's authority, model route, workspace binding and
    approvals are minted fresh by the orchestrator exactly as for a new run. Keiko answers a runtime
    permission request with `once` or `reject` and never `always`, and both clients refuse any other
    reply before it is sent (`opencodePermissionReplies.test.ts`), so no grant can have entered the
    database that the audit would not also have refused.
  - **Fork.** A start request may carry `fork: { taskId, beforeMessageId? }` and no conversation id.
    The orchestrator refuses it with `invalid-intent` before any run exists when the source is not a
    task of the active workspace or the named message is not one the person wrote (a turn Keiko or a
    schedule dispatched is no fork point). Coding History
    creates a new task whose first run is the synthetic `inherit-<runId>`, copying the inherited
    messages with their original timestamps and recording the provenance (`coding-runtime.history`
    `forked`). The composition checks the source's entry out for the new run, forks it with
    `session.fork` before the user turn the boundary names (located by the turn's ordinal among the
    source's user turns, with the runtime's own count required to agree, never by a client-supplied
    runtime id), makes the fork the run's session and removes the copied source session with
    `session.remove`. The fork runs in the same workspace under fresh authority, and the source's
    retained entry and Coding History are left untouched. A fork refused because the requesting
    run has another workspace or runtime version likewise leaves its source entry intact; it does
    not copy that entry to the refused destination. Integrity and expiry refusals keep the existing
    cleanup rules.
  - **Fallback.** A refusal before seeding can select a fresh runtime with Coding History
    context. After seeding, the service must bind the expected session in the admitted workspace.
    A failed read or an unexpected session stops this start and preserves the retained entry.
    During a resume or fork, the handshake may repeat one session list or message GET
    within its original deadlines. A dropped connection, a short body, a transient server
    error or a transport timeout while the request is still live can trigger this repeat.
    The client discards the incomplete page and repeats that cursor only. It never replays
    a write, a tool call or a model response. The Workbench identifies unavailable, timed out, incomplete,
    invalid and oversized reads separately. The Activity Log uses the following closed reasons,
    including `session-read-failed` for a failed read and `disabled`,
    `not-native-profile`, `not-succeeded`, `no-session`, `no-task`, `no-retained-state`, `expired`,
    `integrity-failed`, `version-changed`, `workspace-changed`, `window-shrunk`, `schema-unknown`,
    `grant-present`, `credential-present`, `pending-input`, `revert-staged`, `session-mismatch`,
    `database-missing`, `database-oversized`, `copy-failed`, `agent-reset-failed`,
    `history-oversized`, `scratch-session-failed`, `fork-boundary-unresolved` and `fork-failed`.
    A refusal that proves the entry unusable removes it, except `window-shrunk`, which a larger
    window can still take.
  - **Continuity reads.** A lost socket before the session list or history response starts can
    repeat one GET per handshake under the original request and launch deadlines. Fork, creation,
    deletion, cancellation, HTTP errors and response decoding never qualify for replay. Only a
    measured size violation counts as oversized history. A failed read preserves the transport
    evidence and leaves the retained source in place.
  - **Evidence.** `coding-runtime.session-continuity` records, per retain, resume, fork and prune, the
    action, the outcome (`retained`, `resumed`, `forked`, `pruned`, `fresh`, `skipped`, `refused`, `retrying`,
    `failed`), the closed reason, byte and message counts and digests of the task and its fork source;
    never a path, a message or a session id. A refused or failed line keeps its diagnostic frames
    and cause chain under the run's correlation id.
  - **The Workbench.** Fork task (on the loaded task) and Fork from here (on each message the person
    wrote in the previous conversation) are the person's own requests: a notice announces the pending fork and
    can cancel it, it ends with the run or task it was made against, it is not offered while a run is
    active, and the next start carries the fork instead of the conversation id.
  - **Terminal retention.** After its process is reaped, a failed or cancelled native run may retain
    its current session only through the same strict database and binding audit as a successful run.
    Grants, credentials, pending input, staged reverts, unknown state or schema drift still refuse
    retention, remove the stale entry and use history replay. No persisted authority is restored.
    Unsettled runs retain nothing. A stop therefore ends the turn in flight before it ends the
    process: once the run's authority is revoked, `OpenCodeLifecycleAdapter.quiesce` interrupts the
    session tree and waits at most 3 s for it to settle. Killed mid-turn, the runtime leaves the turn
    suspended and the audit refuses it as `pending-input`, which is what happened to all 22
    stopped runs in the Activity Log of 2026-12-12. An incomplete revocation, a timeout or an error never delays the reap
    further. A message still queued in the inbox keeps refusing retention. Stop first ends the run's
    relay bindings (MCP and repository), so no relayed exchange goes on or begins during that wait,
    and a failed preparation ends them too. Every send that can start a turn (a prompt, a slash
    command, an in-turn delivery) is recorded in one place (`opencodeTurnSends.ts`); Stop waits for
    those still in flight for at most 1 s before the interrupt, which then keeps its own 3 s, and a
    prompt whose answer was lost is never resent once Stop began. The tree's background jobs belong to the run when their session descends from its
    primary, proven by ancestry; the child cache only spares that read.
  - **Not done.** The mapped (non-native) profile retains nothing; `session.update` (rename) stays
    refused; a fork inside the run the timeline shows is offered only as a whole-task fork.

- **OpenCode 2.2.5 (2026-11-05, #4271).** Paragraphs above that name an earlier pinned version record
  when they were decided; the real-binary suites re-proved their behaviour on this pin.
  - **New built-in plugins are withheld.** `OPENCODE_WITHHELD_BUILT_IN_PLUGINS` removes the browser,
    goal, Claude Agent provider, artifact and image generation plugins through the producer's own
    `plugins` setting, on both profiles, and the Ollama, LM Studio and vLLM providers, which would
    ask their default loopback ports every 30 s. The schedule plugin is removed on the direct
    profile only (see Scheduled continuations below). Their `experimental` switches stay off, and
    `location_idle_timeout` is `false` so an hour of quiet does not unload a directory under a run. A
    filter behind the producer cannot do this: the browser plugin appends an agent rule after Keiko's
    and so keeps a denied native tool advertised. `/goal` starts model turns on its own and stays out
    by owner decision (2026-11-06).
  - **Changed producer contracts.** The producer repairs a model's `bash` call into `shell`, which
    the policy decides as `shell`. `GET /api/agent` waits for
    plugins and answers 503 after five seconds: Keiko reads it again within the existing location
    bound, and `coding-runtime.location.activation-wait` records the outcome and the number of those
    answers, never a name.
  - **Persistence.** The retained-session contract binds this version's schema. `job` and `blob` rows
    refuse retention as unknown state. A `schedule` row is retained only as described below.
  - **Scheduled continuations (owner decision 2026-11-06, "Keiko weckt die Aufgabe").** The native
    profile admits the producer's schedule plugin and `experimental.schedules`; the direct profile
    keeps both off.
    - *Creation.* Creating, changing or removing a schedule is the policy action `native-schedule`
      (risk high): asked in Ask for approval and Supervised workspace, allowed in Full access. A
      schedule with an `if` or `until` check is refused, because a shell check runs with the runtime
      server's whole environment outside the shell scrub, and a Code Mode check boots a runtime per
      poll (both measured on the pinned runtime).
    - *No fire inside a human's run.* The producer elects one scheduler per database through the
      `kv` row `schedule:leader` and never takes over a lease of another owner that has not lapsed.
      Keiko writes an unexpiring lease of its own into every native run's database when the run's
      session is bound and into every checked-out copy before the runtime opens it, so the runtime
      never leads in a run a person started. A database whose lease Keiko cannot write fails the
      run's readiness or falls back to a fresh session. A fork removes its source's schedules.
    - *Retention.* A retained copy carries only rows of its own session, of a status the producer
      writes (`active`, `paused`, `done`), without check or check state, with an id of the
      producer's alphabet, an action of at most 16384 and a name of at most 256 characters, and at
      most 64 rows; anything else refuses the retain as `schema-unknown` (`schedule-rows`). The
      lease row is dropped from the copy; every other `kv` row still refuses it. The manifest's
      `scheduleModes` ledger records, per schedule id, the narrowest mode any run that held it was
      in: a retain keeps the narrower of the recorded and the settled run's mode, a new id takes the
      settled run's mode, and an edit through the store never widens it.
    - *The wake.* While Keiko runs, `CodingScheduledWakes` looks at the retained schedules every 15
      seconds across all retained tasks. A due schedule waits for its task's existing run to stop
      holding the session, for run admission, for a verified workspace and operator binding, and
      for at least a minute after the task's previous wake. The task's latest run identifies that
      workspace. When these conditions hold, the server
      starts a scheduled continuation run: the ordinary start of the task's retained session, in the
      narrower of the schedule's consent and the requested mode of the task's latest run, clamped by
      the deployment ceiling like every start. This is the one start the server originates; it uses
      exactly the authority a person already accepted for the task and widens nothing. The wake run
      posts no prompt: it re-checks the live database for rows Keiko never admits, releases its
      lease after the turn is armed, and holds it again as soon as a schedule's run count grows, so
      the runtime fires what was due and nothing after it. A schedule that has not fired within two
      minutes cancels the turn; the next attempt backs off (one minute, doubling, at most an hour)
      and three misses in a row pause the schedule. A wake never falls back to a fresh session: it
      posts no prompt and needs its retained session's schedules. When that session cannot be
      continued (its memory text no longer holds for a wake, which carries no Memory, or the entry
      is refused), the run fails before the runtime launches, the task's entry and schedules stay
      untouched, and the schedule is paused at once for the person (`session-blocked`). A copy that
      failed on a passing filesystem or database fault (a locked database, a full disk) is the one
      exception (`blockedWakeMayRetry`): the wake still starts nothing and keeps the entry, but it
      counts as a missed start (`start-failed`), so the backoff and the three-miss pause apply.
      A wake that stops before attempting the lease handoff leaves the retained predecessor intact
      even when its private copy reached readiness. Stop closes dispatch admission before its first
      asynchronous shutdown step. A refused first dispatch counts as a missed start. Only an
      accepted first dispatch reports `started` and makes the scheduler track the
      exact run's settlement and retention. Once SQLite has prepared the release, the wake syncs an
      ineligible marker into the exact predecessor's existing manifest and moves that entry aside
      before writing the lease. The marker keeps the entry ineligible if the directory move is
      rolled back after an interruption. A zero-row write restores the predecessor only after
      verifying that Keiko still held the lease. A confirmed release or an unconfirmed handoff keeps
      the predecessor fenced against resumption and automatic wakes. A continuation checkout
      distinguishes the marker in the canonical entry or in the task's separate fenced copy
      from missing retained state. The scheduled wake remains blocked. An explicit continuation
      can start fresh from Coding History, and its Workbench notice explains that the earlier
      scheduled continuation may have started and will not replay automatically. The store keeps
      the fenced copy through settlement and successor publication, including when retention fails.
      A successor
      must carry the confirmed handoff proof for that exact predecessor and native session. The
      store prunes that predecessor after the audited successor publishes with the prior schedule
      consent, its database verifies, and the store confirms durable publication. A fresh session for
      the same task may publish independently. When durable publication cannot be confirmed, the
      store's existing age, quota and orphan pruning still applies to the fenced copy.
    - *The Workbench.* A task's schedules are listed by `GET /api/coding-workbench/runtime/schedules`
      and paused, resumed or deleted by `POST .../schedules/:scheduleId/:action`, both on the app
      session; the prompt never leaves the server, and no change is made while the task's run or
      wake holds its entry. While a run holds the task's session (running, or held for undo after it
      settled) its retained entry is the copy from before that run, so the listing reads the run's
      live database instead, admitting only the rows a retain would carry; a one-shot that fired in
      a wake run therefore shows as done at once, not as due until the undo window closes. A change
      refused while the task's settled run is held for undo answers `CODING_SCHEDULE_UNDO_WINDOW`
      (reason `undo-window`), apart from `CODING_SCHEDULE_RUN_ACTIVE`, and the Workbench keeps saying
      that the change waits until the undo is no longer offered. Each action button names its
      schedule. Coding History marks the wake run's message as a scheduled continuation.
    - *History after a wake (WB-30).* OpenCode 2.6.7 appends the scheduled prompt to the retained
      session as a `synthetic` message with `metadata.source = automation` and an automation id.
      The reply names no parent in V2. The projection and the bounded history reader use that
      prompt's own message id as the start of the turn, including after a restart or reconnect.
      The previous run's messages stay outside the run. The live feed receives a body-free anchor
      for the scheduled intent already in Coding History. Shell and subagent reports belong to
      the existing prompt. A missing parent fails reconciliation with its recorded cause. Only
      the runtime's settlement decides success or failure.
    - *Evidence.* `coding-runtime.schedule.wake`, `coding-runtime.schedule.control` and
      `coding-runtime.schedule.lease` record closed outcomes, counts, durations and digests of the
      task and the schedule; never an id, a name, a cadence or a prompt.
    - *Limits.* A schedule fires while Keiko is running. A schedule due during its task's run fires
      after it, as its own wake run. A passed repeating slot fires once, late. A wake carries no Jira
      Pod or MCP selection of the run that created the schedule, and it keeps the delivery authority
      of the task it continues.

- **OpenCode 2.4.1 (2026-11-24, #4546).** The pin moves from 2.2.5 to 2.4.1, the newest 2.4.x;
  the real-binary suites re-proved every paragraph above on it. What changed:
  - *Automations replace schedules.* 2.3.1 replaced the producer's `schedule` table, `sch_` ids and
    the `schedule:leader` lease with `automation`, `aut_` ids and `automation:leader`. Keiko's
    scheduled continuations keep their design on the new rows: Keiko's unexpiring lease is written to
    `automation:leader`; the Code Mode tools `automation.create/list/pause/resume/delete` are the
    policy action `native-schedule` (`opencode_schedule`); only a time-based prompt automation to the
    task's own session is admitted. A shell action, a Code Mode program action, an MCP event trigger
    and a prompt with its own recipient are refused at creation (the generated hook names them
    `refused:action`, `refused:trigger`, `refused:target`), because each would run without a person
    or reach another session. Outside the native profile the producer's own `automations` switch is
    `false`: measured on 2.4.1, its API then answers 403 and creates nothing, while without the
    switch an automation fired about a second after creation. The automation plugin is therefore
    withheld on the direct profile and admitted on the native profile only.
  - *Retained 2.2.5 schedules.* A session retained under 2.2.5 is refused at checkout as
    `version-changed` (unchanged); the Workbench lists its schedules as removed by the runtime
    update, without their prompt, and offers no control for them. The retention ledger still parses
    a 2.2.5 `sch_` entry so an old manifest does not become unreadable.
  - *New built-in plugins are withheld* until an owner exists for them: fork notice, home memory,
    machine, session interrupt, session search, video generation and MCP events. New
    `experimental` switches stay off (`compaction.background` is `false`, so compaction stays a
    turn of the run), and a run's MCP server never joins the runtime's shared connection
    pool (`pool: false`).
  - *Code Mode namespace.* 2.4.x renames `opencode.session_move` to `opencode.session.move` and adds
    `opencode.session.rename`; the hook ids are unchanged. The nested-effect measurement of the
    previous bullets was repeated on 2.4.1 in Ask for approval and Full access and is now a permanent
    real-binary test: the same effects reach the same decisions, `automation.create` reaches
    `opencode_schedule`, and `automation.list` decides nothing. The 2.4.1 pin carries
    `decidesNestedEffects`.
  - *Shell result text.* The shell output now ends with `Exit code: <n>` (2.2.5:
    `Exited with code <n>`); Keiko reads the status from the part's metadata, never from this text.

- **OpenCode 2.4.2 (2026-11-26, #4546).** The pin moves from 2.4.1 to 2.4.2 with no migration and
  no change to a model-visible tool schema. The new surfaces stay closed: the push-device and
  push-session operations (an external push service) and the skill-file read have refused
  dispositions, `experimental.compaction_jobs` and `experimental.mcp_skills` are stated `false` in
  every profile, and the plugins `opencode.mcp.skill` and `opencode.tool.cd` are withheld. The new
  `cd` tool, which moves a session's working directory and can name another computer, is never
  registered: its `machines` switch is off and its plugin withheld, each proved sufficient alone by
  a real-binary test. As with 2.4.1, `protocolSurfaceSha256` is the projection of the document the
  binary serves, not of upstream's committed `openapi.json`.

- **Built-in skills (2027-01-02).** The plugin `opencode.skill` is withheld in every profile. It
  ships the producer's own skills, one of which publishes an issue with diagnostics through the
  GitHub CLI. Keiko's mention list also drops any skill under the `skill:` scheme, so a built-in
  skill of a later release is not offered there before its plugin has a disposition.

What this amendment does not change: the three modes and the Authority Envelope (ADR-0124,
ADR-0129, ADR-0138), the hard denials (ADR-0129 D3), Git delivery as a Keiko product operation
with signed commits and bounded refs (ADR-0135, ADR-0087), evidence redaction (D7) and the one
attested loopback origin for gateway and facade (D4).

**Launch secrets leave the exec environment (#4271).** macOS answers `sysctl(KERN_PROCARGS2)` for
any process of the same user, reading its argument and environment strings from its stack, and no
Seatbelt rule gates the call: a default-deny profile, `process-info*` and `sysctl-read` name filters
were each proved not to stop it on the pinned runtime. The runtime can only receive its API password
and the server-owned binding through that environment, and the password opens routes of its API that
`permission.evaluate` never sees. A generated plugin, required for readiness, therefore overwrites
those values and the run's two capabilities in place before any shell exists, then reads the same
kernel answer back and fails the run's readiness if one survived. The runtime keeps its own copy, so
nothing else changes. A port denial was tried first and rejected: Seatbelt resolves a `localhost:*`
allow against a `*:<port>` denial nondeterministically (about half of the ports, measured over 72
connections per form), `require-not` does not apply to network filters, and macOS refuses a second
`sandbox_apply` with another profile. The MCP bindings, which carry relay capabilities, stay out of
the configuration file the shell can read. This boundary does not extend to other processes of the
same user: a shell child can read the exec environment of any non-platform process, so an operator
must not export credentials into the environment that starts Keiko.

The runtime's own children never held these values either: a formatter (the repository's code at
Full access) or a local MCP server is started by spreading `process.env`, so the same plugin makes
every shell-denied binding non-enumerable on a plain object that replaces `process.env`. Named reads
keep working, and a spread omits them; the plugin fails readiness if one survives.

**Host services that answer with the person's data are closed (#4271).** The native profile denies
the lookup of the clipboard and keychain daemons by name, in every mode, because the daemon reads
the files the path rules deny and answers a tool its entry trusts. A shell therefore cannot use a
credential stored in the keychain, and governed delivery runs outside the sandbox with the
person's own credentials. Other lookups stay open, since toolchains need them (TLS verification goes
through `trustd`). A toolchain's `var` directory, where its services keep their state, is denied
too. Full access keeps the internet but not foreign unix sockets: `ssh-agent` would use the keys the
path rules deny, and a container daemon would start a container mounting anything. The resolver and
the sockets a run creates in its own roots stay reachable, and loopback TCP is unaffected.

**The run cannot decide what Keiko's own Git executes (#4271).** Keiko runs Git outside the sandbox
on the run's workspace, so repository configuration a shell child writes would run or read with
Keiko's authority: filter drivers, `core.worktree`, `commondir`, `gitdir`, alternates. The native
profile therefore denies writes to that metadata (`opencodeNativeGitMetadata.ts`). It denies writes
to `.git/hooks` as well (#4491 G0 audit, 2026-11-23): Keiko's Git never runs hooks in a run's
repository, but the person's own next `git commit` would run one a shell child wrote, with the
person's rights and outside the sandbox, and an untracked hook shows in no diff. Refs, objects and
the index stay writable, because the ordinary `git add` must keep working; Keiko's delivery tools
change configuration from outside the sandbox. A hook folder that the repository's configuration
places inside the project (`core.hooksPath`, as husky sets it) stays writable like every project
file; the boundary document names that limit. In a folder without a repository the whole `.git` name at the workspace root is denied, so
a run cannot make its folder a repository: `git init` there exits with an error, and a person can do
it before the run. A repository in a subfolder stays the run's own. Two read-lane rules cover what a
person later opens, where the kernel rule does not reach: the local reads override every
repository-local filter driver with nothing, reading the driver names through the same `-C`, and a
folder whose configuration names a work tree that does not contain it counts as no repository
(`keiko-git`). The mutation lane keeps filter drivers because `git-crypt` must run on commit; it
relies on the kernel rule for the run's repository, and a person who commits in a subfolder
repository a run created accepts its configuration as they would in a terminal.

**The native shell and path policy reads options and physical locations (#4271).** A shell command
is vetted by its program, its subcommand and its options (`opencodeNativeShellPolicy.ts`), never by
its first operand alone. An option that executes another command or writes a file is never vetted:
`find -exec/-ok/-delete/-fprint*`, `rg --pre`, `sort -o/--output/--compress-program`, a second
`uniq` operand, `tree -o`, `git -c` outside a small display-only key list, `git --config-env`,
`--exec-path`, `git diff --output`, `--ext-diff`, `--textconv` and `git grep -O`. `npm exec`/`x`,
`pnpm exec`/`dlx`, `yarn exec`/`dlx` and `bun x` are not vetted, like `npx` with a package or a
command option. A value option never reads as the subcommand (`mvn -pl api -am verify`,
`mvn -f svc/pom.xml test`, `npm -w pkg run test`, `npm --prefix web test`, `pnpm --filter web test`,
`pnpm -C web test`, `yarn workspace web test`, Gradle task paths such as `:app:test`), and a
path-valued option (`-f`, `-s`, `--prefix`, `-C`, `--dir`, `--cwd`, `-p`, `-b`, `--manifest-path`) must
name a place inside the workspace, lexically and after resolving links; `cd` is vetted only into one.
Paths are read against the workspace root, never a directory a `cd` may have moved to, so a `..` that
leaves the root asks. The repository's own wrapper scripts (`./mvnw`, `svc/gradlew`, also through
`bash`/`sh`) are vetted like `mvn`/`gradle`; a wrapper outside the workspace is not. A quote, escape,
parameter or command expansion, redirection other than to `/dev/null` or a descriptor duplication,
subshell, newline or single `&` that the reader does not interpret leaves the command unvetted
(it asks; Full access allows it). Environment assignments are vetted only from a short display and
locale list (`CI`, `NODE_ENV`, `TZ`, `LANG`, ...), never `PATH`, `NODE_OPTIONS`, `LD_PRELOAD` or a
`*_OPTS` variable. Plugin goals of the Maven exec family and `-Dexec.*` properties ask.

Delivery stays reserved when a runner carries it: `find -exec git push`, `xargs git push`,
`timeout 5 git push`, `npx`/`npm exec`/`pnpm dlx git push` classify the inner command like a plain
segment and are refused as `delivery-reserved` in every mode. The reservation reads both the
whitespace tokens and the words a shell reads, so `git 'push'` and `g''it push` are `git push`.

The reservation is also fail-closed where the shell, not the classifier, builds the word that runs.
A small expansion-aware reader lists every command a text may run (substitutions, sub-shells,
here-documents, `case` clauses and arithmetic included) and marks the words the shell builds. When the
executable is not statically known (`$g push`, a glob), when Git or gh carries a subcommand the shell
builds (`git $(echo push)`, `git ${X:-push}`, `git {push,x}`), or when a launcher, shell, `eval`,
`trap`, `cmd /c`, `powershell -Command`, a shell fed by a here-string, here-document, pipe or process
substitution, or a runner that substitutes a placeholder (`xargs -I`, `parallel`) carries text that is
not statically readable, the command is refused as `delivery-reserved` in every mode like the literal
operation. A command that carries Git, gh or hub by name among its words after a launcher the policy
does not know is judged from that word on, so a wrapper never hides the subcommand it launches.
Programs match without case and without `.exe`, `hub` counts as Git, and the subcommands that perform
a reserved operation under another name (`bisect`, `subtree`, `svn`, `lfs`, `fetch-pack`, `http-fetch`)
are reserved with the rest. Git configuration and environment that make Git run a program, resolve
another subcommand or read another configuration file (`-c alias.*`, `core.fsmonitor`,
`core.sshCommand`, `diff.external`, `credential.helper`, `include.path`, `url.*.insteadOf`, the
`GIT_CONFIG_*` forms, `GIT_SSH_COMMAND`, `GIT_PAGER`, `GIT_EXEC_PATH`, ...) are refused beside a Git
invocation in the same text. A pager or editor variable set to `cat`, `true`, `:` or nothing stays
ordinary work (`GIT_PAGER=cat git log`); any other value, and any value the shell builds, is refused.

Static text handed to `sh -c`, `eval` or a here-document is read as commands and judged on its own.
The script of `sh -c` is the first operand after its options (`bash -c -- '…'`). A command whose
executable is statically something else keeps its ordinary classification whatever its arguments
expand to: a variable after a statically named program (`timeout "$T" npm test`, `xargs grep "$X"`),
a dynamic path to `source`, a static option prefix with a dynamic value (`git --git-dir="$GD" log`),
a script text that only uses a variable (`sh -c "npm run $SCRIPT"`), `$(command -v X)` for a program
X other than Git, an arithmetic expansion, an array assignment, and an alias or function whose name
shadows no program and whose body is not itself reserved are ordinary work. A variable where the
program would be (`sudo $CMD`, `timeout 5 $X`), `eval "$(…)"`, and a shell fed by a pipe or
redirect stay refused.

A text classifier cannot be complete. It reads what the text says and cannot know what a file, a
tool or a renamed program does once it runs. The classes that stay outside it, and with the sandbox
and the delivery path, are scripts and configuration files that the model writes and then uses, build
tools and interpreters that call Git on their own, a copy, link or rename of Git under another
name, environment set in one shell call and used by Git in a later one, programs outside the
known launchers that take a command as an option value or as a quoted script, and a direct call to
a forge's HTTP interface that delivers without Git or `gh` (`curl -X POST` to a merge endpoint).
Closing one more spelling never makes the class closed; the refusal protects the delivery path, it
is not a security boundary.

A read or edit path is checked where it physically resolves as well as lexically. The deepest
existing ancestor is resolved with `realpath`, the containment and sensitive-path rules run again on
the result, and a symbolic link whose target leaves the workspace or is a protected file (a committed
`docs/notes.md -> ../../.ssh/id_rsa`, a link to `.env`, `.github/workflows` or `.git/hooks`, a
dangling link whose write would create the target elsewhere, an `AGENTS.md` link the read tool would
load) is refused as `workspace-escape`, `sensitive-path` or `linked-file`. The same check covers an
accepted external reference. A filesystem error the policy cannot answer for (a link loop, a name that
is too long, no permission) is the closed refusal `path-unresolvable` on
`coding-runtime.native-policy.decided` instead of a rejected hook request. An ask that names no
command, path, program or address (a Code Mode `execute` sent without its `code`) is refused at once
as `nothing-to-review`, with a message naming the missing input: the Workbench cannot approve such an
ask, so it used to wait for a human Deny (lab T37, #4271). After a human approves an
ask, the policy runs again and a hard denial found then wins; the remaining window between that last
check and the runtime's own use of the file is closed by the kernel sandbox, not by this policy. The
model-facing message of an authority refusal names the cause (`patch-too-large` asks the model to
split the edit; budget, expiry, revocation, an unauthorized class and a drifted binding each have
their own sentence) instead of one catch-all, and the logged `authorityReason` is unchanged.

**Invocation identity capacity (audit 2026-11-06).** The governed invocation registry holds at most
2,048 identities per run. A settled or expired identity keeps its replay protection after it is
evicted: when a run reaches the bound, identities that settled and whose life elapsed move into a
fixed-size per-run replay filter (no false negatives), so a replay of an evicted call is still
refused `replayed`, a reuse of only its action id or idempotency key is a `conflict`, and a false
positive can only refuse a brand-new identity. Live and claimed identities always keep counting
against the bound, and a run that is revoked drops its filter. A long run therefore no longer turns
`busy` for good after its 2,048th governed edit.

## Amendment — Knowledge Pods and MemoriaViva recall in a native run (2026-12-14, #4698)

### D11 — Keiko-owned run servers are read-only, bound at start and named apart

A native run may carry Keiko-owned MCP servers that read local Keiko state for it: `keiko-knowledge`
(the Knowledge Pods the person selected) and `keiko-memory` (MemoriaViva recall within the run's
repository scopes). The launch resolver binds them once, in `withBoundPods`, together with the Jira
and GitHub Pods, and their digests join the start confirmation claim. Each run reads through its own
relay entry and reader identity; nothing is shared between runs or Workbench slots except the
run-memory ledger, which is shared on purpose so start context and recalls of one run land in one
"Memories used" list whichever Workbench serves it.

- The legacy Windows direct profile with explicit MCP selection offers
  `keiko-knowledge` for read-only context. The same binding, confirmation, local scope and model-use
  policy apply with a verified supervisor or a verified unavailable supervisor. The mapped relay
  checks the admitted run host's tool catalog alongside any explicitly chosen Settings servers.
  Selecting Knowledge alone starts no configured server. Jira, GitHub and recall stay native.
- A Coding run advertises `knowledge.documents` for its selected Knowledge Pods. Its tool description
  names that run and explains inventory, search, and source windows. Chat also offers its dedicated
  requirements and review tools. Chat and Coding resolve a document window from the current
  inventory alias. The final guard rechecks current scope and policy, then reads that exact document
  by key to confirm its source, revision, and extracted text. A window cursor follows that reader
  and document across changes to unrelated documents. Inventory, search, and review keep their
  collection checks.
- A configured server the run selected under a Pod's managed name refuses the start
  (`mcp-server-name-reserved`) before the one-use confirmation is consumed; the composed server list
  repeats the check as a fail-closed backstop. Recall instead steps aside (`name-taken`), because it
  is an offer the person did not pick per run.
- The operator's MCP server registry is read once per run, at start admission, into an immutable
  snapshot on the run's request (#4698). The reserved-name check, sandbox read roots, issuer
  validation, the relay binding and the composed server list all read that snapshot, so a settings
  change or another launch never gives one run two different definitions. Connection generations
  and revocation stay live checks.
- A recall answers one question, so it takes retrieval's strict relevance floor (as Chat does): a
  pinned or corrected memory the question is not about stays out, while the start context keeps the
  standing policy. Coding recall compares the informative words of the question with the
  substantive text, including a decision's stored reason. A word the person writes in more than
  one of ten of their own Chat messages (and at least three) names no topic, and with fewer than 50
  of their messages a shared word alone is no evidence, so recall fails toward nothing (#4841); no
  list of any language decides it. On demand, the conversation retrieval gate checks the exact question, the
  configured recipient and the current capture policy. For each compatible scored fact, a score below
  the model's floor vetoes a word match (#4859). An unscored fact still needs informative words.
  A name below three characters, such as `CI`, `DB` or `Go`, is never
  evidence on its own. Its meaning depends on the sentence around it, and no field of a record states
  that meaning. Reading it from the wording was tried and rejected: each reviewed version delivered
  an unrelated memory or lost the right one for some ordinary sentence. "Explain CI" therefore finds
  nothing by word overlap.
  "Explain the CI deployment" finds the memory by its longer word. Retrieval decides validity before its bounded read (one window of records valid at its clock,
  one of expired records read only to omit them), and semantic recall reads only the valid window.
  "Valid at" is one vault condition, started and not ended, so a memory that starts later or has
  ended never takes a place in a bounded window. The answer is fitted whole entry
  by whole entry in rank order, skipping an entry that does not fit instead of stopping there.
- Recall answers are untrusted memory text, fenced as `<untrusted-memory>`; their use is recorded
  only once the native response that carries the answer finished sending (the credential relay
  tells the managed endpoint through `onResponseSettled`; a response that ends unfinished drops the
  receipts), and the relay guards every delivery receipt so a failed receipt is reported and never
  changes the delivered result.
- Memory text is decided again at each send boundary, the deferred first prompt and the recall's
  final answer: the port's `admit` checks every memory with the rule continuation uses (Memory on,
  accepted, valid now, unchanged since retrieval, in the run's scopes), takes one that no longer
  holds out of the text and the receipt, and delivers nothing when the text cannot be rebuilt
  without it. A delivery admitted with Memory on keeps its body-free use audit even when Memory is
  switched off before the receipt arrives; the disclosure stays closed then. A recovery predecessor
  that a successor's durable start releases passes the same terminal hook, so its memory list no
  longer counts as live.
- The run-memory ledger settles at the orchestrator's terminal transition and forgets a run that
  leaves the run ledger. Memory text rides only the authenticated `GET /runs/:runId/memories`
  channel (ADR-0141), never the snapshot, the SSE projection or the Activity Log. A recall's tool
  row is projected at its one owner (`openCodeToolDetail`) with its state, timing and closed
  `memoryRecallCount` only, never the model-written question, which can quote remembered text. A
  Code Mode `execute` row whose runtime-reported nested calls (`metadata.toolCalls`) include a call
  to the recall server, or a pending or running one whose source names that server, shows its kind,
  state and timing only, never its source, result or error. Such rows carry `textsWithheld`, and the
  projection then drops every text an earlier update of the call carried.
  So a Forget, an edit or Memory switched off takes the text off the screen everywhere; a server the
  run configured under the recall name keeps ordinary rows.
- **A retained session continues only while its memory text still holds.** OpenCode replays a
  session's earlier tool results and context, and its history cannot be scrubbed through public
  surfaces. So the retained entry's manifest records the memory text the session holds, by memory
  id and body digest (at most 128; a cut run list or a run dropped from the ledger makes it
  incomplete). The run-memory ledger is the one answer to what a run's session holds: a continued
  run inherits its seeded session's provenance at seeding, and its own provenance is that plus what
  it received since; retention reads only that. A resume or fork, a scheduled wake included, continues only
  when that provenance is complete and every named memory is still accepted, valid now, unchanged
  and readable in the scopes the run's start chose, with Memory on. The store checks the bound
  manifest's provenance before copying the database. A second check before the private copy opens
  removes it if Memory eligibility changed during checkout. A refusal starts a fresh session with the
  task's history context or blocks a scheduled wake (`memory-withdrawn`,
  `memory-provenance-unknown`; an entry retained before provenance existed counts as unknown).
  Forget and opt-out win over continuity. Both reasons map to the snapshot's closed
  `freshSessionReason` `memory-changed`, which the Workbench shows through the shared calm run
  context notice. Every `freshSessionReason` is written to the run's own snapshot row (V102
  `fresh_session_reason`) only once the fresh session exists, so a run that fails or is cancelled
  before then announces nothing, and the notice survives a restart and leaves with the run. The same
  row records `fresh_history_dispatched` (V104) only after the native runtime acknowledges a prompt
  carrying a bounded excerpt from the earlier task conversation. Slash-command and scheduled starts
  build no history context. When the receipt is absent, the Workbench points to Coding History.
  The short reason beside the composer opens the full notice at the run boundary in the transcript.
  A follow-up inside a session that is still running is not re-seeded. The check applies where a
  session is continued. So a Forget never promises more than holds: the
  run-memory ledger's `liveRunHolds` reads the provenance of every run that has not ended, and
  every Forget response (Memory window delete, forget, delete everything, the chat's "Vergiss das")
  carries `liveCodingSessionKeeps`: `certain` when a live run's provenance names a forgotten
  memory, `possible` when a live run's provenance is incomplete or a run gave way before it
  settled. The person reads that the running task keeps (or may keep) what it already received
  until its run ends and that its next continuation starts fresh.

## Workbench transcript contracts (#4931, FU-1221-30.3)

### Find across retained messages

Find currently searches the messages loaded in this window. A task may have more saved pages.
The unit of search is one visible user or assistant message, including a message inside a collapsed
turn. When Find covers retained history, keep the query in the window and walk the existing
operator-owned Coding History pages for the selected task. Sending a query to the server would
expose search text and require a second implementation of matching. Use the same matcher on each
page as on live text. Exclude hidden content, tool payloads and private reasoning. Keep the query,
matched text and positions out of the Activity Log and evidence.

- Follow the opaque `before` cursor in order, within the existing page and memory limits. Start
  with the loaded lists. Count each message ID once across live and saved copies, in transcript
  order. Keep the selected match anchored to its message and occurrence as pages arrive. A jump
  reveals the matching turn and loads its page before moving focus.
- Bind each search walk to one window, task, query and history revision. Cancel on change or close.
  Discard late search results. A manual page read is independent of the query. Filter its messages
  with the current query when the same task and revision are still selected. When the saved
  revision changes, restart from the newest page. A cursor locates a page and cannot prove a
  stable revision.
- Require all lists to settle for that query and the final page to have no earlier cursor before
  reporting an exhaustive result. A repeated cursor, a failed read, an outstanding page or a
  `truncated` projection with missing text leaves coverage partial. Keep confirmed matches usable,
  label the scope and offer a retry where possible. Retention defines the oldest searchable text.

### Summaries of historical turns

The server owns each settled summary. Bind it to the operator's task, run ID, user turn ID and the
revision of the evidence for that turn. A verification continuation belongs to its initiating
request. A new human request starts a new turn even within the same run. Keep the settlement
outcome, elapsed time, verification results and per-file additions and deletions as facts of that
revision. Preserve partial file lists and unavailable counts. A known zero requires a complete
observation. A missing fact stays unknown.

Show a summary only with its matching transcript revision. A late correction replaces that
turn's facts together. Another run's current diff, elapsed time or green check cannot fill a gap.
For older records without a trustworthy boundary and for imported transcripts, show the available
conversation and omit unsupported facts. Historical summaries are read-only. Undo and Restore
require the live runtime's own current target and checks. A historical count grants no authority.

### Acceptance cases

1. Save 205 messages at one timestamp. Put the only match in the oldest five. The initial page
   yields a partial miss. Following its cursor finds one result. Replay the newest message in the
   live list and saved page and confirm it counts once. Try the cursor with a different task or
   operator and require refusal.
2. Hold a search result and switch tasks or edit the query before releasing it. The obsolete reply
   changes neither count nor focus. Repeat with a failed page and verify that retry can complete
   the same search without losing the current match.
3. Edit one file twice across two requests. Fail the first check and pass the second. Reload and
   page back. Each summary must keep its own counts and outcome, even after a later edit to that
   file. Replay an obsolete revision, then remove the first record's counts. The stale facts stay
   hidden and the missing counts stay unknown. Only the newest eligible turn can offer Undo.

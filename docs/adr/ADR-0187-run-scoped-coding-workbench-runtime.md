# ADR-0187: Run-scoped Coding Workbench runtime

- Status: Accepted
- Date: 2026-12-12
- Issues: #4681, #4682

## Context

The owner decided on 2026-12-12 that up to `KEIKO_PARALLEL_SESSION_LIMIT` Chats and Coding
Workbenches may be open at once. The default is 5 and the maximum is 16. The long-term goal is to
admit parallel runs according to model-gateway capacity and machine resources and support a run
host away from the person's machine.

The original Workbench used one environment, one selected workspace and one runtime. Parallel
windows first reused this stack before these responsibilities moved to the run.

## Decisions

### D1 — First step: independent copies behind a pool

#4681 gave each Workbench its own workspace selection and runtime stack. A pool routed run
capabilities to the Workbench that minted them, run routes to the owning Workbench, and other
requests to the named Workbench or the first Workbench. Scheduled wakes and startup reconciliation
were limited to the first Workbench. Raising the configured limit initialized more runtime copies.

### D2 — A coding run owns its workspace, runtime and authority

The server admits a start against the Workbench's verified selection and persists the workspace
identity on the run with the digests of the binding and canonical root. Runtime operations
re-prove that identity at their existing authority boundaries. The selection store serves
interactive Workbench requests and governs the scope offered when starting a task. Admission
reserves the verified workspace and branch during asynchronous model and repository preparation.
A competing branch switch returns `RUN_ACTIVE`. Immediately before minting authority, the host
rechecks the captured workspace identity and branch. The first durable run row takes over the
reservation. If the row cannot be written, the runtime must prove cleanup before releasing a
reservation for which authority was already minted.

Every selection reserves its Workbench's admission lane until its final pointer write. The
workspace write guard checks the selected lane and the owners recorded by the run host just before
the owning service writes. `workbench-checkout.ts` owns physical checkout claims for Local
selection, Git Client operations and run-owned writes. An interactive Local selection validates
and holds its target before finalizing the selected lane's Undo window. It rechecks admission in
the same synchronous turn as the checkout and selection changes. A shared selection can reuse a
peer run's branch only when the live HEAD proves that the selection does not move it. A run can claim its checkout for an
admitted effect while excluding only its own run ID from the occupancy check. Multi-step Git
effects hold that claim through the verified read, mutation, adoption or rollback.

An embedded host that implements only selection lookup can recheck the selected workspace
before admission. The production host rechecks the workspace by ID. When that lookup cannot
prove the captured binding, admission is refused. Live run operations use the admitted binding.

Start and recovery Retry wait for the server's model readiness and native startup decisions.
If the caller leaves during gateway preparation, admission ends before authority is minted.
Closing a Workbench or cancelling its pending request ends that admission. Closing a window
with an admitted run leaves the run available. While a recovery Retry is pending, the note of the
interrupted run announces that a fresh run is starting and offers Cancel retry. Cancelling leaves
the predecessor available for another attempt. The pending admission signal reaches the
bound issue and its linked-context reads. A native recovery Retry reserves host
capacity before replacing the predecessor in the ledger. It reuses that reservation through
native startup. An ordinary Start publishes its starting state while waiting for capacity. If its
caller cancels during that wait, the host releases the prepared run and records it as cancelled.
A startup whose process-tree exit is unproven ends with its own result and `processEnd:
unconfirmed` (ADR-0137 D5). While Start or Retry links a predecessor, shutdown waits for the
successor before closing the ledger.
If shutdown overtakes an ordinary launch before it writes a run row, shutdown waits for the
minted backend to release. The refused start launches no process.

One local runtime host implements the transport-neutral run-host port. The host resolves
capabilities, authorization, supervision, event delivery and evidence by run id. Gateway and tool
facade requests retain their audience and run-binding checks. Per-run Activity Log correlations
join events from the lifecycle, tools and runtime with the corresponding support timeline.
The BFF resolves a run through one RunResolver. It uses the registered controller when present
and the exact ledger row for retained runs. A recovery Retry re-proves the predecessor's workspace
and uses an available admission lane, while its scope stays attached to the predecessor. Across
all lanes, only one explicit Retry prepares a successor for an interrupted run. The predecessor's
row was closed when that run ended, so the successor releases nothing.
Schedule controls use the task's owning run and wake settlement uses the run that started the wake.
Coding History and run-linked custody requests bypass Workbench selection.
The manager releases an ended run's slot at once and repeats a failed clean-up on its own. Only an
action of Keiko that may still write holds that run's folder, for at most 60 s. If the switch
is refused, Coding History can show the selected task's saved conversation read-only. Retrying
the switch or returning to the current workspace cannot attach the selected task to a different
workspace (#4944).
Workbench windows keep selection and admission state and use the same public routes. The local
host can be replaced at the port in a separate change.

Run controllers remain addressable while their process tree, Undo or Restore window, or an active
description dispatch needs them. When that work finishes, durable run and history reads use the
shared control plane. The process retains the accepted description mode and public run identity for
the retained ledger row. Live context and effort accounting stay attached to their own run while
recent settled observations have a separate bounded retention policy.

Each run owns its process tree and the existing run duration, tool-call, context and evidence
bounds. The default duration is 480 minutes and the tool-call allowance is 10,000. Shared command
and verification runners admit work fairly across run ids. The host bounds Keiko's own retained
run data and runner output. On supported desktop runtime paths, the native resource policy
allocates a quarter of host physical memory and up to 1,024 live processes to one run.

| Native runtime       | Accounting and outcome                                                                                                                                                                                                                                                                                                                                                |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows Workbench    | Before launch, Windows sets hard Job Object limits on the aggregate virtual memory commitment and the number of live processes. The supervisor attributes memory exhaustion through the owning Job's notification-limit and peak commit accounting. It samples the owning Job's process count once a second and ends the run when the observed count reaches the cap. |
| macOS Workbench      | The host enumerates fresh PID candidates once per sampling round. Each enrolled run proves membership and samples its process count and resident bytes separately. A memory page counted by several members contributes to each member's RSS. Rounds are scheduled a second apart while runs are ready to sample. A sampled excess or unavailable observation ends the affected tree. Short peaks between readings can go unobserved. |
| Linux community tier | The existing qualified namespace runtime confines and reaps its process tree. Native resource accounting and enforcement for this policy are unavailable on that platform (ADR-0183).                                                                                                                                                                                 |

Windows accounts for the run's committed virtual memory. The memory notification threshold is
fifteen sixteenths of the hard cap. A momentary arrival at the process cap can occur between
samples without a process-bound outcome. The kernel still enforces both caps between observations.
A nested Job's notification alone cannot attribute a resource-bound outcome to the owning Job.

The host reports a closed resource failure after the supervisor proves that the run's whole tree
has exited. A run whose exit cannot be proved keeps its recovery state. Concurrent runs retain
their own limits and settlement paths.

On macOS and Windows the local host admits starts from one ordered queue. While no other start is
in flight, a run needs only its own share of OS-available memory: one sixteenth of the budget that
remains after one quarter of physical memory, at most 2 GiB, is set aside, and at most 1 GiB. While
other starts are in flight, the set-aside quarter and one such share for each of them must be
available too. A start waits while that memory is missing or the host cannot observe it. macOS
keeps little memory unused even when it is not short, so its own pressure level decides there: warn
or critical holds a start, and at the normal level a start goes ahead whatever the amount while no
other start is in flight. Without a readable level the amounts above decide alone. The queue reports a system
warning or critical reading as `os-memory-pressure` and a byte shortage as `memory-pressure`.

No start waits without end for an amount. The person asked for the run and the operating system
pages, so once a start has waited one minute and no other start is in flight, it goes ahead. Only
while macOS itself calls its memory critical does it wait longer. An earlier version held a single start until about 3 GiB were available, which an ordinary
Windows computer with a few programs open may never reach (#4936).

An ended run keeps its folder exactly as long as an action of Keiko itself (a check, an edit, Git)
may still write there. Its result is reported at the proven end of its process. Until the action has
ended, a start in that folder is refused in every window with the cause `action-finishing`, and the
folder's worktree can be neither removed nor moved to another branch. Another folder, or a new task
in the same window, starts at once. The folder becomes free by itself, and the run's record and
authority are released with it, once. A file another program holds is no such action: it is removed
later and holds nothing.

The requesting Workbench shows the current reason on Start and Retry until the queue admits or
cancels the request. Stop, shutdown or a disconnected start request can cancel the wait.
The reservation ends when startup settles, and later samples
account for memory then visible to the OS. On Windows the per-tree Job Object accounts for committed memory.
The host checks both physical
availability and recent virtual memory exhaustion. A System event 2004 from the Windows Resource
Exhaustion Detector in the preceding minute holds new starts under the existing warning rule.
All waiting starts share one asynchronous query per sample. A quiet or unavailable event channel
leaves the byte checks in force. Growth after admission
and other OS activity can still put the machine under pressure.

A process-wide scheduler resolves each retained task through its latest run and its re-proven
workspace. A due continuation waits for available admission and for the task's current run or
undo window to end. While one admission waits, later polls can start newly due tasks on free
Workbenches. A wake's pending retention proof holds its task after the Workbench becomes free.
The scheduler checks the task's live session and process-wide admission claim in the same
synchronous operation that mutates its retained schedule. Operators can read and manage retained
schedules while all open Workbenches are busy with other tasks. Startup reconciliation and orphan
state retention consult the whole run ledger.
An interrupted run from a Workbench above a lowered limit is closed at startup like every other
one and stays addressable by ID. Manual and scheduled continuations consult the same predecessor
record: a person's message starts at once, a schedule waits until the person has gone on. The workspace, scheduling and automatic model-check guards use the same
occupancy rule: a run holds its slot until it ends (ADR-0137 D5). Startup closes open rows before
restoring the windows. Continuing the task can still link the run as a predecessor. A refusal
names the hold in the Workbench and the Activity Log. A direct Local selection in Workbench writes
the new branch binding and clears matching peer selections in one SQLite transaction.
When the operator changes the branch in Keiko's Git window, the Git mutation retains the checkout
claim through the update of its proved Local binding. The same transaction moves only that
operator's tasks of the previous branch and same checkout. The Git window keeps matching peer
selections as it follows their checkout. A checkout changed outside Keiko stays readable in Coding History with its original
branch. Opening History does not switch Git back. Continuing on the new branch requires an explicit
choice against the checkout's current branch and unchanged Git directory identity.
Tasks with active retained schedules stay bound to the branch that received their consent.
An operator can pause those schedules, confirm the branch in Workbench, and resume the schedules
explicitly. A retained entry that cannot be verified blocks the branch update.
The Local switch protects ignored files. If selection fails after Git reaches the verified target,
Keiko returns to the proved original branch and HEAD using a non-forcing switch. If the switch
outcome cannot be proved, Keiko reports checkout drift and preserves the index and files for review.
Folder selection and managed activation also commit the workspace row and the pointer together.
Managed activation includes the advisory lock in that write. Selection observers run after commit.
Repository removal checks pending admissions and live runs, including retired windows. Durable
Coding History or a re-proven binding identifies the repository. An unresolved owning repository
blocks removal until the run settles.
An unrelated admission leaves removal available. The final admission check runs in the same
synchronous step as the SQLite removal, and the repository's undo window closes after commit.

## Consequences

- The configurable window limit remains 5 by default and 16 at maximum. Raising it makes more
  selections available while the runtime host allocates supervision and execution state on demand.
- The V95 upgrade keeps run and selection rows. The migration recovers a legacy workspace id only
  when it matches the run's persisted binding digest. An unresolved historical binding cannot
  authorize a start. V97 adds closed resource failure codes while keeping the V96 bindings and
  records. V98 freezes each run's start selection (Project Memory, Pods, Knowledge and connector
  scopes, MCP servers) at admission. The selection states every field: `null` is no Pod, `[]` no
  scope, `"all-enabled"` every enabled MCP server, so nothing is read from a field's absence. The
  run snapshot projects it. A recovery Retry states no selection and inherits the frozen one whole,
  as that run was admitted; a Retry body that states a selection, or any selection field, is refused
  as invalid. A different selection is a new task's decision: the Workbench's connector menu belongs
  to an ordinary Start, a recovered run never fills it, and its Retry is bound to the run shown when
  the person clicks it (#4698 review). The V98 selection shape was introduced and made explicit
  within one unreleased change, so no stored row uses another shape. A new start in place of a
  recovery is a new admission with its own consent. A selection that no longer validates, or a row that never froze one (written before V98), refuses
  the Retry with `retry-predecessor-unreadable`, and the recovered run's snapshot states
  `retryUnavailable: "start-selection-unreadable"` so the Workbench offers a new task instead of a
  Retry. The autonomy mode is capped the same way: a Retry keeps or narrows the mode its predecessor
  was last allowed, and a broader one is refused with `retry-selection-widened` naming
  `requestedMode`. The run row records the mode the launch granted (V99 `allowed_mode`), and a
  Resume that narrows the run rewrites it in the same step; a Resume that would widen it is refused
  before anything is stored, and the store refuses a widening write. The contracts'
  `lastAllowedCodingRunMode` is the one reader (a row recorded before V99 proves no granted mode and
  reads as `governed-assist`): it bounds the Retry, a scheduled wake, a Resume, the readiness answer
  for a live run and the snapshot's `allowedMode`, after a restart too; the Workbench sends the
  narrower of the shown mode and `allowedMode`. The configured MCP servers a run admitted are kept by
  name and definition digest (V100 `admitted_identities`); a server chosen by name that is disabled
  or gone refuses the start with `mcp-server-unavailable` (restoring it mends that), and a runtime
  with no MCP surface records that it admitted none. The same record keeps a digest of the bound Jira Pod's credential identity (Pod, authentication generation, verification revision); a Retry that keeps the Jira administration grant binds only that identity. What no restore mends refuses a Retry with `retry-binding-changed`: a server changed under the same name since its predecessor admitted it, another account or a replaced token on a live Pod (recorded as the bind refusal `pod-changed`), and a predecessor that recorded none. The server always states a Retry's predecessor to the launch: a row that recorded no admission (NULL `admitted_identities`, written before V100) is `unrecorded`, never read as a new start, so its Retry inherits no grant and no server identity, and a Jira administration grant or any configured MCP server it would admit, by name or as every enabled one, refuses it. A Retry states no selection, so the Workbench chooses the refusal sentence by operation and code: a Retry refused for its run's Pods or servers asks to restore them or start a new task, or, for `retry-binding-changed`, a runtime that cannot read Pods and a server under a reserved name, only for a new task; never the Pods menu. The Workbench sends the person's pick, never a list-filtered one: only a Pod list
  read without failure that no longer names a Pod drops it. While a list loads, after a failed
  read or while a Pod is not ready, the pick stays chosen and shown as unavailable, and the start
  admission refuses it with `jira-pod-unavailable`, `github-pod-unavailable` or
  `knowledge-pod-unavailable`, so a start never narrows unseen. A Jira administration grant follows
  the same rule: a failed read keeps it shown and removable, and only a read without failure that
  shows its Pod unusable drops it, so it never returns unseen. Every new pick, the grant included,
  needs a list read without failure that offers the Pod ready (`admitsNewPick`).
  An older binary refuses the upgraded schema with `UI_STORE_SCHEMA_NEWER`.
- Several Workbenches can use a shared checkout. Native edits claim their verified paths before
  execution and can proceed on disjoint files. A command with unknown write targets claims the
  whole checkout. The host releases these claims after it proves the run's tree has exited.
  Undo and Restore check peer claims and hold the checkout through their file and index changes.
  Governed branch changes, verified commits and pulls reserve the checkout through adoption or
  rollback. A preparing, live or unreaped peer blocks a HEAD change in that checkout. A new run
  cannot enter while the reservation is held. Registered aliases resolve to the same physical
  checkout, and Git acts on that proved directory. The Git Client's Pull carries the preview's
  checkout, branch, tracking ref, configured upstream remote and source ref, and requested remote
  as an opaque target digest. Pull verifies that
  target while holding the reservation, before contacting the remote. Checkout contention or a
  changed target reports the retryable `checkout-busy` outcome and
  preserves any valid unused Git Client approval and any verified commit proposal. Git reads and
  operations on other checkouts remain available. Git also enforces its index lock.
  Worktree creation remains an explicit action.

## Verification

The focused tests exercise selection-independent binding, run-scoped capability and evidence
routing, migration and downgraded schema refusal, bounds isolation, scheduled work and recovery.
The opt-in macOS development-lane functional tests launch five staged native OpenCode runs
through one production BFF, on separate Git checkouts and on one shared Local checkout. They
verify workspace-specific tool results, overlapping turns and independent completion with a
scripted local model. The shared case also checks the Git status and worktree inventory.
Native resource tests use lowered fixture limits to exercise memory and process exhaustion while
a concurrent peer completes. The Windows relay development lane tests both cases against the
same supervisor executable it uploads as the release-image candidate. Its process case reaches
the configured cap without attempting a further association. A separate nested Job case
checks that the owning run can finish when only a child Job reaches its own cap. The signed
macOS release and Windows qualification harnesses target their staged helpers. The relay
development proof supplies candidate evidence before release approval and platform qualification.
The Windows qualification also runs the nested Job case in one relay AppContainer while an
independent AppContainer completes. It checks the installed outer limits and the inner and outer
cleanup outcomes.
The macOS release driver verifies the running Endpoint Security monitor against the staged
monitor's signed code identity before and after the protocol cases. Its passing receipt requires
the same monitor process across those checks.
The support scenario drives five run lifecycles through the persisted writer, selects one run's
correlation and runs `keiko support analyze`.
`tests/e2e/parallel-sessions-limit.spec.ts` exercises the five-window default for Workbenches and
Chats. Delivery evidence records the gate results and browser verification for the final PR head.

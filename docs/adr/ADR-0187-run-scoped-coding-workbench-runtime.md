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
interactive Workbench requests and governs the scope offered when starting a task.

One local runtime host implements the transport-neutral run-host port. The host resolves
capabilities, authorization, supervision, event delivery and evidence by run id. Gateway and tool
facade requests retain their audience and run-binding checks. Per-run Activity Log correlations
join events from the lifecycle, tools and runtime with the corresponding support timeline.
Workbench windows keep selection and admission state and use the same public routes. The local
host can be replaced at the port in a separate change.

Each run owns its process tree and the existing run duration, tool-call, context and evidence
bounds. The default duration is 480 minutes and the tool-call allowance is 10,000. Shared command
and verification runners admit work fairly across run ids. The host bounds Keiko's own retained
run data and runner output. On supported desktop runtime paths, the native resource policy
allocates a quarter of host physical memory and up to 1,024 live processes to one run.

| Native runtime | Accounting and outcome |
| -------------- | ---------------------- |
| Windows Workbench | A Job Object applies hard limits to aggregate committed memory and active process count before launch. The supervisor uses the kernel's delivered memory notification threshold at fifteen sixteenths of the hard cap to settle sustained exhaustion. Hard-limit notifications are best-effort. The kernel still denies a commit or process creation beyond its hard limit. |
| macOS Workbench | The supervisor observes the process count and sum of resident bytes for the run's verified members. A memory page counted by several members contributes to each member's RSS. Polls are scheduled a second apart after sampling. A sampled excess or unavailable observation ends the affected tree. Short peaks between readings can go unobserved. |
| Linux community tier | The existing qualified namespace runtime confines and reaps its process tree. Native resource accounting and enforcement for this policy are unavailable on that platform (ADR-0183). |

The host reports a closed resource failure after the supervisor proves that the run's whole tree
has exited. A run whose exit cannot be proved keeps its recovery state. Concurrent runs retain
their own limits and settlement paths.

A process-wide scheduler resolves each retained task through its latest run and its re-proven
workspace. A due continuation waits for available admission and for the task's current run or
undo window to end. Operators can read and manage retained schedules while all open Workbenches
are busy with other tasks. Startup reconciliation and orphan-state retention consult the whole
run ledger.
An interrupted run from a Workbench above a lowered limit reports `recovery-required` until
the required proof of process-tree exit is available. The run remains addressable by id. Manual
and scheduled continuations consult the same predecessor record and wait for acknowledgement.
Acknowledgement releases the workspace lifecycle and scheduling guards. The ledger releases the
acknowledged predecessor and retains its task lineage in the transaction that creates the successor.

## Consequences

- The configurable window limit remains 5 by default and 16 at maximum. Raising it makes more
  selections available while the runtime host allocates supervision and execution state on demand.
- The V95 upgrade keeps run and selection rows. The migration recovers a legacy workspace id only
  when it matches the run's persisted binding digest. An unresolved historical binding cannot
  authorize a start. V97 adds closed resource failure codes while keeping the V96 bindings and
  records. An older binary refuses the upgraded schema with `UI_STORE_SCHEMA_NEWER`.
- Several Workbenches can use a shared checkout. The existing `RUN_ACTIVE` and Git lock checks
  protect edits, workspace lifecycle transitions and branch changes. Worktree creation remains
  an explicit action.

## Verification

The focused tests exercise selection-independent binding, run-scoped capability and evidence
routing, migration and downgraded schema refusal, bounds isolation, scheduled work and recovery.
The opt-in macOS development-lane functional tests launch five staged native OpenCode runs
through one production BFF, on separate Git checkouts and on one shared Local checkout. They
verify workspace-specific tool results, overlapping turns and independent completion with a
scripted local model. The shared case also checks the Git status and worktree inventory.
Native resource tests use lowered fixture limits to exercise memory and process exhaustion while
a concurrent peer completes. The signed macOS release and native Windows harnesses exercise the
same two cases on the artifact that will run in production.
The support scenario drives five run lifecycles through the persisted writer, selects one run's
correlation and runs `keiko support analyze`.
`tests/e2e/parallel-sessions-limit.spec.ts` exercises the five-window default for Workbenches and
Chats. Delivery evidence records the gate results and browser verification for the final PR head.

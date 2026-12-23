# Coding Workbench Run Blocked Inside a Task Workspace

For a received report, first run `keiko support analyze <report.json> --json` without a selector.
Use `incident.correlation.rootCorrelationId` or the exported run/chat reference from its validated
timelines in the examples below. New exports use artifact-local ordinals; a local UI Support ID or
run ID cannot select that artifact. Local `support query` examples retain the original identifiers
on the originating installation. The report never includes an original-to-exported mapping.

Operator guidance for a governed coding run that binds and starts but cannot edit or verify inside
its managed task workspace. The entry follows the [troubleshooting entry template](./_template.md).

---

## A run ends as `cancelled` and nobody stopped it

| Field             | Value                                                    |
| ----------------- | -------------------------------------------------------- |
| Severity          | Medium                                                   |
| Surface           | Local server / Coding Workbench                          |
| Stable identifier | `server.runtime.shutdown`, `coding-runtime.run.shutdown` |

**Symptom**

An autonomous run stops mid-work. The Workbench shows it as cancelled, the timeline ends without a
failure, and the operator did not press Stop. The activity log shows a burst that looks like client
trouble — SSE streams closing as `backpressure-killed` or `client-disconnected`, a gateway call
aborted with `ABORT_ERR` and `GATEWAY_CANCELLED`, then `coding-runtime.run.settled` with
`state: "cancelled"` — and, seconds later, a fresh `store.opened` under a new `pid`.

**Root Cause**

The server process was shut down while the run was live: the application quit, a service or updater
restarted it, the machine slept or powered down, or (in the development lane) the file watcher
restarted the backend after a rebuild. A shutdown ends the live run through the same path an
operator's Stop uses and closes every connection at once, so before 2026-09-10 the log recorded only
the shapes that left behind. The cause itself was not in the activity log at all — reconstructing it
needed the process supervisor's own console, which a customer does not have.

**Diagnostic Steps**

1. Look for `op: "server.runtime.shutdown"` with `state: "started"`. It carries the number of runs
   and SSE streams that were still live, and its correlation id joins the `state: "completed"` line
   with the teardown's duration and `runtimeShutdown`: `ended` (the live run was ended), `refused`
   (the orchestrator declined), `faulted` (the shutdown call itself failed) or `not-applicable` (there
   was no coding runtime to stop). It reports the resolved outcome, never merely that the call
   returned.
2. On the run's own timeline (`keiko support query --correlation-id <runId> --json`), look for
   `op: "coding-runtime.run.shutdown"` with `reason: "server-shutdown"`. It is written after the
   attempt and reports what the attempt achieved: `outcome: "ended"` means the shutdown ended this
   run and a `coding-runtime.run.settled` line accompanies it; `outcome: "refused"` with a
   `failureCode` means the orchestrator declined to end it (a run already in `recovery-required`, for
   one) and the run keeps the state it had. The line's absence on a cancelled run means an operator
   or a takeover ended it, not a shutdown.
3. Streams closed by that shutdown report `reason: "server-shutdown"` rather than
   `backpressure-killed` or `client-disconnected`, so a burst of stream closes is no longer
   mistakable for client trouble.
4. The next process's lines carry a new `pid` and `instanceId` — the ADR-0173 join keys — so the
   timeline before and after the restart stays separable.

**Resolution**

Start the run again. A shutdown is not a governance refusal and adds no governance or recovery record
for the run: the worktree, its branch, any committed work and any uncommitted workspace changes the
run had made remain exactly as they were; only the run's authority ended with the process. If the
shutdowns are unexpected, the `started` lines and their timestamps are the record of how often and
when the process is going away.

PR #3895 also repairs shutdown during `starting`: the runtime now enters `stopping`, aborts
preparation and checks that cancellation again before spawning. Delayed startup results retain the
actual stop result and cannot dispatch work after cancellation. Read the existing
`coding-runtime.run.shutdown` event's `stateBefore` and `outcome` together with the settlement;
`stateBefore=starting` is no longer an `invalid-intent` refusal. If teardown cannot prove complete
tree exit, the honest result remains `recovery-required` rather than a reusable cancelled slot.

After acknowledging a retained recovery entry in the Workbench, repository selection is available
again only when the runtime manager reports `stopped`. The recovery entry stays visible until its
successor starts. If selection still reports `RUN_ACTIVE` (`LOCK_CONTENTION` before #4666), the
acknowledgement is absent or
the host remains active / unreaped; deleting history or repeatedly restarting does not establish
process containment.

---

## After a restart, every repository is refused in the Coding Workbench

| Field             | Value                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Severity          | High                                                                                                                     |
| Surface           | Local server / Coding Workbench                                                                                          |
| Stable identifier | `RUN_ACTIVE`, `coding-runtime.run.recovery-pending`, `coding-runtime.workspace-selection.refused`, `ACTIVE_RUN_CONFLICT` |

**Symptom**

Choosing another repository in the Coding Workbench fails, for every repository and on every retry
(choosing the repository that is already selected answers `200` `unchanged` and is not refused).
Releases before #4666 showed the generic "The selected checkout could not be opened. Choose a branch
in Git, then try again." Since #4666 the notice says that a Coding run is still active or waits for its
recovery to be confirmed. Confirmed removal of a repository with Coding tasks (the request
carrying `removeCodingHistory=true`) is refused with `ACTIVE_RUN_CONFLICT` when the run that holds
the slot is a run of that repository, or a run whose repository Keiko cannot tell; a run of another
repository never refuses it. The unconfirmed request is answered with `PROJECT_HAS_CODING_TASKS`
first.

**Root Cause**

A run was live when the previous Keiko process ended without settling it: the machine restarted (an
operating system update, for one), the process crashed, or a quit could not end the run cleanly. An
ordinary quit that stops the run records it as cancelled and leaves nothing behind. At the next start
a run left unsettled is `recovery-required` and keeps the runtime slot, because Keiko cannot know
whether its last action went through. Until a person acknowledges the recovery, every task-workspace selection is refused
with `RUN_ACTIVE` (`409` on `POST /api/task-workspaces/local`; releases before #4666 answered
`LOCK_CONTENTION`), whichever repository is chosen.
The "Reconcile before retrying" card at the top of the Workbench is the way out. The older generic
text pointed at the branch instead.

**Diagnostic Steps**

1. Look for `op: "coding-runtime.run.recovery-pending"` after the latest `store.opened`. It names
   the `runId` that holds the slot, whether this start interrupted it (`origin: "interrupted"`) or an
   earlier one did (`carried-over`), and whether it was `acknowledged`.
2. Each refused selection writes `op: "coding-runtime.workspace-selection.refused"` under the
   request's correlation id. Its `blockedBy` is `recovery-unacknowledged`, `run-executing` or
   `runtime-slot-held`. The same correlation carries the `task-workspace.lifecycle` line with
   `operation: "activate"` and `failureKind: "RUN_ACTIVE"`, and the `request` line with
   `status: 409`.
3. `blockedBy: "runtime-slot-held"` means the runtime manager has not proven the process tree of the
   run named by `runId` gone. Read that run's `coding-runtime.reap.stage` lines.

**Resolution**

In the Coding Workbench, check the interrupted run's result where it acted (files, Jira, Git), then
press "Acknowledge recovery" on the "Reconcile before retrying" card and choose "Retry" on the
repository notice.

If the selection is still refused after the acknowledgement and the refusal's `blockedBy` is
`runtime-slot-held`, Keiko could not prove that the run's processes ended. Neither "Acknowledge
recovery" nor "Stop run" frees that slot, because Keiko will not hand a repository to a new run while
an old process might still write into it. Quit Keiko and start it again, then acknowledge the
recovery as above if the card shows it once more. Do not delete Keiko's state folder or reinstall to get past this. It clears the
block only because it discards the run's record together with every repository registration, Coding
History and chat.

---

## Every edit is refused as out of scope, or every verification fails without a reason

| Field             | Value                                                                                           |
| ----------------- | ----------------------------------------------------------------------------------------------- |
| Severity          | High                                                                                            |
| Surface           | Local UI / Workspace                                                                            |
| Stable identifier | `workspace-boundary-escape`, `WORKSPACE_TRUST_REQUIRED`, `PROJECT_NOT_FOUND`, `no-tool-calling` |

**Symptom**

The run starts, the agent reads the workspace and asks for the edit approval, and after "Approve
once" the timeline shows `keiko_changeset_edit · Failed`; the agent submits the same change again.
Or the edit lands but `keiko_verification · Failed` follows every approval and the agent reports
that the test runner returned `WORKSPACE_TRUST_REQUIRED` or `PROJECT_NOT_FOUND`. Before either, the
Model source chip may read "Keiko Gateway — Unavailable" with the setup note "Model source
unavailable." although the gateway is configured.

Before 2026-09-03 all three surfaced without a reason: the model received a bare `failed`, the
editor audit feed (`GET /api/editor/agent/audit`) carried `disposition: "denied", denyReason:
"workspace-boundary-escape"`, and the activity log carried nothing at all.

**Root Cause**

Managed task worktrees live below the state directory's always-denied segment
(`~/.keiko/ui/task-workspaces/…`, `.keiko/dev/ui/task-workspaces/…` in the dev lane). Three
consumers re-admitted that root with the user-workspace rules instead of asking whether a path
stays inside it: the editor-agent path boundary refused every edit as an escape, and the
verification runner treated the worktree as an ordinary project — without a project row it answered
`PROJECT_NOT_FOUND`, and with the row production registers at provisioning it took package-script
trust from the worktree's own record (derived once at provisioning, never on a later activation) and
answered `WORKSPACE_TRUST_REQUIRED` instead of asking the repository it was bound from. Separately,
a gateway capability saved before tool-calling verification existed is downgraded to
`toolCalling: false` until a readiness check records a fresh verification, and the Coding Workbench
did not name that reason.

**Diagnostic Steps**

1. Activity log: `op: "coding-runtime.editor-changeset"` with `diagnosticSummary:
"edit-refused"` and `errorKind` set to the editor conflict code, or `op:
"coding-runtime.verification"` with `"verification-refused"` and `errorKind` set to the runner
   code (`WORKSPACE_TRUST_REQUIRED`, `PROJECT_NOT_FOUND`, `NO_RUNNABLE_STEPS`). Both carry the run
   id as `correlationId`. For `WORKSPACE_TRUST_REQUIRED`, the runner's own line on the same
   correlation id — `op: "editor.verification.execute"`, `state: "refused"` — names WHY in
   `trustRefusal` (since 2026-09-10): `repository-not-trusted` (the bound repository holds no
   current grant), `worktree-manifest-drift` (the repository is trusted, but the run rewrote the
   worktree's `package.json`), `root-not-trusted` (an ordinary root without a grant) or
   `decision-failed` (an unreadable manifest or trust store; fails closed).
2. `GET /api/editor/agent/audit` lists the refused `applyChangeset` with its `denyReason` or
   `conflictCode`.
3. `GET /api/coding-sidecar/gateway/profile` answers `{ "status": "unavailable", "reason":
"no-tool-calling" }` when no chat model has passed Keiko's forced tool-call probe, or when the
   probe refuted it; the Coding Workbench setup card and the source card now print that reason. A
   proof that passed and then aged out is not this case: since 1.1.9 the profile read renews it
   itself (see "Coding Workbench finds no coding model after a restart the day after setup" in
   [`litellm-production-gateway.md`](litellm-production-gateway.md)).

**Resolution**

Update to a build that contains the 2026-09-03 repair; nothing has to be migrated. For the gateway
reason, open Settings → Models, run the readiness check for the chat model and apply the verified
values; the Coding Workbench re-reads its source without a reload.

For `WORKSPACE_TRUST_REQUIRED`, grant workspace script trust to the repository the task workspace
was bound from. Two surfaces do it:

- **Settings → Security → Workspace Trust → "Open Workspace Trust"**, then "Trust" on the
  repository's row in the panel that opens and confirm in the "Trust this workspace?" dialog. The
  panel lists every registered workspace root, so this is the surface to use when the repository is
  not the one currently open.
- The editor's verification panel, for the root the editor is already on.

Since 2026-09-10 the repository a task workspace was bound from is registered as a project when the
workspace is provisioned, so it appears in the Workspace Trust panel and in the Coding Workbench
header as soon as it needs a decision. Before that it was never registered, and on a fresh
installation the trust surfaces had no row for it at all: verification was refused and no surface
could offer the grant. Registration is not a grant — the repository stays restricted until the
operator allows it.

The grant is recorded for the REPOSITORY root, and a task worktree runs its scripts under that grant
only while the worktree's `package.json` is byte-identical to the repository's. That is what the
grant is bound to (ADR-0147 D3), and a governed run may edit `package.json` inside its own worktree:
the runner compares the two manifests before every verification and answers
`WORKSPACE_TRUST_REQUIRED` with `trustRefusal: "worktree-manifest-drift"` when they differ, rather
than spawning a rewritten script under a decision the human made about different bytes. Re-granting
the repository does not clear this — the repository is still trusted, for its own bytes. Since
2026-09-10 the exit is a second, explicit decision about the worktree: the Coding Workbench header
shows "Allow package scripts for verification" with the drift notice as soon as the runner's own
decision for the run's worktree is approval-required, and that action records a grant for the
WORKTREE root, bound to the rewritten manifest. The model is told the same in the tool result
(`guidance`): the decision is the operator's, and verification is not to be retried before it. A
grant merely derived from the repository never serves as that exit, so revoking the repository still
stops every worktree that only inherited its grant; a further rewrite after the worktree grant
invalidates it again. An unreadable manifest on either side fails closed the same way.

---

## Binding a trusted repository fails with "The workspace could not be bound", every time

| Field             | Value                                                                |
| ----------------- | -------------------------------------------------------------------- |
| Severity          | High                                                                 |
| Surface           | Local UI / Coding Workbench setup                                    |
| Stable identifier | `PROVISIONING_FAILED`, `task-workspace.lifecycle`, `PathDeniedError` |

**Symptom**

"Bind workspace" fails within a second for a repository whose workspace trust was granted. Before
2026-09-10 the setup card said "The workspace could not be bound. Review the repository path and
target branch." although both were accepted; it now says that Keiko could not create the managed
task workspace. The repository shows a `keiko/task/…` branch that was created and no worktree for
it: `git worktree add` succeeded and the worktree was rolled back again. A repository without a
trust grant binds fine, which is what made the failure look like a repository problem.

**Root Cause**

Managed task worktrees live below the state directory's always-denied segment
(`~/.keiko/ui/task-workspaces/…`; `.keiko/dev/ui/task-workspaces/…` in the dev lane). When the
repository is trusted, provisioning derives the worktree's own package-script trust from the
repository's grant (ADR-0147). That derivation resolved the worktree's canonical root through the
user-workspace root rules (`detectWorkspaceAt`), which refuse any root below `.keiko`; the refusal
(`PathDeniedError`) surfaced as `PROVISIONING_FAILED` after the worktree had been created, and the
settled `task-workspace.lifecycle` line carried only that code — the cause chain the rethrow path
would have logged was suppressed as a duplicate, so the log named no cause. The 2026-09-03 repair
had corrected the same re-admission for the editor-agent boundary and the verification runner;
script trust was the remaining consumer.

**Diagnostic Steps**

1. Activity log: `op: "task-workspace.lifecycle"` with `extra.operation: "provision"`,
   `extra.outcome: "failed"`, `errorKind: "PROVISIONING_FAILED"`, and — since 2026-09-10 —
   `extra.causeChain` naming the failing class (`PathDeniedError` for this defect) plus the Keiko
   frames of the failing call, all under the bind request's `correlationId`.
2. `git -C <repository> branch --list 'keiko/task/*'` lists the task branch while
   `git worktree list` shows no worktree for it.
3. Settings → Security → Workspace Trust lists the repository as "Trusted workspace"; an untrusted
   copy of the same repository binds successfully.

**Resolution**

Update to a build that contains the 2026-09-10 repair: the script-trust service is composed with
the managed root and resolves a registered project below it as its own workspace root, exactly as
the other managed-root consumers do. Nothing has to be migrated; delete the leftover
`keiko/task/…` branch (or let the next bind reuse it — the branch name is deterministic per issue)
and bind again. If the failure persists, the new `causeChain` on the lifecycle line names the actual
cause.

---

## "Start coding run" fails immediately with `CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED`

| Field             | Value                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------- |
| Severity          | High                                                                                                          |
| Surface           | Local UI / Coding Workbench                                                                                   |
| Stable identifier | `authority-resolution-failed`, `git.runtime-identity`, `GitLazyFetchGuardUnsupportedError`, `PathDeniedError` |

**Symptom**

The workspace binds, the composer is ready, and "Start coding run" answers within a second with
"The requested runtime action failed (CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED)" and a support id.
Nothing was launched. Before 2026-09-10 the support id led to a single `coding-runtime.operation.refused`
line and the run-scoped lines that held the cause carried a different correlation id.

**Root Cause**

Run start reads the repository identity of the managed task worktree through the keiko-tools Git
read lane. Every lane's spawn boundary resolves the command's working directory through the
user-workspace root rules with the plain filesystem port, which deny the state directory's `.keiko`
segment the worktree lives below (`~/.keiko/ui/task-workspaces/…`, `.keiko/dev/ui/task-workspaces/…`
in the dev lane) — so the read, and with it every other Git command inside the worktree, was refused
before spawn. The lazy-fetch guard's probes swallowed that refusal as "cannot rule out a promisor
remote" and then as an indeterminate version probe, reporting `GitLazyFetchGuardUnsupportedError`
for a guard that was never involved; the orchestrator mapped the unrecognised throw to
`authority-resolution-failed`. The server's managed-root prover (ADR-0005 D2) minted an owned-root
port for the worktree, but only the `WorkspaceInfo` projection reached the lanes.

**Diagnostic Steps**

1. Activity log, request correlation (the support id): `op: "coding-runtime.operation.refused"`,
   `extra.operation: "start"`, `extra.reason: "authority-resolution-failed"` and — since 2026-09-10 —
   `extra.runId` naming the run that was minted.
2. Activity log, that run id: `op: "git.runtime-identity"` with `state: "failed"`, the failing class
   in `errorClass` and its Keiko frames; then `op: "coding-runtime.start"` with
   `code: "stage=start:reason=launch-resolution"`. Since the repair the class is the boundary's own
   (`PathDeniedError`, `CommandDeniedError`), never a relabelled guard verdict.
3. `keiko support query --correlation-id <run id> --json` reconstructs the sequence; the request
   correlation alone reconstructs only the refusal.

**Resolution**

Update to a build that contains the 2026-09-10 repair: the prover binds the owned-root port to the
worktree's `WorkspaceInfo` and the spawn boundary resolves through it, so every Git lane runs under
the root's own authority. Nothing has to be migrated; start the run again.

---

## A run fails at once because the repository holds Keiko's own runtime

| Field             | Value                                                 |
| ----------------- | ----------------------------------------------------- |
| Severity          | Medium                                                |
| Surface           | Local UI / Coding Workbench                           |
| Stable identifier | `workspace-contains-runtime`, `workspace-unqualified` |

**Symptom**

The run fails within seconds, before any model call, with "Keiko refused this repository because its
own coding runtime is stored inside it". Earlier builds showed `Failed. Failure: runtime-failed` and
"The coding run ended with an internal error" for the same cause, with the advice to start the task
again, which never helped.

**Root Cause**

The selected workspace holds the runtime's managed root. That is a Keiko checkout after
`npm run dev:start`, which stages the runtime at `.portable-sidecar-payloads`, or any folder above the
place Keiko is installed. A run must not be able to write to its own runtime, so the manager refuses
before anything spawns. The refusal is not configurable.

**Diagnostic Steps**

1. Activity log, the run id: `op: "coding-runtime.start"` with
   `code: "stage=start:reason=workspace-contains-runtime"`.
2. In a dev checkout, the same code appears on the `[keiko-server:diagnostic]` line of
   `.keiko/dev/dev-ui.log`.
3. `stage=start:reason=sidecar-unmanaged` is a different cause: the runtime's executable lies outside
   its own managed root, which points at a damaged payload rather than at the selected repository.

**Resolution**

Select another repository. To work on Keiko itself with Keiko, select a separate checkout or worktree
of it, not the one that ran `dev:start`. On Windows the Workbench runs a task only in a new worktree
(next section), which is a fresh checkout without the staged runtime, so this refusal does not occur
there.

---

## "Start coding run" is refused on Windows with `WORKSPACE_LOCATION_UNSUPPORTED` or `WORKSPACE_VOLUME_UNSUPPORTED`

| Field             | Value                                                                                          |
| ----------------- | ---------------------------------------------------------------------------------------------- |
| Severity          | Medium                                                                                         |
| Surface           | Local UI / Coding Workbench (Windows)                                                          |
| Stable identifier | `CODING_RUNTIME_WORKSPACE_LOCATION_UNSUPPORTED`, `CODING_RUNTIME_WORKSPACE_VOLUME_UNSUPPORTED` |

**Symptom**

The start is refused at once, before any run exists, with "On Windows, Keiko runs a coding task only
in a new worktree, not in your own checkout or folder" or with "Keiko keeps its worktrees on another
drive than Windows". An ordinary folder shows "On Windows, Keiko runs a coding task only in a new
worktree of a Git repository" under the repository selector. Earlier builds started the run in the
operator's checkout and failed it inside the runtime, typically with a `gateway-challenge` HTTP 500
or a `readiness-failed` handshake.

**Root Cause**

On Windows each run's process tree is confined in its own AppContainer, and the tree reads only what
Keiko grants it (ADR-0043 D18). Keiko grants a workspace only as a Keiko-managed worktree, through
that worktree's own capability, so a run in the operator's checkout or in an ordinary folder could
not read its workspace at all. The AppContainer also cannot resolve a path on another volume than
the one Windows runs from (`SystemDrive`, usually `C:`). Managed worktrees live in
`<stateDir>/task-workspaces`, so a state directory on another drive puts every worktree there. Both
starts are refused before anything spawns. Behind the Windows broker, readiness lists
`executionLocations: ["worktree"]`, so the Workbench preselects a new worktree and offers no other
location.

**Diagnostic Steps**

1. The start's 409 response carries the code and a Support ID.
2. Activity log, the run id: `op: "coding-runtime.start"` with
   `code: "stage=start:reason=launch-resolution:workspace-location-unsupported:local-checkout"` or
   `code: "stage=start:reason=launch-resolution:workspace-volume-unsupported:non-system-volume"`.
3. `GET /api/coding-workbench/runtime/readiness` reports `executionLocations: ["worktree"]` while
   the broker serves the runtime.

**Resolution**

- `WORKSPACE_LOCATION_UNSUPPORTED`: select a Git repository and keep "New local worktree" as the work
  location. An ordinary folder cannot run on Windows yet.
- `WORKSPACE_VOLUME_UNSUPPORTED`: set `KEIKO_STATE_DIR` to a folder on the Windows drive and restart
  Keiko. A development checkout on another drive (`npm run dev:start`) needs the same, for example
  `KEIKO_STATE_DIR=C:\Users\<you>\.keiko-dev`. The repository itself may stay on any drive: only the
  worktree Keiko creates for the task must be on the Windows drive.

---

## A follow-up on Windows fails within seconds with `runtime-reap-unproven`

| Field             | Value                                                               |
| ----------------- | ------------------------------------------------------------------- |
| Severity          | High                                                                |
| Surface           | Local server / Coding Workbench (Windows)                           |
| Stable identifier | `stage=start:reason=runtime-reap-unproven`, `RuntimeUnexpectedExit` |

**Symptom**

The first run of a task succeeds. The next one in the same task fails a few seconds after it starts,
before any model call, as `runtime-failed`. A further follow-up then starts fresh and succeeds, but
without the earlier conversation in the runtime.

**Root Cause**

A follow-up resumes the task's retained session: Keiko copies the retained database into the new
run's state directory. Builds before 2026-11-06 then replaced the copy's DACL with a protected
owner-only one. On Windows the runtime runs under its own per-tree SID, which reaches the state
directory only through an inheritable grant (ADR-0043 D18), and a protected file does not inherit
it. The runtime could not open its database and exited (ADR-0182).

**Diagnostic Steps**

1. Activity log, the run id: `coding-runtime.session-continuity` shows `action: "retain"`,
   `outcome: "retained"` on the previous run of the task.
2. The failed run has `runtime.confinement.spawned` with `backend: "windows-wfp"`, then
   `server.diagnostic.failure` with `diagnosticOperation: "coding-runtime.exit"` and
   `diagnosticErrorClass: "RuntimeUnexpectedExit"`, and no `coding-runtime.readiness.phase` line.
3. It ends with `code: "stage=start:reason=runtime-reap-unproven"`.

**Resolution**

Update Keiko. The run's state directory is now owner-private with inheritable entries, and the copy
is handed back to that inherited DACL, so it stays private and the tree's grant reaches it.

---

## Every run on one Windows machine fails `runtime-path-lookup-denied` before it is ready, with `EPERM` on `realpath`

**Symptom**

Runs are accepted and then end within seconds, before any model request. Every repository and every
model is affected, on this machine only. The Workbench says that Windows denied the protected coding
environment a folder lookup. Keiko 1.5.16 and earlier show the general `runtime-failed` message.

**Root Cause**

`EPERM` on `realpath` is a symptom: Windows refused a path lookup inside the run's AppContainer. One
known cause is a missing mount manager permission. OpenCode resolves its temporary directory at
startup, Windows answers that lookup through the mount manager, and stock Windows 11 lets
application containers query it. Some machines lack that permission (ADR-0043, "Mount manager
access"). Other missing file system permissions give the same three fields.

**Diagnostic Steps**

1. Read the run's timeline with `keiko support analyze`. Its `coding-runtime.exit` line carries
   `runtimeStartupFailure: filesystem-access-denied`, `runtimeStartupErrno: EPERM` and
   `runtimeStartupFsOperation: realpath`.
2. A different operation or errno is a different problem.
3. Compare repositories. A failure in only one repository points to that folder's permissions, not to
   the mount manager.
4. If every repository fails, the signature is consistent with the mount manager cause but does not
   prove it. The Activity Log records neither the path nor the device's permission, so only a check
   of that device's access entries on the machine confirms it.

**Resolution**

For the mount manager cause there is no setting in Keiko that repairs it yet. The fix is tracked in
[#4774](https://github.com/oscharko-dev/Keiko/issues/4774). Do not turn off Keiko's confinement.

## A run fails `runtime-failed` right after a long model turn, with `GATEWAY_MALFORMED_TOOL_CALL`

| Field             | Value                                                                                                          |
| ----------------- | -------------------------------------------------------------------------------------------------------------- |
| Severity          | High                                                                                                           |
| Surface           | Model gateway / Coding Workbench                                                                               |
| Stable identifier | `GATEWAY_MALFORMED_TOOL_CALL`, `gateway.tool-catalog.rejected`, `expired-compatibility`, `OpenCodeTurnFailure` |

**Symptom**

The run inspects the repository normally, then the first substantial edit step ends the run:
`Failed. Failure: runtime-failed` (`model-turn-failed` on builds that name the model-call cause of a
failed run, #3873), no workspace change. The activity log shows a gateway fetch of
several tens of seconds (`http.gateway.fetch.completed` with a large `durationMs`) followed by
`gateway.tool-catalog.rejected` with `reason: "invalid-arguments"` and
`catalogReason: "expired-compatibility"`, `gateway.chat.failed` with `GATEWAY_MALFORMED_TOOL_CALL`,
and the OpenCode turn failing terminally.

**Root Cause**

The per-request tool-catalog offer the sidecar gateway advertises to the model expired after a fixed
30 s (before 2026-09-10). A tool call whose generation took longer — a ~6k-token
`keiko_changeset_edit` call took 49 s — was bound against the expired offer when the response
arrived; the bridge classified that as a malformed tool call, which is not retryable, so the whole
chat completion failed and the runtime treated the turn as terminal.

**Diagnostic Steps**

1. Activity log, the chat's correlation id: `gateway.tool-catalog.projected` now carries
   `extra.offerRemainingMs`; compare it with the fetch's `durationMs`. A rejection whose
   `catalogReason` is `expired-compatibility` with a fetch longer than the remaining lifetime is this
   defect.
2. The run's correlation id: `coding-runtime.opencode-composition` (`OpenCodeTurnFailure`) and
   `coding-runtime.task-dispatch` (`reason=terminal-failed`) follow within milliseconds.

**Resolution**

Update to a build that contains the 2026-09-10 repair: the offer's lifetime is derived from the
request deadline the gateway enforces for the model (the provider's `timeoutMs`) plus a settlement
grace, so a legitimately long generation binds against a live offer. If an operator sets a very
short provider `timeoutMs`, that timeout — not the offer — bounds the turn, and the fetch is aborted
before any call could be bound.

## A run fails `runtime-failed` on its first large edit, with `OpenCodeHistoryFailure` and `event-unknown`

| Field             | Value                                                                                                                                                           |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Severity          | High                                                                                                                                                            |
| Surface           | Coding runtime / OpenCode sidecar                                                                                                                               |
| Stable identifier | `OpenCodeHistoryFailure`, `stage=sse-history-reconciliation:reason=event-unknown`, `safe-activity-dropped-validation-rejected`, `CodingRuntimeLifecycleFailure` |

**Symptom**

The run reads the workspace normally. Its first `keiko_changeset_edit` call — or any tool call whose
arguments run to tens of kilobytes — is followed within milliseconds by `Failed. Failure:
runtime-failed` and no workspace change. The activity log shows, under the run's correlation id,
several `coding-runtime.handshake` diagnostics with `errorKind: "OpenCodeHistoryFailure"` and a
`code` beginning `stage=sse-history-reconciliation:reason=event-unknown:eventSha256=…`, interleaved
with `coding-runtime.safe-activity` drops (`safe-activity-dropped-validation-rejected`), then
`coding-runtime.lifecycle` with `CodingRuntimeLifecycleFailure` and `coding-runtime.run.settled`
with `failureCode: "runtime-failed"`. An `edit-refused` line for the same call may precede them; it
is a consequence of the call, not the cause of the failure.

**Root Cause**

Keiko reconciles the sidecar's durable history (`POST /sync/history`) through a fail-closed gate:
an unreviewed row fails the whole pull, by design. Before 2026-09-10 that gate bounded every string
of a tool part at 4096 characters — the bound meant for metadata — including the call's arguments
(`state.input` on every status, and the raw argument text `state.raw` on the pending row). A
changeset patch may be 64 KiB by contract, so the sidecar's own record of a legitimate edit was
refused as an unknown event, the pull threw `opencode-history-invalid`, and the run ended. The
diagnostic named only the digest of the event type, so the refused row could not be identified from
the log.

**Diagnostic Steps**

1. `keiko support analyze <report.json> --correlation-id <exported-run-ref> --json`; locate the first
   `OpenCodeHistoryFailure`. Since 2026-09-10 its `code` names the refused row body-free:
   `:part=<type>:tool=<alias>:status=<pending|running|completed|error>:partBytes=<n>:gate=<gate>`.
   `gate=argument-bound` means the arguments exceeded the catalog ceilings (`TOOL_CATALOG_LIMITS`:
   256 KiB per call, 64 KiB per string, depth 16); `metadata-bound` a non-body field over 4096
   characters; `output-bound` a completed tool output over 64 KiB; `tool-unapproved` an upstream
   built-in tool; `part-type` a part type Keiko has not reviewed (typically a new OpenCode version).
2. A `code` ending `reason=transport-oversized:responseBudgetBytes=<n>` means one history pull
   exceeded the response budget derived from those ceilings (a burst of argument-bearing rows
   between two pulls); `transport-failed` and `transport-json-invalid` mean the sidecar's history
   endpoint did not answer with a JSON array.
3. On a log written before the repair (no `:part=` suffix), identify the event type by hashing
   candidates: the first 16 hex characters of SHA-256 over the type name equal `eventSha256`
   (`message.part.updated.1` hashes to `1505a599b1d917b2`).

**Resolution**

Update to a build that contains the 2026-09-10 repair: the arguments recorded in a tool part are
bounded by the catalog ceilings that admitted them at the gateway instead of the metadata bound, the
history response budget is derived from the same ceilings, and every history failure — refused row,
oversized pull, non-JSON answer — leaves a diagnostic naming its closed reason. A `part-type` or
`tool-unapproved` refusal after an OpenCode version change is a protocol review, never a bound to
raise.

## Every `keiko_verification` fails inside a managed worktree with `PathDeniedError` from the raw status reader

| Field             | Value                                                                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Severity          | High                                                                                                                                                    |
| Surface           | Coding runtime / Git delivery                                                                                                                           |
| Stable identifier | `coding-runtime.verification` with `errorKind: "PathDeniedError"`, `tool-catalog.invocation-settled` with `handler-failed` for `keiko.verification.run` |

**Symptom**

The run edits files successfully (`keiko_changeset_edit · Succeeded`, `coding-runtime.editor-mutation.settled`
with `state: "succeeded"`), then every `keiko_verification` fails within about a hundred milliseconds
and the agent re-issues it. The activity log shows `coding-runtime.verification` diagnostics with
`errorKind: "PathDeniedError"` whose frames run through `keiko-workspace/dist/realpath.js`,
`keiko-tools/dist/git-index-stat.js` and `keiko-tools/dist/git-raw-worktree-node.js`, each followed by
`tool-catalog.invocation-settled` with `status: "failed"`, `reason: "handler-failed"`. The same
refusal would follow for the first staging or editor diff of the run.

**Root Cause**

A managed task worktree lives below the state directory's always-denied `.keiko` segment. The git
commands of the raw status reader already resolved their working directory through the owned-root
port the managed prover binds to the run's `WorkspaceInfo` (the 2026-09-10 start-refusal repair), but
the reader's own filesystem helpers — the index stat comparator, the index write-time reader, the
stage-file reader and the index transaction — took a bare root string and resolved containment
through the plain node port, which re-admits the root under the user-workspace rules and refuses it.

**Diagnostic Steps**

1. `keiko support analyze <report.json> --correlation-id <exported-run-ref>`; the first
   `coding-runtime.verification` failure names the gate in its `frames`
   (`git-index-stat.js` → `indexStatMatches`, or `gitIndexTransaction.js` → `readGitStageFile`).
2. Confirm the worktree root lies below a `.keiko` segment (`task-workspace.lifecycle` lines carry the
   workspace id; the managed root is the state directory's `ui/task-workspaces`).
3. A failure with the same frames on a build that contains the repair means the run's
   `WorkspaceInfo` reached the reader without its binding: check the composition that built the
   `VerifiedCommitRunContext` for the run.

**Resolution**

Update to a build that contains the 2026-09-10 repair: every filesystem helper of the raw status
reader, the stage-file reader, the index transaction and the exact-file staging effect resolves
containment through the port bound to the workspace (`workspaceFsOf` in keiko-tools,
`runtimeWorkspaceFs` in the server's git delivery), while the plain port keeps refusing the same
root. No operator action is needed; the model's next verification succeeds.

## Every `keiko_verification` fails with `errorKind: "Error"` in a repository that tracks IDE metadata

| Field             | Value                                                                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Severity          | High                                                                                                                                        |
| Surface           | Coding runtime / Git delivery                                                                                                               |
| Stable identifier | `coding-runtime.verification` with `code: "git-raw-snapshot-incomplete"`, `GitRawWorktreeReadError`, `git.raw-status.denied-paths-excluded` |

**Symptom**

Edits apply, then every `keiko_verification` fails within about a hundred milliseconds and the
FILES panel of the run keeps saying the run has no workspace changes. The activity log shows
`coding-runtime.verification` diagnostics whose frames end in `git-raw-worktree-node.js` and
`verifiedCommitFacts.js`; before 2026-09-10 the line carried `errorKind: "Error"` and no reason,
since then it carries `errorKind: "GitRawWorktreeReadError"` with `code: "git-raw-snapshot-incomplete"`.
The repository tracks a path under a deny-listed segment — typically `.idea/` — or the run's
worktree contains one.

**Root Cause**

The raw status reader behind verification, commit facts, the run's git status and the editor diff
treated a deny-listed path (`.idea/**`, `.env`, `.keiko/**`, ...) like a path it could not represent
and marked the whole snapshot truncated; the commit-facts consumer then refused the snapshot as
incomplete. A deny-listed path is outside Keiko's governed content surface — never read, never
edited or staged by Keiko — so its presence says nothing about the snapshot's completeness.

**Diagnostic Steps**

1. `keiko support analyze <report.json> --correlation-id <exported-run-ref>`; the first
   `coding-runtime.verification` failure names `code: "git-raw-snapshot-incomplete"` (a real content
   or path-count budget overrun) or another closed code of the reader.
2. On a build with the repair, a `git.raw-status.denied-paths-excluded` line with
   `extra.deniedPathCount` records how many deny-listed paths each status or facts read skipped.
3. On a log written before the repair (`errorKind: "Error"`, no `code`), the frame
   `git-raw-worktree-node.js` followed by `verifiedCommitFacts.js` is this defect whenever the
   repository tracks a deny-listed path.

**Resolution**

Update to a build that contains the 2026-09-10 repair: deny-listed paths are excluded from the
listing and counted (`deniedPathCount` on the raw changes and the snapshot), never read and never
treated as incompleteness; `truncated` keeps its meaning for the path and content budgets and for
names the snapshot cannot represent. No repository change is needed; a repository is not required to
untrack its IDE metadata to be delivered by the Workbench.

## A run fails `runtime-failed` on its first turn after three `invalid-shape` rejections of one tool call

| Field             | Value                                                                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Severity          | High                                                                                                                                                               |
| Surface           | Model gateway / Coding Workbench                                                                                                                                   |
| Stable identifier | `gateway.tool-catalog.rejected` with `catalogReason: "invalid-shape"`, `gateway.tool-catalog.repair`, `gateway.retry.exhausted` with `GATEWAY_MALFORMED_TOOL_CALL` |

**Symptom**

The run starts, attaches the issue and ends within a minute: `Failed. Failure: runtime-failed`
(`model-turn-failed` on builds that name the model-call cause of a failed run, #3873). The activity
log shows, under one chat correlation id, `gateway.tool-catalog.rejected` with
`catalogReason: "invalid-shape"` three times, each followed by `gateway.tool-catalog.repair`
(`state: "scheduled"`, `correctionMessageCount: 1`) and `gateway.retry.scheduled`, then
`gateway.retry.exhausted` and `gateway.chat.failed` with `GATEWAY_MALFORMED_TOOL_CALL`,
`OpenCodeTurnFailure` and `RuntimeTaskDispatchFailure`. Typically the first call of the turn is
`keiko_repository_search`.

**Root Cause**

The managed-runtime dialect declares every property of a tool's schema required (the pinned
OpenCode runtime projects custom-tool arguments that way), so a `keiko_repository_search` call
without `caseSensitive`, `includeGlobs` or `excludeGlobs` is refused. The gateway's bounded repair
sent the model one correction that only said "match the advertised schema exactly"; a model that
had left the same properties out repeated the omission until the retry budget was spent. The
rejection line carried `invalid-shape` and nothing else, so the operator could not tell which
property had failed either.

**Diagnostic Steps**

1. `keiko support analyze <report.json> --correlation-id <exported-chat-ref>`. Since 2026-09-10 the
   `gateway.tool-catalog.rejected` line carries the schema's own account: `missingRequired` (schema
   property paths), `invalidPaths`, `missingRequiredCount`, `invalidPathCount` and
   `unexpectedPropertyCount` — declared names and counts only, never the arguments. The
   `gateway.tool-catalog.repair` line carries the three counts.
2. `missingRequired` naming `caseSensitive`, `excludeGlobs`, `includeGlobs` is this defect on a
   build without the repair; an `unexpectedPropertyCount` above zero means the model invented a
   property; `invalidPaths` names declared properties whose value broke a bound or pattern.
3. On a log written before the repair (no account on the line), three `invalid-shape` rejections of
   the same `canonicalToolId` inside one correlation id are the signature.

**Resolution**

Update to a build that contains the 2026-09-10 repair: the correction the model receives names the
missing required properties (and states that every declared property is required), the properties
whose value failed, and the number of undeclared properties to remove, so the first retry can
succeed. The schema itself is unchanged: its required list is the dialect's rule and is bound into
the H1 provenance record.

---

## A run fails with `delivery-not-evidenced`

| Field             | Value                                                               |
| ----------------- | ------------------------------------------------------------------- |
| Severity          | High                                                                |
| Surface           | Local server / Coding Workbench                                     |
| Stable identifier | `delivery-not-evidenced`, `coding-runtime.run.delivery-unevidenced` |

**Symptom**

A run started from an accepted GitHub issue ends as failed with `failureCode: "delivery-not-evidenced"`.
The timeline shows the model working and then stopping, and the task branch carries no new commit.
The activity log contains one `op: "coding-runtime.run.delivery-unevidenced"` warning on the run's
own correlation id, naming the issue number and reporting `hasVerifiedCommit: false` and
`hasDraftDelivery: false` next to `reportedOutcome: "succeeded"`.

**Root Cause**

This outcome is not the defect — it is the report of one. An issue-bound run is the product's
delivery flow, so it may not claim success on the strength of the model having stopped emitting tool
calls. The run settles `failed` unless durable server-owned evidence says something was delivered: a
SUCCESSFUL verified-commit receipt, or a draft delivery record in a phase that means an artifact
exists. A record of an ATTEMPT — a commit proposal refused because nothing had been verified, a push
still awaiting approval, a delivery in recovery — is deliberately not evidence.

The real cause is always earlier in the same timeline: the run was blocked and stopped instead of
delivering. Ad-hoc runs are exempt, because one legitimately ends with no commit.

**Diagnostic Steps**

1. Reconstruct the run's timeline and read it from the beginning, not from the end.

   ```bash
   keiko support analyze <report.json> --correlation-id <exported-run-ref> --json
   ```

2. Look for the last blocking refusal before the run stopped. The two that end a run this way are a
   verification refused for want of package-script trust (`op: "editor.verification.execute"` with
   `state: "refused"` and `reason: "WORKSPACE_TRUST_REQUIRED"`, carrying a `trustRefusal`) and a
   commit proposal refused (`status: "verification-failed"`).
3. Check whether a decision was waiting on the operator. Two lines describe one wait from its two
   ends: the run's own `op: "coding-runtime.run.operator-decision"` (`state: "waiting"` when the
   run paused for it, `state: "settled"` with `outcome` from the auxiliary vocabulary —
   `accepted`, `stopped`, `limit-reached`, `unavailable` — when the run resumed), and the
   verification tool's `op: "coding-runtime.operator-decision"` (`state: "settled"` with `reason`
   `granted`, `cancelled`, `expired` or `unavailable`, plus the wait ceiling it used). A tool line
   with `reason: "expired"` and no run line at all means the run never paused — the ask did not
   reach it — and that is the defect to chase first.
4. If neither appears, the run was blocked by something else and this entry is the wrong one — the
   `delivery-unevidenced` line only reports that nothing was delivered, never why.

**Resolution**

Resolve the blocker the timeline names and start the run again; there is nothing to repair in the
run that already failed. For a trust refusal, see the entry below. Do not treat the failure code as
the problem: a run that reports this has told the truth about delivering nothing, and suppressing it
would restore the false green it replaced.

---

## A run fails on one of its bounds or on a failed model call

| Field             | Value                                                                                              |
| ----------------- | -------------------------------------------------------------------------------------------------- |
| Severity          | Medium                                                                                             |
| Surface           | Coding Workbench / coding sidecar gateway                                                          |
| Stable identifier | `coding-runtime.run.settled` with `failureBasis`, `coding-sidecar.gateway.turn-failed`, `rejected` |

**Symptom**

A run ends as failed, and the Workbench names why instead of "The coding run ended with an internal
error": the run's time limit is used up (`envelope-duration-exhausted`), the model used its whole output budget again after a repair
attempt (`output-exhausted-repeated`) or the gateway ended one step at its output bound
(`output-limit-reached`), the model provider could not be reached or stopped answering
(`provider-unavailable`), or the last model step failed for the reason the failed step above it
names (`model-turn-failed`). The run's `coding-runtime.run.settled` line carries the same
`failureCode`, a `failureBasis` and, when one is on record, the `modelCallFailure` of the run's last
failed model call. A run that was stopped settles `cancelled` and reads "This run was stopped"; the
Workbench does not say who stopped it, because the operator's Stop and a Keiko shutdown (an update,
a restart, a machine shutdown) settle identically. A `coding-runtime.run.shutdown` line under the
run's correlation names a shutdown.

**Root Cause**

The failed turn ended on one of the run's bounds or on a model call, not on a Keiko fault (#3873,
F9; runs `run-65084062444586162471229658028402064666` and
`run-272120967981827964065820685403290179367`). `failureBasis` names the fact the cause came from:

- `envelope-duration` — the run's Authority Envelope ran out of time (`maxRuntimeMs` after minting,
  or its `expiresAt`). A model call in flight at that moment ends with
  `coding-sidecar.gateway.outcome outcome=cancelled cancellationCause=run-stopped`; a call started
  after it is refused. The same cause names a call the run's CI-repair budget refused for its own
  `deadline-exhausted`, which counts the same `maxRuntimeMs` over the repair.
- `model-call-failure` — the coding sidecar gateway reported the run's most recent model call as
  failed, and no later call of the run was answered. `stream-incomplete` (a timeout, a refused or
  dropped connection, a stream that broke before the answer completed or carried a damaged data line,
  which the gateway logs as `errorKind=validation-failed`) settles
  `provider-unavailable`, and so does `provider-failed` when the gateway also found that the provider
  could not serve the call — a retryable provider status (408, 429, 5xx), a rate limit or an open
  breaker that outlasted the gateway's outage window; that call's
  `coding-sidecar.gateway.turn-failed` line carries `providerUnavailable: true`, and the settled line
  names `modelCallFailure: provider-failed` beside `failureCode: provider-unavailable`.
  `output-exhausted`, which ends a run only after the gateway's steered repair or the runtime's
  retries exhausted the budget again, settles `output-exhausted-repeated`. A call the gateway itself
  cut at its output bound (a reasoning or answer stream past its byte bound, or a finished answer past
  the budget; its `coding-sidecar.gateway.outcome` line carries `outcome: output-limit` and `limit`)
  is also kept as the run's last failed model call, published as an `output-exhausted` turn failure,
  and settles `output-limit-reached`; no repair ran first (a finished answer that still exceeds the
  budget after the gateway's repair ran settles `output-exhausted-repeated`). Every other cause,
  including a `provider-failed` without that fact (a 4xx rejection, a refused credential, a
  configuration or egress refusal), settles `model-turn-failed`.
- `no-model-call-failure` — nothing on the bound or model-call path explains the failure; the run
  settles `runtime-failed`: the runtime crashed or failed internally.

Keiko does not cap a run's prompt tokens (owner decision 2026-11-11, ADR-0137 D2); a run stored
before that decision may still read `prompt-allowance-exhausted`, which no current run produces.

A CI repair's budget refuses a model call before the authority is asked, and a refusal names no limit
of the run unless it is the repair's own runtime limit (#3873 review): a repair
out of failed attempts (`attempt-budget-exhausted`), a withdrawn authority (`authority-denied`), a
failed or full store (`storage-unavailable`, `storage-capacity`), a binding or clock fault
(`invalid-binding`, `clock-drift`) and the rest settle `model-turn-failed` with
`modelCallFailure: turn-rejected`, because no run setting can lift them. The closed reason is on the `git.ci-repair.budget` line of the refused call.

A run that settles `provider-unavailable` on a `provider-failed` call still shows "The model provider
rejected this turn" on its last failed step: the per-turn wording names the gateway's answer, while
the run's own cause names the outage.

**Diagnostic Steps**

1. Reconstruct the run and read the `coding-runtime.run.settled` line's `failureCode`,
   `failureBasis` and `modelCallFailure`.

   ```bash
   keiko support analyze <report.json> --correlation-id <exported-run-ref> --json
   ```

2. For `envelope-duration`, compare the settled line's `wallDurationMs` with the envelope's duration
   (`maxRuntimeMs` on `coding-runtime.authority.minted`, where the composition reports it).
   A CI repair whose own limit ran out while the envelope still had time settles the same cause;
   the `git.ci-repair.budget` line of the next step then carries `reason: deadline-exhausted`.
3. For a call the run's CI-repair budget refused, read the `git.ci-repair.budget` line with
   `phase: prompt-admission` and `status: blocked` under the run's correlation: its `reason` is the
   closed reason the budget refused with (`deadline-exhausted`, `attempt-budget-exhausted`,
   `authority-denied`, `storage-unavailable`, ...). A check that refused the call and a
   charge that refused it after the authority admitted it write the same line.
4. For `model-call-failure`, the last `coding-sidecar.gateway.turn-failed` line before the settlement
   names the cause (`failureCode`), whether the provider could not serve the call
   (`providerUnavailable`) and whether the runtime could retry it (`runtimeRetry`); a
   `gateway.retry.exhausted` or `gateway.circuit.wait outcome=budget-refused` under the same chat
   correlation shows an outage that outlasted the window.

**Resolution**

- `envelope-duration-exhausted`: start the task again as a new run, which gets a fresh time limit and
  the changes already in the task workspace, or split the task. Where slow models make tasks of this
  size routine, an operator lengthens the envelope duration before starting the server (see the
  operator runbook). When the `git.ci-repair.budget` line of the refused call says
  `deadline-exhausted`, the limit that ran out is the repair's own: it is kept per pull request and
  task, a new run inherits it and a longer setting does not extend it, so repair that pull request's
  failing check by hand, or start the task for a new pull request.
- `output-limit-reached`: start the task again or split it into smaller steps; if it repeats, choose
  another model or have the gateway declare a larger `max_output_tokens` for it.
- `output-exhausted-repeated`: have the gateway declare a larger `max_output_tokens` for the model, or
  choose a model with a smaller reasoning share, then start the task again.
- `provider-unavailable`: check the model gateway's and the model server's health, then start the
  task again. Where peak overloads last longer than thirty minutes, raise the gateway configuration's
  `codingOutageWindowMs` (see the LiteLLM production gateway entry).
- `model-turn-failed`: follow the failed step's own sentence (provider configuration, the model's
  output budget, a rephrased task or another model), then start the task again.

---

## A run pauses and waits for package-script trust

| Field             | Value                                                              |
| ----------------- | ------------------------------------------------------------------ |
| Severity          | High                                                               |
| Surface           | Local server / Coding Workbench                                    |
| Stable identifier | `WORKSPACE_TRUST_REQUIRED`, `coding-runtime.run.operator-decision` |

**Symptom**

A run stops mid-work and the Workbench reports it as paused. The header shows a notice saying the
run needs this workspace's package scripts allowed, with one action. The Resume control is not
offered. The activity log carries `op: "coding-runtime.run.operator-decision"` with
`state: "waiting"` and `decision: "workspace-script-trust"`.

**Root Cause**

The run tried to verify its work, and the verification runner refused because it holds no
package-script grant for the workspace's CURRENT `package.json` bytes. A repository's standing grant
covers a managed worktree only while that manifest is byte-identical to the repository's, so a run
that adds a dependency or a script legitimately falls outside it and needs a fresh human decision
for the rewritten manifest.

Only a local human can make that decision. It is not an Authority Envelope approval. In
`governed-assist` and `supervised-coding` it is asked for every rewritten manifest. In
`autonomous-delivery` (owner decision, 2026-09-10) a manifest the run's OWN governed effect left
behind is admitted under the repository's standing grant — the run never pauses for its own edits,
and the log shows `op: "workspace-script-trust.run-manifest-admitted"` after each completed edit or
command and `trustBasis: "run-manifest"` on the runner's `selected` line. A Full-access run that
pauses here therefore means one of two things: the repository was never trusted
(`trustRefusal: "repository-not-trusted"`), or the manifest changed outside the run's governed
effects since the last admission (`worktree-manifest-drift` with no admission line preceding it —
another process or the operator's editor wrote it).

**Diagnostic Steps**

1. Confirm which refusal the runner issued: `op: "editor.verification.execute"` with
   `state: "refused"`, `reason: "WORKSPACE_TRUST_REQUIRED"` and a `trustRefusal` naming the case
   (`worktree-manifest-drift` for a rewritten manifest, `repository-not-trusted` when the repository
   was never allowed at all).
2. Read the wait from both ends. The tool's `coding-runtime.operator-decision` line settles with
   `reason: "granted"` when the operator decided in time and `reason: "expired"` when the grace
   window closed first; the run's `coding-runtime.run.operator-decision` lines show `state:
"waiting"` while the run was paused for it and `state: "settled"` with `outcome: "accepted"` or
   `"limit-reached"` when it resumed. If the tool line exists and the run lines do not, the run was
   never told — see the delivery entry above.
3. A run that shows `expired` here will usually also show `delivery-not-evidenced` at the end. That
   is the same story told twice, not two faults.

**Resolution**

Allow the scripts from the notice in the Coding Workbench header. The decision is recorded for
exactly the manifest bytes in front of you, and the run continues by itself.

The grace window is bounded by the governed tool invocation's own lifetime, so a decision made long
after the run paused arrives too late for that verification attempt. Start the run again once the
grant is recorded; it will not need the decision a second time unless the manifest changes again.

Never widen the boundary to avoid the prompt. Granting trust for a manifest you have not looked at
defeats the only control standing between a rewritten `package.json` and arbitrary code running on
the machine.

---

## A Git or delivery tool call fails with `repository-required`

| Field             | Value                                                                |
| ----------------- | -------------------------------------------------------------------- |
| Severity          | Low                                                                  |
| Surface           | Local server / Coding Workbench                                      |
| Stable identifier | `repository-required`, `coding-runtime.tool-result`, `workspaceKind` |

**Symptom**

The run edits files and verifies, but every `keiko_git_*`, `keiko_pull_request` or `keiko_ci_status`
call fails with `repository-required` and the activity log carries `op: "coding-runtime.tool-result"`
with `state: "refused"` and `reason: "repository-required"` under the run's correlation id.

**Root Cause**

The run's workspace is an ordinary folder that is not a Git repository (a folder workspace,
`workspaceKind: "folder"`; its `task-workspace.lifecycle` activation line carries
`workspaceKind: "folder"`). The Workbench works there without a branch, but repository delivery needs a
repository. This is expected, not a fault.

**Diagnostic Steps**

1. Find the run's refusal lines: `keiko support query --correlation-id <run-id> --json` and filter
   `op: "coding-runtime.tool-result"`.
2. Confirm the folder is not a repository: it has no `.git` entry.

**Resolution**

Initialize or clone a repository outside the Workbench and select it as a repository to use delivery;
otherwise keep working in the folder with edits, commands and verification.

---

## A stage proposal is blocked with `selection-unreviewed`, or a Git tool call fails with `git-execution-failed`

| Field             | Value                                                                                        |
| ----------------- | -------------------------------------------------------------------------------------------- |
| Severity          | High                                                                                         |
| Surface           | Local server / Coding Workbench                                                              |
| Stable identifier | `selection-unreviewed`, `git-proposal-unknown`, `git-execution-failed`, `git.runtime-action` |

**Symptom**

A run that has just passed verification asks to stage its changes and does not deliver. The activity
log carries `op: "git.runtime-action"` with `phase: "stage-propose"` on the run's correlation id and
one of three shapes: `state: "blocked"` with `reason: "selection-unreviewed"` (or `buffers-dirty`,
`proposal-limit`) and the request's `requestedCount` (a refusal before any expansion carries no `pathCount`); `state: "refused"` with a `reason` naming the
condition (`guard-rejected`, `signal-aborted`, `run-not-live`, `mode-unavailable`,
`proposal-unknown`); or `state: "failed"` at warn level with `errorKind: "internal"`, the thrown
class and, when the helper threw a closed literal, its `code` (for example
`git-raw-snapshot-incomplete`). The model sees the same fact: a completed stage result with the
blocked reason and a fixed recovery instruction, or a failed tool call with `git-proposal-unknown`
or `git-execution-failed`.

Before 2026-09-10 every one of these surfaced as `state: "unavailable"` and reached the model as
`git-authority-revoked`. A model told that stops delivering, and the run ends `delivery-not-evidenced`
(see the entry above) with no line saying why staging was refused.

**Root Cause**

The runtime Git service admits a stage selection against Git's own change list: every requested path
must be an exact file path the list names as a pending change (or as fully staged already), or a
directory (`"."` for the whole workspace) with at least one pending change below it, which expands to
those files (U-28; `pathCount` on the line is the expanded file count). A path that is unchanged,
absent or in conflict, a directory with no pending change, a selection hidden behind a truncated
change list, or one above 10,000 files refuses the whole selection as `selection-unreviewed`. Until run 13 the admission check reused the
model-facing diff reader instead and refused whenever that reader had truncated its response — a
byte budget for a response, not a property of the selection — so eight ordinary files could not be
staged at all.

`buffers-dirty` means an editor session holds unsaved content for the workspace; `proposal-limit`
means 64 stage proposals are already open. `git-proposal-unknown` is a redemption of an id the
service does not hold (never proposed, already redeemed, or expired after five minutes).
`git-execution-failed` is a Git read or stage helper that threw — the failure line names it.

**Diagnostic Steps**

1. Reconstruct the run's timeline and find the `stage-propose` line(s):

   ```bash
   keiko support analyze <report.json> --correlation-id <exported-run-ref> --json
   ```

2. `state: "blocked"`: read the `reason`. For `selection-unreviewed`, compare the request's
   `pathCount` with the preceding `git.runtime-action` `status` line's `fileCount` and check whether
   the model requested directories or paths outside the change list; the model's own next call
   should be a `keiko_git_status` read, as its guidance says.
3. `state: "refused"`: the `reason` is the condition that closed the request. `guard-rejected` and
   `signal-aborted` point at the run's authority or a cancelled tool call, `run-not-live` at a call
   that arrived after the run settled (the line then carries the unknown correlation id),
   `proposal-unknown` at a stale id.
4. `state: "failed"`: read `errorClass`, `code` and the dist-anchored `frames`. A
   `git-raw-snapshot-incomplete` code means the worktree scan exceeded its content budget and no
   Git operation can complete until the change set shrinks.

**Resolution**

None of these outcomes needs repair in the run that reported them; each names the next step. A
selection the model can correct (`selection-unreviewed`, `proposal-unknown`) continues on the
model's next call. `buffers-dirty` is settled by saving or discarding the editor session's changes.
A `failed` line with a closed code is a defect in the named helper or a repository the bounds do not
fit; file it with the timeline. Do not widen the admission rule to admit a path the change list does
not name: the candidate digest binds exactly the bytes reviewed, and a directory or an unlisted path
would stage content nobody reviewed.

---

## A run fails with `edits-blocked` or `edit-retries-exhausted`

| Field             | Value                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| Severity          | Medium                                                                                            |
| Surface           | Local server / Coding Workbench                                                                   |
| Stable identifier | `edits-blocked`, `edit-retries-exhausted`, `coding-runtime.run.refusal-escalated`, `failureBasis` |

**Symptom**

A run ends as failed and the Workbench says Keiko stopped it because its edits were refused several
times in a row. Before #3873 such a run never ended on its own: in the live Gemma qualification a
run whose workspace had no connected Workbench logged eleven `coding-runtime.edit.refused
reasonCode=NO_ACTIVE_SESSION` lines until the operator stopped it.

**Root Cause**

The run's orchestration counts each run's governed edit refusals since its last applied edit,
whatever their closed reason codes: a model that alternates two refusals is bounded exactly like one
that repeats one. Reads, searches and other tool calls between two refused edits do not interrupt the
streak; an applied edit ends it; a human's rejection of a change in its review never counts
(ADR-0124 D6), nor does an edit whose preparation was cancelled, nor a refusal that lands while the
run is paused. When a bound is met the run writes one `coding-runtime.run.refusal-escalated` line and
settles `failed` (ADR-0137 D3):

- `edits-blocked` — three refusals in the streak that the model cannot repair by changing its edit:
  no connected Workbench editor (`NO_ACTIVE_SESSION`, `NO_ACTIVE_BRIDGE`), lost workspace access, a
  denied path or policy (`OUT_OF_SCOPE`, `POLICY_DENIED`, `APPROVAL_REQUIRED`), an editor buffer only
  the operator can save (`DIRTY`), an editor or transport fault, and an edit the edit port refused
  while preparing it (`EDIT_PREPARE_FAILED`) because the workspace or its guard no longer held, no
  editor context or mutation lease could be had, or the governed read of a file the edit names did not
  answer (a file that is not text or is too large, a denied path, an unavailable workspace).
- `edit-retries-exhausted` — fifteen refusals of any kind in the streak (six until the 2026-11-24
  owner decision): edits that do not apply
  (`INVALID_EDITS`), a stale base (`CONTENT_HASH_MISMATCH`, `VERSION_MISMATCH`), a missing
  precondition, an invalid changeset (`EDIT_PREPARE_FAILED` with the cause `changeset-invalid`), or a
  refusal without a closed code (`UNCLASSIFIED`), alone or mixed with the unrepairable ones above.

**Diagnostic Steps**

1. Reconstruct the run and read its `coding-runtime.run.refusal-escalated` line: `reasonCode` is the
   latest refusal's code; `refusalClass` (`unrepairable` or `repairable`), `consecutiveCount` and
   `bound` describe the count that met its bound; `refusalCount` and `unrepairableCount` give both
   counts of the streak, so a mixed run shows how it mixed; `prepareCause` and `readReason` name why
   a preparation refusal counted as it did.

   ```bash
   keiko support analyze <report.json> --correlation-id <exported-run-ref> --json
   ```

2. The `coding-runtime.run.settled` line repeats the cause: `failureCode`, `failureBasis`
   (`refusal-escalation`) and `refusalReasonCode`.
3. The `coding-runtime.edit.refused` lines before the escalation show each refused edit; for
   `EDIT_PREPARE_FAILED` their `prepareCause` names which preparation step refused.
4. For `prepareCause` `replacement-read-failed` with `readReason` `denied`, the
   `coding-runtime.workspace-read` line of that edit (same correlation, `state: failed`) carries the
   walk's `absence` verdict, which tells a link, a mount, an unreadable directory and a path that is
   already there apart; the resolution below reads it.

**Resolution**

- `edits-blocked` with `NO_ACTIVE_SESSION` or `NO_ACTIVE_BRIDGE`: edits are applied through the live
  Coding Workbench editor in the browser. Keep the Workbench open for the run's workspace — a run
  started over the API needs one too — then start the task again; the changes already made stay in
  the task workspace.
- `edits-blocked` with a policy or authority reason: the edit targets a path or action the run may
  not change. Adjust the task, or start it in a workspace where the path is permitted.
- `edits-blocked` with `EDIT_PREPARE_FAILED`: read `prepareCause` and `readReason`. With
  `replacement-read-failed`, a file the edit names cannot be read as text (`not-text`, `too-large`),
  is protected (`preflight-refused`, or `denied` when the path is denied by policy or its chain holds
  a link, a file used as a directory or another device) or its workspace did not answer: leave that
  file out of the task, or edit it yourself. A new file or a rename target that does not exist yet is
  not a failure: it reads as absent (`not-found`, the `absent` state on its
  `coding-runtime.workspace-read` line). Builds before F27 (#3876) refused it as `denied`, because
  the native read helper cannot tell a missing path from a refused one. A `denied` the server
  refined from the helper's refusal carries the walk's closed verdict as `absence` on that
  `coding-runtime.workspace-read` line (`failed` state, `purpose: edit-materialization`), which says
  which of the possible causes it was (#3873 review): `exists` (the path is already there: read it
  and edit it instead of creating it), `link` (a component of the path is a link, a dangling one at
  the final component included: create the file at its real location), `not-directory` (a file is
  used as a directory), `foreign-device` (a directory in the chain is another device, such as a bind
  mount: create the file elsewhere or keep the task out of that mount), `probe-failed` (the server
  could not inspect a directory in the chain, for example one without the search permission or an
  I/O error: fix the directory's permissions or the disk), `root-unusable` (the task workspace's own
  root is not a usable directory: start the task again) or `aborted` (the run was stopped or timed
  out while the path was checked). The word never carries the path or the system's error text, and a
  denial that carries no `absence` (the always-on deny list, `preflight-refused`) was decided before
  the filesystem was touched. With `workspace-access-lost`,
  `guard-denied`, `binding-unavailable`, `editor-context-unavailable` or `lease-unavailable`, the
  run's workspace or authority no longer held while the edit was prepared: start the task again.
- `edit-retries-exhausted`: the model could not produce an edit that applies, or kept alternating
  between edits that do not apply and stale re-reads. Start the task again, rephrase or split it, or
  choose another model.

The bounds are fixed and deliberately small: each refused attempt resends the run's growing context to
the model, so a run that loops on a refusal spends tokens and time on nothing (ADR-0137).

# ADR-0187: Run-scoped Coding Workbench runtime

- Status: Accepted
- Date: 2026-12-12
- Issues: #4681, #4682

## Context

The owner decided on 2026-12-12 that up to `KEIKO_PARALLEL_SESSION_LIMIT` Chats and Coding
Workbenches may be open at once. The default is 5 and the maximum is 16. The long-term target has
no fixed number of Workbenches: only model-gateway capacity and machine resources should limit
how many runs execute in parallel. Later, a run should also be able to execute away from the
person's machine.

The run stack was built for one Workbench. Several parts of it are process-wide: the
active-workspace pointer that live runs consult, capability resolution, delivery authority,
startup reconciliation, scheduled wakes and the orphaned run-state sweep.

## Decisions

### D1 — First step: independent per-slot copies behind a pool seam

#4681 builds today's run stack once per Workbench slot. Each copy has its own active-workspace
pointer, runtime host, orchestrator, live run and run authority. Slot 0 is the first Workbench and
is the previous single Workbench, unchanged. The seam `workbench-slots.ts` picks a copy for each
request:

- A run's capability goes to the slot that minted it.
- A request about one run goes to the slot that run lives in.
- Any other request goes to the slot it names, or to slot 0.

A slot that is not open is refused. It is never served by another slot.

Startup recovery runs per slot: each slot's control plane reconciles its own interrupted runs on
restart (`startupReconcileNow`, scoped to that slot's `workbench_slot` rows). Process-wide duties stay
single: the orphaned run-state sweep and scheduled wakes run in slot 0 only. The sweep's retention
check reads every slot's run state. A scheduled wake never starts a task that another slot holds
live.

Several Workbenches may work in the same repository, and Keiko creates no worktree for them
automatically. A change that would pull a workspace from under another slot's executing run is
refused: pausing it, handing it off, or switching the branch of a shared Local checkout. Every
branch change of a shared Local checkout (the Git Client's switch and a run's governed task branch)
takes one claim on that checkout (`workbench-checkout.ts`): it is refused while another slot's run
uses the checkout and held until the change has settled, so no slot starts in, selects or switches
that checkout meanwhile. A separate worktree is another checkout. A workspace selection in a slot
(activation, resume, a Local or folder selection, clearing the pointer, abandoning the active
workspace) reserves that slot from its admission until its last write: every start of that slot is
refused meanwhile, so no run begins on the old workspace while the pointer is still moving, and the
pointer write rechecks the slot's own run in its critical section.

This step changes nothing for one Workbench, and the seam is the only place that knows that more
than one Workbench exists.

### D2 — Target: the run, not the slot, is the unit of binding

The per-slot copies are a bridge to a run-scoped runtime, tracked in #4682:

- A run binds its workspace when it starts, and no live run reads an "active workspace" pointer.
- Each run has its own supervisor and resource bounds.
- A run's capabilities and delivery authority resolve by run id.
- Activity Log lines, evidence and the UI stream are keyed by run.
- Wakes and reconciliation cover every run.
- The run host is reached through a transport-neutral port, so a remote runtime can replace the
  local one.

Once the run-scoped path carries all traffic, the pool seam is removed.

## Consequences

- The limit is a configuration value, not an architectural bound. Raising it costs one stack copy
  per slot until D2 lands.
- Known gaps until D2 lands:
  - Scheduled wakes serve only slot 0's workspace.
  - A run left in a slot above a lowered limit stays unsettled, and is not reconciled after a
    restart, until the limit is raised again.
  - The operation notes state both gaps.
- ADR-0137 records the per-slot single active run, and AGENTS.md records the owner decision.

## Verification

Tests pin the slot selection, the refusal and its Activity Log line
(`coding-runtime.workbench-slot.refused`), per-slot workspace binding from the UI, the shared
workspace guards and the wake admission. The Playwright smoke test
`tests/e2e/parallel-sessions-limit.spec.ts` opens five Workbenches and five Chats and checks the
limit notice.

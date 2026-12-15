// Pure-contract coverage for the #447 reconciliation + repair semantics (Issue #447, Epic #443).
// Every reconciliation decision is a pure function over content-free facts, so this proves the
// classification precedence, the marker→recovery-hint map, the status/health/recovery-flag derivations,
// repair applicability, the active-restoration decision (including the ambiguity stop-condition), and
// the content-free closed-allowlist validators — all without IO.

import { describe, expect, it } from "vitest";
import {
  WORKSPACE_RECONCILIATION_STATUSES,
  WORKSPACE_ACTIVE_RESTORATION_KINDS,
  isWorkspaceReconciliationStatus,
  isWorkspaceActiveRestorationKind,
  classifyWorkspaceReconciliation,
  planWorkspaceRecoveryHints,
  reconciliationHealth,
  reconciliationRequiresRecoveryFlag,
  reconciliationStatusFromInstance,
  isAutomaticWorkspaceRepairStrategy,
  isWorkspaceRepairStrategyApplicable,
  workspaceEntryRepairable,
  workspaceEntryOperatorActionRequired,
  deriveReconciliationEntry,
  resolveActiveRestoration,
  validateWorkspaceReconciliationEntry,
  validateWorkspaceActiveRestoration,
  validateWorkspaceReconciliationReport,
} from "./task-workspace.js";
import type {
  TaskWorkspaceDriftMarker,
  WorkspaceReconciliationEntry,
  WorkspaceReconciliationFacts,
  WorkspaceRecoveryHint,
} from "./task-workspace.js";

function healthyFacts(
  overrides: Partial<WorkspaceReconciliationFacts> = {},
): WorkspaceReconciliationFacts {
  return {
    lifecycleState: "active",
    pathContained: true,
    worktreeDirExists: true,
    gitPointerPresent: true,
    gitdirIdentityMatches: true,
    taskBranchPresent: true,
    headMatches: true,
    uncommittedChanges: false,
    lockPresent: false,
    lockLive: false,
    lockedByOtherActor: false,
    ...overrides,
  };
}

function markers(facts: WorkspaceReconciliationFacts): readonly TaskWorkspaceDriftMarker[] {
  return classifyWorkspaceReconciliation(facts).driftMarkers;
}

function entry(overrides: Partial<WorkspaceReconciliationEntry>): WorkspaceReconciliationEntry {
  return {
    schemaVersion: "1",
    workspaceId: "ws_a",
    taskId: "t",
    status: "healthy",
    lifecycleState: "active",
    health: "healthy",
    driftMarkers: [],
    recoveryHints: [],
    repairable: false,
    operatorActionRequired: false,
    ...overrides,
  };
}

describe("classifyWorkspaceReconciliation precedence", () => {
  it("classifies a fully-consistent active workspace as healthy", () => {
    const outcome = classifyWorkspaceReconciliation(healthyFacts());
    expect(outcome.status).toBe("healthy");
    expect(outcome.driftMarkers).toEqual([]);
    expect(outcome.recoveryHints).toEqual([]);
  });

  it("unmanaged-path wins over everything, even a terminal lifecycle", () => {
    const outcome = classifyWorkspaceReconciliation(
      healthyFacts({ pathContained: false, lifecycleState: "merged", worktreeDirExists: false }),
    );
    expect(outcome.status).toBe("unmanaged-path");
    expect(outcome.driftMarkers).toEqual(["path-escape"]);
  });

  it("a live foreign lock defers (locked) before any disk classification", () => {
    const outcome = classifyWorkspaceReconciliation(
      healthyFacts({ lockedByOtherActor: true, worktreeDirExists: false }),
    );
    expect(outcome.status).toBe("locked");
    expect(outcome.driftMarkers).toEqual([]);
  });

  it("treats terminal lifecycles as settled even when the worktree is gone", () => {
    for (const lifecycleState of ["merged", "archived", "abandoned", "cleanup-pending"] as const) {
      const outcome = classifyWorkspaceReconciliation(
        healthyFacts({ lifecycleState, worktreeDirExists: false }),
      );
      expect(outcome.status).toBe("healthy");
    }
  });

  // A cleanup-pending tree whose pointer is ABSENT or proves a DIFFERENT worktree is refused by the
  // governed removal's ownership gate; reporting it settled left the row with no exit — no repair
  // applies to a healthy status, not even the universal `abandon-and-cleanup`, the terminal branch
  // refuses re-provisioning, and the orphan sweep skips a directory that still has a record (audit
  // finding, 2026-09-03).
  it("classifies a present but disproven cleanup-pending worktree as stale, never as settled", () => {
    expect(
      classifyWorkspaceReconciliation(
        healthyFacts({ lifecycleState: "cleanup-pending", gitdirIdentityMatches: false }),
      ),
    ).toMatchObject({ status: "stale-pointer", driftMarkers: ["gitdir-mismatch"] });
    expect(
      classifyWorkspaceReconciliation(
        healthyFacts({
          lifecycleState: "cleanup-pending",
          gitPointerPresent: false,
          gitdirIdentityMatches: false,
        }),
      ),
    ).toMatchObject({ status: "stale-pointer", driftMarkers: ["pointer-stale"] });
    // The registered tree, still present and proven, is settled; so is a tree that is already gone.
    expect(
      classifyWorkspaceReconciliation(healthyFacts({ lifecycleState: "cleanup-pending" })).status,
    ).toBe("healthy");
    // The other terminal states never re-enter activity, so their disk state stays irrelevant.
    for (const lifecycleState of ["merged", "archived", "abandoned"] as const) {
      expect(
        classifyWorkspaceReconciliation(
          healthyFacts({ lifecycleState, gitdirIdentityMatches: false }),
        ).status,
      ).toBe("healthy");
    }
  });

  // A retired-schema or unsupported-volume cleanup-pending row is UNPROVEN, not disproven, and the
  // governed removal admits exactly that pair (its ownership probe runs `unprovenNotDisproven`), so
  // unsettling it CLOSES the only exit: `request-cleanup` refuses a `recovery-required` row as not
  // cleanup-eligible and `complete-cleanup` requires `cleanup-pending`, while an unsupported volume
  // has no repair that can ever change the verdict (PR #3381 review P2).
  it("keeps an unproven-but-not-disproven cleanup-pending row removable", () => {
    for (const identity of [
      { gitdirIdentitySchemaRetired: true },
      { gitdirIdentityUnsupported: true },
    ] as const) {
      const outcome = classifyWorkspaceReconciliation(
        healthyFacts({
          lifecycleState: "cleanup-pending",
          gitdirIdentityMatches: false,
          ...identity,
        }),
      );
      expect(outcome).toMatchObject({ status: "healthy", driftMarkers: [] });
      expect(reconciliationRequiresRecoveryFlag(outcome.status, "cleanup-pending")).toBe(false);
    }
    // The same pair on an OPERATIONAL row still reclassifies — the exemption is scoped to the
    // lifecycle whose exit it protects, never to the identity verdict itself.
    expect(
      classifyWorkspaceReconciliation(
        healthyFacts({
          lifecycleState: "active",
          gitdirIdentityMatches: false,
          gitdirIdentitySchemaRetired: true,
        }),
      ),
    ).toMatchObject({ status: "stale-pointer", driftMarkers: ["identity-schema-retired"] });
  });

  // Operational drift on a present, proven cleanup-pending tree keeps both cleanup verbs: the
  // removal succeeds for a clean tree and refuses a dirty one with the actionable `worktree-dirty`,
  // and the health classifier resolves the row by disposition rather than by this status.
  it("leaves a proven cleanup-pending tree settled through operational drift", () => {
    for (const drift of [
      { taskBranchPresent: false },
      { headMatches: false },
      { uncommittedChanges: true },
    ] as const) {
      expect(
        classifyWorkspaceReconciliation(
          healthyFacts({ lifecycleState: "cleanup-pending", ...drift }),
        ).status,
      ).toBe("healthy");
    }
  });

  it("classifies a never-completed provisioning/failed workspace as partially-created", () => {
    expect(
      classifyWorkspaceReconciliation(
        healthyFacts({ lifecycleState: "provisioning", worktreeDirExists: false }),
      ),
    ).toMatchObject({ status: "partially-created", driftMarkers: ["worktree-missing"] });
    expect(
      classifyWorkspaceReconciliation(
        healthyFacts({ lifecycleState: "failed", gitPointerPresent: false }),
      ),
    ).toMatchObject({ status: "partially-created", driftMarkers: ["pointer-stale"] });
    expect(markers(healthyFacts({ lifecycleState: "provisioning" }))).toEqual([]);
  });

  it("classifies an operational workspace whose worktree vanished as missing", () => {
    expect(markers(healthyFacts({ worktreeDirExists: false }))).toEqual(["worktree-missing"]);
    expect(classifyWorkspaceReconciliation(healthyFacts({ worktreeDirExists: false })).status).toBe(
      "missing",
    );
  });

  it("classifies a missing/malformed or moved git pointer as stale-pointer", () => {
    expect(markers(healthyFacts({ gitPointerPresent: false }))).toEqual(["pointer-stale"]);
    expect(markers(healthyFacts({ gitdirIdentityMatches: false }))).toEqual(["gitdir-mismatch"]);
    // A workspace registered under the retired identity rule is the same STATUS with a different
    // reason: without its own marker the next reconcile overwrites what provisioning persisted, and
    // recovery then recommends an automatic pointer reconcile instead of operator re-registration.
    expect(
      markers(healthyFacts({ gitdirIdentityMatches: false, gitdirIdentitySchemaRetired: true })),
    ).toEqual(["identity-schema-retired"]);
    expect(
      classifyWorkspaceReconciliation(
        healthyFacts({ gitdirIdentityMatches: false, gitdirIdentitySchemaRetired: true }),
      ).status,
    ).toBe("stale-pointer");
    // A volume that keeps no creation time is a platform limitation with its own marker and an
    // operator-only resolution; it must never be reported as a stale pointer or a retired schema,
    // and it wins over both when the facts carry more than one identity finding.
    expect(
      markers(healthyFacts({ gitdirIdentityMatches: false, gitdirIdentityUnsupported: true })),
    ).toEqual(["identity-unsupported"]);
    expect(
      markers(
        healthyFacts({
          gitdirIdentityMatches: false,
          gitdirIdentitySchemaRetired: true,
          gitdirIdentityUnsupported: true,
        }),
      ),
    ).toEqual(["identity-unsupported"]);
    expect(
      classifyWorkspaceReconciliation(
        healthyFacts({ gitdirIdentityMatches: false, gitdirIdentityUnsupported: true }),
      ).status,
    ).toBe("stale-pointer");
    expect(classifyWorkspaceReconciliation(healthyFacts({ gitPointerPresent: false })).status).toBe(
      "stale-pointer",
    );
  });

  it("classifies branch/head/dirty drift as drifted with the matching marker", () => {
    expect(markers(healthyFacts({ taskBranchPresent: false }))).toEqual(["branch-deleted"]);
    expect(markers(healthyFacts({ headMatches: false }))).toEqual(["head-moved"]);
    expect(markers(healthyFacts({ uncommittedChanges: true }))).toEqual(["uncommitted-changes"]);
  });

  it("carries a lingering recovery-required lifecycle when disk is healthy", () => {
    expect(
      classifyWorkspaceReconciliation(healthyFacts({ lifecycleState: "recovery-required" })).status,
    ).toBe("recovery-required");
  });

  it("surfaces a stale lock on an otherwise-healthy workspace as drifted", () => {
    const outcome = classifyWorkspaceReconciliation(
      healthyFacts({ lockPresent: true, lockLive: false }),
    );
    expect(outcome.status).toBe("drifted");
    expect(outcome.driftMarkers).toEqual(["lock-stale"]);
  });

  it("appends a stale-lock marker to a disk drift marker without changing the primary status", () => {
    const outcome = classifyWorkspaceReconciliation(
      healthyFacts({ worktreeDirExists: false, lockPresent: true, lockLive: false }),
    );
    expect(outcome.status).toBe("missing");
    expect(outcome.driftMarkers).toEqual(["worktree-missing", "lock-stale"]);
  });
});

describe("planWorkspaceRecoveryHints", () => {
  const expected: Readonly<Record<TaskWorkspaceDriftMarker, WorkspaceRecoveryHint>> = {
    "worktree-missing": {
      marker: "worktree-missing",
      strategy: "recreate-worktree",
      operatorActionRequired: false,
    },
    "gitdir-mismatch": {
      marker: "gitdir-mismatch",
      strategy: "reconcile-pointer",
      operatorActionRequired: false,
    },
    "pointer-stale": {
      marker: "pointer-stale",
      strategy: "operator-repair",
      operatorActionRequired: true,
    },
    "identity-schema-retired": {
      marker: "identity-schema-retired",
      strategy: "reconcile-pointer",
      operatorActionRequired: false,
    },
    "identity-unsupported": {
      marker: "identity-unsupported",
      strategy: "operator-repair",
      operatorActionRequired: true,
    },
    // #3382: `operator-repair` here was a strategy the repair service executes for no marker, so a
    // persisted `head-moved` could never be cleared and the runtime authority — which refuses any row
    // carrying a drift marker — locked the workspace out for good. `accept-moved-head` is executable
    // and still `operatorApproved`-gated at the repair route (ADR-0091, ADR-0088 Entity 5).
    "head-moved": {
      marker: "head-moved",
      strategy: "accept-moved-head",
      operatorActionRequired: false,
    },
    "branch-deleted": {
      marker: "branch-deleted",
      strategy: "reattach-branch",
      operatorActionRequired: true,
    },
    "uncommitted-changes": {
      marker: "uncommitted-changes",
      strategy: "commit-or-stash-required",
      operatorActionRequired: true,
    },
    "lock-stale": {
      marker: "lock-stale",
      strategy: "release-stale-lock",
      operatorActionRequired: false,
    },
    "path-escape": {
      marker: "path-escape",
      strategy: "operator-repair",
      operatorActionRequired: true,
    },
  };

  it("maps each drift marker to its canonical recovery hint", () => {
    for (const marker of Object.keys(expected) as TaskWorkspaceDriftMarker[]) {
      expect(planWorkspaceRecoveryHints([marker])).toEqual([expected[marker]]);
    }
  });

  it("de-duplicates markers and preserves order", () => {
    expect(
      planWorkspaceRecoveryHints(["worktree-missing", "worktree-missing", "lock-stale"]),
    ).toEqual([expected["worktree-missing"], expected["lock-stale"]]);
  });

  it("ignores invalid markers", () => {
    expect(planWorkspaceRecoveryHints(["bogus" as TaskWorkspaceDriftMarker])).toEqual([]);
  });
});

describe("status/health/recovery-flag derivations", () => {
  it("maps each status to its persisted health", () => {
    expect(reconciliationHealth("healthy")).toBe("healthy");
    expect(reconciliationHealth("missing")).toBe("missing");
    expect(reconciliationHealth("drifted")).toBe("drifted");
    expect(reconciliationHealth("stale-pointer")).toBe("drifted");
    expect(reconciliationHealth("locked")).toBe("locked-out");
    expect(reconciliationHealth("partially-created")).toBe("degraded");
    expect(reconciliationHealth("unmanaged-path")).toBe("degraded");
    expect(reconciliationHealth("recovery-required")).toBe("degraded");
  });

  it("flags only operational workspaces whose worktree is gone or structurally unusable", () => {
    expect(reconciliationRequiresRecoveryFlag("missing", "active")).toBe(true);
    expect(reconciliationRequiresRecoveryFlag("stale-pointer", "handoff-ready")).toBe(true);
    expect(reconciliationRequiresRecoveryFlag("unmanaged-path", "active")).toBe(true);
    // a usable-but-diverged worktree is surfaced, not forced out of its lifecycle
    expect(reconciliationRequiresRecoveryFlag("drifted", "paused")).toBe(false);
    expect(reconciliationRequiresRecoveryFlag("healthy", "active")).toBe(false);
    expect(reconciliationRequiresRecoveryFlag("locked", "active")).toBe(false);
    expect(reconciliationRequiresRecoveryFlag("missing", "provisioning")).toBe(false);
    expect(reconciliationRequiresRecoveryFlag("missing", "recovery-required")).toBe(false);
  });

  it("flags a cleanup-pending row only for a present but unproven worktree", () => {
    // cleanup-pending -> recovery-required is a legal, precondition-free transition.
    expect(reconciliationRequiresRecoveryFlag("stale-pointer", "cleanup-pending")).toBe(true);
    // A missing worktree is the expected end state of a cleanup, not a drift.
    expect(reconciliationRequiresRecoveryFlag("missing", "cleanup-pending")).toBe(false);
    expect(reconciliationRequiresRecoveryFlag("healthy", "cleanup-pending")).toBe(false);
    for (const lifecycleState of ["merged", "archived", "abandoned"] as const) {
      expect(reconciliationRequiresRecoveryFlag("stale-pointer", lifecycleState)).toBe(false);
    }
  });

  it("reconstructs a cleanup-pending row marked with a disproven pointer as stale", () => {
    expect(
      reconciliationStatusFromInstance({
        lifecycleState: "cleanup-pending",
        health: "drifted",
        driftMarkers: ["gitdir-mismatch"],
      }),
    ).toBe("stale-pointer");
    expect(
      reconciliationStatusFromInstance({
        lifecycleState: "cleanup-pending",
        health: "healthy",
        driftMarkers: [],
      }),
    ).toBe("healthy");
    expect(
      reconciliationStatusFromInstance({
        lifecycleState: "abandoned",
        health: "healthy",
        driftMarkers: ["gitdir-mismatch"],
      }),
    ).toBe("healthy");
  });

  // In lockstep with cleanupPendingDrift: the mirror may not unsettle a row the live classifier
  // leaves removable, or a GET would offer a repair the next live pass withdraws (PR #3381 review).
  it("mirrors the cleanup-pending exemption for a retained retired/unsupported marker", () => {
    for (const marker of ["identity-schema-retired", "identity-unsupported"] as const) {
      expect(
        reconciliationStatusFromInstance({
          lifecycleState: "cleanup-pending",
          health: "drifted",
          driftMarkers: [marker],
        }),
      ).toBe("healthy");
      // The same retained marker on an operational row is still stale.
      expect(
        reconciliationStatusFromInstance({
          lifecycleState: "active",
          health: "drifted",
          driftMarkers: [marker],
        }),
      ).toBe("stale-pointer");
    }
  });

  // A persisted marker list can carry a retained unproven identity NEXT TO a pointer disproof. The
  // disproof must win, or the row loses the cleanup recovery flag although the governed removal
  // refuses it as `ownership-unproven` (CodeRabbit, PR #3381).
  it("lets a pointer disproof outrank a retained unproven identity on a cleanup-pending row", () => {
    for (const unproven of ["identity-schema-retired", "identity-unsupported"] as const) {
      for (const disproof of ["pointer-stale", "gitdir-mismatch"] as const) {
        for (const driftMarkers of [
          [unproven, disproof],
          [disproof, unproven],
        ]) {
          expect(
            reconciliationStatusFromInstance({
              lifecycleState: "cleanup-pending",
              health: "drifted",
              driftMarkers,
            }),
          ).toBe("stale-pointer");
        }
      }
    }
  });

  // A row a pass could not verify carries health `unknown`. resolveActiveRestoration reads THIS
  // status, so reporting it `healthy` let the workbench claim an unverified binding as verified
  // (PR #3381 review P2). Settled and partial rows keep their disposition: `abandoned` with health
  // `unknown` is what the abandon repair persists, not a failed verification.
  it("never reports an unverified carried-forward row as healthy", () => {
    for (const lifecycleState of ["active", "paused", "handoff-ready"] as const) {
      expect(
        reconciliationStatusFromInstance({ lifecycleState, health: "unknown", driftMarkers: [] }),
      ).toBe("recovery-required");
      expect(
        reconciliationStatusFromInstance({
          lifecycleState,
          health: "unknown",
          driftMarkers: ["head-moved"],
        }),
      ).toBe("recovery-required");
    }
    expect(
      reconciliationStatusFromInstance({
        lifecycleState: "abandoned",
        health: "unknown",
        driftMarkers: [],
      }),
    ).toBe("healthy");
    expect(
      reconciliationStatusFromInstance({
        lifecycleState: "provisioning",
        health: "unknown",
        driftMarkers: [],
      }),
    ).toBe("partially-created");
  });

  // The consequence the finding named: an unverified row must not restore the active pointer.
  it("refuses to restore the active pointer onto an unverified row", () => {
    const unverified = deriveReconciliationEntry({
      workspaceId: "ws_a",
      taskId: "t",
      lifecycleState: "active",
      health: "unknown",
      driftMarkers: [],
      recoveryHints: [],
    });
    expect(unverified.status).not.toBe("healthy");
    expect(resolveActiveRestoration("ws_a", [unverified])).toEqual({
      kind: "recovery-required",
      workspaceId: "ws_a",
    });
  });

  it("reconstructs the status from persisted content-free fields", () => {
    expect(
      reconciliationStatusFromInstance({
        lifecycleState: "active",
        health: "degraded",
        driftMarkers: ["path-escape"],
      }),
    ).toBe("unmanaged-path");
    expect(
      reconciliationStatusFromInstance({
        lifecycleState: "active",
        health: "locked-out",
        driftMarkers: [],
      }),
    ).toBe("locked");
    expect(
      reconciliationStatusFromInstance({
        lifecycleState: "merged",
        health: "healthy",
        driftMarkers: [],
      }),
    ).toBe("healthy");
    expect(
      reconciliationStatusFromInstance({
        lifecycleState: "failed",
        health: "degraded",
        driftMarkers: [],
      }),
    ).toBe("partially-created");
    expect(
      reconciliationStatusFromInstance({
        lifecycleState: "recovery-required",
        health: "missing",
        driftMarkers: ["worktree-missing"],
      }),
    ).toBe("missing");
    expect(
      reconciliationStatusFromInstance({
        lifecycleState: "recovery-required",
        health: "drifted",
        driftMarkers: ["gitdir-mismatch"],
      }),
    ).toBe("stale-pointer");
    expect(
      reconciliationStatusFromInstance({
        lifecycleState: "recovery-required",
        health: "drifted",
        driftMarkers: ["identity-schema-retired"],
      }),
    ).toBe("stale-pointer");
    expect(
      reconciliationStatusFromInstance({
        lifecycleState: "recovery-required",
        health: "drifted",
        driftMarkers: ["identity-unsupported"],
      }),
    ).toBe("stale-pointer");
    expect(
      reconciliationStatusFromInstance({
        lifecycleState: "active",
        health: "drifted",
        driftMarkers: ["lock-stale"],
      }),
    ).toBe("drifted");
    expect(
      reconciliationStatusFromInstance({
        lifecycleState: "recovery-required",
        health: "degraded",
        driftMarkers: [],
      }),
    ).toBe("recovery-required");
    expect(
      reconciliationStatusFromInstance({
        lifecycleState: "recovery-required",
        health: "degraded",
        driftMarkers: ["lock-stale"],
      }),
    ).toBe("recovery-required");
    expect(
      reconciliationStatusFromInstance({
        lifecycleState: "active",
        health: "healthy",
        driftMarkers: [],
      }),
    ).toBe("healthy");
  });
});

describe("repair applicability", () => {
  it("treats only reversible strategies as automatic", () => {
    expect(isAutomaticWorkspaceRepairStrategy("recreate-worktree")).toBe(true);
    expect(isAutomaticWorkspaceRepairStrategy("reconcile-pointer")).toBe(true);
    expect(isAutomaticWorkspaceRepairStrategy("release-stale-lock")).toBe(true);
    expect(isAutomaticWorkspaceRepairStrategy("accept-moved-head")).toBe(true);
    expect(isAutomaticWorkspaceRepairStrategy("reattach-branch")).toBe(false);
    expect(isAutomaticWorkspaceRepairStrategy("operator-repair")).toBe(false);
    expect(isAutomaticWorkspaceRepairStrategy("commit-or-stash-required")).toBe(false);
    expect(isAutomaticWorkspaceRepairStrategy("abandon-and-cleanup")).toBe(false);
  });

  it("an automatic strategy is applicable only when a non-operator hint recommends it", () => {
    expect(
      isWorkspaceRepairStrategyApplicable({
        status: "missing",
        recoveryHints: planWorkspaceRecoveryHints(["worktree-missing"]),
        strategy: "recreate-worktree",
      }),
    ).toBe(true);
    expect(
      isWorkspaceRepairStrategyApplicable({
        status: "missing",
        recoveryHints: [],
        strategy: "recreate-worktree",
      }),
    ).toBe(false);
    expect(
      isWorkspaceRepairStrategyApplicable({
        status: "drifted",
        recoveryHints: planWorkspaceRecoveryHints(["branch-deleted"]),
        strategy: "reattach-branch",
      }),
    ).toBe(false);
  });

  it("abandon-and-cleanup is applicable to any non-healthy workspace", () => {
    expect(
      isWorkspaceRepairStrategyApplicable({
        status: "missing",
        recoveryHints: [],
        strategy: "abandon-and-cleanup",
      }),
    ).toBe(true);
    expect(
      isWorkspaceRepairStrategyApplicable({
        status: "healthy",
        recoveryHints: [],
        strategy: "abandon-and-cleanup",
      }),
    ).toBe(false);
  });
});

describe("entry derivation", () => {
  it("derives repairable + operatorActionRequired booleans", () => {
    expect(
      workspaceEntryRepairable({
        status: "partially-created",
        recoveryHints: [],
      }),
    ).toBe(true);
    expect(
      workspaceEntryRepairable({
        status: "drifted",
        recoveryHints: planWorkspaceRecoveryHints(["lock-stale"]),
      }),
    ).toBe(true);
    expect(
      workspaceEntryRepairable({
        status: "drifted",
        recoveryHints: planWorkspaceRecoveryHints(["branch-deleted"]),
      }),
    ).toBe(false);
    expect(
      workspaceEntryOperatorActionRequired(planWorkspaceRecoveryHints(["branch-deleted"])),
    ).toBe(true);
    expect(workspaceEntryOperatorActionRequired([])).toBe(false);
  });

  it("builds a content-free entry from persisted fields", () => {
    const built = deriveReconciliationEntry({
      workspaceId: "ws_a",
      taskId: "t",
      lifecycleState: "recovery-required",
      health: "missing",
      driftMarkers: ["worktree-missing"],
      recoveryHints: planWorkspaceRecoveryHints(["worktree-missing"]),
      lastVerifiedAt: "2026-06-26T00:00:00.000Z",
    });
    expect(built.status).toBe("missing");
    expect(built.repairable).toBe(true);
    expect(built.operatorActionRequired).toBe(false);
    expect(validateWorkspaceReconciliationEntry(built).ok).toBe(true);
  });

  it.each([
    ["run-executing", "run-owned", "restored", false],
    ["run-starting", "locked", "recovery-required", false],
    ["retained-undo", "locked", "recovery-required", false],
    ["runtime-slot-held", "locked", "recovery-required", false],
    ["recovery-unacknowledged", "recovery-required", "recovery-required", true],
  ] as const)(
    "projects the %s hold from the live observation",
    (reason, status, restoration, operatorActionRequired) => {
      const current = entry({});
      const report = deriveReconciliationEntry({
        ...current,
        heldObservation: { reason, outcome: classifyWorkspaceReconciliation(healthyFacts()) },
      });
      expect(report).toMatchObject({
        status,
        runHold: reason,
        repairable: false,
        operatorActionRequired,
      });
      expect(resolveActiveRestoration(current.workspaceId, [report])).toMatchObject({
        kind: restoration,
      });
      expect(validateWorkspaceReconciliationEntry(report).ok).toBe(true);
      expect(
        validateWorkspaceReconciliationEntry({ ...report, runHold: "unregistered-hold" }).ok,
      ).toBe(false);
    },
  );

  it.each([
    [{ worktreeDirExists: false }, "missing"],
    [{ gitPointerPresent: false }, "stale-pointer"],
    [{ taskBranchPresent: false }, "drifted"],
  ] as const)("keeps observed binding damage ahead of a live actor's hold", (facts, status) => {
    const current = entry({});
    const report = deriveReconciliationEntry({
      ...current,
      heldObservation: {
        reason: "run-executing",
        outcome: classifyWorkspaceReconciliation(healthyFacts(facts)),
      },
    });
    expect(report).toMatchObject({ status, runHold: "run-executing", repairable: false });
    expect(resolveActiveRestoration(current.workspaceId, [report])).toMatchObject({
      kind: "recovery-required",
    });
  });
});

describe("resolveActiveRestoration", () => {
  it("returns none when there is no pointer and at most one active instance", () => {
    expect(resolveActiveRestoration(undefined, [])).toEqual({ kind: "none" });
    expect(
      resolveActiveRestoration(undefined, [
        entry({ workspaceId: "ws_a", lifecycleState: "active" }),
      ]),
    ).toEqual({ kind: "none" });
  });

  it("returns ambiguous (sorted) when no pointer but multiple active instances", () => {
    const result = resolveActiveRestoration(undefined, [
      entry({ workspaceId: "ws_b", lifecycleState: "active" }),
      entry({ workspaceId: "ws_a", lifecycleState: "active" }),
    ]);
    expect(result.kind).toBe("ambiguous");
    expect(result.ambiguousWorkspaceIds).toEqual(["ws_a", "ws_b"]);
  });

  it("restores a healthy pointer target", () => {
    expect(
      resolveActiveRestoration("ws_a", [entry({ workspaceId: "ws_a", status: "healthy" })]),
    ).toEqual({ kind: "restored", workspaceId: "ws_a" });
  });

  it("flags recovery-required when the pointer target is unhealthy", () => {
    expect(
      resolveActiveRestoration("ws_a", [
        entry({ workspaceId: "ws_a", status: "missing", lifecycleState: "recovery-required" }),
      ]),
    ).toEqual({ kind: "recovery-required", workspaceId: "ws_a" });
  });

  it("clears a dangling pointer that references a deleted instance", () => {
    expect(resolveActiveRestoration("ws_gone", [entry({ workspaceId: "ws_a" })])).toEqual({
      kind: "cleared-dangling",
      workspaceId: "ws_gone",
    });
  });
});

describe("content-free validators", () => {
  it("rejects an entry carrying an unknown (smuggled) key", () => {
    const result = validateWorkspaceReconciliationEntry({
      ...entry({}),
      sourceDiff: "secret",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reasons.some((r) => r.includes("unknown key not allowed"))).toBe(true);
    }
  });

  it("rejects an entry with an invalid status or missing id", () => {
    expect(validateWorkspaceReconciliationEntry({ ...entry({}), status: "bogus" }).ok).toBe(false);
    expect(validateWorkspaceReconciliationEntry({ ...entry({}), workspaceId: "" }).ok).toBe(false);
  });

  it("validates / rejects active-restoration shapes", () => {
    expect(validateWorkspaceActiveRestoration({ kind: "none" }).ok).toBe(true);
    expect(
      validateWorkspaceActiveRestoration({ kind: "ambiguous", ambiguousWorkspaceIds: ["ws_a"] }).ok,
    ).toBe(true);
    expect(validateWorkspaceActiveRestoration({ kind: "bogus" }).ok).toBe(false);
    expect(
      validateWorkspaceActiveRestoration({ kind: "none", ambiguousWorkspaceIds: [1] }).ok,
    ).toBe(false);
    expect(validateWorkspaceActiveRestoration({ kind: "none", smuggled: "x" }).ok).toBe(false);
  });

  it("validates a well-formed report and rejects a malformed one", () => {
    const report = {
      schemaVersion: "1" as const,
      generatedAt: "2026-06-26T00:00:00.000Z",
      entries: [entry({})],
      activeRestoration: { kind: "none" as const },
    };
    expect(validateWorkspaceReconciliationReport(report).ok).toBe(true);
    expect(validateWorkspaceReconciliationReport({ ...report, generatedAt: "" }).ok).toBe(false);
    expect(
      validateWorkspaceReconciliationReport({ ...report, entries: [{ ...entry({}), status: "x" }] })
        .ok,
    ).toBe(false);
    expect(
      validateWorkspaceReconciliationReport({
        ...report,
        activeRestoration: { kind: "bogus" },
      }).ok,
    ).toBe(false);
  });
});

describe("enumerations", () => {
  it("exposes the 9 reconciliation statuses and guards them", () => {
    expect(WORKSPACE_RECONCILIATION_STATUSES).toHaveLength(9);
    for (const status of WORKSPACE_RECONCILIATION_STATUSES) {
      expect(isWorkspaceReconciliationStatus(status)).toBe(true);
    }
    expect(isWorkspaceReconciliationStatus("nope")).toBe(false);
  });

  it("exposes the 5 restoration kinds and guards them", () => {
    expect(WORKSPACE_ACTIVE_RESTORATION_KINDS).toHaveLength(5);
    for (const kind of WORKSPACE_ACTIVE_RESTORATION_KINDS) {
      expect(isWorkspaceActiveRestorationKind(kind)).toBe(true);
    }
    expect(isWorkspaceActiveRestorationKind("nope")).toBe(false);
  });
});

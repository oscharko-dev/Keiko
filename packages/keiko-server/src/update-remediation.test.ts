import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  UpdateRemediationAction,
  UpdateReleaseImpactInput,
} from "@oscharko-dev/keiko-contracts";
import type {
  LocalKnowledgeRemediationPort,
  LocalKnowledgeRemediationRunResult,
  LocalKnowledgeRemediationScope,
} from "./local-knowledge-remediation.js";
import {
  createUpdateLocalStateManager,
  type UpdateLocalStateManager,
} from "./update-local-state.js";
import {
  createUpdateRemediationManager,
  overallStatus,
  UpdateRemediationError,
  type UpdateRemediationManager,
} from "./update-remediation.js";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";

const tempRoots: string[] = [];
const NOW = Date.parse("2026-06-30T12:00:00.000Z");
const TARGET = "0.2.12";

function makeStateDir(): string {
  const root = mkdtempSync(join(tmpdir(), "keiko-update-remediation-"));
  tempRoots.push(root);
  const stateDir = join(root, ".keiko");
  mkdirSync(stateDir, { recursive: true });
  return stateDir;
}

function touch(path: string, content = "x"): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function fakeLocalKnowledge(
  result: LocalKnowledgeRemediationRunResult["status"] = "completed",
): LocalKnowledgeRemediationPort & { readonly runs: () => number } {
  let runs = 0;
  const scope: LocalKnowledgeRemediationScope = {
    capsules: 2,
    sources: 3,
    documents: 11,
    chunks: 41,
    vectors: 39,
  };
  return {
    inspect: () => scope,
    reindexAll: (): Promise<LocalKnowledgeRemediationRunResult> => {
      runs += 1;
      return Promise.resolve({
        status: result,
        scope,
        failedCapsules: result === "completed" ? 0 : 1,
        message: result === "completed" ? "done" : "failed",
      });
    },
    runs: () => runs,
  };
}

function throwingLocalKnowledge(): LocalKnowledgeRemediationPort {
  const scope: LocalKnowledgeRemediationScope = {
    capsules: 1,
    sources: 1,
    documents: 1,
    chunks: 1,
    vectors: 0,
  };
  return {
    inspect: () => scope,
    reindexAll: (): Promise<LocalKnowledgeRemediationRunResult> =>
      Promise.reject(new Error("denied source")),
  };
}

function deferredLocalKnowledge(): LocalKnowledgeRemediationPort & {
  readonly complete: () => void;
  readonly runs: () => number;
} {
  let runs = 0;
  let complete!: () => void;
  const scope: LocalKnowledgeRemediationScope = {
    capsules: 2,
    sources: 3,
    documents: 11,
    chunks: 41,
    vectors: 39,
  };
  return {
    inspect: () => scope,
    reindexAll: (): Promise<LocalKnowledgeRemediationRunResult> => {
      runs += 1;
      return new Promise((resolve) => {
        complete = (): void => {
          resolve({
            status: "completed",
            scope,
            failedCapsules: 0,
            message: "done",
          });
        };
      });
    },
    complete: (): void => {
      complete();
    },
    runs: () => runs,
  };
}

function manager(
  stateDir: string,
  localKnowledge?: LocalKnowledgeRemediationPort,
): UpdateRemediationManager {
  return createUpdateRemediationManager({
    localState: createUpdateLocalStateManager({
      stateDir,
      now: () => NOW,
      idFactory: () => "event-1",
    }),
    localKnowledge,
    now: () => NOW,
  });
}

const localKnowledgeImpact: UpdateReleaseImpactInput = {
  affectedStateStores: ["local-knowledge"],
  stateImpact: [
    {
      store: "local knowledge",
      description: "Local Knowledge vectors must be refreshed.",
      remediation: "local-knowledge-reindex-required",
      userActionRequired: true,
    },
  ],
  userActionRequired: true,
};

function completedAction(): UpdateRemediationAction {
  return {
    actionId: "local-knowledge-reindex:local-knowledge",
    kind: "local-knowledge-reindex",
    store: "local-knowledge",
    remediation: "local-knowledge-reindex-required",
    status: "completed",
    required: true,
    canRun: true,
    canDefer: true,
    userApprovalRequired: true,
    featureIds: ["local-knowledge"],
    scopeCounts: { stores: 1, artifacts: 0, retainedEntries: 0 },
    message: "Local Knowledge reindexed.",
  };
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("update remediation manager", () => {
  it("completes only known restart outcomes for the matching aggregate target in one revision", () => {
    const durable = createUpdateLocalStateManager({ stateDir: makeStateDir(), now: () => NOW });
    const row = { status: "pending" as const, updatedAt: new Date(NOW).toISOString() };
    const initial = durable.writeRuntimeState({
      ...durable.readRuntimeState(),
      targetVersion: TARGET,
      remediations: [
        { ...row, store: "server-runtime", remediation: "restart-required" },
        {
          ...row,
          store: "ui-layout",
          remediation: "restart-required",
          warningCode: "remediation-outcome-uncertain",
        },
        { ...row, store: "local-knowledge", remediation: "local-knowledge-reindex-required" },
      ],
    });
    const subject = createUpdateRemediationManager({ localState: durable });
    subject.completeRestart(TARGET);
    const final = durable.readRuntimeState();
    expect(final.revision).toBe(initial.revision + 1);
    expect(final.targetVersion).toBe(TARGET);
    expect(final.remediations[0]?.status).toBe("completed");
    expect(final.remediations.slice(1)).toEqual(initial.remediations.slice(1));
    expect(subject.updateCanComplete(TARGET)).toBe(false);
    subject.completeRestart(TARGET);
    expect(durable.readRuntimeState()).toEqual(final);
  });

  it("preserves another aggregate target when verifying a different restarted version", () => {
    const durable = createUpdateLocalStateManager({ stateDir: makeStateDir(), now: () => NOW });
    const initial = durable.writeRuntimeState({
      ...durable.readRuntimeState(),
      targetVersion: "0.2.13",
      remediations: [
        {
          store: "server-runtime",
          remediation: "restart-required",
          status: "pending",
          updatedAt: new Date(NOW).toISOString(),
        },
      ],
    });
    createUpdateRemediationManager({ localState: durable }).completeRestart(TARGET);
    expect(durable.readRuntimeState()).toEqual(initial);
  });

  it("keeps automatic status persistence read-only while the action owner is held", () => {
    const durable = createUpdateLocalStateManager({ stateDir: makeStateDir(), now: () => NOW });
    const release = durable.acquireRemediationLease("local-knowledge-reindex:local-knowledge");
    if (release === undefined) throw new Error("Owner control was not admitted");
    const subject = createUpdateRemediationManager({
      localState: durable,
      localKnowledge: fakeLocalKnowledge(),
    });
    try {
      subject.getStatus({ targetVersion: TARGET, impact: localKnowledgeImpact, persist: true });
      expect(durable.readRuntimeState().remediations).toEqual([]);
    } finally {
      release();
    }
    subject.getStatus({ targetVersion: TARGET, impact: localKnowledgeImpact, persist: true });
    expect(durable.readRuntimeState().remediations[0]?.status).toBe("pending");
  });

  it("does not let a delayed status persistence overwrite a newly uncertain action", () => {
    const durable = createUpdateLocalStateManager({ stateDir: makeStateDir(), now: () => NOW });
    let firstRead = true;
    const subject = createUpdateRemediationManager({
      localKnowledge: fakeLocalKnowledge(),
      localState: {
        ...durable,
        readRuntimeState: () => {
          const snapshot = durable.readRuntimeState();
          if (firstRead) {
            firstRead = false;
            const release = durable.acquireRemediationLease(
              "local-knowledge-reindex:local-knowledge",
            );
            if (release === undefined) throw new Error("Prior owner was not admitted");
            try {
              durable.writeRuntimeState({
                ...snapshot,
                targetVersion: TARGET,
                remediations: [
                  {
                    store: "local-knowledge",
                    remediation: "local-knowledge-reindex-required",
                    status: "running",
                    updatedAt: new Date(NOW).toISOString(),
                    warningCode: "remediation-outcome-uncertain",
                  },
                ],
              });
            } finally {
              release();
            }
          }
          return snapshot;
        },
      },
    });
    expect(
      subject.getStatus({ targetVersion: TARGET, impact: localKnowledgeImpact, persist: true })
        .actions[0],
    ).toMatchObject({ status: "manual-review-required", failure: "remediation-outcome-uncertain" });
    expect(durable.readRuntimeState().remediations[0]?.warningCode).toBe(
      "remediation-outcome-uncertain",
    );
  });

  it("rejects a stale restart completion without replacing the newer target or remediation", () => {
    const durable = createUpdateLocalStateManager({ stateDir: makeStateDir(), now: () => NOW });
    durable.writeRuntimeState({
      ...durable.readRuntimeState(),
      targetVersion: TARGET,
      remediations: [
        {
          store: "server-runtime",
          remediation: "restart-required",
          status: "pending",
          updatedAt: new Date(NOW).toISOString(),
        },
      ],
    });
    let firstRead = true;
    const subject = createUpdateRemediationManager({
      localState: {
        ...durable,
        readRuntimeState: () => {
          const snapshot = durable.readRuntimeState();
          if (firstRead) {
            firstRead = false;
            durable.writeRuntimeState({ ...snapshot, targetVersion: "0.2.13" });
          }
          return snapshot;
        },
      },
    });
    expect(() => subject.completeRestart(TARGET)).toThrow();
    expect(durable.readRuntimeState()).toMatchObject({
      targetVersion: "0.2.13",
      remediations: [{ status: "pending" }],
    });
  });

  it("reports no required action when release impact has no affected stores", () => {
    const status = manager(makeStateDir()).getStatus({ targetVersion: TARGET, impact: {} });

    expect(status.overallStatus).toBe("not-required");
    expect(status.updateCanComplete).toBe(true);
    expect(status.actions).toHaveLength(0);
  });

  it("computes not-required for an empty action list via the early-return guard", () => {
    expect(overallStatus([])).toBe("not-required");
  });

  it("does not throw and reports the single action's status for a single completed action", () => {
    expect(overallStatus([completedAction()])).toBe("completed");
  });

  it("requires user-approved Local Knowledge reindex with scope counts and completion status", async () => {
    const stateDir = makeStateDir();
    touch(join(stateDir, "local-knowledge", "default", "capsules.db"));
    const localKnowledge = fakeLocalKnowledge();
    const subject = manager(stateDir, localKnowledge);

    const pending = subject.getStatus({
      targetVersion: TARGET,
      impact: localKnowledgeImpact,
      persist: true,
    });

    expect(pending.overallStatus).toBe("pending");
    expect(pending.updateCanComplete).toBe(false);
    expect(pending.actions[0]).toMatchObject({
      actionId: "local-knowledge-reindex:local-knowledge",
      status: "pending",
      canDefer: true,
      userApprovalRequired: true,
      scopeCounts: { capsules: 2, documents: 11, vectors: 39 },
    });
    expect(pending.affectedFeatures[0]).toMatchObject({
      featureId: "local-knowledge",
      state: "unavailable",
    });

    const completed = await subject.runAction({
      actionId: "local-knowledge-reindex:local-knowledge",
      targetVersion: TARGET,
      impact: localKnowledgeImpact,
    });

    expect(localKnowledge.runs()).toBe(1);
    expect(completed.overallStatus).toBe("completed");
    expect(completed.updateCanComplete).toBe(true);
    expect(completed.actions[0]?.status).toBe("completed");
  });

  it("repairs affected local-state artifacts without touching customer content", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const stateDir = makeStateDir();
    const memoryDb = join(stateDir, "memory", "keiko-memory.db");
    touch(memoryDb, "sealed-memory");
    chmodSync(memoryDb, 0o644);
    const subject = manager(stateDir);

    const completed = await subject.runAction({
      actionId: "local-state-repair:memory-vault",
      targetVersion: TARGET,
      impact: {
        stateImpact: [
          {
            store: "memory",
            description: "Memory store permissions require repair.",
            remediation: "repair-required",
            userActionRequired: true,
          },
        ],
      },
    });

    expect(completed.actions[0]?.status).toBe("completed");
    expect(statSync(memoryDb).mode & 0o777).toBe(0o600);
  });

  it("keeps manual review blocking when update impact requires migration review", async () => {
    const subject = manager(makeStateDir());
    const status = subject.getStatus({
      targetVersion: TARGET,
      impact: {
        stateImpact: [
          {
            store: "config",
            description: "Configuration migration requires review.",
            remediation: "migration-required",
            userActionRequired: true,
          },
        ],
      },
      persist: true,
    });

    expect(status.overallStatus).toBe("manual-review-required");
    expect(status.updateCanComplete).toBe(false);
    expect(subject.updateCanComplete(TARGET)).toBe(false);
    expect(status.actions[0]).toMatchObject({
      actionId: "manual-review:durable-config",
      status: "manual-review-required",
      cliFallback: "keiko repair",
    });
    await expect(
      subject.runAction({
        actionId: "manual-review:durable-config",
        targetVersion: TARGET,
        impact: {
          stateImpact: [
            {
              store: "config",
              description: "Configuration migration requires review.",
              remediation: "migration-required",
              userActionRequired: true,
            },
          ],
        },
      }),
    ).rejects.toBeInstanceOf(UpdateRemediationError);
  });

  it("does not offer runnable repair when compatibility inspection is incomplete", () => {
    const stateDir = makeStateDir();
    let nested = join(stateDir, "memory");
    for (let depth = 0; depth <= 64; depth += 1) {
      nested = join(nested, "d");
      mkdirSync(nested, { recursive: true });
    }

    const status = manager(stateDir).getStatus({
      targetVersion: TARGET,
      impact: {
        affectedStateStores: ["memory-vault"],
        remediation: "repair-required",
        userActionRequired: true,
      },
    });

    expect(status.actions[0]).toMatchObject({
      actionId: "manual-review:memory-vault",
      kind: "manual-review",
      canRun: false,
      status: "manual-review-required",
    });
  });

  it("allows Local Knowledge reindex to be safely deferred while marking the feature degraded", async () => {
    const subject = manager(makeStateDir(), fakeLocalKnowledge());

    const deferred = await subject.runAction({
      actionId: "local-knowledge-reindex:local-knowledge",
      targetVersion: TARGET,
      impact: localKnowledgeImpact,
      decision: "defer",
    });

    expect(deferred.updateCanComplete).toBe(true);
    expect(deferred.actions[0]?.status).toBe("deferred");
    expect(deferred.affectedFeatures[0]).toMatchObject({
      featureId: "local-knowledge",
      state: "degraded",
    });
  });

  it("uses the injected clock when remediation state is persisted", () => {
    const stateDir = makeStateDir();
    const localState = createUpdateLocalStateManager({
      stateDir,
      now: () => NOW,
      idFactory: () => "event-1",
    });
    const subject = createUpdateRemediationManager({
      localState,
      localKnowledge: fakeLocalKnowledge(),
      now: () => NOW,
    });

    subject.getStatus({
      targetVersion: TARGET,
      impact: localKnowledgeImpact,
      persist: true,
    });

    expect(localState.readRuntimeState().remediations[0]?.updatedAt).toBe(
      new Date(NOW).toISOString(),
    );
  });

  it("rejects concurrent execution of the same remediation action", async () => {
    const localKnowledge = deferredLocalKnowledge();
    const subject = manager(makeStateDir(), localKnowledge);

    const first = subject.runAction({
      actionId: "local-knowledge-reindex:local-knowledge",
      targetVersion: TARGET,
      impact: localKnowledgeImpact,
    });
    await Promise.resolve();

    await expect(
      subject.runAction({
        actionId: "local-knowledge-reindex:local-knowledge",
        targetVersion: TARGET,
        impact: localKnowledgeImpact,
      }),
    ).rejects.toMatchObject({
      code: "UPDATE_REMEDIATION_RUNNING",
      status: 409,
    });
    expect(localKnowledge.runs()).toBe(1);

    localKnowledge.complete();
    await expect(first).resolves.toMatchObject({ overallStatus: "completed" });
  });

  it.each(["same-manager", "another-manager"])(
    "refuses deferral while %s owns unsettled work",
    async (mode) => {
      const stateDir = makeStateDir();
      const localKnowledge = deferredLocalKnowledge();
      const running = manager(stateDir, localKnowledge);
      const deferring = mode === "same-manager" ? running : manager(stateDir, localKnowledge);
      const request = {
        actionId: "local-knowledge-reindex:local-knowledge",
        targetVersion: TARGET,
        impact: localKnowledgeImpact,
      } as const;
      const work = running.runAction(request);
      try {
        await expect(deferring.runAction({ ...request, decision: "defer" })).rejects.toMatchObject({
          code: "UPDATE_REMEDIATION_RUNNING",
          status: 409,
        });
        expect(deferring.updateCanComplete(TARGET)).toBe(false);
        expect(
          createUpdateLocalStateManager({ stateDir }).readRuntimeState().remediations[0],
        ).toMatchObject({ status: "running" });
        expect(localKnowledge.runs()).toBe(1);
      } finally {
        localKnowledge.complete();
        await expect(work).resolves.toMatchObject({ overallStatus: "completed" });
      }
    },
  );

  it.each(["run", "defer"] as const)(
    "rechecks outcome uncertainty under the real action lease before %s",
    async (decision) => {
      const durable = createUpdateLocalStateManager({ stateDir: makeStateDir(), now: () => NOW });
      const localKnowledge = fakeLocalKnowledge();
      const subject = createUpdateRemediationManager({
        localKnowledge,
        localState: {
          ...durable,
          acquireRemediationLease: (actionId, correlationId) => {
            const priorRelease = durable.acquireRemediationLease(actionId);
            if (priorRelease === undefined) throw new Error("Prior owner was not admitted");
            const current = durable.readRuntimeState();
            try {
              durable.writeRuntimeState({
                ...current,
                remediations: [
                  {
                    store: "local-knowledge",
                    remediation: "local-knowledge-reindex-required",
                    status: "running",
                    updatedAt: new Date(NOW).toISOString(),
                    warningCode: "remediation-outcome-uncertain",
                  },
                ],
              });
            } finally {
              priorRelease();
            }
            return durable.acquireRemediationLease(actionId, correlationId);
          },
        },
      });
      await expect(
        subject.runAction({
          actionId: "local-knowledge-reindex:local-knowledge",
          targetVersion: TARGET,
          impact: localKnowledgeImpact,
          decision,
        }),
      ).rejects.toMatchObject({ code: "UPDATE_REMEDIATION_OUTCOME_UNCERTAIN", status: 409 });
      expect(localKnowledge.runs()).toBe(0);
      expect(durable.readRuntimeState().remediations[0]?.warningCode).toBe(
        "remediation-outcome-uncertain",
      );
      const release = durable.acquireRemediationLease("local-knowledge-reindex:local-knowledge");
      expect(release).toBeTypeOf("function");
      release?.();
    },
  );

  it("acquires the durable remediation lease before persisting running state", async () => {
    const stateDir = makeStateDir();
    const localState = createUpdateLocalStateManager({ stateDir, now: () => NOW });
    let observedStatus: string | undefined;
    const inspectingLocalState: UpdateLocalStateManager = {
      ...localState,
      acquireRemediationLease: (actionId) => {
        observedStatus = localState.readRuntimeState().remediations[0]?.status;
        return localState.acquireRemediationLease(actionId);
      },
    };
    const subject = createUpdateRemediationManager({
      localState: inspectingLocalState,
      localKnowledge: fakeLocalKnowledge(),
      now: () => NOW,
    });

    await subject.runAction({
      actionId: "local-knowledge-reindex:local-knowledge",
      targetVersion: TARGET,
      impact: localKnowledgeImpact,
    });

    expect(observedStatus).toBeUndefined();
  });

  it("does not persist running state when another process owns the durable lease", async () => {
    const durable = createUpdateLocalStateManager({ stateDir: makeStateDir(), now: () => NOW });
    const unavailableLease: UpdateLocalStateManager = {
      ...durable,
      acquireRemediationLease: () => undefined,
    };
    const subject = createUpdateRemediationManager({
      localState: unavailableLease,
      localKnowledge: fakeLocalKnowledge(),
      now: () => NOW,
    });

    await expect(
      subject.runAction({
        actionId: "local-knowledge-reindex:local-knowledge",
        targetVersion: TARGET,
        impact: localKnowledgeImpact,
      }),
    ).rejects.toMatchObject({ code: "UPDATE_REMEDIATION_RUNNING" });
    expect(durable.readRuntimeState().remediations).toEqual([]);
  });

  it("releases the durable lease when initial running-state persistence fails", async () => {
    const durable = createUpdateLocalStateManager({ stateDir: makeStateDir(), now: () => NOW });
    let releases = 0;
    const unavailableState: UpdateLocalStateManager = {
      ...durable,
      acquireRemediationLease: () => (): void => {
        releases += 1;
      },
      writeRuntimeState: () => {
        throw new Error("runtime state unavailable");
      },
    };
    const subject = createUpdateRemediationManager({
      localState: unavailableState,
      localKnowledge: fakeLocalKnowledge(),
      now: () => NOW,
    });

    await expect(
      subject.runAction({
        actionId: "local-knowledge-reindex:local-knowledge",
        targetVersion: TARGET,
        impact: localKnowledgeImpact,
      }),
    ).rejects.toThrow("runtime state unavailable");
    expect(releases).toBe(1);
  });

  it("rejects the same remediation from a second manager while the durable lease is live", async () => {
    const stateDir = makeStateDir();
    const localKnowledge = deferredLocalKnowledge();
    const firstManager = manager(stateDir, localKnowledge);
    const secondManager = manager(stateDir, localKnowledge);
    const request = {
      actionId: "local-knowledge-reindex:local-knowledge",
      targetVersion: TARGET,
      impact: localKnowledgeImpact,
    } as const;

    const first = firstManager.runAction(request);
    await Promise.resolve();

    await expect(secondManager.runAction(request)).rejects.toMatchObject({
      code: "UPDATE_REMEDIATION_RUNNING",
      status: 409,
    });
    expect(localKnowledge.runs()).toBe(1);

    localKnowledge.complete();
    await expect(first).resolves.toMatchObject({ overallStatus: "completed" });
  });

  it("resumes an interrupted running remediation as pending after restart", () => {
    const stateDir = makeStateDir();
    const localState = createUpdateLocalStateManager({ stateDir, now: () => NOW });
    localState.writeRuntimeState({
      ...localState.readRuntimeState(),
      targetVersion: TARGET,
      remediations: [
        {
          store: "local-knowledge",
          remediation: "local-knowledge-reindex-required",
          status: "running",
          updatedAt: new Date(NOW - 1).toISOString(),
        },
      ],
      warnings: [],
    });
    const subject = createUpdateRemediationManager({
      localState,
      localKnowledge: fakeLocalKnowledge(),
      now: () => NOW,
    });

    const status = subject.getStatus({ targetVersion: TARGET, impact: localKnowledgeImpact });

    expect(status.actions[0]?.status).toBe("pending");
    expect(status.updateCanComplete).toBe(false);
  });

  it("resumes an interrupted local-state repair after restart when no live lease remains", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const stateDir = makeStateDir();
    const memoryDb = join(stateDir, "memory", "keiko-memory.db");
    touch(memoryDb, "sealed-memory");
    chmodSync(memoryDb, 0o644);
    const localState = createUpdateLocalStateManager({ stateDir, now: () => NOW });
    localState.writeRuntimeState({
      ...localState.readRuntimeState(),
      targetVersion: TARGET,
      remediations: [
        {
          store: "memory-vault",
          remediation: "repair-required",
          status: "running",
          updatedAt: new Date(NOW - 1).toISOString(),
        },
      ],
      warnings: [],
    });
    const subject = createUpdateRemediationManager({ localState, now: () => NOW });

    await expect(
      subject.runAction({
        actionId: "local-state-repair:memory-vault",
        targetVersion: TARGET,
        impact: {
          stateImpact: [
            {
              store: "memory",
              description: "Memory store permissions require repair.",
              remediation: "repair-required",
              userActionRequired: true,
            },
          ],
        },
      }),
    ).resolves.toMatchObject({ overallStatus: "completed" });

    expect(statSync(memoryDb).mode & 0o777).toBe(0o600);
  });

  it("keeps the search model blocker across a restart and clears it after a retry", async () => {
    const dir = makeStateDir();
    const fake = fakeLocalKnowledge("failed");
    const subject = manager(dir, {
      inspect: fake.inspect,
      reindexAll: async () => ({
        ...(await fake.reindexAll()),
        blockedByModelChange: 1,
      }),
    });
    const request = {
      actionId: "local-knowledge-reindex:local-knowledge",
      targetVersion: TARGET,
      impact: localKnowledgeImpact,
    };
    const failed = await subject.runAction(request);
    expect(failed.updateCanComplete).toBe(false);
    expect(failed.actions[0]).toMatchObject({
      status: "pending",
      failure: "search-model-change-open",
    });
    const restarted = manager(dir, fakeLocalKnowledge());
    expect(restarted.getStatus(request).actions[0]?.failure).toBe("search-model-change-open");
    const retried = await restarted.runAction(request);
    expect(retried.actions[0]?.status).toBe("completed");
    expect(retried.actions[0]?.failure).toBeUndefined();
  });

  it("shows a connector sync instruction when the stored index cannot be renewed", async () => {
    const dir = makeStateDir();
    const fake = fakeLocalKnowledge("failed");
    const localState = createUpdateLocalStateManager({ stateDir: dir, now: () => NOW });
    const audited: unknown[] = [];
    const subject = createUpdateRemediationManager({
      localState: {
        ...localState,
        recordAuditEvent: (eventType, payload) => {
          audited.push([eventType, payload?.status]);
          return localState.recordAuditEvent(eventType, payload);
        },
      },
      localKnowledge: {
        inspect: fake.inspect,
        reindexAll: async () => ({
          ...(await fake.reindexAll()),
          needsConnectorSync: 1,
        }),
      },
      now: () => NOW,
    });
    const request = {
      actionId: "local-knowledge-reindex:local-knowledge",
      targetVersion: TARGET,
      impact: localKnowledgeImpact,
    };
    const report = await subject.runAction(request);
    expect(report.overallStatus).toBe("pending");
    expect(report.actions[0]?.failure).toBe("connector-sync-required");
    // The audit says that the update waits, not that a retry failed.
    expect(audited).toEqual([["remediation-blocked", "pending"]]);
    expect(manager(dir, fake).getStatus(request).actions[0]?.failure).toBe(
      "connector-sync-required",
    );
  });

  it("asks for the search model change before connector sync when both block reindexing", async () => {
    const fake = fakeLocalKnowledge("failed");
    const subject = manager(makeStateDir(), {
      inspect: fake.inspect,
      reindexAll: async () => ({
        ...(await fake.reindexAll()),
        failedCapsules: 2,
        blockedByModelChange: 1,
        needsConnectorSync: 1,
      }),
    });
    const report = await subject.runAction({
      actionId: "local-knowledge-reindex:local-knowledge",
      targetVersion: TARGET,
      impact: localKnowledgeImpact,
    });
    expect(report.overallStatus).toBe("pending");
    expect(report.actions[0]?.failure).toBe("search-model-change-open");
  });

  it("retains failures alongside a search model blocker", async () => {
    const fake = fakeLocalKnowledge("failed");
    const subject = manager(makeStateDir(), {
      inspect: fake.inspect,
      reindexAll: async () => ({
        ...(await fake.reindexAll()),
        failedCapsules: 2,
        blockedByModelChange: 1,
      }),
    });
    const report = await subject.runAction({
      actionId: "local-knowledge-reindex:local-knowledge",
      targetVersion: TARGET,
      impact: localKnowledgeImpact,
    });
    expect(report.overallStatus).toBe("failed");
    expect(report.actions[0]?.failure).toBe("search-model-change-open");
  });

  it("records failed remediation and keeps update completion blocked", async () => {
    const subject = manager(makeStateDir(), fakeLocalKnowledge("failed"));

    const failed = await subject.runAction({
      actionId: "local-knowledge-reindex:local-knowledge",
      targetVersion: TARGET,
      impact: localKnowledgeImpact,
    });

    expect(failed.overallStatus).toBe("failed");
    expect(failed.updateCanComplete).toBe(false);
    expect(failed.actions[0]).toMatchObject({
      status: "failed",
      failure: "remediation-execution-failed",
    });
  });

  it("records thrown remediation failures instead of resuming stale running state", async () => {
    const diagnostics: ServerDiagnosticRecord[] = [];
    const subject = createUpdateRemediationManager({
      localState: createUpdateLocalStateManager({ stateDir: makeStateDir(), now: () => NOW }),
      localKnowledge: throwingLocalKnowledge(),
      now: () => NOW,
      diagnostics: { record: (record) => diagnostics.push(record) },
      redactString: (value) => value,
    });

    const failed = await subject.runAction({
      actionId: "local-knowledge-reindex:local-knowledge",
      targetVersion: TARGET,
      impact: localKnowledgeImpact,
    });

    expect(failed.overallStatus).toBe("failed");
    expect(failed.actions[0]).toMatchObject({
      status: "failed",
      failure: "remediation-execution-failed",
    });
    expect(
      subject.getStatus({ targetVersion: TARGET, impact: localKnowledgeImpact }).actions[0]?.status,
    ).toBe("failed");
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        operation: "update.remediation.execute",
        source: "update-remediation.executeDraft",
      }),
    );
    expect(JSON.stringify(diagnostics)).not.toContain("denied source");
  });

  it("keeps a completed side effect visible when terminal audit persistence fails", async () => {
    const diagnostics: ServerDiagnosticRecord[] = [];
    const localKnowledge = fakeLocalKnowledge();
    const durable = createUpdateLocalStateManager({ stateDir: makeStateDir(), now: () => NOW });
    let rejectCompletionAudit = true;
    const unreliable: UpdateLocalStateManager = {
      ...durable,
      recordAuditEvent: (eventType, payload) => {
        if (eventType === "remediation-completed" && rejectCompletionAudit) {
          rejectCompletionAudit = false;
          throw new Error("terminal audit unavailable");
        }
        return durable.recordAuditEvent(eventType, payload);
      },
    };
    const subject = createUpdateRemediationManager({
      localState: unreliable,
      localKnowledge,
      now: () => NOW,
      diagnostics: { record: (record) => diagnostics.push(record) },
    });

    const result = await subject.runAction({
      actionId: "local-knowledge-reindex:local-knowledge",
      targetVersion: TARGET,
      impact: localKnowledgeImpact,
    });

    expect(localKnowledge.runs()).toBe(1);
    expect(result.actions[0]).toMatchObject({
      status: "completed",
    });
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ source: "update-remediation.persistDraftAudit" }),
    );
  });

  it("persists outcome uncertainty and blocks retries when terminal state persistence fails", async () => {
    const diagnostics: ServerDiagnosticRecord[] = [];
    const auditEvents: string[] = [];
    const localKnowledge = fakeLocalKnowledge();
    const durable = createUpdateLocalStateManager({ stateDir: makeStateDir(), now: () => NOW });
    let stateWrites = 0;
    const unreliable: UpdateLocalStateManager = {
      ...durable,
      writeRuntimeState: (state) => {
        stateWrites += 1;
        if (stateWrites === 2) throw new Error("terminal state unavailable");
        return durable.writeRuntimeState(state);
      },
      recordAuditEvent: (eventType, payload) => {
        auditEvents.push(eventType);
        return durable.recordAuditEvent(eventType, payload);
      },
    };
    const subject = createUpdateRemediationManager({
      localState: unreliable,
      localKnowledge,
      now: () => NOW,
      diagnostics: { record: (record) => diagnostics.push(record) },
    });

    const result = await subject.runAction({
      actionId: "local-knowledge-reindex:local-knowledge",
      targetVersion: TARGET,
      impact: localKnowledgeImpact,
    });

    expect(localKnowledge.runs()).toBe(1);
    expect(result.actions[0]).toMatchObject({
      status: "manual-review-required",
      failure: "remediation-outcome-uncertain",
    });
    expect(durable.readRuntimeState().remediations[0]).toMatchObject({
      status: "running",
      warningCode: "remediation-outcome-uncertain",
    });
    expect(auditEvents).toContain("remediation-completed");
    expect(auditEvents).not.toContain("remediation-failed");
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ source: "update-remediation.persistDraftStatus" }),
    );
    await expect(
      subject.runAction({
        actionId: "local-knowledge-reindex:local-knowledge",
        targetVersion: TARGET,
        impact: localKnowledgeImpact,
      }),
    ).rejects.toMatchObject({ code: "UPDATE_REMEDIATION_OUTCOME_UNCERTAIN", status: 409 });
    expect(localKnowledge.runs()).toBe(1);
  });

  // ADR-0173 D5 / g12: each of `recordDraftFailure`'s call sites used to mint its own
  // `randomUUID()`, so a cascade of failures inside a SINGLE `runAction` call (persist fails, then
  // the outcome-uncertainty fallback also fails) reported as if they were unrelated operations.
  // Fails before the fix — two independent random UUIDs practically never match — and passes after,
  // once every reporter reads the one id `runAction` mints at its own start.
  it("shares one correlation id across every diagnostic from a single failing action run", async () => {
    const diagnostics: ServerDiagnosticRecord[] = [];
    const localKnowledge = fakeLocalKnowledge();
    const durable = createUpdateLocalStateManager({ stateDir: makeStateDir(), now: () => NOW });
    let stateWrites = 0;
    const unreliable: UpdateLocalStateManager = {
      ...durable,
      writeRuntimeState: (state) => {
        stateWrites += 1;
        if (stateWrites >= 2) throw new Error("terminal state unavailable");
        return durable.writeRuntimeState(state);
      },
    };
    const subject = createUpdateRemediationManager({
      localState: unreliable,
      localKnowledge,
      now: () => NOW,
      diagnostics: { record: (record) => diagnostics.push(record) },
    });

    await subject.runAction({
      actionId: "local-knowledge-reindex:local-knowledge",
      targetVersion: TARGET,
      impact: localKnowledgeImpact,
    });

    const sources = diagnostics.map((record) => record.source);
    expect(sources).toContain("update-remediation.persistDraftStatus");
    expect(sources).toContain("update-remediation.persistOutcomeUncertainty");
    const correlationIds = new Set(diagnostics.map((record) => record.correlationId));
    expect(correlationIds.size).toBe(1);
  });

  it("threads a caller-supplied correlation id through onto every reported diagnostic", async () => {
    const diagnostics: ServerDiagnosticRecord[] = [];
    const subject = createUpdateRemediationManager({
      localState: createUpdateLocalStateManager({ stateDir: makeStateDir(), now: () => NOW }),
      localKnowledge: throwingLocalKnowledge(),
      now: () => NOW,
      diagnostics: { record: (record) => diagnostics.push(record) },
      redactString: (value) => value,
    });

    await subject.runAction(
      {
        actionId: "local-knowledge-reindex:local-knowledge",
        targetVersion: TARGET,
        impact: localKnowledgeImpact,
      },
      "caller-req-77",
    );

    expect(diagnostics).toContainEqual(expect.objectContaining({ correlationId: "caller-req-77" }));
  });

  it("retains the live lease when neither terminal nor uncertainty state can persist", async () => {
    const localKnowledge = fakeLocalKnowledge();
    const durable = createUpdateLocalStateManager({ stateDir: makeStateDir(), now: () => NOW });
    let stateWrites = 0;
    const unavailableTerminalState: UpdateLocalStateManager = {
      ...durable,
      writeRuntimeState: (state) => {
        stateWrites += 1;
        if (stateWrites > 1) throw new Error("terminal state unavailable");
        return durable.writeRuntimeState(state);
      },
    };
    const subject = createUpdateRemediationManager({
      localState: unavailableTerminalState,
      localKnowledge,
      now: () => NOW,
    });
    const request = {
      actionId: "local-knowledge-reindex:local-knowledge",
      targetVersion: TARGET,
      impact: localKnowledgeImpact,
    } as const;

    expect((await subject.runAction(request)).actions[0]?.status).toBe("pending");
    await expect(subject.runAction(request)).rejects.toMatchObject({
      code: "UPDATE_REMEDIATION_RUNNING",
      status: 409,
    });
    expect(localKnowledge.runs()).toBe(1);
  });

  it("diagnoses a non-throwing terminal audit persistence warning", async () => {
    const diagnostics: ServerDiagnosticRecord[] = [];
    const localKnowledge = fakeLocalKnowledge();
    const durable = createUpdateLocalStateManager({ stateDir: makeStateDir(), now: () => NOW });
    const unreliable: UpdateLocalStateManager = {
      ...durable,
      recordAuditEvent: (eventType, payload) => ({
        ...durable.recordAuditEvent(eventType, payload),
        warning: "Update audit event could not be persisted.",
      }),
    };
    const subject = createUpdateRemediationManager({
      localState: unreliable,
      localKnowledge,
      now: () => NOW,
      diagnostics: { record: (record) => diagnostics.push(record) },
    });

    const result = await subject.runAction({
      actionId: "local-knowledge-reindex:local-knowledge",
      targetVersion: TARGET,
      impact: localKnowledgeImpact,
    });

    expect(result.actions[0]?.status).toBe("completed");
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ source: "update-remediation.persistDraftAudit" }),
    );
  });

  it("treats unsupported owned runtime entries as manual review", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const stateDir = makeStateDir();
    const target = join(tempRoots[0] ?? dirname(stateDir), "outside");
    mkdirSync(target, { recursive: true });
    symlinkSync(target, join(stateDir, "memory"));

    const status = manager(stateDir).getStatus({
      targetVersion: TARGET,
      impact: {
        stateImpact: [
          {
            store: "memory",
            description: "Memory store requires repair.",
            remediation: "repair-required",
            userActionRequired: true,
          },
        ],
      },
    });

    expect(status.overallStatus).toBe("manual-review-required");
    expect(status.actions[0]?.status).toBe("manual-review-required");
  });
});

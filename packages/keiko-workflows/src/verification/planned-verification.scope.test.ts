// #4878: a workflow's verify stage runs its plan inside the host's step scope, so on Windows without
// a container runtime its steps get the step supervisor and the private step copy the server's
// scope provides, instead of being refused for a missing backend.

import { describe, expect, it, vi } from "vitest";
import type { WindowsStepSupervisor } from "@oscharko-dev/keiko-contracts";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { memFs } from "@oscharko-dev/keiko-workspace/testing";
import type { VerificationDeps, VerificationPlan } from "@oscharko-dev/keiko-verification";
import {
  runPlannedVerification,
  type VerificationRunHost,
  type VerificationStepScope,
} from "./planned-verification.js";

const recorded = vi.hoisted(() => ({ deps: [] as VerificationDeps[], events: [] as string[] }));

vi.mock("@oscharko-dev/keiko-verification", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@oscharko-dev/keiko-verification")>();
  return {
    ...actual,
    runVerification: (
      plan: VerificationPlan,
      deps: VerificationDeps,
    ): ReturnType<typeof actual.runVerification> => {
      recorded.deps.push(deps);
      recorded.events.push("run");
      return actual.runVerification({ ...plan, steps: [] }, deps);
    },
  };
});

const ROOT = "/fixture";
const workspace = { root: ROOT } as WorkspaceInfo;
const copy = { root: "/fixture-copy" } as WorkspaceInfo;

function host(scope?: VerificationStepScope): VerificationRunHost {
  return {
    signal: new AbortController().signal,
    now: () => 0,
    deps: { ...(scope === undefined ? {} : { verificationStepScope: scope }) },
  };
}

// No step runs in this test, so the supervisor is never used.
const supervisor = {} as unknown as WindowsStepSupervisor;

describe("the verify stage's step scope (#4878)", () => {
  it("runs the plan inside the scope with the supervisor and the private step copy", async () => {
    recorded.deps = [];
    recorded.events = [];
    const copyFs = memFs(copy.root, {});
    const scope: VerificationStepScope = async (scoped, run) => {
      recorded.events.push(`scope:${scoped.root}`);
      try {
        return await run({
          windowsStepSupervisor: supervisor,
          stepWorkspace: () => copy,
          stepFs: copyFs,
        });
      } finally {
        recorded.events.push("scope-closed");
      }
    };
    await runPlannedVerification(host(scope), workspace, memFs(ROOT, {}), {
      plan: { workspaceRoot: ROOT, steps: [] },
      approvedScriptsDigest: undefined,
    });
    expect(recorded.events).toEqual([`scope:${ROOT}`, "run", "scope-closed"]);
    expect(recorded.deps[0]?.windowsStepSupervisor).toBe(supervisor);
    expect(recorded.deps[0]?.stepWorkspace?.()).toBe(copy);
    expect(recorded.deps[0]?.stepFs).toBe(copyFs);
    expect(recorded.deps[0]?.workspace).toBe(workspace);
  });

  it("runs the plan unchanged when the host's scope adds nothing", async () => {
    recorded.deps = [];
    await runPlannedVerification(
      host((_scoped, run) => run(undefined)),
      workspace,
      memFs(ROOT, {}),
      { plan: { workspaceRoot: ROOT, steps: [] }, approvedScriptsDigest: undefined },
    );
    expect(recorded.deps[0]?.windowsStepSupervisor).toBeUndefined();
    expect(recorded.deps[0]?.stepWorkspace).toBeUndefined();
  });

  it("runs the plan directly when the host has no scope", async () => {
    recorded.deps = [];
    await runPlannedVerification(host(), workspace, memFs(ROOT, {}), {
      plan: { workspaceRoot: ROOT, steps: [] },
      approvedScriptsDigest: undefined,
    });
    expect(recorded.deps).toHaveLength(1);
    expect(recorded.deps[0]?.stepWorkspace).toBeUndefined();
  });

  // The host's scope rejects with the signal's reason, or with the abort of a call it handed it to.
  it.each([
    ["the signal's reason", new Error("stopped"), undefined],
    ["an aborted call", new Error("stopped"), new DOMException("aborted", "AbortError")],
  ])(
    "reports a plan cancelled before its scope started it as cancelled (%s)",
    async (_case, reason, thrown) => {
      const controller = new AbortController();
      controller.abort(reason);
      const left = {
        ...host(() => Promise.reject(thrown ?? reason)),
        signal: controller.signal,
      };
      const planned = {
        plan: { workspaceRoot: ROOT, steps: [] },
        approvedScriptsDigest: undefined,
      };
      recorded.deps = [];
      await runPlannedVerification(left, workspace, memFs(ROOT, {}), planned);
      expect(recorded.deps.map(({ signal }) => signal?.aborted)).toEqual([true]);
      // A scope that fails in a run nobody cancelled stays a failure.
      const broken = host(() => Promise.reject(new Error("copy failed")));
      await expect(
        runPlannedVerification(broken, workspace, memFs(ROOT, {}), planned),
      ).rejects.toThrow("copy failed");
      // So does one that fails for its own reason while the run is being cancelled.
      recorded.deps = [];
      await expect(
        runPlannedVerification(
          { ...broken, signal: controller.signal },
          workspace,
          memFs(ROOT, {}),
          planned,
        ),
      ).rejects.toThrow("copy failed");
      expect(recorded.deps).toEqual([]);
    },
  );

  it("propagates cancellation during scope cleanup without repeating the plan", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled during cleanup");
    const scoped = host(async (_workspace, run) => {
      await run(undefined);
      controller.abort(reason);
      throw reason;
    });
    recorded.deps = [];
    await expect(
      runPlannedVerification({ ...scoped, signal: controller.signal }, workspace, memFs(ROOT, {}), {
        plan: { workspaceRoot: ROOT, steps: [] },
        approvedScriptsDigest: undefined,
      }),
    ).rejects.toBe(reason);
    expect(recorded.deps).toHaveLength(1);
  });

  it("takes the scope's network availability over the host's own answer", async () => {
    recorded.deps = [];
    const scoped = host((_scoped, run) => run({ enforcedNetworkAvailable: true }));
    await runPlannedVerification(
      { ...scoped, deps: { ...scoped.deps, verificationEnforcedNetworkAvailable: false } },
      workspace,
      memFs(ROOT, {}),
      { plan: { workspaceRoot: ROOT, steps: [] }, approvedScriptsDigest: undefined },
    );
    expect(recorded.deps[0]?.enforcedNetworkAvailable).toBe(true);
  });
});

import { describe, expect, it } from "vitest";

import {
  CodingRuntimeRunEffortLedger,
  createCodingRuntimeRunEffortRegistry,
  elapsedMs,
} from "./codingRuntimeRunEffort.js";

function fakeClock(startMs = 1_800_000_000_000): {
  readonly now: () => number;
  readonly advance: (ms: number) => void;
} {
  let current = startMs;
  return {
    now: (): number => current,
    advance: (ms: number): void => {
      current += ms;
    },
  };
}

describe("createCodingRuntimeRunEffortRegistry", () => {
  it("measures each dispatched model call from its reservation to its settlement", () => {
    const clock = fakeClock();
    const registry = createCodingRuntimeRunEffortRegistry({ nowMs: clock.now });
    const first = registry.modelCallReserved("run-a", 1_000);
    clock.advance(3_000);
    registry.modelCallSettled("run-a", first, 1_180);
    const second = registry.modelCallReserved("run-a", 1_400);
    clock.advance(5_000);
    registry.modelCallSettled("run-a", second, 1_400);

    expect(registry.read("run-a")).toEqual({
      modelTurnCount: 2,
      modelDurationMs: 8_000,
      // The second settlement kept the reserved estimate: it is not a provider count.
      promptTokensTotal: 1_180,
      toolInvocationCount: 0,
      workspaceReadCount: 0,
      editCount: 0,
      editRefusedCount: 0,
    });
    expect(registry.read("run-b")).toBeUndefined();
  });

  it("keeps the summed duration exact for overlapping calls of one size", () => {
    const clock = fakeClock();
    const registry = createCodingRuntimeRunEffortRegistry({ nowMs: clock.now });
    const first = registry.modelCallReserved("run-a", 500);
    clock.advance(1_000);
    const second = registry.modelCallReserved("run-a", 500);
    clock.advance(1_000);
    registry.modelCallSettled("run-a", first, 450);
    clock.advance(2_000);
    registry.modelCallSettled("run-a", second, 470);

    expect(registry.read("run-a")).toMatchObject({
      modelTurnCount: 2,
      modelDurationMs: 2_000 + 3_000,
      promptTokensTotal: 920,
    });
  });

  // #3873 review (PR #3876): calls were paired by reservation size, oldest first, so a call that was
  // released unanswered took the start time of an answered call of the same size in flight: a call
  // of 5,000 ms was recorded as 4,900 ms. A settlement now names its own call.
  it("never times an answered call from the reservation of a released one of the same size", () => {
    const clock = fakeClock();
    const registry = createCodingRuntimeRunEffortRegistry({ nowMs: clock.now });
    const answered = registry.modelCallReserved("run-a", 800);
    clock.advance(100);
    const released = registry.modelCallReserved("run-a", 800);
    clock.advance(100);
    registry.modelCallSettled("run-a", released, 0);
    clock.advance(4_800);
    registry.modelCallSettled("run-a", answered, 760);

    expect(registry.read("run-a")).toMatchObject({
      modelTurnCount: 1,
      modelDurationMs: 5_000,
      promptTokensTotal: 760,
    });
  });

  it("times a call from its own reservation however the settlements are ordered", () => {
    const clock = fakeClock();
    const registry = createCodingRuntimeRunEffortRegistry({ nowMs: clock.now });
    const calls = Array.from({ length: 4 }, () => {
      const id = registry.modelCallReserved("run-a", 640);
      clock.advance(250);
      return id;
    });
    // The settlements arrive in an order of their own, every call of one size.
    for (const index of [2, 0, 3, 1]) {
      clock.advance(1_000);
      registry.modelCallSettled("run-a", calls[index], 700 + index);
    }

    // Reserved at 0, 250, 500, 750; the clock reads 1_000 after the four reservations, then settles
    // calls 2, 0, 3, 1 at 2_000, 3_000, 4_000 and 5_000.
    expect(registry.read("run-a")).toMatchObject({
      modelTurnCount: 4,
      modelDurationMs: 2_000 - 500 + (3_000 - 0) + (4_000 - 750) + (5_000 - 250),
    });
  });

  it("answers each reservation an identity of its own, across runs too", () => {
    const registry = createCodingRuntimeRunEffortRegistry();
    const ids = [
      registry.modelCallReserved("run-a", 100),
      registry.modelCallReserved("run-a", 100),
      registry.modelCallReserved("run-b", 100),
    ];

    expect(new Set(ids).size).toBe(3);
    expect(ids.every((id) => id !== undefined)).toBe(true);
  });

  it("counts neither a released call nor a settlement it cannot pair", () => {
    const clock = fakeClock();
    const registry = createCodingRuntimeRunEffortRegistry({ nowMs: clock.now });
    const released = registry.modelCallReserved("run-a", 800);
    clock.advance(500);
    registry.modelCallSettled("run-a", released, 0);
    // The released call is gone: naming it again settles nothing.
    registry.modelCallSettled("run-a", released, 950);
    // A call this registry never reserved, one that named none, and a run it never saw.
    registry.modelCallSettled("run-a", 9_999, 950);
    registry.modelCallSettled("run-a", undefined, 950);
    registry.modelCallSettled("run-unknown", released, 950);
    // An estimate that is not a count is no call.
    expect(registry.modelCallReserved("run-a", -1)).toBeUndefined();

    expect(registry.read("run-a")).toMatchObject({
      modelTurnCount: 0,
      modelDurationMs: 0,
      promptTokensTotal: 0,
    });
    expect(registry.read("run-unknown")).toBeUndefined();
  });

  it("does not settle a call against another run's reservation", () => {
    const clock = fakeClock();
    const registry = createCodingRuntimeRunEffortRegistry({ nowMs: clock.now });
    const other = registry.modelCallReserved("run-b", 300);
    registry.modelCallReserved("run-a", 300);
    clock.advance(1_000);
    registry.modelCallSettled("run-a", other, 310);

    expect(registry.read("run-a")).toMatchObject({ modelTurnCount: 0, modelDurationMs: 0 });
    expect(registry.read("run-b")).toMatchObject({ modelTurnCount: 0 });
  });

  it("counts governed tool calls by their action and answer", () => {
    const registry = createCodingRuntimeRunEffortRegistry();
    registry.toolSettled("run-a", "read", "completed");
    registry.toolSettled("run-a", "read", "denied");
    registry.toolSettled("run-a", "edit", "completed");
    registry.toolSettled("run-a", "edit", "failed");
    registry.toolSettled("run-a", "edit", "cancelled");
    registry.toolSettled("run-a", "edit", "invalid");
    registry.toolSettled("run-a", "verification", "completed");
    registry.toolSettled("run-a", undefined, "invalid");
    registry.toolSettled("run-a", "edit", "observed");

    expect(registry.read("run-a")).toMatchObject({
      toolInvocationCount: 8,
      workspaceReadCount: 1,
      editCount: 1,
      editRefusedCount: 2,
    });
  });
});

describe("CodingRuntimeRunEffortLedger", () => {
  const run = {
    runId: "run-a",
    createdAt: "2026-10-06T10:00:00.000Z",
    updatedAt: "2026-10-06T10:05:00.000Z",
  };

  it("adds the run's verifications, decisions and human waits to the host's counts", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    ledger.verification("run-a");
    ledger.waiting("run-a", true, "2026-10-06T10:01:00.000Z");
    ledger.waiting("run-a", true, "2026-10-06T10:01:30.000Z");
    ledger.waiting("run-a", false, "2026-10-06T10:02:00.000Z");
    ledger.decision("run-a");
    ledger.waiting("run-a", false, "2026-10-06T10:03:00.000Z");

    expect(
      ledger.rollUp(run, {
        modelTurnCount: 2,
        modelDurationMs: 8_000,
        promptTokensTotal: 1_180,
        toolInvocationCount: 2,
        workspaceReadCount: 1,
        editCount: 1,
        editRefusedCount: 0,
      }),
    ).toEqual({
      wallDurationMs: 300_000,
      modelTurnCount: 2,
      modelDurationMs: 8_000,
      promptTokensTotal: 1_180,
      toolInvocationCount: 2,
      workspaceReadCount: 1,
      editCount: 1,
      editRefusedCount: 0,
      verificationCount: 1,
      operatorDecisionCount: 1,
      operatorWaitMs: 60_000,
    });
  });

  it.each([true, false])(
    "keeps a read-only verification result (%s) diagnostic until an edit applies",
    (passed) => {
      const ledger = new CodingRuntimeRunEffortLedger();
      ledger.begin("run-a");
      ledger.verification("run-a", passed, "diagnostic-target");
      expect(ledger.needsVerification("run-a")).toBe(false);
      expect(ledger.rollUp(run, undefined)).toMatchObject({ verificationCount: 1 });
      ledger.edit("run-a");
      expect(ledger.needsVerification("run-a")).toBe(true);
      ledger.verification("run-a", true, "diagnostic-target", ledger.verificationRevision("run-a"));
      expect(ledger.needsVerification("run-a")).toBe(false);
    },
  );

  it("requires actual revision provenance after an edit and ignores a late older pass", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    ledger.edit("run-a");
    const earlier = ledger.verificationRevision("run-a");
    ledger.edit("run-a");
    ledger.verification("run-a", true, "target-a", earlier);
    expect(ledger.needsVerification("run-a")).toBe(true);
    ledger.verification("run-a", true, "target-a");
    expect(ledger.needsVerification("run-a")).toBe(true);
    ledger.verification("run-a", true, "target-a", ledger.verificationRevision("run-a"));
    expect(ledger.needsVerification("run-a")).toBe(false);
    ledger.verification("run-a", false, "target-a", earlier);
    expect(ledger.needsVerification("run-a")).toBe(false);
  });

  it("keeps a later human denial through in-flight completion and subsequent edits", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    const old = ledger.verificationAdmitted("run-a");
    ledger.verificationBlocked("run-a", "verification-command-denied");
    ledger.edit("run-a");
    old?.("target-a");
    expect(ledger.verificationBlockedReason("run-a")).toBe("verification-command-denied");
    const current = ledger.verificationAdmitted("run-a");
    current?.("target-a");
    expect(ledger.verificationBlockedReason("run-a")).toBeUndefined();
    expect(ledger.needsVerification("run-a")).toBe(true);
    ledger.verification("run-a", true, "target-a", ledger.verificationRevision("run-a"));
    expect(ledger.needsVerification("run-a")).toBe(false);
  });

  it("does not make an unexecuted denied lint summary a new failing proof obligation", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    ledger.edit("run-a");
    ledger.verification("run-a", true, "target-test", ledger.verificationRevision("run-a"));
    ledger.verificationBlocked("run-a", "VERIFICATION_NOT_RUN", "target-lint");
    ledger.verification("run-a", false, "target-lint", ledger.verificationRevision("run-a"));
    expect(ledger.needsVerification("run-a")).toBe(false);
    ledger.edit("run-a");
    ledger.verificationAdmitted("run-a")?.("target-test");
    ledger.verification("run-a", true, "target-test", ledger.verificationRevision("run-a"));
    expect(ledger.needsVerification("run-a")).toBe(false);
  });

  // #4931: Windows did not run the script file the check starts. The check was started and proved
  // nothing, so it stays owed: another check that passes never makes the change a verified one.
  it("keeps a check owed whose script file Windows did not run", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    ledger.edit("run-a");
    const refuse = (): void => {
      ledger.verificationBlocked("run-a", "VERIFICATION_NOT_RUN", "target-test", "still-owed");
      ledger.verification("run-a", false, "target-test", ledger.verificationRevision("run-a"));
    };
    refuse();
    expect(ledger.verificationBlockedReason("run-a")).toBe("VERIFICATION_NOT_RUN");
    expect(ledger.failedCheck("run-a")).toBeUndefined();
    ledger.verificationAdmitted("run-a")?.("target-lint");
    ledger.verification("run-a", true, "target-lint", ledger.verificationRevision("run-a"));
    expect(ledger.needsVerification("run-a")).toBe(true);
    expect(ledger.verificationBlockedReason("run-a")).toBe("VERIFICATION_NOT_RUN");
    // Only the check itself settles it, and a later refusal takes its pass back.
    ledger.verificationAdmitted("run-a")?.("target-test");
    ledger.verification("run-a", true, "target-test", ledger.verificationRevision("run-a"));
    expect(ledger.needsVerification("run-a")).toBe(false);
    refuse();
    expect(ledger.needsVerification("run-a")).toBe(true);
  });

  it("lets a check that is still owed not stop the repair of another one that really failed", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    const settle = (target: string, passed: boolean): void => {
      ledger.verificationAdmitted("run-a")?.(target);
      const failure = passed ? undefined : ({ check: "test", failedCount: 1 } as const);
      const revision = ledger.verificationRevision("run-a");
      ledger.verification("run-a", passed, target, revision, failure);
    };
    settle("target-test", true);
    ledger.edit("run-a");
    ledger.verificationBlocked("run-a", "VERIFICATION_NOT_RUN", "target-lint", "still-owed");
    expect(ledger.repairBlockedReason("run-a")).toBe("VERIFICATION_NOT_RUN");
    settle("target-test", false);
    expect(ledger.repairBlockedReason("run-a")).toBeUndefined();
    expect(ledger.failedCheckTarget("run-a")).toMatchObject({ provenOwn: true });
    // A refusal of the failed check itself, or one of the whole run, still stops the repair.
    ledger.verificationBlocked("run-a", "NO_RUNNABLE_STEPS", "target-test");
    expect(ledger.repairBlockedReason("run-a")).toBe("NO_RUNNABLE_STEPS");
    settle("target-test", false);
    ledger.verificationBlocked("run-a", "VERIFICATION_NOT_RUN", "target-test", "still-owed");
    expect(ledger.repairBlockedReason("run-a")).toBe("VERIFICATION_NOT_RUN");
    settle("target-test", false);
    ledger.verificationBlocked("run-a", "verification-command-denied");
    expect(ledger.repairBlockedReason("run-a")).toBe("verification-command-denied");
  });

  it("sends the model to the failed check it can run again, not to one that is owed", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    const failure = { check: "test", failedCount: 1 } as const;
    const settle = (target: string, passed: boolean): void => {
      const revision = ledger.verificationRevision("run-a");
      ledger.verification("run-a", passed, target, revision, passed ? undefined : failure);
    };
    for (const target of ["target-a", "target-b"]) settle(target, true);
    ledger.edit("run-a");
    settle("target-a", false);
    ledger.verificationBlocked("run-a", "VERIFICATION_NOT_RUN", "target-a", "still-owed");
    expect(ledger.failedCheckTarget("run-a")?.target).toBe("target-a");
    settle("target-b", false);
    expect(ledger.failedCheckTarget("run-a")?.target).toBe("target-b");
    expect(ledger.repairBlockedReason("run-a")).toBeUndefined();
  });

  it("remembers that an owed check had passed before the run's next edit", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    ledger.verification("run-a", true, "target-test");
    ledger.verificationBlocked("run-a", "VERIFICATION_NOT_RUN", "target-test", "still-owed");
    ledger.edit("run-a");
    ledger.verificationAdmitted("run-a")?.("target-test");
    ledger.verification("run-a", false, "target-test", ledger.verificationRevision("run-a"), {
      check: "test",
      failedCount: 1,
    });
    expect(ledger.failedCheckTarget("run-a")).toMatchObject({ provenOwn: true });
  });

  it("never admits completion from an earlier record of a reused run id", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    const old = ledger.verificationAdmitted("run-a");
    ledger.begin("run-a");
    ledger.verificationBlocked("run-a", "verification-command-denied");
    old?.("target-a");
    expect(ledger.verificationBlockedReason("run-a")).toBe("verification-command-denied");
  });

  it("preserves blocked selected targets while ignoring an unavailable unrelated lint", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    ledger.edit("run-a");
    ledger.verification("run-a", false, "target-test", ledger.verificationRevision("run-a"));
    ledger.verificationBlocked("run-a", "NO_RUNNABLE_STEPS", "target-lint");
    expect(ledger.verificationBlockedReason("run-a")).toBeUndefined();
    ledger.verificationBlocked("run-a", "NO_RUNNABLE_STEPS", "target-test");
    ledger.edit("run-a");
    expect(ledger.verificationBlockedReason("run-a")).toBe("NO_RUNNABLE_STEPS");
    ledger.verificationAdmitted("run-a")?.("target-test");
    expect(ledger.verificationBlockedReason("run-a")).toBeUndefined();
    expect(ledger.needsVerification("run-a")).toBe(true);
  });

  // #4271 lab (T39): the verifier refused the first package it was pointed at before any target was
  // selected, and that unrelated refusal stopped every repair continuation, although the
  // repository's own test command in the shell would still have evidenced the edit.
  it("keeps a target-scoped refusal from blocking repair while no target is selected", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    ledger.edit("run-a");
    for (const reason of [
      "NO_RUNNABLE_STEPS",
      "PROJECT_NOT_FOUND",
      "WORKSPACE_TRUST_REQUIRED",
      "VERIFICATION_RUNNER_UNAVAILABLE",
      "VERIFICATION_NOT_RUN",
    ] as const)
      ledger.verificationBlocked("run-a", reason, `target-${reason}`);
    expect(ledger.verificationBlockedReason("run-a")).toBeUndefined();
    expect(ledger.needsVerification("run-a")).toBe(true);
    // A run-wide blocker (no target) still stops repair, as a human denial does.
    ledger.verificationBlocked("run-a", "verification-command-denied");
    expect(ledger.verificationBlockedReason("run-a")).toBe("verification-command-denied");
  });

  // #4519: a Mac without a running container runtime refuses the governed verifier, and the run's
  // own shell check is the verification. A refusal after a failing shell check stopped every repair
  // continuation and settled the run as blocked, although that shell could still repair and verify.
  it("lets an evidence-only not-run check neither block repair nor count as a result", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    ledger.edit("run-a");
    ledger.verification("run-a", false, "target-test", ledger.verificationRevision("run-a"));
    ledger.verificationBlocked("run-a", "VERIFICATION_NOT_RUN", "target-test", "evidence-only");
    ledger.verification("run-a", false, "target-test", ledger.verificationRevision("run-a"));
    expect(ledger.verificationBlockedReason("run-a")).toBeUndefined();
    expect(ledger.needsVerification("run-a")).toBe(true);
    // The same refusal without the scope is still the blocker it always was.
    ledger.verificationBlocked("run-a", "VERIFICATION_NOT_RUN", "target-test");
    expect(ledger.verificationBlockedReason("run-a")).toBe("VERIFICATION_NOT_RUN");
  });

  it("counts a shell pass that follows an evidence-only not-run check on an unselected target", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    ledger.edit("run-a");
    ledger.verificationBlocked("run-a", "VERIFICATION_NOT_RUN", "target-test", "evidence-only");
    expect(ledger.needsVerification("run-a")).toBe(true);
    ledger.verificationAdmitted("run-a")?.("target-test");
    ledger.verification("run-a", true, "target-test", ledger.verificationRevision("run-a"));
    expect(ledger.verificationBlockedReason("run-a")).toBeUndefined();
    expect(ledger.needsVerification("run-a")).toBe(false);
  });

  it("keeps a shell pass when an evidence-only not-run check follows it", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    ledger.edit("run-a");
    ledger.verificationAdmitted("run-a")?.("target-test");
    ledger.verification("run-a", true, "target-test", ledger.verificationRevision("run-a"));
    ledger.verificationBlocked("run-a", "VERIFICATION_NOT_RUN", "target-test", "evidence-only");
    ledger.verification("run-a", false, "target-test", ledger.verificationRevision("run-a"));
    expect(ledger.verificationBlockedReason("run-a")).toBeUndefined();
    expect(ledger.needsVerification("run-a")).toBe(false);
  });

  it("fails closed to zero host counts and reports only the wall time of an unobserved run", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    expect(ledger.rollUp(run, undefined)).toMatchObject({
      wallDurationMs: 300_000,
      modelTurnCount: 0,
      toolInvocationCount: 0,
      operatorWaitMs: 0,
    });
    ledger.forget("run-a");
    expect(ledger.rollUp(run, undefined)).toEqual({ wallDurationMs: 300_000 });
    expect(elapsedMs("not-a-date", run.updatedAt)).toBe(0);
    expect(elapsedMs(run.updatedAt, run.createdAt)).toBe(0);
  });

  // #4491: documentation alone needs no check; a path-less edit stays code.
  it("demands no verification for an edit of documentation alone, and keeps earlier results", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    ledger.edit("run-a", ["README.md", "docs/guide.md"]);
    expect(ledger.needsVerification("run-a")).toBe(false);
    expect(ledger.documentationOnly("run-a")).toBe(true);
    ledger.edit("run-a", ["src/a.ts"]);
    expect(ledger.needsVerification("run-a")).toBe(true);
    expect(ledger.documentationOnly("run-a")).toBe(false);
    ledger.verification("run-a", true, "t", ledger.verificationRevision("run-a"));
    expect(ledger.needsVerification("run-a")).toBe(false);
    ledger.edit("run-a", ["CHANGELOG.md"]);
    expect(ledger.verificationRevision("run-a")).toBe(1);
    expect(ledger.needsVerification("run-a")).toBe(false);
  });

  it("treats an edit that names no path as code", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    ledger.edit("run-a");
    expect(ledger.needsVerification("run-a")).toBe(true);
    ledger.begin("run-b");
    ledger.edit("run-b", []);
    expect(ledger.needsVerification("run-b")).toBe(true);
  });

  it("holds the failed check of the run's last code change until the next edit or a pass", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    expect(ledger.failedCheck("run-a")).toBeUndefined();
    ledger.edit("run-a", ["src/a.ts"]);
    const revision = ledger.verificationRevision("run-a");
    ledger.verification("run-a", false, "t", revision, { check: "test", failedCount: 2 });
    expect(ledger.failedCheck("run-a")).toEqual({ check: "test", failedCount: 2 });
    ledger.verification("run-a", true, "t", revision);
    expect(ledger.failedCheck("run-a")).toBeUndefined();
    ledger.verification("run-a", false, "t", revision, { check: "test", failedCount: 1 });
    ledger.edit("run-a", ["src/b.ts"]);
    expect(ledger.failedCheck("run-a")).toBeUndefined();
  });

  it("ignores a failed result that belongs to an earlier edit revision", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    ledger.edit("run-a", ["src/a.ts"]);
    const stale = ledger.verificationRevision("run-a");
    ledger.edit("run-a", ["src/b.ts"]);
    ledger.verification("run-a", false, "t", stale, { check: "lint", failedCount: 5 });
    expect(ledger.failedCheck("run-a")).toBeUndefined();
  });

  // A revision-less failure (the supervised/sidecar producer) cannot be placed in time, so it fails
  // closed: it is recorded even over a known state, and it keeps what the target proved before the
  // edit, so the repair phase still knows the run itself broke a check that had passed.
  it("records a revision-less failure and keeps the target's pass from before the edit", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    ledger.verification("run-a", true, "t", ledger.verificationRevision("run-a"));
    ledger.edit("run-a", ["src/a.ts"]);
    ledger.verification("run-a", false, "t", undefined, { check: "test", failedCount: 1 });
    expect(ledger.failedCheckTarget("run-a")).toEqual({
      target: "t",
      failure: { check: "test", failedCount: 1 },
      provenOwn: true,
    });
  });

  it("keeps the pass from before the edit through the production executed observer", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    ledger.verificationAdmitted("run-a")?.("t");
    ledger.verification("run-a", true, "t", ledger.verificationRevision("run-a"));
    ledger.edit("run-a", ["src/a.ts"]);
    ledger.verificationAdmitted("run-a")?.("t");
    ledger.verification("run-a", false, "t", ledger.verificationRevision("run-a"), {
      check: "test",
      failedCount: 1,
    });
    expect(ledger.failedCheckTarget("run-a")).toEqual({
      target: "t",
      failure: { check: "test", failedCount: 1 },
      provenOwn: true,
    });
  });

  it("leaves a target that never passed unproven through the production executed observer", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    ledger.edit("run-a", ["src/a.ts"]);
    ledger.verificationAdmitted("run-a")?.("t");
    ledger.verification("run-a", false, "t", ledger.verificationRevision("run-a"), {
      check: "test",
      failedCount: 1,
    });
    expect(ledger.failedCheckTarget("run-a")?.provenOwn).toBe(false);
  });

  it("never lets a stale revision-less pass or a stale stamped failure rewrite a known target", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    ledger.verification("run-a", true, "t", ledger.verificationRevision("run-a"));
    ledger.edit("run-a", ["src/a.ts"]);
    const stale = ledger.verificationRevision("run-a");
    ledger.edit("run-a", ["src/b.ts"]);
    ledger.verification("run-a", true, "t", undefined);
    ledger.verification("run-a", false, "t", stale, { check: "lint", failedCount: 5 });
    expect(ledger.failedCheck("run-a")).toBeUndefined();
    ledger.verification("run-a", false, "t", ledger.verificationRevision("run-a"), {
      check: "test",
      failedCount: 2,
    });
    expect(ledger.failedCheckTarget("run-a")?.provenOwn).toBe(true);
  });

  it("names no failed check for a run whose check never ran or could not start", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("run-a");
    ledger.edit("run-a", ["src/a.ts"]);
    ledger.verification("run-a", null, "t", ledger.verificationRevision("run-a"));
    ledger.verificationBlocked("run-a", "VERIFICATION_RUNNER_UNAVAILABLE");
    expect(ledger.failedCheck("run-a")).toBeUndefined();
    expect(ledger.verificationBlockedReason("run-a")).toBe("VERIFICATION_RUNNER_UNAVAILABLE");
  });

  // #4492: a follow-up of a change left without a passing check owes that check.
  it("fails only a follow-up whose own check of an unverified change failed", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("question");
    ledger.inheritVerificationDebt("question", true);
    expect(ledger.needsVerification("question")).toBe(false);
    ledger.begin("rerun");
    ledger.inheritVerificationDebt("rerun", true);
    ledger.verification("rerun", false, "test");
    expect(ledger.needsVerification("rerun")).toBe(true);
    ledger.begin("unrelated");
    ledger.inheritVerificationDebt("unrelated", false);
    ledger.verification("unrelated", false, "test");
    expect(ledger.needsVerification("unrelated")).toBe(false);
  });

  it("hands an unpaid verification debt on past settlement until a check passes", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("question");
    ledger.inheritVerificationDebt("question", true);
    ledger.forget("question");
    expect(ledger.carriesVerificationDebt("question")).toBe(true);
    ledger.begin("stopped");
    ledger.inheritVerificationDebt("stopped", ledger.carriesVerificationDebt("question"));
    ledger.verification("stopped", true, "lint");
    ledger.verification("stopped", false, "test");
    ledger.forget("stopped");
    expect(ledger.carriesVerificationDebt("stopped")).toBe(true);
    ledger.begin("paid");
    ledger.inheritVerificationDebt("paid", ledger.carriesVerificationDebt("stopped"));
    ledger.verification("paid", true, "test");
    ledger.forget("paid");
    expect(ledger.carriesVerificationDebt("paid")).toBe(false);
    expect(ledger.carriesVerificationDebt("never-seen")).toBe(false);
  });

  // Follows the 2026-11-28 owner decision: a run that ended succeeded without any check after its
  // last code change is no failure, but its follow-up still owes the check.
  it("hands the debt of a run that ran no check on to its follow-up although it did not fail", () => {
    const ledger = new CodingRuntimeRunEffortLedger();
    ledger.begin("edited");
    ledger.edit("edited", ["src/a.ts"]);
    expect(ledger.needsVerification("edited")).toBe(true);
    ledger.handVerificationDebtOn("edited");
    ledger.forget("edited");
    expect(ledger.carriesVerificationDebt("edited")).toBe(true);
    ledger.begin("docs");
    ledger.edit("docs", ["README.md"]);
    ledger.forget("docs");
    expect(ledger.carriesVerificationDebt("docs")).toBe(false);
  });
});

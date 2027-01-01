import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";

import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { createCodingRunAdmission } from "./coding-runtime/codingRunAdmission.js";
import {
  checkoutReservation,
  claimCheckoutForUndo,
  holdWorkbenchCheckout,
  registerWorkbenchRunCheckouts,
  sameCheckout,
  workbenchCheckoutHeld,
  workbenchCheckoutOwned,
} from "./workbench-checkout.js";

// #4681: a run owns a checkout by its immutable run ID and workspace, independent of its window.
let base: string;
let checkout: string;
let checkoutAlias: string;
let otherCheckout: string;
let runRoots: Map<string, string>;
let unregister: (() => void) | undefined;

function reservation(
  runId: string,
  workspaceRoot = checkout,
  admission = createCodingRunAdmission(),
): ReturnType<typeof checkoutReservation> {
  return checkoutReservation({
    admission,
    hasBlockingRun: () => false,
    runId,
    workspaceRoot,
  });
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "keiko-workbench-checkout-")));
  checkout = join(base, "repo");
  checkoutAlias = join(base, "repo-alias");
  otherCheckout = join(base, "worktree");
  // Path identities are tested by the production callback, including a symlink spelling.
  mkdirSync(checkout);
  symlinkSync(checkout, checkoutAlias, "dir");
  runRoots = new Map();
  unregister = registerWorkbenchRunCheckouts((root, exceptRunId) =>
    [...runRoots].some(
      ([runId, runningRoot]) => runId !== exceptRunId && sameCheckout(runningRoot, root),
    ),
  );
});

afterEach(() => {
  unregister?.();
  unregister = undefined;
  rmSync(base, { recursive: true, force: true });
});

describe("the run-owned shared-checkout reservation (#4681)", () => {
  it("refuses while another exact run owns the same physical checkout", () => {
    runRoots.set("run-peer", checkoutAlias);
    expect(reservation("run-current").reserve()).toBeUndefined();
    expect(workbenchCheckoutHeld(checkout)).toBe(false);
  });

  it("excludes only the exact owner run and holds the checkout through its branch step", () => {
    runRoots.set("run-current", checkoutAlias);
    const claim = reservation("run-current").reserve();
    if (claim === undefined) throw new Error("expected the owning run to reserve its checkout");
    expect(workbenchCheckoutHeld(checkout)).toBe(true);
    expect(reservation("run-peer").reserve()).toBeUndefined();
    claim();
    expect(workbenchCheckoutHeld(checkout)).toBe(false);
  });

  it("lets an undo and a person's Git step exclude each other", () => {
    runRoots.set("run-settled", checkout);
    const undo = claimCheckoutForUndo(checkoutAlias, "correlation-undo");
    expect(undo).toBeTypeOf("function");
    expect(claimCheckoutForUndo(checkout, "correlation-undo")).toBeUndefined();
    expect(holdWorkbenchCheckout(checkout)).toBeUndefined();
    undo?.();
    expect(workbenchCheckoutHeld(checkout)).toBe(false);
  });

  it("hands the use of the checkout to the owner of the runs", () => {
    unregister?.();
    unregister = registerWorkbenchRunCheckouts((_root, _run, _branch, use) => !use?.leavesFiles);
    expect(reservation("").reserve()).toBeUndefined();
    const claim = reservation("").reserve({ leavesFiles: true });
    expect(claim).toBeTypeOf("function");
    claim?.();
  });

  it("allows a run in a different checkout", () => {
    runRoots.set("run-peer", otherCheckout);
    const claim = reservation("run-current").reserve();
    expect(typeof claim).toBe("function");
    claim?.();
  });

  it("refuses a second run while native admission reserves the exact checkout", () => {
    const admission = createCodingRunAdmission();
    const release = admission.reserveStartingWorkspace("run-starting", {
      managedWorktreePath: checkout,
    } as WorkspaceInstance);
    if (release === undefined) throw new Error("expected native start to reserve the checkout");
    try {
      expect(reservation("run-other", checkoutAlias, admission).reserve()).toBeUndefined();
    } finally {
      release();
    }
    const after = reservation("run-after", checkoutAlias, admission).reserve();
    expect(typeof after).toBe("function");
    after?.();
  });

  it("refuses while the Git Client's branch switch holds the checkout", () => {
    const release = holdWorkbenchCheckout(checkout);
    try {
      expect(reservation("run-current").reserve()).toBeUndefined();
    } finally {
      release?.();
    }
  });

  it("rejects a released checkout reservation after the same directory is reserved again", () => {
    const first = holdWorkbenchCheckout(checkout);
    if (first === undefined) throw new Error("Expected the first checkout reservation");
    expect(workbenchCheckoutOwned(checkoutAlias, first)).toBe(true);
    first();
    const next = holdWorkbenchCheckout(checkoutAlias);
    if (next === undefined) throw new Error("Expected the replacement checkout reservation");
    try {
      expect(workbenchCheckoutOwned(checkout, first)).toBe(false);
      first();
      expect(workbenchCheckoutOwned(checkout, next)).toBe(true);
    } finally {
      next();
    }
  });

  it("fails closed when the native checkout directory cannot be proved", () => {
    const missing = join(base, "missing-checkout");
    const checkoutClaim = reservation("run-current", missing);
    expect(checkoutClaim.blocked()).toBe(true);
    expect(checkoutClaim.reserve()).toBeUndefined();
  });

  it("logs a refused reservation without exposing a checkout path", () => {
    runRoots.set("run-peer", checkout);
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      expect(reservation("run-current").reserve()).toBeUndefined();
    } finally {
      resetServerLogger();
    }
    const refused = sink.events.filter(
      (event) => event.op === "coding-runtime.workbench-checkout.refused",
    );
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({
      extra: { reason: "workbench-run-active" },
    });
    expect(JSON.stringify(refused)).not.toContain(checkout);
  });
});

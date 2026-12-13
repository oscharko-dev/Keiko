import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";

import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";

import {
  createTaskBranchCheckoutClaim,
  holdWorkbenchCheckout,
  workbenchCheckoutHeld,
} from "./workbench-checkout.js";

// #4681 (owner decision 2026-12-12): the shared-checkout claim of a Workbench's governed task
// branches, as the server composes it per slot. Its own run is the one switching; any other slot's
// run in the same checkout refuses it, and a different checkout or worktree does not.

let base: string;
let checkout: string;
let otherCheckout: string;
// What each slot's `workbenchRunCheckout` reader reports.
let runCheckouts: Map<number, () => string | undefined>;

function local(repositoryRoot: string): WorkspaceInstance {
  return { executionLocation: "local", repositoryRoot } as WorkspaceInstance;
}

function claimFor(
  slot: number,
  instance: WorkspaceInstance | undefined = local(checkout),
): ReturnType<typeof createTaskBranchCheckoutClaim> {
  return createTaskBranchCheckoutClaim({
    slot,
    runCheckouts,
    getInstance: (workspaceId) => (workspaceId === "ws" ? instance : undefined),
  });
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "keiko-workbench-checkout-")));
  checkout = join(base, "repo");
  otherCheckout = join(base, "worktree");
  runCheckouts = new Map();
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("the shared-checkout claim of a governed task branch (#4681)", () => {
  it("refuses while another slot's run uses the same checkout", () => {
    runCheckouts.set(0, () => checkout);
    runCheckouts.set(1, () => checkout);
    expect(claimFor(1)("ws", "corr")).toBe("refused");
    expect(workbenchCheckoutHeld(checkout)).toBe(false);
  });

  it("holds the checkout when only its own slot's run uses it, until released", () => {
    runCheckouts.set(1, () => checkout);
    runCheckouts.set(2, () => undefined);
    const claim = claimFor(1)("ws", "corr");
    if (claim === "refused") throw new Error("expected the claim to be granted");
    expect(workbenchCheckoutHeld(checkout)).toBe(true);
    // A second claim (another slot's task branch or the Git Client) is refused meanwhile.
    expect(claimFor(2)("ws", "corr")).toBe("refused");
    claim();
    expect(workbenchCheckoutHeld(checkout)).toBe(false);
  });

  it("allows a peer run in a different checkout or worktree", () => {
    runCheckouts.set(0, () => otherCheckout);
    const claim = claimFor(1)("ws", undefined);
    expect(typeof claim).toBe("function");
    if (typeof claim === "function") claim();
  });

  it("refuses while the Git Client's branch switch holds the checkout", () => {
    const release = holdWorkbenchCheckout(checkout);
    try {
      expect(claimFor(1)("ws", undefined)).toBe("refused");
    } finally {
      release?.();
    }
  });

  it("refuses a workspace that is no Local checkout or is unknown (fail closed) and logs why", () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      expect(
        claimFor(1, {
          executionLocation: "worktree",
          repositoryRoot: checkout,
        } as WorkspaceInstance)("ws", "corr-not-local"),
      ).toBe("refused");
      expect(claimFor(1)("unknown", undefined)).toBe("refused");
    } finally {
      resetServerLogger();
    }
    const refused = sink.events.filter(
      (event) => event.op === "coding-runtime.workbench-checkout.refused",
    );
    expect(refused).toHaveLength(2);
    expect(refused[0]).toMatchObject({
      correlationId: "corr-not-local",
      extra: { reason: "workspace-not-local" },
    });
    expect(workbenchCheckoutHeld(checkout)).toBe(false);
  });
});

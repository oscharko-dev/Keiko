import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../../tests/support/buffered-server-log.js";
import type { GitProcessResult } from "../gitRoutes.js";
import { HumanWriteGateTimeoutError } from "../coding-runtime/nativeWriteGate.js";
import {
  holdWorkbenchCheckout,
  registerWorkbenchRunCheckouts,
  workbenchCheckoutHeld,
} from "../workbench-checkout.js";
import { PULL_REQUEST_SWITCH_TIMEOUT_MS, switchToPullRequestBranch } from "./pullRequestSwitch.js";

const gate = vi.hoisted(() => ({ refuse: false }));
vi.mock("../coding-runtime/nativeWriteGate.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../coding-runtime/nativeWriteGate.js")>();
  return {
    ...original,
    runHumanWorkspaceWrite: (
      ...args: Parameters<typeof original.runHumanWorkspaceWrite>
    ): Promise<unknown> => {
      if (!gate.refuse) return original.runHumanWorkspaceWrite(...args);
      args[3]?.onTimeout?.("human", 1234);
      return Promise.reject(new original.HumanWriteGateTimeoutError());
    },
  };
});

const SHA = "a".repeat(40);
let sink: BufferedServerLogSink;

beforeEach(() => {
  gate.refuse = false;
  sink = createBufferedServerLogSink();
});

function git(partial: Partial<GitProcessResult>): GitProcessResult {
  return { exitCode: 0, signal: null, stdout: "", stderr: "", truncated: false, ...partial };
}

function request(
  run: (args: readonly string[]) => Promise<GitProcessResult>,
  ignoredInTheWay: () => Promise<boolean | undefined> = () => Promise.resolve(true),
): Parameters<typeof switchToPullRequestBranch>[0] {
  return {
    root: "/work/repository",
    branch: "pull/7",
    sha: SHA,
    activityLog: sink,
    correlationId: "corr-switch",
    run,
    ignoredInTheWay,
  };
}

const OVERWRITE_STOP = git({
  exitCode: 128,
  stderr: "error: The following untracked working tree files would be overwritten by checkout",
});

function settledLine(): Record<string, unknown> | undefined {
  const event = sink.events
    .filter((entry) => entry.op === "git.delivery.pr-checkout.switched")
    .at(-1);
  expectActivityLogProof(
    "git.delivery.pr-checkout.switched.emitted-line",
    formatActivityLogProofLine(event ?? {}),
  );
  return event === undefined ? undefined : { ...event.extra, correlationId: event.correlationId };
}

describe("the pull request switch", () => {
  it("is not held to a short time: a large checkout may take many minutes", () => {
    expect(PULL_REQUEST_SWITCH_TIMEOUT_MS).toBeGreaterThanOrEqual(10 * 60_000);
  });

  it("does not switch a checkout held by a Workbench run", async () => {
    const run = vi.fn(() => Promise.resolve(git({})));
    const held = { ...request(run), reserveCheckoutMutation: (): undefined => undefined };
    await expect(switchToPullRequestBranch(held)).resolves.toEqual({
      outcome: "blocked",
      reason: "checkout-busy",
    });
    expect(run).not.toHaveBeenCalled();
    expect(sink.events.at(-1)).toMatchObject({
      op: "git.delivery.dispatch.no-spawn",
      correlationId: "corr-switch",
      extra: { operation: "branch-switch", reason: "checkout-busy" },
    });
  });

  it("does not start a switch whose turn stopped before acquiring the write gate", async () => {
    const stop = new AbortController();
    stop.abort();
    const run = vi.fn(() => Promise.resolve(git({})));
    const aborted = { ...request(run), signal: stop.signal };
    await expect(switchToPullRequestBranch(aborted)).resolves.toEqual({
      outcome: "blocked",
      reason: "turn-aborted",
    });
    expect(run).not.toHaveBeenCalled();
    expect(sink.events.at(-1)).toMatchObject({
      op: "git.delivery.dispatch.no-spawn",
      correlationId: "corr-switch",
      extra: { operation: "branch-switch", reason: "cancelled" },
    });
  });

  it("refuses a switch when authority was lost during the last checkout proof", async () => {
    const run = vi.fn(() => Promise.resolve(git({})));
    let active = true;
    const revoked = {
      ...request(run),
      current: (): boolean => active,
      checkCheckout: (): Promise<undefined> => {
        active = false;
        return Promise.resolve(undefined);
      },
    };
    await expect(switchToPullRequestBranch(revoked)).resolves.toEqual({
      outcome: "blocked",
      reason: "authority-denied",
    });
    expect(run).not.toHaveBeenCalled();
    expect(sink.events.at(-1)).toMatchObject({
      op: "git.delivery.dispatch.no-spawn",
      errorKind: "authority-denied",
      correlationId: "corr-switch",
      extra: { operation: "branch-switch" },
    });
  });

  it("records a completed switch with its duration and exit code", async () => {
    const result = await switchToPullRequestBranch(request(() => Promise.resolve(git({}))));
    expect(result).toEqual({ outcome: "completed" });
    expect(settledLine()).toMatchObject({
      status: "succeeded",
      exitCode: 0,
      correlationId: "corr-switch",
    });
  });

  it("reports a run that timed out as a timeout, saying files may remain", async () => {
    const result = await switchToPullRequestBranch(
      request(() => Promise.resolve(git({ exitCode: 128, timedOut: true, truncated: true }))),
    );
    expect(result).toEqual({ outcome: "failed", reason: "checkout-timed-out" });
    expect(settledLine()).toMatchObject({ status: "failed", reason: "timeout" });
    expect(sink.events.at(-1)).toMatchObject({ level: "warn", errorKind: "timeout" });
  });

  it("names an ignored file in the way as its own reason", async () => {
    const result = await switchToPullRequestBranch(
      request(() =>
        Promise.resolve(
          git({
            exitCode: 128,
            stderr:
              "error: The following untracked working tree files would be overwritten by checkout",
          }),
        ),
      ),
    );
    expect(result).toEqual({ outcome: "blocked", reason: "ignored-file-overwrite" });
    expect(settledLine()).toMatchObject({ status: "blocked", reason: "ignored-file-overwrite" });
  });

  it.each([
    ["an ordinary untracked file", false],
    ["an unreadable check", undefined],
  ] as const)(
    "reports Git's overwrite stop as an untracked file in the way, never an ignored one, for %s",
    async (_case, ignored) => {
      const result = await switchToPullRequestBranch(
        request(
          () => Promise.resolve(OVERWRITE_STOP),
          () => Promise.resolve(ignored),
        ),
      );
      expect(result).toEqual({ outcome: "blocked", reason: "dirty-worktree" });
      expect(settledLine()).toMatchObject({
        status: "blocked",
        reason: "untracked-file-overwrite",
      });
    },
  );

  it("keeps every other refusal of Git a precondition failure", async () => {
    const result = await switchToPullRequestBranch(
      request(() => Promise.resolve(git({ exitCode: 128, stderr: "fatal: nope" }))),
    );
    expect(result).toEqual({ outcome: "failed", reason: "precondition-failed" });
    expect(settledLine()).toMatchObject({ status: "failed", reason: "git-refused", exitCode: 128 });
  });

  it("records a switch that waited too long for a runtime write, and never ran Git", async () => {
    gate.refuse = true;
    const run = vi.fn(() => Promise.resolve(git({})));
    const result = await switchToPullRequestBranch(request(run));
    expect(result).toEqual({ outcome: "blocked", reason: "checkout-busy" });
    expect(run).not.toHaveBeenCalled();
    expect(settledLine()).toMatchObject({ status: "failed", reason: "write-gate-timeout" });
    // The gate's own refusal line, the way the governed writes report it.
    expect(sink.events.some((entry) => entry.op !== "git.delivery.pr-checkout.switched")).toBe(
      true,
    );
  });

  it("hands Git the no-overwrite-ignore switch of the fetched commit", async () => {
    const run = vi.fn((_args: readonly string[]) => Promise.resolve(git({})));
    await switchToPullRequestBranch(request(run));
    expect(run.mock.calls[0]?.[0]).toEqual([
      "switch",
      "--no-track",
      "--no-overwrite-ignore",
      "--create",
      "pull/7",
      "--end-of-options",
      SHA,
    ]);
    expect(HumanWriteGateTimeoutError).toBeDefined();
  });
});

// Parallel Coding Workbenches (owner decision 2026-12-12) may share this checkout: the switch moves
// its HEAD, so it runs under the one shared-checkout claim.
describe("the pull request switch and the shared checkout", () => {
  it("is refused as a conflict, without running Git, while another branch change holds it", async () => {
    const release = holdWorkbenchCheckout("/work/repository");
    const run = vi.fn(() => Promise.resolve(git({})));
    try {
      const result = await switchToPullRequestBranch(request(run));
      expect(result).toEqual({ outcome: "failed", reason: "conflict" });
      expect(run).not.toHaveBeenCalled();
    } finally {
      release?.();
    }
  });

  it("is refused as a conflict while a Workbench's run uses the checkout", async () => {
    const unregister = registerWorkbenchRunCheckouts(
      (candidate) => candidate === "/work/repository",
    );
    const run = vi.fn(() => Promise.resolve(git({})));
    try {
      const result = await switchToPullRequestBranch(request(run));
      expect(result).toEqual({ outcome: "failed", reason: "conflict" });
      expect(run).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it("holds the claim while Git runs and gives it back afterwards", async () => {
    let heldDuringRun = false;
    const result = await switchToPullRequestBranch(
      request(() => {
        heldDuringRun = workbenchCheckoutHeld("/work/repository");
        return Promise.resolve(git({}));
      }),
    );
    expect(result).toEqual({ outcome: "completed" });
    expect(heldDuringRun).toBe(true);
    expect(workbenchCheckoutHeld("/work/repository")).toBe(false);
  });
});

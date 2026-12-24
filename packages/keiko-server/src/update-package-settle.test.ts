import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { UpdateInstallMode, UpdateSession } from "@oscharko-dev/keiko-contracts";
import { CommandTimeoutError, type CommandResult } from "@oscharko-dev/keiko-tools";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import type { ServerLogEvent } from "./observability/index.js";
import { updateCandidateInstallIdentity } from "./update-candidate-authority.js";
import { createUpdateLocalStateManager } from "./update-local-state.js";
import { KEIKO_UI_LAUNCH_ID_ENV } from "@oscharko-dev/keiko-contracts/runtime/ui-launch";
import { detectUpdateInstallMode, type UpdateRuntimeFacts } from "./update-install-mode.js";
import type {
  PackageActivationOutcome,
  PackageActivationReason,
} from "./update-package-activator.js";
import {
  PackageStageError,
  type PackageStage,
  type PackageUpdateStager,
} from "./update-package-stage.js";
import {
  createUpdateSessionManager,
  type UpdateSessionManager,
  type UpdateSessionManagerOptions,
} from "./update-session.js";

// How a session of an npm update ends once Keiko was started again, and how it restarts Keiko.

const OLD = "1.0.0";
const NEW = "1.1.0";
const MODE: UpdateInstallMode = detectUpdateInstallMode({
  packageRoot: "/usr/local/lib/node_modules/@oscharko-dev/keiko",
  packageName: "@oscharko-dev/keiko",
  packageManagerHint: "npm",
  installScope: "global",
});
const LAUNCHED = {
  KEIKO_UI_PORT: "4100",
  KEIKO_UI_HOST: "127.0.0.1",
  KEIKO_STATE_DIR: "/home/sample/.keiko",
  [KEIKO_UI_LAUNCH_ID_ENV]: "launch-1",
};
const PORT = 4100;

const SUCCEEDED: CommandResult = {
  command: "npm",
  args: [],
  exitCode: 0,
  signal: null,
  stdout: "",
  stderr: "",
  durationMs: 1,
  timedOut: false,
  truncated: false,
};

interface Situation {
  version: string;
  pending: boolean;
  reason: PackageActivationReason | undefined;
  outcome?: PackageActivationOutcome;
  others?: readonly number[];
}

function stagerFor(situation: Situation): PackageUpdateStager {
  const stage: PackageStage = {
    environment: {},
    publish: () => Promise.resolve(),
    discard: () => Promise.resolve(),
  };
  return {
    prepare: () => Promise.resolve(stage),
    covers: () => true,
    announce: vi.fn(() => Promise.resolve()),
    otherPorts: () => Promise.resolve(situation.others ?? []),
    isPending: () => situation.pending,
    // Like production: only the Keiko that prepared the update learns how it ended.
    takeResult: (_mode, sessionId, settle): void => {
      settle(
        situation.reason === undefined || sessionId === undefined
          ? undefined
          : {
              schemaVersion: 1,
              sessionId,
              correlationId: "update-correlation",
              fromVersion: OLD,
              targetVersion: NEW,
              outcome: situation.outcome ?? "rolled-back",
              reason: situation.reason,
              durationMs: 1,
            },
      );
    },
    removeLeftovers: vi.fn(() => Promise.resolve()),
  };
}

function startedUpdate(
  situation: Situation,
  options: UpdateSessionManagerOptions,
): UpdateSessionManager {
  const install = updateCandidateInstallIdentity(MODE);
  if (install === undefined) throw new Error("test installation is not supported");
  const manager = createUpdateSessionManager({
    detector: () => MODE,
    currentVersion: () => situation.version,
    packageStager: stagerFor(situation),
    runCommandImpl: () => Promise.resolve(SUCCEEDED),
    candidateAuthority: {
      issue: () => undefined,
      consume: () => ({
        ok: true,
        installMode: MODE,
        impact: { affectedStateStores: [], stateImpact: [], userActionRequired: false },
        snapshot: {
          schemaVersion: "1",
          candidateId: "candidate-1",
          currentVersion: OLD,
          targetVersion: NEW,
          channel: "stable",
          install,
          release: { source: "github-release", tag: `v${NEW}` },
          releaseImpactDigest: "f".repeat(64),
          issuedAt: "2026-12-22T00:00:00.000Z",
          expiresAt: "2099-12-22T00:10:00.000Z",
        },
      }),
    },
    ...options,
  });
  manager.start({
    candidateId: "candidate-1",
    confirmationDigest: "a".repeat(64),
    executionToken: "b".repeat(64),
  });
  return manager;
}

async function preparedUpdate(
  situation: Situation,
  options: UpdateSessionManagerOptions = {},
): Promise<UpdateSessionManager> {
  const manager = startedUpdate(situation, options);
  await vi.waitFor(() => {
    expect(manager.getStatus().activeSession?.phase).toBe("restart-required");
  });
  return manager;
}

function lastSession(manager: UpdateSessionManager): UpdateSession | undefined {
  return manager.getStatus().lastSession;
}

describe("settleAfterRestart", () => {
  it("closes the update when the new version runs, without anybody confirming it", async () => {
    const situation: Situation = { version: OLD, pending: true, reason: undefined };
    const manager = await preparedUpdate(situation, { portableCompletionGate: () => true });
    situation.version = NEW;
    situation.pending = false;
    manager.settleAfterRestart?.(PORT);
    expect(lastSession(manager)?.phase).toBe("succeeded");
  });

  it("leaves the update open while the prepared version still waits for a start", async () => {
    const manager = await preparedUpdate({ version: OLD, pending: true, reason: undefined });
    manager.settleAfterRestart?.(PORT);
    expect(manager.getStatus().activeSession?.phase).toBe("restart-required");
  });

  it.each([
    ["start-failed", "package-activation-failed", "did not start"],
    ["files-in-use", "package-files-in-use", "Another program"],
    ["stage-missing", "package-activation-failed", "was not switched in"],
    ["installation-changed", "package-replaced-meanwhile", "Another version of Keiko"],
    [undefined, "package-activation-failed", "was not switched in"],
  ] as const)("says that the old version stays after %s", async (reason, failureReason, text) => {
    const manager = await preparedUpdate({ version: OLD, pending: false, reason });
    manager.settleAfterRestart?.(PORT);
    expect(lastSession(manager)).toMatchObject({
      phase: "failed",
      failureReason,
      retryable: true,
      restartRequired: false,
    });
    expect(lastSession(manager)?.message).toContain(text);
  });

  it("makes this Keiko known to the other starts of its installation, on the port it listens on", async () => {
    const situation: Situation = { version: OLD, pending: true, reason: undefined };
    const packageStager = stagerFor(situation);
    // Started through pnpm or yarn it cannot update itself, but its folder can still be moved.
    const facts = (): UpdateRuntimeFacts => ({ packageRoot: "/opt/lib/node_modules/keiko" });
    const manager = await preparedUpdate(situation, { packageStager, facts });
    manager.settleAfterRestart?.(4555);
    expect(packageStager.announce).toHaveBeenCalledExactlyOnceWith(
      "/opt/lib/node_modules/keiko",
      4555,
    );
  });

  it("offers the restart again after a start that could not switch yet", async () => {
    const manager = await preparedUpdate(
      { version: OLD, pending: true, reason: undefined },
      { processEnv: LAUNCHED },
    );
    manager.settleAfterRestart?.(PORT);
    expect(manager.getStatus().activeSession?.restartCommandPreview?.args[0]).toBe("restart");
  });

  it("reads as ready, not as a recovery, after a start that could not switch yet", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "keiko-settle-"));
    const situation: Situation = { version: OLD, pending: true, reason: undefined };
    const localState = (): ReturnType<typeof createUpdateLocalStateManager> =>
      createUpdateLocalStateManager({ stateDir });
    await preparedUpdate(situation, { localState: localState() });
    const events: ServerLogEvent[] = [];
    const restarted = createUpdateSessionManager({
      activityLog: { write: (event): void => void events.push(event) },
      processEnv: LAUNCHED,
      detector: () => MODE,
      currentVersion: () => OLD,
      packageStager: stagerFor(situation),
      localState: localState(),
    });
    restarted.settleAfterRestart?.(PORT);
    expect(restarted.getStatus().activeSession).toMatchObject({
      phase: "restart-required",
      lifecycle: { phase: "handoff-pending" },
    });
    expect(restarted.getStatus().activeSession?.message).not.toContain("recovery");
    expect(events.at(-1)).toMatchObject({ extra: { phase: "handoff-pending" } });
    rmSync(stateDir, { recursive: true, force: true });
  });

  // The new version listened, closed the update and then failed: the start went back afterwards.
  it("takes a success back when the new version did not survive its start", async () => {
    const situation: Situation = { version: OLD, pending: true, reason: undefined };
    const manager = await preparedUpdate(situation, { portableCompletionGate: () => true });
    Object.assign(situation, { version: NEW, pending: false });
    manager.settleAfterRestart?.(PORT);
    expect(lastSession(manager)?.phase).toBe("succeeded");
    Object.assign(situation, { version: OLD, reason: "start-failed" });
    manager.settleAfterRestart?.(PORT);
    expect(lastSession(manager)).toMatchObject({
      phase: "failed",
      lifecycle: { phase: "failed" },
      failureReason: "package-activation-failed",
      retryable: true,
    });
    expect(lastSession(manager)?.message).toContain("went back");
  });

  // A power loss between handing the version over and noting it: counted as interrupted, then switched.
  it.each([
    ["activated", NEW, "succeeded"],
    ["activated", OLD, "failed"],
    ["not-activated", NEW, "failed"],
  ] as const)(
    "corrects an interrupted update that was %s (now %s)",
    async (outcome, version, phase) => {
      const situation: Situation = { version: OLD, pending: false, reason: undefined };
      const manager = await preparedUpdate(situation);
      manager.settleAfterRestart?.(PORT);
      expect(lastSession(manager)?.phase).toBe("failed");
      Object.assign(situation, { version, reason: "none", outcome });
      manager.settleAfterRestart?.(PORT);
      expect(lastSession(manager)).toMatchObject({ phase, lifecycle: { phase } });
    },
  );

  it("leaves a success alone that was not undone", async () => {
    const situation: Situation = { version: OLD, pending: true, reason: undefined };
    const manager = await preparedUpdate(situation, { portableCompletionGate: () => true });
    Object.assign(situation, { version: NEW, pending: false });
    manager.settleAfterRestart?.(PORT);
    Object.assign(situation, { reason: "stop-failed", outcome: "kept-after-failed-start" });
    manager.settleAfterRestart?.(PORT);
    expect(lastSession(manager)?.phase).toBe("succeeded");
  });

  it("never lets a start fail over it", async () => {
    const events: ServerDiagnosticRecord[] = [];
    const situation: Situation = { version: OLD, pending: true, reason: undefined };
    const stager = {
      ...stagerFor(situation),
      takeResult: (): never => {
        throw new Error("unreadable /home/sample/secret");
      },
    };
    const manager = await preparedUpdate(situation, {
      packageStager: stager,
      diagnostics: { record: (event): void => void events.push(event) },
    });
    expect(() => {
      manager.settleAfterRestart?.(PORT);
    }).not.toThrow();
    expect(manager.getStatus().activeSession?.phase).toBe("restart-required");
    expect(events.at(-1)?.operation).toBe("update.session.settle-restart");
    expect(JSON.stringify(events)).not.toContain("/home/sample");
  });
});

describe("an install that is ended", () => {
  // npm works beside the running version, so ending it hard at the time limit damages nothing: the
  // unfinished folder is discarded and the same update can be started again.
  it("discards what npm had written when the time limit ends it", async () => {
    const situation: Situation = { version: OLD, pending: false, reason: undefined };
    const discard = vi.fn(() => Promise.resolve());
    const publish = vi.fn(() => Promise.resolve());
    const manager = startedUpdate(situation, {
      packageStager: {
        ...stagerFor(situation),
        prepare: () => Promise.resolve({ environment: {}, publish, discard }),
      },
      runCommandImpl: () => Promise.reject(new CommandTimeoutError("npm", 1)),
    });
    await vi.waitFor(() => {
      expect(lastSession(manager)).toMatchObject({
        phase: "failed",
        failureReason: "timed-out",
        retryable: true,
        restartRequired: false,
      });
    });
    expect(discard).toHaveBeenCalledExactlyOnceWith("npm-failed");
    expect(publish).not.toHaveBeenCalled();
  });
});

interface EndedInstall {
  readonly manager: UpdateSessionManager;
  readonly discard: ReturnType<typeof vi.fn>;
  readonly publish: ReturnType<typeof vi.fn>;
}

function installEndingWith(
  publish: PackageStage["publish"],
  options: UpdateSessionManagerOptions = {},
): EndedInstall {
  const situation: Situation = { version: OLD, pending: false, reason: undefined };
  const discard = vi.fn(() => Promise.resolve());
  const published = vi.fn(publish);
  const manager = startedUpdate(situation, {
    packageStager: {
      ...stagerFor(situation),
      prepare: () => Promise.resolve({ environment: {}, publish: published, discard }),
    },
    ...options,
  });
  return { manager, discard, publish: published };
}

describe("an install beside the running version", () => {
  it("gives npm longer than a direct install, since ending it damages nothing", async () => {
    const limits: (number | undefined)[] = [];
    for (const covered of [true, false]) {
      const situation: Situation = { version: OLD, pending: true, reason: undefined };
      const stager = stagerFor(situation);
      startedUpdate(situation, {
        packageStager: covered
          ? stager
          : { ...stager, prepare: (): Promise<undefined> => Promise.resolve(undefined) },
        runCommandImpl: (input) => {
          limits.push(input.timeoutMs);
          return Promise.resolve(SUCCEEDED);
        },
      });
    }
    await vi.waitFor(() => {
      expect(limits).toHaveLength(2);
    });
    expect(limits[0]).toBeGreaterThan(limits[1] ?? Number.POSITIVE_INFINITY);
  });

  it("discards what a failed npm left and names the exit", async () => {
    const { manager, discard, publish } = installEndingWith(() => Promise.resolve(), {
      runCommandImpl: () => Promise.resolve({ ...SUCCEEDED, exitCode: 1 }),
    });
    await vi.waitFor(() => {
      expect(lastSession(manager)).toMatchObject({
        phase: "failed",
        failureReason: "non-zero-exit",
      });
    });
    expect(discard).toHaveBeenCalledExactlyOnceWith("npm-failed");
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([
    ["cancelled", "cancelled", "cancelled"],
    ["impact-mismatch", "failed", "package-verification-failed"],
    ["runtime-missing", "failed", "package-verification-failed"],
    ["write-failed", "failed", "package-preparation-failed"],
  ] as const)("ends with the real reason after %s", async (reason, phase, failureReason) => {
    const { manager } = installEndingWith(() => Promise.reject(new PackageStageError(reason)));
    await vi.waitFor(() => {
      expect(lastSession(manager)).toMatchObject({ phase, failureReason, restartRequired: false });
    });
  });

  it("hands a cancellation to the very last step", async () => {
    let cancelledAtEnd: boolean | undefined;
    const { manager } = installEndingWith((cancelled) => {
      manager.cancel();
      cancelledAtEnd = cancelled();
      return Promise.reject(new PackageStageError("cancelled"));
    });
    await vi.waitFor(() => {
      expect(lastSession(manager)?.phase).toBe("cancelled");
    });
    expect(cancelledAtEnd).toBe(true);
  });

  it("runs no npm while another Keiko prepares an update of the same installation", async () => {
    const situation: Situation = { version: OLD, pending: false, reason: undefined };
    const runCommandImpl = vi.fn();
    const manager = startedUpdate(situation, {
      packageStager: {
        ...stagerFor(situation),
        prepare: () => Promise.reject(new PackageStageError("in-progress-elsewhere")),
      },
      runCommandImpl,
    });
    await vi.waitFor(() => {
      expect(lastSession(manager)).toMatchObject({
        phase: "failed",
        failureReason: "package-update-elsewhere",
        retryable: true,
      });
    });
    expect(runCommandImpl).not.toHaveBeenCalled();
  });
});

describe("restart", () => {
  it("restarts this Keiko on its own port and state directory", async () => {
    const restarter = vi.fn(() => true);
    const events: ServerLogEvent[] = [];
    const manager = await preparedUpdate(
      { version: OLD, pending: true, reason: undefined },
      {
        processEnv: LAUNCHED,
        restarter,
        activityLog: { write: (event): void => void events.push(event) },
      },
    );
    expect((await manager.restart?.())?.phase).toBe("restart-required");
    expect(restarter).toHaveBeenCalledWith(
      [
        "restart",
        "--port",
        LAUNCHED.KEIKO_UI_PORT,
        "--host",
        LAUNCHED.KEIKO_UI_HOST,
        "--state-dir",
        LAUNCHED.KEIKO_STATE_DIR,
      ],
      manager.getStatus().activeSession?.correlationId,
    );
    // The end of this process is explained in its log.
    expect(events.at(-1)).toMatchObject({
      op: "update.session.lifecycle",
      correlationId: manager.getStatus().activeSession?.correlationId,
      extra: { eventKind: "restart-requested", targetVersion: NEW },
    });
  });

  it.each([
    ["its launch is unknown", {}, true],
    ["it runs in a terminal", { ...LAUNCHED, [KEIKO_UI_LAUNCH_ID_ENV]: undefined }, true],
    ["the command cannot be handed over", LAUNCHED, false],
  ])("names the manual way when %s", async (_name, processEnv, handedOver) => {
    const manager = await preparedUpdate(
      { version: OLD, pending: true, reason: undefined },
      { processEnv, restarter: () => handedOver },
    );
    await expect(manager.restart?.()).rejects.toThrow(
      expect.objectContaining({ code: "UPDATE_RESTART_UNAVAILABLE", status: 409 }),
    );
  });

  it("names the other Keiko that has to be stopped first", async () => {
    const restarter = vi.fn(() => true);
    const manager = await preparedUpdate(
      { version: OLD, pending: true, reason: undefined, others: [4200, 4300] },
      { processEnv: LAUNCHED, restarter },
    );
    await expect(manager.restart?.()).rejects.toThrow(
      expect.objectContaining({
        code: "UPDATE_RESTART_OTHER_RUNNING",
        status: 409,
        message: expect.stringContaining("4200, 4300") as string,
      }),
    );
    expect(restarter).not.toHaveBeenCalled();
  });

  it("names `keiko start` for a Keiko that runs in a terminal", async () => {
    const manager = await preparedUpdate(
      { version: OLD, pending: true, reason: undefined },
      { processEnv: { ...LAUNCHED, [KEIKO_UI_LAUNCH_ID_ENV]: undefined } },
    );
    expect(manager.getStatus().activeSession?.restartCommandPreview?.args[0]).toBe("start");
  });

  it("does nothing while no update waits for it", async () => {
    const restarter = vi.fn(() => true);
    const manager = createUpdateSessionManager({ detector: () => MODE, restarter });
    await expect(manager.restart?.()).rejects.toThrow(
      expect.objectContaining({ code: "UPDATE_RESTART_NOT_PENDING", status: 409 }),
    );
    expect(restarter).not.toHaveBeenCalled();
  });
});

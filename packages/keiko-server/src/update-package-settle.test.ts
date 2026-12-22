import { describe, expect, it, vi } from "vitest";
import type { UpdateInstallMode, UpdateSession } from "@oscharko-dev/keiko-contracts";
import { CommandTimeoutError } from "@oscharko-dev/keiko-tools";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import { updateCandidateInstallIdentity } from "./update-candidate-authority.js";
import { detectUpdateInstallMode } from "./update-install-mode.js";
import type { PackageActivationReason } from "./update-package-activator.js";
import type { PackageStage, PackageUpdateStager } from "./update-package-stage.js";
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
};

interface Situation {
  version: string;
  pending: boolean;
  reason: PackageActivationReason | undefined;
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
    isPending: () => situation.pending,
    takeResult: () =>
      situation.reason === undefined
        ? undefined
        : {
            schemaVersion: 1,
            sessionId: "session-1",
            correlationId: "update-correlation",
            fromVersion: OLD,
            targetVersion: NEW,
            outcome: "rolled-back",
            reason: situation.reason,
            durationMs: 1,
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
    runCommandImpl: () =>
      Promise.resolve({
        command: "npm",
        args: [],
        exitCode: 0,
        signal: null,
        stdout: "",
        stderr: "",
        durationMs: 1,
        timedOut: false,
        truncated: false,
      }),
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
    manager.settleAfterRestart?.();
    expect(lastSession(manager)?.phase).toBe("succeeded");
  });

  it("leaves the update open while the prepared version still waits for a start", async () => {
    const manager = await preparedUpdate({ version: OLD, pending: true, reason: undefined });
    manager.settleAfterRestart?.();
    expect(manager.getStatus().activeSession?.phase).toBe("restart-required");
  });

  it.each([
    ["start-failed", "did not start"],
    ["files-in-use", "Another program"],
    ["stage-missing", "was not switched in"],
    [undefined, "was not switched in"],
  ] as const)("says that the old version stays after %s", async (reason, text) => {
    const manager = await preparedUpdate({ version: OLD, pending: false, reason });
    manager.settleAfterRestart?.();
    expect(lastSession(manager)).toMatchObject({
      phase: "failed",
      failureReason: "package-activation-failed",
      retryable: true,
      restartRequired: false,
    });
    expect(lastSession(manager)?.message).toContain(text);
    expect(lastSession(manager)?.message).toContain("was lost");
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
      manager.settleAfterRestart?.();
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

describe("restart", () => {
  it("restarts this Keiko on its own port and state directory", async () => {
    const restarter = vi.fn(() => true);
    const manager = await preparedUpdate(
      { version: OLD, pending: true, reason: undefined },
      { processEnv: LAUNCHED, restarter },
    );
    expect(manager.restart?.().phase).toBe("restart-required");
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
  });

  it.each([
    ["its launch is unknown", {}, true],
    ["the command cannot be handed over", LAUNCHED, false],
  ])("names the manual way when %s", async (_name, processEnv, handedOver) => {
    const manager = await preparedUpdate(
      { version: OLD, pending: true, reason: undefined },
      { processEnv, restarter: () => handedOver },
    );
    expect(() => manager.restart?.()).toThrow(
      expect.objectContaining({ code: "UPDATE_RESTART_UNAVAILABLE", status: 409 }),
    );
  });

  it("does nothing while no update waits for it", () => {
    const restarter = vi.fn(() => true);
    const manager = createUpdateSessionManager({ detector: () => MODE, restarter });
    expect(() => manager.restart?.()).toThrow(
      expect.objectContaining({ code: "UPDATE_RESTART_NOT_PENDING", status: 409 }),
    );
    expect(restarter).not.toHaveBeenCalled();
  });
});

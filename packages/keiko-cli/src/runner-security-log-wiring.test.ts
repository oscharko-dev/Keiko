import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLogLossCounters,
  resetActivityLogLossCountersForTests,
  validateRegisteredActivityLogEvent,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import type { SecurityLogSink } from "@oscharko-dev/keiko-security";
import { emitPortableLaunchFailed } from "./portable-launch-failure.js";
import type { CliIo } from "./runner.js";
import { createCliSecurityLogSink } from "./security-log.js";
import {
  INSTALL_LAYOUT_CORRELATION_ID_ENV,
  INSTALL_LAYOUT_OVERRIDES_ENV,
  installLayoutOverrideActivityLogEvent,
  writeInstallLayoutOverrideEvidence,
} from "./install-layout.js";

type CliSecurityLogSinkFactory = (stateDir: string) => SecurityLogSink;
interface SecurityAwareCommandDeps {
  readonly securityLogSinkFactory?: CliSecurityLogSinkFactory | undefined;
}
type SecurityAwareCommand = (
  args: readonly string[],
  io: CliIo,
  env: EnvSource,
  deps?: SecurityAwareCommandDeps,
) => number | Promise<number>;
type ActivityAwareCommand = (
  args: readonly string[],
  io: CliIo,
  env: EnvSource,
  deps?: { readonly activityLogSinkFactory?: CliSecurityLogSinkFactory | undefined },
) => number | Promise<number>;
type SecurityAwareLifecycleCommand = (
  command: "start" | "stop" | "status" | "restart",
  args: readonly string[],
  io: CliIo,
  env: EnvSource,
  deps?: SecurityAwareCommandDeps,
) => Promise<number>;
type ActivityLogModule = Pick<
  typeof import("@oscharko-dev/keiko-activity-log"),
  "createActivityLogSink"
>;
type PersistedServerLogEvent = Parameters<
  ReturnType<ActivityLogModule["createActivityLogSink"]>["write"]
>[0];

const commandMocks = vi.hoisted(() => ({
  loadActivityLog: vi.fn<() => Promise<ActivityLogModule>>(),
  audit: vi.fn<ActivityAwareCommand>(),
  launcher: vi.fn<SecurityAwareCommand>(),
  lifecycle: vi.fn<SecurityAwareLifecycleCommand>(),
  portable: vi.fn<SecurityAwareCommand>(),
  repair: vi.fn<SecurityAwareCommand>(),
  support: vi.fn<ActivityAwareCommand>(),
  ui: vi.fn<ActivityAwareCommand>(),
  uninstall: vi.fn<SecurityAwareCommand>(),
}));

vi.mock("./lazy-modules.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lazy-modules.js")>();
  return { ...actual, loadActivityLog: commandMocks.loadActivityLog };
});
vi.mock("./portable.js", () => ({ runPortableCli: commandMocks.portable }));
vi.mock("./audit.js", () => ({ runAuditCli: commandMocks.audit }));
vi.mock("./launcher.js", () => ({ runLauncherCli: commandMocks.launcher }));
vi.mock("./lifecycle.js", () => ({ runLifecycleCli: commandMocks.lifecycle }));
vi.mock("./repair.js", () => ({ runRepairCli: commandMocks.repair }));
vi.mock("./support.js", () => ({ runSupportCli: commandMocks.support }));
vi.mock("./ui.js", () => ({ runUiCli: commandMocks.ui }));
vi.mock("./uninstall.js", () => ({ runUninstallCli: commandMocks.uninstall }));

import { runCli } from "./runner.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform");

function io(): CliIo {
  return { out: (): void => undefined, err: (): void => undefined };
}

function commandSecurityFactory(
  call: Parameters<SecurityAwareCommand> | undefined,
): CliSecurityLogSinkFactory | undefined {
  return call?.[3]?.securityLogSinkFactory;
}

function commandActivityFactory(
  call: Parameters<ActivityAwareCommand> | undefined,
): CliSecurityLogSinkFactory | undefined {
  return call?.[3]?.activityLogSinkFactory;
}

function lifecycleSecurityFactory(
  call: Parameters<SecurityAwareLifecycleCommand> | undefined,
): CliSecurityLogSinkFactory | undefined {
  return call?.[4]?.securityLogSinkFactory;
}

function capturedSecurityFactories(): {
  readonly repair: CliSecurityLogSinkFactory | undefined;
  readonly uninstall: CliSecurityLogSinkFactory | undefined;
  readonly portable: CliSecurityLogSinkFactory | undefined;
  readonly launcher: CliSecurityLogSinkFactory | undefined;
  readonly start: CliSecurityLogSinkFactory | undefined;
  readonly restart: CliSecurityLogSinkFactory | undefined;
} {
  return {
    repair: commandSecurityFactory(commandMocks.repair.mock.calls[0]),
    uninstall: commandSecurityFactory(commandMocks.uninstall.mock.calls[0]),
    portable: commandSecurityFactory(commandMocks.portable.mock.calls[0]),
    launcher: commandSecurityFactory(commandMocks.launcher.mock.calls[0]),
    start: lifecycleSecurityFactory(commandMocks.lifecycle.mock.calls[0]),
    restart: lifecycleSecurityFactory(commandMocks.lifecycle.mock.calls[1]),
  };
}

beforeEach(() => {
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  commandMocks.loadActivityLog.mockReset();
  commandMocks.audit.mockReset().mockResolvedValue(46);
  commandMocks.launcher.mockReset().mockReturnValue(44);
  commandMocks.lifecycle.mockReset().mockResolvedValue(45);
  commandMocks.portable.mockReset().mockResolvedValue(43);
  commandMocks.repair.mockReset().mockReturnValue(41);
  commandMocks.support.mockReset().mockResolvedValue(47);
  commandMocks.ui.mockReset().mockResolvedValue(48);
  commandMocks.uninstall.mockReset().mockResolvedValue(42);
});

afterEach(() => {
  if (platform !== undefined) Object.defineProperty(process, "platform", platform);
  vi.restoreAllMocks();
});

describe("Windows CLI security-log production wiring", () => {
  it("persists layout evidence for every install-layout consumer outside read-only targets", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    const written: PersistedServerLogEvent[] = [];
    const createActivityLogSink = vi.fn<ActivityLogModule["createActivityLogSink"]>(() => ({
      write: (event): void => {
        written.push(event);
      },
    }));
    commandMocks.loadActivityLog.mockResolvedValue({ createActivityLogSink });
    commandMocks.repair.mockImplementation((_args, _io, env, deps) => {
      writeInstallLayoutOverrideEvidence(deps?.securityLogSinkFactory?.("/state"), env);
      return 41;
    });
    commandMocks.audit.mockImplementation((_args, _io, env, deps) => {
      writeInstallLayoutOverrideEvidence(deps?.activityLogSinkFactory?.("/control"), env);
      return 46;
    });
    for (const command of [commandMocks.launcher, commandMocks.portable, commandMocks.uninstall]) {
      command.mockImplementation((_args, _io, env, deps) => {
        writeInstallLayoutOverrideEvidence(deps?.securityLogSinkFactory?.("/state"), env);
        return 41;
      });
    }
    for (const command of [commandMocks.support, commandMocks.ui]) {
      command.mockImplementation((_args, _io, env, deps) => {
        writeInstallLayoutOverrideEvidence(deps?.activityLogSinkFactory?.("/state"), env);
        return 41;
      });
    }
    const evidenceEnv = (): EnvSource => ({
      [INSTALL_LAYOUT_OVERRIDES_ENV]: "cli-bin",
      [INSTALL_LAYOUT_CORRELATION_ID_ENV]: "00000000-0000-4000-8000-000000000001",
    });

    await expect(
      Promise.resolve(runCli(["audit", "local-state"], io(), evidenceEnv())),
    ).resolves.toBe(46);
    await expect(Promise.resolve(runCli(["repair"], io(), evidenceEnv()))).resolves.toBe(41);
    await expect(
      Promise.resolve(runCli(["launcher", "install"], io(), evidenceEnv())),
    ).resolves.toBe(41);
    await expect(
      Promise.resolve(runCli(["uninstall", "--launchers"], io(), evidenceEnv())),
    ).resolves.toBe(41);
    await expect(Promise.resolve(runCli(["portable", "setup"], io(), evidenceEnv()))).resolves.toBe(
      41,
    );
    await expect(Promise.resolve(runCli(["support", "export"], io(), evidenceEnv()))).resolves.toBe(
      41,
    );
    await expect(Promise.resolve(runCli(["ui"], io(), evidenceEnv()))).resolves.toBe(41);

    const auditFactory = commandActivityFactory(commandMocks.audit.mock.calls[0]);
    expect(typeof auditFactory).toBe("function");
    expect(commandMocks.audit).toHaveBeenCalledWith(
      ["local-state"],
      expect.anything(),
      expect.anything(),
      {
        activityLogSinkFactory: auditFactory,
      },
    );
    expect(commandMocks.loadActivityLog).toHaveBeenCalledTimes(7);
    expect(createActivityLogSink).toHaveBeenCalledTimes(7);
    expect(written).toHaveLength(7);
    expect(written.every(({ op }) => op === "cli.install-layout.normalized")).toBe(true);
    expect(written.map((event) => validateRegisteredActivityLogEvent(event).op)).toEqual(
      Array.from({ length: 7 }, () => "cli.install-layout.normalized"),
    );
  });

  it("supplies a deferred sink to every Windows security command without loading the server graph", async () => {
    const commandIo = io();
    const env = { KEIKO_STATE_DIR: String.raw`C:\Keiko\state` };

    await expect(Promise.resolve(runCli(["repair", "--dry-run"], commandIo, env))).resolves.toBe(
      41,
    );
    await expect(Promise.resolve(runCli(["uninstall", "--dry-run"], commandIo, env))).resolves.toBe(
      42,
    );
    await expect(
      Promise.resolve(runCli(["portable", "resolve-root"], commandIo, env)),
    ).resolves.toBe(43);
    await expect(
      Promise.resolve(runCli(["launcher", "install", "--dry-run"], commandIo, env)),
    ).resolves.toBe(44);
    await expect(Promise.resolve(runCli(["start", "--open"], commandIo, env))).resolves.toBe(45);
    await expect(Promise.resolve(runCli(["restart", "--open"], commandIo, env))).resolves.toBe(45);

    const factories = capturedSecurityFactories();
    for (const factory of [
      factories.repair,
      factories.uninstall,
      factories.portable,
      factories.launcher,
      factories.start,
      factories.restart,
    ]) {
      expect(typeof factory).toBe("function");
    }
    expect(commandMocks.repair).toHaveBeenCalledWith(["--dry-run"], commandIo, env, {
      securityLogSinkFactory: factories.repair,
    });
    expect(commandMocks.uninstall).toHaveBeenCalledWith(["--dry-run"], commandIo, env, {
      securityLogSinkFactory: factories.uninstall,
    });
    expect(commandMocks.portable).toHaveBeenCalledWith(["resolve-root"], commandIo, env, {
      securityLogSinkFactory: factories.portable,
    });
    expect(commandMocks.launcher).toHaveBeenCalledWith(["install", "--dry-run"], commandIo, env, {
      securityLogSinkFactory: factories.launcher,
    });
    expect(commandMocks.lifecycle).toHaveBeenNthCalledWith(1, "start", ["--open"], commandIo, env, {
      securityLogSinkFactory: factories.start,
    });
    expect(commandMocks.lifecycle).toHaveBeenNthCalledWith(
      2,
      "restart",
      ["--open"],
      commandIo,
      env,
      { securityLogSinkFactory: factories.restart },
    );
    expect(commandMocks.loadActivityLog).not.toHaveBeenCalled();
  });

  it("preserves typed registration while binding the invocation correlation", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    const written: PersistedServerLogEvent[] = [];
    commandMocks.loadActivityLog.mockResolvedValue({
      createActivityLogSink: () => ({
        write: (event): void => {
          written.push(event);
        },
      }),
    });
    commandMocks.repair.mockImplementation((_args, _io, _env, deps) => {
      deps?.securityLogSinkFactory?.("/state").write(
        installLayoutOverrideActivityLogEvent({
          correlationId: "00000000-0000-4000-8000-000000000002",
          overriddenKinds: ["cli-bin"],
        }),
      );
      return 41;
    });
    const invocationCorrelationId = "00000000-0000-4000-8000-000000000001";

    await expect(
      Promise.resolve(
        runCli(["repair"], io(), {
          [INSTALL_LAYOUT_OVERRIDES_ENV]: "cli-bin",
          [INSTALL_LAYOUT_CORRELATION_ID_ENV]: invocationCorrelationId,
        }),
      ),
    ).resolves.toBe(41);

    expect(written).toHaveLength(1);
    expect(written[0]?.correlationId).toBe(invocationCorrelationId);
    expect(validateRegisteredActivityLogEvent(written[0] ?? {}).op).toBe(
      "cli.install-layout.normalized",
    );
  });

  it("loads and flushes the file sink only after a security event is emitted", async () => {
    const written: unknown[] = [];
    const createActivityLogSink = vi.fn<ActivityLogModule["createActivityLogSink"]>(() => ({
      write: (event): void => {
        written.push(event);
      },
    }));
    commandMocks.loadActivityLog.mockResolvedValue({ createActivityLogSink });
    commandMocks.repair.mockImplementation((_args, _io, _env, deps) => {
      deps?.securityLogSinkFactory?.(String.raw`C:\Keiko\state`).write({
        category: "security",
        op: "security.windows-system-root.refused",
        correlationId: "correlation-1",
      });
      return 41;
    });

    await expect(Promise.resolve(runCli(["repair", "--dry-run"], io(), {}))).resolves.toBe(41);

    expect(commandMocks.loadActivityLog).toHaveBeenCalledTimes(1);
    expect(createActivityLogSink).toHaveBeenCalledWith(String.raw`C:\Keiko\state`);
    expect(written).toEqual([
      expect.objectContaining({
        op: "security.windows-system-root.refused",
        correlationId: "correlation-1",
      }),
    ]);
  });

  it("keeps normalization and later command events on one invocation correlation", async () => {
    const correlationId = "00000000-0000-4000-8000-000000000001";
    const stateDir = String.raw`C:\Keiko\state`;
    const written: PersistedServerLogEvent[] = [];
    commandMocks.loadActivityLog.mockResolvedValue({
      createActivityLogSink: () => ({
        write: (event): void => {
          written.push(event);
        },
      }),
    });
    commandMocks.lifecycle.mockImplementation((_command, _args, _io, env, deps) => {
      writeInstallLayoutOverrideEvidence(deps?.securityLogSinkFactory?.(stateDir), env);
      createCliSecurityLogSink(stateDir, deps?.securityLogSinkFactory)?.write({
        category: "security",
        op: "security.windows-lifecycle-opener.system-root-refused",
      });
      return Promise.resolve(45);
    });
    const env: EnvSource = {
      [INSTALL_LAYOUT_OVERRIDES_ENV]: "cli-bin",
      [INSTALL_LAYOUT_CORRELATION_ID_ENV]: correlationId,
    };

    await expect(Promise.resolve(runCli(["start", "--open"], io(), env))).resolves.toBe(45);

    expect(written.map(({ op }) => op)).toEqual([
      "cli.install-layout.normalized",
      "security.windows-lifecycle-opener.system-root-refused",
    ]);
    expect(written.every((event) => event.correlationId === correlationId)).toBe(true);
  });

  // The event here is the closed failure line of a launch (`portable.launch.failed`); the pin it
  // carries is unchanged: an event emitted after the command has settled is still persisted through
  // the deferred collector, with the invocation's correlation id (#4358 replaced the detached
  // Windows alert error that used to be the late event).
  it("persists an event emitted after the command has settled", async () => {
    const stateDir = String.raw`C:\Keiko\state`;
    const written: PersistedServerLogEvent[] = [];
    let emitLate: (() => void) | undefined;
    let resolveWritten: (() => void) | undefined;
    const eventWritten = new Promise<void>((resolve) => {
      resolveWritten = resolve;
    });
    const createActivityLogSink = vi.fn<ActivityLogModule["createActivityLogSink"]>(() => ({
      write: (event): void => {
        written.push(event);
        resolveWritten?.();
      },
    }));
    commandMocks.loadActivityLog.mockResolvedValue({ createActivityLogSink });
    commandMocks.portable.mockImplementation((_args, _io, _env, deps) => {
      const securityLogSink = createCliSecurityLogSink(stateDir, deps?.securityLogSinkFactory);
      emitLate = (): void => {
        emitPortableLaunchFailed(securityLogSink, "launch-error", "not-requested", "not-windows");
      };
      return 43;
    });

    await expect(Promise.resolve(runCli(["portable", "launch"], io(), {}))).resolves.toBe(43);
    expect(commandMocks.loadActivityLog).not.toHaveBeenCalled();

    await Promise.resolve().then(() => {
      if (emitLate === undefined) throw new TypeError("missing late emitter");
      emitLate();
    });
    expect(commandMocks.loadActivityLog).toHaveBeenCalledTimes(1);
    await eventWritten;

    expect(createActivityLogSink).toHaveBeenCalledWith(stateDir);
    expect(written).toEqual([
      expect.objectContaining({
        category: "diagnostic",
        op: "portable.launch.failed",
        errorKind: "unavailable",
        extra: {
          completeness: "complete",
          loss: "none",
          reason: "launch-error",
          launcherBox: "not-requested",
          smartAppControl: "not-windows",
        },
      }),
    ]);
    expect(written[0]?.correlationId).toMatch(/^[0-9a-f-]{36}$/u);
  });

  it("keeps a recovery command available when the deferred Activity Log module cannot load", async () => {
    commandMocks.loadActivityLog.mockRejectedValue(
      new Error(String.raw`module load failed under C:\Users\Sensitive\Keiko`),
    );
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation((): void => undefined);
    const commandIo = io();
    commandMocks.repair.mockImplementation((_args, _io, _env, deps) => {
      deps?.securityLogSinkFactory?.(String.raw`C:\Keiko\state`).write({
        category: "security",
        op: "security.windows-system-root.refused",
      });
      return 41;
    });

    await expect(Promise.resolve(runCli(["repair", "--dry-run"], commandIo, {}))).resolves.toBe(41);

    expect(commandMocks.loadActivityLog).toHaveBeenCalledTimes(1);
    expect(emitWarning).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(emitWarning.mock.calls)).toContain(
      "KEIKO_CLI_SECURITY_LOG_SINK_UNAVAILABLE",
    );
    expect(JSON.stringify(emitWarning.mock.calls)).toContain("errorKind=Error");
    expect(JSON.stringify(emitWarning.mock.calls)).not.toContain("module load failed");
    expect(JSON.stringify(emitWarning.mock.calls)).not.toContain("Sensitive");
  });

  // #3532: the collector used to drop everything it held without saying how much. Every dropped
  // event is now counted in the process loss ledger and named on the warning.
  it("counts every event the deferred collector drops when its sink cannot load", async () => {
    resetActivityLogLossCountersForTests();
    commandMocks.loadActivityLog.mockRejectedValue(new Error("module load failed"));
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation((): void => undefined);
    commandMocks.repair.mockImplementation((_args, _io, _env, deps) => {
      const sink = deps?.securityLogSinkFactory?.(String.raw`C:\Keiko\state`);
      for (let index = 0; index < 3; index += 1) {
        sink?.write({ category: "security", op: "security.windows-system-root.refused" });
      }
      return 41;
    });

    await expect(Promise.resolve(runCli(["repair", "--dry-run"], io(), {}))).resolves.toBe(41);

    expect(activityLogLossCounters()["collector-dropped"]).toBe(3);
    expect(JSON.stringify(emitWarning.mock.calls)).toContain("droppedEvents=3");
    resetActivityLogLossCountersForTests();
  });

  it("fails a read-only audit closed when deferred activity evidence cannot persist", async () => {
    commandMocks.loadActivityLog.mockRejectedValue(new Error("module load failed"));
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation((): void => undefined);
    const err = vi.fn<(text: string) => void>();
    commandMocks.audit.mockImplementation((_args, _io, _env, deps) => {
      deps?.activityLogSinkFactory?.("/control").write({
        category: "diagnostic",
        op: "cli.audit.started",
      });
      return 46;
    });

    await expect(
      Promise.resolve(runCli(["audit", "local-state"], { out: (): void => undefined, err }, {})),
    ).resolves.toBe(1);

    expect(commandMocks.loadActivityLog).toHaveBeenCalledTimes(1);
    expect(emitWarning).toHaveBeenCalledTimes(1);
    expect(err).toHaveBeenCalledWith(
      "keiko audit: durable activity logging is unavailable; audit refused.\n",
    );
  });
});

describe("POSIX lifecycle security-log wiring (#3532)", () => {
  it("supplies the deferred sink to start, stop and restart, and keeps status on its fast path", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    const commandIo = io();

    await expect(Promise.resolve(runCli(["stop"], commandIo, {}))).resolves.toBe(45);
    await expect(Promise.resolve(runCli(["start"], commandIo, {}))).resolves.toBe(45);
    await expect(Promise.resolve(runCli(["restart"], commandIo, {}))).resolves.toBe(45);
    await expect(Promise.resolve(runCli(["status"], commandIo, {}))).resolves.toBe(45);

    for (const index of [0, 1, 2]) {
      const factory = lifecycleSecurityFactory(commandMocks.lifecycle.mock.calls[index]);
      expect(typeof factory).toBe("function");
    }
    expect(commandMocks.lifecycle.mock.calls[3]).toEqual(["status", [], commandIo, {}]);
    // The deferred sink loads the server graph only when an event is actually written.
    expect(commandMocks.loadActivityLog).not.toHaveBeenCalled();
  });

  // `portable launch` ends in `keiko start`. Without the sink a macOS launch recorded nothing of
  // it: no health, no browser handoff, no failure line and no provisioned-config adoption.
  it.each(["darwin", "linux"] as const)(
    "supplies the deferred sink to portable launch and setup on %s and keeps status on its fast path",
    async (hostPlatform) => {
      Object.defineProperty(process, "platform", { ...platform, value: hostPlatform });
      const commandIo = io();

      await expect(Promise.resolve(runCli(["portable", "launch"], commandIo, {}))).resolves.toBe(
        43,
      );
      await expect(Promise.resolve(runCli(["portable", "setup"], commandIo, {}))).resolves.toBe(43);
      await expect(Promise.resolve(runCli(["portable", "status"], commandIo, {}))).resolves.toBe(
        43,
      );

      expect(typeof commandSecurityFactory(commandMocks.portable.mock.calls[0])).toBe("function");
      // Setup reads the registration it replaces: a refused path there leaves its line.
      expect(typeof commandSecurityFactory(commandMocks.portable.mock.calls[1])).toBe("function");
      expect(commandMocks.portable.mock.calls[2]).toEqual([["status"], commandIo, {}]);
      await expect(
        Promise.resolve(runCli(["portable", "resolve-root"], commandIo, {})),
      ).resolves.toBe(43);
      expect(typeof commandSecurityFactory(commandMocks.portable.mock.calls[3])).toBe("function");
      expect(commandMocks.loadActivityLog).not.toHaveBeenCalled();
    },
  );
});

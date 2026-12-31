// The detached launcher follows real startup steps on every platform.
import type { ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SecurityLogEvent } from "@oscharko-dev/keiko-security";
import { KEIKO_PRODUCT_VERSION } from "@oscharko-dev/keiko-contracts/runtime/version";
import { runLifecycleCli, type LifecycleCliDeps } from "./lifecycle.js";
import type { CliIo } from "./runner.js";
import { readPidRecord } from "./state-paths.js";
import type { UiStartupSign } from "./ui-startup-progress.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

const PID = 24_690;
const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-start-window-")));
  roots.push(root);
  return root;
}

interface Start {
  readonly code: number;
  readonly out: string;
  readonly err: string;
  /** Seconds on the launcher's clock when the command returned. */
  readonly endedAtSeconds: number;
  readonly killed: boolean;
  readonly events: SecurityLogEvent[];
  /** How often the launcher read the UI process's progress record. */
  readonly reads: number;
  /** The process record the command left behind. */
  readonly record: ReturnType<typeof readPidRecord>;
}

interface Scenario {
  /** The UI process's sign of life at `seconds` on the launcher's clock. */
  readonly sign: (seconds: number) => UiStartupSign | undefined;
  /** The second from which the health check answers; never when omitted. */
  readonly healthyFromSeconds?: number;
  readonly startTimeoutSeconds?: number;
  /** The second at which the UI process ends by itself; never when omitted. */
  readonly exitsAtSeconds?: number;
  /** Every read finds a record it cannot read as one (a link at the record's name). */
  readonly unreadable?: boolean;
  readonly verified?: boolean;
  readonly survivesStop?: boolean;
  /** The launcher's platform; Windows unless stated. */
  readonly platform?: NodeJS.Platform;
  readonly env?: Record<string, string>;
  /** The launch id the health check answers with; the tracked one unless stated. */
  readonly healthLaunchId?: string;
}

/**
 * Runs `keiko start` on a simulated clock that only the launcher's own sleeps advance. The UI
 * process is alive until it is signalled, and its health check answers from a given second.
 */
async function start(scenario: Scenario): Promise<Start> {
  const root = makeRoot();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  let out = "";
  let err = "";
  const io: CliIo = {
    out: (text) => {
      out += text;
    },
    err: (text) => {
      err += text;
    },
  };
  let killed = false;
  let reads = 0;
  const events: SecurityLogEvent[] = [];
  const child = { pid: PID, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;
  const healthy = (): boolean =>
    scenario.healthyFromSeconds !== undefined && now >= scenario.healthyFromSeconds * 1_000;
  const deps: LifecycleCliDeps = {
    cwd: root,
    spawnFn: () => child,
    fetchImpl: () =>
      healthy()
        ? Promise.resolve(
            Response.json({
              status: "ok",
              version: KEIKO_PRODUCT_VERSION,
              launchId:
                scenario.healthLaunchId ?? readPidRecord(join(root, ".keiko", "ui.pid"))?.launchId,
            }),
          )
        : Promise.reject(new Error("connection refused")),
    isProcessAlive: () =>
      (!killed || scenario.survivesStop === true) &&
      now < (scenario.exitsAtSeconds ?? Infinity) * 1_000,
    killProcess: () => {
      killed = true;
    },
    isPortAvailable: () => Promise.resolve(true),
    openExternal: vi.fn(() => Promise.resolve()),
    platform: () => scenario.platform ?? "win32",
    // The Windows stop path would run a real taskkill; the fixture ends the process instead.
    killWindowsTree: () => {
      killed = true;
      return "succeeded";
    },
    verifyLaunchIdentity: () => scenario.verified ?? true,
    launchWitnessHeld: () => Promise.resolve(false),
    sleep: (ms) => {
      now += ms;
      return Promise.resolve();
    },
    readStartupSign: (_stateDir, _launchId, recordFailure) => {
      reads += 1;
      if (scenario.unreadable === true) recordFailure?.("unreadable");
      return scenario.sign(now / 1_000);
    },
    securityLogSink: { write: (event): void => void events.push(event) },
    // The Windows gateway setup after a healthy start is proven in lifecycle.test.ts.
  };
  const code = await runLifecycleCli(
    "start",
    [
      "--port",
      "4391",
      "--no-open",
      "--start-timeout",
      String(scenario.startTimeoutSeconds ?? 20),
      "--stop-timeout",
      "1",
    ],
    io,
    scenario.env ?? {},
    deps,
  );
  const record = readPidRecord(join(root, ".keiko", "ui.pid"));
  return { code, out, err, endedAtSeconds: now / 1_000, killed, events, reads, record };
}

/** A UI process that records work every second until `untilSeconds`, then nothing more. */
function workingUntil(untilSeconds: number): Scenario["sign"] {
  return (seconds) => ({
    token: String(Math.floor(Math.min(seconds, untilSeconds))),
    horizonMs: 0,
  });
}

function healthEvent(events: readonly SecurityLogEvent[]): SecurityLogEvent | undefined {
  return events.find((event) => event.op === "cli.lifecycle.health");
}

describe("keiko start waits on a UI process that shows life", () => {
  it.each(["win32", "darwin", "linux"] as const)(
    "finishes the cold start across the quiet runtime check on %s",
    async (platform) => {
      // Model the 303 recorded signs and quiet interval before npm runtime activation.
      const result = await start({
        platform,
        sign: (seconds) => {
          if (seconds < 40) return undefined;
          if (seconds >= 257) return { token: "304", horizonMs: 0 };
          return { token: String(Math.min(303, Math.floor((seconds - 40) * 2))), horizonMs: 0 };
        },
        healthyFromSeconds: 260,
      });
      expect(result.code).toBe(0);
      expect(result.err).toBe("");
      expect(result.killed).toBe(false);
      expect(result.out).toContain("keiko status");
      expect(result.out).toContain("Keiko UI running");
      expect(healthEvent(result.events)?.extra).toMatchObject({ outcome: "healthy" });
    },
  );

  it("fails on a real exit inside the quiet part of a busy launch", async () => {
    const result = await start({ sign: workingUntil(191), exitsAtSeconds: 215 });
    expect(result.code).toBe(1);
    expect(result.endedAtSeconds).toBeLessThan(217);
    expect(result.killed).toBe(false);
    expect(result.record).toBeUndefined();
    expect(healthEvent(result.events)?.extra).toMatchObject({ outcome: "process-exited" });
  });

  it("accepts simulated health at the warm Windows first-start time of 155.872 s", async () => {
    const result = await start({ sign: workingUntil(Infinity), healthyFromSeconds: 155.872 });
    expect(result.code).toBe(0);
    expect(result.endedAtSeconds).toBeGreaterThanOrEqual(155.872);
    expect(result.killed).toBe(false);
  });

  it("reports a UI healthy that needed 208 s to load, far past the 20 s window", async () => {
    const result = await start({ sign: workingUntil(Infinity), healthyFromSeconds: 208 });
    expect(result.code).toBe(0);
    expect(result.killed).toBe(false);
    expect(result.out).toContain("Keiko UI running on http://127.0.0.1:4391");
    expect(result.err).toBe("");
    expect(result.endedAtSeconds).toBeGreaterThanOrEqual(208);
    expect(result.endedAtSeconds).toBeLessThan(211);
    // Said once, not on every extension.
    expect(result.out.split("Keiko is still starting.")).toHaveLength(2);
    const health = healthEvent(result.events);
    expect(health).toMatchObject({ level: "info", extra: { outcome: "healthy" } });
    const persisted = expectActivityLogProof(
      "cli.lifecycle.health.decision",
      formatActivityLogProofLine(health ?? {}),
    );
    expect(persisted.lifeSigns).toBeGreaterThan(150);
  });

  it.each(["linux", "darwin", "win32"] as const)(
    "stops a verified silent launch on %s and clears tracking only after exit",
    async (platform) => {
      const result = await start({ platform, sign: workingUntil(3) });
      expect(result.code).toBe(1);
      expect(result.killed).toBe(true);
      expect(result.record).toBeUndefined();
      expect(result.err).toContain("did not pass its health check");
      expect(result.endedAtSeconds).toBeLessThan(28);
      expect(healthEvent(result.events)?.extra).toMatchObject({ outcome: "health-timeout" });
    },
  );

  it("keeps an update pending if cleanup cannot confirm exit", async () => {
    const result = await start({
      sign: workingUntil(2),
      env: { KEIKO_UPDATE_ACTIVATION: "1" },
      survivesStop: true,
    });
    expect(result.code).toBe(76);
    expect(result.killed).toBe(true);
    expect(result.record?.pid).toBe(PID);
    expect(result.err).toContain("did not exit");
  });

  it.each([true, false])(
    "admits matching health during the final sleep with verification %s",
    async (verified) => {
      const result = await start({ sign: workingUntil(0), healthyFromSeconds: 20, verified });
      expect(result.code).toBe(0);
      expect(result.killed).toBe(false);
      expect(healthEvent(result.events)?.extra).toMatchObject({ outcome: "healthy" });
    },
  );

  it("bounds a stopped counter even after sustained work", async () => {
    const result = await start({ sign: workingUntil(60), verified: false });
    expect(result.code).toBe(1);
    expect(result.killed).toBe(false);
    expect(result.record?.pid).toBe(PID);
    expect(result.err).toContain("was left running");
    // The 60 changes earn 15 s of extra silence. Reading the frozen token earns nothing.
    expect(result.endedAtSeconds).toBeGreaterThanOrEqual(95);
    expect(result.endedAtSeconds).toBeLessThan(98);
    expect(healthEvent(result.events)).toMatchObject({
      level: "warn",
      errorKind: "timeout",
      extra: { outcome: "still-starting" },
    });
  });

  // Measured on Windows with 300 other programs: the launcher ended a living Keiko after 33 s that
  // had not reported its first step yet.
  it("waits for a UI process that is still being loaded and has not reported anything", async () => {
    const result = await start({ sign: () => undefined, healthyFromSeconds: 95 });
    expect(result.code).toBe(0);
    expect(result.killed).toBe(false);
    expect(result.err).toBe("");
    expect(result.out.split("Keiko is still starting.")).toHaveLength(2);
  });

  it("retains tracking when ownership cannot be proven after the silent window", async () => {
    const result = await start({ sign: () => undefined, verified: false });
    expect(result.code).toBe(1);
    expect(result.killed).toBe(false);
    expect(result.endedAtSeconds).toBeGreaterThanOrEqual(300);
    expect(result.endedAtSeconds).toBeLessThan(303);
    expect(result.record?.pid).toBe(PID);
    expect(result.err).toContain(`Keiko could not confirm readiness (process id ${String(PID)})`);
    expect(result.err).toContain("was left running");
    expect(result.err).toContain("Run `keiko start` again");
    expect(result.err).toContain("http://127.0.0.1:4391");
    expect(healthEvent(result.events)).toMatchObject({
      level: "warn",
      errorKind: "timeout",
      extra: { outcome: "still-starting", lifeSigns: 0, launchBound: false },
    });
  });

  it("detects exit on the exact deadline before classifying silence", async () => {
    const result = await start({ sign: workingUntil(0), exitsAtSeconds: 20 });
    expect(result.code).toBe(1);
    expect(result.killed).toBe(false);
    expect(result.record).toBeUndefined();
    expect(healthEvent(result.events)?.extra).toMatchObject({ outcome: "process-exited" });
  });

  it("reports a silent UI process that ended at once, without waiting for it", async () => {
    const result = await start({ sign: () => undefined, exitsAtSeconds: 3 });
    expect(result.code).toBe(1);
    expect(result.endedAtSeconds).toBeLessThan(6);
    expect(result.err).toContain("Keiko stopped while it was starting.");
  });

  it("counts a record it cannot read like a missing one", async () => {
    const result = await start({ sign: () => undefined, unreadable: true, verified: false });
    expect(result.code).toBe(1);
    expect(result.killed).toBe(false);
    const extra = healthEvent(result.events)?.extra;
    expect(extra).toMatchObject({ lifeSigns: 0 });
    expect(extra?.unreadableSigns).toBeGreaterThan(10);
  });

  it("waits out the bound a blocking step announced, then stops waiting", async () => {
    const announced: UiStartupSign = { token: "1", horizonMs: 70_000 };
    const result = await start({ sign: () => announced, verified: false });
    expect(result.code).toBe(1);
    expect(result.killed).toBe(false);
    expect(result.endedAtSeconds).toBeGreaterThanOrEqual(70);
    expect(result.endedAtSeconds).toBeLessThan(73);
  });

  // A large history needed 32 s to upgrade: every start ended it, undid it and began it again.
  it("lets an upgrade of stored data finish while it works, and says what happens", async () => {
    const result = await start({
      sign: (seconds) => ({
        token: String(Math.floor(seconds)),
        horizonMs: 120_000,
        upgrading: true,
      }),
      healthyFromSeconds: 600,
    });
    expect(result.code).toBe(0);
    expect(result.killed).toBe(false);
    expect(result.out.split("bringing your saved data up to date")).toHaveLength(2);
    expect(result.out).not.toContain("still starting");
  });

  it("ends an upgrade that stopped working", async () => {
    const result = await start({
      sign: (seconds) => ({
        token: String(Math.floor(Math.min(seconds, 60))),
        horizonMs: 120_000,
        upgrading: true,
      }),
    });
    expect(result.code).toBe(1);
    expect(result.killed).toBe(true);
    expect(healthEvent(result.events)?.extra).toMatchObject({
      outcome: "health-timeout",
      dataUpgrade: true,
    });
    expect(result.endedAtSeconds).toBeGreaterThanOrEqual(180);
    expect(result.endedAtSeconds).toBeLessThan(190);
  });

  it("answers a UI that turns healthy inside an announced blocking step", async () => {
    const announced: UiStartupSign = { token: "1", horizonMs: 70_000 };
    const result = await start({ sign: () => announced, healthyFromSeconds: 45 });
    expect(result.code).toBe(0);
    expect(result.killed).toBe(false);
  });

  it("gives a first late record a full silence window", async () => {
    // A record that announces nothing arrives late in the window: the start still gets 20 s from it.
    const result = await start({
      sign: (seconds) => (seconds >= 19 ? { token: "late", horizonMs: 0 } : undefined),
      healthyFromSeconds: 35,
    });
    expect(result.code).toBe(0);
  });

  it("stops waiting after fifteen minutes of signs without an answer", async () => {
    const result = await start({ sign: workingUntil(Infinity) });
    expect(result.code).toBe(1);
    expect(result.killed).toBe(false);
    expect(result.endedAtSeconds).toBeGreaterThanOrEqual(900);
    expect(result.endedAtSeconds).toBeLessThan(903);
  });

  it("lets an explicit longer --start-timeout raise that ceiling", async () => {
    const result = await start({
      sign: workingUntil(Infinity),
      healthyFromSeconds: 1_000,
      startTimeoutSeconds: 1_200,
    });
    expect(result.code).toBe(0);
  });
});

// The record can only make the launcher wait: health is confirmed against the tracked launch
// identity, so a record written by anyone, however often, never turns a start into "healthy".
describe("a forged progress record", () => {
  it("never yields a healthy start when the health check answers for another launch", async () => {
    const result = await start({
      sign: workingUntil(Infinity),
      healthyFromSeconds: 5,
      healthLaunchId: "ef".repeat(16),
    });
    expect(result.code).toBe(1);
    expect(result.out).not.toContain("Keiko UI running");
    expect(healthEvent(result.events)?.extra).toMatchObject({ outcome: "still-starting" });
  });

  it("never yields a healthy start when nothing answers the health check", async () => {
    const result = await start({ sign: workingUntil(Infinity) });
    expect(result.code).toBe(1);
    expect(result.out).not.toContain("Keiko UI running");
  });
});

describe.each(["linux", "darwin"] as const)("keiko start on %s", (platform) => {
  it("confirms progress before completing an update switch", async () => {
    const env = { KEIKO_UPDATE_ACTIVATION: "1" };
    const sign = workingUntil(Infinity);
    const result = await start({ sign, healthyFromSeconds: 60, platform, env });
    expect(result.code).toBe(0);
    expect(result.killed).toBe(false);
    expect(result.reads).toBeGreaterThan(0);
    expect(result.endedAtSeconds).toBeGreaterThanOrEqual(60);
    expect(result.err).toBe("");
    expect(healthEvent(result.events)?.extra).toMatchObject({ outcome: "healthy" });
  });

  it("retains the update switch when the launch identity cannot be confirmed", async () => {
    const result = await start({
      platform,
      env: { KEIKO_UPDATE_ACTIVATION: "1" },
      sign: workingUntil(Infinity),
      healthyFromSeconds: 5,
      healthLaunchId: "ef".repeat(16),
    });
    expect(result.code).toBe(76);
    expect(result.killed).toBe(false);
    expect(result.record?.pid).toBe(PID);
  });
});

describe("keiko start from a directory it cannot write to", () => {
  // Mode bits do not make a directory read-only on Windows, and root ignores them.
  const unwritableDirectoryAvailable = process.platform !== "win32" && process.getuid?.() !== 0;

  it.skipIf(!unwritableDirectoryAvailable)(
    "names the state directory and the remedy instead of a failed spawn",
    async () => {
      const root = makeRoot();
      // The working directory cannot be written to, like `C:\Windows\System32` for a person
      // without administrator rights: `.keiko` cannot be created in it.
      chmodSync(root, 0o555);
      let err = "";
      const spawnFn = vi.fn();
      const events: SecurityLogEvent[] = [];
      try {
        const code = await runLifecycleCli(
          "start",
          ["--port", "4392", "--no-open"],
          {
            out: () => undefined,
            err: (text) => {
              err += text;
            },
          },
          {},
          {
            cwd: root,
            spawnFn,
            isPortAvailable: () => Promise.resolve(true),
            isProcessAlive: () => false,
            platform: () => "win32",
            securityLogSink: { write: (event): void => void events.push(event) },
          },
        );
        expect(code).toBe(1);
      } finally {
        chmodSync(root, 0o755);
      }
      expect(spawnFn).not.toHaveBeenCalled();
      expect(err).toContain(
        "cannot create the Keiko state directory in the current working directory (EACCES)",
      );
      expect(err).toContain("pass --state-dir");
      expect(err).not.toContain("failed to spawn the UI process");
      // The cause is a class, never the path-bearing error text.
      expect(err).not.toContain(root);
      expect(healthEvent(events)).toMatchObject({
        level: "warn",
        errorKind: "permission-denied",
        extra: { outcome: "state-dir-unavailable" },
      });
    },
  );
});

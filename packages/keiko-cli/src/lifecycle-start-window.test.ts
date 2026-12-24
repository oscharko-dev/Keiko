// #4358: `keiko start` gave the UI process 20 seconds and ended it otherwise. On Windows the first
// start after an installation needs minutes of code loading under the virus scanner, so a healthy,
// busy process was ended every time. On Windows the window now bounds a start that makes no
// progress: it restarts with every startup step the UI process records, and a process that stops
// making progress is still ended one window later. Every other platform keeps the fixed window.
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
    isProcessAlive: () => !killed && now < (scenario.exitsAtSeconds ?? Infinity) * 1_000,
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
    verifyLaunchIdentity: () => true,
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

  it("stops waiting one window after the last sign of life, and never ends the process", async () => {
    const result = await start({ sign: workingUntil(60) });
    expect(result.code).toBe(1);
    expect(result.killed).toBe(false);
    expect(result.record?.pid).toBe(PID);
    expect(result.err).toContain("was left running");
    // Last record at 60 s, window 20 s.
    expect(result.endedAtSeconds).toBeGreaterThanOrEqual(80);
    expect(result.endedAtSeconds).toBeLessThan(83);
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

  it("stops waiting after five minutes without a report, and leaves the process running", async () => {
    const result = await start({ sign: () => undefined });
    expect(result.code).toBe(1);
    expect(result.killed).toBe(false);
    expect(result.endedAtSeconds).toBeGreaterThanOrEqual(300);
    expect(result.endedAtSeconds).toBeLessThan(303);
    expect(result.record?.pid).toBe(PID);
    expect(result.err).toContain(`Keiko is still starting (process id ${String(PID)})`);
    expect(result.err).toContain("was left running");
    expect(result.err).toContain("Run `keiko start` again");
    expect(result.err).toContain("http://127.0.0.1:4391");
    expect(healthEvent(result.events)).toMatchObject({
      level: "warn",
      errorKind: "timeout",
      extra: { outcome: "still-starting", lifeSigns: 0, launchBound: false },
    });
  });

  it("reports a silent UI process that ended at once, without waiting for it", async () => {
    const result = await start({ sign: () => undefined, exitsAtSeconds: 3 });
    expect(result.code).toBe(1);
    expect(result.endedAtSeconds).toBeLessThan(6);
    expect(result.err).toContain("Keiko stopped while it was starting.");
  });

  it("counts a record it cannot read like a missing one", async () => {
    const result = await start({ sign: () => undefined, unreadable: true });
    expect(result.code).toBe(1);
    expect(result.killed).toBe(false);
    const extra = healthEvent(result.events)?.extra;
    expect(extra).toMatchObject({ lifeSigns: 0 });
    expect(extra?.unreadableSigns).toBeGreaterThan(10);
  });

  it("waits out the bound a blocking step announced, then stops waiting", async () => {
    const announced: UiStartupSign = { token: "1", horizonMs: 70_000 };
    const result = await start({ sign: () => announced });
    expect(result.code).toBe(1);
    expect(result.killed).toBe(false);
    expect(result.endedAtSeconds).toBeGreaterThanOrEqual(70);
    expect(result.endedAtSeconds).toBeLessThan(73);
  });

  it("answers a UI that turns healthy inside an announced blocking step", async () => {
    const announced: UiStartupSign = { token: "1", horizonMs: 70_000 };
    const result = await start({ sign: () => announced, healthyFromSeconds: 45 });
    expect(result.code).toBe(0);
    expect(result.killed).toBe(false);
  });

  it("never lets a record shorten the window", async () => {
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

// The waiting behaviour is Windows-only: every other platform keeps its fixed window, reads no
// record and writes the health line it always wrote.
describe.each(["linux", "darwin"] as const)("keiko start on %s", (platform) => {
  it("tells a waiting update switch that the slow UI was left running", async () => {
    const env = { KEIKO_UPDATE_ACTIVATION: "1" };
    const sign = workingUntil(Infinity);
    const result = await start({ sign, healthyFromSeconds: 60, platform, env });
    expect(result.code).toBe(76);
    expect(result.killed).toBe(false);
  });

  it("keeps the fixed 20 s window even when a progress record exists, and never reads it", async () => {
    const result = await start({ sign: workingUntil(Infinity), healthyFromSeconds: 60, platform });
    expect(result.code).toBe(1);
    expect(result.reads).toBe(0);
    expect(result.endedAtSeconds).toBeGreaterThanOrEqual(20);
    expect(result.endedAtSeconds).toBeLessThan(23);
    expect(result.killed).toBe(false);
    expect(result.err).toContain("was left running");
    expect(result.out).not.toContain("still starting");
    const extra = healthEvent(result.events)?.extra ?? {};
    expect(Object.keys(extra).sort()).toEqual([
      "completeness",
      "launchBound",
      "loss",
      "outcome",
      "phase",
    ]);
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

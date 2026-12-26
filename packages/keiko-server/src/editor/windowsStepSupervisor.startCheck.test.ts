// The step supervisor is asked whether it starts before any step is framed to it. A program that
// application control puts in its place may start and then say nothing: without the check the step
// waits for a protocol answer until its whole wall time is spent (`keiko verify` never ended).

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import * as tools from "@oscharko-dev/keiko-tools";
import * as sandbox from "@oscharko-dev/keiko-sandbox";
import { detectWorkspaceAt } from "@oscharko-dev/keiko-workspace";
import {
  buildVerificationPlan,
  detectScripts,
  scriptTableDigest,
} from "@oscharko-dev/keiko-verification";
import { qualifiedWindowsRuntime } from "../test-support/qualified-windows-runtime.js";
import {
  probeWindowsProgram,
  releaseWindowsProgramProbes,
  WINDOWS_PROGRAM_VERDICT_MS,
} from "../coding-runtime/windowsProgramProbe.js";
import {
  probeWindowsHelperLaunch,
  type HelperLaunchProbeOutcome,
} from "../coding-runtime/windowsUnguardedRuntime.js";
import { executeVerificationEnforced } from "./verificationExecution.js";
import {
  attestWindowsStepSupervisor,
  type AttestedWindowsStepSupervisor,
} from "./windowsStepSupervisor.js";

vi.mock("../coding-runtime/windowsUnguardedRuntime.js", async (actual) => ({
  ...(await actual<typeof import("../coding-runtime/windowsUnguardedRuntime.js")>()),
  probeWindowsHelperLaunch: vi.fn(),
}));

const roots: string[] = [];
const lines: ServerLogEvent[] = [];
const children: ChildProcessWithoutNullStreams[] = [];
const probe = vi.mocked(probeWindowsHelperLaunch);

beforeEach(() => {
  probe.mockReset();
  lines.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  releaseWindowsProgramProbes();
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporary(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(root);
  return root;
}

async function attested(): Promise<AttestedWindowsStepSupervisor> {
  const source = join(temporary("keiko-start-check-"), "keiko-runtime-supervisor.exe");
  writeFileSync(source, "verified");
  const pin = createHash("sha256").update("verified").digest("hex");
  return attestWindowsStepSupervisor({
    platform: "win32",
    env: {},
    activityLog: { write: (event): void => void lines.push(event) },
    correlationId: "start-check",
    runtime: () => qualifiedWindowsRuntime(dirname(source), source, pin),
  });
}

type Preparation = NonNullable<NonNullable<AttestedWindowsStepSupervisor["supervisor"]>["prepare"]>;

async function preparation(): Promise<Preparation> {
  const prepare = (await attested()).supervisor?.prepare;
  if (prepare === undefined) throw new Error("missing supervisor preparation");
  return prepare;
}

// Hands the prepared private copy back, so that no temporary folder outlives the test.
async function expectGuardedStep(prepare: Preparation): Promise<void> {
  const prepared = await prepare(new AbortController().signal);
  try {
    expect(prepared).toHaveProperty("acquire");
  } finally {
    await prepared.discard();
  }
}

// A real process that starts and never says a word, as application control's message program does.
function silentProgram(): void {
  probe.mockImplementation((path, signal, source, trigger) =>
    probeWindowsProgram(
      {
        program: "runtime-supervisor",
        spawn: () => {
          const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
            stdio: ["pipe", "pipe", "pipe"],
          });
          children.push(child);
          return child;
        },
        expected: [Buffer.from("never\n")],
        copyPath: path,
      },
      signal,
      source,
      trigger,
    ),
  );
}

describe("Windows step supervisor start check", () => {
  it.each([
    ["spawn-refused", "Windows could not start the step supervisor"],
    [
      "probe-waiting",
      "Windows could not start the step supervisor: it gave no answer within a minute",
    ],
    [
      "probe-mismatch",
      "Windows could not start the step supervisor: it did not identify itself; restart Keiko to check it again",
    ],
    [
      "probe-silent-exit",
      "Windows could not start the step supervisor: it did not identify itself; restart Keiko to check it again",
    ],
  ] as const)("refuses the step when the check says %s", async (outcome, words) => {
    const paths: string[] = [];
    probe.mockImplementation((path) => {
      paths.push(path);
      return Promise.resolve(outcome);
    });
    const prepare = await preparation();
    await expect(prepare(new AbortController().signal)).rejects.toMatchObject({
      name: "WindowsStepUnavailableError",
      reason: outcome,
      message: `isolation unavailable: ${words}`,
    });
    expect(paths).toHaveLength(1);
    expect(probe.mock.calls[0]?.[3]).toBe("use");
    expect(probe.mock.calls[0]?.[4]).toBe("start-check");
    expect(lines).toContainEqual(
      expect.objectContaining({
        op: "editor.verification.windows-step-refused",
        correlationId: "start-check",
        errorKind: "unavailable",
        level: "warn",
        extra: expect.objectContaining({
          phase: "before-launch",
          refusalCode: 0,
          startCheck: outcome,
        }) as unknown,
      }),
    );
    await vi.waitFor(() => {
      expect(existsSync(paths[0] ?? "")).toBe(false);
    });
  });

  it.each(["started", "probe-failed"] satisfies HelperLaunchProbeOutcome[])(
    "goes on to the guarded step when the check says %s",
    async (outcome) => {
      probe.mockResolvedValue(outcome);
      const prepare = await preparation();
      await expectGuardedStep(prepare);
      expect(probe).toHaveBeenCalledOnce();
    },
  );

  it("goes on to the guarded step when the check itself could not run", async () => {
    probe.mockRejectedValue(new Error("no system directory"));
    await expectGuardedStep(await preparation());
  });

  it("keeps the copy while the program it watches is still there", async () => {
    silentProgram();
    const prepare = await preparation();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const refused = expect(prepare(new AbortController().signal)).rejects.toMatchObject({
      reason: "probe-waiting",
    });
    await vi.waitFor(() => {
      expect(children).toHaveLength(1);
    });
    await vi.advanceTimersByTimeAsync(WINDOWS_PROGRAM_VERDICT_MS);
    await refused;
    const copy = probe.mock.calls[0]?.[0] ?? "";
    expect(existsSync(copy)).toBe(true);
    children[0]?.kill("SIGKILL");
    await vi.waitFor(() => {
      expect(existsSync(copy)).toBe(false);
    });
  });

  // A program that ends its output but stays leaves the check waiting for its exit instead.
  it.each([false, true])(
    "starts no step when Keiko closes while the check waits (output ended: %s)",
    async (ended) => {
      silentProgram();
      const prepare = await preparation();
      const stopped = expect(prepare(new AbortController().signal)).rejects.toMatchObject({
        name: "AbortError",
      });
      await vi.waitFor(() => {
        expect(children).toHaveLength(1);
      });
      const output = children[0]?.stdout;
      if (ended && output !== undefined) {
        const seen = new Promise((resolve) => output.once("end", resolve));
        output.push(null);
        await seen;
        await new Promise((resolve) => setImmediate(resolve));
      }
      releaseWindowsProgramProbes();
      await stopped;
    },
  );

  it("ends the wait of a program that stays silent, and asks nobody twice", async () => {
    silentProgram();
    const prepare = await preparation();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const answer = prepare(new AbortController().signal);
    const refused = expect(answer).rejects.toMatchObject({ reason: "probe-waiting" });
    await vi.waitFor(() => {
      expect(children).toHaveLength(1);
    });
    await vi.advanceTimersByTimeAsync(WINDOWS_PROGRAM_VERDICT_MS);
    await refused;
    await expect(prepare(new AbortController().signal)).rejects.toMatchObject({
      reason: "probe-waiting",
    });
    expect(children).toHaveLength(1);
  });

  it("stops waiting when the person stops the check", async () => {
    silentProgram();
    const prepare = await preparation();
    const stop = new AbortController();
    const answer = prepare(stop.signal);
    const stopped = expect(answer).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => {
      expect(children).toHaveLength(1);
    });
    stop.abort();
    await stopped;
  });

  it("reports the check as not run and never launches the silent supervisor", async () => {
    probe.mockResolvedValue("probe-waiting");
    const windowsStep = await attested();
    const root = temporary("keiko-start-check-project-");
    const scripts = { test: "node --version" };
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts }));
    const workspace = detectWorkspaceAt(root);
    const launch = vi.fn((): never => {
      throw new Error("unexpected executable");
    });
    const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
    const original = tools.runCommand;
    const command = vi.spyOn(tools, "runCommand").mockImplementation((input, deps) =>
      original(input, {
        ...deps,
        platform: "win32",
        resolveExecutable: () => String.raw`C:\tools\node.exe`,
        spawn: launch,
      }),
    );
    try {
      const { report } = await executeVerificationEnforced({
        plan: buildVerificationPlan(workspace, detectScripts(workspace), { only: ["test"] }),
        workspace,
        signal: new AbortController().signal,
        approvedScriptsDigest: scriptTableDigest(scripts),
        isolation: {
          probe: { available: true, backend: "windows-appcontainer" },
          durationMs: 1,
          windowsStep,
        },
      });
      expect(report.results).toMatchObject([
        {
          status: "denied",
          detail: expect.stringContaining("it gave no answer within a minute") as unknown,
        },
      ]);
      expect(launch).not.toHaveBeenCalled();
    } finally {
      command.mockRestore();
      platform.mockRestore();
    }
  });
});

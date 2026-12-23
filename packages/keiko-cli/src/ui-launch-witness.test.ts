import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { holdLaunchWitness, launchWitnessAddress, launchWitnessHeld } from "./ui-launch-witness.js";

const LAUNCH_ID = "ab".repeat(16);
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** The production name on Windows; elsewhere a socket file stands in for the pipe. */
function address(pid = process.pid): string {
  if (process.platform === "win32") return launchWitnessAddress(pid, LAUNCH_ID);
  const root = mkdtempSync(join(tmpdir(), "keiko-witness-"));
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return join(root, "witness");
}

describe("the launch witness", () => {
  it("names the process and its launch", () => {
    expect(launchWitnessAddress(77, LAUNCH_ID)).toBe(String.raw`\\.\pipe\keiko-ui-77-` + LAUNCH_ID);
  });

  it("is held while the process holds it and gone afterwards", async () => {
    const at = address();
    const unavailable = vi.fn();
    expect(await launchWitnessHeld(at)).toBe(false);
    const release = holdLaunchWitness(at, unavailable);
    await vi.waitFor(async () => {
      expect(await launchWitnessHeld(at)).toBe(true);
    });
    release();
    await vi.waitFor(async () => {
      expect(await launchWitnessHeld(at)).toBe(false);
    });
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("reports a name it cannot hold instead of throwing", async () => {
    const at = address();
    cleanups.push(holdLaunchWitness(at, vi.fn()));
    await vi.waitFor(async () => {
      expect(await launchWitnessHeld(at)).toBe(true);
    });
    const unavailable = vi.fn();
    holdLaunchWitness(at, unavailable);
    await vi.waitFor(() => {
      expect(unavailable).toHaveBeenCalledTimes(1);
    });
  });

  // The holder is stopped (busy beyond any answer): the operating system still completes the
  // connection, so a hanging Keiko can be proven and ended.
  it.skipIf(process.platform === "win32")("answers for a process that hangs", async () => {
    const at = address();
    const source = `require("node:net").createServer(() => {}).listen(process.argv[1], () => {
      process.stdout.write("up");
      setImmediate(() => { for (;;); });
    });`;
    const child = spawn(process.execPath, ["-e", source, at], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    cleanups.push(() => {
      child.kill("SIGKILL");
    });
    await new Promise((resolve) => child.stdout.once("data", resolve));
    expect(await launchWitnessHeld(at)).toBe(true);
  });
});

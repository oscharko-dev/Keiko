import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { FUNCTIONAL_LIFECYCLE_DETACHED_COMMAND, scriptedResponse } from "../_support.js";
import { DETACH_OUT_OF_GROUP_COMMAND, detachedOutOfGroup } from "./_support.js";

function psField(pid: number, field: "command" | "pgid"): string {
  return execFileSync("ps", ["-o", `${field}=`, "-p", String(pid)], { encoding: "utf8" }).trim();
}

// A duration of its own: the lifecycle tests look for theirs across the whole machine.
const OWN_SLEEP = "sleep 3899.36";

// Runs the command as OpenCode runs a shell tool call: a shell that leads a process group of its
// own. The shell names the process it left behind and exits.
async function runDetached(): Promise<{ readonly shell: number; readonly detached: number }> {
  const command = DETACH_OUT_OF_GROUP_COMMAND.replace(
    FUNCTIONAL_LIFECYCLE_DETACHED_COMMAND,
    OWN_SLEEP,
  );
  const shell = spawn("/bin/sh", ["-c", `${command}\necho $!`], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  let printed = "";
  shell.stdout.on("data", (chunk: Buffer) => {
    printed += chunk.toString("utf8");
  });
  await once(shell, "close");
  return { shell: shell.pid ?? 0, detached: Number(printed.trim()) };
}

function endProcess(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    // Already gone; whatever made it so is what the test reports.
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

describe("the lifecycle fixture's detached command", () => {
  it("replaces the command the lifecycle script asks for after its background job", () => {
    const transcript = JSON.stringify([{ role: "tool", content: "started" }]);
    const script = { mode: "lifecycle" as const, calls: 1, old: "", next: "" };

    const answer = detachedOutOfGroup(scriptedResponse(script, transcript));

    // Red when the fixture's own command changes and this override no longer meets it.
    expect(answer.toolCalls.map((call) => call.arguments)).toEqual([
      { command: DETACH_OUT_OF_GROUP_COMMAND },
    ]);
  });

  // The lifecycle tests run on macOS only; the command's property is checked on Linux too, which
  // has /bin/sh, /usr/bin/perl and ps.
  it.runIf(process.platform !== "win32")(
    "leaves the process group of the command that started it",
    async () => {
      const { shell, detached } = await runDetached();
      // Never signal without a real pid: 0 would reach the test runner's own process group.
      expect(detached).toBeGreaterThan(1);
      try {
        await vi.waitFor(
          () => {
            expect(psField(detached, "command")).toBe(OWN_SLEEP);
          },
          { timeout: 10_000, interval: 50 },
        );
        expect(Number(psField(detached, "pgid"))).not.toBe(shell);
      } finally {
        endProcess(detached);
      }
    },
    // Longer than the wait above, so that a stuck wait reports its assertion and still cleans up.
    15_000,
  );
});

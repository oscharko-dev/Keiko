import { ChildProcess } from "node:child_process";
import { join } from "node:path";
import { homedir } from "node:os";
import type { SecurityLogEvent } from "@oscharko-dev/keiko-security";
import { expect, it, vi } from "vitest";
import {
  handoffToInstalledLauncher,
  type ManagedLauncherHandoff,
} from "./portable-launch-handoff.js";
import { defaultManagedRoot, layoutFor, type SpawnFn } from "./portable-shared.js";

function returning(code: number | null): ChildProcess {
  const child = new ChildProcess();
  queueMicrotask(() => {
    child.emit("exit", code, code === null ? "SIGTERM" : null);
  });
  return child;
}

function testInstall(custom = false): ManagedLauncherHandoff {
  const home = homedir();
  const target = "linux-x64";
  const root = custom ? join(home, "custom-install") : defaultManagedRoot(target, {}, home);
  return {
    target,
    layout: layoutFor(target, root),
    home,
    stateDir: join(home, "state"),
    env: {},
  } as const;
}

it("preserves the exact POSIX bootstrap refusal for the clicked invocation", async () => {
  const input = testInstall();
  const spawnFn = vi.fn<SpawnFn>(() => returning(126));
  await expect(handoffToInstalledLauncher(input, spawnFn)).resolves.toMatchObject({
    installedExitCode: 126,
    bootstrapRefused: true,
  });
  expect(spawnFn).toHaveBeenCalledOnce();
  const call = spawnFn.mock.calls[0];
  expect(call?.[0]).toBe(input.layout.primaryLauncherPath);
  expect(call?.[1]).toEqual([]);
  expect(call?.[2].stdio).toBe("inherit");
  expect(call?.[2].env?.KEIKO_PORTABLE_FOREGROUND_HANDOFF).toBe("terminal");
});

it("refuses a legacy custom-root launcher before starting its payload", async () => {
  const input = testInstall(true);
  const spawnFn = vi.fn<SpawnFn>(() => returning(1));
  const result = handoffToInstalledLauncher(input, spawnFn);
  await expect(result).rejects.toMatchObject({
    reason: "installed-launcher-unavailable",
  });
  await expect(result).rejects.toThrow("cannot open this installation");
  expect(spawnFn).toHaveBeenCalledExactlyOnceWith(
    input.layout.primaryLauncherPath,
    ["--supports-managed-launch-handoff"],
    expect.objectContaining({ stdio: "ignore" }),
  );
});

it("records feedback relay refusal and leaves presentation with the installed launcher", async () => {
  const { home, stateDir } = testInstall();
  const target = "windows-x64";
  const env = {
    KEIKO_PORTABLE_UI_LAUNCH: "1",
    KEIKO_PORTABLE_FAILURE_NOTE: join(home, "invalid-note-name.txt"),
  };
  const layout = layoutFor(target, defaultManagedRoot(target, env, home));
  const write = vi.fn<(event: SecurityLogEvent) => void>();
  const spawnFn = vi.fn<SpawnFn>(() => returning(0));
  const input: ManagedLauncherHandoff = {
    target,
    layout,
    stateDir,
    home,
    env,
    securityLogSink: { write },
  };

  await expect(handoffToInstalledLauncher(input, spawnFn)).resolves.toMatchObject({
    installedExitCode: 0,
    expectsRelay: false,
  });
  expect(spawnFn).toHaveBeenCalledOnce();
  expect(spawnFn.mock.calls[0]?.[2].env).not.toHaveProperty("KEIKO_PORTABLE_PARENT_FEEDBACK");
  expect(write.mock.calls.map(([event]) => [event.op, event.extra?.outcome])).toEqual([
    ["portable.launch.handoff", "feedback-unavailable"],
    ["portable.launch.handoff", "returned-success"],
  ]);
});

it.each(["error", "signal"] as const)(
  "returns a closed local refusal for a launcher %s",
  async (failure) => {
    const input = testInstall();
    const spawnFn = vi.fn<SpawnFn>(() => {
      if (failure === "signal") return returning(null);
      const child = new ChildProcess();
      queueMicrotask(() => {
        child.emit("error", new Error("fixture exec error"));
      });
      return child;
    });
    const result = handoffToInstalledLauncher(input, spawnFn);
    await expect(result).rejects.toMatchObject({
      reason: "installed-launcher-unavailable",
    });
    await expect(result).rejects.toThrow("could not be started");
    expect(spawnFn).toHaveBeenCalledOnce();
  },
);

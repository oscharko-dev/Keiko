import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DescendantSweep } from "@oscharko-dev/keiko-sandbox";
import * as sandbox from "@oscharko-dev/keiko-sandbox";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { CommandDescendantsUnprovenError } from "./darwin-step-custody.js";
import { CommandDeniedError } from "./errors.js";
import { nodeSpawnFn, runCommand, type RunCommandDeps, workspaceFsOf } from "./exec.js";
import { makeFakeChild, makeWorkspace, recordingSpawn, type FakeChild } from "./_support.js";
import { DEFAULT_COMMAND_RULES, DEFAULT_SANDBOX_POLICY, type CommandRule } from "./types.js";

// #4878 (ADR-0043 D22): a macOS execution-root step without a container runtime runs under
// Seatbelt with its sandbox member, and settles only once the member proves that no process of
// the step's sandbox instance remains. Before this, such a host refused every governed check.

let root: string;
let info: WorkspaceInfo;

beforeEach(() => {
  ({ root, info } = makeWorkspace());
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const NODE_RULES: readonly CommandRule[] = Object.freeze([
  { executable: "node" },
  ...DEFAULT_COMMAND_RULES,
]);

const NATIVE_MAC = {
  seatbelt: true,
  seatbeltDescendantOwner: true,
  bubblewrap: false,
  unshare: false,
  docker: false,
  podman: false,
} as const;

// The member as Keiko holds its descriptor: it announces itself, then answers one line per question.
function scriptedMember(
  checks: readonly ("occupied" | "empty")[],
  answerDelayMs = 0,
): {
  readonly channel: Duplex;
  readonly asked: string[];
} {
  const asked: string[] = [];
  let next = 0;
  const channel = new Duplex({
    read(): void {
      // Answers are pushed when asked.
    },
    write(chunk: Buffer, _encoding, callback): void {
      for (const line of chunk
        .toString("utf8")
        .split("\n")
        .filter((entry) => entry !== "")) {
        asked.push(line);
        if (line === "check") {
          const answer = `${checks[Math.min(next++, checks.length - 1)] ?? ""}\n`;
          setTimeout(() => this.push(answer), answerDelayMs);
        } else if (line === "kill") this.push("signalled\n");
        else if (line.startsWith("members")) this.push("members\n");
        else this.push(null);
      }
      callback();
    },
  });
  channel.push("ready 900 1000 4242 999\n");
  return { channel, asked };
}

function custodyChild(member: Duplex): FakeChild {
  const child = makeFakeChild(4242);
  const stdout = Object.assign(child.stdout, { destroy: vi.fn() });
  const stderr = Object.assign(child.stderr, { destroy: vi.fn() });
  Object.assign(child, { stdio: [null, stdout, stderr, member] });
  return child;
}

function nativeDeps(spawn: RunCommandDeps["spawn"], swept: DescendantSweep[]): RunCommandDeps {
  return {
    workspace: info,
    policy: { ...DEFAULT_SANDBOX_POLICY, network: "none", filesystem: "execution-root" },
    commandRules: NODE_RULES,
    spawn,
    processEnv: { PATH: process.env.PATH ?? "" },
    now: () => 0,
    platform: "darwin",
    sandboxAvailability: NATIVE_MAC,
    resolveExecutable: (command) => `/abs/${command}`,
    // Each home lands inside the execution root, as on a real Mac.
    home: {
      make: (): string => mkdtempSync(join(realpathSync(root), ".keiko-home-")),
      cleanup: (dir): void => {
        rmSync(dir, { recursive: true, force: true });
      },
    },
    onDescendantsSwept: (sweep): void => {
      swept.push(sweep);
    },
    darwinStepDescendants: {
      readTable: () => Promise.reject(new Error("process table unavailable")),
      settleMs: 0,
    },
  };
}

function input(): Parameters<typeof runCommand>[0] {
  return {
    command: "node",
    args: ["-e", "process.exit(0)"],
    cwd: undefined,
    timeoutMs: undefined,
    signal: new AbortController().signal,
  };
}

describe("macOS execution-root step custody (#4878)", () => {
  it("keeps the original step confined without Git when every system candidate is untrusted", async () => {
    mkdirSync(join(root, ".git"));
    const attest = vi.spyOn(sandbox, "attestDarwinGitExecutable").mockImplementation(() => {
      throw new Error("runtime-gateway-git-untrusted");
    });
    try {
      const spawn = recordingSpawn(custodyChild(scriptedMember(["empty"]).channel));
      const swept: DescendantSweep[] = [];
      const pending = runCommand(input(), {
        ...nativeDeps(spawn.fn, swept),
        processEnv: { PATH: "/caller/bin:/usr/bin:/bin" },
      });
      spawn.child.emit("spawn");
      spawn.child.emit("exit", 0, null);
      spawn.child.emit("close", 0, null);
      const result = await pending;
      expect(attest.mock.calls.map(([path]) => path)).toEqual([
        "/Library/Developer/CommandLineTools/usr/bin/git",
        "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
      ]);
      const call = spawn.calls()[0];
      expect(call?.args[1]).not.toContain("/usr/bin/git");
      expect(call?.options.env.PATH).toBe("/caller/bin:/usr/bin:/bin");
      expect(result.attestation?.backend).toBe("seatbelt");
      expect(swept.map((sweep) => sweep.outcome)).toEqual(["clean"]);
      expect(swept[0]).toMatchObject({ gitAdmission: "attestation-failed" });
      expect(JSON.stringify(swept)).not.toContain("runtime-gateway-git-untrusted");
    } finally {
      attest.mockRestore();
    }
  });

  it("reports an unreadable Git directory without exposing its path or altering the step", async () => {
    const spawn = recordingSpawn(custodyChild(scriptedMember(["empty"]).channel));
    const swept: DescendantSweep[] = [];
    const deps = nativeDeps(spawn.fn, swept);
    const fs = workspaceFsOf(deps);
    const pending = runCommand(input(), {
      ...deps,
      fs: {
        ...fs,
        stat(path) {
          if (basename(path) === ".git") throw Object.assign(new Error(path), { code: "EPERM" });
          return fs.stat(path);
        },
      },
    });
    spawn.child.emit("spawn");
    spawn.child.emit("exit", 0, null);
    spawn.child.emit("close", 0, null);
    expect((await pending).exitCode).toBe(0);
    expect(swept[0]).toMatchObject({ outcome: "clean", gitAdmission: "lookup-failed" });
    expect(JSON.stringify(swept)).not.toContain(".git");
    expect(spawn.calls()[0]?.args[1]).not.toContain("/usr/bin/git");
  });

  it("runs the step under Seatbelt beside its member and settles once the end is proven", async () => {
    const member = scriptedMember(["empty"]);
    const spawn = recordingSpawn(custodyChild(member.channel));
    const swept: DescendantSweep[] = [];
    const pending = runCommand(input(), nativeDeps(spawn.fn, swept));
    const call = spawn.calls()[0];
    expect(call?.command).toBe("/usr/bin/sandbox-exec");
    expect(call?.args.slice(2, 4)).toEqual(["/bin/sh", "-c"]);
    expect(call?.args.slice(-3)).toEqual(["/abs/node", "-e", "process.exit(0)"]);
    expect(call?.options.stdio).toEqual(["pipe", "pipe", "pipe", "pipe"]);
    spawn.child.emit("spawn");
    spawn.child.emit("exit", 0, null);
    spawn.child.emit("close", 0, null);
    const result = await pending;
    expect(result.exitCode).toBe(0);
    expect(result.attestation).toEqual({
      backend: "seatbelt",
      networkEnforced: true,
      filesystemEnforced: true,
      platform: "darwin",
    });
    expect(swept.map((sweep) => sweep.outcome)).toEqual(["clean"]);
    expect(swept[0]).toMatchObject({ gitAdmission: "no-checkout" });
    // The proof closed the member.
    expect(member.asked).toEqual(["check", "exit"]);
  });

  // The sweep is cleanup after the command exited in time; it never turns that exit into a timeout.
  it("keeps a timely exit when the sweep outlasts the step's deadline", async () => {
    const member = scriptedMember(["empty"], 150);
    const spawn = recordingSpawn(custodyChild(member.channel));
    const swept: DescendantSweep[] = [];
    const pending = runCommand({ ...input(), timeoutMs: 40 }, nativeDeps(spawn.fn, swept));
    spawn.child.emit("spawn");
    spawn.child.emit("exit", 0, null);
    spawn.child.emit("close", 0, null);
    const result = await pending;
    expect(result.exitCode).toBe(0);
    expect(swept.map((sweep) => sweep.outcome)).toEqual(["clean"]);
    expect(spawn.child.killed).toEqual([]);
  });

  it("fails the step closed when the end of its processes cannot be proven", async () => {
    const member = scriptedMember(["occupied"]);
    const child = custodyChild(member.channel);
    const spawn = recordingSpawn(child);
    const swept: DescendantSweep[] = [];
    const pending = runCommand(input(), nativeDeps(spawn.fn, swept));
    spawn.child.emit("spawn");
    spawn.child.emit("exit", 0, null);
    await vi.waitFor(() => {
      expect(swept).toHaveLength(1);
    });
    // A survivor may hold the step's streams; the step lets go of them instead of waiting.
    expect(child.stdout).toHaveProperty("destroy");
    expect((child.stdout as unknown as { destroy: () => void }).destroy).toHaveBeenCalled();
    spawn.child.emit("close", 0, null);
    await expect(pending).rejects.toBeInstanceOf(CommandDescendantsUnprovenError);
    expect(swept[0]?.outcome).toBe("listing-failed");
  });

  it("fails the step closed when the member never answered", async () => {
    const child = makeFakeChild(4242);
    const stdout = Object.assign(child.stdout, { destroy: vi.fn() });
    const stderr = Object.assign(child.stderr, { destroy: vi.fn() });
    Object.assign(child, { stdio: [null, stdout, stderr, undefined] });
    const spawn = recordingSpawn(child);
    const swept: DescendantSweep[] = [];
    const pending = runCommand(input(), nativeDeps(spawn.fn, swept));
    spawn.child.emit("spawn");
    spawn.child.emit("exit", 0, null);
    spawn.child.emit("close", 0, null);
    await expect(pending).rejects.toThrow(/unproven/u);
    expect(swept.map((sweep) => sweep.outcome)).toEqual(["unproven"]);
  });

  it("still refuses a macOS step whose host cannot own its descendants", async () => {
    const spawn = recordingSpawn();
    await expect(
      runCommand(input(), {
        ...nativeDeps(spawn.fn, []),
        sandboxAvailability: { ...NATIVE_MAC, seatbeltDescendantOwner: false },
      }),
    ).rejects.toBeInstanceOf(CommandDeniedError);
    expect(spawn.calls()).toHaveLength(0);
  });
});

// The real kernel: a step that detaches a process (`setsid`-style, its own session and group,
// adopted by launchd once the step's command exits) must not outlive the step. Without the member
// that process kept writing into the checkout after the check had reported its result.
describe.runIf(process.platform === "darwin")(
  "macOS execution-root step on the real kernel",
  () => {
    function realNativeDeps(swept: DescendantSweep[]): RunCommandDeps {
      return {
        workspace: info,
        policy: {
          ...DEFAULT_SANDBOX_POLICY,
          network: "none",
          filesystem: "execution-root",
          defaultTimeoutMs: 30_000,
        },
        commandRules: NODE_RULES,
        spawn: nodeSpawnFn,
        processEnv: { PATH: process.env.PATH ?? "" },
        now: () => Date.now(),
        platform: "darwin",
        sandboxAvailability: NATIVE_MAC,
        onDescendantsSwept: (sweep): void => {
          swept.push(sweep);
        },
      };
    }

    it("ends a detached descendant before the step settles, and the step's own result stands", async () => {
      const marker = join(realpathSync(root), "late-write.txt");
      const code = `
      const cp=require("node:child_process");
      const late=cp.spawn(process.execPath,["-e",
        "setTimeout(()=>require('node:fs').writeFileSync(process.argv[1],'late'),1500)",
        process.argv[1]],{detached:true,stdio:"ignore"});
      late.unref();
      process.stdout.write("STEP-DONE");
    `;
      const swept: DescendantSweep[] = [];
      const result = await runCommand(
        {
          command: "node",
          args: ["-e", code, marker],
          cwd: undefined,
          timeoutMs: undefined,
          signal: new AbortController().signal,
        },
        realNativeDeps(swept),
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("STEP-DONE");
      expect(result.attestation?.backend).toBe("seatbelt");
      expect(swept.map((sweep) => sweep.outcome)).toEqual(["reaped"]);
      // Positive control for the wait: an unconfined twin, started only now with the same delay,
      // writes; the step's descendant, started earlier, would have written before it.
      const control = join(realpathSync(root), "control-write.txt");
      const twin = spawn(
        process.execPath,
        [
          "-e",
          "setTimeout(()=>require('node:fs').writeFileSync(process.argv[1],'late'),1500)",
          control,
        ],
        { stdio: "ignore" },
      );
      await vi.waitFor(
        () => {
          expect(existsSync(control)).toBe(true);
        },
        { timeout: 15_000, interval: 50 },
      );
      twin.kill();
      expect(existsSync(marker) ? readFileSync(marker, "utf8") : "absent").toBe("absent");
    });

    it("lets a confined repository step read its index through system Git and forbids index writes", async () => {
      const cwd = realpathSync(root);
      const git = sandbox.resolveDarwinGitExecutable().path;
      const env = {
        HOME: cwd,
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      };
      execFileSync(git, ["init", "-q"], { cwd, env });
      execFileSync(git, ["add", "package.json"], { cwd, env });
      const index = readFileSync(join(cwd, ".git", "index"));
      const swept: DescendantSweep[] = [];
      const script = [
        'const {execFileSync, spawnSync}=require("node:child_process")',
        'const out=execFileSync("git", ["ls-files", "--cached"], {encoding:"utf8"})',
        'if (spawnSync("git", ["update-index", "--force-remove", "package.json"]).status === 0) process.exit(1)',
        "process.stdout.write(out.trim())",
      ].join(";");
      const result = await runCommand(
        { ...input(), args: ["-e", script] },
        {
          ...realNativeDeps(swept),
          processEnv: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
        },
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("package.json");
      expect(result.attestation).toMatchObject({
        backend: "seatbelt",
        networkEnforced: true,
        filesystemEnforced: true,
      });
      expect(readFileSync(join(cwd, ".git", "index"))).toEqual(index);
      expect(swept.map((sweep) => sweep.outcome)).toEqual(["clean"]);
      expect(swept[0]?.gitAdmission).toMatch(/^(?:fallback-)?attested$/u);
    });

    it("settles a step that started nothing as cleanly ended", async () => {
      const swept: DescendantSweep[] = [];
      const result = await runCommand(
        {
          command: "node",
          args: ["-e", "process.stdout.write('ONLY-STEP')"],
          cwd: undefined,
          timeoutMs: undefined,
          signal: new AbortController().signal,
        },
        realNativeDeps(swept),
      );
      expect(result.stdout).toBe("ONLY-STEP");
      expect(swept.map((sweep) => sweep.outcome)).toEqual(["clean"]);
    });
  },
);

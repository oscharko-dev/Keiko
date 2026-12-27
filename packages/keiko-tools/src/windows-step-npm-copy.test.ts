// An npm step on a standard Node.js installation (ADR-0043 D21): the installer sets the access list
// of its folder itself, a standard user cannot open it to the step, and Windows refuses the grant.
// The step then runs from Keiko's own copy of that npm, inside the same sandbox.

import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import type {
  WindowsStepNodeDecision,
  WindowsStepNpmCopies,
  WindowsStepSupervisor,
} from "@oscharko-dev/keiko-contracts";
import { makeWorkspace } from "./_support.js";
import { CommandCancelledError, CommandTimeoutError } from "./errors.js";
import { runCommand, type RunCommandDeps } from "./exec.js";
import { DEFAULT_SANDBOX_POLICY } from "./types.js";
import { retryWithNpmCopy, WindowsStepNpmGrantError } from "./windows-step-npm-copy.js";

const INSTALL = String.raw`C:\Program Files\nodejs`;
const COPY = String.raw`C:\Users\Jörg Groß\AppData\Local\Temp\keiko-step-npm-7-abc`;
const STEP_NODE = String.raw`C:\Users\Jörg Groß\AppData\Local\Temp\keiko-step-node-x`;
const REFUSED_ACCESS =
  "Windows execution isolation refused the step: Windows could not grant the required folder access";

function response(kind: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(12);
  header.write("KRS1", 0, "ascii");
  header.writeUInt16LE(1, 4);
  header.writeUInt16LE(kind, 6);
  header.writeUInt32LE(payload.length, 8);
  return Buffer.concat([header, payload]);
}

function refused(code: number): Buffer {
  const payload = Buffer.alloc(2);
  payload.writeUInt16LE(code, 0);
  return response(3, payload);
}

interface Refusal {
  readonly refusal: number;
  /** What the first sandbox leaves behind, when it does not end cleanly. */
  readonly stdout?: string;
  readonly stderr?: string;
  readonly open?: "stdout" | "stderr" | "answers";
  readonly exit?: number;
  readonly killed?: NodeJS.Signals;
}
type Outcome = "runs" | Refusal;

class SupervisedChild extends EventEmitter {
  public readonly stdin = new PassThrough();
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  private readonly control = new PassThrough();
  private readonly answers = new PassThrough();
  public readonly stdio = [this.stdin, this.stdout, this.stderr, this.control, this.answers];
  public readonly pid = 2 ** 30;
  public readonly exitCode = null;
  public signalCode: NodeJS.Signals | null = null;
  public readonly kill = (): boolean => true;
  private readonly chunks: Buffer[] = [];

  public constructor(private readonly outcome: Outcome) {
    super();
    this.control.on("data", (chunk: Buffer) => {
      this.chunks.push(chunk);
      if (this.chunks.length === 1) void this.answer();
      else if (this.outcome === "runs") void this.finish();
    });
    setImmediate(() => this.emit("spawn"));
  }

  public launch(): string {
    const [frames] = this.chunks;
    if (frames === undefined) throw new Error("no launch was framed");
    return frames.subarray(0, frames.indexOf("KGG1")).toString("utf8");
  }

  private async answer(): Promise<void> {
    if (this.outcome === "runs") {
      this.answers.write(response(4, Buffer.alloc(0)));
      return;
    }
    const { refusal, open, exit, killed } = this.outcome;
    if (open === "answers") this.answers.write(refused(refusal));
    else this.answers.end(refused(refusal));
    this.signalCode = killed ?? null;
    await this.close(exit ?? 1);
  }

  private async finish(): Promise<void> {
    this.answers.end(Buffer.concat([response(1, Buffer.alloc(16)), response(2, Buffer.alloc(8))]));
    await this.close(0);
  }

  private async close(code: number): Promise<void> {
    const left: Partial<Refusal> = this.outcome === "runs" ? {} : this.outcome;
    this.stdout.write(left.stdout ?? "");
    this.stderr.write(left.stderr ?? "");
    const ending = (["stdout", "stderr"] as const).filter((name) => name !== left.open);
    for (const name of ending) this[name].end();
    const ended = [
      ...ending.map((name) => this[name]),
      ...(left.open === "answers" ? [] : [this.answers]),
    ];
    await vi.waitFor(() => {
      if (!ended.every((stream) => stream.readableEnded)) throw new Error("the pipes are open");
    });
    this.emit("exit", code, this.signalCode);
    this.emit("close", code, this.signalCode);
  }
}

interface Copies extends WindowsStepNpmCopies {
  readonly confirmed: ReturnType<typeof vi.fn<WindowsStepNpmCopies["confirmed"]>>;
  readonly copy: ReturnType<
    typeof vi.fn<(home: string, signal: AbortSignal) => Promise<string | undefined>>
  >;
}

function copies(overrides: Partial<WindowsStepNpmCopies> = {}): Copies {
  return {
    required: overrides.required ?? ((): boolean => false),
    copy: vi.fn(overrides.copy ?? ((): Promise<string> => Promise.resolve(COPY))),
    confirmed: vi.fn(overrides.confirmed ?? ((): void => undefined)),
  };
}

interface Run {
  readonly children: SupervisedChild[];
  readonly acquired: (readonly string[])[];
  readonly decisions: WindowsStepNodeDecision[];
  readonly result: ReturnType<typeof runCommand>;
}

interface RunOptions {
  readonly npmCopies?: WindowsStepNpmCopies | undefined;
  readonly drivesReleased?: boolean;
  /** The install `npm` resolves to once the first start was refused. */
  readonly laterInstall?: string;
  readonly secondSupervisorMissing?: boolean;
  readonly command?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly authorized?: () => boolean;
}

function run(outcomes: readonly Outcome[], options: RunOptions = {}): Run {
  const children: SupervisedChild[] = [];
  const acquired: (readonly string[])[] = [];
  const decisions: WindowsStepNodeDecision[] = [];
  const command = options.command ?? "npm";
  const acquire: WindowsStepSupervisor["acquire"] = (roots) => {
    acquired.push(roots);
    return {
      path: String.raw`C:\Temp\helper\keiko-runtime-supervisor.exe`,
      drives: roots.map((root, index) => ({ root, drive: `${"KLMN".charAt(index)}:` })),
      release: () => undefined,
      drivesReleased: () => options.drivesReleased ?? true,
      refused: () => undefined,
    };
  };
  const supervisor: WindowsStepSupervisor = {
    acquire,
    prepare: () =>
      children.length > 0 && options.secondSupervisorMissing === true
        ? Promise.reject(new Error("no supervisor copy"))
        : Promise.resolve({ acquire, discard: () => Promise.resolve() }),
    readRoots: [],
    profile: String.raw`C:\Users\Jörg Groß`,
    admitReadRoot: (directory) => directory,
    stepNode: {
      directory: STEP_NODE,
      executable: `${STEP_NODE}\\node.exe`,
      record: (decision) => decisions.push(decision),
    },
    ...(options.npmCopies === undefined ? {} : { npmCopies: options.npmCopies }),
  };
  const deps: RunCommandDeps = {
    workspace: makeWorkspace().info,
    policy: { ...DEFAULT_SANDBOX_POLICY, network: "none", filesystem: "execution-root" },
    commandRules: [{ executable: command }],
    spawn: (): ChildProcess => {
      const outcome = outcomes[children.length];
      if (outcome === undefined) throw new Error("the step was started once too often");
      const child = new SupervisedChild(outcome);
      children.push(child);
      return child as unknown as ChildProcess;
    },
    resolveExecutable: () =>
      `${children.length === 0 ? INSTALL : (options.laterInstall ?? INSTALL)}\\${command}.cmd`,
    windowsStepNodeProbe: {
      isFile: (path) => path.includes("\\node_modules\\npm\\bin\\"),
      realPath: (path) => path,
    },
    processEnv: { PATH: `C:\\tools;${INSTALL}`, SystemRoot: String.raw`C:\Windows` },
    now: () => 0,
    platform: "win32",
    killWindowsTree: () => "succeeded",
    sandboxAvailability: {
      bubblewrap: false,
      unshare: false,
      seatbelt: false,
      docker: false,
      podman: false,
    },
    windowsStepSupervisor: supervisor,
    ...(options.authorized === undefined ? {} : { windowsStepRetry: options.authorized }),
  };
  const result = runCommand(
    {
      command,
      args: ["run", "test"],
      cwd: undefined,
      timeoutMs: options.timeoutMs,
      signal: options.signal ?? new AbortController().signal,
    },
    deps,
  );
  void result.catch(() => undefined);
  return { children, acquired, decisions, result };
}

describe("an npm step whose install folder Windows does not open", () => {
  it.each(["npm", "npx"])("runs %s from Keiko's copy inside the same sandbox", async (command) => {
    const npmCopies = copies();
    const step = run([{ refusal: 8 }, "runs"], { npmCopies, command });
    expect(await step.result).toMatchObject({
      exitCode: 0,
      attestation: { backend: "windows-appcontainer", networkEnforced: true },
    });
    const [root] = step.acquired[0] ?? [];
    expect(step.acquired).toEqual([
      [root, INSTALL, STEP_NODE],
      [root, COPY, STEP_NODE],
    ]);
    const launch = step.children[1]?.launch() ?? "";
    expect(launch).toContain(String.raw`M:\node.exe`);
    expect(launch).toContain(`L:\\node_modules\\npm\\bin\\${command}-cli.js`);
    // A script that calls `npm` again finds the copy's launcher, behind the step Node.js.
    expect(launch).toContain(`M:\\;L:\\;C:\\tools;${INSTALL}`);
    expect(step.decisions.map((decision) => decision.npmLaunch)).toEqual(["step-node", "npm-copy"]);
    expect(npmCopies.copy.mock.calls.every(([home]) => home === INSTALL)).toBe(true);
    expect(npmCopies.confirmed).toHaveBeenCalledExactlyOnceWith(INSTALL, expect.any(Number));
  });

  it("starts from the copy at once where Windows refused the folder before", async () => {
    const step = run(["runs"], { npmCopies: copies({ required: () => true }) });
    expect((await step.result).exitCode).toBe(0);
    expect(step.acquired).toHaveLength(1);
    expect(step.acquired[0]?.slice(1)).toEqual([COPY, STEP_NODE]);
  });

  it("leaves an install folder Windows opens as it was", async () => {
    const npmCopies = copies();
    const step = run(["runs"], { npmCopies });
    expect((await step.result).exitCode).toBe(0);
    expect(step.acquired[0]?.slice(1)).toEqual([INSTALL, STEP_NODE]);
    // The step and every `npm` a script calls again use the installed one: a machine whose rules
    // refuse a script file from the profile accepts the installed launcher only.
    const launch = step.children[0]?.launch() ?? "";
    expect(launch).toContain(String.raw`L:\node_modules\npm\bin\npm-cli.js`);
    // The install keeps its own place on `PATH`.
    expect(launch).toContain("M:\\;C:\\tools;L:\\");
    expect(launch).not.toContain(COPY);
    expect(step.decisions.map((decision) => decision.npmLaunch)).toEqual(["step-node"]);
    expect(npmCopies.copy).not.toHaveBeenCalled();
    expect(npmCopies.confirmed).not.toHaveBeenCalled();
  });

  it("keeps the refusal when no copy can be made, and starts nothing again", async () => {
    const npmCopies = copies({ copy: () => Promise.resolve(undefined) });
    const step = run([{ refusal: 8 }], { npmCopies });
    await expect(step.result).rejects.toThrow(REFUSED_ACCESS);
    expect(npmCopies.confirmed).not.toHaveBeenCalled();
  });

  it("tries the copy once: a second refusal is the answer and proves nothing", async () => {
    const npmCopies = copies();
    const step = run([{ refusal: 8 }, { refusal: 8 }], { npmCopies });
    await expect(step.result).rejects.toThrow(REFUSED_ACCESS);
    expect(npmCopies.confirmed).not.toHaveBeenCalled();
  });

  it.each([6, 14])("answers refusal %i as before", async (refusal) => {
    const npmCopies = copies();
    const step = run([{ refusal }], { npmCopies });
    await expect(step.result).rejects.toThrow("Windows execution isolation refused the step");
    expect(npmCopies.copy).not.toHaveBeenCalled();
  });

  it("does not try again while the first sandbox may still hold its drives", async () => {
    const npmCopies = copies();
    const step = run([{ refusal: 8 }], { npmCopies, drivesReleased: false });
    await expect(step.result).rejects.toThrow();
    expect(npmCopies.copy).not.toHaveBeenCalled();
  });

  it.each<[string, Omit<Refusal, "refusal">]>([
    ["wrote to stdout", { stdout: "x" }],
    ["reported a failed withdrawal", { stderr: "could not revoke" }],
    ["still holds stdout", { open: "stdout" }],
    ["still holds stderr", { open: "stderr" }],
    ["still holds the answer pipe", { open: "answers" }],
    ["ended with another code", { exit: 0 }],
    ["was ended by a signal", { killed: "SIGKILL" }],
  ])("does not try again when the first sandbox %s", async (_label, left) => {
    const npmCopies = copies();
    const step = run([{ refusal: 8, ...left }, "runs"], { npmCopies });
    await expect(step.result).rejects.toThrow();
    expect(step.children).toHaveLength(1);
    expect(npmCopies.copy).not.toHaveBeenCalled();
  });

  it("never runs the refused install's npm in the name of another install", async () => {
    const npmCopies = copies();
    const laterInstall = String.raw`C:\other\nodejs`;
    const step = run([{ refusal: 8 }, "runs"], { npmCopies, laterInstall });
    await expect(step.result).rejects.toThrow(REFUSED_ACCESS);
    expect(step.children).toHaveLength(1);
    expect(npmCopies.copy).not.toHaveBeenCalled();
  });

  it("keeps the refusal when the second start gets no supervisor", async () => {
    const step = run([{ refusal: 8 }], { npmCopies: copies(), secondSupervisorMissing: true });
    await expect(step.result).rejects.toThrow(REFUSED_ACCESS);
    expect(step.children).toHaveLength(1);
  });

  it("starts nothing after Stop during the copy", async () => {
    const stop = new AbortController();
    const step = run([{ refusal: 8 }], {
      signal: stop.signal,
      npmCopies: copies({
        copy: () => {
          stop.abort();
          return Promise.resolve(COPY);
        },
      }),
    });
    await expect(step.result).rejects.toThrow("cancelled");
    expect(step.children).toHaveLength(1);
  });

  it("answers Stop as cancelled when the wait for the copy itself ends", async () => {
    const stop = new AbortController();
    const step = run([{ refusal: 8 }], {
      signal: stop.signal,
      npmCopies: copies({
        copy: (_home, signal) => {
          stop.abort();
          return Promise.reject(signal.reason as Error);
        },
      }),
    });
    await expect(step.result).rejects.toBeInstanceOf(CommandCancelledError);
  });

  it("waits for a copy no longer than the command's own time", async () => {
    const step = run([{ refusal: 8 }], {
      timeoutMs: 250,
      npmCopies: copies({
        copy: (_home, signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              reject(signal.reason as Error);
            });
          }),
      }),
    });
    await expect(step.result).rejects.toMatchObject({
      name: "CommandTimeoutError",
      timeoutMs: 250,
    });
    expect(step.children).toHaveLength(1);
  });

  it("starts nothing once the run lost its authority during the copy", async () => {
    let authorized = true;
    const step = run([{ refusal: 8 }], {
      authorized: () => authorized,
      npmCopies: copies({
        copy: () => {
          authorized = false;
          return Promise.resolve(COPY);
        },
      }),
    });
    await expect(step.result).rejects.toThrow("no longer authorized");
    expect(step.children).toHaveLength(1);
  });

  it("reports the command's own time and limit, not those of the second start", async () => {
    const retry = (second: () => Promise<string>): Promise<string> =>
      retryWithNpmCopy(new WindowsStepNpmGrantError("npm", INSTALL), {
        supervisor: {
          prepare: () => undefined,
          npmCopies: copies(),
        } as unknown as WindowsStepSupervisor,
        timeoutMs: 5_000,
        check: () => undefined,
        elapsedMs: () => 2_000,
        run: (_supervisor, remaining) => {
          expect(remaining).toBe(3_000);
          return second();
        },
      });
    const late = retry(() => Promise.reject(new CommandTimeoutError("command timed out", 3_000)));
    await expect(late).rejects.toMatchObject({ timeoutMs: 5_000 });
    await expect(retry(() => Promise.reject(new Error("other")))).rejects.toThrow("other");
    await expect(retry(() => Promise.resolve("ran"))).resolves.toBe("ran");
  });

  it("counts the refused start and the copy in the command's duration", async () => {
    let now = 0;
    const clock = vi.spyOn(globalThis.performance, "now").mockImplementation(() => now);
    try {
      const npmCopies = copies({
        copy: () => {
          now = 700;
          return Promise.resolve(COPY);
        },
      });
      const step = run([{ refusal: 8 }, "runs"], { npmCopies });
      expect((await step.result).durationMs).toBeGreaterThanOrEqual(700);
      // The refusal lies as long back as the copy took.
      expect(npmCopies.confirmed).toHaveBeenCalledExactlyOnceWith(INSTALL, 700);
    } finally {
      clock.mockRestore();
    }
  });

  it("charges the refused start and the copy to the command's own time", async () => {
    let now = 0;
    const clock = vi.spyOn(globalThis.performance, "now").mockImplementation(() => now);
    try {
      const step = run([{ refusal: 8 }], {
        timeoutMs: 1_000,
        npmCopies: copies({
          copy: () => {
            now = 1_000;
            return Promise.resolve(COPY);
          },
        }),
      });
      await expect(step.result).rejects.toThrow("timed out");
      expect(step.children).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("changes nothing for a command that is not the install's npm", async () => {
    const npmCopies = copies({ required: () => true });
    const step = run([{ refusal: 8 }], { npmCopies, command: "pnpm" });
    await expect(step.result).rejects.toThrow(REFUSED_ACCESS);
    expect(npmCopies.copy).not.toHaveBeenCalled();
  });
});

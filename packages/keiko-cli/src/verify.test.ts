import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createActivityLogSink } from "@oscharko-dev/keiko-server";
import {
  expectActivityLogProof,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../tests/support/activity-log-proof.js";
import { runVerifyCli, type VerifyHost } from "./verify.js";
import type { CliIo } from "./runner.js";

interface Captured {
  readonly io: CliIo;
  readonly out: () => string;
  readonly err: () => string;
}

const VERIFY_CLI_SPAWN_TIMEOUT_MS = 45_000;

function makeIo(): Captured {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  return {
    io: {
      out: (t: string): void => void outChunks.push(t),
      err: (t: string): void => void errChunks.push(t),
    },
    out: (): string => outChunks.join(""),
    err: (): string => errChunks.join(""),
  };
}

let dir: string;

interface PackageOptions {
  readonly devDependencies?: Record<string, string> | undefined;
}

// The scripts use `node -e` through npm scripts so the CLI exercises the real #6 spawn path
// end-to-end without depending on an installed test runner.
function writePackage(scripts: Record<string, string>, options: PackageOptions = {}): void {
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: "verify-demo",
        version: "0.1.5",
        scripts,
        ...(options.devDependencies === undefined
          ? {}
          : { devDependencies: options.devDependencies }),
      },
      null,
      2,
    ),
    "utf8",
  );
}

function writeWorkspaceFile(relPath: string, content: string): void {
  const abs = join(dir, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "keiko-verify-cli-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("runVerifyCli — --help / -h (issue #640)", () => {
  it("exits 0 with usage on stdout for --help", async () => {
    const c = makeIo();
    const code = await runVerifyCli(["--help"], c.io);
    expect(code).toBe(0);
    expect(c.out()).toContain("Usage:");
    expect(c.err()).toBe("");
  });

  it("exits 0 with usage on stdout for -h", async () => {
    const c = makeIo();
    const code = await runVerifyCli(["-h"], c.io);
    expect(code).toBe(0);
    expect(c.out()).toContain("Usage:");
    expect(c.err()).toBe("");
  });
});

describe("runVerifyCli", () => {
  it(
    "exits 0 when every step passes and prints a human table",
    async () => {
      writePackage({ test: 'node -e "process.exit(0)"' });
      const c = makeIo();
      const code = await runVerifyCli(["--dir", dir, "--only", "test"], c.io);
      expect(code).toBe(0);
      expect(c.out()).toContain("Verification: passed");
      expect(c.out()).toContain("test\tpassed");
      expect(c.out()).toContain("\tCOMMAND\t");
      expect(c.out()).toContain("\tnpm test\t");
    },
    VERIFY_CLI_SPAWN_TIMEOUT_MS,
  );

  it(
    "exits 1 when a step fails",
    async () => {
      writePackage({ test: 'node -e "process.exit(1)"' });
      const c = makeIo();
      const code = await runVerifyCli(["--dir", dir, "--only", "test"], c.io);
      expect(code).toBe(1);
      expect(c.out()).toContain("Verification: failed");
    },
    VERIFY_CLI_SPAWN_TIMEOUT_MS,
  );

  it(
    "runs a non-literal test script selected by script detection",
    async () => {
      writePackage({ "test:unit": 'node -e "process.exit(0)"' });
      const c = makeIo();
      const code = await runVerifyCli(["--dir", dir, "--only", "test"], c.io);
      expect(code).toBe(0);
      expect(c.out()).toContain("test\tpassed");
      expect(c.out()).toContain("\tnpm run test:unit\t");
    },
    VERIFY_CLI_SPAWN_TIMEOUT_MS,
  );

  it(
    "emits a JSON summary with --json (exit 0 on pass)",
    async () => {
      writePackage({ test: 'node -e "process.exit(0)"' });
      const c = makeIo();
      const code = await runVerifyCli(["--dir", dir, "--only", "test", "--json"], c.io);
      expect(code).toBe(0);
      const parsed = JSON.parse(c.out()) as {
        overallStatus: string;
        results: { kind: string; status: string; appliedLimits: unknown[] }[];
      };
      expect(parsed.overallStatus).toBe("passed");
      expect(parsed.results[0]?.kind).toBe("test");
      expect(parsed.results[0]?.appliedLimits).toHaveLength(4);
    },
    VERIFY_CLI_SPAWN_TIMEOUT_MS,
  );

  it(
    "filters with --only and marks an unrequested kind absent from the report",
    async () => {
      writePackage({ test: 'node -e "process.exit(0)"', lint: 'node -e "process.exit(0)"' });
      const c = makeIo();
      const code = await runVerifyCli(["--dir", dir, "--only", "lint", "--json"], c.io);
      expect(code).toBe(0);
      const parsed = JSON.parse(c.out()) as { results: { kind: string }[] };
      expect(parsed.results.map((r) => r.kind)).toEqual(["lint"]);
    },
    VERIFY_CLI_SPAWN_TIMEOUT_MS,
  );

  it(
    "runs a real targeted Node test from --changed and reports command evidence",
    async () => {
      writePackage({ test: "node --test" });
      writeWorkspaceFile("src/add.js", "exports.add = (a, b) => a + b;\n");
      writeWorkspaceFile(
        "src/add.test.js",
        "const { test } = require('node:test');\n" +
          "const { strictEqual } = require('node:assert');\n" +
          "const { add } = require('./add.js');\n" +
          "test('add', () => strictEqual(add(1, 2), 3));\n",
      );
      const c = makeIo();
      const code = await runVerifyCli(
        ["--dir", dir, "--only", "targeted-test", "--changed", "src/add.js", "--json"],
        c.io,
      );
      expect(code).toBe(0);
      const parsed = JSON.parse(c.out()) as {
        results: { kind: string; status: string; command: string }[];
      };
      expect(parsed.results).toHaveLength(1);
      expect(parsed.results[0]).toMatchObject({
        kind: "targeted-test",
        status: "passed",
        command: "node --test src/add.test.js",
      });
    },
    VERIFY_CLI_SPAWN_TIMEOUT_MS,
  );

  it("fails instead of reporting a false pass when targeted verification has no changed files", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' }, { devDependencies: { vitest: "4.1.7" } });
    const c = makeIo();
    const code = await runVerifyCli(["--dir", dir, "--only", "targeted-test", "--json"], c.io);
    expect(code).toBe(1);
    expect(c.err()).toContain("VERIFICATION_PLAN_EMPTY");
    expect(c.out()).toBe("");
  });

  it("fails instead of reporting a false pass when --changed resolves no targeted test", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' }, { devDependencies: { vitest: "4.1.7" } });
    writeWorkspaceFile("src/orphan.ts", "export const orphan = 1;\n");
    const c = makeIo();
    const code = await runVerifyCli(
      ["--dir", dir, "--only", "targeted-test", "--changed", "src/orphan.ts", "--json"],
      c.io,
    );
    expect(code).toBe(1);
    expect(c.err()).toContain("VERIFICATION_PLAN_EMPTY");
    expect(c.out()).toBe("");
  });

  it("reports a missing requested kind as skipped (exit 0), no process run", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const c = makeIo();
    const code = await runVerifyCli(["--dir", dir, "--only", "build", "--json"], c.io);
    expect(code).toBe(0);
    const parsed = JSON.parse(c.out()) as { results: { kind: string; status: string }[] };
    expect(parsed.results[0]).toMatchObject({ kind: "build", status: "skipped" });
  });

  it("never prints passed when one of the planned steps did not run", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const c = makeIo();
    const code = await runVerifyCli(["--dir", dir, "--only", "test,build"], c.io);
    expect(code).toBe(0);
    expect(c.out()).toContain("not fully checked");
    expect(c.out()).not.toMatch(/Verification: passed/u);
  });

  it("returns 2 on an invalid --only kind (usage error)", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const c = makeIo();
    const code = await runVerifyCli(["--dir", dir, "--only", "bogus"], c.io);
    expect(code).toBe(2);
    expect(c.err()).toContain("Usage");
  });

  it("returns 2 when --dir is supplied without a value", async () => {
    const c = makeIo();
    expect(await runVerifyCli(["--dir"], c.io)).toBe(2);
    expect(c.err()).toContain("Usage");
  });

  // Regression pin (KEIKO-0492): parseArgs used args.indexOf on a fixed set of names and never
  // iterated argv, so any unknown token was ignored and a mistyped `--onlyy` silently escalated a
  // targeted run into the full typecheck/lint/test/build matrix. The same reason `--dir ""` and
  // `--changed ""` were accepted — flagValue only rejected `undefined` or `--` prefixes.
  it("rejects unknown flags with a usage error and never runs the plan", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const c = makeIo();
    const code = await runVerifyCli(["--dir", dir, "--onlyy", "typecheck"], c.io);
    expect(code).toBe(2);
    expect(c.err()).toContain("Usage");
    expect(c.out()).toBe("");
  });

  it("rejects --dir with an empty-string value", async () => {
    const c = makeIo();
    expect(await runVerifyCli(["--dir", ""], c.io)).toBe(2);
    expect(c.err()).toContain("Usage");
  });

  it("rejects --changed with an empty-string value", async () => {
    const c = makeIo();
    expect(await runVerifyCli(["--changed", ""], c.io)).toBe(2);
    expect(c.err()).toContain("Usage");
  });

  it(
    "still accepts --only typecheck alongside --json",
    async () => {
      writePackage({ typecheck: 'node -e "process.exit(0)"' });
      const c = makeIo();
      const code = await runVerifyCli(["--dir", dir, "--only", "typecheck", "--json"], c.io);
      expect(code).toBe(0);
      const parsed = JSON.parse(c.out()) as { results: { kind: string }[] };
      expect(parsed.results[0]?.kind).toBe("typecheck");
    },
    VERIFY_CLI_SPAWN_TIMEOUT_MS,
  );

  it(
    "redacts a secret printed by a verification command",
    async () => {
      const secret = "ghp_" + "0123456789abcdefABCDEFghijklmnopqrst";
      writePackage({ test: `node -e "console.log('${secret}'); process.exit(1)"` });
      const c = makeIo();
      const code = await runVerifyCli(["--dir", dir, "--only", "test", "--json"], c.io);
      expect(code).toBe(1);
      expect(c.out()).not.toContain(secret);
    },
    VERIFY_CLI_SPAWN_TIMEOUT_MS,
  );

  it("returns 1 and writes to err on a WorkspaceError (non-existent --dir)", async () => {
    // Exercises the WorkspaceError catch branch in runVerifyCli.
    // A directory with no package.json and no .git ancestor triggers WorkspaceNotFoundError.
    const orphan = mkdtempSync(join(tmpdir(), "keiko-verify-noroot-"));
    try {
      const c = makeIo();
      const code = await runVerifyCli(["--dir", orphan], c.io);
      // Detection may still succeed if orphan sits under a git repo; only assert the error
      // contract when it fails, otherwise it must be a clean success.
      if (code === 1) {
        expect(c.err()).toContain("WORKSPACE_");
      } else {
        expect(code).toBe(0);
      }
    } finally {
      rmSync(orphan, { recursive: true, force: true });
    }
  }, 15_000);
});

// FU-1218-04.4: on Windows without a container runtime `keiko verify` never got the step scope every
// other governed check has, so it refused each step even where the helper is allowed.
describe("runVerifyCli — Windows step scope (#4842)", () => {
  const NO_BACKEND = {
    bubblewrap: false,
    unshare: false,
    seatbelt: false,
    docker: false,
    podman: false,
    windowsAppContainer: false,
  };

  function windowsHost(entered: string[]): VerifyHost {
    return {
      platform: "win32",
      activityLog: () => Promise.resolve(createActivityLogSink(join(dir, "control"))),
      releaseStartChecks: () => Promise.resolve(),
      stepScope: (correlationId) =>
        Promise.resolve(async (workspace, run) => {
          entered.push(`${correlationId.length > 0 ? "correlated" : "bare"}:${workspace.root}`);
          return run({
            onDescendantsSwept: vi.fn(),
            sandboxAvailability: NO_BACKEND,
            enforcedNetworkAvailable: false,
          });
        }),
    };
  }

  it("runs the plan inside the shared step scope", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const entered: string[] = [];
    await runVerifyCli(["--dir", dir], makeIo().io, windowsHost(entered));
    expect(entered).toHaveLength(1);
    expect(entered[0]).toMatch(/^correlated:/u);
  });

  it.each([
    ["ran", undefined],
    ["could not be set up", new Error("no scope")],
  ])("releases a waiting start check after a step scope that %s", async (_case, failure) => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const order: string[] = [];
    const releaseStartChecks = vi.fn(() => {
      order.push("released");
      return Promise.resolve();
    });
    const host = windowsHost([]);
    await runVerifyCli(["--dir", dir], makeIo().io, {
      ...host,
      releaseStartChecks,
      stepScope: async (correlationId, signal) => {
        const scope = await host.stepScope(correlationId, signal);
        const ordered: Awaited<ReturnType<VerifyHost["stepScope"]>> = async (workspace, run) => {
          try {
            return await (failure === undefined ? scope(workspace, run) : Promise.reject(failure));
          } finally {
            order.push("scope ended");
          }
        };
        return ordered;
      },
    });
    expect(order).toEqual(["scope ended", "released"]);
  });

  it("releases nothing when no step scope could be set up", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const c = makeIo();
    const releaseStartChecks = vi.fn(() => Promise.resolve());
    const code = await runVerifyCli(["--dir", dir], c.io, {
      ...windowsHost([]),
      stepScope: () => Promise.reject(new Error("no step scope")),
      releaseStartChecks,
    });
    expect(code).toBe(3);
    expect(c.err()).toContain("Not checked: no step scope");
    expect(releaseStartChecks).not.toHaveBeenCalled();
  });

  it("reads as not checked, with its own exit code and the ways that work", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const c = makeIo();
    const code = await runVerifyCli(["--dir", dir], c.io, windowsHost([]));
    expect(code).toBe(3);
    expect(c.out()).toContain("Verification: not verified (denied)");
    expect(c.err()).toContain("keiko-runtime-supervisor.exe");
    expect(c.err()).toContain("Coding Workbench");
  });

  it("logs one body-free line for a refused run through the real sink", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const stateDir = join(dir, "control");
    const sink = createActivityLogSink(stateDir);
    const host = windowsHost([]);
    const stepScope = vi.fn(host.stepScope);
    await runVerifyCli(["--dir", dir], makeIo().io, {
      ...host,
      stepScope,
      activityLog: () => Promise.resolve(sink),
    });
    const raw = readPersistedActivityLog(stateDir);
    expect(raw).not.toContain(dir);
    const [line] = persistedActivityLogLines(raw, "cli.verify.not-verified");
    expect(
      expectActivityLogProof("cli.verify.not-verified.emitted-line", line ?? ""),
    ).toMatchObject({
      errorKind: "unavailable",
      notVerifiedStage: "step-refused",
      deniedCount: 1,
      correlationId: stepScope.mock.calls[0]?.[0],
    });
  });

  it("reads a step scope that cannot be set up as not checked", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const c = makeIo();
    const code = await runVerifyCli(["--dir", dir], c.io, {
      ...windowsHost([]),
      stepScope: () =>
        Promise.resolve(() => Promise.reject(new Error("the step Node.js did not start"))),
    });
    expect(code).toBe(3);
    expect(c.err()).toContain("Not checked: the step Node.js did not start");
  });

  it("says that an installed container engine does not answer", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const c = makeIo();
    await runVerifyCli(["--dir", dir], c.io, {
      ...windowsHost([]),
      stepScope: () =>
        Promise.resolve(async (_workspace, run) =>
          run({
            onDescendantsSwept: vi.fn(),
            enforcedNetworkAvailable: false,
            sandboxAvailability: NO_BACKEND,
            containerEngineStopped: true,
          }),
        ),
    });
    expect(c.err()).toContain("does not answer on this computer");
  });

  it("keeps the exit code of the refusal for --json", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const c = makeIo();
    const code = await runVerifyCli(["--dir", dir, "--json"], c.io, windowsHost([]));
    expect(code).toBe(3);
    expect(JSON.parse(c.out())).toMatchObject({ overallStatus: "denied" });
    expect(c.err()).toContain("Coding Workbench");
  });

  function scopeThat(scope: Awaited<ReturnType<VerifyHost["stepScope"]>>): VerifyHost {
    return { ...windowsHost([]), stepScope: () => Promise.resolve(scope) };
  }

  it("advises neither the helper nor the Workbench for another refusal", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const c = makeIo();
    const code = await runVerifyCli(
      ["--dir", dir],
      c.io,
      scopeThat(
        (_workspace, run) =>
          run({
            onDescendantsSwept: vi.fn(),
            enforcedNetworkAvailable: true,
            sandboxAvailability: NO_BACKEND,
            containerEngineStopped: true,
          }).then((report) => ({
            ...(report as object),
            results: [
              {
                status: "denied",
                detail: "command is not allowed",
                command: "npm",
                args: [],
                outputSummary: "",
              },
            ],
          })) as never,
      ),
    );
    expect(code).toBe(3);
    expect(c.err()).toContain("the check's detail says why");
    expect(c.err()).not.toContain("keiko-runtime-supervisor.exe");
  });

  async function reportOf(status: string, detail?: string): Promise<void> {
    const verification = await import("@oscharko-dev/keiko-verification");
    const result = { kind: "test", status, detail, command: "npm", args: [], outputSummary: "" };
    const report = {
      overallStatus: status,
      results: [{ ...result, exitCode: 1, durationMs: 1 }],
      counts: { passed: status === "passed" ? 1 : 0, denied: status === "denied" ? 1 : 0 },
      startedAtMs: 0,
      finishedAtMs: 1,
    };
    vi.spyOn(verification, "runVerification").mockResolvedValue(report as never);
  }

  it.each([
    ["failed", true],
    ["passed", true],
    ["denied", false],
    ["skipped", false],
    ["cancelled", false],
  ])("names the private copy when a check in it is %s: %s", async (status, named) => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    await reportOf(status);
    const c = makeIo();
    const scope = scopeThat((workspace, run) =>
      run({ onDescendantsSwept: vi.fn(), stepWorkspace: () => workspace }),
    );
    await runVerifyCli(["--dir", dir], c.io, scope);
    expect(c.err().includes("private copy")).toBe(named);
  });

  it("names no private copy where the steps ran without one", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    await reportOf("passed");
    const c = makeIo();
    await runVerifyCli(
      ["--dir", dir],
      c.io,
      scopeThat((_workspace, run) => run({ onDescendantsSwept: vi.fn() })),
    );
    expect(c.err()).toBe("");
  });

  // The words of the producers, never restated here.
  it.each([
    "missing",
    "policy-refused",
    "spawn-refused",
    "probe-waiting",
    "probe-mismatch",
    "probe-silent-exit",
  ] as const)(
    "names the helper and the Workbench when the step supervisor is unusable: %s",
    async (reason) => {
      writePackage({ test: 'node -e "process.exit(0)"' });
      const { WindowsStepUnavailableError } =
        await import("@oscharko-dev/keiko-tools/internal/exec");
      await reportOf("denied", new WindowsStepUnavailableError("npm", reason).message);
      const c = makeIo();
      await runVerifyCli(["--dir", dir], c.io, windowsHost([]));
      expect(c.err()).toContain("keiko-runtime-supervisor.exe");
    },
  );

  it.each(["enforce-or-degrade", "enforce-or-fail-closed"] as const)(
    "names the helper and the Workbench when the planner finds no backend: %s",
    async (networkEnforcement) => {
      writePackage({ test: 'node -e "process.exit(0)"' });
      const verification = await import("@oscharko-dev/keiko-verification");
      const run = verification.runVerification;
      vi.spyOn(verification, "runVerification").mockImplementation((plan, deps) =>
        run(plan, { ...deps, networkEnforcement }),
      );
      const c = makeIo();
      await runVerifyCli(["--dir", dir], c.io, windowsHost([]));
      expect(c.err()).toContain("keiko-runtime-supervisor.exe");
    },
  );

  it("enters no step scope and gives no Windows advice on another system", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    await reportOf("denied", "no compatible sandbox backend");
    const c = makeIo();
    const entered: string[] = [];
    const host = { ...windowsHost(entered), platform: "linux" as const };
    const code = await runVerifyCli(["--dir", dir], c.io, host);
    expect(code).toBe(3);
    expect(entered).toEqual([]);
    expect(c.err()).toBe("");
    expect(
      persistedActivityLogLines(
        readPersistedActivityLog(join(dir, "control")),
        "cli.verify.not-verified",
      ),
    ).toHaveLength(1);
  });

  it("logs where a step scope failed, without its message", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const stateDir = join(dir, "control");
    const sink = createActivityLogSink(stateDir);
    await runVerifyCli(["--dir", dir], makeIo().io, {
      ...scopeThat(() => Promise.reject(new RangeError("secret folder name"))),
      activityLog: () => Promise.resolve(sink),
    });
    const raw = readPersistedActivityLog(stateDir);
    expect(raw).not.toContain("secret folder name");
    const [line] = persistedActivityLogLines(raw, "cli.verify.not-verified");
    const logged = JSON.parse(line ?? "{}") as { frames?: unknown; causeChain?: unknown };
    expect(logged).toMatchObject({
      notVerifiedStage: "scope-failed",
      errorKind: "unavailable",
      causeChain: ["RangeError"],
    });
    expect(logged.frames).toEqual(expect.arrayContaining([expect.stringContaining("verify")]));
  });

  it.each([TypeError, ReferenceError])("leaves a programming error as it is: %o", async (Kind) => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const broken = scopeThat(() => Promise.reject(new Kind("broken")));
    await expect(runVerifyCli(["--dir", dir], makeIo().io, broken)).rejects.toThrow("broken");
  });

  it.each(["WORKSPACE_", "VERIFICATION_"])(
    "reports a typed %s error from the step scope as that error",
    async (code) => {
      writePackage({ test: 'node -e "process.exit(0)"' });
      const { WorkspaceNotFoundError } = await import("@oscharko-dev/keiko-workspace");
      const { EmptyPlanError } = await import("@oscharko-dev/keiko-verification");
      const error =
        code === "WORKSPACE_"
          ? new WorkspaceNotFoundError("gone", dir)
          : new EmptyPlanError("gone");
      const c = makeIo();
      const exit = await runVerifyCli(
        ["--dir", dir],
        c.io,
        scopeThat(() => Promise.reject(error)),
      );
      expect(exit).toBe(1);
      expect(c.err()).toContain(`Error [${code}`);
    },
  );

  it("removes its Ctrl+C handler when the run ends", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const before = process.listenerCount("SIGINT");
    await runVerifyCli(["--dir", dir], makeIo().io, windowsHost([]));
    expect(process.listenerCount("SIGINT")).toBe(before);
  });

  it.each([
    ["while another engine serves", {}],
    ["while nothing serves", { containerEngineStopped: true as const }],
  ])("names the engine that does not answer %s", async (_, stopped) => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const c = makeIo();
    await runVerifyCli(
      ["--dir", dir],
      c.io,
      scopeThat((_workspace, run) =>
        run({
          onDescendantsSwept: vi.fn(),
          ...stopped,
          passedOverEngines: ["docker"],
          enforcedNetworkAvailable: false,
          sandboxAvailability: NO_BACKEND,
        }),
      ),
    );
    expect(c.err()).toContain("Docker is installed but does not answer");
    expect(c.err()).not.toContain("a container engine");
  });

  it("records Ctrl+C during the wait as an interrupt, not as a failed scope", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const c = makeIo();
    const sink = createActivityLogSink(join(dir, "control"));
    const code = await runVerifyCli(["--dir", dir], c.io, {
      ...scopeThat(() => {
        process.emit("SIGINT");
        return Promise.reject(new Error("This operation was aborted"));
      }),
      activityLog: () => Promise.resolve(sink),
    });
    expect(code).toBe(3);
    expect(c.err()).toContain("Not checked: interrupted.");
    const [line] = persistedActivityLogLines(
      readPersistedActivityLog(join(dir, "control")),
      "cli.verify.not-verified",
    );
    expect(JSON.parse(line ?? "{}")).toMatchObject({
      notVerifiedStage: "interrupted",
      errorKind: "cancelled",
    });
  });

  it("releases a waiting start check when Ctrl+C stops the wait", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const c = makeIo();
    const releaseStartChecks = vi.fn(() => Promise.resolve());
    const before = process.listenerCount("SIGINT");
    const code = await runVerifyCli(["--dir", dir], c.io, {
      ...windowsHost([]),
      releaseStartChecks,
      // A scope that waits for a silent program until the person stops the command.
      stepScope: (_correlationId, signal) =>
        Promise.resolve(
          () =>
            new Promise<never>((_resolve, reject) => {
              signal.addEventListener(
                "abort",
                () => {
                  reject(new Error("aborted"));
                },
                { once: true },
              );
              process.emit("SIGINT");
            }),
        ),
    });
    expect(code).toBe(3);
    expect(c.err()).toContain("Not checked: interrupted.");
    expect(releaseStartChecks).toHaveBeenCalledOnce();
    expect(process.listenerCount("SIGINT")).toBe(before);
  });

  it("keeps a programming error that follows Ctrl+C", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const broken = scopeThat(() => {
      process.emit("SIGINT");
      return Promise.reject(new TypeError("broken"));
    });
    await expect(runVerifyCli(["--dir", dir], makeIo().io, broken)).rejects.toThrow("broken");
  });

  it("reads an interrupted run as not checked", async () => {
    writePackage({ test: 'node -e "process.exit(0)"' });
    const c = makeIo();
    const code = await runVerifyCli(
      ["--dir", dir],
      c.io,
      scopeThat((_workspace, run) => {
        process.emit("SIGINT");
        return run({
          onDescendantsSwept: vi.fn(),
          enforcedNetworkAvailable: false,
          sandboxAvailability: NO_BACKEND,
        });
      }),
    );
    expect(code).toBe(3);
    expect(c.out()).toContain("cancelled");
    const lines = persistedActivityLogLines(
      readPersistedActivityLog(join(dir, "control")),
      "cli.verify.not-verified",
    );
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ notVerifiedStage: "interrupted" });
  });
});

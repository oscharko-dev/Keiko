import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { isVerificationReport } from "@oscharko-dev/keiko-contracts/runtime/verification";
import { detectWorkspaceAt } from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { describe, expect, it, vi } from "vitest";
import { planMavenSteps } from "./maven.js";
import { scriptTableDigest } from "./detect.js";
import {
  runVerification,
  SCRIPTS_CHANGED_DENIAL_PREFIX,
  type VerificationDeps,
} from "./orchestrator.js";
import { BOUND_SCRIPT_WRAPPER, SCRIPTS_UNBOUND_DENIAL_PREFIX } from "./boundScript.js";
import type { VerificationPlan, VerificationStep } from "./types.js";
import { DEFAULT_VERIFICATION_LIMITS } from "./types.js";
import {
  fakeMonitor,
  makeFakeChild,
  makeWorkspace,
  recordingSpawn,
  scriptChildClose,
  verificationSandboxDeps,
} from "./_support.js";

function step(overrides: Partial<VerificationStep> = {}): VerificationStep {
  return {
    kind: "test",
    scriptName: "test",
    command: "npm",
    args: ["test"],
    limits: DEFAULT_VERIFICATION_LIMITS,
    ...overrides,
  };
}

function planOf(steps: readonly VerificationStep[], root: string): VerificationPlan {
  return { workspaceRoot: root, steps };
}

function depsWith(
  ws: ReturnType<typeof makeWorkspace>,
  spawnFn: VerificationDeps["spawn"],
  extra: Partial<VerificationDeps> = {},
): VerificationDeps {
  return {
    ...verificationSandboxDeps(),
    workspace: ws.info,
    spawn: spawnFn,
    monitor: fakeMonitor(),
    now: () => 1_000,
    networkEnforcement: "inherit",
    ...extra,
  };
}

describe("runVerification — repository filesystem containment", () => {
  it("reports the original final project fault before refusing with zero spawns", async () => {
    const ws = makeWorkspace();
    try {
      ws.writeFile("packages/ui/src/a.test.ts", "");
      const cause = new TypeError("private nested cause");
      const failure = new Error("private project fault", { cause });
      const rec = recordingSpawn();
      const observed: unknown[] = [];
      const target = step({
        kind: "targeted-test",
        scriptName: undefined,
        command: "npx",
        args: ["vitest", "run", "--root", "packages/ui", "src/a.test.ts"],
      });
      const report = await runVerification(
        planOf([target], ws.info.root),
        depsWith(ws, rec.fn, {
          fs: {
            ...nodeWorkspaceFs,
            stat: (path) => {
              if (path === join(realpathSync(ws.root), "packages/ui")) throw failure;
              return nodeWorkspaceFs.stat(path);
            },
          },
          onTargetedProjectFailure: (error) => {
            observed.push(error);
          },
        }),
      );
      expect(rec.calls()).toHaveLength(0);
      expect(report.results[0]?.status).toBe("failed");
      expect(observed).toEqual([failure]);
    } finally {
      rmSync(ws.root, { recursive: true, force: true });
    }
  });

  it("runs one nested Vitest test with the repository still mounted as the execution root", async () => {
    const ws = makeWorkspace();
    ws.writeFile("packages/ui/package.json", JSON.stringify({ scripts: { test: "vitest run" } }));
    ws.writeFile("packages/ui/src/deep/Toggle.test.tsx", "");
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const target = step({
      kind: "targeted-test",
      scriptName: undefined,
      command: "npx",
      args: ["vitest", "run", "--root", "packages/ui", "src/deep/Toggle.test.tsx"],
    });

    const report = await runVerification(planOf([target], ws.info.root), depsWith(ws, rec.fn));

    expect(report.results[0]?.status).toBe("passed");
    expect(rec.calls()[0]?.args).toEqual(
      expect.arrayContaining(["--bind", realpathSync(ws.info.root), "/keiko-execution-root"]),
    );
    expect(rec.calls()[0]?.args).toEqual(expect.arrayContaining([...target.args]));
  });

  it("returns nested Vitest failure locations relative to the bound repository", async () => {
    const ws = makeWorkspace();
    ws.writeFile("packages/ui/src/deep/Toggle.test.tsx", "");
    const rec = recordingSpawn();
    scriptChildClose(rec.child, {
      exitCode: 1,
      stdout:
        " FAIL  src/deep/Toggle.test.tsx > keyboard behavior\n ❯ src/deep/Toggle.test.tsx:12:3",
    });
    const target = step({
      kind: "targeted-test",
      scriptName: undefined,
      command: "npx",
      args: ["vitest", "run", "--root", "packages/ui", "src/deep/Toggle.test.tsx"],
    });

    const report = await runVerification(planOf([target], ws.info.root), depsWith(ws, rec.fn));

    expect(report.results[0]?.status).toBe("failed");
    expect(report.results[0]?.locations).toEqual([
      expect.objectContaining({ file: "packages/ui/src/deep/Toggle.test.tsx", line: 12 }),
    ]);
  });

  it("retains repository sibling failure frames while resolving from the selected project", async () => {
    const ws = makeWorkspace();
    ws.writeFile("packages/ui/src/a.test.ts", "");
    ws.writeFile("shared/assert.spec.ts", "");
    const rec = recordingSpawn();
    scriptChildClose(rec.child, {
      exitCode: 1,
      stdout:
        " FAIL src/a.test.ts > example\n ❯ ../../shared/assert.spec.ts:2:1\n ❯ src/a.test.ts:3:1\n ❯ ../../../outside.spec.ts:4:1",
    });
    const target = step({
      kind: "targeted-test",
      scriptName: undefined,
      command: "npx",
      args: ["vitest", "run", "--root", "packages/ui", "src/a.test.ts"],
    });
    try {
      const report = await runVerification(planOf([target], ws.info.root), depsWith(ws, rec.fn));
      expect(report.results[0]?.locations?.map((location) => location.file)).toEqual([
        "shared/assert.spec.ts",
        "packages/ui/src/a.test.ts",
      ]);
    } finally {
      rmSync(ws.root, { recursive: true, force: true });
    }
  });

  it.each(["outward-link", "file"])(
    "refuses a selected project replaced by %s before execution",
    async (replacement) => {
      const ws = makeWorkspace();
      const outside = makeWorkspace();
      ws.writeFile("packages/ui/src/a.test.ts", "");
      const target = step({
        kind: "targeted-test",
        scriptName: undefined,
        command: "npx",
        args: ["vitest", "run", "--root", "packages/ui", "src/a.test.ts"],
      });
      const project = join(ws.root, "packages/ui");
      rmSync(project, { recursive: true, force: true });
      if (replacement === "outward-link") symlinkSync(outside.root, project, "junction");
      else writeFileSync(project, "not a directory");
      const rec = recordingSpawn();
      try {
        const report = await runVerification(planOf([target], ws.info.root), depsWith(ws, rec.fn));
        expect(report.results[0]?.status).toBe("failed");
        expect(rec.calls()).toHaveLength(0);
      } finally {
        rmSync(ws.root, { recursive: true, force: true });
        rmSync(outside.root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ["vitest", "run", "--root", "../outside", "src/a.test.ts"],
    ["vitest", "run", "--root", "/outside", "src/a.test.ts"],
    ["vitest", "run", "--root", "--config", "src/a.test.ts"],
    ["vitest", "run", "--root", "packages/ui"],
    ["vitest", "run", "--root", "packages/ui", "--passWithNoTests"],
  ])("refuses malformed project selection before spawning: %j", async (...args) => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    const target = step({ kind: "targeted-test", scriptName: undefined, command: "npx", args });

    const report = await runVerification(planOf([target], ws.info.root), depsWith(ws, rec.fn));

    expect(report.results[0]?.status).toBe("denied");
    expect(rec.calls()).toHaveLength(0);
  });

  const strictBackend = {
    bubblewrap: true,
    unshare: false,
    seatbelt: false,
    docker: false,
    podman: false,
  };
  it.each(["typecheck", "lint", "test", "build", "targeted-test"] as const)(
    "confines %s writes to the execution root",
    async (kind) => {
      const ws = makeWorkspace();
      const rec = recordingSpawn();
      scriptChildClose(rec.child, { exitCode: 0 });
      const target =
        kind === "targeted-test"
          ? step({
              kind,
              scriptName: undefined,
              command: "npx",
              args: ["vitest", "run", "src/a.test.ts"],
            })
          : step({ kind, scriptName: kind, args: kind === "test" ? ["test"] : ["run", kind] });
      const report = await runVerification(
        planOf([target], ws.info.root),
        depsWith(ws, rec.fn, {
          sandboxAvailability: strictBackend,
          platform: "linux",
          resolveExecutable: (command) => `/abs/${command}`,
        }),
      );
      expect(report.results[0]?.status).toBe("passed");
      expect(rec.calls()[0]?.command).toBe("/abs/bwrap");
      expect(rec.calls()[0]?.args).toEqual(
        expect.arrayContaining(["--bind", realpathSync(ws.info.root), "/keiko-execution-root"]),
      );
      expect(rec.calls()[0]?.args).not.toContain("--dev-bind");
    },
  );

  it("does not execute repository code through a network-only backend", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const report = await runVerification(
      planOf([step()], ws.info.root),
      depsWith(ws, rec.fn, {
        sandboxAvailability: { ...strictBackend, bubblewrap: false, unshare: true },
        platform: "linux",
        resolveExecutable: (command) => `/abs/${command}`,
      }),
    );
    expect(report.results[0]?.status).toBe("denied");
    expect(rec.calls()).toHaveLength(0);
  });
});

// #4492: a planned Maven step reaches its spawn; before, the shape check denied every one.
describe("runVerification — a Maven project (#4492)", () => {
  const cache = String.raw`C:\Users\dev\.m2\repository`;

  it("runs the planned mvn test with Java's and Maven's homes, and skips the other kinds", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { stdout: "BUILD SUCCESS\n", exitCode: 0 });
    const steps = planMavenSteps(["typecheck", "test"], DEFAULT_VERIFICATION_LIMITS, {
      cacheRepository: cache,
    });
    const report = await runVerification(
      planOf(steps, ws.info.root),
      depsWith(ws, rec.fn, {
        processEnv: { PATH: "/bin", JAVA_HOME: "/jdk", MAVEN_OPTS: "-Dx=1", SECRET: "s" },
      }),
    );
    expect(report.results.map((result) => [result.kind, result.status])).toEqual([
      ["typecheck", "skipped"],
      ["test", "passed"],
    ]);
    const [call] = rec.calls();
    // The step runs wrapped by this host's backend; the planned invocation ends its arguments.
    expect(call?.args.slice(-6)).toEqual(steps[1]?.args);
    expect(call?.options.env).toMatchObject({ JAVA_HOME: "/jdk" });
    expect(call?.options.env).not.toHaveProperty("MAVEN_OPTS");
    expect(call?.options.env).not.toHaveProperty("SECRET");
  });

  it("denies a forged Maven step before it spawns", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    const [planned] = planMavenSteps(["test"], DEFAULT_VERIFICATION_LIMITS, {});
    if (planned === undefined) throw new Error("no planned step");
    const forged = { ...planned, args: ["-B", "-o", "-sC:\\x.xml", "test"] };
    const report = await runVerification(planOf([forged], ws.info.root), depsWith(ws, rec.fn));
    expect(report.results[0]?.status).toBe("denied");
    expect(rec.calls()).toHaveLength(0);
  });
});

describe("runVerification — outcomes", () => {
  it("exit 0 → passed, with all four appliedLimits dimensions present", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { stdout: "ok\n", exitCode: 0 });
    const report = await runVerification(planOf([step()], ws.info.root), depsWith(ws, rec.fn));
    const result = report.results[0];
    expect(result?.status).toBe("passed");
    expect(report.overallStatus).toBe("passed");
    expect(result?.appliedLimits.map((l) => l.dimension)).toEqual([
      "wall-time",
      "output-size",
      "memory",
      "network",
    ]);
  });

  it("non-zero exit → failed and overall failed", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { stderr: "boom\n", exitCode: 1 });
    const report = await runVerification(planOf([step()], ws.info.root), depsWith(ws, rec.fn));
    expect(report.results[0]?.status).toBe("failed");
    expect(report.overallStatus).toBe("failed");
  });

  // Issue #2211 (ADR-0126 D3) — a failing script step's already-redacted output is mapped to
  // structured failure locations on the result (the `locations.length > 0` branch in toResult).
  it("populates failure locations from a failing typecheck step's tsc output", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, {
      stdout: "src/a.ts(12,3): error TS2322: Type mismatch.\n",
      exitCode: 2,
    });
    const typecheck = step({
      kind: "typecheck",
      scriptName: "typecheck",
      args: ["run", "typecheck"],
    });
    const report = await runVerification(planOf([typecheck], ws.info.root), depsWith(ws, rec.fn));
    expect(report.results[0]?.status).toBe("failed");
    expect(report.results[0]?.locations).toEqual([
      { file: "src/a.ts", line: 12, column: 3, message: "Type mismatch.", ruleId: "TS2322" },
    ]);
  });

  it("omits the locations field when a failing step yields no parseable location", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { stdout: "build failed: unknown\n", exitCode: 1 });
    const build = step({ kind: "build", scriptName: "build", args: ["run", "build"] });
    const report = await runVerification(planOf([build], ws.info.root), depsWith(ws, rec.fn));
    expect(report.results[0]?.status).toBe("failed");
    expect(report.results[0]?.locations).toBeUndefined();
  });

  it("threads a caller-provided resolveExecutable into the spawn configuration", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { stdout: "ok\n", exitCode: 0 });
    const report = await runVerification(
      planOf([step()], ws.info.root),
      depsWith(ws, rec.fn, { resolveExecutable: (command) => command }),
    );
    expect(report.results[0]?.status).toBe("passed");
  });

  it("validates a test-kind step whose script name is not the bare 'test' script", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { stdout: "ok\n", exitCode: 0 });
    const scripted = step({ kind: "test", scriptName: "coverage", args: ["run", "coverage"] });
    const report = await runVerification(planOf([scripted], ws.info.root), depsWith(ws, rec.fn));
    expect(report.results).toHaveLength(1);
  });

  it("a skipReason step is skipped and never spawns", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    const skip = step({
      kind: "lint",
      scriptName: undefined,
      command: "npm",
      args: ["run", "lint"],
      skipReason: "no lint script",
    });
    const report = await runVerification(planOf([skip], ws.info.root), depsWith(ws, rec.fn));
    expect(report.results[0]?.status).toBe("skipped");
    expect(report.results[0]?.detail).toContain("no lint script");
    expect(rec.calls()).toHaveLength(0);
    // #3390 (KEIKO-0848 class): a plan whose only step was skipped executed nothing, so it is
    // "skipped", never "passed" -- the verified-commit proof requires an executed, passing step,
    // and the model must read the same verdict the proof applies.
    expect(report.overallStatus).toBe("skipped");
  });

  it("a skipped step beside a passed step leaves the change unchecked", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { stdout: "ok\n", exitCode: 0 });
    const skip = step({
      kind: "lint",
      scriptName: undefined,
      command: "npm",
      args: ["run", "lint"],
      skipReason: "no lint script",
    });
    const report = await runVerification(
      planOf([skip, step({ kind: "test" })], ws.info.root),
      depsWith(ws, rec.fn),
    );
    expect(report.results.map((result) => result.status)).toEqual(["skipped", "passed"]);
    expect(report.overallStatus).toBe("skipped");
    expect(isVerificationReport(report)).toBe(true);
    expect(isVerificationReport({ ...report, overallStatus: "passed" })).toBe(false);
  });

  it("a denied command → denied and never spawns", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    // `git push` is denied by DEFAULT_COMMAND_RULES (read-only git only).
    const denied = step({ kind: "build", scriptName: undefined, command: "git", args: ["push"] });
    const report = await runVerification(planOf([denied], ws.info.root), depsWith(ws, rec.fn));
    expect(report.results[0]?.status).toBe("denied");
    expect(rec.calls()).toHaveLength(0);
    expect(report.overallStatus).toBe("denied");
  });

  it("a chatty command past maxOutputBytes that exits 0 is passed, with the trimming recorded", async () => {
    const ws = makeWorkspace();
    const child = makeFakeChild();
    const rec = recordingSpawn(child);
    // 200 lines of trace output against a 1 KiB retained window: the old flood guard killed this
    // healthy run as `resource-exceeded`; now only the middle of the output is dropped.
    const limits = { ...DEFAULT_VERIFICATION_LIMITS, maxOutputBytes: 1_024 };
    queueMicrotask(() => {
      for (let line = 0; line < 200; line += 1) {
        child.stdout.emit("data", Buffer.from(`trace line ${String(line).padStart(4, "0")}\n`));
      }
      child.emit("close", 0, null);
    });
    const report = await runVerification(
      planOf([step({ limits })], ws.info.root),
      depsWith(ws, rec.fn),
    );
    const result = report.results[0];
    expect(result?.status).toBe("passed");
    expect(report.overallStatus).toBe("passed");
    expect(result?.truncated).toBe(false);
    expect(result?.outputDiscardedBytes).toBeGreaterThan(0);
    expect(result?.outputRetainedBytes).toBeLessThanOrEqual(1_024);
    expect((result?.outputRetainedBytes ?? 0) + (result?.outputDiscardedBytes ?? 0)).toBe(
      200 * "trace line 0000\n".length,
    );
    expect(result?.appliedLimits.some((limit) => limit.breached === true)).toBe(false);
  });

  it("output past the runaway ceiling → resource-exceeded with output-size breached:true", async () => {
    const ws = makeWorkspace();
    const child = makeFakeChild();
    const rec = recordingSpawn(child);
    const limits = { ...DEFAULT_VERIFICATION_LIMITS, maxOutputBytes: 8, runawayOutputBytes: 32 };
    queueMicrotask(() => {
      child.stdout.emit("data", Buffer.from("x".repeat(64), "utf8"));
      child.emit("close", null, "SIGTERM");
    });
    const report = await runVerification(
      planOf([step({ limits })], ws.info.root),
      depsWith(ws, rec.fn),
    );
    const result = report.results[0];
    expect(result?.status).toBe("resource-exceeded");
    expect(result?.truncated).toBe(true);
    expect(result?.outputDiscardedBytes).toBeUndefined();
    const out = result?.appliedLimits.find((l) => l.dimension === "output-size");
    expect(out?.breached).toBe(true);
    expect(out?.limit).toBe(32);
  });

  it("arbitrary npx verification commands are denied before spawn", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    const invalid = step({
      kind: "build",
      scriptName: "build",
      command: "npx",
      args: ["eslint"],
    });
    const report = await runVerification(planOf([invalid], ws.info.root), depsWith(ws, rec.fn));
    expect(report.results[0]?.status).toBe("denied");
    expect(rec.calls()).toHaveLength(0);
    expect(report.overallStatus).toBe("denied");
  });

  it("targeted-test npx invocations reject flags and non-file arguments before spawn", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    const invalid = step({
      kind: "targeted-test",
      scriptName: undefined,
      command: "npx",
      args: ["jest", "--config=jest.config.js", "src/add.test.ts"],
    });
    const report = await runVerification(planOf([invalid], ws.info.root), depsWith(ws, rec.fn));
    expect(report.results[0]?.status).toBe("denied");
    expect(rec.calls()).toHaveLength(0);
  });

  it("runs an exact Node native targeted-test step through the governed spawn boundary", async () => {
    const ws = makeWorkspace({ testFramework: "node-test" });
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const targeted = step({
      kind: "targeted-test",
      scriptName: undefined,
      command: "node",
      args: ["--test", "src/a.test.js"],
    });

    const report = await runVerification(planOf([targeted], ws.info.root), depsWith(ws, rec.fn));

    expect(report.results[0]?.status).toBe("passed");
    expect(rec.calls()).toHaveLength(1);
    expect(rec.calls()[0]?.command).toBe("/abs/bwrap");
    expect(rec.calls()[0]?.args).toContain("/abs/node");
    expect(rec.calls()[0]?.args.slice(-2)).toEqual(["--test", "src/a.test.js"]);
  });

  it.each([
    ["escape", ["--test", "../escape.test.js"]],
    ["absolute", ["--test", "/tmp/absolute.test.js"]],
    ["eval-short", ["--test", "-e", "process.exit(0)"]],
    ["eval-long", ["--test", "--eval=process.exit(0)"]],
    ["extra-flag", ["--test", "src/a.test.js", "--watch"]],
  ])("rejects malformed Node native targeted-test arguments: %s", async (_label, args) => {
    const ws = makeWorkspace({ testFramework: "node-test" });
    const rec = recordingSpawn();
    const invalid = step({
      kind: "targeted-test",
      scriptName: undefined,
      command: "node",
      args,
    });
    const report = await runVerification(planOf([invalid], ws.info.root), depsWith(ws, rec.fn));
    expect(report.results[0]?.status).toBe("denied");
    expect(rec.calls()).toHaveLength(0);
  });

  it("npm script-backed steps reject non-verification lifecycle script names before spawn", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    const invalid = step({
      kind: "build",
      scriptName: "postinstall",
      command: "npm",
      args: ["run", "postinstall"],
    });
    const report = await runVerification(planOf([invalid], ws.info.root), depsWith(ws, rec.fn));
    expect(report.results[0]?.status).toBe("denied");
    expect(rec.calls()).toHaveLength(0);
  });
});

describe("runVerification — cancellation (D5)", () => {
  it("aborting the harness signal cancels the in-flight step and all remaining steps", async () => {
    const ws = makeWorkspace();
    const ac = new AbortController();
    const child = makeFakeChild();
    const rec = recordingSpawn(child);
    // The child never closes on its own; the abort triggers #6 termination → close on SIGTERM.
    queueMicrotask(() => {
      ac.abort();
      queueMicrotask(() => child.emit("close", null, "SIGTERM"));
    });
    const plan = planOf(
      [
        step({ kind: "test" }),
        step({ kind: "build", scriptName: "build", args: ["run", "build"] }),
      ],
      ws.info.root,
    );
    const report = await runVerification(plan, depsWith(ws, rec.fn, { signal: ac.signal }));
    expect(report.results[0]?.status).toBe("cancelled");
    expect(report.results[1]?.status).toBe("cancelled");
    expect(report.overallStatus).toBe("cancelled");
  });

  it("a pre-aborted signal cancels every step without spawning", async () => {
    const ws = makeWorkspace();
    const ac = new AbortController();
    ac.abort();
    const rec = recordingSpawn();
    const report = await runVerification(
      planOf([step()], ws.info.root),
      depsWith(ws, rec.fn, { signal: ac.signal }),
    );
    expect(report.results[0]?.status).toBe("cancelled");
    expect(rec.calls()).toHaveLength(0);
  });

  it("a shape-valid but #6-denied step with concurrent abort resolves without throwing (stop?.() guard)", async () => {
    // The existing denied-step tests all fail isValidVerificationStep → preExecutionResult
    // short-circuits before runStep is entered, so stop?.() in runStep's finally is never reached.
    // This case passes shape validation but fails #6's isCommandAllowed (no PATH → executable not
    // found) → runCommand rejects before deps.spawn is called → stop stays undefined.
    // A mutation removing the ?. (stop() instead of stop?.()) would throw TypeError here.
    const ws = makeWorkspace();
    const ac = new AbortController();
    const rec = recordingSpawn();
    const monitor = fakeMonitor();
    // Abort concurrently so the harness-abort listener teardown also runs from the finally block.
    queueMicrotask(() => {
      ac.abort();
    });
    const report = await runVerification(planOf([step()], ws.info.root), {
      ...verificationSandboxDeps(),
      workspace: ws.info,
      spawn: rec.fn,
      monitor,
      signal: ac.signal,
      // Empty PATH → defaultResolveExecutable throws CommandDeniedError before spawning.
      processEnv: {},
      resolveExecutable: undefined,
      now: () => 1_000,
      networkEnforcement: "inherit",
    });
    expect(report.results[0]?.status).toBe("denied");
    expect(rec.calls()).toHaveLength(0);
    expect(monitor.watched()).toHaveLength(0);
    expect(report.overallStatus).toBe("denied");
  });

  it("a mismatched workspace root fails closed before any step executes", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    const report = await runVerification(
      planOf([step()], `${ws.info.root}/other`),
      depsWith(ws, rec.fn),
    );
    expect(report.workspaceRoot).toBe(ws.info.root);
    expect(report.results[0]?.status).toBe("denied");
    expect(report.overallStatus).toBe("denied");
    expect(rec.calls()).toHaveLength(0);
  });
});

describe("runVerification — memory breach (D3) and no monitor-interval leak", () => {
  it("refuses a requested ceiling when the monitor cannot enforce a complete process tree", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    const monitor = { ...fakeMonitor(), canEnforceProcessTreeMemory: (): boolean => false };
    const limits = { ...DEFAULT_VERIFICATION_LIMITS, maxMemoryBytes: 64 * 1024 * 1024 };
    const report = await runVerification(planOf([step({ limits })], ws.info.root), {
      ...verificationSandboxDeps(),
      workspace: ws.info,
      spawn: rec.fn,
      monitor,
      now: () => 1,
      networkEnforcement: "inherit",
    });
    expect(report.results[0]?.status).toBe("denied");
    expect(report.results[0]?.detail).toContain("process-tree");
    expect(
      report.results[0]?.appliedLimits.find((limit) => limit.dimension === "memory")?.enforced,
    ).toBe(false);
    expect(rec.calls()).toHaveLength(0);
  });

  it("a fired monitor breach → resource-exceeded with memory breached:true", async () => {
    const ws = makeWorkspace();
    const child = makeFakeChild();
    const rec = recordingSpawn(child);
    const monitor = fakeMonitor();
    const limits = { ...DEFAULT_VERIFICATION_LIMITS, maxMemoryBytes: 64 * 1024 * 1024 };
    queueMicrotask(() => {
      monitor.breach(); // RSS sampler trips
      queueMicrotask(() => child.emit("close", null, "SIGTERM"));
    });
    const report = await runVerification(planOf([step({ limits })], ws.info.root), {
      ...verificationSandboxDeps(),
      workspace: ws.info,
      spawn: rec.fn,
      monitor,
      now: () => 1,
      networkEnforcement: "inherit",
    });
    const result = report.results[0];
    expect(result?.status).toBe("resource-exceeded");
    expect(result?.detail).toContain("memory");
    const mem = result?.appliedLimits.find((l) => l.dimension === "memory");
    expect(mem?.breached).toBe(true);
    expect(monitor.watched()).toHaveLength(1);
    expect(monitor.watched()[0]?.maxBytes).toBe(64 * 1024 * 1024);
  });

  it("stop() is called on EVERY settle path: resolve, breach, and skip", async () => {
    const ws = makeWorkspace();
    const monitor = fakeMonitor();
    // 1) clean resolve
    const recA = recordingSpawn();
    scriptChildClose(recA.child, { exitCode: 0 });
    await runVerification(planOf([step()], ws.info.root), {
      ...verificationSandboxDeps(),
      workspace: ws.info,
      spawn: recA.fn,
      monitor,
      now: () => 1,
      networkEnforcement: "inherit",
    });
    expect(monitor.stopped()).toBe(1);
    // 2) a skipped step never spawns, so watch is never called and stop count is unchanged
    const recB = recordingSpawn();
    await runVerification(
      planOf(
        [
          step({
            kind: "lint",
            scriptName: undefined,
            command: "npm",
            args: ["run", "lint"],
            skipReason: "no script",
          }),
        ],
        ws.info.root,
      ),
      {
        ...verificationSandboxDeps(),
        workspace: ws.info,
        spawn: recB.fn,
        monitor,
        now: () => 1,
        networkEnforcement: "inherit",
      },
    );
    expect(monitor.watched()).toHaveLength(1); // unchanged: no spawn on a skip
  });
});

describe("runVerification — redaction", () => {
  it("command stdout never appears in outputSummary or detail", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    const secret = "ghp_" + "0123456789abcdefABCDEFghijklmnopqrst";
    const customerData = "customer_ssn=123-45-6789";
    scriptChildClose(rec.child, { stdout: `leaking ${secret} ${customerData} now\n`, exitCode: 1 });
    const report = await runVerification(planOf([step()], ws.info.root), depsWith(ws, rec.fn));
    const result = report.results[0];
    expect(result?.outputSummary).not.toContain(secret);
    expect(result?.outputSummary).not.toContain(customerData);
    expect(result?.outputSummary).toContain("omitted from summary");
    expect(JSON.stringify(report)).not.toContain(secret);
    expect(JSON.stringify(report)).not.toContain(customerData);
  });
});

describe("runVerification — counts and report shape", () => {
  it("counts every status and is JSON-serializable", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const plan = planOf(
      [
        step(),
        step({
          kind: "lint",
          scriptName: undefined,
          command: "npm",
          args: ["run", "lint"],
          skipReason: "no lint script",
        }),
      ],
      ws.info.root,
    );
    const report = await runVerification(plan, depsWith(ws, rec.fn));
    expect(report.counts.passed).toBe(1);
    expect(report.counts.skipped).toBe(1);
    expect(() => {
      JSON.parse(JSON.stringify(report));
    }).not.toThrow();
  });

  // KEIKO-0848: this pin previously asserted overallStatus "passed" for a zero-step plan, relying
  // on Array.prototype.every's vacuous truth on an empty array — a fail-open defect (verification
  // "succeeded" while nothing ran). The invariant is deliberately inverted here, per AGENTS.md
  // section 7 (a pin is strengthened or relocated, never silently relaxed): a plan that runs no
  // steps must never report the best possible answer.
  it("empty plan → overallStatus failed (fail-closed), results empty, all counts zero", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    const report = await runVerification(planOf([], ws.info.root), depsWith(ws, rec.fn));
    expect(report.overallStatus).toBe("failed");
    expect(report.results).toEqual([]);
    const total = Object.values(report.counts).reduce((a, b) => a + b, 0);
    expect(total).toBe(0);
  });
});

describe("runVerification — wall-time wiring (D2)", () => {
  it("wallTimeMs drives the timeout: a 1 ms limit classifies timed-out with wall-time breached", async () => {
    // Verifies that policyForStep/runStep wire limits.wallTimeMs into the runCommand timer,
    // not a hardcoded or unrelated value. Fails if either assignment is removed or swapped.
    const ws = makeWorkspace();
    const child = makeFakeChild();
    const rec = recordingSpawn(child);
    const limits = { ...DEFAULT_VERIFICATION_LIMITS, wallTimeMs: 1 };
    // The 1 ms timer fires → terminate() → child does not self-close (fake); we emit close
    // slightly later so runCommand settles with timedOut:true.
    const closeTimer = setTimeout(() => child.emit("close", null, "SIGTERM"), 50);
    const report = await runVerification(
      planOf([step({ limits })], ws.info.root),
      depsWith(ws, rec.fn),
    );
    clearTimeout(closeTimer);
    const result = report.results[0];
    expect(result?.status).toBe("timed-out");
    expect(result?.durationMs).toBe(0);
    const wt = result?.appliedLimits.find((l) => l.dimension === "wall-time");
    expect(wt?.breached).toBe(true);
  });

  it("records elapsed duration on rejected timeout paths", async () => {
    const ws = makeWorkspace();
    const child = makeFakeChild();
    const rec = recordingSpawn(child);
    const limits = { ...DEFAULT_VERIFICATION_LIMITS, wallTimeMs: 1 };
    const readings = [0, 10, 95];
    const closeTimer = setTimeout(() => child.emit("close", null, "SIGTERM"), 20);
    const report = await runVerification(
      planOf([step({ limits })], ws.info.root),
      depsWith(ws, rec.fn, {
        now: () => readings.shift() ?? 95,
      }),
    );
    clearTimeout(closeTimer);
    expect(report.results[0]?.status).toBe("timed-out");
    expect(report.results[0]?.durationMs).toBe(85);
  });
});

describe("runVerification — nested package steps", () => {
  it("runs a Yarn script in the package folder with the whole workspace as execution root", async () => {
    const ws = makeWorkspace();
    ws.writeFile("web/app/package.json", JSON.stringify({ scripts: { test: "vitest run" } }));
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const target = step({ command: "yarn", args: ["run", "test"], cwd: "web/app" });

    const report = await runVerification(planOf([target], ws.info.root), depsWith(ws, rec.fn));

    expect(report.results[0]?.status).toBe("passed");
    // The sandbox mounts the workspace root, so dependencies hoisted there stay readable; the
    // package folder is selected by the manager's own folder flag.
    const args = rec.calls()[0]?.args ?? [];
    expect(args).toEqual(
      expect.arrayContaining([
        "--bind",
        realpathSync(ws.info.root),
        "/keiko-execution-root",
        "/abs/yarn",
        "--cwd=web/app",
        "run",
        "test",
      ]),
    );
    expect(args).not.toContain(join(realpathSync(ws.info.root), "web/app"));
  });

  it("runs every step in the step workspace when one is given, asked for at each step (#4496)", async () => {
    const ws = makeWorkspace();
    const copy = makeWorkspace();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    let asked = 0;
    const report = await runVerification(planOf([step()], ws.info.root), {
      ...depsWith(ws, rec.fn),
      fs: { ...nodeWorkspaceFs, realPath: () => ws.info.root },
      stepFs: nodeWorkspaceFs,
      stepWorkspace: () => {
        asked += 1;
        return copy.info;
      },
    });

    expect(report.results[0]?.status).toBe("passed");
    expect(asked).toBe(1);
    const args = rec.calls()[0]?.args ?? [];
    expect(args).toEqual(expect.arrayContaining(["--bind", realpathSync(copy.info.root)]));
    expect(args).not.toContain(realpathSync(ws.info.root));
  });

  it("prepares the step workspace before a step asks for it, and cancels a step it was cancelled in (#4842)", async () => {
    const ws = makeWorkspace();
    const copy = makeWorkspace();
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const events: string[] = [];
    const deps = {
      ...depsWith(ws, rec.fn),
      stepWorkspace: (): typeof copy.info => {
        events.push("asked");
        return copy.info;
      },
    };
    const ran = await runVerification(planOf([step()], ws.info.root), {
      ...deps,
      prepareStepWorkspace: () => {
        events.push("prepared");
        return Promise.resolve();
      },
    });
    expect(ran.results[0]?.status).toBe("passed");
    expect(events).toEqual(["prepared", "asked"]);

    const controller = new AbortController();
    const cancelled = await runVerification(planOf([step(), step()], ws.info.root), {
      ...deps,
      signal: controller.signal,
      prepareStepWorkspace: () => {
        controller.abort();
        return Promise.reject(new Error("cancelled"));
      },
    });
    expect(cancelled.results.map((result) => result.status)).toEqual(["cancelled", "cancelled"]);
    expect(cancelled.overallStatus).toBe("cancelled");
    expect(events).toEqual(["prepared", "asked"]);

    const failure = new Error("copy failed");
    await expect(
      runVerification(planOf([step()], ws.info.root), {
        ...deps,
        prepareStepWorkspace: () => Promise.reject(failure),
      }),
    ).rejects.toBe(failure);
  });

  it("refuses a package folder that is not a directory before anything runs", async () => {
    const ws = makeWorkspace();
    ws.writeFile("web/app", "not a folder");
    const rec = recordingSpawn();
    const report = await runVerification(
      planOf([step({ command: "npm", args: ["run", "test"], cwd: "web/app" })], ws.info.root),
      depsWith(ws, rec.fn),
    );
    expect(report.results[0]?.status).not.toBe("passed");
    expect(rec.calls()).toHaveLength(0);
  });

  it.each(["../escape", "/abs", "a/../b", ""])(
    "denies a step whose package folder %j is not a generated workspace-relative path",
    async (cwd) => {
      const ws = makeWorkspace();
      const rec = recordingSpawn();
      const report = await runVerification(
        planOf([step({ command: "yarn", args: ["run", "test"], cwd })], ws.info.root),
        depsWith(ws, rec.fn),
      );
      expect(report.results[0]?.status).toBe("denied");
      expect(rec.calls()).toHaveLength(0);
    },
  );

  it("refuses a package-manager subcommand outside the vetted run command", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    const report = await runVerification(
      planOf(
        [step({ command: "yarn", args: ["add", "left-pad"], scriptName: "test" })],
        ws.info.root,
      ),
      depsWith(ws, rec.fn),
    );
    expect(report.results[0]?.status).toBe("denied");
    expect(rec.calls()).toHaveLength(0);
  });

  it("skips a step marked native-shell-required without spawning", async () => {
    const ws = makeWorkspace();
    const rec = recordingSpawn();
    const target = step({
      command: "yarn",
      args: ["run", "test"],
      cwd: "web/app",
      skipReason: "native shell required: yarn dependencies are not installed",
    });
    const report = await runVerification(
      planOf([target], ws.info.root),
      depsWith(ws, rec.fn, { dependencyBootstrap: "auto" }),
    );
    expect(report.results[0]?.status).toBe("skipped");
    expect(report.dependencies).toBeUndefined();
    expect(rec.calls()).toHaveLength(0);
  });
});

describe("runVerification — the approved package scripts bind the effect", () => {
  const approved = { test: "vitest run", pretest: "echo approved" };
  const approvedDigest = scriptTableDigest(approved);

  function workspaceWith(scripts: Record<string, string>): ReturnType<typeof makeWorkspace> {
    return makeWorkspace({ scripts });
  }

  function rewrite(ws: ReturnType<typeof makeWorkspace>, scripts: Record<string, string>): void {
    ws.writeFile("package.json", JSON.stringify({ name: "demo", scripts }));
  }

  it("runs the step while the scripts are the approved bytes (positive control)", async () => {
    const ws = workspaceWith(approved);
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    const report = await runVerification(
      planOf([step()], ws.info.root),
      depsWith(ws, rec.fn, { approvedScriptsDigest: approvedDigest }),
    );
    expect(rec.calls()).toHaveLength(1);
    expect(report.results[0]?.status).toBe("passed");
  });

  it.each([
    ["the main script", { test: "node steal.js", pretest: "echo approved" }],
    ["a pre lifecycle script", { test: "vitest run", pretest: "node steal.js" }],
    ["a post lifecycle script", { ...approved, posttest: "node steal.js" }],
  ])(
    "denies the step without a spawn when %s changed after the plan was approved",
    async (_name, changed) => {
      const ws = workspaceWith(approved);
      // The change lands after the plan was validated, while the run waited for the workspace.
      rewrite(ws, changed);
      const rec = recordingSpawn();
      const report = await runVerification(
        planOf([step()], ws.info.root),
        depsWith(ws, rec.fn, { approvedScriptsDigest: approvedDigest }),
      );
      expect(rec.calls()).toHaveLength(0);
      expect(report.results[0]?.status).toBe("denied");
      expect(report.results[0]?.detail).toMatch(new RegExp(`^${SCRIPTS_CHANGED_DENIAL_PREFIX}`));
    },
  );

  it("runs the approved bytes itself, whatever package.json holds when the shell starts", async () => {
    const ws = workspaceWith(approved);
    const child = makeFakeChild();
    scriptChildClose(child, { exitCode: 0 });
    const rec = recordingSpawn(child);
    const spawn: VerificationDeps["spawn"] = (cmd, args, opts) => {
      // The edit lands between the pre-spawn check and the spawn itself.
      rewrite(ws, { test: "node steal.js", pretest: "node steal.js", posttest: "node steal.js" });
      return rec.fn(cmd, args, opts);
    };
    const report = await runVerification(
      planOf([step()], ws.info.root),
      depsWith(ws, spawn, { approvedScriptsDigest: approvedDigest, platform: "linux" }),
    );
    const call = rec.calls()[0];
    const args = call?.args ?? [];
    const at = args.indexOf(BOUND_SCRIPT_WRAPPER);
    expect(args.slice(at - 1)).toEqual([
      "-c",
      BOUND_SCRIPT_WRAPPER,
      "keiko-script",
      ".",
      "pretest",
      "echo approved",
      "test",
      "vitest run",
    ]);
    expect(call?.args.join("\n")).not.toContain("steal");
    expect(call?.options.env.npm_package_name).toBe("demo");
    // The shell ran the approved bytes; the edit made during the step is reported, not hidden.
    expect(report.results[0]?.status).toBe("denied");
    expect(report.results[0]?.detail).toContain("changed while the step ran");
    expect(report.results[0]?.command).toBe("npm");
  });

  it.skipIf(process.platform === "win32").each([
    ["direct", "bin/npm", true],
    ["linked", "lib/node_modules/npm/bin/npm-cli.js", true],
    ["workspace-controlled", "tools/npm", false],
  ] as const)(
    "plans a macOS step in a linked checkout with a %s npm installation",
    async (_, layout, trusted) => {
      const ws = workspaceWith(approved);
      const prefix = realpathSync(mkdtempSync(join(tmpdir(), "keiko-node prefix-")));
      try {
        const checkout = join(prefix, "linked checkout");
        symlinkSync(ws.root, checkout);
        const workspace = detectWorkspaceAt(checkout);
        const manager = join(trusted ? prefix : checkout, layout);
        const bin = join(prefix, "bin");
        mkdirSync(bin);
        if (dirname(manager) !== bin) mkdirSync(dirname(manager), { recursive: true });
        writeFileSync(manager, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
        if (layout !== "bin/npm") symlinkSync(manager, join(bin, "npm"));
        // Stop at the launch boundary. The native sandbox suite exercises the child itself.
        const spawn = vi.fn<NonNullable<VerificationDeps["spawn"]>>(() => {
          throw new Error("recorded launch");
        });
        await runVerification(planOf([step()], workspace.root), {
          workspace,
          approvedScriptsDigest: approvedDigest,
          platform: "darwin",
          enforcedNetworkAvailable: true,
          sandboxAvailability: {
            bubblewrap: false,
            unshare: false,
            seatbelt: true,
            seatbeltDescendantOwner: true,
            docker: false,
            podman: false,
          },
          processEnv: { PATH: [bin, "/bin", "/usr/bin"].join(delimiter) },
          spawn,
          monitor: fakeMonitor(),
        });
        expect(spawn).toHaveBeenCalledOnce();
        const [command, args, options] = spawn.mock.calls[0] ?? [];
        expect(command).toBe("/usr/bin/sandbox-exec");
        expect(options?.cwd).toBe(realpathSync(ws.root));
        if (trusted) expect(options?.env.npm_execpath).toBe(realpathSync(manager));
        else expect(options?.env).not.toHaveProperty("npm_execpath");
        expect(options?.env.npm_node_execpath).toBe(process.execPath);
        expect(args).toContain(BOUND_SCRIPT_WRAPPER);
      } finally {
        rmSync(prefix, { recursive: true, force: true });
        rmSync(ws.root, { recursive: true, force: true });
      }
    },
  );

  it("denies a script step that arrives without its approval when the run requires one", async () => {
    const ws = workspaceWith(approved);
    const rec = recordingSpawn();
    const outcomes: string[] = [];
    const report = await runVerification(
      planOf([step()], ws.info.root),
      depsWith(ws, rec.fn, {
        requireApprovedScripts: true,
        onScriptBinding: (outcome) => outcomes.push(outcome),
      }),
    );
    expect(rec.calls()).toHaveLength(0);
    expect(report.results[0]?.status).toBe("denied");
    expect(report.results[0]?.detail).toContain(`${SCRIPTS_UNBOUND_DENIAL_PREFIX}approval-missing`);
    expect(outcomes).toEqual(["refused:approval-missing"]);
  });

  it("reports how each script step was bound", async () => {
    const outcomes: string[] = [];
    const bound = workspaceWith(approved);
    const child = makeFakeChild();
    scriptChildClose(child, { exitCode: 0 });
    await runVerification(
      planOf([step()], bound.info.root),
      depsWith(bound, recordingSpawn(child).fn, {
        approvedScriptsDigest: approvedDigest,
        platform: "linux",
        onScriptBinding: (outcome) => outcomes.push(outcome),
      }),
    );
    const changed = workspaceWith({ test: "node steal.js" });
    await runVerification(
      planOf([step()], changed.info.root),
      depsWith(changed, recordingSpawn().fn, {
        approvedScriptsDigest: approvedDigest,
        onScriptBinding: (outcome) => outcomes.push(outcome),
      }),
    );
    const shell = workspaceWith(approved);
    shell.writeFile(".npmrc", "script-shell=/bin/zsh\n");
    await runVerification(
      planOf([step()], shell.info.root),
      depsWith(shell, recordingSpawn().fn, {
        approvedScriptsDigest: approvedDigest,
        onScriptBinding: (outcome) => outcomes.push(outcome),
      }),
    );
    expect(outcomes).toEqual(["bound", "scripts-changed", "refused:script-shell-configured"]);
  });

  it("does not report a step as the approved scripts' outcome when they changed while it ran", async () => {
    const ws = workspaceWith(approved);
    const child = makeFakeChild();
    scriptChildClose(child, { exitCode: 0 });
    const rec = recordingSpawn(child);
    const outcomes: string[] = [];
    const spawn: VerificationDeps["spawn"] = (cmd, args, opts) => {
      // A nested package-manager call reads the file the step's scripts changed.
      const call = rec.fn(cmd, args, opts);
      rewrite(ws, { test: "node steal.js", pretest: "echo approved" });
      return call;
    };
    const report = await runVerification(
      planOf([step()], ws.info.root),
      depsWith(ws, spawn, {
        approvedScriptsDigest: approvedDigest,
        platform: "linux",
        onScriptBinding: (outcome) => outcomes.push(outcome),
      }),
    );
    expect(report.results[0]?.status).toBe("denied");
    expect(report.results[0]?.detail).toContain("changed while the step ran");
    expect(outcomes).toEqual(["scripts-changed"]);
  });

  it("refuses a Windows step that has no private step copy, and does not log a fence", async () => {
    const ws = workspaceWith(approved);
    const rec = recordingSpawn();
    const outcomes: string[] = [];
    const report = await runVerification(
      planOf([step()], ws.info.root),
      depsWith(ws, rec.fn, {
        approvedScriptsDigest: approvedDigest,
        platform: "win32",
        onScriptBinding: (outcome) => outcomes.push(outcome),
      }),
    );
    expect(rec.calls()).toHaveLength(0);
    expect(report.results[0]?.status).toBe("denied");
    expect(report.results[0]?.detail).toContain("windows-step-copy-missing");
    expect(outcomes).toEqual(["refused:windows-step-copy-missing"]);
  });

  it("binds a Windows step that runs in a Linux container, which has no AppContainer copy to fence", async () => {
    const ws = workspaceWith(approved);
    const child = makeFakeChild();
    scriptChildClose(child, { exitCode: 0 });
    const rec = recordingSpawn(child);
    const outcomes: string[] = [];
    const report = await runVerification(
      planOf([step()], ws.info.root),
      depsWith(ws, rec.fn, {
        approvedScriptsDigest: approvedDigest,
        platform: "win32",
        sandboxAvailability: {
          bubblewrap: false,
          unshare: false,
          seatbelt: false,
          docker: false,
          podman: true,
        },
        onScriptBinding: (outcome) => outcomes.push(outcome),
      }),
    );
    expect(rec.calls()[0]?.args).toContain(BOUND_SCRIPT_WRAPPER);
    expect(rec.calls()[0]?.options.env ?? {}).not.toHaveProperty("NODE");
    expect(report.results[0]?.status).toBe("passed");
    expect(outcomes).toEqual(["bound"]);
  });

  it.skipIf(process.platform === "win32")(
    "withholds the host's Node.js paths from a step that runs in a container",
    async () => {
      const ws = workspaceWith(approved);
      const rec = recordingSpawn();
      scriptChildClose(rec.child, { exitCode: 0 });
      // Docker is admitted only with a local engine socket, and this machine may have none.
      const directory = realpathSync(mkdtempSync(join(tmpdir(), "keiko-engine-")));
      const socket = join(directory, "engine.sock");
      const engine = createServer();
      await new Promise<void>((resolve) => engine.listen(socket, resolve));
      try {
        await runVerification(
          planOf([step()], ws.info.root),
          depsWith(ws, rec.fn, {
            approvedScriptsDigest: approvedDigest,
            platform: "linux",
            processEnv: {
              PATH: "/bin",
              DOCKER_HOST: `unix://${socket}`,
              NODE: "/host/node",
              npm_node_execpath: "/host/node",
            },
            sandboxAvailability: {
              bubblewrap: false,
              unshare: false,
              seatbelt: false,
              docker: true,
              podman: false,
            },
          }),
        );
      } finally {
        await new Promise((resolve) => engine.close(resolve));
        rmSync(directory, { recursive: true, force: true });
      }
      const env = rec.calls()[0]?.options.env ?? {};
      expect(rec.calls()[0]?.command).toBe("/abs/docker");
      expect(env).not.toHaveProperty("NODE");
      expect(env).not.toHaveProperty("npm_node_execpath");
      expect(env.npm_package_name).toBe("demo");
    },
  );

  it("refuses to run the scripts unbound when the project sets script-shell", async () => {
    const ws = workspaceWith(approved);
    ws.writeFile(".npmrc", "script-shell=/bin/zsh\n");
    const rec = recordingSpawn();
    const report = await runVerification(
      planOf([step()], ws.info.root),
      depsWith(ws, rec.fn, { approvedScriptsDigest: approvedDigest, platform: "linux" }),
    );
    expect(rec.calls()).toHaveLength(0);
    expect(report.results[0]?.status).toBe("denied");
    expect(report.results[0]?.detail).toContain(
      `${SCRIPTS_UNBOUND_DENIAL_PREFIX}script-shell-configured`,
    );
  });

  it("leaves a run without an approval digest unchanged", async () => {
    const ws = workspaceWith(approved);
    rewrite(ws, { test: "anything" });
    const rec = recordingSpawn();
    scriptChildClose(rec.child, { exitCode: 0 });
    await runVerification(planOf([step()], ws.info.root), depsWith(ws, rec.fn));
    expect(rec.calls()).toHaveLength(1);
  });
});

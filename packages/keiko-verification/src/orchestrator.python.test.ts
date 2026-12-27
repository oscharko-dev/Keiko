import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpawnFn } from "@oscharko-dev/keiko-tools";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { DEFAULT_VERIFICATION_LIMITS } from "@oscharko-dev/keiko-contracts/runtime/verification";
import { afterEach, describe, expect, it } from "vitest";

import {
  fakeMonitor,
  makeFakeChild,
  scriptChildClose,
  verificationSandboxDeps,
} from "./_support.js";
import {
  runVerification,
  type VerificationDeps,
  type VerificationStepOutput,
} from "./orchestrator.js";
import { planPythonSteps } from "./python.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function pythonWorkspace(): WorkspaceInfo {
  const root = mkdtempSync(join(tmpdir(), "keiko-verify-python-"));
  roots.push(root);
  writeFileSync(join(root, "requirements.txt"), "pytest\n", "utf8");
  return {
    root,
    selectedRoot: root,
    name: "demo",
    version: undefined,
    testFramework: "unknown",
    sourceDirs: ["src"],
    testDirs: ["tests"],
    languages: ["python"],
    ignoreLines: [],
  };
}

async function run(
  exitCodes: readonly number[],
  networkEnforcement: "inherit" | "enforce-or-fail-closed" = "inherit",
  fetchStderr?: string,
): Promise<{
  readonly calls: readonly (readonly string[])[];
  readonly status: string | undefined;
  readonly outputs: readonly VerificationStepOutput[];
}> {
  const workspace = pythonWorkspace();
  const calls: (readonly string[])[] = [];
  const outputs: VerificationStepOutput[] = [];
  const spawn: SpawnFn = (command, args) => {
    const child = makeFakeChild();
    const stderr = calls.length === 0 ? fetchStderr : undefined;
    scriptChildClose(child, {
      exitCode: exitCodes[calls.length] ?? 0,
      ...(stderr === undefined ? {} : { stderr }),
    });
    calls.push([command, ...args]);
    // pip leaves its packages behind, which the run folder is made from.
    const target = args.indexOf("--target");
    if (target >= 0) mkdirSync(args[target + 1] ?? "", { recursive: true });
    return child as unknown as ReturnType<SpawnFn>;
  };
  const deps: VerificationDeps = {
    workspace,
    spawn,
    monitor: fakeMonitor(),
    processEnv: { PATH: "/usr/bin" },
    dependencyBootstrap: "auto",
    networkEnforcement,
    ...verificationSandboxDeps(),
    onStepOutput: (output) => outputs.push(output),
  };
  const report = await runVerification(
    {
      workspaceRoot: workspace.root,
      steps: planPythonSteps(["test"], DEFAULT_VERIFICATION_LIMITS),
    },
    deps,
  );
  return { calls, status: report.results[0]?.status, outputs };
}

describe("a Python project check (#4931)", () => {
  it("fetches wheels first, then runs pytest in the sandbox", async () => {
    const { calls, status } = await run([0, 0]);

    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("--only-binary=:all:");
    expect(calls[1]?.join(" ")).toContain("runpy.run_module('pytest'");
    expect(calls[1]?.join(" ")).not.toContain("pip");
    expect(status).toBe("passed");
  });

  it("does not run the tests when the fetch failed", async () => {
    const { calls, status } = await run([1]);

    expect(calls).toHaveLength(1);
    expect(status).toBe("skipped");
  });

  it("hands over what pip said when the fetch failed", async () => {
    const { outputs } = await run(
      [1],
      "inherit",
      "ERROR: No matching distribution found for pytest\n",
    );

    expect(outputs.map((output) => output.step)).toEqual(["dependencies"]);
    expect(outputs[0]?.excerpt).toContain("No matching distribution found");
  });

  it("fetches nothing when the test step could not run isolated anyway", async () => {
    const { calls, status } = await run([0, 0], "enforce-or-fail-closed");

    expect(calls).toHaveLength(0);
    expect(status).toBe("denied");
  });
});

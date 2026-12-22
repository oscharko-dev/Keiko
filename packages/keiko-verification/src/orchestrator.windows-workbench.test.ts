// The server owns the Windows helper decision. The verifier still checks every script approval
// against the copy the command receives, including after the command's Windows capacity wait.
import { realpathSync, rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeMonitor, makeWorkspace, recordingSpawn, scriptChildClose } from "./_support.js";
import { detectScripts, scriptTableDigest } from "./detect.js";
import { planMavenSteps } from "./maven.js";
import {
  runVerification,
  SCRIPTS_CHANGED_DENIAL_PREFIX,
  type VerificationDeps,
} from "./orchestrator.js";
import { buildVerificationPlan, planDirectTargetedTests } from "./plan.js";
import { DEFAULT_VERIFICATION_LIMITS } from "./types.js";

const approved = { test: "node --test", pretest: "node prepare.js" };
const noBackend = {
  bubblewrap: false,
  unshare: false,
  seatbelt: false,
  docker: false,
  podman: false,
};
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function fixture(exitCode = 0): {
  readonly copy: ReturnType<typeof makeWorkspace>;
  readonly rec: ReturnType<typeof recordingSpawn>;
  readonly deps: VerificationDeps;
  readonly plan: ReturnType<typeof buildVerificationPlan>;
  readonly outcomes: string[];
} {
  const live = makeWorkspace({ scripts: approved });
  const copy = makeWorkspace({ scripts: approved });
  roots.push(live.root, copy.root);
  const rec = recordingSpawn();
  scriptChildClose(rec.child, { exitCode });
  const outcomes: string[] = [];
  return {
    copy,
    rec,
    outcomes,
    plan: buildVerificationPlan(live.info, detectScripts(live.info), { only: ["test"] }),
    deps: {
      workspace: live.info,
      stepWorkspace: () => copy.info,
      spawn: rec.fn,
      monitor: fakeMonitor(),
      platform: "win32",
      processEnv: { SystemRoot: process.env.SystemRoot ?? String.raw`C:\Windows` },
      resolveExecutable: (command) => `C:\\tools\\${command}.exe`,
      sandboxAvailability: noBackend,
      enforcedNetworkAvailable: false,
      networkEnforcement: "inherit",
      windowsWorkbenchHost: () => true,
      approvedScriptsDigest: scriptTableDigest(approved),
      onScriptBinding: (outcome) => outcomes.push(outcome),
    },
  };
}

describe("explicit Windows Workbench verification", () => {
  it.each([0, 1])(
    "runs one approved private step and reports its real exit %i without an enforcement claim",
    async (exitCode) => {
      const { plan, deps, copy, rec, outcomes } = fixture(exitCode);
      const stepWorkspace = vi.fn(() => copy.info);
      const report = await runVerification(plan, { ...deps, stepWorkspace });
      expect(report.results[0]).toMatchObject({
        status: exitCode === 0 ? "passed" : "failed",
        exitCode,
      });
      expect(report.results[0]?.appliedLimits).toContainEqual(
        expect.objectContaining({ dimension: "network", enforced: false, limit: "inherit" }),
      );
      expect(rec.calls()).toHaveLength(1);
      expect(rec.calls()[0]).toMatchObject({
        command: String.raw`C:\tools\npm.exe`,
        args: ["test"],
        options: {
          cwd: realpathSync(copy.root),
          shell: false,
          env: { npm_config_offline: "true" },
        },
      });
      expect(stepWorkspace).toHaveBeenCalledTimes(1);
      expect(outcomes).toEqual(["fenced-windows"]);
    },
  );

  it.each<[string, Partial<VerificationDeps>]>([
    ["no host selection", { windowsWorkbenchHost: undefined }],
    ["no copy", { stepWorkspace: undefined }],
    ["no digest", { approvedScriptsDigest: undefined }],
    ["no backend decision", { sandboxAvailability: undefined }],
    ["unknown enforcement", { enforcedNetworkAvailable: undefined }],
    ["available isolation", { enforcedNetworkAvailable: true }],
    ["served container", { sandboxAvailability: { ...noBackend, podman: true } }],
    ["selected supervisor", { sandboxAvailability: { ...noBackend, windowsAppContainer: true } }],
    ["strict isolation", { networkEnforcement: "enforce-or-fail-closed" }],
    ["another platform", { platform: "darwin" }],
  ])("refuses an inconsistent request with %s", async (_reason, overrides) => {
    const { plan, deps, rec } = fixture();
    const report = await runVerification(plan, { ...deps, ...overrides });
    expect(report.results[0]?.status).toBe("denied");
    expect(rec.calls()).toHaveLength(0);
  });

  it("refuses the live project even when the scripts match", async () => {
    const { plan, deps, rec } = fixture();
    const report = await runVerification(plan, { ...deps, stepWorkspace: () => deps.workspace });
    expect(report.results[0]?.detail).toContain("windows-step-copy-missing");
    expect(rec.calls()).toHaveLength(0);
  });

  it("rechecks the live authority at launch after resolving the executable", async () => {
    const { plan, deps, rec } = fixture();
    let live = true;
    const report = await runVerification(plan, {
      ...deps,
      windowsWorkbenchHost: () => live,
      resolveExecutable: () => {
        live = false;
        return String.raw`C:\tools\npm.exe`;
      },
    });
    expect(live).toBe(false);
    expect(report.results[0]?.status).toBe("denied");
    expect(rec.calls()).toHaveLength(0);
  });

  it.each(["before", "at admission", "during"])(
    "refuses a lifecycle edit %s the step",
    async (when) => {
      const { plan, deps, rec, copy, outcomes } = fixture();
      const change = (): void => {
        copy.writeFile(
          "package.json",
          JSON.stringify({ scripts: { ...approved, pretest: "node changed.js" } }),
        );
      };
      if (when === "before") change();
      let resolved = false;
      const report = await runVerification(plan, {
        ...deps,
        resolveExecutable: () => {
          resolved = true;
          return String.raw`C:\tools\npm.exe`;
        },
        windowsWorkbenchHost: () => {
          if (when === "at admission" && resolved) change();
          return true;
        },
        spawn: (...args) => {
          if (when === "during") change();
          return rec.fn(...args);
        },
      });
      expect(rec.calls()).toHaveLength(when === "during" ? 1 : 0);
      expect(report.results[0]?.status).toBe("denied");
      expect(report.results[0]?.detail?.startsWith(SCRIPTS_CHANGED_DENIAL_PREFIX)).toBe(true);
      expect(outcomes).toEqual(["scripts-changed"]);
    },
  );

  it.each(["maven", "targeted"])(
    "runs a generated %s check only in the private copy",
    async (kind) => {
      const { plan, deps, copy, rec } = fixture();
      copy.writeFile("tests/unit.test.ts", "export {}");
      const steps =
        kind === "maven"
          ? planMavenSteps(["test"], DEFAULT_VERIFICATION_LIMITS, {})
          : planDirectTargetedTests(copy.info, ["tests/unit.test.ts"]);
      const selected = { ...plan, steps };
      const noScripts = { ...deps, approvedScriptsDigest: undefined };
      const refused = await runVerification(selected, { ...noScripts, stepWorkspace: undefined });
      expect(refused.results[0]?.status).toBe("denied");
      expect(rec.calls()).toHaveLength(0);
      const report = await runVerification(selected, noScripts);
      expect(report.results[0]?.status).toBe("passed");
      expect(rec.calls()[0]?.options.cwd).toBe(realpathSync(copy.root));
      if (kind === "maven") expect(rec.calls()[0]?.args).toContain("-o");
      else expect(rec.calls()[0]?.options.env.npm_config_offline).toBe("true");
    },
  );
});

// ADR-0043 D21: a rule of the organization keeps Windows from running script files. A check that
// starts one then ends silently with 1, and Keiko asks Windows before it calls that a failed check.

import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { SpawnFn } from "@oscharko-dev/keiko-tools";
import { WINDOWS_SCRIPT_REFUSAL } from "@oscharko-dev/keiko-tools/internal/exec";
import { fakeMonitor, makeFakeChild, makeWorkspace, scriptChildClose } from "./_support.js";
import { detectScripts, scriptTableDigest } from "./detect.js";
import { runVerification, type VerificationDeps } from "./orchestrator.js";
import { buildVerificationPlan, planDirectTargetedTests } from "./plan.js";
import type { VerificationReport } from "./types.js";

interface Answer {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

const HEADER = (command: string): string => `\n> demo@1.0.0 test\n> ${command}\n\n`;
const POLICY = "Dieses Programm wurde durch eine Gruppenrichtlinie geblockt.\r\n";
const REFUSED: Answer = { stdout: "KEIKO_SHELL_OK\r\n", exitCode: 1 };

interface Case {
  readonly script?: string;
  readonly step: Answer;
  readonly probe?: Answer;
  readonly tools?: readonly string[];
  readonly targeted?: boolean;
  readonly platform?: NodeJS.Platform;
}

interface Checked {
  readonly report: VerificationReport;
  readonly commands: (readonly string[])[];
  readonly probed: string[];
}

async function check(input: Case): Promise<Checked> {
  const scripts = { test: input.script ?? "npm run unit" };
  const workspace = makeWorkspace({ scripts });
  roots.push(workspace.root);
  workspace.writeFile("tests/sum.test.ts", "");
  for (const tool of input.tools ?? []) workspace.writeFile(`node_modules/.bin/${tool}.cmd`, "");
  const commands: (readonly string[])[] = [];
  const probed: string[] = [];
  const spawn: SpawnFn = (command, args) => {
    commands.push([command, ...args]);
    const child = makeFakeChild();
    const answer = commands.length === 1 ? input.step : (input.probe ?? REFUSED);
    scriptChildClose(child, answer);
    return child as unknown as ReturnType<SpawnFn>;
  };
  const windows: Partial<VerificationDeps> = {
    stepWorkspace: () => copy.info,
    networkEnforcement: "inherit",
    enforcedNetworkAvailable: false,
    windowsWorkbenchHost: () => true,
  };
  const copy = makeWorkspace({ scripts });
  roots.push(copy.root);
  for (const tool of input.tools ?? []) copy.writeFile(`node_modules/.bin/${tool}.cmd`, "");
  const platform = input.platform ?? "win32";
  const plan = buildVerificationPlan(workspace.info, detectScripts(workspace.info), {
    only: ["test"],
  });
  const report = await runVerification(
    input.targeted === true
      ? { ...plan, steps: planDirectTargetedTests(workspace.info, ["tests/sum.test.ts"]) }
      : plan,
    {
      workspace: workspace.info,
      spawn,
      monitor: fakeMonitor(),
      platform,
      processEnv: { SystemRoot: String.raw`C:\Windows` },
      resolveExecutable: (command) => `C:\\tools\\${command}.exe`,
      sandboxAvailability: {
        bubblewrap: platform === "linux",
        unshare: false,
        seatbelt: false,
        docker: false,
        podman: false,
      },
      networkEnforcement: "inherit",
      ...(platform === "win32" ? windows : {}),
      approvedScriptsDigest: scriptTableDigest(scripts),
      onWindowsScriptProbe: (outcome, durationMs) => {
        expect(durationMs).toBeGreaterThanOrEqual(0);
        probed.push(outcome);
      },
    },
  );
  return { report, commands, probed };
}

const SILENT: Answer = { stdout: HEADER("npm run unit"), exitCode: 1 };

describe("a check whose script file Windows does not run", () => {
  it.each([
    ["npm called again, silent", SILENT, REFUSED],
    [
      "npm called again, with Windows' own words in the computer's language",
      { ...SILENT, stderr: POLICY },
      { ...REFUSED, stderr: POLICY },
    ],
    [
      "npm's report of the failed script beside it",
      {
        ...SILENT,
        stderr: "npm error Lifecycle script `test` failed with error:\nnpm error code 1\n",
      },
      REFUSED,
    ],
    [
      "a script before it that did run",
      {
        stdout: `\n> demo@1.0.0 pretest\n> node prepare.js\n\nprepared\n${HEADER("npm run unit")}`,
        exitCode: 1,
      },
      REFUSED,
    ],
  ] as const)("names the refusal: %s", async (_name, step, probe) => {
    const { report, commands, probed } = await check({ step, probe });
    // Authority decisions read a failed step, exactly as before.
    expect(report.overallStatus).toBe("failed");
    expect(report.results).toMatchObject([
      { status: "failed", exitCode: 1, detail: WINDOWS_SCRIPT_REFUSAL, args: ["test"] },
    ]);
    expect(commands).toHaveLength(2);
    expect(commands[1]?.at(-1)).toBe("echo KEIKO_SHELL_OK& npm --version");
    expect(probed).toEqual(["refused"]);
  });

  it("asks with a file of the person's own account for a tool of the project", async () => {
    const { report, commands } = await check({
      script: "vitest run",
      tools: ["vitest"],
      step: { stdout: HEADER("vitest run"), exitCode: 1 },
    });
    expect(report.results[0]?.detail).toBe(WINDOWS_SCRIPT_REFUSAL);
    // The shell reports itself only when the file is there: one it could not write proves nothing.
    expect(commands[1]?.at(-1)).toContain(
      "if exist keiko-script-probe.cmd (echo KEIKO_SHELL_OK&call .\\keiko-script-probe.cmd)",
    );
  });

  it("recognizes a targeted test, for which npx announces nothing", async () => {
    const step = { stdout: "", exitCode: 1 };
    const refused = await check({ targeted: true, tools: ["vitest"], step });
    expect(refused.report.results[0]?.detail).toBe(WINDOWS_SCRIPT_REFUSAL);
    const missing = await check({ targeted: true, step });
    expect(missing.report.results[0]?.detail).toBeUndefined();
    expect(missing.commands).toHaveLength(1);
  });
});

describe("a check that failed", () => {
  it.each([
    [
      "printed something after the announced command",
      { stdout: `${HEADER("npm run unit")}1 failed\n` },
    ],
    ["ended with another exit code", { stdout: HEADER("npm run unit"), exitCode: 2 }],
    ["announced no command", { stdout: "" }],
    ["started a program that is no script file", { stdout: HEADER("node --test") }],
    ["started a tool the project does not have", { stdout: HEADER("vitest run") }],
    ["started something Keiko cannot read as a name", { stdout: HEADER('"my tool" run') }],
  ] as const)("is not asked about when it %s", async (_name, step) => {
    const { report, commands, probed } = await check({ step: { exitCode: 1, ...step } });
    expect(report.results[0]?.status).toBe("failed");
    expect(report.results[0]?.detail).toBeUndefined();
    expect(commands).toHaveLength(1);
    expect(probed).toEqual([]);
  });

  it.each([
    ["the script file ran", { stdout: "KEIKO_SHELL_OK\r\n11.20.0\r\n" }, "ran"],
    [
      "the script file ran and the sandbox denied something beside it (measured on Windows)",
      {
        stdout: "KEIKO_SHELL_OK\r\nKEIKO_SCRIPT_OK\r\n",
        stderr: "Access is denied.\r\n",
        exitCode: 1,
      },
      "ran",
    ],
    [
      "the script file could not be written",
      { stdout: "", stderr: "Access is denied.\r\n", exitCode: 1 },
      "inconclusive",
    ],
    ["the shell did not run either", { stdout: "", exitCode: 1 }, "inconclusive"],
    ["npm refused the question", { ...REFUSED, stderr: "npm error code EUSAGE" }, "inconclusive"],
    ["the shell ended well without the script file", { ...REFUSED, exitCode: 0 }, "inconclusive"],
  ] as const)("stays failed when %s", async (_name, probe, outcome) => {
    const { report, probed } = await check({ step: SILENT, probe });
    expect(report.results[0]).toMatchObject({ status: "failed", exitCode: 1 });
    expect(report.results[0]?.detail).toBeUndefined();
    expect(probed).toEqual([outcome]);
  });

  it("stays failed when it reported an error the question did not", async () => {
    const step = { ...SILENT, stderr: "AssertionError: 2 !== 3\n" };
    const { report, probed } = await check({ step, probe: { ...REFUSED, stderr: POLICY } });
    expect(report.results[0]?.detail).toBeUndefined();
    expect(probed).toEqual(["inconclusive"]);
  });

  it("is asked about on Windows only", async () => {
    const { report, commands } = await check({ step: SILENT, platform: "linux" });
    expect(report.results[0]?.status).toBe("failed");
    expect(commands).toHaveLength(1);
  });
});

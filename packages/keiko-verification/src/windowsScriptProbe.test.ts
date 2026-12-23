// ADR-0043 D21: a rule of the organization keeps Windows from running script files. A check that
// starts one then ends silently with 1, and Keiko asks Windows before it calls that a failed check.

import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { buildWindowsShellInvocation, type SpawnFn } from "@oscharko-dev/keiko-tools";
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
/** What npm writes for a JavaScript tool of the project, shortened. */
const LAUNCHER = (tool: string): string =>
  `@ECHO off\r\nSET "_prog=node"\r\n"%_prog%"  "%dp0%\\..\\${tool}\\cli.js" %*\r\n`;
const BROKEN_NPM = "Error: Cannot find module 'x'\r\n\r\nNode.js v26.13.1\r\n";
const REFUSED: Answer = { stdout: "KEIKO_SHELL_OK\r\n", exitCode: 1 };

interface Case {
  readonly script?: string;
  readonly step: Answer;
  readonly probe?: Answer;
  readonly tools?: readonly string[];
  readonly targeted?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly unrecorded?: boolean;
  readonly launcher?: string;
  readonly files?: readonly string[];
}

interface Checked {
  readonly report: VerificationReport;
  readonly commands: (readonly string[])[];
  readonly probed: string[];
}

function project(
  input: Case,
  scripts: Readonly<Record<string, string>>,
): ReturnType<typeof makeWorkspace> {
  const workspace = makeWorkspace({ scripts });
  roots.push(workspace.root);
  for (const file of ["tests/sum.test.ts", ...(input.files ?? [])]) workspace.writeFile(file, "");
  for (const tool of input.tools ?? [])
    workspace.writeFile(`node_modules/.bin/${tool}.cmd`, input.launcher ?? LAUNCHER(tool));
  return workspace;
}

async function check(input: Case): Promise<Checked> {
  const scripts = { test: input.script ?? "npm run unit" };
  const workspace = project(input, scripts);
  const commands: (readonly string[])[] = [];
  const probed: string[] = [];
  const spawn: SpawnFn = (command, args) => {
    commands.push([command, ...args]);
    const child = makeFakeChild();
    const answer = commands.length === 1 ? input.step : (input.probe ?? REFUSED);
    scriptChildClose(child, answer);
    return child as unknown as ReturnType<SpawnFn>;
  };
  const copy = project(input, scripts);
  const windows: Partial<VerificationDeps> = {
    stepWorkspace: () => copy.info,
    networkEnforcement: "inherit",
    enforcedNetworkAvailable: false,
    windowsWorkbenchHost: () => true,
  };
  const platform = input.platform ?? "win32";
  const onWindowsScriptProbe = (outcome: string, durationMs: number): void => {
    expect(durationMs).toBeGreaterThanOrEqual(0);
    probed.push(outcome);
  };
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
      ...(input.unrecorded === true ? {} : { onWindowsScriptProbe }),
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
      "a package with a scope",
      { stdout: "\n> @demo/app@1.0.0 test:unit\n> npm run unit\n\n", exitCode: 1 },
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

  it("asks for the launcher of a tool of the project itself", async () => {
    const { report, commands } = await check({
      script: "vitest run",
      tools: ["vitest"],
      step: { stdout: HEADER("vitest run"), exitCode: 1 },
    });
    expect(report.results[0]?.detail).toBe(WINDOWS_SCRIPT_REFUSAL);
    // The project's own launcher, without running the tool and without writing anything.
    expect(commands[1]?.at(-1)).toBe(
      "echo KEIKO_SHELL_OK&set NODE_OPTIONS=--keiko-script-probe&call vitest",
    );
  });

  // Without Keiko's own sandbox npm is `npm.cmd`, and cmd.exe carries no argument with a `%`.
  it.each([
    ["npm", "npm run unit"],
    ["a tool", "vitest run"],
  ])("asks for %s in a way npm.cmd can carry", async (_name, script) => {
    const step = { stdout: HEADER(script), exitCode: 1 };
    const { commands } = await check({ script, tools: ["vitest"], step });
    const [, ...args] = commands[1] ?? [];
    expect(args).toContain("exec");
    const carried = buildWindowsShellInvocation(String.raw`C:\tools\npm.cmd`, args, {
      platform: "win32",
      env: { SystemRoot: String.raw`C:\Windows` },
    });
    expect(carried.windowsVerbatimArguments).toBe(true);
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
    // cmd.exe goes on after these, so what ended with 1 can be the check behind them.
    ["goes on after a refused file (||)", { stdout: HEADER("npm run unit || node check.js") }],
    ["goes on after a refused file (&)", { stdout: HEADER("npm run unit & node check.js") }],
    ["hands on to another command (|)", { stdout: HEADER("npm run unit | node check.js") }],
    [
      "goes on in the script that started the last one",
      { stdout: HEADER("npm run a || node check.js") + HEADER("npm run unit") },
    ],
    ["printed two quoted lines itself", { stdout: `${HEADER("node --test")}> a = 1;\n> npm x\n` }],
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
      "the launcher ran and reached Node.js",
      {
        ...REFUSED,
        stderr: "node: --keiko-script-probe is not allowed in NODE_OPTIONS\r\n",
        exitCode: 9,
      },
      "ran",
    ],
    // The question itself could not be asked: nothing is known, so the check stays a failed one.
    [
      "the shell could not find the script file",
      { ...REFUSED, stderr: "'npm' is not recognized as an internal or external command\r\n" },
      "inconclusive",
    ],
    ["the question ended in another way", { ...REFUSED, exitCode: 3 }, "inconclusive"],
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

  it("is never called refused when npm itself is broken in the same way", async () => {
    const step = { ...SILENT, stderr: BROKEN_NPM };
    const { report, probed } = await check({ step, probe: { ...REFUSED, stderr: BROKEN_NPM } });
    expect(report.results[0]?.detail).toBeUndefined();
    expect(probed).toEqual(["ran"]);
  });

  it("is never called refused when a test itself ended with 1 and no text", async () => {
    const { report, probed } = await check({
      script: "vitest run",
      tools: ["vitest"],
      step: { stdout: HEADER("vitest run"), exitCode: 1 },
      // Measured with Node.js 26: the tool's launcher starts, so Node.js answers.
      probe: {
        ...REFUSED,
        stderr: "node: --keiko-script-probe is not allowed in NODE_OPTIONS\r\n",
        exitCode: 9,
      },
    });
    expect(report.results[0]).toMatchObject({ status: "failed", exitCode: 1 });
    expect(report.results[0]?.detail).toBeUndefined();
    expect(probed).toEqual(["ran"]);
  });

  it("is not asked about by a caller that does not record the answer", async () => {
    const { report, commands } = await check({ step: SILENT, unrecorded: true });
    expect(report.results[0]?.detail).toBeUndefined();
    expect(commands).toHaveLength(1);
  });

  it("is not asked about when its launcher starts no Node.js, so no other program is started", async () => {
    const step = { stdout: HEADER("native run"), exitCode: 1 };
    const { report, commands } = await check({
      step,
      tools: ["native"],
      launcher: '"%dp0%\\n.exe" %*',
    });
    expect(report.results[0]?.detail).toBeUndefined();
    expect(commands).toHaveLength(1);
  });

  it.each([
    ["sets NODE_OPTIONS itself", { launcher: `@SET NODE_OPTIONS=--x\r\n${LAUNCHER("vitest")}` }],
    ["lies behind a program of that name", { files: ["node_modules/.bin/vitest.exe"] }],
    ["lies behind a script file of the project", { files: ["vitest.bat"] }],
    ["lies behind a program text of the project", { files: ["vitest.js"] }],
  ] as const)("is not asked about when its launcher %s", async (_name, extra) => {
    const step = { stdout: HEADER("vitest run"), exitCode: 1 };
    const { commands } = await check({ script: "vitest run", step, tools: ["vitest"], ...extra });
    expect(commands).toHaveLength(1);
  });

  it("records that its launcher could not be read", async () => {
    const step = { stdout: HEADER("vitest run"), exitCode: 1 };
    // A folder of that name exists and cannot be read as a file.
    const files = ["node_modules/.bin/vitest.cmd/x"];
    const { report, commands, probed } = await check({ script: "vitest run", step, files });
    expect(report.results[0]?.detail).toBeUndefined();
    expect(commands).toHaveLength(1);
    expect(probed).toEqual(["inconclusive"]);
  });

  it("is asked about on Windows only", async () => {
    const { report, commands } = await check({ step: SILENT, platform: "linux" });
    expect(report.results[0]?.status).toBe("failed");
    expect(commands).toHaveLength(1);
  });
});

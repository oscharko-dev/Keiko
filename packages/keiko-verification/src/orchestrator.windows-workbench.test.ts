import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
// The server owns the Windows helper decision. The verifier still checks every script approval
// against the copy the command receives, including after the command's Windows capacity wait.
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  WindowsStepSupervisor,
  WindowsStepSupervisorCopy,
} from "@oscharko-dev/keiko-contracts";
import {
  encodeControlPacket,
  RESPONSE_HEADER_BYTES,
} from "@oscharko-dev/keiko-contracts/runtime/native-runtime-wire";
import { CommandDeniedError, type SpawnFn } from "@oscharko-dev/keiko-tools";
import { WindowsStepUnavailableError } from "@oscharko-dev/keiko-tools/internal/exec";
import {
  fakeMonitor,
  makeFakeChild,
  makeWorkspace,
  recordingSpawn,
  scriptChildClose,
} from "./_support.js";
import { detectScripts, scriptTableDigest } from "./detect.js";
import { planMavenSteps } from "./maven.js";
import {
  runVerification,
  SCRIPTS_CHANGED_DENIAL_PREFIX,
  type VerificationDeps,
} from "./orchestrator.js";
import { buildVerificationPlan, planDirectTargetedTests } from "./plan.js";
import { DEFAULT_VERIFICATION_LIMITS, type VerificationReport } from "./types.js";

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

function withSupervisor(
  deps: VerificationDeps,
  windowsStepSupervisor: WindowsStepSupervisor,
  select: NonNullable<VerificationDeps["windowsWorkbenchFallback"]>["select"],
  admit = (): boolean => true,
): VerificationDeps {
  return {
    ...deps,
    requireApprovedScripts: true,
    networkEnforcement: "enforce-or-fail-closed",
    enforcedNetworkAvailable: true,
    sandboxAvailability: { ...noBackend, windowsAppContainer: true },
    windowsWorkbenchHost: undefined,
    windowsWorkbenchFallback: { admit, select },
    windowsStepSupervisor,
  };
}

function afterProbe(
  deps: VerificationDeps,
  prepare: () => Promise<never>,
  select = vi.fn(),
  admit = (): boolean => true,
): VerificationDeps {
  return withSupervisor(
    deps,
    {
      prepare,
      acquire: (): never => {
        throw new Error("unexpected acquisition");
      },
      profile: undefined,
      admitReadRoot: () => undefined,
      readRoots: [],
    },
    select,
    admit,
  );
}

const JDK = String.raw`C:\tools\jdk`;
const SUPERVISOR = String.raw`C:\Temp\keiko-step\keiko-runtime-supervisor.exe`;
const START = encodeControlPacket(1);

type StepCase =
  | "npm"
  | "maven"
  | "policy"
  | "stopped"
  | "stderr"
  | "spawn"
  | "twice"
  | "npm-refused"
  | "nested"
  | "drive"
  | "required-drift"
  | "revoked";

function stepReply(kind: 1 | 2 | 3 | 4, length: number, code = 0): Buffer {
  const frame = Buffer.alloc(RESPONSE_HEADER_BYTES + length);
  frame.write("KRS1");
  frame.writeUInt16LE(1, 4);
  frame.writeUInt16LE(kind, 6);
  frame.writeUInt32LE(length, 8);
  if (kind === 3) frame.writeUInt16LE(code, RESPONSE_HEADER_BYTES);
  if (kind === 2) frame.writeUInt32LE(code, RESPONSE_HEADER_BYTES);
  return frame;
}

// Refuse the actual Java grant before PREPARED. Only a protected step with no such grant can
// reach START. The supervisor exits successfully even when the command it reaped failed.
function answerStep(kind: StepCase, writes: Buffer[], answers: PassThrough): number {
  const packet = Buffer.concat(writes);
  const grants = packet.subarray(RESPONSE_HEADER_BYTES + packet.readUInt32LE(8));
  if (kind === "stopped") return 1;
  if (kind === "policy" || kind === "twice" || kind === "npm-refused" || grants.includes(JDK)) {
    answers.write(stepReply(3, 2, kind === "policy" ? 3 : 8));
    return 1;
  }
  answers.write(stepReply(4, 0));
  if (!writes.at(-1)?.equals(START)) return 1;
  answers.write(Buffer.concat([stepReply(1, 16), stepReply(2, 8, kind === "npm" ? 0 : 1)]));
  return 0;
}

function stepChild(kind: StepCase, writes: Buffer[]): SpawnFn {
  const [stdout, stderr, control, answers] = [
    new PassThrough(),
    new PassThrough(),
    new PassThrough(),
    new PassThrough(),
  ] as const;
  const child = Object.assign(makeFakeChild(), {
    stdout,
    stderr,
    stdio: [null, stdout, stderr, control, answers],
  });
  control.on("data", (chunk: Buffer) => writes.push(chunk));
  queueMicrotask(() => {
    child.emit("spawn");
    const code = answerStep(kind, writes, answers);
    const pipes = [stdout, stderr, answers];
    let remaining = pipes.length;
    for (const stream of pipes) {
      stream.once("end", () => {
        if (--remaining === 0) child.emit("close", code, null);
      });
    }
    stdout.end();
    stderr.end(kind === "stderr" ? "ACL cleanup failed" : "");
    answers.end();
  });
  return recordingSpawn(child).fn;
}

class WorkbenchSupervisor implements WindowsStepSupervisor {
  readonly readRoots: string[] = [JDK];
  readonly toolchainHomes: Record<string, string> = { JAVA_HOME: JDK };
  readonly binding = vi.fn();
  readonly profile = String.raw`C:\Users\dev`;
  readonly admitReadRoot = (directory: string): string => directory;
  readonly omittedToolchainRoots = vi.fn<(count: number) => void>();
  readonly refused = vi.fn<WindowsStepSupervisorCopy["refused"]>();
  readonly grants: (readonly string[])[] = [];
  readonly packets: Buffer[][] = [];
  readonly select = vi.fn<NonNullable<VerificationDeps["windowsWorkbenchFallback"]>["select"]>();

  readonly kind: StepCase;

  constructor(kind: StepCase) {
    this.kind = kind;
    if (kind === "nested") {
      const child = JDK + "\\more";
      this.readRoots.push(child);
      this.toolchainHomes.MAVEN_HOME = child;
      this.toolchainHomes.M2_HOME = child;
    }
  }

  readonly hostAdmission = vi.fn(() => false);

  readonly acquire = (granted: readonly string[]): WindowsStepSupervisorCopy => {
    this.grants.push(granted);
    let released = false;
    const copy = {
      path: SUPERVISOR,
      drives: granted.map((root, index) => ({ root, drive: "KLMN".charAt(index) + ":" })),
      release: (): void => {
        released = true;
      },
      drivesReleased: (): boolean => released && this.kind !== "drive",
      refused: this.refused,
    };
    return copy;
  };

  readonly spawn = vi.fn<SpawnFn>((...args) => {
    if (args[0] !== SUPERVISOR) throw new Error("Unexpected host command");
    if (this.kind === "spawn" && this.packets.length === 1)
      throw Object.assign(new Error("Cannot create supervisor"), {
        code: "EACCES",
        syscall: "spawn",
      });
    if (this.packets.length >= 2) throw new Error("Unexpected further supervisor");
    const writes: Buffer[] = [];
    this.packets.push(writes);
    return stepChild(this.kind, writes)(...args);
  });
}

async function protectedCheck(
  supervisor: WorkbenchSupervisor,
  attempts: number,
): Promise<VerificationReport> {
  const { deps, copy, plan } = fixture();
  const npm = supervisor.kind === "npm" || supervisor.kind === "npm-refused";
  if (!npm) {
    for (const root of [deps.workspace.root, copy.root]) {
      rmSync(join(root, "package.json"));
      writeFileSync(join(root, "pom.xml"), "<project/>");
    }
  }
  const steps = npm ? plan.steps : planMavenSteps(["test"], DEFAULT_VERIFICATION_LIMITS, {});
  const report = await runVerification(
    { ...plan, steps },
    {
      ...withSupervisor(deps, supervisor, supervisor.select, supervisor.hostAdmission),
      windowsWorkbenchNarrow: () => supervisor.kind !== "revoked" || supervisor.grants.length === 0,
      approvedScriptsDigest: npm ? deps.approvedScriptsDigest : undefined,
      spawn: supervisor.spawn,
      onScriptBinding: supervisor.binding,
      processEnv: { ...deps.processEnv, JAVA_HOME: JDK },
      resolveExecutable: (name) =>
        supervisor.kind === "required-drift" && supervisor.grants.length > 0
          ? String.raw`C:\changed\bin\mvn.cmd`
          : name === "mvn"
            ? String.raw`C:\tools\maven\bin\mvn.cmd`
            : String.raw`C:\tools\node\npm.cmd`,
    },
  );
  expect(supervisor.select).not.toHaveBeenCalled();
  expect(supervisor.spawn).toHaveBeenCalledTimes(attempts);
  for (const [command, args, options] of supervisor.spawn.mock.calls) {
    expect(command).toBe(SUPERVISOR);
    expect(args).toEqual(["--step-supervised-v2"]);
    expect(options).toMatchObject({ cwd: realpathSync(copy.root), env: {}, shell: false });
  }
  return report;
}

function expectNarrowedMaven(
  supervisor: WorkbenchSupervisor,
  controls: Buffer[],
  report: VerificationReport,
): void {
  expect(supervisor.grants[0]).toContain(JDK);
  expect(controls[0]?.includes("JAVA_HOME")).toBe(true);
  expect(controls[0]?.includes(START)).toBe(false);
  expect(supervisor.refused).toHaveBeenCalledExactlyOnceWith(8, false);
  expect(supervisor.omittedToolchainRoots).toHaveBeenCalledExactlyOnceWith(1);
  expect(report.results[0]?.detail).toContain("Java folder");
  expect(report.results[0]?.detail).toContain("JAVA_HOME");
}

describe("Windows Workbench toolchain grants through runVerification", () => {
  it("checks live Workbench authority again before narrowing after code 8", async () => {
    const supervisor = new WorkbenchSupervisor("revoked");
    const report = await protectedCheck(supervisor, 1);
    expect(report.results[0]?.status).toBe("denied");
    expect(supervisor.grants).toHaveLength(1);
  });

  it("charges the refusal and the cleanup against the one Maven deadline", async () => {
    let now = 0;
    const clock = vi.spyOn(globalThis.performance, "now").mockImplementation(() => now);
    try {
      const supervisor = new WorkbenchSupervisor("maven");
      supervisor.omittedToolchainRoots.mockImplementation(() => {
        now += DEFAULT_VERIFICATION_LIMITS.wallTimeMs;
      });
      const report = await protectedCheck(supervisor, 1);
      expect(report.results[0]?.status).toBe("timed-out");
    } finally {
      clock.mockRestore();
    }
  });

  it("does not claim script execution on a required grant refusal", async () => {
    const supervisor = new WorkbenchSupervisor("npm-refused");
    const report = await protectedCheck(supervisor, 1);
    expect(report.results[0]?.status).toBe("denied");
    expect(report.results[0]?.detail).toContain("required folder access");
    expect(supervisor.binding).not.toHaveBeenCalled();
  });

  it("omits nested optional homes together, including aliases, while retaining mandatory roots", async () => {
    const supervisor = new WorkbenchSupervisor("nested");
    const report = await protectedCheck(supervisor, 2);
    expect(report.results[0]?.detail).toMatch(/JAVA_HOME.*MAVEN_HOME.*M2_HOME/u);
    expect(supervisor.omittedToolchainRoots).toHaveBeenCalledExactlyOnceWith(2);
    expect(supervisor.grants[1]).toEqual(supervisor.grants[0]?.slice(0, 2));
  });

  it.each(["drive", "required-drift"] as const)("cannot narrow on %s", async (kind) => {
    const supervisor = new WorkbenchSupervisor(kind);
    const report = await protectedCheck(supervisor, 1);
    expect(report.results[0]?.status).toBe("denied");
    expect(report.results[0]?.detail).toContain(
      kind === "drive" ? "drive letters" : "folders changed",
    );
  });

  it.each(["npm", "maven"] as const)(
    "runs %s once without the Java grant, still isolated",
    async (kind) => {
      const supervisor = new WorkbenchSupervisor(kind);
      const npm = kind === "npm";
      const report = await protectedCheck(supervisor, npm ? 1 : 2);
      const status = npm ? "passed" : "failed";
      expect(report.overallStatus).toBe(status);
      expect(report.results).toMatchObject([{ status, exitCode: npm ? 0 : 1 }]);
      expect(report.results[0]?.appliedLimits).toContainEqual(
        expect.objectContaining({ dimension: "network", enforced: true, limit: "none" }),
      );
      const controls = supervisor.packets.map((writes) => Buffer.concat(writes));
      const final = controls.at(-1);
      if (!final) throw new Error("Missing step packet");
      expect(final.includes(START)).toBe(true);
      expect(final.includes(npm ? "npm.cmd" : "mvn.cmd")).toBe(true);
      expect(final.includes("JAVA_HOME")).toBe(false);
      expect(final.includes(JDK)).toBe(false);
      expect(supervisor.grants.at(-1)).not.toContain(JDK);
      if (!npm) expectNarrowedMaven(supervisor, controls, report);
      expect(supervisor.hostAdmission).not.toHaveBeenCalled();
    },
  );

  it.each(["policy", "stopped", "stderr", "spawn", "twice"] as const)(
    "never issues START or selects the host after %s",
    async (kind) => {
      const supervisor = new WorkbenchSupervisor(kind);
      const report = await protectedCheck(supervisor, kind === "spawn" || kind === "twice" ? 2 : 1);
      expect(report.results).toMatchObject([{ status: "denied", exitCode: null }]);
      for (const writes of supervisor.packets)
        expect(Buffer.concat(writes).includes(START)).toBe(false);
      if (kind === "stderr") expect(report.results[0]?.detail).toMatch(/revoke/iu);
      if (kind === "twice") {
        expect(report.results[0]?.detail).toContain("JAVA_HOME");
        expect(report.results[0]?.detail).toContain("required folder access");
        expect(report.results[0]?.detail).not.toContain(JDK);
      }
    },
  );
});

describe("Windows Workbench after a successful supervisor probe", () => {
  it.each(["missing", "policy-refused", "spawn-refused"] as const)(
    "reselects the private host once for %s and preserves the actual command result",
    async (reason) => {
      const { deps, copy, plan, rec, outcomes } = fixture(1);
      const prepare = vi.fn(() => Promise.reject(new WindowsStepUnavailableError("npm", reason)));
      const select = vi.fn();
      const report = await runVerification(plan, afterProbe(deps, prepare, select));
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(select).toHaveBeenCalledExactlyOnceWith(reason);
      expect(rec.calls()).toHaveLength(1);
      expect(rec.calls()[0]).toMatchObject({
        command: String.raw`C:\tools\npm.exe`,
        args: ["test"],
        options: { cwd: realpathSync(copy.root), env: { npm_config_offline: "true" } },
      });
      expect(report.results[0]).toMatchObject({ status: "failed", exitCode: 1 });
      expect(report.results[0]?.appliedLimits).toContainEqual(
        expect.objectContaining({ dimension: "network", enforced: false, limit: "inherit" }),
      );
      expect(outcomes).toEqual(["fenced-windows"]);
    },
  );

  it("keeps earlier outcomes and the chosen host for later steps", async () => {
    const { deps, plan } = fixture();
    const prepare = vi
      .fn(() => Promise.reject(new WindowsStepUnavailableError("npm", "spawn-refused")))
      .mockRejectedValueOnce(new CommandDeniedError("unrelated denial", "npm"));
    const select = vi.fn();
    const spawn: NonNullable<VerificationDeps["spawn"]> = (...args) => {
      const rec = recordingSpawn();
      scriptChildClose(rec.child, { exitCode: 0 });
      return rec.fn(...args);
    };
    const host = vi.fn(spawn);
    const report = await runVerification(
      { ...plan, steps: [...plan.steps, ...plan.steps, ...plan.steps] },
      afterProbe({ ...deps, spawn: host }, prepare, select),
    );
    expect(report.results.map((step) => step.status)).toEqual(["denied", "passed", "passed"]);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(select).toHaveBeenCalledTimes(1);
    expect(host).toHaveBeenCalledTimes(2);
  });

  it.each(["ambiguous", "expired", "changed", "cancelled", "other profile"] as const)(
    "never starts a host command on %s",
    async (kind) => {
      const { deps, copy, plan, rec } = fixture();
      const controller = new AbortController();
      const prepare = vi.fn(() => {
        if (kind === "ambiguous")
          return Promise.reject(Object.assign(new Error(), { code: "ENOENT" }));
        if (kind === "cancelled") controller.abort();
        if (kind === "changed") copy.writeFile("package.json", JSON.stringify({ scripts: {} }));
        return Promise.reject(new WindowsStepUnavailableError("npm", "spawn-refused"));
      });
      const select = vi.fn();
      const candidate = afterProbe(deps, prepare, select, () => kind !== "expired");
      const report = await runVerification(plan, {
        ...candidate,
        signal: controller.signal,
        windowsWorkbenchFallback:
          kind === "other profile" ? undefined : candidate.windowsWorkbenchFallback,
      });
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(rec.calls()).toHaveLength(0);
      if (kind === "changed")
        expect(report.results[0]?.detail).toContain(SCRIPTS_CHANGED_DENIAL_PREFIX);
      else expect(select).not.toHaveBeenCalled();
    },
  );

  it("charges the failed admission and host selection against the same deadline", async () => {
    const { deps, plan, rec } = fixture();
    let now = 0;
    const clock = vi.spyOn(globalThis.performance, "now").mockImplementation(() => now);
    try {
      const limit = DEFAULT_VERIFICATION_LIMITS.wallTimeMs;
      const prepare = (): Promise<never> => {
        now += limit - 1;
        return Promise.reject(new WindowsStepUnavailableError("npm", "missing"));
      };
      const select = vi.fn(() => {
        now += 1;
      });
      const report = await runVerification(plan, afterProbe(deps, prepare, select));
      expect(select).toHaveBeenCalledTimes(1);
      expect(report.results[0]?.status).toBe("timed-out");
      expect(rec.calls()).toHaveLength(0);
    } finally {
      clock.mockRestore();
    }
  });
});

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

  it("binds the private script through the copy filesystem after preparation", async () => {
    const { plan, deps, rec } = fixture();
    const sourceFs = { ...nodeWorkspaceFs, realPath: vi.fn(() => deps.workspace.root) };
    const report = await runVerification(plan, { ...deps, fs: sourceFs, stepFs: nodeWorkspaceFs });
    expect(report.results[0]?.status).toBe("passed");
    expect(rec.calls()).toHaveLength(1);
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

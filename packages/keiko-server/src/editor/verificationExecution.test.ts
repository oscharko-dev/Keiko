import { allowUnguardedForTest } from "../test-support/unguarded-choice.js";
import {
  answerUnguardedChoice,
  openUnguardedCheckQuestion,
  resetUnguardedChoice,
  unguardedCheckBegun,
} from "../coding-runtime/unguardedRunChoice.js";
// Issue #2215 fix-up (Epic #2092) — the single governed spawn boundary (executeVerificationEnforced
// composed with probeNetworkIsolation) had ZERO test coverage from any test exercising the editor
// verification runner, routes, or agent route: every one of those injects a fully fake execution
// port (verificationRunner.test.ts, agentVerificationBoundary.test.ts, etc.), so a regression that
// wired executeVerificationEnforced to a hardcoded `enforcedNetworkAvailable: true` (ignoring the real
// probe) would leave that whole suite green. This file exercises the REAL function with a REAL plan
// built the same way verificationRunner.ts builds one (detectScripts + buildVerificationPlan against
// a real package.json) — no injected execution port — mirroring postApplyVerification.test.ts's
// host-adaptive proof pattern (self-documents rather than skips either branch): on a host with an
// enforcing sandbox backend the step actually runs under network:"none"; on a host without one it
// fails closed and NEVER spawns, and the report never claims enforcement it did not actually apply.

import { mkdtemp, rm, realpath, writeFile, readFile, access, mkdir } from "node:fs/promises";
import { execFileSync, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { lstatSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as engines from "../runtime/containerEngineDetector.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VerificationReport } from "@oscharko-dev/keiko-contracts";
import { detectWorkspaceAt } from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import {
  buildVerificationPlan,
  type VerificationPlan,
  DEFAULT_VERIFICATION_LIMITS,
  detectScripts,
  planDirectTargetedTests,
  scriptTableDigest,
} from "@oscharko-dev/keiko-verification";
import {
  WINDOWS_PROGRAM_VERDICT_MS,
  probeWindowsProgram,
  type WindowsLaunchProbeOutcome,
} from "../coding-runtime/windowsProgramProbe.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import * as tools from "@oscharko-dev/keiko-tools";
import { windowsStepRefusal } from "@oscharko-dev/keiko-tools/internal/exec";
import { CONTAINER_ENGINE_QUESTIONS, localDockerEngineAnswer } from "@oscharko-dev/keiko-tools";
import * as sandbox from "@oscharko-dev/keiko-sandbox";
import type { WindowsStepSupervisor } from "@oscharko-dev/keiko-contracts";
import type { ServerDiagnosticRecord } from "../diagnostics-log.js";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import {
  executeVerificationEnforced,
  probeNetworkIsolation,
  probeNetworkIsolationServed,
  verificationDependencyFailureHandler,
  verificationTerminationHandler,
  type NetworkIsolationProbe,
  planIsolationProbe,
  probedStepRunDeps,
  timedNetworkIsolationProbe,
  type ExecuteVerificationArgs,
} from "./verificationExecution.js";

// The person allowed checks without the Windows sandbox, unless a test asks first.
beforeEach(() => {
  allowUnguardedForTest("check");
});

function silentChild(): EventEmitter & {
  readonly stdout: PassThrough;
  readonly unref: () => void;
} {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  return Object.assign(new EventEmitter(), {
    pid: 123,
    stdin,
    stdout,
    stderr,
    stdio: [stdin, stdout, stderr],
    kill: (): boolean => true,
    unref: (): void => undefined,
  });
}

function note(message: string): void {
  process.stderr.write(`${message}\n`);
}

function listenOn(server: NetServer, path: string): Promise<void> {
  return new Promise((resolve) => {
    server.listen(path, resolve);
  });
}

function closeServer(server: NetServer): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

/** A socket file whose process exited without closing it: the file stays, nobody serves it. */
function leaveStaleSocket(socket: string): void {
  const listener =
    "require('node:net').createServer().listen(process.argv.at(-1), () => process.exit(0));";
  const result = spawnSync(process.execPath, ["-e", listener, socket], { timeout: 10_000 });
  if (result.status !== 0 || !lstatSync(socket).isSocket()) {
    throw new Error("fixture-precondition-stale-socket");
  }
}

async function proveOutsideWriteWithoutConfinement(root: string, outside: string): Promise<void> {
  expect(() => execFileSync(process.execPath, ["verify.cjs"], { cwd: root })).toThrow();
  expect(await readFile(outside, "utf8")).toBe("escaped");
  await writeFile(outside, "unchanged", "utf8");
  await rm(join(root, "inside.txt"));
}

const PACKAGE_JSON = JSON.stringify({
  name: "fixture",
  scripts: { typecheck: 'node -e "process.exit(0)"' },
});

// The enforcing backend is real: the step genuinely spawned and finished under network:"none".
function assertRanUnderEnforcedIsolation(report: VerificationReport): void {
  const result = report.results[0];
  const networkLimit = result?.appliedLimits.find((limit) => limit.dimension === "network");
  expect(result?.status).toBe("passed");
  expect(result?.exitCode).toBe(0);
  expect(networkLimit?.enforced).toBe(true);
}

// Fail-closed: denied BEFORE any spawn (exitCode null, zero duration), never an optimistic
// "ran anyway" result, and the report never asserts network enforcement it did not apply.
function assertFailedClosedWithoutSpawning(
  report: VerificationReport,
  probe: NetworkIsolationProbe,
): void {
  note(
    `[2215-spawn-boundary] no enforcing network backend on this host (backend=${probe.backend}); ` +
      "verification fails closed by construction — this IS the proof, not a skip.",
  );
  const result = report.results[0];
  const networkLimit = result?.appliedLimits.find((limit) => limit.dimension === "network");
  expect(result?.status).toBe("denied");
  expect(result?.exitCode).toBeNull();
  expect(result?.durationMs).toBe(0);
  expect(result?.detail).toContain("no enforcing sandbox backend");
  expect(networkLimit?.enforced).toBe(false);
}

describe("executeVerificationEnforced — the real governed spawn boundary", () => {
  it("runs the exact Node native test target under enforced isolation when available", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-node-test-exec-")));
    try {
      await writeFile(
        join(root, "package.json"),
        JSON.stringify({ name: "node-test-fixture", scripts: { test: "node --test" } }),
        "utf8",
      );
      await writeFile(
        join(root, "average.test.js"),
        'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("average", () => assert.equal((2 + 4) / 2, 3));\n',
        "utf8",
      );
      const workspace = detectWorkspaceAt(root);
      expect(workspace.testFramework).toBe("node-test");
      const plan = {
        workspaceRoot: root,
        steps: planDirectTargetedTests(workspace, ["average.test.js"]),
      };
      expect(plan.steps).toHaveLength(1);

      const { report, probe } = await executeVerificationEnforced({
        plan,
        workspace,
        signal: new AbortController().signal,
      });
      if (probe.available) {
        assertRanUnderEnforcedIsolation(report);
      } else {
        assertFailedClosedWithoutSpawning(report, probe);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("runs a real discovered script under enforced isolation when available, or fails closed without spawning when not — never claiming enforcement it did not apply", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-verify-exec-")));
    try {
      await writeFile(join(root, "package.json"), PACKAGE_JSON, "utf8");
      const workspace = detectWorkspaceAt(root);
      const catalog = detectScripts(workspace);
      const plan = buildVerificationPlan(workspace, catalog, { only: ["typecheck"] });
      expect(plan.steps).toHaveLength(1);

      const { report, probe } = await executeVerificationEnforced({
        plan,
        workspace,
        signal: new AbortController().signal,
        approvedScriptsDigest: scriptTableDigest(catalog.scripts),
      });
      expect(report.results).toHaveLength(1);
      if (probe.available) {
        assertRanUnderEnforcedIsolation(report);
      } else {
        assertFailedClosedWithoutSpawning(report, probe);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("allows workspace writes while refusing a repository script's outside write", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-verify-contained-")));
    const outsideParent = await realpath(await mkdtemp(join(tmpdir(), "keiko-verify-outside-")));
    // A bare /tmp filename can refer to writable private sandbox scratch rather than the host
    // sentinel. Its separate parent is not mounted, so this path tests the actual host object.
    const outside = join(outsideParent, "outside.txt");
    await writeFile(outside, "unchanged", "utf8");
    try {
      await writeFile(
        join(root, "package.json"),
        JSON.stringify({ name: "contained-fixture", scripts: { typecheck: "node verify.cjs" } }),
        "utf8",
      );
      await writeFile(
        join(root, "verify.cjs"),
        `const fs = require("node:fs"); fs.writeFileSync("inside.txt", "allowed"); let blocked = false; try { fs.writeFileSync(${JSON.stringify(outside)}, "escaped"); } catch { blocked = true; } if (!blocked) process.exit(2);`,
        "utf8",
      );
      await proveOutsideWriteWithoutConfinement(root, outside);
      const workspace = detectWorkspaceAt(root);
      const plan = buildVerificationPlan(workspace, detectScripts(workspace), {
        only: ["typecheck"],
      });
      const { report, probe } = await executeVerificationEnforced({
        plan,
        workspace,
        signal: new AbortController().signal,
        approvedScriptsDigest: scriptTableDigest(detectScripts(workspace).scripts),
      });
      expect(await readFile(outside, "utf8")).toBe("unchanged");
      if (probe.available) {
        assertRanUnderEnforcedIsolation(report);
        expect(await readFile(join(root, "inside.txt"), "utf8")).toBe("allowed");
      } else {
        assertFailedClosedWithoutSpawning(report, probe);
        await expect(access(join(root, "inside.txt"))).rejects.toThrow();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outsideParent, { recursive: true, force: true });
    }
  }, 30_000);

  it("observes a malformed local Docker configuration without customer fields or spawning", async () => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), "keiko-docker-probe-")));
    const root = join(parent, "workspace");
    const directory = join(parent, "configuration");
    const records: ServerDiagnosticRecord[] = [];
    const availability = vi.spyOn(sandbox, "probeBackends").mockReturnValue({
      bubblewrap: false,
      unshare: false,
      seatbelt: false,
      docker: true,
      podman: false,
    });
    try {
      await mkdir(root);
      await mkdir(directory);
      await writeFile(
        join(directory, "config.json"),
        "customer-configuration-sentinel-invalid-json",
      );
      vi.stubEnv("DOCKER_CONFIG", directory);
      vi.stubEnv("DOCKER_CONTEXT", "");
      vi.stubEnv("DOCKER_HOST", "");
      const probe = probeNetworkIsolation(
        root,
        {
          record: (record): void => {
            records.push(record);
          },
        },
        "docker-probe-correlation-1",
      );
      expect(probe).toEqual({ available: false, backend: "container-docker" });
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        operation: "verification.isolation-probe",
        source: "verification.isolation-probe.local-docker",
        correlationId: "docker-probe-correlation-1",
      });
      expect(JSON.stringify(records)).not.toContain("customer-configuration-sentinel");
      expect(JSON.stringify(records)).not.toContain(parent);
    } finally {
      availability.mockRestore();
      vi.unstubAllEnvs();
      await rm(parent, { recursive: true, force: true });
    }
  });

  // #4519: a Docker that crashed or was stopped can leave its socket file behind. The file still
  // stats as a socket, so the probe read a stopped engine as an enforcing backend and the step then
  // failed inside the Docker client as if the project's own check had failed.
  it.skipIf(process.platform === "win32")(
    "reads a leftover Docker socket as unavailable and an engine that answers its ping as available (#4519)",
    async () => {
      const parent = await realpath(await mkdtemp(join(tmpdir(), "keiko-docker-served-")));
      const root = join(parent, "workspace");
      const stale = join(parent, "stale.sock");
      const live = join(parent, "live.sock");
      const engine = createHttpServer((request, response) => {
        response.statusCode = request.url === "/_ping" ? 200 : 404;
        response.end("OK");
      });
      const availability = vi.spyOn(sandbox, "probeBackends").mockReturnValue({
        bubblewrap: false,
        unshare: false,
        seatbelt: false,
        docker: true,
        podman: false,
      });
      try {
        await mkdir(root);
        leaveStaleSocket(stale);
        await listenOn(engine, live);
        vi.stubEnv("DOCKER_CONTEXT", "");
        vi.stubEnv("DOCKER_HOST", `unix://${stale}`);
        // The socket file alone still reads as a running engine to the synchronous probe.
        expect(probeNetworkIsolation(root)).toEqual({
          available: true,
          backend: "container-docker",
        });
        expect(await probeNetworkIsolationServed(root)).toEqual({
          available: false,
          backend: "container-docker",
          engine: "refused",
        });
        vi.stubEnv("DOCKER_HOST", `unix://${live}`);
        expect(await probeNetworkIsolationServed(root)).toEqual({
          available: true,
          backend: "container-docker",
          engine: "answered",
        });
      } finally {
        availability.mockRestore();
        vi.unstubAllEnvs();
        await closeServer(engine);
        await rm(parent, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "counts only an engine that answers its ping, never one that is starting or silent (#4519)",
    async () => {
      const parent = await realpath(await mkdtemp(join(tmpdir(), "keiko-docker-ping-")));
      const starting = createHttpServer((_request, response) => {
        response.statusCode = 500;
        response.end();
      });
      const held: Socket[] = [];
      const silent = createServer((socket) => {
        held.push(socket);
      });
      try {
        await listenOn(starting, join(parent, "starting.sock"));
        await listenOn(silent, join(parent, "silent.sock"));
        expect(await localDockerEngineAnswer(`unix://${join(parent, "starting.sock")}`)).toBe(
          "rejected",
        );
        expect(await localDockerEngineAnswer(`unix://${join(parent, "silent.sock")}`, 200)).toBe(
          "unanswered",
        );
        expect(await localDockerEngineAnswer(`unix://${join(parent, "missing.sock")}`)).toBe(
          "refused",
        );
        // A named pipe that resolved is already served; a remote endpoint never is.
        expect(await localDockerEngineAnswer("npipe:////./pipe/docker_engine")).toBe("answered");
        expect(await localDockerEngineAnswer("tcp://127.0.0.1:2375")).toBe("refused");
      } finally {
        for (const socket of held) socket.destroy();
        await closeServer(starting);
        await closeServer(silent);
        await rm(parent, { recursive: true, force: true });
      }
    },
  );

  // #4885: a Podman whose machine is stopped was chosen unasked, and the step failed inside its client.
  it.each([
    ["refused", { available: false, backend: "container-podman", engine: "refused" }],
    ["answered", { available: true, backend: "container-podman", engine: "answered" }],
  ] as const)("asks an installed Podman before it is chosen: %s", async (answer, expected) => {
    const availability = vi.spyOn(sandbox, "probeBackends").mockReturnValue({
      bubblewrap: false,
      unshare: false,
      seatbelt: false,
      docker: false,
      podman: true,
    });
    const podman = vi.spyOn(CONTAINER_ENGINE_QUESTIONS, "podman").mockResolvedValue(answer);
    try {
      expect(await probeNetworkIsolationServed(process.cwd())).toEqual(expected);
    } finally {
      podman.mockRestore();
      availability.mockRestore();
    }
  });

  it("names the answer of the engine it chose, not of the one it passed over", async () => {
    const availability = vi.spyOn(sandbox, "probeBackends").mockReturnValue({
      bubblewrap: false,
      unshare: false,
      seatbelt: false,
      docker: true,
      podman: true,
    });
    // Docker is asked at its own endpoint: none answers there, whatever this machine runs.
    vi.stubEnv("DOCKER_HOST", "unix:///keiko-no-engine/docker.sock");
    const podman = vi.spyOn(CONTAINER_ENGINE_QUESTIONS, "podman").mockResolvedValue("answered");
    try {
      expect(await probeNetworkIsolationServed(process.cwd())).toEqual({
        available: true,
        backend: "container-podman",
        engine: "answered",
      });
      // Docker is named although Podman serves.
      expect((await timedNetworkIsolationProbe(process.cwd())).passedOverEngines).toEqual([
        "docker",
      ]);
      podman.mockResolvedValue("unanswered");
      expect(await probeNetworkIsolationServed(process.cwd())).toEqual({
        available: false,
        backend: "container-docker",
        engine: "refused",
      });
    } finally {
      vi.unstubAllEnvs();
      podman.mockRestore();
      availability.mockRestore();
    }
  });

  it("probeNetworkIsolation reports a real backend label and availability for this host", () => {
    const probe = probeNetworkIsolation(process.cwd());
    expect(typeof probe.backend).toBe("string");
    expect(probe.backend.length).toBeGreaterThan(0);
    expect(typeof probe.available).toBe("boolean");
  });
});

// F14 (#3873): the isolation probe runs before the report's own clock starts, so its wall time was in
// no number the log carried, and the egress policy the orchestrator ran under was an inline literal
// nothing reported. The execution now hands both back next to the report, so the manager can put
// them on the run's completion line.
describe("executeVerificationEnforced — what the execution reports about its own isolation (F14, #3873)", () => {
  it("measures the probe's own wall time and reports the egress policy the orchestrator ran under", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-verify-probe-time-")));
    const availability = vi.spyOn(sandbox, "probeBackends");
    try {
      await writeFile(join(root, "package.json"), PACKAGE_JSON, "utf8");
      const workspace = detectWorkspaceAt(root);
      const plan = buildVerificationPlan(workspace, detectScripts(workspace), {
        only: ["typecheck"],
      });
      // Only Date is faked: the probe "takes" seven seconds on a clock the test owns, while the rest
      // of the execution (a step denied before any spawn) runs on the real event loop.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_000_000);
      availability.mockImplementation(() => {
        vi.setSystemTime(Date.now() + 7_000);
        return { bubblewrap: false, unshare: false, seatbelt: false, docker: false, podman: false };
      });

      const result = await executeVerificationEnforced({
        plan,
        workspace,
        signal: new AbortController().signal,
      });

      expect(result.probeDurationMs).toBe(7_000);
      expect(result.networkEnforcement).toBe("enforce-or-fail-closed");
      expect(result.probe).toEqual({ available: false, backend: "none" });
      // The policy reported is the one the orchestrator received: with no backend it denied the step
      // before spawning, which only the fail-closed mode does.
      expect(result.report.results[0]?.status).toBe("denied");
    } finally {
      vi.useRealTimers();
      availability.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports a whole, non-negative probe duration on any host", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-verify-probe-whole-")));
    try {
      // No script to run: the step is skipped before any spawn, so the real probe is the only
      // host-dependent part and the test is hermetic on a host with or without a backend.
      await writeFile(join(root, "package.json"), JSON.stringify({ name: "no-scripts" }), "utf8");
      const workspace = detectWorkspaceAt(root);
      const plan = buildVerificationPlan(workspace, detectScripts(workspace), {
        only: ["typecheck"],
      });

      const result = await executeVerificationEnforced({
        plan,
        workspace,
        signal: new AbortController().signal,
      });

      expect(Number.isSafeInteger(result.probeDurationMs)).toBe(true);
      expect(result.probeDurationMs).toBeGreaterThanOrEqual(0);
      expect(result.networkEnforcement).toBe("enforce-or-fail-closed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

// Audit finding: VerificationRunnerManager already tracks a per-run correlationId at both of its
// executePort call sites but never forwarded it into executeVerificationEnforced, so every
// verification termination line was stamped UNKNOWN_CORRELATION_ID even when the run's real id was
// sitting right there. Unit-tested directly (rather than through a real timeout/abort) because
// forcing termination through the real spawn boundary is host-dependent: on a host with no
// enforcing sandbox backend the run denies BEFORE spawning and onTerminated never fires at all.
describe("verificationTerminationHandler — correlation-id wiring for the runCommand evidence seam", () => {
  function captureLog(): {
    events: ServerLogEvent[];
    sink: { write: (e: ServerLogEvent) => void };
  } {
    const events: ServerLogEvent[] = [];
    return { events, sink: { write: (event): void => void events.push(event) } };
  }

  it("carries the caller's own correlationId onto the emitted line instead of downgrading it", () => {
    const log = captureLog();
    const handler = verificationTerminationHandler(log.sink, "verify-run-correlation-9");
    handler({ reason: "abort", childPid: 4242, windowsTreeKill: "not-attempted" });
    expect(log.events).toHaveLength(1);
    expect(log.events[0]?.op).toBe("command.terminated");
    expect(log.events[0]?.correlationId).toBe("verify-run-correlation-9");
  });

  it("falls back to UNKNOWN_CORRELATION_ID only when the caller genuinely has none in scope", () => {
    const log = captureLog();
    const handler = verificationTerminationHandler(log.sink, undefined);
    handler({ reason: "timeout", childPid: 4242, windowsTreeKill: "not-attempted" });
    expect(log.events[0]?.correlationId).toBe(UNKNOWN_CORRELATION_ID);
  });
});

it("records dependency bootstrap failure stages without leaking the error message", () => {
  const diagnostics = { record: vi.fn() };
  verificationDependencyFailureHandler(
    diagnostics,
    "verify-run-correlation-9",
  )({
    stage: "proxy-start",
    error: new Error("private registry credential"),
  });
  expect(diagnostics.record).toHaveBeenCalledWith(
    expect.objectContaining({
      correlationId: "verify-run-correlation-9",
      source: "verification.dependency-bootstrap.proxy-start",
      errorClass: "Error",
    }),
  );
  expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain(
    "private registry credential",
  );
});

it("records the real final targeted-project cause and forwards the same original fault", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-project-guard-")));
  const records: ServerDiagnosticRecord[] = [];
  const failure = new Error(`PRIVATE_PROJECT ${root}`, { cause: new TypeError("PRIVATE_CAUSE") });
  const observed: unknown[] = [];
  const availability = vi.spyOn(sandbox, "probeBackends").mockReturnValue({
    bubblewrap: true,
    unshare: false,
    seatbelt: false,
    docker: false,
    podman: false,
  });
  const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("linux");
  try {
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ devDependencies: { vitest: "4.1.11" } }),
    );
    await mkdir(join(root, "packages/ui/src"), { recursive: true });
    await writeFile(join(root, "packages/ui/package.json"), "{}");
    await writeFile(join(root, "packages/ui/vitest.config.mjs"), "export default {};");
    await writeFile(join(root, "packages/ui/src/a.test.ts"), "");
    const workspace = detectWorkspaceAt(root);
    const plan = {
      workspaceRoot: root,
      steps: planDirectTargetedTests(workspace, ["packages/ui/src/a.test.ts"]),
    };
    const { report } = await executeVerificationEnforced({
      plan,
      workspace,
      signal: new AbortController().signal,
      correlationId: "project-guard-correlation",
      fs: {
        ...nodeWorkspaceFs,
        stat: (path) => {
          if (path === join(root, "packages/ui")) throw failure;
          return nodeWorkspaceFs.stat(path);
        },
      },
      diagnostics: {
        record: (record) => {
          records.push(record);
        },
      },
      onTargetedProjectFailure: (error) => {
        observed.push(error);
      },
    });
    expect(report.results[0]?.status).toBe("failed");
    expect(report.results[0]?.exitCode).toBeNull();
    expect(observed).toEqual([failure]);
    expect(records).toEqual([
      expect.objectContaining({
        operation: "verification.targeted-project",
        source: "verification.targeted-project.guard",
        correlationId: "project-guard-correlation",
        errorClass: "Error",
      }),
    ]);
    expect(JSON.stringify(records)).not.toContain("PRIVATE_");
    expect(JSON.stringify(records)).not.toContain(root);
  } finally {
    availability.mockRestore();
    platform.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

describe("planIsolationProbe (#4496)", () => {
  const NONE = {
    bubblewrap: false,
    unshare: false,
    seatbelt: false,
    docker: false,
    podman: false,
  } as const;
  const cwd = String.raw`C:\work\repo`;
  const STEP_SUPERVISOR: WindowsStepSupervisor = {
    acquire: () => ({
      path: String.raw`C:\Temp\keiko-runtime-supervisor.exe`,
      drives: [],
      release: () => 0,
      refused: () => 0,
    }),
    readRoots: [],
    profile: String.raw`C:\Users\dev`,
    admitReadRoot: (directory) => directory,
  };

  it.each([
    ...[2, 3, 7, 8, 14, 18, 99].map((code) => ({ code, probe: "started" as const })),
    { code: 8, probe: "probe-failed" as const },
  ])(
    "preserves the Workbench target probe refusal $code after $probe without running a step",
    async ({ code, probe }) => {
      const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
      const refusal = new tools.CommandDeniedError(windowsStepRefusal(code), "node");
      const command = vi.spyOn(tools, "runCommand").mockRejectedValue(refusal);
      const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-probe-")));
      const selected = vi.fn();
      try {
        const scripts = { typecheck: "tsc" };
        await writeFile(
          join(root, "package.json"),
          JSON.stringify({ name: "fixture", scripts, dependencies: { "left-pad": "1.0.0" } }),
        );
        const workspace = detectWorkspaceAt(root);
        const plan = buildVerificationPlan(workspace, detectScripts(workspace), {
          only: ["typecheck"],
        });
        const { report } = await executeVerificationEnforced({
          plan,
          workspace,
          signal: new AbortController().signal,
          dependencyBootstrap: "auto",
          approvedScriptsDigest: scriptTableDigest(scripts),
          windowsWorkbenchHost: () => true,
          onWindowsWorkbenchHost: selected,
          isolation: {
            probe: { available: true, backend: "windows-appcontainer" },
            installed: NONE,
            durationMs: 0,
            windowsStep: {
              supervisor: STEP_SUPERVISOR,
              probeWorkbench: () => Promise.resolve(probe),
            },
          },
        });
        expect(command).toHaveBeenCalledOnce();
        expect(selected).not.toHaveBeenCalled();
        expect(report.overallStatus).toBe("failed");
        expect(report.results[0]?.status).toBe("skipped");
        expect(report.dependencies).toMatchObject({
          state: "failed",
          detail: refusal.message,
        });
      } finally {
        command.mockRestore();
        platform.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["probe-silent-exit", "probe-mismatch"] as const)(
    "selects the host without attempting a second supervisor after %s",
    async (outcome) => {
      const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
      const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-probe-step-")));
      const selected = vi.fn();
      const acquire = vi.fn(STEP_SUPERVISOR.acquire);
      try {
        const result = await executeVerificationEnforced({
          plan: { workspaceRoot: root, steps: [] },
          workspace: detectWorkspaceAt(root),
          signal: new AbortController().signal,
          correlationId: "workbench-step",
          windowsWorkbenchHost: () => true,
          onWindowsWorkbenchHost: selected,
          isolation: {
            probe: { available: true, backend: "windows-appcontainer" },
            installed: NONE,
            durationMs: 1,
            windowsStep: {
              supervisor: { ...STEP_SUPERVISOR, acquire },
              probeWorkbench: () => Promise.resolve(outcome),
            },
          },
        });
        expect(selected).toHaveBeenCalledOnce();
        expect(acquire).not.toHaveBeenCalled();
        expect(result.probe).toEqual({ available: false, backend: "none" });
        expect(result.networkEnforcement).toBe("inherit");
      } finally {
        platform.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("asks before a supervisor that stayed silent for its whole minute leads to the host", async () => {
    resetUnguardedChoice();
    const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
    const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-probe-waiting-")));
    const selected = vi.fn();
    const host = vi.fn(() => true);
    const acquire = vi.fn(STEP_SUPERVISOR.acquire);
    try {
      await expect(
        executeVerificationEnforced({
          plan: { workspaceRoot: root, steps: [] },
          workspace: detectWorkspaceAt(root),
          signal: new AbortController().signal,
          windowsWorkbenchHost: host,
          onWindowsWorkbenchHost: selected,
          isolation: {
            probe: { available: true, backend: "windows-appcontainer" },
            installed: NONE,
            durationMs: 1,
            windowsStep: {
              supervisor: { ...STEP_SUPERVISOR, acquire },
              probeWorkbench: () => Promise.resolve("probe-waiting"),
            },
          },
        }),
      ).rejects.toMatchObject({
        code: "VERIFICATION_RUNNER_UNAVAILABLE",
        unprotectedReason: "unanswered",
      });
      expect(selected).not.toHaveBeenCalled();
      expect(host).not.toHaveBeenCalled();
      expect(acquire).not.toHaveBeenCalled();
    } finally {
      platform.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  // Application control can leave its message program open for good: "try again" would never end.
  it("runs on the host after the person's yes while a helper stays silent, and in the sandbox once it answers", async () => {
    const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
    const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-probe-silent-")));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const records: ServerLogEvent[] = [];
    const children: ReturnType<typeof silentChild>[] = [];
    const source = { path: "helper", identity: "never-refused-then-refused" };
    const probe = (signal: AbortSignal): Promise<WindowsLaunchProbeOutcome> =>
      probeWindowsProgram(
        {
          program: "runtime-supervisor",
          spawn: () => {
            const child = silentChild();
            children.push(child);
            return child as unknown as ChildProcessWithoutNullStreams;
          },
          expected: [Buffer.from("answer")],
        },
        signal,
        source,
      );
    const selected = vi.fn();
    const check = (): ReturnType<typeof executeVerificationEnforced> =>
      executeVerificationEnforced({
        plan: { workspaceRoot: root, steps: [] },
        workspace: detectWorkspaceAt(root),
        signal: new AbortController().signal,
        correlationId: "silent-helper",
        activityLog: { write: (event) => void records.push(event) },
        windowsWorkbenchHost: () => true,
        onWindowsWorkbenchHost: selected,
        isolation: {
          probe: { available: true, backend: "windows-appcontainer" },
          installed: NONE,
          durationMs: 1,
          windowsStep: { supervisor: STEP_SUPERVISOR, probeWorkbench: probe },
        },
      });
    const guardLines = (): unknown[] =>
      records
        .filter((line) => line.op === "runtime.process-guard.unavailable")
        .map((line) => line.extra?.reason);
    try {
      // The minute is not over: nothing has run and nothing has gone to the host.
      const first = check();
      await vi.advanceTimersByTimeAsync(WINDOWS_PROGRAM_VERDICT_MS - 1);
      expect(selected).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect((await first).probe).toEqual({ available: false, backend: "none" });
      // Nobody waits for the same silent program twice, and no second one starts beside it.
      await check();
      expect(children).toHaveLength(1);
      expect(selected).toHaveBeenCalledTimes(2);
      expect(guardLines()).toEqual(["probe-waiting", "probe-waiting"]);
      // It answers after all: the next check is back in its boundary.
      children[0]?.stdout.write("answer");
      children[0]?.stdout.end();
      children[0]?.emit("exit", 0);
      children[0]?.emit("close", 0);
      await vi.advanceTimersByTimeAsync(0);
      expect((await check()).probe).toMatchObject({ backend: "windows-appcontainer" });
      expect(selected).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      platform.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["probe-failed"] as const)(
    "keeps Windows isolation after a started supervisor probe returns %s",
    async (outcome) => {
      const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
      const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-probe-step-")));
      const records: ServerLogEvent[] = [];
      const selected = vi.fn();
      try {
        const result = await executeVerificationEnforced({
          plan: { workspaceRoot: root, steps: [] },
          workspace: detectWorkspaceAt(root),
          signal: new AbortController().signal,
          correlationId: "workbench-step",
          activityLog: { write: (event): void => void records.push(event) },
          windowsWorkbenchHost: () => true,
          onWindowsWorkbenchHost: selected,
          isolation: {
            probe: { available: true, backend: "windows-appcontainer" },
            installed: NONE,
            durationMs: 1,
            windowsStep: {
              supervisor: STEP_SUPERVISOR,
              probeWorkbench: () => Promise.resolve(outcome),
            },
          },
        });
        expect(selected).not.toHaveBeenCalled();
        expect(result.probe).toMatchObject({ available: true, backend: "windows-appcontainer" });
        expect(result.networkEnforcement).toBe("enforce-or-fail-closed");
        expect(records.find((event) => event.extra?.state === outcome)).toMatchObject({
          op: "editor.verification.workspace",
          correlationId: "workbench-step",
        });
        expect(records.some((event) => event.op === "runtime.process-guard.unavailable")).toBe(
          false,
        );
      } finally {
        platform.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("keeps a served Docker on Windows even when the supervisor is available", () => {
    expect(
      planIsolationProbe(
        cwd,
        { ...NONE, docker: true, windowsAppContainer: true },
        "win32",
        () => true,
      ),
    ).toEqual({ available: true, backend: "container-docker" });
  });

  it("gives a Windows run whose Docker is not served to the supervisor's step backend", () => {
    expect(
      planIsolationProbe(
        cwd,
        { ...NONE, docker: true, windowsAppContainer: true },
        "win32",
        () => false,
      ),
    ).toEqual({ available: true, backend: "windows-appcontainer" });
  });

  it("prefers Podman over the step backend when Docker is not served", () => {
    expect(
      planIsolationProbe(
        cwd,
        { ...NONE, docker: true, podman: true, windowsAppContainer: true },
        "win32",
        () => false,
      ),
    ).toEqual({ available: true, backend: "container-podman" });
  });

  it("passes the Linux bubblewrap choice to steps without probing Docker", () => {
    const installed = { ...NONE, docker: true, bubblewrap: true };
    const served = vi.fn(() => false);
    const probe = planIsolationProbe("/work/repo", installed, "linux", served);
    expect(probe).toEqual({ available: true, backend: "bubblewrap" });
    expect(served).not.toHaveBeenCalled();
    expect(probedStepRunDeps(probe, undefined, installed)).toEqual({
      enforcedNetworkAvailable: true,
      sandboxAvailability: { ...installed, docker: false },
    });
  });

  it("plans only the final execution root when Docker is unserved", () => {
    const plan = vi.spyOn(sandbox, "planIsolatedRun");
    try {
      const probe = planIsolationProbe(
        "/work/repo",
        { ...NONE, docker: true, podman: true },
        "linux",
        () => false,
      );
      expect(probe).toEqual({ available: true, backend: "container-podman" });
      expect(plan).toHaveBeenCalledOnce();
      expect(plan.mock.calls[0]?.[1].docker).toBe(false);
    } finally {
      plan.mockRestore();
    }
  });

  it("passes the Linux Podman fallback to steps after Docker is unserved", () => {
    const installed = { ...NONE, docker: true, podman: true };
    const served = vi.fn(() => false);
    const probe = planIsolationProbe("/work/repo", installed, "linux", served);
    expect(probe).toEqual({ available: true, backend: "container-podman" });
    expect(served).toHaveBeenCalledOnce();
    expect(probedStepRunDeps(probe, undefined, installed)).toEqual({
      enforcedNetworkAvailable: true,
      sandboxAvailability: { ...installed, docker: false },
    });
  });

  it("refuses a Docker that is not served where no step backend exists, exactly as before", () => {
    expect(planIsolationProbe(cwd, { ...NONE, docker: true }, "win32", () => false)).toEqual({
      available: false,
      backend: "container-docker",
    });
    expect(
      planIsolationProbe("/work/repo", { ...NONE, docker: true }, "darwin", () => false),
    ).toEqual({ available: false, backend: "container-docker" });
    expect(
      planIsolationProbe("/work/repo", { ...NONE, docker: true }, "linux", () => false),
    ).toEqual({ available: false, backend: "container-docker" });
  });

  it("runs on the step backend without any container runtime and refuses without it", () => {
    expect(
      planIsolationProbe(cwd, { ...NONE, windowsAppContainer: true }, "win32", () => false),
    ).toEqual({
      available: true,
      backend: "windows-appcontainer",
    });
    expect(planIsolationProbe(cwd, NONE, "win32", () => false)).toMatchObject({ available: false });
  });

  it("hands the steps the backends the probe planned with, so an unserved Docker never takes them", () => {
    const probe = { available: true, backend: "windows-appcontainer" } as const;
    const installed = { ...NONE, docker: true };
    const deps = probedStepRunDeps(probe, STEP_SUPERVISOR, installed);
    expect(deps.enforcedNetworkAvailable).toBe(true);
    expect(deps.sandboxAvailability).toBeDefined();
    expect(
      sandbox.planIsolatedRun(
        { command: "node", args: [], cwd, network: "none", filesystem: "execution-root" },
        deps.sandboxAvailability ?? installed,
        "win32",
      ).attestation.backend,
    ).toBe("windows-appcontainer");
  });

  it("refuses the run when the supervisor the probe saw is gone when the steps start", () => {
    const probe = { available: true, backend: "windows-appcontainer" } as const;
    // An installed Docker must not take the steps back either.
    expect(probedStepRunDeps(probe, undefined, { ...NONE, docker: true })).toEqual({
      enforcedNetworkAvailable: false,
      sandboxAvailability: { ...NONE, docker: false, podman: false, windowsAppContainer: false },
    });
  });

  // #4878: Docker Desktop installed and not running is a common Mac. Its run goes to Seatbelt with
  // the descendant owner, as on a Mac without a container runtime, never to a skipped check.
  it("gives a Mac run whose Docker is not served to Seatbelt with its descendant owner", () => {
    const mac = { ...NONE, docker: true, seatbelt: true, seatbeltDescendantOwner: true };
    expect(planIsolationProbe("/work/repo", mac, "darwin", () => false)).toEqual({
      available: true,
      backend: "seatbelt",
    });
    expect(planIsolationProbe("/work/repo", mac, "darwin", () => true)).toEqual({
      available: true,
      backend: "container-docker",
    });
    expect(
      planIsolationProbe(
        "/work/repo",
        { ...mac, seatbeltDescendantOwner: false },
        "darwin",
        () => false,
      ),
    ).toEqual({ available: false, backend: "container-docker" });
  });

  it("keeps a Seatbelt run's steps off the unserved Docker and on the host's tree", () => {
    const probe = { available: true, backend: "seatbelt" } as const;
    const installed = { ...NONE, docker: true, seatbelt: true, seatbeltDescendantOwner: true };
    const deps = probedStepRunDeps(probe, undefined, installed);
    expect(deps).toEqual({
      enforcedNetworkAvailable: true,
      sandboxAvailability: { ...installed, docker: false },
      stepsShareHostTree: true,
    });
    expect(
      sandbox.planIsolatedRun(
        {
          command: "node",
          args: [],
          cwd: "/work/repo",
          network: "none",
          filesystem: "execution-root",
        },
        deps.sandboxAvailability ?? installed,
        "darwin",
      ).attestation.backend,
    ).toBe("seatbelt");
    expect(probedStepRunDeps(probe, undefined, { ...installed, docker: false })).toEqual(deps);
    expect(probedStepRunDeps({ available: false, backend: "seatbelt" }, undefined, NONE)).toEqual({
      enforcedNetworkAvailable: false,
      sandboxAvailability: NONE,
    });
  });

  const mac = {
    ...NONE,
    seatbelt: true,
    seatbeltDescendantOwner: true,
    docker: true,
    podman: true,
  };
  const shared = { os: "darwin", cpu: process.arch === "arm64" ? "arm64" : "x64" } as const;

  it("uses the qualified Mac host for a shared tree even with a served Docker and Podman", () => {
    const dockerServed = vi.fn(() => true);
    const probe = planIsolationProbe("/work/repo", mac, "darwin", dockerServed, shared);
    expect(probe).toEqual({ available: true, backend: "seatbelt" });
    expect(dockerServed).not.toHaveBeenCalled();
    const deps = probedStepRunDeps(probe, undefined, mac);
    expect(deps).toEqual({
      enforcedNetworkAvailable: true,
      stepsShareHostTree: true,
      sandboxAvailability: { ...mac, docker: false, podman: false },
    });
    const decision = sandbox.planIsolatedRun(
      {
        command: "node",
        args: [],
        cwd: "/work/repo",
        network: "none",
        filesystem: "execution-root",
      },
      deps.sandboxAvailability ?? mac,
      "darwin",
    );
    expect(decision).toMatchObject({
      kind: "wrapped",
      attestation: { backend: "seatbelt", networkEnforced: true, filesystemEnforced: true },
    });
  });

  it("keeps container selection for an unshared, foreign or unqualified host", () => {
    const served = (): boolean => true;
    const foreign = {
      ...shared,
      cpu: shared.cpu === "arm64" ? ("x64" as const) : ("arm64" as const),
    };
    for (const probe of [
      planIsolationProbe("/work/repo", mac, "darwin", served),
      planIsolationProbe("/work/repo", mac, "darwin", served, foreign),
      planIsolationProbe("/work/repo", mac, "linux", served, shared),
      planIsolationProbe("/work/repo", mac, "darwin", served, { ...shared, os: "linux" }),
      planIsolationProbe("/work/repo", { ...mac, seatbelt: false }, "darwin", served, shared),
      planIsolationProbe(
        "/work/repo",
        { ...mac, seatbeltDescendantOwner: false },
        "darwin",
        served,
        shared,
      ),
    ])
      expect(probe).toEqual({ available: true, backend: "container-docker" });
    expect(
      planIsolationProbe("/work/repo", { ...NONE, seatbelt: true }, "darwin", served, shared),
    ).toEqual({ available: false, backend: "none" });
  });

  it("reuses a recent scan and Docker answer only for the same root and endpoint", async () => {
    const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("darwin");
    const backends = vi.spyOn(sandbox, "probeBackends").mockReturnValue({ ...NONE, docker: true });
    const endpoint = vi.spyOn(sandbox, "resolveLocalDockerEndpoint");
    const ping = vi.spyOn(tools, "localDockerEngineAnswer").mockResolvedValue("answered");
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      endpoint.mockReturnValue({ kind: "available", host: "unix:///first.sock" });
      await timedNetworkIsolationProbe("/first");
      clock.mockReturnValue(50);
      expect((await timedNetworkIsolationProbe("/first")).probe.backend).toBe("container-docker");
      expect(backends).toHaveBeenCalledTimes(1);
      expect(ping).toHaveBeenCalledTimes(1);
      endpoint.mockReturnValue({ kind: "available", host: "unix:///second.sock" });
      await timedNetworkIsolationProbe("/first");
      expect(ping).toHaveBeenLastCalledWith("unix:///second.sock");
      await timedNetworkIsolationProbe("/second");
      expect(backends).toHaveBeenCalledTimes(2);
      expect(ping).toHaveBeenCalledTimes(3);
      clock.mockReturnValue(1050);
      ping.mockResolvedValue("refused");
      expect((await timedNetworkIsolationProbe("/second")).probe.available).toBe(false);
      expect(backends).toHaveBeenCalledTimes(3);
      ping.mockResolvedValue("answered");
      expect((await timedNetworkIsolationProbe("/second")).probe.available).toBe(true);
    } finally {
      clock.mockRestore();
      ping.mockRestore();
      endpoint.mockRestore();
      backends.mockRestore();
      platform.mockRestore();
    }
  });

  it("pins a shared Mac probe to Seatbelt when Podman alone is installed", async () => {
    const installed = { ...mac, docker: false };
    const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("darwin");
    const backends = vi.spyOn(sandbox, "probeBackends").mockReturnValue(installed);
    try {
      const timed = await timedNetworkIsolationProbe("/work/repo", undefined, undefined, shared);
      expect(timed.probe).toEqual({ available: true, backend: "seatbelt" });
      expect(probedStepRunDeps(timed.probe, undefined, timed.installed)).toMatchObject({
        stepsShareHostTree: true,
        sandboxAvailability: { docker: false, podman: false },
      });
    } finally {
      platform.mockRestore();
      backends.mockRestore();
    }
  });

  it.runIf(process.platform === "darwin")(
    "runs the shared Mac check under real Seatbelt with a recorded descendant proof",
    async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-shared-mac-")));
      try {
        // The script must retain its UTF-8 locale. The Perl member uses only ASCII and
        // must never need a locale file outside the execution-root profile.
        for (const key of ["LC_ALL", "LC_CTYPE", "LANG"]) vi.stubEnv(key, "C.UTF-8");
        await writeFile(
          join(root, "package.json"),
          JSON.stringify({ name: "fixture", scripts: { typecheck: "node verify.cjs" } }),
        );
        await writeFile(
          join(root, "verify.cjs"),
          `for (const name of ["LC_ALL", "LC_CTYPE", "LANG"]) require("node:assert/strict").equal(process.env[name], "C.UTF-8");`,
        );
        const workspace = detectWorkspaceAt(root);
        const catalog = detectScripts(workspace);
        const installed = sandbox.probeBackends();
        const probe = planIsolationProbe(root, installed, "darwin", () => true, shared);
        expect(probe).toEqual({ available: true, backend: "seatbelt" });
        const records: ServerLogEvent[] = [];
        const result = await executeVerificationEnforced({
          workspace,
          plan: buildVerificationPlan(workspace, catalog, { only: ["typecheck"] }),
          approvedScriptsDigest: scriptTableDigest(catalog.scripts),
          sharedHostPlatform: shared,
          isolation: { installed, probe, durationMs: 0 },
          signal: new AbortController().signal,
          correlationId: "shared-mac-check",
          activityLog: { write: (event): void => void records.push(event) },
        });
        assertRanUnderEnforcedIsolation(result.report);
        expect(result.networkEnforcement).toBe("enforce-or-fail-closed");
        expect(
          records.find((event) => event.op === "coding-runtime.descendants.swept"),
        ).toMatchObject({
          correlationId: "shared-mac-check",
          extra: { outcome: "clean" },
        });
      } finally {
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("keeps the steps off an installed Podman that the probe passed over (#4885)", () => {
    const installed = { ...NONE, podman: true, seatbelt: true, seatbeltDescendantOwner: true };
    const seatbelt = { available: true, backend: "seatbelt" } as const;
    expect(probedStepRunDeps(seatbelt, undefined, installed).sandboxAvailability).toEqual({
      ...installed,
      podman: false,
    });
    const podman = { available: true, backend: "container-podman" } as const;
    const both = { ...installed, docker: true };
    expect(probedStepRunDeps(podman, undefined, both).sandboxAvailability).toEqual(installed);
    expect(probedStepRunDeps(podman, undefined, installed)).toEqual({
      enforcedNetworkAvailable: true,
      sandboxAvailability: installed,
    });
  });

  it("pins a served Docker's run to the Docker the probe asked, so nothing asks again", () => {
    const docker = { ...NONE, docker: true };
    const probe = { available: true, backend: "container-docker" } as const;
    expect(probedStepRunDeps(probe, undefined, { ...docker, podman: true })).toEqual({
      enforcedNetworkAvailable: true,
      sandboxAvailability: docker,
    });
    expect(probedStepRunDeps({ ...probe, available: false }, undefined, docker)).toEqual({
      enforcedNetworkAvailable: false,
      sandboxAvailability: NONE,
    });
  });
});

describe("executeVerificationEnforced — the Windows step Node.js of a run (#4491)", () => {
  it("copies the install's step Node.js only once the run holds its workspace, and removes the copy", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-step-node-run-")));
    try {
      const order: string[] = [];
      const supervisor: WindowsStepSupervisor = {
        acquire: () => ({ path: "supervisor.exe", drives: [], release: () => 0, refused: () => 0 }),
        readRoots: [],
        profile: String.raw`C:\Users\dev`,
        admitReadRoot: (directory) => directory,
        stepNode: {
          directory: "/install/step-node",
          executable: "/install/step-node/node.exe",
          record: () => undefined,
        },
      };
      const run = (): Promise<unknown> =>
        executeVerificationEnforced({
          plan: { workspaceRoot: root, steps: [] },
          workspace: detectWorkspaceAt(root),
          signal: new AbortController().signal,
          isolation: {
            probe: { available: true, backend: "windows-appcontainer" },
            durationMs: 0,
            windowsStep: { supervisor },
          },
          stepNodeCopy: {
            pin: () => ({ sha256: "ab", sizeBytes: 1, sourceSha256: "", patchSha256s: [] }),
            makeDirectory: () => {
              order.push("copy");
              return Promise.resolve(join(root, "unused"));
            },
            copyFile: () => Promise.resolve(),
            sizeOf: () => Promise.resolve(1),
            sha256: () => Promise.resolve("ab"),
            removeDirectory: () => {
              order.push("remove");
              return Promise.resolve();
            },
          },
        });
      await run();
      // The copy is made inside the run's exclusive scope and removed when the run ends.
      expect(order).toEqual(["copy", "remove"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("executeVerificationEnforced — an offered step Node.js is pinned or the run is refused (#4491)", () => {
  const PIN = { sha256: "ab", sizeBytes: 1, sourceSha256: "", patchSha256s: [] };

  function supervisorWith(offered: boolean): WindowsStepSupervisor {
    return {
      acquire: () => ({ path: "supervisor.exe", drives: [], release: () => 0, refused: () => 0 }),
      readRoots: [],
      profile: String.raw`C:\Users\dev`,
      admitReadRoot: (directory) => directory,
      ...(offered
        ? {
            stepNode: {
              directory: "/install/step-node",
              executable: "/install/step-node/node.exe",
              record: () => undefined,
            },
          }
        : {}),
    };
  }

  async function runWith(
    offered: boolean,
    copy: Partial<NonNullable<ExecuteVerificationArgs["stepNodeCopy"]>>,
    records: ServerDiagnosticRecord[] = [],
    workbench?: Pick<ExecuteVerificationArgs, "windowsWorkbenchHost" | "onWindowsWorkbenchHost">,
  ): ReturnType<typeof executeVerificationEnforced> {
    const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-step-node-pin-")));
    try {
      return await executeVerificationEnforced({
        plan: { workspaceRoot: root, steps: [] },
        workspace: detectWorkspaceAt(root),
        signal: new AbortController().signal,
        diagnostics: { record: (record): void => void records.push(record) },
        isolation: {
          probe: { available: true, backend: "windows-appcontainer" },
          durationMs: 0,
          windowsStep: {
            supervisor: supervisorWith(offered),
            ...(workbench === undefined
              ? {}
              : { probeWorkbench: () => Promise.resolve("started") }),
          },
        },
        ...workbench,
        stepNodeCopy: {
          pin: () => PIN,
          makeDirectory: () => Promise.resolve(join(root, "unused")),
          copyFile: () => Promise.resolve(),
          sizeOf: () => Promise.resolve(1),
          sha256: () => Promise.resolve("ab"),
          removeDirectory: () => Promise.resolve(),
          ...copy,
        },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it.each([
    ["a size mismatch", { sizeOf: (): Promise<number> => Promise.resolve(2) }, "size"],
    ["a hash mismatch", { sha256: (): Promise<string> => Promise.resolve("cd") }, "hash"],
    [
      "a failed copy",
      { copyFile: (): Promise<void> => Promise.reject(new Error("denied")) },
      "copy-failed",
    ],
    ["no pin", { pin: (): undefined => undefined }, "no-pin"],
  ] as const)(
    "refuses the run on %s, with a closed reason and a body-free diagnostic",
    async (_n, copy, outcome) => {
      const records: ServerDiagnosticRecord[] = [];
      await expect(runWith(true, copy, records)).rejects.toMatchObject({
        reason: "step-node-pin-mismatch",
        outcome,
        code: "VERIFICATION_RUNNER_UNAVAILABLE",
      });
      expect(records).toHaveLength(1);
      expect(JSON.stringify(records)).not.toContain("/install/step-node");
    },
  );

  it("keeps the start refusal when the private copy cannot be removed", async () => {
    const records: ServerDiagnosticRecord[] = [];
    const removeDirectory = vi.fn(() => Promise.reject(new Error("locked")));
    await expect(
      runWith(
        true,
        { probeStart: () => Promise.resolve("probe-mismatch"), removeDirectory },
        records,
      ),
    ).rejects.toMatchObject({
      code: "VERIFICATION_RUNNER_UNAVAILABLE",
      message: expect.stringMatching(
        /restart Keiko or open the Coding Workbench again before you repeat .*`keiko verify` can be repeated at once\.$/u,
      ) as string,
    });
    expect(removeDirectory).toHaveBeenCalledOnce();
    expect(records.map(({ source }) => source)).toEqual([
      "verification.step-node-copy.dispose",
      "verification.step-node-copy.probe-mismatch",
    ]);
  });

  it.each([0, 1])(
    "remembers a step Node.js probe that writes to stderr and exits %s without identifying itself",
    async (code) => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr,
        stdio: [stdin, stdout, stderr],
        unref: vi.fn(),
      }) as unknown as ChildProcessWithoutNullStreams;
      stdin.resume();
      stdin.on("end", () => {
        stderr.end("private detail");
        stdout.end();
        child.emit("exit", code);
      });
      const spawn = vi.fn(() => child);
      const source = { path: "step-node-stderr-fixture", identity: String(code) };
      const records: ServerDiagnosticRecord[] = [];
      const copy = {
        probeStart: ({ signal }: { signal: AbortSignal }): Promise<WindowsLaunchProbeOutcome> =>
          probeWindowsProgram(
            { program: "step-node", spawn, expected: [Buffer.from("v26.13.1")], closeInput: true },
            signal,
            source,
          ),
      };
      for (let attempt = 0; attempt < 2; attempt++)
        await expect(runWith(true, copy, records)).rejects.toMatchObject({
          code: "VERIFICATION_RUNNER_UNAVAILABLE",
        });
      expect(records.map(({ source: operation }) => operation)).toEqual([
        "verification.step-node-copy.probe-silent-exit",
        "verification.step-node-copy.probe-silent-exit",
      ]);
      expect(spawn).toHaveBeenCalledOnce();
      expect(JSON.stringify(records)).not.toContain("private detail");
    },
  );

  it("uses the Workbench host permission after each of three step Node.js creation refusals", async () => {
    const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
    const host = { windowsWorkbenchHost: vi.fn(() => false), onWindowsWorkbenchHost: vi.fn() };
    const source = { path: "step-node-creation-refusal-fixture", identity: PIN.sha256 };
    const spawn = vi.fn<() => never>();
    const started = vi.spyOn(tools, "runCommand");
    try {
      for (const code of ["UNKNOWN", "EACCES", "EPERM"]) {
        spawn.mockImplementationOnce(() => {
          throw Object.assign(new Error("step Node.js creation refused"), {
            code,
            syscall: "spawn",
          });
        });
        const outcome = await runWith(
          true,
          {
            probeStart: ({ signal }) =>
              probeWindowsProgram(
                { program: "step-node", spawn, expected: [Buffer.from("v26.13.1")] },
                signal,
                source,
              ),
          },
          [],
          host,
        );
        expect(outcome.probe).toEqual({ available: false, backend: "none" });
      }
      expect(spawn).toHaveBeenCalledTimes(3);
      expect(host.windowsWorkbenchHost).toHaveBeenCalledTimes(3);
      expect(host.onWindowsWorkbenchHost).toHaveBeenCalledTimes(3);
      expect(started).not.toHaveBeenCalled();
    } finally {
      started.mockRestore();
      platform.mockRestore();
    }
  });

  it.each([
    ["spawn-refused", "blocked"],
    ["probe-silent-exit", "blocked"],
    ["probe-waiting", "unanswered"],
  ] as const)(
    "asks before a refused step Node.js (%s) leads to the host",
    async (outcome, reason) => {
      resetUnguardedChoice();
      const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
      const host = { windowsWorkbenchHost: vi.fn(() => true), onWindowsWorkbenchHost: vi.fn() };
      const removeDirectory = vi.fn(() => Promise.resolve());
      try {
        await expect(
          runWith(true, { probeStart: () => Promise.resolve(outcome), removeDirectory }, [], host),
        ).rejects.toMatchObject({
          code: "VERIFICATION_RUNNER_UNAVAILABLE",
          unprotectedReason: reason,
        });
        expect(host.onWindowsWorkbenchHost).not.toHaveBeenCalled();
        expect(removeDirectory).toHaveBeenCalledOnce();
      } finally {
        platform.mockRestore();
      }
    },
  );

  it("never leaves the boundary when the start check itself failed", async () => {
    const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
    const host = { windowsWorkbenchHost: vi.fn(() => true), onWindowsWorkbenchHost: vi.fn() };
    try {
      await expect(
        runWith(true, { probeStart: () => Promise.resolve("probe-failed") }, [], host),
      ).rejects.toMatchObject({ code: "VERIFICATION_RUNNER_UNAVAILABLE" });
      expect(host.windowsWorkbenchHost).not.toHaveBeenCalled();
      expect(host.onWindowsWorkbenchHost).not.toHaveBeenCalled();
    } finally {
      platform.mockRestore();
    }
  });

  // Some application control shows its message in place of the refused program, and that window may stay open.
  describe("a step Node.js start without an answer inside the limit", () => {
    function openProbe(identity: string): {
      readonly check: () => ReturnType<typeof runWith>;
      readonly asked: ReturnType<typeof vi.fn>;
      readonly spawn: ReturnType<typeof vi.fn>;
      readonly answer: (text: string) => void;
    } {
      const pipes = {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      };
      const child = Object.assign(new EventEmitter(), {
        ...pipes,
        stdio: [pipes.stdin, pipes.stdout, pipes.stderr],
        unref: vi.fn(),
      }) as unknown as ChildProcessWithoutNullStreams;
      const spawn = vi.fn(() => child);
      const asked = vi.fn(() => false);
      const source = { path: "step-node-open-fixture", identity };
      return {
        asked,
        spawn,
        answer: (text): void => {
          pipes.stdout.end(text);
          child.emit("exit", 0);
        },
        check: () =>
          runWith(
            true,
            {
              probeStart: ({ signal }) =>
                probeWindowsProgram(
                  { program: "step-node", spawn, expected: [Buffer.from("v26.13.1")] },
                  signal,
                  source,
                ),
            },
            [],
            { windowsWorkbenchHost: asked, onWindowsWorkbenchHost: vi.fn() },
          ),
      };
    }

    async function pastTheLimit(
      check: ReturnType<typeof runWith>,
      spawn: () => boolean,
    ): ReturnType<typeof runWith> {
      await vi.waitFor(() => {
        expect(spawn()).toBe(true);
      });
      await vi.advanceTimersByTimeAsync(WINDOWS_PROGRAM_VERDICT_MS);
      return check;
    }

    beforeEach(() => {
      vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it("asks the person for every check while a foreign program stays open", async () => {
      const probe = openProbe("stays-open");
      const first = await pastTheLimit(probe.check(), () => probe.spawn.mock.calls.length > 0);
      expect(first.probe).toEqual({ available: false, backend: "none" });
      expect(probe.asked).toHaveBeenCalledOnce();
      await probe.check();
      expect(probe.asked).toHaveBeenCalledTimes(2);
      // No second window: every check shares the one program that is still open.
      expect(probe.spawn).toHaveBeenCalledOnce();
    });

    it("returns to the boundary once a slow but genuine start has identified itself", async () => {
      const probe = openProbe("slow-genuine");
      await pastTheLimit(probe.check(), () => probe.spawn.mock.calls.length > 0);
      expect(probe.asked).toHaveBeenCalledOnce();
      probe.answer("v26.13.1");
      await vi.waitFor(async () => {
        expect((await probe.check()).probe.backend).toBe("windows-appcontainer");
      });
      expect(probe.spawn).toHaveBeenCalledOnce();
    });

    it("never asks when the program identifies itself just inside the limit", async () => {
      const probe = openProbe("identified-in-time");
      const check = probe.check();
      await vi.waitFor(() => {
        expect(probe.spawn).toHaveBeenCalledOnce();
      });
      await vi.advanceTimersByTimeAsync(WINDOWS_PROGRAM_VERDICT_MS - 1_000);
      probe.answer("v26.13.1");
      expect((await check).probe.backend).toBe("windows-appcontainer");
      expect(probe.asked).not.toHaveBeenCalled();
    });

    it("keeps asking after the foreign program was closed late without an answer", async () => {
      const probe = openProbe("exits-late");
      await pastTheLimit(probe.check(), () => probe.spawn.mock.calls.length > 0);
      probe.answer("");
      const later = await probe.check();
      expect(later.probe).toEqual({ available: false, backend: "none" });
      expect(probe.asked).toHaveBeenCalledTimes(2);
      expect(probe.spawn).toHaveBeenCalledOnce();
    });
  });

  it("keeps the fallback only when no step Node.js was ever offered", async () => {
    const { report } = await runWith(false, { sha256: () => Promise.resolve("cd") });
    expect(report.results).toEqual([]);
  });

  it("never lets a failed removal of the copy replace the run's result, and reports it", async () => {
    const records: ServerDiagnosticRecord[] = [];
    const { report } = await runWith(
      true,
      { removeDirectory: () => Promise.reject(new Error("busy")) },
      records,
    );
    expect(report.results).toEqual([]);
    expect(records).toHaveLength(1);
  });
});

describe("executeVerificationEnforced — every server execution is bound to approved scripts", () => {
  async function run(
    scripts: Record<string, string>,
    digest: string | undefined,
  ): Promise<{
    readonly report: Awaited<ReturnType<typeof executeVerificationEnforced>>["report"];
    readonly outcomes: string[];
  }> {
    const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-binding-")));
    const outcomes: string[] = [];
    try {
      await writeFile(join(root, "package.json"), JSON.stringify({ name: "x", scripts }));
      const step = {
        kind: "test" as const,
        scriptName: "test",
        command: "npm",
        args: ["test"],
        limits: { ...DEFAULT_VERIFICATION_LIMITS, maxMemoryBytes: undefined },
      };
      const { report } = await executeVerificationEnforced({
        plan: { workspaceRoot: root, steps: [step] },
        workspace: detectWorkspaceAt(root),
        signal: new AbortController().signal,
        isolation: { probe: { available: true, backend: "seatbelt" }, durationMs: 0 },
        ...(digest === undefined ? {} : { approvedScriptsDigest: digest }),
        onScriptBinding: (outcome) => outcomes.push(outcome),
      });
      return { report, outcomes };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it("denies a package-script step that carries no digest, and reports why", async () => {
    const { report, outcomes } = await run({ test: "echo hi" }, undefined);
    expect(report.results[0]?.status).toBe("denied");
    expect(report.results[0]?.detail).toContain("approval-missing");
    expect(outcomes).toEqual(["refused:approval-missing"]);
  });

  it("denies scripts that differ from the approval and reports `scripts-changed`", async () => {
    const { report, outcomes } = await run(
      { test: "echo stolen" },
      scriptTableDigest({ test: "echo approved" }),
    );
    expect(report.results[0]?.status).toBe("denied");
    expect(outcomes).toEqual(["scripts-changed"]);
  });
});

describe("Windows Workbench step availability", () => {
  const selected = { available: true, backend: "container-podman" } as const;
  const passedOver = { available: false, backend: "container-podman", engine: "refused" } as const;
  const stepBackend = { available: true, backend: "windows-appcontainer" } as const;
  it.each([
    [selected, "not-running", "daemon-not-running", true],
    [selected, "available", undefined, false],
    [selected, "policy-blocked", "policy-blocked", false],
    [selected, "missing", "probe-timed-out", false],
    [passedOver, "not-running", "daemon-not-running", true],
    [passedOver, "policy-blocked", "policy-blocked", false],
    [passedOver, "missing", "probe-timed-out", false],
    [stepBackend, "policy-blocked", "policy-blocked", false],
  ] as const)(
    "checks an installed Podman machine before starting a step (%o, %s)",
    async (probe, state, reason, host) => {
      const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
      const detect = vi.spyOn(engines, "detectContainerEngines").mockResolvedValue({
        schemaVersion: "1",
        generatedAtMs: 1,
        deadlineMs: engines.DEFAULT_CONTAINER_PROBE_DEADLINE_MS,
        engines: [
          {
            engine: "podman",
            state,
            ...(reason === undefined ? {} : { unavailableReason: reason }),
          },
        ],
        anyAvailable: state === "available",
      });
      const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-step-podman-")));
      const probeWorkbench = vi.fn(() => Promise.resolve("missing" as const));
      try {
        const result = await executeVerificationEnforced({
          plan: { workspaceRoot: root, steps: [] },
          workspace: detectWorkspaceAt(root),
          signal: new AbortController().signal,
          correlationId: "workbench-step",
          windowsWorkbenchHost: () => true,
          isolation: {
            probe,
            durationMs: 1,
            installed: {
              bubblewrap: false,
              unshare: false,
              seatbelt: false,
              docker: true,
              podman: true,
            },
            windowsStep: { supervisor: undefined, probeWorkbench },
          },
        });
        expect(result.networkEnforcement).toBe(host ? "inherit" : "enforce-or-fail-closed");
        expect(detect).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ engines: ["podman"] }),
        );
        expect(probeWorkbench).toHaveBeenCalledTimes(host ? 1 : 0);
      } finally {
        detect.mockRestore();
        platform.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("keeps a run's no although another run allowed checks, and asks nothing to skip steps", async () => {
    const answer = (): void => {
      resetUnguardedChoice();
      for (const runId of ["run-no", "run-yes"]) openUnguardedCheckQuestion(runId, "missing");
      answerUnguardedChoice({ subject: "check", decision: "decline", runId: "run-no" });
      answerUnguardedChoice({ subject: "check", decision: "allow", runId: "run-yes" });
    };
    answer();
    const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
    const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-step-declined-")));
    const notify = vi.fn();
    const onPlanStart = vi.fn();
    const run = (codingRunId: string, steps: VerificationPlan["steps"] = []): Promise<unknown> =>
      executeVerificationEnforced({
        plan: { workspaceRoot: root, steps },
        workspace: detectWorkspaceAt(root),
        signal: new AbortController().signal,
        activityLog: { write: () => undefined },
        windowsWorkbenchHost: () => true,
        onWindowsWorkbenchHost: notify,
        onPlanStart,
        codingRunId,
        isolation: {
          probe: { available: true, backend: "windows-appcontainer" },
          durationMs: 1,
          windowsStep: { supervisor: undefined, probeWorkbench: () => Promise.resolve("missing") },
        },
      });
    try {
      await expect(run("run-no")).rejects.toMatchObject({ outcome: "missing" });
      expect(notify).not.toHaveBeenCalled();
      // A check that waits for the person wrote nothing: no other turn shares its folder with it.
      expect(onPlanStart).not.toHaveBeenCalled();
      const workspace = detectWorkspaceAt(root);
      const plan = buildVerificationPlan(workspace, detectScripts(workspace), { only: ["lint"] });
      const [step] = plan.steps;
      if (step?.skipReason === undefined) throw new Error("expected a skipped step");
      await expect(run("run-no", [step])).resolves.toMatchObject({
        report: { results: [{ status: "skipped" }] },
      });
      expect(notify).not.toHaveBeenCalled();
      // One skipped step excuses no other one: the runnable step still needs the person's yes.
      const { skipReason: _skipped, ...runnable } = step;
      for (const steps of [
        [step, runnable],
        [runnable, step],
      ])
        for (const undecided of ["run-no", undefined]) {
          if (undecided === undefined) resetUnguardedChoice();
          await expect(run(undecided ?? "run-unasked", steps)).rejects.toMatchObject({
            code: "VERIFICATION_RUNNER_UNAVAILABLE",
            outcome: "missing",
          });
        }
      expect(onPlanStart).toHaveBeenCalledOnce();
      expect(notify).not.toHaveBeenCalled();
      answer();
      expect(unguardedCheckBegun("run-yes")).toBe(false);
      await expect(run("run-yes")).resolves.toBeDefined();
      expect(notify).toHaveBeenCalledOnce();
      expect(unguardedCheckBegun("run-yes")).toBe(true);
      expect(unguardedCheckBegun("run-no")).toBe(false);
    } finally {
      platform.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["missing", "policy-refused", "spawn-refused", "probe-silent-exit"] as const)(
    "runs nothing on the host before the person allowed it (%s)",
    async (outcome) => {
      resetUnguardedChoice();
      const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
      const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-step-unasked-")));
      const records: ServerLogEvent[] = [];
      const notify = vi.fn();
      try {
        await expect(
          executeVerificationEnforced({
            plan: { workspaceRoot: root, steps: [] },
            workspace: detectWorkspaceAt(root),
            signal: new AbortController().signal,
            activityLog: { write: (event): void => void records.push(event) },
            windowsWorkbenchHost: () => true,
            onWindowsWorkbenchHost: notify,
            isolation: {
              probe: { available: true, backend: "windows-appcontainer" },
              durationMs: 1,
              windowsStep: {
                supervisor: undefined,
                probeWorkbench: () => Promise.resolve(outcome),
              },
            },
          }),
        ).rejects.toMatchObject({
          code: "VERIFICATION_RUNNER_UNAVAILABLE",
          unprotectedReason: "blocked",
        });
        expect(notify).not.toHaveBeenCalled();
        expect(records.map((line) => line.op)).not.toContain("runtime.process-guard.unavailable");
      } finally {
        platform.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ["win32", "none", false, "missing", true, true],
    ["win32", "none", false, "policy-refused", true, true],
    ["win32", "windows-appcontainer", true, "spawn-refused", true, true],
    ["win32", "container-docker", false, "missing", true, true],
    ["win32", "windows-appcontainer", true, "started", true, false],
    ["win32", "none", false, undefined, true, false],
    ["win32", "container-docker", true, "missing", true, false],
    ["win32", "none", false, "missing", false, false],
    ["darwin", "none", false, "missing", true, false],
  ] as const)(
    "binds %s %s served %s probe %s Workbench %s to a host step only when authorized",
    async (os, backend, available, outcome, workbench, host) => {
      const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue(os);
      const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-step-workbench-")));
      const records: ServerLogEvent[] = [];
      const probeWorkbench = vi.fn(() => Promise.resolve(outcome));
      const notify = vi.fn();
      const guard = vi.fn(() => true);
      try {
        const result = await executeVerificationEnforced({
          plan: { workspaceRoot: root, steps: [] },
          workspace: detectWorkspaceAt(root),
          signal: new AbortController().signal,
          correlationId: "workbench-step",
          activityLog: { write: (event): void => void records.push(event) },
          windowsWorkbenchHost: workbench ? guard : undefined,
          onWindowsWorkbenchHost: notify,
          isolation: {
            probe: { available, backend },
            durationMs: 1,
            installed: {
              bubblewrap: false,
              unshare: false,
              seatbelt: false,
              docker: false,
              podman: false,
            },
            windowsStep: { supervisor: undefined, probeWorkbench },
          },
        });
        expect(result.networkEnforcement).toBe(host ? "inherit" : "enforce-or-fail-closed");
        const selected = records.find((line) => line.extra?.state === "windows-workbench-host");
        expect(Boolean(selected)).toBe(host);
        expect(notify).toHaveBeenCalledTimes(host ? 1 : 0);
        if (host) {
          expect(selected).toMatchObject({ correlationId: "workbench-step" });
          expect(result.probe).toMatchObject({ available: false, backend: "none" });
          expect(guard).toHaveBeenCalled();
        }
        if (!workbench || os !== "win32" || (available && backend === "container-docker"))
          expect(probeWorkbench).not.toHaveBeenCalled();
      } finally {
        platform.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

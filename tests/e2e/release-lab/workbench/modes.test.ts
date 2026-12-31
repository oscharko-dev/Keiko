import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import {
  admittedWithoutWorkbenchMemoryWait,
  assertComparableWorkbenchPressure,
  assertExclusivePressureOwner,
  assertInstalledAdmissionsWindow,
  assertMode,
  assertWorkbenchMemoryHost,
  assertWorkbenchMemoryOutcome,
  assertWorkbenchMemorySample,
  correctWorkbenchMemoryLanes,
  guardMemoryObservation,
  installedWorkbenchMemoryAdmission,
  installedAdmissionReadings,
  memoryViewPreload,
  parseWorkbenchMacFreePages,
  parseWorkbenchMacMemory,
  pressureWorkerControl,
  rejectWidening,
  workbenchMemoryAdmissionQueued,
  type WorkbenchHostWindow,
  type WorkbenchMemoryReading,
} from "../../../../scripts/testing/release-lab/workbench/modes.mjs";

const full = "autonomous-delivery";
const ask = "governed-assist";

it("keeps a short memory queue visible after the Workbench run is admitted", () => {
  const admitted = { state: "admitted" };
  expect(workbenchMemoryAdmissionQueued([admitted])).toBe(false);
  expect(
    workbenchMemoryAdmissionQueued([{ state: "queued", reason: "os-memory-pressure" }, admitted]),
  ).toBe(true);
  expect(
    workbenchMemoryAdmissionQueued([{ state: "queued", reason: "memory-pressure" }, admitted]),
  ).toBe(true);
  expect(admittedWithoutWorkbenchMemoryWait({ state: "succeeded", memoryQueued: true })).toBe(
    false,
  );
});

it("LAB-0178 checks stored choice separately from the readiness ceiling", async () => {
  for (const ceiling of [ask, "supervised-coding"]) {
    const limited = { requestedMode: full, deploymentCeiling: ceiling, effectiveMode: ceiling };
    assertMode(limited, full, ceiling);
    await rejectWidening(limited, ceiling);
    for (const delta of [
      { requestedMode: ceiling },
      { effectiveMode: full },
      { deploymentCeiling: full },
      { liveRunAnchored: true },
    ]) {
      expect(() => {
        assertMode({ ...limited, ...delta }, full, ceiling);
      }).toThrow();
    }
  }
  const initial = { requestedMode: ask, deploymentCeiling: full, effectiveMode: ask };
  assertMode(initial, ask, full);
  await expect(rejectWidening(initial, full)).rejects.toThrow("unbounded-control");
});

const GiB = 1024 ** 3;
const physical = 32 * GiB;
const customerHost = { physicalBytes: physical, osPhysicalBytes: physical, virtualized: false };
const reading: WorkbenchMemoryReading = {
  availableBytes: Math.floor(physical * 0.29),
  freeBytes: 4 * GiB,
  ideResidentBytes: 3 * GiB,
  pressure: "normal",
};

it("LAB-0412 requires the real parent governor and its exclusive slot kind", () => {
  assertExclusivePressureOwner(201, "201", "browser alone");
  expect(() => {
    assertExclusivePressureOwner(201, "201", "browser");
  }).toThrow("workbench-memory-exclusive-slot-required");
  expect(() => {
    assertExclusivePressureOwner(201, "202", "browser alone");
  }).toThrow("workbench-memory-exclusive-slot-required");
});

it("LAB-0412 requires independent exact 32 GiB host and VM-assignment observations", () => {
  const workstation = { kind: "physical", idePid: 201 } as const;
  assertWorkbenchMemoryHost(workstation, customerHost);
  const vm = {
    kind: "verified-vm",
    idePid: 201,
    vmAssignmentBytes: physical,
    vmAssignmentVerified: true,
  } as const;
  assertWorkbenchMemoryHost(vm, { ...customerHost, virtualized: true });
  expect(() => {
    assertWorkbenchMemoryHost(undefined, customerHost);
  }).toThrow("workbench-memory-skip-host-not-configured");
  for (const delta of [{ physicalBytes: 128 * GiB }, { osPhysicalBytes: 32000000000 }])
    expect(() => {
      assertWorkbenchMemoryHost(workstation, { ...customerHost, ...delta });
    }).toThrow("workbench-memory-skip-requires-32-gib");
  expect(() => {
    assertWorkbenchMemoryHost(workstation, { ...customerHost, virtualized: undefined });
  }).toThrow("workbench-memory-skip-host-kind-unverified");
  expect(() => {
    assertWorkbenchMemoryHost(vm, customerHost);
  }).toThrow("workbench-memory-skip-vm-assignment-unverified");
  expect(() => {
    assertWorkbenchMemoryHost(
      { ...vm, vmAssignmentVerified: false },
      { ...customerHost, virtualized: true },
    );
  }).toThrow("workbench-memory-skip-vm-assignment-unverified");
  expect(() => {
    assertWorkbenchMemoryHost(
      { ...vm, vmAssignmentBytes: 31 * GiB },
      { ...customerHost, virtualized: true },
    );
  }).toThrow("workbench-memory-skip-vm-assignment-unverified");
});

it("LAB-0412 separates low available memory from kernel warning and aborts critical pressure", () => {
  assertWorkbenchMemorySample(reading, "low-available");
  assertWorkbenchMemorySample({ ...reading, pressure: "warning" }, "pressurized");
  expect(() => {
    assertWorkbenchMemorySample(
      { ...reading, availableBytes: Math.floor(physical * 0.298) },
      "low-available",
    );
  }).toThrow("workbench-memory-skip-pressure-envelope");
  expect(() => {
    assertWorkbenchMemorySample(reading, "pressurized");
  }).toThrow("workbench-memory-skip-pressure-envelope");
  expect(() => {
    assertWorkbenchMemorySample({ ...reading, pressure: "warning" }, "low-available");
  }).toThrow("workbench-memory-skip-pressure-envelope");
  expect(() => {
    assertWorkbenchMemorySample({ ...reading, freeBytes: 12 * GiB }, "low-available");
  }).toThrow("workbench-memory-skip-pressure-envelope");
  expect(() => {
    assertWorkbenchMemorySample({ ...reading, ideResidentBytes: GiB }, "low-available");
  }).toThrow("workbench-memory-skip-intellij-residency");
  expect(() => {
    assertWorkbenchMemorySample({ ...reading, pressure: "critical" });
  }).toThrow("workbench-memory-critical-pressure");
  expect(() => {
    assertWorkbenchMemorySample(reading, "baseline");
  }).toThrow("workbench-memory-skip-baseline-envelope");
});

function observationLatch<T>(): { promise: Promise<T>; release: (value: T) => void } {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it("LAB-0412 drains an in-flight observer and retains its failure after critical pressure", async () => {
  const armed = observationLatch<AbortSignal>();
  const critical = observationLatch<undefined>();
  const request = observationLatch<undefined>();
  const pressureError = new Error("Synthetic critical pressure");
  const requestError = new Error("Synthetic failed Start observation");
  let drained = false;
  const proof = guardMemoryObservation(
    async () => {
      await critical.promise;
      throw pressureError;
    },
    async (signal) => {
      armed.release(signal);
      await request.promise;
      drained = true;
      throw requestError;
    },
  );
  const signal = await armed.promise;
  const aborted = new Promise<void>((resolve) => {
    signal.addEventListener(
      "abort",
      () => {
        resolve();
      },
      { once: true },
    );
  });
  critical.release(undefined);
  await aborted;
  const failure = expect(proof).rejects.toBe(pressureError);
  try {
    expect(drained).toBe(false);
  } finally {
    request.release(undefined);
  }
  await failure;
  expect(drained).toBe(true);
  expect(pressureError.cause).toBeInstanceOf(AggregateError);
  expect((pressureError.cause as AggregateError).errors).toEqual([requestError]);
});

it("LAB-0412 uses physical bytes and actual free pages independently", () => {
  const boot = "12345678-9abc-4def-8123-456789abcdef";
  expect(parseWorkbenchMacMemory(`${String(physical)}\n${boot}\n2\nVirtualMac2,1\n`)).toEqual({
    osPhysicalBytes: physical,
    boot,
    pressure: "warning",
    model: "VirtualMac2,1",
  });
  const stats =
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:  16384.\nPages inactive: 8192.\n";
  expect(parseWorkbenchMacFreePages(stats)).toBe(16384 ** 2);
  expect(() =>
    parseWorkbenchMacFreePages(stats.replace("Pages free:", "Pages speculative:")),
  ).toThrow("workbench-memory-skip-os-readings-unavailable");
  expect(() => parseWorkbenchMacMemory(`${String(physical)}\n${boot}\n0\nVirtualMac2,1\n`)).toThrow(
    "workbench-memory-skip-os-readings-unavailable",
  );
});

it("LAB-0412 distinguishes its 32 GiB simulated view from actual macOS readings", () => {
  const simulator = { kind: "simulated-macos", assignmentBytes: physical } as const;
  const largerMac = { physicalBytes: 128 * GiB, osPhysicalBytes: 128 * GiB, virtualized: false };
  assertWorkbenchMemoryHost(simulator, largerMac);
  expect(() => {
    assertWorkbenchMemoryHost(simulator, customerHost);
  }).toThrow("workbench-memory-simulated-host-unverified");
  expect(() => {
    assertWorkbenchMemoryHost(simulator, { ...largerMac, osPhysicalBytes: physical });
  }).toThrow("workbench-memory-simulated-host-unverified");
  assertWorkbenchMemorySample(
    {
      ...reading,
      availableBytes: physical,
      osAvailableBytes: 64 * GiB,
      freeBytes: 40 * GiB,
      hostPhysicalBytes: largerMac.physicalBytes,
    },
    "baseline",
  );
  expect(() => {
    assertWorkbenchMemorySample(
      {
        ...reading,
        osAvailableBytes: 64 * GiB,
        hostPhysicalBytes: largerMac.physicalBytes,
      },
      "low-available",
    );
  }).toThrow("workbench-memory-skip-os-readings-unavailable");
});

it("LAB-0412 requires 1.7.1 to admit at low memory and keep a real warning queued until recovery", () => {
  const admitted = { state: "succeeded", memoryQueued: false };
  const recovered = {
    state: "queued-memory-pressure",
    recovery: {
      state: "succeeded",
      memoryQueued: true,
    },
  };
  expect(correctWorkbenchMemoryLanes({ "low-available": admitted, pressurized: recovered })).toBe(
    true,
  );
  expect(correctWorkbenchMemoryLanes({ "low-available": recovered, pressurized: recovered })).toBe(
    false,
  );
  expect(correctWorkbenchMemoryLanes({ "low-available": admitted, pressurized: admitted })).toBe(
    false,
  );
  expect(
    correctWorkbenchMemoryLanes({
      "low-available": admitted,
      pressurized: { state: recovered.state },
    }),
  ).toBe(false);
});

it("LAB-0412 applies the capacity through the real Node OS bindings only for the owned UI process", () => {
  const root = mkdtempSync(join(tmpdir(), "workbench-memory-view-"));
  try {
    const { preload, witness, journal } = memoryViewPreload(root);
    const runtime = join(root, "coding-runtime");
    mkdirSync(runtime);
    writeFileSync(
      join(runtime, "productionOpenCodeBackend.js"),
      "export function read() { return process.availableMemory(); }\n",
    );
    writeFileSync(
      join(runtime, "nativeRuntimeStartupMemoryAdmission.js"),
      'export { read as unrelated } from "./productionOpenCodeBackend.js";\n' +
        'import { read } from "./productionOpenCodeBackend.js";\n' +
        "export function drain() { return read(); }\n",
    );
    const observer = join(root, "observe.mjs");
    writeFileSync(
      observer,
      `
import { totalmem } from "node:os";
import { drain, unrelated } from "./coding-runtime/nativeRuntimeStartupMemoryAdmission.js";
unrelated();
const reported = drain();
process.stdout.write(JSON.stringify({
  bytes: totalmem(), available: process.availableMemory(), reported,
}));
`,
    );
    const source = ["--import", preload, observer];
    const rejected = spawnSync(process.execPath, [...source, "other"], { encoding: "utf8" });
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain("workbench-memory-preload-owner");
    expect(existsSync(witness)).toBe(false);
    expect(readdirSync(journal)).toEqual([]);
    const result = spawnSync(process.execPath, [...source, "ui"], { encoding: "utf8" });
    expect(result.status).toBe(0);
    const { bytes, available, reported } = JSON.parse(result.stdout) as {
      bytes: number;
      available: number;
      reported: number;
    };
    expect(bytes).toBe(physical);
    expect(available).toBeGreaterThan(0);
    expect(available).toBeLessThanOrEqual(physical);
    expect(existsSync(witness)).toBe(true);
    expect(readdirSync(journal).sort()).toEqual(["0001.json", "journal-state"]);
    expect(readFileSync(join(journal, "journal-state"), "utf8")).toBe("ready");
    const sample: unknown = JSON.parse(readFileSync(join(journal, "0001.json"), "utf8"));
    expect(sample).toMatchObject({ sample: 1, availableBytes: reported });
    expect(installedAdmissionReadings(journal)).toEqual([sample]);
    writeFileSync(join(journal, "journal-state"), "error");
    expect(() => installedAdmissionReadings(journal)).toThrow(
      "workbench-memory-bff-admission-journal",
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("LAB-0412 refuses root-only pressure and a newer binary that never read the real warning", () => {
  const host: WorkbenchHostWindow = {
    count: 2,
    pressure: "warning",
    hostPhysicalBytes: 128 * GiB,
    available: { min: 8 * GiB, max: 8 * GiB },
    free: { min: 4 * GiB, max: 4 * GiB },
    ideResident: { min: 4 * GiB, max: 4 * GiB },
  };
  const sample = { sample: 1, osAvailableBytes: 8 * GiB, availableBytes: 8 * GiB };
  expect(
    assertInstalledAdmissionsWindow([{ ...sample, pressure: 2 }], host, "pressurized", "1.7.1"),
  ).toMatchObject({ reads: 1, pressureReads: 1, pressure: "warning" });
  expect(() => assertInstalledAdmissionsWindow([], host, "pressurized", "1.7.1")).toThrow(
    "workbench-memory-bff-admission-unobserved",
  );
  expect(() => assertInstalledAdmissionsWindow([sample], host, "pressurized", "1.7.1")).toThrow(
    "workbench-memory-bff-pressure-unobserved",
  );
  expect(() =>
    assertInstalledAdmissionsWindow(
      [
        {
          ...sample,
          osAvailableBytes: 2 * GiB,
          availableBytes: 2 * GiB,
          pressure: 2,
        },
      ],
      host,
      "pressurized",
      "1.7.1",
    ),
  ).toThrow("workbench-memory-bff-reading-outside-trial");
});

it("LAB-0412 rejects a run with more memory or a less pressured IDE than its release control", () => {
  const start = reading.availableBytes;
  const reference: WorkbenchHostWindow = {
    count: 6,
    pressure: "warning",
    available: { min: start + 30000000, max: start + 60000000 },
    free: { min: 4 * GiB, max: 4 * GiB },
    ideResident: { min: 3 * GiB, max: 3.1 * GiB },
  };
  const candidate = { ...reference, available: { min: start - 30000000, max: start } };
  assertComparableWorkbenchPressure(reference, candidate);
  expect(() => {
    assertComparableWorkbenchPressure(reference, {
      ...candidate,
      available: { min: start, max: start + 40000000 },
    });
  }).toThrow("workbench-memory-skip-pressure-trials-differ");
  expect(() => {
    assertComparableWorkbenchPressure(reference, { ...candidate, pressure: "normal" });
  }).toThrow("workbench-memory-incomplete-os-window");
  expect(() => {
    assertComparableWorkbenchPressure(reference, {
      ...candidate,
      ideResident: { min: 2 * GiB, max: 3 * GiB },
    });
  }).toThrow("workbench-memory-skip-pressure-trials-differ");
});

it("LAB-0412 requires a completed Workbench and authenticated remote response after admission", () => {
  const remote = {
    requests: 1,
    responses: 1,
    tlsVerified: true,
    originMatched: true,
    modelMatched: true,
  };
  const completed = { admitted: true, terminal: "succeeded", rendered: true, remote };
  assertWorkbenchMemoryOutcome(completed);
  expect(() => {
    assertWorkbenchMemoryOutcome({ ...completed, admitted: false, waitReason: "memory-pressure" });
  }).toThrow("workbench-memory-admission-still-queued");
  expect(() => {
    assertWorkbenchMemoryOutcome({ ...completed, rendered: false });
  }).toThrow("workbench-memory-turn-unproven");
  for (const control of [
    { tlsVerified: false },
    { originMatched: false },
    { modelMatched: false },
    { responses: 0 },
  ])
    expect(() => {
      assertWorkbenchMemoryOutcome({ ...completed, remote: { ...remote, ...control } });
    }).toThrow("workbench-memory-remote-turn-unproven");
});

it("LAB-0412 refuses edited files under the official release's package-lock label", async () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-memory-payload-"));
  try {
    for (const dir of ["dist/cli", "vendor", "node_modules/@oscharko-dev"])
      mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, "package.json"), "{}");
    const bin = join(root, "dist/cli/index.js");
    writeFileSync(bin, "// edited after installation\n");
    await expect(
      installedWorkbenchMemoryAdmission({
        theme: "light",
        previousArtifact: { from: "npm", productVersion: "1.7.0", bin },
        previousArtifactIntegrity:
          "sha512-LDZkT6agAK+tbj5VeJpYq6WgWmxzlrqSH/JCxXNzsMchEWYQgn8Ec9tn/KxKmmckTWHSSAG/Kpqubg6ZpKnZnA==",
        artifact: { from: "npm", productVersion: "1.7.1", bin: bin + ".candidate" },
        remoteProfile: () => Promise.reject(new Error("not reached")),
        awaitHostPhase: () => Promise.resolve(),
      } as unknown as Parameters<typeof installedWorkbenchMemoryAdmission>[0]),
    ).rejects.toThrow("workbench-memory-skip-1-7-0-artifact-required");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("LAB-0412 refuses edited files under the corrected release's package-lock label", async () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-memory-candidate-"));
  const previous = join(root, "previous/dist/cli/index.js");
  const candidate = join(root, "candidate/dist/cli/index.js");
  // Only the reference installation is reported as published; the candidate's files are not.
  vi.doMock(
    "../../../../scripts/testing/release-lab/qualification/installed.mjs",
    async (load) => ({
      ...(await load<object>()),
      packagePayloadDigest: (folder: string): string =>
        folder.endsWith("previous")
          ? "51aca8b347d615f0c0660f97d62cd51a5757f4f15f2e9be1cf9fa36e8b71f304"
          : "edited",
    }),
  );
  vi.resetModules();
  try {
    const lab = await import("../../../../scripts/testing/release-lab/workbench/modes.mjs");
    await expect(
      lab.installedWorkbenchMemoryAdmission({
        theme: "light",
        previousArtifact: { from: "npm", productVersion: "1.7.0", bin: previous },
        previousArtifactIntegrity:
          "sha512-LDZkT6agAK+tbj5VeJpYq6WgWmxzlrqSH/JCxXNzsMchEWYQgn8Ec9tn/KxKmmckTWHSSAG/Kpqubg6ZpKnZnA==",
        artifact: { from: "npm", productVersion: "1.7.1", bin: candidate },
        artifactIntegrity:
          "sha512-lq4CkY1yUsXItzpRmDYkaWX5NIJZob+3/VUSXy2CEQdwxb2vzAikfBJBDVxpxcmBwrd+4WwUkmCzNkOExFP9lw==",
        remoteProfile: () => Promise.reject(new Error("not reached")),
        awaitHostPhase: () => Promise.resolve(),
      } as unknown as Parameters<typeof lab.installedWorkbenchMemoryAdmission>[0]),
    ).rejects.toThrow("workbench-memory-skip-1-7-1-artifact-required");
  } finally {
    vi.doUnmock("../../../../scripts/testing/release-lab/qualification/installed.mjs");
    rmSync(root, { recursive: true, force: true });
  }
});

// A stand-in for the allocation worker process. `verdict` names the exit code it dies with on a
// request, or right after its first reply.
function fakeWorker(verdict?: { code: number; on: "request" | "idle" }): EventEmitter & {
  disconnect: () => void;
  send: (request: { id: number }) => void;
} {
  const child = Object.assign(new EventEmitter(), {
    pid: 4242,
    connected: true,
    exitCode: null as number | null,
    signalCode: null,
    kill: () => true,
    disconnect: () => {
      exit(0);
    },
    send: ({ id }: { id: number }) => {
      queueMicrotask(() => {
        if (verdict?.on !== "request") child.emit("message", { id, accepted: true, count: id });
        if (verdict) exit(verdict.code);
      });
    },
  });
  const exit = (code: number): void => {
    child.connected = false;
    child.exitCode = code;
    child.emit("close", code, null);
  };
  return child;
}

it("LAB-0412 sends the pressure worker one request at a time", async () => {
  const child = fakeWorker();
  const send = vi.spyOn(child, "send");
  const control = pressureWorkerControl(child, 8);
  const first = control.change("grow");
  await expect(control.change("grow")).rejects.toThrow("workbench-memory-workload-offline");
  await expect(first).resolves.toMatchObject({ accepted: true, count: 1 });
  expect(send).toHaveBeenCalledTimes(1);
  await expect(control.change("grow")).resolves.toMatchObject({ accepted: true, count: 2 });
});

it("LAB-0412 sends nothing to a pressure worker that has ended", async () => {
  const child = fakeWorker();
  const send = vi.spyOn(child, "send");
  const control = pressureWorkerControl(child, 8);
  child.disconnect();
  await expect(control.change("grow")).rejects.toThrow("workbench-memory-workload-offline");
  expect(send).not.toHaveBeenCalled();
});

it("LAB-0412 does not count an answer whose pressure worker has ended since", async () => {
  const control = pressureWorkerControl(fakeWorker({ code: 0, on: "idle" }), 8);
  await expect(control.change("grow")).rejects.toThrow("workbench-memory-workload-offline");
});

// Runs the production entry point up to the point where it needs live host readings.
async function simulatedMemoryCase(
  physicalBytes: number,
  verdict?: { code: number; on: "request" | "idle" },
): Promise<{ failure: unknown; workers: string[] }> {
  const home = mkdtempSync(join(tmpdir(), "keiko-memory-pressure-"));
  const slot = join(home, ".keiko-lab/governor/slots/slot-0");
  mkdirSync(slot, { recursive: true });
  writeFileSync(join(slot, "pid"), `${String(process.ppid)}\n`, { mode: 0o600 });
  writeFileSync(join(slot, "kind"), "alone\n", { mode: 0o600 });
  const workers: string[] = [];
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  vi.stubEnv("KEIKO_HEAVY_SLOT_HELD", "1");
  vi.stubEnv("KEIKO_CUSTOMER_MEMORY_PRESSURE", "1");
  // The lab refuses root, and the slot records must belong to the caller.
  const uid = vi.spyOn(process, "getuid").mockReturnValue(501);
  vi.doMock("node:fs", async (load): Promise<object> => {
    const fs = await load<typeof import("node:fs")>();
    const lstatSync = (path: string): object => Object.assign(fs.lstatSync(path), { uid: 501 });
    return { ...fs, lstatSync };
  });
  vi.doMock("node:os", async (load): Promise<object> => ({
    ...(await load<object>()),
    totalmem: () => physicalBytes,
    homedir: () => home,
  }));
  vi.doMock("node:child_process", async (load) => ({
    ...(await load<object>()),
    spawn: (_program: string, args: string[]): object => {
      workers.push(args.at(-1) ?? "");
      return fakeWorker(workers.length === 1 ? verdict : undefined);
    },
    execFile: (
      program: string,
      args: string[],
      _options: object,
      done: (error: Error | null, stdout: string) => void,
    ): void => {
      const memory = `${String(physicalBytes)}\n00000000-0000-0000-0000-000000000000\n1\nMac15,1\n`;
      const known = program === "/usr/sbin/sysctl";
      done(known ? null : new Error("unavailable"), args.includes("hw.memsize") ? memory : "0\n");
    },
  }));
  vi.doMock(
    "../../../../scripts/testing/release-lab/qualification/installed.mjs",
    async (load) => ({
      ...(await load<object>()),
      packagePayloadDigest: (folder: string): string =>
        folder.endsWith("previous")
          ? "51aca8b347d615f0c0660f97d62cd51a5757f4f15f2e9be1cf9fa36e8b71f304"
          : "34ac0f5d895ae36312172a27053baad49fb93bef27437afb6d6f9f4869201acb",
    }),
  );
  vi.resetModules();
  try {
    const lab = await import("../../../../scripts/testing/release-lab/workbench/modes.mjs");
    const proof = await import("../../../../scripts/testing/release-lab/desktop/proof.mjs");
    const failure: unknown = await lab
      .installedWorkbenchMemoryAdmission({
        theme: "light",
        memoryHost: { kind: "simulated-macos", assignmentBytes: 32 * 1024 ** 3 },
        previousArtifact: {
          from: "npm",
          productVersion: "1.7.0",
          bin: join(home, "previous/dist/cli/index.js"),
        },
        previousArtifactIntegrity:
          "sha512-LDZkT6agAK+tbj5VeJpYq6WgWmxzlrqSH/JCxXNzsMchEWYQgn8Ec9tn/KxKmmckTWHSSAG/Kpqubg6ZpKnZnA==",
        artifact: {
          from: "npm",
          productVersion: "1.7.1",
          bin: join(home, "candidate/dist/cli/index.js"),
        },
        artifactIntegrity:
          "sha512-lq4CkY1yUsXItzpRmDYkaWX5NIJZob+3/VUSXy2CEQdwxb2vzAikfBJBDVxpxcmBwrd+4WwUkmCzNkOExFP9lw==",
        remoteProfile: () => Promise.reject(new Error("not reached")),
      } as unknown as Parameters<typeof lab.installedWorkbenchMemoryAdmission>[0])
      .then(
        () => undefined,
        (error: unknown) => proof.failureCode(error),
      );
    return { failure, workers };
  } finally {
    uid.mockRestore();
    vi.doUnmock("node:fs");
    vi.doUnmock("node:os");
    vi.doUnmock("node:child_process");
    vi.doUnmock("../../../../scripts/testing/release-lab/qualification/installed.mjs");
    vi.resetModules();
    vi.unstubAllEnvs();
    if (platform) Object.defineProperty(process, "platform", platform);
    rmSync(home, { recursive: true, force: true });
  }
}

it.each([
  [2, "request", "workbench-memory-critical-pressure"],
  [2, "idle", "workbench-memory-critical-pressure"],
  [4, "request", "workbench-memory-workload-pressure-unavailable"],
  [4, "idle", "workbench-memory-workload-pressure-unavailable"],
  // The stop reports a failed worker (1) or nothing (0). The unanswered request stays the reason.
  [1, "request", "workbench-memory-workload-command-failed"],
  [0, "request", "workbench-memory-workload-command-failed"],
] as const)(
  "LAB-0412 reports worker exit %i (%s) as the reason of the failed case",
  async (code, on, expected) => {
    const { failure } = await simulatedMemoryCase(128 * 1024 ** 3, { code, on });
    expect(failure).toBe(expected);
  },
);

it("LAB-0412 lets the pressure worker reach the envelope on a large host", async () => {
  const { workers } = await simulatedMemoryCase(192 * 1024 ** 3);
  expect(workers).toHaveLength(2);
  const maximum = Number(/const maxCount = (\d+);/u.exec(workers[1] ?? "")?.[1]);
  expect(maximum * 128 * 1024 ** 2).toBe(192 * 1024 ** 3);
});

it("LAB-0412 ends the pressurized phase when the warning arrives before a refused grow", async () => {
  const lab = await import("../../../../scripts/testing/release-lab/workbench/modes.mjs");
  type Reading = Pick<WorkbenchMemoryReading, "availableBytes" | "freeBytes" | "pressure">;
  const reading = (pressure: "normal" | "warning"): Reading => ({
    pressure,
    availableBytes: 12 * 1024 ** 3,
    freeBytes: 1024 ** 3,
  });
  const run = (
    phase: "pressurized" | "low-available",
    after: "normal" | "warning",
  ): Promise<void> => {
    const samples = [reading("normal"), reading(after)];
    return lab.prepareSimulatedPressure({
      allocator: { change: () => Promise.resolve({ accepted: false }) },
      sampler: () => Promise.resolve(samples.shift() ?? reading(after)),
      phase,
      signal: new AbortController().signal,
    });
  };
  await expect(run("pressurized", "warning")).resolves.toBeUndefined();
  await expect(run("pressurized", "normal")).rejects.toThrow("pressure-safety-bound");
  await expect(run("low-available", "warning")).rejects.toThrow("pressure-safety-bound");
});

import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { homedir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL, URL } from "node:url";
import { expect } from "@playwright/test";
import {
  CODING_WORKBENCH_MODES,
  compareCodingWorkbenchModeAuthority,
  resolveEffectiveCodingWorkbenchMode,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import {
  WORKBENCH_SLOT_HEADER,
  parseWorkbenchSlot,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { readOwnerPrivateFile } from "@oscharko-dev/keiko-security/owner-private-file";
import { clickWindowChromeButton } from "../../../../tests/e2e/support/window-chrome.ts";
import { activate } from "../chat/session.mjs";
import { logRows } from "../chat/draft-evidence.mjs";
import { startInstalledDesktop } from "../desktop/installed-desktop.mjs";
import { assertTheme } from "../desktop/chat.mjs";
import { check, failureCode, mustReject, withCaseCleanup } from "../desktop/proof.mjs";
import { packagePayloadDigest } from "../qualification/installed.mjs";
import { fixtureRunPath, fixtureRunState, openWorkbench } from "./chaos.mjs";
import { registerCodingRepository } from "./repository.mjs";

const names = {
  "governed-assist": "Ask for approval",
  "supervised-coding": "Supervised workspace",
  "autonomous-delivery": "Full access",
};
const ask = "governed-assist";
const full = "autonomous-delivery";
const policyPath = "/api/memory/autonomy-policy";
const readiness = "/api/coding-workbench/runtime/readiness";

export function assertMode(record, requested, ceiling) {
  check(
    record.requestedMode === requested && record.deploymentCeiling === ceiling,
    "deployment-mismatch",
  );
  check(
    record.effectiveMode === resolveEffectiveCodingWorkbenchMode(requested, ceiling),
    "mode-mismatch",
  );
  check(record.liveRunAnchored === undefined, "unexpected-active-run");
}

async function settings(page, theme) {
  await page.goto("/");
  await expect(page.locator("main.workspace")).toBeVisible();
  await assertTheme(page, theme);
  const toggle = page.getByRole("button", { name: "Settings", exact: true });
  if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
  const panel = page.getByRole("region", { name: /^Settings/u });
  await panel.getByRole("button", { name: "Security", exact: true }).click();
  const section = panel.locator('section[aria-labelledby="settings-autonomy-title"]');
  await expect(section.getByRole("radio")).toHaveCount(3);
  return section;
}

export async function assertSelection(section, requested, codingCeiling, memoryCeiling) {
  const page = section.page();
  for (const mode of CODING_WORKBENCH_MODES) {
    const radio = section.getByRole("radio", { name: names[mode], exact: true });
    await expect(radio).toBeEnabled();
    await expect(radio).toBeChecked({ checked: mode === requested });
    const label = section.locator('label[data-mode="' + mode + '"]');
    const capped = compareCodingWorkbenchModeAuthority(mode, memoryCeiling) > 0;
    await expect(label).toHaveAttribute("data-capped", String(capped));
    if (capped) await expect(label).toContainText("Capped by this deployment");
  }
  const state = await page.request.get(policyPath);
  check(state.ok(), "policy-unreadable");
  const policy = await state.json();
  assertMode(policy, requested, memoryCeiling);
  const reply = await page.request.get(readiness, { params: { requestedMode: requested } });
  check(reply.ok(), "readiness-unreadable");
  assertMode(await reply.json(), requested, codingCeiling);
  await expect(section.locator("header")).toContainText(
    "Effective: " + names[policy.effectiveMode],
  );
  if (requested !== policy.effectiveMode)
    await expect(section.getByRole("status")).toContainText(names[policy.effectiveMode]);
  return policy;
}

export async function rejectWidening(record, ceiling) {
  check(ceiling !== full, "unbounded-control");
  await mustReject("mode-mismatch", () =>
    assertMode({ ...record, effectiveMode: full }, full, ceiling),
  );
  await mustReject("deployment-mismatch", () => assertMode(record, full, full));
}

async function choose(section, mode, { revision, ...previous }) {
  const [saved] = await Promise.all([
    section
      .page()
      .waitForResponse((r) => r.request().method() === "PUT" && r.url().endsWith(policyPath)),
    section.getByRole("radio", { name: names[mode], exact: true }).click(),
  ]);
  check(saved.ok() && saved.request().postDataJSON().expectedRevision === revision, "policy-write");
  const fresh = await assertSelection(section, mode, full, ask);
  check(fresh.revision === revision + 1, "policy-revision");
  // The policy observed before the change stands for a server that did not save it.
  await mustReject("deployment-mismatch", () => assertMode(previous, mode, ask));
  return fresh;
}

async function observeModeCeiling(desktop, theme, ceiling, unbounded) {
  const section = await settings(desktop.page, theme);
  if (ceiling === full) {
    const initial = await assertSelection(section, ask, full, ask);
    return await choose(section, full, await choose(section, "supervised-coding", initial));
  }
  const limited = await assertSelection(section, full, ceiling, ceiling);
  await rejectWidening(limited, ceiling);
  // A start that ignores this ceiling reports the policy of the unbounded start.
  if (ceiling !== ask)
    await mustReject("deployment-mismatch", () => assertMode(unbounded, full, ceiling));
  return limited;
}

async function inspect(options, ceiling, unbounded) {
  const { root, theme, artifact } = options;
  const stateDir = join(root, "state");
  const env = ceiling === full ? {} : { KEIKO_CODING_DEPLOYMENT_CEILING: ceiling };
  const desktop = await startInstalledDesktop({ artifact, theme, stateDir, env });
  return withCaseCleanup(observeModeCeiling(desktop, theme, ceiling, unbounded), desktop.stop);
}

export async function operatingModes(options) {
  const unbounded = await inspect(options, full);
  for (const ceiling of ["supervised-coding", ask])
    check(
      (await inspect(options, ceiling, unbounded)).revision === unbounded.revision,
      "preference-changed",
    );
  return { status: "passed", negativeControl: "passed" };
}

const GiB = 1024 ** 3;
const customerMemoryBytes = 32 * GiB;
const ideResidentMinimum = 2 * GiB;
const customerAvailableRange = [0.28, 0.29];
const referenceVersion = "1.7.0";
const referenceNpmIntegrity =
  "sha512-LDZkT6agAK+tbj5VeJpYq6WgWmxzlrqSH/JCxXNzsMchEWYQgn8Ec9tn/KxKmmckTWHSSAG/Kpqubg6ZpKnZnA==";
// packagePayloadDigest of the published packages. The lock's integrity names the release only;
// these bind dist, vendor, the bundled workspace packages and package.json. The package's other files
// and the dependencies installed beside it are not covered.
const referenceNpmPayloadSha256 =
  "51aca8b347d615f0c0660f97d62cd51a5757f4f15f2e9be1cf9fa36e8b71f304";
const correctedNpmPayloadSha256 =
  "34ac0f5d895ae36312172a27053baad49fb93bef27437afb6d6f9f4869201acb";
const correctedVersion = "1.7.1";
const correctedNpmIntegrity =
  "sha512-lq4CkY1yUsXItzpRmDYkaWX5NIJZob+3/VUSXy2CEQdwxb2vzAikfBJBDVxpxcmBwrd+4WwUkmCzNkOExFP9lw==";
const observerIntervalMs = 1000;
const turnDeadlineMs = 120000;
const phaseDeadlineMs = 5 * 60 * 1000;
const waitingForMemory =
  "Little memory is free. The run starts as soon as there is enough, after one minute at the latest. Closing other apps helps, or cancel.";
const waitingForPressure =
  "The operating system reports memory pressure. Keiko will keep checking. Closing other apps can help.";
const runStartPath = "/api/coding-workbench/runtime/runs";
const runStatusPath = "/api/coding-workbench/runtime/status";
const memoryOp = "coding-runtime.host-memory-admission";
const startOp = "coding-runtime.run.started";
const terminalOp = "coding-runtime.run.settled";
const outputOps = new Set([
  "coding-sidecar.gateway.request-validated",
  "coding-sidecar.gateway.usage-settled",
  "coding-sidecar.gateway.outcome",
]);

function safeBytes(bytes, ceiling = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(bytes) && bytes > 0 && bytes <= ceiling;
}

const pressureAtLowMemory = { "low-available": "normal", pressurized: "warning" };
const allocationChunk = 128 * 1024 ** 2;
const desktopWorkload = Object.freeze({ intellij: 2 * GiB, browser: GiB, teams: GiB });
const customerWorkloadBytes = Object.values(desktopWorkload).reduce((sum, bytes) => sum + bytes, 0);
const realPressureFloor = 4 * GiB;
const macPressureLevels = new Map([
  ["1", "normal"],
  ["2", "warning"],
  ["4", "critical"],
]);

export function assertWorkbenchMemoryHost(host, observed) {
  check(host, "workbench-memory-skip-host-not-configured");
  if (host.kind === "simulated-macos") {
    check(
      host.assignmentBytes === customerMemoryBytes &&
        observed.physicalBytes === observed.osPhysicalBytes &&
        observed.physicalBytes > customerMemoryBytes &&
        observed.virtualized === false,
      "workbench-memory-simulated-host-unverified",
    );
    return;
  }
  check(
    observed.physicalBytes === customerMemoryBytes &&
      observed.osPhysicalBytes === customerMemoryBytes,
    "workbench-memory-skip-requires-32-gib",
  );
  if (host.kind === "physical") {
    check(observed.virtualized === false, "workbench-memory-skip-host-kind-unverified");
    return;
  }
  check(
    host.kind === "verified-vm" &&
      observed.virtualized === true &&
      host.vmAssignmentVerified === true &&
      host.vmAssignmentBytes === customerMemoryBytes,
    "workbench-memory-skip-vm-assignment-unverified",
  );
}

function validWorkbenchMemoryBytes(sample) {
  const { availableBytes, freeBytes, osAvailableBytes, hostPhysicalBytes } = sample;
  return (
    safeBytes(availableBytes, customerMemoryBytes) &&
    safeBytes(freeBytes, hostPhysicalBytes ?? customerMemoryBytes) &&
    (osAvailableBytes === undefined ||
      (safeBytes(osAvailableBytes, hostPhysicalBytes) &&
        availableBytes === Math.min(customerMemoryBytes, osAvailableBytes)))
  );
}

function assertLowMemoryEnvelope(sample, phase) {
  const [minimum, maximum] = customerAvailableRange;
  const simulatedWarning =
    phase === "pressurized" && sample.hostPhysicalBytes > customerMemoryBytes;
  const floor = simulatedWarning ? realPressureFloor : minimum * customerMemoryBytes;
  check(
    sample.pressure === pressureAtLowMemory[phase] &&
      sample.availableBytes >= floor &&
      sample.availableBytes <= maximum * customerMemoryBytes &&
      sample.freeBytes <= Math.floor(customerMemoryBytes / 3),
    "workbench-memory-skip-pressure-envelope",
  );
}

export function assertWorkbenchMemorySample(sample, phase) {
  check(sample.pressure !== "critical", "workbench-memory-critical-pressure");
  check(validWorkbenchMemoryBytes(sample), "workbench-memory-skip-os-readings-unavailable");
  check(
    safeBytes(sample.ideResidentBytes, customerMemoryBytes) &&
      sample.ideResidentBytes >= ideResidentMinimum,
    "workbench-memory-skip-intellij-residency",
  );
  if (phase === undefined) return;
  if (Object.hasOwn(pressureAtLowMemory, phase)) {
    assertLowMemoryEnvelope(sample, phase);
    return;
  }
  check(
    ["baseline", "recovered"].includes(phase) &&
      sample.pressure === "normal" &&
      sample.availableBytes >= customerMemoryBytes * 0.4,
    "workbench-memory-skip-baseline-envelope",
  );
}

export function parseWorkbenchMacMemory(fields) {
  const [physical, boot, pressure, model] = fields.trim().split(/\r?\n/u);
  const label = macPressureLevels.get(pressure);
  check(
    /^\d+$/u.test(physical) &&
      safeBytes(Number(physical)) &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(boot) &&
      label &&
      model,
    "workbench-memory-skip-os-readings-unavailable",
  );
  return { osPhysicalBytes: Number(physical), boot, pressure: label, model };
}

export function parseWorkbenchMacFreePages(fields) {
  const pageSize = Number(/page size of (\d+) bytes/u.exec(fields)?.[1]);
  const pages = Number(/^Pages free:\s*(\d+)\./mu.exec(fields)?.[1]);
  check(safeBytes(pageSize) && safeBytes(pages), "workbench-memory-skip-os-readings-unavailable");
  return pageSize * pages;
}

function readHostTool(program, args, code) {
  return new Promise((resolve) => {
    execFile(
      program,
      args,
      {
        env: { LC_ALL: "C" },
        encoding: "utf8",
        timeout: 2000,
        killSignal: "SIGKILL",
        maxBuffer: 512 * 1024,
      },
      (error, stdout) => resolve(error === null ? stdout : undefined),
    );
  }).then((output) => {
    if (code !== undefined) check(output !== undefined, code);
    return output;
  });
}

function ideProcess(text, executable) {
  const match = /^(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/u.exec(
    text.trim(),
  );
  check(
    match && Number(match[1]) === process.getuid() && /(?:^|\/)idea$/u.test(match[4]),
    "workbench-memory-skip-intellij-unverified",
  );
  if (executable !== undefined)
    check(
      executable
        .split("\n")
        .some((line) => /^n\/.*\/IntelliJ IDEA[^/]*\.app\/Contents\/MacOS\/idea$/u.test(line)),
      "workbench-memory-skip-intellij-unverified",
    );
  return { ideResidentBytes: Number(match[2]) * 1024, ideIdentity: match[3].replace(/\s+/gu, " ") };
}

function simulatedWorkloadProcess(text, owner) {
  const [uid, rss, ...started] = text.trim().split(/\s+/u);
  check(
    owner.alive() &&
      Number(uid) === process.getuid() &&
      started.length === 5 &&
      Number(rss) * 1024 >= owner.workloadBytes * 0.9,
    "workbench-memory-simulated-workload-unverified",
  );
  return { ideResidentBytes: Number(rss) * 1024, ideIdentity: started.join(" ") };
}

function virtualizedMac(model, hv) {
  const guest = hv?.trim();
  if (/^VirtualMac\d+,\d+$/u.test(model) || guest === "1") return true;
  return guest === "0" ? false : undefined;
}

async function observeMacSystemMemory() {
  const [sysctl, hv] = await Promise.all([
    readHostTool(
      "/usr/sbin/sysctl",
      [
        "-n",
        "hw.memsize",
        "kern.bootsessionuuid",
        "kern.memorystatus_vm_pressure_level",
        "hw.model",
      ],
      "workbench-memory-skip-os-readings-unavailable",
    ),
    readHostTool("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"]),
  ]);
  const { model, ...os } = parseWorkbenchMacMemory(sysctl);
  return { ...os, physicalBytes: totalmem(), virtualized: virtualizedMac(model, hv) };
}

async function observeMacCustomer(memoryHost, verifyExecutables = false) {
  const simulated = memoryHost.kind === "simulated-macos";
  const pid = String(simulated ? memoryHost.owner.pid : memoryHost.idePid);
  const [system, pages, ps, executable] = await Promise.all([
    observeMacSystemMemory(),
    readHostTool("/usr/bin/vm_stat", [], "workbench-memory-skip-os-readings-unavailable"),
    readHostTool(
      "/bin/ps",
      ["-ww", "-p", pid, "-o", simulated ? "uid=,rss=,lstart=" : "uid=,rss=,lstart=,comm="],
      "workbench-memory-skip-intellij-unverified",
    ),
    verifyExecutables && !simulated
      ? readHostTool(
          "/usr/sbin/lsof",
          ["-a", "-p", pid, "-d", "txt", "-Fn"],
          "workbench-memory-skip-intellij-unverified",
        )
      : undefined,
  ]);
  const osAvailableBytes = process.availableMemory();
  return {
    ...system,
    ...(simulated ? simulatedWorkloadProcess(ps, memoryHost.owner) : ideProcess(ps, executable)),
    hostPhysicalBytes: system.physicalBytes,
    freeBytes: parseWorkbenchMacFreePages(pages),
    osAvailableBytes,
    availableBytes: Math.min(customerMemoryBytes, osAvailableBytes),
  };
}

async function preflightSimulatedMemoryHost(host) {
  check(
    process.platform === "darwin" && process.getuid() > 0,
    "workbench-memory-skip-host-unsupported",
  );
  const system = await observeMacSystemMemory();
  assertWorkbenchMemoryHost(host, system);
  check(system.pressure === "normal", "workbench-memory-host-existing-pressure");
}

async function macCustomerSampler(memoryHost) {
  check(
    process.platform === "darwin" && process.getuid() > 0,
    "workbench-memory-skip-host-unsupported",
  );
  check(memoryHost, "workbench-memory-skip-host-not-configured");
  if (memoryHost.kind !== "simulated-macos")
    check(
      Number.isSafeInteger(memoryHost.idePid) && memoryHost.idePid > 1,
      "workbench-memory-skip-intellij-unverified",
    );
  const expected = await observeMacCustomer(memoryHost, true);
  assertWorkbenchMemoryHost(memoryHost, expected);
  return async (phase, confirmIdentity = false) => {
    const observed = await observeMacCustomer(memoryHost, confirmIdentity);
    assertWorkbenchMemoryHost(memoryHost, observed);
    check(
      observed.boot === expected.boot && observed.ideIdentity === expected.ideIdentity,
      "workbench-memory-host-changed",
    );
    assertWorkbenchMemorySample(observed, phase);
    const {
      availableBytes,
      osAvailableBytes,
      hostPhysicalBytes,
      freeBytes,
      pressure,
      ideResidentBytes,
    } = observed;
    return {
      availableBytes,
      osAvailableBytes,
      hostPhysicalBytes,
      freeBytes,
      pressure,
      ideResidentBytes,
    };
  };
}

// Only this child owns the memory buffers. It gets no credentials or runtime configuration.
function allocationWorkerSource(minimumBytes, maximumBytes) {
  return `
import { randomFillSync } from "node:crypto";
import { execFileSync } from "node:child_process";
const chunk = ${allocationChunk};
const baseCount = ${minimumBytes / allocationChunk};
const maxCount = ${maximumBytes / allocationChunk};
const floor = ${realPressureFloor};
const buffers = [];
let lastRequest = 0;
process.on("disconnect", () => process.exit(0));
function readPressure() {
  const pressure = Number(execFileSync("/usr/sbin/sysctl",
    ["-n", "kern.memorystatus_vm_pressure_level"], { timeout: 1000, encoding: "utf8" }).trim());
  if (pressure === 4) process.exit(2);
  if (pressure !== 1 && pressure !== 2) process.exit(4);
  return pressure;
}
readPressure();
setInterval(readPressure, 1000).unref();
function grow() {
  if (readPressure() !== 1 || buffers.length >= maxCount ||
      process.availableMemory() <= floor + chunk) return false;
  buffers.push(randomFillSync(Buffer.allocUnsafeSlow(chunk)));
  return true;
}
process.on("message", (request) => {
  const { id, action } = request ?? {};
  if (id !== lastRequest + 1 || !["grow", "trim", "recover"].includes(action)) process.exit(3);
  lastRequest = id;
  let accepted = false;
  if (action === "grow") accepted = grow();
  if (action === "trim" || action === "recover") {
    const remaining = action === "recover" ? baseCount : buffers.length - 1;
    if (remaining >= baseCount && buffers.length >= remaining) {
      buffers.length = remaining;
      globalThis.gc();
      accepted = true;
    }
  }
  process.send({ id, accepted, count: buffers.length });
});
`;
}

function readGovernorSlotRecord(path) {
  const stat = lstatSync(path);
  check(
    stat.isFile() &&
      stat.nlink === 1 &&
      stat.uid === process.getuid() &&
      (stat.mode & 0o022) === 0 &&
      stat.size <= 1024,
    "workbench-memory-governor-slot-record",
  );
  return readFileSync(path, "utf8").trim();
}

export function assertExclusivePressureSlot(directory, parent) {
  const slots = readdirSync(directory).filter((name) => /^slot-\d+$/u.test(name));
  check(slots.length === 1, "workbench-memory-exclusive-slot-required");
  const slot = join(directory, slots[0]);
  check(lstatSync(slot).isDirectory(), "workbench-memory-exclusive-slot-required");
  assertExclusivePressureOwner(
    parent,
    readGovernorSlotRecord(join(slot, "pid")),
    readGovernorSlotRecord(join(slot, "kind")),
  );
}

export function assertExclusivePressureOwner(parent, owner, kinds) {
  check(
    owner === String(parent) && kinds.split(/\s+/u).includes("alone"),
    "workbench-memory-exclusive-slot-required",
  );
}

function assertPressureExecutionAuthority() {
  check(
    process.platform === "darwin" &&
      totalmem() > customerMemoryBytes &&
      process.env.KEIKO_HEAVY_SLOT_HELD === "1" &&
      process.env.KEIKO_CUSTOMER_MEMORY_PRESSURE === "1",
    "workbench-memory-exclusive-slot-required",
  );
  const slots = join(homedir(), ".keiko-lab", "governor", "slots");
  assertExclusivePressureSlot(slots, process.ppid);
}

function pressureAllocator(minimumBytes, maximumBytes) {
  const child = spawn(
    process.execPath,
    [
      "--expose-gc",
      "--input-type=module",
      "--eval",
      allocationWorkerSource(minimumBytes, maximumBytes),
    ],
    { env: { LC_ALL: "C" }, stdio: ["ignore", "ignore", "ignore", "ipc"] },
  );
  return {
    pid: child.pid,
    workloadBytes: minimumBytes,
    ...pressureWorkerControl(child, maximumBytes / allocationChunk),
  };
}

/** Sends the worker one request at a time, and only while it runs before and after the answer. */
export function pressureWorkerControl(child, maximumCount) {
  const { alive, stop, unavailable } = observePressureWorker(child);
  let requestPending = false;
  let lastRequest = 0;
  return {
    alive,
    async change(action) {
      check(!requestPending, "workbench-memory-workload-offline");
      requestPending = true;
      try {
        check(alive(), "workbench-memory-workload-offline");
        const request = { id: ++lastRequest, action };
        const result = await pressureAllocationRequest(child, unavailable, request, maximumCount);
        check(alive(), "workbench-memory-workload-offline");
        return result;
      } catch (error) {
        return await stopFailedPressureWorker(error, stop);
      } finally {
        requestPending = false;
      }
    },
    stop,
  };
}

const WORKER_VERDICTS = new Set([
  "workbench-memory-critical-pressure",
  "workbench-memory-workload-pressure-unavailable",
]);

// A worker that exited on critical or unreadable pressure is why the request failed, so its verdict
// leads. Anything else stop() reports can be the result of our own kill, so the request error leads.
async function stopFailedPressureWorker(failure, stop) {
  try {
    await stop();
  } catch (stopped) {
    const [first, second] = WORKER_VERDICTS.has(failureCode(stopped))
      ? [stopped, failure]
      : [failure, stopped];
    return withCaseCleanup(Promise.reject(first), () => Promise.reject(second));
  }
  throw failure;
}

function observePressureWorker(child) {
  let stopping;
  let controlFailed = false;
  const closed = new Promise((resolve) =>
    child.once("close", (code, signal) => resolve({ code, signal })),
  );
  const failed = new Promise((resolve) => {
    child.on("error", () => {
      controlFailed = true;
      resolve();
    });
  });

  async function reap() {
    let result = await waitForPressureStop(closed);
    if (!result) {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      result = await waitForPressureStop(closed);
    }
    check(result, "workbench-memory-workload-not-reaped");
    check(result.code !== 2, "workbench-memory-critical-pressure");
    check(result.code !== 4, "workbench-memory-workload-pressure-unavailable");
    check(
      !controlFailed && result.code === 0 && result.signal === null,
      "workbench-memory-workload-worker-failed",
    );
  }

  return {
    alive: () =>
      !stopping &&
      !controlFailed &&
      child.connected &&
      child.exitCode === null &&
      child.signalCode === null,
    unavailable: Promise.race([closed.then(() => undefined), failed]),
    stop() {
      return (stopping ??= withMemoryCleanup(() => {
        if (child.connected) child.disconnect();
      }, reap));
    },
  };
}

async function waitForPressureStop(closed) {
  const timer = new globalThis.AbortController();
  try {
    return await Promise.race([closed, wait(5000, undefined, { signal: timer.signal })]);
  } finally {
    timer.abort();
  }
}

async function pressureAllocationRequest(child, unavailable, request, maximumCount) {
  const controller = new globalThis.AbortController();
  let receive;
  const reply = new Promise((resolve, reject) => {
    receive = resolve;
    child.once("message", receive);
    child.send(request, (error) => {
      if (error) reject(error);
    });
  });
  try {
    const result = await Promise.race([
      reply,
      unavailable,
      wait(5000, undefined, { signal: controller.signal }),
    ]);
    check(
      result?.id === request.id &&
        typeof result.accepted === "boolean" &&
        Number.isSafeInteger(result.count) &&
        result.count >= 0 &&
        result.count <= maximumCount,
      "workbench-memory-workload-command-failed",
    );
    return result;
  } finally {
    controller.abort();
    child.off("message", receive);
  }
}

async function establishDesktopWorkload(allocator) {
  const steps = customerWorkloadBytes / allocationChunk;
  for (let step = 1; step <= steps; step++) {
    const { accepted, count } = await allocator.change("grow");
    check(accepted && count === step, "workbench-memory-simulated-workload-unverified");
  }
}

function chosenMemoryTarget(reference) {
  const [minimum, maximum] = customerAvailableRange;
  if (!reference) return (customerMemoryBytes * (minimum + maximum)) / 2;
  return Math.max(customerMemoryBytes * minimum, reference.available.min - allocationChunk);
}

export async function prepareSimulatedPressure({ allocator, sampler, phase, signal, reference }) {
  if (phase === "baseline" || phase === "recovered") {
    check((await allocator.change("recover")).accepted, "workbench-memory-workload-recovery");
    await waitForMemoryEnvelope(sampler, signal);
    return;
  }
  const target = chosenMemoryTarget(reference);
  while (!signal.aborted) {
    const sample = await sampler();
    const action = nextPressureAllocation(sample, phase, target);
    if (action === "ready") return;
    if (!(await allocator.change(action)).accepted)
      return checkWarningReached(sampler, phase, target);
    await wait(100, undefined, { signal });
  }
  signal.throwIfAborted();
}

// The worker refuses to grow once its own reading leaves normal. That can be the warning the
// pressurized phase aims for, so only a new sample tells it from a safety bound.
async function checkWarningReached(sampler, phase, target) {
  check(
    phase === "pressurized" && nextPressureAllocation(await sampler(), phase, target) === "ready",
    "workbench-memory-pressure-safety-bound",
  );
}

function nextPressureAllocation(sample, phase, target) {
  check(sample.availableBytes >= realPressureFloor, "workbench-memory-pressure-safety-bound");
  if (phase === "pressurized") return sample.pressure === "warning" ? "ready" : "grow";
  check(sample.pressure === "normal", "workbench-memory-unexpected-warning");
  const [minimum, maximum] = customerAvailableRange.map((bound) => customerMemoryBytes * bound);
  if (sample.availableBytes < minimum) return "trim";
  if (sample.availableBytes > target && sample.availableBytes > minimum + allocationChunk)
    return "grow";
  if (sample.availableBytes <= maximum && sample.freeBytes <= Math.floor(customerMemoryBytes / 3))
    return "ready";
  return "grow";
}

async function waitForMemoryEnvelope(sampler, signal) {
  while (!signal.aborted) {
    const observation = await sampler();
    if (
      observation.pressure === "normal" &&
      observation.availableBytes >= customerMemoryBytes * 0.4
    )
      return;
    await wait(observerIntervalMs, undefined, { signal });
  }
  signal.throwIfAborted();
}

function memoryRange(samples, key) {
  const observations = samples.map((sample) => sample[key]);
  return { min: Math.min(...observations), max: Math.max(...observations) };
}

function hostWindow(samples) {
  check(
    samples.length >= 2 && new Set(samples.map((sample) => sample.pressure)).size === 1,
    "workbench-memory-incomplete-os-window",
  );
  return {
    count: samples.length,
    pressure: samples[0].pressure,
    ...(samples[0].hostPhysicalBytes === undefined
      ? {}
      : {
          hostPhysicalBytes: samples[0].hostPhysicalBytes,
          osAvailable: memoryRange(samples, "osAvailableBytes"),
        }),
    available: memoryRange(samples, "availableBytes"),
    free: memoryRange(samples, "freeBytes"),
    ideResident: memoryRange(samples, "ideResidentBytes"),
  };
}

export function assertWorkbenchMemoryWindow(window, phase) {
  for (const bound of ["min", "max"])
    assertWorkbenchMemorySample(
      {
        pressure: window.pressure,
        availableBytes: window.available[bound],
        freeBytes: window.free[bound],
        ideResidentBytes: window.ideResident[bound],
        hostPhysicalBytes: window.hostPhysicalBytes,
        osAvailableBytes: window.osAvailable?.[bound],
      },
      phase,
    );
}

export function assertComparableWorkbenchPressure(reference, candidate) {
  const allowance = Math.floor(customerMemoryBytes * 0.01);
  check(
    ["normal", "warning"].includes(reference.pressure) &&
      candidate.pressure === reference.pressure &&
      reference.count >= 2 &&
      candidate.count >= 2,
    "workbench-memory-incomplete-os-window",
  );
  check(
    candidate.available.max <= reference.available.min &&
      reference.available.max - candidate.available.min <= allowance &&
      candidate.free.max <= reference.free.max + allowance &&
      candidate.ideResident.min >= reference.ideResident.min - 256 * 1024 ** 2,
    "workbench-memory-skip-pressure-trials-differ",
  );
}

function combineMemoryFailures(primary, secondary) {
  if (
    primary instanceof Error &&
    Object.isExtensible(primary) &&
    Object.getOwnPropertyDescriptor(primary, "cause")?.configurable !== false
  ) {
    const causes = Object.hasOwn(primary, "cause") ? [primary.cause, secondary] : [secondary];
    Object.defineProperty(primary, "cause", {
      configurable: true,
      value: new AggregateError(causes, "Additional Workbench memory failure"),
    });
    return primary;
  }
  return new AggregateError([primary, secondary], "Workbench memory observation failed");
}

function interruptedMemoryWork(result, signal) {
  return result.reason === signal.reason || result.reason?.cause === signal.reason;
}

export async function guardMemoryObservation(guard, work) {
  const controller = new globalThis.AbortController();
  const { signal } = controller;
  const task = (job) =>
    Promise.resolve()
      .then(() => job(signal))
      .finally(() => controller.abort());
  const [closed, result] = await Promise.allSettled([task(guard), task(work)]);
  if (closed.status === "rejected" && !interruptedMemoryWork(closed, signal)) {
    if (result.status === "rejected" && !interruptedMemoryWork(result, signal))
      throw combineMemoryFailures(closed.reason, result.reason);
    throw closed.reason;
  }
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

function usingMemoryDeadline(ms, code, work) {
  return guardMemoryObservation(async (signal) => {
    await wait(ms, undefined, { signal });
    check(false, code);
  }, work);
}

function whileSampling(sample, work) {
  return guardMemoryObservation(async (signal) => {
    while (!signal.aborted) {
      await wait(observerIntervalMs, undefined, { signal });
      await sample();
    }
  }, work);
}

async function observeMemoryWindow(sampler, phase, work) {
  const samples = [await sampler(phase, true)];
  const result = await whileSampling(
    async () => samples.push(await sampler(phase)),
    async (signal) => {
      const outcome = await work(signal);
      samples.push(await sampler(phase, true));
      return outcome;
    },
  );
  return { result, host: hostWindow(samples) };
}

function exactRemoteOrigin(value) {
  check(
    typeof value === "string" && URL.canParse(value),
    "workbench-memory-remote-litellm-required",
  );
  const url = new URL(value);
  const name = url.hostname;
  check(
    url.protocol === "https:" &&
      url.origin === value &&
      name.includes(".") &&
      isIP(name) === 0 &&
      !/(?:^|\.)localhost\.?$/iu.test(name),
    "workbench-memory-remote-litellm-required",
  );
}

function relayBaseUrl(value) {
  check(typeof value === "string" && URL.canParse(value), "workbench-memory-litellm-relay");
  const url = new URL(value);
  check(
    url.protocol === "http:" &&
      url.hostname === "127.0.0.1" &&
      url.port &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash,
    "workbench-memory-litellm-relay",
  );
  return url.href;
}

function exactWorkbenchProfile(profile) {
  check(
    profile?.provider === "litellm" &&
      profile.transport === "observed-tls-relay" &&
      typeof profile.modelId === "string" &&
      profile.modelId.length > 0 &&
      /^[a-f0-9]{64}$/u.test(profile.modelSha256),
    "workbench-memory-remote-litellm-required",
  );
  exactRemoteOrigin(profile.origin);
}

function memoryProfileConfiguration(profile) {
  exactWorkbenchProfile(profile);
  const text = readOwnerPrivateFile(profile.configPath, { maxBytes: 65536 });
  check(
    text && !/"(?:apiKey|apiKeySecretRef|accessToken|password|authorization)"\s*:/iu.test(text),
    "workbench-memory-profile-credential-storage",
  );
  const { providers, capabilities } = JSON.parse(text);
  check(
    providers?.length === 1 &&
      providers[0]?.modelId === profile.modelId &&
      capabilities?.length === 1 &&
      capabilities[0]?.id === profile.modelId &&
      capabilities[0].kind === "chat",
    "workbench-memory-remote-litellm-required",
  );
  return relayBaseUrl(providers[0].baseUrl);
}

function authorizedMemoryEnvironment(profile, relay) {
  return () => {
    const env = profile.environment();
    const token = profile.modelId.replace(/[^A-Za-z0-9]/gu, "_").toUpperCase();
    const apiKey = `KEIKO_MODEL_${token}_API_KEY`;
    const baseURL = `KEIKO_MODEL_${token}_BASE_URL`;
    check(
      Object.keys(env).every((key) => key === apiKey || key === baseURL) &&
        typeof env[apiKey] === "string" &&
        env[apiKey].length > 0,
      "workbench-memory-scoped-environment",
    );
    if (env[baseURL] !== undefined)
      check(relayBaseUrl(env[baseURL]) === relay, "workbench-memory-litellm-relay");
    return env;
  };
}

async function memoryNativeVersion(page) {
  const response = await page.request.get(readiness, { params: { requestedMode: ask } });
  check(response.ok(), "workbench-memory-native-runtime-required");
  const result = await response.json();
  const observed = result.runtimeVersion;
  check(
    result.runtimeAvailable === true &&
      result.toolProfile === "native" &&
      result.effectiveMode === ask &&
      ["portable-release", "npm-runtime-package"].includes(observed?.origin) &&
      /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(observed.opencode),
    "workbench-memory-native-runtime-required",
  );
  return { origin: observed.origin, version: observed.opencode };
}

function observeUiOrigin(desktop) {
  let blocked = 0;
  const install = () =>
    desktop.context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === desktop.baseURL || ["data:", "blob:"].includes(url.protocol))
        return route.continue();
      blocked += 1;
      return route.abort("blockedbyclient");
    });
  return {
    install,
    assertClean: () => check(blocked === 0, "workbench-memory-unexpected-browser-egress"),
  };
}

const pressurePhases = ["low-available", "pressurized"];
const memoryPhases = ["baseline", ...pressurePhases];

async function configureMemorySession(desktop, profile, artifact, root, stateDir, theme) {
  const { page } = desktop;
  const restrictions = observeUiOrigin(desktop);
  await restrictions.install();
  const runtime = await memoryNativeVersion(page);
  const home = join(root, "git-home");
  mkdirSync(home);
  const repositories = new Map();
  for (const phase of memoryPhases)
    repositories.set(phase, await registerCodingRepository(page, root, phase, home));
  await page.goto("/");
  await assertTheme(page, theme);
  await activate(page, profile.modelId, artifact.productVersion);
  await clickWindowChromeButton(
    page.getByRole("region", { name: /^Settings/u }),
    "Close Settings window",
  );
  return {
    ...desktop,
    stateDir,
    profile,
    runtime,
    repositories,
    assertClean: restrictions.assertClean,
  };
}

function memoryLog(session) {
  return logRows(session.stateDir).map((row) => ({ ...row, ...(row.extra ?? {}) }));
}

function memoryDigest(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function prepareMemoryAttempt(session, frame) {
  const marker = "KEIKO_MEMORY_" + randomUUID().replaceAll("-", "");
  const task = `Reply with exactly ${marker} and finish. Do not call tools, run commands, or change files.`;
  const after = session.profile.checkpoint();
  check(Number.isSafeInteger(after) && after >= 0, "workbench-memory-remote-observation");
  return {
    frame,
    marker,
    task,
    after,
    taskSha256: memoryDigest(task),
    wire: { settled: false },
  };
}

function memoryStartBody(session, attempt, request) {
  if (request.url() !== session.baseURL + runStartPath || request.method() !== "POST") return;
  try {
    const body = request.postDataJSON();
    if (body?.taskIntent === attempt.task) return body;
  } catch {
    return undefined;
  }
}

function startResponseRunId(result) {
  const direct = result?.runId;
  const snapshot = result?.snapshot?.runId;
  if (direct !== undefined && snapshot !== undefined && direct !== snapshot) return;
  return direct ?? snapshot;
}

async function observeMemoryStartReply(wire, request) {
  try {
    const response = await request.response();
    wire.response = response;
    if (!response?.ok() || (await response.finished())) return;
    wire.runId = startResponseRunId(await response.json());
  } catch {
    wire.runId = undefined;
  } finally {
    wire.settled = true;
  }
}

function observeMemoryStart(session, attempt, request) {
  const body = memoryStartBody(session, attempt, request);
  if (!body) return false;
  const { wire } = attempt;
  attempt.posted = {
    modelId: body.modelId,
    requestedMode: body.requestedMode,
    requestId: body.requestId,
  };
  attempt.slot = request.headers()[WORKBENCH_SLOT_HEADER];
  void observeMemoryStartReply(wire, request);
  return true;
}

async function dispatchMemoryStart(lane, phase, attempt, signal) {
  const { session, sampler } = lane;
  const input = attempt.frame.getByRole("textbox", { name: "Task instructions", exact: true });
  const start = attempt.frame.getByRole("button", { name: "Start coding run", exact: true });
  signal.throwIfAborted();
  await input.fill(attempt.task);
  signal.throwIfAborted();
  await start.click({ trial: true });
  signal.throwIfAborted();
  await sampler(phase);
  signal.throwIfAborted();
  const [request, click] = await Promise.allSettled([
    session.page.waitForRequest((request) => observeMemoryStart(session, attempt, request)),
    start.click(),
  ]);
  if (click.status === "rejected") {
    if (request.status === "rejected") throw combineMemoryFailures(click.reason, request.reason);
    throw click.reason;
  }
  if (request.status === "rejected") throw request.reason;
  const { posted, slot } = attempt;
  check(
    posted.requestedMode === ask &&
      posted.modelId === session.profile.modelId &&
      typeof posted.requestId === "string" &&
      posted.requestId.length > 0 &&
      (slot === undefined || parseWorkbenchSlot(slot) !== undefined),
    "workbench-memory-start-intent",
  );
}

function runAdmissionFacts(session, attempt) {
  const rows = memoryLog(session);
  const starts = rows.filter(
    (row) => row.op === startOp && row.taskIntentDigest === attempt.taskSha256,
  );
  if (starts.length === 0) return undefined;
  check(
    starts.length === 1 && typeof starts[0].runId === "string",
    "workbench-memory-run-correlation",
  );
  const [start] = starts;
  const { runId } = start;
  const history = rows.filter((row) => row.correlationId === runId && row.op === memoryOp);
  const terminal = rows.filter(
    (row) => row.correlationId === runId && row.op === terminalOp && row.terminal === true,
  );
  const gateway = rows.filter(
    (row) => row.parentCorrelationId === runId && row.runId === runId && outputOps.has(row.op),
  );
  return { start, runId, history, terminal, gateway };
}

function completedLog(row) {
  return row.completeness === "complete" && row.loss === "none";
}

function validWorkbenchStart(start, runtime, modelId) {
  return (
    completedLog(start) &&
    start.requestedMode === ask &&
    start.effectiveMode === ask &&
    start.runtimeSource === "keiko-sidecar" &&
    start.modelSource === "keiko-model-gateway" &&
    start.opencodeVersion === runtime.version &&
    start.runtimeOrigin === runtime.origin &&
    start.modelIdDigest === memoryDigest(modelId)
  );
}

function connectedGateway(rows) {
  return rows.some((row) => {
    if (
      row.op !== "coding-sidecar.gateway.outcome" ||
      row.outcome !== "accepted" ||
      !row.correlationId
    )
      return false;
    const same = rows.filter((event) => event.correlationId === row.correlationId);
    return (
      same.every(completedLog) &&
      same.some((event) => event.op === "coding-sidecar.gateway.request-validated") &&
      same.some(
        (event) => event.op === "coding-sidecar.gateway.usage-settled" && event.outputBytes > 0,
      )
    );
  });
}

function assertMatchedRemoteTurn(remote) {
  check(
    remote?.tlsVerified === true &&
      remote.originMatched === true &&
      remote.modelMatched === true &&
      Number.isSafeInteger(remote.requests) &&
      Number.isSafeInteger(remote.responses) &&
      remote.responses > 0 &&
      remote.requests >= remote.responses,
    "workbench-memory-remote-turn-unproven",
  );
}

function memoryWait(reason) {
  return reason === "memory-pressure" || reason === "os-memory-pressure";
}

export function assertWorkbenchMemoryOutcome({ admitted, waitReason, terminal, rendered, remote }) {
  if (!admitted && memoryWait(waitReason)) check(false, "workbench-memory-admission-still-queued");
  check(
    admitted && terminal === "succeeded" && rendered === true,
    "workbench-memory-turn-unproven",
  );
  assertMatchedRemoteTurn(remote);
}

function memoryQueueRecord(row) {
  return (
    row?.state === "queued" &&
    memoryWait(row.reason) &&
    row.startingCount === 0 &&
    row.waitingCount === 1 &&
    completedLog(row)
  );
}

export function workbenchMemoryAdmissionQueued(history) {
  return history.some(({ state, reason }) => state === "queued" && memoryWait(reason));
}

export function admittedWithoutWorkbenchMemoryWait({ state, memoryQueued }) {
  return state === "succeeded" && memoryQueued === false;
}

async function waitingAdmission(session, attempt, facts) {
  if (!facts || attempt.wire.settled || !memoryQueueRecord(facts.history.at(-1))) return false;
  const headers = attempt.slot === undefined ? {} : { [WORKBENCH_SLOT_HEADER]: attempt.slot };
  const status = await session.page.request.get(runStatusPath, {
    headers,
    params: { admission: attempt.posted.requestId },
    timeout: 5000,
  });
  if (!status.ok()) return false;
  const { startupMemoryWait } = await status.json();
  if (!memoryWait(startupMemoryWait)) return false;
  const message =
    startupMemoryWait === "os-memory-pressure" ? waitingForPressure : waitingForMemory;
  return attempt.frame
    .getByTestId("coding-runtime-announcement")
    .filter({ hasText: message })
    .first()
    .isVisible();
}

async function settleMemoryStartup(session, attempt, abort) {
  let waitingSince;
  return usingMemoryDeadline(
    turnDeadlineMs,
    "workbench-memory-start-observation-ended",
    async (deadline) => {
      const signal = globalThis.AbortSignal.any([abort, deadline]);
      for (;;) {
        signal.throwIfAborted();
        const facts = runAdmissionFacts(session, attempt);
        const queue = await waitingAdmission(session, attempt, facts);
        if (queue) waitingSince ??= performance.now();
        else waitingSince = undefined;
        if (
          waitingSince !== undefined &&
          performance.now() - waitingSince >= 3 * observerIntervalMs
        )
          return { kind: "queued", facts };
        if (attempt.wire.settled) {
          check(attempt.wire.response?.ok(), "workbench-memory-start-refused");
          check(typeof attempt.wire.runId === "string", "workbench-memory-run-correlation");
          if (facts) {
            check(facts.runId === attempt.wire.runId, "workbench-memory-run-correlation");
            return { kind: "admitted", runId: facts.runId };
          }
        }
        await wait(observerIntervalMs, undefined, { signal });
      }
    },
  );
}

async function proveMemoryTurn(session, attempt, runId, abort) {
  return usingMemoryDeadline(
    turnDeadlineMs,
    "workbench-memory-turn-observation-ended",
    async (deadline) => {
      const signal = globalThis.AbortSignal.any([abort, deadline]);
      for (;;) {
        signal.throwIfAborted();
        const observed = runAdmissionFacts(session, attempt);
        if (observed?.terminal.length > 0)
          return completedMemoryTurn(session, attempt, observed, runId);
        await wait(observerIntervalMs, undefined, { signal });
      }
    },
  );
}

async function completedMemoryTurn(session, attempt, observed, runId) {
  const { start, history, terminal, gateway } = observed;
  check(
    observed.runId === runId &&
      validWorkbenchStart(start, session.runtime, session.profile.modelId),
    "workbench-memory-native-run-identity",
  );
  const admitted = history.filter((row) => row.state === "admitted" && completedLog(row));
  check(
    admitted.length === 1 &&
      terminal.length === 1 &&
      completedLog(terminal[0]) &&
      terminal[0].state === "succeeded",
    "workbench-memory-terminal",
  );
  check(
    (await fixtureRunState(session.page, runId)) === "succeeded" && connectedGateway(gateway),
    "workbench-memory-gateway-settlement",
  );
  await expect(attempt.frame).toHaveAttribute("data-state", "succeeded");
  const reply = attempt.frame.locator(
    'article[data-message-role="assistant"],article[data-role="assistant"]',
  );
  await expect(reply.getByText(attempt.marker, { exact: true }).first()).toBeVisible();
  const remote = session.profile.observe({ after: attempt.after, runMarker: attempt.marker });
  assertWorkbenchMemoryOutcome({ admitted: true, terminal: "succeeded", rendered: true, remote });
  session.assertClean();
  return {
    state: "succeeded",
    memoryQueued: workbenchMemoryAdmissionQueued(history),
    remoteRequests: remote.requests,
    remoteResponses: remote.responses,
  };
}

async function proveQueuedMemoryStart(session, attempt, facts) {
  check(
    facts &&
      validWorkbenchStart(facts.start, session.runtime, session.profile.modelId) &&
      facts.history.every((row) => row.state === "queued" && completedLog(row)) &&
      facts.terminal.length === 0 &&
      facts.gateway.length === 0 &&
      !attempt.wire.settled,
    "workbench-memory-unrelated-start-wait",
  );
  const remote = session.profile.observe({ after: attempt.after, runMarker: attempt.marker });
  check(
    remote.requests === 0 && remote.responses === 0,
    "workbench-memory-early-provider-dispatch",
  );
  await mustReject("workbench-memory-admission-still-queued", () =>
    assertWorkbenchMemoryOutcome({
      admitted: false,
      waitReason: facts.history.at(-1)?.reason,
      terminal: "pending",
      rendered: false,
      remote,
    }),
  );
  return facts.runId;
}

async function markHostPhase(options, sampler, artifact, phase, trial, reference) {
  await sampler(undefined);
  await whileSampling(
    () => sampler(undefined),
    (watch) =>
      usingMemoryDeadline(
        phaseDeadlineMs,
        "workbench-memory-skip-operator-phase-unconfirmed",
        (deadline) =>
          options.awaitHostPhase(phase, {
            trial,
            productVersion: artifact.productVersion,
            signal: globalThis.AbortSignal.any([watch, deadline]),
            reference,
          }),
      ),
  );
  await sampler(phase, true);
}

async function cancelMemoryStart(attempt) {
  const { frame, wire } = attempt;
  const stop = frame.getByRole("button", { name: "Stop run", exact: true });
  if (!wire.settled && (await stop.isVisible())) {
    await stop.click({ timeout: 5000 });
    await expect.poll(() => wire.settled, { timeout: 5000 }).toBe(true);
  }
}

async function stopMemoryAttempt(session, attempt) {
  if (!attempt?.posted) return;
  await withMemoryCleanup(
    () => cancelMemoryStart(attempt),
    () => stopOwnedMemoryRun(session, attempt),
  );
}

async function stopOwnedMemoryRun(session, attempt) {
  const facts = runAdmissionFacts(session, attempt);
  if (facts?.terminal.length > 0) return;
  const { wire } = attempt;
  const { runId } = facts ?? {};
  check(runId || (wire.settled && !wire.response?.ok()), "workbench-memory-run-cleanup");
  if (runId) await stopMemoryRun(session, attempt, runId);
}

async function stopMemoryRun(session, attempt, runId) {
  const response = await session.page.request.post(fixtureRunPath(runId, "/stop"), {
    headers: { "X-Keiko-CSRF": "1" },
    data: { requestId: runId },
    timeout: 5000,
  });
  check(
    response.ok() || runAdmissionFacts(session, attempt)?.terminal.length > 0,
    "workbench-memory-run-cleanup",
  );
}

async function startObservedTrial(lane, phase, frame, attemptOwner, abort) {
  const { session } = lane;
  const attempt = prepareMemoryAttempt(session, frame);
  attemptOwner.current = attempt;
  await dispatchMemoryStart(lane, phase, attempt, abort);
  const launched = await settleMemoryStartup(session, attempt, abort);
  if (launched.kind === "admitted") {
    return {
      kind: "admitted",
      proof: await proveMemoryTurn(session, attempt, launched.runId, abort),
    };
  }
  const queuedRunId = await proveQueuedMemoryStart(session, attempt, launched.facts);
  check(phase !== "baseline", "workbench-memory-baseline-queued");
  return { kind: "queued", queuedRunId };
}

async function recoverObservedTrial(lane, phase, attempt, queuedRunId) {
  const { options, sampler, artifact, session } = lane;
  const after = session.readAdmission().length;
  await markHostPhase(options, sampler, artifact, "recovered", phase);
  const { host, result } = await observeMemoryWindow(sampler, "recovered", async (abort) => {
    const resumed = await settleMemoryStartup(session, attempt, abort);
    check(
      resumed.kind === "admitted" && resumed.runId === queuedRunId,
      "workbench-memory-original-start-not-resumed",
    );
    return proveMemoryTurn(session, attempt, resumed.runId, abort);
  });
  const readings = session.readAdmission().slice(after);
  const last = readings.at(-1)?.sample;
  const admission = assertInstalledAdmissionsWindow(
    readings.filter(({ sample }) => sample === last),
    host,
    "recovered",
    artifact.productVersion,
  );
  return { host, admission, ...result };
}

function observeMemoryStarts(session) {
  let dispatches = 0;
  const record = (request) => {
    if (request.method() === "POST" && request.url() === session.baseURL + runStartPath)
      dispatches++;
  };
  session.page.on("request", record);
  return {
    count: () => dispatches,
    stop: () => session.page.off("request", record),
  };
}

function requireSingleMemoryStart(dispatches) {
  check(dispatches === 1, "workbench-memory-duplicate-start");
}

async function observeTrial(lane, phase, frame, attempt, reference, starts) {
  const { artifact, sampler, session } = lane;
  const after = session.readAdmission().length;
  const { host, result } = await observeMemoryWindow(sampler, phase, (signal) =>
    startObservedTrial(lane, phase, frame, attempt, signal),
  );
  const admission = assertInstalledAdmissionsWindow(
    session.readAdmission().slice(after),
    host,
    phase,
    artifact.productVersion,
  );
  if (reference) {
    assertComparableWorkbenchPressure(reference.host, host);
    assertComparableBffMemory(reference.admission, admission);
  }
  requireSingleMemoryStart(starts.count());
  if (result.kind === "admitted") {
    check(
      phase !== "baseline" || admittedWithoutWorkbenchMemoryWait(result.proof),
      "workbench-memory-baseline-queued",
    );
    return { host, admission, ...result.proof };
  }
  const recovery = await recoverObservedTrial(lane, phase, attempt.current, result.queuedRunId);
  requireSingleMemoryStart(starts.count());
  check(recovery.memoryQueued, "workbench-memory-recovery-queue-history");
  return { host, admission, state: "queued-memory-pressure", recovery };
}

async function measureMemoryTrial(lane, phase, reference) {
  const { options, sampler, artifact, session } = lane;
  await markHostPhase(options, sampler, artifact, phase, phase, reference?.host);
  const frame = await openWorkbench(session, phase);
  const attempt = {};
  const starts = observeMemoryStarts(session);
  return withMemoryCleanup(
    () => observeTrial(lane, phase, frame, attempt, reference, starts),
    () => {
      starts.stop();
      return stopMemoryAttempt(session, attempt.current);
    },
  );
}

async function releaseTrialPressure({ options, sampler, artifact }, phase) {
  await usingMemoryDeadline(
    phaseDeadlineMs,
    "workbench-memory-pressure-release-unconfirmed",
    (signal) =>
      options.awaitHostPhase("recovered", {
        trial: phase + "-cleanup",
        productVersion: artifact.productVersion,
        signal,
      }),
  );
  await sampler("recovered", true);
}

function memoryTrial(lane, phase, reference) {
  if (phase === "baseline") return measureMemoryTrial(lane, phase, reference);
  return withMemoryCleanup(
    () => measureMemoryTrial(lane, phase, reference),
    () => releaseTrialPressure(lane, phase),
  );
}

async function withMemoryCleanup(exercise, cleanup) {
  const [result] = await Promise.allSettled([Promise.resolve().then(exercise)]);
  const [released] = await Promise.allSettled([Promise.resolve().then(cleanup)]);
  if (released.status === "rejected") {
    if (result.status === "rejected")
      return withCaseCleanup(Promise.reject(result.reason), () => Promise.reject(released.reason));
    throw released.reason;
  }
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

async function closeMemorySession(desktop, profile) {
  const [desktopResult] = await Promise.allSettled([Promise.resolve().then(() => desktop?.stop())]);
  const [profileResult] = await Promise.allSettled([Promise.resolve().then(() => profile.close())]);
  if (desktopResult.status === "rejected") {
    if (profileResult.status === "rejected")
      throw combineMemoryFailures(desktopResult.reason, profileResult.reason);
    throw desktopResult.reason;
  }
  if (profileResult.status === "rejected") throw profileResult.reason;
}

const memoryViewSource = `
import childProcess from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
const { parent, path, capacity, witness } = measurement;
if (process.ppid !== parent || process.argv[2] !== "ui")
  throw new Error("workbench-memory-preload-owner");
const hostPhysicalBytes = os.totalmem();
const osAvailable = process.availableMemory.bind(process);
const sysctl = childProcess.spawnSync;
const match = (module) => new Error().stack?.includes("/coding-runtime/" + module + ".js:");
const health = path + "/journal-state";
writeFileSync(health, "ready", { flag: "wx", mode: 0o600 });
let sample = 0;
let current;
let journalFailed = false;
function observe(reading) {
  if (journalFailed) return;
  const name = path + "/" + String(reading.sample).padStart(4, "0");
  try {
    if (reading.sample > 8192) throw new Error("workbench-memory-sample-limit");
    writeFileSync(name + ".pending", JSON.stringify(reading), { flag: "wx", mode: 0o600 });
    renameSync(name + ".pending", name + ".json");
  } catch {
    journalFailed = true;
    writeFileSync(health, "error", { flag: "r+" });
  }
}
os.totalmem = () => capacity;
process.availableMemory = () => {
  const osAvailableBytes = osAvailable();
  const availableBytes = Math.min(capacity, osAvailableBytes);
  if (match("nativeRuntimeStartupMemoryAdmission") && match("productionOpenCodeBackend")) {
    const reading = { sample: ++sample, osAvailableBytes, availableBytes };
    current = reading;
    queueMicrotask(() => observe(reading));
  }
  return availableBytes;
};
childProcess.spawnSync = function (...args) {
  const result = Reflect.apply(sysctl, this, args);
  if (current && args[0] === "/usr/sbin/sysctl" && args[1]?.[1] === "kern.memorystatus_vm_pressure_level"
    && match("hostMemoryPressure") && match("nativeRuntimeStartupMemoryAdmission")) {
    const level = Number(String(result.stdout).trim());
    current.pressure = result.status === 0 && [1, 2, 4].includes(level) ? level : 0;
  }
  return result;
};
syncBuiltinESMExports();
const exported = (await import("node:os")).totalmem();
writeFileSync(witness, JSON.stringify({
  physicalBytes: exported, hostPhysicalBytes, parent: process.ppid, child: process.pid,
}), { flag: "wx", mode: 0o600 });
`;

export function memoryViewPreload(scope, simulated = true) {
  const preload = join(scope, "workbench-memory-view.mjs");
  const witness = join(scope, "workbench-memory-view.json");
  const journal = join(scope, "workbench-admission-observations");
  mkdirSync(journal, { mode: 0o700 });
  const capacity = simulated ? customerMemoryBytes : totalmem();
  const measurement = { parent: process.pid, path: journal, capacity, witness };
  writeFileSync(
    preload,
    "const measurement = " + JSON.stringify(measurement) + ";\n" + memoryViewSource,
    {
      flag: "wx",
      mode: 0o600,
    },
  );
  return { preload: pathToFileURL(preload).href, witness, journal };
}

function assertInstalledMemoryView(witness) {
  const source = readOwnerPrivateFile(witness, { maxBytes: 512 });
  check(source, "workbench-memory-bff-view-unverified");
  const { physicalBytes, hostPhysicalBytes, parent, child } = JSON.parse(source);
  check(
    physicalBytes === customerMemoryBytes &&
      hostPhysicalBytes === totalmem() &&
      parent === process.pid &&
      Number.isSafeInteger(child) &&
      child > 1 &&
      child !== parent,
    "workbench-memory-bff-view-unverified",
  );
}

export function installedAdmissionReadings(journal) {
  const health = readOwnerPrivateFile(join(journal, "journal-state"), { maxBytes: 16 });
  check(health === "ready", "workbench-memory-bff-admission-journal");
  return readdirSync(journal)
    .filter((name) => /^\d{4}\.json$/u.test(name))
    .sort()
    .map((name, index) => {
      const source = readOwnerPrivateFile(join(journal, name), { maxBytes: 256 });
      check(source, "workbench-memory-bff-admission-missing");
      const record = JSON.parse(source);
      check(record.sample === index + 1, "workbench-memory-bff-admission-sequence");
      return record;
    });
}

export function assertInstalledAdmissionsWindow(samples, host, phase, version) {
  check(samples.length > 0, "workbench-memory-bff-admission-unobserved");
  for (const sample of samples) assertBffAvailable(sample, host, phase);
  const expected = phase === "pressurized" ? 2 : 1;
  const pressure = samples.filter((reading) => Object.hasOwn(reading, "pressure"));
  if (version === correctedVersion)
    check(
      pressure.length === samples.length &&
        pressure.every((reading) => reading.pressure === expected),
      "workbench-memory-bff-pressure-unobserved",
    );
  else check(pressure.length === 0, "workbench-memory-reference-pressure-witness");
  return {
    reads: samples.length,
    available: memoryRange(samples, "availableBytes"),
    pressureReads: pressure.length,
    ...(pressure.length === 0 ? {} : { pressure: phase === "pressurized" ? "warning" : "normal" }),
  };
}

export function assertComparableBffMemory(reference, candidate) {
  const allowance = Math.floor(customerMemoryBytes * 0.01);
  check(
    candidate.available.max <= reference.available.min &&
      reference.available.max - candidate.available.min <= allowance,
    "workbench-memory-skip-bff-trials-differ",
  );
}

function assertBffAvailable(sample, host, phase) {
  check(
    Number.isSafeInteger(sample.sample) &&
      sample.sample > 0 &&
      safeBytes(sample.osAvailableBytes, host.hostPhysicalBytes) &&
      sample.availableBytes === Math.min(customerMemoryBytes, sample.osAvailableBytes),
    "workbench-memory-bff-reading-invalid",
  );
  if (phase === "baseline" || phase === "recovered")
    check(sample.availableBytes >= customerMemoryBytes * 0.4, "workbench-memory-bff-roomy-reading");
  else {
    const [minimum, maximum] = customerAvailableRange;
    const floor =
      phase === "pressurized" && host.hostPhysicalBytes > customerMemoryBytes
        ? realPressureFloor
        : customerMemoryBytes * minimum;
    check(
      sample.availableBytes >= floor && sample.availableBytes <= customerMemoryBytes * maximum,
      "workbench-memory-bff-reading-outside-trial",
    );
  }
}

async function withMemorySession(options, artifact, label, exercise) {
  const { root, theme, remoteProfile } = options;
  const scope = join(root, label);
  const stateDir = join(scope, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const profile = await remoteProfile({ artifact, stateDir, theme });
  let desktop;
  return withMemoryCleanup(
    async () => {
      const relay = memoryProfileConfiguration(profile);
      const view = memoryViewPreload(scope, options.memoryHost.kind === "simulated-macos");
      desktop = await startInstalledDesktop({
        artifact,
        stateDir,
        theme,
        configPath: profile.configPath,
        env: authorizedMemoryEnvironment(profile, relay),
        preload: view.preload,
      });
      assertInstalledMemoryView(view.witness);
      const session = await configureMemorySession(
        desktop,
        profile,
        artifact,
        scope,
        stateDir,
        theme,
      );
      return await exercise({
        ...session,
        readAdmission: () => installedAdmissionReadings(view.journal),
      });
    },
    () => closeMemorySession(desktop, profile),
  );
}

async function runMemoryLane(options, sampler, artifact, label, reference) {
  await markHostPhase(options, sampler, artifact, "baseline", "session-setup");
  return withMemorySession(options, artifact, label, async (session) => {
    const lane = { options, sampler, artifact, session };
    const observations = {};
    for (const phase of memoryPhases)
      observations[phase] = await memoryTrial(
        lane,
        phase,
        phase === "baseline" ? undefined : reference?.observations[phase],
      );
    return {
      version: artifact.productVersion,
      runtime: session.runtime,
      modelSha256: session.profile.modelSha256,
      origin: session.profile.origin,
      observations,
    };
  });
}

function closeFailedMemoryProof(code, observation) {
  try {
    check(false, code);
  } catch (error) {
    error.memoryAdmission = observation;
    throw error;
  }
}

export function isOfficialWorkbenchMemoryReference(artifact, integrity) {
  return (
    artifact?.productVersion === referenceVersion &&
    artifact.from === "npm" &&
    integrity === referenceNpmIntegrity
  );
}

export function isOfficialWorkbenchMemoryCandidate(artifact, integrity) {
  return (
    artifact?.productVersion === correctedVersion &&
    artifact.from === "npm" &&
    integrity === correctedNpmIntegrity
  );
}

export function correctWorkbenchMemoryLanes(observations) {
  const { pressurized } = observations;
  return (
    admittedWithoutWorkbenchMemoryWait(observations["low-available"]) &&
    pressurized.state === "queued-memory-pressure" &&
    pressurized.recovery?.state === "succeeded" &&
    pressurized.recovery.memoryQueued === true
  );
}

// `bin` is <package>/dist/cli/index.js.
function installsPublishedFiles({ bin }, payloadSha256) {
  return packagePayloadDigest(resolve(bin, "../../..")) === payloadSha256;
}

function requireMemoryLabInputs(options) {
  const { artifact, previousArtifact, remoteProfile, awaitHostPhase, theme } = options;
  check(theme === "light" || theme === "dark", "workbench-memory-theme-unconfirmed");
  check(
    typeof remoteProfile === "function" &&
      (options.memoryHost?.kind === "simulated-macos" || typeof awaitHostPhase === "function"),
    "workbench-memory-skip-inputs-unavailable",
  );
  check(
    isOfficialWorkbenchMemoryReference(previousArtifact, options.previousArtifactIntegrity) &&
      previousArtifact.bin !== artifact?.bin &&
      installsPublishedFiles(previousArtifact, referenceNpmPayloadSha256),
    "workbench-memory-skip-1-7-0-artifact-required",
  );
  check(
    isOfficialWorkbenchMemoryCandidate(artifact, options.artifactIntegrity) &&
      installsPublishedFiles(artifact, correctedNpmPayloadSha256),
    "workbench-memory-skip-1-7-1-artifact-required",
  );
}

async function compareInstalledMemoryAdmission(options, sampler) {
  const { memoryHost, artifact, previousArtifact, theme } = options;
  const { origin: priorOrigin, ...prior } = await runMemoryLane(
    options,
    sampler,
    previousArtifact,
    "release-1-7-0",
  );
  check(
    pressurePhases.every((phase) => prior.observations[phase].state === "queued-memory-pressure"),
    "workbench-memory-reference-did-not-reproduce",
  );
  const { origin: candidateOrigin, ...candidate } = await runMemoryLane(
    options,
    sampler,
    artifact,
    "candidate",
    prior,
  );
  check(
    candidateOrigin === priorOrigin && candidate.modelSha256 === prior.modelSha256,
    "workbench-memory-provider-identity-changed",
  );
  const proof = {
    platform: "darwin",
    arch: process.arch,
    theme,
    hostKind: memoryHost.kind,
    physicalBytes: customerMemoryBytes,
    hostPhysicalBytes: totalmem(),
    ...(memoryHost.kind === "simulated-macos" ? { simulatedWorkload: desktopWorkload } : {}),
    provider: "remote-litellm-observed-tls",
    reference: prior,
    candidate,
  };
  if (!admittedWithoutWorkbenchMemoryWait(candidate.observations["low-available"]))
    closeFailedMemoryProof("workbench-memory-admission-still-queued", proof);
  if (!correctWorkbenchMemoryLanes(candidate.observations))
    closeFailedMemoryProof("workbench-memory-warning-did-not-hold", proof);
  return { status: "passed", negativeControl: "passed", memoryAdmission: proof };
}

export async function installedWorkbenchMemoryAdmission(options) {
  requireMemoryLabInputs(options);
  const { memoryHost } = options;
  if (memoryHost?.kind !== "simulated-macos")
    return compareInstalledMemoryAdmission(options, await macCustomerSampler(memoryHost));
  await preflightSimulatedMemoryHost(memoryHost);
  assertPressureExecutionAuthority();
  const workload = pressureAllocator(customerWorkloadBytes, customerWorkloadBytes);
  let allocator;
  return withMemoryCleanup(
    async () => {
      await establishDesktopWorkload(workload);
      // The worker's memory floor is the safety bound; the count only has to fit the host.
      const hostChunks = Math.floor(totalmem() / allocationChunk);
      allocator = pressureAllocator(0, hostChunks * allocationChunk);
      const simulated = { ...memoryHost, owner: workload };
      const sampler = await macCustomerSampler(simulated);
      return compareInstalledMemoryAdmission(
        {
          ...options,
          memoryHost: simulated,
          awaitHostPhase: (phase, context) =>
            prepareSimulatedPressure({ allocator, sampler, phase, ...context }),
        },
        sampler,
      );
    },
    () =>
      withMemoryCleanup(
        () => allocator?.stop(),
        () => workload.stop(),
      ),
  );
}

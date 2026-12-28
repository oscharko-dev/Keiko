#!/usr/bin/env node
// Runs one production-native Workbench journey, with the deterministic provider on host loopback.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { clearTimeout, setTimeout } from "node:timers";

import {
  CUSTOMER_SHAPE_API_KEY,
  CUSTOMER_SHAPE_MODEL,
  CUSTOMER_SHAPE_REPLY,
  startCustomerShapeLiteLlmTwin,
  writeCustomerShapeGatewayConfig,
} from "../lib/customer-shape-litellm-twin.mjs";
import { CODING_RUNTIME_RELEASES_FILE, reviewedRelease } from "../lib/coding-runtime-releases.mjs";
import { resolveHostExecutable } from "../lib/host-executable.mjs";
import { obtainPackageTarball, selectStepNodePackage } from "../lib/portable-step-node.mjs";
import { openJourneyWorkerCustody } from "./journey-worker-custody.mjs";
import {
  activityLogLines,
  withNpmRuntimeFailureEvidence,
} from "../lib/customer-shape-evidence.mjs";
import {
  ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
  isActivityLogCorrelationId,
} from "../../packages/keiko-contracts/dist/observability.js";
import { OPENCODE_PINNED_VERSION } from "../../packages/keiko-contracts/dist/opencode-runtime-pins.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SERVER = join(ROOT, "packages", "keiko-server");
const SUITE = join(SERVER, "src", "coding-runtime", "productionOpenCodeBackend.functional.test.ts");
const JOURNEY = "completes the exact Windows candidate turn through the shipping supervisor";
const WORKER_CUSTODY = import.meta.resolve("./journey-worker-custody.mjs");
const PROBE_TIMEOUT_MS = 210_000;
const MAX_PROGRESS_BYTES = 1_024;
const MAX_REPORT_BYTES = 256 * 1_024;
const WINDOWS_RUNTIME_PACKAGE = "@oscharko-dev/keiko-coding-runtime-win32-x64";
const TAR_TIMEOUT_MS = 300_000;

function compiledPackageArgument([option, packageDir, ...rest]) {
  if (option !== "--compiled-package" || rest.length > 0 || !isAbsolute(packageDir ?? "")) {
    throw new Error("Windows candidate journey expects --compiled-package <absolute package path>");
  }
  return packageDir;
}

export function readWindowsCandidateSource(
  args,
  {
    checkout = ROOT,
    readStdin = () => readFileSync(0, "utf8"),
    workDir = tmpdir(),
    download = spawnSync,
    report = (message) => process.stderr.write(`${message}\n`),
  } = {},
) {
  if (args.length === 0) {
    const { packageDir, body, supervisorSha256 } = JSON.parse(readStdin());
    return { kind: "signed-candidate", packageDir, body, supervisorSha256 };
  }
  const packageDir = compiledPackageArgument(args);
  const installed = verifyInstalledCompiledPackage(checkout, packageDir);
  return {
    kind: "compiled-pin",
    packageDir: approvedPackageDir({ checkout, packageDir, installed, workDir, download, report }),
  };
}

function verifyInstalledCompiledPackage(checkout, packageDir) {
  const { optionalDependencies } = JSON.parse(readFileSync(join(checkout, "package.json"), "utf8"));
  const expectedVersion = optionalDependencies?.[WINDOWS_RUNTIME_PACKAGE];
  const { name, version } = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  if (
    name !== WINDOWS_RUNTIME_PACKAGE ||
    typeof expectedVersion !== "string" ||
    version !== expectedVersion
  ) {
    throw new Error(
      "Windows candidate journey requires the Windows runtime selected by this checkout",
    );
  }
  return version;
}

/**
 * The package the journey runs. Until a new runtime version is published, the manifest still
 * selects the previous one (release-publish-workflow.md), whose OpenCode this build refuses. The
 * journey then runs the reviewed package that carries the approved OpenCode, taken from its
 * transport prerelease and held to the register's size and digests. It never runs nothing.
 */
function approvedPackageDir({ checkout, packageDir, installed, workDir, download, report }) {
  const register = JSON.parse(readFileSync(join(checkout, CODING_RUNTIME_RELEASES_FILE), "utf8"));
  const carried = reviewedRelease(register, installed).find(
    (entry) => entry.target === "windows-x64",
  )?.opencodeVersion;
  if (carried === OPENCODE_PINNED_VERSION) return packageDir;
  let selected;
  try {
    selected = selectStepNodePackage(register, OPENCODE_PINNED_VERSION);
  } catch (error) {
    throw new Error(
      `Windows candidate journey found no reviewed package with OpenCode ${OPENCODE_PINNED_VERSION}`,
      { cause: error },
    );
  }
  report(
    `Windows candidate journey checks the reviewed package ${selected.version}: ` +
      `the selected ${installed} carries another OpenCode than this build approves`,
  );
  return extractReviewedPackage(selected, workDir, download);
}

function extractReviewedPackage(selected, workDir, download) {
  const refusal = `Windows candidate journey could not take the reviewed package ${selected.version}`;
  const folder = mkdtempSync(join(workDir, "keiko-reviewed-package-"));
  let tarball;
  try {
    tarball = obtainPackageTarball(selected, { cacheDir: folder, run: download });
  } catch (error) {
    const reason = error instanceof Error ? error.message : "download failed";
    throw new Error(
      `${refusal} from the prerelease coding-runtime-${selected.version}: ${reason}`,
      {
        cause: error,
      },
    );
  }
  const integrity = `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`;
  if (integrity !== selected.integrity) throw new Error(`${refusal}: its integrity differs`);
  // GNU tar reads `C:\...` as a remote host, so the archive is named relative to its folder (#4068).
  const extracted = spawnSync(
    resolveHostExecutable("tar"),
    ["-xzf", `./${basename(tarball)}`, "-C", relative(dirname(tarball), folder) || "."],
    { cwd: dirname(tarball), timeout: TAR_TIMEOUT_MS },
  );
  if (extracted.status !== 0) throw new Error(`${refusal}: it could not be unpacked`);
  return join(folder, "package");
}

async function runJourney({ inputPath, reportPath, stateDir, vitestEntry, deadlineMs }) {
  const custody = await openJourneyWorkerCustody();
  // The BFF and the evidence writers live in the Vitest worker. The Activity Log accepts a writer
  // only on a main thread, so the worker is a process. Its custody preload ends it with the runner
  // on deadline or a runner error. The native supervisor owns its own tree.
  const child = spawn(
    process.execPath,
    [
      vitestEntry,
      "run",
      SUITE,
      "--testNamePattern",
      JOURNEY,
      "--pool=forks",
      "--maxWorkers=1",
      "--execArgv=--import=" + WORKER_CUSTODY,
      "--reporter=json",
      "--outputFile.json=" + reportPath,
    ],
    {
      cwd: SERVER,
      env: {
        ...process.env,
        KEIKO_STATE_DIR: stateDir,
        KEIKO_LOG_LEVEL: "info",
        KEIKO_OPENCODE_WINDOWS_QUALIFICATION_INPUT: inputPath,
        ...custody.environment,
      },
      stdio: "ignore",
      windowsHide: true,
    },
  );
  const outcome = await waitForJourneyRunner(child, deadlineMs);
  // Evidence is read only once no worker is left.
  await custody.settle();
  if (outcome === "worker-deadline" || outcome === "worker-failed") return { outcome };

  const report = readPrivateJson(reportPath, MAX_REPORT_BYTES);
  if (outcome === "exited") {
    return completedJourney(report, "failed")
      ? { outcome: "journey-failed", failedAtLine: failedSuiteLine(report) }
      : { outcome: "worker-failed" };
  }
  return { outcome, report };
}

function waitForJourneyRunner(child, deadlineMs) {
  return new Promise((resolve) => {
    let failed = false;
    let expired = false;
    const timeout = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      expired = true;
      child.kill("SIGKILL");
    }, deadlineMs);
    child.once("error", () => {
      failed = true;
    });
    // The error event can precede teardown. Read file evidence only after the child closes.
    child.once("close", (status) => {
      clearTimeout(timeout);
      if (expired) resolve("worker-deadline");
      else if (failed || status === null) resolve("worker-failed");
      else resolve(status === 0 ? "passed" : "exited");
    });
  });
}

function readPrivateJson(path, maximumBytes) {
  try {
    const file = lstatSync(path);
    if (!file.isFile() || file.size > maximumBytes) return undefined;
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // A worker can stop before it publishes a complete file. The reporter still has the log.
    return undefined;
  }
}

function readJourneyProgress(path) {
  const { stage, runId, state, failureCode, runStartFailure, startRequestId } =
    readPrivateJson(path, MAX_PROGRESS_BYTES) ?? {};
  if (typeof stage !== "string") return {};
  if (
    (stage === "run-start" || stage === "run-observation") &&
    runId !== ACTIVITY_LOG_UNKNOWN_CORRELATION_ID &&
    isActivityLogCorrelationId(runId)
  )
    return { stage, runId, snapshot: { state, failureCode } };
  return stage === "run-start" ? { stage, runStartFailure, startRequestId } : { stage };
}

function isJourneyFile(file) {
  return (
    typeof file?.name === "string" &&
    relative(SUITE, file.name) === "" &&
    Array.isArray(file.assertionResults)
  );
}

function completedJourney(report, status) {
  const files = report?.testResults;
  if (!Array.isArray(files) || files.length !== 1 || report.success !== (status === "passed"))
    return false;
  const [file] = files;
  if (!isJourneyFile(file) || file.status !== status) return false;
  const executed = file.assertionResults.filter((assertion) => assertion?.status === status);
  return executed.length === 1 && executed[0]?.title === JOURNEY;
}

// Which expectation failed, as a line number of the journey suite. The failure message itself can
// hold a body or a private path, so nothing else of it leaves the worker's report.
function failedSuiteLine(report) {
  const messages = report.testResults[0].assertionResults.flatMap(
    (assertion) => assertion?.failureMessages ?? [],
  );
  const line = new RegExp(`${basename(SUITE).replaceAll(".", "\\.")}:(\\d+):\\d+`, "u").exec(
    messages.join("\n"),
  )?.[1];
  return line === undefined ? undefined : Number(line);
}

function shutdownWasVerified(stateDir) {
  try {
    const shutdown = activityLogLines(stateDir).filter(
      (line) => line?.op === "server.runtime.shutdown",
    );
    const [started, completed] = shutdown;
    const id = started?.correlationId;
    return (
      shutdown.length === 2 &&
      isActivityLogCorrelationId(id) &&
      id !== ACTIVITY_LOG_UNKNOWN_CORRELATION_ID &&
      completed.correlationId === id &&
      started.state === "started" &&
      completed.state === "completed" &&
      completed.runtimeShutdown === "ended" &&
      completed.cleanup === "completed"
    );
  } catch {
    // Missing or unreadable proof leaves the private state in place.
    return false;
  }
}

function reclaimCandidateScratch(scratch, owner, shutdownVerified) {
  if (!shutdownVerified) {
    process.stderr.write(
      "Windows candidate journey kept its private state: no proof of a completed shutdown\n",
    );
    return;
  }
  try {
    const current = lstatSync(scratch, { bigint: true, throwIfNoEntry: false });
    if (!current?.isDirectory() || current.dev !== owner.dev || current.ino !== owner.ino) return;
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    process.stderr.write("Windows candidate journey could not reclaim its private state\n");
  }
}

function prepareJourney(scratch, twin, candidate) {
  const inputPath = join(scratch, "candidate.json");
  const configPath = join(scratch, "gateway.json");
  const reportPath = join(scratch, "report.json");
  const evidencePath = join(scratch, "evidence.json");
  const progressPath = join(scratch, "progress.json");
  const stateDir = join(scratch, "state");
  writeCustomerShapeGatewayConfig(configPath, twin.baseUrl);
  const model = {
    id: CUSTOMER_SHAPE_MODEL,
    key: CUSTOMER_SHAPE_API_KEY,
    reply: CUSTOMER_SHAPE_REPLY,
  };
  writeFileSync(
    inputPath,
    JSON.stringify({ ...candidate, configPath, evidencePath, model, progressPath, stateDir }),
    { flag: "wx", mode: 0o600 },
  );
  return { inputPath, reportPath, evidencePath, progressPath, stateDir };
}

export async function probeCandidate(
  scratch,
  twin,
  candidate,
  {
    vitestEntry = join(ROOT, "node_modules", "vitest", "vitest.mjs"),
    deadlineMs = PROBE_TIMEOUT_MS,
    report,
    reclaimScratch = false,
  } = {},
) {
  const owner = reclaimScratch ? lstatSync(scratch, { bigint: true }) : undefined;
  let canReclaim = false;
  try {
    const { inputPath, reportPath, evidencePath, progressPath, stateDir } = prepareJourney(
      scratch,
      twin,
      candidate,
    );
    return await withNpmRuntimeFailureEvidence(
      { stateDir, target: "windows-x64", receiptPath: evidencePath, report },
      async (progress) => {
        const journey = await runJourney({
          inputPath,
          reportPath,
          stateDir,
          vitestEntry,
          deadlineMs,
        });
        if (owner?.isDirectory() && ["passed", "journey-failed"].includes(journey.outcome))
          canReclaim = shutdownWasVerified(stateDir);
        Object.assign(progress, readJourneyProgress(progressPath));
        if (journey.outcome !== "passed") {
          const { outcome: workerOutcome, failedAtLine } = journey;
          Object.assign(progress, { workerOutcome, failedAtLine });
          throw new Error("Windows candidate test did not pass");
        }

        progress.stage = "admission-evidence";
        if (!completedJourney(journey.report, "passed"))
          throw new Error("Windows candidate journey lacked an executed assertion");
        if (!twin.requests.some(({ stream }) => stream === true))
          throw new Error("Windows candidate journey did not reach the model transport");
        return JSON.parse(readFileSync(evidencePath, "utf8"));
      },
    );
  } catch {
    throw new Error("Windows candidate journey failed");
  } finally {
    if (owner !== undefined) reclaimCandidateScratch(scratch, owner, canReclaim);
  }
}

// A held file must not replace the journey's own verdict.
function removeWorkDir(workDir) {
  try {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    process.stderr.write("Windows candidate journey could not reclaim its package folder\n");
  }
}

async function qualify() {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new Error("Windows candidate journey requires the Windows x64 host");
  const workDir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-windows-package-")));
  try {
    const candidate = readWindowsCandidateSource(process.argv.slice(2), { workDir });
    const twin = await startCustomerShapeLiteLlmTwin();
    try {
      const scratch = realpathSync(mkdtempSync(join(tmpdir(), "keiko-windows-candidate-")));
      const evidence = await probeCandidate(scratch, twin, candidate, { reclaimScratch: true });
      process.stdout.write(JSON.stringify(evidence) + "\n");
    } finally {
      await twin.close();
    }
  } finally {
    removeWorkDir(workDir);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    await qualify();
  } catch (error) {
    console.error(
      error instanceof Error && error.message.startsWith("Windows candidate journey")
        ? error.message
        : "Windows candidate journey could not collect its proof",
    );
    process.exitCode = 1;
  }
}

#!/usr/bin/env node
// Runs one production-native Workbench journey, with the deterministic provider on host loopback.
import { spawn } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { clearTimeout, setTimeout } from "node:timers";

import {
  CUSTOMER_SHAPE_API_KEY,
  CUSTOMER_SHAPE_MODEL,
  CUSTOMER_SHAPE_REPLY,
  startCustomerShapeLiteLlmTwin,
  writeCustomerShapeGatewayConfig,
} from "../lib/customer-shape-litellm-twin.mjs";
import { openJourneyWorkerCustody } from "./journey-worker-custody.mjs";
import {
  activityLogLines,
  withNpmRuntimeFailureEvidence,
} from "../lib/customer-shape-evidence.mjs";
import {
  ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
  isActivityLogCorrelationId,
} from "../../packages/keiko-contracts/dist/observability.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SERVER = join(ROOT, "packages", "keiko-server");
const SUITE = join(SERVER, "src", "coding-runtime", "productionOpenCodeBackend.functional.test.ts");
const JOURNEY = "completes the exact Windows candidate turn through the shipping supervisor";
const WORKER_CUSTODY = import.meta.resolve("./journey-worker-custody.mjs");
const PROBE_TIMEOUT_MS = 210_000;
const MAX_PROGRESS_BYTES = 1_024;
const MAX_REPORT_BYTES = 256 * 1_024;
const WINDOWS_RUNTIME_PACKAGE = "@oscharko-dev/keiko-coding-runtime-win32-x64";

export function readWindowsCandidateSource(
  args,
  { checkout = ROOT, readStdin = () => readFileSync(0, "utf8") } = {},
) {
  if (args.length === 0) {
    const { packageDir, body, supervisorSha256 } = JSON.parse(readStdin());
    return { kind: "signed-candidate", packageDir, body, supervisorSha256 };
  }
  const [option, packageDir] = args;
  if (args.length !== 2 || option !== "--compiled-package" || !isAbsolute(packageDir)) {
    throw new Error("Windows candidate journey expects --compiled-package <absolute package path>");
  }
  verifyInstalledCompiledPackage(checkout, packageDir);
  return { kind: "compiled-pin", packageDir };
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
    return { outcome: completedJourney(report, "failed") ? "journey-failed" : "worker-failed" };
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
          progress.workerOutcome = journey.outcome;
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

async function qualify() {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new Error("Windows candidate journey requires the Windows x64 host");
  const candidate = readWindowsCandidateSource(process.argv.slice(2));
  const twin = await startCustomerShapeLiteLlmTwin();
  try {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "keiko-windows-candidate-")));
    const evidence = await probeCandidate(scratch, twin, candidate, { reclaimScratch: true });
    process.stdout.write(JSON.stringify(evidence) + "\n");
  } finally {
    await twin.close();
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

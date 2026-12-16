#!/usr/bin/env node
// Runs one production-native Workbench journey, with the deterministic provider on host loopback.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CUSTOMER_SHAPE_API_KEY,
  CUSTOMER_SHAPE_MODEL,
  CUSTOMER_SHAPE_REPLY,
  startCustomerShapeLiteLlmTwin,
  writeCustomerShapeGatewayConfig,
} from "../lib/customer-shape-litellm-twin.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SERVER = join(ROOT, "packages", "keiko-server");
const SUITE = join(SERVER, "src", "coding-runtime", "productionOpenCodeBackend.functional.test.ts");
const JOURNEY = "completes the exact Windows candidate turn through the shipping supervisor";
const PROBE_TIMEOUT_MS = 210_000;

function runJourney(inputPath, reportPath) {
  const child = spawn(
    process.execPath,
    [
      join(ROOT, "node_modules", "vitest", "vitest.mjs"),
      "run",
      SUITE,
      "--testNamePattern",
      JOURNEY,
      "--maxWorkers=4",
      "--reporter=json",
      "--outputFile.json=" + reportPath,
    ],
    {
      cwd: SERVER,
      env: { ...process.env, KEIKO_OPENCODE_WINDOWS_QUALIFICATION_INPUT: inputPath },
      stdio: "ignore",
      windowsHide: true,
      timeout: PROBE_TIMEOUT_MS,
    },
  );
  return new Promise((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (status) => resolve(status === 0));
  });
}

function journeyPassed(report) {
  const files = report.testResults;
  if (report.success !== true || files?.length !== 1) return false;
  const [file] = files;
  return (
    relative(SUITE, file.name) === "" &&
    file.status === "passed" &&
    file.assertionResults.filter((assertion) => assertion.status === "passed").length === 1 &&
    file.assertionResults.some(({ status, title }) => status === "passed" && title === JOURNEY)
  );
}

async function probeCandidate(scratch, twin, candidate) {
  const inputPath = join(scratch, "candidate.json");
  const configPath = join(scratch, "gateway.json");
  const reportPath = join(scratch, "report.json");
  const evidencePath = join(scratch, "evidence.json");
  writeCustomerShapeGatewayConfig(configPath, twin.baseUrl);
  const model = {
    id: CUSTOMER_SHAPE_MODEL,
    key: CUSTOMER_SHAPE_API_KEY,
    reply: CUSTOMER_SHAPE_REPLY,
  };
  writeFileSync(inputPath, JSON.stringify({ ...candidate, configPath, evidencePath, model }), {
    flag: "wx",
    mode: 0o600,
  });

  if (!(await runJourney(inputPath, reportPath)))
    throw new Error("Windows candidate journey failed");
  if (!journeyPassed(JSON.parse(readFileSync(reportPath, "utf8"))))
    throw new Error("Windows candidate journey lacked an executed assertion");
  if (!twin.requests.some(({ stream }) => stream === true))
    throw new Error("Windows candidate journey did not reach the model transport");
  return JSON.parse(readFileSync(evidencePath, "utf8"));
}

async function qualify() {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new Error("Windows candidate journey requires the Windows x64 host");
  const candidate = JSON.parse(readFileSync(0, "utf8"));
  const scratch = mkdtempSync(join(tmpdir(), "keiko-windows-candidate-"));
  try {
    const twin = await startCustomerShapeLiteLlmTwin();
    try {
      process.stdout.write(JSON.stringify(await probeCandidate(scratch, twin, candidate)) + "\n");
    } finally {
      await twin.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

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

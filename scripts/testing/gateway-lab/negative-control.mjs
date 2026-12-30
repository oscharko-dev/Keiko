// Run the same measurement against two built checkouts. A dead fixture, a missing module
// or a failed build says nothing about whether the instrument detects a public-registry read.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, URL } from "node:url";
import { isDirectStart, labVersion } from "./run.mjs";

const runner = fileURLToPath(new URL("run.mjs", import.meta.url));
const latest = "2.0.0";

function singleCheck(result) {
  if (
    result.lab !== "gateway-only" ||
    typeof result.labVersion !== "string" ||
    result.publicEgressAttempted !== false ||
    !Array.isArray(result.egressAttempts) ||
    result.egressAttempts.length !== 0 ||
    !Array.isArray(result.cases) ||
    result.cases.length !== 1 ||
    result.cases[0]?.id !== "update-check"
  )
    throw new Error("Missing gateway update-check result");
  return result.cases[0];
}

export function checkUpdatePair(fixedExit, fixed, priorExit, prior) {
  const positive = singleCheck(fixed);
  const negative = singleCheck(prior);
  if (
    fixedExit !== 0 ||
    fixed.passed !== true ||
    positive.status !== "passed" ||
    positive.details.latestVersion !== latest
  )
    throw new Error("Positive gateway control failed");
  if (
    priorExit !== 1 ||
    prior.passed !== false ||
    prior.labVersion !== fixed.labVersion ||
    negative.status !== "failed" ||
    negative.reason !== "update-host-blocked-before-proxy"
  )
    throw new Error("Expected the earlier check to refuse the proxied host");
}

async function measure(nexus, root, out) {
  const child = spawn(
    process.execPath,
    [runner, "--grep", "update-check", "--nexus", nexus, "--keiko-root", root, "--out", out],
    {
      stdio: "ignore",
      env: {
        PATH: process.env.PATH,
        TMPDIR: tmpdir(),
        GATEWAY_LAB_USER: "fixture",
        GATEWAY_LAB_PASSWORD: "isolated-loopback-fixture",
      },
    },
  );
  const [code] = await once(child, "close");
  if (code !== 0 && code !== 1) throw new Error("Gateway lab interrupted");
  const report = JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
  if (report.labVersion !== labVersion()) throw new Error("Wrong gateway instrument");
  return { code, report };
}

function loopbackRegistry(request, response) {
  if (request.method !== "GET") return response.writeHead(405).end();
  if (request.url === "/service/rest/v1/status") return response.writeHead(200).end();
  if (
    !request.url?.startsWith("/repository/keiko-lab-npm-group/") ||
    !request.url.includes("keiko")
  )
    return response.writeHead(404).end();
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ latest, "dist-tags": { latest } }));
}

export async function proveUpdateRegression(root) {
  if (!root) throw new Error("Supply a built pre-fix checkout");
  const dir = mkdtempSync(join(tmpdir(), "keiko-gateway-control-"));
  const server = createServer(loopbackRegistry);
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const nexus = "http://127.0.0.1:" + String(server.address().port);
    const fixed = await measure(
      nexus,
      resolve(import.meta.dirname, "../../.."),
      join(dir, "fixed"),
    );
    const prior = await measure(nexus, resolve(root), join(dir, "prior"));
    checkUpdatePair(fixed.code, fixed.report, prior.code, prior.report);
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (isDirectStart(process.argv[1], import.meta.url)) {
  try {
    await proveUpdateRegression(process.argv[2]);
    process.stdout.write(
      "PASS gateway control: current exit 0, previous exit 1 for the blocked public registry\n",
    );
  } catch {
    process.stderr.write("FAIL gateway control: the update regression was not demonstrated\n");
    process.exitCode = 1;
  }
}

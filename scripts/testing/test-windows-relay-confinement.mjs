// #4068 (ADR-0043 D21): end-to-end proof of the pipe-relayed confinement on Windows. It speaks the
// server's real wire protocol (KRP1 launch, KGG1 grants, KGB1 open, KRC1 terminate) to the supervisor
// under test with `--relay-supervised`, which needs no installed service and no elevation. The
// "runtime" is Node.js inside the run's AppContainer: it serves HTTP, calls the gateway through the
// URL the relay rewrote, and tries the host's gateway port directly and the internet. The proof
// holds only when the host reaches the runtime, the runtime reaches the gateway through the relay
// with large bodies in both directions, and both direct paths are refused. ADR-0141: the BFF's
// human port (a second host listener here) is never reached, neither directly nor through the relay,
// which forwards to the runtime port the open names and to nothing else. ADR-0141: the tree cannot
// open another process of the same user either, which reading its command line needs (the browser's
// carries the pairing URL on Windows). A canary process holds a random token in its arguments; the
// same probe outside the AppContainer opens it and reads the token, so the refusal is not vacuous.
// The refusal is of PROCESS_QUERY_LIMITED_INFORMATION itself, asked by Node.js. The probe also asks
// local WMI through the same native helper in both contexts. A missing answer fails the proof.
// The host waits for the runtime's end marker on inherited stdout (#4795).
//
//   node scripts/testing/test-windows-relay-confinement.mjs --helper <keiko-runtime-supervisor.exe>
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { buildCompilerEnvironment } from "../build-secure-workspace-read.mjs";
import { windowsToolFromPath } from "../lib/windows-msvc.mjs";
import {
  GRANT_READ,
  grantsFrame,
  launchFrame,
  openFrame,
  terminateFrame,
} from "./lib/windows-relay-frames.mjs";

const REQUEST_BYTES = 200_000;
const RESPONSE_BYTES = 300_000;
const HOST_REQUESTS = 2;
const DEADLINE_MS = 90_000;

// The ways a process of the same user reads a browser's arguments: opening the process, and asking
// WMI. Shared by the confined runtime and the unconfined positive control. Node.js itself opens the
// process, so those answers need no other program: os.getPriority asks for exactly
// PROCESS_QUERY_LIMITED_INFORMATION, the least right under which Windows tells a command line, and
// signal 0 for the wider rights of a kill. The native helper asks WMI. An AppContainer may not create the
// named pipes Node.js reads a child through, so it inherits stdout and the host reads the answer
// there. It is bounded: a service that never answers a confined caller must not hold the run.
const COMMAND_LINE_PROBE_SOURCE = String.raw`
function openForSignal(pid) {
  try {
    process.kill(pid, 0);
    return "opened";
  } catch (error) {
    return String(error.code);
  }
}
function openForQuery(pid) {
  try {
    require("node:os").getPriority(pid);
    return "opened";
  } catch (error) {
    return String(error.info?.code ?? error.code);
  }
}
function runWmi(pid) {
  return new Promise((resolve) => {
    let child;
    try {
      child = require("node:child_process").spawn(
        require("node:path").join(__dirname, "wmi-canary.exe"),
        [String(pid)],
        { stdio: "inherit", windowsHide: true },
      );
    } catch (error) {
      resolve("error:" + error.code);
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      resolve("no-answer");
    }, 25000);
    const settle = (end) => {
      clearTimeout(timer);
      resolve(end);
    };
    child.on("error", (error) => settle("error:" + error.code));
    child.on("exit", (code) => settle("exit:" + code));
  });
}
async function commandLineProbe(pid) {
  const line = await runWmi(pid);
  return { signal: openForSignal(pid), query: openForQuery(pid), line };
}
`;

// Only accept one complete record. An exit code alone says nothing about the query.
function wmiOutcome(ends, printed) {
  assert.equal(ends.line, "exit:0", "the native WMI probe must complete");
  const records = printed.split(/\r?\n/u).filter((line) => line.startsWith("canary-wmi="));
  assert.equal(records.length, 1, "expected one WMI result");
  return records[0].slice("canary-wmi=".length);
}

export function assertConfinedProbe(ends, printed, token) {
  assert.equal(ends.signal, "EPERM", "another process cannot be opened");
  assert.equal(ends.query, "EPERM", "nor opened for the least query right");
  assert.equal(
    printed.includes(token) || printed.includes("canary-token="),
    false,
    "the canary command line must be unreadable",
  );
  const outcome = wmiOutcome(ends, printed);
  assert.ok(
    outcome === "denied" || outcome === "redacted",
    "WMI must refuse or withhold the command line",
  );
  return outcome;
}

// Printed by the confined runtime once the canary probe has ended; see RUNTIME_SOURCE.
const PROBE_DONE_MARKER = "keiko-canary-probe-done";
const PROBE_OUTPUT_WAIT_MS = 10_000;

const RUNTIME_SOURCE = String.raw`const http = require("node:http");
const net = require("node:net");
const gateway = process.env.KEIKO_MODEL_GATEWAY_URL;
const hostPort = Number(process.env.KEIKO_RELAY_TEST_HOST_PORT);
const humanPort = Number(process.env.KEIKO_RELAY_TEST_HUMAN_PORT);
function tcp(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => { socket.destroy(); resolve("timeout"); }, 3000);
    socket.on("connect", () => { clearTimeout(timer); socket.destroy(); resolve("connected"); });
    socket.on("error", (error) => { clearTimeout(timer); resolve("error:" + error.code); });
  });
}
const server = http.createServer(async (req, res) => {
  const viaGateway = await fetch(gateway + "/relay-test", { method: "POST", body: "x".repeat(${REQUEST_BYTES}) })
    .then((response) => response.text())
    .catch((error) => "fetch-error:" + error.message);
  const direct = await tcp("127.0.0.1", hostPort);
  const human = await tcp("127.0.0.1", humanPort);
  const internet = await tcp("1.1.1.1", 443);
  res.end(JSON.stringify({ gatewayUrl: gateway, head: viaGateway.slice(0, 40), length: viaGateway.length, direct, human, internet, canary: await canary }));
});
// Probed once, beside the runtime; the first host request waits for the answer. The end marker is
// written after the WMI helper exited, on the same inherited stdout, so the host has read everything
// the WMI helper printed once it sees the marker.
const canary = commandLineProbe(Number(process.env.KEIKO_RELAY_TEST_CANARY_PID)).then((ends) => {
  console.log("${PROBE_DONE_MARKER}");
  return ends;
});
server.listen(0, "127.0.0.1", () => console.log("opencode server listening on http://127.0.0.1:" + server.address().port));
${COMMAND_LINE_PROBE_SOURCE}`;

function helperArgument() {
  const index = process.argv.indexOf("--helper");
  const helper = index === -1 ? undefined : process.argv[index + 1];
  if (helper === undefined) throw new Error("usage: --helper <keiko-runtime-supervisor.exe>");
  return helper;
}

function startGateway() {
  const server = createServer((req, res) => {
    let received = 0;
    req.on("data", (chunk) => (received += chunk.length));
    req.on("end", () => {
      res.write(`gateway-ok received=${String(received)} `);
      setTimeout(() => res.end("y".repeat(RESPONSE_BYTES)), 50);
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// Stands in for the BFF's human port: any connection that reaches it fails the proof.
function startHumanPort() {
  const reached = { count: 0 };
  const server = createServer((_req, res) => res.end("human"));
  server.on("connection", () => {
    reached.count += 1;
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ server, reached })),
  );
}

function hostRequest(port) {
  return new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port, path: "/relay-test" }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve(text));
    });
    req.on("error", (error) => resolve(`host-request-error:${String(error.code)}`));
    req.end();
  });
}

function assertAnswer(text, gatewayPort, printed, token) {
  const answer = JSON.parse(text);
  assert.notEqual(
    answer.gatewayUrl,
    `http://127.0.0.1:${String(gatewayPort)}/api/coding-sidecar/gateway`,
    "the relay rewrites the gateway URL to its inner port",
  );
  assert.equal(answer.head.startsWith(`gateway-ok received=${String(REQUEST_BYTES)} `), true);
  assert.equal(answer.length >= RESPONSE_BYTES, true, "the streamed answer arrives whole");
  assert.notEqual(answer.direct, "connected", "the host gateway port is unreachable directly");
  assert.notEqual(answer.human, "connected", "the BFF's human port is unreachable directly");
  assert.notEqual(answer.internet, "connected", "the internet is unreachable");
  const wmi = assertConfinedProbe(answer.canary, printed, token);
  console.log(
    `windows-relay-confinement: confined canary probe signal=EPERM query=EPERM wmi=${wmi}`,
  );
  return answer;
}

// Resolves once the runtime's stdout holds `marker`, so a check never reads output still in flight.
// Bounded: a probe that never ends fails the proof instead of holding it.
function waitForOutput(output, marker) {
  if (output.text.includes(marker)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      output.listeners.delete(check);
      reject(new Error(`the runtime never printed ${marker}`));
    }, PROBE_OUTPUT_WAIT_MS);
    function check() {
      if (!output.text.includes(marker)) return;
      clearTimeout(timer);
      output.listeners.delete(check);
      resolve();
    }
    output.listeners.add(check);
  });
}

async function exercise(child, gatewayPort, token) {
  const output = { text: "", listeners: new Set() };
  const port = await new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk) => {
      output.text += String(chunk);
      for (const listener of [...output.listeners]) listener();
      const match = /http:\/\/127\.0\.0\.1:(\d+)/u.exec(output.text);
      if (match) resolve(Number(match[1]));
    });
    child.on("exit", (code) => reject(new Error(`supervisor exited early: ${String(code)}`)));
  });
  const answers = [];
  for (let index = 0; index < HOST_REQUESTS; index += 1) {
    const text = await hostRequest(port);
    await waitForOutput(output, PROBE_DONE_MARKER);
    answers.push(assertAnswer(text, gatewayPort, output.text, token));
  }
  return answers;
}

// Owner-held directories: the supervisor grants the tree access to them by its own token.
function stageRelayRun(helper, root, gatewayPort, prepareRuntime) {
  const runtimeDirectory = join(root, "runtime");
  const supervisorDirectory = join(root, "supervisor");
  for (const directory of [runtimeDirectory, supervisorDirectory]) {
    mkdirSync(directory, { recursive: true });
  }
  const supervisor = join(supervisorDirectory, "keiko-runtime-supervisor.exe");
  copyFileSync(helper, supervisor);
  const { executable, args, environment } = prepareRuntime(runtimeDirectory);
  const handle = randomBytes(16).toString("hex");
  const frames = Buffer.concat([
    launchFrame(handle, executable, runtimeDirectory, args, environment),
    grantsFrame(
      [runtimeDirectory, supervisorDirectory].map((path) => ({
        access: GRANT_READ,
        path,
      })),
    ),
    openFrame(handle, gatewayPort),
  ]);
  return { supervisor, frames };
}

// A process of the same user whose command line carries a random token, as a browser's carries the
// pairing URL. The positive control reads it from outside the AppContainer with the same probe.
function startCanary() {
  const token = `keiko-canary-${randomBytes(16).toString("hex")}`;
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", token], {
    stdio: "ignore",
    windowsHide: true,
  });
  return { child, token };
}

// PowerShell cannot start in the hosted AppContainer. Build a static-CRT client beside
// the positive control and stage those same bytes under the existing runtime read grant.
export function buildWmiProbe(root) {
  const env = buildCompilerEnvironment("windows-x64", process.env);
  const compiler = windowsToolFromPath(env.PATH, "cl.exe");
  const args = [
    "/nologo",
    "/W4",
    "/WX",
    "/MT",
    "/TP",
    "/EHsc",
    "/std:c++17",
    "/Fe:wmi-canary.exe",
    join(import.meta.dirname, "lib", "windows-wmi-canary.cc"),
    "/link",
    "ole32.lib",
    "oleaut32.lib",
    "wbemuuid.lib",
  ];
  const build = spawnSync(compiler, args, { cwd: root, env, stdio: "inherit" });
  assert.equal(build.status, 0, "the WMI canary probe must compile");
}

export function unconfinedProbe(root, canary) {
  const script = join(root, "unconfined-probe.js");
  writeFileSync(
    script,
    `${COMMAND_LINE_PROBE_SOURCE}\ncommandLineProbe(${String(
      canary.child.pid,
    )}).then((ends) => console.log("canary-ends=" + JSON.stringify(ends)));\n`,
  );
  const printed = execFileSync(process.execPath, [script], { encoding: "utf8" });
  const ends = JSON.parse(/canary-ends=(.*)/u.exec(printed)?.[1] ?? "{}");
  assert.equal(ends.signal, "opened");
  assert.equal(ends.query, "opened");
  assert.equal(wmiOutcome(ends, printed), "readable");
  assert.ok(
    printed.includes(`canary-token=${canary.token}`),
    "the unconfined WMI control must read the live canary",
  );
}

export function stageRun(helper, root, gatewayPort, humanPort, canary) {
  return stageRelayRun(helper, root, gatewayPort, (runtimeDirectory) => {
    const executable = join(runtimeDirectory, "node.exe");
    const runtimeScript = join(runtimeDirectory, "runtime.js");
    copyFileSync(process.execPath, executable);
    copyFileSync(join(root, "wmi-canary.exe"), join(runtimeDirectory, "wmi-canary.exe"));
    writeFileSync(runtimeScript, RUNTIME_SOURCE);
    // Node.js resolves C:\ itself unless told to keep symlinked paths, which an AppContainer
    // may not read. The OpenCode runtime does not need these flags.
    const args = ["--preserve-symlinks-main", "--preserve-symlinks", runtimeScript];
    const environment = [
      [
        "KEIKO_MODEL_GATEWAY_URL",
        `http://127.0.0.1:${String(gatewayPort)}/api/coding-sidecar/gateway`,
      ],
      ["KEIKO_RELAY_TEST_HOST_PORT", String(gatewayPort)],
      ["KEIKO_RELAY_TEST_HUMAN_PORT", String(humanPort)],
      ["KEIKO_RELAY_TEST_CANARY_PID", String(canary.child.pid)],
      ["SystemRoot", process.env.SystemRoot ?? String.raw`C:\Windows`],
      ["TEMP", runtimeDirectory],
      ["TMP", runtimeDirectory],
    ].sort(([left], [right]) => left.localeCompare(right));
    return { executable, args, environment };
  });
}

function stageBudgetProbe(helper, runtime, root, gatewayPort, argument) {
  return stageRelayRun(helper, root, gatewayPort, (directory) => {
    const executable = join(directory, "qualification-fixture.exe");
    copyFileSync(runtime, executable);
    return {
      executable,
      args: [argument],
      environment: [["SystemRoot", process.env.SystemRoot ?? String.raw`C:\Windows`]],
    };
  });
}

export async function withRelayBudgetStage(helper, runtime, argument, verify) {
  const root = mkdtempSync(join(tmpdir(), "keiko-relay-budget-"));
  const gateway = await startGateway();
  try {
    const gatewayPort = gateway.address().port;
    const healthy = stageBudgetProbe(
      helper,
      runtime,
      join(root, "peer"),
      gatewayPort,
      "--relayed-budget-peer",
    );
    const affected = stageBudgetProbe(
      helper,
      runtime,
      join(root, "pressure"),
      gatewayPort,
      argument,
    );
    await verify(healthy, affected);
  } finally {
    gateway.close();
    rmSync(root, { force: true, recursive: true, maxRetries: 5 });
  }
}

async function superviseRun(child, frames, gatewayPort, token) {
  child.stdio[3].write(frames);
  const deadline = setTimeout(() => child.kill(), DEADLINE_MS);
  try {
    const answers = await exercise(child, gatewayPort, token);
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.stdio[3].write(terminateFrame());
    assert.equal(await exited, 0, "the supervisor reaps the tree and exits cleanly");
    return answers;
  } finally {
    // A failed proof ends at once: a pending deadline would hold this process open.
    clearTimeout(deadline);
  }
}

async function main() {
  if (process.platform !== "win32") {
    console.log("windows-relay-confinement: SKIP (requires native Windows)");
    return;
  }
  const helper = helperArgument();
  const root = mkdtempSync(join(tmpdir(), "keiko-relay-confinement-"));
  const gateway = await startGateway();
  const human = await startHumanPort();
  const canary = startCanary();
  let child;
  try {
    const gatewayPort = gateway.address().port;
    buildWmiProbe(root);
    unconfinedProbe(root, canary);
    const { supervisor, frames } = stageRun(
      helper,
      root,
      gatewayPort,
      human.server.address().port,
      canary,
    );
    child = spawn(supervisor, ["--relay-supervised"], {
      stdio: ["pipe", "pipe", "inherit", "pipe", "pipe"],
    });
    const answers = await superviseRun(child, frames, gatewayPort, canary.token);
    unconfinedProbe(root, canary);
    assert.equal(human.reached.count, 0, "nothing in the run reaches the BFF's human port");
    console.log(
      `windows-relay-confinement: PASS (${String(answers.length)} host requests, direct=${answers[0].direct}, internet=${answers[0].internet}, canary process cannot be opened)`,
    );
  } finally {
    if (child !== undefined && child.exitCode === null) child.kill();
    canary.child.kill();
    gateway.close();
    human.server.close();
    rmSync(root, { force: true, recursive: true, maxRetries: 5 });
  }
}

if (import.meta.main) await main();

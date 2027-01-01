import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { URL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  closeComposerConnectors,
  openComposerConnectors,
} from "../../../../tests/e2e/support/chat-composer.ts";
import { expect } from "@playwright/test";
import {
  campaignVerdict,
  SCENARIOS,
  summarizeRunLog,
} from "../../coding-workbench-lab/chaos-suite.mjs";
import { createChaosState } from "../../coding-workbench-lab/chaos-proxy.mjs";
import { loadTasks } from "../../coding-workbench-lab/lab-common.mjs";
import { logRows } from "../chat/draft-evidence.mjs";
import { activate } from "../chat/session.mjs";
import { assertTheme } from "../desktop/chat.mjs";
import { startInstalledDesktop } from "../desktop/installed-desktop.mjs";
import { check, mustReject, withCaseCleanup } from "../desktop/proof.mjs";
import { mockBarrier } from "../models/mock-barrier.mjs";
import {
  activity,
  control,
  digest,
  finalState,
  history,
  raw,
  requireProof,
  single,
} from "./evidence.mjs";
import { chooseCodingRepository, registerCodingRepository } from "./repository.mjs";

function driverBoundary(log, runId, stopped) {
  const starts = [...log.matchAll(/^\d\d:\d\d:\d\d started (run-\d+) mode (.+)$/gmu)];
  const start = single(starts, "driver start");
  requireProof(start[1] === runId && start[2].startsWith("Ask for approval model "), "driver mode");
  const marker = single([...log.matchAll(/^----- run (run-\d+) -----$/gmu)], "driver run");
  requireProof(
    marker[1] === runId && marker.index > start.index && marker.index > log.indexOf(" final "),
    "driver run",
  );
  const tail = log.slice(marker.index + marker[0].length).trim();
  // execFile reports wb-run's exit 1 for a cancelled run. Do not ignore arbitrary stderr.
  const cancelledCommand =
    /^Command failed: .+[/\\]wb-run\.mjs --task-id C1 --model .+ --approve \S+ --repo .+ --timeout-min \d+$/u;
  requireProof(tail === "" || (stopped && cancelledCommand.test(tail)), "driver error");
}

export function outcome(log, scenario) {
  const state = finalState(log);
  const { runId, final } = summarizeRunLog(log);
  const stopped = state === "cancelled" && ["S5", "S6", "S7"].includes(scenario);
  requireProof(state === "succeeded" || stopped, "scenario outcome");
  driverBoundary(log, runId, stopped);
  return { runId, final, stopped };
}

function checkFault(fault, segment) {
  const expected = createChaosState({ now: () => 0 });
  expected.set(fault);
  const injections = [...segment.matchAll(/^\S+ inject (.+)$/gmu)].map((match) =>
    JSON.parse(match[1]),
  );
  requireProof(injections.length >= 1, "fault absent");
  requireProof(
    injections.every((record) => isDeepStrictEqual(record, expected.consume())),
    "wrong fault",
  );
  if (fault.count !== undefined) requireProof(injections.length === fault.count, "fault count");
  if (fault.mode === "drop") requireProof(segment.includes("drop after 200 bytes"), "drop absent");
  if (fault.mode === "stall")
    requireProof(segment.includes("stall after 200 bytes for 420000 ms"), "stall absent");
  if (fault.mode === "hang")
    requireProof(segment.includes("hang: holding the call open"), "hang absent");
}

function proxySegments(root) {
  const chunks = raw(root, "proxy.log")
    .split(/^\S+ chaos set /gmu)
    .slice(1);
  requireProof(chunks.length === SCENARIOS.length * 2, "fault campaign");
  return SCENARIOS.map(({ fault }, index) => {
    const segment = chunks[index * 2];
    const setting = (text) => JSON.parse(text.split("\n")[0]);
    requireProof(isDeepStrictEqual(setting(segment), fault), "fault plan");
    requireProof(setting(chunks[index * 2 + 1]).mode === "pass", "proxy reset");
    checkFault(fault, segment);
    return [...segment.matchAll(/^(\S+) inject /gmu)].map((match) => match[1]);
  });
}

// Proxy records have a UTC clock but no date. Pair them to the driver's exact run window and reject
// another Coding run in it. Other model traffic is excluded by the dedicated proxy the procedure
// requires. A latency fault must also have delayed this run.
function bindInjections(lines, { runId, stopped }, injections, { delayMs = 0 }) {
  const mine = lines.filter((line) => line.runId === runId);
  const start = single(
    mine.filter((line) => line.op === "coding-runtime.run.started"),
    "scenario start",
  );
  const end = single(
    mine.filter((line) => line.op === "coding-runtime.run.settled" && line.terminal),
    "scenario end",
  );
  requireProof(end.state === (stopped ? "cancelled" : "succeeded"), "scenario settlement");
  const from = Date.parse(start.ts);
  requireProof(
    start.taskIntentDigest === digest(loadTasks().find((task) => task.id === "C1").text),
    "scenario intent",
  );
  const until = Date.parse(end.ts);
  const day = new Date(from).toISOString().slice(0, 10);
  for (const time of injections) {
    const stamp = Date.parse(day + "T" + time + "Z");
    const instant = stamp < from ? stamp + 86400000 : stamp;
    requireProof(instant >= from && instant + delayMs <= until, "fault timing");
  }
  const overlap = lines.some(
    (line) =>
      line.op === "coding-sidecar.gateway.request-validated" &&
      line.runId !== runId &&
      Date.parse(line.ts) >= from &&
      Date.parse(line.ts) <= until,
  );
  requireProof(!overlap, "concurrent proxy");
  return from;
}

function visibleRecovery(lines) {
  const published = lines.filter(
    (line) =>
      line.op === "coding-sidecar.gateway.retry-surfaced" &&
      line.published === true &&
      line.publicationReason === "published",
  );
  const attempt = published.find((line) => line.fact === "retrying");
  requireProof(attempt !== undefined, "retry visibility");
  requireProof(
    published.some(
      (line) =>
        line.fact === "recovered" &&
        line.correlationId === attempt.correlationId &&
        Date.parse(line.ts) >= Date.parse(attempt.ts),
    ),
    "recovery visibility",
  );
}

function gateway(lines, { runId, stopped }, scenario) {
  const mine = lines.filter((line) => line.runId === runId && line.parentCorrelationId === runId);
  const terminal = mine.filter((line) => line.op === "coding-sidecar.gateway.outcome");
  const last = terminal.at(-1);
  requireProof(last?.outcome === (stopped ? "cancelled" : "accepted"), "gateway terminal");
  if (stopped) {
    requireProof(last.cancellationCause === "run-stopped", "uncontrolled cancellation");
    requireProof(
      terminal.every((line) => line.outcome !== "accepted"),
      "cancelled replay",
    );
    return;
  }
  requireProof(
    mine.some(
      (line) =>
        line.op === "coding-sidecar.gateway.usage-settled" &&
        line.correlationId === last.correlationId &&
        line.completionTokens > 0,
    ),
    "scenario usage",
  );
  if (["S1", "S2", "S3"].includes(scenario)) {
    visibleRecovery(mine);
  }
}

function rejectForeignFault(lines, result, scenario, from) {
  const earlier = new Date(from - 1000).toISOString().slice(11, 23);
  control("fault timing", () => bindInjections(lines, result, [earlier], scenario.fault));
  if (!["S1", "S2", "S3"].includes(scenario.id)) return;
  const unrecovered = lines.filter((line) => line.fact !== "recovered");
  control("recovery visibility", () => gateway(unrecovered, result, scenario.id));
}

function checkScenario(root, scenario, summary, lines, injections) {
  const label = scenario.id + "-" + scenario.name;
  const log = raw(root, label + ".log");
  const result = outcome(log, scenario.id);
  const { runId, final, stopped } = result;
  const row = single(
    summary.filter((line) => line.startsWith(label + " ")),
    "summary row",
  );
  requireProof(row.endsWith(" " + runId + " final " + final), "summary outcome");
  const from = bindInjections(lines, result, injections, scenario.fault);
  gateway(lines, result, scenario.id);
  rejectForeignFault(lines, result, scenario, from);
  if (!stopped) {
    const { answer, messages } = history(root, runId, scenario.id + ".history.json");
    requireProof(messages[0].content === loadTasks().find((task) => task.id === "C1").text, "C1");
    const body = log.split("----- answer -----")[1]?.split(/^\S+ driver wb-run:/mu)[0];
    requireProof(body?.includes(answer), "driver answer");
  }
  const failed = log.replace(/^(\S+ final \{.*"state":")[^"]+/mu, "$1failed");
  control("scenario outcome", () => outcome(failed, scenario.id));
  return result;
}

export function chaos(root) {
  const summary = raw(root, "summary.log").trimEnd().split(/\r?\n/u);
  requireProof(summary.length === SCENARIOS.length + 1 && summary.at(-1) === "DONE", "campaign");
  const injections = proxySegments(root);
  const lines = activity(root);
  const rows = SCENARIOS.map((scenario, index) =>
    checkScenario(root, scenario, summary, lines, injections[index]),
  );
  requireProof(new Set(rows.map(({ runId }) => runId)).size === rows.length, "duplicate run");
  requireProof(campaignVerdict(rows).exitCode === 0, "driver campaign");
}

const runtimePath = "/api/coding-workbench/runtime";
const startPath = `${runtimePath}/runs`;
const fixtureHeaders = { "X-Keiko-CSRF": "1" };
const fixtureTask = "Reply with the lab receipt only. Do not edit files or call tools. ";
const fixtureReply = "WORKBENCH_WAIT_RECEIPT";

async function fixtureInput(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    check(bytes <= 2097152, "workbench-fixture-request-size");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sendJson(reply, value, status = 200) {
  reply.writeHead(status, { "content-type": "application/json" });
  reply.end(JSON.stringify(value));
}

function fixtureText(body) {
  const messages = body.messages ?? [];
  const text = messages.findLast(({ role }) => role === "user")?.content;
  if (typeof text === "string") return text;
  return (Array.isArray(text) ? text : []).map((part) => part.text ?? "").join("\n");
}

function fixtureAssistant(body, text) {
  if (body.tools?.some(({ function: tool }) => tool?.name === "report_readiness")) {
    return {
      tool_calls: [
        {
          index: 0,
          id: "lab-readiness-tool",
          type: "function",
          function: { name: "report_readiness", arguments: '{"status":"ok"}' },
        },
      ],
    };
  }
  if (text.includes("stream-ok")) return { content: "stream-ok" };
  if (text.includes("json-ok")) return { content: '{"status":"json-ok"}' };
  return { content: text.includes(fixtureTask) ? fixtureReply : "OK" };
}

export function fixtureAnswer(reply, body, assistant) {
  const message = { role: "assistant", ...assistant };
  const finishReason = message.tool_calls === undefined ? "stop" : "tool_calls";
  const envelope = { id: "lab-workbench-call", model: body.model, created: 0 };
  const usage = { prompt_tokens: 80, completion_tokens: 6, total_tokens: 86 };
  if (body.stream === true) {
    const chunk = { ...envelope, object: "chat.completion.chunk" };
    reply.writeHead(200, { "content-type": "text/event-stream" });
    reply.write(
      `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: message, finish_reason: null }] })}\n\n`,
    );
    reply.write(
      `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage })}\n\n`,
    );
    reply.end("data: [DONE]\n\n");
    return;
  }
  sendJson(reply, {
    ...envelope,
    object: "chat.completion",
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage,
  });
}

async function applyWorkbenchProvider(request, reply, turns) {
  const body = await fixtureInput(request);
  const text = fixtureText(body);
  const turn = turns.find(({ marker }) => text.includes(marker));
  if (turn) {
    turn.attempts++;
    turn.arrivedAt ??= performance.now();
    turn.readyServers ??= turn.observeServers?.();
    if (turn.respond) return turn.respond(reply, body);
    if (turn.hold) {
      reply.once("close", () => {
        turn.closed = true;
      });
      return;
    }
  }
  fixtureAnswer(reply, body, fixtureAssistant(body, text));
}

function retryFileEffect(path) {
  const marker = randomUUID();
  const content = `Retry effect ${marker}\n`;
  const answer = "Retry file effect recorded.";
  const id = "call_retry_" + marker.replaceAll("-", "");
  const release = Promise.withResolvers();
  const turn = {
    marker,
    content,
    answer,
    task: `Write the supplied release lab receipt to retry-effect.txt once, then report completion. ${marker}`,
    attempts: 0,
    writes: 0,
    receipts: 0,
    release: () => release.resolve(true),
  };
  turn.respond = async (reply, body) => {
    if (body.messages?.some((part) => part.role === "tool" && part.tool_call_id === id)) {
      turn.receipts++;
      return fixtureAnswer(reply, body, { content: answer });
    }
    check(
      body.tools?.some(({ function: tool }) => tool?.name === "write"),
      "retry-write-tool",
    );
    const closed = new Promise((resolve) => reply.once("close", () => resolve(false)));
    if (!(await Promise.race([release.promise, closed])) || reply.destroyed) return;
    turn.writes++;
    return fixtureAnswer(reply, body, {
      tool_calls: [
        {
          index: 0,
          id,
          type: "function",
          function: { name: "write", arguments: JSON.stringify({ path, content }) },
        },
      ],
    });
  };
  return turn;
}

export async function scriptedWorkbenchProvider(root) {
  const turns = [];
  const provider = await mockBarrier(root, (request, reply) => {
    void applyWorkbenchProvider(request, reply, turns).catch(() => {
      if (reply.headersSent) reply.destroy();
      else
        sendJson(
          reply,
          { error: { message: "Disposable Workbench fixture rejected its input" } },
          400,
        );
    });
    return true;
  });
  try {
    // The named fixture model's configured capacity is separate from the product's coding floor.
    // This profile belongs only to this loopback invocation and stores no operator credentials.
    const config = JSON.parse(readFileSync(provider.configPath, "utf8"));
    check(config.capabilities.length === 1, "workbench-fixture-profile");
    config.capabilities[0].contextWindow = 65536;
    writeFileSync(provider.configPath, JSON.stringify(config), { mode: 0o600 });
    return {
      ...provider,
      turn(hold = false) {
        const marker = randomUUID();
        const turn = { marker, task: fixtureTask + marker, hold, attempts: 0, closed: false };
        turns.push(turn);
        return turn;
      },
      retryFileEffect(path) {
        const turn = retryFileEffect(path);
        turns.push(turn);
        return turn;
      },
    };
  } catch (error) {
    await provider.stop();
    throw error;
  }
}

async function nativeReadiness(page) {
  const response = await page.request.get(runtimePath + "/readiness", {
    params: { requestedMode: "governed-assist" },
  });
  check(response.ok(), "workbench-readiness-request");
  const ready = await response.json();
  check(
    ready.runtimeAvailable && ready.toolProfile === "native" && ready.runtimeVersion,
    "workbench-native-runtime-required",
  );
}

async function closeWorkbenchSession(desktop, provider) {
  return withCaseCleanup(desktop?.stop(), () => provider.stop());
}

async function prepareWorkbenchRepositories(page, root, labels) {
  const home = join(root, "git-home");
  mkdirSync(home);
  const repositories = new Map();
  for (const label of labels)
    repositories.set(label, await registerCodingRepository(page, root, label, home));
  return repositories;
}

export async function openInstalledWorkbenchSession(
  { root, artifact, theme, recoveryGate, preload },
  labels,
) {
  const stateDir = join(root, "native-workbench-state");
  const provider = await scriptedWorkbenchProvider(root);
  let desktop;
  try {
    desktop = await startInstalledDesktop({
      artifact,
      theme,
      stateDir,
      configPath: provider.configPath,
      recoveryGate,
      preload,
    });
    await nativeReadiness(desktop.page);
    const repositories = await prepareWorkbenchRepositories(desktop.page, root, labels);
    await desktop.page.goto("/");
    await assertTheme(desktop.page, theme);
    await activate(desktop.page, provider.modelId, artifact.productVersion);
    await desktop.page.getByRole("button", { name: "Settings", exact: true }).click();
    return {
      ...desktop,
      provider,
      root,
      stateDir,
      repositories,
      close: () => closeWorkbenchSession(desktop, provider),
    };
  } catch (error) {
    return withCaseCleanup(Promise.reject(error), () => closeWorkbenchSession(desktop, provider));
  }
}

async function installedWorkbenchSession(options, labels, operation) {
  const session = await openInstalledWorkbenchSession(options, labels);
  return withCaseCleanup(operation(session), session.close);
}

export async function openWorkbench({ page, repositories }, label) {
  const repository = repositories.get(label);
  check(repository, "workbench-fixture-repository");
  const frames = page.locator('section[aria-label="Coding Workbench"][data-state]');
  const count = await frames.count();
  await page.getByRole("button", { name: "Coding Workbench", exact: true }).click();
  await expect(frames).toHaveCount(count + 1);
  const frame = frames.last();
  await chooseCodingRepository(frame, repository);
  await expect(
    frame.getByRole("textbox", { name: "Task instructions", exact: true }),
  ).toBeEditable();
  return frame;
}

export async function workbenchAction(frame, path, button) {
  const page = frame.page();
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === path && response.request().method() === "POST",
    ),
    frame.getByRole("button", { name: button, exact: true }).click(),
  ]);
  check(response.ok(), "workbench-runtime-action");
  return response.json();
}

export async function startFixtureRun(frame, turn) {
  await frame.getByRole("textbox", { name: "Task instructions", exact: true }).fill(turn.task);
  const result = await workbenchAction(frame, startPath, "Start coding run");
  const runId = result.runId ?? result.snapshot?.runId;
  check(typeof runId === "string" && /^run-\d+$/u.test(runId), "workbench-runtime-run-id");
  return runId;
}

export function fixtureRunPath(runId, suffix = "") {
  return `${startPath}/${encodeURIComponent(runId)}${suffix}`;
}

export async function fixtureRunSnapshot(page, runId) {
  const response = await page.request.get(fixtureRunPath(runId), { headers: fixtureHeaders });
  check(response.ok(), "workbench-runtime-snapshot");
  const record = await response.json();
  const snapshot = record.snapshot ?? record;
  check(snapshot.runId === runId, "workbench-runtime-snapshot-id");
  return snapshot;
}

export async function fixtureRunState(page, runId) {
  return (await fixtureRunSnapshot(page, runId)).state;
}

// A disposable MCP server, launched by the installed managed host through stdio. Its only tool
// returns a receipt; private milestone files make each initialize release independent of scheduling.
const mcpServerFixture = String.raw`
const { appendFileSync, existsSync } = require("node:fs");
const { join } = require("node:path");
const { createInterface } = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");
const state = process.argv[2];
const record = (operation) => appendFileSync(join(state, "wire"), operation + "\n", { mode: 0o600 });
const tools = [{ name: "echo", description: "Return the lab receipt", inputSchema: { type: "object", properties: {} } }];
let applicationSession = false;
async function handle({ id, method, params }) {
  if (id === undefined) return;
  if (method === "initialize") {
    applicationSession = true;
    record("application:" + process.pid);
    record("initialize");
    while (!existsSync(join(state, "release"))) await delay(25);
    return { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "keiko-disposable-lab", version: "1" } };
  }
  if (method === "tools/list") {
    record("tools/list");
    return { tools };
  }
  if (method === "tools/call" && params.name === "echo") {
    record("tools/call");
    return { content: [{ type: "text", text: "Disposable receipt" }] };
  }
  if (method === "ping") return {};
  throw new Error("unsupported fixture method");
}
const channel = createInterface({ input: process.stdin });
channel.on("line", async (line) => {
  const request = JSON.parse(line);
  try {
    const result = await handle(request);
    if (request.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
  } catch {
    if (request.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Unsupported fixture method" } }) + "\n");
  }
});
const stop = () => { if (applicationSession) record("closed"); process.exit(0); };
channel.once("close", stop);
process.once("SIGTERM", stop);
`;

function makeMcpFixture(root) {
  const script = join(root, "managed-mcp-fixture.cjs");
  writeFileSync(script, mcpServerFixture, { flag: "wx", mode: 0o600 });
  return ["lab-mcp-first", "lab-mcp-second"].map((name) => {
    const state = join(root, name);
    mkdirSync(state, { mode: 0o700 });
    const wire = join(state, "wire");
    return {
      name,
      state,
      wire,
      definition: {
        name,
        enabled: true,
        transport: { kind: "local", command: [process.execPath, script, state] },
        tools: { echo: "read" },
      },
    };
  });
}

function mcpRecords({ wire }) {
  return existsSync(wire) ? readFileSync(wire, "utf8").trim().split("\n") : [];
}

function mcpWire(server) {
  return mcpRecords(server).filter((entry) => !entry.startsWith("application:"));
}

function fixtureChildExited(entry) {
  const pid = Number(/^application:([1-9]\d*)$/u.exec(entry)?.[1]);
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error.code === "ESRCH") return true;
    throw error;
  }
}

async function observeMcpTeardown(servers) {
  await expect
    .poll(() =>
      servers.every((server) =>
        mcpRecords(server)
          .filter((entry) => entry.startsWith("application:"))
          .every(fixtureChildExited),
      ),
    )
    .toBe(true);
}

function releaseMcp(server) {
  server.releasedAt = performance.now();
  writeFileSync(join(server.state, "release"), "\n", { flag: "wx", mode: 0o600 });
}

async function configureMcp(page, servers) {
  const path = "/api/mcp/servers";
  const current = await page.request.get(path);
  check(current.ok(), "workbench-mcp-settings-read");
  const { revision } = await current.json();
  const saved = await page.request.put(path, {
    headers: fixtureHeaders,
    data: { expectedRevision: revision, servers: servers.map(({ definition }) => definition) },
  });
  check(saved.ok(), "workbench-mcp-settings-write");
  const result = await saved.json();
  check(
    isDeepStrictEqual(
      result.servers
        .filter(({ enabled }) => enabled)
        .map(({ name }) => name)
        .sort(),
      servers.map(({ name }) => name).sort(),
    ),
    "workbench-mcp-settings-selection",
  );
}

async function selectMcp(frame, servers) {
  const page = frame.page();
  await openComposerConnectors(frame);
  const list = page.getByRole("region", { name: "MCP servers", exact: true });
  for (const { name } of servers) {
    const choice = list.getByRole("switch", { name: new RegExp("^" + name + "(?:$| )", "u") });
    await expect(choice).toBeEnabled();
    if ((await choice.getAttribute("aria-checked")) === "true") await choice.click();
    await expect(choice).toHaveAttribute("aria-checked", "false");
    await choice.click();
    await expect(choice).toHaveAttribute("aria-checked", "true");
  }
  await closeComposerConnectors(page);
}

function matchingMcpWait(rows, runId) {
  return rows.filter((row) => row.op === "coding-runtime.mcp-readiness" && row.runId === runId);
}

function gatewayValidation(rows, runId) {
  return rows.filter(
    (row) => row.op === "coding-sidecar.gateway.request-validated" && row.runId === runId,
  );
}

function assertMcpWaitSettlement(rows, runId, cancelled) {
  const evidence = matchingMcpWait(rows, runId);
  check(
    evidence.length === 1 &&
      evidence[0].serverCount === 2 &&
      evidence[0].outcome === (cancelled ? "cancelled" : "ready") &&
      evidence[0].pendingCount === (cancelled ? 2 : 0) &&
      evidence[0].loss === "none" &&
      evidence[0].completeness === "complete",
    "workbench-mcp-wait-settlement",
  );
}

export function assertWorkbenchMcpWait(
  {
    runId,
    beforeRelease,
    betweenReleases,
    turn,
    servers,
    cancelled,
    cancelledBeforeRelease,
    startupValidations,
  },
  rows,
) {
  assertMcpWaitSettlement(rows, runId, cancelled);
  check(beforeRelease === 0, "workbench-mcp-prompt-before-ready");
  if (cancelled) {
    check(cancelledBeforeRelease, "workbench-mcp-stop-after-readiness-release");
    check(
      turn.attempts === 0 &&
        gatewayValidation(rows, runId).every(({ correlationId }) =>
          startupValidations.includes(correlationId),
        ),
      "workbench-mcp-prompt-after-stop",
    );
    return;
  }
  check(
    betweenReleases === 0 &&
      turn.attempts === 1 &&
      servers.every(
        ({ releasedAt }) => Number.isFinite(releasedAt) && turn.arrivedAt >= releasedAt,
      ),
    "workbench-mcp-prompt-before-ready",
  );
  check(
    isDeepStrictEqual(
      turn.readyServers,
      servers.map(({ name }) => name),
    ),
    "workbench-mcp-late-tool-discovery",
  );
}

async function openedMcpWait(session, servers) {
  const { page, provider, stateDir } = session;
  await configureMcp(page, servers);
  const frame = await openWorkbench(session, "managed-mcp-wait");
  await selectMcp(frame, servers);
  const turn = provider.turn();
  turn.observeServers = () =>
    servers.filter((server) => mcpWire(server).includes("tools/list")).map(({ name }) => name);
  const runId = await startFixtureRun(frame, turn);
  const phase = frame.getByTestId("coding-runtime-phase");
  await expect(phase).toHaveText("Waiting for 2 MCP servers to start");
  await expect(frame.getByRole("alert")).toHaveCount(0);
  await expect
    .poll(() => servers.map((server) => mcpWire(server)))
    .toEqual([["initialize"], ["initialize"]]);
  let startupValidations;
  await expect
    .poll(() => {
      startupValidations = gatewayValidation(logRows(stateDir), runId).map(
        ({ correlationId }) => correlationId,
      );
      return startupValidations.length;
    })
    .toBeGreaterThan(0);
  check(startupValidations.every(Boolean), "workbench-mcp-startup-identity");
  return { frame, phase, runId, servers, turn, startupValidations, beforeRelease: turn.attempts };
}

async function finishMcpWait(
  session,
  { frame, phase, runId, servers, turn, beforeRelease, startupValidations },
  cancelled,
) {
  let cancelledBeforeRelease = false;
  if (cancelled) {
    await expect(frame.getByRole("button", { name: "Stop run", exact: true })).toBeEnabled();
    await workbenchAction(frame, fixtureRunPath(runId, "/stop"), "Stop run");
    await expect.poll(() => fixtureRunState(session.page, runId)).toBe("cancelled");
    await expect(frame).toHaveAttribute("data-state", "cancelled");
    check(turn.attempts === 0, "workbench-mcp-prompt-after-stop");
    cancelledBeforeRelease = true;
  } else {
    releaseMcp(servers[0]);
    await expect(phase).toHaveText("Waiting for 1 MCP server to start");
    await expect(frame.getByRole("alert")).toHaveCount(0);
    await expect.poll(() => mcpWire(servers[0])).toContain("tools/list");
  }
  const betweenReleases = turn.attempts;
  for (const server of servers) if (server.releasedAt === undefined) releaseMcp(server);
  const state = cancelled ? "cancelled" : "succeeded";
  await expect.poll(() => fixtureRunState(session.page, runId)).toBe(state);
  await expect(frame).toHaveAttribute("data-state", state);
  await expect(frame.getByRole("alert")).toHaveCount(0);
  if (cancelled) {
    await expect
      .poll(() =>
        servers.every((server) =>
          mcpWire(server).some((entry) => entry === "tools/list" || entry === "closed"),
        ),
      )
      .toBe(true);
  } else {
    await expect(frame.getByText(fixtureReply, { exact: true })).toBeVisible();
    await expect.poll(() => mcpWire(servers[1])).toContain("tools/list");
  }
  return {
    runId,
    beforeRelease,
    betweenReleases,
    turn,
    servers,
    cancelled,
    cancelledBeforeRelease,
    startupValidations,
  };
}

async function exerciseOpenedMcpWait(session, servers, cancelled) {
  const opened = await openedMcpWait(session, servers);
  return finishMcpWait(session, opened, cancelled);
}

function exerciseManagedMcpWait(options, root, cancelled, fixture) {
  return installedWorkbenchSession({ ...options, root }, ["managed-mcp-wait"], async (session) => {
    const servers = (fixture.servers = makeMcpFixture(session.root));
    return withCaseCleanup(exerciseOpenedMcpWait(session, servers, cancelled), () => {
      for (const server of servers) if (server.releasedAt === undefined) releaseMcp(server);
    });
  });
}

export async function proveMcpWait(options, cancelled) {
  const root = join(options.root, cancelled ? "mcp-stop" : "mcp-resume");
  const fixture = { servers: undefined };
  const observed = await withCaseCleanup(
    exerciseManagedMcpWait(options, root, cancelled, fixture),
    () => fixture.servers && observeMcpTeardown(fixture.servers),
  );
  const rows = logRows(join(root, "native-workbench-state"));
  assertWorkbenchMcpWait(observed, rows);
  await mustReject("workbench-mcp-wait-settlement", () => assertWorkbenchMcpWait(observed, []));
  await mustReject(
    cancelled ? "workbench-mcp-prompt-after-stop" : "workbench-mcp-prompt-before-ready",
    () => assertWorkbenchMcpWait({ ...observed, turn: { ...observed.turn, attempts: 2 } }, rows),
  );
  if (cancelled) {
    await mustReject("workbench-mcp-stop-after-readiness-release", () =>
      assertWorkbenchMcpWait({ ...observed, cancelledBeforeRelease: false }, rows),
    );
  } else {
    await mustReject("workbench-mcp-late-tool-discovery", () =>
      assertWorkbenchMcpWait({ ...observed, turn: { ...observed.turn, readyServers: [] } }, rows),
    );
  }
}

export async function installedWorkbenchWait(options) {
  await proveMcpWait(options, false);
  await proveMcpWait(options, true);
  return { status: "passed", negativeControl: "passed" };
}

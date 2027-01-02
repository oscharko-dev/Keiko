// Memory-specific packaged-install smoke. Retained separately from installable-package-smoke
// because this flow proves the shipped UI/BFF memory runtime with a fake model provider, while the
// generic install smoke stays fast and focused on the root artifact contract.

import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";

import { SALIENCE_SYSTEM_PROMPT } from "../packages/keiko-memory-capture/dist/salience.js";
import {
  LAUNCHER_SECRET_CHANNEL_ENV,
  LAUNCHER_SECRET_STDIN_CHANNEL,
  writeLauncherSecret,
} from "./lib/dev-launcher-secret.mjs";
import {
  pairSmokeBrowser,
  prepareSmokeUiLaunch,
  unpairedRefusalProblem,
} from "./lib/smoke-browser-pairing.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

const NPM_INSTALL_TIMEOUT_MS = 90_000;
const HEALTH_TIMEOUT_MS = 30_000;
const HEALTH_POLL_INTERVAL_MS = 250;
const UI_START_TIMEOUT_MS = 30_000;
const USER_ID = "memory-smoke-user";
const MODEL_ID = "example-chat-model";
// Salience capture (Epic #204) appends a SECOND model call per turn whose system prompt is the
// production salience prompt; the chat completion never carries it. Skip salience calls when
// inspecting model prompts. Derived from the producer, so a reworded prompt cannot hide the call.
const SALIENCE_PROMPT_MARKER = JSON.stringify(SALIENCE_SYSTEM_PROMPT).slice(1, -1);
const latestChatRequestOf = (entries) =>
  [...entries].reverse().find((entry) => !JSON.stringify(entry).includes(SALIENCE_PROMPT_MARKER));

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rootPackageJson = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const rootVersion = rootPackageJson.version;

class MemorySmokeFailure extends Error {
  name = "MemorySmokeFailure";
}

// Every failure unwinds through main()'s cleanup; the entry point reports it afterwards.
function fail(message, options) {
  throw new MemorySmokeFailure(message, options);
}

function assert(condition, message) {
  if (!condition) {
    fail(message);
  }
}

function run(cmd, args, options) {
  const result = spawnSync(cmd, args, { encoding: "utf8", ...options });
  if (result.error) {
    fail(`${cmd} ${args.join(" ")} could not spawn: ${result.error.message}`);
  }
  return result;
}

function sleep(ms) {
  return new Promise((resolvePromise) => globalThis.setTimeout(resolvePromise, ms));
}

async function listen(server) {
  await new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolvePromise();
    });
  });
}

function getPort(server) {
  const address = server.address();
  if (address === null || typeof address === "string") {
    fail("server did not bind to an IPv4 port");
  }
  return address.port;
}

// Same opt-in as scripts/installable-package-smoke.mjs: with KEIKO_SMOKE_PACK_IGNORE_SCRIPTS=1 the
// already-built payload is packed without re-running the whole prepack chain (#4810), which CI
// judges step by step, once, in the same job.
export function packArguments(env = process.env) {
  return env.KEIKO_SMOKE_PACK_IGNORE_SCRIPTS === "1"
    ? ["pack", "--silent", "--ignore-scripts"]
    : ["pack", "--silent"];
}

function packRoot() {
  const result = run("npm", packArguments(), { cwd: repoRoot });
  if (result.status !== 0) {
    fail(`npm pack exited ${String(result.status)}: ${result.stderr}`);
  }
  const tarballName = `oscharko-dev-keiko-${rootVersion}.tgz`;
  const tarballPath = join(repoRoot, tarballName);
  if (!existsSync(tarballPath)) {
    fail(`expected tarball at ${tarballPath} after npm pack`);
  }
  return tarballPath;
}

function installInto(tmp, tarballPath) {
  const initResult = run("npm", ["init", "-y"], { cwd: tmp });
  if (initResult.status !== 0) {
    fail(`npm init -y exited ${String(initResult.status)}: ${initResult.stderr}`);
  }
  const installResult = run(
    "npm",
    ["install", tarballPath, "--ignore-scripts", "--no-audit", "--no-fund", "--omit=optional"],
    { cwd: tmp, timeout: NPM_INSTALL_TIMEOUT_MS },
  );
  if (installResult.status !== 0) {
    fail(
      `npm install of tarball exited ${String(installResult.status)} ` +
        `(signal=${String(installResult.signal)}): ${installResult.stderr}`,
    );
  }
}

function gatewayConfig(providerBaseUrl) {
  return JSON.stringify(
    {
      providers: [
        {
          modelId: MODEL_ID,
          baseUrl: providerBaseUrl,
          apiKey: "memory-smoke-secret",
          timeoutMs: 30_000,
          maxRetries: 0,
          retryBaseDelayMs: 500,
          capability: {
            id: MODEL_ID,
            kind: "chat",
            contextWindow: 64_000,
            maxOutputTokens: 4_096,
            toolCalling: true,
            structuredOutput: true,
            streaming: true,
            supportsImageInput: false,
            supportsDocumentInput: false,
            workflowEligible: false,
            costClass: "medium",
            latencyClass: "standard",
            throughputHint: "memory smoke",
            preferredUseCases: ["Smoke verification"],
            knownLimitations: [],
          },
        },
      ],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    },
    null,
    2,
  );
}

async function startFakeProvider() {
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const body = JSON.parse(bodyText);
    requests.push(body);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "chatcmpl-memory-smoke",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: MODEL_ID,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: "memory smoke response",
            },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: 12,
          completion_tokens: 4,
          total_tokens: 16,
        },
      }),
    );
  });
  await listen(server);
  return {
    baseUrl: `http://127.0.0.1:${String(getPort(server))}/v1`,
    close: async () => {
      await new Promise((resolvePromise, reject) =>
        server.close((error) => (error ? reject(error) : resolvePromise())),
      );
    },
    // Salience capture (Epic #204) issues a SECOND model call AFTER the chat completion, so the
    // chat request — the one carrying the memory block — is no longer the latest recorded request.
    latestChatRequest: () => latestChatRequestOf(requests),
  };
}

// Each installed process is paired once, the way the launcher pairs a browser (ADR-0141); product
// requests present that process's session, while health and the HTML shell stay public.
const pairedFetchByOrigin = new Map();

function uiFetch(url, init) {
  const paired = pairedFetchByOrigin.get(new URL(url).origin);
  assert(paired !== undefined, `no paired session for ${new URL(url).origin}`);
  return paired(url, init);
}

async function readHealthProblem(baseUrl) {
  try {
    const res = await globalThis.fetch(`${baseUrl}/api/health`);
    if (res.ok && (await res.json()).status === "ok") return undefined;
    return `health returned HTTP ${String(res.status)}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function waitForHealth(
  baseUrl,
  deadline = Date.now() + HEALTH_TIMEOUT_MS,
  lastError = "health endpoint never answered",
) {
  if (Date.now() >= deadline) {
    fail(`UI health check did not pass within ${String(HEALTH_TIMEOUT_MS)}ms: ${lastError}`);
  }
  const problem = await readHealthProblem(baseUrl);
  if (problem === undefined) return;
  await sleep(HEALTH_POLL_INTERVAL_MS);
  return waitForHealth(baseUrl, deadline, problem);
}

const UI_STOP_GRACE_MS = 10_000;

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

// The one owner of a failed startup: stop the child, wait until it has exited (SIGKILL after a
// grace period), then fail with the original cause and the child's output.
async function abortStartedUi(child, exitPromise, cause) {
  child.kill("SIGTERM");
  const escalation = globalThis.setTimeout(() => child.kill("SIGKILL"), UI_STOP_GRACE_MS);
  const exited = await exitPromise;
  globalThis.clearTimeout(escalation);
  fail(`${cause}\nstdout:\n${exited.stdout}\nstderr:\n${exited.stderr}`, {
    cause: exited.spawnError,
  });
}

// eslint-disable-next-line max-lines-per-function
async function startInstalledUi(tmp, configPath, uiDbPath, evidenceDir, memoryDir) {
  const bin = join(tmp, "node_modules", "@oscharko-dev", "keiko", "dist", "cli", "index.js");
  // The minter loads before the UI starts: no module evaluation may stall this process between
  // requests that share a keep-alive socket with the launched server (#4673).
  const { mintAttestation, port } = await prepareSmokeUiLaunch(repoRoot);
  const child = spawn(
    process.execPath,
    [
      bin,
      "ui",
      "--port",
      String(port),
      "--config",
      configPath,
      "--ui-db",
      uiDbPath,
      "--evidence-dir",
      evidenceDir,
    ],
    {
      cwd: tmp,
      env: {
        ...process.env,
        KEIKO_MEMORY_DIR: memoryDir,
        // The journey proves the installed memory pipeline, which runs only where memory is
        // offered; a release that hides MemoriaViva offers it to labs this way (#4846).
        KEIKO_MEMORY: "on",
        KEIKO_CODING_DEPLOYMENT_CEILING: "autonomous-delivery",
        KEIKO_OS_KEYCHAIN: "off",
        [LAUNCHER_SECRET_CHANNEL_ENV]: LAUNCHER_SECRET_STDIN_CHANNEL,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const pairingSecret = randomBytes(32).toString("hex");
  writeLauncherSecret(child, pairingSecret);
  const stdout = [];
  const stderr = [];
  child.stdout.on("data", (chunk) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  const baseUrl = `http://127.0.0.1:${String(port)}`;
  // "close" follows the exit and the end of the child's stdio; a spawn "error" ends it too.
  const exitPromise = new Promise((resolvePromise) => {
    const settle = (code, signal, spawnError) =>
      resolvePromise({
        code,
        signal,
        spawnError,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    child.once("close", (code, signal) => settle(code, signal, undefined));
    child.once("error", (error) => settle(null, null, error));
  });
  const healthPromise = waitForHealth(baseUrl);
  let startTimer;
  const timeoutPromise = new Promise((_, reject) => {
    startTimer = globalThis.setTimeout(
      () => reject(new Error("UI start timed out")),
      UI_START_TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([healthPromise, timeoutPromise]);
  } catch (error) {
    await abortStartedUi(
      child,
      exitPromise,
      `installed UI did not become healthy: ${errorText(error)}`,
    );
  } finally {
    globalThis.clearTimeout(startTimer);
  }
  try {
    const unpaired = await unpairedRefusalProblem(baseUrl, "/api/memory?limit=10");
    if (unpaired !== undefined) throw new Error(`installed UI ${unpaired}`);
    pairedFetchByOrigin.set(
      baseUrl,
      await pairSmokeBrowser(baseUrl, pairingSecret, mintAttestation),
    );
  } catch (error) {
    await abortStartedUi(child, exitPromise, errorText(error));
  }
  return {
    baseUrl,
    stop: async () => {
      pairedFetchByOrigin.delete(baseUrl);
      child.kill("SIGTERM");
      const exited = await exitPromise;
      if (exited.code !== 0 && exited.signal !== "SIGTERM") {
        fail(
          `installed UI exited unexpectedly with code=${String(exited.code)} signal=${String(exited.signal)}\n` +
            `stdout:\n${exited.stdout}\n` +
            `stderr:\n${exited.stderr}`,
        );
      }
    },
  };
}

async function fetchText(url) {
  const res = await globalThis.fetch(url);
  assert(res.ok, `expected ${url} to return 2xx, got ${String(res.status)}`);
  return res.text();
}

async function api(baseUrl, path, options = {}) {
  const method = (options.method ?? "GET").toUpperCase();
  const headers = {
    Accept: "application/json",
    ...(method === "GET" || method === "HEAD" ? {} : { "X-Keiko-CSRF": "1" }),
    ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
    ...options.headers,
  };
  const res = await uiFetch(`${baseUrl}${path}`, {
    ...options,
    method,
    headers,
  });
  const text = await res.text();
  let body;
  try {
    body = text.length === 0 ? undefined : JSON.parse(text);
  } catch {
    body = text;
  }
  if (!res.ok) {
    fail(`${method} ${path} failed with HTTP ${String(res.status)}: ${JSON.stringify(body)}`);
  }
  return body;
}

async function createChat(baseUrl, projectPath) {
  const body = await api(baseUrl, "/api/desktop/chats", {
    method: "POST",
    body: JSON.stringify({ projectPath, modelId: MODEL_ID }),
  });
  return body.chat.id;
}

async function verifyConversationReady(baseUrl) {
  const report = await api(baseUrl, "/api/gateway/readiness", {
    method: "POST",
    body: JSON.stringify({ modelId: MODEL_ID, options: { probes: ["chat"] } }),
  });
  assert(
    report.overallStatus === "ready" &&
      report.probes?.some((probe) => probe.name === "chat" && probe.status === "passed"),
    "basic-chat readiness probe did not pass for the memory-smoke model",
  );
}

function memoryWire(projectPath, conversationId, enabled = true) {
  return {
    enabled,
    budgetTokens: 900,
    mode: "autonomous-delivery",
    context: {
      userId: USER_ID,
      workspaceId: projectPath,
      projectId: projectPath,
      conversationId,
    },
  };
}

async function sendChat(baseUrl, projectPath, chatId, content, enabled = true) {
  return api(baseUrl, "/api/desktop/chat", {
    method: "POST",
    body: JSON.stringify({
      chatId,
      projectPath,
      modelId: MODEL_ID,
      content,
      memory: memoryWire(projectPath, chatId, enabled),
    }),
  });
}

async function rememberProjectFact(baseUrl, projectPath, fact) {
  const chatId = await createChat(baseUrl, projectPath);
  const result = await sendChat(
    baseUrl,
    projectPath,
    chatId,
    `remember about this project: ${fact}`,
  );
  const action = result.memory?.actions?.[0];
  assert(
    action?.status === "accepted" &&
      typeof action.proposalId === "string" &&
      action.proposalId.length > 0,
    "a clear project remember statement with Full access did not store an accepted memory",
  );
  return action.proposalId;
}

async function correctMemory(baseUrl, memoryId, body) {
  const original = await readStoredMemory(baseUrl, memoryId);
  const { correction, originalMemoryId } = await api(
    baseUrl,
    `/api/memory/${encodeURIComponent(memoryId)}/correct`,
    { method: "POST", body: JSON.stringify({ body, expectedUpdatedAt: original.updatedAt }) },
  );
  const predecessor = await readStoredMemory(baseUrl, memoryId);
  assert(
    originalMemoryId === memoryId &&
      typeof correction?.id === "string" &&
      correction.id !== memoryId,
    "the correction did not create a successor",
  );
  assert(correction.body === body, "the successor did not contain the corrected wording");
  assert(
    predecessor.status === "superseded" && predecessor.body === original.body,
    "the original wording did not survive as a superseded record",
  );
}

async function forgetMemory(baseUrl, memoryId) {
  return api(baseUrl, `/api/memory/${encodeURIComponent(memoryId)}/forget`, {
    method: "POST",
    body: JSON.stringify({ acknowledged: true, reason: "installable memory smoke" }),
  });
}

async function deleteMemory(baseUrl, memoryId) {
  const { updatedAt: expectedUpdatedAt } = await readStoredMemory(baseUrl, memoryId);
  return api(baseUrl, `/api/memory/${encodeURIComponent(memoryId)}`, {
    method: "DELETE",
    body: JSON.stringify({
      acknowledged: true,
      reason: "installable memory smoke",
      expectedUpdatedAt,
    }),
  });
}

async function memoryContext(baseUrl, projectPath, chatId, queryText) {
  return api(baseUrl, "/api/memory/context", {
    method: "POST",
    body: JSON.stringify({ projectPath, chatId, queryText }),
  });
}

async function fetchMemory(baseUrl, memoryId) {
  const res = await uiFetch(`${baseUrl}/api/memory/${encodeURIComponent(memoryId)}`, {
    headers: { Accept: "application/json" },
  });
  const text = await res.text();
  const body = text.length === 0 ? undefined : JSON.parse(text);
  return { status: res.status, body };
}

async function readStoredMemory(baseUrl, memoryId) {
  const { status, body } = await fetchMemory(baseUrl, memoryId);
  assert(
    status === 200 && body?.memory?.id === memoryId && Number.isSafeInteger(body.memory.updatedAt),
    "the installed Vault did not return the named memory and its revision",
  );
  return body.memory;
}

function assertNoFreshMemories(body, label) {
  assert(body !== undefined && typeof body === "object", `${label} did not return an object body`);
  assert(Array.isArray(body.memories), `${label} did not return a memories array`);
  assert(
    body.memories.length === 0,
    `${label} returned ${String(body.memories.length)} memories before user action`,
  );
  assert(body.total === 0, `${label} returned total=${String(body.total)} before user action`);
}

async function assertMemoryOffUntilAllowed(baseUrl) {
  const fresh = await api(baseUrl, "/api/memory/enablement");
  assert(
    fresh?.effective === false && fresh.decidedBy === "person",
    "a fresh installation did not start with memory off",
  );
  const allowed = await api(baseUrl, "/api/memory/enablement", {
    method: "PUT",
    body: JSON.stringify({ enabled: true }),
  });
  assert(allowed?.effective === true, "allowing memory did not take effect");
}

async function assertFreshMemoryState(baseUrl) {
  assertNoFreshMemories(await api(baseUrl, "/api/memory?limit=10"), "fresh /api/memory");
  assertNoFreshMemories(
    await api(baseUrl, "/api/memory?status=proposed"),
    "fresh proposed memories",
  );
}

// Keiko keeps no Chat in its own data folder or around it (#4847), so the projects lie beside the
// folder that holds the database and the memory, as a customer's projects do.
export function smokeLayout(smokeRoot) {
  const dataRoot = join(smokeRoot, "data");
  return {
    dataRoot,
    configPath: join(dataRoot, "keiko.config.json"),
    uiDbPath: join(dataRoot, "keiko-ui.db"),
    evidenceDir: join(dataRoot, "evidence"),
    memoryDir: join(dataRoot, "memory"),
    projectA: join(smokeRoot, "project-a"),
    projectB: join(smokeRoot, "project-b"),
  };
}

// eslint-disable-next-line complexity, max-lines-per-function
async function main() {
  const tarballPath = packRoot();
  const installRoot = mkdtempSync(join(tmpdir(), "keiko-install-memory-smoke-"));
  const smokeRoot = mkdtempSync(join(tmpdir(), "keiko-memory-smoke-runtime-"));
  const provider = await startFakeProvider();
  let ui = null;
  try {
    installInto(installRoot, tarballPath);
    const { dataRoot, configPath, uiDbPath, evidenceDir, memoryDir, projectA, projectB } =
      smokeLayout(smokeRoot);
    mkdirSync(dataRoot, { recursive: true });
    writeFileSync(configPath, gatewayConfig(provider.baseUrl), "utf8");
    mkdirSync(evidenceDir, { recursive: true });
    mkdirSync(memoryDir, { recursive: true });
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });

    ui = await startInstalledUi(installRoot, configPath, uiDbPath, evidenceDir, memoryDir);
    const homeHtml = await fetchText(`${ui.baseUrl}/`);
    assert(homeHtml.includes("Keiko"), "home page did not contain the Keiko shell marker");
    await assertFreshMemoryState(ui.baseUrl);
    await assertMemoryOffUntilAllowed(ui.baseUrl);
    await verifyConversationReady(ui.baseUrl);

    const memoryId = await rememberProjectFact(
      ui.baseUrl,
      projectA,
      "project alpha uses pnpm for installs",
    );

    const retrievalChatId = await createChat(ui.baseUrl, projectA);
    const retrieval = await sendChat(
      ui.baseUrl,
      projectA,
      retrievalChatId,
      "Which package manager should I use for installs?",
    );
    assert(
      retrieval.memory?.context?.enabled === true,
      "retrieval response did not mark memory as enabled",
    );
    assert(
      Array.isArray(retrieval.memory?.context?.memories) &&
        retrieval.memory.context.memories.length > 0,
      "retrieval response did not surface included memories",
    );
    // The chat completion carries the memory block; the trailing salience-capture call does not,
    // so inspect the latest CHAT request (salience calls are skipped) rather than the latest call.
    const retrievalPrompt = JSON.stringify(provider.latestChatRequest());
    assert(
      retrievalPrompt.includes("Included memory context:"),
      "model prompt did not include the memory block",
    );
    assert(
      retrievalPrompt.includes("pnpm"),
      "model prompt did not include the accepted memory body",
    );

    await ui.stop();
    ui = await startInstalledUi(installRoot, configPath, uiDbPath, evidenceDir, memoryDir);
    await verifyConversationReady(ui.baseUrl);
    const restartChatId = await createChat(ui.baseUrl, projectA);
    const afterRestart = await memoryContext(
      ui.baseUrl,
      projectA,
      restartChatId,
      "Which package manager should I use for installs?",
    );
    assert(
      typeof afterRestart.contextBlock?.text === "string" &&
        afterRestart.contextBlock.text.includes("pnpm"),
      "accepted memory did not survive a UI restart",
    );

    const noMemoryChatId = await createChat(ui.baseUrl, projectA);
    const noMemory = await sendChat(
      ui.baseUrl,
      projectA,
      noMemoryChatId,
      "Which package manager should I use for installs?",
      false,
    );
    const noMemoryPrompt = JSON.stringify(provider.latestChatRequest());
    assert(
      noMemory.memory?.context?.enabled === false,
      "memory-off response did not mark context.enabled=false",
    );
    assert(
      !Array.isArray(noMemory.memory?.context?.memories) ||
        noMemory.memory.context.memories.length === 0,
      "memory-off response surfaced included memories",
    );
    assert(
      !noMemoryPrompt.includes("Included memory context:"),
      "memory-off model call included a memory block despite memory being disabled",
    );

    await correctMemory(ui.baseUrl, memoryId, "project alpha uses yarn for installs");

    const correctedChatId = await createChat(ui.baseUrl, projectA);
    const correctedRetrieval = await sendChat(
      ui.baseUrl,
      projectA,
      correctedChatId,
      "Which package manager should I use for installs now?",
    );
    const correctedPrompt = JSON.stringify(provider.latestChatRequest());
    assert(
      correctedPrompt.includes("yarn") &&
        !correctedPrompt.includes("pnpm") &&
        correctedRetrieval.memory?.context?.memories?.some((memory) =>
          memory.bodyExcerpt.includes("yarn"),
        ),
      "the model did not receive only the corrected wording",
    );

    const isolatedChatId = await createChat(ui.baseUrl, projectB);
    const isolated = await sendChat(
      ui.baseUrl,
      projectB,
      isolatedChatId,
      "Which package manager should I use for installs now?",
    );
    const isolatedPrompt = JSON.stringify(provider.latestChatRequest());
    assert(
      Array.isArray(isolated.memory?.context?.memories) &&
        isolated.memory.context.memories.length === 0,
      "project-scoped memory leaked into a different project",
    );
    assert(
      !isolatedPrompt.includes("pnpm") && !isolatedPrompt.includes("yarn"),
      "different-project model call contained out-of-scope memory",
    );

    const forgetId = await rememberProjectFact(
      ui.baseUrl,
      projectA,
      "project alpha deploys happen on Tuesdays",
    );
    await forgetMemory(ui.baseUrl, forgetId);
    const afterForgetChatId = await createChat(ui.baseUrl, projectA);
    const afterForget = await memoryContext(
      ui.baseUrl,
      projectA,
      afterForgetChatId,
      "Which day are deploys scheduled for?",
    );
    const afterForgetText = JSON.stringify(afterForget);
    assert(
      !afterForgetText.includes("Tuesdays") && !afterForgetText.includes("tuesdays"),
      "forgotten memory still appeared in retrieval",
    );

    const deleteId = await rememberProjectFact(
      ui.baseUrl,
      projectA,
      "project alpha delete-me flag is disabled",
    );
    await deleteMemory(ui.baseUrl, deleteId);
    const deleted = await fetchMemory(ui.baseUrl, deleteId);
    assert(
      deleted.status === 404,
      "deleted and tombstoned memory still resolved from the Memory Center API",
    );

    console.log(
      "installable-memory-smoke ok: tarball-installed UI/BFF served the workspace shell and exercised create, use, correct, forget, delete, scope isolation, restart persistence, and memory-off mode.",
    );
  } finally {
    if (ui !== null) {
      await ui.stop();
    }
    await provider.close();
    rmSync(installRoot, { recursive: true, force: true });
    rmSync(smokeRoot, { recursive: true, force: true });
    rmSync(tarballPath, { force: true });
  }
}

if (isMainModule(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(`installable-memory-smoke failed: ${errorText(error)}`);
    process.exitCode = 1;
  }
}

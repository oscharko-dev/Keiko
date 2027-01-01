import { CODING_WORKBENCH_BUILT_IN_SUBAGENTS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { Readable, Writable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import {
  buildRuntimeGatewaySeatbeltCommand,
  buildWrappedCommand,
  type RuntimeGatewayConfinement,
  type WrappedCommand,
  createRuntimeGatewayConfinement,
} from "@oscharko-dev/keiko-sandbox";
import {
  fixtureGitEnvironment,
  fixtureGitExecutable,
  fixtureHostEnvironment,
} from "./opencodeRealRuntimeFixture/_support.js";
import {
  buildOpenCodeLaunchProfile,
  openCodeConfigDirectory,
  OPENCODE_RUNTIME_READINESS_PROMPT,
} from "./opencodeLaunchProfile.js";
import {
  interruptNativeTree,
  OPENCODE_STOP_QUIESCE_TIMEOUT_MS,
} from "./opencodeNativeSessionTree.js";
import { OPENCODE_PERSISTENCE_SCHEMAS } from "./opencodePersistenceContract.js";
import { createOpenCodeNativeMessageIdMinter } from "./opencodeNativeMessageId.js";
import { createGeneratedOpenCodeV2Plugins } from "./opencodeRuntimeAdapter.js";
import { projectOpenCodeV2ProtocolSurface } from "./opencodeProtocolSurface.js";
import { openCodeContractVersion, openCodeRuntimeVersionPin } from "./opencodeRuntimeVersions.js";
import { createCodingSessionContinuity } from "./codingSessionContinuity.js";
import {
  bindContinuedSession,
  retainSettledRun,
  seedContinuation,
  withoutBaseline,
  type ContinuedRunLocation,
  type RunContinuation,
  type SessionContinuationContext,
} from "./opencodeSessionContinuation.js";
import {
  auditDatabase,
  createRetainedSessionStore,
  dropProcessLifetimeRows,
  retainedSessionKey,
  type RetainedSessionBinding,
  type RetainedSessionStore,
} from "./opencodeSessionRetention.js";
import { createOpenCodeV2HistoryProjection } from "./opencodeV2History.js";
import { openCodeToolContentText } from "./codingSafeActivityToolDetail.js";
import { raceAbort } from "../abort-race.js";
import { ASK_HUMAN_WORKBENCH_SERVER_NAME } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import {
  openCodeNativeMcpAdmission,
  type OpenCodeNativeMcpAdmission,
} from "./opencodeNativeMcp.js";
import {
  WORKBENCH_INFORMATION_STOP,
  workbenchAskHumanGateway,
} from "../ask-human/workbench-gateway.js";
import {
  createProductAskHuman,
  type AskHumanTurn,
  type ProductAskHuman,
} from "../ask-human/product.js";
import { createUiAskHumanStore } from "../ask-human/store.js";
import {
  createWorkbenchAskHumanRun,
  workbenchWakePrompt,
  WORKBENCH_ASK_HUMAN_ACTION,
  type WorkbenchAskHumanRun,
} from "../ask-human/workbench-run.js";
import { openNodeUiDatabase } from "../store/db.js";
import {
  createOpenCodeV2HttpClient,
  parseOpenCodeV2ChildEndpoint,
  type OpenCodeV2HttpClient,
} from "./opencodeV2HttpClient.js";
import type { CodingHistoryMessage } from "./codingRuntimeHistory.js";
import {
  stopChild,
  trackPendingResponse,
  withRuntimeCleanup,
  type ResumeWork,
} from "../test-support/opencode-runtime-reap.js";
import {
  assertRealBinaryOpenCodeIdentity,
  realBinaryOpenCodeIdentity,
} from "../test-support/opencode-real-binary-identity.js";

/**
 * Original-runtime proof of native session continuity (S02, S03, #3904, ADR-0137 D10). The pinned
 * executable runs under the real native Seatbelt wrapper with the profile `buildOpenCodeLaunchProfile`
 * produces, behind a scripted Model Gateway stub that records every model request. A run's real
 * runtime database is retained through Keiko's store, a second runtime is started on a copy of it,
 * and the session is resumed or forked through Keiko's own binding. Run with
 * KEIKO_OPENCODE_REAL_BINARY and KEIKO_OPENCODE_REAL_RESOURCE_ROOT set; otherwise it is skipped.
 * KEIKO_OPENCODE_REAL_VERSION selects another compiled version, such as the published 2.0.10 lane;
 * its actual protocol digest and persistence schema must match that version's own contracts. A
 * candidate supplied through test-support/opencode-real-binary-identity.ts is judged by the pin's.
 * KEIKO_OPENCODE_REAL_TOOL_PROFILE selects the governed mapped profiles on Linux; their existing
 * namespace gateway wrapper is used, while the unqualified native Linux profile stays refused.
 * On Windows the runtime runs the native profile like macOS, started without a wrapper.
 */
const RUNTIME_VERSION =
  process.env.KEIKO_OPENCODE_REAL_VERSION ?? realBinaryOpenCodeIdentity().version;
// The contracts and fixtures that judge the runtime: a supplied candidate is judged by the pin's.
const CONTRACT_VERSION = openCodeContractVersion(RUNTIME_VERSION);
const TOOL_PROFILE = fixtureToolProfile();
const BINARY = process.env.KEIKO_OPENCODE_REAL_BINARY;
const RESOURCE_ROOT = process.env.KEIKO_OPENCODE_REAL_RESOURCE_ROOT;
const GATEWAY_CAPABILITY = "fixture-gateway-capability";
const FACADE_CAPABILITY = "fixture-facade-capability";
const MAX_FIXTURE_BODY_BYTES = 4 * 1_024 * 1_024;
const WORKSPACE_KEY = "a".repeat(64);
const TASK_ID = "task-native-resume";

function fixtureToolProfile(): "native" | "direct" | "code-mode" {
  const value = process.env.KEIKO_OPENCODE_REAL_TOOL_PROFILE ?? "native";
  if (value !== "native" && value !== "direct" && value !== "code-mode") {
    throw new TypeError("fixture-tool-profile-invalid");
  }
  return value;
}

function fixtureCommand(
  policy: RuntimeGatewayConfinement,
  binary: string,
  args: readonly string[],
  workspace: string,
): WrappedCommand {
  if (process.platform === "darwin") {
    return buildRuntimeGatewaySeatbeltCommand(policy, binary, args, fixtureGitExecutable());
  }
  const command = buildWrappedCommand("bubblewrap", {
    command: binary,
    args,
    cwd: workspace,
    network: { mode: "gateway", host: "127.0.0.1", port: policy.port },
    gatewayProfile: policy.profile,
  });
  if (command === undefined) throw new Error("fixture-wrapper-unavailable");
  return command;
}

interface Recorded {
  readonly url: string;
  readonly body: unknown;
}

interface Stub {
  readonly pending: ResumeWork;
  replyText?: string | undefined;
  step?: ((recorded: Recorded, response: ServerResponse) => boolean | Promise<boolean>) | undefined;
  askHumanRun?: WorkbenchAskHumanRun | undefined;
  askHuman?: ((request: IncomingMessage, response: ServerResponse) => Promise<void>) | undefined;
  /** The agent a delegating turn's `subagent` call names (#4546). */
  subagent?: string | undefined;
  /** Read calls still to issue in a row before the next plain answer (#4546 AC7). */
  toolChain?: number | undefined;
  readonly server: Server;
  port: number;
  readonly requests: Recorded[];
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function frame(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`;
}

async function startStub(
  respond: (stub: Stub, recorded: Recorded, response: ServerResponse) => void | Promise<void>,
): Promise<Stub> {
  const requests: Recorded[] = [];
  const pending: ResumeWork = { gatewayPending: 0, facadePending: 0 };
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    trackPendingResponse(pending, request.url, response);
    if (request.url === "/mcp/ask-human" && stub.askHuman !== undefined) {
      void stub.askHuman(request, response).catch(() => response.writeHead(500).end());
      return;
    }
    void readRequestBody(request)
      .then((bytes) => {
        let body: unknown;
        try {
          body = JSON.parse(bytes.toString("utf8")) as unknown;
        } catch {
          // A non-JSON body is recorded as text; the assertions only read JSON bodies.
          body = bytes.toString("utf8");
        }
        const recorded = { url: request.url ?? "", body };
        requests.push(recorded);
        return respond(stub, recorded, response);
      })
      .catch(() => response.writeHead(500).end());
  });
  const stub: Stub = { server, port: 0, requests, pending };
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("fixture-listener-invalid");
  stub.port = address.port;
  return stub;
}

async function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > MAX_FIXTURE_BODY_BYTES) throw new Error("fixture-body-oversized");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function closeStub(stub: Stub): Promise<void> {
  stub.server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    stub.server.close((error) => {
      if (error === undefined) resolve();
      else reject(error);
    });
  });
}

function streamedText(response: ServerResponse, text: string): void {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.write(
    frame({
      id: "native-resume",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
    }),
  );
  response.end(
    frame({
      id: "native-resume",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    }) + "data: [DONE]\n\n",
  );
}

const ZERO_USAGE = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

function streamedZeroUsageStop(response: ServerResponse): void {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.end(
    frame({
      id: "native-checkpoint",
      object: "chat.completion.chunk",
      choices: [
        { index: 0, delta: { content: WORKBENCH_INFORMATION_STOP }, finish_reason: "stop" },
      ],
      usage: ZERO_USAGE,
    }) + "data: [DONE]\n\n",
  );
}

function streamedReadCall(response: ServerResponse, id: string): void {
  streamedToolCall(response, id, "read", { path: "notes.txt" });
}

function streamedToolCall(
  response: ServerResponse,
  id: string,
  name: string,
  args: Readonly<Record<string, unknown>>,
  local = false,
): void {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  const call = {
    index: 0,
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
  response.write(
    frame({
      id: "native-resume",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: null }],
    }),
  );
  response.end(
    frame({
      id: "native-resume",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: local ? ZERO_USAGE : { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    }) + "data: [DONE]\n\n",
  );
}

/**
 * Answers every model request with a plain text turn that names how many it has seen, or, while a
 * tool chain is pending, with the next read call.
 */
async function startGateway(): Promise<Stub> {
  return await startStub(async (self, recorded, response) => {
    if (recorded.url.startsWith("/facade/")) {
      response.writeHead(200, { "Content-Type": "application/json" }).end('{"effect":"allow"}');
      return;
    }
    if ((await self.step?.(recorded, response)) === true) return;
    if (terminalTurnProbe(recorded, response)) return;
    if (subagentTurn(self, recorded, response)) return;
    if ((self.toolChain ?? 0) > 0) {
      self.toolChain = (self.toolChain ?? 0) - 1;
      streamedReadCall(response, `call_resume_${String(self.requests.length)}`);
      return;
    }
    streamedText(response, self.replyText ?? `Answer number ${String(self.requests.length)}.`);
  });
}

function terminalTurnProbe(recorded: Recorded, response: ServerResponse): boolean {
  const lastUser = userTexts(recorded).at(-1);
  if (lastUser === "FIXTURE-FAILED-TERMINAL-TURN") {
    response.writeHead(400, { "Content-Type": "application/json" });
    response.end('{"error":{"type":"invalid_request_error","message":"fixture-rejection"}}');
    return true;
  }
  if (lastUser === "FIXTURE-CANCELLED-TERMINAL-TURN") {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.flushHeaders();
    return true;
  }
  return false;
}

const SUBAGENT_TURN = "FIXTURE-SUBAGENT-TURN";
const CHILD_TASK = "CHILD-TASK-4546 read notes.txt";
const CHILD_REPORT = "CHILD-REPORT-4546";

/**
 * A turn that delegates to a subagent: the parent calls the runtime's `subagent` tool once, the
 * child answers with its report, and the parent answers plainly after each tool result.
 */
function subagentTurn(stub: Stub, recorded: Recorded, response: ServerResponse): boolean {
  if (requestHasUserText(recorded, CHILD_TASK)) {
    streamedText(response, CHILD_REPORT);
    return true;
  }
  if (!requestHasUserText(recorded, SUBAGENT_TURN)) return false;
  if (modelMessages(recorded).at(-1)?.role === "tool") {
    streamedText(response, "The parent continued.");
    return true;
  }
  if (userTexts(recorded).at(-1) !== SUBAGENT_TURN) return false;
  streamedToolCall(response, `call_subagent_${String(stub.requests.length)}`, "subagent", {
    agent: stub.subagent ?? "explore",
    description: "Synthetic child",
    prompt: CHILD_TASK,
  });
  return true;
}

async function startFacade(): Promise<Stub> {
  return await startStub((_self, _recorded, response) => {
    response.writeHead(200, { "Content-Type": "application/json" }).end('{"effect":"allow"}');
  });
}

interface Fixture {
  readonly root: string;
  readonly workspace: string;
  readonly otherWorkspace: string;
}

function committedRepository(root: string, workspace: string): void {
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "notes.txt"), "resume fixture\n");
  const git = fixtureGitExecutable();
  const env = fixtureGitEnvironment(root, git);
  const identity = ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid"];
  for (const args of [
    ["init", "-q", workspace],
    ["-C", workspace, ...identity, "add", "-A"],
    ["-C", workspace, ...identity, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "fixture"],
  ]) {
    if (spawnSync(git, args, { env }).status !== 0) throw new Error("fixture-git-failed");
  }
}

function createFixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-native-resume-")));
  const workspace = join(root, "workspace");
  const otherWorkspace = join(root, "other-workspace");
  committedRepository(root, workspace);
  committedRepository(root, otherWorkspace);
  return { root, workspace, otherWorkspace };
}

interface Launched {
  readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  readonly password: string;
}

function nativeAskHumanBinding(gateway: Stub): OpenCodeNativeMcpAdmission["config"] {
  const owner = gateway.askHumanRun?.mcp.definition;
  if (owner === undefined) throw new Error("Missing native Ask Human run.");
  const relay = {
    url: `http://127.0.0.1:${String(gateway.port)}/mcp/ask-human`,
    capability: "native-fixture",
  };
  return openCodeNativeMcpAdmission({
    home: ".",
    mode: "supervised-coding",
    managed: true,
    servers: [owner],
    relays: new Map([[owner.name, relay]]),
    grantedServers: new Set([owner.name]),
    askHumanServer: owner,
  }).config;
}

function launch(
  fixture: Fixture,
  stateRoot: string,
  binary: string,
  runtimeRoot: string,
  stubs: { readonly gateway: Stub; readonly facade: Stub },
): Launched {
  const profile = buildOpenCodeLaunchProfile({
    executable: binary,
    stateRoot,
    toolProfile: TOOL_PROFILE,
    ...(stubs.gateway.askHuman === undefined ? {} : { mcp: nativeAskHumanBinding(stubs.gateway) }),
    contextGeometry: {
      contextWindowTokens: 32_768,
      maxInputTokens: 24_000,
      maxOutputTokens: 4_096,
    },
  });
  if (!profile.ok) throw new Error("fixture-profile-invalid");
  const configRoot = join(stateRoot, "config", "opencode");
  for (const path of [
    join(configRoot, "plugins"),
    join(stateRoot, "home"),
    join(stateRoot, "state"),
    join(stateRoot, "tmp"),
  ])
    mkdirSync(path, { recursive: true, mode: 0o700 });
  writeFileSync(join(configRoot, "opencode.json"), profile.config, { mode: 0o600 });
  for (const [name, source] of Object.entries(createGeneratedOpenCodeV2Plugins(TOOL_PROFILE)))
    writeFileSync(join(configRoot, "plugins", `${name}.ts`), source, { mode: 0o600 });
  const git = fixtureGitExecutable();
  const args = [...profile.args, "--stdio"];
  const command: WrappedCommand =
    process.platform === "win32"
      ? { command: binary, args }
      : fixtureCommand(
          createRuntimeGatewayConfinement({
            gatewayUrl: `http://127.0.0.1:${String(stubs.gateway.port)}/v1`,
            runId: "run-native-resume",
            treeBindingId: "a".repeat(64),
            envelopeDigest: "b".repeat(64),
            runtimeArtifactDigest: "c".repeat(64),
            modelProfileDigest: "d".repeat(64),
            profile: TOOL_PROFILE === "native" ? "keiko-native" : "keiko-gateway",
            filesystem: {
              workspaceRoot: fixture.workspace,
              workspaceAccess: TOOL_PROFILE === "native" ? "read-write" : "read-only",
              privateStateRoot: stateRoot,
              runtimeReadRoot: runtimeRoot,
              ...(TOOL_PROFILE === "native"
                ? { protectedWriteRoots: [openCodeConfigDirectory(stateRoot)] }
                : {}),
            },
          }),
          binary,
          args,
          fixture.workspace,
        );
  const password = profile.env.OPENCODE_SERVER_PASSWORD;
  if (password === undefined) throw new Error("fixture-password-missing");
  return {
    password,
    child: spawn(command.command, [...command.args], {
      cwd: fixture.workspace,
      env: {
        ...profile.env,
        ...fixtureHostEnvironment(git),
        KEIKO_MODEL_GATEWAY_URL: `http://127.0.0.1:${String(stubs.gateway.port)}/v1`,
        KEIKO_MODEL_GATEWAY_CAPABILITY: GATEWAY_CAPABILITY,
        KEIKO_TOOL_FACADE_URL: `http://127.0.0.1:${String(stubs.gateway.port)}/facade/native-policy`,
        KEIKO_TOOL_FACADE_CAPABILITY: FACADE_CAPABILITY,
        KEIKO_CODING_RUN_ID: "run-native-resume",
        KEIKO_CODING_MODE: "governed-assist",
      },
      stdio: ["pipe", "pipe", "pipe"],
    }),
  };
}

async function childEndpoint(
  child: ChildProcessByStdio<Writable, Readable, Readable>,
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error("fixture-startup-timeout"));
    }, 20_000);
    const onData = (bytes: Buffer): void => {
      for (const line of bytes.toString("utf8").split("\n")) {
        const endpoint = parseOpenCodeV2ChildEndpoint(line + "\n");
        if (endpoint !== undefined) {
          clearTimeout(timeout);
          resolve(endpoint);
        }
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("error", () => {
      clearTimeout(timeout);
      reject(new Error("fixture-startup-failed"));
    });
    child.once("exit", () => {
      clearTimeout(timeout);
      reject(new Error("fixture-child-exited"));
    });
  });
}

interface Runtime {
  /** Ends the runtime the way a crash does: no shutdown of its own, whatever it was doing. */
  readonly kill: () => Promise<void>;
  readonly compact: (sessionId: string) => Promise<number>;
  readonly client: OpenCodeV2HttpClient;
  readonly gateway: Stub;
  readonly stateRoot: string;
  readonly database: string;
}

interface World {
  readonly fixture: Fixture;
  readonly gateway: Stub;
  readonly facade: Stub;
  readonly binary: string;
  readonly runtimeRoot: string;
  readonly store: RetainedSessionStore;
}

/** One runtime on its own private state, optionally seeded with a database copy. */
async function withRuntime(
  world: World,
  name: string,
  seed: ((database: string) => void) | undefined,
  body: (runtime: Runtime) => Promise<void>,
): Promise<void> {
  const stateRoot = join(world.fixture.root, name);
  const database = join(stateRoot, "state", "opencode.db");
  mkdirSync(join(stateRoot, "state"), { recursive: true, mode: 0o700 });
  seed?.(database);
  const launched = launch(world.fixture, stateRoot, world.binary, world.runtimeRoot, world);
  let crashed = false;
  const exercise = async (): Promise<void> => {
    const endpoint = await childEndpoint(launched.child);
    const client = createOpenCodeV2HttpClient({ endpoint, password: launched.password });
    if (process.env.KEIKO_OPENCODE_REAL_VERSION === undefined) {
      await assertRealBinaryOpenCodeIdentity(client);
    } else {
      expect((await client.info()).version).toBe(RUNTIME_VERSION);
    }
    await body({
      client,
      gateway: world.gateway,
      stateRoot,
      database,
      kill: async (): Promise<void> => {
        if (launched.child.exitCode !== null || launched.child.signalCode !== null)
          throw new Error("fixture-crash-target-already-exited");
        if (!launched.child.kill("SIGKILL")) throw new Error("fixture-crash-signal-refused");
        await once(launched.child, "exit");
        expect(launched.child.signalCode).toBe("SIGKILL");
        crashed = true;
      },
      compact: async (sessionId: string): Promise<number> => {
        const response = await fetch(
          new URL(`/api/session/${encodeURIComponent(sessionId)}/compact`, endpoint),
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Basic ${Buffer.from(`opencode:${launched.password}`).toString("base64")}`,
            },
            body: "{}",
            signal: AbortSignal.timeout(30_000),
          },
        );
        await response.arrayBuffer();
        return response.status;
      },
    });
  };
  await withRuntimeCleanup(exercise, async () => {
    if (crashed) return;
    await stopChild(launched.child, () => ({ ...world.gateway.pending }));
  });
}

async function withWorld(body: (world: World) => Promise<void>): Promise<void> {
  if (BINARY === undefined || RESOURCE_ROOT === undefined)
    throw new Error("fixture-binary-missing");
  expect(["darwin", "linux", "win32"]).toContain(process.platform);
  if (process.platform === "linux") expect(TOOL_PROFILE).not.toBe("native");
  const fixture = createFixture();
  const [gateway, facade] = [await startGateway(), await startFacade()];
  try {
    await body({
      fixture,
      gateway,
      facade,
      binary: realpathSync(BINARY),
      runtimeRoot: realpathSync(RESOURCE_ROOT),
      store: createRetainedSessionStore({ root: join(fixture.root, "retained") }),
    });
  } finally {
    await Promise.all([closeStub(gateway), closeStub(facade)]);
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

async function idle(client: OpenCodeV2HttpClient, sessionId: string): Promise<void> {
  await expect
    .poll(async () => !Object.hasOwn(await client.active(), sessionId), { timeout: 30_000 })
    .toBe(true);
}

/** One plain turn, awaited until the session is idle again. */
async function turn(client: OpenCodeV2HttpClient, sessionId: string, text: string): Promise<void> {
  await client.prompt(sessionId, text);
  await idle(client, sessionId);
}

function binding(overrides: Partial<RetainedSessionBinding> = {}): RetainedSessionBinding {
  return {
    taskId: TASK_ID,
    workspaceKey: WORKSPACE_KEY,
    runtimeVersion: RUNTIME_VERSION,
    maxInputTokens: 24_000,
    ...overrides,
  };
}

/** The run that settled: a new session, the given user turns, a stopped runtime, a retained entry. */
async function settledRun(
  world: World,
  turns: readonly string[],
): Promise<{ readonly sessionId: string; readonly messageCount: number }> {
  let sessionId = "";
  await withRuntime(world, "first-run", undefined, async ({ client }) => {
    const created = await client.createSession(world.fixture.workspace);
    sessionId = String(created.id);
    for (const text of turns) await turn(client, sessionId, text);
  });
  const retained = world.store.retain({
    binding: binding(),
    sessionId,
    directory: world.fixture.workspace,
    sourceDatabase: join(world.fixture.root, "first-run", "state", "opencode.db"),
  });
  if (!retained.ok) throw new Error(`fixture-retain-refused:${retained.reason}`);
  return { sessionId, messageCount: retained.messageCount };
}

/** A settled run whose one turn delegated to `agent`, retained with the child's session. */
async function settledSubagentRun(world: World, agent: string): Promise<string> {
  let sessionId = "";
  world.gateway.subagent = agent;
  await withRuntime(world, "subagent-run", undefined, async ({ client, gateway }) => {
    sessionId = String((await client.createSession(world.fixture.workspace)).id);
    await client.prompt(sessionId, SUBAGENT_TURN);
    await expect
      .poll(
        async () =>
          Object.keys(await client.active()).length === 0 &&
          gateway.requests.some(
            (request) =>
              !requestHasUserText(request, CHILD_TASK) &&
              JSON.stringify(request.body).includes(CHILD_REPORT),
          ),
        { timeout: 60_000 },
      )
      .toBe(true);
    expect(gateway.requests.some((request) => requestHasUserText(request, CHILD_TASK))).toBe(true);
  });
  const retained = world.store.retain({
    binding: binding(),
    sessionId,
    directory: world.fixture.workspace,
    sourceDatabase: join(world.fixture.root, "subagent-run", "state", "opencode.db"),
  });
  expect(retained).toMatchObject({ ok: true, subagentSessionCount: 1 });
  return sessionId;
}

async function terminalHistoryRun(
  world: World,
  status: "succeeded" | "failed" | "cancelled",
  beforeTerminal?: (runtime: Runtime, sessionId: string) => Promise<void>,
): Promise<{ readonly sessionId: string; readonly context: SessionContinuationContext }> {
  let sessionId = "";
  const name = `terminal-${status}`;
  const marker = `FIXTURE-${status.toUpperCase()}-TERMINAL-TURN`;
  await withRuntime(world, name, undefined, async (runtime) => {
    const { client, gateway } = runtime;
    sessionId = String((await client.createSession(world.fixture.workspace)).id);
    await turn(client, sessionId, "BEFORE-TERMINAL-TURN");
    await beforeTerminal?.(runtime, sessionId);
    await client.prompt(sessionId, marker);
    if (status === "cancelled") {
      await expect.poll(() => userTexts(gateway.requests.at(-1)).at(-1)).toBe(marker);
      await client.interrupt(sessionId);
    }
    await idle(client, sessionId);
    const messages = await client.messages(sessionId);
    expect(messages.length).toBeGreaterThanOrEqual(4);
    if (status === "failed") {
      expect(
        messages.some((message) => message.type === "assistant" && message.error !== undefined),
      ).toBe(true);
    }
  });
  const context: SessionContinuationContext = {
    service: createCodingSessionContinuity({ store: world.store, taskOfRun: () => TASK_ID }),
    workspaceId: "workspace-terminal-history",
    runtimeVersion: RUNTIME_VERSION,
    maxInputTokens: 24_000,
    activityLog: undefined,
  };
  retainSettledRun(
    context,
    {
      runId: "run-100000001",
      runRoot: join(world.fixture.root, name),
      workspaceRoot: world.fixture.workspace,
      sessionId,
    },
    status,
  );
  expect(existsSync(join(world.fixture.root, "retained", retainedSessionKey(TASK_ID)))).toBe(true);
  return { sessionId, context };
}

/** The original compactor requires its summary envelope, not an arbitrary assistant answer. */
async function compactCheckpoint(runtime: Runtime, sessionId: string): Promise<void> {
  runtime.gateway.replyText =
    "<summary>\n## Objective\nKeep COMPACTED_RECEIPT_4064.\n\n## Next Move\nContinue the accepted task.\n</summary>";
  try {
    expect(await runtime.compact(sessionId)).toBe(200);
    await expect
      .poll(
        async () =>
          (await runtime.client.messages(sessionId)).some(
            (message) => message.type === "compaction" && message.status === "completed",
          ),
        { timeout: 30_000 },
      )
      .toBe(true);
    await idle(runtime.client, sessionId);
  } finally {
    runtime.gateway.replyText = undefined;
  }
}

function seedCompactedRun(
  world: World,
  context: SessionContinuationContext,
  name: string,
): RunContinuation {
  const runId = "run-100000003";
  context.service.declare(runId, { kind: "resume", taskId: TASK_ID });
  const continued = seedContinuation(context, {
    runId,
    runRoot: join(world.fixture.root, name),
    workspaceRoot: world.fixture.workspace,
  });
  if (continued === undefined) throw new Error("fixture-compacted-session-not-retained");
  return continued;
}

function continuation(sessionId: string, intent: RunContinuation["intent"]): RunContinuation {
  return {
    intent,
    taskId: TASK_ID,
    sessionId,
    databaseBytes: 1,
    messageCount: 1,
    ageMs: 0,
  };
}

function checkoutInto(
  world: World,
  database: string,
  overrides?: Partial<RetainedSessionBinding>,
): ReturnType<RetainedSessionStore["checkout"]> {
  return world.store.checkout({
    binding: binding(overrides),
    directory: world.fixture.workspace,
    destinationDatabase: database,
  });
}

const PARK_PROBE = "PROBE-NATIVE-TOOL-CHECKPOINT";
const WAKE_PROBE = "PROBE-NATIVE-CHECKPOINT-WAKE";
const PARK_PROBE_CALL = "call_native_checkpoint";

function nativeCheckpointStep(
  recorded: Recorded,
  response: ServerResponse,
  stopped: () => void,
): boolean {
  if (!requestHasUserText(recorded, PARK_PROBE) || requestHasUserText(recorded, WAKE_PROBE))
    return false;
  const tool = modelMessages(recorded)
    .filter((message) => message.role === "tool")
    .at(-1);
  if (tool === undefined) {
    streamedReadCall(response, PARK_PROBE_CALL);
    return true;
  }
  streamedZeroUsageStop(response);
  stopped();
  return true;
}

async function parkAfterNativeTool(world: World): Promise<string> {
  let sessionId = "";
  await withRuntime(world, "checkpoint-source", undefined, async (runtime) => {
    const { client, gateway } = runtime;
    sessionId = String((await client.createSession(world.fixture.workspace)).id);
    const stopped = new Promise<void>((resolve) => {
      gateway.step = (recorded, response): boolean =>
        nativeCheckpointStep(recorded, response, resolve);
    });
    const signal = AbortSignal.timeout(30_000);
    await Promise.all([client.prompt(sessionId, PARK_PROBE, signal), raceAbort(stopped, signal)]);
    await idle(client, sessionId);
    expect(
      modelMessages(gateway.requests.filter((request) => request.url.startsWith("/v1")).at(-1)),
    ).toContainEqual(expect.objectContaining({ role: "tool", tool_call_id: PARK_PROBE_CALL }));
    await runtime.kill();
    expect(
      world.store.retain({
        binding: binding(),
        sessionId,
        directory: world.fixture.workspace,
        sourceDatabase: runtime.database,
      }),
    ).toMatchObject({ ok: true });
  });
  return sessionId;
}

function modelMessages(
  request: Recorded | undefined,
): readonly { role: unknown; content: unknown; tool_call_id?: unknown }[] {
  const messages = object(request?.body)?.messages;
  return Array.isArray(messages)
    ? messages.map((message) => {
        const entry = object(message);
        return {
          role: entry?.role,
          content: entry?.content,
          ...(entry?.tool_call_id === undefined ? {} : { tool_call_id: entry.tool_call_id }),
        };
      })
    : [];
}

/**
 * The user turns of a model request. The runtime adds an environment notice of its own, as a user
 * message, when the working directories of a database's earlier runs are not this run's; it is the
 * runtime's, not a turn.
 */
function userTexts(request: Recorded | undefined): readonly unknown[] {
  return modelMessages(request)
    .filter((message) => message.role === "user")
    .map((message) => message.content)
    .filter((content) => typeof content !== "string" || !content.startsWith("<system-update>"));
}

function requestHasUserText(request: Recorded | undefined, text: string): boolean {
  return userTexts(request).some((content) => {
    if (typeof content === "string") return content.includes(text);
    if (!Array.isArray(content)) return false;
    return content.some((part) => {
      const value = object(part)?.text;
      return typeof value === "string" && value.includes(text);
    });
  });
}

interface ProjectedRun {
  readonly events: readonly unknown[];
  readonly signals: string;
  readonly captured: string;
}

const ASK_HUMAN_PROBE = "ASK-HUMAN-NATIVE-PROBE";
const ASK_HUMAN_QUESTION = {
  kind: "needs_source",
  question: "What version is in the private guide?",
  why: "The compatibility review needs it.",
};
const ASK_HUMAN_INFORMATION = "The version in the private guide is 8.";
const ASK_HUMAN_MODEL_RESULT = "The person supplied version 8.";

function nativeGatewayMessages(recorded: Recorded): Parameters<typeof workbenchAskHumanGateway>[2] {
  const raw = object(recorded.body)?.messages;
  if (!Array.isArray(raw)) return [];
  const source: readonly unknown[] = raw;
  return source.flatMap((value) => {
    const message = object(value);
    if (typeof message?.role !== "string") return [];
    const rawCalls: readonly unknown[] = Array.isArray(message.tool_calls)
      ? message.tool_calls
      : [];
    const toolCalls = rawCalls.flatMap((candidate) => {
      const call = object(candidate);
      const name = object(call?.function)?.name;
      return typeof call?.id === "string" && typeof name === "string"
        ? [{ id: call.id, name }]
        : [];
    });
    return [
      {
        role: message.role,
        content: typeof message.content === "string" ? message.content : "",
        toolCallId: typeof message.tool_call_id === "string" ? message.tool_call_id : undefined,
        toolCalls,
      },
    ];
  });
}

function nativeAskHumanMcp(
  run: WorkbenchAskHumanRun,
  runId: string,
): NonNullable<Stub["askHuman"]> {
  const connections = run.mcp.wrap(undefined);
  return async (request, response): Promise<void> => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (typeof value === "string") headers.set(name, value);
    }
    const method = request.method ?? "GET";
    const body = method === "POST" ? (await readRequestBody(request)).toString("utf8") : undefined;
    const result = await connections.serve(
      ASK_HUMAN_WORKBENCH_SERVER_NAME,
      new Request("https://relay.example.test/mcp", {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
      }),
      {
        correlationId: runId,
        invocationId: "real-native-fixture",
        signal: new AbortController().signal,
        beforeEffect: () => true,
      },
    );
    response.writeHead(result.status, Object.fromEntries(result.headers));
    response.end(await result.text());
  };
}

function sendContinuedFixtureAnswer(
  decision: Extract<
    Awaited<ReturnType<typeof workbenchAskHumanGateway>>,
    { kind: "accept-receipt" }
  >,
  messages: Parameters<typeof workbenchAskHumanGateway>[2],
  response: ServerResponse,
): void {
  if (!decision.delivery.begin()) throw new Error("The native status receipt was not admitted.");
  decision.delivery.settle(true);
  streamedText(
    response,
    messages.some(({ content, role }) => role === "tool" && content.includes(ASK_HUMAN_INFORMATION))
      ? ASK_HUMAN_MODEL_RESULT
      : "Information did not arrive.",
  );
}

function offerHumanAction(
  recorded: Recorded,
  messages: Parameters<typeof workbenchAskHumanGateway>[2],
  response: ServerResponse,
  stopped: () => void,
): void {
  if (!advertisedHumanTools(recorded).includes(WORKBENCH_ASK_HUMAN_ACTION)) {
    streamedText(response, "The native Ask Human action was not advertised.");
    stopped();
    return;
  }
  if (messages.some(({ toolCallId }) => toolCallId === "call_previous_read"))
    streamedToolCall(
      response,
      "call_ask_human_probe",
      WORKBENCH_ASK_HUMAN_ACTION,
      ASK_HUMAN_QUESTION,
    );
  else streamedReadCall(response, "call_previous_read");
}

function scriptAskHuman(
  product: ProductAskHuman,
  turn: AskHumanTurn,
  stopped: () => void,
): NonNullable<Stub["step"]> {
  return async (recorded, response): Promise<boolean> => {
    if (!requestHasUserText(recorded, ASK_HUMAN_PROBE)) return false;
    const messages = nativeGatewayMessages(recorded);
    const decision = await workbenchAskHumanGateway(product, turn.runId, messages);
    switch (decision.kind) {
      case "stop-step":
        streamedZeroUsageStop(response);
        stopped();
        break;
      case "retired-step":
        streamedZeroUsageStop(response);
        break;
      case "hold":
      case "refused":
        throw new Error("Native Ask Human reached inference without a receipt.");
      case "status-step": {
        const { id, name, arguments: args } = decision.call;
        if (!advertisedHumanTools(recorded).includes(name))
          throw new Error("OpenCode did not offer the native Ask Human status action.");
        streamedToolCall(response, id, name, args, true);
        break;
      }
      case "accept-receipt":
        sendContinuedFixtureAnswer(decision, messages, response);
        break;
      case "continue":
        offerHumanAction(recorded, messages, response, stopped);
        break;
    }
    return true;
  };
}

function advertisedHumanTools(record: Recorded | undefined): readonly string[] {
  const raw = object(record?.body)?.tools;
  const tools: readonly unknown[] = Array.isArray(raw) ? raw : [];
  return tools.flatMap((tool) => {
    const name = object(object(tool)?.function)?.name;
    return typeof name === "string" && /ask.?human/iu.test(name) ? [name] : [];
  });
}

function nativeAskHumanProbeFacts(gateway: Stub): readonly unknown[] {
  return gateway.requests
    .filter((record) => record.url.startsWith("/v1"))
    .map((record) => {
      const askNames = advertisedHumanTools(record);
      const messages = nativeGatewayMessages(record);
      return {
        askNames,
        roles: messages.map(({ role }) => role),
        askCalls: messages.flatMap(({ toolCalls }) =>
          (toolCalls ?? []).map(({ id, name }) => ({
            id,
            expected: name === WORKBENCH_ASK_HUMAN_ACTION,
          })),
        ),
        receipts: messages
          .filter(({ role }) => role === "tool")
          .map(({ toolCallId, content }) => ({
            toolCallId,
            ...receiptFacts(content),
            denied: content.includes("failed") || content.includes("denied"),
          })),
      };
    });
}

function receiptFacts(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== "string") return { type: typeof value };
  const lines = value.trim().split("\n");
  return {
    bytes: Buffer.byteLength(value),
    lines: lines.length,
    jsonStart: value.trimStart().startsWith("{"),
    jsonEnd: value.trimEnd().endsWith("}"),
    pendingLines: lines.filter((line) => line.includes('"status":"pending"')).length,
    resultLines: lines.map((line) => ({
      bytes: Buffer.byteLength(line),
      statusAt: line.indexOf('{"status":'),
      resumedAt: line.indexOf('{"resumed":'),
      endsWithObject: line.endsWith("}"),
    })),
  };
}

function nativeAskHumanFacts(
  messages: readonly Readonly<Record<string, unknown>>[],
): readonly unknown[] {
  return messages.flatMap((message) => {
    const parts: readonly unknown[] = Array.isArray(message.content) ? message.content : [];
    return parts.flatMap((part) => {
      const row = object(part);
      const state = object(row?.state);
      if (row?.name !== WORKBENCH_ASK_HUMAN_ACTION) return [];
      return [
        {
          nativeTextParts: Array.isArray(state?.content) ? state.content.length : 0,
          messageId: message.id,
          callId: row.id,
          status: state?.status,
          fields: Object.keys(state ?? {}),
          output: receiptFacts(openCodeToolContentText(state ?? {})),
        },
      ];
    });
  });
}

function verifyNativeAskHumanStop(
  world: World,
  messages: readonly Readonly<Record<string, unknown>>[],
): void {
  const firstOffer = world.gateway.requests.find((entry) =>
    requestHasUserText(entry, ASK_HUMAN_PROBE),
  );
  expect(advertisedHumanTools(firstOffer)).toContain(WORKBENCH_ASK_HUMAN_ACTION);
  const last = messages.at(-1);
  expect(last?.type).toBe("idle");
  expect(last?.outcome).toBe("succeeded");
  const offers = world.gateway.requests.filter((entry) =>
    requestHasUserText(entry, ASK_HUMAN_PROBE),
  );
  expect(offers).toHaveLength(3);
}

async function nativeAskHumanTurn(
  world: World,
  product: ProductAskHuman,
  run: WorkbenchAskHumanRun,
  turn: AskHumanTurn,
): Promise<void> {
  world.gateway.askHumanRun = run;
  world.gateway.askHuman = nativeAskHumanMcp(run, turn.runId);
  const stopped = new Promise<void>((resolve) => {
    world.gateway.step = scriptAskHuman(product, turn, resolve);
  });
  await withRuntime(world, "ask-human-live", undefined, async ({ client }) => {
    const sessionId = String((await client.createSession(world.fixture.workspace)).id);
    let native: readonly unknown[] = [];
    run.bind({
      sessionId,
      client: {
        active: client.active.bind(client),
        recentMessages: async (...args) => {
          const history = await client.recentMessages(...args);
          native = nativeAskHumanFacts(history.messages);
          return history;
        },
      },
      current: () => true,
    });
    const signal = AbortSignal.timeout(30_000);
    try {
      await Promise.all([
        client.prompt(sessionId, ASK_HUMAN_PROBE, signal),
        raceAbort(stopped, signal),
      ]);
    } catch (error: unknown) {
      throw new Error(
        `The native Ask Human fixture did not park: ${JSON.stringify({ gateway: nativeAskHumanProbeFacts(world.gateway), native })}`,
        { cause: error },
      );
    }
    await idle(client, sessionId);
    verifyNativeAskHumanStop(world, await client.messages(sessionId));
    const checkpoint = await product.store.workbenchCheckpoint(turn.runId);
    if (checkpoint === undefined)
      throw new Error("The real tool did not store an Ask Human checkpoint.");
    const waiting = run.wait(signal);
    expect(
      await product.respond(
        { ...turn, requestId: checkpoint.requestId },
        { action: "answer", text: ASK_HUMAN_INFORMATION },
        () => true,
      ),
    ).toEqual({ accepted: true });
    const wake = await waiting;
    if (wake === "authority-ended")
      throw new Error("The real tool lost permission before admission.");
    if (wake === undefined) throw new Error("The real tool did not park.");
    await client.prompt(sessionId, workbenchWakePrompt(wake), signal, undefined, {
      id: wake.wakeMessageId,
      origin: "ask-human-continuation",
    });
    await idle(client, sessionId);
    const messages = await client.messages(sessionId);
    expect(JSON.stringify(messages)).toContain(ASK_HUMAN_MODEL_RESULT);
    expect(product.store.unfinishedWorkbenchCheckpoints()).toEqual([]);
  });
}

describe("native session continuity on the pinned OpenCode runtime", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;

  it.skipIf(skip)(
    "waits for and consumes the person's information through the real native Ask Human relay",
    async () => {
      await withWorld(async (world) => {
        const db = openNodeUiDatabase(join(world.fixture.root, "ui.sqlite"));
        const product = createProductAskHuman({
          store: createUiAskHumanStore(db),
          log: { write: () => undefined },
          secrets: () => [],
        });
        const turn: AskHumanTurn = {
          surface: "workbench",
          runId: "run-native-ask-human",
          scopeId: "native-history-conversation",
          correlationId: "run-native-ask-human",
        };
        const run = createWorkbenchAskHumanRun(product, turn, {
          runId: turn.runId,
          currentScopes: () => [],
        });
        try {
          await nativeAskHumanTurn(world, product, run, turn);
        } finally {
          try {
            await run.close();
          } finally {
            db.close();
          }
        }
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "retains the completed native tool after a zero-usage gateway stop and wakes once",
    async () => {
      await withWorld(async (world) => {
        const sessionId = await parkAfterNativeTool(world);
        const wakeId = createOpenCodeNativeMessageIdMinter()();
        await withRuntime(
          world,
          "checkpoint-wake",
          (database) => {
            expect(checkoutInto(world, database)).toMatchObject({ ok: true });
          },
          async ({ client }) => {
            expect(
              await bindContinuedSession(
                client,
                continuation(sessionId, { kind: "resume", taskId: TASK_ID }),
                world.fixture.workspace,
                undefined,
              ),
            ).toMatchObject({ ok: true, sessionId });
            await client.prompt(sessionId, WAKE_PROBE, undefined, undefined, { id: wakeId });
            await idle(client, sessionId);
            await client.prompt(sessionId, WAKE_PROBE, undefined, undefined, { id: wakeId });
            await idle(client, sessionId);
            const messages = await client.messages(sessionId);
            expect(messages.filter(({ id }) => id === wakeId)).toHaveLength(1);
            const wakes = world.gateway.requests.filter((recorded) =>
              requestHasUserText(recorded, WAKE_PROBE),
            );
            expect(wakes).toHaveLength(1);
            expect(modelMessages(wakes[0])).toContainEqual(
              expect.objectContaining({ role: "tool", tool_call_id: PARK_PROBE_CALL }),
            );
          },
        );
      });
    },
    120_000,
  );

  it.skipIf(skip).each(["succeeded", "failed", "cancelled"] as const)(
    "resumes a native compaction checkpoint after a %s terminal turn and process restart",
    async (status) => {
      await withWorld(async (world) => {
        const { sessionId, context } = await terminalHistoryRun(world, status, compactCheckpoint);
        const name = `compacted-resume-${status}`;
        let continued: RunContinuation | undefined;
        await withRuntime(
          world,
          name,
          () => {
            continued = seedCompactedRun(world, context, name);
            expect(continued.sessionId).toBe(sessionId);
          },
          async ({ client, gateway }) => {
            if (continued === undefined) throw new Error("fixture-compaction-checkout-missing");
            expect(
              await bindContinuedSession(client, continued, world.fixture.workspace, undefined),
            ).toMatchObject({ ok: true, sessionId });
            expect(await client.messages(sessionId)).toContainEqual(
              expect.objectContaining({ type: "compaction", status: "completed" }),
            );
            await turn(client, sessionId, "AFTER-COMPACTION-RESTART");
            const request = gateway.requests.find((entry) =>
              requestHasUserText(entry, "AFTER-COMPACTION-RESTART"),
            );
            expect(request).toBeDefined();
            // This marker occurs only in the compactor's response, never in a user prompt.
            expect(
              modelMessages(request).some((message) =>
                JSON.stringify(message.content).includes("COMPACTED_RECEIPT_4064"),
              ),
            ).toBe(true);
          },
        );
      });
    },
    120_000,
  );

  it.skipIf(skip).each(["failed", "cancelled"] as const)(
    "retains a real %s turn after reaping and resumes its earlier native history",
    async (status) => {
      await withWorld(async (world) => {
        const { sessionId, context } = await terminalHistoryRun(world, status);
        const name = `resumed-${status}`;
        const runId = "run-100000002";
        context.service.declare(runId, { kind: "resume", taskId: TASK_ID });
        let continued: RunContinuation | undefined;
        await withRuntime(
          world,
          name,
          () => {
            continued = seedContinuation(context, {
              runId,
              runRoot: join(world.fixture.root, name),
              workspaceRoot: world.fixture.workspace,
            });
            expect(continued?.sessionId).toBe(sessionId);
          },
          async ({ client, gateway }) => {
            if (continued === undefined) throw new Error("fixture-terminal-history-not-retained");
            expect(
              await bindContinuedSession(client, continued, world.fixture.workspace, undefined),
            ).toMatchObject({ ok: true, sessionId });
            await turn(client, sessionId, "AFTER-TERMINAL-TURN");
            const users = userTexts(gateway.requests.at(-1));
            expect(users).toContain("BEFORE-TERMINAL-TURN");
            expect(
              requestHasUserText(
                gateway.requests.at(-1),
                `FIXTURE-${status.toUpperCase()}-TERMINAL-TURN`,
              ),
            ).toBe(true);
            expect(users).toContain("AFTER-TERMINAL-TURN");
          },
        );
      });
    },
    120_000,
  );

  // A person's Stop: the run's gateway is revoked first, then the process ends. Ended straight away,
  // the runtime leaves the turn suspended and the task loses its native history (22 of 22 stopped
  // runs, Activity Log 2026-12-12). Interrupted first, the turn settles and the history stays. This
  // proves the native behaviour; that a Stop interrupts first is proven in the composition tests.
  it.skipIf(skip).each([
    [false, { outcome: "refused", reason: "pending-input" }],
    [true, { outcome: "retained" }],
  ] as const)(
    "keeps the history of a turn cut off by the process end only when it was interrupted first: %s",
    async (interrupted, expected) => {
      await withWorld(async (world) => {
        const { context: settled } = await terminalHistoryRun(world, "succeeded");
        const events: ServerLogEvent[] = [];
        const context: SessionContinuationContext = {
          ...settled,
          activityLog: { write: (event) => void events.push(event) },
        };
        const marker = "FIXTURE-CANCELLED-TERMINAL-TURN";
        let sessionId = "";
        await withRuntime(world, "stopped-run", undefined, async ({ client, gateway }) => {
          sessionId = String((await client.createSession(world.fixture.workspace)).id);
          await client.prompt(sessionId, marker);
          await expect.poll(() => userTexts(gateway.requests.at(-1)).at(-1)).toBe(marker);
          gateway.server.closeAllConnections();
          if (!interrupted) return;
          const tree = { sessionId, workspaceRoot: world.fixture.workspace };
          await expect(
            interruptNativeTree(
              client,
              { ...tree, children: new Set(), locations: new Set() },
              {
                signal: AbortSignal.timeout(OPENCODE_STOP_QUIESCE_TIMEOUT_MS),
                pause: () => nextTurn(true),
                runId: "run-100000004",
                activityLog: undefined,
              },
            ),
          ).resolves.toMatchObject({ settled: true });
        });

        retainSettledRun(
          context,
          {
            runId: "run-100000004",
            runRoot: join(world.fixture.root, "stopped-run"),
            workspaceRoot: world.fixture.workspace,
            sessionId,
          },
          "cancelled",
        );
        expect(events.map((event) => event.extra)).toContainEqual(
          expect.objectContaining({ runId: "run-100000004", action: "retain", ...expected }),
        );
      });
    },
    120_000,
  );

  // A cancelled turn is one the runtime was asked to stop. This one it never finished, because the
  // process died mid-stream. What it left pending must not come back, nothing stale may survive for
  // the task, and the killed process must leave no lock on the state or the workspace.
  it.skipIf(skip)(
    "refuses what a runtime killed mid-turn left pending, and the task starts fresh",
    async () => {
      await withWorld(async (world) => {
        const { sessionId, context: settled } = await terminalHistoryRun(world, "succeeded");
        const events: ServerLogEvent[] = [];
        const context: SessionContinuationContext = {
          ...settled,
          activityLog: { write: (event) => void events.push(event) },
        };
        const location = (name: string, runId: string): ContinuedRunLocation => ({
          runId,
          runRoot: join(world.fixture.root, name),
          workspaceRoot: world.fixture.workspace,
        });

        const killed = location("killed-run", "run-100000002");
        const marker = "FIXTURE-CANCELLED-TERMINAL-TURN";
        context.service.declare(killed.runId, { kind: "resume", taskId: TASK_ID });
        let continued: RunContinuation | undefined;
        await withRuntime(
          world,
          "killed-run",
          () => {
            continued = seedContinuation(context, killed);
          },
          async ({ client, gateway, kill }) => {
            if (continued === undefined) throw new Error("fixture-session-not-retained");
            expect(
              await bindContinuedSession(client, continued, world.fixture.workspace, undefined),
            ).toMatchObject({ ok: true, sessionId });
            await client.prompt(sessionId, marker);
            await expect.poll(() => userTexts(gateway.requests.at(-1)).at(-1)).toBe(marker);
            await kill();
          },
        );

        retainSettledRun(context, { ...killed, sessionId }, "failed");
        expect(events.map((event) => event.extra)).toContainEqual(
          expect.objectContaining({
            runId: killed.runId,
            action: "retain",
            outcome: "refused",
            reason: "pending-input",
          }),
        );
        expect(existsSync(join(world.fixture.root, "retained", retainedSessionKey(TASK_ID)))).toBe(
          false,
        );

        const next = location("after-the-crash", "run-100000003");
        context.service.declare(next.runId, { kind: "resume", taskId: TASK_ID });
        await withRuntime(
          world,
          "after-the-crash",
          () => {
            expect(seedContinuation(context, next)).toBeUndefined();
          },
          async ({ client, gateway }) => {
            const fresh = String((await client.createSession(world.fixture.workspace)).id);
            await turn(client, fresh, "AFTER-THE-CRASH");
            expect(userTexts(gateway.requests.at(-1))).toEqual(["AFTER-THE-CRASH"]);
          },
        );
        expect(context.service.outcome(next.runId)).toEqual({
          kind: "fresh",
          reason: "no-retained-state",
        });
      });
    },
    240_000,
  );

  it.skipIf(skip)(
    "serves exactly the admitted protocol surface, including session fork and removal",
    async () => {
      await withWorld(async (world) => {
        await withRuntime(world, "surface", undefined, async ({ client }) => {
          const { digest, projection } = projectOpenCodeV2ProtocolSurface(await client.document());
          expect(digest).toBe(openCodeRuntimeVersionPin(RUNTIME_VERSION)?.protocolSurfaceSha256);
          const paths = (projection as { readonly paths: Record<string, object> }).paths;
          expect(Object.keys(paths["/api/session/{sessionID}"] ?? {})).toEqual(["delete"]);
          expect(Object.keys(paths["/api/session/{sessionID}/fork"] ?? {})).toEqual(["post"]);
        });
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "retains an audited database from a real run and resumes the session with its earlier turns in the model request",
    async () => {
      await withWorld(async (world) => {
        const { sessionId, messageCount } = await settledRun(world, [
          "FIRST-QUESTION",
          "SECOND-QUESTION",
        ]);
        // A real runtime database passes the audit: no grant, credential, queued input or undo.
        expect(messageCount).toBeGreaterThanOrEqual(6);
        expect(existsSync(join(world.fixture.root, "retained", retainedSessionKey(TASK_ID)))).toBe(
          true,
        );

        await withRuntime(
          world,
          "second-run",
          (database) => {
            const checkout = checkoutInto(world, database);
            expect(checkout).toMatchObject({ ok: true, sessionId, messageCount });
          },
          async ({ client, gateway }) => {
            const bound = await bindContinuedSession(
              client,
              continuation(sessionId, { kind: "resume", taskId: TASK_ID }),
              world.fixture.workspace,
              undefined,
            );
            expect(bound).toMatchObject({ ok: true, sessionId });
            const before = gateway.requests.length;

            await turn(client, sessionId, "THIRD-QUESTION");

            expect(gateway.requests).toHaveLength(before + 1);
            const request = gateway.requests.at(-1);
            const conversation = modelMessages(request)
              .filter((message) => message.role !== "system")
              .map((message) => message.content);
            // The runtime replays its own earlier turns, answers included, then the new one.
            expect(conversation).toContain("FIRST-QUESTION");
            expect(conversation).toContain("SECOND-QUESTION");
            expect(userTexts(request).at(-1)).toBe("THIRD-QUESTION");
            expect(
              conversation.filter(
                (content) => typeof content === "string" && content.startsWith("Answer number"),
              ),
            ).toHaveLength(2);
          },
        );
      });
    },
    240_000,
  );

  // A turn that ran a subagent leaves the child's own session in the runtime database. The task
  // keeps its native session all the same, and the resumed runtime replays the parent's turns,
  // the subagent call and its report included (#4546).
  it.skipIf(skip).each(CODING_WORKBENCH_BUILT_IN_SUBAGENTS.map((agent) => agent.name))(
    "retains and resumes a task whose turn ran the %s subagent",
    async (agent) => {
      await withWorld(async (world) => {
        const sessionId = await settledSubagentRun(world, agent);
        await withRuntime(
          world,
          "subagent-resume",
          (database) => {
            expect(checkoutInto(world, database)).toMatchObject({ ok: true, sessionId });
          },
          async ({ client, gateway }) => {
            const bound = await bindContinuedSession(
              client,
              continuation(sessionId, { kind: "resume", taskId: TASK_ID }),
              world.fixture.workspace,
              undefined,
            );
            expect(bound).toMatchObject({ ok: true, sessionId });
            await turn(client, sessionId, "AFTER-SUBAGENT-TURN");
            const request = gateway.requests.at(-1);
            expect(userTexts(request).at(-1)).toBe("AFTER-SUBAGENT-TURN");
            expect(requestHasUserText(request, SUBAGENT_TURN)).toBe(true);
            expect(JSON.stringify(request?.body)).toContain(CHILD_REPORT);
          },
        );
      });
    },
    240_000,
  );

  it.skipIf(skip)(
    "forks a task whose turn ran a subagent and leaves the fork the run's one top-level session",
    async () => {
      await withWorld(async (world) => {
        const sessionId = await settledSubagentRun(world, "general");
        await withRuntime(
          world,
          "subagent-fork",
          (database) => {
            expect(checkoutInto(world, database)).toMatchObject({ ok: true, sessionId });
          },
          async ({ client, gateway }) => {
            const forked = await bindContinuedSession(
              client,
              continuation(sessionId, {
                kind: "fork",
                sourceTaskId: TASK_ID,
                boundary: { kind: "end" },
              }),
              world.fixture.workspace,
              undefined,
            );
            if (!forked.ok) throw new Error(`fixture-fork-refused:${forked.reason}`);
            // Removing the fork's source removes the subagent session under it too.
            expect((await client.sessions()).map((session) => session.id)).toEqual([
              forked.sessionId,
            ]);
            await turn(client, forked.sessionId, "FORK-AFTER-SUBAGENT");
            const request = gateway.requests.at(-1);
            expect(userTexts(request).at(-1)).toBe("FORK-AFTER-SUBAGENT");
            expect(requestHasUserText(request, SUBAGENT_TURN)).toBe(true);
          },
        );
      });
    },
    240_000,
  );

  // #4546 AC7: 2.4.x stores a message's parts as rows of their own. A retained session whose turn
  // made many tool calls passes the audit, and the resumed runtime replays every call and result.
  it.skipIf(skip)(
    "resumes a retained session whose turn made many tool calls, with every call in the model request",
    async () => {
      await withWorld(async (world) => {
        const TOOL_CALLS = 40;
        let sessionId = "";
        await withRuntime(world, "first-run", undefined, async ({ client, gateway }) => {
          const created = await client.createSession(world.fixture.workspace);
          sessionId = String(created.id);
          gateway.toolChain = TOOL_CALLS;
          await turn(client, sessionId, "TOOL-CHAIN-QUESTION");
          expect(gateway.toolChain).toBe(0);
        });
        const retained = world.store.retain({
          binding: binding(),
          sessionId,
          directory: world.fixture.workspace,
          sourceDatabase: join(world.fixture.root, "first-run", "state", "opencode.db"),
        });
        if (!retained.ok) throw new Error(`fixture-retain-refused:${retained.reason}`);
        expect(retained.messageCount).toBeGreaterThan(TOOL_CALLS);

        await withRuntime(
          world,
          "second-run",
          (database) => {
            expect(checkoutInto(world, database)).toMatchObject({ ok: true, sessionId });
          },
          async ({ client, gateway }) => {
            const bound = await bindContinuedSession(
              client,
              continuation(sessionId, { kind: "resume", taskId: TASK_ID }),
              world.fixture.workspace,
              undefined,
            );
            expect(bound).toMatchObject({ ok: true, sessionId });
            await turn(client, sessionId, "AFTER-TOOL-CHAIN");
            const messages = modelMessages(gateway.requests.at(-1));
            expect(messages.filter((message) => message.role === "tool")).toHaveLength(TOOL_CALLS);
            expect(userTexts(gateway.requests.at(-1))).toEqual([
              "TOOL-CHAIN-QUESTION",
              "AFTER-TOOL-CHAIN",
            ]);
          },
        );
      });
    },
    240_000,
  );

  it.skipIf(skip)(
    "proves the gateway route in a scratch session and leaves the continued database with one session",
    async () => {
      await withWorld(async (world) => {
        const { sessionId } = await settledRun(world, ["FIRST-QUESTION"]);
        await withRuntime(
          world,
          "second-run",
          (database) => {
            expect(checkoutInto(world, database)).toMatchObject({ ok: true });
          },
          async ({ client, gateway }) => {
            await bindContinuedSession(
              client,
              continuation(sessionId, { kind: "resume", taskId: TASK_ID }),
              world.fixture.workspace,
              undefined,
            );
            const before = gateway.requests.length;

            const scratch = String((await client.createSession(world.fixture.workspace)).id);
            await turn(client, scratch, OPENCODE_RUNTIME_READINESS_PROMPT);

            // What `isRuntimeReadinessProbe` of the gateway requires: nothing but system messages
            // ahead of the probe, which holds in a scratch session and not in the continued one.
            const probe = modelMessages(gateway.requests[before]);
            expect(probe.at(-1)).toEqual({
              role: "user",
              content: OPENCODE_RUNTIME_READINESS_PROMPT,
            });
            expect(probe.slice(0, -1).every((message) => message.role === "system")).toBe(true);
            await client.removeSession(scratch);
            expect((await client.sessions()).map((session) => session.id)).toEqual([sessionId]);

            await turn(client, sessionId, "SECOND-QUESTION");
            const continued = modelMessages(gateway.requests.at(-1));
            expect(
              continued.some((message) => message.content === OPENCODE_RUNTIME_READINESS_PROMPT),
            ).toBe(false);
            expect(continued.slice(0, -1).every((message) => message.role === "system")).toBe(
              false,
            );
          },
        );
      });
    },
    240_000,
  );

  it.skipIf(skip)(
    "keeps the earlier runs' messages out of the projection and the captured history",
    async () => {
      await withWorld(async (world) => {
        const { sessionId } = await settledRun(world, ["FIRST-QUESTION", "SECOND-QUESTION"]);
        await withRuntime(
          world,
          "second-run",
          (database) => {
            expect(checkoutInto(world, database)).toMatchObject({ ok: true });
          },
          async ({ client }) => {
            const bound = await bindContinuedSession(
              client,
              continuation(sessionId, { kind: "resume", taskId: TASK_ID }),
              world.fixture.workspace,
              undefined,
            );
            if (!bound.ok) throw new Error("fixture-bind-refused");
            await turn(client, sessionId, "THIRD-QUESTION");
            const all = await client.messages(sessionId);

            const project = (baseline: ReadonlySet<string> | undefined): ProjectedRun => {
              const captured: CodingHistoryMessage[][] = [];
              const projection = createOpenCodeV2HistoryProjection({
                toolProfile: TOOL_PROFILE,
                runId: "run-native-resume-b",
                activityLog: undefined,
                captureMessages: (messages): boolean => {
                  captured.push([...messages]);
                  return true;
                },
              });
              const events = projection.project(
                sessionId,
                withoutBaseline(all, baseline),
                undefined,
              );
              const signals = events.flatMap((event) => {
                const signal = projection.takeSignal(event);
                return signal === undefined ? [] : [signal];
              });
              return {
                events,
                signals: JSON.stringify(signals),
                captured: JSON.stringify(captured.at(-1)),
              };
            };

            const continued = project(bound.baselineIds);
            expect(continued.signals).toContain("THIRD-QUESTION");
            expect(continued.captured).toContain("THIRD-QUESTION");
            for (const earlier of ["FIRST-QUESTION", "SECOND-QUESTION"]) {
              expect(continued.signals).not.toContain(earlier);
              expect(continued.captured).not.toContain(earlier);
            }
            // The control proves the filter is what keeps them out: the same messages unfiltered
            // would have been shown and stored again under the new run.
            const control = project(undefined);
            expect(control.signals).toContain("FIRST-QUESTION");
            expect(control.captured).toContain("FIRST-QUESTION");
            expect(control.events.length).toBeGreaterThan(continued.events.length);
          },
        );
      });
    },
    240_000,
  );

  it.skipIf(skip)(
    "forks before a user turn: the copy carries the history before it and not after, and the source is removed",
    async () => {
      await withWorld(async (world) => {
        const { sessionId } = await settledRun(world, [
          "FIRST-QUESTION",
          "SECOND-QUESTION",
          "THIRD-QUESTION",
        ]);
        const entry = join(world.fixture.root, "retained", retainedSessionKey(TASK_ID));
        const entryBefore = readFileSync(join(entry, "opencode.db"));
        await withRuntime(
          world,
          "fork-run",
          (database) => {
            expect(checkoutInto(world, database)).toMatchObject({ ok: true });
          },
          async ({ client, gateway, database }) => {
            const bound = await bindContinuedSession(
              client,
              continuation(sessionId, {
                kind: "fork",
                sourceTaskId: TASK_ID,
                // The second of the three user turns; the runtime's handshake is not one of them.
                boundary: { kind: "turn", ordinal: 1, userTurnCount: 3 },
              }),
              world.fixture.workspace,
              undefined,
            );
            if (!bound.ok) throw new Error(`fixture-fork-refused:${bound.reason}`);
            expect(bound.sessionId).not.toBe(sessionId);
            expect((await client.sessions()).map((session) => session.id)).toEqual([
              bound.sessionId,
            ]);
            const forkText = (await client.messages(bound.sessionId)).flatMap((message) =>
              typeof message.text === "string" ? [message.text] : [],
            );
            expect(forkText).toEqual(["FIRST-QUESTION"]);

            await turn(client, bound.sessionId, "FORK-QUESTION");
            const asked = userTexts(gateway.requests.at(-1));
            expect(asked).toEqual(["FIRST-QUESTION", "FORK-QUESTION"]);

            // Nothing after the boundary survives in the run's database, not even as free pages.
            await stopRuntimeDatabase(client);
            const compact = join(world.fixture.root, "fork-compact.db");
            const source = new DatabaseSync(database, { readOnly: true });
            const wake = source
              .prepare("SELECT doorbell, typeof(doorbell) AS storage FROM session_v2 WHERE id = ?")
              .get(bound.sessionId);
            source.prepare("VACUUM INTO ?").run(compact);
            source.close();
            expect(wake).toEqual({ doorbell: 0, storage: "integer" });
            const bytes = readFileSync(compact);
            expect(bytes.includes("FORK-QUESTION")).toBe(true);
            expect(bytes.includes("SECOND-QUESTION")).toBe(false);
            expect(bytes.includes("THIRD-QUESTION")).toBe(false);
            // The fork's database passes the same audit a retained entry must, once it loses the
            // runtime's process rows exactly as a retained copy does.
            dropProcessLifetimeRows(compact, RUNTIME_VERSION);
            expect(
              auditDatabase(compact, {
                sessionId: bound.sessionId,
                directory: world.fixture.workspace,
                version: RUNTIME_VERSION,
              }),
            ).toMatchObject({ ok: true });
          },
        );
        // The source task's retained entry is exactly as it was and can be taken again.
        expect(readFileSync(join(entry, "opencode.db")).equals(entryBefore)).toBe(true);
        expect(checkoutInto(world, join(world.fixture.root, "again.db"))).toMatchObject({
          ok: true,
          sessionId,
        });
      });
    },
    300_000,
  );

  it.skipIf(skip)(
    "forks through the end of the session and refuses a boundary the runtime's turns do not match",
    async () => {
      await withWorld(async (world) => {
        const { sessionId } = await settledRun(world, ["FIRST-QUESTION", "SECOND-QUESTION"]);
        await withRuntime(
          world,
          "fork-run",
          (database) => {
            expect(checkoutInto(world, database)).toMatchObject({ ok: true });
          },
          async ({ client, gateway }) => {
            // Coding History counts three user turns, the runtime two: no boundary is guessed.
            const mismatched = await bindContinuedSession(
              client,
              continuation(sessionId, {
                kind: "fork",
                sourceTaskId: TASK_ID,
                boundary: { kind: "turn", ordinal: 1, userTurnCount: 3 },
              }),
              world.fixture.workspace,
              undefined,
            );
            expect(mismatched).toMatchObject({ ok: false, reason: "fork-boundary-unresolved" });
            expect((await client.sessions()).map((session) => session.id)).toEqual([sessionId]);

            const whole = await bindContinuedSession(
              client,
              continuation(sessionId, {
                kind: "fork",
                sourceTaskId: TASK_ID,
                boundary: { kind: "end" },
              }),
              world.fixture.workspace,
              undefined,
            );
            if (!whole.ok) throw new Error(`fixture-fork-refused:${whole.reason}`);
            await turn(client, whole.sessionId, "FORK-QUESTION");
            expect(userTexts(gateway.requests.at(-1))).toEqual([
              "FIRST-QUESTION",
              "SECOND-QUESTION",
              "FORK-QUESTION",
            ]);
          },
        );
      });
    },
    300_000,
  );

  // #3908 AC4: the whole database crosses the retention boundary, so its schema is bound to the
  // producer's persistence contract. A real run's database has exactly that schema, and a table
  // or a session column beyond it is refused even with identity, version and known state intact.
  it.skipIf(skip)(
    "binds retained state to the producer's persistence contract and refuses schema additions",
    async () => {
      await withWorld(async (world) => {
        const { sessionId } = await settledRun(world, ["FIRST-QUESTION"]);
        const source = join(world.fixture.root, "first-run", "state", "opencode.db");
        if (process.env.KEIKO_WRITE_OPENCODE_PERSISTENCE_FIXTURE === "1") {
          writeFileSync(
            new URL(
              `./opencodePersistenceSchema.opencode-${CONTRACT_VERSION}.fixture.json`,
              import.meta.url,
            ),
            `${JSON.stringify(sortedSchema(persistenceSchema(source)), null, 2)}\n`,
          );
        }
        const contract = OPENCODE_PERSISTENCE_SCHEMAS[CONTRACT_VERSION];
        expect(contract).toBeDefined();
        expect(persistenceSchema(source)).toEqual(
          Object.fromEntries(
            Object.entries(contract ?? {}).map(([table, columns]) => [table, [...columns].sort()]),
          ),
        );

        const retainCopy = (database: string): ReturnType<RetainedSessionStore["retain"]> =>
          world.store.retain({
            binding: binding(),
            sessionId,
            directory: world.fixture.workspace,
            sourceDatabase: database,
          });
        const addedTable = driftedCopy(
          world,
          "added-table",
          'CREATE TABLE "extra_state" ("value"); INSERT INTO "extra_state" VALUES (1);',
        );
        const addedColumn = driftedCopy(
          world,
          "added-column",
          "ALTER TABLE session_v2 ADD COLUMN extra_grant TEXT; UPDATE session_v2 SET extra_grant = 'x';",
        );
        const entry = join(world.fixture.root, "retained", retainedSessionKey(TASK_ID));
        const entryBefore = readFileSync(join(entry, "opencode.db"));
        for (const drifted of [addedTable, addedColumn]) {
          const before = readFileSync(drifted);
          expect(retainCopy(drifted)).toEqual({
            ok: false,
            reason: "schema-unknown",
            check: "schema-drift",
          });
          // The drifted state is not carried forward: the task keeps its earlier audited entry,
          // and the refused source is left exactly as it was.
          expect(readFileSync(join(entry, "opencode.db")).equals(entryBefore)).toBe(true);
          expect(readFileSync(drifted).equals(before)).toBe(true);
        }

        // Positive control: the unaltered database of the same run is retained.
        expect(retainCopy(source)).toMatchObject({ ok: true });
      });
    },
    240_000,
  );

  it.skipIf(skip)(
    "refuses a retained state of another workspace, another runtime version or a state the runtime does not see that way",
    async () => {
      await withWorld(async (world) => {
        const { sessionId } = await settledRun(world, ["FIRST-QUESTION"]);
        const destination = (name: string): string => join(world.fixture.root, `${name}.db`);

        expect(
          checkoutInto(world, destination("workspace"), { workspaceKey: "b".repeat(64) }),
        ).toMatchObject({ ok: false, reason: "workspace-changed", removed: true });
        expect(existsSync(destination("workspace"))).toBe(false);
        // The entry is gone for good once its workspace binding is refused.
        expect(checkoutInto(world, destination("again"))).toMatchObject({
          ok: false,
          reason: "no-retained-state",
        });

        // A second entry, then a runtime version the entry was not built under.
        world.store.retain({
          binding: binding(),
          sessionId,
          directory: world.fixture.workspace,
          sourceDatabase: join(world.fixture.root, "first-run", "state", "opencode.db"),
        });
        expect(
          checkoutInto(world, destination("version"), { runtimeVersion: "2.1.5" }),
        ).toMatchObject({ ok: false, reason: "version-changed", removed: true });

        // The same bytes are refused for a run in another workspace directory.
        world.store.retain({
          binding: binding(),
          sessionId,
          directory: world.fixture.workspace,
          sourceDatabase: join(world.fixture.root, "first-run", "state", "opencode.db"),
        });
        expect(
          world.store.checkout({
            binding: binding(),
            directory: world.fixture.otherWorkspace,
            destinationDatabase: destination("directory"),
          }),
        ).toMatchObject({ ok: false, reason: "session-mismatch", removed: true });
      });
    },
    240_000,
  );
});

function sortedSchema(
  schema: Readonly<Record<string, readonly string[]>>,
): Record<string, readonly string[]> {
  return Object.fromEntries(
    Object.entries(schema).sort(([left], [right]) => left.localeCompare(right)),
  );
}

/** Every producer table (SQLite's own excepted) with its sorted column names. */
function persistenceSchema(path: string): Record<string, readonly string[]> {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = database
      .prepare(
        String.raw`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\_%' ESCAPE '\' ORDER BY name`,
      )
      .all() as { readonly name: string }[];
    return Object.fromEntries(
      tables.map(({ name }) => [
        name,
        (database.prepare("SELECT name FROM pragma_table_xinfo(?)").all(name) as { name: string }[])
          .map((column) => column.name)
          .sort(),
      ]),
    );
  } finally {
    database.close();
  }
}

/** A consistent copy of the settled run's database with one schema change applied. */
function driftedCopy(world: World, name: string, change: string): string {
  const copy = join(world.fixture.root, `${name}.db`);
  const source = new DatabaseSync(join(world.fixture.root, "first-run", "state", "opencode.db"), {
    readOnly: true,
  });
  source.prepare("VACUUM INTO ?").run(copy);
  source.close();
  const target = new DatabaseSync(copy);
  target.exec(change);
  target.close();
  return copy;
}

/** The runtime keeps writing its database while it lives; compacting is done once it is idle. */
async function stopRuntimeDatabase(client: OpenCodeV2HttpClient): Promise<void> {
  await expect
    .poll(async () => Object.keys(await client.active()).length, { timeout: 30_000 })
    .toBe(0);
}

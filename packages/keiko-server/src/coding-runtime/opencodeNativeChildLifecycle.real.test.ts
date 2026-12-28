import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createRuntimeGatewayConfinement } from "@oscharko-dev/keiko-sandbox";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  buildOpenCodeLaunchProfile,
  openCodeConfigDirectory,
  type OpenCodeAgentModelsInput,
} from "./opencodeLaunchProfile.js";
import { openCodeAgentModelBinding } from "./opencodeNativeAgentModels.js";
import { createNativeQuestionPort, type NativeQuestionPort } from "./opencodeNativeQuestions.js";
import {
  NATIVE_CHILD_SESSION_MAX,
  admitNativeChildren,
  createNativeTreeStatusPort,
  interruptNativeTree,
  projectNativeParentHistory,
  type NativeSessionTreeRun,
} from "./opencodeNativeSessionTree.js";
import {
  createGeneratedOpenCodeV2Plugins,
  createOpenCodeRuntimeAdapter,
  type OpenCodeRuntimeAdapter,
} from "./opencodeRuntimeAdapter.js";
import { coalescedSyncHints, v2SyncHint } from "./opencodeRuntimeComposition.js";
import {
  createOpenCodeV2HistoryProjection,
  OPENCODE_INVALID_ARGUMENTS_PREFIX,
} from "./opencodeV2History.js";
import {
  createOpenCodeV2HttpClient,
  parseOpenCodeV2ChildEndpoint,
  type OpenCodeV2HttpClient,
} from "./opencodeV2HttpClient.js";
import {
  assertRealBinaryOpenCodeIdentity,
  realBinaryOpenCodeIdentity,
} from "../test-support/opencode-real-binary-identity.js";
import {
  expectNativeFixtureHost,
  fixtureHostEnvironment,
  fixtureHostGit,
  fixtureRuntimeCommand,
} from "./opencodeRealRuntimeFixture/_support.js";

/**
 * Original-runtime proof of the native session tree (#3897 review, PR #4064): the pinned OpenCode
 * 2.1.4 runs under the real native Seatbelt wrapper with the profile `buildOpenCodeLaunchProfile`
 * produces, behind a scripted Model Gateway. Keiko's own production owners are driven against it:
 * the runtime adapter with the history projection, the live-event hints and the session-tree status
 * port wired as the composition wires them, the session-tree interrupt fan-out, and the native
 * question port. A subagent launched in the background outlives its parent's idle message and its
 * report restarts the parent; a child can fail, be cancelled or ask the human a question; a question
 * the human refuses ends the turn without an idle message. Run with KEIKO_OPENCODE_REAL_BINARY and
 * KEIKO_OPENCODE_REAL_RESOURCE_ROOT set; otherwise it is skipped.
 */
const BINARY = process.env.KEIKO_OPENCODE_REAL_BINARY;
const RESOURCE_ROOT = process.env.KEIKO_OPENCODE_REAL_RESOURCE_ROOT;
const GATEWAY_CAPABILITY = "fixture-gateway-capability";
const FACADE_CAPABILITY = "fixture-facade-capability";
const RUN_ID = "run-child-lifecycle";
const DIGEST = "a".repeat(64);
// The synthetic message 2.4.1 appends to the parent each time a child goes idle.
const SUBAGENT_REPORT = '<background-result kind="subagent" sessionID=';

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function frame(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ─── the scripted Model Gateway ────────────────────────────────────────────────────────────────

/** Which session a model request belongs to, read from the task text its prompt carries. */
type Role = "parent" | "child" | "stranger";

interface ModelContext {
  readonly role: Role;
  readonly lastRole: string;
  readonly lastText: string;
  /** The model the request names: the run's alias or an agent's own gateway model (#3903 AC1). */
  readonly model: string;
}

type ModelPlan =
  | { readonly kind: "tool"; readonly name: string; readonly arguments: unknown }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "deny" }
  | {
      readonly kind: "delay";
      readonly ms: number;
      readonly then: ModelPlan;
      readonly released?: () => void;
    };

interface Gateway {
  readonly server: Server;
  port: number;
  readonly requests: {
    readonly at: number;
    readonly role: Role;
    readonly lastText: string;
    readonly model: string;
  }[];
  /** When a Code Mode program reached `/hang`, which is never answered. */
  readonly hangs: number[];
  script: (context: ModelContext) => ModelPlan;
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function roleOf(messages: unknown): Role {
  const all = JSON.stringify(messages);
  if (all.includes("PARENT_TASK")) return "parent";
  return all.includes("STRANGER_TASK") ? "stranger" : "child";
}

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

function modelContext(body: unknown): ModelContext {
  const raw = object(body)?.messages;
  const messages = Array.isArray(raw) ? raw.map(object) : [];
  const last = messages.at(-1);
  const content = last?.content;
  return {
    role: roleOf(messages),
    lastRole: textOf(last?.role),
    lastText: typeof content === "string" ? content : JSON.stringify(content ?? ""),
    model: textOf(object(body)?.model),
  };
}

function planDelta(plan: ModelPlan): unknown {
  if (plan.kind === "tool") {
    return {
      tool_calls: [
        {
          index: 0,
          id: `call_${String(Date.now())}`,
          type: "function",
          function: { name: plan.name, arguments: JSON.stringify(plan.arguments) },
        },
      ],
    };
  }
  return { content: plan.kind === "text" ? plan.text : "" };
}

function writePlan(plan: ModelPlan, response: ServerResponse): void {
  if (plan.kind === "deny") {
    response
      .writeHead(401, { "Content-Type": "application/json" })
      .end(
        JSON.stringify({ error: { type: "authentication_error", message: "SYNTHETIC_DENIED" } }),
      );
    return;
  }
  const chunk = (delta: unknown, finish: string | null, usage?: unknown): string =>
    frame({
      id: "child-lifecycle",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(usage === undefined ? {} : { usage }),
    });
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.write(chunk(planDelta(plan), null));
  response.end(
    chunk({}, plan.kind === "tool" ? "tool_calls" : "stop", {
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
    }) + "data: [DONE]\n\n",
  );
}

async function respond(plan: ModelPlan, response: ServerResponse): Promise<void> {
  if (plan.kind !== "delay") {
    writePlan(plan, response);
    return;
  }
  await sleep(plan.ms);
  plan.released?.();
  await respond(plan.then, response);
}

async function startGateway(): Promise<Gateway> {
  const gateway: Gateway = {
    server: createServer(),
    port: 0,
    requests: [],
    hangs: [],
    script: () => ({ kind: "text", text: "done" }),
  };
  gateway.server.on("request", (request: IncomingMessage, response: ServerResponse) => {
    // A program's request that only an interruption ends; `closeServer` drops the connection.
    if (request.url === "/hang") {
      gateway.hangs.push(Date.now());
      return;
    }
    void readBody(request).then(async (text) => {
      const context = modelContext(JSON.parse(text) as unknown);
      gateway.requests.push({
        at: Date.now(),
        role: context.role,
        lastText: context.lastText,
        model: context.model,
      });
      await respond(gateway.script(context), response);
    });
  });
  await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
  gateway.port = (gateway.server.address() as { port: number }).port;
  return gateway;
}

/** The policy hook's answer: every action is allowed; the tree is under test, not the policy. */
async function startFacade(): Promise<{ readonly server: Server; readonly port: number }> {
  const server = createServer((request, response) => {
    void readBody(request).then(() => {
      response.writeHead(200, { "Content-Type": "application/json" }).end('{"effect":"allow"}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as { port: number }).port };
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

// ─── the pinned runtime under the native Seatbelt ──────────────────────────────────────────────

interface Fixture {
  readonly root: string;
  readonly workspace: string;
  readonly state: string;
}

function createFixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-child-lifecycle-")));
  const workspace = join(root, "workspace");
  const state = join(root, "state");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(state, { recursive: true, mode: 0o700 });
  writeFileSync(join(workspace, "README.md"), "child lifecycle fixture\n");
  const git = fixtureHostGit();
  spawnSync(git.path, ["init", "-q", workspace], {
    env: {
      HOME: state,
      PATH: dirname(git.path),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  });
  return { root, workspace, state };
}

interface Launched {
  readonly child: ChildProcessByStdio<null, Readable, Readable>;
  readonly password: string;
}

/**
 * The producer's own General and Explore agents cannot ask a question, so the fixture adds one
 * subagent whose rules allow it: the shape of any agent a configuration lets ask.
 */
function fixtureConfiguration(profileConfig: string): string {
  return JSON.stringify({
    ...(JSON.parse(profileConfig) as Record<string, unknown>),
    agents: {
      asker: {
        mode: "subagent",
        description: "Asks the operator one question and reports the answer.",
        permissions: [{ action: "question", resource: "*", effect: "allow" }],
      },
    },
  });
}

function materializePrivateConfiguration(fixture: Fixture, config: string): void {
  const configRoot = join(fixture.state, "config", "opencode");
  for (const path of [
    join(configRoot, "plugins"),
    join(fixture.state, "home"),
    join(fixture.state, "state"),
    join(fixture.state, "tmp"),
  ])
    mkdirSync(path, { recursive: true, mode: 0o700 });
  writeFileSync(join(configRoot, "opencode.json"), fixtureConfiguration(config), { mode: 0o600 });
  for (const [name, source] of Object.entries(createGeneratedOpenCodeV2Plugins("native")))
    writeFileSync(join(configRoot, "plugins", `${name}.ts`), source, { mode: 0o600 });
}

function launch(
  fixture: Fixture,
  binary: string,
  runtimeRoot: string,
  ports: { readonly gateway: number; readonly facade: number },
  privateServiceCwd = false,
  agentModels?: OpenCodeAgentModelsInput,
): Launched {
  const profile = buildOpenCodeLaunchProfile({
    executable: binary,
    stateRoot: fixture.state,
    toolProfile: "native",
    contextGeometry: {
      contextWindowTokens: 32_768,
      maxInputTokens: 24_000,
      maxOutputTokens: 4_096,
    },
    ...(agentModels === undefined ? {} : { agentModels }),
  });
  if (!profile.ok) throw new Error("fixture-profile-invalid");
  materializePrivateConfiguration(fixture, profile.config);
  const git = fixtureHostGit();
  const gatewayUrl = `http://127.0.0.1:${String(ports.gateway)}/v1`;
  const command = fixtureRuntimeCommand(
    () =>
      createRuntimeGatewayConfinement({
        gatewayUrl,
        runId: RUN_ID,
        treeBindingId: "a".repeat(64),
        envelopeDigest: "b".repeat(64),
        runtimeArtifactDigest: "c".repeat(64),
        modelProfileDigest: "d".repeat(64),
        profile: "keiko-native",
        filesystem: {
          workspaceRoot: fixture.workspace,
          workspaceAccess: "read-write",
          privateStateRoot: fixture.state,
          runtimeReadRoot: runtimeRoot,
          protectedWriteRoots: [openCodeConfigDirectory(fixture.state)],
        },
      }),
    binary,
    profile.args,
  );
  const password = profile.env.OPENCODE_SERVER_PASSWORD;
  if (password === undefined) throw new Error("fixture-password-missing");
  return {
    password,
    child: spawn(command.command, [...command.args], {
      cwd: privateServiceCwd ? fixture.state : fixture.workspace,
      env: {
        ...profile.env,
        ...fixtureHostEnvironment(git.path),
        KEIKO_MODEL_GATEWAY_URL: gatewayUrl,
        KEIKO_MODEL_GATEWAY_CAPABILITY: GATEWAY_CAPABILITY,
        KEIKO_TOOL_FACADE_URL: `http://127.0.0.1:${String(ports.facade)}/native-policy`,
        KEIKO_TOOL_FACADE_CAPABILITY: FACADE_CAPABILITY,
        KEIKO_CODING_RUN_ID: RUN_ID,
        KEIKO_CODING_MODE: "autonomous-delivery",
      },
      stdio: ["ignore", "pipe", "pipe"],
    }),
  };
}

async function childEndpoint(
  child: ChildProcessByStdio<null, Readable, Readable>,
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error("fixture-startup-timeout"));
    }, 20_000);
    const onData = (bytes: Buffer): void => {
      for (const line of bytes.toString("utf8").split("\n")) {
        const endpoint = parseOpenCodeV2ChildEndpoint(`${line}\n`);
        if (endpoint === undefined) continue;
        clearTimeout(timeout);
        resolve(endpoint);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", () => {
      clearTimeout(timeout);
      reject(new Error("fixture-child-exited"));
    });
  });
}

async function stopChild(child: ChildProcessByStdio<null, Readable, Readable>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    child.once("exit", () => {
      resolve();
    });
    child.kill("SIGKILL");
  });
}

interface Run {
  readonly fixture: Fixture;
  readonly gateway: Gateway;
  readonly client: OpenCodeV2HttpClient;
  readonly endpoint: string;
  readonly sessionId: string;
  /** A raw request to the runtime, for what the governed client does not offer (other sessions). */
  readonly raw: (method: string, path: string, payload?: unknown) => Promise<unknown>;
}

async function withRun(
  body: (run: Run) => Promise<void>,
  privateServiceCwd = false,
  agentModels?: OpenCodeAgentModelsInput,
): Promise<void> {
  if (BINARY === undefined || RESOURCE_ROOT === undefined)
    throw new Error("fixture-binary-missing");
  expectNativeFixtureHost();
  const fixture = createFixture();
  const gateway = await startGateway();
  const facade = await startFacade();
  const launched = launch(
    fixture,
    realpathSync(BINARY),
    realpathSync(RESOURCE_ROOT),
    {
      gateway: gateway.port,
      facade: facade.port,
    },
    privateServiceCwd,
    agentModels,
  );
  try {
    const endpoint = await childEndpoint(launched.child);
    const client = createOpenCodeV2HttpClient({ endpoint, password: launched.password });
    await assertRealBinaryOpenCodeIdentity(client);
    const authorization = `Basic ${Buffer.from(`opencode:${launched.password}`).toString("base64")}`;
    const raw = async (method: string, path: string, payload?: unknown): Promise<unknown> => {
      const response = await fetch(`${endpoint}${path}`, {
        method,
        headers: { Authorization: authorization, "Content-Type": "application/json" },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      });
      return response.status === 204 ? undefined : ((await response.json()) as unknown);
    };
    const session = await client.createSession(fixture.workspace);
    if (typeof session.id !== "string") throw new TypeError("fixture-session-invalid");
    await body({ fixture, gateway, client, endpoint, sessionId: session.id, raw });
  } finally {
    await stopChild(launched.child);
    await Promise.all([closeServer(gateway.server), closeServer(facade.server)]);
    // The runtime may still be flushing its state when the child exits; retry the removal.
    rmSync(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

// ─── Keiko's production owners wired against the runtime, as the composition wires them ────────

interface Owners {
  readonly adapter: OpenCodeRuntimeAdapter;
  readonly tree: NativeSessionTreeRun;
  readonly activityLog: ReturnType<typeof createBufferedServerLogSink>;
  readonly questions: NativeQuestionPort;
  readonly stop: () => Promise<void>;
}

async function startOwners(run: Run, maxTurnWaitMs = 90_000): Promise<Owners> {
  const { client, sessionId } = run;
  const activityLog = createBufferedServerLogSink();
  const tree: NativeSessionTreeRun = {
    sessionId,
    workspaceRoot: run.fixture.workspace,
    children: new Set(),
  };
  const projection = createOpenCodeV2HistoryProjection({
    toolProfile: "native",
    runId: RUN_ID,
    activityLog,
  });
  const adapter = createOpenCodeRuntimeAdapter({
    correlationId: RUN_ID,
    activityLog,
    maxTurnWaitMs,
    readiness: {
      verifiedTarget: {
        executable: "/verified/opencode",
        attestationDigest: DIGEST,
        version: realBinaryOpenCodeIdentity().version,
      },
      configDigest: DIGEST,
      verifyTargetAttestation: () => Promise.resolve(true),
      materialize: () => Promise.resolve(true),
      startupLine: () => Promise.resolve(`server listening on ${run.endpoint}\n`),
      health: (authorization) =>
        Promise.resolve(
          authorization === "basic"
            ? { status: 200, version: realBinaryOpenCodeIdentity().version }
            : { status: 401 },
        ),
      openApiDigest: () => Promise.resolve(DIGEST),
      gatewayChallenge: () => Promise.resolve(true),
      toolFacadeChallenge: () => Promise.resolve(true),
      subscribe: (signal) =>
        coalescedSyncHints(
          client.events(signal),
          (event) => {
            projection.observeLiveEvent(sessionId, event);
            return v2SyncHint(event, sessionId, undefined);
          },
          undefined,
          100,
        ),
      history: async (checkpoints, signal) =>
        projectNativeParentHistory(
          {
            client,
            history: projection,
            sessionId,
            messages: await client.messages(sessionId, signal),
            checkpoint: checkpoints[sessionId],
          },
          signal,
        ),
      sessionEcho: () => Promise.resolve(sessionId),
    },
    governedSink: { execute: () => Promise.resolve("applied") },
    control: {
      status: createNativeTreeStatusPort({
        runId: RUN_ID,
        client,
        tree: () => tree,
        activityLog,
      }),
    },
    safety: {
      revokeAudiences: (): void => undefined,
      abortGovernedActions: (): void => undefined,
      wipeEphemeralState: (): void => undefined,
      requireManagerReap: (): void => undefined,
    },
  });
  await expect(adapter.start()).resolves.toMatchObject({ ok: true });
  const stopMonitor = adapter.monitor(() => undefined);
  const questions = createNativeQuestionPort({
    runId: RUN_ID,
    client,
    tree,
    open: () => true,
    activityLog,
    onFailure: () => undefined,
    listed: {},
  });
  return {
    adapter,
    tree,
    activityLog,
    questions,
    stop: async (): Promise<void> => {
      stopMonitor();
      await adapter.close();
    },
  };
}

interface Turn {
  readonly settled: Promise<boolean | "interrupted">;
  /** When the wait ended, once it has. */
  readonly at: () => number | undefined;
}

/** Arms the turn, sends the prompt and returns the wait for the turn's end. */
function startTurn(
  run: Run,
  owners: Owners,
  prompt: string,
  signal = AbortSignal.timeout(80_000),
): Turn {
  expect(owners.adapter.armTurn()).toBe(true);
  let settledAt: number | undefined;
  const settled = owners.adapter.waitForTerminal(signal).then((outcome) => {
    settledAt = Date.now();
    return outcome;
  });
  void run.client.prompt(run.sessionId, prompt);
  return { settled, at: () => settledAt };
}

/**
 * Ends a wait once nothing has moved for `quietMs`. A long turn is judged by its progress, not by how
 * fast the machine is: a slow one may finish, a stuck one still fails soon.
 */
function progressWatch(quietMs: number): {
  readonly signal: AbortSignal;
  readonly moved: () => void;
  readonly longestQuietMs: () => number;
  readonly stop: () => void;
} {
  const controller = new AbortController();
  let last = Date.now();
  let longest = 0;
  const timer = setTimeout(() => {
    controller.abort();
  }, quietMs);
  return {
    signal: controller.signal,
    moved: (): void => {
      const now = Date.now();
      longest = Math.max(longest, now - last);
      last = now;
      timer.refresh();
    },
    longestQuietMs: () => Math.max(longest, Date.now() - last),
    stop: (): void => {
      clearTimeout(timer);
    },
  };
}

async function until<Value>(
  read: () => Promise<Value | undefined>,
  timeoutMs = 20_000,
): Promise<Value> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await sleep(40);
  }
  throw new Error("fixture-condition-timeout");
}

/** When the idle messages of a session were written. */
async function idleTimes(run: Run, sessionId = run.sessionId): Promise<readonly number[]> {
  const messages = await run.client.messages(sessionId);
  return messages.flatMap((message) => {
    const created = object(message.time)?.created;
    return message.type === "idle" && typeof created === "number" ? [created] : [];
  });
}

async function firstIdle(run: Run): Promise<number> {
  return await until(async () => (await idleTimes(run))[0]);
}

async function messageSummary(run: Run, sessionId: string): Promise<readonly string[]> {
  return (await run.client.messages(sessionId)).map((message) => {
    const detail = typeof message.outcome === "string" ? message.outcome : undefined;
    const state = object(message.metadata)?.state;
    const label = detail ?? (typeof state === "string" ? state : undefined);
    return label === undefined ? String(message.type) : `${String(message.type)}:${label}`;
  });
}

async function activeIds(run: Run): Promise<readonly string[]> {
  return Object.keys(await run.client.active());
}

async function childSessionId(run: Run): Promise<string> {
  return await until(async () => {
    const child = (await run.client.sessions()).find((entry) => entry.parentID === run.sessionId);
    return typeof child?.id === "string" ? child.id : undefined;
  });
}

async function sessionOutcome(run: Run, sessionId: string): Promise<unknown> {
  return (await run.client.sessions()).find((entry) => entry.id === sessionId)?.outcome;
}

function treeLines(owners: Owners, phase?: string): readonly Record<string, unknown>[] {
  return owners.activityLog.events
    .filter((event) => event.op === "coding-runtime.native-session-tree.observed")
    .flatMap((event) =>
      event.extra !== undefined && (phase === undefined || event.extra.phase === phase)
        ? [event.extra]
        : [],
    );
}

// ─── scripts ───────────────────────────────────────────────────────────────────────────────────

/** The parent launches one subagent and answers once it knows the outcome (result or report). */
function launchingParent(background: boolean, agent: string): (context: ModelContext) => ModelPlan {
  return (context) => {
    if (context.lastText.includes(SUBAGENT_REPORT))
      return { kind: "text", text: "The parent read the subagent's outcome." };
    if (context.lastRole === "tool") return { kind: "text", text: "The parent continued." };
    return {
      kind: "tool",
      name: "subagent",
      // 2.4.1's subagent tool has no `background` parameter and runs every child in the background,
      // so a model's call for one names none (#4546).
      arguments: {
        ...(background ? {} : { background }),
        agent,
        description: "Synthetic child",
        prompt: "CHILD_TASK do the synthetic work.",
      },
    };
  };
}

/** A script for a launching parent whose child reads once, then does `finish` after `delayMs`. */
function backgroundScript(
  delayMs: number,
  finish: ModelPlan,
  released?: () => void,
): (context: ModelContext) => ModelPlan {
  const parent = launchingParent(true, "explore");
  return (context) => {
    if (context.role === "parent") return parent(context);
    if (context.lastRole !== "tool")
      return { kind: "tool", name: "read", arguments: { path: "README.md" } };
    return {
      kind: "delay",
      ms: delayMs,
      then: finish,
      ...(released === undefined ? {} : { released }),
    };
  };
}

const ASK_ARGUMENTS = {
  questions: [
    {
      header: "Colour",
      question: "Which synthetic colour?",
      options: [
        { label: "Blue", description: "First" },
        { label: "Green", description: "Second" },
      ],
    },
  ],
};

/** One question with `count` options: the original runtime accepts 33, the question lane shows 32. */
function askWithOptions(count: number): Readonly<Record<string, unknown>> {
  const options = Array.from({ length: count }, (_, index) => ({
    label: `Option ${String(index + 1)}`,
    description: "Synthetic",
  }));
  return { questions: [{ header: "Pick", question: "Which synthetic option?", options }] };
}

const asking = (context: ModelContext): ModelPlan =>
  context.lastRole === "tool"
    ? { kind: "text", text: "Continued after the question." }
    : { kind: "tool", name: "question", arguments: ASK_ARGUMENTS };

const pause = (signal: AbortSignal): Promise<boolean> =>
  signal.aborted ? Promise.resolve(false) : sleep(10).then(() => true);

// ─── the tests ─────────────────────────────────────────────────────────────────────────────────

describe("pinned native OpenCode session tree: background subagents", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;
  const CHILD_DELAY_MS = 4_000;

  // #4546: a model that leaves out a required argument (the real-model lab: Gemma's first `subagent`
  // call without `description`) is refused by the runtime before the tool runs and asked to call it
  // again. The projection counts that refusal in a closed class, pinned on the runtime's own message.
  it.skipIf(skip)(
    "counts a subagent call the runtime refused for a missing argument, and the corrected call runs",
    async () => {
      await withRun(async (run) => {
        let parentCalls = 0;
        run.gateway.script = (context): ModelPlan => {
          if (context.role !== "parent") return { kind: "text", text: "CHILD_DONE" };
          parentCalls += 1;
          if (parentCalls === 1) {
            return {
              kind: "tool",
              name: "subagent",
              arguments: { agent: "explore", prompt: "CHILD_TASK do the synthetic work." },
            };
          }
          if (parentCalls === 2) {
            return {
              kind: "tool",
              name: "subagent",
              arguments: {
                agent: "explore",
                description: "Synthetic child",
                prompt: "CHILD_TASK do the synthetic work.",
              },
            };
          }
          return { kind: "text", text: "The parent continued." };
        };
        await run.client.prompt(run.sessionId, "PARENT_TASK delegate to explore");
        await expect
          .poll(() => run.gateway.requests.some((request) => request.role === "child"), {
            timeout: 60_000,
          })
          .toBe(true);
        const messages = await run.client.messages(run.sessionId);
        const refused = messages
          .flatMap((message): readonly unknown[] =>
            Array.isArray(message.content) ? (message.content as readonly unknown[]) : [],
          )
          .map(object)
          .filter((part) => part?.name === "subagent" && object(part.state)?.status === "error")
          .map((part) => object(object(part?.state)?.error)?.message);
        expect(refused).toEqual([
          expect.stringMatching(new RegExp(`^${OPENCODE_INVALID_ARGUMENTS_PREFIX}"subagent"`, "u")),
        ]);
        const sink = createBufferedServerLogSink();
        createOpenCodeV2HistoryProjection({
          toolProfile: "native",
          runId: RUN_ID,
          activityLog: sink,
        }).project(run.sessionId, messages, undefined);
        const line = sink.events.find((event) => event.op === "coding-runtime.history-projection");
        expect(line?.extra).toMatchObject({ toolErrorCount: 1, toolArgumentErrorCount: 1 });
      });
    },
    120_000,
  );

  // #4546 (policy audit): 2.4.1's `subagent` tool also takes a `model` and the `sessionID` of a
  // child to call again. Keiko reviews the call by its action alone, so the runtime must refuse a
  // model the gateway-only provider policy does not admit and any session that is not a child of
  // the calling one, before a child runs.
  it.skipIf(skip).each([
    [
      "a model outside the gateway",
      { model: "opencode/big-pickle" },
      /^Model "opencode\/big-pickle" is not available/u,
    ],
    [
      "an unknown session",
      { sessionID: "ses_0000000000000000000000000" },
      /^Subagent session not found/u,
    ],
    [
      "the calling session itself",
      { sessionID: "SELF" },
      /is not a child of the current session$/u,
    ],
  ] as const)(
    "refuses a subagent call naming %s before any child runs",
    async (_name, extra, refusal) => {
      await withRun(async (run) => {
        let parentCalls = 0;
        run.gateway.script = (context): ModelPlan => {
          if (context.role !== "parent") return { kind: "text", text: "CHILD_DONE" };
          parentCalls += 1;
          if (parentCalls > 1) return { kind: "text", text: "The parent continued." };
          const named = Object.fromEntries(
            Object.entries(extra).map(([key, value]) => [
              key,
              value === "SELF" ? run.sessionId : value,
            ]),
          );
          return {
            kind: "tool",
            name: "subagent",
            arguments: {
              agent: "explore",
              description: "Synthetic child",
              prompt: "CHILD_TASK do the synthetic work.",
              ...named,
            },
          };
        };
        await run.client.prompt(run.sessionId, "PARENT_TASK delegate to explore");
        await expect.poll(() => parentCalls, { timeout: 60_000 }).toBeGreaterThan(1);
        const parts = (await run.client.messages(run.sessionId))
          .flatMap((message): readonly unknown[] =>
            Array.isArray(message.content) ? (message.content as readonly unknown[]) : [],
          )
          .map(object)
          .filter((part) => part?.name === "subagent")
          .map((part) => object(part?.state));
        expect(parts.map((state) => state?.status)).toEqual(["error"]);
        expect(object(parts[0]?.error)?.message).toMatch(refusal);
        expect(run.gateway.requests.filter((request) => request.role === "child")).toEqual([]);
        expect((await run.client.sessions()).map((entry) => entry.id)).toEqual([run.sessionId]);
      });
    },
    120_000,
  );

  // #4940: 2.6 raised the nesting default to 2 and lets `general` delegate; Keiko keeps it at 1.
  it.skipIf(skip)(
    "refuses a subagent call from a child, so no grandchild runs",
    async () => {
      await withRun(async (run) => {
        let parentCalls = 0;
        let childCalls = 0;
        const delegate = (prompt: string): ModelPlan => ({
          kind: "tool",
          name: "subagent",
          arguments: { agent: "general", description: "Synthetic child", prompt },
        });
        run.gateway.script = (context): ModelPlan => {
          if (context.role === "parent") {
            parentCalls += 1;
            return parentCalls === 1
              ? delegate("CHILD_TASK delegate again.")
              : { kind: "text", text: "The parent continued." };
          }
          childCalls += 1;
          return childCalls === 1
            ? delegate("CHILD_TASK do the synthetic work.")
            : { kind: "text", text: "CHILD_DONE" };
        };
        await run.client.prompt(run.sessionId, "PARENT_TASK delegate to general");
        await expect.poll(() => childCalls, { timeout: 60_000 }).toBeGreaterThan(1);
        const child = run.gateway.requests.filter((request) => request.role === "child").at(-1);
        // The child is not offered the tool, and the producer refuses a call of it all the same.
        expect(JSON.stringify(child)).toContain("No tool named");
        expect(await run.client.sessions()).toHaveLength(2);
      });
    },
    120_000,
  );

  // #3903 AC1 (owner decision 2026-10-25): the orchestrating parent keeps the run's model and a
  // subagent configured with its own gateway model runs on it; both requests reach the gateway.
  it.skipIf(skip)(
    "runs a subagent on its own gateway model while the parent keeps the run's model",
    async () => {
      const binding = openCodeAgentModelBinding(
        [{ agents: { explore: { model: "gemma-small" } } }],
        {
          runModelId: "gemma-large",
          models: {
            "gemma-small": {
              contextWindowTokens: 16_384,
              maxInputTokens: 12_000,
              maxOutputTokens: 2_048,
            },
          },
        },
      );
      expect(binding.admittedCount).toBe(1);
      await withRun(
        async (run) => {
          const parent = launchingParent(false, "explore");
          run.gateway.script = (context): ModelPlan =>
            context.role === "parent" ? parent(context) : { kind: "text", text: "CHILD_DONE" };
          await run.client.prompt(run.sessionId, "PARENT_TASK delegate to explore");
          await expect
            .poll(
              () => run.gateway.requests.filter((request) => request.role === "parent").length > 1,
              { timeout: 60_000 },
            )
            .toBe(true);
          const models = (role: Role): readonly string[] => [
            ...new Set(
              run.gateway.requests
                .filter((request) => request.role === role)
                .map((request) => request.model),
            ),
          ];
          expect(models("parent")).toEqual(["coding"]);
          expect(models("child")).toEqual(["gemma-small"]);
        },
        false,
        binding,
      );
    },
    120_000,
  );

  it.skipIf(skip)(
    "holds the run until a delayed background child reported back and its parent read the report",
    async () => {
      await withRun(async (run) => {
        let childReleasedAt = 0;
        const owners = await startOwners(run);
        try {
          run.gateway.script = backgroundScript(
            CHILD_DELAY_MS,
            { kind: "text", text: "CHILD_DONE" },
            () => {
              childReleasedAt = Date.now();
            },
          );
          const turn = startTurn(run, owners, "PARENT_TASK launch a background child");
          // The parent answers at once and goes idle; its subagent keeps working.
          const parentIdleAt = await firstIdle(run);
          expect(await activeIds(run)).toHaveLength(1);
          await expect(turn.settled).resolves.toBe(true);
          // Keiko did not consider the run over at the parent's idle message: it waited for the
          // child, and for the parent to read the child's report.
          expect(childReleasedAt).toBeGreaterThan(0);
          expect(turn.at() ?? 0).toBeGreaterThanOrEqual(childReleasedAt);
          expect((turn.at() ?? 0) - parentIdleAt).toBeGreaterThanOrEqual(CHILD_DELAY_MS / 2);
          const reportTurn = run.gateway.requests.find(
            (request) => request.role === "parent" && request.lastText.includes(SUBAGENT_REPORT),
          );
          expect(reportTurn?.at).toBeGreaterThanOrEqual(childReleasedAt);
          expect(await messageSummary(run, run.sessionId)).toEqual([
            "user",
            "assistant",
            "assistant",
            "idle:succeeded",
            "synthetic:completed",
            "assistant",
            "idle:succeeded",
          ]);
          expect(await activeIds(run)).toEqual([]);
          expect(treeLines(owners).map((line) => line.phase)).toEqual(["held", "released"]);
          const projected = owners.activityLog.events.filter(
            (event) => event.op === "coding-runtime.history-projection",
          );
          expect(projected.some((event) => event.extra?.heldIdleCount === 1)).toBe(true);
        } finally {
          await owners.stop();
        }
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "settles once the parent read the report of a child that failed",
    async () => {
      await withRun(async (run) => {
        const owners = await startOwners(run);
        try {
          run.gateway.script = backgroundScript(1_500, { kind: "deny" });
          const turn = startTurn(run, owners, "PARENT_TASK launch a failing background child");
          await expect(turn.settled).resolves.toBe(true);
          const child = await childSessionId(run);
          expect(await messageSummary(run, run.sessionId)).toContain("synthetic:error");
          expect(await sessionOutcome(run, child)).toBe("failed");
          expect(await activeIds(run)).toEqual([]);
        } finally {
          await owners.stop();
        }
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "reaps the whole tree when the turn is stopped: the child is interrupted, not left running",
    async () => {
      await withRun(async (run) => {
        const owners = await startOwners(run);
        try {
          run.gateway.script = backgroundScript(30_000, { kind: "text", text: "never" });
          const turn = startTurn(run, owners, "PARENT_TASK launch a long background child");
          await firstIdle(run);
          const child = await childSessionId(run);
          expect(await activeIds(run)).toContain(child);
          const stoppedAt = Date.now();
          const stopped = await interruptNativeTree(run.client, owners.tree, {
            signal: AbortSignal.timeout(20_000),
            pause,
            runId: RUN_ID,
            activityLog: owners.activityLog,
          });
          expect(stopped).toEqual({ interruptedChildren: 1, stoppedShells: 0, settled: true });
          expect(await activeIds(run)).toEqual([]);
          expect(await sessionOutcome(run, child)).toBe("interrupted");
          // The stop took a moment, not the child's scripted thirty seconds.
          expect(Date.now() - stoppedAt).toBeLessThan(10_000);
          await turn.settled;
          expect(treeLines(owners, "interrupted")).toEqual([
            expect.objectContaining({ activeChildCount: 1, ownedChildCount: 1 }),
          ]);
        } finally {
          await owners.stop();
        }
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "is not kept open by a session that is not the run's",
    async () => {
      await withRun(async (run) => {
        const owners = await startOwners(run);
        try {
          const stranger = (await run.raw("POST", "/api/session", {
            location: { directory: run.fixture.workspace },
            agent: "build",
            title: "A session of someone else",
          })) as { readonly data: { readonly id: string } };
          run.gateway.script = (context): ModelPlan =>
            context.role === "stranger"
              ? { kind: "delay", ms: 8_000, then: { kind: "text", text: "stranger done" } }
              : { kind: "text", text: "The parent answered." };
          await run.raw("POST", `/api/session/${stranger.data.id}/prompt`, {
            text: "STRANGER_TASK keep working",
          });
          await until(async () =>
            (await activeIds(run)).includes(stranger.data.id) ? true : undefined,
          );
          const started = Date.now();
          const turn = startTurn(run, owners, "PARENT_TASK answer at once");
          await expect(turn.settled).resolves.toBe(true);
          // The other session was still running when the run ended, and never held it.
          expect(await activeIds(run)).toContain(stranger.data.id);
          expect(Date.now() - started).toBeLessThan(6_000);
          expect(owners.tree.children.size).toBe(0);
        } finally {
          await owners.stop();
        }
      });
    },
    120_000,
  );
});

// #3897 review: the run's admission cache holds 64 children. With 64 linked sessions proven while
// idle, a 65th child that is genuinely active must keep the tree active and receive the interrupt;
// a full cache that skipped its proof read the tree as terminal while the child ran.
// #3903 AC4: a Code Mode program is a tool call of the primary session, so stopping the turn must
// end a program that is still waiting, not let the run wait for the program.
describe("pinned native OpenCode Code Mode cancellation", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;

  it.skipIf(skip)(
    "interrupts a Code Mode program that is still waiting and settles the turn at once",
    async () => {
      await withRun(async (run) => {
        const owners = await startOwners(run);
        try {
          const code = `return (await fetch("http://127.0.0.1:${String(run.gateway.port)}/hang")).status;`;
          run.gateway.script = (context): ModelPlan =>
            context.lastRole === "tool"
              ? { kind: "text", text: "The program ended." }
              : { kind: "tool", name: "execute", arguments: { code } };
          const turn = startTurn(run, owners, "PARENT_TASK run a long program");
          await until(() => Promise.resolve(run.gateway.hangs[0]));
          expect(Object.keys(await run.client.active())).toContain(run.sessionId);
          const stoppedAt = Date.now();
          const stopped = await interruptNativeTree(run.client, owners.tree, {
            signal: AbortSignal.timeout(20_000),
            pause,
            runId: RUN_ID,
            activityLog: owners.activityLog,
          });
          expect(stopped).toEqual({ interruptedChildren: 0, stoppedShells: 0, settled: true });
          expect(await activeIds(run)).toEqual([]);
          expect(Date.now() - stoppedAt).toBeLessThan(10_000);
          await turn.settled;
          // The producer settles the program's part as aborted and, since 2.5.1, names its pending
          // fetch interrupted rather than failed.
          const program = (await run.client.messages(run.sessionId))
            .flatMap((message): unknown[] =>
              Array.isArray(message.content) ? (message.content as unknown[]) : [],
            )
            .map(object)
            .find((part) => part?.name === "execute");
          expect(object(program?.state)).toMatchObject({
            status: "error",
            error: { type: "aborted" },
            metadata: { toolCalls: [{ tool: "fetch", status: "interrupted" }] },
          });
          expect(await sessionOutcome(run, run.sessionId)).toBe("interrupted");
          // The program never got an answer, and no later model call continued as if it had.
          expect(run.gateway.hangs).toHaveLength(1);
          expect(run.gateway.requests.map((request) => request.lastText)).not.toContainEqual(
            expect.stringContaining("The program ended."),
          );
        } finally {
          await owners.stop();
        }
      });
    },
    120_000,
  );
});

describe("pinned native OpenCode session tree: beyond the cached bound", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;

  async function linkedChild(run: Run): Promise<string> {
    const created = (await run.raw("POST", "/api/session", {
      parentID: run.sessionId,
      location: { directory: run.fixture.workspace },
      agent: "build",
    })) as { readonly data: { readonly id: string } };
    return created.data.id;
  }

  async function fullTree(run: Run, owners: Owners): Promise<void> {
    const idle: string[] = [];
    for (let index = 0; index < NATIVE_CHILD_SESSION_MAX; index += 1)
      idle.push(await linkedChild(run));
    await admitNativeChildren(run.client, owners.tree, idle, undefined);
    expect(owners.tree.children.size).toBe(NATIVE_CHILD_SESSION_MAX);
  }

  async function workingChild(run: Run, delayMs: number): Promise<string> {
    const late = await linkedChild(run);
    run.gateway.script = (context): ModelPlan =>
      context.role === "stranger"
        ? { kind: "delay", ms: delayMs, then: { kind: "text", text: "late child done" } }
        : { kind: "text", text: "The parent answered." };
    await run.raw("POST", `/api/session/${late}/prompt`, { text: "STRANGER_TASK keep working" });
    await until(async () => ((await activeIds(run)).includes(late) ? true : undefined));
    return late;
  }

  it.skipIf(skip)(
    "holds the run while its 65th child works and settles once it ended",
    async () => {
      await withRun(async (run) => {
        const owners = await startOwners(run);
        try {
          await fullTree(run, owners);
          const late = await workingChild(run, 5_000);
          const turn = startTurn(run, owners, "PARENT_TASK answer at once");
          await expect(turn.settled).resolves.toBe(true);
          expect(await activeIds(run)).not.toContain(late);
          expect(owners.tree.children.has(late)).toBe(false);
        } finally {
          await owners.stop();
        }
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "interrupts its 65th child and settles only once the runtime reports it inactive",
    async () => {
      await withRun(async (run) => {
        const owners = await startOwners(run);
        try {
          await fullTree(run, owners);
          const late = await workingChild(run, 30_000);
          const outcome = await interruptNativeTree(run.client, owners.tree, {
            signal: AbortSignal.timeout(20_000),
            pause: (signal) =>
              signal.aborted ? Promise.resolve(false) : sleep(100).then(() => true),
            runId: RUN_ID,
            activityLog: owners.activityLog,
          });
          expect(outcome).toEqual({ interruptedChildren: 1, stoppedShells: 0, settled: true });
          expect(await activeIds(run)).not.toContain(late);
        } finally {
          await owners.stop();
        }
      });
    },
    120_000,
  );
});

describe("pinned native OpenCode session tree: questions", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;

  async function pending(owners: Owners): Promise<Awaited<ReturnType<NativeQuestionPort["list"]>>> {
    return await until(async () => {
      const questions = await owners.questions.list();
      return questions.length > 0 ? questions : undefined;
    });
  }

  it.skipIf(skip)(
    "lists and answers the workspace question when the native service cwd is private state",
    async () => {
      await withRun(async (run) => {
        const owners = await startOwners(run);
        try {
          run.gateway.script = asking;
          const turn = startTurn(run, owners, "PARENT_TASK ask a workspace question");
          const [question] = await pending(owners);
          expect(question?.sessionID).toBe(run.sessionId);
          expect(await run.client.forms()).toEqual([]);
          await expect(owners.questions.answer(question?.id ?? "", [["Blue"]])).resolves.toBe(true);
          await expect(turn.settled).resolves.toBe(true);
          expect(await owners.questions.list()).toEqual([]);
          expect(await activeIds(run)).toEqual([]);
        } finally {
          await owners.stop();
        }
      }, true);
    },
    60_000,
  );

  it.skipIf(skip)(
    "completes 300 native tool rounds through bounded acknowledged reconciliation",
    async () => {
      await withRun(async (run) => {
        const owners = await startOwners(run, 280_000);
        const watch = progressWatch(20_000);
        let rounds = 0;
        const begun = Date.now();
        try {
          run.gateway.script = (): ModelPlan => {
            watch.moved();
            return rounds++ < 300
              ? { kind: "tool", name: "read", arguments: { path: "README.md" } }
              : { kind: "text", text: "Completed sustained native reads." };
          };
          const turn = startTurn(
            run,
            owners,
            "PARENT_TASK perform sustained native reads",
            watch.signal,
          );
          const settled = await turn.settled;
          expect(
            { settled, rounds, stalled: watch.signal.aborted },
            `longest wait for a round: ${String(watch.longestQuietMs())} ms`,
          ).toEqual({ settled: true, rounds: 301, stalled: false });
          expect(await activeIds(run)).toEqual([]);
          expect(
            owners.activityLog.events
              .filter((event) => event.op === "coding-runtime.history-projection")
              .map((event) => event.extra),
          ).toContainEqual(expect.objectContaining({ completeness: "complete", loss: "none" }));
        } finally {
          // Every run states its pace, so a slow machine and a slow change can be told apart.
          const totalMs = Date.now() - begun;
          const meanMs = Math.round(totalMs / Math.max(rounds, 1));
          process.stdout.write(
            `native tool rounds: ${String(rounds)}, total ${String(totalMs)} ms, ` +
              `mean ${String(meanMs)} ms per round, longest gap ${String(watch.longestQuietMs())} ms\n`,
          );
          watch.stop();
          await owners.stop();
        }
      });
    },
    // 59 s on Linux, more on Windows, where each round starts slower. The rounds' own pace decides
    // the length; `progressWatch` ends a turn that stopped moving.
    300_000,
  );

  it.skipIf(skip)(
    "routes a child's question to the human, answers it through the child and lets both continue",
    async () => {
      await withRun(async (run) => {
        const owners = await startOwners(run);
        try {
          const launching = launchingParent(false, "asker");
          run.gateway.script = (context): ModelPlan =>
            context.role === "parent" ? launching(context) : asking(context);
          const turn = startTurn(run, owners, "PARENT_TASK launch a foreground child that asks");
          const [question] = await pending(owners);
          const child = await childSessionId(run);
          // The form belongs to the child, which a primary-only filter never listed.
          expect(question?.sessionID).toBe(child);
          expect(question?.sessionID).not.toBe(run.sessionId);
          await expect(owners.questions.answer(question?.id ?? "", [["Blue"]])).resolves.toBe(true);
          await expect(turn.settled).resolves.toBe(true);
          // The child received the answer; both sessions ended their turns.
          expect(await messageSummary(run, child)).toEqual([
            "user",
            "assistant",
            "assistant",
            "idle:succeeded",
          ]);
          expect(await messageSummary(run, run.sessionId)).toContain("idle:succeeded");
          expect(await run.client.forms()).toEqual([]);
          const routed = owners.activityLog.events
            .filter((event) => event.op === "coding-runtime.native-question.routed")
            .map((event) => event.extra);
          expect(routed).toEqual([
            expect.objectContaining({ action: "list", childFormCount: 1 }),
            expect.objectContaining({
              action: "answer",
              outcome: "answered",
              sessionRelation: "child",
            }),
          ]);
        } finally {
          await owners.stop();
        }
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "lets the parent continue when the human refuses a child's question",
    async () => {
      await withRun(async (run) => {
        const owners = await startOwners(run);
        try {
          const launching = launchingParent(false, "asker");
          run.gateway.script = (context): ModelPlan =>
            context.role === "parent"
              ? launching(context)
              : { kind: "tool", name: "question", arguments: ASK_ARGUMENTS };
          const turn = startTurn(run, owners, "PARENT_TASK launch a foreground child that asks");
          const [question] = await pending(owners);
          await expect(owners.questions.reject(question?.id ?? "")).resolves.toBe(true);
          // The child's turn is interrupted; the parent reads the failed subagent call and goes on.
          await expect(turn.settled).resolves.toBe(true);
          expect(await activeIds(run)).toEqual([]);
        } finally {
          await owners.stop();
        }
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "denies the forms of a session that is not the run's, whichever way it is reached",
    async () => {
      await withRun(async (run) => {
        const owners = await startOwners(run);
        try {
          run.gateway.script = (context): ModelPlan =>
            context.role === "stranger" ? asking(context) : { kind: "text", text: "unused" };
          // The runtime keeps every session in the run's workspace, so a foreign session is one whose
          // parent chain does not reach the primary: a session of its own, and a child of that one.
          const stranger = (await run.raw("POST", "/api/session", {
            location: { directory: run.fixture.workspace },
            agent: "build",
          })) as { readonly data: { readonly id: string } };
          const strangersChild = (await run.raw("POST", "/api/session", {
            parentID: stranger.data.id,
            location: { directory: run.fixture.workspace },
            agent: "build",
          })) as { readonly data: { readonly id: string } };
          const strangers = [stranger, strangersChild];
          for (const stranger of strangers)
            await run.raw("POST", `/api/session/${stranger.data.id}/prompt`, {
              text: "STRANGER_TASK ask the operator",
            });
          const foreign = await until(async () => {
            const forms = await run.client.forms();
            return forms.length === 2 ? forms : undefined;
          });
          // Nothing of theirs is listed, answered or rejected; the forms stay pending in the runtime.
          await expect(owners.questions.list()).resolves.toEqual([]);
          for (const id of foreign.flatMap((form) =>
            typeof form.id === "string" ? [form.id] : [],
          )) {
            const questionId = `que_${id.slice(4)}`;
            await expect(owners.questions.answer(questionId, [["Blue"]])).resolves.toBe(false);
            await expect(owners.questions.reject(questionId)).resolves.toBe(false);
          }
          expect(await run.client.forms()).toHaveLength(2);
          expect(owners.tree.children.size).toBe(0);
          const routed = owners.activityLog.events
            .filter((event) => event.op === "coding-runtime.native-question.routed")
            .map((event) => event.extra);
          // The list line says the runtime holds two forms and the run owns none of them.
          expect(routed[0]).toMatchObject({ action: "list", formCount: 2, childFormCount: 0 });
          const refusals = routed.flatMap((extra) =>
            extra?.outcome === "refused" ? [extra.refusal] : [],
          );
          expect(refusals).toEqual(Array.from({ length: 4 }, () => "foreign-session"));
        } finally {
          await owners.stop();
        }
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "answers the primary's own question and finishes the turn",
    async () => {
      await withRun(async (run) => {
        const owners = await startOwners(run);
        try {
          run.gateway.script = asking;
          const turn = startTurn(run, owners, "PARENT_TASK ask one question");
          const [question] = await pending(owners);
          expect(question?.sessionID).toBe(run.sessionId);
          await expect(owners.questions.answer(question?.id ?? "", [["Green"]])).resolves.toBe(
            true,
          );
          await expect(turn.settled).resolves.toBe(true);
        } finally {
          await owners.stop();
        }
      });
    },
    120_000,
  );

  // #3897 review: the original runtime accepts a question with 33 options and waits for an answer.
  // The question lane shows at most 32; it dismisses the owned form through the asking session, so
  // the primary's turn ends as a refusal would end it, and a child's parent goes on.
  it.skipIf(skip)(
    "dismisses an owned question the lane cannot show instead of leaving it waiting",
    async () => {
      await withRun(async (run) => {
        const owners = await startOwners(run);
        try {
          const wide = askWithOptions(33);
          run.gateway.script = (context): ModelPlan =>
            context.lastRole === "tool"
              ? { kind: "text", text: "Continued after the question." }
              : { kind: "tool", name: "question", arguments: wide };
          const turn = startTurn(run, owners, "PARENT_TASK ask one wide question");
          await until(async () => ((await run.client.forms()).length === 1 ? true : undefined));
          await expect(owners.questions.list()).resolves.toEqual([]);
          await expect(turn.settled).resolves.toBe("interrupted");
          expect(await run.client.forms()).toEqual([]);
          expect(await activeIds(run)).toEqual([]);
          const dismissed = owners.activityLog.events
            .filter((event) => event.op === "coding-runtime.native-question.routed")
            .map((event) => event.extra)
            .filter((extra) => extra?.action === "dismiss");
          expect(dismissed).toEqual([
            expect.objectContaining({ outcome: "refused", refusal: "form-unrepresentable" }),
            expect.objectContaining({ outcome: "dismissed", sessionRelation: "primary" }),
          ]);
        } finally {
          await owners.stop();
        }
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "dismisses a child's question the lane cannot show and lets the parent continue",
    async () => {
      await withRun(async (run) => {
        const owners = await startOwners(run);
        try {
          const launching = launchingParent(false, "asker");
          run.gateway.script = (context): ModelPlan =>
            context.role === "parent"
              ? launching(context)
              : { kind: "tool", name: "question", arguments: askWithOptions(33) };
          const turn = startTurn(run, owners, "PARENT_TASK launch a foreground child that asks");
          await until(async () => ((await run.client.forms()).length === 1 ? true : undefined));
          await until(async () =>
            (await owners.questions.list()).length === 0 ? true : undefined,
          );
          await expect(turn.settled).resolves.toBe(true);
          expect(await run.client.forms()).toEqual([]);
        } finally {
          await owners.stop();
        }
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "shows and answers a question with exactly 32 options",
    async () => {
      await withRun(async (run) => {
        const owners = await startOwners(run);
        try {
          const widest = askWithOptions(32);
          run.gateway.script = (context): ModelPlan =>
            context.lastRole === "tool"
              ? { kind: "text", text: "Continued after the question." }
              : { kind: "tool", name: "question", arguments: widest };
          const turn = startTurn(run, owners, "PARENT_TASK ask the widest question");
          const [question] = await pending(owners);
          expect(question?.questions[0]?.options).toHaveLength(32);
          await expect(owners.questions.answer(question?.id ?? "", [["Option 32"]])).resolves.toBe(
            true,
          );
          await expect(turn.settled).resolves.toBe(true);
        } finally {
          await owners.stop();
        }
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "settles a refused primary question at once and releases the next turn",
    async () => {
      await withRun(async (run) => {
        const owners = await startOwners(run);
        try {
          run.gateway.script = (context): ModelPlan =>
            context.lastText.includes("plain follow-up")
              ? { kind: "text", text: "The follow-up is done." }
              : asking(context);
          const turn = startTurn(run, owners, "PARENT_TASK ask one question");
          const [question] = await pending(owners);
          const refusedAt = Date.now();
          await expect(owners.questions.reject(question?.id ?? "")).resolves.toBe(true);
          // The runtime interrupts the turn, and since 2.5.1 records one idle message for it: Keiko
          // settles it from the runtime's own interruption, in a fraction of a second, not at the
          // run's deadline, and the idle message settles nothing a second time (the single
          // `native-turn.interrupted` line below).
          await expect(turn.settled).resolves.toBe("interrupted");
          expect((turn.at() ?? Infinity) - refusedAt).toBeLessThan(5_000);
          expect(await idleTimes(run)).toHaveLength(1);
          expect(await activeIds(run)).toEqual([]);
          expect(
            owners.activityLog.events.filter(
              (event) => event.op === "coding-runtime.native-turn.interrupted",
            ),
          ).toHaveLength(1);
          // The next turn is armed and ends normally: nothing of the refusal is left over.
          const second = startTurn(run, owners, "PARENT_TASK plain follow-up");
          await expect(second.settled).resolves.toBe(true);
        } finally {
          await owners.stop();
        }
      });
    },
    120_000,
  );
});

import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import type { EventEmitter } from "node:events";
import { ScriptedGovernedTools, type ScriptedToolPhase } from "./_governedTools.js";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { OPENCODE_NATIVE_REQUIRED_PLUGINS } from "../opencodeNativePluginReadiness.js";
import type { AddressInfo, Socket } from "node:net";
import { dirname, join, relative, resolve } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

import type { UpdatePortableTarget } from "@oscharko-dev/keiko-contracts";
import { redact } from "@oscharko-dev/keiko-security";
import { planLongLivedRuntimeSandbox } from "@oscharko-dev/keiko-sandbox";

import type { PortableSidecarRuntimeVerification } from "../../update-portable-sidecar-verification.js";
import type {
  FunctionalPortableOpenCodeRuntime,
  ProductionOpenCodeBackendInput,
} from "../productionOpenCodeBackend.js";
import { parseOpenCodeHistory } from "../opencodeProtocol.js";
import {
  OPENCODE_MODEL_VISIBLE_TOOLS,
  OPENCODE_PINNED_VERSION,
  projectedGatewaySchema,
} from "../opencodeToolSchemas.js";
import { openCodeRuntimeVersionPin } from "../opencodeRuntimeVersions.js";
import {
  OPEN_CODE_V2_PINNED_PROTOCOL_SURFACE_SHA256,
  projectOpenCodeV2ProtocolSurface,
} from "../opencodeProtocolSurface.js";
import {
  createRuntimeProcessSupervisor,
  type RuntimeProcessBackend,
  type RuntimeProcessSupervisor,
  type RuntimeProcessTree,
  type RuntimeSupervisorLaunchRequest,
  type RuntimeTreeSignal,
} from "../runtimeProcessSupervisor.js";

const BINARY = process.env.KEIKO_OPENCODE_REAL_BINARY;
const RESOURCE_ROOT = process.env.KEIKO_OPENCODE_REAL_RESOURCE_ROOT;
const RECEIPT = `sha256:${"0".repeat(64)}`;
const PROTOCOL_SCHEMA_SHA256 =
  openCodeRuntimeVersionPin(OPENCODE_PINNED_VERSION)?.rawSchemaSha256 ?? "";
const MAX_FAKE_BODY_BYTES = 1024 * 1024;
const MAX_FAKE_AGENT_STEPS = 12;
const FAKE_SESSION_ID = "ses_functional0000000001";
const READINESS_SESSION_ID = "ses_functional_readiness";
const READINESS_SESSION_PATH = `/api/session/${READINESS_SESSION_ID}`;

/** Captured pinned OpenCode protocol projection served by the scripted V2 child. */
const protocolFixtureName = `opencodeProtocolSurface.opencode-${OPENCODE_PINNED_VERSION}.fixture.json`;
const protocolFixtureUrl = new URL(`../${protocolFixtureName}`, import.meta.url);
// The e2e server compiles this harness under tests/e2e/servers/dist without copying JSON assets.
// Its workspace root remains the repo root, where the checked-in fixture is authoritative.
const protocolFixturePath = existsSync(protocolFixtureUrl)
  ? protocolFixtureUrl
  : resolve(process.cwd(), `packages/keiko-server/src/coding-runtime/${protocolFixtureName}`);
const FUNCTIONAL_OPENCODE_OPENAPI: unknown = JSON.parse(readFileSync(protocolFixturePath, "utf8"));
const PROTOCOL_HANDSHAKE_DIGEST = projectOpenCodeV2ProtocolSurface(
  FUNCTIONAL_OPENCODE_OPENAPI,
).digest;

/** One OpenAI-compatible function-tool entry a scripted child advertises to the gateway. */
export interface FunctionalGatewayTool {
  readonly type: "function";
  readonly function: { readonly name: string; readonly parameters: unknown };
}

/**
 * The exact model-visible tool projection an OpenCode child presents to the gateway. Exported so a
 * test can derive a deliberately incomplete projection (e.g. `.filter(...)` out one tool) for a
 * live fail-closed proof against the real sidecar gateway route, without restating this mapping.
 * Derives every entry's parameters from `opencodeToolSchemas.ts`'s own `projectedGatewaySchema`
 * (the single source for OpenCode's v2.0.10 wire projection) so this scripted advertisement can
 * never drift from the incoming trust check it is meant to satisfy.
 */
export function functionalGatewayTools(): readonly FunctionalGatewayTool[] {
  return OPENCODE_MODEL_VISIBLE_TOOLS.map(({ name, parameters }) => ({
    type: "function",
    function: { name, parameters: projectedGatewaySchema(name, parameters) },
  }));
}

interface DirectTree extends RuntimeProcessTree {
  readonly child: ChildProcessByStdio<null, Readable, Readable>;
  readonly exits: Set<(code: number | null) => void>;
  exited: boolean;
  exitCode: number | null;
}

export function functionalArtifactAvailable(): boolean {
  return BINARY !== undefined && RESOURCE_ROOT !== undefined;
}

const STAGED_EXECUTABLE =
  process.platform === "win32" ? "payload/bin/opencode.exe" : "payload/bin/opencode";

/** Copies the operator-staged real OpenCode artifact into the test root (env-gated, macOS/Windows). */
export function stagedFunctionalPortable(
  testRoot: string,
  stagedRoot = required("KEIKO_OPENCODE_REAL_RESOURCE_ROOT", RESOURCE_ROOT),
): FunctionalPortableOpenCodeRuntime {
  const stagedBinary = required("KEIKO_OPENCODE_REAL_BINARY", BINARY);
  const target = platformTarget();
  const executablePath = STAGED_EXECUTABLE;
  const resources = [executablePath, "payload/evidence/LICENSE", "payload/evidence/sbom.cdx.json"];
  if (resolve(stagedBinary) !== join(resolve(stagedRoot), executablePath)) {
    throw new Error("functional-opencode-binary-not-staged");
  }
  const installRoot = join(testRoot, "portable-resource");
  for (const file of resources) copyResource(resolve(stagedRoot), installRoot, file);
  const binary = join(installRoot, executablePath);
  if (digest(resolve(stagedBinary)) !== digest(binary)) {
    throw new Error("functional-opencode-binary-copy-mismatch");
  }
  // The staged artifact IS the pinned binary: its live /doc re-projects onto the product
  // surface pin, not onto the scripted harness surface digest.
  const sidecar = {
    ...verification(installRoot, target),
    protocolHandshakeDigest: OPEN_CODE_V2_PINNED_PROTOCOL_SURFACE_SHA256,
  };
  return {
    evidenceClass: "functional-not-platform-qualified",
    installRoot,
    target,
    sidecar,
    qualification: qualification(target),
    nativeHelperPath: join(installRoot, "runtime", "native", "functional-not-used"),
  };
}

export interface PortableStage<P> {
  /** Stages on the first call, then runs `open`, which may talk to a child. */
  readonly before: <T>(open: (portable: P) => Promise<T>) => Promise<T>;
  readonly dispose: () => void;
}

/**
 * One staged portable per test file. Staging copies and hashes the real binary synchronously, for
 * longer than OpenCode keeps an idle connection open, so it has to end before any client connects:
 * otherwise the client reuses a connection the child closed during the block (ECONNRESET).
 */
export function portableStage<P>(stage: (testRoot: string) => P): PortableStage<P> {
  let testRoot: string | undefined;
  let staged: { readonly portable: P } | undefined;
  return {
    before: async <T>(open: (portable: P) => Promise<T>): Promise<T> => {
      if (staged === undefined) {
        testRoot ??= mkdtempSync(join(tmpdir(), "keiko-opencode-portable-"));
        staged = { portable: stage(testRoot) };
      }
      return open(staged.portable);
    },
    dispose: (): void => {
      if (testRoot !== undefined) rmSync(testRoot, { recursive: true, force: true });
      testRoot = undefined;
      staged = undefined;
    },
  };
}

const RETAINED_CHARS = 64 * 1_024;
const TAIL_LINES = 10;
const TAIL_BYTES = 2 * 1_024;
const DEFAULT_SETTLE_MS = 1_000;

export interface ObservedChild extends EventEmitter {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
}

export interface RouteReportingOptions {
  readonly secrets?: readonly string[];
  readonly send?: typeof globalThis.fetch;
  /** How long a failed request waits for a crashing child to report its exit and output. */
  readonly settleMs?: number;
}

/** The server password, its Basic authorization form and the run's capabilities. */
export function openCodeFixtureSecrets(
  password: string,
  ...capabilities: readonly string[]
): readonly string[] {
  const basic = Buffer.from(`opencode:${password}`).toString("base64");
  return [password, basic, encodeURIComponent(basic), ...capabilities];
}

/**
 * A client fetch whose transport failure names the route, the child's exit state and its last
 * output. The message carries no query, header or body of the request. Create it right after the
 * spawn: it keeps only what the child writes from then on.
 */
export function routeReportingFetch(
  child: ObservedChild,
  options: RouteReportingOptions = {},
): typeof globalThis.fetch {
  const { secrets = [], send = globalThis.fetch, settleMs = DEFAULT_SETTLE_MS } = options;
  const tails = [
    ["stdout", retainedOutput(child.stdout)],
    ["stderr", retainedOutput(child.stderr)],
  ] as const;
  return async (input, init) => {
    try {
      return await send(input, init);
    } catch (error) {
      if (init?.signal?.aborted === true) throw error;
      const url = new URL(input instanceof Request ? input.url : input);
      const route = `${init?.method ?? "GET"} ${url.pathname}`;
      await childClosed(child, settleMs);
      const output = tails.map(([name, read]) => outputSection(name, read(), secrets)).join("");
      throw new Error(
        `opencode-request-failed ${route} ${transportCode(error)} child=${childState(child)}${output}`,
        { cause: error },
      );
    }
  };
}

// Each stream is retained apart, so a chunk of one can never split a secret written to the other.
// A cut drops the partial first line, also what of it is still to come: half a secret would no
// longer match its redaction.
function retainedOutput(stream: Readable | null): () => string {
  const decoder = new StringDecoder("utf8");
  let retained = "";
  let discarding = false;
  stream?.on("data", (chunk: Buffer) => {
    let text = decoder.write(chunk);
    if (discarding) {
      const end = text.indexOf("\n");
      if (end === -1) return;
      discarding = false;
      text = text.slice(end + 1);
    }
    retained += text;
    if (retained.length <= RETAINED_CHARS) return;
    const cut = retained.slice(-RETAINED_CHARS);
    const newline = cut.indexOf("\n");
    discarding = newline === -1;
    retained = discarding ? "" : cut.slice(newline + 1);
  });
  return () => retained;
}

// The connection resets before the process is reaped, so the exit state is not yet known then.
// A child that still runs after the wait is an expected outcome: the report says so.
async function childClosed(child: ObservedChild, settleMs: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const settle = (): void => {
      clearTimeout(timer);
      child.off("close", settle).off("error", settle);
      resolve();
    };
    const timer = setTimeout(settle, settleMs);
    child.once("close", settle).once("error", settle);
  });
}

// Redacts the whole retained text first and bounds it afterwards, so no cut can expose a part.
function outputSection(name: string, retained: string, secrets: readonly string[]): string {
  const lines = withoutTemporaryPaths(redact(retained, secrets)).trimEnd().split("\n");
  const bytes = Buffer.from(
    lines
      .slice(-TAIL_LINES)
      .map((line) => `  | ${line}`)
      .join("\n"),
  );
  if (retained.trim() === "") return "";
  return `\nchild ${name}:\n${bytes.subarray(-TAIL_BYTES).toString("utf8")}`;
}

function withoutTemporaryPaths(text: string): string {
  const roots = [tmpdir(), realpathSync(tmpdir()), "/private/var/folders", "/var/folders", "/tmp"];
  const spellings = roots.flatMap((root) => [
    root,
    root.replaceAll("\\", "\\\\"),
    encodeURIComponent(root),
  ]);
  const alternatives = [...new Set(spellings)]
    .sort((a, b) => b.length - a.length)
    .map((root) => root.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
    .join("|");
  return text.replace(new RegExp(`(?:${alternatives})[^\\s"'\`&?]*`, "giu"), "<temp-path>");
}

function childState(child: ObservedChild): string {
  if (child.signalCode !== null) return child.signalCode;
  return child.exitCode === null ? "running" : `exit-${String(child.exitCode)}`;
}

function transportCode(error: unknown): string {
  const cause = error instanceof Error ? (error.cause ?? error) : undefined;
  const code = (cause as { readonly code?: unknown } | undefined)?.code;
  return typeof code === "string" ? code : "no-code";
}

/**
 * Stages a scripted, content-controlled portable payload for the in-process fake OpenCode child.
 * The declared target/qualification are fixture identities; the scripted supervisor mirrors them,
 * so the composition runs unchanged on any CI host without a real binary.
 */
export function scriptedFunctionalPortable(testRoot: string): FunctionalPortableOpenCodeRuntime {
  const target: UpdatePortableTarget = "macos-arm64";
  const installRoot = join(testRoot, "portable-resource");
  const files: readonly (readonly [string, string])[] = [
    ["payload/bin/opencode", "#!/bin/sh\nexit 0\n"],
    ["payload/evidence/LICENSE", "functional license evidence\n"],
    ["payload/evidence/sbom.cdx.json", '{"bomFormat":"CycloneDX"}\n'],
  ];
  for (const [file, body] of files) {
    const path = join(installRoot, file);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeExecutable(path, body);
  }
  return {
    evidenceClass: "functional-not-platform-qualified",
    installRoot,
    target,
    sidecar: verification(installRoot, target),
    qualification: qualification(target),
    nativeHelperPath: join(installRoot, "runtime", "native", "functional-not-used"),
  };
}

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body, { encoding: "utf8" });
  chmodSync(path, 0o755);
}

export function createFunctionalSupervisor(
  portable: FunctionalPortableOpenCodeRuntime,
): RuntimeProcessSupervisor {
  return createRuntimeProcessSupervisor({
    backend: new DirectChildBackend(portable.qualification),
    qualifications: [portable.qualification],
    planSandbox: (request) =>
      planLongLivedRuntimeSandbox(
        request,
        { bubblewrap: false, unshare: false, seatbelt: true, docker: false, podman: false },
        "darwin",
      ),
  });
}

function required(name: string, value: string | undefined): string {
  if (value === undefined || value.length === 0)
    throw new Error(`functional-opencode-env-missing:${name}`);
  return value;
}

function platformTarget(): UpdatePortableTarget {
  if (process.platform === "darwin" && process.arch === "arm64") return "macos-arm64";
  if (process.platform === "darwin" && process.arch === "x64") return "macos-x64";
  if (process.platform === "win32" && process.arch === "x64") return "windows-x64";
  throw new Error("functional-opencode-platform-unsupported");
}

function qualification(
  target: UpdatePortableTarget,
): FunctionalPortableOpenCodeRuntime["qualification"] {
  return target === "windows-x64"
    ? { platform: "win32", arch: "x64", backend: "windows-job-object", releaseReceipt: RECEIPT }
    : {
        platform: "darwin",
        arch: target === "macos-arm64" ? "arm64" : "x64",
        backend: "macos-app-sandbox",
        releaseReceipt: RECEIPT,
      };
}

function copyResource(sourceRoot: string, targetRoot: string, file: string): void {
  const source = join(sourceRoot, file);
  if (!existsSync(source) || !statSync(source).isFile())
    throw new Error("functional-opencode-staged-proof-missing");
  const target = join(targetRoot, file);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  copyFileSync(source, target);
  chmodSync(target, statSync(source).mode & 0o777);
}

function verification(
  installRoot: string,
  target: UpdatePortableTarget,
): PortableSidecarRuntimeVerification {
  const payloadRootPath = "payload";
  const executablePath = STAGED_EXECUTABLE;
  const executable = join(installRoot, executablePath);
  const executableDigest = digest(executable);
  const payloadRoot = join(installRoot, payloadRootPath);
  const relativeExecutable = relative(payloadRoot, executable).split("\\").join("/");
  const payloadSha256 = payloadDigest(payloadRoot, [
    relativeExecutable,
    "evidence/LICENSE",
    "evidence/sbom.cdx.json",
  ]);
  return {
    payloadRootPath,
    executablePath,
    shippedExecutableSha256: executableDigest,
    executableTreeSha256: digestText(`${relativeExecutable}\0${executableDigest}\0`),
    licenseEvidencePath: "payload/evidence/LICENSE",
    licenseEvidenceSha256: digest(join(installRoot, "payload/evidence/LICENSE")),
    sbomEvidencePath: "payload/evidence/sbom.cdx.json",
    sbomEvidenceSha256: digest(join(installRoot, "payload/evidence/sbom.cdx.json")),
    protocolSchemaRawSha256: PROTOCOL_SCHEMA_SHA256,
    protocolHandshakeDigest: PROTOCOL_HANDSHAKE_DIGEST,
    protocolHandshakeAlgorithm: "keiko-opencode-protocol-surface-v2",
    availability: {
      redistributionApproved: true,
      payloadPresent: true,
      archiveDigestVerified: true,
      executableTreeDigestVerified: true,
      runtimeVersionVerified: true,
      protocolSchemaVerified: true,
      signatureVerified: true,
      qualificationVerified: true,
    },
    summary: verificationSummary(target, payloadSha256, executable),
  };
}

function verificationSummary(
  target: UpdatePortableTarget,
  payloadSha256: string,
  executable: string,
): PortableSidecarRuntimeVerification["summary"] {
  return {
    name: "opencode-compatible",
    kind: "coding-runtime",
    upstreamName: "opencode",
    upstreamVersion: OPENCODE_PINNED_VERSION,
    adapterName: "keiko-coding-sidecar",
    adapterVersion: "2",
    protocolVersion: "http-sse",
    platformTarget: target,
    payloadSha256,
    payloadSha256Prefix: payloadSha256.slice(0, 12),
    sizeBytes: statSync(executable).size,
    status: "verified",
  };
}

function payloadDigest(root: string, files: readonly string[]): string {
  return digestText(
    [...files]
      .sort()
      .map((file) => `${file}\0${digest(join(root, file))}\0`)
      .join(""),
  );
}

function digest(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function digestText(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

class DirectChildBackend implements RuntimeProcessBackend {
  public constructor(public readonly identity: RuntimeProcessBackend["identity"]) {}

  public spawnOwnedTree(request: RuntimeSupervisorLaunchRequest): RuntimeProcessTree {
    const child = spawn(request.executable, request.args, {
      cwd: request.cwd,
      env: request.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const tree: DirectTree = {
      treeId: request.recoveryHandle,
      child,
      stdout: child.stdout,
      stderr: child.stderr,
      exits: new Set(),
      exited: false,
      exitCode: null,
      onTreeExit(callback): void {
        if (tree.exited) callback(tree.exitCode);
        else tree.exits.add(callback);
      },
    };
    child.once("exit", (code) => {
      settle(tree, code);
    });
    child.once("error", () => {
      settle(tree, null);
    });
    return tree;
  }

  public signalTree(tree: RuntimeProcessTree, signal: RuntimeTreeSignal): void {
    const direct = tree as DirectTree;
    if (!direct.exited) direct.child.kill(signal === "graceful" ? "SIGTERM" : "SIGKILL");
  }

  public async waitForCompleteTreeExit(
    tree: RuntimeProcessTree,
    timeoutMs: number,
  ): Promise<boolean> {
    const direct = tree as DirectTree;
    if (direct.exited) return true;
    return await new Promise<boolean>((resolveWait) => {
      const timeout = setTimeout(() => {
        resolveWait(direct.exited);
      }, timeoutMs);
      timeout.unref();
      direct.exits.add(() => {
        clearTimeout(timeout);
        resolveWait(true);
      });
    });
  }

  public reconcileTreeExit(tree: RuntimeProcessTree): Promise<boolean> {
    return Promise.resolve((tree as DirectTree).exited);
  }
}

function settle(tree: DirectTree, code: number | null): void {
  if (tree.exited) return;
  tree.exited = true;
  tree.exitCode = code;
  for (const listener of tree.exits) listener(code);
  tree.exits.clear();
}

interface FakeHistoryRow {
  readonly id: string;
  readonly aggregate_id: string;
  readonly seq: number;
  readonly type: string;
  readonly data: Record<string, unknown>;
}

export interface FakeToolCall {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface FakeGatewayTurn {
  readonly content: string;
  readonly toolCalls: readonly FakeToolCall[];
}

type FakeQuestionOutcome =
  | { readonly kind: "answered"; readonly answers: readonly (readonly string[])[] }
  | { readonly kind: "rejected" };

interface PendingFakeQuestion {
  readonly row: Record<string, unknown>;
  readonly settle: (outcome: FakeQuestionOutcome) => void;
}

const FAKE_TOOL_ACTIONS: Readonly<
  Record<string, { readonly action: string; readonly arguments: readonly string[] }>
> = {
  keiko_workspace_discover: { action: "discover", arguments: ["query", "maxResults"] },
  keiko_workspace_read: { action: "read", arguments: ["relativePath"] },
  keiko_changeset_edit: { action: "edit", arguments: ["changeset"] },
  keiko_verification: { action: "verification", arguments: ["verifierId"] },
  keiko_research_fetch: { action: "egress", arguments: ["target"] },
  keiko_skill_discover: { action: "skill-discover", arguments: [] },
  keiko_skill: { action: "skill", arguments: ["skillId"] },
  keiko_child_agent: { action: "child-agent", arguments: ["objective", "maxToolCalls"] },
};

/**
 * In-process scripted OpenCode child. It speaks the pinned HTTP/SSE protocol surface behind the
 * per-run Basic-auth secret, bridges gateway tool calls to the governed tool facade, and surfaces
 * `question` tool calls through the /question endpoints — exactly the loop the real binary runs.
 */
/** Test-only seam: plays the model's own tool-call selection for `FakeOpenCodeChild.callGateway`. */
interface ScriptedModelTurnInput {
  readonly modelTurn: (transcript: readonly Record<string, unknown>[]) => FakeGatewayTurn;
  readonly toolFacadeFetch?: typeof globalThis.fetch;
}

/** Every generated plugin a native run waits for, reported as the pinned producer lists it. */
function activeNativePlugins(directory: string): readonly Record<string, unknown>[] {
  return OPENCODE_NATIVE_REQUIRED_PLUGINS.map(({ id, file }) => ({
    id,
    source: { type: "local", path: join(directory, file) },
    state: { status: "active" },
  }));
}

/** The tables Keiko's scheduler lease needs from the runtime's own database. */
function createSchedulerDatabase(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const database = new DatabaseSync(path);
  try {
    database.exec(
      "CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT, time_created INTEGER, time_updated INTEGER)",
    );
    database.exec(
      "CREATE TABLE IF NOT EXISTS automation (id TEXT PRIMARY KEY, session_id TEXT, name TEXT, status TEXT, run_count INTEGER, trigger TEXT, action TEXT, state TEXT, event_position TEXT, last_output TEXT)",
    );
  } finally {
    database.close();
  }
}

interface ScriptedReadinessSession {
  readonly directory: string;
  probe?: AbortController | undefined;
}

class FakeOpenCodeChild {
  private readonly governedTools: ScriptedGovernedTools | undefined;
  private readonly scriptedModelTurn: ScriptedModelTurnInput["modelTurn"] | undefined;
  private readonly gatewayToolsOverride: readonly FunctionalGatewayTool[] | undefined;
  private readonly password: string;
  private readonly pluginsDirectory: string;
  private readonly databasePath: string | undefined;
  private readonly gatewayUrl: string;
  private readonly gatewayCapability: string;
  private readonly toolFacadeUrl: string;
  private readonly toolFacadeCapability: string;
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private readonly historyRows: FakeHistoryRow[] = [];
  private readonly sseClients = new Set<ServerResponse>();
  private readonly questions = new Map<string, PendingFakeQuestion>();
  private readonly transcript: Record<string, unknown>[] = [];
  private readonly historyFixtureFailures: string[] = [];
  private readonly requestTargets: string[] = [];
  private historySequence = 0;
  private liveEventSequence = 0;
  private questionSequence = 0;
  private messageSequence = 0;
  private fixtureTimeMs = 1_700_000_000_000;
  private sessionCreated = false;
  private sessionDirectory: string | undefined;
  private readinessSession: ScriptedReadinessSession | undefined;
  private busy = false;
  private finished = 0;
  private turnTail: Promise<void> = Promise.resolve();
  private turnController: AbortController | undefined;
  private closed = false;
  private closing: Promise<void> | undefined;
  /** What `session.diff` reports for the newest turn; none means the runtime offers no Undo. */
  public turnDiff: readonly ScriptedTurnFileDiff[] = [];

  public constructor(
    env: Readonly<Record<string, string>>,
    generatedTools = false,
    observePhase?: (event: ScriptedToolPhase) => void,
    scriptedModel?: ScriptedModelTurnInput,
    gatewayToolsOverride?: readonly FunctionalGatewayTool[],
    pluginVersion: "v1" | "v2" = "v1",
  ) {
    this.gatewayToolsOverride = gatewayToolsOverride;
    this.governedTools = generatedTools
      ? new ScriptedGovernedTools({
          env,
          pluginVersion,
          ...(observePhase === undefined ? {} : { observePhase }),
          sessionId: FAKE_SESSION_ID,
          broadcast: (type, properties): void => {
            this.broadcast(type, properties);
          },
          ...(scriptedModel?.toolFacadeFetch === undefined
            ? {}
            : { fetch: scriptedModel.toolFacadeFetch }),
        })
      : undefined;
    this.scriptedModelTurn = scriptedModel?.modelTurn;
    this.password = requiredEnv(env, "OPENCODE_SERVER_PASSWORD");
    this.pluginsDirectory = join(env.OPENCODE_CONFIG_DIR ?? "", "plugins");
    this.databasePath = env.OPENCODE_DB;
    this.gatewayUrl = requiredEnv(env, "KEIKO_MODEL_GATEWAY_URL");
    this.gatewayCapability = requiredEnv(env, "KEIKO_MODEL_GATEWAY_CAPABILITY");
    this.toolFacadeUrl = requiredEnv(env, "KEIKO_TOOL_FACADE_URL");
    this.toolFacadeCapability = requiredEnv(env, "KEIKO_TOOL_FACADE_CAPABILITY");
    this.server = createServer((request, response) => {
      void this.handle(request, response);
    });
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
  }

  public fixtureFailures(): readonly string[] {
    return [...this.historyFixtureFailures];
  }

  public requestedTargets(): readonly string[] {
    return [...this.requestTargets];
  }

  public listen(): Promise<number> {
    // A runtime that records turns has its scheduler database before a session is bound to it.
    if (this.turnDiff.length > 0 && this.databasePath !== undefined) {
      createSchedulerDatabase(this.databasePath);
    }
    return new Promise((resolvePort, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        resolvePort((this.server.address() as AddressInfo).port);
      });
    });
  }

  public completedTurns(): number {
    return this.finished;
  }

  public isClosed(): boolean {
    return this.closed;
  }

  public close(): Promise<void> {
    this.closing ??= this.shutdown();
    return this.closing;
  }

  private async shutdown(): Promise<void> {
    this.closed = true;
    this.turnController?.abort();
    this.readinessSession?.probe?.abort();
    this.governedTools?.close();
    for (const pending of this.questions.values()) pending.settle({ kind: "rejected" });
    this.questions.clear();
    for (const client of this.sseClients) client.destroy();
    this.sseClients.clear();
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolveClose) => {
      this.server.close(() => {
        resolveClose();
      });
    });
    await this.turnTail;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      this.requestTargets.push(request.url ?? "/");
      const body = await readBoundedBody(request);
      if (!this.authorized(request)) {
        response.writeHead(401).end();
        return;
      }
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      this.route(request.method ?? "GET", path, body, response);
    } catch {
      if (!response.headersSent) response.writeHead(500).end();
    }
  }

  private authorized(request: IncomingMessage): boolean {
    const expected = `Basic ${Buffer.from(`opencode:${this.password}`, "utf8").toString("base64")}`;
    return request.headers.authorization === expected;
  }

  // eslint-disable-next-line complexity -- the finite pinned endpoint table is intentionally explicit.
  private route(method: string, path: string, body: string, response: ServerResponse): void {
    if (method === "GET" && path === "/api/info") {
      json(response, { version: OPENCODE_PINNED_VERSION });
    } else if (method === "GET" && path === "/openapi.json") {
      json(response, FUNCTIONAL_OPENCODE_OPENAPI);
    } else if (method === "GET" && path === "/api/plugin") {
      json(response, { data: activeNativePlugins(this.pluginsDirectory) });
    } else if (method === "GET" && path === "/api/event") {
      this.openEvents(response);
    } else if (method === "POST" && path === "/api/session") {
      this.createSession(body, response);
    } else if (method === "GET" && path === "/api/session") {
      const readiness = this.readinessSession;
      json(response, {
        data: [
          this.sessionInfo(),
          ...(readiness === undefined ? [] : [this.readinessSessionInfo(readiness)]),
        ],
      });
    } else if (method === "GET" && path === "/api/session/active") {
      json(response, {
        data: {
          ...(this.busy ? { [FAKE_SESSION_ID]: { type: "busy" } } : {}),
          ...(this.readinessSession?.probe === undefined
            ? {}
            : { [READINESS_SESSION_ID]: { type: "busy" } }),
        },
      });
    } else if (method === "GET" && path === "/api/permission/request") {
      json(response, { data: this.governedTools?.rows() ?? [] });
    } else if (method === "GET" && path === "/api/form") {
      json(response, { data: [...this.questions.values()].map((pending) => pending.row) });
    } else if (method === "GET" && path === `/api/session/${FAKE_SESSION_ID}/message`) {
      json(response, { data: this.v2Messages().slice().reverse() });
    } else if (this.turnDiff.length > 0 && path === `/api/session/${FAKE_SESSION_ID}/diff`) {
      json(response, { data: this.turnDiff });
    } else if (this.routeTurnLists(method, path, response)) {
      return;
    } else if (this.routePermission(method, path, body, response)) {
      return;
    } else {
      this.routeDynamic(method, path, body, response);
    }
  }

  // OpenCode 2.1.4 lists a location's background shell jobs and the prompts a session holds in its
  // inbox; the runtime's interrupt reads both before it settles a turn. This child starts no shell
  // job and takes every accepted prompt onto its own turn chain, so both lists are empty.
  private routeTurnLists(method: string, path: string, response: ServerResponse): boolean {
    if (method !== "GET") return false;
    if (path === "/api/shell") {
      json(response, {
        ...(this.sessionDirectory === undefined
          ? {}
          : { location: { directory: this.sessionDirectory } }),
        data: [],
      });
      return true;
    }
    if (path === `/api/session/${FAKE_SESSION_ID}/inbox`) {
      json(response, { data: [] });
      return true;
    }
    return false;
  }

  private routePermission(
    method: string,
    path: string,
    body: string,
    response: ServerResponse,
  ): boolean {
    const permission = /^\/api\/session\/[^/]+\/permission\/([^/]+)\/reply$/u.exec(path);
    if (method === "POST" && permission !== null) {
      json(response, { data: this.governedTools?.reply(permission[1] ?? "", body) ?? false });
      return true;
    }
    return false;
  }

  private routeDynamic(method: string, path: string, body: string, response: ServerResponse): void {
    if (path === READINESS_SESSION_PATH || path.startsWith(`${READINESS_SESSION_PATH}/`)) {
      this.routeReadiness(method, path, body, response);
      return;
    }
    const prompt = /^\/api\/session\/([^/]+)\/prompt$/u.exec(path);
    if (method === "POST" && prompt !== null) {
      this.acceptPrompt(prompt[1] ?? "", body, response);
      return;
    }
    const abort = /^\/api\/session\/([^/]+)\/interrupt$/u.exec(path);
    if (method === "POST" && abort !== null) {
      this.turnController?.abort();
      json(response, { data: {} });
      return;
    }
    if (this.routeForm(method, path, body, response)) return;
    response.writeHead(404).end();
  }

  private routeReadiness(
    method: string,
    path: string,
    body: string,
    response: ServerResponse,
  ): void {
    const session = this.readinessSession;
    if (session === undefined) {
      response.writeHead(404).end();
      return;
    }
    if (method === "DELETE" && path === READINESS_SESSION_PATH) {
      if (session.probe !== undefined) {
        response.writeHead(409).end();
        return;
      }
      this.readinessSession = undefined;
      json(response, { data: {} });
      return;
    }
    if (method === "POST" && path === `${READINESS_SESSION_PATH}/interrupt`) {
      session.probe?.abort();
      json(response, { data: {} });
      return;
    }
    if (method === "POST" && path === `${READINESS_SESSION_PATH}/prompt`) {
      this.beginReadinessProbe(session, body, response);
      return;
    }
    response.writeHead(404).end();
  }

  private beginReadinessProbe(
    session: ScriptedReadinessSession,
    body: string,
    response: ServerResponse,
  ): void {
    if (session.probe !== undefined) {
      response.writeHead(409).end();
      return;
    }
    const controller = new AbortController();
    session.probe = controller;
    const message = { role: "user", content: functionalPromptText(body) };
    json(response, { data: {} });
    this.turnTail = this.turnTail.then(async () => {
      const [answer] = await Promise.allSettled([
        this.callGateway(controller.signal, [message]),
      ] as const);
      session.probe = undefined;
      if (answer.status === "fulfilled") {
        if (answer.value.toolCalls.length > 0) this.historyFixtureFailures.push("readiness-tools");
      } else if (!controller.signal.aborted) {
        this.historyFixtureFailures.push("readiness-gateway");
      }
    });
  }

  private routeForm(method: string, path: string, body: string, response: ServerResponse): boolean {
    const form = /^\/api\/session\/[^/]+\/form\/([^/]+)(?:\/reply)?$/u.exec(path);
    if (form === null || (method !== "POST" && method !== "DELETE")) return false;
    this.settleQuestion(form[1] ?? "", method === "POST", body, response);
    return true;
  }

  private acceptPrompt(sessionId: string, body: string, response: ServerResponse): void {
    if (sessionId !== FAKE_SESSION_ID) {
      response.writeHead(404).end();
      return;
    }
    const text = functionalPromptText(body);
    json(response, { data: {} });
    const controller = new AbortController();
    this.turnController = controller;
    this.turnTail = this.turnTail.then(() => this.runTurn(text, controller));
  }

  private settleQuestion(
    requestId: string,
    answered: boolean,
    body: string,
    response: ServerResponse,
  ): void {
    const pending = this.questions.get(requestId);
    if (pending === undefined) {
      json(response, false);
      return;
    }
    this.questions.delete(requestId);
    pending.settle(
      answered ? { kind: "answered", answers: parseAnswers(body) } : { kind: "rejected" },
    );
    json(response, { data: {} });
  }

  private sessionInfo(): Record<string, unknown> {
    return { id: FAKE_SESSION_ID, location: { directory: this.sessionDirectory } };
  }

  private readinessSessionInfo(session: ScriptedReadinessSession): Record<string, unknown> {
    return { id: READINESS_SESSION_ID, location: { directory: session.directory } };
  }

  private createSession(body: string, response: ServerResponse): void {
    const request: unknown = JSON.parse(body);
    if (
      !isRecord(request) ||
      !isRecord(request.location) ||
      typeof request.location.directory !== "string"
    ) {
      response.writeHead(400).end();
      return;
    }
    if (request.title === "Keiko runtime readiness") {
      if (this.readinessSession !== undefined) {
        response.writeHead(409).end();
        return;
      }
      this.readinessSession = { directory: request.location.directory };
      json(response, { data: this.readinessSessionInfo(this.readinessSession) });
      return;
    }
    this.sessionDirectory = request.location.directory;
    if (!this.sessionCreated) {
      this.sessionCreated = true;
      this.appendHistory("session.created.1", {
        sessionID: FAKE_SESSION_ID,
        info: this.sessionInfo(),
      });
    }
    json(response, { data: this.sessionInfo() });
  }

  private openEvents(response: ServerResponse): void {
    response.writeHead(200, { "content-type": "text/event-stream" });
    this.sseClients.add(response);
    response.once("close", () => this.sseClients.delete(response));
    this.writeLiveEvent(response, "server.connected", {});
  }

  private broadcast(type: string, properties: Record<string, unknown>): void {
    for (const client of this.sseClients) this.writeLiveEvent(client, type, properties);
  }

  private writeLiveEvent(
    client: ServerResponse,
    type: string,
    properties: Record<string, unknown>,
  ): void {
    this.liveEventSequence += 1;
    const payload = {
      id: `evt_live${String(this.liveEventSequence)}`,
      type:
        type === "session.status"
          ? "session.execution.started"
          : type === "session.idle"
            ? "session.execution.succeeded"
            : type === "question.asked"
              ? "form.created"
              : type,
      data:
        type === "question.asked"
          ? { form: { id: properties.id, sessionID: properties.sessionID } }
          : properties,
    };
    if (!client.writableEnded && !client.destroyed) {
      client.write(`data: ${JSON.stringify(payload)}\n\n`);
    }
  }

  private appendHistory(type: string, data: Record<string, unknown>): void {
    const row = {
      id: `evt_h${String(this.historyRows.length + 1)}`,
      aggregate_id: FAKE_SESSION_ID,
      seq: this.historySequence++,
      type,
      data,
    };
    const parsed = parseOpenCodeHistory([row]);
    if (!parsed.ok) this.historyFixtureFailures.push(`${type}:${parsed.reason}`);
    this.historyRows.push(row);
    this.broadcast("history.updated", {});
  }

  private v2Messages(): readonly Readonly<Record<string, unknown>>[] {
    return mergeV2Messages(this.historyRows.flatMap(v2MessageFromHistoryRow));
  }

  private async runTurn(text: string, controller: AbortController): Promise<void> {
    if (this.closed) return;
    this.busy = true;
    this.appendHistory("session.status", { sessionID: FAKE_SESSION_ID, status: "busy" });
    this.broadcast("session.status", { sessionID: FAKE_SESSION_ID, status: { type: "busy" } });
    const userMessageId = this.appendUserMessage(text);
    this.transcript.push({ role: "user", content: text });
    try {
      await this.agentLoop(controller.signal, userMessageId);
    } catch {
      // A denied gateway or tool exchange settles the turn; the session returns to idle.
    }
    this.busy = false;
    this.finished += 1;
    this.appendHistory("session.idle", { sessionID: FAKE_SESSION_ID });
    this.broadcast("session.idle", { sessionID: FAKE_SESSION_ID });
  }

  private async agentLoop(signal: AbortSignal, userMessageId: string): Promise<void> {
    for (let step = 0; step < MAX_FAKE_AGENT_STEPS; step += 1) {
      if (signal.aborted) return;
      const turn = await this.callGateway(signal);
      const assistantMessageId = this.beginAssistantMessage(userMessageId, turn.content);
      this.transcript.push(assistantMessage(turn));
      if (turn.toolCalls.length === 0) {
        this.completeAssistantMessage(userMessageId, assistantMessageId, "stop");
        return;
      }
      for (const call of turn.toolCalls) {
        if (call.name !== "question") this.appendToolPart(assistantMessageId, call, "pending");
        if (call.name !== "question") this.appendToolPart(assistantMessageId, call, "running");
        const output = await this.executeToolCall(call, signal);
        if (call.name !== "question") {
          this.appendToolPart(assistantMessageId, call, "completed", output);
        }
        this.transcript.push({ role: "tool", content: output, tool_call_id: call.id });
      }
      this.completeAssistantMessage(userMessageId, assistantMessageId, "tool-calls");
    }
  }

  private appendUserMessage(text: string): string {
    const messageId = this.nextMessageId("user");
    const created = this.nextFixtureTime();
    this.appendHistory("message.updated.1", {
      sessionID: FAKE_SESSION_ID,
      info: {
        id: messageId,
        sessionID: FAKE_SESSION_ID,
        role: "user",
        time: { created },
        agent: "build",
        model: { providerID: "keiko-runtime", modelID: "coding" },
      },
    });
    this.appendHistory("message.part.updated.1", {
      sessionID: FAKE_SESSION_ID,
      part: {
        id: `prt_${messageId}_text`,
        sessionID: FAKE_SESSION_ID,
        messageID: messageId,
        type: "text",
        text,
      },
      time: this.nextFixtureTime(),
    });
    return messageId;
  }

  private beginAssistantMessage(parentId: string, text: string): string {
    const messageId = this.nextMessageId("assistant");
    const created = this.nextFixtureTime();
    this.appendHistory("message.updated.1", {
      sessionID: FAKE_SESSION_ID,
      info: assistantHistoryInfo(messageId, parentId, { created }),
    });
    for (const [index, chunk] of splitFunctionalText(text).entries()) {
      this.appendHistory("message.part.updated.1", {
        sessionID: FAKE_SESSION_ID,
        part: {
          id: `prt_${messageId}_text_${String(index + 1)}`,
          sessionID: FAKE_SESSION_ID,
          messageID: messageId,
          type: "text",
          text: chunk,
        },
        time: this.nextFixtureTime(),
      });
    }
    return messageId;
  }

  private completeAssistantMessage(
    parentId: string,
    messageId: string,
    finish: "stop" | "tool-calls",
  ): void {
    const completed = this.nextFixtureTime();
    this.appendHistory("message.updated.1", {
      sessionID: FAKE_SESSION_ID,
      info: assistantHistoryInfo(messageId, parentId, {
        created: completed - 1,
        completed,
        finish,
      }),
    });
  }

  private appendToolPart(
    messageId: string,
    call: FakeToolCall,
    status: "pending" | "running" | "completed",
    output = "",
  ): void {
    const time = this.nextFixtureTime();
    this.appendHistory("message.part.updated.1", {
      sessionID: FAKE_SESSION_ID,
      part: fakeToolPart(messageId, call, status, output, time),
      time,
    });
  }

  private nextMessageId(role: "user" | "assistant"): string {
    this.messageSequence += 1;
    return `msg_${role}_${String(this.messageSequence)}`;
  }

  private nextFixtureTime(): number {
    this.fixtureTimeMs += 1;
    return this.fixtureTimeMs;
  }

  /**
   * Runs one user turn through the REAL agent loop (`callGateway` -> `executeToolCall` ->
   * `callToolFacade` -> the governed generated-tool bundle) driven directly, in-process, rather
   * than through the HTTP `prompt_async` endpoint -- the scripted model is a same-process test
   * double, so there is no process boundary to cross. Resolves once the turn ends (the scripted
   * model returns no further tool calls) and returns every completed tool part the turn appended
   * to durable history, in call order -- the same tool-event evidence a real transcript produces.
   */
  public async runScriptedUserTurn(
    text: string,
  ): Promise<readonly ScriptedGovernedTranscriptToolResult[]> {
    const before = this.historyRows.length;
    const controller = new AbortController();
    this.turnController = controller;
    await this.runTurn(text, controller);
    return this.historyRows.slice(before).flatMap((row) => completedToolResult(row));
  }

  private async callGateway(
    signal: AbortSignal,
    transcript: readonly Record<string, unknown>[] = this.transcript,
  ): Promise<FakeGatewayTurn> {
    if (this.scriptedModelTurn !== undefined) {
      if (signal.aborted) throw new Error("functional-gateway-denied");
      return this.scriptedModelTurn([...transcript]);
    }
    const response = await fetch(`${this.gatewayUrl}/chat/completions`, {
      method: "POST",
      signal,
      headers: {
        authorization: `Bearer ${this.gatewayCapability}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "coding",
        messages: transcript,
        tools: this.gatewayToolsOverride ?? functionalGatewayTools(),
      }),
    });
    if (!response.ok) throw new Error("functional-gateway-denied");
    return parseGatewayTurn((await response.json()) as Record<string, unknown>);
  }

  private executeToolCall(call: FakeToolCall, signal: AbortSignal): Promise<string> {
    if (call.name === "question") return this.askQuestion(call, signal);
    return this.callToolFacade(call, signal);
  }

  /**
   * A rejected (or aborted) question fails the tool and ends the turn, like the real binary.
   * The real v2.0.10 publishes its question lifecycle live-only over /global/event — question
   * rows never reach the durable history — so the fake mirrors exactly that.
   */
  private askQuestion(call: FakeToolCall, signal: AbortSignal): Promise<string> {
    this.questionSequence += 1;
    const id = `frm_functional${String(this.questionSequence)}`;
    const row = v2QuestionForm(id, call.args.questions);
    return new Promise<string>((resolveQuestion, rejectQuestion) => {
      const settled = (outcome: FakeQuestionOutcome): void => {
        signal.removeEventListener("abort", onAbort);
        this.broadcast(outcome.kind === "answered" ? "question.replied" : "question.rejected", {
          sessionID: FAKE_SESSION_ID,
          requestID: id,
        });
        if (outcome.kind === "answered") resolveQuestion(JSON.stringify(outcome));
        else rejectQuestion(new Error("functional-question-rejected"));
      };
      const onAbort = (): void => {
        this.questions.delete(id);
        settled({ kind: "rejected" });
      };
      this.questions.set(id, { row, settle: settled });
      signal.addEventListener("abort", onAbort, { once: true });
      this.broadcast("question.asked", { id, sessionID: FAKE_SESSION_ID });
    });
  }

  private async callToolFacade(call: FakeToolCall, signal: AbortSignal): Promise<string> {
    this.appendHistory("session.next.tool.called", {
      timestamp: new Date(this.nextFixtureTime()).toISOString(),
      sessionID: FAKE_SESSION_ID,
      assistantMessageID: "msg_functional",
      callID: call.id,
      tool: call.name,
      provider: "keiko",
    });
    // The generated-tool bundle is self-describing (every tool it ships is dispatchable, and it
    // fails closed on its own for one it does not) -- FAKE_TOOL_ACTIONS is only the legacy,
    // hand-mapped action table for the non-generated fetch path below, so it must never gate a
    // generated-tools call. Gating on it here silently swallowed every #3386/#3387/#3388 git/CI
    // tool name as `{"status":"invalid"}` before this call ever reached `governedTools.execute`.
    if (this.governedTools !== undefined) return this.governedTools.execute(call, signal);
    const definition = FAKE_TOOL_ACTIONS[call.name];
    if (definition === undefined) return '{"status":"invalid"}';
    const identity = `${FAKE_SESSION_ID}:${call.id}`;
    const response = await fetch(this.toolFacadeUrl, {
      method: "POST",
      signal,
      headers: {
        authorization: `Bearer ${this.toolFacadeCapability}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        action: definition.action,
        actionId: identity,
        idempotencyKey: identity,
        ...Object.fromEntries(definition.arguments.map((name) => [name, call.args[name]])),
      }),
    });
    if (!response.ok) return '{"status":"failed"}';
    return await response.text();
  }
}

function splitFunctionalText(value: string): readonly string[] {
  const chunks: string[] = [];
  for (let start = 0; start < value.length; start += 4096) {
    chunks.push(value.slice(start, start + 4096));
  }
  return chunks;
}

function assistantHistoryInfo(
  messageId: string,
  parentId: string,
  time: { readonly created: number; readonly completed?: number; readonly finish?: string },
): Record<string, unknown> {
  return {
    id: messageId,
    sessionID: FAKE_SESSION_ID,
    role: "assistant",
    time:
      time.completed === undefined
        ? { created: time.created }
        : { created: time.created, completed: time.completed },
    parentID: parentId,
    modelID: "coding",
    providerID: "keiko-runtime",
    mode: "build",
    agent: "build",
    path: { cwd: "/private/workspace", root: "/private/workspace" },
    cost: 0,
    tokens: emptyTokenCounts(),
    ...(time.finish === undefined ? {} : { finish: time.finish }),
  };
}

function fakeToolPart(
  messageId: string,
  call: FakeToolCall,
  status: "pending" | "running" | "completed",
  output: string,
  time: number,
): Record<string, unknown> {
  const input = call.args;
  const state =
    status === "pending"
      ? { status, input, raw: JSON.stringify(input) }
      : status === "running"
        ? { status, input, title: call.name, metadata: {}, time: { start: time } }
        : {
            status,
            input,
            output,
            title: call.name,
            metadata: {},
            time: { start: time - 1, end: time },
          };
  return {
    id: `prt_tool_${call.id}`,
    sessionID: FAKE_SESSION_ID,
    messageID: messageId,
    type: "tool",
    callID: call.id,
    tool: call.name,
    state,
  };
}

function emptyTokenCounts(): Record<string, unknown> {
  return { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
}

function requiredEnv(env: Readonly<Record<string, string>>, name: string): string {
  const value = env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`functional-opencode-child-env-missing:${name}`);
  }
  return value;
}

function json(response: ServerResponse, value: unknown): void {
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
}

function readBoundedBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    request.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_FAKE_BODY_BYTES) reject(new Error("functional-opencode-body-oversized"));
      else chunks.push(chunk);
    });
    request.once("end", () => {
      resolveBody(Buffer.concat(chunks).toString("utf8"));
    });
    request.once("error", reject);
  });
}

export function functionalPromptText(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    return isRecord(parsed) && typeof parsed.text === "string" ? parsed.text : "";
  } catch {
    return "";
  }
}

function parseAnswers(body: string): readonly (readonly string[])[] {
  try {
    const parsed: unknown = JSON.parse(body);
    const answer = isRecord(parsed) && isRecord(parsed.answer) ? parsed.answer : {};
    return Object.values(answer).map((value) =>
      Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string")
        : typeof value === "string"
          ? [value]
          : [],
    );
  } catch {
    return [];
  }
}

function v2QuestionForm(id: string, questions: unknown): Record<string, unknown> {
  const source = Array.isArray(questions) ? questions : [];
  return {
    id,
    sessionID: FAKE_SESSION_ID,
    title: "Question",
    fields: source.map((value: unknown, index) => {
      const question = isRecord(value) ? value : {};
      const options = Array.isArray(question.options) ? question.options : [];
      return {
        key: `q${String(index)}`,
        title: typeof question.header === "string" ? question.header : "Question",
        description: typeof question.question === "string" ? question.question : "Question",
        type: question.multiple === true ? "multiselect" : "string",
        options: options.filter(isRecord).map((option) => ({
          label: option.label,
          value: option.label,
          description: option.description,
        })),
      };
    }),
  };
}

function assistantMessage(turn: FakeGatewayTurn): Record<string, unknown> {
  return {
    role: "assistant",
    content: turn.content,
    ...(turn.toolCalls.length === 0
      ? {}
      : {
          tool_calls: turn.toolCalls.map((call) => ({
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          })),
        }),
  };
}

function parseGatewayTurn(body: Record<string, unknown>): FakeGatewayTurn {
  const choices = Array.isArray(body.choices) ? (body.choices as Record<string, unknown>[]) : [];
  const message = isRecord(choices[0]?.message) ? choices[0].message : {};
  const rawCalls = Array.isArray(message.tool_calls)
    ? (message.tool_calls as Record<string, unknown>[])
    : [];
  return {
    content: typeof message.content === "string" ? message.content : "",
    toolCalls: rawCalls.map(parseToolCall).filter((call): call is FakeToolCall => call !== null),
  };
}

function parseToolCall(value: Record<string, unknown>): FakeToolCall | null {
  const fn = isRecord(value.function) ? value.function : undefined;
  if (fn === undefined || typeof value.id !== "string" || typeof fn.name !== "string") return null;
  try {
    const args: unknown = typeof fn.arguments === "string" ? JSON.parse(fn.arguments) : {};
    return { id: value.id, name: fn.name, args: isRecord(args) ? args : {} };
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function v2ToolState(state: Record<string, unknown>): Readonly<Record<string, unknown>> {
  const input = isRecord(state.input) ? state.input : {};
  if (state.status === "pending") return { status: "streaming", input: JSON.stringify(input) };
  if (state.status === "running") return { status: "running", input, metadata: {} };
  return { status: "completed", input, content: [{ type: "text", text: state.output ?? "" }] };
}

function v2PartMessage(row: FakeHistoryRow): Readonly<Record<string, unknown>>[] {
  const part = row.data.part;
  if (!isRecord(part)) return [];
  const id =
    typeof part.messageID === "string" ? part.messageID : `msg_functional_${String(row.seq)}`;
  const time = { created: typeof row.data.time === "number" ? row.data.time : row.seq };
  if (part.type === "text" && typeof part.text === "string") {
    if (id.startsWith("msg_user_")) {
      return [{ id, time, type: "user", text: part.text }];
    }
    return [
      {
        id,
        time,
        type: "assistant",
        agent: "build",
        model: { providerID: "keiko-runtime", modelID: "coding" },
        content: [{ id: part.id, type: "text", text: part.text }],
      },
    ];
  }
  if (part.type !== "tool" || !isRecord(part.state)) return [];
  return [
    {
      id,
      time,
      type: "assistant",
      agent: "build",
      model: { providerID: "keiko-runtime", modelID: "coding" },
      content: [
        {
          type: "tool",
          id: part.callID,
          name: part.tool,
          time,
          state: v2ToolState(part.state),
        },
      ],
    },
  ];
}

function v2MessageFromHistoryRow(row: FakeHistoryRow): Readonly<Record<string, unknown>>[] {
  if (row.type === "message.part.updated.1") return v2PartMessage(row);
  if (row.type !== "session.idle") return [];
  return [
    {
      id: `msg_functional_${String(row.seq)}`,
      time: { created: row.seq },
      type: "idle",
      outcome: "succeeded",
    },
  ];
}

function mergeV2Messages(
  messages: readonly Readonly<Record<string, unknown>>[],
): readonly Readonly<Record<string, unknown>>[] {
  const grouped = new Map<string, Readonly<Record<string, unknown>>>();
  for (const message of messages) {
    const id = message.id;
    if (typeof id !== "string") continue;
    const previous = grouped.get(id);
    if (message.type !== "assistant" || previous === undefined) {
      grouped.set(id, message);
      continue;
    }
    const existing: unknown = previous.content;
    const incoming: unknown = message.content;
    const parts = Array.isArray(existing) ? existing.filter(isRecord) : [];
    for (const item of Array.isArray(incoming) ? incoming.filter(isRecord) : []) {
      const index = parts.findIndex((value) => isRecord(value) && value.id === item.id);
      if (index < 0) parts.push(item);
      else parts[index] = item;
    }
    grouped.set(id, { ...previous, content: parts });
  }
  return [...grouped.values()];
}

/** Narrows one durable history row to its completed tool-call result, when it carries one. */
function completedToolResult(row: FakeHistoryRow): readonly ScriptedGovernedTranscriptToolResult[] {
  if (row.type !== "message.part.updated.1") return [];
  const part = row.data.part;
  if (!isRecord(part) || part.type !== "tool" || !isRecord(part.state)) return [];
  if (part.state.status !== "completed") return [];
  if (typeof part.callID !== "string" || typeof part.tool !== "string") return [];
  if (typeof part.state.output !== "string") return [];
  return [{ callId: part.callID, tool: part.tool, output: part.state.output }];
}

interface ScriptedTree extends RuntimeProcessTree {
  readonly child: FakeOpenCodeChild;
  readonly exits: Set<(code: number | null) => void>;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  exited: boolean;
}

class ScriptedChildBackend implements RuntimeProcessBackend {
  public constructor(
    public readonly identity: RuntimeProcessBackend["identity"],
    private readonly children: FakeOpenCodeChild[],
    private readonly generatedTools: boolean,
    private readonly observePhase?: (event: ScriptedToolPhase) => void,
    private readonly pluginVersion: "v1" | "v2" = "v1",
    private readonly turnDiff: readonly ScriptedTurnFileDiff[] = [],
  ) {}

  public spawnOwnedTree(request: RuntimeSupervisorLaunchRequest): RuntimeProcessTree {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = new FakeOpenCodeChild(
      request.env,
      this.generatedTools,
      this.observePhase,
      undefined,
      undefined,
      this.pluginVersion,
    );
    child.turnDiff = this.turnDiff;
    this.children.push(child);
    const tree: ScriptedTree = {
      treeId: request.recoveryHandle,
      child,
      stdout,
      stderr,
      exits: new Set(),
      exited: false,
      onTreeExit(callback): void {
        if (tree.exited) callback(0);
        else tree.exits.add(callback);
      },
    };
    child
      .listen()
      .then((port) => {
        if (!tree.exited) stdout.write(`server listening on http://127.0.0.1:${String(port)}\n`);
      })
      .catch(() => {
        if (!stdout.writableEnded) stdout.end();
      });
    return tree;
  }

  public signalTree(tree: RuntimeProcessTree, _signal: RuntimeTreeSignal): void {
    const scripted = tree as ScriptedTree;
    void scripted.child.close().then(() => {
      settleScripted(scripted);
    });
  }

  public async waitForCompleteTreeExit(
    tree: RuntimeProcessTree,
    timeoutMs: number,
  ): Promise<boolean> {
    const scripted = tree as ScriptedTree;
    if (scripted.exited) return true;
    return await new Promise<boolean>((resolveWait) => {
      const timeout = setTimeout(() => {
        resolveWait(scripted.exited);
      }, timeoutMs);
      timeout.unref();
      scripted.exits.add(() => {
        clearTimeout(timeout);
        resolveWait(true);
      });
    });
  }

  public reconcileTreeExit(tree: RuntimeProcessTree): Promise<boolean> {
    return Promise.resolve((tree as ScriptedTree).exited);
  }
}

function settleScripted(tree: ScriptedTree): void {
  if (tree.exited) return;
  tree.exited = true;
  tree.stdout.end();
  tree.stderr.end();
  for (const listener of tree.exits) listener(0);
  tree.exits.clear();
}

export interface ScriptedTurnFileDiff {
  readonly file: string;
  readonly status: "added" | "deleted" | "modified";
  readonly additions: number;
  readonly deletions: number;
}

export interface ScriptedOpenCodeHarness {
  readonly createSupervisor: NonNullable<ProductionOpenCodeBackendInput["createSupervisor"]>;
  readonly children: readonly FakeOpenCodeChild[];
  readonly closeAll: () => Promise<void>;
}

/** Scripted supervisor seam for `createProductionOpenCodeBackend`; no real binary is required. */
export function createScriptedOpenCodeHarness(
  options: {
    readonly generatedTools?: boolean;
    readonly observePhase?: (event: ScriptedToolPhase) => void;
    readonly pluginVersion?: "v1" | "v2";
    /** The files the scripted turn changed, so its settled run offers Undo (#3904). */
    readonly turnDiff?: readonly ScriptedTurnFileDiff[];
  } = {},
): ScriptedOpenCodeHarness {
  const children: FakeOpenCodeChild[] = [];
  return {
    children,
    createSupervisor: ({ portable }): RuntimeProcessSupervisor =>
      createRuntimeProcessSupervisor({
        backend: new ScriptedChildBackend(
          {
            platform: portable.qualification.platform,
            arch: portable.qualification.arch,
            backend: portable.qualification.backend,
          },
          children,
          options.generatedTools === true,
          options.observePhase,
          options.pluginVersion,
          options.turnDiff,
        ),
        qualifications: [portable.qualification],
        planSandbox: (request) =>
          planLongLivedRuntimeSandbox(
            request,
            { bubblewrap: false, unshare: false, seatbelt: true, docker: false, podman: false },
            "darwin",
          ),
      }),
    closeAll: async (): Promise<void> => {
      for (const child of children.splice(0)) await child.close();
    },
  };
}

/** One completed tool part a scripted transcript's model-driven turn appended to durable history. */
export interface ScriptedGovernedTranscriptToolResult {
  readonly callId: string;
  readonly tool: string;
  readonly output: string;
}

export interface ScriptedGovernedTranscriptChild {
  /**
   * Runs one user turn through the real scripted-child agent loop (`callGateway` ->
   * `executeToolCall` -> `callToolFacade` -> the governed generated-tool bundle): the caller's
   * `modelTurn` plays the model's own tool-call selection -- exactly the seam a real transcript's
   * `/chat/completions` response fills for `FakeOpenCodeChild.callGateway` -- so which tool runs
   * next is decided outside the test body, from the accumulated transcript, the same way a real
   * model decides from it. Resolves once the turn ends (no further tool calls) and returns every
   * tool result the turn produced, in call order.
   */
  readonly runTurn: (userText: string) => Promise<readonly ScriptedGovernedTranscriptToolResult[]>;
  readonly close: () => Promise<void>;
}

/**
 * A scripted OpenCode child driven in-process for a MODEL-SELECTED tool-call proof. It reuses the
 * exact same `FakeOpenCodeChild`/`ScriptedGovernedTools` machinery `createScriptedOpenCodeHarness`
 * wires for a full pipeline run, minus the `RuntimeProcessSupervisor`/HTTP-gateway plumbing a full
 * production composition needs only to route a real model call to this same child in a live run --
 * the model's tool-call selection itself is supplied directly as `modelTurn`, so a caller assembles
 * a real generated-tool-backed facade (as `createScriptedOpenCodeHarness` callers already do) and
 * proves the SAME dispatch path a real transcript uses, without re-deriving it.
 */
export function createScriptedGovernedTranscriptChild(input: {
  readonly runId: string;
  readonly toolFacadeFetch: typeof globalThis.fetch;
  readonly modelTurn: (transcript: readonly Record<string, unknown>[]) => FakeGatewayTurn;
  readonly observePhase?: (event: ScriptedToolPhase) => void;
}): ScriptedGovernedTranscriptChild {
  const env = {
    OPENCODE_SERVER_PASSWORD: "scripted-transcript-password",
    KEIKO_MODEL_GATEWAY_URL: "http://scripted-transcript.invalid/model-gateway",
    KEIKO_MODEL_GATEWAY_CAPABILITY: "scripted-transcript-model-capability",
    KEIKO_TOOL_FACADE_URL: "http://scripted-transcript.invalid/tool-facade",
    KEIKO_TOOL_FACADE_CAPABILITY: "scripted-transcript-tool-capability",
    KEIKO_CODING_RUN_ID: input.runId,
  };
  const child = new FakeOpenCodeChild(env, true, input.observePhase, {
    modelTurn: input.modelTurn,
    toolFacadeFetch: input.toolFacadeFetch,
  });
  return {
    runTurn: (userText): Promise<readonly ScriptedGovernedTranscriptToolResult[]> =>
      child.runScriptedUserTurn(userText),
    close: (): Promise<void> => child.close(),
  };
}

/**
 * A scripted OpenCode child whose `callGateway` performs a REAL HTTP round trip to the given
 * gateway base URL, instead of `createScriptedGovernedTranscriptChild`'s directly-injected
 * `modelTurn` seam (which never touches HTTP at all). Exists for exactly one purpose: proving a
 * live child is denied by the REAL production sidecar-gateway route
 * (`handleCodingSidecarGatewayChatCompletions`) when the tool set it advertises is incomplete --
 * the modelTurn-based child cannot exercise that route because it never calls it.
 */
export function createLiveGatewayScriptedChild(input: {
  readonly runId: string;
  readonly gatewayUrl: string;
  readonly gatewayCapability: string;
  readonly gatewayToolsOverride?: readonly FunctionalGatewayTool[];
}): ScriptedGovernedTranscriptChild {
  const env = {
    OPENCODE_SERVER_PASSWORD: "scripted-transcript-password",
    KEIKO_MODEL_GATEWAY_URL: input.gatewayUrl,
    KEIKO_MODEL_GATEWAY_CAPABILITY: input.gatewayCapability,
    KEIKO_TOOL_FACADE_URL: "http://scripted-transcript.invalid/tool-facade",
    KEIKO_TOOL_FACADE_CAPABILITY: "scripted-transcript-tool-capability",
    KEIKO_CODING_RUN_ID: input.runId,
  };
  const child = new FakeOpenCodeChild(env, false, undefined, undefined, input.gatewayToolsOverride);
  return {
    runTurn: (userText): Promise<readonly ScriptedGovernedTranscriptToolResult[]> =>
      child.runScriptedUserTurn(userText),
    close: (): Promise<void> => child.close(),
  };
}

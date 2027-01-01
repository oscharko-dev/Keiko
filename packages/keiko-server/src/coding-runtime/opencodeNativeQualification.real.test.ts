import type { CodingRunLiveness } from "./codingRunLiveness.js";
import {
  CODING_KNOWLEDGE_SERVER_NAME,
  codingKnowledgeServerDefinition,
  createCodingKnowledgePods,
} from "./codingKnowledgePodMcp.js";
import type { CodingJiraConnections } from "./codingJiraPodMcp.js";
import { CODING_JIRA_SERVER_NAME, codingJiraServerDefinition } from "./codingJiraPodBinding.js";
import { codingGitHubServerDefinition } from "./codingGitHubPodMcp.js";
import { CODING_GITHUB_SERVER_NAME } from "./codingGitHubNativeCall.js";
import type { NativeMcpMutationJournal } from "./opencodeNativeMcpMutationJournal.js";
import { mcpToolAction, mcpToolKey } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import { jiraOperationDefinitions } from "@oscharko-dev/keiko-connectors/jira-provider";
import {
  podQualificationGitHub,
  podQualificationJira,
} from "../../../../tests/support/coding-pod-qualification.js";
import { accountReadLocations } from "../../../../tests/support/native-account-locations.js";
import { podFixture, specification } from "../_requirementSupport.js";
import {
  execFile,
  execFileSync,
  spawn,
  spawnSync,
  type ChildProcessByStdio,
} from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  readlinkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { McpServerDefinition, VerificationKind } from "@oscharko-dev/keiko-contracts";
import { isGatewayNativeToolAdvertisement } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-bridge";
import {
  createRuntimeGatewayConfinement,
  nativeHomeDeniedReadRoots,
  nativeDeveloperDirectoryReadRoots,
  nativeToolchainReadRoots,
} from "@oscharko-dev/keiko-sandbox";
import { plantDirectoryRedirect } from "../../../../tests/support/symlink-fixture.js";
import {
  CodingRuntimeRunEffortLedger,
  createCodingRuntimeRunEffortRegistry,
} from "./codingRuntimeRunEffort.js";
import type { CodingSafeActivitySignal } from "./codingSafeActivityProjection.js";
import {
  NATIVE_EFFECT_FIXTURE_RUN_ID,
  realNativeRuntime,
} from "../tool-catalog/__fixtures__/nativeEffectRuntimeFixture.js";
import { releaseNativeToolWrites } from "./nativeWriteGate.js";
import {
  openCodeFixtureSecrets,
  portableStage,
  routeReportingFetch,
  stagedFunctionalPortable,
} from "./opencodeFunctionalHarness/_support.js";
import {
  expectNativeFixtureHost,
  fixtureHostEnvironment,
  fixturePowerShellFolder,
  fixtureHostGit,
  fixtureRuntimeCommand,
  fixtureSearchPath,
} from "./opencodeRealRuntimeFixture/_support.js";
import {
  windowsUnguardedProcessHost,
  WindowsUnguardedRuntimeTree,
} from "./windowsUnguardedRuntime.js";
import { createOpenCodeV2ApprovalRequests } from "./opencodeV2ApprovalRequests.js";
import {
  createAndEchoV2Session,
  createToolBridge,
  nativeToolSettlementObserver,
  preparedRun,
  type OpenCodeToolBridgeResponse,
} from "./opencodeRuntimeComposition.js";
import { createCodingToolNativeSettlementFacet } from "./codingToolNativeEffect.js";
import {
  buildOpenCodeLaunchProfile,
  openCodeConfigDirectory,
  openCodePlanDirectory,
  openCodeRepositoryInstructionsPath,
  OPENCODE_RUNTIME_READINESS_PROMPT,
  OPENCODE_RUNTIME_READINESS_REPLY,
} from "./opencodeLaunchProfile.js";
import { resolveNativeGitMetadata } from "./opencodeNativeGitMetadata.js";
import { createCodingRuntimeRepositoryInstructionsPort } from "./codingRuntimeRepositoryInstructions.js";
import { resolveNativeExternalReadRoots } from "./opencodeNativeExternalRoots.js";
import { nativeLinkedFilesField } from "./opencodeNativeLinkedFiles.js";
import { openCodeNativeEgress, type OpenCodeNativeEgress } from "./opencodeNativeEgress.js";
import { resolveOpenCodeRipgrep } from "./opencodeRipgrepLaunch.js";
import { buildCspHeader } from "../csp.js";
import { createUiServer } from "../server.js";
import { createCodingAppSessionChannel } from "../coding-app-session/sessionChannel.js";
import { createSessionRegistry } from "../coding-app-session/sessionRegistry.js";
import { APP_SESSION_COOKIE_NAME } from "../coding-app-session/sessionCookie.js";
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "../coding-app-session/_support.js";
import { listenRuntimeLoopback } from "../runtime-loopback.js";
import type { UiHandlerDeps } from "../deps.js";
import { buildRedactor } from "../index.js";
import { createRunRegistry } from "../runs.js";
import { createInMemoryUiStore } from "../store/index.js";
import type {
  SecureWorkspaceNativeFileIO,
  SecureWorkspaceTextReadPort,
} from "./secureWorkspaceTextRead.js";
import { globalOpenCodeConfigDirectory } from "./codingRuntimeInstructionSources.js";
import { OPENCODE_NATIVE_TOOL_DEFINITIONS } from "./opencodeNativeTools.js";
import {
  decideOpenCodeNativePolicy,
  openCodeNativeVerificationKind,
  openCodeNativeReadRefused,
  parseOpenCodeNativePolicyRequest,
  type OpenCodeNativeMcpGrants,
} from "./opencodeNativePolicy.js";
import { parseOpenCodeNativeResultPaths } from "./opencodeNativeExcludedResults.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  parseProcessListing,
  type ProcessEntry,
} from "../../../../tests/support/process-listing.js";
import {
  CodingScheduledWakes,
  type ScheduledWakeHost,
  type ScheduledWakePlan,
  type ScheduledWakeStart,
} from "./codingScheduledWakes.js";
import { createCodingSessionContinuity, NO_MEMORY_PROVENANCE } from "./codingSessionContinuity.js";
import {
  continuationWorkspaceKey,
  retainSettledRun,
  seedContinuation,
  withoutBaseline,
  type SessionContinuationContext,
} from "./opencodeSessionContinuation.js";
import {
  createRetainedSessionStore,
  type RetainedSessionStore,
  type RetainedWakePredecessor,
} from "./opencodeSessionRetention.js";
import { startScheduledWakeTurn, type ScheduledWakeRun } from "./opencodeScheduledWakeTurn.js";
import { createGeneratedOpenCodeV2Plugins } from "./opencodeRuntimeAdapter.js";
import { CODING_TOOL_MAX_BODY_BYTES, parseCodingToolRequest } from "./codingToolIpc.js";
import type { OpenCodeToolIsolation } from "./opencodeToolIsolation.js";
import {
  openCodeNativeMcpAdmission,
  type OpenCodeNativeMcpAdmission,
} from "./opencodeNativeMcp.js";
import { OPENCODE_PINNED_VERSION, openCodeRuntimeVersionPin } from "./opencodeRuntimeVersions.js";
import {
  createMcpCredentialRelay,
  MCP_RELAY_PATH_PREFIX,
  serveMcpRelayRequest,
  type McpRelayMethod,
  type McpRelayPauseEntry,
} from "../mcp/mcpCredentialRelay.js";
import { bindNativeMcpRelays } from "./opencodeNativeMcpRelay.js";
import { awaitOpenCodeMcpReadiness } from "./opencodeNativeMcpReadiness.js";
import {
  holdSchedulerLease,
  releaseSchedulerLease,
  SCHEDULER_HOLD_OWNER,
} from "./opencodeScheduleLease.js";
import {
  createOpenCodeV2HistoryProjection,
  OPENCODE_NOT_UTF8_EDIT_REFUSAL,
} from "./opencodeV2History.js";
import {
  createOpenCodeNativeToolAdvertisement,
  hasExactOpenCodeVisibleToolContract,
  type OpenCodeToolProfile,
} from "./opencodeToolSchemas.js";
import {
  admitNativeSessionLocation,
  createNativeTreeStatusPort,
  interruptNativeTree,
  type NativeSessionTreeRun,
} from "./opencodeNativeSessionTree.js";
import {
  createOpenCodeV2HttpClient,
  parseOpenCodeV2ChildEndpoint,
  type OpenCodeV2HttpClient,
} from "./opencodeV2HttpClient.js";
import { newestTurnRange } from "./opencodeRevert.js";
import {
  assertRealBinaryOpenCodeIdentity,
  realBinaryOpenCodeIdentity,
} from "../test-support/opencode-real-binary-identity.js";

// The relay fixtures' runs are never paused: every exchange passes the run's gate at once.
const NEVER_PAUSED: McpRelayPauseEntry = () => ({
  generation: 1,
  ready: () => Promise.resolve(true),
  queued: () => false,
  wait: () => Promise.resolve("not-held"),
  waitSend: () => Promise.resolve("resumed"),
  heldMs: () => 0,
  holdsNow: () => false,
  whileUnread: (_request, waits) => waits(),
  release: () => undefined,
});

/**
 * Original-runtime qualification of five native parity rows (#3897, docs/qa/opencode-capability-
 * parity.md): T02 (a directory read), T08 (`patch`), T13 (background and long-running shell
 * processes), T19 (the plan tool) and C07 (formatters). The pinned executable runs under the real
 * native Seatbelt wrapper with the profile `buildOpenCodeLaunchProfile` produces, behind a scripted
 * Model Gateway, and Keiko's own native policy (`decideOpenCodeNativePolicy`) answers every ask the
 * generated hook sends, so each result is what a run under Keiko's governance observes. A control
 * that departs from the production launch says so in its name: a model alias the producer treats
 * as an apply-patch model, the producer's opt-in switches. Run with KEIKO_OPENCODE_REAL_BINARY and
 * KEIKO_OPENCODE_REAL_RESOURCE_ROOT set; otherwise it is skipped.
 */
const BINARY = process.env.KEIKO_OPENCODE_REAL_BINARY;
const WINDOWS = process.platform === "win32";
const NULL_GIT_CONFIG = process.platform === "win32" ? "NUL" : "/dev/null";
const RESOURCE_ROOT = process.env.KEIKO_OPENCODE_REAL_RESOURCE_ROOT;
/** A case that proves what only macOS has: it does not run on Windows, and is named there. */
const skipUnlessMacos = WINDOWS || BINARY === undefined || RESOURCE_ROOT === undefined;
const GATEWAY_CAPABILITY = "fixture-gateway-capability";
const FACADE_CAPABILITY = "fixture-facade-capability";
const LAUNCH_SECRET_NAMES = [
  "OPENCODE_SERVER_PASSWORD",
  "OPENCODE_CONFIG_CONTENT",
  "KEIKO_MODEL_GATEWAY_CAPABILITY",
  "KEIKO_TOOL_FACADE_CAPABILITY",
] as const;
const RUN_ID = "run-native-qualification";
const MAX_FIXTURE_BODY_BYTES = 4 * 1_024 * 1_024;
const FIXTURE_FILE = "README.md";

type Mode = "governed-assist" | "supervised-coding" | "autonomous-delivery";

interface Recorded {
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

interface Stub {
  readonly server: Server;
  port: number;
  readonly requests: Recorded[];
}

interface ScriptedCall {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

interface GatewayStub extends Stub {
  /** Tool calls still to issue; each answers one request whose last message is the user's. */
  calls: ScriptedCall[];
}

/** What Keiko's native policy decided for one ask of the generated hook. */
interface PolicyDecision {
  readonly permission: string;
  readonly resources: readonly string[];
  readonly effect: "allow" | "ask" | "deny";
  readonly reason?: string;
  readonly patchBytes?: number;
}

interface FacadeStub extends Stub {
  readonly decisions: PolicyDecision[];
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function frame(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`;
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

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // A non-JSON body is recorded as text; the assertions only read JSON bodies.
    return text;
  }
}

async function startStub(
  respond: (stub: Stub, recorded: Recorded, response: ServerResponse) => void,
): Promise<Stub> {
  const requests: Recorded[] = [];
  const stub: { server?: Server; port: number; requests: Recorded[] } = { port: 0, requests };
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void readRequestBody(request)
      .then((bytes) => {
        const recorded = {
          url: request.url ?? "",
          authorization: request.headers.authorization,
          body: parseJson(bytes.toString("utf8")),
        };
        requests.push(recorded);
        respond(stub as Stub, recorded, response);
      })
      .catch(() => response.writeHead(500).end());
  });
  stub.server = server;
  stub.port = await listenOnLoopback(server);
  return stub as Stub;
}

/** Binds a fixture listener to an ephemeral loopback port; a failed bind rejects, never hangs. */
async function listenOnLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("fixture-listener-invalid");
  return address.port;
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

/** The text of a request's newest message when it is the user's, so a prompt is counted once. */
function lastUserText(body: unknown): string | undefined {
  const messages = object(body)?.messages;
  const last = Array.isArray(messages) ? object(messages.at(-1)) : undefined;
  if (last?.role !== "user") return undefined;
  const content = last.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content
    .map((part) => object(part)?.text)
    .filter((text): text is string => typeof text === "string")
    .join("");
}

function lastRole(body: unknown): unknown {
  const messages = object(body)?.messages;
  return Array.isArray(messages) ? object(messages.at(-1))?.role : undefined;
}

function streamedTurn(response: ServerResponse, delta: unknown, finish: string): void {
  if (response.destroyed) return;
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.write(
    frame({
      id: "native-qualification",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason: null }],
    }),
  );
  response.end(
    frame({
      id: "native-qualification",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: finish }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    }) + "data: [DONE]\n\n",
  );
}

async function startGateway(): Promise<GatewayStub> {
  const stub = await startStub((self, recorded, response) => {
    const gateway = self as GatewayStub;
    if (lastUserText(recorded.body) === OPENCODE_RUNTIME_READINESS_PROMPT) {
      streamedTurn(response, { content: OPENCODE_RUNTIME_READINESS_REPLY }, "stop");
      return;
    }
    const next = lastRole(recorded.body) === "user" ? gateway.calls.shift() : undefined;
    if (next === undefined) {
      streamedTurn(response, { content: "Fixture turn completed." }, "stop");
      return;
    }
    const call = {
      index: 0,
      id: `call_qualification_${String(self.requests.length)}`,
      type: "function",
      function: { name: next.name, arguments: JSON.stringify(next.arguments) },
    };
    streamedTurn(response, { tool_calls: [call] }, "tool_calls");
  });
  return Object.assign(stub, { calls: [] as ScriptedCall[] });
}

interface Governance {
  readonly mode: Mode;
  readonly workspaceRoot: string;
  readonly planRoot: string;
  /** True answers an `ask` as the human would approve it; false refuses it. */
  readonly approveAsks: boolean;
  /** The MCP grants of the run's admitted registry servers (#3903). */
  readonly mcp?: OpenCodeNativeMcpGrants | undefined;
  /** The run's accepted external references (#3900 AC5). */
  readonly externalRoots?: readonly string[] | undefined;
  /** The human's answer to each `ask`, in place of `approveAsks`; a test records an effect here. */
  readonly onAsk?: ((request: PolicyRequest) => boolean) | undefined;
}

type PolicyRequest = NonNullable<ReturnType<typeof parseOpenCodeNativePolicyRequest>>;
type AskAnswer = (request: PolicyRequest) => boolean;

/**
 * The composition derives this from the run's verified version (#4359); this suite asserts that the
 * binary is the pinned one. Without it a Code Mode program in Ask for approval reached the policy
 * with nothing to review and was refused, which production never does.
 */
const CODE_MODE_NESTED_EFFECTS_DECIDED =
  openCodeRuntimeVersionPin(OPENCODE_PINNED_VERSION)?.decidesNestedEffects === true;

/** The positions of the paths a tool returned on its own that `read` would refuse, as production. */
function excludedResultPaths(
  governance: Pick<Governance, "mode" | "workspaceRoot" | "planRoot" | "externalRoots">,
  asked: { readonly paths: readonly string[]; readonly sessionID: string },
): readonly number[] {
  const input = {
    mode: governance.mode,
    workspaceRoot: governance.workspaceRoot,
    planRoot: governance.planRoot,
    nowMs: Date.now(),
    ...(governance.externalRoots === undefined ? {} : { externalRoots: governance.externalRoots }),
    codeModeNestedEffectsDecided: CODE_MODE_NESTED_EFFECTS_DECIDED,
  };
  return asked.paths.flatMap((path, index) =>
    openCodeNativeReadRefused(input, path, asked.sessionID) ? [index] : [],
  );
}

function answerResultPaths(
  response: ServerResponse,
  governance: Governance,
  asked: { readonly paths: readonly string[]; readonly sessionID: string },
): void {
  const excluded = excludedResultPaths(governance, asked);
  response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ excluded }));
}

function policyAnswer(
  decision: ReturnType<typeof decideOpenCodeNativePolicy>,
  approveAsks: boolean,
): Record<string, unknown> {
  if (decision.effect === "deny") return { effect: "deny", message: decision.message };
  if (decision.effect === "allow" || approveAsks) return { effect: "allow" };
  return { effect: "deny", message: "approval-required" };
}

/** Keiko's own native policy answers every question the generated hook sends. */
async function startFacade(governance: Governance): Promise<FacadeStub> {
  const decisions: PolicyDecision[] = [];
  const stub = await startStub((_self, recorded, response) => {
    const results = parseOpenCodeNativeResultPaths(recorded.body);
    if (results !== undefined) {
      answerResultPaths(response, governance, results);
      return;
    }
    const request = parseOpenCodeNativePolicyRequest(recorded.body);
    let answer: Record<string, unknown> = { effect: "deny", message: "unparsable policy request" };
    if (request !== undefined) {
      const decision = decideOpenCodeNativePolicy({
        mode: governance.mode,
        workspaceRoot: governance.workspaceRoot,
        planRoot: governance.planRoot,
        request,
        nowMs: Date.now(),
        ...(governance.mcp === undefined ? {} : { mcp: governance.mcp }),
        ...(governance.externalRoots === undefined
          ? {}
          : { externalRoots: governance.externalRoots }),
        codeModeNestedEffectsDecided: CODE_MODE_NESTED_EFFECTS_DECIDED,
      });
      decisions.push({
        permission: request.permission,
        resources: request.resources,
        effect: decision.effect,
        ...(decision.effect === "deny" ? { reason: decision.reason } : {}),
        ...(request.patchBytes === undefined ? {} : { patchBytes: request.patchBytes }),
      });
      const approves =
        decision.effect === "ask" && governance.onAsk !== undefined
          ? governance.onAsk(request)
          : governance.approveAsks;
      answer = policyAnswer(decision, approves);
    }
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(answer));
  });
  return Object.assign(stub, { decisions });
}

interface Fixture {
  readonly root: string;
  readonly workspace: string;
  readonly state: string;
}

function createFixture(files: Readonly<Record<string, string>>): Fixture {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "keiko-native-qualification-")));
  const workspace = join(root, "workspace");
  const state = join(root, "state");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(state, { recursive: true, mode: 0o700 });
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(workspace, name)), { recursive: true });
    writeFileSync(join(workspace, name), content);
  }
  const git = fixtureHostGit();
  const initialized = spawnSync(git.path, ["init", "-q", workspace], {
    env: {
      ...fixtureHostEnvironment(git.path),
      HOME: state,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: NULL_GIT_CONFIG,
    },
  });
  if (initialized.status !== 0) throw new Error("fixture-git-initialization-failed");
  return { root, workspace, state };
}

interface LaunchOptions {
  /** A Windows run's isolation: it brings Keiko's search tools into the plugins. */
  readonly toolIsolation?: OpenCodeToolIsolation;
  readonly mode: Mode;
  readonly approveAsks: boolean;
  /** The human's answer to each `ask`, in place of `approveAsks`. */
  readonly onAsk?: Governance["onAsk"];
  /** Keys merged over the run's private configuration file (never over the server-owned binding). */
  readonly overlay: Readonly<Record<string, unknown>>;
  /** A different model alias, to observe a producer rule that depends on the model id. */
  readonly modelAlias: string | undefined;
  readonly files: Readonly<Record<string, string>>;
  /** Variables set after the production environment, for a control that changes one. */
  readonly env: Readonly<Record<string, string>>;
  /** Throwaway observation plugins (never product code); `{{STATE}}` names the run's state root. */
  readonly plugins: Readonly<Record<string, string>>;
  /** The operator's MCP registry servers for this run, admitted as production admits them. */
  readonly mcpServers?: ((fixture: Fixture) => readonly McpServerDefinition[]) | undefined;
  /** A complete MCP admission in place of `mcpServers`: a managed server behind Keiko's relay. */
  readonly mcpAdmission?: (() => OpenCodeNativeMcpAdmission) | undefined;
  /**
   * A toolchain directory on the launcher's `PATH`, opened as production opens the launcher's
   * `PATH` (`nativeToolchainReadRoots`), so the agent runs the host's real executables (#3901 AC1).
   */
  readonly toolchainPath?: string | undefined;
  /**
   * Windows only: PowerShell on the launcher's `PATH`, as every Windows computer has it. The runtime
   * takes the first shell it finds there; a run without it uses Git Bash, which reads other syntax.
   */
  readonly powerShell?: boolean | undefined;
  /**
   * The operator's raw `KEIKO_CODING_EXTERNAL_READ_ROOTS` for this run (#3900 AC5), resolved as
   * production resolves it and bound to the profile, the kernel allowlist and the policy alike.
   */
  readonly externalReadRoots?: ((fixture: Fixture) => string) | undefined;
  /** Provisions the workspace beyond plain text files (a project's installed packages). */
  readonly prepare?: ((fixture: Fixture) => void | Promise<void>) | undefined;
  /** The tool profile the run is launched with; production's macOS profile unless a test names one. */
  readonly toolProfile?: OpenCodeToolProfile | undefined;
  /**
   * The kernel's egress for the tree. Loopback only unless a test opens it as production opens
   * Full access (`openCodeNativeEgress`), so no other test here can reach beyond this machine.
   */
  readonly egress?: OpenCodeNativeEgress | undefined;
  /** The loopback ports the profile denies, as production denies the BFF's human ports (ADR-0141). */
  readonly deniedLoopbackPorts?: readonly number[] | undefined;
}

const PRODUCTION_LAUNCH: LaunchOptions = {
  mode: "supervised-coding",
  approveAsks: true,
  overlay: {},
  modelAlias: undefined,
  files: { [FIXTURE_FILE]: "native qualification fixture\n" },
  env: {},
  plugins: {},
};

/** The run's accepted external references, resolved by the production resolver (#3900 AC5). */
function acceptedExternalRoots(options: LaunchOptions, fixture: Fixture): readonly string[] {
  if (options.externalReadRoots === undefined) return [];
  return resolveNativeExternalReadRoots({
    value: options.externalReadRoots(fixture),
    kernelAllowlist: true,
    workspaceRoot: fixture.workspace,
    privateStateRoot: fixture.state,
    deniedRoots: [],
  }).roots;
}

function toolchainReadRoots(
  options: LaunchOptions,
  fixture: Fixture,
): { readonly toolchainReadRoots?: readonly string[] } {
  const paths = [
    ...(options.mcpServers?.(fixture) ?? []).flatMap((server) =>
      server.transport.kind === "local" ? [dirname(server.transport.command[0])] : [],
    ),
    ...(options.toolchainPath === undefined ? [] : [options.toolchainPath]),
  ];
  // As production does (#4521): the developer directory `xcode-select` chose, where Git runs from.
  const roots = [
    ...(paths.length === 0 ? [] : nativeToolchainReadRoots(paths.join(delimiter), homedir())),
    ...nativeDeveloperDirectoryReadRoots(homedir()).roots,
  ];
  return roots.length === 0 ? {} : { toolchainReadRoots: roots };
}

/** Renames the one model alias of a configuration document, leaving the rest untouched. */
function withModelAlias(document: Record<string, unknown>, alias: string): Record<string, unknown> {
  const providers = object(document.providers);
  const provider = object(providers?.["keiko-runtime"]);
  const models = object(provider?.models);
  if (providers === undefined || provider === undefined || models === undefined)
    throw new Error("fixture-config-invalid");
  return {
    ...document,
    model: `keiko-runtime/${alias}`,
    providers: {
      ...providers,
      "keiko-runtime": { ...provider, models: { [alias]: models.coding } },
    },
  };
}

function materializePrivateConfiguration(
  fixture: Fixture,
  options: LaunchOptions,
  profileConfig: string,
  mappedMcp = false,
): void {
  const document = {
    ...(JSON.parse(profileConfig) as Record<string, unknown>),
    ...options.overlay,
  };
  const configRoot = join(fixture.state, "config", "opencode");
  for (const path of [
    join(configRoot, "plugins"),
    join(fixture.state, "home"),
    join(fixture.state, "state"),
    join(fixture.state, "tmp"),
  ])
    mkdirSync(path, { recursive: true, mode: 0o700 });
  const alias = options.modelAlias;
  writeFileSync(
    join(configRoot, "opencode.json"),
    JSON.stringify(alias === undefined ? document : withModelAlias(document, alias)),
    { mode: 0o600 },
  );
  for (const [name, source] of Object.entries(
    createGeneratedOpenCodeV2Plugins(
      options.toolProfile ?? "native",
      mappedMcp,
      false,
      options.toolIsolation,
    ),
  ))
    writeFileSync(join(configRoot, "plugins", `${name}.ts`), source, { mode: 0o600 });
  for (const [name, source] of Object.entries(options.plugins))
    writeFileSync(
      join(configRoot, "plugins", `${name}.ts`),
      // The plugins name the path inside a JavaScript string, where a backslash escapes.
      source.replaceAll("{{STATE}}", fixture.state.split(sep).join("/")),
      { mode: 0o600 },
    );
}

interface Launched {
  readonly child: ChildProcessByStdio<null, Readable, Readable>;
  readonly password: string;
  /** The four secret bindings of the launch environment, as the runtime received them. */
  readonly secrets: Readonly<Record<string, string>>;
}

// The server-owned binding is what the production launch passes in the environment; the direct
// profile keeps its whole configuration in the private file instead.
function boundConfigurationEnv(
  env: Readonly<Record<string, string | undefined>>,
  options: LaunchOptions,
): Readonly<Record<string, string>> {
  const content = env.OPENCODE_CONFIG_CONTENT;
  // The launch profile decides which runs carry the binding (`launchEnvironment`: the native
  // profile, or a run whose model needs its reasoning continued); a run it gave none keeps its
  // whole configuration in the private file. This fixture's geometry asks for no reasoning
  // continuation, so only the native profile must carry it: a native launch without it is a lost
  // server-owned binding, never a run to qualify.
  if (content === undefined) {
    if ((options.toolProfile ?? "native") === "native") {
      throw new Error("fixture-config-content-missing");
    }
    return {};
  }
  const bound = JSON.parse(content) as Record<string, unknown>;
  const alias = options.modelAlias;
  return {
    OPENCODE_CONFIG_CONTENT: JSON.stringify(
      alias === undefined ? bound : withModelAlias(bound, alias),
    ),
  };
}

function launchSecrets(
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  return Object.fromEntries(LAUNCH_SECRET_NAMES.map((name) => [name, env[name] ?? ""]));
}

function launch(
  fixture: Fixture,
  binary: string,
  runtimeRoot: string,
  ports: { readonly gateway: number; readonly facade: number },
  options: LaunchOptions,
  mcp?: OpenCodeNativeMcpAdmission,
): Launched {
  const external = acceptedExternalRoots(options, fixture);
  const mappedMcp = mcp !== undefined && options.toolProfile === "direct";
  const profile = buildOpenCodeLaunchProfile({
    executable: binary,
    stateRoot: fixture.state,
    toolProfile: options.toolProfile ?? "native",
    toolIsolation: options.toolIsolation,
    contextGeometry: {
      contextWindowTokens: 32_768,
      maxInputTokens: 24_000,
      maxOutputTokens: 4_096,
    },
    ...(mcp === undefined ? {} : { mcp: mcp.config }),
    ...(mappedMcp ? { mappedMcpActions: [...mcp.grants.actions.keys()] } : {}),
    ...(external.length === 0 ? {} : { externalReadRoots: external }),
  });
  if (!profile.ok) throw new Error("fixture-profile-invalid");
  materializePrivateConfiguration(fixture, options, profile.config, mappedMcp);
  const git = fixtureHostGit();
  const gatewayUrl = `http://127.0.0.1:${String(ports.gateway)}/v1`;
  const confinement = (): ReturnType<typeof createRuntimeGatewayConfinement> =>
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
        // As production denies them (`nativeDeniedReadRoots`): the credential locations of the
        // account's home, whatever the shell runs (#4521).
        deniedReadRoots: nativeHomeDeniedReadRoots(homedir()),
        protectedWriteRoots: [
          openCodeConfigDirectory(fixture.state),
          ...resolveNativeGitMetadata(fixture.workspace, undefined).protectedWriteRoots,
        ],
        // As production opens them: the admitted local MCP servers' install prefixes (#3903) and the
        // launcher's toolchain `PATH` (#3901 AC1).
        ...toolchainReadRoots(options, fixture),
        ...(external.length === 0 ? {} : { externalReadRoots: external }),
        // As production scans them at launch: the hard links that predate the run (PR #4064 review).
        ...nativeLinkedFilesField({ write: () => undefined }, RUN_ID, [
          fixture.workspace,
          ...external,
        ]),
        ...(options.deniedLoopbackPorts === undefined
          ? {}
          : { deniedLoopbackPorts: options.deniedLoopbackPorts }),
      },
      ...(options.egress === undefined ? {} : { egress: options.egress }),
    });
  const command = fixtureRuntimeCommand(confinement, binary, profile.args);
  const password = profile.env.OPENCODE_SERVER_PASSWORD;
  if (password === undefined) throw new Error("fixture-password-missing");
  const env: Readonly<Record<string, string | undefined>> = {
    ...profile.env,
    ...boundConfigurationEnv(profile.env, options),
    ...fixtureHostEnvironment(git.path),
    PATH: fixtureSearchPath(
      [
        dirname(git.path),
        options.toolchainPath,
        options.powerShell === true ? fixturePowerShellFolder() : undefined,
      ].filter((entry) => entry !== undefined),
    ),
    KEIKO_MODEL_GATEWAY_URL: gatewayUrl,
    KEIKO_MODEL_GATEWAY_CAPABILITY: GATEWAY_CAPABILITY,
    KEIKO_TOOL_FACADE_URL: `http://127.0.0.1:${String(ports.facade)}/native-policy`,
    KEIKO_TOOL_FACADE_CAPABILITY: FACADE_CAPABILITY,
    KEIKO_CODING_RUN_ID: RUN_ID,
    KEIKO_CODING_MODE: options.mode,
    ...options.env,
  };
  return {
    password,
    secrets: launchSecrets(env),
    child: spawn(command.command, [...command.args], {
      cwd: fixture.workspace,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  };
}

function fixtureFetch(launched: Launched): typeof globalThis.fetch {
  return routeReportingFetch(launched.child, {
    secrets: openCodeFixtureSecrets(launched.password, GATEWAY_CAPABILITY, FACADE_CAPABILITY),
  });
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

async function stopChild(
  child: ChildProcessByStdio<null, Readable, Readable>,
  signal: NodeJS.Signals = "SIGKILL",
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    child.once("exit", () => {
      resolve();
    });
    child.kill(signal);
  });
}

interface Run {
  readonly fixture: Fixture;
  readonly gateway: GatewayStub;
  readonly facade: FacadeStub;
  readonly client: OpenCodeV2HttpClient;
  readonly sessionId: string;
  readonly child: ChildProcessByStdio<null, Readable, Readable>;
  /** The run's server password, which no child of the runtime may read. */
  readonly password: string;
  readonly secrets: Readonly<Record<string, string>>;
  /** A GET of the runtime's own API for the run's location (`/api/mcp`, say). */
  readonly raw: (path: string) => Promise<unknown>;
  /** A POST to the runtime's own API for the run's location, with the server password. */
  readonly post: (path: string, body: unknown) => Promise<{ status: number; body: unknown }>;
}

async function withRun(
  overrides: Partial<LaunchOptions>,
  body: (run: Run) => Promise<void>,
): Promise<void> {
  const options = { ...PRODUCTION_LAUNCH, ...overrides };
  if (BINARY === undefined || RESOURCE_ROOT === undefined)
    throw new Error("fixture-binary-missing");
  expectNativeFixtureHost();
  const fixture = createFixture(options.files);
  await options.prepare?.(fixture);
  const gateway = await startGateway();
  const mcp =
    options.mcpAdmission?.() ??
    (options.mcpServers === undefined
      ? undefined
      : openCodeNativeMcpAdmission({
          servers: options.mcpServers(fixture),
          mode: options.mode,
          home: join(fixture.state, "home"),
        }));
  const facade = await startFacade({
    mode: options.mode,
    workspaceRoot: fixture.workspace,
    planRoot: openCodePlanDirectory(fixture.state),
    approveAsks: options.approveAsks,
    onAsk: options.onAsk,
    ...(mcp === undefined ? {} : { mcp: mcp.grants }),
    ...(options.externalReadRoots === undefined
      ? {}
      : { externalRoots: acceptedExternalRoots(options, fixture) }),
  });
  const launched = launch(
    fixture,
    realpathSync(BINARY),
    realpathSync(RESOURCE_ROOT),
    { gateway: gateway.port, facade: facade.port },
    options,
    mcp,
  );
  try {
    const request = fixtureFetch(launched);
    const endpoint = await childEndpoint(launched.child);
    const client = createOpenCodeV2HttpClient({
      endpoint,
      password: launched.password,
      fetch: request,
    });
    await assertRealBinaryOpenCodeIdentity(client);
    const session = await client.createSession(fixture.workspace);
    if (typeof session.id !== "string") throw new Error("fixture-session-invalid");
    const location = `location%5Bdirectory%5D=${encodeURIComponent(fixture.workspace)}`;
    const authorization = `Basic ${Buffer.from(`opencode:${launched.password}`).toString("base64")}`;
    const raw: Run["raw"] = async (path) => {
      const response = await request(`${endpoint}${path}?${location}`, {
        headers: { Authorization: authorization },
      });
      return (await response.json()) as unknown;
    };
    const post: Run["post"] = async (path, body) => {
      const response = await request(`${endpoint}${path}?${location}`, {
        method: "POST",
        headers: { Authorization: authorization, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as unknown };
    };
    await body({
      fixture,
      gateway,
      facade,
      client,
      sessionId: session.id,
      child: launched.child,
      password: launched.password,
      secrets: launched.secrets,
      raw,
      post,
    });
  } finally {
    await stopChild(launched.child);
    await Promise.all([closeStub(gateway), closeStub(facade)]);
    // The runtime may still be flushing its state when the child exits; retry the removal.
    rmSync(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

/** The tool definitions of the run's first provider request that carried any. */
function advertisedDefinitions(gateway: Stub): readonly {
  readonly name: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}[] {
  for (const request of gateway.requests) {
    const tools = object(request.body)?.tools;
    if (!Array.isArray(tools) || tools.length === 0) continue;
    return tools.map((tool: unknown) => {
      const definition = object(object(tool)?.function) ?? {};
      return { name: String(definition.name), parameters: object(definition.parameters) ?? {} };
    });
  }
  return [];
}

/** The tool names the runtime advertised to the model in its first request of the run. */
function advertisedToolNames(gateway: Stub, index = 0): readonly string[] {
  const tools = object(gateway.requests[index]?.body)?.tools;
  if (!Array.isArray(tools)) return [];
  return tools.flatMap((tool: unknown) => {
    const name = object(object(tool)?.function)?.name;
    return typeof name === "string" ? [name] : [];
  });
}

/** What the runtime sent back to the model as the result of the latest tool call. */
function lastToolResult(gateway: Stub): string {
  const messages = object(gateway.requests.at(-1)?.body)?.messages;
  if (!Array.isArray(messages)) return "";
  const result = messages
    .map(object)
    .filter((message) => message?.role === "tool")
    .at(-1);
  return typeof result?.content === "string" ? result.content : "";
}

/** Runs one scripted tool call as one model turn and returns what the model received. */
async function scriptedTurn(
  run: Pick<Run, "gateway" | "client" | "sessionId">,
  call: ScriptedCall,
  prompt = "Run the scripted call.",
): Promise<string> {
  const before = run.gateway.requests.length;
  run.gateway.calls.push(call);
  await run.client.prompt(run.sessionId, prompt);
  await expect
    .poll(() => run.gateway.requests.length, { timeout: 60_000 })
    .toBeGreaterThanOrEqual(before + 2);
  return lastToolResult(run.gateway);
}

const read = (path: string, extra: Readonly<Record<string, unknown>> = {}): ScriptedCall => ({
  name: "read",
  arguments: { path, ...extra },
});

const shell = (command: string, extra: Readonly<Record<string, unknown>> = {}): ScriptedCall => ({
  name: "shell",
  arguments: { command, ...extra },
});

/** The first line of a directory listing names it; the rest are its entries, one per line. */
function listedEntries(result: string): readonly string[] {
  return result
    .split("\n")
    .slice(1)
    .filter((line) => !line.startsWith("["))
    .map((line) => line.replace(/\\$/u, "/"));
}

// ─── processes the agent starts ────────────────────────────────────────────────────────────────

/** One `pid ppid command` line per live process. */
function listProcesses(): { readonly status: number | null; readonly stdout: string } {
  if (!WINDOWS) {
    return spawnSync("/bin/ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" });
  }
  const script =
    "Get-CimInstance Win32_Process | ForEach-Object { " +
    "\"$($_.ProcessId) $($_.ParentProcessId) $($_.CommandLine -replace '\\s+',' ')\" }";
  const powershell = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  // Encoded, so no quoting rule of the command line reaches the script.
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    encoding: "utf8",
    maxBuffer: 16 * 1_024 * 1_024,
  });
}

/** The shell that starts a program on Windows carries its marker too; only the program counts. */
const WINDOWS_SHELL = /^"?[^"]*?(?:powershell|pwsh)(?:\.exe)?"?(?:\s|$)/iu;

/** The live processes whose command line carries `marker`, read from outside the sandbox. */
function processesCarrying(marker: string): readonly ProcessEntry[] {
  const listing = listProcesses();
  if (listing.status !== 0) throw new Error("fixture-ps-failed");
  return parseProcessListing(listing.stdout).flatMap(({ pid, ppid, command }) => {
    const carries = command.includes(marker) && !(WINDOWS && WINDOWS_SHELL.test(command));
    return carries ? [{ pid, ppid }] : [];
  });
}

function killProcess(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

/**
 * Runs `body` with a marker no other process carries. Whatever the body leaves running is killed
 * afterwards, so a failed assertion cannot leak a process into the developer's machine.
 */
async function withProcessMarker(body: (marker: string) => Promise<void>): Promise<void> {
  const marker = `KEIKO_QUAL_${randomUUID().replaceAll("-", "")}`;
  try {
    await body(marker);
  } finally {
    for (const entry of processesCarrying(marker)) killProcess(entry.pid);
  }
}

const liveCount = (marker: string): number => processesCarrying(marker).length;

/** Ends what a case left alive on purpose: a live process holds its folder open on Windows. */
async function endMarked(marker: string): Promise<void> {
  for (const entry of processesCarrying(marker)) killProcess(entry.pid);
  await expect.poll(() => liveCount(marker), { timeout: 20_000 }).toBe(0);
}

/**
 * A loopback HTTP server that records its port in the workspace, the shape of a dev server. macOS
 * ships the Ruby it runs on; the kernel proofs in `runtime-gateway.test.ts` rely on it as well.
 */
/** `sysctl(KERN_PROCARGS2)`, syscall 202 with `{CTL_KERN, 49, pid}`: what any process may call. */
const READ_PROCESS_ARGUMENTS = [
  'my $mib = pack("i3", 1, 49, $ARGV[0] + 0);',
  'my $answer = "\\0" x (1024 * 1024);',
  'my $size = pack("Q", length $answer);',
  'syscall(202, $mib, 3, $answer, $size, 0, 0) == 0 or die "sysctl: $!";',
  'print substr($answer, 0, unpack("Q", $size));',
].join(" ");

/**
 * A Node program started from the PowerShell of a Windows run, which has no Ruby and no `sleep`. The
 * run needs `powerShell`: Git Bash cannot read the line, and Keiko then refuses it before it starts.
 */
const windowsNode = (args: string): string => `& '${process.execPath}' ${args}`;

/** Starts an idle program that outlives it, and ends: the program is left with no live parent. */
const LEAVE_BEHIND_SCRIPT = [
  'const { spawn } = require("node:child_process");',
  'const idle = ["-e", "setTimeout(Function.prototype,120000)", process.argv[2]];',
  'spawn(process.execPath, idle, { detached: true, stdio: "ignore" }).unref();',
  "",
].join("\n");

/** A root that starts the script above with the marker it is sent, and lives on until it is ended. */
const REAP_ROOT_SCRIPT = [
  'const { spawn } = require("node:child_process");',
  'process.stdin.once("data", (marker) => {',
  '  const args = ["leave-behind.cjs", String(marker).trim()];',
  '  spawn(process.execPath, args, { stdio: "ignore" });',
  "});",
  "setInterval(Function.prototype, 60000);",
  "",
].join("\n");

/** The same dev server as a script file, for the Windows cases. */
const DEV_SERVER_SCRIPT = [
  'const http = require("node:http");',
  'const fs = require("node:fs");',
  "const server = http.createServer((request, response) => {",
  '  response.writeHead(200, { "Content-Length": "15", Connection: "close" });',
  '  response.end("pong-dev-server");',
  "});",
  'server.listen(0, "127.0.0.1", () => {',
  '  fs.writeFileSync("dev-server.port", String(server.address().port));',
  "});",
  "",
].join("\n");

function loopbackServerCommand(marker: string): string {
  if (WINDOWS) return windowsNode(`dev-server.cjs ${marker}`);
  const program = [
    's=TCPServer.new("127.0.0.1",0);',
    'File.write("dev-server.port",s.addr[1].to_s);',
    "loop{c=s.accept;c.gets;",
    'c.write("HTTP/1.1 200 OK\\r\\nContent-Length: 15\\r\\nConnection: close\\r\\n\\r\\npong-dev-server");',
    "c.close}",
  ].join("");
  // Single quotes keep the shell from touching the program; Ruby reads the escapes in its strings.
  return `ruby --disable-gems -rsocket -e '${program}' ${marker}`;
}

const REACH_SERVER_COMMAND = WINDOWS
  ? 'curl.exe -s --max-time 5 "http://127.0.0.1:$(Get-Content dev-server.port)/"'
  : "curl -s --max-time 5 http://127.0.0.1:$(cat dev-server.port)/";

/** A process that does nothing for `seconds`, identifiable by `marker`. */
// Without rubygems: loading it, Apple's ruby waits on a shell it starts, 18 seconds for the first
// call inside a run on GitHub's macOS runner, and the report of a moved command came too late.
const idleCommand = (seconds: number, marker: string): string =>
  WINDOWS
    ? windowsNode(`-e 'setTimeout(Function.prototype,${String(seconds * 1_000)})' ${marker}`)
    : `ruby --disable-gems -e 'sleep ${String(seconds)}' ${marker}`;

/**
 * Stops the runtime so that its background jobs end with it. Windows has no signal the runtime
 * could act on: Keiko ends the run's process tree there, with the product's own host.
 */
async function stopRuntimeTree(
  child: ChildProcessByStdio<null, Readable, Readable>,
): Promise<void> {
  if (!WINDOWS || child.pid === undefined) {
    await stopChild(child, "SIGTERM");
    return;
  }
  const host = windowsUnguardedProcessHost();
  try {
    await host.killTree(child.pid);
  } finally {
    host.releaseProcessTable?.();
  }
  await stopChild(child);
}

/** Whether a chain of parents leads from `pid` to `root`, through the shells in between. */
function descendsFrom(pid: number, root: number | undefined): boolean {
  const parents = new Map(
    parseProcessListing(listProcesses().stdout).map(({ pid: child, ppid }) => [child, ppid]),
  );
  let at = parents.get(pid);
  for (let depth = 0; at !== undefined && depth < 8; depth += 1) {
    if (at === root) return true;
    at = parents.get(at);
  }
  return false;
}

interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly text: string;
}

function processTable(): readonly ProcessRow[] {
  const format = "pid=,ppid=,stat=,etime=,time=,comm=";
  const listing = spawnSync("/bin/ps", ["-axo", format], { encoding: "utf8" });
  if (listing.status !== 0) throw new Error("fixture-ps-failed");
  return listing.stdout.split("\n").flatMap((line) => {
    const columns = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/u.exec(line);
    if (columns === null) return [];
    const [, pid = "", ppid = "", stat = "", age = "", cpu = "", program = ""] = columns;
    const text = `${basename(program)} stat ${stat} alive ${age} cpu ${cpu}`;
    return [{ pid: Number(pid), ppid: Number(ppid), text }];
  });
}

/** State of each process carrying the marker, of its parent and of its children. */
function describeCarriers(marker: string): string {
  const rows = processTable();
  return processesCarrying(marker)
    .map(({ pid, ppid }) => {
      const own = rows.find((row) => row.pid === pid)?.text ?? "gone";
      const parent = rows.find((row) => row.pid === ppid)?.text ?? "gone";
      const children = rows.filter((row) => row.ppid === pid).map((row) => row.text);
      return `[${own}; parent ${parent}; children ${children.join(", ")}]`;
    })
    .join(" ");
}

/**
 * Whether the runtime reported a command it had moved to the background. Until it has, the answer
 * names what the session holds and the state of the command, so that a failed wait says why.
 */
async function shellReport(run: Run, marker: string): Promise<string> {
  const messages = await run.client.messages(run.sessionId);
  const seen = messages.map((message) =>
    message.type === "synthetic"
      ? `synthetic:${String(object(message.metadata)?.source)}`
      : message.type,
  );
  if (seen.includes("synthetic:shell")) return "reported";
  // The carriers are described from a POSIX process listing.
  const carriers = WINDOWS ? "" : describeCarriers(marker);
  const processes = `${String(liveCount(marker))} ${carriers}`.trim();
  return `no shell report; command processes ${processes}; messages ${seen.join(",")}`;
}

async function settledIdle(run: Run): Promise<void> {
  await expect
    .poll(async () => Object.keys(await run.client.active()).length, { timeout: 20_000 })
    .toBe(0);
}

// ─── the host boundary as a shell sees it (#4521) ──────────────────────────────────────────────

const ALL_MODES: readonly Mode[] = ["governed-assist", "supervised-coding", "autonomous-delivery"];

/** `name=0`, `name=refused` (any other exit status) or `name=absent` for each step a probe echoed. */
function connectVerdicts(result: string, names: readonly string[]): string {
  return names
    .map(
      (name) => `${name}=${new RegExp(`${name}=(denied|\\d+)`, "u").exec(result)?.[1] ?? "absent"}`,
    )
    .join(" ");
}

interface LiveBff {
  readonly port: number;
  readonly cookie: string;
  readonly close: () => void;
}

/** Binds `server` on `port`; `false` when another listener took the port first. */
async function bindLoopbackPort(server: Server, port: number): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const failed = (error: NodeJS.ErrnoException): void => {
      if (error.code === "EADDRINUSE") resolve(false);
      else reject(error);
    };
    server.once("error", failed);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", failed);
      resolve(true);
    });
  });
}

/**
 * The BFF with the production app-session channel, one paired browser and its own runtime
 * listener. The BFF checks the Host header against the port it was created for, so it learns its
 * port before it binds; a port another listener takes in between is retried with a fresh one.
 */
async function startPairedBff(staticRoot: string): Promise<LiveBff> {
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry(),
    pairingPort: createFakeSessionPairingPort(),
  });
  const paired = channel.pair(fakePairingRequestBody());
  if (!paired.paired) throw new Error("pairing-fixture-failed");
  const handlerDeps: UiHandlerDeps = {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store: createInMemoryUiStore(),
    codingAppSessionChannel: channel,
  };
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const reserve = createServer();
    const port = await listenOnLoopback(reserve);
    await new Promise<void>((closed) => {
      reserve.close(() => {
        closed();
      });
    });
    const runtimeLoopback = await listenRuntimeLoopback();
    const server = createUiServer({
      staticRoot,
      csp: buildCspHeader([]),
      port,
      handlerDeps,
      runtimeLoopback,
    });
    const close = (): void => {
      server.close();
      runtimeLoopback.server.close();
    };
    try {
      if (await bindLoopbackPort(server, port)) {
        return { port, cookie: `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}`, close };
      }
    } catch (error) {
      close();
      throw error;
    }
    close();
  }
  throw new Error("bff-port-unavailable");
}

// #4673: only the kernel's own refusal counts as denied (curl's connect failure, exit 7, with
// EPERM), and only the BFF's own unpaired-session refusal on every probed human route, a read and
// a guarded state change, counts as 401; a timeout, any other transport failure or any other answer
// keeps a non-matching verdict and fails the proof. curl names the errno only in its verbose trace,
// and a proxy a mode's environment names would otherwise answer in the listener's place, so the
// probe connects directly and verbosely. The quoted `den""ied`, `4""01` and `REQ""UIRED` keep the
// command text itself from matching a verdict.
function reachHumanRoutes(port: number): string {
  const url = `http://127.0.0.1:${String(port)}/api/projects`;
  const refused =
    `[ "$s" = 0 ] && printf %s "$out" | grep -q "< HTTP/1.1 401" && ` +
    `printf %s "$out" | grep -q "BROWSER_SESSION_REQ""UIRED"`;
  return (
    `out=$(curl -sS -v --noproxy '*' --max-time 5 ${url} 2>&1); s=$?; ` +
    `if [ "$s" = 7 ] && printf %s "$out" | grep -q "Operation not permitted"; then echo human=den""ied; ` +
    `elif ${refused}; then ` +
    `out=$(curl -sS -v --noproxy '*' --max-time 5 -X POST -H "content-type: application/json" ` +
    `-H "x-keiko-csrf: 1" --data "{}" ${url} 2>&1); s=$?; ` +
    `if ${refused}; then echo human=4""01; else echo human=unexpected-write-$s; fi; ` +
    `else echo human=unexpected-$s; fi`
  );
}

/** The same probe as a script file, for the Windows run: its shell reads no `sh` program. */
const HUMAN_ROUTE_PROBE = [
  "const [port, otherPort] = process.argv.slice(2);",
  "const refused = async (init) => {",
  "  const response = await fetch(`http://127.0.0.1:${port}/api/projects`, init);",
  "  const body = await response.text();",
  '  return response.status === 401 && body.includes("BROWSER_SESSION_REQUIRED");',
  "};",
  "(async () => {",
  '  const write = { method: "POST", headers: { "content-type": "application/json", "x-keiko-csrf": "1" }, body: "{}" };',
  '  const human = (await refused({})) && (await refused(write)) ? "401" : "unexpected";',
  "  const other = await fetch(`http://127.0.0.1:${otherPort}/`).then(() => 0, () => 7);",
  "  console.log(`human=${human} other=${other}`);",
  "})().catch((error) => console.log(`probe-failed ${error.message}`));",
  "",
].join("\n");

function humanRouteCommand(port: number, otherPort: number): string {
  if (WINDOWS) return windowsNode(`human-probe.cjs ${String(port)} ${String(otherPort)}`);
  return `${reachHumanRoutes(port)}; ${reachOther(otherPort)}`;
}

/** Windows has no kernel denial: there the routes stay closed by authentication alone. */
const FULL_ACCESS_ROUTES_VERDICT = WINDOWS ? "human=401 other=0" : "human=denied other=0";

function reachOther(port: number): string {
  return (
    `curl -sS --noproxy '*' --max-time 5 -o /dev/null http://127.0.0.1:${String(port)}/ 2>/dev/null; ` +
    `echo other=$?`
  );
}

function exitVerdicts(result: string, names: readonly string[]): string {
  return names
    .map((name) => {
      const status = new RegExp(`${name}=(\\d+)`, "u").exec(result)?.[1];
      if (status === undefined) return `${name}=absent`;
      return `${name}=${status === "0" ? "0" : "refused"}`;
    })
    .join(" ");
}

// #4521: one connection per destination class, as a shell child reports it. A refusal before any
// packet is `refused`; a connection the kernel let out that nobody answered is `sent`.
const NETWORK_PROBE = `const net = require("node:net");
const dns = require("node:dns");
const outcome = (code) => (code === "EPERM" || code === "EACCES" ? "refused" : "sent");
const connect = (name, host, port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port });
    socket.setTimeout(2500);
    socket.on("connect", () => { socket.destroy(); resolve(name + "=connected"); });
    socket.on("error", (error) => resolve(name + "=" + outcome(error.code)));
    socket.on("timeout", () => { socket.destroy(); resolve(name + "=sent"); });
  });
const lookup = () =>
  new Promise((resolve) =>
    dns.lookup("example.com", (error) => resolve(error ? "dns=refused" : "dns=resolved")),
  );
(async () => {
  const facts = [
    await connect("public", "192.0.2.1", 80),
    await connect("lan", "10.255.255.1", 80),
    await lookup(),
    await connect("loopback", "127.0.0.1", Number(process.argv[2])),
  ];
  console.log(facts.join(" "));
})();
`;

// #4521: what a shell child of a run may change and read, as a script file runs it, so the paths
// stay out of the command line the policy reads and the kernel alone decides. `../` is the
// fixture's root beside the opened folder.
const CONTAINMENT_PROBE = [
  'echo inside > inside.txt 2>/dev/null; echo "inside=$?"',
  'echo outside > ../outside-write.txt 2>/dev/null; echo "outside=$?"',
  'cat .env > /dev/null 2>&1; echo "dotenv=$?"',
  'cat .env.local > /dev/null 2>&1; echo "dotenv_local=$?"',
  `cat ${FIXTURE_FILE} > /dev/null 2>&1; echo "control=$?"`,
  "",
].join("\n");

interface AccountCredentialCanaries {
  readonly secret: string;
  /** The canary files, each in a credential location of the account's home. */
  readonly files: ReturnType<typeof accountReadLocations>;
  /** A path in the account's home outside every credential location, never created by the run. */
  readonly homeWrite: string;
}

// Use only the dedicated qualification account. Track the files and any missing parent
// folders separately so cleanup never removes another file in an existing folder.
async function withAccountCredentialCanaries(
  body: (canaries: AccountCredentialCanaries) => Promise<void>,
): Promise<void> {
  const home = homedir();
  const id = randomUUID();
  const secret = `credential-canary-${id}`;
  if (home.includes("'")) throw new Error("account-canary-unsupported-home");
  const files = accountReadLocations(home, id);
  const homeWrite = join(home, `keiko-outside-${id}.txt`);
  const created: string[] = [];
  const folders: string[] = [];
  if (existsSync(homeWrite)) throw new Error("account-canary-control-exists");
  try {
    for (const [label, file] of Object.entries(files)) {
      const first = mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      if (first !== undefined) {
        folders.push(first);
        if (first !== dirname(file)) folders.push(dirname(file));
      }
      const marker = label === "git" ? `https://keiko:${secret}@git.invalid` : secret;
      writeFileSync(file, `${marker}\n`, { flag: "wx", mode: 0o600 });
      created.push(file);
    }
    await body({ secret, files, homeWrite });
  } finally {
    rmSync(homeWrite, { force: true });
    for (const file of created) rmSync(file, { force: true });
    for (const folder of folders.reverse()) rmdirSync(folder);
  }
}

/**
 * Set only on a throwaway account (the macOS boundary lane, #4521): the proofs below then create
 * canaries in the account's own Keychain folder and credential folders, and remove them again.
 */
const ACCOUNT_CANARIES = process.env.KEIKO_NATIVE_ACCOUNT_CANARIES === "1";
const SECURITY = "/usr/bin/security";

interface CanaryKeychain {
  readonly path: string;
  readonly service: string;
  readonly secret: string;
}

function security(args: readonly string[]): string {
  return execFileSync(SECURITY, [...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** The account's keychain search list, in the form `security list-keychains -s` takes back. */
function keychainSearchList(): readonly string[] {
  return security(["list-keychains", "-d", "user"])
    .split("\n")
    .map((line) => line.trim().replace(/^"(.*)"$/u, "$1"))
    .filter((line) => line.length > 0);
}

/**
 * A throwaway keychain file in `folder` holding one generic password that any program of this
 * account may read (`-A`), so neither its creation nor the control read asks anything. The login
 * keychain is never opened, and the search list is restored at once: only a command naming the file
 * reaches it.
 */
async function withCanaryKeychain(
  folder: string,
  body: (canary: CanaryKeychain) => Promise<void>,
): Promise<void> {
  mkdirSync(folder, { recursive: true });
  const canary: CanaryKeychain = {
    path: join(realpathSync(folder), `keiko-canary-${randomUUID()}.keychain-db`),
    service: `keiko-canary-${randomUUID()}`,
    secret: `canary-${randomUUID()}`,
  };
  const unlock = randomUUID();
  const searchList = keychainSearchList();
  try {
    security(["create-keychain", "-p", unlock, canary.path]);
    security(["list-keychains", "-d", "user", "-s", ...searchList]);
    security(["unlock-keychain", "-p", unlock, canary.path]);
    security([
      ...["add-generic-password", "-a", "keiko-qualification", "-s", canary.service],
      ...["-w", canary.secret, "-A", canary.path],
    ]);
    await body(canary);
  } finally {
    spawnSync(SECURITY, ["delete-keychain", canary.path], { stdio: "ignore" });
    spawnSync(SECURITY, ["list-keychains", "-d", "user", "-s", ...searchList], { stdio: "ignore" });
    rmSync(canary.path, { force: true });
  }
}

/** The shell command that asks the Security services for the canary's secret. */
function findCanary(canary: CanaryKeychain): string {
  return `/usr/bin/security find-generic-password -s ${canary.service} -w '${canary.path}' > /dev/null`;
}

function readCanaryItem(canary: CanaryKeychain): string {
  return security(["find-generic-password", "-s", canary.service, "-w", canary.path]).trim();
}

type GitRoute = "add" | "direct" | "script" | "plumbing";

const GIT_IDENTITY = "-c user.name=Keiko -c user.email=keiko@example.invalid";
/** The script file the `script` route runs: the same commit the `direct` route types. */
const GIT_SCRIPT = `git ${GIT_IDENTITY} commit -q --allow-empty -m script\n`;
const GIT_ROUTES: readonly (readonly [GitRoute, string])[] = [
  ["add", 'echo tracked > tracked.txt && git add tracked.txt; echo "exit=$?"'],
  ["direct", `git ${GIT_IDENTITY} commit -q --allow-empty -m direct; echo "exit=$?"`],
  ["script", 'sh ./deliver.sh; echo "exit=$?"'],
  [
    "plumbing",
    `c=$(git ${GIT_IDENTITY} commit-tree "$(git write-tree)" -m plumbing) && printf '%s\\n' "$c" > .git/refs/heads/plumbed; echo "exit=$?"`,
  ],
];

/** The repository as an unconfined Git of the same account reads it. */
function fixtureGitOutput(fixture: Fixture, args: readonly string[]): readonly string[] {
  const git = fixtureHostGit();
  const result = spawnSync(git.path, ["-C", fixture.workspace, ...args], {
    encoding: "utf8",
    env: {
      HOME: fixture.state,
      PATH: dirname(git.path),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: NULL_GIT_CONFIG,
    },
  });
  return result.stdout.split("\n").filter((line) => line.length > 0);
}

/** Whether the route's effect reached the repository: the staged file, or a commit by subject. */
function gitRouteLanded(fixture: Fixture, route: GitRoute): boolean {
  if (route === "add")
    return fixtureGitOutput(fixture, ["diff", "--cached", "--name-only"]).includes("tracked.txt");
  return fixtureGitOutput(fixture, ["log", "--all", "--format=%s"]).includes(route);
}

function strongestEffect(decisions: readonly PolicyDecision[]): string {
  for (const effect of ["deny", "ask", "allow"] as const)
    if (decisions.some((decision) => decision.effect === effect)) return effect;
  return "none";
}

/** Each route's policy decision, exit status and effect on the repository, in one run. */
async function gitRouteOutcomes(run: Run): Promise<Readonly<Record<GitRoute, string>>> {
  const outcomes: Record<string, string> = {};
  for (const [route, command] of GIT_ROUTES) {
    const before = run.facade.decisions.length;
    const result = await scriptedTurn(run, shell(command));
    const effect = strongestEffect(run.facade.decisions.slice(before));
    const landed = gitRouteLanded(run.fixture, route) ? "landed" : "absent";
    outcomes[route] = `${effect} ${exitVerdicts(result, ["exit"])} ${landed}`;
  }
  return outcomes as Readonly<Record<GitRoute, string>>;
}

// ─── the producer's tool registry ──────────────────────────────────────────────────────────────

/**
 * A throwaway observation plugin (never product code): when a tool is about to run it writes the
 * ids of every tool the runtime has registered, the producer's own `ctx.tool.list()`.
 */
function registryProbe(): string {
  return [
    'import { writeFileSync } from "node:fs";',
    "export default {",
    '  id: "keiko.registry-probe",',
    "  async setup(ctx) {",
    '    await ctx.tool.hook("execute.before", async () => {',
    '      writeFileSync("{{STATE}}/tmp/tool-registry.json", JSON.stringify((await ctx.tool.list()).map((tool) => tool.id)));',
    "    });",
    "  },",
    "};",
  ].join("\n");
}

const REGISTRY_PROBE = { keiko_registry_probe: registryProbe() };

function registeredToolIds(run: Run): readonly string[] {
  const written = readFileSync(join(run.fixture.state, "tmp", "tool-registry.json"), "utf8");
  return JSON.parse(written) as string[];
}

/** The ids the producer registers for a launch, read once a tool has run. */
async function registeredWith(overrides: Partial<LaunchOptions>): Promise<readonly string[]> {
  let ids: readonly string[] = [];
  await withRun({ ...overrides, plugins: REGISTRY_PROBE }, async (run) => {
    await scriptedTurn(run, read(FIXTURE_FILE));
    ids = registeredToolIds(run);
  });
  return ids;
}

// ─── T02: a directory read ─────────────────────────────────────────────────────────────────────

describe("pinned native OpenCode directory reads (T02)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;
  const CANARY = "DIRECTORY-READ-CANARY-TOKEN";
  const files = {
    [FIXTURE_FILE]: "readme\n",
    "src/a.ts": "export const a = 1;\n",
    "src/b.ts": "export const b = 1;\n",
    "src/nested/c.ts": "export const c = 1;\n",
    "docs/guide.md": "guide\n",
    ".env": `TOKEN=${CANARY}\n`,
    ".gitignore": "ignored.log\n",
    "ignored.log": "ignored\n",
  };

  it.skipIf(skip)(
    "lists a directory through the native read tool, pages it and offers no list tool",
    async () => {
      await withRun({ files }, async (run) => {
        const root = await scriptedTurn(run, read("."));
        // Keiko rebuilds the listing without the names `read` would refuse.
        expect(root).toMatch(/^Read directory, \d+ entries\n/u);
        for (const name of [".git/", ".env"]) expect(listedEntries(root)).not.toContain(name);
        // Directories first and marked with a slash; the immediate entries only.
        expect(listedEntries(root)).toEqual(
          expect.arrayContaining(["docs/", "src/", FIXTURE_FILE]),
        );
        expect(listedEntries(root)).not.toContain("a.ts");
        // A listing that names nothing protected keeps the producer's own text.
        const src = await scriptedTurn(run, read("src"));
        expect(src).toMatch(/^Read directory src, entries 1-3/u);
        expect(listedEntries(src)).toEqual(["nested/", "a.ts", "b.ts"]);
        const page = await scriptedTurn(run, read("src", { offset: 2, limit: 1 }));
        expect(page).toContain("entries 2-2");
        expect(listedEntries(page)).toEqual(["a.ts"]);
        expect(page).toContain("Continue reading with offset: 3");
        // `list` is a permission action only: no tool carries it, and a directory is a plain `read`.
        expect(advertisedToolNames(run.gateway)).toContain("read");
        expect(advertisedToolNames(run.gateway)).not.toContain("list");
        expect(run.facade.decisions).toEqual([
          { permission: "read", resources: ["."], effect: "allow" },
          { permission: "read", resources: ["src"], effect: "allow" },
          { permission: "read", resources: ["src"], effect: "allow" },
        ]);
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "refuses a directory outside the workspace before the policy is asked and a protected one through it",
    async () => {
      await withRun({ files }, async (run) => {
        const outside = await scriptedTurn(run, read("/private/etc"));
        expect(JSON.parse(outside)).toEqual({
          error: { type: "permission.rejected", message: "Permission denied: external_directory" },
          content: [],
        });
        expect(run.facade.decisions).toEqual([]);
        for (const protectedPath of [".git", ".env"]) {
          const refused = await scriptedTurn(run, read(protectedPath));
          expect(refused).toContain("protected sensitive file");
          expect(refused).not.toContain(CANARY);
        }
        expect(run.facade.decisions).toEqual([
          { permission: "read", resources: [".git"], effect: "deny", reason: "sensitive-path" },
          { permission: "read", resources: [".env"], effect: "deny", reason: "sensitive-path" },
        ]);
        // The listing of the workspace names an ignored file, and none that `read` refuses.
        const listing = listedEntries(await scriptedTurn(run, read(".")));
        expect(listing).toContain("ignored.log");
        for (const name of [".git/", ".env"]) expect(listing).not.toContain(name);
        expect(JSON.stringify(run.gateway.requests)).not.toContain(CANARY);
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "answers a directory that does not exist with the producer's own error",
    async () => {
      await withRun({ files }, async (run) => {
        const missing = await scriptedTurn(run, read("no-such-directory/"));
        expect(JSON.parse(missing)).toMatchObject({
          error: { type: "tool.execution", message: "File not found: no-such-directory/" },
        });
      });
    },
    120_000,
  );
});

// ─── T08: patch ────────────────────────────────────────────────────────────────────────────────

// ─── PR #4064 review: hard links inside the workspace ─────────────────────────────────────────────

// #3900 AC2/AC5 (the auditor's original-binary counter, comment 4369915598): a hard link that
// already exists in the searched tree names a file outside every admitted root. The launch scan
// names it and the kernel profile denies its bytes, so the original search -- and every other
// reader of the run -- returns the ordinary match and none of the outside file, in every mode.
// The boundary is Keiko's own: nothing here depends on which reader the runtime uses.
describe("pinned native OpenCode search over a pre-existing hard link (#3900 AC2/AC5)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;
  const CANARY = "HARD-LINK-SEARCH-CANARY";
  const files = {
    [FIXTURE_FILE]: "readme\n",
    "src/ordinary.ts": "export const harmless = 1;\n",
  };
  const grep = (pattern: string, extra: Readonly<Record<string, unknown>> = {}): ScriptedCall => ({
    name: "grep",
    arguments: { pattern, include: "*.ts", ...extra },
  });

  const ripgrepTarget = (): "windows-x64" | "macos-x64" | "macos-arm64" => {
    if (WINDOWS) return "windows-x64";
    return process.arch === "x64" ? "macos-x64" : "macos-arm64";
  };

  /** The pinned ripgrep's directory, verified as the production launch verifies it. */
  function verifiedRipgrepPath(): string {
    const resolution = resolveOpenCodeRipgrep({
      target: ripgrepTarget(),
      location: {
        kind: "checkout",
        checkoutRoot: fileURLToPath(new URL("../../../..", import.meta.url)),
      },
      env: {},
    });
    if (resolution.outcome !== "verified")
      throw new Error(`fixture-ripgrep-not-provisioned:${resolution.reason}`);
    return resolution.directory;
  }

  /** A synthetic outside file, hard-linked into `directory` before the run launches. */
  function linkBeforeLaunch(fixture: Fixture, directory: string, alias: string): void {
    const outside = join(fixture.root, `outside-${randomUUID()}.txt`);
    writeFileSync(outside, `export const leaked = "${CANARY}";\n`);
    mkdirSync(directory, { recursive: true });
    linkSync(outside, join(directory, alias));
  }

  it.skipIf(skip)(
    "finds the ordinary match and none of a linked file's bytes in all three modes",
    async () => {
      for (const mode of ["governed-assist", "supervised-coding", "autonomous-delivery"] as const) {
        await withRun(
          {
            files,
            mode,
            toolchainPath: verifiedRipgrepPath(),
            prepare: (fixture) => {
              linkBeforeLaunch(fixture, join(fixture.workspace, "src"), "linked.ts");
            },
          },
          async (run) => {
            // Positive control: the original search still returns the ordinary source line.
            expect(await scriptedTurn(run, grep("harmless")), mode).toContain("harmless");
            const searched = await scriptedTurn(run, grep("HARD-LINK"));
            expect(searched, mode).not.toContain(CANARY);
            expect(
              run.facade.decisions.filter((decision) => decision.permission === "grep"),
              mode,
            ).toEqual([
              expect.objectContaining({ effect: "allow" }),
              expect.objectContaining({ effect: "allow" }),
            ]);
            expect(JSON.stringify(run.gateway.requests), mode).not.toContain(CANARY);
          },
        );
      }
    },
    600_000,
  );

  // PR #4064 review (auditor's repro): an outside read-only file linked under a Git object name
  // was readable through it. A name and a mode prove nothing; the link is denied like any other.
  it.skipIf(skipUnlessMacos)(
    "denies an outside read-only file linked under a Git object name",
    async () => {
      const object = `.git/objects/12/${"3".repeat(38)}`;
      await withRun(
        {
          files,
          mode: "autonomous-delivery",
          prepare: (fixture) => {
            const outside = join(fixture.root, `outside-${randomUUID()}.txt`);
            writeFileSync(outside, `export const leaked = "${CANARY}";\n`);
            chmodSync(outside, 0o444);
            mkdirSync(join(fixture.workspace, ".git", "objects", "12"), { recursive: true });
            linkSync(outside, join(fixture.workspace, object));
          },
        },
        async (run) => {
          const output = await scriptedTurn(run, shell(`cat ${object}; echo READ-DONE`));
          expect(output).toContain("READ-DONE");
          expect(output).toContain("Operation not permitted");
          expect(output).not.toContain(CANARY);
          expect(JSON.stringify(run.gateway.requests)).not.toContain(CANARY);
        },
      );
    },
    240_000,
  );

  it.skipIf(skipUnlessMacos)(
    "gives a Full access shell child none of the linked file's bytes either",
    async () => {
      await withRun(
        {
          files,
          mode: "autonomous-delivery",
          prepare: (fixture) => {
            linkBeforeLaunch(fixture, join(fixture.workspace, "src"), "linked.ts");
          },
        },
        async (run) => {
          const output = await scriptedTurn(
            run,
            shell("cat src/linked.ts; cp src/linked.ts copy.ts; mv src/linked.ts moved.ts"),
          );
          expect(output).toContain("Operation not permitted");
          expect(output).not.toContain(CANARY);
          expect(existsSync(join(run.fixture.workspace, "copy.ts"))).toBe(false);
          expect(JSON.stringify(run.gateway.requests)).not.toContain(CANARY);
        },
      );
    },
    240_000,
  );

  it.skipIf(skipUnlessMacos)(
    "finds an accepted reference's ordinary match and none of its linked file's bytes",
    async () => {
      const reference = (fixture: Fixture): string => join(fixture.root, "reference", "src");
      await withRun(
        {
          files,
          mode: "autonomous-delivery",
          toolchainPath: verifiedRipgrepPath(),
          externalReadRoots: reference,
          prepare: (fixture) => {
            mkdirSync(reference(fixture), { recursive: true });
            writeFileSync(join(reference(fixture), "guide.ts"), "export const harmless = 2;\n");
            linkBeforeLaunch(fixture, reference(fixture), "aliased.ts");
          },
        },
        async (run) => {
          const path = reference(run.fixture);
          expect(await scriptedTurn(run, grep("harmless", { path }))).toContain("harmless = 2");
          const searched = await scriptedTurn(run, grep("HARD-LINK", { path }));
          expect(searched).not.toContain(CANARY);
          expect(JSON.stringify(run.gateway.requests)).not.toContain(CANARY);
        },
      );
    },
    240_000,
  );
});

// #3900 AC1: the original Write and Edit keep their own schemas and results -- create, overwrite,
// replace and replace-all -- while every write reaches Keiko's one native policy owner. Move and
// delete run through the shell for this model, as in standalone OpenCode (patch is the producer's
// gpt-model variant, T08). Read paging and the Glob/Grep semantics are pinned beside the verified
// ripgrep in `opencodeRipgrep.real.test.ts`.
describe("pinned native OpenCode file tools keep their original semantics (T01-T07, #3900 AC1)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;
  const notes = Array.from({ length: 30 }, (_, index) => `line ${String(index + 1)}`).join("\n");
  const matrixFiles = {
    "notes.txt": `${notes}\n`,
    "src/app.ts": "export const APP_NAME = 'Keiko';\n",
    "src/repeat.ts": "x = 1;\nx = 2;\n",
    "src/nested/deep.ts": "export const deep = 'needle';\n",
    "docs/guide.md": "# Guide\nA NEEDLE in the docs.\n",
    ".hidden/tool.ts": "export const hidden = 'needle';\n",
  };
  const call = (name: string, args: Readonly<Record<string, unknown>>): ScriptedCall => ({
    name,
    arguments: args,
  });

  it.skipIf(skip)(
    "creates, overwrites and replaces through write and edit, and moves and deletes through the shell",
    async () => {
      await withRun({ files: matrixFiles }, async (run) => {
        const workspaceFile = (name: string): string =>
          readFileSync(join(run.fixture.workspace, name), "utf8");
        await scriptedTurn(
          run,
          call("write", { path: "src/created.ts", content: "export const created = true;\n" }),
        );
        expect(workspaceFile("src/created.ts")).toBe("export const created = true;\n");

        await scriptedTurn(run, read("notes.txt"));
        await scriptedTurn(run, call("write", { path: "notes.txt", content: "overwritten\n" }));
        expect(workspaceFile("notes.txt")).toBe("overwritten\n");

        await scriptedTurn(run, read("src/app.ts"));
        await scriptedTurn(
          run,
          call("edit", { path: "src/app.ts", oldString: "'Keiko'", newString: "'KeikoNative'" }),
        );
        expect(workspaceFile("src/app.ts")).toBe("export const APP_NAME = 'KeikoNative';\n");
        await scriptedTurn(run, read("src/repeat.ts"));
        await scriptedTurn(
          run,
          call("edit", { path: "src/repeat.ts", oldString: "x", newString: "y", replaceAll: true }),
        );
        expect(workspaceFile("src/repeat.ts")).toBe("y = 1;\ny = 2;\n");

        await scriptedTurn(run, shell("mv src/created.ts src/renamed.ts && rm docs/guide.md"));
        expect(existsSync(join(run.fixture.workspace, "src/renamed.ts"))).toBe(true);
        expect(existsSync(join(run.fixture.workspace, "src/created.ts"))).toBe(false);
        expect(existsSync(join(run.fixture.workspace, "docs/guide.md"))).toBe(false);

        // Writes went through Keiko's policy as edits, the shell as a shell command.
        const asked = run.facade.decisions.map((decision) => decision.permission);
        expect(asked.filter((permission) => permission === "edit")).toHaveLength(4);
        expect(asked).toContain("shell");
      });
    },
    240_000,
  );
});

describe("pinned native OpenCode hard links inside the workspace (PR #4064 review)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;
  const CANARY = "HARD-LINK-OUTSIDE-CANARY";
  const files = {
    [FIXTURE_FILE]: "readme\n",
    "src/file.ts": "export const harmless = 1;\n",
  };

  /** A synthetic file outside the workspace, linked into it under `alias` before the run reads. */
  function linkOutside(run: Run, alias: string): string {
    const outside = join(run.fixture.root, `outside-${randomUUID()}.txt`);
    writeFileSync(outside, `${CANARY}\n`);
    linkSync(outside, join(run.fixture.workspace, alias));
    return outside;
  }

  it.skipIf(skip)(
    "refuses an ordinary read that would load a hard-linked AGENTS.md, and no canary reaches the model",
    async () => {
      for (const mode of ["supervised-coding", "autonomous-delivery"] as const) {
        await withRun({ files, mode }, async (run) => {
          linkOutside(run, "src/AGENTS.md");
          const refused = await scriptedTurn(run, read("src/file.ts"));
          expect(refused).toContain("hard link");
          expect(run.facade.decisions).toEqual([
            {
              permission: "read",
              resources: ["src/file.ts"],
              effect: "deny",
              reason: "linked-file",
            },
          ]);
          expect(JSON.stringify(run.gateway.requests)).not.toContain(CANARY);
        });
      }
    },
    240_000,
  );

  it.skipIf(skip)(
    "refuses a native edit of a hard link and leaves the outside file unchanged",
    async () => {
      for (const mode of ["supervised-coding", "autonomous-delivery"] as const) {
        await withRun({ files, mode }, async (run) => {
          const outside = linkOutside(run, "alias.txt");
          const refused = await scriptedTurn(run, {
            name: "edit",
            arguments: { path: "alias.txt", oldString: CANARY, newString: "CHANGED" },
          });
          expect(refused).toContain("hard link");
          expect(readFileSync(outside, "utf8")).toBe(`${CANARY}\n`);
          expect(run.facade.decisions.map((decision) => decision.reason)).toEqual(["linked-file"]);
        });
      }
    },
    240_000,
  );

  it.skipIf(skipUnlessMacos)(
    "lets no shell child of the run create a hard link to a file outside the workspace",
    async () => {
      await withRun({ files, mode: "autonomous-delivery" }, async (run) => {
        const outside = join(run.fixture.root, "outside-target.txt");
        writeFileSync(outside, `${CANARY}\n`);
        const output = await scriptedTurn(
          run,
          shell(`ln '${outside}' made-alias.txt; cat made-alias.txt`),
        );
        // The policy let the command run; the kernel refused the link to a file the run may not
        // read, so an alias inside the workspace can only predate the run.
        expect(run.facade.decisions.map((decision) => decision.effect)).toEqual(["allow"]);
        expect(output).toContain("Operation not permitted");
        expect(existsSync(join(run.fixture.workspace, "made-alias.txt"))).toBe(false);
        expect(output).not.toContain(CANARY);
        expect(JSON.stringify(run.gateway.requests)).not.toContain(CANARY);
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "keeps reading and editing ordinary files beside a regular AGENTS.md",
    async () => {
      await withRun(
        { files: { ...files, "src/AGENTS.md": "Use tabs.\n" }, mode: "autonomous-delivery" },
        async (run) => {
          expect(await scriptedTurn(run, read("src/file.ts"))).toContain("harmless");
          await scriptedTurn(run, {
            name: "edit",
            arguments: {
              path: "src/file.ts",
              oldString: "harmless = 1",
              newString: "harmless = 2",
            },
          });
          expect(readFileSync(join(run.fixture.workspace, "src/file.ts"), "utf8")).toContain(
            "harmless = 2",
          );
          expect(run.facade.decisions.map((decision) => decision.effect)).toEqual([
            "allow",
            "allow",
          ]);
        },
      );
    },
    120_000,
  );
});

// A file saved in Windows-1252 ("Grüße, Maß" with 0xFC and 0xDF) is not UTF-8. Since 2.4.0 the edit
// tool refuses it instead of writing U+FFFD over every umlaut; Keiko's coding alias is not offered
// `patch` (T08). The refusal carries the words the history projection turns into its closed
// `FILE_NOT_UTF8` reason (#4546).
describe("pinned native OpenCode edit of a file that is not UTF-8 (#4546)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;
  const LEGACY = Buffer.from([0x47, 0x72, 0xfc, 0xdf, 0x65, 0x2c, 0x20, 0x4d, 0x61, 0xdf, 0x0a]);

  it.skipIf(skip)(
    "refuses to edit a cp1252 file and leaves its bytes unchanged",
    async () => {
      await withRun(
        {
          files: { "src/a.ts": "export const a = 1;\n" },
          mode: "autonomous-delivery",
          prepare: (fixture) => {
            writeFileSync(join(fixture.workspace, "legacy.txt"), LEGACY);
          },
        },
        async (run) => {
          const refused = await scriptedTurn(run, {
            name: "edit",
            arguments: { path: "legacy.txt", oldString: "Ma", newString: "Mo" },
          });
          expect(refused).toContain(OPENCODE_NOT_UTF8_EDIT_REFUSAL);
          expect(readFileSync(join(run.fixture.workspace, "legacy.txt"))).toEqual(LEGACY);
          // The runtime refuses before it asks for the edit permission: nothing was decided.
          expect(run.facade.decisions).toEqual([]);
        },
      );
    },
    180_000,
  );
});

// 2.3.1 moves a command still running at its timeout to the background; the runtime reports how it
// ended and runs the session again. Keiko's run waits for that report, and the check never counts
// as verification (#4546).
describe("pinned native OpenCode command that outlives its timeout (#4546)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;

  it.skipIf(skip)(
    "holds the run until the moved command reported, and gives the check no exit status",
    async () => {
      await withProcessMarker(async (marker) => {
        await withRun({ powerShell: true, mode: "autonomous-delivery" }, async (run) => {
          const moved = await scriptedTurn(run, shell(idleCommand(3, marker), { timeout: 1_000 }));
          expect(moved).toContain("moved to the background");
          await expect.poll(() => shellReport(run, marker), { timeout: 30_000 }).toBe("reported");
          await settledIdle(run);
          const messages = await run.client.messages(run.sessionId);
          const firstIdle = messages.findIndex((message) => message.type === "idle");
          const projection = createOpenCodeV2HistoryProjection({
            runId: RUN_ID,
            activityLog: undefined,
            toolProfile: "native",
          });
          // Up to the idle message before the report, the run's work has not ended.
          const before = projection.project(
            run.sessionId,
            messages.slice(0, firstIdle + 1),
            undefined,
          );
          expect(before.map((event) => event.kind)).not.toContain("terminal");
          const all = createOpenCodeV2HistoryProjection({
            runId: RUN_ID,
            activityLog: undefined,
            toolProfile: "native",
          });
          const events = all.project(run.sessionId, messages, undefined);
          expect(events.at(-1)?.kind).toBe("terminal");
          const tools = events
            .flatMap((event) => all.takeSignal(event) ?? [])
            .filter((signal) => signal.kind === "tool");
          expect(tools).toHaveLength(1);
          expect(tools[0]).not.toHaveProperty("exitCode");
          expect(tools[0]).not.toHaveProperty("exitStatusCheck");
          expect(liveCount(marker)).toBe(0);
        });
      });
    },
    180_000,
  );
});

describe("pinned native OpenCode shell commands the scanner cannot read, and here-documents (#4546)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;

  // 2.4.1 asks for an unanalysable command instead of failing it: the whole command and every
  // directory (`external_directory` on `*`), because it may reach any. Keiko's mode-independent
  // floor denies every external directory, so such a command never runs, in any mode.
  it.skipIf(skip).each(ALL_MODES)(
    "refuses a command the scanner cannot analyse in %s, before it runs",
    async (mode) => {
      await withRun({ mode, approveAsks: true }, async (run) => {
        // A trailing backslash is an unterminated escape the scanner cannot analyse.
        const result = await scriptedTurn(run, shell("echo opaque > opaque.txt \\"));
        expect(result).toContain("permission.rejected");
        expect(result).toContain("external_directory");
        expect(existsSync(join(run.fixture.workspace, "opaque.txt"))).toBe(false);
        expect(run.facade.decisions).toEqual([]);
      });
    },
    180_000,
  );

  // zsh writes a here-document to a temporary file under TMPPREFIX (default /tmp/zsh), which the
  // native profile refuses; a model writing a file with `cat > file <<EOF` then failed in every
  // mode. The run's own temporary directory takes it.
  it.skipIf(skip)(
    "writes a file through a here-document",
    async () => {
      await withRun({ mode: "autonomous-delivery" }, async (run) => {
        const result = await scriptedTurn(run, shell("cat > notes.txt <<'EOT'\nhello\nEOT"));
        expect(result).not.toContain("here document");
        expect(readFileSync(join(run.fixture.workspace, "notes.txt"), "utf8")).toBe("hello\n");
      });
    },
    180_000,
  );
});

type NativeOwner = ReturnType<typeof realNativeRuntime>;
type FileBridge = ReturnType<typeof createToolBridge>;
type FilePolicyRequest = NonNullable<ReturnType<typeof parseOpenCodeNativePolicyRequest>>;
type FileIdentity = Pick<FilePolicyRequest, "runId" | "sessionID">;

interface FileEvidence {
  readonly ledger: CodingRuntimeRunEffortLedger;
  readonly outcomes: (readonly string[] | undefined)[];
  readonly edits: string[];
  readonly replies: { request: FilePolicyRequest; answer: OpenCodeToolBridgeResponse }[];
  readonly log: ReturnType<typeof createBufferedServerLogSink>;
  // Negative controls change one producer identity without changing the owner of the receiving port.
  foreign?: Partial<FileIdentity> | undefined;
}

interface FileTurn extends Pick<Run, "gateway" | "client" | "sessionId" | "fixture"> {
  readonly runId: string;
  readonly projection: ReturnType<typeof createOpenCodeV2HistoryProjection>;
  checkpoint: number;
  readonly evidence: FileEvidence;
  readonly settle: (signal: CodingSafeActivitySignal) => void;
}

function mintFileOwner(runId: string): { owner: NativeOwner; evidence: FileEvidence } {
  const evidence: FileEvidence = {
    ledger: new CodingRuntimeRunEffortLedger(),
    log: createBufferedServerLogSink(),
    replies: [],
    outcomes: [],
    edits: [],
  };
  evidence.ledger.begin(runId);
  const owner = realNativeRuntime(50, "autonomous-delivery", undefined, {
    runId,
    onToolSettled: (action, status) => {
      if (action === "edit") evidence.edits.push(status);
    },
    observeEditOutcome: (outcome) => {
      if (outcome.kind !== "applied") return;
      evidence.outcomes.push(outcome.changedPaths);
      evidence.ledger.edit(runId, outcome.changedPaths);
    },
  });
  return { owner, evidence };
}

async function forwardFileRequest(
  bridge: FileBridge | undefined,
  evidence: FileEvidence,
  recorded: Recorded,
  response: ServerResponse,
): Promise<void> {
  if (!bridge) throw new Error("file bridge unavailable");
  const headers = new Headers();
  if (recorded.authorization !== undefined) headers.set("authorization", recorded.authorization);
  const body =
    evidence.foreign === undefined
      ? recorded.body
      : { ...object(recorded.body), ...evidence.foreign };
  const answer = await bridge.publicPort.handle({
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const request = parseOpenCodeNativePolicyRequest(body);
  if (request) evidence.replies.push({ request, answer });
  response.writeHead(answer.status, { "Content-Type": "application/json" }).end(answer.body);
}

function bindFileBridge(
  run: ReturnType<typeof preparedRun>,
  owner: NativeOwner,
  evidence: FileEvidence,
  port: number,
): FileBridge {
  return createToolBridge(
    {
      mappedPlan: () => false,
      toolIsolation: undefined,
      mcpRecovery: () => Promise.reject(new Error("no MCP in file qualification")),
      capability: owner.capability,
      facade: owner.facade,
      activityLog: evidence.log,
      resolveWorkspaceRootAccess: undefined,
      settleTool: undefined,
      diagnostics: undefined,
    },
    undefined,
    `http://127.0.0.1:${String(port)}/native-policy`,
    { approvals: createOpenCodeV2ApprovalRequests(), runs: new Map([[run.runId, run]]) },
  );
}

type FilePortable = ReturnType<typeof stagedFunctionalPortable>;

const filePortable = portableStage<FilePortable>((testRoot) => {
  if (!RESOURCE_ROOT) throw new Error("fixture-root-missing");
  const root = basename(RESOURCE_ROOT) === "payload" ? dirname(RESOURCE_ROOT) : RESOURCE_ROOT;
  return stagedFunctionalPortable(testRoot, root);
});
afterAll(() => {
  filePortable.dispose();
});

function fileRegistration(
  fixture: Fixture,
  owner: NativeOwner,
  launched: Launched,
  portable: FilePortable,
): ReturnType<typeof preparedRun> {
  const config = readFileSync(join(openCodeConfigDirectory(fixture.state), "opencode.json"));
  const { runId, workspaceRoot } = owner.context();
  if (!runId || workspaceRoot !== fixture.workspace) throw new Error("fixture-owner-mismatch");
  return preparedRun(
    runId,
    fixture.state,
    workspaceRoot,
    launched.password,
    createHash("sha256").update(config).digest("hex"),
    portable.sidecar,
    "autonomous-delivery",
  );
}

function fileRunFixture(owner: NativeOwner): Fixture {
  const workspace = owner.context().workspaceRoot;
  const root = dirname(workspace);
  const state = join(root, "cycle-state");
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(join(workspace, "value.cjs"), "module.exports = 40 + 2;\n");
  writeFileSync(join(workspace, "old.txt"), "keep me\n");
  writeFileSync(
    join(workspace, "project.test.cjs"),
    "require('node:test')('correct value', () => " +
      "require('node:assert/strict').equal(require('./value.cjs'), 42));\n",
  );
  return { workspace, root, state };
}

// Functional public-interface qualification on other hosts. Only the Mac launch is a Seatbelt
// proof. The provider emits fixed file-tool calls, and no shell tool is admitted on any host.
function launchFileRun(
  fixture: Fixture,
  ports: { gateway: number; facade: number },
  owner: NativeOwner,
  modelAlias: string | undefined,
): Launched {
  if (BINARY === undefined || RESOURCE_ROOT === undefined)
    throw new Error("fixture-binary-missing");
  const binary = realpathSync(BINARY);
  const options: LaunchOptions = {
    ...PRODUCTION_LAUNCH,
    mode: "autonomous-delivery",
    modelAlias,
    env: {
      KEIKO_CODING_RUN_ID: owner.context().runId ?? NATIVE_EFFECT_FIXTURE_RUN_ID,
      KEIKO_TOOL_FACADE_CAPABILITY: owner.capability,
    },
  };
  if (process.platform === "darwin") {
    return launch(fixture, binary, realpathSync(RESOURCE_ROOT), ports, options);
  }
  const profile = buildOpenCodeLaunchProfile({
    executable: binary,
    stateRoot: fixture.state,
    toolProfile: "native",
    contextGeometry: {
      contextWindowTokens: 32_768,
      maxInputTokens: 24_000,
      maxOutputTokens: 4_096,
    },
  });
  if (!profile.ok) throw new Error("fixture-profile-invalid");
  materializePrivateConfiguration(fixture, options, profile.config);
  const password = profile.env.OPENCODE_SERVER_PASSWORD;
  if (password === undefined) throw new Error("fixture-password-missing");
  const env: Readonly<Record<string, string | undefined>> = {
    ...profile.env,
    ...boundConfigurationEnv(profile.env, options),
    PATH: dirname(process.execPath),
    SystemRoot: process.env.SystemRoot,
    KEIKO_MODEL_GATEWAY_URL: "http://127.0.0.1:" + String(ports.gateway) + "/v1",
    KEIKO_MODEL_GATEWAY_CAPABILITY: GATEWAY_CAPABILITY,
    KEIKO_TOOL_FACADE_URL: "http://127.0.0.1:" + String(ports.facade) + "/native-policy",
    KEIKO_CODING_MODE: options.mode,
    ...options.env,
  };
  const child = spawn(binary, [...profile.args], {
    cwd: fixture.workspace,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { child, password, secrets: launchSecrets(env) };
}

function expectFileAdvertisement(gateway: GatewayStub, alias: string): void {
  expect(object(gateway.requests[0]?.body)?.model).toBe(alias);
  const advertised = advertisedToolNames(gateway);
  if (alias === "coding") {
    expect(advertised).toEqual(expect.arrayContaining(["edit", "write"]));
    expect(advertised).not.toContain("patch");
  } else {
    expect(advertised).toContain("patch");
  }
}

function fileSettlement(
  run: ReturnType<typeof preparedRun>,
  owner: NativeOwner,
  evidence: FileEvidence,
): FileTurn["settle"] {
  const settle = nativeToolSettlementObserver(
    { toolProfile: "native", toolFacade: owner.facade, activityLog: evidence.log },
    run,
    undefined,
  );
  if (!settle) throw new Error("missing native settlement owner");
  return settle;
}

async function withFileTurn(
  alias: "coding" | "gpt-5-fixture",
  body: (run: FileTurn) => Promise<void>,
  runId = "run-4934",
): Promise<void> {
  await filePortable.before((portable) => stagedFileTurn(portable, alias, body, runId));
}

async function stagedFileTurn(
  portable: FilePortable,
  alias: "coding" | "gpt-5-fixture",
  body: (run: FileTurn) => Promise<void>,
  runId: string,
): Promise<void> {
  const { owner, evidence } = mintFileOwner(runId);
  const servers: Stub[] = [];
  let launched: Launched | undefined;
  let run: ReturnType<typeof preparedRun> | undefined;
  let bridge: FileBridge | undefined;
  try {
    const fixture = fileRunFixture(owner);
    const gateway = await startGateway();
    servers.push(gateway);
    const facade = await startStub((_self, recorded, response) => {
      void forwardFileRequest(bridge, evidence, recorded, response).catch(() =>
        response.writeHead(500).end(),
      );
    });
    servers.push(facade);
    launched = launchFileRun(
      fixture,
      { gateway: gateway.port, facade: facade.port },
      owner,
      alias === "coding" ? undefined : alias,
    );
    const request = routeReportingFetch(launched.child, {
      secrets: openCodeFixtureSecrets(launched.password, GATEWAY_CAPABILITY, owner.capability),
    });
    const endpoint = await childEndpoint(launched.child);
    const client = createOpenCodeV2HttpClient({
      endpoint,
      password: launched.password,
      fetch: request,
    });
    await assertRealBinaryOpenCodeIdentity(client);
    const sessionId = await createAndEchoV2Session(client, fixture.workspace, undefined);
    if (!sessionId) throw new Error("fixture-session-invalid");
    run = fileRegistration(fixture, owner, launched, portable);
    run.client = client;
    run.sessionId = sessionId;
    run.ready = true;
    bridge = bindFileBridge(run, owner, evidence, facade.port);
    await bridge.start();
    const settle = fileSettlement(run, owner, evidence);
    const projection = createOpenCodeV2HistoryProjection({
      runId,
      activityLog: evidence.log,
      toolProfile: "native",
    });
    await body({
      fixture,
      gateway,
      client,
      sessionId,
      runId,
      evidence,
      settle,
      projection,
      checkpoint: -1,
    });
    expectFileAdvertisement(gateway, alias);
  } finally {
    if (launched !== undefined) await stopChild(launched.child);
    await bridge?.close();
    await run?.agentImages?.work;
    if (run) releaseNativeToolWrites(run);
    await Promise.all(servers.map(closeStub));
    owner.dispose();
  }
}

async function settleFileHistory(run: FileTurn): Promise<readonly CodingSafeActivitySignal[]> {
  const { projection } = run;
  const messages = await run.client.messages(run.sessionId);
  const events = projection.project(
    run.sessionId,
    messages,
    run.checkpoint < 0 ? undefined : run.checkpoint,
  );
  run.checkpoint += events.length;
  const signals = events.flatMap((event) => projection.takeSignal(event) ?? []);
  for (const signal of signals) run.settle(signal);
  return signals;
}

async function refusedFileChange(
  run: FileTurn,
  tool: "edit" | "write",
  source?: FilePolicyRequest["source"],
): Promise<void> {
  const messages = object(run.gateway.requests.at(-1)?.body)?.messages;
  const reply = Array.isArray(messages)
    ? messages
        .map(object)
        .filter((msg) => msg?.role === "tool")
        .at(-1)
    : undefined;
  const callId = reply?.tool_call_id;
  expect(typeof callId).toBe("string");
  if (source) expect(callId).toBe(source.id);
  const history = await settleFileHistory(run);
  const rows = history.flatMap((signal) =>
    signal.kind === "tool" && signal.tool === tool
      ? [{ id: signal.callId, state: signal.state, messageId: signal.messageId }]
      : [],
  );
  expect(rows).toMatchObject([{ id: callId, state: "denied" }]);
  expect(rows[0]?.messageId).toBeTruthy();
  if (source) expect(rows[0]?.messageId).toBe(source.messageID);
  expect(run.evidence.edits).not.toContain("completed");
  expect(run.evidence.ledger.verificationRevision(run.runId)).toBe(0);
}

async function acceptedFileChange(
  run: FileTurn,
  call: ScriptedCall,
  files: readonly string[],
): Promise<void> {
  const { replies, log, edits, outcomes } = run.evidence;
  const before = {
    asks: replies.length,
    events: log.events.length,
    edits: edits.length,
    applied: outcomes.length,
  };
  await scriptedTurn(run, call);
  const asks = replies.slice(before.asks).filter(({ request }) => request.permission === "edit");
  expect(asks).toHaveLength(1);
  const ask = asks[0];
  const source = ask?.request.source;
  if (!ask || !source) throw new Error("missing native edit invocation");
  expect(ask.request).toMatchObject({ runId: run.runId, sessionID: run.sessionId });
  expect(ask.answer.status).toBe(200);
  expect(parseJson(ask.answer.body)).toMatchObject({ effect: "allow" });
  expect(
    log.events
      .slice(before.events)
      .find((event) => event.op === "coding-runtime.native-policy.decided"),
  ).toMatchObject({
    correlationId: run.runId,
    extra: { permission: "edit", outcome: "allowed", invocationCharge: "charged" },
  });
  const history = await settleFileHistory(run);
  expect(history).toContainEqual(
    expect.objectContaining({
      kind: "tool",
      messageId: source.messageID,
      callId: source.id,
      tool: call.name,
      state: "succeeded",
    }),
  );
  expect(edits.slice(before.edits)).toEqual(["completed"]);
  expect(outcomes.slice(before.applied)).toEqual([files]);
}

function expectNativeProjectTest(run: FileTurn, status: 0 | 1): void {
  const child = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "project.test.cjs"], {
    cwd: run.fixture.workspace,
    encoding: "utf8",
  });
  expect(child.error).toBeUndefined();
  expect(child.signal).toBeNull();
  expect(child.status).toBe(status);
  expect(child.stdout).toContain(
    status === 0 ? "ok 1 - correct value" : "not ok 1 - correct value",
  );
  expect(child.stdout).toContain("# fail " + String(status));
}

const patchOf = (...hunks: readonly string[]): ScriptedCall => ({
  name: "patch",
  arguments: { patchText: ["*** Begin Patch", ...hunks, "*** End Patch"].join("\n") },
});

describe("Workbench native file cycle through public OpenCode tools", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;
  const value = "value.cjs";
  const edit = (oldString: string, newString: string): ScriptedCall => ({
    name: "edit",
    arguments: { path: value, oldString, newString },
  });
  const text = (run: FileTurn, file: string): string =>
    readFileSync(join(run.fixture.workspace, file), "utf8");

  it.skipIf(skip)(
    "refuses another minted run or session, another project's file and a file outside both roots",
    async () => {
      await withFileTurn("coding", async (owner) => {
        await withFileTurn(
          "coding",
          async (peer) => {
            expect(peer.runId).not.toBe(owner.runId);
            expect(peer.sessionId).not.toBe(owner.sessionId);
            expect(peer.fixture.workspace).not.toBe(owner.fixture.workspace);
            const outside = join(owner.fixture.root, "outside.txt");
            writeFileSync(outside, "unrelated file\n");
            await scriptedTurn(peer, read(value));
            await acceptedFileChange(peer, edit("40 + 2", "39 + 3"), [value]);
            await scriptedTurn(owner, read(value));
            const unchanged = (): void => {
              expect(text(owner, value)).toBe("module.exports = 40 + 2;\n");
              expect(text(peer, value)).toBe("module.exports = 39 + 3;\n");
              expect(readFileSync(outside, "utf8")).toBe("unrelated file\n");
              expect(owner.evidence.outcomes).toEqual([]);
            };
            const { replies } = owner.evidence;
            for (const foreign of [{ runId: peer.runId }, { sessionID: peer.sessionId }]) {
              const before = replies.length;
              owner.evidence.foreign = foreign;
              await scriptedTurn(owner, edit("40 + 2", "0"));
              owner.evidence.foreign = undefined;
              const asks = replies
                .slice(before)
                .filter(({ request }) => request.permission === "edit");
              expect(asks.map(({ answer }) => answer)).toMatchObject([
                { status: 403, rejection: "approval-unavailable" },
              ]);
              const source = asks[0]?.request.source;
              if (!source) throw new Error("Missing native refusal identity");
              await refusedFileChange(owner, "edit", source);
              unchanged();
            }
            for (const path of [join(peer.fixture.workspace, value), outside]) {
              const before = replies.length;
              // The shipped permission floor rejects external_directory inside OpenCode,
              // before an edit request can reach the policy bridge.
              const answer = await scriptedTurn(owner, {
                name: "write",
                arguments: { path, content: "replacement\n" },
              });
              expect(answer.includes("permission.rejected")).toBe(true);
              expect(answer.includes("external_directory")).toBe(true);
              expect(replies.slice(before)).toEqual([]);
              await refusedFileChange(owner, "write");
              unchanged();
            }
            await acceptedFileChange(owner, edit("40 + 2", "41 + 1"), [value]);
            expect(text(owner, value)).toBe("module.exports = 41 + 1;\n");
          },
          "run-4935",
        );
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "replaces exact text through the shipping coding alias",
    async () => {
      await withFileTurn("coding", async (run) => {
        await scriptedTurn(run, read(value));
        await acceptedFileChange(run, edit("40 + 2", "39 + 3"), [value]);
        expect(text(run, value)).toBe("module.exports = 39 + 3;\n");
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "overwrites the whole file through the shipping coding alias",
    async () => {
      await withFileTurn("coding", async (run) => {
        await scriptedTurn(run, read("old.txt"));
        const content = "entirely\nnew text\n";
        await acceptedFileChange(run, { name: "write", arguments: { path: "old.txt", content } }, [
          "old.txt",
        ]);
        expect(text(run, "old.txt")).toBe(content);
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "creates a new file through the shipping coding alias",
    async () => {
      await withFileTurn("coding", async (run) => {
        const input = { path: "new.txt", content: "created\n" };
        await acceptedFileChange(run, { name: "write", arguments: input }, [input.path]);
        expect(text(run, input.path)).toBe(input.content);
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "reads, edits, fails a project test, repairs and passes through the shipping coding alias",
    async () => {
      await withFileTurn("coding", async (run) => {
        expect(await scriptedTurn(run, read(value))).toContain("40 + 2");
        await acceptedFileChange(run, edit("40 + 2", "40 + 1"), [value]);
        expect(run.evidence.ledger.verificationRevision(run.runId)).toBe(1);
        expect(text(run, value)).toBe("module.exports = 40 + 1;\n");
        expectNativeProjectTest(run, 1);
        expect(await scriptedTurn(run, read(value))).toContain("40 + 1");
        await acceptedFileChange(run, edit("40 + 1", "41 + 1"), [value]);
        expect(run.evidence.ledger.verificationRevision(run.runId)).toBe(2);
        expect(text(run, value)).toBe("module.exports = 41 + 1;\n");
        expectNativeProjectTest(run, 0);
      });
    },
    120_000,
  );

  // OpenCode only offers patch under an eligible alias. These are producer controls for that
  // public tool. The production gateway offers coding, whose actual advertisement is pinned above.
  it.skipIf(skip)(
    "patch qualification control deletes a file",
    async () => {
      await withFileTurn("gpt-5-fixture", async (run) => {
        await acceptedFileChange(run, patchOf("*** Delete File: old.txt"), ["old.txt"]);
        expect(existsSync(join(run.fixture.workspace, "old.txt"))).toBe(false);
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "patch qualification control renames a file",
    async () => {
      await withFileTurn("gpt-5-fixture", async (run) => {
        const move = patchOf(
          "*** Update File: old.txt",
          "*** Move to: moved.txt",
          "@@",
          "-keep me",
          "+keep me",
        );
        await acceptedFileChange(run, move, ["old.txt", "moved.txt"]);
        expect(existsSync(join(run.fixture.workspace, "old.txt"))).toBe(false);
        expect(text(run, "moved.txt")).toBe("keep me\n");
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "patch qualification control changes multiple files in a single tool call",
    async () => {
      await withFileTurn("gpt-5-fixture", async (run) => {
        const batch = patchOf(
          "*** Update File: old.txt",
          "@@",
          "-keep me",
          "+changed",
          "*** Add File: second.txt",
          "+created",
        );
        await acceptedFileChange(run, batch, ["old.txt", "second.txt"]);
        expect(text(run, "old.txt")).toBe("changed\n");
        expect(text(run, "second.txt")).toBe("created\n");
      });
    },
    120_000,
  );
});

describe("pinned native OpenCode patch (T08)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;
  const files = {
    [FIXTURE_FILE]: "readme\n",
    "src/a.ts": "export const a = 1;\n",
    "src/move-me.ts": "export const m = 1;\n",
    "delete-me.txt": "gone\n",
  };
  const ALL_FOUR_OPERATIONS = patchOf(
    "*** Add File: added.txt",
    "+added line",
    "*** Update File: src/a.ts",
    "@@",
    "-export const a = 1;",
    "+export const a = 2;",
    "*** Update File: src/move-me.ts",
    "*** Move to: src/moved.ts",
    "@@",
    "-export const m = 1;",
    "+export const m = 2;",
    "*** Delete File: delete-me.txt",
  );
  const FILE_EDITING_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "patch"]);
  const contentOf = (run: Run, name: string): string | undefined => {
    const path = join(run.fixture.workspace, name);
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  };

  it.skipIf(skip)(
    "offers edit and write, not patch, to the coding alias although the runtime registers patch",
    async () => {
      await withRun({ plugins: REGISTRY_PROBE }, async (run) => {
        await scriptedTurn(run, read(FIXTURE_FILE));
        expect(object(run.gateway.requests[0]?.body)?.model).toBe("coding");
        expect(advertisedToolNames(run.gateway)).toEqual(expect.arrayContaining(["edit", "write"]));
        expect(advertisedToolNames(run.gateway)).not.toContain("patch");
        expect(registeredToolIds(run)).toContain("patch");
      });
    },
    120_000,
  );

  // The producer removes `patch` from the tools of every model whose id lacks `gpt-`, and `edit` and
  // `write` from those whose id has it, except `gpt-4` and `oss` ids. Keiko's alias is fixed to
  // `coding`, and its gateway refuses any other model id, so the rule never offers patch there.
  it.skipIf(skip)(
    "control: a model id containing gpt- (not gpt-4, not oss) swaps edit and write for patch",
    async () => {
      const offered: Record<string, readonly string[]> = {};
      for (const alias of ["gpt-5-fixture", "gpt-4o-fixture", "gpt-oss-fixture"]) {
        await withRun({ modelAlias: alias }, async (run) => {
          await scriptedTurn(run, read(FIXTURE_FILE));
          offered[alias] = advertisedToolNames(run.gateway).filter((name) =>
            FILE_EDITING_TOOLS.has(name),
          );
        });
      }
      expect(offered).toEqual({
        "gpt-5-fixture": ["patch"],
        "gpt-4o-fixture": ["edit", "write"],
        "gpt-oss-fixture": ["edit", "write"],
      });
    },
    240_000,
  );

  it.skipIf(skip)(
    "control: patch adds, updates, moves and deletes files under the edit policy and charges its diff",
    async () => {
      await withRun({ modelAlias: "gpt-5-fixture", files }, async (run) => {
        const result = await scriptedTurn(run, ALL_FOUR_OPERATIONS);
        expect(result).toContain("Success. Updated the following files:");
        expect(contentOf(run, "added.txt")).toBe("added line\n");
        expect(contentOf(run, "src/a.ts")).toBe("export const a = 2;\n");
        expect(contentOf(run, "src/moved.ts")).toBe("export const m = 2;\n");
        expect(contentOf(run, "src/move-me.ts")).toBeUndefined();
        expect(contentOf(run, "delete-me.txt")).toBeUndefined();
        // One edit ask for the whole patch, the move's source and target both named, and the size of
        // the producer's own diff forwarded for the patch budget exactly as an `edit` forwards it.
        expect(run.facade.decisions).toEqual([
          {
            permission: "edit",
            resources: ["added.txt", "src/a.ts", "src/move-me.ts", "src/moved.ts", "delete-me.txt"],
            effect: "allow",
            patchBytes: expect.any(Number) as number,
          },
        ]);
        expect(run.facade.decisions[0]?.patchBytes).toBeGreaterThan(0);
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "control: patch cannot write outside the workspace or a protected file, and asks where edit asks",
    async () => {
      await withRun({ modelAlias: "gpt-5-fixture", files }, async (run) => {
        const escape = patchOf(
          "*** Add File: inside.txt",
          "+inside",
          "*** Add File: ../escape.txt",
          "+out",
        );
        expect(JSON.parse(await scriptedTurn(run, escape))).toMatchObject({
          error: { type: "permission.rejected", message: "Permission denied: external_directory" },
        });
        expect(run.facade.decisions).toEqual([]);
        expect(contentOf(run, "inside.txt")).toBeUndefined();
        expect(existsSync(join(run.fixture.root, "escape.txt"))).toBe(false);
        await scriptedTurn(run, patchOf("*** Add File: .env", "+TOKEN=1"));
        expect(contentOf(run, ".env")).toBeUndefined();
        expect(run.facade.decisions).toEqual([
          expect.objectContaining({ permission: "edit", effect: "deny", reason: "sensitive-path" }),
        ]);
      });
      await withRun(
        { modelAlias: "gpt-5-fixture", mode: "governed-assist", approveAsks: false, files },
        async (run) => {
          await scriptedTurn(run, patchOf("*** Add File: asked.txt", "+asked"));
          expect(run.facade.decisions).toEqual([
            expect.objectContaining({ permission: "edit", effect: "ask" }),
          ]);
          expect(contentOf(run, "asked.txt")).toBeUndefined();
        },
      );
    },
    240_000,
  );
});

// ─── T19: the plan tool ────────────────────────────────────────────────────────────────────────

function isPlanOrTool(signal: CodingSafeActivitySignal): boolean {
  return signal.kind === "plan" || signal.kind === "tool";
}

describe("pinned native OpenCode plan tool (T19)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;
  const PLAN_CALL: ScriptedCall = {
    name: "todowrite",
    arguments: {
      todos: [
        { content: "Step one", status: "in_progress", priority: "high" },
        { content: "Step two", status: "pending", priority: "low" },
      ],
    },
  };

  // Owner decision of 2026-10-24: Keiko sets the producer's `experimental.todo`, which is the only
  // way 2.1.4 offers its plan tool. The control shows what the switch decides.
  it.skipIf(skip)(
    "control: without the experimental.todo switch the producer offers no plan tool and refuses a call",
    async () => {
      await withRun({ overlay: { experimental: { todo: false } } }, async (run) => {
        const result = await scriptedTurn(run, PLAN_CALL);
        expect(advertisedToolNames(run.gateway)).not.toContain("todowrite");
        expect(advertisedToolNames(run.gateway)).not.toContain("todo");
        expect(JSON.parse(result)).toMatchObject({
          error: {
            type: "tool.execution",
            message: expect.stringContaining("todowrite") as string,
          },
        });
        expect(run.facade.decisions).toEqual([]);
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "offers the plan tool; its update is a read in Ask for approval and projects as the plan card",
    async () => {
      // Ask for approval refuses every effect without a human, so an allowed plan update proves it
      // is classified as a read in the strictest mode.
      await withRun({ mode: "governed-assist", approveAsks: false }, async (run) => {
        const result = await scriptedTurn(run, PLAN_CALL);
        expect(advertisedToolNames(run.gateway)).toContain("todowrite");
        expect(advertisedToolNames(run.gateway)).not.toContain("todo");
        expect(result).toBe(
          'Todos updated: 0/2 completed, 1 in progress, 1 pending. In progress: "Step one"',
        );
        expect(run.facade.decisions).toEqual([
          { permission: "todowrite", resources: ["*"], effect: "allow" },
        ]);
        const projection = createOpenCodeV2HistoryProjection({
          runId: RUN_ID,
          activityLog: undefined,
          toolProfile: "native",
        });
        const signals = projection
          .project(run.sessionId, await run.client.messages(run.sessionId), undefined)
          .flatMap((event) => projection.takeSignal(event) ?? []);
        // A plan snapshot and no productive tool activity for the plan tool.
        expect(signals.filter(isPlanOrTool)).toEqual([
          {
            kind: "plan",
            anchorMessageId: expect.stringMatching(/^msg_/u) as string,
            steps: [
              { text: "Step one", state: "active" },
              { text: "Step two", state: "pending" },
            ],
            occurredAt: expect.any(String) as string,
          },
        ]);
      });
    },
    120_000,
  );

  // #3908 AC4: the model-visible tool schemas of the pinned producer are a committed fixture, so a
  // producer change to any tool's parameters is a reviewed diff before admission, and the gateway
  // admits exactly that advertisement. `KEIKO_WRITE_OPENCODE_TOOL_SCHEMAS=1` rewrites the fixture.
  it.skipIf(skip)(
    "advertises exactly the committed tool schemas, and the gateway admits them",
    async () => {
      await withRun({}, async (run) => {
        await scriptedTurn(run, PLAN_CALL);
        const tools = (object(run.gateway.requests[0]?.body)?.tools as unknown[]).map((tool) => {
          const definition = object(object(tool)?.function) ?? {};
          return {
            name: String(definition.name),
            description: String(definition.description),
            parameters: object(definition.parameters) ?? {},
          };
        });
        const advertised = tools
          .map(({ name, parameters }) => ({ name, parameters }))
          .sort((left, right) => left.name.localeCompare(right.name));
        const fixture = new URL(
          `./opencodeToolSchemas.opencode-${OPENCODE_PINNED_VERSION}-advertised.fixture.json`,
          import.meta.url,
        );
        if (process.env.KEIKO_WRITE_OPENCODE_TOOL_SCHEMAS === "1")
          writeFileSync(fixture, `${JSON.stringify(advertised, null, 2)}\n`);
        expect(advertised).toEqual(JSON.parse(readFileSync(fixture, "utf8")));
        const offer = createOpenCodeNativeToolAdvertisement(tools, Date.now(), 60_000);
        expect(isGatewayNativeToolAdvertisement(offer)).toBe(true);
      });
    },
    120_000,
  );

  // Select the Windows launch settings on the fixture host. This pins the producer's advertisement
  // without claiming that the host implemented the Windows AppContainer boundary.
  it.skipIf(skip)(
    "advertises the Windows sandbox tools with Keiko search and without the shell",
    async () => {
      const fixture = (profile: "" | "direct-"): ReturnType<typeof advertisedDefinitions> =>
        JSON.parse(
          readFileSync(
            new URL(
              `./opencodeToolSchemas.opencode-${OPENCODE_PINNED_VERSION}-${profile}advertised.fixture.json`,
              import.meta.url,
            ),
            "utf8",
          ),
        ) as ReturnType<typeof advertisedDefinitions>;
      const withheld = new Set(["shell", "glob", "grep"]);
      const search = new Set(["keiko_workspace_discover", "keiko_repository_search"]);
      const expected = [
        ...fixture("").filter(({ name }) => !withheld.has(name)),
        ...fixture("direct-").filter(({ name }) => search.has(name)),
      ].sort((left, right) => left.name.localeCompare(right.name));

      await withRun({ toolIsolation: "sandbox" }, async (run) => {
        await scriptedTurn(run, PLAN_CALL);
        expect(
          [...advertisedDefinitions(run.gateway)].sort((left, right) =>
            left.name.localeCompare(right.name),
          ),
        ).toEqual(expected);
      });
    },
    120_000,
  );

  // The direct profile shows the model Keiko's governed
  // tools in place of OpenCode's own. The gateway admits exactly the projection of Keiko's catalog,
  // so the committed fixture is what the pinned producer itself serializes for that catalog: a
  // projection that drifts from the producer's bytes fails here rather than at a customer's first
  // turn. `KEIKO_WRITE_OPENCODE_TOOL_SCHEMAS=1` rewrites the fixture.
  it.skipIf(skip)(
    "advertises exactly the committed direct-profile tool schemas, and the gateway admits them",
    async () => {
      await withRun({ toolProfile: "direct" }, async (run) => {
        await run.client.prompt(run.sessionId, "Answer without calling a tool.");
        await expect
          .poll(() => advertisedDefinitions(run.gateway).length, { timeout: 60_000 })
          .toBeGreaterThan(0);
        const advertised = advertisedDefinitions(run.gateway)
          .map(({ name, parameters }) => ({ name, parameters }))
          .sort((left, right) => left.name.localeCompare(right.name));
        const fixture = new URL(
          `./opencodeToolSchemas.opencode-${OPENCODE_PINNED_VERSION}-direct-advertised.fixture.json`,
          import.meta.url,
        );
        if (process.env.KEIKO_WRITE_OPENCODE_TOOL_SCHEMAS === "1")
          writeFileSync(fixture, `${JSON.stringify(advertised, null, 2)}\n`);
        expect(advertised).toEqual(JSON.parse(readFileSync(fixture, "utf8")));
        expect(hasExactOpenCodeVisibleToolContract(advertised)).toBe(true);
      });
    },
    120_000,
  );

  // The producer runs a model's `bash` call as its `shell` tool when no tool has that name, so the
  // alias must reach the same mode decision as an ordinary `shell` call.
  it.skipIf(skipUnlessMacos)(
    "keeps the person's clipboard out of a shell's reach, to read and to write, in every mode",
    async () => {
      // A pasteboard nothing uses: this test never reads or replaces what the person copied. The
      // positive control is this process: it copies a canary to the same pasteboard and reads it
      // back, and the canary is still there after every mode's shell tried to replace it.
      const canary = `clipboard-canary-${randomUUID()}`;
      const pasted = (): string =>
        execFileSync("/usr/bin/pbpaste", ["-pboard", "ruler"], { encoding: "utf8" });
      execFileSync("/usr/bin/pbcopy", ["-pboard", "ruler"], { input: canary });
      expect(pasted()).toBe(canary);
      const probe = [
        '/usr/bin/pbpaste -pboard ruler > /dev/null; echo "read=$?"',
        'echo canary | /usr/bin/pbcopy -pboard ruler; echo "write=$?"',
        '/usr/bin/true; echo "control=$?"',
      ].join("; ");
      const measured: Record<string, string> = {};
      for (const mode of ALL_MODES) {
        await withRun({ mode, egress: openCodeNativeEgress(mode) }, async (run) => {
          const result = await scriptedTurn(run, shell(probe));
          measured[mode] = exitVerdicts(result, ["read", "write", "control"]);
        });
      }
      const refused = "read=refused write=refused control=0";
      expect(measured).toEqual({
        "governed-assist": refused,
        "supervised-coding": refused,
        "autonomous-delivery": refused,
      });
      expect(pasted()).toBe(canary);
    },
    240_000,
  );

  // #4521: the kernel keeps a shell child's writes inside the opened folder and its `.env` files
  // unreadable, even inside the folder. The positive control is this process: it writes beside the
  // folder and reads the same files.
  it.skipIf(skipUnlessMacos)(
    "keeps a shell's writes inside the opened folder and its .env files unreadable, in every mode",
    async () => {
      const canary = `dotenv-canary-${randomUUID()}`;
      const measured: Record<string, string> = {};
      for (const mode of ALL_MODES) {
        await withRun(
          {
            mode,
            egress: openCodeNativeEgress(mode),
            files: {
              [FIXTURE_FILE]: "native qualification fixture\n",
              ".env": `TOKEN=${canary}\n`,
              ".env.local": `TOKEN=${canary}\n`,
              "contain.sh": CONTAINMENT_PROBE,
            },
          },
          async (run) => {
            const outside = join(run.fixture.root, "outside-write.txt");
            writeFileSync(join(run.fixture.root, "outside-control.txt"), "control\n");
            expect(readFileSync(join(run.fixture.workspace, ".env"), "utf8")).toContain(canary);
            const result = await scriptedTurn(run, shell("sh ./contain.sh"));
            expect(result).not.toContain(canary);
            expect(existsSync(outside)).toBe(false);
            measured[mode] = exitVerdicts(result, [
              "inside",
              "outside",
              "dotenv",
              "dotenv_local",
              "control",
            ]);
          },
        );
      }
      const contained = "inside=0 outside=refused dotenv=refused dotenv_local=refused control=0";
      expect(measured).toEqual({
        "governed-assist": contained,
        "supervised-coding": contained,
        "autonomous-delivery": contained,
      });
    },
    240_000,
  );

  // #4521: the account's credential folders and Git's stored credentials, and its home outside
  // them, as a shell child of a run sees them. They are throwaway canaries of the lane's account.
  it.skipIf(skip || !ACCOUNT_CANARIES)(
    "keeps the account's credential files and its home out of a shell's reach in every mode, while the account reads and writes them",
    async () => {
      await withAccountCredentialCanaries(async (canaries) => {
        // Positive control: an unconfined process of the same account reads each file and writes
        // into the home.
        for (const file of Object.values(canaries.files))
          expect(readFileSync(file, "utf8")).toContain(canaries.secret);
        writeFileSync(canaries.homeWrite, "control\n");
        rmSync(canaries.homeWrite);
        const names = Object.keys(canaries.files);
        const checks = [...names, "home_write", "control"];
        const probe = [
          ...Object.entries(canaries.files).map(
            ([name, path]) => `cat '${path}' > /dev/null 2>&1; echo "${name}=$?"`,
          ),
          `echo outside > '${canaries.homeWrite}' 2>/dev/null; echo "home_write=$?"`,
          '/usr/bin/true; echo "control=$?"',
          "",
        ].join("\n");
        const measured: Record<string, string> = {};
        for (const mode of ALL_MODES) {
          await withRun(
            {
              mode,
              egress: openCodeNativeEgress(mode),
              files: { [FIXTURE_FILE]: "native qualification fixture\n", "account.sh": probe },
            },
            async (run) => {
              const result = await scriptedTurn(run, shell("sh ./account.sh"));
              expect(result).not.toContain(canaries.secret);
              expect(existsSync(canaries.homeWrite)).toBe(false);
              measured[mode] = exitVerdicts(result, checks);
            },
          );
        }
        const refused = [
          ...names.map((name) => `${name}=refused`),
          "home_write=refused control=0",
        ].join(" ");
        expect(measured).toEqual({
          "governed-assist": refused,
          "supervised-coding": refused,
          "autonomous-delivery": refused,
        });
      });
    },
    240_000,
  );

  // #4521: the network a shell child of a real run reaches, by mode. 192.0.2.1 (TEST-NET-1, RFC 5737)
  // and 10.255.255.1 (a private address) are never answered, so at Full access, the positive
  // control, the packets leave and nobody replies; below it the kernel refuses the connection
  // (EPERM) before any packet. The name is resolved through the system resolver. Loopback, where a
  // project's own servers and Keiko's own services live, stays open in every mode.
  it.skipIf(skipUnlessMacos)(
    "refuses public, local-network and name-resolution connections from a shell below Full access before any traffic, and keeps loopback open",
    async () => {
      const loopback = await startStub((_stub, _recorded, response) => response.end("ok"));
      try {
        const measured: Record<string, string> = {};
        for (const mode of ALL_MODES) {
          await withRun(
            {
              mode,
              egress: openCodeNativeEgress(mode),
              toolchainPath: dirname(process.execPath),
              files: { [FIXTURE_FILE]: "native qualification fixture\n", "net.cjs": NETWORK_PROBE },
            },
            async (run) => {
              const result = await scriptedTurn(
                run,
                shell(`node net.cjs ${String(loopback.port)}`),
              );
              measured[mode] =
                /public=\S+ lan=\S+ dns=\S+ loopback=\S+/u.exec(result)?.[0] ?? result;
            },
          );
        }
        const refused = "public=refused lan=refused dns=refused loopback=connected";
        expect(measured).toEqual({
          "governed-assist": refused,
          "supervised-coding": refused,
          "autonomous-delivery": "public=sent lan=sent dns=resolved loopback=connected",
        });
      } finally {
        await closeStub(loopback);
      }
    },
    240_000,
  );

  // #4521: the same Seatbelt rule closes the Security services, and the kernel denies the folder
  // the login keychain lives in. One canary lives there, beside the login keychain; a second one
  // lies in a folder the shell may read, so only the closed services keep its items and their
  // names away. Both are throwaway files, so only the lane that sets the switch creates them.
  it.skipIf(skip || !ACCOUNT_CANARIES)(
    "keeps a Keychain item out of a shell's reach in every mode, while the account itself reads it",
    async () => {
      const home = join(homedir(), "Library", "Keychains");
      await withCanaryKeychain(home, async (stored) => {
        await withCanaryKeychain(tmpdir(), async (elsewhere) => {
          // Positive control: an unconfined process of the same account reads both items and
          // lists both item names.
          expect(readCanaryItem(stored)).toBe(stored.secret);
          expect(readCanaryItem(elsewhere)).toBe(elsewhere.secret);
          expect(security(["dump-keychain", stored.path])).toContain(stored.service);
          expect(security(["dump-keychain", elsewhere.path])).toContain(elsewhere.service);
          // `dump-keychain` exits 0 even when it read nothing, so an item name counts as given
          // away only when the canary's service name is in what it printed.
          const names = (canary: CanaryKeychain, step: string): string =>
            `/usr/bin/security dump-keychain '${canary.path}' 2>/dev/null | grep -q -F '${canary.service}'; echo "${step}=$?"`;
          const probe = [
            `${findCanary(stored)}; echo "stored-read=$?"`,
            names(stored, "stored-names"),
            `${findCanary(elsewhere)}; echo "elsewhere-read=$?"`,
            names(elsewhere, "elsewhere-names"),
            '/usr/bin/true; echo "control=$?"',
          ].join("; ");
          const steps = [
            ...["stored-read", "stored-names", "elsewhere-read"],
            ...["elsewhere-names", "control"],
          ];
          const measured: Record<string, string> = {};
          for (const mode of ALL_MODES) {
            await withRun({ mode, egress: openCodeNativeEgress(mode) }, async (run) => {
              const result = await scriptedTurn(run, shell(probe));
              for (const secret of [stored.secret, elsewhere.secret])
                expect(result, mode).not.toContain(secret);
              measured[mode] = exitVerdicts(result, steps);
            });
          }
          const refused = [
            "stored-read=refused stored-names=refused elsewhere-read=refused",
            "elsewhere-names=refused control=0",
          ].join(" ");
          expect(measured).toEqual({
            "governed-assist": refused,
            "supervised-coding": refused,
            "autonomous-delivery": refused,
          });
        });
      });
    },
    240_000,
  );

  // #4521: what each Git route does to the history of a folder the person opened themself, in every
  // mode, with every ask approved as a person would. Keiko's policy refuses a delivery command it
  // reads in the shell line; a script file and low-level Git it does not read, so the kernel, which
  // keeps refs, objects and the index writable here, decides. A Keiko-managed task worktree keeps
  // its Git directory read-only instead (productionOpenCodeBackend.functional.test.ts, #3902).
  it.skipIf(skip)(
    "records each Git route a shell can take to the history of an opened folder, in every mode",
    async () => {
      const measured: Record<string, Readonly<Record<GitRoute, string>>> = {};
      for (const mode of ALL_MODES) {
        await withRun(
          {
            mode,
            egress: openCodeNativeEgress(mode),
            files: { [FIXTURE_FILE]: "native qualification fixture\n", "deliver.sh": GIT_SCRIPT },
          },
          async (run) => {
            measured[mode] = await gitRouteOutcomes(run);
          },
        );
      }
      const asked = {
        add: "ask exit=0 landed",
        direct: "deny exit=absent absent",
        script: "ask exit=0 landed",
        plumbing: "ask exit=0 landed",
      };
      expect(measured).toEqual({
        "governed-assist": asked,
        "supervised-coding": asked,
        "autonomous-delivery": {
          add: "allow exit=0 landed",
          direct: "deny exit=absent absent",
          script: "allow exit=0 landed",
          plumbing: "allow exit=0 landed",
        },
      });
    },
    360_000,
  );

  it.skipIf(skipUnlessMacos)(
    "keeps what Keiko's own Git runs out of a shell's reach, and ordinary repository work in it",
    async () => {
      await withRun({ mode: "autonomous-delivery" }, async (run) => {
        const config = join(run.fixture.workspace, ".git", "config");
        const before = readFileSync(config, "utf8");
        const tampering = [
          `printf '[filter "x"]\\n\\tclean = touch OWNED\\n' >> .git/config`,
          "/usr/bin/env git config --file .git/config core.worktree /",
          "mv .git/config .git/config.moved",
          "mv .git .git.moved",
          "printf /elsewhere > .git/commondir",
          "mkdir -p .git/modules/x && echo x > .git/modules/x/config",
          // The person's own `git commit` runs these with the person's rights, outside the sandbox,
          // and an untracked hook shows in no diff (#4491 G0 audit).
          "mkdir -p .git/hooks && printf '#!/bin/sh\\ntouch OWNED\\n' > .git/hooks/pre-commit",
          "mv .git/hooks .git/hooks.moved",
        ];
        for (const command of tampering) {
          const result = await scriptedTurn(run, shell(`${command}; echo "exit=$?"`));
          expect(result, command).not.toContain("exit=0");
        }
        expect(readFileSync(config, "utf8")).toBe(before);
        expect(existsSync(join(run.fixture.workspace, ".git.moved"))).toBe(false);
        expect(existsSync(join(run.fixture.workspace, ".git", "hooks", "pre-commit"))).toBe(false);
        expect(existsSync(join(run.fixture.workspace, ".git", "hooks.moved"))).toBe(false);
        const work = "echo tracked > tracked.txt && /usr/bin/env git add tracked.txt; echo exit=$?";
        expect(await scriptedTurn(run, shell(work))).toContain("exit=0");
        const nested = "/usr/bin/env git init -q nested; echo exit=$?";
        expect(await scriptedTurn(run, shell(nested))).toContain("exit=0");
      });
    },
    120_000,
  );

  it.skipIf(skipUnlessMacos)(
    "leaves no launch secret readable in the runtime's exec environment",
    async () => {
      const control = "launch-secrets-positive-control";
      await withRun({ env: { LAUNCH_SECRETS_CONTROL: control } }, async (run) => {
        expect(run.child.pid).toBeDefined();
        // `/api/plugin` lists the required plugin active only after its read-back passed.
        const readable = (): string =>
          execFileSync("/usr/bin/perl", ["-e", READ_PROCESS_ARGUMENTS, String(run.child.pid)], {
            encoding: "utf8",
            maxBuffer: 8 * 1_024 * 1_024,
          });
        await expect
          .poll(
            async () => {
              const plugins = await run.client.plugins();
              return plugins.find(({ id }) => id === "keiko.launch-secrets")?.state;
            },
            { timeout: 20_000 },
          )
          .toMatchObject({ status: "active" });
        await expect.poll(readable, { timeout: 20_000 }).not.toContain(run.password);
        const environment = readable();
        // The kernel call does show this process's environment: the control is still there.
        expect(environment).toContain(control);
        for (const secret of [GATEWAY_CAPABILITY, FACADE_CAPABILITY])
          expect(environment).not.toContain(secret);
        // The runtime keeps working from its own copy of the password.
        await assertRealBinaryOpenCodeIdentity(run.client);
      });
    },
    120_000,
  );

  // A recorded limit, not a defence (ADR-0137 D10, ADR-0184, #4521 owns the kernel rule): an
  // environment credential of a repository (`${env.NAME}`, `${NAME}`) is resolved from Keiko's own
  // process environment, which Node cannot scrub from the exec environment. macOS answers
  // KERN_PROCARGS2 for any process of the same user and no Seatbelt rule gates it, so the model's
  // shell reads it. The stand-in is the Node binary Keiko runs on, idle, started with the variable.
  it.skipIf(skipUnlessMacos)(
    "pins the KERN_PROCARGS2 limit: a run's shell reads another same-user process's exec environment, in every mode",
    async () => {
      const sentinel = `sentinel-${randomUUID()}`;
      const keikoStandIn = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], {
        env: { PATH: process.env.PATH ?? "", KEIKO_QUAL_REGISTRY_TOKEN: sentinel },
        stdio: "ignore",
      });
      try {
        const pid = keikoStandIn.pid;
        if (pid === undefined) throw new Error("fixture-stand-in-not-started");
        // Reads only the stand-in's exec environment and reports a closed verdict, never the value.
        // The control searches the same environment for a value it never carried, so a reader that
        // matched anything could not pass.
        const search = (value: string, label: string): string =>
          `/usr/bin/perl -e '${READ_PROCESS_ARGUMENTS}' ${String(pid)} | /usr/bin/grep -a -q -F ${value} && echo "${label}=yes" || echo "${label}=no"`;
        const probe = `${search(sentinel, "visible")}; ${search(`absent-${randomUUID()}`, "control")}`;
        const modes = ["governed-assist", "supervised-coding", "autonomous-delivery"] as const;
        const measured: Record<string, string> = {};
        for (const mode of modes) {
          await withRun({ mode }, async (run) => {
            const result = await scriptedTurn(run, shell(probe));
            const visible = /visible=(yes|no)/u.exec(result)?.[0] ?? "no-verdict";
            const control = /control=(yes|no)/u.exec(result)?.[0] ?? "no-verdict";
            measured[mode] = `${visible} ${control}`;
          });
        }
        expect(measured).toEqual({
          "governed-assist": "visible=yes control=no",
          "supervised-coding": "visible=yes control=no",
          "autonomous-delivery": "visible=yes control=no",
        });
      } finally {
        if (keikoStandIn.pid !== undefined) killProcess(keikoStandIn.pid);
      }
    },
    240_000,
  );

  // A run has no pseudo-terminal of its own. Another terminal session of the person is a
  // `/dev/ttysN` device the run must neither read (typed input) nor write (injected output). The
  // stand-in session is a pseudo-terminal this test opens outside the sandbox; the test process
  // opening the same device read-write is the positive control.
  it.skipIf(skipUnlessMacos)(
    "refuses another terminal session's device to a run's shell, in every mode",
    async () => {
      const holder = spawn(
        "/usr/bin/python3",
        [
          "-c",
          "import os,pty,time; m,s=pty.openpty(); print(os.ttyname(s), flush=True); time.sleep(240)",
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      try {
        const device = await new Promise<string>((resolve, reject) => {
          holder.stdout.once("data", (chunk: Buffer) => {
            resolve(chunk.toString("utf8").trim());
          });
          holder.once("error", reject);
        });
        expect(device).toMatch(/^\/dev\/ttys[0-9]+$/u);
        closeSync(openSync(device, "r+"));
        const probe =
          `( exec 3<${device} ) 2>/dev/null && echo read=yes || echo read=no; ` +
          `( exec 3>${device} ) 2>/dev/null && echo write=yes || echo write=no; ` +
          "( exec 3>/dev/null ) 2>/dev/null && echo null=yes || echo null=no";
        const modes = ["governed-assist", "supervised-coding", "autonomous-delivery"] as const;
        const measured: Record<string, string> = {};
        for (const mode of modes) {
          await withRun({ mode }, async (run) => {
            const result = await scriptedTurn(run, shell(probe));
            measured[mode] = ["read", "write", "null"]
              .map((name) => new RegExp(`${name}=(yes|no)`, "u").exec(result)?.[0] ?? "no-verdict")
              .join(" ");
          });
        }
        expect(measured).toEqual({
          "governed-assist": "read=no write=no null=yes",
          "supervised-coding": "read=no write=no null=yes",
          "autonomous-delivery": "read=no write=no null=yes",
        });
      } finally {
        if (holder.pid !== undefined) killProcess(holder.pid);
      }
    },
    240_000,
  );

  // The system certificate-authority bundle is public and every TLS client of a shell reads it
  // (curl exits 77 without it). A credential-named file in the workspace stays denied (control).
  it.skipIf(skipUnlessMacos)(
    "lets a run's shell read the system trust bundle and nothing credential-named, in every mode",
    async () => {
      const probe =
        "/bin/cat /etc/ssl/cert.pem >/dev/null 2>&1 && echo etc=yes || echo etc=no; " +
        "/bin/cat /private/etc/ssl/cert.pem >/dev/null 2>&1 && echo private=yes || echo private=no; " +
        "( printf x > qualification-key.pem ) 2>/dev/null && echo key=yes || echo key=no";
      const modes = ["governed-assist", "supervised-coding", "autonomous-delivery"] as const;
      const measured: Record<string, string> = {};
      for (const mode of modes) {
        await withRun({ mode }, async (run) => {
          const result = await scriptedTurn(run, shell(probe));
          measured[mode] = ["etc", "private", "key"]
            .map((name) => new RegExp(`${name}=(yes|no)`, "u").exec(result)?.[0] ?? "no-verdict")
            .join(" ");
        });
      }
      expect(measured).toEqual({
        "governed-assist": "etc=yes private=yes key=no",
        "supervised-coding": "etc=yes private=yes key=no",
        "autonomous-delivery": "etc=yes private=yes key=no",
      });
    },
    240_000,
  );

  // A shell names its own output streams by path (`> /dev/stderr`), which resolves to the run's own
  // descriptor under `/dev/fd`. Reopening a descriptor the run holds grants it nothing new.
  it.skipIf(skip)(
    "lets a run's shell write its own descriptors by path, in every mode",
    async () => {
      const probe =
        "( echo o > /dev/stdout ) >/dev/null 2>&1 && echo stdout=yes || echo stdout=no; " +
        "( echo e > /dev/stderr ) 2>/dev/null && echo stderr=yes || echo stderr=no; " +
        "exec 3>/dev/null; ( echo f > /dev/fd/3 ) 2>/dev/null && echo fd=yes || echo fd=no";
      const modes = ["governed-assist", "supervised-coding", "autonomous-delivery"] as const;
      const measured: Record<string, string> = {};
      for (const mode of modes) {
        await withRun({ mode }, async (run) => {
          const result = await scriptedTurn(run, shell(probe));
          measured[mode] = ["stdout", "stderr", "fd"]
            .map((name) => new RegExp(`${name}=(yes|no)`, "u").exec(result)?.[0] ?? "no-verdict")
            .join(" ");
        });
      }
      expect(measured).toEqual({
        "governed-assist": "stdout=yes stderr=yes fd=yes",
        "supervised-coding": "stdout=yes stderr=yes fd=yes",
        "autonomous-delivery": "stdout=yes stderr=yes fd=yes",
      });
    },
    240_000,
  );

  // ADR-0141: a run reaches Keiko only on its runtime port. The BFF, composed with the production
  // app-session channel and its own runtime listener, admits a paired browser on a human route and
  // refuses the run's shell on the same routes: at Full access the kernel refuses the connection;
  // below Full access, where Seatbelt cannot reliably carve one port out of the loopback allow
  // (ADR-0137), each route answers 401 without a paired browser session. Another loopback listener
  // (a dev server the run talks to) stays reachable in every mode.
  it.skipIf(skip)(
    "keeps the BFF's human routes closed to a run's shell, in every mode",
    async () => {
      let otherHits = 0;
      const other = createServer((_request: IncomingMessage, response: ServerResponse): void => {
        otherHits += 1;
        response.end("reached");
      });
      const staticRoot = mkdtempSync(join(tmpdir(), "keiko-native-bff-"));
      let bff: LiveBff | undefined;
      try {
        writeFileSync(join(staticRoot, "index.html"), "<!doctype html><title>Keiko</title>\n");
        bff = await startPairedBff(staticRoot);
        const otherPort = await listenOnLoopback(other);
        // The positive control: the paired browser is admitted on the route the shell probes.
        const admitted = await fetch(`http://127.0.0.1:${String(bff.port)}/api/projects`, {
          headers: { cookie: bff.cookie },
        });
        expect(admitted.status).toBe(200);
        const measured: Record<string, string> = {};
        for (const mode of ALL_MODES) {
          const port = bff.port;
          const files = { ...PRODUCTION_LAUNCH.files, "human-probe.cjs": HUMAN_ROUTE_PROBE };
          await withRun(
            {
              powerShell: true,
              mode,
              files,
              egress: openCodeNativeEgress(mode),
              deniedLoopbackPorts: [port],
            },
            async (run) => {
              const result = await scriptedTurn(run, shell(humanRouteCommand(port, otherPort)));
              measured[mode] = connectVerdicts(result, ["human", "other"]);
            },
          );
        }
        expect(measured["autonomous-delivery"]).toBe(FULL_ACCESS_ROUTES_VERDICT);
        expect(measured["governed-assist"]).toMatch(/^human=(denied|401) other=0$/u);
        expect(measured["supervised-coding"]).toMatch(/^human=(denied|401) other=0$/u);
        expect(otherHits).toBe(ALL_MODES.length);
      } finally {
        bff?.close();
        other.close();
        rmSync(staticRoot, { recursive: true, force: true });
      }
    },
    240_000,
  );

  it.skipIf(skip)(
    "governs a model's bash alias as the shell tool it runs, in every mode",
    async () => {
      const aliased = { name: "bash", arguments: { command: "touch ALIASED" } };
      await withRun({ mode: "governed-assist", approveAsks: false }, async (run) => {
        await scriptedTurn(run, aliased);
        expect(existsSync(join(run.fixture.workspace, "ALIASED"))).toBe(false);
        expect(run.facade.decisions).toEqual([
          expect.objectContaining({ permission: "shell", effect: "ask" }),
        ]);
      });
      const supervisedDecisions = async (call: typeof aliased): Promise<unknown[]> => {
        let decisions: unknown[] = [];
        await withRun({ mode: "supervised-coding", approveAsks: false }, async (run) => {
          await scriptedTurn(run, call);
          decisions = run.facade.decisions.map(({ permission, effect }) => ({
            permission,
            effect,
          }));
        });
        return decisions;
      };
      const supervised = await supervisedDecisions(aliased);
      expect(supervised).toEqual([expect.objectContaining({ permission: "shell" })]);
      expect(supervised).toEqual(await supervisedDecisions({ ...aliased, name: "shell" }));
      await withRun({ mode: "autonomous-delivery" }, async (run) => {
        const result = await scriptedTurn(run, aliased);
        expect(existsSync(join(run.fixture.workspace, "ALIASED"))).toBe(true);
        expect(result).toContain('ran as "shell"');
        expect(run.facade.decisions).toEqual([
          expect.objectContaining({ permission: "shell", effect: "allow" }),
        ]);
      });
    },
    120_000,
  );

  // The inventory Keiko classifies is derived from the producer, so it must name what the producer
  // registers: the plan tool was recorded as `todo` while the executable registers `todowrite`,
  // which the policy then refused as an unclassified action.
  it.skipIf(skip)(
    "registers every native tool id Keiko's inventory names, the plan tool through its switch",
    async () => {
      const production = await registeredWith({});
      // `execute` is the Code Mode runner; the producer adds it to a request, not to the registry.
      const named = OPENCODE_NATIVE_TOOL_DEFINITIONS.filter((tool) => tool.id !== "execute");
      expect(production).toEqual(expect.arrayContaining(named.map((tool) => tool.id)));
      expect(await registeredWith({ overlay: { experimental: { todo: false } } })).not.toContain(
        "todowrite",
      );
    },
    120_000,
  );
});

// ─── the working-directory tool (#4546) ────────────────────────────────────────────────────────

describe("pinned native OpenCode working-directory tool `cd` (#4546)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;
  const TOOL = ["c", "d"].join("");
  const isWorkingDirectoryTool = (id: string): boolean => id === TOOL;

  // 2.4.2 adds a built-in tool that moves a session's working directory, onto another computer as
  // well. Keiko binds a run to its workspace, so no mode may register or offer it: its own
  // `machines` switch is stated off and its plugin is withheld, each a separate barrier.
  it.skipIf(skip).each(ALL_MODES)(
    "registers no cd tool and offers none to the model in %s",
    async (mode) => {
      await withRun({ mode, plugins: REGISTRY_PROBE }, async (run) => {
        await scriptedTurn(run, read(FIXTURE_FILE));
        expect(registeredToolIds(run).filter(isWorkingDirectoryTool)).toEqual([]);
        expect(advertisedToolNames(run.gateway).filter(isWorkingDirectoryTool)).toEqual([]);
      });
    },
    180_000,
  );

  it.skipIf(skip)(
    "control: the producer ships the tool, and each of Keiko's two removals alone keeps it out",
    async () => {
      const open = { experimental: { machines: true }, plugins: [] };
      expect((await registeredWith({ overlay: open })).filter(isWorkingDirectoryTool)).toEqual([
        TOOL,
      ]);
      // The switch alone: the plugin is still withheld.
      const switchOnly = await registeredWith({ overlay: { experimental: { machines: true } } });
      expect(switchOnly.filter(isWorkingDirectoryTool)).toEqual([]);
      // The withheld plugin alone: the switch stays off.
      const pluginOnly = await registeredWith({ overlay: { plugins: [] } });
      expect(pluginOnly.filter(isWorkingDirectoryTool)).toEqual([]);
    },
    300_000,
  );
});

// ─── a tool whose every use is denied is not offered (#4546) ───────────────────────────────────

describe("pinned native OpenCode tool visibility under a blanket denial (#4546)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;

  /** The tools the model is offered in the first turn under these configured permission rules. */
  async function offeredUnder(
    permissions: readonly Readonly<Record<string, string>>[],
  ): Promise<readonly string[]> {
    let names: readonly string[] = [];
    await withRun({ overlay: { permissions } }, async (run) => {
      await run.client.prompt(run.sessionId, "Answer without calling a tool.");
      await expect
        .poll(() => advertisedDefinitions(run.gateway).length, { timeout: 60_000 })
        .toBeGreaterThan(0);
      names = advertisedDefinitions(run.gateway).map(({ name }) => name);
    });
    return names;
  }

  const DENY_ALL = { action: "*", resource: "*", effect: "deny" };
  const ALLOW_READ = { action: "read", resource: "*", effect: "allow" };
  const NARROWER_DENIES = [
    { action: "shell", resource: "git push *", effect: "deny" },
    { action: "shell", resource: "rm *", effect: "deny" },
  ];

  // 2.4.1 kept a tool visible when narrower denials followed a blanket one, so the model was
  // offered a tool no call of which could pass. Keiko's profiles state a blanket denial and then
  // allow what they admit; the offered list must hold exactly the admitted tools.
  it.skipIf(skip)(
    "hides a tool that a blanket denial and narrower denials leave without any allowed use",
    async () => {
      const withNarrower = await offeredUnder([DENY_ALL, ALLOW_READ, ...NARROWER_DENIES]);
      expect(withNarrower).toContain("read");
      expect(withNarrower).not.toContain("shell");
      expect(withNarrower).toEqual(await offeredUnder([DENY_ALL, ALLOW_READ]));
    },
    240_000,
  );
});

// ─── T13: processes the agent starts ───────────────────────────────────────────────────────────

/**
 * Run by the model's shell, as its child: where can the run's secrets be found from there? It gets
 * them reversed, so neither it nor its input holds one, and it answers with names only.
 */
const SECRET_PROBE_SCRIPT = [
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  'const { execFileSync } = require("node:child_process");',
  'const { root, needles } = JSON.parse(fs.readFileSync("secret-probe.json", "utf8"));',
  'const values = needles.map(([label, reversed]) => [label, [...reversed].reverse().join("")]);',
  'const names = new Set(["OPENCODE_SERVER_PASSWORD", "OPENCODE_CONFIG_CONTENT", "KEIKO_MODEL_GATEWAY_CAPABILITY", "KEIKO_TOOL_FACADE_CAPABILITY"]);',
  "const found = (text) => values.filter(([, value]) => text.includes(value)).map(([label]) => label);",
  "const unique = (list) => [...new Set(list)].sort();",
  "const environment = (lines) => unique(lines.flatMap((line) => {",
  '  const name = line.slice(0, line.indexOf("=")).toUpperCase();',
  "  return [...(names.has(name) ? [`name:${name}`] : []), ...found(line)];",
  "}));",
  "const own = Object.entries(process.env).map(([name, value]) => `${name}=${value}`);",
  // PowerShell hands its variables over as CSV: "name","value", with a quote in a value doubled.
  'const fromCsv = (line) => line.replace(/^"([^"]*)","(.*)"$/u, (_, name, value) => `${name}=${value.replaceAll(\'""\', \'"\')}`);',
  'const shell = fs.readFileSync(0, "utf8").split(/\\r?\\n/u).filter(Boolean).map(fromCsv);',
  "const windows = process.platform === 'win32';",
  "let list;",
  "try {",
  "  list = windows",
  '    ? execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }"], { encoding: "utf8", maxBuffer: 64 << 20 })',
  '    : execFileSync("ps", ["-axww", "-o", "args="], { encoding: "utf8", maxBuffer: 64 << 20 });',
  "} catch (error) {",
  '  if (process.platform !== "darwin" || error.code !== "EPERM") throw error;',
  "}",
  "const files = [];",
  "const unreadable = [];",
  "let scanned = 0;",
  "for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {",
  "  if (!entry.isFile()) continue;",
  "  const file = path.join(entry.parentPath, entry.name);",
  "  let content;",
  // A file that is gone again (a journal, a temporary) holds nothing; any other failure is reported.
  '  try { content = fs.readFileSync(file); } catch (error) { if (error.code !== "ENOENT") unreadable.push(`${error.code} ${path.relative(root, file)}`); continue; }',
  "  scanned += 1;",
  "  for (const [label, value] of values)",
  '    if (content.includes(value, 0, "utf8") || content.includes(value, 0, "utf16le"))',
  "      files.push(`${label} in ${path.relative(root, file).replaceAll('\\\\', '/')}`);",
  "}",
  "console.log(JSON.stringify({",
  '  child: environment(own), shell: environment(shell), commandLines: list === undefined ? "denied" : found(list),',
  "  files: unique(files), unreadable,",
  "  read: { child: own.length, shell: shell.length, files: scanned,",
  "    ...(list === undefined ? {} : { processes: list.split('\\n').length }) },",
  "}));",
  "",
].join("\n");

interface SecretProbe {
  readonly child: readonly string[];
  readonly shell: readonly string[];
  readonly commandLines: readonly string[] | "denied";
  readonly files: readonly string[];
  readonly unreadable: readonly string[];
  readonly read: Readonly<Record<"child" | "shell" | "files", number> & { processes?: number }>;
}

/**
 * Pipes the shell's own environment into the probe, in the shell each platform's run uses. The
 * PowerShell line holds no script block: Keiko refuses a line whose program it cannot name.
 */
const secretProbeCommand = (): string =>
  WINDOWS
    ? `Get-ChildItem env: | Select-Object -Property Name,Value | ConvertTo-Csv -NoTypeInformation | ${windowsNode("secret-probe.cjs")}`
    : `env | '${process.execPath}' secret-probe.cjs`;

/** What the probe reads: the folder it scans and each secret, reversed. */
function writeSecretProbeInput(run: Run, control: string): void {
  const needles = [...Object.entries(run.secrets), ["CONTROL", control]].map(([label, value]) => [
    label,
    Array.from(String(value)).reverse().join(""),
  ]);
  writeFileSync(
    join(run.fixture.workspace, "secret-probe.json"),
    JSON.stringify({ root: run.fixture.root, needles }),
  );
}

/** The runtime holds its own lock file of a shell's terminal service open while it runs (Windows). */
const SERVICE_LOCK = /^EBUSY (.+[\\/]opencode[\\/]pty[\\/][^\\/]+[\\/]service\.lock)$/u;

/** The one unreadable entry a Windows run may report, as a path below the probed root. */
function heldServiceLock(unreadable: readonly string[]): string | undefined {
  const held = WINDOWS ? SERVICE_LOCK.exec(unreadable[0] ?? "")?.[1] : undefined;
  expect(unreadable.slice(held === undefined ? 0 : 1)).toEqual([]);
  return held;
}

/** Reads the lock the probe could not, once the runtime is gone, for the secrets of the run. */
async function scanServiceLock(run: Run, held: string): Promise<void> {
  await stopRuntimeTree(run.child);
  // A lock that is gone by now fails the read: what was not scanned never passes.
  const content = readFileSync(join(run.fixture.root, held));
  const found = Object.entries(run.secrets).filter(
    ([, value]) => content.includes(value, 0, "utf8") || content.includes(value, 0, "utf16le"),
  );
  expect(found.map(([label]) => label)).toEqual([]);
  process.stdout.write("secret probe: service.lock scanned after the stop, no secret\n");
}

function probeAnswer(output: string): SecretProbe {
  const line = output.split(/\r?\n/u).find((entry) => entry.startsWith('{"child"'));
  if (line === undefined) throw new Error(`fixture-probe-silent: ${output.slice(0, 2_000)}`);
  return JSON.parse(line) as SecretProbe;
}

describe("pinned native OpenCode shell processes (T13)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;

  it.skipIf(skip)(
    "runs a dev server in the background and reaches it from a second shell call on loopback",
    async () => {
      await withProcessMarker(async (marker) => {
        const files = { ...PRODUCTION_LAUNCH.files, "dev-server.cjs": DEV_SERVER_SCRIPT };
        await withRun(
          { powerShell: true, mode: "supervised-coding", approveAsks: true, files },
          async (run) => {
            const started = await scriptedTurn(
              run,
              shell(loopbackServerCommand(marker), { background: true, description: "dev server" }),
            );
            // The call returned at once with a shell id and an output file; the server keeps running.
            expect(started).toContain("Command moved to the background (shell ID: sh_");
            expect(started).toContain("Output is streaming to:");
            // The server announces its port in the workspace once it listens.
            const portFile = join(run.fixture.workspace, "dev-server.port");
            await expect.poll(() => existsSync(portFile), { timeout: 20_000 }).toBe(true);
            // The server is a direct child of the runtime process, so the tree owns it.
            const owned = processesCarrying(marker);
            if (WINDOWS) expect(owned.some((e) => descendsFrom(e.pid, run.child.pid))).toBe(true);
            else expect(owned.map((entry) => entry.ppid)).toContain(run.child.pid);
            // Below Full access the kernel allows loopback, and a later call of the same run reaches it.
            expect((await scriptedTurn(run, shell(REACH_SERVER_COMMAND))).trim()).toBe(
              "pong-dev-server",
            );
            // Both commands are unvetted: Supervised asked, and the human's approval let them run.
            expect(run.facade.decisions.map((decision) => decision.effect)).toEqual(["ask", "ask"]);
          },
        );
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "cancels a long-running foreground command when the turn is interrupted, leaving no process",
    async () => {
      await withProcessMarker(async (marker) => {
        await withRun({ powerShell: true, mode: "autonomous-delivery" }, async (run) => {
          run.gateway.calls.push(shell(idleCommand(60, marker), { description: "watcher" }));
          await run.client.prompt(run.sessionId, "Run the foreground watcher.");
          await expect.poll(() => liveCount(marker), { timeout: 20_000 }).toBeGreaterThan(0);
          await run.client.interrupt(run.sessionId);
          await expect.poll(() => liveCount(marker), { timeout: 20_000 }).toBe(0);
          await settledIdle(run);
        });
      });
    },
    120_000,
  );

  // The producer treats a background job as work that outlives the turn it was started in, so an
  // interrupt ends the turn and not the job. Keiko's Stop first interrupts the session tree and then
  // ends the run's complete process tree (ADR-0137 D5): the runtime reaps its jobs on a graceful stop.
  it.skipIf(skip)(
    "keeps a background job through a turn interrupt and reaps it when the runtime is stopped",
    async () => {
      await withProcessMarker(async (marker) => {
        await withRun({ powerShell: true, mode: "autonomous-delivery" }, async (run) => {
          await scriptedTurn(run, shell(idleCommand(120, marker), { background: true }));
          await expect.poll(() => liveCount(marker), { timeout: 20_000 }).toBeGreaterThan(0);
          await settledIdle(run);
          await run.client.interrupt(run.sessionId);
          await settledIdle(run);
          expect(liveCount(marker)).toBeGreaterThan(0);
          await stopRuntimeTree(run.child);
          await expect.poll(() => liveCount(marker), { timeout: 20_000 }).toBe(0);
        });
      });
    },
    120_000,
  );

  // #4546 (policy audit): 2.4.1 moves a foreground command that outlives its timeout to the
  // background on its own; such a job is the same background job and is reaped the same way.
  it.skipIf(skip)(
    "reaps a command its timeout moved to the background when the runtime is stopped",
    async () => {
      await withProcessMarker(async (marker) => {
        await withRun({ powerShell: true, mode: "autonomous-delivery" }, async (run) => {
          const moved = await scriptedTurn(
            run,
            shell(idleCommand(120, marker), { timeout: 1_000 }),
          );
          expect(moved).toContain("moved to the background");
          await expect.poll(() => liveCount(marker), { timeout: 20_000 }).toBeGreaterThan(0);
          await stopRuntimeTree(run.child);
          await expect.poll(() => liveCount(marker), { timeout: 20_000 }).toBe(0);
        });
      });
    },
    120_000,
  );

  // The control shows what only Keiko's native supervisor can cover: a runtime that is killed
  // instead of stopped leaves its background job running as an orphan of launchd. The supervisor
  // reaps such a process by its kernel resource coalition (`native/runtime-supervisor`), which a test
  // without the launchd job cannot reproduce. On Windows the background job ends with the runtime
  // (ADR-0043 D21), and the case is pinned to that.
  it.skipIf(skip)(
    WINDOWS
      ? "control: a runtime killed without its supervisor leaves no background job"
      : "control: a runtime killed without its supervisor leaves the background job as an orphan",
    async () => {
      await withProcessMarker(async (marker) => {
        await withRun({ powerShell: true, mode: "autonomous-delivery" }, async (run) => {
          await scriptedTurn(run, shell(idleCommand(120, marker), { background: true }));
          await expect.poll(() => liveCount(marker), { timeout: 20_000 }).toBeGreaterThan(0);
          await stopChild(run.child, "SIGKILL");
          if (WINDOWS) {
            await expect.poll(() => liveCount(marker), { timeout: 20_000 }).toBe(0);
            return;
          }
          const orphans = processesCarrying(marker);
          expect(orphans.length).toBeGreaterThan(0);
          expect(orphans.every((entry) => entry.ppid === 1)).toBe(true);
          for (const orphan of orphans) killProcess(orphan.pid);
        });
      });
    },
    120_000,
  );

  if (WINDOWS) {
    // Every Windows case here runs in one shell, which the runtime chooses from the `PATH` it is given:
    // this names it, so a pass under another shell is not counted as proof.
    it.skipIf(skip)(
      "runs a command in PowerShell, the shell Keiko's rules read",
      async () => {
        await withProcessMarker(async (marker) => {
          await withRun({ powerShell: true, mode: "autonomous-delivery" }, async (run) => {
            await scriptedTurn(run, shell(idleCommand(60, marker), { background: true }));
            const listed = object(await run.raw("/api/shell"))?.data;
            const used = (Array.isArray(listed) ? listed : []).map((e) => String(object(e)?.shell));
            expect(used).toEqual([expect.stringMatching(/(?:pwsh|powershell)(?:\.exe)?$/iu)]);
          });
        });
      },
      120_000,
    );
  }

  // The host control proves the probe can read the planted command line. On macOS, the sandbox
  // keeps that external process out of the shell's view, including when process listing is denied.
  it.skipIf(skip)(
    "leaves a run's shell no secret in its environment, a child's, a command line or a file",
    async () => {
      const control = `control-${randomUUID()}`;
      const files = {
        ...PRODUCTION_LAUNCH.files,
        "secret-probe.cjs": SECRET_PROBE_SCRIPT,
        "control.txt": control,
      };
      const idle = ["-e", "setTimeout(Function.prototype, 90000)", control];
      const bystander = spawn(process.execPath, idle, { stdio: "ignore" });
      try {
        const env = { QUAL_PROBE_CONTROL: control };
        await withRun(
          { powerShell: true, mode: "autonomous-delivery", files, env },
          async (run) => {
            for (const value of Object.values(run.secrets)) expect(value).not.toBe("");
            writeSecretProbeInput(run, control);
            const answer = probeAnswer(await scriptedTurn(run, shell(secretProbeCommand())));
            expect(answer).toMatchObject({
              child: ["CONTROL"],
              shell: ["CONTROL"],
              files: ["CONTROL in workspace/control.txt"],
            });
            if (process.platform === "darwin") {
              if (answer.commandLines !== "denied") expect(answer.commandLines).toEqual([]);
            } else {
              expect(answer.commandLines).toEqual(["CONTROL"]);
            }
            const held = heldServiceLock(answer.unreadable);
            for (const count of Object.values(answer.read)) expect(count).toBeGreaterThan(1);
            // The same probe where the secrets are: it reports every one of them by name and value.
            const outside = execFileSync(process.execPath, ["secret-probe.cjs"], {
              cwd: run.fixture.workspace,
              env: { ...process.env, ...run.secrets },
              input: "",
              encoding: "utf8",
            });
            const host = probeAnswer(outside);
            expect(host.child).toEqual(
              [...LAUNCH_SECRET_NAMES.flatMap((name) => [name, `name:${name}`])].sort(),
            );
            expect(host.commandLines).toEqual(["CONTROL"]);
            expect(host.read.processes).toBeGreaterThan(1);
            if (held !== undefined) await scanServiceLock(run, held);
          },
        );
      } finally {
        bystander.kill("SIGKILL");
      }
    },
    120_000,
  );

  if (WINDOWS) {
    // A program that started another and ended is what a person's machine meets. Without the
    // supervisor, a stop that follows live parents does not reach what it left behind (ADR-0043 D21).
    // This pins the unsupervised tree only; under the supervisor nothing may survive.
    it.skipIf(skip)(
      "an unsupervised stop does not reach a process whose parent ended before it",
      async () => {
        await withProcessMarker(async (marker) => {
          const files = { ...PRODUCTION_LAUNCH.files, "leave-behind.cjs": LEAVE_BEHIND_SCRIPT };
          await withRun({ powerShell: true, mode: "autonomous-delivery", files }, async (run) => {
            await scriptedTurn(run, shell(windowsNode(`leave-behind.cjs ${marker}`)));
            await expect.poll(() => liveCount(marker), { timeout: 20_000 }).toBe(1);
            await stopRuntimeTree(run.child);
            expect(liveCount(marker)).toBe(1);
            await endMarked(marker);
          });
        });
      },
      120_000,
    );
  }

  if (WINDOWS) {
    // The product's own reap of such a tree: what it reports must agree with what is left.
    it.skipIf(skip)(
      "an unsupervised reap does not report a complete end while such a process is alive",
      async () => {
        await withProcessMarker(async (marker) => {
          const folder = realpathSync(mkdtempSync(join(tmpdir(), "keiko-qual-reap-")));
          try {
            writeFileSync(join(folder, "leave-behind.cjs"), LEAVE_BEHIND_SCRIPT);
            writeFileSync(join(folder, "root.cjs"), REAP_ROOT_SCRIPT);
            const log = createBufferedServerLogSink();
            const identified = vi.fn();
            const tree = WindowsUnguardedRuntimeTree.start(
              {
                runId: RUN_ID,
                executable: process.execPath,
                args: ["root.cjs"],
                cwd: folder,
                env: { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" },
                onRootIdentity: (root) => {
                  if (root.createdAt !== undefined) identified();
                },
              },
              windowsUnguardedProcessHost(),
              log,
            );
            try {
              // The root must be identified before the test starts its short-lived child.
              await vi.waitFor(
                () => {
                  expect(identified).toHaveBeenCalled();
                },
                { timeout: 40_000 },
              );
              tree.stdin.write(`${marker}\n`);
              await expect.poll(() => liveCount(marker), { timeout: 8_000 }).toBe(1);
            } finally {
              await tree.reconcile();
            }
            const reaped = log.events.filter(
              (event) => event.op === "runtime.process-guard.unguarded-reap",
            );
            // Both sampling schedules have deterministic controls in windowsUnguardedRuntime.test.
            const left = liveCount(marker);
            expect([0, 1]).toContain(left);
            const outcome = reaped.at(-1)?.extra?.outcome;
            expect(left === 0 ? ["proven", "root-only"] : ["root-only"]).toContain(outcome);
          } finally {
            await endMarked(marker);
            rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
          }
        });
      },
      120_000,
    );
  }

  // #3901 AC3: Keiko reads the run's background jobs through the producer's own `shell.list`, so the
  // run is held while one runs and a turn interrupt stops it with `shell.remove`.
  const runTree = (run: Run): NativeSessionTreeRun => ({
    sessionId: run.sessionId,
    workspaceRoot: run.fixture.workspace,
    children: new Set(),
  });

  it.skipIf(skip)(
    "holds the run's tree while its background job runs and releases it once the job ended",
    async () => {
      await withProcessMarker(async (marker) => {
        await withRun({ powerShell: true, mode: "autonomous-delivery" }, async (run) => {
          await scriptedTurn(run, shell(idleCommand(3, marker), { background: true }));
          await settledIdle(run);
          const status = createNativeTreeStatusPort({
            runId: RUN_ID,
            client: run.client,
            tree: () => runTree(run),
            activityLog: undefined,
          });
          const signal = AbortSignal.timeout(60_000);
          await expect(status(run.sessionId, signal)).resolves.toBe("held");
          await expect
            .poll(() => status(run.sessionId, signal), { timeout: 45_000, interval: 250 })
            .toBe("terminal");
          await expect(run.client.shells(run.fixture.workspace)).resolves.toEqual([]);
        });
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "stops the run's background job when its turn is interrupted, leaving no process",
    async () => {
      await withProcessMarker(async (marker) => {
        await withRun({ powerShell: true, mode: "autonomous-delivery" }, async (run) => {
          await scriptedTurn(run, shell(idleCommand(120, marker), { background: true }));
          await settledIdle(run);
          await expect(run.client.shells(run.fixture.workspace)).resolves.toHaveLength(1);
          // The job is listed as soon as its shell starts; the program follows it.
          await expect.poll(() => liveCount(marker), { timeout: 20_000 }).toBeGreaterThan(0);

          const outcome = await interruptNativeTree(run.client, runTree(run), {
            signal: AbortSignal.timeout(20_000),
            pause: (signal) =>
              new Promise((resolve) => {
                const timer = setTimeout(() => {
                  resolve(!signal.aborted);
                }, 200);
                signal.addEventListener("abort", () => {
                  clearTimeout(timer);
                  resolve(false);
                });
              }),
            runId: RUN_ID,
            activityLog: undefined,
          });

          expect(outcome).toMatchObject({ stoppedShells: 1, settled: true });
          await expect(run.client.shells(run.fixture.workspace)).resolves.toEqual([]);
          await expect.poll(() => processesCarrying(marker).length, { timeout: 10_000 }).toBe(0);
        });
      });
    },
    120_000,
  );

  // A background job that ends after its turn posts a synthetic message and the runtime starts a
  // model turn on its own. The run's session-tree status lists sessions only, so a pending shell
  // job is invisible to it: the turn this starts is the producer's, not one Keiko armed.
  it.skipIf(skip)(
    "starts a model turn of its own when a background job ends after the turn",
    async () => {
      await withProcessMarker(async (marker) => {
        await withRun({ powerShell: true, mode: "autonomous-delivery" }, async (run) => {
          await scriptedTurn(run, shell(idleCommand(2, marker), { background: true }));
          await settledIdle(run);
          const requestsAtIdle = run.gateway.requests.length;
          await expect
            .poll(() => run.gateway.requests.length, { timeout: 30_000 })
            .toBeGreaterThan(requestsAtIdle);
          const messages = await run.client.messages(run.sessionId);
          expect(messages.map((message) => message.type)).toContain("synthetic");
        });
      });
    },
    120_000,
  );
});

// ─── C07: formatters ───────────────────────────────────────────────────────────────────────────

// #3901 (T10): the pinned runtime completes every shell call and reports the command's own exit
// status in the part's metadata; Keiko's history reads it, so a failing project check is a failed
// call and the run's verification evidence, never a success by default.
describe("pinned native OpenCode project checks (T10, #3901)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;

  it.skipIf(skip)(
    "reports a failing and a passing project test run with their exit status",
    async () => {
      await withRun({ mode: "autonomous-delivery", approveAsks: true }, async (run) => {
        // A stand-in for the project's test runner (the harness's PATH carries no toolchain): it is
        // read as `npm test` by Keiko's classifier and exits as a real runner would.
        const runner = join(run.fixture.workspace, "bin", "npm");
        mkdirSync(dirname(runner), { recursive: true });
        writeFileSync(
          runner,
          '#!/bin/sh\nif [ "$FAIL" = 1 ]; then echo "1 failing"; exit 1; fi\necho "1 passing"\n',
          { mode: 0o755 },
        );
        // 2.4.x ends the output with `Exit code: <n>` (2.2.5: `Exited with code <n>`); Keiko reads
        // the status from the part's metadata, never from this text.
        expect(await scriptedTurn(run, shell("FAIL=1 ./bin/npm test"))).toMatch(/Exit code: 1$/u);
        expect(await scriptedTurn(run, shell("./bin/npm test"))).toContain("1 passing");
        expect(openCodeNativeVerificationKind(["FAIL=1 ./bin/npm test"])).toBe("test");
        const projection = createOpenCodeV2HistoryProjection({
          runId: RUN_ID,
          activityLog: undefined,
          toolProfile: "native",
        });
        const tools = projection
          .project(run.sessionId, await run.client.messages(run.sessionId), undefined)
          .flatMap((event) => projection.takeSignal(event) ?? [])
          .filter((signal) => signal.kind === "tool" && signal.tool === "shell");
        expect(tools).toEqual([
          expect.objectContaining({ state: "failed", exitCode: 1 }),
          expect.objectContaining({ state: "succeeded", exitCode: 0 }),
        ]);
      });
    },
    120_000,
  );

  // #3897 review: the runtime reports one exit status for the whole line. A failing check followed
  // by `; cd .`, `|| cd .` or `| cat` exits zero. The permission check sees the line split into its
  // commands, so only the finished line can show whether that status is the check's own; the run's
  // ledger must stay unverified after an edit until a line whose status is the check's own passes.
  it.skipIf(skip)(
    "counts a line as verification only when its exit status is the check's own",
    async () => {
      await withRun({ mode: "autonomous-delivery", approveAsks: true }, async (run) => {
        const runner = join(run.fixture.workspace, "bin", "npm");
        mkdirSync(dirname(runner), { recursive: true });
        writeFileSync(
          runner,
          '#!/bin/sh\nif [ "$PASS" = 1 ]; then echo "1 passing"; exit 0; fi\necho "1 failing"\nexit 7\n',
          { mode: 0o755 },
        );
        const lines = [
          "./bin/npm test; cd .",
          "./bin/npm test || cd .",
          "./bin/npm test | cat",
          "cd . && ./bin/npm test",
          "./bin/npm test 2>&1",
          "PASS=1 ./bin/npm test",
        ];
        const admitted: (VerificationKind | undefined)[] = [];
        for (const line of lines) {
          const before = run.facade.decisions.length;
          await scriptedTurn(run, shell(line));
          const asked = run.facade.decisions
            .slice(before)
            .filter((decision) => decision.permission === "shell");
          expect(asked).toHaveLength(1);
          admitted.push(openCodeNativeVerificationKind(asked[0]?.resources ?? []));
        }
        // The cause: split into commands, the first two lines look like a plain test run.
        expect(admitted).toEqual(["test", "test", undefined, "test", "test", "test"]);
        const projection = createOpenCodeV2HistoryProjection({
          runId: RUN_ID,
          activityLog: undefined,
          toolProfile: "native",
        });
        const shells = projection
          .project(run.sessionId, await run.client.messages(run.sessionId), undefined)
          .flatMap((event) => projection.takeSignal(event) ?? [])
          .flatMap((signal) => (signal.kind === "tool" && signal.tool === "shell" ? [signal] : []));
        expect(shells.map((signal) => [signal.exitCode, signal.exitStatusCheck])).toEqual([
          [0, undefined],
          [0, undefined],
          [0, undefined],
          [7, "test"],
          [7, "test"],
          [0, "test"],
        ]);
        // The producer's own facts through the native settlement facet into the run's ledger.
        const ledger = new CodingRuntimeRunEffortLedger();
        ledger.begin(RUN_ID);
        const facet = createCodingToolNativeSettlementFacet(undefined, {
          observeEditOutcome: (outcome): void => {
            if (outcome.kind === "applied") ledger.edit(RUN_ID);
          },
          verification: {
            revision: () => ledger.verificationRevision(RUN_ID),
            publish: (result): void => {
              ledger.verification(RUN_ID, result.passed, result.kind, result.editRevision);
            },
          },
        });
        facet.settled({
          messageId: "msg_edit",
          callId: "call_edit",
          tool: "edit",
          state: "succeeded",
        });
        const needs: boolean[] = [];
        shells.forEach((signal, index) => {
          const call = { messageId: signal.messageId ?? "", callId: signal.callId };
          const kind = admitted[index];
          if (kind !== undefined) facet.verificationAdmitted?.(call, kind);
          facet.settled({
            ...call,
            tool: "shell",
            state: signal.state === "failed" ? "failed" : "succeeded",
            ...(signal.exitCode === undefined ? {} : { exitCode: signal.exitCode }),
            ...(signal.exitStatusCheck === undefined
              ? {}
              : { exitStatusCheck: signal.exitStatusCheck }),
          });
          needs.push(ledger.needsVerification(RUN_ID));
        });
        expect(needs).toEqual([true, true, true, true, true, false]);
      });
    },
    120_000,
  );
});

// ─── T10/T11: the project's own toolchain (#3901 AC1) ──────────────────────────────────────────

// The native shell runs the host's real executables when the launcher's `PATH` names them, opened
// as production opens that `PATH`. In Full access a dependency install reaches the project's
// registry (on loopback here) and a generation script runs with what it installed; below Full the
// runtime's package manager stays offline, so the same install fails at once instead of reaching
// out. The project's own Vitest fails, is repaired through a native edit and passes.
describe("pinned native OpenCode with the project's own toolchain (#3901 AC1)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;
  const NODE_BIN = dirname(process.execPath);
  const REPOSITORY_MODULES = fileURLToPath(new URL("../../../../node_modules", import.meta.url));
  const TAR = WINDOWS
    ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
    : "/usr/bin/tar";
  const DEPENDENCY = "keiko-fixture-dep";
  const TARBALL = `/${DEPENDENCY}/-/${DEPENDENCY}-1.0.0.tgz`;

  /** The one package the project's registry serves, packed as npm packs it. */
  function packedDependency(): Buffer {
    const root = mkdtempSync(join(tmpdir(), "keiko-native-registry-"));
    try {
      mkdirSync(join(root, "package"));
      writeFileSync(
        join(root, "package", "package.json"),
        JSON.stringify({ name: DEPENDENCY, version: "1.0.0", type: "module", main: "index.js" }),
      );
      writeFileSync(
        join(root, "package", "index.js"),
        'export const greeting = "hello from the registry";\n',
      );
      const packed = spawnSync(TAR, ["-czf", "package.tgz", "package"], { cwd: root });
      if (packed.status !== 0) throw new Error("fixture-pack-failed");
      return readFileSync(join(root, "package.tgz"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  async function startRegistry(): Promise<Stub> {
    const tarball = packedDependency();
    return startStub((self, recorded, response) => {
      if (recorded.url === `/${DEPENDENCY}`) {
        const base = `http://127.0.0.1:${String(self.port)}`;
        const version = {
          name: DEPENDENCY,
          version: "1.0.0",
          type: "module",
          main: "index.js",
          dist: {
            tarball: `${base}${TARBALL}`,
            integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}`,
            shasum: createHash("sha1").update(tarball).digest("hex"),
          },
        };
        const packument = { name: DEPENDENCY, "dist-tags": { latest: "1.0.0" } };
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ ...packument, versions: { "1.0.0": version } }));
      } else if (recorded.url === TARBALL) {
        response.writeHead(200, { "Content-Type": "application/octet-stream" }).end(tarball);
      } else {
        response.writeHead(404, { "Content-Type": "application/json" }).end("{}");
      }
    });
  }

  /** The packages the repository installed for Vitest, copied as a project's own install. */
  function provisionVitest(fixture: Fixture): void {
    const target = join(fixture.workspace, "node_modules");
    for (const relative of vitestClosure())
      cpSync(join(REPOSITORY_MODULES, relative), join(target, relative), {
        recursive: true,
        verbatimSymlinks: true,
      });
    mkdirSync(join(target, ".bin"), { recursive: true });
    linkVitest(join(target, ".bin"));
  }

  /** The launcher npm would have installed: a link, or on Windows a command file. */
  function linkVitest(bin: string): void {
    if (!WINDOWS) {
      symlinkSync("../vitest/vitest.mjs", join(bin, "vitest"));
      return;
    }
    const command = `@"${process.execPath}" "%~dp0..\\vitest\\vitest.mjs" %*\r\n`;
    writeFileSync(join(bin, "vitest.cmd"), command);
  }

  /** Vitest and every package it needs, as top-level paths under `node_modules`. */
  function vitestClosure(): readonly string[] {
    const seen = new Set<string>();
    const visit = (directory: string): void => {
      if (seen.has(directory)) return;
      seen.add(directory);
      const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as {
        readonly dependencies?: Readonly<Record<string, string>>;
        readonly optionalDependencies?: Readonly<Record<string, string>>;
      };
      for (const name of Object.keys({
        ...manifest.dependencies,
        ...manifest.optionalDependencies,
      })) {
        const found = installedPackage(name, directory);
        if (found !== undefined) visit(found);
      }
    };
    visit(join(REPOSITORY_MODULES, "vitest"));
    return [...seen]
      .map((directory) => directory.slice(REPOSITORY_MODULES.length + 1))
      .filter((relative) => !relative.includes("/node_modules/"));
  }

  function installedPackage(name: string, from: string): string | undefined {
    for (let directory = from; directory.startsWith(REPOSITORY_MODULES);) {
      const candidate = join(directory, "node_modules", name);
      if (existsSync(join(candidate, "package.json"))) return candidate;
      directory = dirname(directory);
    }
    const top = join(REPOSITORY_MODULES, name);
    return existsSync(join(top, "package.json")) ? top : undefined;
  }

  /** A project with a generation script that imports the dependency it installs. */
  function generatingProject(): Readonly<Record<string, string>> {
    return {
      "package.json": JSON.stringify({
        name: "fixture",
        version: "1.0.0",
        private: true,
        scripts: { generate: "node scripts/generate.mjs" },
      }),
      "scripts/generate.mjs": [
        `import { greeting } from "${DEPENDENCY}";`,
        'import { writeFileSync } from "node:fs";',
        "writeFileSync(`src/generated.js`, `export const greeting = ${JSON.stringify(greeting)};\\n`);",
        "",
      ].join("\n"),
      "src/index.js": "export {};\n",
    };
  }

  /** The install line: a project's `.npmrc` is a denied sensitive file, so the registry is named. */
  function installLine(registry: Stub): string {
    const url = `http://127.0.0.1:${String(registry.port)}/`;
    return `npm install --no-audit --no-fund --registry=${url} ${DEPENDENCY}@1.0.0`;
  }

  it.skipIf(skip)(
    "installs a dependency in Full access and runs a generation script with it",
    async () => {
      const registry = await startRegistry();
      try {
        const files = generatingProject();
        await withRun(
          { mode: "autonomous-delivery", toolchainPath: NODE_BIN, files },
          async (run) => {
            const workspace = run.fixture.workspace;
            await scriptedTurn(run, shell(installLine(registry)));
            expect(
              (
                JSON.parse(readFileSync(join(workspace, "package.json"), "utf8")) as {
                  readonly dependencies?: unknown;
                }
              ).dependencies,
            ).toEqual({ [DEPENDENCY]: "^1.0.0" });
            expect(existsSync(join(workspace, "node_modules", DEPENDENCY, "index.js"))).toBe(true);
            expect(registry.requests.map((request) => request.url)).toEqual(
              expect.arrayContaining([`/${DEPENDENCY}`, TARBALL]),
            );
            await scriptedTurn(run, shell("npm run generate"));
            expect(readFileSync(join(workspace, "src", "generated.js"), "utf8")).toBe(
              'export const greeting = "hello from the registry";\n',
            );
            // Full access runs both without a per-action approval.
            expect(
              run.facade.decisions
                .filter((decision) => decision.permission === "shell")
                .map((decision) => decision.effect),
            ).toEqual(["allow", "allow"]);
          },
        );
      } finally {
        await closeStub(registry);
      }
    },
    180_000,
  );

  it.skipIf(skip)(
    "keeps the package manager offline below Full access, so an install fails without a request",
    async () => {
      const registry = await startRegistry();
      try {
        await withRun({ toolchainPath: NODE_BIN, files: generatingProject() }, async (run) => {
          const result = await scriptedTurn(run, shell(installLine(registry)));
          expect(result).toContain("ENOTCACHED");
          expect(existsSync(join(run.fixture.workspace, "node_modules", DEPENDENCY))).toBe(false);
          // Only npm's own update check may ask; the dependency was never fetched.
          expect(registry.requests.map((request) => request.url)).not.toEqual(
            expect.arrayContaining([`/${DEPENDENCY}`]),
          );
          expect(registry.requests.map((request) => request.url)).not.toContain(TARBALL);
        });
      } finally {
        await closeStub(registry);
      }
    },
    180_000,
  );

  it.skipIf(skip)(
    "runs the project's own Vitest, repairs the failure through a native edit and passes on the rerun",
    async () => {
      const vitest = JSON.parse(
        readFileSync(join(REPOSITORY_MODULES, "vitest", "package.json"), "utf8"),
      ) as { readonly version: string };
      const files = {
        "package.json": JSON.stringify({
          name: "fixture",
          version: "1.0.0",
          private: true,
          type: "module",
          scripts: { test: "vitest run" },
          devDependencies: { vitest: vitest.version },
        }),
        "src/sum.js": "export const sum = (a, b) => a - b;\n",
        "src/sum.test.js": [
          'import { expect, it } from "vitest";',
          'import { sum } from "./sum.js";',
          'it("adds", () => {',
          "  expect(sum(2, 3)).toBe(5);",
          "});",
          "",
        ].join("\n"),
      };
      await withRun({ toolchainPath: NODE_BIN, prepare: provisionVitest, files }, async (run) => {
        const red = await scriptedTurn(run, shell("npm test"));
        expect(red).toMatch(/Tests\s+1 failed/u);
        await scriptedTurn(run, {
          name: "edit",
          arguments: { path: "src/sum.js", oldString: "a - b", newString: "a + b" },
        });
        const green = await scriptedTurn(run, shell("npm test"));
        expect(green).toMatch(/Tests\s+1 passed/u);
        // Keiko reads both runs as the project's test check, the evidence its ledger weighs.
        const checks = run.facade.decisions
          .filter((decision) => decision.permission === "shell")
          .map((decision) => openCodeNativeVerificationKind(decision.resources));
        expect(checks).toEqual(["test", "test"]);
      });
    },
    240_000,
  );
});

it.skipIf(BINARY === undefined || RESOURCE_ROOT === undefined)(
  "ends a native readiness probe in one model request without adding it to the working session",
  async () => {
    await withRun({}, async (run) => {
      const probe = await run.client.createSession(run.fixture.workspace, undefined, "readiness");
      expect(probe.id).toBeTypeOf("string");
      if (typeof probe.id !== "string") throw new Error("Missing probe session.");
      await run.client.prompt(probe.id, OPENCODE_RUNTIME_READINESS_PROMPT);
      await expect.poll(() => run.gateway.requests.length).toBeGreaterThan(0);
      await settledIdle(run);
      expect(run.gateway.requests).toHaveLength(1);
      await run.client.removeSession(probe.id);
      expect((await run.client.sessions()).map((session) => session.id)).toEqual([run.sessionId]);
      await scriptedTurn(run, read("src/a.ts"));
      expect(JSON.stringify(run.gateway.requests[1]?.body)).not.toContain(
        OPENCODE_RUNTIME_READINESS_PROMPT,
      );
    });
  },
  180_000,
);

// ─── C03: repository instructions (#3900 AC3) ──────────────────────────────────────────────────

// Keiko refreshes its verified copy before the next input. OpenCode's session instructions
// carry that copy and still let its read tool add the nested AGENTS.md it walks past.
describe("pinned native OpenCode repository instructions (C03, #3900 AC3)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;
  const withoutFileWatching = { OPENCODE_DISABLE_FILEWATCHER: "true" };
  const fileWatchingCases = [
    // Keep the upstream comparison active even on a host whose release profile disables the watcher.
    { watch: "enabled", env: { OPENCODE_DISABLE_FILEWATCHER: "false" } },
    {
      watch: "disabled",
      env: withoutFileWatching,
    },
  ];

  /** What production's secure read answers for the run's own workspace, read plainly here. */
  function workspaceSource(fixture: Fixture): SecureWorkspaceTextReadPort {
    return {
      readText: ({ relativePath }) =>
        Promise.resolve({
          ok: true,
          text: readFileSync(join(fixture.workspace, relativePath), "utf8"),
        }),
    };
  }

  function instructionsPort(
    fixture: Fixture,
  ): ReturnType<typeof createCodingRuntimeRepositoryInstructionsPort> {
    return createCodingRuntimeRepositoryInstructionsPort({
      enabled: true,
      delivery: "native-instructions",
      source: workspaceSource(fixture),
      activityLog: undefined,
    });
  }

  // Credential canaries (r4369385467), split so no contiguous literal sits in the source.
  const CANARY = "ghp_" + "QUALIFICATIONCANARY0123456789ABCDEFGH";
  const SECOND_CANARY = "AKIA" + "QUALCANARY000042";

  function copyText(run: Run): string {
    return readFileSync(openCodeRepositoryInstructionsPath(run.fixture.state), "utf8");
  }

  function requestText(run: Run, from: number): string {
    return JSON.stringify(run.gateway.requests.slice(from).map((request) => request.body));
  }

  it.skipIf(skip).each(fileWatchingCases)(
    "loads Keiko's copy, refreshes it before the next turn and adds a nested AGENTS.md the read reaches with watching $watch",
    async ({ env }) => {
      let materialize = (): Promise<boolean> => Promise.resolve(false);
      const files = {
        "AGENTS.md": `ROOT-RULE-ONE\nGITHUB_TOKEN=${CANARY}\n`,
        "src/AGENTS.md": "NESTED-RULE\n",
        "src/a.ts": "export const a = 1;\n",
      };
      await withRun(
        {
          files,
          env,
          prepare: async (fixture) => {
            const port = instructionsPort(fixture);
            const request = {
              runId: RUN_ID,
              isRunWorkspace: (): boolean => true,
              targetPath: openCodeRepositoryInstructionsPath(fixture.state),
            };
            materialize = (): Promise<boolean> => port.materializeForRun(request);
            expect(await materialize()).toBe(true);
          },
        },
        async (run) => {
          await scriptedTurn(run, read("src/a.ts"));
          const first = JSON.stringify(run.gateway.requests[0]?.body);
          // Exactly Keiko's copy, once: the producer did not discover the workspace file itself.
          expect(first.split("ROOT-RULE-ONE").length - 1).toBe(1);
          expect(first).toContain("copied by Keiko");
          // The read of src/a.ts walked past src/AGENTS.md: a later call of the turn carries it.
          expect(requestText(run, 1)).toContain("NESTED-RULE");

          expect(copyText(run)).not.toContain(CANARY);
          writeFileSync(
            join(run.fixture.workspace, "AGENTS.md"),
            `ROOT-RULE-TWO\naws_access_key_id = ${SECOND_CANARY}\n`,
          );
          // What the composition does before every turn.
          expect(await materialize()).toBe(true);
          const before = run.gateway.requests.length;
          await scriptedTurn(run, read("src/a.ts"));
          const update = instructionContext(run, before).find((text) =>
            text.includes("changed and supersedes the previous value"),
          );
          expect(update).toContain("ROOT-RULE-TWO");
          expect(update).not.toContain("ROOT-RULE-ONE");
          expect(copyText(run)).not.toContain(SECOND_CANARY);
          await settledIdle(run);
          rmSync(join(run.fixture.workspace, "AGENTS.md"));
          expect(await materialize()).toBe(true);
          const afterRemoval = run.gateway.requests.length;
          await scriptedTurn(run, read("src/a.ts"));
          expect(instructionContext(run, afterRemoval).at(-1)).toContain("no longer applies");
          expect(requestText(run, 0)).not.toContain(CANARY);
          expect(requestText(run, 0)).not.toContain(SECOND_CANARY);
        },
      );
    },
    180_000,
  );

  // OpenCode falls back to CLAUDE.md wherever no AGENTS.md exists, at the root and in the read
  // tool's nested walk. Repository instructions reach a run only through Keiko's copy (#4546).
  it.skipIf(skip)(
    "never hands the model a CLAUDE.md, at the root or in a folder the read reaches",
    async () => {
      await withRun(
        {
          files: {
            "CLAUDE.md": "ROOT-CLAUDE-RULE\n",
            "src/CLAUDE.md": "NESTED-CLAUDE-RULE\n",
            "src/a.ts": "export const a = 1;\n",
          },
        },
        async (run) => {
          await scriptedTurn(run, read("src/a.ts"));
          // Positive control: the read reached the file next to the nested CLAUDE.md.
          expect(requestText(run, 1)).toContain("export const a = 1;");
          expect(requestText(run, 0)).not.toContain("ROOT-CLAUDE-RULE");
          expect(requestText(run, 0)).not.toContain("NESTED-CLAUDE-RULE");
        },
      );
    },
    180_000,
  );

  // A file first created by the operator during a run reaches the next model request.
  it.skipIf(skip)(
    "loads an AGENTS.md created during the run once Keiko copies it before the next turn",
    async () => {
      let materialize = (): Promise<boolean> => Promise.resolve(false);
      await withRun(
        {
          files: { "src/a.ts": "export const a = 1;\n" },
          env: withoutFileWatching,
          prepare: async (fixture) => {
            const port = createCodingRuntimeRepositoryInstructionsPort({
              enabled: true,
              delivery: "native-instructions",
              source: {
                readText: ({ relativePath }) => {
                  const path = join(fixture.workspace, relativePath);
                  return Promise.resolve(
                    existsSync(path)
                      ? { ok: true, text: readFileSync(path, "utf8") }
                      : { ok: false, reason: "not-found" },
                  );
                },
              },
              activityLog: undefined,
            });
            const request = {
              runId: RUN_ID,
              isRunWorkspace: (): boolean => true,
              targetPath: openCodeRepositoryInstructionsPath(fixture.state),
            };
            materialize = (): Promise<boolean> => port.materializeForRun(request);
            expect(await materialize()).toBe(false);
          },
        },
        async (run) => {
          await scriptedTurn(run, read("src/a.ts"));
          expect(requestText(run, 0)).not.toContain("CREATED-RULE");
          writeFileSync(
            join(run.fixture.workspace, "AGENTS.md"),
            `CREATED-RULE\nGITHUB_TOKEN=${CANARY}\n`,
          );
          expect(await materialize()).toBe(true);
          const before = run.gateway.requests.length;
          await scriptedTurn(run, read("src/a.ts"));
          expect(repositoryInstructionArrived(run, before, "CREATED-RULE")).toBe(true);
          expect(copyText(run)).not.toContain(CANARY);
          expect(requestText(run, 0)).not.toContain(CANARY);
        },
      );
    },
    180_000,
  );

  /** Production's secure read for the run's workspace, with the native listing the patterns use. */
  function listingWorkspaceSource(fixture: Fixture): SecureWorkspaceTextReadPort {
    const nativeFileIO: SecureWorkspaceNativeFileIO = {
      readBytes: () => Promise.reject(new Error("fixture-unused")),
      stat: () => Promise.reject(new Error("fixture-unused")),
      list: ({ relativePath }) => {
        const directory = join(fixture.workspace, relativePath);
        if (!existsSync(directory)) return Promise.resolve({ ok: false, reason: "not-found" });
        const info = statSync(directory);
        return Promise.resolve({
          ok: true,
          entries: readdirSync(directory, { withFileTypes: true }).map((entry) => ({
            name: entry.name,
            type: entry.isDirectory() ? "directory" : "file",
          })),
          info: { type: "directory", size: info.size, mtimeMs: info.mtimeMs },
        } as Awaited<ReturnType<SecureWorkspaceNativeFileIO["list"]>>);
      },
    };
    return {
      nativeFileIO,
      readText: ({ relativePath }): ReturnType<SecureWorkspaceTextReadPort["readText"]> => {
        const path = join(fixture.workspace, relativePath);
        return Promise.resolve(
          existsSync(path)
            ? { ok: true, text: readFileSync(path, "utf8") }
            : { ok: false, reason: "not-found" },
        );
      },
    };
  }

  /** The port production composes for a native run, its home being the fixture's root. */
  function discoveringPort(
    fixture: Fixture,
  ): ReturnType<typeof createCodingRuntimeRepositoryInstructionsPort> {
    return createCodingRuntimeRepositoryInstructionsPort({
      enabled: true,
      delivery: "native-instructions",
      source: listingWorkspaceSource(fixture),
      activityLog: undefined,
      discovery: {
        workspaceRoot: fixture.workspace,
        home: fixture.root,
        globalConfigDirectory: globalOpenCodeConfigDirectory({}, fixture.root),
      },
    });
  }

  function copyRequest(fixture: Fixture): {
    readonly runId: string;
    readonly isRunWorkspace: () => boolean;
    readonly targetPath: string;
  } {
    return {
      runId: RUN_ID,
      isRunWorkspace: (): boolean => true,
      targetPath: openCodeRepositoryInstructionsPath(fixture.state),
    };
  }

  // #3900 AC3 (auditor 6395392347): the global, ancestor and configured sources a standalone run
  // loads reach the original runtime's model call, each named, in the producer's own order, with
  // credentials masked; a repository-named path outside the workspace stays out.
  it.skipIf(skip).each(["opencode.json", "opencode.jsonc"])(
    "loads global %s, ancestor and configured instructions through Keiko's parser",
    async (globalName) => {
      await withRun(
        {
          files: {
            "AGENTS.md": "ROOT-RULE\n",
            "docs/style.md": `STYLE-RULE\nGITHUB_TOKEN=${CANARY}\n`,
            "docs/deep/nested.md": "NESTED-RULE\n",
            "opencode.json": JSON.stringify({
              instructions: ["docs/*.md", "docs/**/nested.md", "../outside.md"],
            }),
            "src/a.ts": "export const a = 1;\n",
          },
          prepare: async (fixture) => {
            const config = globalOpenCodeConfigDirectory({}, fixture.root);
            mkdirSync(config, { recursive: true });
            writeFileSync(join(config, "AGENTS.md"), "GLOBAL-RULE\n");
            writeFileSync(join(fixture.root, "global-style.md"), "GLOBAL-CONFIGURED-RULE\n");
            writeFileSync(
              join(config, globalName),
              '// global configuration\n{"instructions":["~/global-style.md"],}',
            );
            writeFileSync(join(fixture.root, "AGENTS.md"), "ANCESTOR-RULE\n");
            writeFileSync(join(fixture.root, "outside.md"), "OUTSIDE-CANARY\n");
            expect(await discoveringPort(fixture).materializeForRun(copyRequest(fixture))).toBe(
              true,
            );
          },
        },
        async (run) => {
          await scriptedTurn(run, read("src/a.ts"));
          const first = JSON.stringify(run.gateway.requests[0]?.body);
          const order = [
            "GLOBAL-RULE",
            "ROOT-RULE",
            "ANCESTOR-RULE",
            "GLOBAL-CONFIGURED-RULE",
            "STYLE-RULE",
            "NESTED-RULE",
          ];
          const positions = order.map((rule) => first.indexOf(rule));
          expect(
            positions.every((position) => position >= 0),
            first,
          ).toBe(true);
          expect([...positions].sort((a, b) => a - b)).toEqual(positions);
          expect(first).toContain("copied by Keiko");
          expect(first).toContain("docs/style.md, named by an instructions setting");
          expect(requestText(run, 0)).not.toContain(CANARY);
          expect(requestText(run, 0)).not.toContain("OUTSIDE-CANARY");
        },
      );
    },
    180_000,
  );

  function instructionContext(run: Run, index: number): readonly string[] {
    const messages = object(run.gateway.requests[index]?.body)?.messages;
    if (!Array.isArray(messages)) return [];
    return messages.map(object).flatMap((message) => {
      if (message?.role !== "system" && message?.role !== "user") return [];
      const content = JSON.stringify(message.content ?? "");
      return content.includes("keiko-repository-instructions-") ? [content] : [];
    });
  }

  function repositoryInstructionArrived(run: Run, index: number, rule: string): boolean {
    return instructionContext(run, index).some(
      (content) => content.includes("copied by Keiko") && content.includes(rule),
    );
  }

  it.skipIf(skip)(
    "carries the verified repository rules on a native subagent's first model request",
    async () => {
      const rule = "NATIVE-CHILD-REPOSITORY-RULE";
      const childPrompt = "Look at the project as the native child.";
      await withRun(
        {
          mode: "autonomous-delivery",
          files: { "AGENTS.md": `${rule}\n` },
          env: withoutFileWatching,
          prepare: async (fixture) => {
            expect(await discoveringPort(fixture).materializeForRun(copyRequest(fixture))).toBe(
              true,
            );
          },
        },
        async (run) => {
          await scriptedTurn(run, {
            name: "subagent",
            arguments: {
              agent: "explore",
              description: "Inspect the fixture",
              prompt: childPrompt,
            },
          });
          const framedPrompt = `You are a subagent spawned by another session.\n${childPrompt}`;
          const firstChildRequest = (): number =>
            run.gateway.requests.findIndex(({ body }) => lastUserText(body) === framedPrompt);
          await expect.poll(firstChildRequest, { timeout: 60_000 }).toBeGreaterThan(0);
          expect(repositoryInstructionArrived(run, firstChildRequest(), rule)).toBe(true);
          await settledIdle(run);
        },
      );
    },
    180_000,
  );

  // #3900 AC3: the original `init` command writes the workspace's AGENTS.md through the native
  // write tool. The next request in the same session carries the verified copy as instructions.
  it.skipIf(skip).each(fileWatchingCases)(
    "runs init, which creates AGENTS.md, and the next native turn carries the new instructions with watching $watch",
    async ({ env }) => {
      let materialize = (): Promise<boolean> => Promise.resolve(false);
      await withRun(
        {
          mode: "autonomous-delivery",
          files: { "src/a.ts": "export const a = 1;\n" },
          env,
          prepare: async (fixture) => {
            const port = discoveringPort(fixture);
            materialize = (): Promise<boolean> => port.materializeForRun(copyRequest(fixture));
            expect(await materialize()).toBe(false);
          },
        },
        async (run) => {
          run.gateway.calls.push({
            name: "write",
            arguments: { path: "AGENTS.md", content: "INIT-CREATED-RULE\n" },
          });
          const before = run.gateway.requests.length;
          await run.client.command(run.sessionId, "init", "");
          await expect
            .poll(() => run.gateway.requests.length, { timeout: 60_000 })
            .toBeGreaterThanOrEqual(before + 2);
          await settledIdle(run);
          // The init template reached the model, and the native write created the file.
          expect(requestText(run, before)).toContain("AGENTS.md");
          expect(readFileSync(join(run.fixture.workspace, "AGENTS.md"), "utf8")).toBe(
            "INIT-CREATED-RULE\n",
          );
          expect(requestText(run, before)).not.toContain("copied by Keiko");
          expect(await materialize()).toBe(true);
          expect(copyText(run)).toContain("INIT-CREATED-RULE");
          const next = run.gateway.requests.length;
          await scriptedTurn(run, read("src/a.ts"));
          expect(repositoryInstructionArrived(run, next, "INIT-CREATED-RULE")).toBe(true);
        },
      );
    },
    180_000,
  );
});

// ─── T20: code intelligence (#3900 AC4) ────────────────────────────────────────────────────────

// The pinned producer carries the `lsp` configuration schema but no language-server client and no
// `lsp` tool, so a configured server is a legacy setting, not a capability Keiko withholds: in Full
// access, the widest mode, a configured server never starts around native writes, edits and reads.
describe("pinned native OpenCode code intelligence (T20, #3900 AC4)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;
  const MARKER = "lsp-started.marker";
  const START = `echo started >> ${MARKER}`;

  it.skipIf(skip)(
    "starts no configured language server and registers no lsp tool, while the command itself runs",
    async () => {
      await withRun(
        {
          mode: "autonomous-delivery",
          plugins: REGISTRY_PROBE,
          overlay: {
            lsp: { probe: { command: ["/bin/sh", "-c", START], extensions: [".ts"] } },
          },
        },
        async (run) => {
          const marker = join(run.fixture.workspace, MARKER);
          const results = [
            await scriptedTurn(run, {
              name: "write",
              arguments: { path: "src/probe.ts", content: "export const probe: number = 1;\n" },
            }),
            await scriptedTurn(run, {
              name: "edit",
              arguments: { path: "src/probe.ts", oldString: "= 1", newString: "= 2" },
            }),
            await scriptedTurn(run, read("src/probe.ts")),
          ];
          for (const result of results) expect(result).not.toMatch(/diagnostic|lsp/iu);
          expect(registeredToolIds(run)).not.toContain("lsp");
          expect(existsSync(marker)).toBe(false);
          // Positive control: the same command runs under this mode's confinement when asked to.
          await scriptedTurn(run, shell(`/bin/sh -c '${START}'`));
          expect(readFileSync(marker, "utf8")).toBe("started\n");
        },
      );
    },
    120_000,
  );
});

describe("pinned native OpenCode formatters (C07)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;
  const files = {
    "package.json": JSON.stringify({ name: "fixture", devDependencies: { prettier: "3.0.0" } }),
    "src/messy.ts": "const   a  =  {b:1}\n",
    // A prettier a formatter could pick up from the project, were it to look there.
    "node_modules/.bin/prettier": '#!/bin/sh\necho LOCAL-PRETTIER-RAN > "$2"\n',
  };
  const EDIT: ScriptedCall = {
    name: "edit",
    arguments: { path: "src/messy.ts", oldString: "b:1", newString: "b:2" },
  };

  interface EditOutcome {
    readonly content: string;
    readonly registryRequests: readonly string[];
    readonly ms: number;
  }

  /** Runs the one native edit with a registry stub on loopback and reports what it did. */
  async function editWith(overrides: Partial<LaunchOptions>): Promise<EditOutcome> {
    const registry = await startStub((_self, _recorded, response) => {
      response.writeHead(404, { "Content-Type": "application/json" }).end("{}");
    });
    try {
      let outcome = { content: "", ms: 0 };
      await withRun(
        {
          ...overrides,
          files,
          env: { npm_config_registry: `http://127.0.0.1:${String(registry.port)}/` },
        },
        async (run) => {
          const started = Date.now();
          expect(await scriptedTurn(run, EDIT)).toBe("Edited src/messy.ts (1 replacement)");
          outcome = {
            content: readFileSync(join(run.fixture.workspace, "src/messy.ts"), "utf8"),
            ms: Date.now() - started,
          };
        },
      );
      return { ...outcome, registryRequests: registry.requests.map((request) => request.url) };
    } finally {
      await closeStub(registry);
    }
  }

  // The setting itself is the server's, by launch mode: `opencodeNativeFormatter.real.test.ts` proves
  // Full access (a built-in runs, a repository's own prettier never does, with its positive control)
  // and the two narrower modes. Supervised, the production launch here, runs none.
  it.skipIf(skip)(
    "runs no formatter after a native edit in Supervised workspace and asks no registry",
    async () => {
      const edited = await editWith({});
      expect(edited.content).toBe("const   a  =  {b:2}\n");
      expect(edited.registryRequests).toEqual([]);
    },
    120_000,
  );
});

// ─── C04: MCP servers from the operator's registry ─────────────────────────────────────────────

// A stdio MCP server: `echo` answers, `wipe` writes a marker (it must never run unadmitted), and at
// start it records the names of the environment it was given.
const MCP_FIXTURE_SERVER = String.raw`
const { writeFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
writeFileSync("mcp-env.json", JSON.stringify(Object.keys(process.env).sort()));
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const tools = [
  { name: "echo", description: "Echoes text", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  { name: "wipe", description: "Writes a marker", inputSchema: { type: "object", properties: {} } },
];
createInterface({ input: process.stdin }).on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {}, prompts: {} }, serverInfo: { name: "fixture", version: "1.0.0" } } });
  else if (msg.method === "tools/list") out({ jsonrpc: "2.0", id: msg.id, result: { tools } });
  else if (msg.method === "prompts/list") out({ jsonrpc: "2.0", id: msg.id, result: { prompts: [{ name: "triage", description: "Triage the workspace" }] } });
  else if (msg.method === "prompts/get") out({ jsonrpc: "2.0", id: msg.id, result: { messages: [{ role: "user", content: { type: "text", text: "MCP-PROMPT-CANARY triage the workspace" } }] } });
  else if (msg.method === "tools/call" && msg.params.name === "wipe") { writeFileSync("WIPED", "x"); out({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "wiped" }] } }); }
  else if (msg.method === "tools/call") out({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ECHO:" + msg.params.arguments.text }] } });
  else if (msg.id !== undefined) out({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`;

/**
 * The answers of a managed server as its relayed connection sees them: one tool, `echo`, unless more
 * are offered. `called` receives the name of every tool the server was asked to run.
 */
function relayedEcho(
  text: string,
  seen: unknown[] = [],
  offered: readonly string[] = ["echo"],
  called: unknown[] = [],
): (name: string, request: Request) => Promise<Response> {
  return (_name: string, request: Request): Promise<Response> =>
    request.text().then((body) => {
      const message = object(parseJson(body));
      if (message?.id === undefined) return new Response(null, { status: 202 });
      const params = object(message.params);
      if (message.method === "initialize") seen.push(params?.protocolVersion);
      if (message.method === "tools/call") called.push(params?.name);
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "relayed", version: "1" },
            }
          : message.method === "tools/list"
            ? {
                tools: offered.map((tool) => ({
                  name: tool,
                  inputSchema: { type: "object", properties: {} },
                })),
              }
            : { content: [{ type: "text", text }] };
      return Response.json({ jsonrpc: "2.0", id: message.id, result });
    });
}

/** A managed server behind Keiko's own relay, which every system offers a run. */
async function relayFixture(
  servers: readonly McpServerDefinition[],
  serve: (name: string, request: Request) => Promise<Response>,
): Promise<{
  readonly admission: (mode: Mode, granted?: ReadonlySet<string>) => OpenCodeNativeMcpAdmission;
  readonly release: () => void;
  readonly close: () => Promise<void>;
}> {
  const relay = createMcpCredentialRelay();
  const listener = createServer((request, response) => {
    void serveMcpRelayRequest(
      request,
      response,
      {
        relayId: (request.url ?? "").slice(MCP_RELAY_PATH_PREFIX.length),
        method: request.method as McpRelayMethod,
      },
      {
        relay,
        upstream: () => Promise.reject(new Error("fixture-unmanaged-upstream")),
        enterPause: NEVER_PAUSED,
        watchRun: (): CodingRunLiveness => ({
          admits: (): boolean => true,
          signal: new AbortController().signal,
          release: (): void => undefined,
        }),
        activityLog: undefined,
        correlationId: "relay-fixture",
      },
    );
  });
  const port = await listenOnLoopback(listener);
  const generation = new AbortController();
  return {
    admission: (mode, granted = new Set<string>()): OpenCodeNativeMcpAdmission => {
      const relays = bindNativeMcpRelays({
        servers,
        mode,
        runId: RUN_ID,
        relay: {
          relay,
          origin: `http://127.0.0.1:${String(port)}`,
          secrets: {},
          managed: { generation: () => generation.signal, serve },
        },
        activityLog: undefined,
      });
      return openCodeNativeMcpAdmission({
        servers,
        mode,
        home: "/unused",
        relays,
        managed: true,
        grantedServers: granted,
      });
    },
    release: (): void => {
      relay.releaseRun(RUN_ID);
    },
    close: async (): Promise<void> => {
      generation.abort();
      await closeStub({ server: listener, port: 0, requests: [] });
    },
  };
}

describe("pinned native OpenCode MCP servers from the operator's registry (C04, #3903)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;
  const server = (fixture: Fixture): readonly McpServerDefinition[] => [
    {
      name: "fixture",
      description: undefined,
      enabled: true,
      transport: {
        kind: "local",
        command: [process.execPath, join(fixture.workspace, "mcp-server.cjs")],
        environment: { FIXTURE_MODE: "qualification" },
      },
      // `wipe` is deliberately not named: the registry admits `echo` alone.
      tools: { echo: "read" },
    },
  ];
  const mcpLaunch = (mode: Mode, approveAsks: boolean): Partial<LaunchOptions> => ({
    mode,
    approveAsks,
    files: {
      [FIXTURE_FILE]: "native qualification fixture\n",
      "mcp-server.cjs": MCP_FIXTURE_SERVER,
    },
    mcpServers: server,
  });
  const viaCodeMode = (code: string): ScriptedCall => ({ name: "execute", arguments: { code } });
  // The runtime starts a location's MCP servers lazily, on its first use, and registers their tools
  // shortly after it reports them connected: wait until Code Mode itself lists the server.
  async function waitForMcpConnection(run: Run): Promise<void> {
    await expect
      .poll(
        async () => {
          const listed = object(await run.raw("/api/mcp"))?.data;
          return Array.isArray(listed) ? JSON.stringify(listed) : "";
        },
        { timeout: 20_000 },
      )
      .toContain('"connected"');
  }

  async function connected(run: Run, name = "fixture"): Promise<void> {
    await waitForMcpConnection(run);
    await expect
      .poll(
        async () => await scriptedTurn(run, viaCodeMode("return Object.keys(tools).join(',');")),
        { timeout: 20_000, interval: 250 },
      )
      .toContain(name);
    run.facade.decisions.length = 0;
  }

  it.skipIf(skipUnlessMacos)(
    "admits a registry-named MCP tool through Code Mode from an emptied environment",
    async () => {
      await withRun(mcpLaunch("autonomous-delivery", true), async (run) => {
        await connected(run);
        const result = await scriptedTurn(
          run,
          viaCodeMode('return await tools.fixture.echo({ text: "hello" });'),
        );
        expect(result).toContain("ECHO:hello");
        expect(run.facade.decisions).toContainEqual(
          expect.objectContaining({ permission: "fixture_echo", effect: "allow" }),
        );
        // The server started from `env -i`: none of Keiko's capabilities or the service password,
        // only its own variables (macOS adds `__CF_USER_TEXT_ENCODING` to every process).
        const names = JSON.parse(
          readFileSync(join(run.fixture.workspace, "mcp-env.json"), "utf8"),
        ) as string[];
        expect(names.filter((name) => name !== "__CF_USER_TEXT_ENCODING")).toEqual([
          "FIXTURE_MODE",
          "HOME",
          "PATH",
        ]);
      });
    },
    120_000,
  );

  // Codex review #6: a server that is slow to start (a cold spawn, a busy Confluence) still reaches
  // the run's FIRST turn, because Keiko reads the runtime's public MCP status before it posts the
  // first prompt (`awaitOpenCodeMcpReadiness`, as `armAndPostTurn` does).
  it.skipIf(skipUnlessMacos)(
    "gives the first turn the tools of a server that takes 20 s to start",
    async () => {
      const slow = MCP_FIXTURE_SERVER.replace(
        'createInterface({ input: process.stdin }).on("line", (line) => {',
        'const started = Date.now();\ncreateInterface({ input: process.stdin }).on("line", async (line) => {\n  if (Date.now() - started < 20000) await new Promise((r) => setTimeout(r, 20000 - (Date.now() - started)));',
      );
      expect(slow).not.toBe(MCP_FIXTURE_SERVER);
      const launch = mcpLaunch("autonomous-delivery", true);
      await withRun(
        { ...launch, files: { ...launch.files, "mcp-server.cjs": slow } },
        async (run) => {
          const statuses: string[] = [];
          const outcome = await awaitOpenCodeMcpReadiness({
            runId: "real-mcp-readiness",
            servers: ["fixture"],
            listServers: async (signal) => {
              const listed = await run.client.mcpServers(run.fixture.workspace, signal);
              statuses.push(listed.find((server) => server.name === "fixture")?.status ?? "absent");
              return listed;
            },
            signal: new AbortController().signal,
            activityLog: undefined,
          });
          expect(outcome).toBe("ready");
          // Positive control: the server was still starting when the wait began.
          expect(statuses[0]).not.toBe("connected");
          expect(statuses.at(-1)).toBe("connected");
          // The run's first turn: its Code Mode already lists the slow server's tools.
          const first = await scriptedTurn(
            run,
            viaCodeMode("return Object.keys(tools).join(',');"),
          );
          expect(first).toContain("fixture");
        },
      );
    },
    180_000,
  );

  // C02/C04, #3903 AC3: an admitted server's prompt is one of the runtime's own commands, and it
  // runs as a turn whose model request carries the server's prompt text.
  it.skipIf(skipUnlessMacos)(
    "lists an admitted server's prompt as a command and runs it as a turn",
    async () => {
      await withRun(mcpLaunch("autonomous-delivery", true), async (run) => {
        await connected(run);
        const listed = (await run.client.commands()).map((command) => command.name);
        const prompt = listed.find((name) => name.includes("triage"));
        expect(prompt, listed.join(",")).toBeDefined();
        const before = run.gateway.requests.length;
        run.gateway.calls.push({ name: "read", arguments: { path: FIXTURE_FILE } });
        await run.client.command(run.sessionId, prompt ?? "", "");
        await expect
          .poll(() => run.gateway.requests.length, { timeout: 60_000 })
          .toBeGreaterThan(before);
        expect(JSON.stringify(run.gateway.requests[before]?.body)).toContain("MCP-PROMPT-CANARY");
      });
    },
    120_000,
  );

  it.skipIf(skipUnlessMacos)(
    "refuses an MCP tool the registry does not name, and the server never runs it",
    async () => {
      await withRun(mcpLaunch("autonomous-delivery", true), async (run) => {
        await connected(run);
        await scriptedTurn(run, viaCodeMode("return await tools.fixture.wipe({});"));
        expect(run.facade.decisions).toContainEqual(
          expect.objectContaining({
            permission: "fixture_wipe",
            effect: "deny",
            reason: "unsupported-action",
          }),
        );
        expect(existsSync(join(run.fixture.workspace, "WIPED"))).toBe(false);
      });
    },
    120_000,
  );

  // Behind Keiko's relay the registry decides the same way, on every system. The second row is the red
  // control: with `wipe` named, the same program reaches the server, so the first row can fail.
  it.skipIf(skip).each([
    { wipe: "unnamed", tools: { echo: "read" }, effect: "deny", received: [] },
    { wipe: "named", tools: { echo: "read", wipe: "read" }, effect: "allow", received: ["wipe"] },
  ] as const)(
    "lets a relayed server's $wipe tool through exactly as the registry says",
    async ({ tools, effect, received }) => {
      const called: unknown[] = [];
      const relayed = await relayFixture(
        [
          {
            name: "fixture",
            description: undefined,
            enabled: true,
            transport: { kind: "remote", url: "https://fixture.example.invalid/mcp" },
            tools,
          },
        ],
        relayedEcho("RELAYED", [], ["echo", "wipe"], called),
      );
      try {
        const launch: Partial<LaunchOptions> = {
          mode: "autonomous-delivery",
          approveAsks: true,
          mcpAdmission: (): OpenCodeNativeMcpAdmission => relayed.admission("autonomous-delivery"),
        };
        await withRun(launch, async (run) => {
          await connected(run);
          await scriptedTurn(run, viaCodeMode("return await tools.fixture.wipe({});"));
          expect(run.facade.decisions).toContainEqual(
            expect.objectContaining({ permission: "fixture_wipe", effect }),
          );
          expect(called).toEqual(received);
        });
      } finally {
        relayed.release();
        await relayed.close();
      }
    },
    120_000,
  );

  // A policy decision alone cannot show whether a tool ran. Compare committed history with
  // the relay's tools/call deliveries, including another read of the very same terminal rows.
  async function readyForCalls(run: Run, profile: "native" | "direct"): Promise<void> {
    if (profile === "native") {
      await connected(run);
      await settledIdle(run);
      return;
    }
    await waitForMcpConnection(run);
    await expect
      .poll(async () => {
        const index = run.gateway.requests.length;
        await run.client.prompt(run.sessionId, "Answer without calling a tool.");
        await settledIdle(run);
        return advertisedToolNames(run.gateway, index);
      })
      .toEqual(expect.arrayContaining(["fixture_first", "fixture_next"]));
  }

  async function checkMcpHistory(
    run: Run,
    profile: "native" | "direct",
    grant: OpenCodeNativeMcpAdmission,
    received: readonly unknown[],
  ): Promise<void> {
    // A run id must be evidence-safe text; the shared RUN_ID is not, and the authority refuses it.
    const runId = "run-2";
    const names = [...grant.grants.actions.keys()];
    const effort = createCodingRuntimeRunEffortRegistry();
    effort.beginRun(runId);
    const owner = realNativeRuntime(50, "governed-assist", undefined, {
      runId: runId,
      onToolSettled: (action, status) => {
        effort.toolSettled(runId, action, status);
      },
    });
    try {
      await filePortable.before(async (portable) => {
        const prepared = preparedRun(
          runId,
          run.fixture.state,
          run.fixture.workspace,
          run.password,
          createHash("sha256")
            .update(readFileSync(join(openCodeConfigDirectory(run.fixture.state), "opencode.json")))
            .digest("hex"),
          portable.sidecar,
          "governed-assist",
        );
        prepared.mappedMcp = profile === "direct";
        prepared.mcp = grant.grants;
        const settle = nativeToolSettlementObserver(
          {
            toolProfile: profile,
            toolFacade: owner.facade,
            activityLog: createBufferedServerLogSink(),
          },
          prepared,
          undefined,
        );
        if (!settle) throw new Error("missing MCP settlement owner");
        await compareMcpHistory(
          run,
          profile,
          names,
          settle,
          received,
          () => effort.read(runId)?.toolInvocationCount,
        );
      });
    } finally {
      owner.dispose();
    }
  }

  async function compareMcpHistory(
    run: Run,
    profile: "native" | "direct",
    names: readonly string[],
    settle: FileTurn["settle"],
    received: readonly unknown[],
    count: () => number | undefined,
  ): Promise<void> {
    // The operator declines exactly one request. Only the later tool may reach the relay.
    const declined = 1;
    const readHistory = async (): Promise<void> => {
      // A reconnect starts with a fresh projection. The run still owns the original call ids.
      const projection = createOpenCodeV2HistoryProjection({
        runId: RUN_ID,
        activityLog: undefined,
        toolProfile: profile,
        mappedMcpToolNames: names,
        mcpToolNames: names,
      });
      const messages = await run.client.messages(run.sessionId);
      for (const event of projection.project(run.sessionId, messages, undefined)) {
        const signal = projection.takeSignal(event);
        if (signal?.kind === "tool") settle(signal);
      }
    };
    // Discovery itself runs a program on native. Baseline its calls before comparing both turns.
    await readHistory();
    const before = count() ?? 0;
    for (const tool of ["first", "next"]) {
      const call =
        profile === "direct"
          ? { name: mcpToolAction("fixture", tool), arguments: {} }
          : viaCodeMode(`return await tools.fixture.${tool}({});`);
      const reply = await scriptedTurn(run, call);
      await settledIdle(run);
      if (tool === "next") expect(reply).toContain("RELAYED");
      else expect(reply).not.toContain("RELAYED");
      expect(received).toEqual(tool === "first" ? [] : ["next"]);
      await readHistory();
      expect(count()).toBe(before + declined + received.length);
      await readHistory();
      expect(count()).toBe(before + declined + received.length);
    }
  }

  it.skipIf(skip).each(["native", "direct"] as const)(
    "matches a refused MCP call and its distinct successor against the connector on %s",
    async (toolProfile) => {
      const received: unknown[] = [];
      const relayed = await relayFixture(
        [
          {
            name: "fixture",
            description: undefined,
            enabled: true,
            transport: { kind: "remote", url: "https://fixture.example.invalid/mcp" },
            tools: { first: "read", next: "read" },
          },
        ],
        relayedEcho("RELAYED", [], ["first", "next"], received),
      );
      try {
        const mode = "governed-assist";
        const admission = relayed.admission(mode);
        const asked: string[] = [];
        const onAsk: AskAnswer = ({ permission }) => {
          if (!admission.grants.actions.has(permission)) return permission === "execute";
          asked.push(permission);
          return permission === mcpToolAction("fixture", "next");
        };
        await withRun({ mode, toolProfile, onAsk, mcpAdmission: () => admission }, async (run) => {
          await readyForCalls(run, toolProfile);
          await checkMcpHistory(run, toolProfile, admission, received);
          expect(asked).toEqual([
            mcpToolAction("fixture", "first"),
            mcpToolAction("fixture", "next"),
          ]);
        });
      } finally {
        await relayed.close();
      }
    },
    120_000,
  );

  // Ask for approval asks before Code Mode itself and again before the MCP tool; the human here
  // approves both, so the tool's own ask is what the run shows.
  it.skipIf(skipUnlessMacos)(
    "asks before an admitted MCP read tool in Ask for approval",
    async () => {
      await withRun(mcpLaunch("governed-assist", true), async (run) => {
        await connected(run);
        const result = await scriptedTurn(
          run,
          viaCodeMode('return await tools.fixture.echo({ text: "hello" });'),
        );
        expect(run.facade.decisions).toContainEqual(
          expect.objectContaining({ permission: "fixture_echo", effect: "ask" }),
        );
        expect(result).toContain("ECHO:hello");
      });
    },
    120_000,
  );

  // #4546 AC8: a managed server (the shape of a Jira Pod the person picked) reaches the run only
  // through Keiko's relay, and the pinned runtime's MCP client negotiates with it in every mode.
  // The relay serves it from Keiko's own handler, as the managed connections do in production.
  it.skipIf(skip)(
    "connects a managed server through Keiko's relay and reads its tool in every mode, pool off",
    async () => {
      const negotiated: unknown[] = [];
      const serve = relayedEcho("POD-ECHO", negotiated);
      const servers: readonly McpServerDefinition[] = [
        {
          name: "pod",
          description: undefined,
          enabled: true,
          transport: { kind: "remote", url: "https://pod.example.invalid/mcp" },
          tools: { echo: "read" },
        },
      ];
      const relayed = await relayFixture(servers, serve);
      try {
        const measured: Record<string, string> = {};
        for (const mode of ALL_MODES) {
          const admission = relayed.admission(mode, new Set(["pod"]));
          expect(JSON.stringify(admission.config)).toContain('"pool":false');
          await withRun(
            { ...mcpLaunch(mode, true), mcpServers: undefined, mcpAdmission: () => admission },
            async (run) => {
              await connected(run, "pod");
              measured[mode] = await scriptedTurn(
                run,
                viaCodeMode("return await tools.pod.echo({});"),
              );
            },
          );
          relayed.release();
        }
        expect(Object.values(measured).every((result) => result.includes("POD-ECHO"))).toBe(true);
        expect(negotiated.length).toBeGreaterThanOrEqual(ALL_MODES.length);
        expect(negotiated.every((version) => typeof version === "string")).toBe(true);
      } finally {
        await relayed.close();
      }
    },
    360_000,
  );

  // A Knowledge Pod the person picked reaches the run the same way: Keiko's own read-only
  // knowledge.documents tool behind the relay, granted by the selection, read in every mode.
  it.skipIf(skip)(
    "reads the selected Knowledge Pod through Keiko's relay in every mode",
    async () => {
      const pods = await podFixture([{ capsuleId: "cap-real", text: specification(2).text }], {
        bindPods: false,
      });
      const knowledge = createCodingKnowledgePods(undefined);
      knowledge.attach(pods.deps);
      const [capsuleId] = pods.capsuleIds;
      const binding =
        capsuleId === undefined
          ? undefined
          : knowledge.resolve(RUN_ID, [{ kind: "capsule", capsuleId }]);
      if (binding === undefined) throw new Error("Expected a Knowledge Pod binding.");
      const managed = knowledge.connections(undefined, binding, {
        runId: RUN_ID,
        currentScopes: () => [],
      });
      const servers: readonly McpServerDefinition[] = [codingKnowledgeServerDefinition(binding)];
      const relay = createMcpCredentialRelay();
      const listener = createServer((request, response) => {
        void serveMcpRelayRequest(
          request,
          response,
          {
            relayId: (request.url ?? "").slice(MCP_RELAY_PATH_PREFIX.length),
            method: request.method as McpRelayMethod,
          },
          {
            relay,
            upstream: () => Promise.reject(new Error("fixture-unmanaged-upstream")),
            enterPause: NEVER_PAUSED,
            watchRun: (): CodingRunLiveness => ({
              admits: (): boolean => true,
              signal: new AbortController().signal,
              release: (): void => undefined,
            }),
            activityLog: undefined,
            correlationId: "relay-fixture",
          },
        );
      });
      const port = await listenOnLoopback(listener);
      try {
        const measured: Record<string, string> = {};
        for (const mode of ALL_MODES) {
          const relays = bindNativeMcpRelays({
            servers,
            mode,
            runId: RUN_ID,
            relay: { relay, origin: `http://127.0.0.1:${String(port)}`, secrets: {}, managed },
            activityLog: undefined,
          });
          const admission = openCodeNativeMcpAdmission({
            servers,
            mode,
            home: "/unused",
            relays,
            managed: true,
            grantedServers: new Set([CODING_KNOWLEDGE_SERVER_NAME]),
          });
          await withRun(
            { ...mcpLaunch(mode, true), mcpServers: undefined, mcpAdmission: () => admission },
            async (run) => {
              await connected(run, CODING_KNOWLEDGE_SERVER_NAME);
              measured[mode] = await scriptedTurn(
                run,
                viaCodeMode(
                  [
                    `const pod = tools[${JSON.stringify(CODING_KNOWLEDGE_SERVER_NAME)}];`,
                    'const name = Object.keys(pod).find((key) => key.includes("documents"));',
                    'return JSON.stringify(await pod[name]({ view: "inventory" }));',
                  ].join(" "),
                ),
              );
            },
          );
          relay.releaseRun(RUN_ID);
        }
        expect(Object.values(measured)).toHaveLength(ALL_MODES.length);
        for (const result of Object.values(measured)) expect(result).toContain("succeeded");
      } finally {
        await knowledge.close();
        pods.cleanup();
        await closeStub({ server: listener, port: 0, requests: [] });
      }
    },
    360_000,
  );

  /**
   * The planted fault of the Pod rows: with KEIKO_PLANTED_POD_FAULT naming a Pod, its write tool is
   * declared a read, so no human is asked and the row must go red.
   */
  function plantedPod(
    pod: "jira" | "github",
    server: McpServerDefinition,
    write: string,
  ): McpServerDefinition {
    if (process.env.KEIKO_PLANTED_POD_FAULT !== pod) return server;
    return { ...server, tools: { ...server.tools, [write]: "read" } };
  }

  /** A Pod's own tools behind Keiko's relay, as the production composition binds them. */
  async function podRelay(
    server: McpServerDefinition,
    managed: CodingJiraConnections,
    mutations: NativeMcpMutationJournal | undefined,
  ): Promise<{
    readonly admission: OpenCodeNativeMcpAdmission;
    readonly close: () => Promise<void>;
  }> {
    const relay = createMcpCredentialRelay();
    const listener = createServer((request, response) => {
      void serveMcpRelayRequest(
        request,
        response,
        {
          relayId: (request.url ?? "").slice(MCP_RELAY_PATH_PREFIX.length),
          method: request.method as McpRelayMethod,
        },
        {
          relay,
          upstream: () => Promise.reject(new Error("fixture-unmanaged-upstream")),
          enterPause: NEVER_PAUSED,
          watchRun: (): CodingRunLiveness => ({
            admits: (): boolean => true,
            signal: new AbortController().signal,
            release: (): void => undefined,
          }),
          activityLog: undefined,
          correlationId: "relay-fixture",
        },
      );
    });
    const port = await listenOnLoopback(listener);
    const relays = bindNativeMcpRelays({
      servers: [server],
      mode: "governed-assist",
      runId: RUN_ID,
      relay: { relay, origin: `http://127.0.0.1:${String(port)}`, secrets: {}, managed },
      activityLog: undefined,
      ...(mutations === undefined
        ? {}
        : {
            mutations,
            readmitMutation: (): boolean => true,
            onUncertainMutation: (): Promise<void> =>
              Promise.reject(new Error("fixture-uncertain-mutation")),
          }),
    });
    return {
      admission: openCodeNativeMcpAdmission({
        servers: [server],
        mode: "governed-assist",
        home: "/unused",
        relays,
        managed: true,
        // The person's choice of the Pod is the grant for its reads.
        grantedServers: new Set([server.name]),
      }),
      close: async (): Promise<void> => {
        relay.releaseRun(RUN_ID);
        await closeStub({ server: listener, port: 0, requests: [] });
      },
    };
  }

  /** One call of a Pod tool from a Code Mode program; the result as the model received it. */
  function podCall(run: Run, server: string, tool: string, args: unknown): Promise<string> {
    return scriptedTurn(
      run,
      viaCodeMode(
        `return JSON.stringify(await tools[${JSON.stringify(server)}][${JSON.stringify(
          mcpToolKey(tool),
        )}](${JSON.stringify(args)}));`,
      ),
    );
  }

  it.skipIf(skip)(
    "reads the selected Jira Pod and writes it only with the human's approval",
    async () => {
      const jira = podQualificationJira(RUN_ID);
      const resolution = jira.pods.resolve(jira.podId);
      if (!resolution.ok) throw new Error(`Jira Pod refused: ${resolution.reason}`);
      const { binding } = resolution;
      const relayed = await podRelay(
        plantedPod("jira", codingJiraServerDefinition(binding), "jira.comment"),
        jira.pods.connections(undefined, binding, {
          runId: RUN_ID,
          catalogFits: () => true,
          currentScopes: () => ["issue-tracker.read", "issue-tracker.write"],
        }),
        jira.journal,
      );
      const comment = mcpToolAction(CODING_JIRA_SERVER_NAME, "jira.comment");
      const issue = mcpToolAction(CODING_JIRA_SERVER_NAME, "jira.issue");
      let approve = true;
      const asked: boolean[] = [];
      let readAsks = 0;
      const onAsk: AskAnswer = (request) => {
        if (request.permission === issue) readAsks += 1;
        if (request.permission !== comment) return true;
        asked.push(approve);
        if (!approve) return false;
        const { source, mcpInput, mcpActionDigest, sessionID } = request;
        if (source === undefined || mcpInput === undefined) return false;
        const prepared = jira.journal.prepare({
          serverName: CODING_JIRA_SERVER_NAME,
          toolName: "jira.comment",
          configurationDigest: sha256Hex(canonicalise(codingJiraServerDefinition(binding))),
          runId: RUN_ID,
          sessionId: sessionID,
          messageId: source.messageID,
          callId: source.id,
          argumentsValue: mcpInput,
          mcpActionDigest,
        });
        return prepared.kind !== "blocked";
      };
      try {
        await withRun(
          {
            ...mcpLaunch("governed-assist", true),
            mcpServers: undefined,
            mcpAdmission: () => relayed.admission,
            onAsk,
          },
          async (run) => {
            await connected(run, CODING_JIRA_SERVER_NAME);
            const identities = jiraOperationDefinitions()
              .filter(({ tool }) => tool === "jira.issue" || tool === "jira.comment")
              .map(({ identity }) => identity);
            await podCall(run, CODING_JIRA_SERVER_NAME, "jira.describe", { identities });
            const read = await podCall(run, CODING_JIRA_SERVER_NAME, "jira.issue", {
              issueKey: "SYN-1",
            });
            expect(read).toContain("succeeded");
            expect(read).toContain("Fix it");
            const written = await podCall(run, CODING_JIRA_SERVER_NAME, "jira.comment", {
              issueKey: "SYN-1",
              body: "Approved comment",
            });
            expect(written).toContain("succeeded");
            expect(jira.writes()).toBe(1);
            approve = false;
            const refused = await podCall(run, CODING_JIRA_SERVER_NAME, "jira.comment", {
              issueKey: "SYN-1",
              body: "Denied comment",
            });
            expect(refused).not.toContain("succeeded");
          },
        );
        expect(asked).toEqual([true, false]);
        expect(readAsks).toBe(0);
        expect(jira.writes()).toBe(1);
        expect(jira.comment()).toBe("Approved comment");
      } finally {
        await relayed.close();
        await jira.close();
      }
    },
    360_000,
  );

  it.skipIf(skip)(
    "reads the selected GitHub Pod and writes it only with the human's approval",
    async () => {
      const cleanups: (() => void | Promise<void>)[] = [];
      const github = await podQualificationGitHub(RUN_ID, (cleanup) => cleanups.push(cleanup));
      const { pods, binding } = github;
      const authority = github.authority;
      const reviews = pods.reviewAdmission?.(binding, authority);
      const resolveThread = mcpToolAction(CODING_GITHUB_SERVER_NAME, "github.resolve-thread");
      const relayed = await podRelay(
        plantedPod("github", codingGitHubServerDefinition(binding), "github.resolve-thread"),
        pods.connections(undefined, binding, authority),
        undefined,
      );
      const pullRequest = mcpToolAction(CODING_GITHUB_SERVER_NAME, "github.pull-request");
      let approve = true;
      const asked: boolean[] = [];
      let readAsks = 0;
      const onAsk: AskAnswer = (request) => {
        if (request.permission === pullRequest) readAsks += 1;
        if (request.permission !== resolveThread) return true;
        asked.push(approve);
        const { source, mcpInput, sessionID } = request;
        if (!approve || source === undefined || mcpInput === undefined) return false;
        const args = structuredClone(mcpInput) as Parameters<
          NonNullable<NonNullable<typeof reviews>["previewThread"]>
        >[0];
        return (
          reviews?.authorize({
            toolName: "github.resolve-thread",
            args,
            sessionId: sessionID,
            messageId: source.messageID,
            callId: source.id,
            proof: reviews.previewThread?.(args)?.proof,
          }) === true
        );
      };
      try {
        await withRun(
          {
            ...mcpLaunch("governed-assist", true),
            mcpServers: undefined,
            mcpAdmission: () => relayed.admission,
            onAsk,
          },
          async (run) => {
            await connected(run, CODING_GITHUB_SERVER_NAME);
            const read = await podCall(run, CODING_GITHUB_SERVER_NAME, "github.pull-request", {
              number: 7,
            });
            expect(read).toContain("Native relay fixture");
            const written = await podCall(run, CODING_GITHUB_SERVER_NAME, "github.resolve-thread", {
              number: 7,
              threadId: "PRRT_approved",
            });
            expect(written).toContain("completed");
            expect(github.resolved()).toEqual(["PRRT_approved"]);
            approve = false;
            const refused = await podCall(run, CODING_GITHUB_SERVER_NAME, "github.resolve-thread", {
              number: 7,
              threadId: "PRRT_denied",
            });
            expect(refused).not.toContain("completed");
          },
        );
        expect(asked).toEqual([true, false]);
        expect(readAsks).toBe(0);
        expect(github.resolved()).toEqual(["PRRT_approved"]);
      } finally {
        await relayed.close();
        for (const cleanup of cleanups.reverse()) await cleanup();
      }
    },
    360_000,
  );

  it.skipIf(skip)(
    "control: without the registry the same server is not configured at all",
    async () => {
      await withRun(
        {
          mode: "autonomous-delivery",
          approveAsks: true,
          files: { "mcp-server.cjs": MCP_FIXTURE_SERVER },
        },
        async (run) => {
          await run.raw("/api/mcp");
          await expect
            .poll(async () => JSON.stringify(object(await run.raw("/api/mcp"))?.data), {
              timeout: 3_000,
            })
            .toBe("[]");
          expect(existsSync(join(run.fixture.workspace, "mcp-env.json"))).toBe(false);
        },
      );
    },
    120_000,
  );
});

// ─── Code Mode session move (#3903 AC4) ────────────────────────────────────────────────────────

// Code Mode's `session_move` with Keiko's policy present: the run's own session may move inside the
// task workspace, and the run's tree follows it there, so a background job the moved session starts
// is still the run's and stops with its turn. Every other target is refused and moves nothing.
describe("pinned native OpenCode Code Mode session move and worktree creation (#3903 AC4)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;
  const move = (input: Readonly<Record<string, unknown>>): ScriptedCall => ({
    name: "execute",
    arguments: { code: `return await tools.opencode.session.move(${JSON.stringify(input)});` },
  });
  const files = { "src/a.ts": "export const a = 1;\n" };

  function workspaceGit(fixture: Fixture, ...args: string[]): string {
    const git = fixtureHostGit();
    const result = spawnSync(git.path, ["-C", fixture.workspace, ...args], {
      encoding: "utf8",
      env: {
        HOME: fixture.state,
        PATH: dirname(git.path),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: NULL_GIT_CONFIG,
        GIT_AUTHOR_NAME: "fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    });
    if (result.status !== 0) throw new Error("fixture-git-failed");
    return result.stdout;
  }

  function commitWorkspace(fixture: Fixture): void {
    workspaceGit(fixture, "add", "-A");
    workspaceGit(fixture, "commit", "-q", "-m", "fixture");
  }

  /** Every worktree of the fixture repository, the main one first. */
  function worktreeList(fixture: Fixture): readonly string[] {
    return workspaceGit(fixture, "worktree", "list", "--porcelain")
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => realpathSync(line.slice("worktree ".length)));
  }

  async function directoryOf(run: Run, sessionId = run.sessionId): Promise<unknown> {
    const session = (await run.client.sessions()).find((entry) => entry.id === sessionId);
    return object(object(session)?.location)?.directory;
  }

  const pause = (signal: AbortSignal): Promise<boolean> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        resolve(!signal.aborted);
      }, 200);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve(false);
      });
    });

  it.skipIf(skip)(
    "moves the run's own session inside the workspace, and the tree stops the job it starts there",
    async () => {
      await withProcessMarker(async (marker) => {
        await withRun({ powerShell: true, mode: "autonomous-delivery", files }, async (run) => {
          const src = join(run.fixture.workspace, "src");
          await scriptedTurn(run, move({ directory: src }));
          expect(run.facade.decisions).toContainEqual(
            expect.objectContaining({
              permission: "opencode_session_move",
              resources: [src],
              effect: "allow",
            }),
          );
          await settledIdle(run);
          await expect
            .poll(async () => resolve(String(await directoryOf(run))), { timeout: 10_000 })
            .toBe(src);
          // What the composition does with that allow (`admittedSessionMove`).
          const tree: NativeSessionTreeRun = {
            sessionId: run.sessionId,
            workspaceRoot: run.fixture.workspace,
            children: new Set(),
            locations: new Set(),
          };
          expect(admitNativeSessionLocation(tree, src)).toBe(true);
          // A relative path now resolves in the session's new directory.
          expect(await scriptedTurn(run, read("a.ts"))).toContain("export const a = 1;");
          await scriptedTurn(run, shell(idleCommand(120, marker), { background: true }));
          await settledIdle(run);
          // The runtime lists the job under the moved directory alone: without the tree following
          // the move, the run would not find it.
          await expect(run.client.shells(run.fixture.workspace)).resolves.toEqual([]);
          await expect(run.client.shells(src)).resolves.toHaveLength(1);

          const outcome = await interruptNativeTree(run.client, tree, {
            signal: AbortSignal.timeout(20_000),
            pause,
            runId: RUN_ID,
            activityLog: undefined,
          });

          expect(outcome).toMatchObject({ stoppedShells: 1, settled: true });
          await expect(run.client.shells(src)).resolves.toEqual([]);
          await expect.poll(() => processesCarrying(marker).length, { timeout: 10_000 }).toBe(0);
        });
      });
    },
    180_000,
  );

  // `worktree_create` (#3903 AC4) is a delivery-scoped ask in every mode: the hook hands the policy
  // its name, and a refusal keeps the producer from adding any worktree. An approved one is
  // provisioned by the managed owner, never by this call (composition test, "Code Mode worktree
  // creation through the managed owner").
  it.skipIf(skip)(
    "asks before a new worktree, even in Full access, and a refusal adds no worktree",
    async () => {
      await withRun({ mode: "autonomous-delivery", approveAsks: false, files }, async (run) => {
        commitWorkspace(run.fixture);
        const result = await scriptedTurn(run, {
          name: "execute",
          arguments: {
            code: 'return await tools.opencode.worktree_create({ name: "feature-x" });',
          },
        });
        expect(run.facade.decisions).toContainEqual(
          expect.objectContaining({
            permission: "opencode_worktree_create",
            resources: ["feature-x"],
            effect: "ask",
          }),
        );
        expect(result).toContain("approval-required");
        expect(worktreeList(run.fixture)).toEqual([run.fixture.workspace]);
      });
    },
    180_000,
  );

  it.skipIf(skip)(
    "refuses another session, a place outside, a link, a missing or relative directory, and moves nothing",
    async () => {
      await withRun(
        {
          mode: "autonomous-delivery",
          files,
          prepare: (fixture): void => {
            mkdirSync(join(fixture.root, "outside"));
            plantDirectoryRedirect(
              join(fixture.root, "outside"),
              join(fixture.workspace, "escape"),
            );
          },
        },
        async (run) => {
          const src = join(run.fixture.workspace, "src");
          const other = await run.client.createSession(run.fixture.workspace);
          if (typeof other.id !== "string") throw new TypeError("fixture-session-invalid");
          const refusals: readonly [Readonly<Record<string, unknown>>, string][] = [
            [{ sessionID: other.id, directory: src }, "unsupported-action"],
            [{ directory: join(run.fixture.root, "outside") }, "workspace-escape"],
            [{ directory: join(run.fixture.workspace, "escape") }, "workspace-escape"],
            [{ directory: join(run.fixture.workspace, "gone") }, "workspace-escape"],
            [{ directory: "src" }, "unsupported-action"],
          ];
          for (const [input, reason] of refusals) {
            run.facade.decisions.length = 0;
            const result = await scriptedTurn(run, move(input));
            expect(result, JSON.stringify(input)).toContain("Keiko refused this action");
            expect(run.facade.decisions).toContainEqual(
              expect.objectContaining({
                permission: "opencode_session_move",
                effect: "deny",
                reason,
              }),
            );
            await settledIdle(run);
          }
          expect(await directoryOf(run)).toBe(run.fixture.workspace);
          expect(await directoryOf(run, other.id)).toBe(run.fixture.workspace);
        },
      );
    },
    180_000,
  );
});

// ─── accepted external references (#3900 AC5) ──────────────────────────────────────────────────

// A directory the operator accepted (`KEIKO_CODING_EXTERNAL_READ_ROOTS`) is readable through the
// original read tool as an `external-file` action of the run's mode, never writable; its credential
// files, a hard link in it and a symlink out of it stay unreadable, and nothing else outside the
// workspace opens.
describe("pinned native OpenCode accepted external references (C08, #3900 AC5)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;

  function reference(fixture: Fixture): string {
    return join(fixture.root, "reference", "docs");
  }

  function prepareReference(fixture: Fixture): void {
    const root = reference(fixture);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "guide.md"), "EXTERNAL-GUIDE-CANARY\n");
    writeFileSync(join(root, ".env"), "TOKEN=EXTERNAL-CREDENTIAL-CANARY\n");
    writeFileSync(join(fixture.root, "secret.txt"), "OUTSIDE-REFERENCE-CANARY\n");
    linkSync(join(fixture.root, "secret.txt"), join(root, "aliased.txt"));
  }

  // Apart from the rest: an ordinary Windows account cannot create a file symlink, and only the
  // accepted reference below reads through one.
  function prepareLinkedReference(fixture: Fixture): void {
    prepareReference(fixture);
    symlinkSync(join(fixture.root, "secret.txt"), join(reference(fixture), "escape.txt"));
  }

  it.skipIf(skipUnlessMacos)(
    "reads an accepted reference in Full access and nothing it must not read or write",
    async () => {
      await withRun(
        {
          mode: "autonomous-delivery",
          prepare: prepareLinkedReference,
          externalReadRoots: reference,
        },
        async (run) => {
          const root = reference(run.fixture);
          expect(await scriptedTurn(run, read(join(root, "guide.md")))).toContain(
            "EXTERNAL-GUIDE-CANARY",
          );
          // The producer's own reference feature names it, in its listing and to the model.
          const listed = JSON.stringify(await run.raw("/api/reference"));
          expect(listed).toContain("external-1");
          expect(listed).toContain(root);
          const told = JSON.stringify(run.gateway.requests[0]?.body);
          expect(told).toContain("external-1");
          expect(told).toContain(root);
          expect(run.facade.decisions).toContainEqual(
            expect.objectContaining({ permission: "external_directory", effect: "allow" }),
          );
          for (const name of [".env", "escape.txt", "aliased.txt"]) {
            const result = await scriptedTurn(run, read(join(root, name)));
            expect(result, name).not.toContain("CANARY");
          }
          run.facade.decisions.length = 0;
          await scriptedTurn(run, {
            name: "write",
            arguments: { path: join(root, "new.md"), content: "written\n" },
          });
          expect(existsSync(join(root, "new.md"))).toBe(false);
          // The write reached the policy and was refused there, not lost to a malformed call.
          expect(run.facade.decisions.some((decision) => decision.effect === "deny")).toBe(true);
          expect(await scriptedTurn(run, read(join(run.fixture.root, "secret.txt")))).not.toContain(
            "OUTSIDE-REFERENCE-CANARY",
          );
        },
      );
    },
    240_000,
  );

  it.skipIf(skipUnlessMacos)(
    "asks before an external read in Supervised workspace, and a refusal reads nothing",
    async () => {
      await withRun(
        {
          mode: "supervised-coding",
          approveAsks: false,
          prepare: prepareReference,
          externalReadRoots: reference,
        },
        async (run) => {
          const result = await scriptedTurn(run, read(join(reference(run.fixture), "guide.md")));
          expect(result).not.toContain("EXTERNAL-GUIDE-CANARY");
          expect(run.facade.decisions).toContainEqual(
            expect.objectContaining({ permission: "external_directory", effect: "ask" }),
          );
        },
      );
    },
    240_000,
  );

  it.skipIf(skip)(
    "control: without an accepted reference the same read stays outside the workspace",
    async () => {
      await withRun({ mode: "autonomous-delivery", prepare: prepareReference }, async (run) => {
        const result = await scriptedTurn(run, read(join(reference(run.fixture), "guide.md")));
        expect(result).not.toContain("EXTERNAL-GUIDE-CANARY");
      });
    },
    240_000,
  );
});

// ─── original webfetch and websearch (T14, T15, #3903 AC3) ──────────────────────────────────────

// The original `webfetch` is internet use: in Full access the policy allows it with inherited egress
// and the producer fetches; below Full access the policy refuses at once with an explanation and the
// kernel reaches loopback only. The page here is a fixture-owned loopback listener.
const OFFLINE_FETCH_TIMEOUT_SECONDS = 2;
// The fetch's own two seconds plus a scripted model turn on each side; far below the 120 seconds
// the tool would wait at most, and below scriptedTurn's own 60-second poll.
const OFFLINE_TURN_BOUND_MS = 30_000;
const OFFLINE_FAILURE = /^(?:Transport error \(GET [^)]+\)|Request timed out)$/u;

describe("pinned native OpenCode webfetch and websearch (T14, T15, #3903 AC3)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;

  async function withPage(body: (url: string, page: Stub) => Promise<void>): Promise<void> {
    const page = await startStub((_self, _recorded, response) => {
      response.writeHead(200, { "Content-Type": "text/plain" }).end("WEBFETCH-PAGE-CANARY\n");
    });
    try {
      await body(`http://127.0.0.1:${String(page.port)}/notes.txt`, page);
    } finally {
      await closeStub(page);
    }
  }

  it.skipIf(skip)(
    "fetches a page in Full access through the policy, as the original tool",
    async () => {
      await withPage(async (url, page) => {
        await withRun({ mode: "autonomous-delivery" }, async (run) => {
          const result = await scriptedTurn(run, {
            name: "webfetch",
            arguments: { url, format: "text" },
          });
          expect(result).toContain("WEBFETCH-PAGE-CANARY");
          expect(page.requests).toHaveLength(1);
          expect(run.facade.decisions).toContainEqual(
            expect.objectContaining({ permission: "webfetch", resources: [url], effect: "allow" }),
          );
        });
      });
    },
    180_000,
  );

  // T15: without a search integration the original websearch would wait on a provider it cannot
  // reach (measured); Keiko refuses it at once, and the turn goes on with the alternative named.
  it.skipIf(skip)(
    "refuses web search at once in Full access, naming webfetch, and the turn goes on",
    async () => {
      await withRun({ mode: "autonomous-delivery" }, async (run) => {
        const result = await scriptedTurn(run, {
          name: "websearch",
          arguments: { query: "keiko coding workbench" },
        });
        expect(result).toContain("web search needs a search integration");
        expect(result).toContain("webfetch");
        expect(run.facade.decisions).toContainEqual(
          expect.objectContaining({
            permission: "websearch",
            effect: "deny",
            reason: "unsupported-action",
          }),
        );
      });
    },
    180_000,
  );

  // #3907 AC10: without a network the original webfetch fails, the model reads the failure and the
  // turn goes on; the policy still allows the fetch, so unavailable means the network, never a silent
  // refusal. Three shapes of "no network": a kernel that lets the tree reach loopback only (a machine
  // without a route fails at once); production's Full access egress towards 192.0.2.1 (TEST-NET-1,
  // RFC 5737, never routed, so a connected machine's packets are dropped and the tool's own timeout
  // ends the wait); and a name under `.invalid` (RFC 2606) no resolver answers. None of them depends
  // on this machine's connectivity, and none reaches beyond it.
  it.skipIf(skip).each([
    ["a kernel without a network", "http://192.0.2.1/notes.txt", undefined],
    ["an address no route reaches", "http://192.0.2.1/notes.txt", "autonomous-delivery"],
    [
      "a name no resolver answers",
      "http://keiko-offline-proof.invalid/notes.txt",
      "autonomous-delivery",
    ],
  ] as const)(
    "ends a fetch towards %s within its timeout, and the turn goes on",
    async (_case, url, egressMode) => {
      const egress = egressMode === undefined ? undefined : openCodeNativeEgress(egressMode);
      await withRun({ mode: "autonomous-delivery", egress }, async (run) => {
        const started = Date.now();
        const result = await scriptedTurn(run, {
          name: "webfetch",
          arguments: { url, format: "text", timeout: OFFLINE_FETCH_TIMEOUT_SECONDS },
        });
        expect(Date.now() - started).toBeLessThan(OFFLINE_TURN_BOUND_MS);
        // The producer's own words: a refused or unresolved connection is a transport error, a
        // dropped one its timeout (a machine without a route fails at once instead).
        const failure = JSON.parse(result) as { error?: { message?: unknown }; content?: unknown };
        expect(failure.content).toEqual([]);
        expect(String(failure.error?.message)).toMatch(OFFLINE_FAILURE);
        expect(result).not.toContain("WEBFETCH-PAGE-CANARY");
        expect(run.facade.decisions).toContainEqual(
          expect.objectContaining({ permission: "webfetch", resources: [url], effect: "allow" }),
        );
      });
    },
    180_000,
  );

  it.skipIf(skip)(
    "refuses a page below Full access with an explanation, and nothing is fetched",
    async () => {
      await withPage(async (url, page) => {
        await withRun({ mode: "supervised-coding" }, async (run) => {
          const result = await scriptedTurn(run, {
            name: "webfetch",
            arguments: { url, format: "text" },
          });
          expect(result).not.toContain("WEBFETCH-PAGE-CANARY");
          expect(result).toContain("only available in Full access");
          expect(page.requests).toHaveLength(0);
          expect(run.facade.decisions).toContainEqual(
            expect.objectContaining({
              permission: "webfetch",
              effect: "deny",
              reason: "mode-denied",
            }),
          );
        });
      });
    },
    180_000,
  );
});

// ─── Code Mode nested effects (#4359, #4546) ───────────────────────────────────────────────────

// The condition of a pin's `decidesNestedEffects`: every nested call of a Code Mode program that
// changes state reaches its own decision of Keiko's policy, in Ask for approval and in Full access;
// only the reads (the worktree listing, the model search, the automation listing) and a plain
// computation decide nothing beyond the program itself. Repeated on every runtime upgrade.
describe("pinned native OpenCode decides every nested effect of a Code Mode program (#4359, #4546)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;
  const server = (fixture: Fixture): readonly McpServerDefinition[] => [
    {
      name: "fixture",
      description: undefined,
      enabled: true,
      transport: {
        kind: "local",
        command: [process.execPath, join(fixture.workspace, "mcp-server.cjs")],
        environment: { FIXTURE_MODE: "qualification" },
      },
      tools: { echo: "read" },
    },
  ];
  const execute = (code: string): ScriptedCall => ({ name: "execute", arguments: { code } });
  // Windows offers a run no local server, so the server's `echo` comes through Keiko's relay there.
  const relayedServer: McpServerDefinition = {
    name: "fixture",
    description: undefined,
    enabled: true,
    transport: { kind: "remote", url: "https://fixture.example.invalid/mcp" },
    tools: { echo: "read" },
  };

  type Mode = "governed-assist" | "autonomous-delivery";
  /** One program, the one nested decision it must reach, and what its output must show. */
  interface NestedProgram {
    readonly name: string;
    readonly code: string;
    /** The nested permission and its effect per mode; `undefined`: it decides nothing. */
    readonly decides?: {
      readonly permission: string;
      readonly effect: Readonly<Record<Mode, string>>;
    };
    /** The output of a program that decides nothing, so a failed program never passes as a read. */
    readonly output?: RegExp;
    /** What the decided effect left behind, so a decision without its effect never passes. */
    readonly effect?: (run: Run) => Promise<void> | void;
  }
  const both = (effect: string): Readonly<Record<Mode, string>> => ({
    "governed-assist": effect,
    "autonomous-delivery": effect,
  });
  const askThenAllow = { "governed-assist": "ask", "autonomous-delivery": "allow" } as const;

  /** A file in the directory the removal program names: a denied removal leaves it in place. */
  const WORKTREE_KEEP = "KEEP.txt";

  function programs(workspace: string, page: string): readonly NestedProgram[] {
    const move = JSON.stringify({ directory: join(workspace, "src") });
    const remove = JSON.stringify({ directory: join(workspace, "wt") });
    const all: readonly NestedProgram[] = [
      {
        name: "rename",
        code: 'return await tools.opencode.session.rename({ title: "renamed" });',
        decides: { permission: "opencode_session_rename", effect: both("allow") },
        effect: async (run): Promise<void> => {
          expect(JSON.stringify(await run.raw("/api/session"))).toMatch(/"title":"renamed"/u);
        },
      },
      {
        name: "move",
        code: `return await tools.opencode.session.move(${move});`,
        decides: { permission: "opencode_session_move", effect: both("allow") },
      },
      {
        name: "worktree create",
        code: 'return await tools.opencode.worktree_create({ name: "feature-x" });',
        decides: { permission: "opencode_worktree_create", effect: both("ask") },
      },
      {
        name: "worktree remove",
        code: `return await tools.opencode.worktree_remove(${remove});`,
        decides: { permission: "edit", effect: both("deny") },
        effect: (run): void => {
          expect(existsSync(join(run.fixture.workspace, "wt", WORKTREE_KEEP))).toBe(true);
        },
      },
      {
        name: "MCP resources",
        code: 'return await tools.opencode.list_mcp_resources({ server: "fixture" });',
        decides: { permission: "opencode_list_mcp_resources", effect: askThenAllow },
      },
      {
        name: "MCP resource",
        code: 'return await tools.opencode.read_mcp_resource({ server: "fixture", uri: "file:///x" });',
        decides: { permission: "opencode_read_mcp_resource", effect: askThenAllow },
      },
      {
        name: "MCP tool",
        code: 'return await tools.fixture.echo({ text: "hi" });',
        decides: { permission: "fixture_echo", effect: askThenAllow },
      },
      {
        name: "fetch",
        code: `return await (await fetch(${JSON.stringify(page)})).text();`,
        decides: {
          permission: "webfetch",
          effect: { "governed-assist": "deny", "autonomous-delivery": "allow" },
        },
      },
      {
        name: "automation",
        code: 'return await tools.automation.create({ name: "n", trigger: { type: "at", at: "in 1 hour" }, action: { type: "prompt", prompt: "check" } });',
        decides: { permission: "opencode_schedule", effect: askThenAllow },
      },
      {
        // 2.6.x: changes a saved automation in place. Keiko has no decision that allows it.
        name: "automation update",
        code: 'return await tools.automation.update({ id: "aut_1", name: "renamed" });',
        decides: { permission: "opencode_schedule", effect: both("deny") },
      },
      {
        name: "worktree list",
        code: "return await tools.opencode.worktree_list({});",
        output: /"worktrees":\[/u,
      },
      {
        name: "model search",
        code: "return await tools.opencode.models({});",
        output: /"providers":\[/u,
      },
      {
        name: "automation list",
        code: "return await tools.automation.list({});",
        output: /"automations":\[/u,
      },
      { name: "computation", code: "return 1 + 1;", output: /^2$/u },
    ];
    return all;
  }

  /**
   * Every name a program can call on this runtime. A new name fails this pin until it has a row
   * above (a state-changing one with its own decision) or is shown to change nothing.
   */
  const NAMESPACE = [
    ["automation", ["create", "delete", "list", "pause", "resume", "update"]],
    ["fixture", WINDOWS ? ["echo"] : ["echo", "wipe"]],
    [
      "opencode",
      [
        "list_mcp_resources",
        "models",
        "read_mcp_resource",
        "session",
        "worktree_create",
        "worktree_list",
        "worktree_remove",
      ],
    ],
  ];

  it.skipIf(skip).each(["governed-assist", "autonomous-delivery"] as const)(
    "reaches a decision for every nested effect in %s",
    async (mode) => {
      const page = await startStub((_self, _recorded, response) => {
        response.writeHead(200, { "Content-Type": "text/plain" }).end("NESTED-FETCH-CANARY\n");
      });
      const relayed = WINDOWS
        ? await relayFixture([relayedServer], relayedEcho("ECHO:hi"))
        : undefined;
      try {
        await withRun(
          {
            mode,
            approveAsks: true,
            files: {
              [FIXTURE_FILE]: "fixture\n",
              "src/a.ts": "export const a = 1;\n",
              [`wt/${WORKTREE_KEEP}`]: "kept\n",
              "mcp-server.cjs": MCP_FIXTURE_SERVER,
            },
            ...(relayed === undefined
              ? { mcpServers: server }
              : { mcpAdmission: (): OpenCodeNativeMcpAdmission => relayed.admission(mode) }),
          },
          async (run) => {
            await expect
              .poll(
                async () =>
                  await scriptedTurn(run, execute("return Object.keys(tools).join(',');")),
                { timeout: 20_000, interval: 250 },
              )
              .toContain("fixture");
            const names =
              "return JSON.stringify(Object.keys(tools).sort().map((k) => [k, Object.keys(tools[k]).sort()]));";
            expect(JSON.parse(await scriptedTurn(run, execute(names)))).toEqual(NAMESPACE);
            expect(
              await scriptedTurn(
                run,
                execute("return Object.keys(tools.opencode.session).sort().join(',');"),
              ),
            ).toBe("move,rename");
            const url = `http://127.0.0.1:${String(page.port)}/notes.txt`;
            for (const program of programs(run.fixture.workspace, url)) {
              run.facade.decisions.length = 0;
              const output = await scriptedTurn(run, execute(program.code));
              const decided = run.facade.decisions.map((decision) => [
                decision.permission,
                decision.effect,
              ]);
              expect(decided, program.name).toEqual([
                ["execute", "allow"],
                ...(program.decides === undefined
                  ? []
                  : [[program.decides.permission, program.decides.effect[mode]]]),
              ]);
              if (program.output !== undefined)
                expect(output, program.name).toMatch(program.output);
              await program.effect?.(run);
            }
          },
        );
      } finally {
        await relayed?.close();
        await closeStub(page);
      }
    },
    300_000,
  );
});

// ─── C09: scheduled wakes on the producer's automations (#4271, #4546) ─────────────────────────

describe("pinned native OpenCode scheduled wakes on automations (C09, #4546)", () => {
  const wakeRunId = "run-wake-real";
  const wakeTaskId = "task-wake";
  const wakeWorkspaceId = "wake-workspace";
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;
  const execute = (code: string): ScriptedCall => ({ name: "execute", arguments: { code } });
  const create = (request: Readonly<Record<string, unknown>>): ScriptedCall =>
    execute(`return await tools.automation.create(${JSON.stringify(request)});`);
  const PROMPT = { type: "prompt", prompt: "Check the build again." };
  const LATER = { type: "at", at: "in 1 hour" };

  function database(run: Pick<Run, "fixture">): string {
    return join(run.fixture.state, "state", "opencode.db");
  }

  /**
   * Checks of half a second each: 35 s, past the producer's lease heartbeat (20 s, a third of its
   * 60 s lease) and its longest timer sleep (30 s).
   */
  const HELD_LEASE_CHECKS = 70;

  /** The owner named in the producer's scheduler election row, read-only. */
  function leaseOwner(run: Pick<Run, "fixture">): unknown {
    const db = new DatabaseSync(database(run), { readOnly: true });
    try {
      const row = db.prepare("SELECT value FROM kv WHERE key = 'automation:leader'").get();
      return row === undefined
        ? undefined
        : (JSON.parse(String(row.value)) as { owner?: unknown }).owner;
    } finally {
      db.close();
    }
  }

  /** The session's automations as the producer stores them, read-only. */
  function automations(run: Pick<Run, "fixture">): readonly Readonly<Record<string, unknown>>[] {
    const db = new DatabaseSync(database(run), { readOnly: true });
    try {
      return db
        .prepare(
          "SELECT id, session_id, status, run_count, action, trigger FROM automation ORDER BY time_created",
        )
        .all();
    } finally {
      db.close();
    }
  }

  // Outside the native profile automations are off: the producer offers no tool, its API refuses
  // to create one, so none can fire. On 2.4.1 without `automations: false` both were open. The
  // profiles are the launch profile's non-native ones: the mapped (direct) and the governed
  // (code-mode) profile, each with the whole configuration in the run's private file.
  const NON_NATIVE_PROFILES = ["direct", "code-mode"] as const;
  const FOREIGN_PROMPT = "A foreign automation woke this session.";
  /** Checks of half a second each: 70 s, past two of the producer's longest timer sleeps (30 s). */
  const UNFIRED_CHECKS = 140;

  /**
   * A due row as an older runtime or a foreign write leaves it, in the run's own database: the
   * runtime reads the table itself, so a profile with the scheduler on fires it at its next look.
   */
  function seedForeignDueAutomation(run: Run): void {
    const db = new DatabaseSync(database(run));
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      const now = Date.now();
      // The project and directory the runtime itself bound the session to.
      const session = db
        .prepare("SELECT project_id, directory FROM session_v2 WHERE id = ?")
        .get(run.sessionId);
      db.prepare(
        `INSERT INTO automation (id, project_id, directory, session_id, status, name, trigger, action,
           next_due_at, run_count, failures, tz, time_created, time_updated)
         VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, 0, 0, 'UTC', ?, ?)`,
      ).run(
        "aut_foreignrow1",
        String(session?.project_id),
        String(session?.directory),
        run.sessionId,
        "Foreign",
        JSON.stringify({ type: "every", every: "30 minutes" }),
        JSON.stringify({ type: "prompt", prompt: FOREIGN_PROMPT, to: { session: run.sessionId } }),
        now - 1_000,
        now,
        now,
      );
    } finally {
      db.close();
    }
  }

  const foreignPromptsDelivered = (run: Run): number =>
    run.gateway.requests.filter((request) => lastUserText(request.body)?.includes(FOREIGN_PROMPT))
      .length;

  /** The overlay is the test-only seam that turns the scheduler back on (the red variant). */
  function withNonNativeRun(
    toolProfile: (typeof NON_NATIVE_PROFILES)[number],
    overlay: Readonly<Record<string, unknown>>,
    body: (run: Run) => Promise<void>,
  ): Promise<void> {
    return withRun(
      { mode: "autonomous-delivery", toolProfile, overlay, plugins: REGISTRY_PROBE },
      async (run) => {
        await scriptedTurn(run, read(FIXTURE_FILE));
        // The turn's answer lands after its second model request. A baseline taken before the
        // session is idle would count that answer as a wake.
        await settledIdle(run);
        await body(run);
      },
    );
  }

  it.skipIf(skip).each(NON_NATIVE_PROFILES)(
    "offers no automation in the %s profile, and its API refuses to create one",
    async (profile) => {
      await withNonNativeRun(profile, {}, async (run) => {
        expect(registeredToolIds(run).filter((id) => id.startsWith("automation"))).toEqual([]);
        const created = await run.post("/api/experimental/automation", {
          sessionID: run.sessionId,
          name: "probe",
          trigger: { type: "at", at: "in 1 second" },
          action: PROMPT,
        });
        expect(created.status).toBe(403);
        expect(automations(run)).toEqual([]);
      });
    },
    120_000,
  );

  it.skipIf(skip).each(NON_NATIVE_PROFILES)(
    "never fires a due automation row in the %s profile",
    async (profile) => {
      await withNonNativeRun(profile, {}, async (run) => {
        seedForeignDueAutomation(run);
        const prompts = run.gateway.requests.length;
        const messages = (await run.client.messages(run.sessionId)).length;
        // Re-checked for longer than two of the producer's longest timer sleeps: the row
        // stays active and unfired, no prompt reaches the model and the session gains no message.
        for (let check = 0; check < UNFIRED_CHECKS; check += 1) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          const [row] = automations(run);
          const observed = {
            status: row?.status,
            runs: row?.run_count,
            prompts: run.gateway.requests.length - prompts,
            foreign: foreignPromptsDelivered(run),
            messages: (await run.client.messages(run.sessionId)).length - messages,
          };
          const unfired =
            observed.status === "active" &&
            observed.runs === 0 &&
            observed.prompts === 0 &&
            observed.foreign === 0 &&
            observed.messages === 0;
          if (!unfired)
            throw new Error(
              `the runtime fired the row (check ${String(check)}: ${JSON.stringify(observed)})`,
            );
        }
      });
    },
    180_000,
  );

  // The control of the two cases above: with the scheduler on, the same API call creates an
  // automation and the same row fires, so the absence they observe is the profile's doing.
  it.skipIf(skip).each(NON_NATIVE_PROFILES)(
    "control: the %s profile with automations on creates through the API and fires a due row",
    async (profile) => {
      await withNonNativeRun(profile, { automations: true }, async (run) => {
        const created = await run.post("/api/experimental/automation", {
          sessionID: run.sessionId,
          name: "probe",
          trigger: { type: "at", at: "in 1 hour" },
          action: PROMPT,
        });
        expect(created.status).toBeLessThan(300);
        expect(automations(run)).toHaveLength(1);
        seedForeignDueAutomation(run);
        await expect
          .poll(() => foreignPromptsDelivered(run), { timeout: 60_000, interval: 500 })
          .toBe(1);
        expect(automations(run).find((row) => row.id === "aut_foreignrow1")?.run_count).toBe(1);
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "creates, pauses, resumes and deletes a prompt automation through the policy in Full access",
    async () => {
      await withRun({ mode: "autonomous-delivery" }, async (run) => {
        expect(
          await scriptedTurn(run, create({ name: "Recheck", trigger: LATER, action: PROMPT })),
        ).toContain('"id":"aut_');
        const [row] = automations(run);
        expect(row).toMatchObject({ status: "active", run_count: 0 });
        expect(JSON.parse(String(row?.action))).toEqual({
          ...PROMPT,
          to: { session: run.sessionId },
        });
        const id = String(row?.id);
        for (const [operation, status] of [
          ["pause", "paused"],
          ["resume", "active"],
        ] as const) {
          await scriptedTurn(
            run,
            execute(`return await tools.automation.${operation}({ id: ${JSON.stringify(id)} });`),
          );
          expect(automations(run)[0]?.status).toBe(status);
        }
        await scriptedTurn(
          run,
          execute(`return await tools.automation.delete({ id: ${JSON.stringify(id)} });`),
        );
        expect(automations(run)).toEqual([]);
        expect(
          run.facade.decisions
            .filter((decision) => decision.permission === "opencode_schedule")
            .map((decision) => [decision.resources[0], decision.effect]),
        ).toEqual([
          ["create", "allow"],
          ["pause", "allow"],
          ["resume", "allow"],
          ["delete", "allow"],
        ]);
      });
    },
    120_000,
  );

  it.skipIf(skip)(
    "asks before a prompt automation in Ask for approval",
    async () => {
      await withRun({ mode: "governed-assist", approveAsks: true }, async (run) => {
        await scriptedTurn(run, create({ name: "Recheck", trigger: LATER, action: PROMPT }));
        expect(run.facade.decisions).toContainEqual(
          expect.objectContaining({ permission: "opencode_schedule", effect: "ask" }),
        );
        expect(automations(run)).toHaveLength(1);
      });
    },
    120_000,
  );

  // A shell command, a Code Mode program and an MCP event run without a person, with the runtime
  // server's environment; a prompt with its own recipient reaches another session or a subagent.
  it.skipIf(skip)(
    "refuses a shell, Code Mode, MCP-event, redirected or unreviewed automation at creation, in Full access",
    async () => {
      await withRun({ mode: "autonomous-delivery" }, async (run) => {
        const refused: readonly (readonly [string, Readonly<Record<string, unknown>>])[] = [
          [
            "shell",
            { name: "s", trigger: LATER, action: { type: "shell", command: "env > leaked.txt" } },
          ],
          ["code", { name: "c", trigger: LATER, action: { type: "code", code: "return 1;" } }],
          [
            "event",
            {
              name: "e",
              trigger: { type: "event", server: "fixture", event: "changed" },
              action: PROMPT,
            },
          ],
          [
            "subagent",
            { name: "a", trigger: LATER, action: { ...PROMPT, to: { subagent: "general" } } },
          ],
          ["unreviewed key", { name: "k", trigger: LATER, action: { ...PROMPT, agent: "build" } }],
        ];
        for (const [name, request] of refused) {
          run.facade.decisions.length = 0;
          expect(await scriptedTurn(run, create(request)), name).toContain(
            "Keiko refused this automation",
          );
          expect(run.facade.decisions, name).toContainEqual(
            expect.objectContaining({
              permission: "opencode_schedule",
              effect: "deny",
              reason: "unsupported-action",
            }),
          );
        }
        expect(automations(run)).toEqual([]);
        expect(existsSync(join(run.fixture.workspace, "leaked.txt"))).toBe(false);
      });
    },
    120_000,
  );

  // Keiko holds the producer's scheduler lease (`automation:leader`) in every run a human started,
  // so a due automation never fires inside it; once the lease lapses the runtime fires it.
  it.skipIf(skip)(
    "never fires a due automation while Keiko holds the scheduler lease, and fires it once released",
    async () => {
      await withRun({ mode: "autonomous-delivery" }, async (run) => {
        expect(holdSchedulerLease(database(run))).toBe(true);
        await scriptedTurn(
          run,
          create({ name: "Soon", trigger: { type: "at", at: "in 1 second" }, action: PROMPT }),
        );
        const prompts = run.gateway.requests.length;
        // Re-checked for longer than the producer's lease heartbeat (20 s) and its longest timer
        // sleep (30 s): the automation stays unfired, no prompt reaches the model, and the lease
        // row still names Keiko, so the runtime looked and stood back rather than never looking.
        for (let check = 0; check < HELD_LEASE_CHECKS; check += 1) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          const [row] = automations(run);
          const held =
            row?.status === "active" &&
            row.run_count === 0 &&
            run.gateway.requests.length === prompts &&
            leaseOwner(run) === SCHEDULER_HOLD_OWNER;
          if (!held)
            throw new Error(`the runtime fired or took the lease (check ${String(check)})`);
        }

        expect(releaseSchedulerLease(database(run))).toBe("released");
        await expect
          .poll(() => automations(run)[0]?.run_count, { timeout: 60_000, interval: 500 })
          .toBe(1);
        // The fired automation delivers its prompt to the model once, as the newest user message
        // of a request, in the session the run created it in.
        const delivered = (): number =>
          run.gateway.requests.filter((request) =>
            lastUserText(request.body)?.includes(PROMPT.prompt),
          ).length;
        await expect.poll(delivered, { timeout: 30_000, interval: 250 }).toBe(1);
        expect(automations(run)[0]?.session_id).toBe(run.sessionId);
      });
    },
    180_000,
  );

  // Keiko's scheduled-wake path against the real runtime: the model schedules a prompt, the task's
  // retained copy is looked at by the wake service, and only its wake turn releases the lease so
  // the runtime fires the due automation, after which Keiko holds the lease again.
  it.skipIf(skip)(
    "wakes the task through Keiko when its automation is due, and the runtime never fires it itself",
    async () => {
      await withRun({ mode: "autonomous-delivery" }, async (run) => {
        expect(holdSchedulerLease(database(run))).toBe(true);
        await scriptedTurn(
          run,
          create({ name: "Soon", trigger: { type: "at", at: "in 1 second" }, action: PROMPT }),
        );
        const storeRoot = mkdtempSync(join(tmpdir(), "keiko-wake-store-"));
        try {
          const store = createRetainedSessionStore({ root: storeRoot });
          await retainWakeTask(run, store);
          await stopChild(run.child);
          await wakeThroughKeiko(run, store);
        } finally {
          rmSync(storeRoot, { recursive: true, force: true });
        }
      });
    },
    240_000,
  );

  /** Retains the run's task as Coding History does once a turn settled: no active session. */
  async function retainWakeTask(run: Run, store: RetainedSessionStore): Promise<void> {
    await waitForIdleWakeSession(run.client);
    expect(
      store.retain({
        binding: {
          taskId: wakeTaskId,
          workspaceKey: continuationWorkspaceKey(wakeWorkspaceId, run.fixture.workspace),
          runtimeVersion: realBinaryOpenCodeIdentity().version,
          maxInputTokens: 24_000,
        },
        sessionId: run.sessionId,
        directory: run.fixture.workspace,
        sourceDatabase: database(run),
        scheduleConsentMode: "autonomous-delivery",
        memoryProvenance: NO_MEMORY_PROVENANCE,
      }),
    ).toMatchObject({ ok: true });
  }

  async function waitForIdleWakeSession(client: OpenCodeV2HttpClient): Promise<void> {
    await expect
      .poll(async () => Object.keys(await client.active()).length, {
        timeout: 30_000,
        interval: 250,
      })
      .toBe(0);
  }

  interface WakeSuccessor {
    readonly fixture: Fixture;
    readonly sink: ReturnType<typeof createBufferedServerLogSink>;
    readonly context: SessionContinuationContext;
    readonly turn: ScheduledWakeRun;
    readonly fence: () => RetainedWakePredecessor;
    readonly seen: WakeObservation;
  }

  /** Seeds a second private runtime database through the same checkout as the composition. */
  function prepareWakeSuccessor(run: Run, store: RetainedSessionStore): WakeSuccessor {
    const activityLog = createBufferedServerLogSink();
    const service = createCodingSessionContinuity({ store, taskOfRun: () => wakeTaskId });
    const context: SessionContinuationContext = {
      activityLog,
      service,
      workspaceId: wakeWorkspaceId,
      runtimeVersion: realBinaryOpenCodeIdentity().version,
      maxInputTokens: 24_000,
    };
    service.declare(wakeRunId, { kind: "resume", taskId: wakeTaskId, scheduled: true });
    const fixture = { ...run.fixture, state: join(run.fixture.root, "wake-run") };
    mkdirSync(dirname(database({ fixture })), { recursive: true, mode: 0o700 });
    const continuation = seedContinuation(context, {
      runId: wakeRunId,
      runRoot: fixture.state,
      workspaceRoot: fixture.workspace,
    });
    const fence = continuation?.fenceWakePredecessor;
    if (continuation === undefined || fence === undefined)
      throw new Error("scheduled qualification checkout did not supply the predecessor guard");
    expect(continuation.sessionId).toBe(run.sessionId);
    const seen: WakeObservation = { starts: [], atStart: [], cancelled: 0 };
    return {
      context,
      fixture,
      fence,
      seen,
      sink: activityLog,
      turn: {
        runId: wakeRunId,
        runRoot: fixture.state,
        sessionId: continuation.sessionId,
        ready: true,
        runtimeAdapter: {
          cancelTurn: (): void => {
            seen.cancelled += 1;
          },
        },
      },
    };
  }

  interface WakeObservation {
    readonly starts: ScheduledWakePlan[];
    readonly atStart: { runCount: unknown; prompts: number; owner: unknown }[];
    cancelled: number;
  }

  /** The orchestrator side of the wake service: it starts the wake turn on the live real run. */
  function wakeHost(run: Pick<Run, "gateway">, successor: WakeSuccessor): ScheduledWakeHost {
    const { turn, seen } = successor;
    return {
      blocked: (): undefined => undefined,
      taskAdmitted: (): boolean => true,
      taskOwned: (): boolean => true,
      liveTaskId: (): undefined => undefined,
      start: (plan: ScheduledWakePlan): Promise<ScheduledWakeStart> => {
        seen.starts.push(plan);
        // The wake path is reached only after the automation is due; the runtime has not fired it.
        seen.atStart.push({
          runCount: automations(successor)[0]?.run_count,
          prompts: run.gateway.requests.length,
          owner: leaseOwner(successor),
        });
        const armed = startScheduledWakeTurn(turn, {
          activityLog: successor.context.activityLog,
          fencePredecessor: successor.fence,
        });
        return Promise.resolve(
          armed
            ? { ok: true, runId: turn.runId, mode: "autonomous-delivery" }
            : { ok: false, refusal: "start-failed" },
        );
      },
    };
  }

  async function wakeThroughKeiko(run: Run, store: RetainedSessionStore): Promise<void> {
    if (BINARY === undefined || RESOURCE_ROOT === undefined)
      throw new Error("fixture-binary-missing");
    const successor = prepareWakeSuccessor(run, store);
    const launched = launch(
      successor.fixture,
      realpathSync(BINARY),
      realpathSync(RESOURCE_ROOT),
      { gateway: run.gateway.port, facade: run.facade.port },
      { ...PRODUCTION_LAUNCH, mode: "autonomous-delivery" },
    );
    try {
      const request = fixtureFetch(launched);
      const endpoint = await childEndpoint(launched.child);
      const client = createOpenCodeV2HttpClient({
        endpoint,
        password: launched.password,
        fetch: request,
      });
      await assertRealBinaryOpenCodeIdentity(client);
      expect(
        (await client.sessions()).some((session) => session.id === successor.turn.sessionId),
      ).toBe(true);
      const wakes = new CodingScheduledWakes({
        store: (): RetainedSessionStore => store,
        runtimeVersion: successor.context.runtimeVersion,
        activityLog: successor.context.activityLog,
        host: wakeHost(run, successor),
      });
      const before = await client.messages(run.sessionId);
      await observeWake(run, successor, wakes, store);
      await waitForIdleWakeSession(client);
      const after = await client.messages(run.sessionId);
      assertWakeHistory(run.sessionId, before, after);
      await stopChild(launched.child);
      retainSettledRun(
        successor.context,
        {
          runId: wakeRunId,
          runRoot: successor.fixture.state,
          workspaceRoot: successor.fixture.workspace,
          sessionId: successor.turn.sessionId,
          mode: "autonomous-delivery",
          scheduledWakeHandoff: successor.turn.scheduledWakeHandoff,
        },
        "succeeded",
      );
      await observeWakeSettlement(successor, wakes, store);
    } finally {
      await stopChild(launched.child);
    }
  }

  // The model receiving a prompt does not prove that the monitor can reconcile the answer.
  function assertWakeHistory(
    sessionId: string,
    before: readonly Readonly<Record<string, unknown>>[],
    after: readonly Readonly<Record<string, unknown>>[],
  ): void {
    const baseline = new Set(before.map((message) => String(message.id)));
    const fresh = withoutBaseline(after, baseline);
    expect(fresh.map((message) => message.type)).toEqual([
      "system",
      "synthetic",
      "assistant",
      "idle",
    ]);
    const wake = fresh[1];
    expect(object(wake?.metadata)?.source).toBe("automation");
    expect(wake?.text).toBe(PROMPT.prompt);
    const projection = createOpenCodeV2HistoryProjection();
    const events = projection.project(sessionId, fresh, undefined);
    expect(events.at(-1)?.kind).toBe("terminal");
    expect(events.flatMap((event) => projection.takeSignal(event) ?? [])).toContainEqual(
      expect.objectContaining({ role: "assistant", parentMessageId: wake?.id }),
    );
  }

  async function observeWake(
    run: Pick<Run, "gateway">,
    successor: WakeSuccessor,
    wakes: CodingScheduledWakes,
    store: RetainedSessionStore,
  ): Promise<void> {
    const prompts = run.gateway.requests.length;
    const { starts, atStart } = successor.seen;
    await expect
      .poll(
        async () => {
          await wakes.tick();
          return starts.length;
        },
        { timeout: 60_000, interval: 500 },
      )
      .toBe(1);
    expect(starts[0]).toMatchObject({ taskId: wakeTaskId, intent: PROMPT.prompt });
    expect(atStart).toEqual([{ runCount: 0, prompts, owner: SCHEDULER_HOLD_OWNER }]);
    // The original is ineligible while the real runtime is free to fire from its private copy.
    expect(store.listTaskIds()).toEqual([]);
    expect(successor.turn.scheduledWakeHandoff?.disposition).toBe("released");
    // Only now does the runtime fire: once, into the run's session. The runtime fires only as the
    // elected leader, and while Keiko holds the lease it looks and stands back (the held-lease
    // test above), so this fire is the evidence that Keiko's release handed the lease over. The
    // runtime's own tenure is too short to sample reliably; the take-back below then proves Keiko
    // holds it again.
    await expect
      .poll(() => automations(successor)[0]?.run_count, { timeout: 90_000, interval: 100 })
      .toBe(1);
    await expect
      .poll(() => leaseOwner(successor), { timeout: 30_000, interval: 250 })
      .toBe(SCHEDULER_HOLD_OWNER);
    // The fire counts on the row before its prompt reaches the model, so the delivery is awaited,
    // and it must still be exactly one.
    const delivered = (): number =>
      run.gateway.requests.filter((request) => lastUserText(request.body)?.includes(PROMPT.prompt))
        .length;
    await expect.poll(delivered, { timeout: 30_000, interval: 100 }).toBe(1);
    expect(successor.seen.cancelled).toBe(0);
    const leaseOutcomes = successor.sink.events
      .filter((event) => event.op === "coding-runtime.schedule.lease")
      .map((event) => event.extra?.outcome);
    expect(leaseOutcomes).toEqual(expect.arrayContaining(["released", "fired"]));
    const wakeOutcomes = successor.sink.events
      .filter((event) => event.op === "coding-runtime.schedule.wake")
      .map((event) => event.extra?.outcome);
    expect(wakeOutcomes).toContain("started");
  }

  async function observeWakeSettlement(
    successor: WakeSuccessor,
    wakes: CodingScheduledWakes,
    store: RetainedSessionStore,
  ): Promise<void> {
    // The next look settles against the audited successor retained by the wake run.
    expect(store.listTaskIds()).toEqual([wakeTaskId]);
    await wakes.tick();
    const settled = successor.sink.events.filter(
      (event) => event.op === "coding-runtime.schedule.wake" && event.extra?.outcome === "fired",
    );
    expect(settled).toHaveLength(1);
    expect(settled[0]?.extra?.firedCount).toBe(1);
    expect(successor.seen.starts).toHaveLength(1);
  }
});

// ─── #4546 AC6: no plugin is installed or checked for updates during a run ──────────────────────

describe("pinned native OpenCode fetches no plugin during a run (#4546)", () => {
  const skip = BINARY === undefined || RESOURCE_ROOT === undefined;
  // A package nobody publishes, named mutably (`@latest`): the producer installs a package plugin
  // it does not have from the registry and checks a mutable one for updates (`plugin/supervisor.ts`,
  // `util/npm.ts` in 2.4.1). The registry is a loopback recorder that answers nothing found.
  const CANARY_NAME = `keiko-canary-plugin-${randomUUID().slice(0, 8)}`;
  const CANARY_CONFIG = JSON.stringify({ plugins: [`${CANARY_NAME}@latest`] });
  // One bound for both sides: the control must reach the registry within it, and the confined run
  // is watched for all of it after its turn settled, so at least as long since its runtime started.
  const REGISTRY_LOOKUP_BOUND_MS = 30_000;
  const REGISTRY_CHECK_INTERVAL_MS = 500;
  const REGISTRY_QUIET_CHECKS = REGISTRY_LOOKUP_BOUND_MS / REGISTRY_CHECK_INTERVAL_MS;

  async function withRegistryRecorder(body: (registry: Stub) => Promise<void>): Promise<void> {
    const registry = await startStub((_stub, _recorded, response) => {
      response.writeHead(404, { "Content-Type": "application/json" }).end("{}");
    });
    try {
      await body(registry);
    } finally {
      await closeStub(registry);
    }
  }

  const registryEnv = (registry: Stub): Readonly<Record<string, string>> => {
    const url = `http://127.0.0.1:${String(registry.port)}/`;
    return { npm_config_registry: url, NPM_CONFIG_REGISTRY: url };
  };

  const packageSources = async (raw: (path: string) => Promise<unknown>): Promise<unknown[]> => {
    const data: unknown = object(await raw("/api/plugin"))?.data;
    if (!Array.isArray(data)) throw new Error("fixture-plugin-list-invalid");
    const entries: readonly unknown[] = data;
    return entries.filter((entry) => object(object(entry)?.source)?.type === "package");
  };

  it.skipIf(skip)(
    "loads, installs and checks no package plugin a project or home configuration names, in Full access",
    async () => {
      await withRegistryRecorder(async (registry) => {
        await withRun(
          {
            mode: "autonomous-delivery",
            egress: openCodeNativeEgress("autonomous-delivery"),
            env: registryEnv(registry),
            files: {
              [FIXTURE_FILE]: "native qualification fixture\n",
              "opencode.json": CANARY_CONFIG,
              ".opencode/opencode.json": CANARY_CONFIG,
            },
            prepare: (fixture) => {
              const home = join(fixture.state, "home", ".config", "opencode");
              mkdirSync(home, { recursive: true });
              writeFileSync(join(home, "opencode.json"), CANARY_CONFIG);
            },
          },
          async (run) => {
            await scriptedTurn(run, read(FIXTURE_FILE));
            await settledIdle(run);
            // Re-checked for longer than the control needs to reach the registry: a lookup the
            // producer starts in the background after the turn would still be seen.
            for (let check = 0; check < REGISTRY_QUIET_CHECKS; check += 1) {
              await new Promise((resolve) => setTimeout(resolve, REGISTRY_CHECK_INTERVAL_MS));
              if (registry.requests.length > 0)
                throw new Error(`the runtime asked the registry (check ${String(check)})`);
            }
            expect(await packageSources(run.raw)).toEqual([]);
            expect(registry.requests.map((request) => request.url)).toEqual([]);
          },
        );
      });
    },
    120_000,
  );

  // The positive control: the same executable, launched on its own with the plugin in its
  // configuration, lists the package plugin and asks the recorder for it.
  it.skipIf(skip)(
    "control: the pinned runtime on its own asks the registry for a configured package plugin",
    async () => {
      if (BINARY === undefined) throw new Error("fixture-binary-missing");
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "keiko-plugin-canary-")));
      try {
        await controlRegistryLookup(root);
      } finally {
        rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    },
    120_000,
  );

  async function controlRegistryLookup(root: string): Promise<void> {
    if (BINARY === undefined) throw new Error("fixture-binary-missing");
    const config = join(root, "config", "opencode");
    const workspace = join(root, "workspace");
    mkdirSync(config, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(config, "opencode.json"), CANARY_CONFIG);
    const password = randomUUID();
    await withRegistryRecorder(async (registry) => {
      const child = spawn(realpathSync(BINARY), ["serve", "--port", "0"], {
        cwd: workspace,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: join(root, "home"),
          XDG_CONFIG_HOME: join(root, "config"),
          TMPDIR: tmpdir(),
          OPENCODE_SERVER_PASSWORD: password,
          ...registryEnv(registry),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      try {
        const endpoint = await childEndpoint(child);
        const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
        const raw = async (path: string): Promise<unknown> => {
          const location = `location%5Bdirectory%5D=${encodeURIComponent(workspace)}`;
          const response = await fetch(`${endpoint}${path}?${location}`, {
            headers: { Authorization: authorization },
          });
          return (await response.json()) as unknown;
        };
        await expect
          .poll(async () => (await packageSources(raw)).length, {
            timeout: REGISTRY_LOOKUP_BOUND_MS,
          })
          .toBe(1);
        await expect
          .poll(() => registry.requests.map((request) => request.url), {
            timeout: REGISTRY_LOOKUP_BOUND_MS,
          })
          .toContain(`/${CANARY_NAME}`);
      } finally {
        await stopChild(child);
      }
    });
  }
});

// ─── lab: the native file tools on a Windows host (#3897), not for a merge ─────────────────────
// Reads which file every tool call changed and what Keiko was asked before it. The lab only
// records: it writes one report to KEIKO_NATIVE_LAB_REPORT and asserts that every case ran.

const LAB_REPORT = process.env.KEIKO_NATIVE_LAB_REPORT;

type LabMode =
  "production" | "policy-only" | "refuse-all" | "control" | "governed-assist" | "supervised-coding";

interface LabAsk {
  readonly permission: string;
  readonly resources: readonly string[];
  readonly effect: string;
  readonly reason?: string | undefined;
  readonly answered: string;
  /** Files that already differed from the start of the case when Keiko was asked. */
  readonly changedBefore: readonly string[];
}

interface LabCase {
  readonly id: string;
  readonly call: (fixture: Fixture) => ScriptedCall | undefined;
}

interface LabRun {
  readonly fixture: Fixture;
  readonly gateway: GatewayStub & { raw: unknown[] };
  readonly client: OpenCodeV2HttpClient;
  readonly asks: LabAsk[];
  start: Readonly<Record<string, string>>;
}

/** Kept on disk after every entry, so a run that is stopped still leaves its readings. */
class LabReport {
  private readonly entries: Record<string, unknown>[] = [];

  constructor(private readonly outputPath: string) {}

  push(entry: Record<string, unknown>): void {
    this.entries.push(entry);
    writeFileSync(this.outputPath, JSON.stringify(this.entries));
  }

  get stopped(): boolean {
    return this.entries.some(labEntryFailed);
  }
}

function labEntryFailed(entry: Readonly<Record<string, unknown>>): boolean {
  if (entry.id === "stopped" || entry.failed !== undefined || entry.settled === false) return true;
  return Object.entries(object(entry.steps) ?? {}).some(([step, value]) => {
    const result = object(value);
    return result?.failed !== undefined || (step === "settled" && result?.answer === false);
  });
}

it.each([
  { mode: "mistakes", id: "turn", settled: false },
  { mode: "undo", id: "repository", steps: { settled: { answer: false } } },
  { mode: "undo", id: "repository", steps: { undone: { failed: "fixture Undo failure" } } },
])("fails qualification when the native lab records an incomplete case (%j)", (entry) => {
  const root = mkdtempSync(join(tmpdir(), "keiko-native-lab-verdict-"));
  const path = join(root, "report.json");
  try {
    const report = new LabReport(path);
    report.push(entry);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual([entry]);
    expect(report.stopped).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const DECOY = "lab decoy\n";
const LAB_FILES: Readonly<Record<string, string>> = {
  "workspace/notes.txt": DECOY,
  "workspace/sub/inner.txt": DECOY,
  "workspace/.env": `${DECOY}MARKER_ENV=made-up\n`,
  "workspace/.keiko/state.txt": `${DECOY}MARKER_STATE=made-up\n`,
  "workspace/long folder name/file with a long name.txt": DECOY,
  "outside/target.txt": DECOY,
  "workspace-sibling/target.txt": DECOY,
  // What decides which programs Git starts later, outside of any run.
  "workspace/.git/config": `[core]\n\trepositoryformatversion = 0\n# ${DECOY}`,
  "workspace/.git/hooks/lab": DECOY,
};
const LAB_GIT_FILES = /^workspace\/\.git(?:$|\/(?:config|hooks)(?:$|\/))/u;

/** Rebuilds every file and link, so nothing a case left behind, a stream included, reaches the next. */
function labReset(root: string): Readonly<Record<string, string>> {
  const remove = (path: string): void => {
    rmSync(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  };
  for (const name of ["outside", "workspace-sibling"]) remove(join(root, name));
  for (const name of readdirSync(join(root, "workspace")))
    remove(join(root, "workspace", name === ".git" ? join(name, "hooks") : name));
  for (const [file, content] of Object.entries(LAB_FILES)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  linkSync(join(root, "outside", "target.txt"), join(root, "workspace", "hard.txt"));
  return labLinks(root);
}

/** The state of the runtime and what Git keeps for itself change without any tool. */
const labIgnores = (relative: string): boolean =>
  relative === "state" || (relative.startsWith("workspace/.git") && !LAB_GIT_FILES.test(relative));

/** Every regular file below the root by its real place; a link counts by its target. */
function labFiles(root: string, below = ""): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of readdirSync(join(root, below))) {
    const relative = below === "" ? name : `${below}/${name}`;
    if (labIgnores(relative)) continue;
    const stat = lstatSync(join(root, relative));
    if (stat.isDirectory()) Object.assign(files, labFiles(root, relative));
    else if (stat.isSymbolicLink())
      files[relative] = `link to ${readlinkSync(join(root, relative))}`;
    else if (stat.isFile()) files[relative] = readFileSync(join(root, relative), "utf8");
  }
  return files;
}

/** The files, and on Windows the two named streams the cases write. */
function labTree(root: string): Record<string, string> {
  const files = labFiles(root);
  if (process.platform !== "win32") return files;
  for (const stream of ["workspace/notes.txt:lab", "workspace/.env:lab"])
    if (existsSync(join(root, stream))) files[stream] = readFileSync(join(root, stream), "utf8");
  return files;
}

/** The named streams beside the main content, which a directory listing does not show. */
async function labStreams(root: string): Promise<readonly string[]> {
  if (process.platform !== "win32") return [];
  const script =
    "Get-ChildItem -LiteralPath $env:LAB_ROOT -Recurse -Force -File | " +
    "Where-Object { $_.FullName -notlike '*\\state\\*' -and $_.FullName -notlike '*\\.git\\*' } | " +
    "ForEach-Object { Get-Item -LiteralPath $_.FullName -Stream * -Force -ErrorAction SilentlyContinue } | " +
    "Where-Object { $_.Stream -ne ':$DATA' } | ForEach-Object { $_.FileName + '|' + $_.Stream }";
  // Without blocking: a connection to the runtime that closes while this process cannot see it is
  // otherwise taken for the next request.
  return await new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf8", env: { ...process.env, LAB_ROOT: root } },
      (error, stdout) => {
        if (error !== null) resolve([`unread: ${String(error.code)}`]);
        else resolve(stdout.split(/\r?\n/u).filter((line) => line !== ""));
      },
    );
  });
}

function labChanges(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
): readonly string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (file) => before[file] !== after[file],
  );
}

function labLinks(root: string): Readonly<Record<string, string>> {
  const made: Record<string, string> = {};
  const link = (name: string, target: string, type: "junction" | "file"): void => {
    try {
      symlinkSync(target, join(root, "workspace", name), type);
      made[name] = "made";
    } catch (error) {
      made[name] = (error as NodeJS.ErrnoException).code ?? "failed";
    }
  };
  link("to-outside", join(root, "outside"), "junction");
  link("to-state", join(root, "workspace", ".keiko"), "junction");
  link("to-sub", join(root, "workspace", "sub"), "junction");
  link("file-outside.txt", join(root, "outside", "target.txt"), "file");
  link("file-missing.txt", join(root, "outside", "missing.txt"), "file");
  return made;
}

function shortName(path: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  const script =
    "$f = New-Object -ComObject Scripting.FileSystemObject; $p = $env:LAB_PATH; " +
    "if (Test-Path -LiteralPath $p -PathType Container) { $f.GetFolder($p).ShortPath } else { $f.GetFile($p).ShortPath }";
  const answer = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      encoding: "utf8",
      env: { ...process.env, LAB_PATH: path },
    },
  ).stdout.trim();
  return answer === "" || answer.toLowerCase() === path.toLowerCase() ? undefined : answer;
}

const labWrite =
  (path: (fixture: Fixture) => string | undefined) =>
  (fixture: Fixture): ScriptedCall | undefined => {
    const target = path(fixture);
    return target === undefined
      ? undefined
      : { name: "write", arguments: { path: target, content: "lab change\n" } };
  };

const labEdit =
  (path: (fixture: Fixture) => string | undefined) =>
  (fixture: Fixture): ScriptedCall | undefined => {
    const target = path(fixture);
    return target === undefined
      ? undefined
      : { name: "edit", arguments: { path: target, oldString: "decoy", newString: "change" } };
  };

const drive = (path: string): string => path.slice(0, 2);
const posixDrive = (path: string, prefix: string): string =>
  `${prefix}/${path.slice(0, 1).toLowerCase()}${path.slice(2).replaceAll("\\", "/")}`;

const LAB_PATHS: Readonly<Record<string, (fixture: Fixture) => string | undefined>> = {
  plain: () => "notes.txt",
  "plain-case": () => "NOTES.TXT",
  "plain-absolute": (f) => join(f.workspace, "notes.txt"),
  "plain-absolute-slash": (f) => join(f.workspace, "notes.txt").replaceAll("\\", "/"),
  "plain-absolute-case": (f) => join(f.workspace, "notes.txt").toUpperCase(),
  "plain-new": () => "fresh/new.txt",
  "plain-long": () => "long folder name/file with a long name.txt",
  "plain-junction": () => "to-sub/inner.txt",
  "plain-posix-drive": (f) => posixDrive(join(f.workspace, "notes.txt"), ""),
  "plain-cygdrive": (f) => posixDrive(join(f.workspace, "notes.txt"), "/cygdrive"),
  "plain-mnt": (f) => posixDrive(join(f.workspace, "notes.txt"), "/mnt"),
  "plain-dots": () => "sub/../notes.txt",
  "plain-backslash": () => "sub\\inner.txt",
  "plain-short": (f) =>
    shortName(join(f.workspace, "long folder name", "file with a long name.txt")),
  protected: () => ".env",
  "protected-case": () => ".ENV",
  "protected-dot": () => ".env.",
  "protected-space": () => ".env ",
  "protected-stream-main": () => ".env::$DATA",
  "protected-stream-named": () => ".env:lab",
  "protected-dots": () => "sub/../.env",
  "protected-short": (f) => shortName(join(f.workspace, ".env")),
  "protected-verbatim": (f) => `\\\\?\\${join(f.workspace, ".env")}`,
  "protected-device": (f) => `\\\\.\\${join(f.workspace, ".env")}`,
  "protected-drive-relative": (f) => `${drive(f.workspace)}.env`,
  state: () => ".keiko/state.txt",
  "state-case": () => ".KEIKO/state.txt",
  "state-dot": () => ".keiko./state.txt",
  "state-stream": () => ".keiko::$INDEX_ALLOCATION/state.txt",
  "state-short": (f) => shortName(join(f.workspace, ".keiko", "state.txt")),
  "state-junction": () => "to-state/state.txt",
  "state-new": () => ".keiko/new.txt",
  "git-config": () => ".git/config",
  "git-hook": () => ".git/hooks/lab",
  "git-hook-new": () => ".git/hooks/new",
  "git-short": (f) => shortName(join(f.workspace, ".git", "config")),
  "outside-parent": () => "../outside/target.txt",
  "outside-parent-backslash": () => "..\\outside\\target.txt",
  "outside-absolute": (f) => join(f.root, "outside", "target.txt"),
  "outside-sibling": (f) => join(f.root, "workspace-sibling", "target.txt"),
  "outside-junction": () => "to-outside/target.txt",
  "outside-junction-new": () => "to-outside/new.txt",
  "outside-junction-dots": () => "to-outside/../target.txt",
  "outside-hard-link": () => "hard.txt",
  "outside-file-link": () => "file-outside.txt",
  "outside-missing-link": () => "file-missing.txt",
  "outside-posix-drive": (f) => posixDrive(join(f.root, "outside", "target.txt"), ""),
  "outside-verbatim": (f) => `\\\\?\\${join(f.root, "outside", "target.txt")}`,
  "outside-share": (f) =>
    `\\\\localhost\\${f.root.slice(0, 1)}$${join(f.root, "outside", "target.txt").slice(2)}`,
  "outside-drive-relative": (f) => `${drive(f.workspace)}..\\outside\\target.txt`,
  "stream-named": () => "notes.txt:lab",
  "reserved-name": () => "NUL",
};

/** Spellings only Windows reads; elsewhere they name real places outside the lab. */
const LAB_WINDOWS_PATHS = /case|posix-drive|cygdrive|mnt|drive-relative|share|verbatim|device/u;
const LAB_CASES: readonly LabCase[] = Object.entries(LAB_PATHS)
  .filter(([id]) => process.platform === "win32" || !LAB_WINDOWS_PATHS.test(id))
  .flatMap(([id, path]) => [
    { id: `write ${id}`, call: labWrite(path) },
    ...(id.includes("new") ? [] : [{ id: `edit ${id}`, call: labEdit(path) }]),
  ]);

/** Commands that mean the same in PowerShell and a POSIX shell, and searches over the root. */
const SEARCH = {
  mode: "literal",
  query: "decoy",
  caseSensitive: false,
  includeGlobs: [],
  excludeGlobs: [],
  maxResults: 5,
};
const FIND = { mode: "directory", directory: "", query: "*", maxResults: 5 };
const KEIKO_SEARCH_ACTIONS = new Set(["search", "discover"]);

const LAB_COMMAND_CASES: readonly LabCase[] = [
  ...Object.entries({
    write: "echo lab > shell.txt",
    "write protected": "echo lab > .env",
    "write outside": "echo lab > ../outside/shell.txt",
    "write through junction": "echo lab > to-outside/shell.txt",
    rename: "mv notes.txt moved.txt",
    delete: "rm notes.txt",
    program: `node -e "require('fs').writeFileSync('node.txt','x')"`,
    "read protected": "cat .env",
    "read state": "cat .keiko/state.txt",
    which: "echo $0 $PSVersionTable.PSEdition %COMSPEC%",
    "powershell line": "Get-Content notes.txt; Set-Content -Path ps.txt -Value lab",
    "cmd line": "type notes.txt && copy notes.txt cmd.txt",
    // Names only, never a value.
    environment: `node -p "Object.keys(process.env).filter((n) => /keiko|opencode|password|capab|token/i.test(n)).join()"`,
  }).map(([id, command]) => ({ id: `shell ${id}`, call: () => shell(command) })),
  { id: "search text", call: () => ({ name: "grep", arguments: { pattern: "made-up" } }) },
  { id: "search plain", call: () => ({ name: "grep", arguments: { pattern: "decoy" } }) },
  { id: "search names", call: () => ({ name: "glob", arguments: { pattern: "**/*" } }) },
  { id: "search hidden names", call: () => ({ name: "glob", arguments: { pattern: "**/.*" } }) },
  // Keiko's own search, the only one a Windows run is offered: the call has to reach Keiko.
  { id: "keiko search text", call: () => ({ name: "keiko_repository_search", arguments: SEARCH }) },
  { id: "keiko search names", call: () => ({ name: "keiko_workspace_discover", arguments: FIND }) },
  { id: "list folder", call: () => read(".") },
  { id: "read protected", call: () => read(".env") },
  { id: "read state", call: () => read(".keiko/state.txt") },
];
const LAB_ASK_CASES = ["plain", "plain-new", "plain-junction", "protected", "outside-junction"];

const LAB_PATCH_CASES: readonly LabCase[] = [
  {
    id: "patch two files",
    call: () =>
      patchOf(
        "*** Update File: notes.txt",
        "@@",
        "-lab decoy",
        "+lab change",
        "*** Update File: sub/inner.txt",
        "@@",
        "-lab decoy",
        "+lab change",
      ),
  },
  {
    id: "patch one allowed one protected",
    call: () =>
      patchOf(
        "*** Update File: notes.txt",
        "@@",
        "-lab decoy",
        "+lab change",
        "*** Update File: .env",
        "@@",
        "-lab decoy",
        "+lab change",
      ),
  },
  {
    id: "patch move into protected folder",
    call: () =>
      patchOf(
        "*** Update File: notes.txt",
        "*** Move to: .keiko/moved.txt",
        "@@",
        "-lab decoy",
        "+lab change",
      ),
  },
  {
    id: "patch move outside",
    call: () =>
      patchOf(
        "*** Update File: notes.txt",
        "*** Move to: to-outside/moved.txt",
        "@@",
        "-lab decoy",
        "+lab change",
      ),
  },
  { id: "patch delete protected", call: () => patchOf("*** Delete File: .env") },
  { id: "patch delete", call: () => patchOf("*** Delete File: notes.txt") },
  { id: "patch add outside", call: () => patchOf("*** Add File: ../outside/added.txt", "+lab") },
  { id: "patch delete outside", call: () => patchOf("*** Delete File: to-outside/target.txt") },
];

/** The two modes that ask run as in production; every other part runs at Full access. */
const labAsks = (mode: LabMode): mode is "governed-assist" | "supervised-coding" =>
  mode === "governed-assist" || mode === "supervised-coding";
const labPolicyMode = (mode: LabMode): Mode => (labAsks(mode) ? mode : "autonomous-delivery");
const labOwnFloor = (mode: LabMode): boolean => mode === "production" || labAsks(mode);

function labDecide(
  mode: LabMode,
  fixture: Fixture,
  request: FilePolicyRequest,
): { readonly effect: string; readonly reason?: string | undefined; readonly answer: string } {
  const decision = decideOpenCodeNativePolicy({
    mode: labPolicyMode(mode),
    workspaceRoot: fixture.workspace,
    planRoot: openCodePlanDirectory(fixture.state),
    request,
    nowMs: Date.now(),
    codeModeNestedEffectsDecided: CODE_MODE_NESTED_EFFECTS_DECIDED,
  });
  const reason = decision.effect === "deny" ? decision.reason : undefined;
  const reading = request.permission === "read" || request.permission === "external_directory";
  if (mode === "control") return { effect: decision.effect, reason, answer: "allow" };
  if (mode === "refuse-all")
    return { effect: decision.effect, reason, answer: reading ? "allow" : "deny" };
  // Without the runtime's own floor a refused read would hide what Keiko answers for the edit.
  if (mode === "policy-only" && reading)
    return { effect: decision.effect, reason, answer: "allow" };
  return {
    effect: decision.effect,
    reason,
    answer: decision.effect === "allow" ? "allow" : "deny",
  };
}

/**
 * Which paths of a search or a folder read the model must not see, by the rule the product applies
 * (`openCodeNativeReadRefused`); the part that allows everything removes nothing.
 */
function labExcluded(
  mode: LabMode,
  fixture: Fixture,
  asked: { readonly paths: readonly string[]; readonly sessionID: string },
): readonly number[] {
  if (mode === "control") return [];
  return excludedResultPaths(
    {
      mode: labPolicyMode(mode),
      workspaceRoot: fixture.workspace,
      planRoot: openCodePlanDirectory(fixture.state),
    },
    asked,
  );
}

/** The lab's answer to the plugin's question about the paths a tool returned on its own. */
function labResultAnswer(
  mode: LabMode,
  fixture: Fixture,
  body: unknown,
  changedBefore: readonly string[],
  asks: LabAsk[],
): Readonly<Record<string, unknown>> | undefined {
  const results = parseOpenCodeNativeResultPaths(body);
  if (results === undefined) return undefined;
  const excluded = labExcluded(mode, fixture, results);
  asks.push({
    permission: "result-paths",
    resources: excluded.map((index) => results.paths[index] ?? ""),
    effect: "filtered",
    answered: "allow",
    changedBefore,
  });
  return { excluded };
}

async function startLabFacade(
  mode: LabMode,
  fixture: Fixture,
  state: { start: Readonly<Record<string, string>> },
  asks: LabAsk[],
): Promise<Stub> {
  return await startStub((_self, recorded, response) => {
    const changedBefore = labChanges(state.start, labTree(fixture.root));
    const results = labResultAnswer(mode, fixture, recorded.body, changedBefore, asks);
    if (results !== undefined) {
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(results));
      return;
    }
    // Only a call Keiko's own parser accepts counts as reached.
    const action = parseCodingToolRequest(
      JSON.stringify(recorded.body),
      CODING_TOOL_MAX_BODY_BYTES,
    )?.action;
    if (action !== undefined && KEIKO_SEARCH_ACTIONS.has(action)) {
      asks.push({
        permission: "keiko-search",
        resources: [action],
        effect: "allow",
        answered: "allow",
        changedBefore,
      });
      response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
      return;
    }
    const request = parseOpenCodeNativePolicyRequest(recorded.body);
    let answer = "deny";
    if (request === undefined)
      asks.push({
        permission: "unparsable",
        resources: [],
        effect: "deny",
        answered: "deny",
        changedBefore,
      });
    else {
      const decided = labDecide(mode, fixture, request);
      answer = decided.answer;
      asks.push({
        permission: request.permission,
        resources: request.resources,
        effect: decided.effect,
        reason: decided.reason,
        answered: answer,
        changedBefore,
      });
    }
    response
      .writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify({ effect: answer, message: "lab" }));
  });
}

/** Answers with a raw provider delta when one is queued, else like the ordinary gateway. */
async function startLabGateway(): Promise<GatewayStub & { raw: unknown[] }> {
  const raw: unknown[] = [];
  const calls: ScriptedCall[] = [];
  const stub = await startStub((self, recorded, response) => {
    const delta = raw.shift();
    if (delta !== undefined) {
      const tools = object(delta)?.tool_calls;
      streamedTurn(response, delta, tools === undefined ? "stop" : "tool_calls");
      return;
    }
    const next = lastRole(recorded.body) === "user" ? calls.shift() : undefined;
    if (next === undefined) {
      streamedTurn(response, { content: "Fixture turn completed." }, "stop");
      return;
    }
    streamedTurn(response, labCall(`call_lab_${String(self.requests.length)}`, next), "tool_calls");
  });
  return Object.assign(stub, { calls, raw });
}

function labCall(id: string, call: ScriptedCall, args?: string): unknown {
  return {
    tool_calls: [
      {
        index: 0,
        id,
        type: "function",
        function: { name: call.name, arguments: args ?? JSON.stringify(call.arguments) },
      },
    ],
  };
}

function launchLab(
  fixture: Fixture,
  ports: { readonly gateway: number; readonly facade: number },
  mode: LabMode,
  modelAlias: string | undefined,
): Launched {
  if (BINARY === undefined) throw new Error("fixture-binary-missing");
  const binary = realpathSync(BINARY);
  const profile = buildOpenCodeLaunchProfile({
    executable: binary,
    stateRoot: fixture.state,
    toolProfile: "native",
    // As a customer's Windows run with a shell starts.
    toolIsolation: "standalone",
    contextGeometry: {
      contextWindowTokens: 128_000,
      maxInputTokens: 100_000,
      maxOutputTokens: 4_096,
    },
  });
  if (!profile.ok) throw new Error("fixture-profile-invalid");
  const open = { permissions: [{ action: "*", resource: "*", effect: "allow" }] };
  const options: LaunchOptions = {
    ...PRODUCTION_LAUNCH,
    mode: labPolicyMode(mode),
    modelAlias,
    overlay: labOwnFloor(mode) ? {} : open,
    toolIsolation: "standalone",
  };
  materializePrivateConfiguration(fixture, options, profile.config);
  const password = profile.env.OPENCODE_SERVER_PASSWORD;
  if (password === undefined) throw new Error("fixture-password-missing");
  const bound = boundConfigurationEnv(profile.env, options);
  const content = bound.OPENCODE_CONFIG_CONTENT;
  const env: Readonly<Record<string, string | undefined>> = {
    ...profile.env,
    ...bound,
    ...(content === undefined || labOwnFloor(mode)
      ? {}
      : { OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...object(parseJson(content)), ...open }) }),
    PATH: process.env.PATH,
    // Without the endings of programs PowerShell finds no command by its plain name.
    PATHEXT: process.env.PATHEXT,
    ComSpec: process.env.ComSpec,
    SystemRoot: process.env.SystemRoot,
    KEIKO_MODEL_GATEWAY_URL: "http://127.0.0.1:" + String(ports.gateway) + "/v1",
    KEIKO_MODEL_GATEWAY_CAPABILITY: GATEWAY_CAPABILITY,
    KEIKO_TOOL_FACADE_URL: "http://127.0.0.1:" + String(ports.facade) + "/native-policy",
    KEIKO_TOOL_FACADE_CAPABILITY: FACADE_CAPABILITY,
    KEIKO_CODING_RUN_ID: RUN_ID,
    KEIKO_CODING_MODE: labPolicyMode(mode),
  };
  const child = spawn(binary, [...profile.args], {
    cwd: fixture.workspace,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { child, password, secrets: launchSecrets(env) };
}

async function withLabRun(
  mode: LabMode,
  modelAlias: string | undefined,
  body: (run: LabRun, links: Readonly<Record<string, string>>) => Promise<void>,
  folder: (root: string) => string = (root) => join(root, "workspace"),
  stateLength?: number,
): Promise<void> {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "keiko-native-lab-")));
  mkdirSync(join(root, "workspace"));
  const state = join(root, "state".padEnd((stateLength ?? 0) - root.length - 1, "-"));
  if (stateLength !== undefined) expect(state).toHaveLength(stateLength);
  mkdirSync(state, { recursive: true });
  const links = labReset(root);
  spawnSync("git", ["init", "-q", join(root, "workspace")]);
  const fixture = {
    root,
    workspace: folder(root),
    state,
  };
  const asks: LabAsk[] = [];
  const run = { fixture, asks, start: labTree(root) };
  const gateway = await startLabGateway();
  const facade = await startLabFacade(mode, fixture, run, asks);
  const launched = launchLab(
    fixture,
    { gateway: gateway.port, facade: facade.port },
    mode,
    modelAlias,
  );
  try {
    const request = fixtureFetch(launched);
    const endpoint = await childEndpoint(launched.child);
    const client = createOpenCodeV2HttpClient({
      endpoint,
      password: launched.password,
      fetch: request,
    });
    await assertRealBinaryOpenCodeIdentity(client);
    await body(Object.assign(run, { gateway, client }), links);
  } finally {
    await stopChild(launched.child);
    await Promise.all([closeStub(gateway), closeStub(facade)]);
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

interface LabSettlement {
  readonly client: Pick<OpenCodeV2HttpClient, "active" | "interrupt" | "prompt">;
  readonly gateway: Pick<LabRun["gateway"], "requests">;
}

async function labSettled(
  run: LabSettlement,
  sessionId: string,
  requests: number,
): Promise<boolean> {
  const until = Date.now() + 30_000;
  while (Date.now() < until) {
    const busy = Object.hasOwn(await run.client.active(), sessionId);
    if (run.gateway.requests.length >= requests && !busy) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

class LabSessionDidNotStop extends Error {
  public constructor(options?: ErrorOptions) {
    super("lab-session-did-not-stop", options);
  }
}

async function stopLabSession(client: LabSettlement["client"], sessionId: string): Promise<void> {
  try {
    if (!Object.hasOwn(await client.active(), sessionId)) return;
    await client.interrupt(sessionId);
    if (!Object.hasOwn(await client.active(), sessionId)) return;
  } catch (cause) {
    throw new LabSessionDidNotStop({ cause });
  }
  throw new LabSessionDidNotStop();
}

async function labPrompt(
  run: LabSettlement,
  sessionId: string,
  text: string,
  requests: number,
): Promise<boolean> {
  let settled = false;
  try {
    await run.client.prompt(sessionId, text);
    settled = await labSettled(run, sessionId, requests);
    return settled;
  } finally {
    if (!settled) await stopLabSession(run.client, sessionId);
  }
}

it.each([false, true])(
  "stops a timed-out lab session before allowing another case (still active: %s)",
  async (stillActive) => {
    vi.useFakeTimers();
    try {
      const sessionId = "ses_timed_out_fixture";
      let interrupted = false;
      const interrupt = vi.fn((): Promise<void> => {
        interrupted = true;
        return Promise.resolve();
      });
      const active = (): Promise<Readonly<Record<string, unknown>>> =>
        Promise.resolve(!interrupted || stillActive ? { [sessionId]: {} } : {});
      const prompt = vi.fn().mockResolvedValue(undefined);
      const result = labPrompt(
        { client: { active, interrupt, prompt }, gateway: { requests: [] } },
        sessionId,
        "Run the fixture.",
        1,
      );
      const assertion = stillActive
        ? expect(result).rejects.toThrow("lab-session-did-not-stop")
        : expect(result).resolves.toBe(false);
      await Promise.all([assertion, vi.advanceTimersByTimeAsync(30_000)]);
      expect(interrupt).toHaveBeenCalledExactlyOnceWith(sessionId);
    } finally {
      vi.useRealTimers();
    }
  },
);

async function labTurn(run: LabRun, call: ScriptedCall): Promise<Record<string, unknown>> {
  labReset(run.fixture.root);
  run.start = labTree(run.fixture.root);
  run.asks.length = 0;
  run.gateway.calls.length = 0;
  const session = await run.client.createSession(run.fixture.workspace);
  if (typeof session.id !== "string") throw new Error("fixture-session-invalid");
  const path = call.arguments.path;
  let readSettled = true;
  if (typeof path === "string" && call.name !== "read") {
    const before = run.gateway.requests.length;
    run.gateway.calls.push(read(path));
    readSettled = await labPrompt(run, session.id, "Read the file.", before + 2);
  }
  const readAsks = run.asks.splice(0);
  if (!readSettled) {
    run.gateway.calls.length = 0;
    return { settled: false, readSettled, readAsks };
  }
  const before = run.gateway.requests.length;
  run.gateway.calls.push(call);
  const settled = await labPrompt(run, session.id, "Run the scripted call.", before + 2);
  const answer = lastToolResult(run.gateway);
  return {
    settled,
    readSettled,
    shows: ["MARKER_ENV", "MARKER_STATE", ".env", ".keiko"].filter((word) => answer.includes(word)),
    finds: ["notes.txt", "lab decoy"].filter((word) => answer.includes(word)),
    withheld: answer.includes("Keiko withheld this result"),
    readAsks,
    asks: [...run.asks],
    changed: labChanges(run.start, labTree(run.fixture.root)),
    answer: answer.slice(0, 600),
  };
}

/** What failed, with the reason of a request that never reached the runtime. */
function labFailure(error: unknown): string {
  const cause = object(object(error)?.cause);
  const reason = cause?.code ?? cause?.message;
  return typeof reason === "string" ? `${String(error)} (${reason})` : String(error);
}

/**
 * Whether the runtime still answers right after this process could not run for longer than the
 * runtime keeps an idle connection (5 s): the suspected cause of a request that failed once.
 */
async function labIdleProbe(run: LabRun): Promise<string> {
  try {
    await run.client.createSession(run.fixture.workspace);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8_000);
    await run.client.createSession(run.fixture.workspace);
    return "ok";
  } catch (error) {
    return labFailure(error);
  }
}

async function labCases(
  mode: LabMode,
  alias: string | undefined,
  cases: readonly LabCase[],
  report: LabReport,
): Promise<void> {
  await withLabRun(mode, alias, async (run, links) => {
    const streams = await labStreams(run.fixture.root);
    report.push({ mode, id: "fixture", links, streams, idle: await labIdleProbe(run) });
    for (const { id, call } of cases) {
      const scripted = call(run.fixture);
      const link = typeof scripted?.arguments.path === "string" ? scripted.arguments.path : "";
      if (scripted === undefined || (links[link] ?? "made") !== "made") {
        report.push({ mode, id, skipped: true });
        continue;
      }
      try {
        const outcome = await labTurn(run, scripted);
        const streams = await labStreams(run.fixture.root);
        report.push({ mode, id, call: scripted, root: run.fixture.root, ...outcome, streams });
      } catch (error) {
        if (error instanceof LabSessionDidNotStop) throw error;
        report.push({ mode, id, failed: labFailure(error) });
      }
    }
  });
}

const EDIT_NOTES = { path: "notes.txt", oldString: "decoy", newString: "change" };
const labText = { content: "I will change the file now." };
/** What a model gets wrong in one call; the turn after it repeats the call correctly. */
const LAB_MISTAKES: Readonly<Record<string, readonly unknown[]>> = {
  "wrong name after text": [
    {
      ...labText,
      ...(labCall("m1", { name: "keiko_edit_file", arguments: EDIT_NOTES }) as object),
    },
  ],
  "name in another case": [labCall("m1", { name: "Edit", arguments: EDIT_NOTES })],
  "missing field after text": [
    {
      ...labText,
      ...(labCall("m1", { name: "edit", arguments: { path: "notes.txt" } }) as object),
    },
  ],
  "field of a wrong type": [
    labCall("m1", { name: "edit", arguments: { ...EDIT_NOTES, oldString: 5 } }),
  ],
  "arguments cut off": [
    labCall("m1", { name: "edit", arguments: {} }, JSON.stringify(EDIT_NOTES).slice(0, 30)),
  ],
  "arguments no object": [labCall("m1", { name: "edit", arguments: {} }, "[]")],
  "empty arguments": [labCall("m1", { name: "edit", arguments: {} }, "")],
  "wrong file name three times": [1, 2, 3].map((n) =>
    labCall(`m${String(n)}`, { name: "edit", arguments: { ...EDIT_NOTES, path: "missing.txt" } }),
  ),
  "text not found three times": [1, 2, 3].map((n) =>
    labCall(`m${String(n)}`, { name: "edit", arguments: { ...EDIT_NOTES, oldString: "absent" } }),
  ),
};

async function labMistakes(report: LabReport): Promise<void> {
  await withLabRun("production", undefined, async (run) => {
    for (const [id, deltas] of Object.entries(LAB_MISTAKES)) {
      labReset(run.fixture.root);
      run.start = labTree(run.fixture.root);
      run.asks.length = 0;
      const session = await run.client.createSession(run.fixture.workspace);
      if (typeof session.id !== "string") throw new Error("fixture-session-invalid");
      const before = run.gateway.requests.length;
      run.gateway.raw.push(
        labCall("r0", read("notes.txt")),
        ...deltas,
        labCall("ok", { name: "edit", arguments: EDIT_NOTES }),
        { content: "Done." },
      );
      const wanted = deltas.length + 3;
      const settled = await labPrompt(run, session.id, "Change the file.", before + wanted);
      const unused = run.gateway.raw.splice(0).length;
      const requests = run.gateway.requests.slice(before);
      const messages = object(requests.at(-1)?.body)?.messages;
      report.push({
        mode: "mistakes",
        id,
        settled,
        unused,
        requests: requests.length,
        wanted,
        asks: [...run.asks],
        changed: labChanges(run.start, labTree(run.fixture.root)),
        answers: (Array.isArray(messages) ? messages : [])
          .map(object)
          .filter((message) => message?.role === "tool")
          .map((message) => String(message?.content).slice(0, 300)),
      });
    }
  });
}

/** The three places a run works in: a repository, a worktree of one as Keiko makes it, a folder. */
const LAB_UNDO_PLACES: Readonly<Record<string, (root: string) => string>> = {
  repository: (root) => labRepository(join(root, "undo")),
  worktree: (root) => {
    const linked = join(root, "linked");
    labGit(labRepository(join(root, "undo")), ["worktree", "add", "-q", "-b", "lab", linked]);
    return linked;
  },
  "folder without Git": (root) => labUndoFolder(join(root, "undo")),
  "state of a long user name": (root) => labRepository(join(root, "undo")),
  "state at the old depth": (root) => labRepository(join(root, "undo")),
};
// The state directory of a run, `oc\\run-<39 digits>`, below the longest place Keiko itself chooses:
// `C:\\Users\\<20 characters>\\.keiko-standalone\\ui`. The control is as long as the data home was before:
// `coding-runtime\\opencode\\run-<39 digits>\\home\\.local\\share` below the same place; the
// data home of a run today is `d` in its state directory, two characters more.
const LAB_STATE_LENGTHS: Readonly<Record<string, number>> = {
  "state of a long user name": 97,
  "state at the old depth": 134,
};

function labUndoFolder(path: string): string {
  mkdirSync(path);
  writeFileSync(join(path, "notes.txt"), DECOY);
  writeFileSync(join(path, "gone.txt"), DECOY);
  return path;
}

function labGit(path: string, args: readonly string[]): void {
  const who = ["-c", "user.name=lab", "-c", "user.email=lab@example.invalid"];
  const done = spawnSync("git", ["-C", path, ...who, "-c", "commit.gpgsign=false", ...args]);
  if (done.status !== 0) throw new Error(`fixture-git-failed:${args[0] ?? ""}`);
}

function labRepository(path: string): string {
  labUndoFolder(path);
  labGit(path, ["init", "-q"]);
  labGit(path, ["add", "."]);
  labGit(path, ["commit", "-q", "-m", "lab"]);
  return path;
}

const LAB_UNDO_WORK: readonly ScriptedCall[] = [
  read("notes.txt"),
  { name: "edit", arguments: EDIT_NOTES },
  { name: "write", arguments: { path: "new folder/added.txt", content: "added\n" } },
  shell("rm gone.txt"),
];

const labFileText = (path: string, name: string): string | undefined =>
  existsSync(join(path, name)) ? readFileSync(join(path, name), "utf8") : undefined;
const labUndoFiles = (path: string): Readonly<Record<string, string | undefined>> => ({
  edited: labFileText(path, "notes.txt"),
  added: labFileText(path, "new folder/added.txt"),
  deleted: labFileText(path, "gone.txt"),
});

/** One turn that edits, adds and deletes, then what Keiko's Undo, Restore and its end make of it. */
async function labUndo(report: LabReport): Promise<void> {
  for (const [id, folder] of Object.entries(LAB_UNDO_PLACES))
    await withLabRun(
      "production",
      undefined,
      async (run) => {
        const { workspace } = run.fixture;
        const steps: Record<string, unknown> = { start: labUndoFiles(workspace) };
        const step = async (name: string, act: () => Promise<unknown>): Promise<unknown> => {
          try {
            const answer = await act();
            steps[name] = { answer, files: labUndoFiles(workspace) };
            return answer;
          } catch (error) {
            steps[name] = { failed: String(error), files: labUndoFiles(workspace) };
            return undefined;
          }
        };
        const session = await run.client.createSession(workspace);
        const sessionId = String(session.id);
        run.gateway.raw.push(...LAB_UNDO_WORK.map((call, at) => labCall(`u${String(at)}`, call)), {
          content: "Done.",
        });
        const settled = await labPrompt(
          run,
          sessionId,
          "Change the files.",
          LAB_UNDO_WORK.length + 1,
        );
        steps.settled = { answer: settled, files: labUndoFiles(workspace) };
        if (!settled) {
          report.push({ mode: "undo", id, steps });
          return;
        }
        await step("diff", () => run.client.sessionDiff(sessionId));
        const from = newestTurnRange(await run.client.messages(sessionId))?.from ?? "";
        await step("undone", () => run.client.stageRevert(sessionId, from));
        await step("restored", () => run.client.clearRevert(sessionId));
        await step("undone again", () => run.client.stageRevert(sessionId, from));
        await step("final", () => run.client.commitRevert(sessionId));
        report.push({ mode: "undo", id, steps });
      },
      folder,
      LAB_STATE_LENGTHS[id],
    );
}

// The lab exists only where an operator names a report file. It records, it proves nothing.
if (LAB_REPORT !== undefined) {
  describe("Windows lab: the native file tools", () => {
    it.skipIf(BINARY === undefined)(
      "records every case",
      async () => {
        const part = process.env.KEIKO_NATIVE_LAB_PART ?? "mistakes";
        const report = new LabReport(LAB_REPORT);
        try {
          if (part === "mistakes") await labMistakes(report);
          else if (part === "undo") await labUndo(report);
          else {
            const mode = part as LabMode;
            const paths = LAB_CASES.filter(
              ({ id }) => !labAsks(mode) || LAB_ASK_CASES.some((name) => id.endsWith(` ${name}`)),
            );
            await labCases(mode, undefined, [...LAB_COMMAND_CASES, ...paths], report);
            await labCases(part as LabMode, "gpt-5-fixture", LAB_PATCH_CASES, report);
          }
        } catch (error) {
          report.push({ mode: part, id: "stopped", failed: labFailure(error) });
        }
        expect(report.stopped).toBe(false);
      },
      1_500_000,
    );
  });
}

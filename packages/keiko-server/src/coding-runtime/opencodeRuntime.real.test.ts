import { boundGatewayToolCatalog } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-bridge";
import { createHash } from "node:crypto";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";

import { OPEN_CODE_V2_PINNED_PROTOCOL_SURFACE_SHA256 } from "./opencodeProtocolSurface.js";
import { openCodeRuntimeVersionPin } from "./opencodeRuntimeVersions.js";
import { describe, expect, it, vi } from "vitest";

import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";

import type { UpdatePortableTarget } from "@oscharko-dev/keiko-contracts";
import { planLongLivedRuntimeSandbox } from "@oscharko-dev/keiko-sandbox";
import {
  resolveCodingSafeSidecarGatewayProfile,
  toolCallingConfigurationFingerprint,
  type GatewayConfig,
  type GatewayRequest,
  type GatewayStreamChunk,
  type NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";

import type { PortableSidecarRuntimeVerification } from "../update-portable-sidecar-verification.js";
import { buildRedactor, type UiHandlerDeps } from "../deps.js";
import {
  createOpenCodeGatewayReadinessRegistry,
  handleCodingSidecarGatewayChatCompletions,
} from "../coding-sidecar-gateway.js";
import { STREAMING, type RouteContext, type RouteResult } from "../routes.js";
import { createRunRegistry } from "../runs.js";
import { createInMemoryUiStore } from "../store/index.js";
import { createCodingToolFacade } from "./codingToolFacade.js";
import type { CodingToolFacade } from "./codingToolFacadePorts.js";
import { OPENCODE_NATIVE_CONTEXT_ADDENDUM } from "./opencodeNativeContext.js";
import type { OpenCodeTurnOutcome } from "./opencodeRuntimeAdapter.js";
import {
  buildOpenCodeLaunchProfile,
  OPENCODE_RUNTIME_READINESS_PROMPT,
} from "./opencodeLaunchProfile.js";
import {
  createOpenCodeV2HttpClient,
  parseOpenCodeV2ChildEndpoint,
} from "./opencodeV2HttpClient.js";
import type { CodingToolResult } from "./codingToolIpc.js";
import {
  createOpenCodeRuntimeComposition,
  incomingHeaders,
  readBoundedBody,
  type OpenCodeToolBridge,
} from "./opencodeRuntimeComposition.js";
import {
  createOpenCodeGatewayToolCatalogAdvertisement,
  opencodeGatewayOfferLifetimeMs,
} from "./opencodeToolSchemas.js";
import {
  CLOSED_RUNTIME_LAUNCH_PROFILE,
  createRuntimeProcessSupervisor,
  type RuntimeProcessBackend,
  type RuntimeQualificationIdentity,
  type RuntimeProcessTree,
  type RuntimeSupervisorLaunchRequest,
  type RuntimeTreeSignal,
} from "./runtimeProcessSupervisor.js";
import {
  assertRealBinaryOpenCodeIdentity,
  realBinaryOpenCodeIdentity,
} from "../test-support/opencode-real-binary-identity.js";

const FUNCTIONAL_BINARY = process.env.KEIKO_OPENCODE_REAL_BINARY;
const FUNCTIONAL_RESOURCE_ROOT = process.env.KEIKO_OPENCODE_REAL_RESOURCE_ROOT;
const FUNCTIONAL_ENABLED =
  FUNCTIONAL_BINARY !== undefined || FUNCTIONAL_RESOURCE_ROOT !== undefined;
// The previous runtime (#4546): a raw older binary started under the current launch profile.
const PREVIOUS_BINARY = process.env.KEIKO_OPENCODE_PREVIOUS_REAL_BINARY;
const PREVIOUS_RESOURCE_ROOT = process.env.KEIKO_OPENCODE_PREVIOUS_REAL_RESOURCE_ROOT;
const TEST_TIMEOUT_MS = 60_000;
const RUN_ID = "run-2254";
const TREE_BINDING_ID = "f".repeat(64);
const MODEL_CAPABILITY = "m".repeat(43);
const TOOL_CAPABILITY = "t".repeat(43);
// The raw schema of the runtime under test: the pin's, or a supplied candidate's own.
const PROTOCOL_SCHEMA_SHA256 =
  openCodeRuntimeVersionPin(realBinaryOpenCodeIdentity().version)?.rawSchemaSha256 ?? "";
const PROTOCOL_HANDSHAKE_DIGEST = OPEN_CODE_V2_PINNED_PROTOCOL_SURFACE_SHA256;
const PROTOCOL_HANDSHAKE_ALGORITHM = "keiko-opencode-protocol-surface-v2" as const;
// Structural sentinel required only by the manager's test seam; it is not a native release receipt.
const FUNCTIONAL_TEST_QUALIFICATION_RECEIPT = `sha256:${"0".repeat(64)}`;

interface GatewayHarness {
  readonly endpoint: string;
  readonly readiness: ReturnType<typeof createOpenCodeGatewayReadinessRegistry>;
  readonly requests: GatewayRequest[];
  readonly calls: () => number;
  readonly responses: () => readonly string[];
  readonly summaries: () => readonly string[];
  readonly terminalFrames: () => readonly string[];
  readonly responseFinishes: () => number;
  readonly responseCloses: () => number;
  close(): Promise<void>;
}

type GatewayResponseScript = (
  request: GatewayRequest,
  callIndex: number,
) => Promise<NormalizedResponse>;

interface ProductiveResponseControl {
  readonly script: GatewayResponseScript;
  readonly held: () => boolean;
  release(): void;
}

interface TestQuestionRunPort {
  readonly listQuestions: (runId: string) => Promise<
    readonly {
      readonly id: string;
      readonly questions: readonly {
        readonly question: string;
        readonly header: string;
        readonly options: readonly { readonly label: string; readonly description: string }[];
      }[];
    }[]
  >;
  readonly answerQuestion: (
    runId: string,
    requestId: string,
    answers: readonly (readonly string[])[],
  ) => Promise<boolean>;
}

interface DirectTree extends RuntimeProcessTree {
  readonly child: ChildProcessByStdio<Writable | null, Readable, Readable>;
  readonly exits: Set<(code: number | null) => void>;
  exited: boolean;
  exitCode: number | null;
}

/**
 * Functional-only harness: directly owns one child for local protocol conformance. It is not a
 * native release, containment, or sandbox qualification backend.
 */
class DirectChildRuntimeBackend implements RuntimeProcessBackend {
  public readonly identity: RuntimeProcessBackend["identity"];
  private nextTreeId = 0;
  private lastEnv: Readonly<Record<string, string>> | undefined;
  private stderr = "";
  private leasedTree: DirectTree | undefined;
  private leasedEndpoint: string | undefined;
  private sentSignals = 0;

  public constructor(
    qualification: RuntimeProcessBackend["identity"],
    public readonly supportsStdinLifetime?: true,
  ) {
    this.identity = qualification;
  }

  public spawnOwnedTree(request: RuntimeSupervisorLaunchRequest): RuntimeProcessTree {
    this.lastEnv = { ...request.env };
    const child = spawnFunctionalChild(request);
    const tree: DirectTree = {
      treeId: `functional-opencode-${String(this.nextTreeId++)}`,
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
    if (request.parentLifetime === "stdin-eof") this.captureNativeLease(tree);
    const settle = (code: number | null): void => {
      if (tree.exited) return;
      tree.exited = true;
      tree.exitCode = code;
      for (const callback of tree.exits) callback(code);
      tree.exits.clear();
    };
    child.once("exit", settle);
    child.stderr.on("data", (chunk: Buffer | string) => {
      if (this.stderr.length >= 4096) return;
      this.stderr += String(chunk).slice(0, 4096 - this.stderr.length);
    });
    child.once("error", () => {
      settle(null);
    });
    return tree;
  }

  public signalTree(tree: RuntimeProcessTree, signal: RuntimeTreeSignal): void {
    const direct = directTree(tree);
    if (direct.exited) return;
    this.sentSignals += 1;
    if (!direct.child.kill(signal === "graceful" ? "SIGTERM" : "SIGKILL")) {
      throw new Error("functional-child-signal-failed");
    }
  }

  public async waitForCompleteTreeExit(
    tree: RuntimeProcessTree,
    timeoutMs: number,
  ): Promise<boolean> {
    const direct = directTree(tree);
    if (direct.exited) return true;
    return await new Promise<boolean>((resolveWait) => {
      const timeout = setTimeout(() => {
        direct.exits.delete(onExit);
        resolveWait(direct.exited);
      }, timeoutMs);
      timeout.unref();
      const onExit = (): void => {
        clearTimeout(timeout);
        resolveWait(true);
      };
      direct.exits.add(onExit);
    });
  }

  public reconcileTreeExit(tree: RuntimeProcessTree): Promise<boolean> {
    return Promise.resolve(directTree(tree).exited);
  }

  public launchEnvironment(): Readonly<Record<string, string>> | undefined {
    return this.lastEnv;
  }

  public terminationSignals(): number {
    return this.sentSignals;
  }

  public nativeLeaseReady(): boolean {
    return this.leasedEndpoint !== undefined;
  }

  public nativeLease(): {
    readonly tree: DirectTree;
    readonly pipe: Writable;
    readonly endpoint: string;
  } {
    const tree = this.leasedTree;
    if (tree?.child.stdin == null || this.leasedEndpoint === undefined)
      throw new Error("functional-native-stdin-lease-missing");
    return { tree, pipe: tree.child.stdin, endpoint: this.leasedEndpoint };
  }

  private captureNativeLease(tree: DirectTree): void {
    this.leasedTree = tree;
    let startup = "";
    tree.stdout.on("data", (chunk: Buffer | string) => {
      if (this.leasedEndpoint !== undefined || startup.length >= 1024) return;
      startup = `${startup}${String(chunk)}`.slice(0, 1024);
      this.leasedEndpoint = parseOpenCodeV2ChildEndpoint(startup);
    });
  }

  public redactedStderr(): string {
    return this.stderr.replace(/[A-Za-z0-9_-]{32,}/gu, "[redacted]");
  }
}

function spawnFunctionalChild(
  request: RuntimeSupervisorLaunchRequest,
): ChildProcessByStdio<Writable | null, Readable, Readable> {
  const options = { cwd: request.cwd, env: request.env };
  return request.parentLifetime === "stdin-eof"
    ? spawn(request.executable, request.args, { ...options, stdio: ["pipe", "pipe", "pipe"] })
    : spawn(request.executable, request.args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
}

function directTree(tree: RuntimeProcessTree): DirectTree {
  return tree as DirectTree;
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function hashPayload(root: string, files: readonly string[]): string {
  const hash = createHash("sha256");
  for (const file of [...files].sort()) hash.update(`${file}\0${sha256(join(root, file))}\0`);
  return hash.digest("hex");
}

function functionalPlatform(): {
  readonly target: UpdatePortableTarget;
  readonly qualification: RuntimeQualificationIdentity;
  readonly executableRelativePath: string;
} {
  if (process.platform === "darwin" && process.arch === "arm64") {
    return {
      target: "macos-arm64",
      qualification: {
        platform: "darwin",
        arch: "arm64",
        backend: "macos-app-sandbox",
        releaseReceipt: FUNCTIONAL_TEST_QUALIFICATION_RECEIPT,
      },
      executableRelativePath: "runtime/sidecars/opencode-compatible/bin/opencode",
    };
  }
  if (process.platform === "darwin" && process.arch === "x64") {
    return {
      target: "macos-x64",
      qualification: {
        platform: "darwin",
        arch: "x64",
        backend: "macos-app-sandbox",
        releaseReceipt: FUNCTIONAL_TEST_QUALIFICATION_RECEIPT,
      },
      executableRelativePath: "runtime/sidecars/opencode-compatible/bin/opencode",
    };
  }
  if (process.platform === "win32" && process.arch === "x64") {
    return {
      target: "windows-x64",
      qualification: {
        platform: "win32",
        arch: "x64",
        backend: "windows-job-object",
        releaseReceipt: FUNCTIONAL_TEST_QUALIFICATION_RECEIPT,
      },
      executableRelativePath: "runtime/sidecars/opencode-compatible/opencode.exe",
    };
  }
  throw new Error("functional-opencode-platform-unsupported");
}

function requiredEnvironment(name: string, value: string | undefined): string {
  if (value === undefined || value.length === 0)
    throw new Error(`functional-opencode-env-missing:${name}`);
  return value;
}

interface StagedRuntimeSource {
  readonly binary: string | undefined;
  readonly resourceRoot: string | undefined;
  readonly binaryVariable: string;
  readonly rootVariable: string;
}

const CURRENT_RUNTIME_SOURCE: StagedRuntimeSource = {
  binary: FUNCTIONAL_BINARY,
  resourceRoot: FUNCTIONAL_RESOURCE_ROOT,
  binaryVariable: "KEIKO_OPENCODE_REAL_BINARY",
  rootVariable: "KEIKO_OPENCODE_REAL_RESOURCE_ROOT",
};

function stagedBinaryName(): string {
  return process.platform === "win32" ? "opencode.exe" : "opencode";
}

function realPortableRuntime(
  testRoot: string,
  source: StagedRuntimeSource = CURRENT_RUNTIME_SOURCE,
): {
  readonly resourceRoot: string;
  readonly verification: PortableSidecarRuntimeVerification;
  readonly target: UpdatePortableTarget;
} {
  const stagedRoot = resolve(requiredEnvironment(source.rootVariable, source.resourceRoot));
  const stagedExecutable = resolve(requiredEnvironment(source.binaryVariable, source.binary));
  const platform = functionalPlatform();
  const payloadRootPath = "payload";
  const executablePath = `${payloadRootPath}/bin/${stagedBinaryName()}`;
  const licenseEvidencePath = `${payloadRootPath}/evidence/LICENSE`;
  const sbomEvidencePath = `${payloadRootPath}/evidence/sbom.cdx.json`;
  const expectedExecutable = join(stagedRoot, executablePath);
  if (
    !isAbsolute(stagedRoot) ||
    !isAbsolute(stagedExecutable) ||
    stagedExecutable !== expectedExecutable
  ) {
    throw new Error("functional-opencode-binary-not-staged");
  }
  for (const path of [
    stagedExecutable,
    join(stagedRoot, licenseEvidencePath),
    join(stagedRoot, sbomEvidencePath),
  ]) {
    if (!existsSync(path) || !statSync(path).isFile())
      throw new Error("functional-opencode-staged-proof-missing");
  }
  const resourceRoot = join(testRoot, "portable-resource");
  for (const relativePath of [executablePath, licenseEvidencePath, sbomEvidencePath]) {
    const source = join(stagedRoot, relativePath);
    const destination = join(resourceRoot, relativePath);
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    copyFileSync(source, destination);
    chmodSync(destination, statSync(source).mode & 0o777);
  }
  const executable = join(resourceRoot, executablePath);
  if (sha256(stagedExecutable) !== sha256(executable)) {
    throw new Error("functional-opencode-binary-copy-mismatch");
  }
  const payloadRoot = join(resourceRoot, payloadRootPath);
  const executableRelativeToPayload = relative(payloadRoot, executable).split("\\").join("/");
  const executableDigest = sha256(executable);
  const payloadSha256 = hashPayload(payloadRoot, [
    executableRelativeToPayload,
    "evidence/LICENSE",
    "evidence/sbom.cdx.json",
  ]);
  const verification: PortableSidecarRuntimeVerification = {
    payloadRootPath,
    executablePath,
    shippedExecutableSha256: executableDigest,
    executableTreeSha256: createHash("sha256")
      .update(`${executableRelativeToPayload}\0${executableDigest}\0`, "utf8")
      .digest("hex"),
    licenseEvidencePath,
    licenseEvidenceSha256: sha256(join(resourceRoot, licenseEvidencePath)),
    sbomEvidencePath,
    sbomEvidenceSha256: sha256(join(resourceRoot, sbomEvidencePath)),
    protocolSchemaRawSha256: PROTOCOL_SCHEMA_SHA256,
    protocolHandshakeDigest: PROTOCOL_HANDSHAKE_DIGEST,
    protocolHandshakeAlgorithm: PROTOCOL_HANDSHAKE_ALGORITHM,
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
    summary: {
      name: "opencode-compatible",
      kind: "coding-runtime",
      upstreamName: "opencode",
      upstreamVersion: realBinaryOpenCodeIdentity().version,
      adapterName: "keiko-coding-sidecar",
      adapterVersion: "1",
      protocolVersion: "http-sse",
      platformTarget: platform.target,
      payloadSha256,
      payloadSha256Prefix: payloadSha256.slice(0, 12),
      sizeBytes: statSync(executable).size,
      status: "verified",
    },
  };
  return { resourceRoot, verification, target: platform.target };
}

function gatewayConfig(contextWindow = 128_000): GatewayConfig {
  const provider = {
    modelId: "functional-coding-model",
    baseUrl: "https://provider.invalid/v1",
    apiKey: "functional-provider-secret",
    apiKeyHeaderName: "api-key",
    endpointStyle: "azure-openai-deployment" as const,
    apiVersion: "2024-06-01",
    timeoutMs: 30_000,
    maxRetries: 0,
    retryBaseDelayMs: 1,
  };
  return {
    providers: [provider],
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    capabilities: [
      {
        id: "functional-coding-model",
        kind: "chat",
        contextWindow,
        maxOutputTokens: 4_096,
        toolCalling: true,
        toolCallingVerification: {
          status: "verified",
          checkedAt: new Date().toISOString(),
          probe: "gateway-tool-calling-v1",
          configurationFingerprint: toolCallingConfigurationFingerprint(provider),
        },
        structuredOutput: true,
        streaming: true,
        supportsImageInput: false,
        supportsDocumentInput: false,
        workflowEligible: true,
        costClass: "low",
        latencyClass: "standard",
        throughputHint: "functional",
        preferredUseCases: ["Coding"],
        knownLimitations: [],
      },
    ],
  };
}

function normalResponse(): NormalizedResponse {
  return {
    modelId: "functional-coding-model",
    content: "",
    finishReason: "stop",
    toolCalls: [],
    structuredOutput: null,
    usage: {
      requestId: "functional-gateway-request",
      promptTokens: 0,
      completionTokens: 0,
      latencyMs: 0,
      costClass: "low",
    },
  };
}

function toolResponse(
  id: string,
  name: "keiko_workspace_read" | "keiko_changeset_edit" | "question",
  args: Record<string, unknown>,
): NormalizedResponse {
  return {
    ...normalResponse(),
    finishReason: "tool_calls",
    toolCalls: [{ id, name, arguments: args }],
  };
}

function scriptedProductiveResponse(
  firstPrompt: string,
  followupPrompt: string,
): ProductiveResponseControl {
  const changeset = {
    edits: [
      { file: "src/example.ts", oldString: FIXTURE_READ.text, newString: "new", replaceAll: false },
    ],
    deletions: [],
    renames: [],
    selectedFiles: ["src/example.ts"],
    files: [{ file: "src/example.ts", expectedContentHash: FIXTURE_READ.digest }],
  };
  let held = false;
  let releaseResponse: (() => void) | undefined;
  return {
    held: (): boolean => held,
    release: (): void => {
      releaseResponse?.();
      releaseResponse = undefined;
    },
    script: (request): Promise<NormalizedResponse> => {
      if (requestContainsText(request, followupPrompt)) {
        return new Promise<NormalizedResponse>((resolve) => {
          held = true;
          const settle = (): void => {
            request.cancellationSignal?.removeEventListener("abort", settle);
            resolve({ ...normalResponse(), content: "Cancelled turn settled." });
          };
          request.cancellationSignal?.addEventListener("abort", settle, { once: true });
          releaseResponse = settle;
        });
      }
      if (!requestContainsText(request, firstPrompt) || requestContainsTitleGeneration(request)) {
        return Promise.resolve({ ...normalResponse(), content: "Prepared change" });
      }
      if (requestContainsToolCall(request, "keiko_changeset_edit")) {
        return Promise.resolve({ ...normalResponse(), content: "Completed." });
      }
      if (requestContainsToolCall(request, "question")) {
        return Promise.resolve(toolResponse("call-edit", "keiko_changeset_edit", { changeset }));
      }
      if (requestContainsToolCall(request, "keiko_workspace_read")) {
        return Promise.resolve(
          toolResponse("call-question", "question", {
            questions: [
              {
                question: "Approve the prepared bounded edit?",
                header: "Approval",
                options: [{ label: "Approve", description: "Continue safely" }],
              },
            ],
          }),
        );
      }
      return Promise.resolve(
        toolResponse("call-read", "keiko_workspace_read", {
          relativePath: "src/example.ts",
          startLine: 1,
          maxLines: 100,
        }),
      );
    },
  };
}

function requestContainsText(request: GatewayRequest, text: string): boolean {
  return request.messages.some((message) => message.content.includes(text));
}

function requestContainsTitleGeneration(request: GatewayRequest): boolean {
  return request.messages.some((message) =>
    message.content.startsWith("Generate a title for this conversation:"),
  );
}

function requestContainsToolCall(request: GatewayRequest, name: string): boolean {
  return request.messages.some((message) => message.toolCalls?.some((call) => call.name === name));
}

async function createGatewayHarness(
  script: GatewayResponseScript = (): Promise<NormalizedResponse> =>
    Promise.resolve(normalResponse()),
  config = gatewayConfig(),
): Promise<GatewayHarness> {
  const readiness = createOpenCodeGatewayReadinessRegistry();
  const requests: GatewayRequest[] = [];
  let calls = 0;
  let providerCalls = 0;
  let responseFinishes = 0;
  let responseCloses = 0;
  const responses: string[] = [];
  const summaries: string[] = [];
  const terminalFrames: string[] = [];
  const deps = {
    config,
    configPresent: true,
    evidenceStore: {
      put: (): string => "",
      list: () => [],
      get: () => undefined,
      delete: () => undefined,
    },
    env: {},
    redactor: buildRedactor({}, config),
    registry: createRunRegistry(),
    modelPortFactory: (): undefined => undefined,
    store: createInMemoryUiStore(),
    codingSidecarGatewayChatFactory:
      (): ((request: GatewayRequest) => Promise<NormalizedResponse>) =>
      (request): Promise<NormalizedResponse> => {
        requests.push(request);
        const callIndex = providerCalls;
        providerCalls += 1;
        return script(request, callIndex);
      },
    // The real child issues streaming chats; without this scripted stream factory the
    // gateway falls back to the default provider path and every post-handshake turn dies.
    codingSidecarGatewayChatStreamFactory:
      (): ((request: GatewayRequest) => AsyncIterable<GatewayStreamChunk>) =>
      (request): AsyncIterable<GatewayStreamChunk> => ({
        async *[Symbol.asyncIterator](): AsyncGenerator<GatewayStreamChunk> {
          requests.push(request);
          const callIndex = providerCalls;
          providerCalls += 1;
          // Establish the same streaming response lifecycle a real provider does before a
          // scripted final response is deliberately held for the native abort proof.
          yield { type: "delta", token: "" };
          const response = await script(request, callIndex);
          if (response.content !== "") yield { type: "delta", token: response.content };
          yield { type: "done", response };
        },
      }),
    runtimeCapabilityAuthenticator: {
      authenticate: (capability: string, audience: "model-gateway" | "tool-facade"): unknown =>
        capability === MODEL_CAPABILITY && audience === "model-gateway"
          ? { ok: true, binding: { runId: RUN_ID } }
          : { ok: false },
      admitModelCall: () => ({ ok: true, runId: RUN_ID }),
    },
    openCodeGatewayReadinessRegistry: readiness,
    codingWorkbenchEvidenceStore: {
      put: (): string => "",
      list: () => [],
      get: () => undefined,
      delete: () => undefined,
    },
  } as unknown as UiHandlerDeps;
  const server = createServer((req, res) => {
    calls += 1;
    captureGatewayTerminalFrames(res, terminalFrames);
    res.once("finish", () => {
      responseFinishes += 1;
    });
    res.once("close", () => {
      responseCloses += 1;
    });
    captureGatewayRequestSummary(req, summaries);
    void serveGatewayRequest(req, res, deps, responses);
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("functional-gateway-bind-failed");
  return {
    endpoint: `http://127.0.0.1:${String(address.port)}/api/coding-sidecar/gateway`,
    readiness,
    requests,
    calls: (): number => calls,
    responses: (): readonly string[] => responses,
    summaries: (): readonly string[] => summaries,
    terminalFrames: (): readonly string[] => terminalFrames,
    responseFinishes: (): number => responseFinishes,
    responseCloses: (): number => responseCloses,
    close: (): Promise<void> =>
      new Promise((resolveClose, rejectClose) => {
        server.close((error) => {
          if (error === undefined) resolveClose();
          else rejectClose(error);
        });
      }),
  };
}

interface ToolFacadeHarness {
  readonly endpoint: string;
  /** Binds the composition's real bridge once `createOpenCodeRuntimeComposition` has returned it
   * -- the harness must bind and listen on a port BEFORE the composition exists, so requests that
   * arrive before `bind` is called are refused 503, the same "no run active" shape `handle()`
   * itself returns before a run starts. */
  bind(handle: OpenCodeToolBridge["handle"]): void;
  close(): Promise<void>;
}

/**
 * ADR-0043 D11-D14 (#3390): production never opens a second loopback listener for the tool
 * facade -- the sandboxed sidecar reaches it through the BFF's `/api/coding-sidecar/tool` route,
 * which dispatches directly to the run's bridge (`OpenCodeToolBridge.handle`). This real-binary
 * suite spawns an ACTUAL OpenCode child that only speaks HTTP, so it needs a real socket to POST
 * to; unlike production it owns that socket itself (mirroring `createGatewayHarness` above for
 * the model gateway) instead of routing through the full BFF route stack, and wraps the SAME
 * `handle` the production route calls -- never a second facade implementation.
 */
async function createToolFacadeHarness(): Promise<ToolFacadeHarness> {
  let handle: OpenCodeToolBridge["handle"] | undefined;
  const server = createServer((req, res) => {
    void (async (): Promise<void> => {
      if (handle === undefined) {
        res.writeHead(503).end();
        return;
      }
      // Reuses the SAME byte-budget-bounded body reader `handle()`'s own retired listener used
      // (see opencodeRuntimeComposition.ts's comment on `readBoundedBody`) -- never a second body
      // reader for this one still-allowed real HTTP endpoint around `handle`.
      const body = await readBoundedBody(req, new AbortController().signal);
      const result = await handle({
        method: "POST",
        headers: incomingHeaders(req.headers),
        body: body.toString("utf8"),
      });
      res.writeHead(result.status, { "Content-Type": "application/json" }).end(result.body);
    })();
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("functional-tool-facade-bind-failed");
  return {
    endpoint: `http://127.0.0.1:${String(address.port)}/api/coding-sidecar/tool`,
    bind: (boundHandle): void => {
      handle = boundHandle;
    },
    close: (): Promise<void> =>
      new Promise((resolveClose, rejectClose) => {
        server.close((error) => {
          if (error === undefined) resolveClose();
          else rejectClose(error);
        });
      }),
  };
}

async function serveGatewayRequest(
  req: import("node:http").IncomingMessage,
  res: import("node:http").ServerResponse,
  deps: UiHandlerDeps,
  responses: string[],
): Promise<void> {
  try {
    const result = await handleCodingSidecarGatewayChatCompletions(
      {
        correlationId: undefined,
        req,
        res,
        params: {},
        url: new URL(req.url ?? "/", "http://127.0.0.1"),
      } satisfies RouteContext,
      deps,
    );
    if (result !== STREAMING) writeGatewayResult(res, result);
    responses.push(`${req.method ?? "?"} ${req.url ?? "?"} ${String(res.statusCode)}`);
  } catch {
    res.writeHead(500).end();
    responses.push(`${req.method ?? "?"} ${req.url ?? "?"} 500`);
  }
}

function writeGatewayResult(res: import("node:http").ServerResponse, result: RouteResult): void {
  res.writeHead(result.status, { "Content-Type": "application/json", ...result.headers });
  res.end(JSON.stringify(result.body));
}

function captureGatewayRequestSummary(
  req: import("node:http").IncomingMessage,
  summaries: string[],
): void {
  const chunks: Buffer[] = [];
  let bytes = 0;
  // Every body the gateway itself admits is summarized, so a request near the bound is counted too.
  const captureLimit = profileInputBounds().maxRequestBytes;
  // The route reads the body only after an asynchronous intake step (#4698). A `data` listener would
  // start the stream at once and leave the route an empty body, so events are observed as they pass.
  const observe = (event: string | symbol, chunk: unknown): void => {
    if (event === "end") {
      const summary = gatewayRequestSummary(Buffer.concat(chunks));
      summaries.push(
        `authorization=${String(req.headers.authorization === `Bearer ${MODEL_CAPABILITY}`)}:${summary}`,
      );
      return;
    }
    if (event !== "data" || bytes >= captureLimit) return;
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    bytes += value.length;
    chunks.push(value);
  };
  const emit = req.emit.bind(req);
  req.emit = (event: string | symbol, ...args: unknown[]): boolean => {
    observe(event, args[0]);
    return emit(event, ...args);
  };
}

function captureGatewayTerminalFrames(
  res: import("node:http").ServerResponse,
  frames: string[],
): void {
  const write = res.write.bind(res);
  res.write = ((...args: Parameters<typeof res.write>): ReturnType<typeof res.write> => {
    captureGatewayTerminalFrame(args[0], frames);
    return write(...args);
  }) as typeof res.write;
}

function captureGatewayTerminalFrame(chunk: unknown, frames: string[]): void {
  const text = gatewayChunkText(chunk);
  if (text === undefined) return;
  for (const line of text.split("\n")) {
    const summary = gatewayTerminalFrameSummary(line);
    if (summary !== undefined) frames.push(summary);
  }
}

function gatewayChunkText(chunk: unknown): string | undefined {
  if (typeof chunk === "string") return chunk;
  return chunk instanceof Uint8Array ? Buffer.from(chunk).toString("utf8") : undefined;
}

function gatewayTerminalFrameSummary(line: string): string | undefined {
  if (!line.startsWith("data: ") || line === "data: [DONE]") return undefined;
  try {
    const value: unknown = JSON.parse(line.slice("data: ".length));
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    if (!("usage" in record)) return undefined;
    return `choices=${String(Array.isArray(record.choices))}:usage=${String(isRecord(record.usage))}`;
  } catch {
    return "invalid";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function gatewayRequestSummary(body: Buffer): string {
  try {
    const value: unknown = JSON.parse(body.toString("utf8"));
    if (typeof value !== "object" || value === null || Array.isArray(value)) return "body=invalid";
    const record = value as Record<string, unknown>;
    const model = typeof record.model === "string" ? record.model : "missing";
    const tools = Array.isArray(record.tools)
      ? record.tools
          .map((item) => {
            const tool = item as { function?: { name?: unknown } };
            return typeof tool.function?.name === "string" ? tool.function.name : "invalid";
          })
          .join("|")
      : "missing";
    const messages = Array.isArray(record.messages) ? record.messages : [];
    const roles = messages
      .map((message) => {
        const value = message as { role?: unknown };
        return typeof value.role === "string" ? value.role : "invalid";
      })
      .join("|");
    const titleGeneration = messages.some((message) => {
      const value = message as { content?: unknown };
      return (
        typeof value.content === "string" &&
        value.content.startsWith("Generate a title for this conversation:")
      );
    });
    const streamOptions = record.stream_options;
    const includeUsage = streamOptionsIncludeUsage(streamOptions);
    return `model=${model}:tools=${tools}:messages=${String(messages.length)}:roles=${roles}:title-generation=${String(titleGeneration)}:stream-options-include-usage=${String(includeUsage)}`;
  } catch {
    return "body=invalid";
  }
}

function streamOptionsIncludeUsage(value: unknown): boolean {
  return isRecord(value) && value.include_usage === true;
}

/** A complete read result: the runtime's tool refuses one without its digest or line count. */
const FIXTURE_READ = {
  text: "fixture",
  byteCount: 7,
  digest: createHash("sha256").update("fixture").digest("hex"),
  totalLines: 1,
};

function functionalToolFacade(ledger: string[], statuses: string[]): CodingToolFacade {
  const facade = createCodingToolFacade({
    authority: {
      admit: (capability, request) =>
        capability === TOOL_CAPABILITY
          ? { ok: true as const, mutationGuard: { check: (): true => true } }
          : { ok: false as const, reason: `capability-denied:${request.action}` },
    },
    delegate: {
      execute: (request): Promise<unknown> => {
        ledger.push(request.action);
        return Promise.resolve(
          request.action === "read"
            ? { outcome: "completed", read: FIXTURE_READ }
            : { outcome: "completed" },
        );
      },
    },
  });
  return {
    execute: async (input): Promise<CodingToolResult> => {
      const result = await facade.execute(input);
      statuses.push(result.status);
      return result;
    },
  };
}

function statusCapturingFetch(
  statuses: string[],
  histories: string[] = [],
): typeof globalThis.fetch {
  return async (input, init): Promise<Response> => {
    const response = await globalThis.fetch(input, init);
    const url =
      typeof input === "string"
        ? new URL(input)
        : input instanceof URL
          ? input
          : new URL(input.url);
    if (url.pathname === "/api/session/active")
      statuses.push(await sessionStatusSummary(response.clone()));
    if (url.pathname === "/sync/history")
      histories.push(await historyEventSummary(response.clone()));
    return response;
  };
}

async function historyEventSummary(response: Response): Promise<string> {
  try {
    const value: unknown = await response.json();
    if (!Array.isArray(value)) return "history=invalid";
    return value
      .map((entry) => {
        if (!isRecord(entry) || !isRecord(entry.data)) return "invalid";
        const part = isRecord(entry.data.part) ? entry.data.part : undefined;
        const state = part !== undefined && isRecord(part.state) ? part.state : undefined;
        return [entry.type, part?.type, part?.tool, state?.status]
          .filter((field): field is string => typeof field === "string")
          .join(":");
      })
      .join("|");
  } catch {
    return "history=unavailable";
  }
}

async function sessionStatusSummary(response: Response): Promise<string> {
  try {
    const value: unknown = await response.json();
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return "status=invalid";
    const data = (value as Record<string, unknown>).data;
    if (!isRecord(data)) return "status=invalid";
    const states = Object.keys(data)
      .map(() => "busy")
      .join("|");
    return `status=${states}`;
  } catch {
    return "status=invalid";
  }
}

/**
 * Failure-only, read-only DB diagnostic. SQL projects only lifecycle fields; it never reads or
 * reports prompt text, message content, tool arguments, paths, or identifiers.
 */
function runtimeDatabaseProjection(databasePath: string): string {
  if (!existsSync(databasePath)) return "database=missing";
  try {
    const database = new DatabaseSync(databasePath, { readOnly: true });
    try {
      const messages = database
        .prepare(
          "SELECT type AS role, json_extract(data, '$.finish') AS finish, json_extract(data, '$.error.name') AS error_name FROM session_message ORDER BY time_created",
        )
        .all() as readonly Record<string, unknown>[];
      const parts = database
        .prepare(
          "WITH messages AS (SELECT data, type, SUM(CASE WHEN type = 'assistant' THEN 1 ELSE 0 END) OVER (ORDER BY time_created, id) AS assistant_ordinal FROM session_message) SELECT messages.assistant_ordinal AS assistant_ordinal, json_extract(part.value, '$.type') AS type, json_extract(part.value, '$.reason') AS reason, json_extract(part.value, '$.tool') AS tool, json_extract(part.value, '$.state.status') AS state_status, json_extract(part.value, '$.metadata.providerExecuted') AS provider_executed FROM messages, json_each(json_extract(messages.data, '$.content')) AS part WHERE messages.type = 'assistant'",
        )
        .all() as readonly Record<string, unknown>[];
      return `messages=${messages.map(runtimeDatabaseMessageSummary).join("|")}:parts=${parts.map(runtimeDatabasePartSummary).join("|")}`;
    } finally {
      database.close();
    }
  } catch {
    return "database=unavailable";
  }
}

function runtimeDatabaseMessageTypes(databasePath: string): readonly string[] {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const rows = database
      .prepare("SELECT DISTINCT type FROM session_message ORDER BY type")
      .all() as readonly Record<string, unknown>[];
    return rows.flatMap((row) => (typeof row.type === "string" ? [row.type] : []));
  } finally {
    database.close();
  }
}

function runtimeDatabaseMessageSummary(row: Readonly<Record<string, unknown>>): string {
  return `role=${runtimeDatabaseScalar(row.role)}:finish=${runtimeDatabaseScalar(row.finish)}:error=${runtimeDatabaseScalar(row.error_name)}`;
}

function runtimeDatabasePartSummary(row: Readonly<Record<string, unknown>>): string {
  return `assistant=${runtimeDatabaseScalar(row.assistant_ordinal)}:type=${runtimeDatabaseScalar(row.type)}:reason=${runtimeDatabaseScalar(row.reason)}:tool=${runtimeDatabaseScalar(row.tool)}:status=${runtimeDatabaseScalar(row.state_status)}:provider-executed=${runtimeDatabaseScalar(row.provider_executed)}`;
}

function runtimeDatabaseScalar(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
    return String(value);
  return "none";
}

async function waitForCondition(condition: () => boolean, signal: AbortSignal): Promise<boolean> {
  while (!signal.aborted) {
    if (condition()) return true;
    await new Promise<void>((resolveWait) => {
      setTimeout(resolveWait, 25);
    });
  }
  return condition();
}

async function waitForQuestions(
  port: TestQuestionRunPort,
  signal: AbortSignal,
): Promise<Awaited<ReturnType<TestQuestionRunPort["listQuestions"]>>> {
  while (!signal.aborted) {
    const pending = await port.listQuestions(RUN_ID);
    if (pending.length > 0) return pending;
    await new Promise<void>((resolveWait) => {
      setTimeout(resolveWait, 25);
    });
  }
  return [];
}

interface NativeCompactionState {
  rounds: number;
  roundsInTurn: number;
  readonly assistantContentChars: number;
  readonly turnSize: number;
  // Read calls per scripted round; each round adds one assistant message and one tool message per call.
  readonly callsPerRound: number;
  // The native compactor's summary; an oversized one leaves the recovery request still overflowing.
  readonly summary: string;
  readonly compactionMessageCounts: number[];
  readonly recoveryMessageCounts: number[];
}

const COMPACTION_SUMMARY = "## Objective\n- Retained verified task state.";

// The profile's input bounds, read from the production projection rather than restated.
function profileInputBounds(): {
  readonly maxInputMessages: number;
  readonly maxRequestBytes: number;
} {
  const result = resolveCodingSafeSidecarGatewayProfile(gatewayConfig());
  if (result.status !== "available") throw new Error("expected an available coding profile");
  return result.runMetadata;
}

function profileMaxInputMessages(): number {
  return profileInputBounds().maxInputMessages;
}

function batchedReadResponse(round: number, state: NativeCompactionState): NormalizedResponse {
  return {
    ...normalResponse(),
    content: "x".repeat(state.assistantContentChars),
    finishReason: "tool_calls",
    toolCalls: Array.from({ length: state.callsPerRound }, (_, call) => ({
      id: `call-${String(round)}-${String(call)}`,
      name: "keiko_workspace_read",
      // Complete arguments: the gateway ends a turn whose every call is one its tool does not take.
      arguments: {
        relativePath: `src/fixture-${String(round)}-${String(call)}.ts`,
        startLine: 1,
        maxLines: 100,
      },
    })),
  };
}

function nativeCompactionResponseScript(
  state: NativeCompactionState,
  taskPrefix: string,
): GatewayResponseScript {
  return (request): Promise<NormalizedResponse> => {
    // The bridge may advertise tools even when the native V2 compactor asks for a summary.
    if (
      requestContainsText(
        request,
        "You MUST summarize the conversation above into a structured summary",
      )
    ) {
      state.compactionMessageCounts.push(request.messages.length);
      return Promise.resolve({ ...normalResponse(), content: state.summary });
    }
    if (
      requestContainsTitleGeneration(request) ||
      (requestContainsText(request, OPENCODE_RUNTIME_READINESS_PROMPT) &&
        !requestContainsText(request, taskPrefix))
    ) {
      return Promise.resolve({ ...normalResponse(), content: "Compaction proof" });
    }
    if (state.compactionMessageCounts.length > 0) {
      state.recoveryMessageCounts.push(request.messages.length);
      return Promise.resolve({ ...normalResponse(), content: "Recovered after compaction." });
    }
    state.rounds += 1;
    state.roundsInTurn += 1;
    if (state.roundsInTurn === state.turnSize) {
      state.roundsInTurn = 0;
      return Promise.resolve({ ...normalResponse(), content: "Turn checkpoint complete." });
    }
    return Promise.resolve(batchedReadResponse(state.rounds, state));
  };
}

interface NativeCompactionHarness {
  readonly root: string;
  readonly runRoot: string;
  readonly runtime: ReturnType<typeof createOpenCodeRuntimeComposition>;
  readonly gateway: GatewayHarness;
  readonly toolFacade: ToolFacadeHarness;
  readonly backend: DirectChildRuntimeBackend;
  readonly productiveActions: string[];
  readonly activityLog: ReturnType<typeof createBufferedServerLogSink>;
}

interface NativeContextGeometry {
  readonly contextWindowTokens: number;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
}

const DEFAULT_NATIVE_CONTEXT_GEOMETRY: NativeContextGeometry = {
  contextWindowTokens: 65_536,
  maxInputTokens: 61_440,
  maxOutputTokens: 4_096,
};

/**
 * These cases are about compaction, not confinement, and the fake backend starts the child itself.
 * Without an installed gateway service a Windows host plans no sandbox, so it is given the plan the
 * functional start case uses.
 */
function windowsSandboxStandIn(): Partial<Parameters<typeof createRuntimeProcessSupervisor>[0]> {
  if (process.platform !== "win32") return {};
  return {
    planSandbox: (request) =>
      planLongLivedRuntimeSandbox(
        request,
        { bubblewrap: false, unshare: false, seatbelt: true, docker: false, podman: false },
        "darwin",
      ),
  };
}

async function createNativeCompactionHarness(
  script: GatewayResponseScript,
  contextGeometry: NativeContextGeometry = DEFAULT_NATIVE_CONTEXT_GEOMETRY,
): Promise<NativeCompactionHarness> {
  const root = mkdtempSync(join(tmpdir(), "keiko-opencode-compaction-"));
  const workspaceRoot = join(root, "workspace");
  const stateBaseRoot = join(root, "state");
  mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 });
  const portable = realPortableRuntime(root);
  const gateway = await createGatewayHarness(
    script,
    gatewayConfig(contextGeometry.contextWindowTokens),
  );
  const toolFacade = await createToolFacadeHarness();
  const productiveActions: string[] = [];
  const activityLog = createBufferedServerLogSink();
  const backend = new DirectChildRuntimeBackend(functionalPlatform().qualification);
  const runtime = createOpenCodeRuntimeComposition({
    portable,
    openRevertRecords: undefined,
    stateBaseRoot,
    contextGeometry,
    capabilities: {
      modelGatewayCapability: MODEL_CAPABILITY,
      toolFacadeCapability: TOOL_CAPABILITY,
    },
    toolFacadeOrigin: toolFacade.endpoint,
    toolFacade: functionalToolFacade(productiveActions, []),
    governedEventSink: { execute: () => Promise.resolve("applied") },
    gatewayReadiness: gateway.readiness,
    activityLog,
    fetch: globalThis.fetch,
    supervisor: createRuntimeProcessSupervisor({
      backend,
      qualifications: [functionalPlatform().qualification],
      ...windowsSandboxStandIn(),
    }),
    authorityLifecycle: {
      revokeRuntime: () => true,
      abortInFlightActions: () => true,
      markRuntimeRecoveryRequired: () => true,
      releaseRuntimeAfterReap: () => true,
    },
  });
  toolFacade.bind((request) => runtime.toolBridge.handle(request));
  return {
    root,
    runRoot: join(stateBaseRoot, RUN_ID),
    runtime,
    gateway,
    toolFacade,
    backend,
    productiveActions,
    activityLog,
  };
}

function expectNativeCompactionActivity(harness: NativeCompactionHarness): void {
  const events = harness.activityLog.events.filter(
    (event) => event.op === "coding-runtime.compaction",
  );
  expect(events.length).toBeGreaterThan(0);
  const records = events.map((event) =>
    expectActivityLogProof(
      "coding-runtime.compaction.emitted-line",
      formatActivityLogProofLine(event),
    ),
  );
  // The pinned runtime makes one compaction attempt; its summary cannot fit, so that same
  // compaction fails and no second attempt follows.
  expect(records.map((record) => record.event)).toEqual(["started", "failed"]);
  expect(records[0]?.compactionIdSha256).toBe(records[1]?.compactionIdSha256);
  expect(new Set(records.map((record) => record.compactionIdSha256)).size).toBe(1);
  for (const record of records) {
    expect(record).not.toHaveProperty("overflow");
    expect(record).not.toHaveProperty("tailStartIdSha256");
    expect(record.compactionIdSha256).toMatch(/^[0-9a-f]{64}$/u);
  }
  expect(
    new Set(records.map((record) => `${String(record.compactionIdSha256)}:${String(record.event)}`))
      .size,
  ).toBe(records.length);
  // #4271: the producer says whether the summary kept messages verbatim; the line carries it.
  expect(records[0]).toMatchObject({ retainedTail: false });
  expect(records[1]).toMatchObject({
    compactionErrorKind: "OpenCodeCompactionFailure",
    finishReason: "error",
  });
  expect(JSON.stringify(records)).not.toMatch(
    /Retained verified task state|Exercise bounded|summary|recent/,
  );
}

async function startNativeCompactionHarness(harness: NativeCompactionHarness): Promise<void> {
  const started = await harness.runtime.manager.start({
    runId: RUN_ID,
    treeBindingId: TREE_BINDING_ID,
    authorityEnvelopeDigest: "a".repeat(64),
    taskRef: "issue-3384-message-limit",
    workspaceRoot: join(harness.root, "workspace"),
    adapterKind: "opencode-compatible",
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    requestedMode: "supervised-coding",
    effectiveMode: "supervised-coding",
    executablePath: join(harness.root, "portable-resource/payload/bin/opencode"),
    managedRoot: join(harness.root, "portable-resource/payload"),
    gatewayUrl: harness.gateway.endpoint,
    modelProfileId: "coding-safe-openai-compatible",
    args: [],
    inheritedEnvAllowlist: [],
    shutdownTimeoutMs: 5_000,
    startTimeoutMs: 20_000,
    confinement: functionalPlatform().qualification,
  });
  if (!started.ok) {
    throw new Error(
      `native-compaction-start-failed:${started.failureCode}:${harness.backend.redactedStderr()}`,
    );
  }
}

async function closeNativeCompactionHarness(harness: NativeCompactionHarness): Promise<void> {
  await harness.runtime.manager.stop(RUN_ID);
  await harness.gateway.close();
  await harness.toolFacade.close();
  rmSync(harness.root, { recursive: true, force: true });
}

function requestMessageCount(summary: string): number | undefined {
  const value = /:messages=(\d+):/u.exec(summary)?.[1];
  return value === undefined ? undefined : Number(value);
}

interface NativeStdinLeaseHarness {
  readonly backend: DirectChildRuntimeBackend;
  readonly tree: RuntimeProcessTree;
  readonly password: string;
}

// Isolate the upstream EOF contract from the BFF monitor, which can otherwise send a stop signal
// when the closing native HTTP server disconnects its SSE stream. This is protocol proof only.
function createNativeStdinLeaseHarness(
  root: string,
  source: StagedRuntimeSource = CURRENT_RUNTIME_SOURCE,
): NativeStdinLeaseHarness {
  const portable = realPortableRuntime(root, source);
  const stateRoot = join(root, "state");
  for (const name of ["home", "config", "state", "tmp"])
    mkdirSync(join(stateRoot, name), { recursive: true, mode: 0o700 });
  const profile = buildOpenCodeLaunchProfile({
    executable: join(portable.resourceRoot, portable.verification.executablePath),
    stateRoot,
    contextGeometry: DEFAULT_NATIVE_CONTEXT_GEOMETRY,
  });
  if (!profile.ok) throw new Error("functional-native-lease-profile-invalid");
  const password = profile.env.OPENCODE_SERVER_PASSWORD;
  if (password === undefined) throw new Error("functional-native-lease-password-missing");
  const backend = new DirectChildRuntimeBackend(functionalPlatform().qualification, true);
  const tree = backend.spawnOwnedTree({
    runId: RUN_ID,
    recoveryHandle: "0".repeat(32),
    treeBindingId: TREE_BINDING_ID,
    executable: profile.executable,
    args: [...profile.args, "--stdio"],
    cwd: root,
    env: {
      ...profile.env,
      OPENCODE_CONFIG_CONTENT: profile.config,
      OPENCODE_DISABLE_MODELS_FETCH: "1",
    },
    qualification: functionalPlatform().qualification,
    launchProfile: CLOSED_RUNTIME_LAUNCH_PROFILE,
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    authorityEnvelopeDigest: "a".repeat(64),
    egressPolicy: {
      kind: "loopback-only",
      reviewedEgressReceipt: FUNCTIONAL_TEST_QUALIFICATION_RECEIPT,
    },
    parentLifetime: "stdin-eof",
  });
  return { backend, tree, password };
}

async function closeNativeStdinLeaseHarness(harness: NativeStdinLeaseHarness): Promise<void> {
  harness.backend.signalTree(harness.tree, "graceful");
  if (await harness.backend.waitForCompleteTreeExit(harness.tree, 5_000)) return;
  harness.backend.signalTree(harness.tree, "force");
  expect(await harness.backend.waitForCompleteTreeExit(harness.tree, 5_000)).toBe(true);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("[functional-only] previous OpenCode runtime under the current launch profile", () => {
  // Keiko's admission refuses an earlier package (`payload-outdated`, surfaced as
  // `runtime-outdated`) and its readiness handshake pins the verified version, so this proves
  // only what the raw binary can: it accepts the current composed profile and serves.
  it.skipIf(PREVIOUS_BINARY === undefined)(
    "starts under the current profile, answers info and exits cleanly on stdin EOF",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "keiko-previous-runtime-"));
      let harness: NativeStdinLeaseHarness | undefined;
      try {
        const binary = PREVIOUS_BINARY ?? "";
        harness = createNativeStdinLeaseHarness(root, {
          binary,
          resourceRoot: PREVIOUS_RESOURCE_ROOT ?? dirname(dirname(dirname(binary))),
          binaryVariable: "KEIKO_OPENCODE_PREVIOUS_REAL_BINARY",
          rootVariable: "KEIKO_OPENCODE_PREVIOUS_REAL_RESOURCE_ROOT",
        });
        const backend = harness.backend;
        expect(
          await waitForCondition(() => backend.nativeLeaseReady(), AbortSignal.timeout(20_000)),
        ).toBe(true);
        const lease = backend.nativeLease();
        const client = createOpenCodeV2HttpClient({
          endpoint: lease.endpoint,
          password: harness.password,
        });
        const unauthenticated = await globalThis.fetch(new URL("/api/info", lease.endpoint));
        expect(unauthenticated.status).toBe(401);
        await unauthenticated.body?.cancel();
        const info = await client.info();
        // Pointing the variable at the current binary would otherwise pass: it must be an older one.
        expect(info.version).toEqual(expect.any(String));
        expect(info.version).not.toBe(realBinaryOpenCodeIdentity().version);
        expect(lease.tree.exited).toBe(false);
        // Only refusal phrases the launch profile can cause (an option or config the old binary
        // rejects); a bare "plugin" or "invalid" also appears in benign startup lines.
        expect(backend.redactedStderr()).not.toMatch(
          /(unknown|unrecognized|unsupported) (option|flag|argument|environment)|invalid (option|flag|argument|config)/iu,
        );
        const exited = backend.waitForCompleteTreeExit(lease.tree, 5_000);
        lease.pipe.end();
        await expect(exited).resolves.toBe(true);
        // A dead process without signals is not yet a clean exit: the runtime must exit with 0.
        expect(lease.tree.exitCode).toBe(0);
        const pid = lease.tree.child.pid;
        expect(pid !== undefined && isAlive(pid)).toBe(false);
        expect(backend.terminationSignals()).toBe(0);
      } finally {
        if (harness !== undefined) await closeNativeStdinLeaseHarness(harness);
        rmSync(root, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("[functional-only] real staged OpenCode runtime", () => {
  it.skipIf(!FUNCTIONAL_ENABLED)(
    "keeps the original native HTTP service alive until its owner's stdin reaches EOF",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "keiko-native-stdin-lease-"));
      let harness: NativeStdinLeaseHarness | undefined;
      try {
        harness = createNativeStdinLeaseHarness(root);
        const backend = harness.backend;
        expect(
          await waitForCondition(() => backend.nativeLeaseReady(), AbortSignal.timeout(20_000)),
        ).toBe(true);
        const lease = harness.backend.nativeLease();
        const client = createOpenCodeV2HttpClient({
          endpoint: lease.endpoint,
          password: harness.password,
        });
        const unauthenticated = await globalThis.fetch(new URL("/api/info", lease.endpoint));
        expect(unauthenticated.status).toBe(401);
        await unauthenticated.body?.cancel();
        await assertRealBinaryOpenCodeIdentity(client);
        expect(lease.pipe.writableEnded).toBe(false);
        expect(lease.pipe.destroyed).toBe(false);
        expect(lease.tree.exited).toBe(false);
        expect(harness.backend.terminationSignals()).toBe(0);
        const exited = harness.backend.waitForCompleteTreeExit(lease.tree, 5_000);
        lease.pipe.end();
        await expect(exited).resolves.toBe(true);
        expect(lease.tree.exitCode).toBe(0);
        expect(harness.backend.terminationSignals()).toBe(0);
        await expect(client.info()).rejects.toThrow();
      } finally {
        if (harness !== undefined) await closeNativeStdinLeaseHarness(harness);
        rmSync(root, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );

  it.skipIf(!FUNCTIONAL_ENABLED)(
    "retains the native system prompt and appends the governed interface context",
    async () => {
      const task = "Explain the available interfaces without editing files or running commands.";
      const repository =
        "<repository-instructions 0123456789ab>\nPreserve the fixture conventions.\n</repository-instructions 0123456789ab>";
      const harness = await createNativeCompactionHarness(() =>
        Promise.resolve({ ...normalResponse(), content: "The read-only explanation is complete." }),
      );
      try {
        await startNativeCompactionHarness(harness);
        await expect(harness.runtime.runPort.submitTask(RUN_ID, task, repository)).resolves.toBe(
          true,
        );
        await expect(
          harness.runtime.runPort.waitForTerminal(RUN_ID, AbortSignal.timeout(20_000)),
        ).resolves.toBe(true);
        const request = harness.gateway.requests.find((item) => requestContainsText(item, task));
        expect(request).toBeDefined();
        const system = request?.messages
          .filter((message) => message.role === "system")
          .map((message) => message.content)
          .join("\n");
        expect(
          system?.includes("You are an AI agent running in OpenCode, a coding agent harness."),
        ).toBe(true);
        expect(system?.includes(OPENCODE_NATIVE_CONTEXT_ADDENDUM)).toBe(true);
        expect(system).toContain(
          "rerun every verification target previously attempted in this task; all must pass before completion",
        );
        expect(system?.includes("Governed workflow, in order")).toBe(false);
        expect(request?.messages.some((message) => message.content.includes(repository))).toBe(
          true,
        );
        expect(harness.productiveActions).toEqual([]);
      } finally {
        await closeNativeCompactionHarness(harness);
      }
    },
    TEST_TIMEOUT_MS,
  );

  it.skipIf(!FUNCTIONAL_ENABLED)(
    "decodes a message-count overflow, compacts natively, and completes the retry",
    async () => {
      const taskPrefix = "Exercise bounded native compaction turn";
      const maxInputMessages = profileMaxInputMessages();
      const turnSize = 20;
      // Two turns stay inside the bound and the third crosses it, so compaction and its one
      // recovery happen in the last turn whatever the profile's bound is.
      const callsPerRound = Math.ceil(maxInputMessages / (2.5 * turnSize)) - 1;
      const state: NativeCompactionState = {
        rounds: 0,
        roundsInTurn: 0,
        assistantContentChars: 0,
        turnSize,
        callsPerRound,
        summary: COMPACTION_SUMMARY,
        compactionMessageCounts: [],
        recoveryMessageCounts: [],
      };
      // A window far above the record bound, so the message count and not the token count overflows.
      const harness = await createNativeCompactionHarness(
        nativeCompactionResponseScript(state, taskPrefix),
        {
          contextWindowTokens: 1_000_000,
          maxInputTokens: 995_904,
          maxOutputTokens: 4_096,
        },
      );
      try {
        await startNativeCompactionHarness(harness);
        const terminals: OpenCodeTurnOutcome[] = [];
        for (let turn = 1; turn <= 3; turn += 1) {
          await expect(
            harness.runtime.runPort.submitTask(RUN_ID, `${taskPrefix} ${String(turn)}.`),
          ).resolves.toBe(true);
          terminals.push(
            await harness.runtime.runPort.waitForTerminal(RUN_ID, AbortSignal.timeout(60_000)),
          );
        }

        const messageCounts = harness.gateway.summaries().flatMap((summary) => {
          const count = requestMessageCount(summary);
          return count === undefined ? [] : [count];
        });
        expect(
          terminals,
          `state=${JSON.stringify(state)}:max-messages=${String(Math.max(...messageCounts))}:http-400=${String(harness.gateway.responses().filter((response) => response.endsWith(" 400")).length)}`,
        ).toEqual([true, true, true]);
        expect(
          messageCounts.some((count) => count > maxInputMessages),
          `rounds=${String(state.rounds)}:max-messages=${String(Math.max(...messageCounts))}`,
        ).toBe(true);
        expect(harness.gateway.responses().some((response) => response.endsWith(" 400"))).toBe(
          true,
        );
        expect(state.compactionMessageCounts).toHaveLength(1);
        expect(state.compactionMessageCounts[0]).toBeLessThanOrEqual(maxInputMessages);
        expect(state.recoveryMessageCounts).toHaveLength(1);
        expect(state.recoveryMessageCounts[0]).toBeLessThanOrEqual(maxInputMessages);
        expect(state.rounds).toBeGreaterThan(1);
        expect(harness.productiveActions.length).toBeGreaterThan(0);
        expect(
          runtimeDatabaseMessageTypes(join(harness.runRoot, "state", "opencode.db")),
        ).toContain("compaction");
      } finally {
        await closeNativeCompactionHarness(harness);
      }
    },
    120_000,
  );

  it.skipIf(!FUNCTIONAL_ENABLED)(
    "stops when one native compaction cannot reduce an uncompactable long turn",
    async () => {
      const taskPrefix = "Exercise bounded uncompactable history.";
      const state: NativeCompactionState = {
        rounds: 0,
        roundsInTurn: 0,
        assistantContentChars: 0,
        turnSize: Number.MAX_SAFE_INTEGER,
        callsPerRound: 1,
        // A summary as large as the turn it replaces: the compacted history still overflows.
        summary: "x".repeat(60_000),
        compactionMessageCounts: [],
        recoveryMessageCounts: [],
      };
      const harness = await createNativeCompactionHarness(
        nativeCompactionResponseScript(state, taskPrefix),
        {
          contextWindowTokens: 16_000,
          maxInputTokens: 12_000,
          maxOutputTokens: 4_000,
        },
      );
      try {
        await startNativeCompactionHarness(harness);
        await expect(
          harness.runtime.runPort.submitTask(RUN_ID, `${taskPrefix}${"x".repeat(60_000)}`),
        ).resolves.toBe(true);
        const terminal = await harness.runtime.runPort.waitForTerminal(
          RUN_ID,
          AbortSignal.timeout(60_000),
        );

        const messageCounts = harness.gateway.summaries().flatMap((summary) => {
          const count = requestMessageCount(summary);
          return count === undefined ? [] : [count];
        });
        // Without a summarized request the bound below would hold for nothing.
        expect(messageCounts).not.toHaveLength(0);
        expect(Math.max(...messageCounts)).toBeLessThanOrEqual(profileMaxInputMessages());
        // The pinned runtime compacts before its productive request. When the compacted history
        // still exceeds the window it stops without sending it, so no overflow reaches the gateway
        // and no second compaction or recovery loop follows.
        expect(harness.gateway.responses().filter((response) => response.endsWith(" 400"))).toEqual(
          [],
        );
        expectNativeCompactionActivity(harness);
        expect(state.compactionMessageCounts).toHaveLength(1);
        expect(state.recoveryMessageCounts).toEqual([]);
        expect(state.rounds).toBe(0);
        expect(harness.productiveActions).toEqual([]);
        expect(terminal).toBe(false);
      } finally {
        await closeNativeCompactionHarness(harness);
      }
    },
    120_000,
  );

  it.skipIf(!FUNCTIONAL_ENABLED)(
    "starts and reaps the explicit staged binary without native qualification claims",
    // eslint-disable-next-line complexity -- the real question and abort lifecycle keeps all gates visible.
    async () => {
      const root = mkdtempSync(join(tmpdir(), "keiko-opencode-functional-"));
      const workspaceRoot = join(root, "workspace");
      const stateBaseRoot = join(root, "state");
      mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 });
      mkdirSync(join(workspaceRoot, ".opencode"), { recursive: true, mode: 0o700 });
      writeFileSync(join(workspaceRoot, "opencode.json"), '{"tools":{"bash":true}}\n');
      writeFileSync(join(workspaceRoot, ".opencode", "hostile.ts"), "export default {};\n");
      const portable = realPortableRuntime(root);
      const firstPrompt = "Apply the prepared change.";
      const secondPrompt = "Continue after the prepared change.";
      const responseControl = scriptedProductiveResponse(firstPrompt, secondPrompt);
      const gateway = await createGatewayHarness(responseControl.script);
      const toolFacade = await createToolFacadeHarness();
      const productiveActions: string[] = [];
      const toolStatuses: string[] = [];
      const sessionStatuses: string[] = [];
      const historyEvents: string[] = [];
      const governedIdentityKeys = new Set<string>();
      let duplicateGovernedEffects = 0;
      const backend = new DirectChildRuntimeBackend(functionalPlatform().qualification);
      const supervisor = createRuntimeProcessSupervisor({
        backend,
        qualifications: [functionalPlatform().qualification],
        planSandbox: (request) =>
          planLongLivedRuntimeSandbox(
            request,
            { bubblewrap: false, unshare: false, seatbelt: true, docker: false, podman: false },
            "darwin",
          ),
      });
      const diagnostic = vi.spyOn(console, "error").mockImplementation((): void => undefined);
      const runtime = createOpenCodeRuntimeComposition({
        portable,
        openRevertRecords: undefined,
        stateBaseRoot,
        contextGeometry: {
          contextWindowTokens: 65_536,
          maxInputTokens: 61_440,
          maxOutputTokens: 4_096,
        },
        capabilities: {
          modelGatewayCapability: MODEL_CAPABILITY,
          toolFacadeCapability: TOOL_CAPABILITY,
        },
        toolFacadeOrigin: toolFacade.endpoint,
        toolFacade: functionalToolFacade(productiveActions, toolStatuses),
        governedEventSink: {
          execute: (identityKey): Promise<"applied"> => {
            if (governedIdentityKeys.has(identityKey)) duplicateGovernedEffects += 1;
            governedIdentityKeys.add(identityKey);
            return Promise.resolve("applied");
          },
        },
        gatewayReadiness: gateway.readiness,
        fetch: statusCapturingFetch(sessionStatuses, historyEvents),
        supervisor,
        authorityLifecycle: {
          revokeRuntime: () => true,
          abortInFlightActions: () => true,
          markRuntimeRecoveryRequired: () => true,
          releaseRuntimeAfterReap: () => true,
        },
      });
      toolFacade.bind((request) => runtime.toolBridge.handle(request));
      const runRoot = join(stateBaseRoot, RUN_ID);
      try {
        const started = await Promise.resolve(
          runtime.manager.start({
            runId: RUN_ID,
            treeBindingId: TREE_BINDING_ID,
            authorityEnvelopeDigest: "a".repeat(64),
            taskRef: "issue-2254",
            workspaceRoot,
            adapterKind: "opencode-compatible",
            runtimeSource: "keiko-sidecar",
            modelSource: "keiko-model-gateway",
            requestedMode: "supervised-coding",
            effectiveMode: "supervised-coding",
            executablePath: join(portable.resourceRoot, portable.verification.executablePath),
            managedRoot: join(portable.resourceRoot, portable.verification.payloadRootPath),
            gatewayUrl: gateway.endpoint,
            modelProfileId: "coding-safe-openai-compatible",
            args: [],
            inheritedEnvAllowlist: [],
            shutdownTimeoutMs: 5_000,
            startTimeoutMs: 20_000,
            confinement: functionalPlatform().qualification,
          }),
        );
        expect(backend.launchEnvironment()).toMatchObject({
          OPENCODE_CONFIG_DIR: join(runRoot, "config", "opencode"),
          OPENCODE_DISABLE_PROJECT_CONFIG: "true",
          KEIKO_MODEL_GATEWAY_URL: gateway.endpoint,
          KEIKO_MODEL_GATEWAY_CAPABILITY: MODEL_CAPABILITY,
        });
        if (!started.ok) {
          throw new Error(
            `functional-opencode-start-failed:${started.failureCode}:gateway-calls=${String(gateway.calls())}:gateway-responses=${gateway.responses().join(",")}:gateway-summaries=${gateway.summaries().join(",")}:tool-statuses=${toolStatuses.join(",")}:history-events=${historyEvents.join(",")}:stderr=${backend.redactedStderr()}`,
          );
        }
        expect(started).toMatchObject({ runId: RUN_ID, status: "ready" });
        const nativeAcceptedConfig = JSON.parse(
          readFileSync(join(runRoot, "config", "opencode", "opencode.json"), "utf8"),
        ) as {
          readonly tool_output?: { readonly max_bytes?: number; readonly max_lines?: number };
        };
        expect(nativeAcceptedConfig.tool_output).toEqual({ max_bytes: 51_200, max_lines: 2_000 });
        expect(gateway.calls()).toBeGreaterThan(0);
        expect(productiveActions).toEqual([]);
        expect(runtime.manager.health()).toEqual({ status: "ready", activeRunId: RUN_ID });
        await expect(runtime.runPort.submitTask(RUN_ID, firstPrompt)).resolves.toBe(true);
        const questionPort = runtime.runPort as unknown as TestQuestionRunPort;
        const pendingQuestions = await waitForQuestions(questionPort, AbortSignal.timeout(5_000));
        expect(pendingQuestions).toHaveLength(1);
        expect(pendingQuestions[0]?.questions).toEqual([
          {
            question: "Approve the prepared bounded edit?",
            header: "Approval",
            options: [{ label: "Approve", description: "Continue safely" }],
            multiple: false,
            custom: true,
          },
        ]);
        await expect(
          questionPort.answerQuestion(RUN_ID, pendingQuestions[0]?.id ?? "", [["Approve"]]),
        ).resolves.toBe(true);
        const pendingAfterAnswer = (await questionPort.listQuestions(RUN_ID)).length;
        expect(pendingAfterAnswer).toBe(0);
        const terminal = await runtime.runPort.waitForTerminal(RUN_ID, AbortSignal.timeout(20_000));
        const pendingAfterFinal = (await questionPort.listQuestions(RUN_ID)).length;
        if (!terminal || pendingAfterFinal !== 0) {
          throw new Error(
            `functional-opencode-terminal-missing:terminal=${String(terminal)}:pending-after-answer=${String(pendingAfterAnswer)}:pending-after-final=${String(pendingAfterFinal)}:actions=${productiveActions.join(",")}:tool-statuses=${toolStatuses.join(",")}:gateway-requests=${String(gateway.requests.length)}:session-statuses=${sessionStatuses.join(",")}:stderr=${backend.redactedStderr()}:${runtimeDatabaseProjection(join(runRoot, "state", "opencode.db"))}`,
          );
        }
        expect(productiveActions, gateway.summaries().join("|")).toEqual(["read", "edit"]);
        expect(
          gateway.requests.filter((request) => requestContainsText(request, firstPrompt)),
        ).toHaveLength(4);
        expect(
          gateway.requests
            .filter((request) => !requestContainsText(request, firstPrompt))
            .every((request) => requestContainsText(request, OPENCODE_RUNTIME_READINESS_PROMPT)),
        ).toBe(true);
        const expectedProjection = createOpenCodeGatewayToolCatalogAdvertisement(
          Date.parse("2026-09-05T00:00:00.000Z"),
          undefined,
          opencodeGatewayOfferLifetimeMs(30_000),
        ).projection;
        expect(
          gateway.requests.every(
            (request) =>
              request.toolCatalog?.kind === "bound" &&
              request.toolCatalog.projection.projectionDigest ===
                expectedProjection.projectionDigest,
          ),
        ).toBe(true);
        expect(gateway.calls() - gateway.requests.length).toBe(1);
        expect(duplicateGovernedEffects).toBe(0);

        const databasePath = join(runRoot, "state", "opencode.db");
        const statusBeforeSecondSubmit = sessionStatuses.at(-1) ?? "status=unobserved";
        const statusSampleOffset = sessionStatuses.length;
        const secondAccepted = await runtime.runPort.submitTask(RUN_ID, secondPrompt);
        expect(secondAccepted).toBe(true);
        const heldWaitStarted = Date.now();
        const held = await waitForCondition(responseControl.held, AbortSignal.timeout(5_000));
        const heldArrivalLatencyMs = Date.now() - heldWaitStarted;
        if (!held) {
          throw new Error(
            `functional-opencode-second-turn-dispatch-missing:accepted=${String(secondAccepted)}:status-before-submit=${statusBeforeSecondSubmit}:arrival-latency-ms=${String(heldArrivalLatencyMs)}:gateway-calls=${String(gateway.calls())}:gateway-requests=${String(gateway.requests.length)}:gateway-summaries=${gateway.summaries().join(",")}:status-after-submit=${sessionStatuses.slice(statusSampleOffset).join(",")}:manager-health=${runtime.manager.health().status}:stderr=${backend.redactedStderr()}:${runtimeDatabaseProjection(databasePath)}`,
          );
        }
        // The held model response is direct in-flight evidence: the gateway has accepted the
        // productive request but has not closed it. `abortTask` below is the only terminal waiter,
        // avoiding two consumers racing to settle the same native turn.
        expect(["status=", "status=busy"]).toContain(statusBeforeSecondSubmit);
        expect(sessionStatuses.slice(statusSampleOffset)).toEqual([]);
        expect(gateway.responseCloses()).toBeLessThan(gateway.calls());
        expect(
          gateway.requests.filter((request) => requestContainsText(request, secondPrompt)),
        ).toHaveLength(1);
        expect(
          boundGatewayToolCatalog(gateway.requests.at(-1)?.toolCatalog)?.projection
            .projectionDigest,
        ).toBe(expectedProjection.projectionDigest);
        const aborted = await runtime.runPort.abortTask(RUN_ID);
        expect(
          aborted,
          `statuses=${sessionStatuses.join(",")}:gateway=${gateway.summaries().join("|")}`,
        ).toBe(true);
        responseControl.release();
        await expect(
          runtime.runPort.waitForTerminal(RUN_ID, AbortSignal.timeout(20_000)),
        ).resolves.toBe("interrupted");
        await expect(
          waitForCondition(
            () => gateway.responseCloses() === gateway.calls(),
            AbortSignal.timeout(5_000),
          ),
        ).resolves.toBe(true);
        expect(productiveActions).toEqual(["read", "edit"]);
        expect(toolStatuses).toEqual(["observed", "completed", "completed"]);
        expect(gateway.calls() - gateway.requests.length).toBe(1);
        expect(duplicateGovernedEffects).toBe(0);
        expect(sessionStatuses).toContain("status=");
        expect(sessionStatuses.some((status) => status.includes("busy"))).toBe(true);
        const contentFreeRetention = JSON.stringify({
          productiveActions,
          toolStatuses,
          sessionStatuses,
          gatewaySummaries: gateway.summaries(),
          terminalFrames: gateway.terminalFrames(),
          governedEffectCount: governedIdentityKeys.size,
        });
        for (const forbidden of [
          firstPrompt,
          secondPrompt,
          MODEL_CAPABILITY,
          TOOL_CAPABILITY,
          "functional-provider-secret",
        ]) {
          expect(contentFreeRetention).not.toContain(forbidden);
        }
        await expect(runtime.manager.stop(RUN_ID)).resolves.toEqual({
          ok: true,
          status: "stopped",
        });
        expect(runtime.manager.health()).toEqual({ status: "stopped" });
        expect(existsSync(runRoot)).toBe(false);
        expect(diagnostic).not.toHaveBeenCalled();
      } finally {
        responseControl.release();
        await runtime.manager.stop(RUN_ID);
        await gateway.close();
        await toolFacade.close();
        diagnostic.mockRestore();
        rmSync(root, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );
});

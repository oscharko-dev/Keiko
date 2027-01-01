import { deferred } from "../_support.js";
import { gitHubNativeReviewDigest } from "../github/reviewApprovalDigest.js";
import { bindApprovalRequest } from "./approvalRequest.js";
import type { SidecarPermissionEvent } from "./codingSidecarEventParser.js";
import { analyzeLogText } from "@oscharko-dev/keiko-activity-log/reader";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
  readPersistedActivityLog,
} from "../../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { GOVERNED_PATCH_MAX_BYTES } from "@oscharko-dev/keiko-contracts/runtime/tools";
import { decideOpenCodeNativePolicy } from "./opencodeNativePolicy.js";
import { mcpToolAction } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import type { GitHubReviewConfirmation } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { DraftDeliveryFixture } from "../gitDelivery/draftDeliveryServiceTestSupport.js";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, win32 } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultServerDiagnosticSink, type ServerDiagnosticRecord } from "../diagnostics-log.js";
import { closeFileServerLogSinks } from "../observability/index.js";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import type { WorkspaceRootAccess } from "../task-workspace/workspace-root-access.js";

import { validateCodingWorkbenchRuntimeEvent } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-validation";
import type {
  CodingWorkbenchActionClass,
  CodingWorkbenchConnectorScope,
  CodingWorkbenchPermissionRequestKind,
} from "@oscharko-dev/keiko-contracts";
import type { CodingWorkbenchRuntimeEvent, WorkspaceInstance } from "@oscharko-dev/keiko-contracts";
import {
  longLivedRuntimeEgressPolicyDigest,
  planWindowsGatewayRuntimeSandbox,
  type LongLivedRuntimeSandboxDecision,
  type LongLivedRuntimeSandboxRequest,
} from "@oscharko-dev/keiko-sandbox";

import {
  createCodingRuntimeManager as createProductionCodingRuntimeManager,
  MAX_QUEUED_APPROVALS_PER_RUN,
  resolveCodingRuntimeSidecarLaunchTarget,
  type CodingRuntimeManager,
  type CodingRuntimeStartResult,
  type CodingRuntimeManagerDeps,
  type CodingRuntimeLaunchRequest,
  type OpenCodeLifecycleAdapter,
  type OpenCodeLifecycleHandshakeRequest,
  type ReviewedCodexEgressPolicy,
} from "./codingRuntimeManager.js";
import { NativeRuntimeTree } from "./nativeRuntimeProcessTree.js";
import {
  createRuntimeProcessSupervisor,
  verifyRuntimeReapReceipt,
  verifyRuntimeRootExitReceipt,
  type RuntimeProcessBackend,
  type RuntimeProcessSupervisor,
  type RuntimeProcessTree,
  type RuntimeQualificationIdentity,
  type RuntimeSpawnAdmission,
  type RuntimeSupervisorLaunchRequest,
  type RuntimeTreeSignal,
} from "./runtimeProcessSupervisor.js";
import { createCodingRunAdmission, createWorkbenchStartReservation } from "./codingRunAdmission.js";
import type { CodingRuntimeAuthorityService } from "./runtimeAuthorityService.js";
import {
  createProductionRuntimeManager,
  createProductionRuntimeOperationGuard,
  type ProductionRuntimeRunRecord,
} from "./productionCodingRuntimePorts.js";
import { createInMemorySupervisedCodingApprovalStore } from "./supervisedCodingApprovalStore.js";
import { createInMemoryGitDeliveryApprovalStore } from "../gitDelivery/approvalStore.js";
import { computePortableSidecarPayloadTreeDigest } from "./devLanePortableCodingRuntime.js";
import type { PortableSidecarRuntimeVerification } from "../update-portable-sidecar-verification.js";
import {
  codingToolApprovalBindingDigest,
  createCodingToolApprovalBridge,
} from "./codingToolApprovalBridge.js";
import {
  OPEN_CODE_V2_PINNED_PROTOCOL_SURFACE_SHA256,
  OPEN_CODE_V2_PROTOCOL_SURFACE_ALGORITHM,
} from "./opencodeProtocolSurface.js";
import { OPENCODE_GOVERNED_ACTION_PERMISSION } from "./opencodeToolSchemas.js";
import { projectOpenCodePermissionEvent } from "./opencodeProtocol.js";
import { OPENCODE_RUNTIME_VERSION_PINS } from "./opencodeRuntimeVersions.js";

const tempDirs: string[] = [];
const OPENCODE_SCHEMA_SHA256 = OPENCODE_RUNTIME_VERSION_PINS[0]?.rawSchemaSha256 ?? "";
const TEST_QUALIFICATION: RuntimeQualificationIdentity = {
  platform: "win32",
  arch: "x64",
  backend: "windows-job-object",
  releaseReceipt: `sha256:${"a".repeat(64)}`,
};
const CODEX_STATE_ENV_NAMES = [
  "CODEX_HOME",
  "HOME",
  "USERPROFILE",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
] as const;

type TestCodingRuntimeManagerDeps = Omit<
  CodingRuntimeManagerDeps,
  | "revokeRuntime"
  | "abortInFlightActions"
  | "markRuntimeRecoveryRequired"
  | "releaseRuntimeAfterReap"
> &
  Partial<
    Pick<
      CodingRuntimeManagerDeps,
      | "revokeRuntime"
      | "abortInFlightActions"
      | "markRuntimeRecoveryRequired"
      | "releaseRuntimeAfterReap"
    >
  >;

/**
 * #2255 contract expectation. The adapter must be injected by a caller that has already
 * qualified both the runtime and profile; the manager remains closed without it.
 */
interface ExpectedCodexLifecycleAdapter {
  qualify(request: ExpectedCodexLifecycleCheckRequest): Promise<ExpectedCodexLifecycleResult>;
  inspectProfile(
    request: ExpectedCodexLifecycleCheckRequest,
  ): Promise<ExpectedCodexLifecycleResult>;
  prepare(
    request: ExpectedCodexLifecyclePrepareRequest,
  ): Promise<ExpectedCodexLifecyclePrepareResult>;
  attach(request: ExpectedCodexLifecycleAttachRequest): Promise<ExpectedCodexLifecycleAttachment>;
  dispose(runId: string): boolean | Promise<boolean>;
}

interface ExpectedCodexLifecycleCheckRequest {
  readonly runId: string;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

interface ExpectedCodexLifecyclePrepareRequest extends ExpectedCodexLifecycleCheckRequest {
  readonly stateRoot: string;
}

interface ExpectedCodexLifecycleAttachRequest extends ExpectedCodexLifecycleCheckRequest {
  readonly runId: string;
  readonly tree: RuntimeProcessTree;
}

type ExpectedCodexLifecycleResult = { readonly ok: true } | { readonly ok: false };

type ExpectedCodexLifecyclePrepareResult =
  { readonly ok: true; readonly stateRoot: string } | { readonly ok: false };

type ExpectedCodexLifecycleAttachment =
  { readonly ok: true; readonly detach: () => boolean | Promise<boolean> } | { readonly ok: false };

type ExpectedCodexLifecycleAdapterDeps = TestCodingRuntimeManagerDeps & {
  readonly codexLifecycleAdapter?: ExpectedCodexLifecycleAdapter | undefined;
};

function egressQualificationFor(
  scenario: "missing" | "credentialed-proxy" | "unverified",
): CodingRuntimeManagerDeps["qualifyCodexEgress"] {
  if (scenario === "missing") return undefined;
  if (scenario === "credentialed-proxy") {
    return (): {
      readonly verified: true;
      readonly receipt: string;
      readonly directEgress: "disabled";
      readonly httpsProxy: string;
    } => ({
      verified: true,
      receipt: "reviewed-receipt",
      directEgress: "disabled",
      httpsProxy: "https://operator:secret@proxy.example.test",
    });
  }
  return (): {
    readonly verified: false;
    readonly receipt: string;
    readonly directEgress: "disabled";
  } => ({
    verified: false,
    receipt: "reviewed-receipt",
    directEgress: "disabled",
  });
}

function assertQualifiedCodexLaunch(input: {
  readonly preparedRequest: ExpectedCodexLifecyclePrepareRequest | undefined;
  readonly attachedRequest: ExpectedCodexLifecycleAttachRequest | undefined;
  readonly preparedStateRoot: string | undefined;
  readonly spawnedEnv: Record<string, string> | undefined;
  readonly localSecretRoot: string;
  readonly managedRoot: string;
  readonly inheritedState: string;
  readonly child: FakeChild;
}): void {
  if (
    input.preparedRequest === undefined ||
    input.attachedRequest === undefined ||
    input.preparedStateRoot === undefined ||
    input.spawnedEnv === undefined
  ) {
    throw new Error("qualified-codex-launch-missing");
  }
  expect(input.preparedRequest.runId).toBe("run-1988");
  expect(input.preparedRequest.signal).toBeInstanceOf(AbortSignal);
  expect(input.preparedRequest.stateRoot).toEqual(expect.any(String));
  expect(input.preparedRequest.timeoutMs).toBe(30_000);
  expect(input.attachedRequest.runId).toBe("run-1988");
  expect(input.attachedRequest.signal).toBeInstanceOf(AbortSignal);
  expect(input.attachedRequest.timeoutMs).toBe(30_000);
  expect(input.attachedRequest.tree.treeId).toBe("test-4242");
  expect(isAbsolute(input.preparedStateRoot)).toBe(true);
  expect(pathWithin(realpathSync(input.localSecretRoot), input.preparedStateRoot)).toBe(true);
  expect(pathWithin(input.managedRoot, input.preparedStateRoot)).toBe(false);
  expect(input.spawnedEnv.PATH).toBeUndefined();
  assertCodexStateEnvironment(input.spawnedEnv, input.preparedStateRoot);
  const serialized = JSON.stringify(input.spawnedEnv);
  expect(serialized).not.toContain(input.inheritedState);
  expect(serialized).not.toContain(input.managedRoot);
  expect(serialized).not.toContain("/global/bin");
  expect(input.spawnedEnv.HTTPS_PROXY).toBe("https://proxy.example");
  expect(input.spawnedEnv.SSL_CERT_FILE).toBeUndefined();
  expect(existsSync(join(input.managedRoot, "coding-runtime", "codex"))).toBe(false);
  // Exactly one protocol listener plus the manager-owned body-free summary tee.
  expect(input.child.stdout.listenerCount("data")).toBe(2);
}

function assertCodexStateEnvironment(env: Record<string, string>, stateRoot: string): void {
  for (const name of CODEX_STATE_ENV_NAMES) {
    const value = env[name];
    expect(value, name).toBeDefined();
    expect(isAbsolute(value ?? ""), name).toBe(true);
    expect(pathWithin(stateRoot, value ?? ""), name).toBe(true);
  }
}

function createTestCodingRuntimeManager(deps: TestCodingRuntimeManagerDeps): CodingRuntimeManager {
  const portable = createPortableRuntimeFixture();
  return createProductionCodingRuntimeManager({
    revokeRuntime: (): true => true,
    abortInFlightActions: (): true => true,
    markRuntimeRecoveryRequired: (): true => true,
    releaseRuntimeAfterReap: (): true => true,
    portableRuntimeResolver: () => ({
      verification: portable.verification,
      resourceRoot: portable.resourceRoot,
      target: "windows-x64",
    }),
    ...deps,
  });
}

function createCodexTestCodingRuntimeManager(
  deps: ExpectedCodexLifecycleAdapterDeps,
): CodingRuntimeManager {
  return createTestCodingRuntimeManager({
    codexLocalSecretRoot: tempDir("keiko-codex-local-secret-"),
    qualifyCodexEgress: () => ({
      verified: true,
      receipt: "test-reviewed-egress-receipt",
      directEgress: "disabled",
      httpsProxy: "https://proxy.example",
    }),
    ...deps,
  });
}

function testSupervisor(
  spawn: CodingRuntimeSpawnFn,
  timer: RuntimeSupervisorTimer = {
    setTimer: (callback, delayMs): ReturnType<typeof setTimeout> => setTimeout(callback, delayMs),
  },
  supportsStdinLifetime?: true,
  planSandbox = testSandboxPlanner,
): RuntimeProcessSupervisor {
  return createRuntimeProcessSupervisor({
    backend: new TestRuntimeProcessBackend(spawn, timer, TEST_QUALIFICATION, supportsStdinLifetime),
    qualifications: [TEST_QUALIFICATION],
    planSandbox,
  });
}

function testAsyncSupervisor(
  spawn: CodingRuntimeSpawnFn,
  prepare: (signal: AbortSignal) => Promise<void>,
  planSandbox = testSandboxPlanner,
  tracking = false,
  unconfirmed = false,
): RuntimeProcessSupervisor {
  const backend = new TestRuntimeProcessBackend(
    spawn,
    { setTimer: setTimeout },
    TEST_QUALIFICATION,
  );
  return createRuntimeProcessSupervisor({
    backend: Object.assign(backend, {
      async spawnOwnedTreeAsync(
        request: RuntimeSupervisorLaunchRequest,
        _sandbox: unknown,
        admission: RuntimeSpawnAdmission,
      ): Promise<RuntimeProcessTree> {
        await prepare(admission.signal);
        admission.beforeSpawn();
        const tree = backend.spawnOwnedTree(request);
        if (unconfirmed) return Object.assign(tree, { windowsStartupUnconfirmed: () => true });
        return tracking
          ? Object.assign(tree, {
              isolation: (): "process-guard-unavailable" => "process-guard-unavailable",
            })
          : tree;
      },
    }),
    runId: "run-1988",
    qualifications: [TEST_QUALIFICATION],
    planSandbox,
  });
}

function testSandboxPlanner(
  request: LongLivedRuntimeSandboxRequest,
): LongLivedRuntimeSandboxDecision {
  const policyDigest = longLivedRuntimeEgressPolicyDigest(request.policy);
  return {
    kind: "wrapped",
    command: "test-sandbox-wrapper",
    args: [request.command, ...request.args],
    attestation: {
      schemaVersion: 1,
      backend: "container-docker",
      platform: "test",
      networkEnforced: true,
      policyKind: request.policy.kind,
      runtimeSource: request.runtimeSource,
      modelSource: request.modelSource,
      authorityEnvelopeDigest: request.authorityEnvelopeDigest,
      reviewedEgressReceipt: request.policy.reviewedEgressReceipt,
      policyDigest,
      ...(request.policy.kind === "enterprise-proxy"
        ? {
            directEgress: request.policy.directEgress,
            proxyIdentityDigest: request.policy.proxyIdentityDigest,
            ...(request.policy.caIdentityDigest === undefined
              ? {}
              : { caIdentityDigest: request.policy.caIdentityDigest }),
            ...(request.policy.noProxyIdentityDigest === undefined
              ? {}
              : { noProxyIdentityDigest: request.policy.noProxyIdentityDigest }),
          }
        : {}),
    },
  };
}

function testWindowsStartupSandbox(
  request: LongLivedRuntimeSandboxRequest,
): LongLivedRuntimeSandboxDecision {
  const planned = testSandboxPlanner(request);
  if (planned.kind !== "wrapped") throw new Error("test sandbox must own its launch");
  return {
    ...planned,
    attestation: { ...planned.attestation, backend: "windows-wfp", platform: "win32" },
  };
}

interface CodingRuntimeSpawnHandle {
  readonly stdin?: Writable;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly pid?: number | undefined;
  kill(signal: NodeJS.Signals): void;
  onExit(callback: (code: number | null) => void): void;
  onError(callback: (error: Error) => void): void;
}

type CodingRuntimeSpawnFn = (
  executable: string,
  args: readonly string[],
  env: Record<string, string>,
  cwd: string,
) => CodingRuntimeSpawnHandle;

interface RuntimeSupervisorTimer {
  setTimer(callback: () => void, delayMs: number): unknown;
}

interface TestTreeState {
  exited: boolean;
  readonly exitCallbacks: ((code: number | null) => void)[];
  readonly waiters: (() => void)[];
}

class TestRuntimeProcessBackend implements RuntimeProcessBackend {
  private readonly states = new Map<RuntimeProcessTree, TestTreeState>();
  public readonly identity: RuntimeProcessBackend["identity"];

  public constructor(
    private readonly spawn: CodingRuntimeSpawnFn,
    private readonly timer: RuntimeSupervisorTimer,
    qualification: RuntimeQualificationIdentity,
    public readonly supportsStdinLifetime?: true,
  ) {
    this.identity = {
      platform: qualification.platform,
      arch: qualification.arch,
      backend: qualification.backend,
    };
  }

  public spawnOwnedTree(request: RuntimeSupervisorLaunchRequest): RuntimeProcessTree {
    const child = this.spawn(request.executable, request.args, { ...request.env }, request.cwd);
    const state: TestTreeState = { exited: false, exitCallbacks: [], waiters: [] };
    const tree: RuntimeProcessTree & { readonly child: CodingRuntimeSpawnHandle } = {
      verificationPid: child.pid,
      treeId: `test-${String(child.pid ?? "unknown")}`,
      stdout: child.stdout,
      stderr: child.stderr,
      child,
      ...(child.stdin === undefined ? {} : { stdin: child.stdin }),
      onTreeExit: (callback): void => {
        state.exitCallbacks.push(callback);
      },
      failureReason: (): string | undefined =>
        (child as CodingRuntimeSpawnHandle & { readonly refusal?: string }).refusal,
    };
    child.onExit((code) => {
      state.exited = true;
      for (const callback of state.exitCallbacks) callback(code);
      for (const waiter of state.waiters.splice(0)) waiter();
    });
    child.onError(() => {
      state.exited = true;
      for (const callback of state.exitCallbacks) callback(1);
      for (const waiter of state.waiters.splice(0)) waiter();
    });
    this.states.set(tree, state);
    return tree;
  }

  public signalTree(tree: RuntimeProcessTree, signal: RuntimeTreeSignal): void {
    this.childFor(tree).kill(signal === "graceful" ? "SIGTERM" : "SIGKILL");
  }

  public async waitForCompleteTreeExit(
    tree: RuntimeProcessTree,
    timeoutMs: number,
  ): Promise<boolean> {
    const state = this.stateFor(tree);
    if (state.exited) return true;
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (reaped: boolean): void => {
        if (settled) return;
        settled = true;
        resolve(reaped);
      };
      state.waiters.push(() => {
        finish(true);
      });
      this.timer.setTimer(() => {
        finish(state.exited);
      }, timeoutMs);
    });
  }

  public reconcileTreeExit(tree: RuntimeProcessTree): Promise<boolean> {
    return Promise.resolve(this.stateFor(tree).exited);
  }

  private stateFor(tree: RuntimeProcessTree): TestTreeState {
    const state = this.states.get(tree);
    if (state === undefined) throw new Error("runtime-tree-not-owned");
    return state;
  }

  private childFor(tree: RuntimeProcessTree): CodingRuntimeSpawnHandle {
    const child = (tree as RuntimeProcessTree & { child?: CodingRuntimeSpawnHandle }).child;
    if (child === undefined) throw new Error("runtime-child-not-owned");
    return child;
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function executable(root: string, name = "opencode-sidecar"): string {
  mkdirSync(root, { recursive: true });
  const path = join(root, name);
  writeFileSync(path, "#!/bin/sh\n");
  chmodSync(path, 0o755);
  return path;
}

interface FakeChild {
  readonly handle: CodingRuntimeSpawnHandle;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly kills: NodeJS.Signals[];
  exit(code?: number | null): void;
  notifyExit(code?: number | null): void;
  endStreams(): void;
  error(error: Error): void;
}

function fakeChild(): FakeChild {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const kills: NodeJS.Signals[] = [];
  let onExit: ((code: number | null) => void) | undefined;
  let onError: ((error: Error) => void) | undefined;
  return {
    stdout,
    stderr,
    kills,
    handle: {
      stdout,
      stderr,
      pid: 4242,
      kill: (signal): void => {
        kills.push(signal);
      },
      onExit: (callback): void => {
        onExit = callback;
      },
      onError: (callback): void => {
        onError = callback;
      },
    },
    exit(code = 0): void {
      this.notifyExit(code);
      this.endStreams();
    },
    notifyExit: (code = 0): void => {
      onExit?.(code);
    },
    endStreams: (): void => {
      stdout.end();
      stderr.end();
    },
    error: (error): void => {
      onError?.(error);
    },
  };
}

function launchRequest(
  workspaceRoot: string,
  managedRoot: string,
  executablePath: string,
): CodingRuntimeLaunchRequest {
  return {
    runId: "run-1988",
    treeBindingId: "c".repeat(64),
    authorityEnvelopeDigest: "d".repeat(64),
    taskRef: "issue-1988",
    adapterKind: "opencode-compatible",
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    requestedMode: "supervised-coding",
    effectiveMode: "supervised-coding",
    workspaceRoot,
    executablePath,
    managedRoot,
    gatewayUrl: "http://127.0.0.1:1983/api/coding-sidecar/gateway",
    modelProfileId: "coding-safe-openai-compatible",
    args: ["--stdio"],
    inheritedEnvAllowlist: ["PATH"],
    shutdownTimeoutMs: 5,
    startTimeoutMs: 30_000,
    confinement: TEST_QUALIFICATION,
  };
}

function governedAssistRequest(
  workspaceRoot: string,
  managedRoot: string,
  executablePath: string,
): CodingRuntimeLaunchRequest {
  return {
    ...launchRequest(workspaceRoot, managedRoot, executablePath),
    runId: "run-1991",
    taskRef: "issue-1991",
    requestedMode: "governed-assist",
    effectiveMode: "governed-assist",
  };
}

function autonomousDeliveryRequest(
  workspaceRoot: string,
  managedRoot: string,
  executablePath: string,
): CodingRuntimeLaunchRequest {
  return {
    ...launchRequest(workspaceRoot, managedRoot, executablePath),
    runId: "run-1993",
    taskRef: "issue-1993",
    requestedMode: "autonomous-delivery",
    effectiveMode: "autonomous-delivery",
  };
}

function codexRequest(
  workspaceRoot: string,
  managedRoot: string,
  executablePath: string,
): CodingRuntimeLaunchRequest {
  return {
    ...launchRequest(workspaceRoot, managedRoot, executablePath),
    adapterKind: "codex-cli",
    runtimeSource: "codex-cli-adapter",
    modelSource: "chatgpt-codex-subscription-profile",
  };
}

// A Codex start on the real native tree: `attach` either delivers the supervisor's refusal 18 or
// the helper's exit without any proof, then fails once the exit's teardown has begun. With
// `holdReap` the teardown stays open until the attach has failed (the host's real ordering).
function nativeTreeCodexHarness(options: {
  readonly refusal: boolean;
  readonly reconcileJob?: (remainingMs: number) => Promise<boolean>;
  readonly holdReap: boolean;
}): {
  readonly supervisor: RuntimeProcessSupervisor;
  readonly exitAfterLaunch: (rootCode: number | undefined) => void;
  readonly attach: () => Promise<ExpectedCodexLifecycleAttachment>;
} {
  let releaseReap: () => void = () => undefined;
  const reapGate = options.holdReap
    ? new Promise<void>((resolve) => {
        releaseReap = resolve;
      })
    : Promise.resolve();
  const controlOutput = new PassThrough();
  let helperExit: ((code: number | null) => void) | undefined;
  const helper = {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    controlInput: new PassThrough(),
    controlOutput,
    onExit: (callback: (code: number | null) => void): void => {
      helperExit = callback;
    },
    onError: (): void => undefined,
  };
  const refusal = Buffer.alloc(14);
  refusal.write("KRS1", 0, "ascii");
  refusal.writeUInt16LE(1, 4);
  refusal.writeUInt16LE(3, 6);
  refusal.writeUInt32LE(2, 8);
  refusal.writeUInt16LE(18, 12);
  const trees: NativeRuntimeTree[] = [];
  const backend: RuntimeProcessBackend = {
    identity: {
      platform: TEST_QUALIFICATION.platform,
      arch: TEST_QUALIFICATION.arch,
      backend: TEST_QUALIFICATION.backend,
    },
    spawnOwnedTree: (request) => {
      const tree = new NativeRuntimeTree(request.recoveryHandle, helper, "win32", options);
      trees.push(tree);
      return tree;
    },
    signalTree: (): void => undefined,
    waitForCompleteTreeExit: async (tree, timeoutMs) => {
      await reapGate;
      const proved =
        (await trees.find((candidate) => candidate === tree)?.waitForProof(timeoutMs)) === true;
      helper.stdout.end();
      helper.stderr.end();
      return proved;
    },
    reconcileTreeExit: () => Promise.resolve(false),
  };
  return {
    supervisor: createRuntimeProcessSupervisor({
      backend,
      qualifications: [TEST_QUALIFICATION],
      planSandbox: testSandboxPlanner,
    }),
    exitAfterLaunch: (rootCode): void => {
      const header = Buffer.from(refusal.subarray(0, 12));
      header.writeUInt16LE(1, 6);
      header.writeUInt32LE(0, 8);
      controlOutput.write(header);
      helperExit?.(0);
      if (rootCode !== undefined) {
        const reap = Buffer.concat([header, Buffer.alloc(8)]);
        reap.writeUInt16LE(2, 6);
        reap.writeUInt32LE(8, 8);
        reap.writeUInt32LE(rootCode, 12);
        controlOutput.write(reap);
      }
      controlOutput.end();
    },
    attach: (): Promise<ExpectedCodexLifecycleAttachment> => {
      if (options.refusal) controlOutput.write(refusal);
      helperExit?.(1);
      controlOutput.end();
      return new Promise((_resolve, reject) => {
        setTimeout(() => {
          reject(new Error("attach-failed"));
          releaseReap();
        }, 0);
      });
    },
  };
}

function qualifiedCodexAdapter(
  overrides: Partial<ExpectedCodexLifecycleAdapter> = {},
): ExpectedCodexLifecycleAdapter {
  return {
    qualify: (): Promise<ExpectedCodexLifecycleResult> => Promise.resolve({ ok: true }),
    inspectProfile: (): Promise<ExpectedCodexLifecycleResult> => Promise.resolve({ ok: true }),
    prepare: (request): Promise<ExpectedCodexLifecyclePrepareResult> =>
      Promise.resolve(prepareManagedCodexStateRoot(request)),
    attach: (): Promise<ExpectedCodexLifecycleAttachment> =>
      Promise.resolve({
        ok: true,
        detach: (): true => true,
      }),
    dispose: (): true => true,
    ...overrides,
  };
}

function prepareManagedCodexStateRoot(request: ExpectedCodexLifecyclePrepareRequest): {
  readonly ok: true;
  readonly stateRoot: string;
} {
  mkdirSync(request.stateRoot, { recursive: true, mode: 0o700 });
  return { ok: true, stateRoot: realpathSync(request.stateRoot) };
}

function pathWithin(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

type CodexStartupStage = "qualify" | "inspectProfile" | "prepare" | "attach";

interface HangingCodexAdapterControl {
  readonly adapter: ExpectedCodexLifecycleAdapter;
  readonly reached: Promise<void>;
  observedSignal(): AbortSignal | undefined;
  rejectLate(error: Error): void;
  resume(): void;
}

function hangingCodexAdapter(stage: CodexStartupStage): HangingCodexAdapterControl {
  let hanging = true;
  let observedSignal: AbortSignal | undefined;
  let rejectHang: ((error: Error) => void) | undefined;
  let markReached: (() => void) | undefined;
  const reached = new Promise<void>((resolve) => {
    markReached = resolve;
  });
  const hang = (signal: AbortSignal): Promise<never> => {
    observedSignal = signal;
    markReached?.();
    return new Promise<never>((_resolve, reject) => {
      rejectHang = reject;
    });
  };
  const adapter = qualifiedCodexAdapter({
    qualify: (request) =>
      stage === "qualify" && hanging ? hang(request.signal) : Promise.resolve({ ok: true }),
    inspectProfile: (request) =>
      stage === "inspectProfile" && hanging ? hang(request.signal) : Promise.resolve({ ok: true }),
    prepare: (request) =>
      stage === "prepare" && hanging
        ? hang(request.signal)
        : Promise.resolve(prepareManagedCodexStateRoot(request)),
    attach: (request) =>
      stage === "attach" && hanging
        ? hang(request.signal)
        : Promise.resolve({ ok: true, detach: (): true => true }),
  });
  return {
    adapter,
    reached,
    observedSignal: (): AbortSignal | undefined => observedSignal,
    rejectLate: (error): void => rejectHang?.(error),
    resume: (): void => {
      hanging = false;
    },
  };
}

function reapingSpawnHarness(): {
  readonly spawn: CodingRuntimeSpawnFn;
  readonly children: FakeChild[];
} {
  const children: FakeChild[] = [];
  return {
    children,
    spawn: (): CodingRuntimeSpawnHandle => {
      const child = fakeChild();
      children.push(child);
      return {
        ...child.handle,
        kill: (signal): void => {
          child.kills.push(signal);
          child.exit(0);
        },
      };
    },
  };
}

function createManagedFixture(): {
  readonly workspaceRoot: string;
  readonly managedRoot: string;
  readonly executablePath: string;
} {
  const workspaceRoot = tempDir("keiko-runtime-workspace-");
  const managedRoot = tempDir("keiko-runtime-managed-");
  return { workspaceRoot, managedRoot, executablePath: executable(managedRoot) };
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function createPortableRuntimeFixture(): {
  readonly resourceRoot: string;
  readonly executablePath: string;
  readonly verification: PortableSidecarRuntimeVerification;
} {
  const resourceRoot = tempDir("keiko-runtime-resource-");
  const payloadRootPath = "runtime/sidecars/opencode-compatible";
  const payloadRoot = join(resourceRoot, payloadRootPath);
  const executablePath = executable(payloadRoot, "opencode-sidecar");
  writeFileSync(join(payloadRoot, "LICENSE"), "approved license\n");
  writeFileSync(join(payloadRoot, "sbom.cdx.json"), '{"bomFormat":"CycloneDX"}\n');
  const executableDigest = digest("#!/bin/sh\n");
  const licenseDigest = digest("approved license\n");
  const sbomDigest = digest('{"bomFormat":"CycloneDX"}\n');
  // KEIKO-0180: use the exported canonical tree-digest formula instead of hand-restating
  // filename\0sha256\0 concatenation. If the production formula moves, this test moves with it
  // instead of the fixture drifting silently.
  const executableTreeSha256 = computePortableSidecarPayloadTreeDigest([
    { relativePath: "opencode-sidecar", sha256: executableDigest },
  ]);
  const payloadSha256 = computePortableSidecarPayloadTreeDigest([
    { relativePath: "LICENSE", sha256: licenseDigest },
    { relativePath: "opencode-sidecar", sha256: executableDigest },
    { relativePath: "sbom.cdx.json", sha256: sbomDigest },
  ]);
  return {
    resourceRoot,
    executablePath,
    verification: {
      payloadRootPath,
      executablePath: `${payloadRootPath}/opencode-sidecar`,
      shippedExecutableSha256: executableDigest,
      executableTreeSha256,
      licenseEvidencePath: `${payloadRootPath}/LICENSE`,
      licenseEvidenceSha256: licenseDigest,
      sbomEvidencePath: `${payloadRootPath}/sbom.cdx.json`,
      sbomEvidenceSha256: sbomDigest,
      protocolSchemaRawSha256: OPENCODE_SCHEMA_SHA256,
      protocolHandshakeDigest: OPEN_CODE_V2_PINNED_PROTOCOL_SURFACE_SHA256,
      protocolHandshakeAlgorithm: OPEN_CODE_V2_PROTOCOL_SURFACE_ALGORITHM,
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
        upstreamVersion: "2.2.5",
        adapterName: "keiko-coding-sidecar",
        adapterVersion: "1",
        protocolVersion: "http-sse",
        platformTarget: "windows-x64",
        payloadSha256,
        payloadSha256Prefix: payloadSha256.slice(0, 12),
        sizeBytes: 1,
        status: "verified",
      },
    },
  };
}

function createSpawnHarness(): {
  readonly spawn: CodingRuntimeSpawnFn;
  readonly children: FakeChild[];
  readonly captures: {
    readonly executable: string;
    readonly args: readonly string[];
    readonly env: Record<string, string>;
    readonly cwd: string;
  }[];
} {
  const children: FakeChild[] = [];
  const captures: {
    readonly executable: string;
    readonly args: readonly string[];
    readonly env: Record<string, string>;
    readonly cwd: string;
  }[] = [];
  const spawn: CodingRuntimeSpawnFn = (executablePath, args, env, cwd) => {
    const child = fakeChild();
    children.push(child);
    captures.push({ executable: executablePath, args, env, cwd });
    return child.handle;
  };
  return { spawn, children, captures };
}

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

interface PermissionLineInput {
  readonly requestId: string;
  readonly kind: CodingWorkbenchPermissionRequestKind;
  readonly actionClass: CodingWorkbenchActionClass;
  readonly reasonCode: string;
  readonly actionKind?: string | undefined;
  readonly scopeLabel?: string | undefined;
  readonly risk?: string | undefined;
  readonly policyReason?: string | undefined;
  readonly commandLabel?: string | undefined;
  readonly actionId?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly approvalId?: string | undefined;
  readonly approvalDigest?: string | undefined;
  readonly targetPathHash?: string | undefined;
  readonly packageDir?: string | undefined;
  readonly connectorScopes?: readonly CodingWorkbenchConnectorScope[] | undefined;
  readonly targetPath?: string | undefined;
  readonly allowedRelativePaths?: readonly string[] | undefined;
  readonly nativeAction?: { readonly permission: string; readonly resources: readonly string[] };
  readonly fileCount?: number | undefined;
  readonly addedLines?: number | undefined;
  readonly deletedLines?: number | undefined;
  readonly executable?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly passedCount?: number | undefined;
  readonly failedCount?: number | undefined;
  readonly skippedCount?: number | undefined;
  readonly scopeDigest?: string | undefined;
  readonly approvalToken?: ApprovalClaimInput | undefined;
  readonly operatorStopped?: boolean | undefined;
}

interface ApprovalClaimInput {
  readonly approvalId: string;
  readonly approvalToken: string;
}

function permissionLine(input: PermissionLineInput): string {
  return `${JSON.stringify({
    type: "permission-request",
    expiresAt: "2026-07-07T13:05:00.000Z",
    ...input,
  })}\n`;
}

function pushPermissionLine(
  requestId: string,
  approvalToken?: ApprovalClaimInput,
  operatorStopped?: boolean,
): string {
  return permissionLine({
    requestId,
    kind: "delivery-substrate",
    actionClass: "delivery-substrate",
    reasonCode: "approval-required",
    actionKind: "push",
    scopeLabel: "workspace-scope",
    risk: "high",
    policyReason: "approval-required",
    commandLabel: "push",
    ...(approvalToken === undefined ? {} : { approvalToken }),
    ...(operatorStopped === undefined ? {} : { operatorStopped }),
  });
}

describe("coding runtime manager", () => {
  it("resolves launch paths from a verified portable sidecar payload", () => {
    const managedInstallRoot = tempDir("keiko-runtime-install-");
    const sidecarRoot = join(managedInstallRoot, "runtime", "sidecars", "opencode-adapter");
    const executablePath = executable(sidecarRoot);
    const sidecar: PortableSidecarRuntimeVerification = {
      payloadRootPath: "runtime/sidecars/opencode-adapter",
      executablePath: "runtime/sidecars/opencode-adapter/opencode-sidecar",
      shippedExecutableSha256: "e".repeat(64),
      executableTreeSha256: "d".repeat(64),
      licenseEvidencePath: "runtime/sidecars/opencode-adapter/LICENSE.evidence.json",
      licenseEvidenceSha256: "a".repeat(64),
      sbomEvidencePath: "runtime/sidecars/opencode-adapter/sbom.evidence.json",
      sbomEvidenceSha256: "b".repeat(64),
      protocolSchemaRawSha256: OPENCODE_SCHEMA_SHA256,
      protocolHandshakeDigest: OPEN_CODE_V2_PINNED_PROTOCOL_SURFACE_SHA256,
      protocolHandshakeAlgorithm: OPEN_CODE_V2_PROTOCOL_SURFACE_ALGORITHM,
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
        name: "opencode-adapter",
        kind: "opencode-compatible",
        upstreamName: "opencode",
        upstreamVersion: "1.0.0",
        adapterName: "keiko-opencode-adapter",
        adapterVersion: "1.0.0",
        protocolVersion: "1",
        platformTarget: "macos-arm64",
        payloadSha256: "c".repeat(64),
        payloadSha256Prefix: "c".repeat(12),
        sizeBytes: 12,
        status: "verified",
      },
    };

    const result = resolveCodingRuntimeSidecarLaunchTarget(managedInstallRoot, sidecar, {
      target: "macos-arm64",
      platformAttested: true,
      qualificationVerified: true,
    });

    expect(result).toEqual({
      ok: true,
      target: {
        managedRoot: sidecarRoot,
        executablePath,
        runtimeName: "opencode-adapter",
        payloadSha256Prefix: "c".repeat(12),
      },
    });
  });

  it("blocks every sidecar request before supervisor spawn until #2256 provides server-owned provenance", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      portableRuntimeResolver: undefined,
    });
    expect(
      await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).toEqual({ ok: false, failureCode: "qualification-missing", retryable: false });
    expect(harness.children).toHaveLength(0);
  });

  it("binds the verification reader to the backend child and retires the launch observation on exit", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: { PATH: "/usr/bin" },
    });
    const forget = vi.fn();
    const track = vi.fn(() => forget);
    const result = await manager.start({
      ...launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      onVerificationRoot: track,
    });
    expect(result.ok).toBe(true);
    const runtime = harness.children[0];
    if (!runtime?.handle.pid) throw new Error("Missing runtime");
    expect(track).toHaveBeenCalledWith(runtime.handle.pid);
    expect(forget).not.toHaveBeenCalled();
    runtime.exit(1);
    expect(forget).toHaveBeenCalledTimes(1);
  });

  it("launches only the resolver-owned executable when the request supplies another path", async () => {
    const fixture = createManagedFixture();
    const unmanaged = executable(tempDir("keiko-runtime-unmanaged-"));
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: { PATH: "/usr/bin", CODEX_ACCESS_TOKEN: "super-secret-token" },
    });

    const result = await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, unmanaged),
    );

    expect(result).toMatchObject({ ok: true });
    expect(harness.children).toHaveLength(1);
    expect(harness.captures[0]?.executable).not.toBe(unmanaged);
    expect(JSON.stringify(result)).not.toContain(fixture.managedRoot);
    expect(JSON.stringify(result)).not.toContain(unmanaged);
  });

  it("refuses a workspace that contains the managed runtime as unqualified, before spawn (#4335)", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: { PATH: "/usr/bin" },
    });

    // The temporary directory holds the resolver-owned runtime payload, like a home folder that
    // holds a portable Keiko install.
    const result = await manager.start(
      launchRequest(realpathSync(tmpdir()), fixture.managedRoot, fixture.executablePath),
    );

    expect(result).toEqual({ ok: false, failureCode: "workspace-unqualified", retryable: false });
    expect(harness.children).toHaveLength(0);
  });

  it("keeps refusing an executable outside the managed runtime root as sidecar-unmanaged (#4335)", async () => {
    const fixture = createManagedFixture();
    const portable = createPortableRuntimeFixture();
    executable(join(portable.resourceRoot, "runtime/outside"), "opencode-sidecar");
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: { PATH: "/usr/bin" },
      portableRuntimeResolver: () => ({
        verification: {
          ...portable.verification,
          executablePath: "runtime/outside/opencode-sidecar",
        },
        resourceRoot: portable.resourceRoot,
        target: "windows-x64",
      }),
    });

    const result = await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );

    expect(result).toEqual({ ok: false, failureCode: "sidecar-unmanaged", retryable: false });
    expect(harness.children).toHaveLength(0);
  });

  it("launches a Full-access run whose mode value the host also carries under a non-secret name (#3897)", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: { PATH: "/usr/bin", KEIKO_CODING_DEPLOYMENT_CEILING: "autonomous-delivery" },
    });

    const result = await manager.start(
      autonomousDeliveryRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );

    expect(result).toMatchObject({ ok: true });
    expect(harness.captures[0]?.env).toMatchObject({ KEIKO_CODING_MODE: "autonomous-delivery" });
    expect(harness.captures[0]?.env).not.toHaveProperty("KEIKO_CODING_DEPLOYMENT_CEILING");
  });

  it("keeps host proxy, CA, OpenSSL and credential settings out of a mapped launch (#4068 W11)", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {
        PATH: "/usr/bin",
        HTTPS_PROXY: "http://user:proxy-password@proxy.example.test:8080",
        http_proxy: "http://proxy.example.test:8080",
        ALL_PROXY: "socks5://proxy.example.test:1080",
        NO_PROXY: "*",
        SSL_CERT_FILE: "/host/ca.pem",
        NODE_EXTRA_CA_CERTS: "/host/extra-ca.pem",
        OPENSSL_CONF: "/host/openssl.cnf",
        OPENSSL_MODULES: "/host/ossl-modules",
        NODE_OPTIONS: "--force-fips",
        OPENAI_API_KEY: "host-api-key-value",
        AZURE_OPENAI_API_KEY: "host-azure-key-value",
        GITHUB_TOKEN: "host-github-token-value",
      },
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );

    const spawnedEnv = harness.captures[0]?.env ?? {};
    expect(spawnedEnv.PATH).toBe("/usr/bin");
    const names = Object.keys(spawnedEnv);
    expect(names.filter((name) => !name.startsWith("KEIKO_") && name !== "PATH")).toEqual([]);
    const values = JSON.stringify(spawnedEnv);
    for (const hostValue of ["proxy-password", "proxy.example.test", "/host/", "host-api-key"]) {
      expect(values).not.toContain(hostValue);
    }
  });

  it("refuses a child env value that equals a credential-named host value (#3897)", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: { PATH: "/usr/bin", PROFILE_ACCESS_TOKEN: "coding-safe-openai-compatible" },
    });

    expect(
      await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).toEqual({ ok: false, failureCode: "env-secret-denied", retryable: false });
    expect(harness.children).toHaveLength(0);
  });

  it("fails closed when OpenCode is paired with a Codex subscription profile", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
    });
    const request: CodingRuntimeLaunchRequest = {
      ...launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      modelSource: "chatgpt-codex-subscription-profile",
    };

    const result = await manager.start(request);

    expect(result).toEqual({
      ok: false,
      failureCode: "adapter-profile-mismatch",
      retryable: false,
    });
    expect(harness.children).toHaveLength(0);
  });

  it("keeps Codex unavailable without a reviewed bundled payload and never falls back globally", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
    });

    await expect(
      Promise.resolve(
        manager.start({
          ...launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
          adapterKind: "codex-cli",
          runtimeSource: "codex-cli-adapter",
          modelSource: "chatgpt-codex-subscription-profile",
        }),
      ),
    ).resolves.toEqual({ ok: false, failureCode: "redistribution-unapproved", retryable: false });
    expect(harness.children).toHaveLength(0);
  });

  it("does not spawn Codex when an injected adapter does not explicitly qualify its profile", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createCodexTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(harness.spawn),
      codexLifecycleAdapter: qualifiedCodexAdapter({
        inspectProfile: (): Promise<ExpectedCodexLifecycleResult> => Promise.resolve({ ok: false }),
      }),
    });

    await expect(
      Promise.resolve(
        manager.start(
          codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        ),
      ),
    ).resolves.toEqual({ ok: false, failureCode: "redistribution-unapproved", retryable: false });
    expect(harness.children).toHaveLength(0);
  });

  it("does not spawn Codex when an injected adapter is not qualified", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createCodexTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(harness.spawn),
      codexLifecycleAdapter: qualifiedCodexAdapter({
        qualify: (): Promise<ExpectedCodexLifecycleResult> => Promise.resolve({ ok: false }),
      }),
    });

    await expect(
      Promise.resolve(
        manager.start(
          codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        ),
      ),
    ).resolves.toEqual({ ok: false, failureCode: "redistribution-unapproved", retryable: false });
    expect(harness.children).toHaveLength(0);
  });

  it("does not treat legacy static booleans as Codex runtime or profile qualification", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const staticOnlyAdapter = {
      qualified: true,
      profileUsable: true,
      prepare: (
        request: ExpectedCodexLifecyclePrepareRequest,
      ): Promise<ExpectedCodexLifecyclePrepareResult> =>
        Promise.resolve(prepareManagedCodexStateRoot(request)),
      attach: (): Promise<ExpectedCodexLifecycleAttachment> =>
        Promise.resolve({
          ok: true,
          detach: (): true => true,
        }),
      dispose: (): true => true,
    } as unknown as ExpectedCodexLifecycleAdapter;
    const manager = createCodexTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(harness.spawn),
      codexLifecycleAdapter: staticOnlyAdapter,
    });

    await expect(
      Promise.resolve(
        manager.start(
          codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        ),
      ),
    ).resolves.toEqual({ ok: false, failureCode: "redistribution-unapproved", retryable: false });
    expect(harness.children).toHaveLength(0);
  });

  it.each(["missing", "outside", "symlink-escaped"] as const)(
    "rejects a %s prepared Codex state root before spawn",
    async (scenario) => {
      const fixture = createManagedFixture();
      const harness = createSpawnHarness();
      const manager = createCodexTestCodingRuntimeManager({
        processEnv: {},
        supervisor: testSupervisor(harness.spawn),
        codexLifecycleAdapter: qualifiedCodexAdapter({
          prepare: (
            request: ExpectedCodexLifecyclePrepareRequest,
          ): Promise<ExpectedCodexLifecyclePrepareResult> => {
            if (scenario === "missing")
              return Promise.resolve({ ok: true, stateRoot: request.stateRoot });
            const outside = tempDir("keiko-codex-state-outside-");
            if (scenario === "outside") {
              return Promise.resolve({ ok: true, stateRoot: realpathSync(outside) });
            }
            mkdirSync(dirname(request.stateRoot), { recursive: true });
            // Directory junctions exercise the same realpath escape on Windows without requiring
            // Developer Mode or SeCreateSymbolicLinkPrivilege.
            symlinkSync(
              outside,
              request.stateRoot,
              process.platform === "win32" ? "junction" : "dir",
            );
            return Promise.resolve({ ok: true, stateRoot: realpathSync(request.stateRoot) });
          },
        }),
      });

      await expect(
        Promise.resolve(
          manager.start(
            codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
          ),
        ),
      ).resolves.toEqual({ ok: false, failureCode: "runtime-state-unavailable", retryable: false });
      expect(harness.children).toHaveLength(0);
      expect(manager.health()).toEqual({ status: "stopped" });
    },
  );

  it.each(["missing", "credentialed-proxy", "unverified"] as const)(
    "does not spawn Codex without a reviewed %s egress qualification",
    async (scenario) => {
      const fixture = createManagedFixture();
      const harness = createSpawnHarness();
      const qualification = egressQualificationFor(scenario);
      const manager = createCodexTestCodingRuntimeManager({
        processEnv: {},
        supervisor: testSupervisor(harness.spawn),
        codexLifecycleAdapter: qualifiedCodexAdapter(),
        qualifyCodexEgress: qualification,
      });

      await expect(
        Promise.resolve(
          manager.start(
            codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
          ),
        ),
      ).resolves.toEqual({ ok: false, failureCode: "egress-unqualified", retryable: false });
      expect(harness.children).toHaveLength(0);
    },
  );

  it("rejects a malformed direct-egress receipt before supervisor spawn", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createCodexTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(harness.spawn),
      codexLifecycleAdapter: qualifiedCodexAdapter(),
      qualifyCodexEgress: () =>
        ({ verified: true, receipt: "reviewed-receipt", directEgress: "bypass" }) as unknown as {
          readonly verified: boolean;
          readonly receipt: string;
          readonly directEgress: "disabled" | "approved";
        },
    });

    await expect(
      manager.start(
        codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).resolves.toEqual({ ok: false, failureCode: "egress-unqualified", retryable: false });
    expect(harness.children).toHaveLength(0);
  });

  it("lets only a qualified Codex adapter prepare and attach to the supervisor-owned tree", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const inheritedState = tempDir("keiko-global-codex-state-");
    const localSecretRoot = tempDir("keiko-codex-server-secret-");
    let preparedStateRoot: string | undefined;
    let spawnedEnv: Record<string, string> | undefined;
    let preparedRequest: ExpectedCodexLifecyclePrepareRequest | undefined;
    let attachedRequest: ExpectedCodexLifecycleAttachRequest | undefined;
    const prepare = vi.fn(
      (
        request: ExpectedCodexLifecyclePrepareRequest,
      ): Promise<ExpectedCodexLifecyclePrepareResult> => {
        preparedRequest = request;
        const prepared = prepareManagedCodexStateRoot(request);
        preparedStateRoot = prepared.stateRoot;
        return Promise.resolve(prepared);
      },
    );
    const attach = vi.fn(
      (request: ExpectedCodexLifecycleAttachRequest): Promise<ExpectedCodexLifecycleAttachment> => {
        attachedRequest = request;
        const { tree } = request;
        const consumeProtocol = (): void => undefined;
        tree.stdout.on("data", consumeProtocol);
        return Promise.resolve({
          ok: true,
          detach: (): true => {
            tree.stdout.off("data", consumeProtocol);
            return true;
          },
        });
      },
    );
    const manager = createCodexTestCodingRuntimeManager({
      processEnv: {
        PATH: "/global/bin",
        CODEX_HOME: join(inheritedState, "codex-home"),
        HOME: join(inheritedState, "home"),
        USERPROFILE: join(inheritedState, "user-profile"),
        XDG_CONFIG_HOME: join(inheritedState, "xdg-config"),
        XDG_DATA_HOME: join(inheritedState, "xdg-data"),
        XDG_CACHE_HOME: join(inheritedState, "xdg-cache"),
        TMPDIR: join(inheritedState, "tmpdir"),
        TEMP: join(inheritedState, "temp"),
        TMP: join(inheritedState, "tmp"),
        HTTPS_PROXY: "https://inherited-proxy.example.test",
        SSL_CERT_FILE: join(inheritedState, "ca.pem"),
      },
      supervisor: testSupervisor((_executable, _args, env) => {
        spawnedEnv = env;
        return child.handle;
      }),
      onRuntimeEvent: (event): void => {
        events.push(event);
      },
      codexLifecycleAdapter: qualifiedCodexAdapter({ prepare, attach }),
      codexLocalSecretRoot: localSecretRoot,
    });

    await expect(
      Promise.resolve(
        manager.start({
          ...codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
          inheritedEnvAllowlist: ["PATH", "HTTPS_PROXY", "SSL_CERT_FILE", ...CODEX_STATE_ENV_NAMES],
        }),
      ),
    ).resolves.toEqual({ ok: true, runId: "run-1988", status: "ready" });
    assertQualifiedCodexLaunch({
      preparedRequest,
      attachedRequest,
      preparedStateRoot,
      spawnedEnv,
      localSecretRoot,
      managedRoot: fixture.managedRoot,
      inheritedState,
      child,
    });

    child.stdout.write(pushPermissionLine("codex-stdout-must-not-use-sidecar-parser"));
    await settle();
    expect(events.some((event) => event.kind === "permission-requested")).toBe(false);
  });

  it("spawns the resolver-owned dedicated Codex app-server payload with an exact empty argv", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createCodexTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(harness.spawn),
      codexLifecycleAdapter: qualifiedCodexAdapter(),
    });

    await expect(
      Promise.resolve(
        manager.start({
          ...codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
          args: ["app-server", "--caller-supplied-codex-argument"],
        }),
      ),
    ).resolves.toEqual({ ok: true, runId: "run-1988", status: "ready" });
    expect(harness.captures).toHaveLength(1);
    expect(harness.captures[0]).toMatchObject({
      executable: realpathSync(fixture.executablePath),
      args: [],
    });
  });

  it("redacts Codex attach failures and reaps the whole supervisor-owned tree", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const manager = createCodexTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(() => ({
        ...child.handle,
        kill: (signal): void => {
          child.kills.push(signal);
          child.exit(0);
        },
      })),
      onRuntimeEvent: (event): void => {
        events.push(event);
      },
      codexLifecycleAdapter: qualifiedCodexAdapter({
        attach: (): Promise<ExpectedCodexLifecycleAttachment> =>
          Promise.reject(new Error("credential=must-not-escape")),
      }),
    });

    const result = await manager.start(
      codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );

    expect(result).toEqual({
      ok: false,
      failureCode: "protocol-schema-mismatch",
      retryable: false,
    });
    expect(child.kills).toEqual(["SIGTERM"]);
    expect(manager.health()).toEqual({ status: "stopped" });
    expect(JSON.stringify({ result, events })).not.toContain("credential=must-not-escape");
  });

  it.each(
    (["qualify", "inspectProfile", "prepare", "attach"] as const).flatMap((stage) => [
      [stage, "abort"],
      [stage, "timeout"],
    ]) as readonly (readonly [CodexStartupStage, "abort" | "timeout"])[],
  )(
    "cancels a hanging Codex %s step on %s without leaking content or its slot",
    async (stage, mode) => {
      if (mode === "timeout") vi.useFakeTimers();
      try {
        const fixture = createManagedFixture();
        const harness = reapingSpawnHarness();
        const control = hangingCodexAdapter(stage);
        const controller = new AbortController();
        const events: CodingWorkbenchRuntimeEvent[] = [];
        const manager = createCodexTestCodingRuntimeManager({
          processEnv: {},
          supervisor: testSupervisor(harness.spawn),
          onRuntimeEvent: (event): void => {
            events.push(event);
          },
          codexLifecycleAdapter: control.adapter,
        });
        const request = {
          ...codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
          startTimeoutMs: 25,
          signal: controller.signal,
        };

        const starting = Promise.resolve(manager.start(request));
        await control.reached;
        if (mode === "abort") controller.abort();
        else await vi.advanceTimersByTimeAsync(25);

        const expectedCode = mode === "abort" ? "start-aborted" : "start-timeout";
        const result = await starting;
        expect(result).toEqual({ ok: false, failureCode: expectedCode, retryable: true });
        expect(control.observedSignal()?.aborted).toBe(true);
        expect(manager.health()).toEqual({ status: "stopped" });
        expect(harness.children).toHaveLength(stage === "attach" ? 1 : 0);
        if (stage === "attach") expect(harness.children[0]?.kills).toEqual(["SIGTERM"]);

        control.rejectLate(new Error("credential=hanging-stage-must-not-escape"));
        await Promise.resolve();
        expect(JSON.stringify({ result, events })).not.toContain("hanging-stage-must-not-escape");

        control.resume();
        await expect(manager.start({ ...request, signal: undefined })).resolves.toEqual({
          ok: true,
          runId: "run-1988",
          status: "ready",
        });
        await expect(manager.stop("run-1988")).resolves.toEqual({ ok: true, status: "stopped" });
      } finally {
        if (mode === "timeout") vi.useRealTimers();
      }
    },
  );

  it("orders Codex stop authority barriers before detach and whole-tree reap, then disposes", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const order: string[] = [];
    const approvals = createInMemorySupervisedCodingApprovalStore();
    const approvalStore = {
      ...approvals,
      invalidateRun: (runId: string): void => {
        order.push(`invalidate:${runId}`);
        approvals.invalidateRun(runId);
      },
    };
    const manager = createCodexTestCodingRuntimeManager({
      processEnv: {},
      approvalStore,
      supervisor: testSupervisor(
        () => ({
          ...child.handle,
          kill: (signal): void => {
            order.push(`signal:${signal}`);
            child.kills.push(signal);
            if (signal === "SIGKILL") child.exit(0);
          },
        }),
        { setTimer: (callback): unknown => (callback(), undefined) },
      ),
      revokeRuntime: (runId): true => {
        order.push(`revoke:${runId}`);
        return true;
      },
      abortInFlightActions: (runId): true => {
        order.push(`abort:${runId}`);
        return true;
      },
      releaseRuntimeAfterReap: (runId): true => {
        order.push(`release:${runId}`);
        return true;
      },
      codexLifecycleAdapter: qualifiedCodexAdapter({
        attach: (): Promise<ExpectedCodexLifecycleAttachment> =>
          Promise.resolve({
            ok: true,
            detach: (): true => {
              order.push("detach:run-1988");
              return true;
            },
          }),
        dispose: (runId): true => {
          order.push(`dispose:${runId}`);
          return true;
        },
      }),
    });

    await expect(
      Promise.resolve(
        manager.start(
          codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        ),
      ),
    ).resolves.toEqual({ ok: true, runId: "run-1988", status: "ready" });
    await expect(manager.stop("run-1988")).resolves.toEqual({ ok: true, status: "stopped" });
    expect(order).toEqual([
      "revoke:run-1988",
      "invalidate:run-1988",
      "abort:run-1988",
      "detach:run-1988",
      "signal:SIGTERM",
      "signal:SIGKILL",
      "dispose:run-1988",
      "release:run-1988",
    ]);
  });

  it.each(["codex-dispose", "authority-release"])(
    "keeps the stop result and the slot reserved after a failed %s that follows the reap",
    async (stage) => {
      const fixture = createManagedFixture();
      const child = fakeChild();
      const record = vi.fn();
      const fail = (): never => {
        throw new TypeError("private-cleanup-body");
      };
      const release = vi.fn(() => (stage === "authority-release" ? fail() : true));
      const manager = createCodexTestCodingRuntimeManager({
        processEnv: {},
        diagnostics: { record },
        supervisor: testSupervisor(() => ({
          ...child.handle,
          kill: (): void => {
            child.exit(0);
          },
        })),
        codexLifecycleAdapter: qualifiedCodexAdapter({
          dispose: (): true => (stage === "codex-dispose" ? fail() : true),
        }),
        releaseRuntimeAfterReap: release,
      });
      await manager.start(
        codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      );
      await expect(manager.stop("run-1988")).resolves.toEqual({ ok: true, status: "stopped" });
      expect(release).toHaveBeenCalledTimes(stage === "codex-dispose" ? 0 : 1);
      expect(manager.health()).toEqual({
        status: "stopping",
        activeRunId: "run-1988",
        cleanupPending: true,
      });
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({
          source: `coding-runtime.${stage}`,
          correlationId: "run-1988",
          errorClass: "TypeError",
        }),
      );
      expect(JSON.stringify(record.mock.calls)).not.toContain("private-cleanup-body");
    },
  );

  it("retains the Codex slot for recovery when complete-tree reap is unproven", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const dispose = vi.fn(() => true);
    const manager = createCodexTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(() => child.handle, {
        setTimer: (callback): unknown => (callback(), undefined),
      }),
      codexLifecycleAdapter: qualifiedCodexAdapter({ dispose }),
    });

    await expect(
      Promise.resolve(
        manager.start(
          codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        ),
      ),
    ).resolves.toEqual({ ok: true, runId: "run-1988", status: "ready" });
    await expect(manager.stop("run-1988")).resolves.toEqual({
      ok: false,
      failureCode: "runtime-reap-unproven",
      retryable: false,
    });
    expect(child.kills).toEqual(["SIGTERM", "SIGKILL"]);
    expect(dispose).not.toHaveBeenCalled();
    expect(manager.health()).toMatchObject({
      status: "recovery-required",
      activeRunId: "run-1988",
    });
    expect(
      await manager.start(
        codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).toEqual({ ok: false, failureCode: "runtime-already-running", retryable: true });
  });

  it("preserves the existing OpenCode path when no Codex lifecycle adapter is injected", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createCodexTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(harness.spawn),
    });

    expect(
      await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).toEqual({ ok: true, runId: "run-1988", status: "ready" });
    expect(harness.children).toHaveLength(1);
  });

  it("rejects a tampered resolver-owned executable immediately before spawn", async () => {
    const fixture = createManagedFixture();
    const portable = createPortableRuntimeFixture();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      portableRuntimeResolver: () => ({
        verification: portable.verification,
        resourceRoot: portable.resourceRoot,
        target: "windows-x64",
      }),
    });
    writeFileSync(portable.executablePath, "tampered executable\n");

    expect(
      await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).toEqual({
      ok: false,
      failureCode: "archive-digest-mismatch",
      retryable: false,
    });
    expect(harness.children).toHaveLength(0);
  });

  it("rejects a stale shipped executable digest immediately before spawn", async () => {
    const fixture = createManagedFixture();
    const portable = createPortableRuntimeFixture();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      portableRuntimeResolver: () => ({
        verification: {
          ...portable.verification,
          shippedExecutableSha256: "9".repeat(64),
        },
        resourceRoot: portable.resourceRoot,
        target: "windows-x64",
      }),
    });

    expect(
      await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).toEqual({
      ok: false,
      failureCode: "executable-tree-digest-mismatch",
      retryable: false,
    });
    expect(harness.children).toHaveLength(0);
  });

  it("rejects a tampered resolver-owned payload immediately before spawn", async () => {
    const fixture = createManagedFixture();
    const portable = createPortableRuntimeFixture();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      portableRuntimeResolver: () => ({
        verification: portable.verification,
        resourceRoot: portable.resourceRoot,
        target: "windows-x64",
      }),
    });
    writeFileSync(
      join(portable.resourceRoot, portable.verification.licenseEvidencePath),
      "tampered\n",
    );

    expect(
      await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).toEqual({ ok: false, failureCode: "archive-digest-mismatch", retryable: false });
    expect(harness.children).toHaveLength(0);
  });

  // ADR-0163 D9: the packaged evaluation lane is the second admission policy that honestly claims
  // no platform signature and no supervisor qualification. It shares the ONE parameterized
  // evaluator with the dev lane — a third hand-written check list would guarantee drift between
  // the discovery-time and launch-time gates.
  describe("evaluation-lane admission launch gate", () => {
    function evaluationManager(
      portable: ReturnType<typeof createPortableRuntimeFixture>,
      harness: ReturnType<typeof createSpawnHarness>,
      availabilityOverrides: Partial<
        ReturnType<typeof createPortableRuntimeFixture>["verification"]["availability"]
      > = {},
    ): CodingRuntimeManager {
      return createTestCodingRuntimeManager({
        supervisor: testSupervisor(harness.spawn),
        processEnv: {},
        portableRuntimeResolver: () => ({
          verification: {
            ...portable.verification,
            availability: {
              ...portable.verification.availability,
              signatureVerified: false,
              qualificationVerified: false,
              ...availabilityOverrides,
            },
          },
          resourceRoot: portable.resourceRoot,
          target: "windows-x64",
          admission: "functional-evaluation-lane",
        }),
      });
    }

    it("admits an honestly unqualified evaluation record whose disk facts verify", async () => {
      const fixture = createManagedFixture();
      const portable = createPortableRuntimeFixture();
      const harness = createSpawnHarness();
      expect(
        await evaluationManager(portable, harness).start(
          launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        ),
      ).toEqual({ ok: true, runId: "run-1988", status: "ready" });
      expect(harness.children).toHaveLength(1);
    });

    it.each([
      ["the sidecar payload", "archive-digest-mismatch"],
      ["only the executable", "archive-digest-mismatch"],
    ] as const)(
      "keeps the discovery-to-launch tamper window fail-closed when %s drifts",
      async (scenario, failureCode) => {
        const fixture = createManagedFixture();
        const portable = createPortableRuntimeFixture();
        const harness = createSpawnHarness();
        const manager = evaluationManager(portable, harness);
        if (scenario === "only the executable") {
          writeFileSync(portable.executablePath, "tampered executable\n");
        } else {
          writeFileSync(
            join(portable.resourceRoot, portable.verification.licenseEvidencePath),
            "tampered\n",
          );
        }
        expect(
          await manager.start(
            launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
          ),
        ).toEqual({ ok: false, failureCode, retryable: false });
        expect(harness.children).toHaveLength(0);
      },
    );

    it("re-asserts every stored check inside the evaluation admission domain", async () => {
      const fixture = createManagedFixture();
      for (const { overrides, failureCode } of [
        { overrides: { redistributionApproved: false }, failureCode: "redistribution-unapproved" },
        { overrides: { runtimeVersionVerified: false }, failureCode: "runtime-version-mismatch" },
        { overrides: { protocolSchemaVerified: false }, failureCode: "protocol-schema-mismatch" },
      ] as const) {
        const portable = createPortableRuntimeFixture();
        const harness = createSpawnHarness();
        expect(
          await evaluationManager(portable, harness, overrides).start(
            launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
          ),
        ).toEqual({ ok: false, failureCode, retryable: false });
        expect(harness.children).toHaveLength(0);
      }
    });
  });

  // #2475 / ADR-0140: the launch-time availability re-check asserts exactly the checks the
  // record's admission policy performed. A dev-lane record never claims platform signature or
  // supervisor qualification; a record without an admission marker keeps the full packaged set.
  describe("dev-lane admission launch gate", () => {
    function devLaneManager(
      portable: ReturnType<typeof createPortableRuntimeFixture>,
      harness: ReturnType<typeof createSpawnHarness>,
      availabilityOverrides: Partial<
        ReturnType<typeof createPortableRuntimeFixture>["verification"]["availability"]
      > = {},
    ): CodingRuntimeManager {
      return createTestCodingRuntimeManager({
        supervisor: testSupervisor(harness.spawn),
        processEnv: {},
        portableRuntimeResolver: () => ({
          verification: {
            ...portable.verification,
            availability: {
              ...portable.verification.availability,
              signatureVerified: false,
              qualificationVerified: false,
              ...availabilityOverrides,
            },
          },
          resourceRoot: portable.resourceRoot,
          target: "windows-x64",
          admission: "functional-dev-lane",
        }),
      });
    }

    it("admits an honestly unqualified dev-lane record whose disk facts verify", async () => {
      const fixture = createManagedFixture();
      const portable = createPortableRuntimeFixture();
      const harness = createSpawnHarness();
      const manager = devLaneManager(portable, harness);
      expect(
        await manager.start(
          launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        ),
      ).toEqual({ ok: true, runId: "run-1988", status: "ready" });
      expect(harness.children).toHaveLength(1);
    });

    it("keeps the discovery-to-launch tamper window fail-closed for dev-lane records", async () => {
      const fixture = createManagedFixture();
      const portable = createPortableRuntimeFixture();
      const harness = createSpawnHarness();
      const manager = devLaneManager(portable, harness);
      writeFileSync(portable.executablePath, "tampered executable\n");
      expect(
        await manager.start(
          launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        ),
      ).toEqual({ ok: false, failureCode: "archive-digest-mismatch", retryable: false });
      expect(harness.children).toHaveLength(0);
    });

    it("re-asserts every stored check inside the dev-lane admission domain", async () => {
      const fixture = createManagedFixture();
      const cases = [
        { overrides: { redistributionApproved: false }, failureCode: "redistribution-unapproved" },
        { overrides: { runtimeVersionVerified: false }, failureCode: "runtime-version-mismatch" },
        { overrides: { protocolSchemaVerified: false }, failureCode: "protocol-schema-mismatch" },
      ] as const;
      for (const { overrides, failureCode } of cases) {
        const portable = createPortableRuntimeFixture();
        const harness = createSpawnHarness();
        const manager = devLaneManager(portable, harness, overrides);
        expect(
          await manager.start(
            launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
          ),
        ).toEqual({ ok: false, failureCode, retryable: false });
        expect(harness.children).toHaveLength(0);
      }
    });

    it("keeps requiring the full packaged evidence set without a dev-lane admission", async () => {
      const fixture = createManagedFixture();
      const portable = createPortableRuntimeFixture();
      const harness = createSpawnHarness();
      const manager = createTestCodingRuntimeManager({
        supervisor: testSupervisor(harness.spawn),
        processEnv: {},
        portableRuntimeResolver: () => ({
          verification: {
            ...portable.verification,
            availability: {
              ...portable.verification.availability,
              signatureVerified: false,
            },
          },
          resourceRoot: portable.resourceRoot,
          target: "windows-x64",
        }),
      });
      expect(
        await manager.start(
          launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        ),
      ).toEqual({ ok: false, failureCode: "signature-unverified", retryable: false });
      expect(harness.children).toHaveLength(0);
    });
  });

  // A run must not be able to write to its own runtime. A checkout selected as its own workspace does
  // this, because the dev lane stages the runtime inside it. Only this cause of an unmanaged runtime
  // has something the operator can do about it, so the two are told apart. The managed root is the
  // verified payload's, never the request's, so these cases place the workspace around that payload.
  it.each([
    ["below the workspace", (resourceRoot: string): string => resourceRoot],
    [
      "at the workspace itself",
      (resourceRoot: string, payloadRootPath: string): string =>
        join(resourceRoot, payloadRootPath),
    ],
  ])("refuses a managed root %s before anything spawns", async (_label, workspaceOf) => {
    const { resourceRoot, verification, executablePath } = createPortableRuntimeFixture();
    const workspaceRoot = workspaceOf(resourceRoot, verification.payloadRootPath);
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: { PATH: "/usr/bin" },
      portableRuntimeResolver: () => ({ verification, resourceRoot, target: "windows-x64" }),
    });

    expect(
      await manager.start(launchRequest(workspaceRoot, resourceRoot, executablePath)),
    ).toMatchObject({ ok: false, failureCode: "workspace-unqualified", retryable: false });
    expect(harness.captures).toHaveLength(0);
  });

  it("keeps an executable outside its managed root a refusal of its own", async () => {
    const { resourceRoot, verification, executablePath } = createPortableRuntimeFixture();
    executable(join(resourceRoot, "runtime", "outside"));
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: { PATH: "/usr/bin" },
      portableRuntimeResolver: () => ({
        verification: { ...verification, executablePath: "runtime/outside/opencode-sidecar" },
        resourceRoot,
        target: "windows-x64",
      }),
    });

    expect(
      await manager.start(
        launchRequest(tempDir("keiko-runtime-workspace-"), resourceRoot, executablePath),
      ),
    ).toMatchObject({ ok: false, failureCode: "sidecar-unmanaged", retryable: false });
    expect(harness.captures).toHaveLength(0);
  });

  it("starts a managed sidecar with only allowlisted inherited env and runtime projection", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const onSandboxAttestation = vi.fn();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      onSandboxAttestation,
      processEnv: {
        PATH: "/usr/bin",
        OPENAI_API_KEY: "provider-secret-key",
        CODEX_ACCESS_TOKEN: "subscription-secret-token",
      },
    });

    const result = await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );

    expect(result).toMatchObject({ ok: true, runId: "run-1988", status: "ready" });
    expect(manager.health()).toMatchObject({ status: "ready", activeRunId: "run-1988" });
    expect(harness.captures).toHaveLength(1);
    expect(harness.captures[0]?.env).toMatchObject({
      PATH: "/usr/bin",
      KEIKO_CODING_RUN_ID: "run-1988",
      KEIKO_CODING_TASK_REF: "issue-1988",
      KEIKO_CODING_ADAPTER_KIND: "opencode-compatible",
      KEIKO_CODING_RUNTIME_SOURCE: "keiko-sidecar",
      KEIKO_CODING_MODEL_SOURCE: "keiko-model-gateway",
      KEIKO_CODING_MODE: "supervised-coding",
      KEIKO_CODING_WORKSPACE_ROOT: fixture.workspaceRoot,
      KEIKO_MODEL_GATEWAY_URL: "http://127.0.0.1:1983/api/coding-sidecar/gateway",
      KEIKO_MODEL_PROFILE_ID: "coding-safe-openai-compatible",
    });
    expect(Object.values(harness.captures[0]?.env ?? {})).not.toContain("provider-secret-key");
    expect(Object.values(harness.captures[0]?.env ?? {})).not.toContain(
      "subscription-secret-token",
    );
    expect(onSandboxAttestation).toHaveBeenCalledWith(
      "run-1988",
      expect.objectContaining({
        backend: "container-docker",
        runtimeSource: "keiko-sidecar",
        modelSource: "keiko-model-gateway",
        authorityEnvelopeDigest: "d".repeat(64),
      }),
    );
  });

  it("reaps the launched tree when recording its process protection fails", async () => {
    const fixture = createManagedFixture();
    const harness = reapingSpawnHarness();
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const manager = createTestCodingRuntimeManager({
      supervisor: testAsyncSupervisor(
        harness.spawn,
        () => Promise.resolve(),
        testWindowsStartupSandbox,
        true,
      ),
      processEnv: {},
      diagnostics,
    });
    const result = await manager.start({
      ...launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      onProcessGuardUnavailable: (): never => {
        throw new Error("private marker failure");
      },
    });
    expect(result).toMatchObject({ ok: false, failureCode: "runtime-egress-unenforceable" });
    expect(harness.children[0]?.kills).toEqual(["SIGTERM"]);
    expect(manager.health()).toEqual({ status: "stopped" });
    expect(diagnostics.record).toHaveBeenCalledWith(
      expect.objectContaining({
        correlationId: "run-1988",
        operation: "coding-runtime.readiness.failed",
        code: "sandbox-attestation-observer",
      }),
    );
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain("private marker failure");
  });

  it("reaps the sandbox tree when attestation evidence cannot be recorded", async () => {
    const fixture = createManagedFixture();
    const harness = reapingSpawnHarness();
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const privateFailureBody = "evidence-store-unavailable";
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      diagnostics,
      now: () => Date.parse("2026-07-07T13:00:00.000Z"),
      onSandboxAttestation: (): never => {
        throw new TypeError(privateFailureBody);
      },
    });

    await expect(
      manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).resolves.toEqual({
      ok: false,
      failureCode: "runtime-egress-unenforceable",
      retryable: false,
    });
    expect(harness.children[0]?.kills).toEqual(["SIGTERM"]);
    expect(manager.health()).toEqual({ status: "stopped" });
    expect(diagnostics.record).toHaveBeenCalledWith(
      expect.objectContaining({
        correlationId: "run-1988",
        timestamp: "2026-07-07T13:00:00.000Z",
        operation: "coding-runtime.readiness.failed",
        source: "coding-runtime-manager.sandbox-attestation",
        errorClass: "TypeError",
        message: "runtime-start-failed",
        code: "sandbox-attestation-observer",
      }),
    );
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain(privateFailureBody);
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain(fixture.workspaceRoot);
  });

  it("emits a content-free diagnostic when a runtime event fails validation", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      now: () => Date.parse("2026-07-07T13:00:00.000Z"),
      nowIso: () => "not-an-iso-instant",
      diagnostics,
      onRuntimeEvent: (event) => {
        events.push(event);
      },
    });

    const result = await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );

    expect(result).toMatchObject({ ok: true, runId: "run-1988", status: "ready" });
    expect(events).toHaveLength(0);
    expect(diagnostics.record).toHaveBeenCalledWith(
      expect.objectContaining({
        correlationId: "run-1988",
        timestamp: "2026-07-07T13:00:00.000Z",
        operation: "coding-runtime.emit",
        source: "coding-runtime-manager.emit",
        errorClass: "InvalidRuntimeEvent",
        message: "runtime-event-invalid",
        code: "runtime-started",
      }),
    );
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain(fixture.workspaceRoot);
  });

  // 0.3.0 release audit: an unexpected runtime exit collapsed the exit status to zero/non-zero and
  // discarded the numeric code. The run surfaces only the opaque `runtime-failed` failure code and
  // stderr is drained count-only, so nothing anywhere told an operator WHY the runtime died. The
  // code is a bounded number, not content, and belongs on the redacted diagnostic channel keyed by
  // the run's correlation id.
  it.each([
    [9, "9"],
    [0, "0"],
    [null, "signal"],
  ] as const)("records runtime exit code %s in an operator diagnostic", async (code, exitCode) => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      diagnostics,
      now: () => Date.parse("2026-07-07T13:00:00.000Z"),
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    harness.children[0]?.exit(code);
    await settle();

    expect(diagnostics.record).toHaveBeenCalledWith(
      expect.objectContaining({
        correlationId: "run-1988",
        timestamp: "2026-07-07T13:00:00.000Z",
        operation: "coding-runtime.exit",
        source: "coding-runtime-manager.exit",
        errorClass: "RuntimeUnexpectedExit",
        message: "runtime-exit-code",
        code: exitCode,
      }),
    );
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain(fixture.workspaceRoot);
  });

  it.each([
    [undefined, "signalled", null, "failure-redacted"],
    [0, "succeeded", 0, "runtime-stopped"],
    [9, "failed", 9, "failure-redacted"],
  ] as const)(
    "distinguishes Windows cleanup from the original root receipt %s",
    async (root, status, exitCode, kind) => {
      const fixture = createManagedFixture();
      const reconcileJob = vi.fn(() => Promise.resolve(true));
      const harness = nativeTreeCodexHarness({ refusal: false, holdReap: false, reconcileJob });
      const events: CodingWorkbenchRuntimeEvent[] = [];
      const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
      const manager = createTestCodingRuntimeManager({
        diagnostics,
        supervisor: harness.supervisor,
        processEnv: {},
        onRuntimeEvent: (event): void => void events.push(event),
      });
      const request = launchRequest(
        fixture.workspaceRoot,
        fixture.managedRoot,
        fixture.executablePath,
      );
      expect(await manager.start(request)).toMatchObject({ ok: true });
      harness.exitAfterLaunch(root);
      await settle();
      expect(reconcileJob).toHaveBeenCalledTimes(root === undefined ? 1 : 0);
      expect(manager.result("run-1988")).toMatchObject({ status, exitCode });
      const exits = diagnostics.record.mock.calls
        .map(([line]) => line)
        .filter((line) => line.operation === "coding-runtime.exit");
      expect(exits).toEqual([
        expect.objectContaining({
          correlationId: "run-1988",
          code: exitCode === null ? "signal" : String(exitCode),
        }),
      ]);
      expect(events.at(-1)).toMatchObject({ kind });
    },
  );

  // #3593: a sidecar that dies mid-run with a non-zero exit is one closed failure event, never a
  // blank transcript, and its exit line carries the Keiko-code frames of the site that observed it.
  it("reports a non-zero sidecar exit as one failure event and one framed exit line", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      diagnostics,
      onRuntimeEvent: (event) => {
        events.push(event);
      },
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    const beforeExit = events.length;
    harness.children[0]?.exit(1);
    await settle();

    expect(events.slice(beforeExit)).toEqual([
      expect.objectContaining({
        runId: "run-1988",
        kind: "failure-redacted",
        failureCode: "failure-redacted",
        failureSummary: "runtime-failed",
      }),
    ]);
    const exitLines = diagnostics.record.mock.calls
      .map(([record]) => record)
      .filter((record) => record.operation === "coding-runtime.exit");
    expect(exitLines).toEqual([expect.objectContaining({ correlationId: "run-1988", code: "1" })]);
    expect(exitLines[0]?.frames?.[0]).toMatch(
      /^packages\/keiko-server\/(?:dist|src)\/coding-runtime\/codingRuntimeManager\.(?:js|ts):\d+:\d+$/u,
    );
    expect(JSON.stringify(exitLines)).not.toContain(fixture.workspaceRoot);
  });

  it("projects bounded body-free summaries for hostile stdout, stderr and non-zero exit", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      diagnostics,
    });
    const stdout = "hostile-stdout-secret\n";
    const stderr = "hostile-stderr-secret\n";

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    harness.children[0]?.stdout.write(stdout);
    harness.children[0]?.stderr.write(stderr);
    harness.children[0]?.exit(9);
    await settle();

    const result = manager.result("run-1988");
    expect(result).toEqual({
      status: "failed",
      exitCode: 9,
      output: {
        byteCount: Buffer.byteLength(stdout),
        lineCount: 1,
        sha256: createHash("sha256").update(stdout).digest("hex"),
        truncated: false,
      },
      error: {
        byteCount: Buffer.byteLength(stderr),
        lineCount: 1,
        sha256: createHash("sha256").update(stderr).digest("hex"),
        truncated: false,
      },
    });
    expect(JSON.stringify(result)).not.toContain("hostile-");
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain("hostile-");
    expect(manager.result("run-other")).toBeUndefined();
  });

  it("summarizes raw Codex app-server stdout without retaining its protocol body", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const manager = createCodexTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      diagnostics,
      codexLifecycleAdapter: qualifiedCodexAdapter(),
    });
    const stdout = '{"id":"private-codex-frame","result":{"status":"failed"}}\n';

    await manager.start(
      codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    harness.children[0]?.stdout.write(stdout);
    harness.children[0]?.exit(9);
    await settle();

    expect(manager.result("run-1988")?.output).toEqual({
      byteCount: Buffer.byteLength(stdout),
      lineCount: 1,
      sha256: createHash("sha256").update(stdout).digest("hex"),
      truncated: false,
    });
    expect(JSON.stringify(manager.result("run-1988"))).not.toContain("private-codex-frame");
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain("private-codex-frame");
  });

  it("finalizes a result only after reaping and draining stdout and stderr", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
    });
    const stdout = "last-stdout-chunk\n";
    const stderr = "last-stderr-chunk\n";

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    harness.children[0]?.notifyExit(9);
    expect(manager.result("run-1988")).toBeUndefined();
    harness.children[0]?.stdout.write(stdout);
    harness.children[0]?.stderr.write(stderr);
    harness.children[0]?.endStreams();

    await vi.waitFor(() => {
      expect(manager.result("run-1988")).toEqual({
        status: "failed",
        exitCode: 9,
        output: {
          byteCount: Buffer.byteLength(stdout),
          lineCount: 1,
          sha256: createHash("sha256").update(stdout).digest("hex"),
          truncated: false,
        },
        error: {
          byteCount: Buffer.byteLength(stderr),
          lineCount: 1,
          sha256: createHash("sha256").update(stderr).digest("hex"),
          truncated: false,
        },
      });
    });
  });

  it("diagnoses stream errors once without releasing or retaining their bodies", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const privateStdoutErrorBody = "private-stdout-drain-body";
    const privateStderrErrorBody = "private-stderr-drain-body";
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(() => child.handle),
      processEnv: {},
      diagnostics,
      now: () => Date.parse("2026-07-07T13:00:00.000Z"),
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    child.stdout.emit("error", new Error(privateStdoutErrorBody));
    child.stderr.emit("error", new Error(privateStderrErrorBody));
    child.notifyExit(9);
    child.endStreams();

    // The process has ended: lost output changes neither the run's result nor its slot (#4944).
    await vi.waitFor(() => {
      expect(manager.health()).toEqual({ status: "stopped" });
    });
    expect(manager.result("run-1988")).toMatchObject({ status: "failed", exitCode: 9 });
    const streamDrainDiagnostics = diagnostics.record.mock.calls
      .map(([record]) => record)
      .filter((record) => record.operation === "coding-runtime.stream-drain");
    expect(streamDrainDiagnostics).toEqual([
      {
        correlationId: "run-1988",
        timestamp: "2026-07-07T13:00:00.000Z",
        operation: "coding-runtime.stream-drain",
        source: "coding-runtime-manager.stream-drain",
        errorClass: "Error",
        message: "runtime-stream-drain-failed",
      },
    ]);
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain(privateStdoutErrorBody);
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain(privateStderrErrorBody);
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain(fixture.workspaceRoot);
  });

  it("actively drains high-volume runtime stderr without emitting it or blocking reap", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      diagnostics,
      onRuntimeEvent: (event) => {
        events.push(event);
      },
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    const child = harness.children[0];
    if (child === undefined) throw new Error("runtime-child-not-spawned");
    const stderrPayload = "stderr-sentinel-2251\\n".repeat(4096);
    for (let index = 0; index < 16; index += 1) child.stderr.write(stderrPayload);
    await settle();

    expect(child.stderr.readableLength).toBe(0);
    expect(child.stderr.writableLength).toBe(0);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain("stderr-sentinel-2251");
    expect(diagnostics.record).toHaveBeenCalled();
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain("stderr-sentinel-2251");
    const diagnostic = diagnostics.record.mock.calls.at(-1)?.[0];
    expect(diagnostic).toMatchObject({
      operation: "coding-runtime.stderr",
      source: "coding-runtime-manager.stderr",
      errorClass: "RuntimeStderrSummary",
    });
    expect(diagnostic?.message).toBe("runtime-stderr-counts");
    expect(diagnostic?.code).toMatch(/^bytes=\d+:lines=\d+:truncated=/u);

    const stopped = manager.stop("run-1988");
    child.exit(0);
    await expect(stopped).resolves.toEqual({ ok: true, status: "stopped" });
  });

  it("rejects non-loopback gateway URLs before spawn", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
    });
    const request = {
      ...launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      gatewayUrl: "https://provider.example/v1",
    };

    const result = await manager.start(request);

    expect(result).toEqual({
      ok: false,
      failureCode: "gateway-non-loopback",
      retryable: false,
    });
    expect(harness.children).toHaveLength(0);
  });

  it("performs zero spawn under the production-default unqualified supervisor", async () => {
    const fixture = createManagedFixture();
    const manager = createTestCodingRuntimeManager({ processEnv: {} });

    expect(
      await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).toEqual({ ok: false, failureCode: "runtime-unqualified", retryable: false });
    expect(manager.health()).toEqual({ status: "stopped" });
  });

  it.each(["revokeRuntime", "abortInFlightActions"] as const)(
    "names the %s step in a body-free diagnostic when it throws and still terminates",
    async (failingStep) => {
      const fixture = createManagedFixture();
      const portable = createPortableRuntimeFixture();
      const harness = createSpawnHarness();
      const diagnostics = { record: vi.fn() };
      const throwing = (): never => {
        throw new TypeError("SENTINEL_STEP_BODY");
      };
      const manager = createProductionCodingRuntimeManager({
        supervisor: testSupervisor(harness.spawn),
        processEnv: {},
        diagnostics,
        revokeRuntime: failingStep === "revokeRuntime" ? throwing : (): true => true,
        abortInFlightActions: failingStep === "abortInFlightActions" ? throwing : (): true => true,
        markRuntimeRecoveryRequired: (): true => true,
        releaseRuntimeAfterReap: (): true => true,
        portableRuntimeResolver: () => ({
          verification: portable.verification,
          resourceRoot: portable.resourceRoot,
          target: "windows-x64",
        }),
      });

      expect(
        await manager.start(
          launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        ),
      ).toMatchObject({ ok: true });
      await expect(manager.stop("run-1988")).resolves.toMatchObject({ ok: false });
      expect(harness.children[0]?.kills).toEqual(["SIGTERM", "SIGKILL"]);
      expect(diagnostics.record).toHaveBeenCalledWith(
        expect.objectContaining({
          correlationId: "run-1988",
          operation: "coding-runtime.lifecycle-step",
          errorClass: "TypeError",
          code: `step=${failingStep === "revokeRuntime" ? "revoke-runtime" : "abort-in-flight-actions"}`,
        }),
      );
      expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain("SENTINEL_STEP_BODY");
    },
  );

  it("names the egress qualification step in a body-free diagnostic when it throws", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const diagnostics = { record: vi.fn() };
    const manager = createCodexTestCodingRuntimeManager({
      processEnv: {},
      diagnostics,
      supervisor: testSupervisor(harness.spawn),
      codexLifecycleAdapter: qualifiedCodexAdapter(),
      qualifyCodexEgress: () => {
        throw new TypeError("SENTINEL_EGRESS_BODY");
      },
    });

    await expect(
      manager.start(
        codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).resolves.toEqual({ ok: false, failureCode: "egress-unqualified", retryable: false });
    expect(diagnostics.record).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "coding-runtime.lifecycle-step",
        errorClass: "TypeError",
        code: "step=qualify-codex-egress",
      }),
    );
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain("SENTINEL_EGRESS_BODY");
  });

  it("fails closed but still terminates when the mandatory revocation barrier denies", async () => {
    const fixture = createManagedFixture();
    const portable = createPortableRuntimeFixture();
    const harness = createSpawnHarness();
    const manager = createProductionCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      revokeRuntime: (): false => false,
      abortInFlightActions: (): true => true,
      markRuntimeRecoveryRequired: (): true => true,
      releaseRuntimeAfterReap: (): true => true,
      portableRuntimeResolver: () => ({
        verification: portable.verification,
        resourceRoot: portable.resourceRoot,
        target: "windows-x64",
      }),
    });

    expect(
      await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).toMatchObject({ ok: true });
    await expect(manager.stop("run-1988")).resolves.toEqual({
      ok: false,
      failureCode: "runtime-reap-unproven",
      retryable: false,
    });
    expect(harness.children[0]?.kills).toEqual(["SIGTERM", "SIGKILL"]);
    expect(manager.health()).toMatchObject({ status: "recovery-required" });
  });

  it("records each step by which an unreaped tree ends up recovery-required, under the run's correlation id", async () => {
    const fixture = createManagedFixture();
    const portable = createPortableRuntimeFixture();
    const harness = createSpawnHarness();
    const activityLog = createBufferedServerLogSink();
    const manager = createProductionCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      activityLog,
      revokeRuntime: (): true => true,
      abortInFlightActions: (): true => true,
      markRuntimeRecoveryRequired: (): never => {
        throw new Error("authority-state-unavailable");
      },
      releaseRuntimeAfterReap: (): true => true,
      portableRuntimeResolver: () => ({
        verification: portable.verification,
        resourceRoot: portable.resourceRoot,
        target: "windows-x64",
      }),
    });
    expect(
      await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).toMatchObject({ ok: true });
    await manager.stop("run-1988");

    const reaps = activityLog.events.filter((event) => event.op === "coding-runtime.reap.stage");
    expect(reaps.map((event) => event.correlationId)).toEqual(Array(reaps.length).fill("run-1988"));
    expect(reaps.map((event) => [event.extra?.stage, event.extra?.outcome])).toEqual([
      ["graceful-timed-out", "escalated"],
      ["forced", "unproven"],
      ["recovery-mark-failed", "failed"],
    ]);
    expect(reaps[2]).toMatchObject({ errorKind: "internal" });
    expect(Array.isArray(reaps[2]?.extra?.frames)).toBe(true);
    expect(JSON.stringify(reaps)).not.toContain("authority-state-unavailable");
    const first = reaps[0];
    if (first === undefined) throw new Error("reap stage line missing");
    expectActivityLogProof(
      "coding-runtime.reap.stage.emitted-line",
      formatActivityLogProofLine(first),
    );
  });

  it("fails closed but still terminates when in-flight action cancellation denies", async () => {
    const fixture = createManagedFixture();
    const portable = createPortableRuntimeFixture();
    const harness = createSpawnHarness();
    const manager = createProductionCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      revokeRuntime: (): true => true,
      abortInFlightActions: (): false => false,
      markRuntimeRecoveryRequired: (): true => true,
      releaseRuntimeAfterReap: (): true => true,
      portableRuntimeResolver: () => ({
        verification: portable.verification,
        resourceRoot: portable.resourceRoot,
        target: "windows-x64",
      }),
    });

    expect(
      await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).toMatchObject({ ok: true });
    await expect(manager.stop("run-1988")).resolves.toEqual({
      ok: false,
      failureCode: "runtime-reap-unproven",
      retryable: false,
    });
    expect(harness.children[0]?.kills).toEqual(["SIGTERM", "SIGKILL"]);
    expect(manager.health()).toMatchObject({ status: "recovery-required" });
  });

  it.each(["supervised-approval-store", "coding-tool-approval-bridge"] as const)(
    "diagnoses a %s invalidation failure and still attempts the independent approval barrier",
    async (failedBarrier) => {
      const fixture = createManagedFixture();
      const child = fakeChild();
      const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
      const approvalStore = createInMemorySupervisedCodingApprovalStore();
      const codingToolApprovals = createCodingToolApprovalBridge();
      const approvalStoreInvalidation = vi.spyOn(approvalStore, "invalidateRun");
      const codingToolInvalidation = vi.spyOn(codingToolApprovals, "invalidateRun");
      const privateFailureBody = `private-${failedBarrier}-failure`;
      const failedInvalidation =
        failedBarrier === "supervised-approval-store"
          ? approvalStoreInvalidation
          : codingToolInvalidation;
      failedInvalidation.mockImplementation(() => {
        throw new TypeError(privateFailureBody);
      });
      const manager = createTestCodingRuntimeManager({
        processEnv: {},
        diagnostics,
        approvalStore,
        codingToolApprovals,
        supervisor: testSupervisor(() => ({
          ...child.handle,
          kill: (signal): void => {
            child.kills.push(signal);
            child.exit(0);
          },
        })),
        now: () => Date.parse("2026-07-07T13:00:00.000Z"),
      });

      expect(
        await manager.start(
          launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        ),
      ).toMatchObject({ ok: true });
      await expect(manager.stop("run-1988")).resolves.toEqual({
        ok: false,
        failureCode: "runtime-reap-unproven",
        retryable: false,
      });
      expect(approvalStoreInvalidation).toHaveBeenCalledWith("run-1988");
      expect(codingToolInvalidation).toHaveBeenCalledWith("run-1988");
      expect(diagnostics.record).toHaveBeenCalledWith(
        expect.objectContaining({
          correlationId: "run-1988",
          operation: "coding-runtime.approval-revocation",
          source: `coding-runtime-manager.${failedBarrier}`,
          errorClass: "TypeError",
          message: "runtime-approval-revocation-failed",
        }),
      );
      expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain(privateFailureBody);
      expect(manager.health()).toMatchObject({ status: "recovery-required" });
    },
  );

  it("stops the active sidecar and allows a clean restart", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    const stop = manager.stop("run-1988");
    harness.children[0]?.exit(0);
    await stop;
    const restart = await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );

    expect(harness.children[0]?.kills).toEqual(["SIGTERM"]);
    expect(manager.health()).toMatchObject({ status: "ready", activeRunId: "run-1988" });
    expect(restart).toMatchObject({ ok: true, status: "ready" });
    expect(harness.children).toHaveLength(2);
  });

  it("completes 50 start-stop cycles without accumulating runtime stream listeners", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
    });

    for (let cycle = 0; cycle < 50; cycle += 1) {
      expect(
        await manager.start(
          launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        ),
      ).toMatchObject({ ok: true, status: "ready" });
      const child = harness.children[cycle];
      expect(child?.stdout.listenerCount("data")).toBe(1);
      expect(child?.stderr.listenerCount("data")).toBe(1);
      const stopping = manager.stop("run-1988");
      child?.exit(0);
      await expect(stopping).resolves.toEqual({ ok: true, status: "stopped" });
      expect(manager.health()).toEqual({ status: "stopped" });
    }

    expect(harness.children).toHaveLength(50);
    expect(harness.children.every((child) => child.kills.length === 1)).toBe(true);
  });

  it("revokes and proves tree exit before releasing a crashed runtime", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const revokeRuntime = vi.fn(() => true);
    const abortInFlightActions = vi.fn(() => true);
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      revokeRuntime,
      abortInFlightActions,
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    harness.children[0]?.exit(1);
    await settle();

    expect(revokeRuntime).toHaveBeenCalledWith("run-1988");
    expect(abortInFlightActions).toHaveBeenCalledWith("run-1988");
    expect(harness.children[0]?.kills).toEqual(["SIGTERM"]);
    expect(manager.health()).toEqual({ status: "stopped" });
    expect(
      await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).toMatchObject({ ok: true, status: "ready" });
    expect(harness.children).toHaveLength(2);
  });

  it("releases an unexpected clean exit only after revocation and tree-exit proof", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const revokeRuntime = vi.fn(() => true);
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      revokeRuntime,
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    harness.children[0]?.exit(0);
    await settle();

    expect(revokeRuntime).toHaveBeenCalledWith("run-1988");
    expect(harness.children[0]?.kills).toEqual(["SIGTERM"]);
    expect(manager.health()).toEqual({ status: "stopped" });
  });

  it("reports a measured resource failure even when the reaped helper exits cleanly", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const supervisor = testSupervisor(harness.spawn);
    const spawn = supervisor.spawnOwnedTree.bind(supervisor);
    vi.spyOn(supervisor, "spawnOwnedTree").mockImplementation((request) => {
      const started = spawn(request);
      if (started.ok) {
        Object.assign(started.tree, {
          resourceLimitReason: (): "native-memory-bound" => "native-memory-bound",
        });
      }
      return started;
    });
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const manager = createTestCodingRuntimeManager({
      supervisor,
      processEnv: {},
      onRuntimeEvent: (event) => {
        events.push(event);
      },
    });
    const request = launchRequest(
      fixture.workspaceRoot,
      fixture.managedRoot,
      fixture.executablePath,
    );
    expect(await manager.start(request)).toMatchObject({ ok: true });
    harness.children[0]?.exit(0);
    await settle();

    expect(manager.result(request.runId)).toMatchObject({
      status: "failed",
      exitCode: 0,
      resourceLimitReason: "native-memory-bound",
    });
    expect(events.at(-1)).toMatchObject({ runId: request.runId, kind: "failure-redacted" });
  });

  it("normalizes permission requests from the sidecar stream into content-free runtime events", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    harness.children[0]?.stdout.write(
      `${JSON.stringify({
        type: "permission-request",
        requestId: "perm-1988",
        kind: "command-execution",
        actionClass: "command-execution",
        reasonCode: "command-execution",
        commandLabel: "npm",
        expiresAt: "2026-07-07T13:05:00.000Z",
      })}\n`,
    );
    await settle();

    const permissionEvent = events.find((event) => event.kind === "permission-requested");
    expect(permissionEvent).toMatchObject({
      schemaVersion: "1",
      runId: "run-1988",
      kind: "permission-requested",
      permissionRequest: {
        requestId: "perm-1988",
        kind: "command-execution",
        actionClass: "command-execution",
        reasonCode: "command-execution",
        commandLabel: "npm",
      },
    });
    expect(validateCodingWorkbenchRuntimeEvent(permissionEvent).ok).toBe(true);
    expect(JSON.stringify(permissionEvent)).not.toContain(fixture.workspaceRoot);
  });

  it("rejects delivery requests before projecting approval metadata", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-1992-push",
        kind: "delivery-substrate",
        actionClass: "delivery-substrate",
        reasonCode: "approval-required",
        actionKind: "push",
        scopeLabel: "workspace-scope",
        risk: "high",
        policyReason: "approval-required",
        scopeDigest: "a".repeat(64),
      }),
    );
    await settle();

    const failureEvent = events.find((event) => event.failureCode === "delivery-denied");
    expect(failureEvent).toMatchObject({
      kind: "failure-redacted",
      failureSummary: "delivery-denied",
      retryable: false,
    });
    expect(events.some((event) => event.kind === "permission-requested")).toBe(false);
    expect(validateCodingWorkbenchRuntimeEvent(failureEvent).ok).toBe(true);
    expect(JSON.stringify(failureEvent)).not.toMatch(/diff --git|stdout|stderr|\/tmp/u);
  });

  it("enforces supervised file-edit scope before emitting a runtime event", async () => {
    const fixture = createManagedFixture();
    mkdirSync(join(fixture.workspaceRoot, "src"), { recursive: true });
    writeFileSync(join(fixture.workspaceRoot, "src", "allowed.ts"), "export const ok = true;\n");
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-1992-file-accepted",
        kind: "workspace-write",
        actionClass: "workspace-write",
        reasonCode: "scoped-file-edit",
        actionKind: "file-edit",
        scopeLabel: "workspace-scope",
        risk: "medium",
        policyReason: "scoped-file-edit",
        targetPath: "src/allowed.ts",
        allowedRelativePaths: ["src"],
        fileCount: 1,
        addedLines: 2,
        deletedLines: 0,
      }),
    );
    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-1992-file-denied",
        kind: "workspace-write",
        actionClass: "workspace-write",
        reasonCode: "scoped-file-edit",
        actionKind: "file-edit",
        scopeLabel: "workspace-scope",
        risk: "medium",
        policyReason: "scoped-file-edit",
        targetPath: "../escape.ts",
        allowedRelativePaths: ["src"],
        fileCount: 1,
        addedLines: 2,
        deletedLines: 0,
      }),
    );
    await settle();

    expect(events.find((event) => event.kind === "diff-summarized")).toMatchObject({
      fileCount: 1,
      addedLines: 2,
      deletedLines: 0,
    });
    expect(events.find((event) => event.failureCode === "out-of-scope-file-edit")).toMatchObject({
      kind: "failure-redacted",
      failureSummary: "out-of-scope-file-edit",
      retryable: false,
    });
    expect(events.some((event) => event.kind === "permission-requested")).toBe(false);
    expect(JSON.stringify(events)).not.toContain(fixture.workspaceRoot);
  });

  it("denies a supervised edit after managed-root authority is revoked", async () => {
    const fixture = createManagedFixture();
    mkdirSync(join(fixture.workspaceRoot, "src"), { recursive: true });
    writeFileSync(join(fixture.workspaceRoot, "src", "allowed.ts"), "export {};\n");
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    let access: WorkspaceRootAccess | undefined = {
      kind: "managed-task",
      canonicalRoot: fixture.workspaceRoot,
      fs: nodeWorkspaceFs,
      repositoryRoot: fixture.workspaceRoot,
    };
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      resolveWorkspaceRootAccess: () => access,
      onRuntimeEvent: (event): void => {
        events.push(event);
      },
    });
    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    access = undefined;
    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-revoked-file",
        kind: "workspace-write",
        actionClass: "workspace-write",
        reasonCode: "scoped-file-edit",
        actionKind: "file-edit",
        scopeLabel: "workspace-scope",
        risk: "medium",
        policyReason: "scoped-file-edit",
        targetPath: "src/allowed.ts",
        allowedRelativePaths: ["src"],
        fileCount: 1,
        addedLines: 1,
        deletedLines: 0,
      }),
    );
    await settle();

    expect(events.some((event) => event.kind === "diff-summarized")).toBe(false);
    expect(events.find((event) => event.failureCode === "out-of-scope-file-edit")).toBeDefined();
  });

  it("starts no process when OpenCode preparation returns after cancellation", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const controller = new AbortController();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      openCodeLifecycleAdapter: {
        prepare: async () => {
          await settle();
          controller.abort();
          return { ok: true, env: {} };
        },
        handshake: () => Promise.resolve({ ok: true }),
      },
    });

    const result = await manager.start({
      ...launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      signal: controller.signal,
    });

    expect(result).toEqual({ ok: false, failureCode: "start-aborted", retryable: true });
    expect(harness.captures).toEqual([]);
    expect(harness.children).toEqual([]);
    expect(manager.health()).toEqual({ status: "stopped" });
  });

  it("rechecks browser authority at spawn after asynchronous OpenCode preparation", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const signal = new AbortController().signal;
    let sessionLive = true;
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      openCodeLifecycleAdapter: {
        prepare: async () => {
          await settle();
          sessionLive = false;
          return { ok: true, env: {} };
        },
        handshake: () => Promise.resolve({ ok: true }),
      },
    });

    await expect(
      manager.start({
        ...launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        startupAuthority: { signal, isCurrent: () => sessionLive },
      }),
    ).resolves.toMatchObject({ ok: false, failureCode: "authority-resolution-failed" });
    expect(harness.captures).toEqual([]);
    expect(harness.children).toEqual([]);
    expect(manager.health()).toEqual({ status: "stopped" });
  });

  // #3347 owner P1: the run surface proves workspace access once, before backend construction, and
  // OpenCode/Codex preparation then awaits. Without a proof at the spawn itself, a worktree archived
  // during that await still received a long-lived runtime tree rooted in the stale path.
  it("starts no runtime tree when managed-root authority is revoked during OpenCode preparation", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    let access: WorkspaceRootAccess | undefined = {
      kind: "managed-task",
      canonicalRoot: fixture.workspaceRoot,
      fs: nodeWorkspaceFs,
      repositoryRoot: fixture.workspaceRoot,
    };
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      resolveWorkspaceRootAccess: () => access,
      onRuntimeEvent: (event): void => {
        events.push(event);
      },
      openCodeLifecycleAdapter: {
        prepare: async () => {
          // The deferred preparation the finding names: admission has already proved the root and
          // the spawn has not happened yet.
          await settle();
          access = undefined;
          return { ok: true, env: {} } as const;
        },
        handshake: () => Promise.resolve({ ok: true }),
      },
    });

    const result = await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );

    expect(result).toEqual({
      ok: false,
      failureCode: "workspace-root-denied",
      retryable: false,
    });
    expect(harness.captures).toEqual([]);
    expect(harness.children).toEqual([]);
    expect(events.some((event) => event.kind === "runtime-started")).toBe(false);
  });

  it("starts no Codex tree when managed-root authority is revoked during Codex preparation", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    let access: WorkspaceRootAccess | undefined = {
      kind: "managed-task",
      canonicalRoot: fixture.workspaceRoot,
      fs: nodeWorkspaceFs,
      repositoryRoot: fixture.workspaceRoot,
    };
    const manager = createCodexTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(harness.spawn),
      resolveWorkspaceRootAccess: () => access,
      codexLifecycleAdapter: qualifiedCodexAdapter({
        prepare: async (request): Promise<ExpectedCodexLifecyclePrepareResult> => {
          const prepared = prepareManagedCodexStateRoot(request);
          await settle();
          access = undefined;
          return prepared;
        },
      }),
    });

    await expect(
      Promise.resolve(
        manager.start(
          codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        ),
      ),
    ).resolves.toEqual({ ok: false, failureCode: "workspace-root-denied", retryable: false });
    expect(harness.captures).toEqual([]);
    expect(harness.children).toHaveLength(0);
  });

  it("spawns in the freshly proven canonical root while managed authority still holds", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      resolveWorkspaceRootAccess: () => ({
        kind: "managed-task",
        canonicalRoot: fixture.workspaceRoot,
        fs: nodeWorkspaceFs,
        repositoryRoot: fixture.workspaceRoot,
      }),
      openCodeLifecycleAdapter: {
        prepare: async () => {
          await settle();
          return { ok: true, env: {} } as const;
        },
        handshake: () => Promise.resolve({ ok: true }),
      },
    });

    await expect(
      manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).resolves.toMatchObject({ ok: true });
    expect(harness.captures).toHaveLength(1);
    expect(harness.captures[0]?.cwd).toBe(fixture.workspaceRoot);
  });

  // Behavioral replacement for the former KEIKO-0557 source-text-grep pin (#2906): a benign-
  // looking in-workspace symlink whose REAL target is deny-listed, but which stays inside the
  // sidecar's own approved scope after symlink resolution -- so the pre-existing containment
  // check (resolveContainedEditTarget, which already realpath-resolves the target to test scope
  // membership) would ADMIT it on scope grounds alone. Only the classification this finding adds
  // -- checking isDenied against the REAL resolved relative path, not just the lexical
  // targetPath -- catches it. (A symlink whose real target escapes the scope entirely, e.g.
  // pointing above the workspace root, is already denied by that pre-existing containment check
  // for an unrelated reason and would not distinguish the fix from its absence.)
  it("classifies a symlink's real resolved target for sensitivity, not just its lexical name (#2906)", async () => {
    const fixture = createManagedFixture();
    mkdirSync(join(fixture.workspaceRoot, "src"), { recursive: true });
    // The sensitive target AND the link both live inside the approved "src" scope, so
    // resolveContainedEditTarget's own scope-membership check passes either way -- isolating the
    // sensitivity classification as the only thing that can still deny this.
    const sensitiveTarget = join(fixture.workspaceRoot, "src", ".env");
    if (process.platform === "win32") {
      mkdirSync(sensitiveTarget, { recursive: true });
    } else {
      writeFileSync(sensitiveTarget, "SECRET=1\n");
    }
    // The symlink's own lexical name ("config-alias") matches no deny pattern; only its REAL
    // resolved target, "src/.env", does.
    symlinkSync(
      sensitiveTarget,
      join(fixture.workspaceRoot, "src", "config-alias"),
      process.platform === "win32" ? "junction" : undefined,
    );
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-2906-file-denied",
        kind: "workspace-write",
        actionClass: "workspace-write",
        reasonCode: "scoped-file-edit",
        actionKind: "file-edit",
        scopeLabel: "workspace-scope",
        risk: "medium",
        policyReason: "scoped-file-edit",
        targetPath: "src/config-alias",
        allowedRelativePaths: ["src"],
        fileCount: 1,
        addedLines: 2,
        deletedLines: 0,
      }),
    );
    await settle();

    expect(events.find((event) => event.failureCode === "out-of-scope-file-edit")).toMatchObject({
      kind: "failure-redacted",
      failureSummary: "out-of-scope-file-edit",
      retryable: false,
    });
    expect(events.some((event) => event.kind === "diff-summarized")).toBe(false);
  });

  it("enforces supervised verification command allowlist before emitting summaries", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-1992-verification-command-accepted",
        kind: "command-execution",
        actionClass: "command-execution",
        reasonCode: "allowlisted-verification-command",
        actionKind: "verification-command",
        scopeLabel: "workspace-scope",
        risk: "low",
        policyReason: "allowlisted-verification-command",
        commandLabel: "verification-command",
        executable: "npm",
        args: ["run", "typecheck"],
        passedCount: 12,
        failedCount: 0,
        skippedCount: 0,
      }),
    );
    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-1992-verification-command-denied",
        kind: "command-execution",
        actionClass: "command-execution",
        reasonCode: "allowlisted-verification-command",
        actionKind: "verification-command",
        scopeLabel: "workspace-scope",
        risk: "high",
        policyReason: "allowlisted-verification-command",
        commandLabel: "commit",
        executable: "git",
        args: ["commit"],
      }),
    );
    await settle();

    expect(events.find((event) => event.kind === "verification-summarized")).toMatchObject({
      verificationKind: "verification-command",
      verificationStatus: "passed",
      passedCount: 12,
      failedCount: 0,
      skippedCount: 0,
    });
    expect(events.find((event) => event.failureCode === "mutating-command-denied")).toMatchObject({
      kind: "failure-redacted",
      failureSummary: "mutating-command-denied",
      retryable: false,
    });
    expect(events.some((event) => event.kind === "permission-requested")).toBe(false);
    expect(JSON.stringify(events)).not.toMatch(/stdout|stderr|npm run typecheck/u);
  });

  it.each([
    ["targeted-test", ""],
    ["targeted-test", "packages/main"],
    ["test", ""],
    ["test", "packages/main"],
  ] as const)(
    "activates one exact %s verification for package '%s' only after human approval",
    verifyApproval,
  );

  async function verifyApproval(verifierId: string, packageDir: string): Promise<void> {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const codingToolApprovals = createCodingToolApprovalBridge();
    const request = {
      action: "verification" as const,
      actionId: "session:call",
      idempotencyKey: "session:call",
      verifierId,
      ...(verifierId === "targeted-test" ? { targetPath: "src/math.test.ts" } : {}),
      ...(packageDir === "" ? {} : { packageDir }),
    };
    const targetPathHash =
      request.targetPath === undefined
        ? undefined
        : createHash("sha256").update(request.targetPath, "utf8").digest("hex");
    const approvalProof = {
      approvalId: request.actionId,
      approvalDigest: codingToolApprovalBindingDigest("run-1991", request),
    };
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      codingToolApprovals,
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      now: () => Date.parse("2026-07-07T13:00:00.000Z"),
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });

    await manager.start(
      governedAssistRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "permission-verification",
        kind: "command-execution",
        actionClass: "command-execution",
        reasonCode: "approval-required",
        actionKind: "verification-command",
        scopeLabel: "workspace-scope",
        risk: "low",
        policyReason: "approval-required",
        commandLabel: request.verifierId,
        actionId: request.actionId,
        idempotencyKey: request.idempotencyKey,
        approvalId: approvalProof.approvalId,
        approvalDigest: approvalProof.approvalDigest,
        targetPathHash,
        packageDir,
      }),
    );
    await settle();

    expect(events.find((event) => event.kind === "permission-requested")).toMatchObject({
      permissionRequest: {
        requestId: "permission-verification",
        commandLabel: verifierId,
      },
    });
    expect(
      codingToolApprovals.consume({
        runId: "run-1991",
        request: { ...request, approvalProof },
        nowMs: Date.parse("2026-07-07T13:00:00.000Z"),
      }),
    ).toBe(false);
    expect(
      manager.issueApproval({
        runId: "run-1991",
        requestId: "permission-verification",
        actionKind: "verification-command",
        approvedByUserId: "operator",
      }).ok,
    ).toBe(true);
    const approved = {
      runId: "run-1991",
      request: { ...request, approvalProof },
      nowMs: Date.parse("2026-07-07T13:00:00.000Z"),
    };
    for (const other of ["packages/other", ...(packageDir === "" ? [] : [undefined])]) {
      const wrong = { ...approved, request: { ...approved.request, packageDir: other } };
      expect(codingToolApprovals.matches(wrong)).toBe(false);
      expect(codingToolApprovals.consume(wrong)).toBe(false);
    }
    expect(codingToolApprovals.consume(approved)).toBe(true);
    expect(codingToolApprovals.consume(approved)).toBe(false);
  }

  it("raises a pendingPermission for a governed CI observation and admits it exactly once after approval (3941816393)", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const codingToolApprovals = createCodingToolApprovalBridge();
    const request = {
      action: "git" as const,
      operation: "ci" as const,
      actionId: "session:ci-call",
      idempotencyKey: "session:ci-call",
    };
    const approvalProof = {
      approvalId: request.actionId,
      approvalDigest: codingToolApprovalBindingDigest("run-1991", request),
    };
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      codingToolApprovals,
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      now: () => Date.parse("2026-07-07T13:00:00.000Z"),
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });

    await manager.start(
      governedAssistRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    const projected = projectOpenCodePermissionEvent(
      {
        id: "evt_ci_observe",
        type: "permission.asked",
        properties: {
          id: "per_ci_observe",
          sessionID: "ses_1",
          permission: OPENCODE_GOVERNED_ACTION_PERMISSION,
          patterns: ["ci"],
          always: [],
          metadata: {
            kind: "command-execution",
            actionClass: "command-execution",
            reasonCode: "approval-required",
            expiresAt: "2026-07-07T13:05:00.000Z",
            actionKind: "ci-observe",
            scopeLabel: "workspace-scope",
            risk: "low",
            policyReason: "approval-required",
            commandLabel: "ci",
            actionId: request.actionId,
            idempotencyKey: request.idempotencyKey,
            approvalId: approvalProof.approvalId,
            approvalDigest: approvalProof.approvalDigest,
          },
        },
      },
      "ses_1",
    );
    if (projected === undefined) throw new Error("expected governed CI projection");
    harness.children[0]?.stdout.write(`${JSON.stringify(projected)}\n`);
    await settle();

    expect(events.find((event) => event.kind === "permission-requested")).toMatchObject({
      permissionRequest: { requestId: projected.requestId, actionKind: "ci-observe" },
    });
    expect(
      codingToolApprovals.consume({
        runId: "run-1991",
        request: { ...request, approvalProof },
        nowMs: Date.parse("2026-07-07T13:00:00.000Z"),
      }),
    ).toBe(false);
    expect(
      manager.issueApproval({
        runId: "run-1991",
        requestId: projected.requestId,
        actionKind: "ci-observe",
        approvedByUserId: "operator",
      }).ok,
    ).toBe(true);
    expect(
      codingToolApprovals.consume({
        runId: "run-1991",
        request: { ...request, approvalProof },
        nowMs: Date.parse("2026-07-07T13:00:00.000Z"),
      }),
    ).toBe(true);
    expect(
      codingToolApprovals.consume({
        runId: "run-1991",
        request: { ...request, approvalProof },
        nowMs: Date.parse("2026-07-07T13:00:00.000Z"),
      }),
    ).toBe(false);
  });

  // #3907: a governed task branch asks as itself and is admitted exactly once, for the exact branch
  // name its approval digest was bound to, and for no other.
  it.each(["governed-assist", "supervised-coding"] as const)(
    "raises a pendingPermission for a governed task branch and admits only that name, once, after approval in %s mode (#3907, U-27)",
    async (mode) => {
      const fixture = createManagedFixture();
      const harness = createSpawnHarness();
      const events: CodingWorkbenchRuntimeEvent[] = [];
      const codingToolApprovals = createCodingToolApprovalBridge();
      const request = {
        action: "git" as const,
        operation: "branch" as const,
        branchName: "feature/x",
        actionId: "session:branch-call",
        idempotencyKey: "session:branch-call",
      };
      const approvalProof = {
        approvalId: request.actionId,
        approvalDigest: codingToolApprovalBindingDigest("run-1991", request),
      };
      const manager = createTestCodingRuntimeManager({
        supervisor: testSupervisor(harness.spawn),
        processEnv: {},
        codingToolApprovals,
        onRuntimeEvent: (event) => {
          events.push(event);
        },
        now: () => Date.parse("2026-07-07T13:00:00.000Z"),
        nowIso: () => "2026-07-07T13:00:00.000Z",
      });

      await manager.start({
        ...governedAssistRequest(
          fixture.workspaceRoot,
          fixture.managedRoot,
          fixture.executablePath,
        ),
        requestedMode: mode,
        effectiveMode: mode,
      });
      const projected = projectOpenCodePermissionEvent(
        {
          id: "evt_branch",
          type: "permission.asked",
          properties: {
            id: "per_branch",
            sessionID: "ses_1",
            permission: OPENCODE_GOVERNED_ACTION_PERMISSION,
            patterns: ["branch"],
            always: [],
            metadata: {
              kind: "command-execution",
              actionClass: "command-execution",
              reasonCode: "approval-required",
              expiresAt: "2026-07-07T13:05:00.000Z",
              actionKind: "git-branch",
              scopeLabel: "workspace-scope",
              risk: "medium",
              policyReason: "approval-required",
              commandLabel: "branch",
              actionId: request.actionId,
              idempotencyKey: request.idempotencyKey,
              approvalId: approvalProof.approvalId,
              approvalDigest: approvalProof.approvalDigest,
              targetPathHash: createHash("sha256").update("feature/x", "utf8").digest("hex"),
              branchName: "feature/x",
            },
          },
        },
        "ses_1",
      );
      if (projected === undefined) throw new Error("expected governed branch projection");
      harness.children[0]?.stdout.write(`${JSON.stringify(projected)}\n`);
      await settle();

      expect(events.find((event) => event.kind === "permission-requested")).toMatchObject({
        permissionRequest: {
          requestId: projected.requestId,
          actionKind: "git-branch",
          kind: "command-execution",
          risk: "medium",
        },
      });
      // U-27: the person is shown WHICH branch Approve creates, on the review channel only: the
      // public permission request stays name-free.
      expect(manager.pendingApprovalReview("run-1991", projected.requestId)).toMatchObject({
        requestId: projected.requestId,
        gitBranch: { branchName: "feature/x" },
        paths: [],
      });
      expect(
        JSON.stringify(events.find((event) => event.kind === "permission-requested")),
      ).not.toContain("feature/x");
      const redeem = (branchName: string): boolean =>
        codingToolApprovals.consume({
          runId: "run-1991",
          request: { ...request, branchName, approvalProof },
          nowMs: Date.parse("2026-07-07T13:00:00.000Z"),
        });
      expect(redeem("feature/x")).toBe(false);
      expect(
        manager.issueApproval({
          runId: "run-1991",
          requestId: projected.requestId,
          actionKind: "git-branch",
          approvedByUserId: "operator",
        }).ok,
      ).toBe(true);
      expect(redeem("feature/y")).toBe(false);
      expect(redeem("feature/x")).toBe(true);
      expect(redeem("feature/x")).toBe(false);
    },
  );

  it.each(["governed-assist", "supervised-coding"] as const)(
    "fails a %s task-branch ask that names no branch closed, without an approvable card (U-27)",
    async (mode) => {
      const fixture = createManagedFixture();
      const harness = createSpawnHarness();
      const events: CodingWorkbenchRuntimeEvent[] = [];
      const codingToolApprovals = createCodingToolApprovalBridge();
      const manager = createTestCodingRuntimeManager({
        supervisor: testSupervisor(harness.spawn),
        processEnv: {},
        codingToolApprovals,
        onRuntimeEvent: (event) => {
          events.push(event);
        },
        now: () => Date.parse("2026-07-07T13:00:00.000Z"),
        nowIso: () => "2026-07-07T13:00:00.000Z",
      });
      await manager.start({
        ...governedAssistRequest(
          fixture.workspaceRoot,
          fixture.managedRoot,
          fixture.executablePath,
        ),
        requestedMode: mode,
        effectiveMode: mode,
      });
      const proofId = "session:branch-call";
      const digest = codingToolApprovalBindingDigest("run-1991", {
        action: "git",
        operation: "branch",
        branchName: "feature/x",
        actionId: proofId,
        idempotencyKey: proofId,
      });
      const projected = projectOpenCodePermissionEvent(
        {
          id: "evt_branch",
          type: "permission.asked",
          properties: {
            id: "per_branch",
            sessionID: "ses_1",
            permission: OPENCODE_GOVERNED_ACTION_PERMISSION,
            patterns: ["branch"],
            always: [],
            metadata: {
              kind: "command-execution",
              actionClass: "command-execution",
              reasonCode: "approval-required",
              expiresAt: "2026-07-07T13:05:00.000Z",
              actionKind: "git-branch",
              scopeLabel: "workspace-scope",
              risk: "medium",
              policyReason: "approval-required",
              commandLabel: "branch",
              actionId: proofId,
              idempotencyKey: proofId,
              approvalId: proofId,
              approvalDigest: digest,
              targetPathHash: createHash("sha256").update("feature/x", "utf8").digest("hex"),
              branchName: "feature/x",
            },
          },
        },
        "ses_1",
      );
      if (projected === undefined) throw new Error("expected governed branch projection");
      const { branchName: _omitted, ...nameless } = projected;
      harness.children[0]?.stdout.write(`${JSON.stringify(nameless)}\n`);
      await settle();

      expect(events.some((event) => event.kind === "permission-requested")).toBe(false);
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: "failure-redacted",
          failureSummary: "approval-proof-stale",
        }),
      );
      expect(manager.pendingApprovalReview("run-1991", projected.requestId)).toBeUndefined();
    },
  );

  // Lab 2026-11-27: in Supervised workspace the governed ask is rebuilt by the supervised policy, which
  // dropped the id of the call it holds back, so the tool row kept reading "Running" beside the card.
  it("keeps the call a governed task-branch ask holds back on the supervised approval card", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const codingToolApprovals = createCodingToolApprovalBridge();
    const request = {
      action: "git" as const,
      operation: "branch" as const,
      branchName: "feature/x",
      actionId: "ses_1:call_branch_1",
      idempotencyKey: "ses_1:call_branch_1",
    };
    const approvalProof = {
      approvalId: request.actionId,
      approvalDigest: codingToolApprovalBindingDigest("run-1988", request),
    };
    let ask: ((event: SidecarPermissionEvent) => void) | undefined;
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(() => child.handle),
      codingToolApprovals,
      openCodeLifecycleAdapter: {
        handshake: (input) => {
          ask = input.onPermission;
          return Promise.resolve({ ok: true });
        },
      },
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      now: () => Date.parse("2026-07-07T13:00:00.000Z"),
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });
    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    const projected = projectOpenCodePermissionEvent(
      {
        id: "evt_branch",
        type: "permission.asked",
        properties: {
          id: "per_branch",
          sessionID: "ses_1",
          permission: OPENCODE_GOVERNED_ACTION_PERMISSION,
          patterns: ["branch"],
          always: [],
          metadata: {
            kind: "command-execution",
            actionClass: "command-execution",
            reasonCode: "approval-required",
            expiresAt: "2026-07-07T13:05:00.000Z",
            actionKind: "git-branch",
            scopeLabel: "workspace-scope",
            risk: "medium",
            policyReason: "approval-required",
            commandLabel: "branch",
            actionId: request.actionId,
            idempotencyKey: request.idempotencyKey,
            approvalId: approvalProof.approvalId,
            approvalDigest: approvalProof.approvalDigest,
            targetPathHash: createHash("sha256").update("feature/x", "utf8").digest("hex"),
            branchName: "feature/x",
          },
        },
      },
      "ses_1",
    );
    if (projected === undefined || ask === undefined) throw new Error("expected a governed ask");
    ask({ ...projected, callId: "call_branch_1" });
    await settle();

    expect(events.find((event) => event.kind === "permission-requested")).toMatchObject({
      permissionRequest: { actionKind: "git-branch", callId: "call_branch_1" },
    });
  });

  it.each(["used", "declined"] as const)(
    "still asks for the 65th approval of a run after 64 %s ones (#4885)",
    async (decision) => {
      const fixture = createManagedFixture();
      const child = fakeChild();
      const events: CodingWorkbenchRuntimeEvent[] = [];
      const codingToolApprovals = createCodingToolApprovalBridge();
      let ask: ((event: SidecarPermissionEvent) => void) | undefined;
      const manager = createTestCodingRuntimeManager({
        processEnv: {},
        supervisor: testSupervisor(() => child.handle),
        codingToolApprovals,
        openCodeLifecycleAdapter: {
          handshake: (input) => {
            ask = input.onPermission;
            return Promise.resolve({ ok: true });
          },
        },
        onRuntimeEvent: (event) => {
          events.push(event);
        },
        now: () => Date.parse("2026-07-07T13:00:00.000Z"),
        nowIso: () => "2026-07-07T13:00:00.000Z",
      });
      await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      );

      for (let index = 1; index <= 65; index += 1) {
        const id = `ses_1:call_branch_${String(index)}`;
        const branchName = `feature/x-${String(index)}`;
        const request = {
          action: "git" as const,
          operation: "branch" as const,
          branchName,
          actionId: id,
          idempotencyKey: id,
        };
        const approvalDigest = codingToolApprovalBindingDigest("run-1988", request);
        const projected = projectOpenCodePermissionEvent(
          {
            id: `evt_${String(index)}`,
            type: "permission.asked",
            properties: {
              id: `per_${String(index)}`,
              sessionID: "ses_1",
              permission: OPENCODE_GOVERNED_ACTION_PERMISSION,
              patterns: ["branch"],
              always: [],
              metadata: {
                kind: "command-execution",
                actionClass: "command-execution",
                reasonCode: "approval-required",
                expiresAt: "2026-07-07T14:00:00.000Z",
                actionKind: "git-branch",
                scopeLabel: "workspace-scope",
                risk: "medium",
                policyReason: "approval-required",
                commandLabel: "branch",
                actionId: id,
                idempotencyKey: id,
                approvalId: id,
                approvalDigest,
                targetPathHash: createHash("sha256").update(branchName, "utf8").digest("hex"),
                branchName,
              },
            },
          },
          "ses_1",
        );
        if (projected === undefined || ask === undefined)
          throw new Error("expected a governed ask");
        events.length = 0;
        ask(projected);
        await settle();
        expect({ index, kinds: events.map((event) => event.kind) }).toEqual({
          index,
          kinds: ["permission-requested"],
        });
        if (decision === "declined") {
          manager.declineApproval?.({
            runId: "run-1988",
            requestId: projected.requestId,
            actionKind: "git-branch",
          });
          continue;
        }
        const issued = manager.issueApproval({
          runId: "run-1988",
          requestId: projected.requestId,
          actionKind: "git-branch",
          approvedByUserId: "operator",
        });
        expect({ index, ok: issued.ok }).toEqual({ index, ok: true });
        expect(
          codingToolApprovals.consume({
            runId: "run-1988",
            request: {
              ...request,
              approvalProof: { approvalId: id, approvalDigest },
            },
            nowMs: Date.parse("2026-07-07T13:00:00.000Z"),
          }),
        ).toBe(true);
      }
    },
  );

  it("rolls back the issued approval when verification bridge activation fails", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const approvalStore = createInMemorySupervisedCodingApprovalStore();
    const consume = vi.spyOn(approvalStore, "consume");
    const invalidateRun = vi.spyOn(approvalStore, "invalidateRun");
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      approvalStore,
      codingToolApprovals: createCodingToolApprovalBridge(),
      now: () => Date.parse("2026-07-07T13:00:00.000Z"),
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });
    await manager.start(
      governedAssistRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );

    expect(
      manager.issueApproval({
        runId: "run-1991",
        requestId: "permission-without-bridge-observation",
        actionKind: "verification-command",
        approvedByUserId: "operator",
      }),
    ).toEqual({ ok: false, failureCode: "approval-activation-failed", retryable: false });
    expect(consume).not.toHaveBeenCalled();
    expect(invalidateRun).toHaveBeenCalledOnce();
    expect(invalidateRun).toHaveBeenCalledWith("run-1991");
  });

  it("refuses approval issuance while paused and restores it on resume (#2386)", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      now: () => 1_000,
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });
    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );

    expect(manager.pause("run-1988")).toEqual({ ok: true, paused: true });
    expect(
      manager.issueApproval({
        runId: "run-1988",
        requestId: "perm-paused-denied",
        actionKind: "push",
        approvedByUserId: "operator",
      }),
    ).toEqual({ ok: false, failureCode: "runtime-stopped", retryable: false });

    expect(manager.resume("run-1988")).toEqual({ ok: true, paused: false });
    expect(
      manager.issueApproval({
        runId: "run-1988",
        requestId: "perm-resumed-allowed",
        actionKind: "push",
        approvedByUserId: "operator",
      }).ok,
    ).toBe(true);

    expect(manager.pause("run-other")).toEqual({
      ok: false,
      failureCode: "runtime-run-mismatch",
      retryable: false,
    });
    expect(manager.resume("run-other")).toEqual({
      ok: false,
      failureCode: "runtime-run-mismatch",
      retryable: false,
    });
    await manager.stop("run-1988");
  });

  it("applies a resumed narrower mode to subsequent live permission decisions", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      onRuntimeEvent: (event): void => {
        events.push(event);
      },
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });
    await manager.start(
      autonomousDeliveryRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );

    expect(manager.pause("run-1993")).toEqual({ ok: true, paused: true });
    expect(manager.resume("run-1993", "governed-assist")).toEqual({
      ok: true,
      paused: false,
      effectiveMode: "governed-assist",
    });
    const narrowedPermission = permissionLine({
      requestId: "perm-1991-policy",
      kind: "workspace-write",
      actionClass: "workspace-write",
      reasonCode: "approval-required",
      actionKind: "file-edit",
      scopeLabel: "workspace-scope",
      risk: "medium",
      policyReason: "approval-required",
      targetPath: "src/a.ts",
      allowedRelativePaths: ["src/a.ts", "src/b.ts"],
      fileCount: 2,
      addedLines: 7,
      deletedLines: 3,
    });
    harness.children[0]?.stdout.write(narrowedPermission);
    await settle();

    expect(events.find((event) => event.kind === "permission-requested")).toMatchObject({
      permissionRequest: { requestId: "perm-1991-policy" },
    });
    expect(events.some((event) => event.kind === "diff-summarized")).toBe(false);
    expect(manager.pause("run-1993")).toEqual({ ok: true, paused: true });
    expect(manager.resume("run-1993", "supervised-coding")).toEqual({
      ok: false,
      failureCode: "authority-resolution-failed",
      retryable: false,
    });
  });

  it("keeps supervised delivery unavailable without consuming approval proofs", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      now: () => 1_000,
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    const issued = manager.issueApproval({
      runId: "run-1988",
      requestId: "perm-1992-push-accepted",
      actionKind: "push",
      approvedByUserId: "operator",
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) throw new Error("expected approval issue to succeed");
    const forged = {
      approvalId: "sca_forgedapproval000000000000000000",
      approvalToken: "f".repeat(64),
    };

    harness.children[0]?.stdout.write(pushPermissionLine("perm-1992-push-missing"));
    harness.children[0]?.stdout.write(pushPermissionLine("perm-1992-push-stale", forged));
    harness.children[0]?.stdout.write(
      pushPermissionLine("perm-1992-push-stopped", undefined, true),
    );
    harness.children[0]?.stdout.write(
      pushPermissionLine("perm-1992-push-accepted", issued.approval),
    );
    harness.children[0]?.stdout.write(
      pushPermissionLine("perm-1992-push-accepted", issued.approval),
    );
    await settle();

    expect(events.filter((event) => event.failureCode === "delivery-denied")).toHaveLength(4);
    expect(events.find((event) => event.failureCode === "operator-stopped")).toMatchObject({
      kind: "failure-redacted",
      failureSummary: "operator-stopped",
      retryable: false,
    });
    expect(events.some((event) => event.kind === "permission-requested")).toBe(false);
    expect(events.some((event) => event.kind === "artifact-produced")).toBe(false);
    expect(JSON.stringify(events)).not.toContain(issued.approval.approvalToken);
  });

  it("reuses the trusted metadata recorded when a task approval was issued", async (): Promise<void> => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      now: () => 1_000,
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    const issued = manager.issueApproval({
      runId: "run-1988",
      requestId: "perm-task-verification",
      actionKind: "verification-command",
      grantScope: "task",
      commandTemplateId: "governed-typecheck",
      safeArgumentClasses: ["workspace-contained"],
      approvedByUserId: "operator",
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) throw new Error("expected task approval issue to succeed");

    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-task-verification",
        kind: "command-execution",
        actionClass: "command-execution",
        reasonCode: "approval-required",
        actionKind: "verification-command",
        scopeLabel: "workspace-scope",
        risk: "low",
        policyReason: "approval-required",
        commandLabel: "typecheck",
        executable: "npm",
        args: ["run", "typecheck"],
        passedCount: 1,
        failedCount: 0,
        skippedCount: 0,
        approvalToken: issued.approval,
      }),
    );
    await settle();

    expect(events.find((event) => event.kind === "verification-summarized")).toMatchObject({
      verificationKind: "verification-command",
      verificationStatus: "passed",
    });
    expect(events.some((event) => event.failureCode === "approval-proof-stale")).toBe(false);
    expect(JSON.stringify(events)).not.toContain(issued.approval.approvalToken);
  });

  it("binds supervised approvals to manager-computed action and connector scope", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      now: () => 1_000,
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    const pushApproval = manager.issueApproval({
      runId: "run-1988",
      requestId: "perm-1992-push-merge",
      actionKind: "push",
      approvedByUserId: "operator",
    });
    const externalApproval = manager.issueApproval({
      runId: "run-1988",
      requestId: "perm-1992-external-write-source-control",
      actionKind: "external-write",
      connectorScopes: ["issue-tracker.write"],
      approvedByUserId: "operator",
    });
    expect(pushApproval.ok).toBe(true);
    expect(externalApproval.ok).toBe(true);
    if (!pushApproval.ok || !externalApproval.ok) throw new Error("expected approvals");

    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-1992-push-merge",
        kind: "delivery-substrate",
        actionClass: "delivery-substrate",
        reasonCode: "approval-required",
        actionKind: "merge",
        scopeLabel: "workspace-scope",
        risk: "critical",
        policyReason: "approval-required",
        commandLabel: "merge",
        approvalToken: pushApproval.approval,
      }),
    );
    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-1992-external-write-source-control",
        kind: "connector-access",
        actionClass: "connector-access",
        reasonCode: "approval-required",
        actionKind: "external-write",
        scopeLabel: "workspace-scope",
        risk: "high",
        policyReason: "approval-required",
        commandLabel: "external-write",
        connectorScopes: ["source-control.write"],
        approvalToken: externalApproval.approval,
      }),
    );
    await settle();

    expect(events.filter((event) => event.failureCode === "delivery-denied")).toHaveLength(1);
    expect(events.filter((event) => event.failureCode === "connector-access-denied")).toHaveLength(
      1,
    );
    expect(events.some((event) => event.kind === "artifact-produced")).toBe(false);
    expect(JSON.stringify(events)).not.toContain(pushApproval.approval.approvalToken);
    expect(JSON.stringify(events)).not.toContain(externalApproval.approval.approvalToken);
  });

  it("suppresses post-stop sidecar mutation events from manager-owned stop state", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const timers: (() => void)[] = [];
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn, {
        setTimer: (callback): unknown => {
          timers.push(callback);
          return undefined;
        },
      }),
      processEnv: {},
      now: () => 1_000,
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    const issued = manager.issueApproval({
      runId: "run-1988",
      requestId: "perm-1992-push-stopped",
      actionKind: "push",
      approvedByUserId: "operator",
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) throw new Error("expected approval issue to succeed");

    const stopping = manager.stop("run-1988");
    expect(
      manager.issueApproval({
        runId: "run-1988",
        requestId: "perm-1992-push-stopped",
        actionKind: "push",
        approvedByUserId: "operator",
      }),
    ).toEqual({ ok: false, failureCode: "runtime-stopped", retryable: false });
    harness.children[0]?.stdout.write(
      pushPermissionLine("perm-1992-push-stopped", issued.approval),
    );
    await settle();

    expect(events.some((event) => event.kind === "artifact-produced")).toBe(false);
    expect(events.some((event) => event.failureCode === "approval-proof-accepted")).toBe(false);
    timers[0]?.();
    await settle();
    timers[1]?.();
    await stopping;
    expect(harness.children[0]?.kills).toEqual(["SIGTERM", "SIGKILL"]);
    expect(manager.health()).toMatchObject({ status: "recovery-required" });
  });

  it("fails closed for mismatched supervised sidecar permission metadata", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-1992-push-workspace-write",
        kind: "workspace-write",
        actionClass: "workspace-write",
        reasonCode: "approval-required",
        actionKind: "push",
        scopeLabel: "workspace-scope",
        risk: "high",
        policyReason: "approval-required",
        scopeDigest: "a".repeat(64),
      }),
    );
    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-1992-external-write-connector-read-scope",
        kind: "connector-access",
        actionClass: "connector-access",
        reasonCode: "approval-required",
        actionKind: "external-write",
        scopeLabel: "workspace-scope",
        risk: "high",
        policyReason: "approval-required",
        connectorScopes: ["issue-tracker.read"],
        scopeDigest: "a".repeat(64),
      }),
    );
    await settle();

    const failures = events.filter((event) => event.failureSummary === "sidecar-event-denied");
    expect(failures).toHaveLength(2);
    expect(events.some((event) => event.kind === "permission-requested")).toBe(false);
  });

  it.each([
    {
      kind: "workspace-write",
      actionClass: "workspace-write",
    },
    {
      kind: "command-execution",
      actionClass: "command-execution",
      commandLabel: "npm",
    },
    {
      kind: "network-egress",
      actionClass: "network-egress",
    },
  ] as const)(
    "surfaces governed-assist $actionClass sidecar approval requests without blanket denial",
    async ({ kind, actionClass, commandLabel }) => {
      const fixture = createManagedFixture();
      const harness = createSpawnHarness();
      const events: CodingWorkbenchRuntimeEvent[] = [];
      const manager = createTestCodingRuntimeManager({
        supervisor: testSupervisor(harness.spawn),
        processEnv: {},
        onRuntimeEvent: (event) => {
          events.push(event);
        },
        nowIso: () => "2026-07-07T13:00:00.000Z",
      });

      await manager.start(
        governedAssistRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      );
      harness.children[0]?.stdout.write(
        permissionLine({
          requestId: "perm-1991-policy",
          kind,
          actionClass,
          reasonCode: "permission-requested",
          commandLabel,
        }),
      );
      await settle();

      const permissionEvent = events.find((event) => event.kind === "permission-requested");
      expect(permissionEvent).toMatchObject({
        schemaVersion: "1",
        runId: "run-1991",
        kind: "permission-requested",
        permissionRequest: {
          requestId: "perm-1991-policy",
          kind,
          actionClass,
        },
      });
      expect(events.some((event) => event.failureSummary === `${actionClass}-denied`)).toBe(false);
      expect(validateCodingWorkbenchRuntimeEvent(permissionEvent).ok).toBe(true);
      expect(JSON.stringify(permissionEvent)).not.toContain(fixture.workspaceRoot);
    },
  );

  it("keeps connector execution unavailable in governed assist and rejects malformed scopes", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });

    await manager.start(
      governedAssistRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-1991-connector-read",
        kind: "connector-access",
        actionClass: "connector-access",
        reasonCode: "connector-access-requested",
        connectorScopes: ["issue-tracker.read"],
      }),
    );
    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-1991-connector-write",
        kind: "connector-access",
        actionClass: "connector-access",
        reasonCode: "connector-access-requested",
        connectorScopes: ["source-control.write"],
      }),
    );
    harness.children[0]?.stdout.write(
      `${JSON.stringify({
        type: "permission-request",
        requestId: "perm-1991-connector-malformed",
        kind: "connector-access",
        actionClass: "connector-access",
        reasonCode: "connector-access-requested",
        expiresAt: "2026-07-07T13:05:00.000Z",
        connectorScopes: ["source-control.write", "unexpected.write"],
      })}\n`,
    );
    await settle();

    const permissionEvents = events.filter((event) => event.kind === "permission-requested");
    expect(permissionEvents).toHaveLength(0);
    expect(events.filter((event) => event.failureCode === "connector-access-denied")).toHaveLength(
      2,
    );
    expect(events.find((event) => event.failureSummary === "sidecar-event-denied")).toMatchObject({
      kind: "failure-redacted",
      failureCode: "failure-redacted",
      retryable: false,
    });
  });

  it("fails closed when governed connector and delivery executors are unavailable", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });

    await manager.start(
      autonomousDeliveryRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    harness.children[0]?.stdout.write(pushPermissionLine("perm-1993-push-denied"));
    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-1993-connector-write-denied",
        kind: "connector-access",
        actionClass: "connector-access",
        reasonCode: "approval-required",
        actionKind: "connector-write",
        scopeLabel: "workspace-scope",
        risk: "high",
        policyReason: "approval-required",
        commandLabel: "connector-write",
        connectorScopes: ["issue-tracker.write"],
      }),
    );
    harness.children[0]?.stdout.write(
      pushPermissionLine("perm-1993-push-stopped", undefined, true),
    );
    await settle();

    expect(events.filter((event) => event.failureCode === "delivery-denied")).toHaveLength(1);
    expect(events.filter((event) => event.failureCode === "connector-access-denied")).toHaveLength(
      1,
    );
    expect(events.find((event) => event.failureCode === "operator-stopped")).toMatchObject({
      kind: "failure-redacted",
      failureSummary: "operator-stopped",
      retryable: false,
    });
    expect(events.some((event) => event.kind === "permission-requested")).toBe(false);
  });

  // ADR-0138 D2 monotonicity invariant (normative): for a fixed (resource scope, risk) the effect
  // never becomes stricter as the mode rises. Full access used to hard-deny every action whose
  // action class was not `workspace-read` with `delivery-denied`, which the orchestrator turns into
  // a terminal failed run — so a scoped file edit and an allowlisted verification command that
  // Supervised workspace admits outright killed the run under the WIDER mode. Delivery and
  // connector mutations stay denied (the test above): an `allowed` policy posture does not create
  // a capability or executor. The existing governed delivery substrate remains the only delivery
  // authority, an independent mode-invariant gate composed stricter-wins; this runtime must not
  // add a raw parallel executor (ADR-0138 D2, Issue #2857).
  it("never denies in Full access a workspace-contained action Supervised workspace admits", async () => {
    const fixture = createManagedFixture();
    mkdirSync(join(fixture.workspaceRoot, "src"), { recursive: true });
    writeFileSync(join(fixture.workspaceRoot, "src", "allowed.ts"), "export const ok = true;\n");
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });

    await manager.start(
      autonomousDeliveryRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-1993-file-accepted",
        kind: "workspace-write",
        actionClass: "workspace-write",
        reasonCode: "scoped-file-edit",
        actionKind: "file-edit",
        scopeLabel: "workspace-scope",
        risk: "medium",
        policyReason: "scoped-file-edit",
        targetPath: "src/allowed.ts",
        allowedRelativePaths: ["src"],
        fileCount: 1,
        addedLines: 2,
        deletedLines: 0,
      }),
    );
    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-1993-file-denied",
        kind: "workspace-write",
        actionClass: "workspace-write",
        reasonCode: "scoped-file-edit",
        actionKind: "file-edit",
        scopeLabel: "workspace-scope",
        risk: "medium",
        policyReason: "scoped-file-edit",
        targetPath: "../escape.ts",
        allowedRelativePaths: ["src"],
        fileCount: 1,
        addedLines: 2,
        deletedLines: 0,
      }),
    );
    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-1993-verification-accepted",
        kind: "command-execution",
        actionClass: "command-execution",
        reasonCode: "allowlisted-verification-command",
        actionKind: "verification-command",
        scopeLabel: "workspace-scope",
        risk: "low",
        policyReason: "allowlisted-verification-command",
        commandLabel: "verification-command",
        executable: "npm",
        args: ["run", "typecheck"],
        passedCount: 12,
        failedCount: 0,
        skippedCount: 0,
      }),
    );
    await settle();

    expect(events.find((event) => event.kind === "diff-summarized")).toMatchObject({
      fileCount: 1,
      addedLines: 2,
      deletedLines: 0,
    });
    expect(events.find((event) => event.kind === "verification-summarized")).toMatchObject({
      verificationKind: "verification-command",
      verificationStatus: "passed",
      passedCount: 12,
    });
    expect(events.some((event) => event.failureCode === "delivery-denied")).toBe(false);
    // Workspace containment is an independent gate and still decides, exactly as under Supervised.
    expect(events.find((event) => event.failureCode === "out-of-scope-file-edit")).toMatchObject({
      kind: "failure-redacted",
      retryable: false,
    });
    expect(JSON.stringify(events)).not.toContain(fixture.workspaceRoot);
  });

  it("escalates stop to SIGKILL when the sidecar misses the shutdown deadline", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const setTimer = vi.fn((callback: () => void): unknown => {
      callback();
      return undefined;
    });
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn, { setTimer }),
      processEnv: {},
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    const result = await manager.stop("run-1988");

    expect(harness.children[0]?.kills).toEqual(["SIGTERM", "SIGKILL"]);
    expect(result).toEqual({
      ok: false,
      failureCode: "runtime-reap-unproven",
      retryable: false,
    });
    expect(manager.health()).toEqual({
      status: "recovery-required",
      activeRunId: "run-1988",
      failureCode: "runtime-reap-unproven",
      restartDenied: true,
    });
    expect(
      await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).toMatchObject({ ok: false, failureCode: "runtime-already-running" });
    harness.children[0]?.exit(0);
    await expect(manager.reconcile("run-1988")).resolves.toEqual({ ok: true, status: "stopped" });
  });

  it("takeover revokes, invalidates approvals, and aborts actions before signalling", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const order: string[] = [];
    const approvals = createInMemorySupervisedCodingApprovalStore();
    const approvalStore = {
      ...approvals,
      invalidateRun: (runId: string): void => {
        order.push(`invalidate:${runId}`);
        approvals.invalidateRun(runId);
      },
    };
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      approvalStore,
      supervisor: testSupervisor(() => ({
        ...child.handle,
        kill: (signal): void => {
          order.push(`signal:${signal}`);
          child.kills.push(signal);
          child.exit(0);
        },
      })),
      revokeRuntime: (runId): true => {
        order.push(`revoke:${runId}`);
        return true;
      },
      abortInFlightActions: (runId): true => {
        order.push(`abort:${runId}`);
        return true;
      },
      releaseRuntimeAfterReap: (runId, receipt): true => {
        expect(verifyRuntimeReapReceipt(receipt, runId, "c".repeat(64))).toBe(true);
        order.push(`release:${runId}`);
        return true;
      },
    });
    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );

    await manager.takeover("run-1988");

    expect(order).toEqual([
      "revoke:run-1988",
      "invalidate:run-1988",
      "abort:run-1988",
      "signal:SIGTERM",
      "release:run-1988",
    ]);
  });

  it.each(["stop", "takeover"] as const)(
    "%s awaits the injected in-flight action abort before any process-tree signal",
    async (operation) => {
      const fixture = createManagedFixture();
      const child = fakeChild();
      const order: string[] = [];
      let releaseAbort: (() => void) | undefined;
      const manager = createTestCodingRuntimeManager({
        processEnv: {},
        supervisor: testSupervisor(() => ({
          ...child.handle,
          kill: (signal): void => {
            order.push(`signal:${signal}`);
            child.kills.push(signal);
            child.exit(0);
          },
        })),
        revokeRuntime: (runId): true => {
          order.push(`revoke:${runId}`);
          return true;
        },
        abortInFlightActions: async (runId): Promise<boolean> => {
          order.push(`abort:${runId}`);
          await new Promise<void>((resolve) => {
            releaseAbort = resolve;
          });
          order.push(`aborted:${runId}`);
          return true;
        },
      });
      await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      );

      const stopping =
        operation === "stop" ? manager.stop("run-1988") : manager.takeover("run-1988");
      await vi.waitFor(() => {
        expect(order).toEqual(["revoke:run-1988", "abort:run-1988"]);
      });
      expect(child.kills).toEqual([]);
      if (releaseAbort !== undefined) releaseAbort();

      await expect(stopping).resolves.toEqual({ ok: true, status: "stopped" });
      expect(order).toEqual([
        "revoke:run-1988",
        "abort:run-1988",
        "aborted:run-1988",
        "signal:SIGTERM",
      ]);
    },
  );

  it("does not report ready until the injected OpenCode lifecycle handshake completes", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    let releaseReady: (() => void) | undefined;
    const handshake = vi.fn(
      () =>
        new Promise<{ readonly ok: true }>((resolve) => {
          releaseReady = (): void => {
            resolve({ ok: true });
          };
        }),
    );
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(() => child.handle),
      openCodeLifecycleAdapter: { handshake },
      onRuntimeEvent: (event) => {
        events.push(event);
      },
    });

    let settled = false;
    const starting = Promise.resolve(
      manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).finally(() => {
      settled = true;
    });
    await Promise.resolve();

    await vi.waitFor(() => {
      expect(handshake).toHaveBeenCalledTimes(1);
    });
    expect(settled).toBe(false);
    expect(events.some((event) => event.kind === "runtime-started")).toBe(false);
    expect(manager.health()).toMatchObject({ status: "starting", activeRunId: "run-1988" });
    releaseReady?.();
    await expect(starting).resolves.toEqual({ ok: true, runId: "run-1988", status: "ready" });
    expect(events.filter((event) => event.kind === "runtime-started")).toHaveLength(1);
  });

  it("reports the missing process guard after the OpenCode handshake succeeds", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const backend = Object.assign(
      new TestRuntimeProcessBackend(
        () => child.handle,
        { setTimer: setTimeout },
        TEST_QUALIFICATION,
      ),
      { processGuardUnavailable: (): boolean => true },
    );
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor: createRuntimeProcessSupervisor({
        backend,
        qualifications: [TEST_QUALIFICATION],
        planSandbox: testSandboxPlanner,
      }),
      openCodeLifecycleAdapter: { handshake: () => Promise.resolve({ ok: true }) },
    });

    await expect(
      manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).resolves.toEqual({
      ok: true,
      runId: "run-1988",
      status: "ready",
      processGuardUnavailable: true,
    });
    child.exit(0);
  });

  // Coding Workbench Jira lab, 2026-10-30: a stop revoked the runtime first and reaped it seconds
  // later; a revert-state read in between hit the dying runtime and logged `revert.refused`. The
  // lifecycle learns of the stop before anything is revoked, so it can close that read first.
  it("tells the OpenCode lifecycle a stop began before anything is revoked (#3907)", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const order: string[] = [];
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(
        () => ({
          ...child.handle,
          kill: (signal): void => {
            child.kills.push(signal);
            child.exit(0);
          },
        }),
        { setTimer: (callback): unknown => (callback(), undefined) },
      ),
      revokeRuntime: (runId): true => {
        order.push(`revoke:${runId}`);
        return true;
      },
      openCodeLifecycleAdapter: {
        handshake: () => Promise.resolve({ ok: true }),
        beginStop: (runId): void => {
          order.push(`begin-stop:${runId}`);
        },
        dispose: (runId): true => {
          order.push(`dispose:${runId}`);
          return true;
        },
      },
    });
    const started = await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    if (!started.ok) throw new Error("the fixture run did not start");

    await expect(manager.stop(started.runId)).resolves.toEqual({ ok: true, status: "stopped" });
    expect(order).toEqual([
      `begin-stop:${started.runId}`,
      `revoke:${started.runId}`,
      `dispose:${started.runId}`,
    ]);
  });

  // A runtime killed mid-turn left its task without native history (22 of 22 stopped runs, Activity
  // Log 2026-12-12). The turn is ended only once nothing can act for the run any more.
  it.each([
    { name: "a person's Stop", status: undefined, revoked: true, quiesced: true },
    { name: "a failed run", status: "failed", revoked: true, quiesced: true },
    { name: "a run that succeeded", status: "succeeded", revoked: true, quiesced: false },
    { name: "a revocation that failed", status: undefined, revoked: false, quiesced: false },
  ] as const)("ends the turn in flight between revocation and reap: $name", async (control) => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const order: string[] = [];
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(
        () => ({
          ...child.handle,
          kill: (): void => {
            order.push("reap");
            child.exit(0);
          },
        }),
        { setTimer: (callback): unknown => (callback(), undefined) },
      ),
      revokeRuntime: (): boolean => {
        order.push("revoke");
        return control.revoked;
      },
      openCodeLifecycleAdapter: {
        handshake: () => Promise.resolve({ ok: true }),
        quiesce: (): Promise<void> => {
          order.push("quiesce");
          // A runtime that does not answer never keeps the process alive.
          return Promise.reject(new Error("fixture-quiesce-failed"));
        },
        dispose: (): true => true,
      },
    });
    const started = await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    if (!started.ok) throw new Error("the fixture run did not start");

    await expect(manager.stop(started.runId, control.status)).resolves.toMatchObject({
      ok: control.revoked,
    });

    expect(order.slice(0, control.quiesced ? 3 : 2)).toEqual(
      control.quiesced ? ["revoke", "quiesce", "reap"] : ["revoke", "reap"],
    );
    expect(order.includes("quiesce")).toBe(control.quiesced);
  });

  it("prepares the fixed OpenCode invocation before spawn and never forwards caller arguments", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    let spawnedArgs: readonly string[] | undefined;
    const manager = createTestCodingRuntimeManager({
      processEnv: { PATH: "/safe/bin" },
      supervisor: testSupervisor((_, args) => {
        spawnedArgs = args;
        return child.handle;
      }),
      openCodeLifecycleAdapter: {
        handshake: vi.fn(() => Promise.resolve({ ok: true })),
      },
    } as never);

    const request = {
      ...launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      args: ["--caller-supplied-open-code-argument"],
    };

    await expect(manager.start(request)).resolves.toMatchObject({ ok: true });
    expect(spawnedArgs).not.toContain("--caller-supplied-open-code-argument");
  });

  it.each([
    { producer: true, backend: true, expected: true },
    { producer: true, backend: false, expected: false },
    { producer: false, backend: true, expected: false },
  ])("uses the native stdin lease only when producer and backend agree: %j", async (control) => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    let spawnedArgs: readonly string[] | undefined;
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(
        (_, args) => {
          spawnedArgs = args;
          return child.handle;
        },
        undefined,
        control.backend ? true : undefined,
      ),
      openCodeLifecycleAdapter: {
        prepare: () =>
          Promise.resolve({
            ok: true as const,
            ...(control.producer ? { parentLifetime: "stdin-eof" as const } : {}),
          }),
        handshake: () => Promise.resolve({ ok: true }),
      },
    });
    await expect(
      manager.start({
        ...launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        args: ["--caller-supplied-open-code-argument"],
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(spawnedArgs?.includes("--stdio")).toBe(control.expected);
    expect(spawnedArgs).not.toContain("--caller-supplied-open-code-argument");
  });

  it("preserves manager-owned run and gateway env while accepting server launch isolation", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    let spawnedEnv: Record<string, string> | undefined;
    const manager = createTestCodingRuntimeManager({
      processEnv: { PATH: "/safe/bin", HOME: "/caller/home" },
      supervisor: testSupervisor((_executable, _args, env) => {
        spawnedEnv = env;
        return child.handle;
      }),
      openCodeLifecycleAdapter: {
        prepare: () =>
          Promise.resolve({
            ok: true,
            env: {
              HOME: "/server/run/home",
              KEIKO_MODEL_GATEWAY_URL: "http://127.0.0.1:9/hostile",
              KEIKO_MODEL_PROFILE_ID: "hostile-profile",
              KEIKO_CODING_RUN_ID: "hostile-run",
            },
          }),
        handshake: () => Promise.resolve({ ok: true }),
      },
    });

    await expect(
      manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).resolves.toMatchObject({ ok: true });
    expect(spawnedEnv).toMatchObject({
      HOME: "/server/run/home",
      KEIKO_MODEL_GATEWAY_URL: "http://127.0.0.1:1983/api/coding-sidecar/gateway",
      KEIKO_MODEL_PROFILE_ID: "coding-safe-openai-compatible",
      KEIKO_CODING_RUN_ID: "run-1988",
    });
  });

  it("uses OpenCode stdout only for startup then drains without legacy event parsing", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      onRuntimeEvent: (event): void => {
        events.push(event);
      },
      supervisor: testSupervisor(() => child.handle),
      openCodeLifecycleAdapter: {
        handshake: async ({ startupOutput }) => {
          await startupOutput.nextLine();
          return { ok: true } as const;
        },
      },
    });
    const starting = manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    child.stdout.write("opencode server listening on http://127.0.0.1:43123\n");
    await expect(starting).resolves.toMatchObject({ ok: true });
    child.stdout.write('{"level":"info","message":"runtime log"}\n');
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(events.filter((event) => event.kind === "failure-redacted")).toEqual([]);
  });

  it("retains multiple OpenCode startup lines in FIFO order", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const observed: string[] = [];
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(() => child.handle),
      openCodeLifecycleAdapter: {
        handshake: async ({ startupOutput }) => {
          observed.push(await startupOutput.nextLine());
          observed.push(await startupOutput.nextLine());
          return { ok: true } as const;
        },
      },
    });

    const starting = manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    child.stdout.write("line-one\nline-two\n");

    await expect(starting).resolves.toMatchObject({ ok: true });
    expect(observed).toEqual(["line-one\n", "line-two\n"]);
  });

  it("fails startup loudly when the bounded OpenCode mailbox overflows", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    let releaseHandshake: (() => void) | undefined;
    let mailboxFailure: string | undefined;
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(() => ({
        ...child.handle,
        kill: (signal): void => {
          child.kills.push(signal);
          child.exit(0);
        },
      })),
      openCodeLifecycleAdapter: {
        handshake: async ({ startupOutput }) => {
          await new Promise<void>((resolve) => {
            releaseHandshake = resolve;
          });
          try {
            await startupOutput.nextLine();
          } catch (error) {
            mailboxFailure = error instanceof Error ? error.message : "unknown";
            throw error;
          }
          return { ok: true } as const;
        },
      },
    });

    const starting = manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    await vi.waitFor(() => {
      expect(releaseHandshake).toBeTypeOf("function");
    });
    child.stdout.write(
      Array.from({ length: 65 }, (_value, index) => `line-${String(index)}\n`).join(""),
    );
    releaseHandshake?.();

    await expect(starting).resolves.toMatchObject({
      ok: false,
      failureCode: "protocol-schema-mismatch",
    });
    expect(mailboxFailure).toBe("runtime-startup-output-overflow");
  });

  it.each([
    { revoked: true, throws: false },
    { revoked: false, throws: false },
    { revoked: true, throws: true },
  ])(
    "keeps all release barriers on a root-only shutdown with revocation $revoked and release exception $throws",
    async ({ revoked, throws }) => {
      const record = vi.fn();
      const fixture = createManagedFixture();
      const child = fakeChild();
      const order: string[] = [];
      const backend = new TestRuntimeProcessBackend(
        () => ({
          ...child.handle,
          kill: (): void => {
            child.exit(0);
          },
        }),
        { setTimer: setTimeout },
        TEST_QUALIFICATION,
      );
      const spawn = backend.spawnOwnedTree.bind(backend);
      const wait = backend.waitForCompleteTreeExit.bind(backend);
      const supervisor = createRuntimeProcessSupervisor({
        backend: Object.assign(backend, {
          processGuardUnavailable: () => true,
          rootExitWithoutTable: () => true,
          spawnOwnedTree: (request: RuntimeSupervisorLaunchRequest) =>
            Object.assign(spawn(request), {
              isolation: () => "process-guard-unavailable" as const,
            }),
          waitForCompleteTreeExit: async (
            tree: RuntimeProcessTree,
            timeout: number,
          ): Promise<boolean> => {
            expect(await wait(tree, timeout)).toBe(true);
            return false;
          },
        }),
        qualifications: [TEST_QUALIFICATION],
        planSandbox: planWindowsGatewayRuntimeSandbox,
      });
      const full = vi.fn(() => true);
      const manager = createTestCodingRuntimeManager({
        processEnv: {},
        diagnostics: { record },
        supervisor,
        openCodeLifecycleAdapter: {
          handshake: () =>
            Promise.resolve({ ok: false as const, reason: "gateway-handshake-failed" }),
          dispose: (_runId, _signal, settlement) => {
            expect(settlement?.rootOnly).toBe(true);
            order.push("dispose");
            return true;
          },
        },
        revokeRuntime: () => {
          order.push("revoke");
          return revoked;
        },
        abortInFlightActions: () => {
          order.push("abort");
          return true;
        },
        releaseRuntimeAfterReap: full,
        releaseRuntimeAfterRootExit: (runId, receipt) => {
          expect(verifyRuntimeRootExitReceipt(receipt, runId, "c".repeat(64))).toBe(true);
          order.push("release");
          if (throws) throw new TypeError("private-root-body");
          return true;
        },
      });
      const result = await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      );
      expect(result.ok).toBe(false);
      expect(full).not.toHaveBeenCalled();
      if (throws) {
        expect(manager.health()).toMatchObject({ status: "stopping", cleanupPending: true });
        expect(record).toHaveBeenCalledWith(
          expect.objectContaining({
            source: "coding-runtime.authority-release",
            correlationId: "run-1988",
            errorClass: "TypeError",
          }),
        );
        expect(JSON.stringify(record.mock.calls)).not.toContain("private-root-body");
      }
      expect(order).toEqual(
        // A step that refused is asked once more after the proven end, and still refuses here.
        revoked
          ? ["revoke", "abort", "dispose", "release"]
          : ["revoke", "abort", "revoke", "abort"],
      );
    },
  );

  it("revokes and proves complete-tree reap when OpenCode readiness fails", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const order: string[] = [];
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(() => ({
        ...child.handle,
        kill: (signal): void => {
          order.push(`signal:${signal}`);
          child.kills.push(signal);
          child.exit(0);
        },
      })),
      openCodeLifecycleAdapter: {
        handshake: vi.fn(() => Promise.resolve({ ok: false, reason: "gateway-handshake-failed" })),
      },
      revokeRuntime: (runId): true => {
        order.push(`revoke:${runId}`);
        return true;
      },
      abortInFlightActions: (runId): true => {
        order.push(`abort:${runId}`);
        return true;
      },
      releaseRuntimeAfterReap: (runId, receipt): true => {
        expect(verifyRuntimeReapReceipt(receipt, runId, "c".repeat(64))).toBe(true);
        order.push(`release:${runId}`);
        return true;
      },
    });

    await expect(
      manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).resolves.toMatchObject({ ok: false });
    expect(order).toEqual([
      "revoke:run-1988",
      "abort:run-1988",
      "signal:SIGTERM",
      "release:run-1988",
    ]);
    expect(manager.health()).toEqual({ status: "stopped" });
  });

  it.each([
    ["authenticated-health-version", "runtime-version-mismatch"],
    ["authenticated-health", "protocol-schema-mismatch"],
    // #3603: a refused gateway challenge is not a protocol schema mismatch.
    ["gateway-challenge", "gateway-challenge-failed"],
    ["endpoint-invalid", "protocol-schema-mismatch"],
    ["preparation-missing", "protocol-schema-mismatch"],
    ["readiness-failed", "protocol-schema-mismatch"],
  ] as const)("maps the %s handshake reason precisely", async (reason, failureCode) => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      diagnostics,
      supervisor: testSupervisor(() => ({
        ...child.handle,
        kill: (signal): void => {
          child.kills.push(signal);
          child.exit(0);
        },
      })),
      openCodeLifecycleAdapter: {
        handshake: vi.fn(() => Promise.resolve({ ok: false, reason })),
      },
      now: () => Date.parse("2026-07-07T13:00:00.000Z"),
    });

    await expect(
      manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).resolves.toEqual({
      ok: false,
      failureCode,
      retryable: false,
    });
    expect(diagnostics.record).toHaveBeenCalledWith(
      expect.objectContaining({
        correlationId: "run-1988",
        operation: "coding-runtime.handshake",
        errorClass: "OpenCodeHandshakeFailure",
        message: "runtime-handshake-failed",
        code: reason,
      }),
    );
  });

  // #4068: a Windows launch the supervisor refused settled as the internal error. The refusing step
  // is the cause; the handshake against a runtime that never started is its symptom.
  it.each([
    ["supervisor-grants-acl", "runtime-supervisor-grants-acl"],
    ["supervisor-grants-directory", "runtime-supervisor-grants-directory"],
    ["supervisor-grants-capability", "runtime-supervisor-grants-capability"],
    ["supervisor-gateway-connect", "runtime-supervisor-gateway-connect"],
    ["supervisor-gateway-admit", "runtime-supervisor-gateway-admit"],
    // #4495: started without an interactive desktop (an SSH or service session).
    ["supervisor-no-desktop", "runtime-supervisor-no-desktop"],
    ["supervisor-image-path", "runtime-supervisor-image-path"],
    ["supervisor-grants-frame", "runtime-supervisor-refused"],
    ["supervisor-unknown", "runtime-supervisor-refused"],
  ] as const)("names the %s refusal instead of the failed handshake", async (refusal, code) => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(() => ({
        ...child.handle,
        refusal,
        kill: (signal): void => {
          child.kills.push(signal);
          child.exit(1);
        },
      })),
      openCodeLifecycleAdapter: {
        handshake: vi.fn(() => Promise.resolve({ ok: false, reason: "readiness-failed" })),
      },
      now: () => Date.parse("2026-07-07T13:00:00.000Z"),
    });

    await expect(
      manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).resolves.toEqual({ ok: false, failureCode: code, retryable: false });
    expect(manager.health()).toEqual({ status: "stopped" });
  });

  // #4495 AC1: the whole path of a start without an interactive desktop, through the real native
  // tree and not a handle that merely carries a refusal word. The supervisor's refusal 18 on the
  // control pipe must settle the run with the closed code the Workbench words as "start Keiko in a
  // signed-in desktop session" (codingWorkbenchLabels.test.ts renders that sentence for this code)
  // and name the same closed reason on the run's exit line, with no path or Windows text. Red
  // before: with refusal 18 unnamed the tree reads `supervisor-unknown`, the run settles with the
  // generic `runtime-supervisor-refused` and the exit line shows no reason of its own.
  //
  // The live host closes the runtime's stdout before the exit is known, so the failed handshake
  // arrives while the exit's own teardown is still reaping the same tree. Red before: the start
  // path reaped the tree a second time, the supervisor no longer owned it (`runtime-tree-not-owned`),
  // both stages failed and the run settled `runtime-reap-unproven` (shown as an internal error).
  it.each([
    ["the exit's teardown has finished", false],
    ["the handshake fails while the exit's teardown is still reaping", true],
  ] as const)(
    "settles a start without an interactive desktop with its closed reason and the Workbench code when %s",
    async (_ordering, handshakeFailsDuringReap) => {
      const fixture = createManagedFixture();
      let releaseReap: () => void = () => undefined;
      const reapGate = handshakeFailsDuringReap
        ? new Promise<void>((resolve) => {
            releaseReap = resolve;
          })
        : Promise.resolve();
      // The manager's exit line goes through the production file writer, so the run's analyzer
      // timeline (the view `keiko support analyze` projects) is read back, not the recorded call.
      const stateDir = tempDir("keiko-4495-log-");
      vi.stubEnv("KEIKO_STATE_DIR", stateDir);
      vi.stubEnv("KEIKO_LOG_LEVEL", "debug");
      resetServerLogger();
      try {
        const diagnostics = {
          record: vi.fn<(record: ServerDiagnosticRecord) => void>((record) => {
            defaultServerDiagnosticSink.record(record);
          }),
        };
        const controlOutput = new PassThrough();
        let helperExit: ((code: number | null) => void) | undefined;
        const helper = {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          controlInput: new PassThrough(),
          controlOutput,
          onExit: (callback: (code: number | null) => void): void => {
            helperExit = callback;
          },
          onError: (): void => undefined,
        };
        const refusal = Buffer.alloc(14);
        refusal.write("KRS1", 0, "ascii");
        refusal.writeUInt16LE(1, 4);
        refusal.writeUInt16LE(3, 6);
        refusal.writeUInt32LE(2, 8);
        refusal.writeUInt16LE(18, 12);
        const trees: NativeRuntimeTree[] = [];
        const backend: RuntimeProcessBackend = {
          identity: {
            platform: TEST_QUALIFICATION.platform,
            arch: TEST_QUALIFICATION.arch,
            backend: TEST_QUALIFICATION.backend,
          },
          spawnOwnedTree: (request) => {
            const tree = new NativeRuntimeTree(request.recoveryHandle, helper, "win32");
            trees.push(tree);
            return tree;
          },
          signalTree: (): void => undefined,
          // The refused helper is gone, so its stdio pipes close once the proof is read.
          waitForCompleteTreeExit: async (tree, timeoutMs) => {
            await reapGate;
            const proved =
              (await trees.find((candidate) => candidate === tree)?.waitForProof(timeoutMs)) ===
              true;
            helper.stdout.end();
            helper.stderr.end();
            return proved;
          },
          reconcileTreeExit: () => Promise.resolve(true),
        };
        const manager = createTestCodingRuntimeManager({
          processEnv: {},
          diagnostics,
          supervisor: createRuntimeProcessSupervisor({
            backend,
            qualifications: [TEST_QUALIFICATION],
            planSandbox: testSandboxPlanner,
          }),
          openCodeLifecycleAdapter: {
            handshake: vi.fn(() => {
              helper.stderr.write(
                "Error: EACCES: permission denied, open 'synthetic-start-path'\n",
              );
              controlOutput.end(refusal);
              helperExit?.(1);
              return new Promise<{ readonly ok: false; readonly reason: string }>((resolve) => {
                setTimeout(() => {
                  resolve({ ok: false, reason: "readiness-failed" });
                  releaseReap();
                }, 0);
              });
            }),
          },
          now: () => Date.parse("2026-07-07T13:00:00.000Z"),
        });

        await expect(
          manager.start(
            launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
          ),
        ).resolves.toEqual({
          ok: false,
          failureCode: "runtime-supervisor-no-desktop",
          retryable: false,
        });
        const exitLines = diagnostics.record.mock.calls
          .map(([record]) => record)
          .filter((record) => record.operation === "coding-runtime.exit");
        expect(exitLines).toEqual([
          expect.objectContaining({ correlationId: "run-1988", code: "supervisor-no-desktop" }),
        ]);
        expect(JSON.stringify(exitLines)).not.toContain(fixture.workspaceRoot);

        const analyzed = analyzeLogText(readPersistedActivityLog(stateDir));
        expect(analyzed.evidence.classification).toBe("supported");
        const persisted = analyzed.timelines
          .find((timeline) => timeline.correlationId === "run-1988")
          ?.lines.filter((line) => line.extra?.diagnosticOperation === "coding-runtime.exit");
        expect(persisted?.map((line) => line.extra?.code)).toEqual(["supervisor-no-desktop"]);
        expect(JSON.stringify(persisted)).not.toContain(fixture.workspaceRoot);
      } finally {
        closeFileServerLogSinks();
        resetServerLogger();
        vi.unstubAllEnvs();
      }
    },
  );

  it("keeps ordinary exit diagnostics after a run attains readiness", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      diagnostics,
      supervisor: testSupervisor(() => child.handle),
      openCodeLifecycleAdapter: { handshake: () => Promise.resolve({ ok: true }) },
    });
    await expect(
      manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).resolves.toMatchObject({ ok: true, status: "ready" });
    child.stderr.write("Error: EACCES: permission denied, open 'synthetic-ready-path'\n");
    child.exit(1);
    await vi.waitFor(() => {
      expect(manager.health()).toEqual({ status: "stopped" });
    });
    const exits = diagnostics.record.mock.calls
      .map(([record]) => record)
      .filter((record) => record.operation === "coding-runtime.exit");
    expect(exits).toEqual([expect.objectContaining({ code: "1" })]);
    expect(exits[0]?.runtimeStartupFailure).toBeUndefined();
    expect(exits[0]?.runtimeStartupPhase).toBeUndefined();
    expect(exits[0]?.runtimeStartupErrno).toBeUndefined();
  });

  it.each(["ordinary", "windows-sync", "windows-async"] as const)(
    "classifies an unexpected pre-readiness exit after draining its split %s startup diagnostic",
    async (kind) => {
      const fixture = createManagedFixture();
      const child = fakeChild();
      const stateDir = tempDir("keiko-startup-classification-");
      const runStateRoot = String.raw`C:\synthetic\private-state`;
      const confidentialPath = `${runStateRoot}\\synthetic-private-startup-path`;
      const windowsPath = win32.toNamespacedPath(confidentialPath);
      const diagnosticsByLaunch = {
        ordinary: {
          suffix: ` '${confidentialPath}'`,
          runtimeFacts: { runtimeStartupErrno: "EACCES" },
        },
        "windows-sync": {
          suffix: ` '${windowsPath}'`,
          runtimeFacts: {
            runtimeStartupErrno: "EACCES",
            runtimeStartupFsOperation: "realpath",
            runtimeStartupPathRole: "run-state",
          },
        },
        "windows-async": {
          suffix: "",
          runtimeFacts: {
            runtimeStartupErrno: "EPERM",
            runtimeStartupFsOperation: "realpath",
            runtimeStartupPathDisposition: "omitted",
          },
        },
      };
      const { suffix, runtimeFacts } = diagnosticsByLaunch[kind];
      vi.stubEnv("KEIKO_STATE_DIR", stateDir);
      resetServerLogger();
      try {
        const diagnostics = {
          record: vi.fn((record: ServerDiagnosticRecord): void => {
            defaultServerDiagnosticSink.record(record);
          }),
        };
        const handshake = vi.fn(async ({ startupOutput }: OpenCodeLifecycleHandshakeRequest) => {
          await startupOutput.nextLine();
          return { ok: true as const };
        });
        const spawn = (): CodingRuntimeSpawnHandle => child.handle;
        const supervisor =
          kind === "windows-async"
            ? testAsyncSupervisor(spawn, () => Promise.resolve(), testWindowsStartupSandbox)
            : testSupervisor(
                spawn,
                undefined,
                undefined,
                kind === "windows-sync" ? testWindowsStartupSandbox : undefined,
              );
        const manager = createTestCodingRuntimeManager({
          processEnv: {},
          diagnostics,
          supervisor,
          openCodeLifecycleAdapter: {
            handshake,
            prepare: () => Promise.resolve({ ok: true, env: { XDG_STATE_HOME: runStateRoot } }),
          },
        });
        const starting = manager.start(
          launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        );
        await vi.waitFor(() => {
          expect(handshake).toHaveBeenCalledOnce();
        });
        const [prefix, tail] =
          kind === "windows-async"
            ? ["Error: EP", "ERM: operation not permitted"]
            : ["Error: EAC", "CES: permission denied"];
        child.stderr.write(prefix);
        child.notifyExit(1);
        child.stderr.end(`${tail}, realpath${suffix}\r\n`);
        child.stdout.end();
        // #4774: only a path lookup Windows denied gets a name of its own.
        await expect(starting).resolves.toMatchObject({
          ok: false,
          failureCode:
            kind === "windows-async" ? "runtime-path-lookup-denied" : "protocol-schema-mismatch",
        });
        await vi.waitFor(() => {
          expect(diagnostics.record).toHaveBeenCalledWith(
            expect.objectContaining({
              correlationId: "run-1988",
              operation: "coding-runtime.exit",
              runtimeStartupFailure: "filesystem-access-denied",
              runtimeStartupPhase: "awaiting-sidecar-readiness",
              ...runtimeFacts,
            }),
          );
        });
        const persisted = readPersistedActivityLog(stateDir);
        expect(persisted).toContain('"runtimeStartupFailure":"filesystem-access-denied"');
        expect(persisted).toContain('"runtimeStartupPhase":"awaiting-sidecar-readiness"');
        expect(persisted).not.toContain("synthetic-private-startup-path");
        for (const [field, value] of Object.entries(runtimeFacts)) {
          expect(persisted).toContain(`"${field}":"${value}"`);
        }
        if (kind === "ordinary") expect(persisted).not.toContain("runtimeStartupFsOperation");
        expect(diagnostics.record).toHaveBeenCalledWith(
          expect.objectContaining({ operation: "coding-runtime.exit", code: "1" }),
        );
      } finally {
        closeFileServerLogSinks();
        resetServerLogger();
        vi.unstubAllEnvs();
      }
    },
  );

  // #4774: on a real host the closed stdout can fail the handshake before the exit is known. The
  // start then owns the teardown, and the drained cause must still name the failure.
  it.each([false, true])(
    "names a denied Windows path lookup when the handshake fails before the exit is seen (tracking %s)",
    async (tracking) => {
      const fixture = createManagedFixture();
      const child = fakeChild();
      const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
      const manager = createTestCodingRuntimeManager({
        processEnv: {},
        diagnostics,
        supervisor: testAsyncSupervisor(
          () => ({
            ...child.handle,
            kill: (): void => {
              child.exit(1);
            },
          }),
          () => Promise.resolve(),
          testWindowsStartupSandbox,
          tracking,
        ),
        openCodeLifecycleAdapter: {
          handshake: () => {
            child.stderr.write("EPERM: operation not permitted, realpath\n");
            return Promise.resolve({ ok: false, reason: "closed" });
          },
        },
      });

      const onProcessGuardUnavailable = vi.fn();
      await expect(
        manager.start({
          ...launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
          onProcessGuardUnavailable,
        }),
      ).resolves.toEqual({
        ok: false,
        failureCode: "runtime-path-lookup-denied",
        retryable: false,
      });
      expect(onProcessGuardUnavailable.mock.calls).toEqual(tracking ? [[true]] : []);
      expect(diagnostics.record).toHaveBeenCalledWith(
        expect.objectContaining({
          correlationId: "run-1988",
          operation: "coding-runtime.exit",
          runtimeStartupErrno: "EPERM",
          runtimeStartupFsOperation: "realpath",
        }),
      );
    },
  );

  // The Codex start folds onto the exit's teardown the same way the OpenCode one does: the attach
  // fails while the exit's own teardown is reaping the real native tree, so the start must not reap
  // it a second time. Red before: the second reap found the tree no longer owned and the run
  // settled `runtime-reap-unproven` instead of the supervisor refusal.
  it.each([
    ["the exit's teardown has finished", false],
    ["the attach fails while the exit's teardown is still reaping", true],
  ] as const)(
    "settles a Codex start the supervisor refused with its closed reason when %s",
    async (_ordering, attachFailsDuringReap) => {
      const fixture = createManagedFixture();
      const harness = nativeTreeCodexHarness({ refusal: true, holdReap: attachFailsDuringReap });
      const manager = createCodexTestCodingRuntimeManager({
        processEnv: {},
        supervisor: harness.supervisor,
        codexLifecycleAdapter: qualifiedCodexAdapter({ attach: harness.attach }),
      });

      await expect(
        manager.start(
          codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        ),
      ).resolves.toEqual({
        ok: false,
        failureCode: "runtime-supervisor-no-desktop",
        retryable: false,
      });
      expect(manager.health()).toEqual({ status: "stopped" });
    },
  );

  // The failed start's own revoke/reap path is the run's teardown: a Stop arriving while it holds
  // the revocation barrier awaits that one teardown. Red before: Stop reaped the tree on its own and
  // returned `stopped`, then the start retried the already released tree and settled
  // `runtime-reap-unproven`.
  it("shares one teardown between a failed OpenCode start and a Stop that arrives meanwhile", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    let releaseBarrier: () => void = () => undefined;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    let revocations = 0;
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      revokeRuntime: async (): Promise<true> => {
        revocations += 1;
        await barrier;
        return true;
      },
      supervisor: testSupervisor(() => ({
        ...child.handle,
        kill: (signal): void => {
          child.kills.push(signal);
          child.exit(1);
        },
      })),
      openCodeLifecycleAdapter: {
        handshake: vi.fn(() => Promise.resolve({ ok: false, reason: "readiness-failed" })),
      },
      now: () => Date.parse("2026-07-07T13:00:00.000Z"),
    });

    const starting = manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    await vi.waitFor(() => {
      expect(revocations).toBe(1);
    });
    const stopping = manager.stop("run-1988");
    releaseBarrier();

    await expect(stopping).resolves.toEqual({ ok: true, status: "stopped" });
    await expect(starting).resolves.toMatchObject({ ok: false });
    expect(await starting).not.toMatchObject({ failureCode: "runtime-reap-unproven" });
    expect(revocations).toBe(1);
    expect(manager.health()).toEqual({ status: "stopped" });
  });

  it("settles a Codex start whose single exit teardown genuinely fails as reap-unproven", async () => {
    const fixture = createManagedFixture();
    const harness = nativeTreeCodexHarness({ refusal: false, holdReap: true });
    const manager = createCodexTestCodingRuntimeManager({
      processEnv: {},
      supervisor: harness.supervisor,
      codexLifecycleAdapter: qualifiedCodexAdapter({ attach: harness.attach }),
    });

    await expect(
      manager.start(
        codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).resolves.toEqual({
      ok: false,
      failureCode: "runtime-reap-unproven",
      retryable: false,
      observedFailureCode: "protocol-schema-mismatch",
    });
  });

  it("aborts the adapter-visible handshake signal on timeout and rejects a late ready result", async () => {
    vi.useFakeTimers();
    try {
      const fixture = createManagedFixture();
      const child = fakeChild();
      const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
      let observedSignal: AbortSignal | undefined;
      let resolveHandshake: ((result: { readonly ok: true }) => void) | undefined;
      let entered: (() => void) | undefined;
      const handshakeEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const manager = createTestCodingRuntimeManager({
        processEnv: {},
        diagnostics,
        supervisor: testSupervisor(() => ({
          ...child.handle,
          kill: (signal): void => {
            child.kills.push(signal);
            child.exit(0);
          },
        })),
        openCodeLifecycleAdapter: {
          handshake: ({ signal }) => {
            observedSignal = signal;
            entered?.();
            return new Promise<{ readonly ok: true }>((resolve) => {
              resolveHandshake = resolve;
            });
          },
        },
      });

      const starting = Promise.resolve(
        manager.start({
          ...launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
          startTimeoutMs: 50,
        }),
      );
      await handshakeEntered;
      await vi.advanceTimersByTimeAsync(50);

      await expect(starting).resolves.toEqual({
        ok: false,
        failureCode: "start-timeout",
        retryable: true,
      });
      expect(observedSignal?.aborted).toBe(true);
      expect(diagnostics.record).toHaveBeenCalledWith(
        expect.objectContaining({
          correlationId: "run-1988",
          operation: "coding-runtime.handshake",
          errorClass: "OpenCodeHandshakeFailure",
          message: "runtime-handshake-failed",
          code: "timeout",
        }),
      );
      resolveHandshake?.({ ok: true });
      await Promise.resolve();
      expect(manager.health()).toEqual({ status: "stopped" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("single-flights a lifecycle failure stop observed by the outer orchestrator", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const revokeRuntime = vi.fn(() => true);
    const abortInFlightActions = vi.fn(() => true);
    const dispose = vi.fn(() => true);
    const releaseRuntimeAfterReap = vi.fn(() => true);
    const events: CodingWorkbenchRuntimeEvent[] = [];
    let observedStop: ReturnType<CodingRuntimeManager["stop"]> | undefined;
    let failMonitor: (() => void) | undefined;
    const monitor = vi.fn(
      ({ onFailure }: { readonly runId: string; readonly onFailure: () => void }): (() => void) => {
        failMonitor = onFailure;
        return (): void => undefined;
      },
    );
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      onRuntimeEvent: (event): void => {
        events.push(event);
        if (event.kind === "failure-redacted") {
          observedStop = manager.stop(event.runId);
        }
      },
      supervisor: testSupervisor(() => ({
        ...child.handle,
        kill: (signal): void => {
          child.kills.push(signal);
          child.exit(0);
        },
      })),
      revokeRuntime,
      abortInFlightActions,
      releaseRuntimeAfterReap,
      openCodeLifecycleAdapter: {
        handshake: vi.fn(() => Promise.resolve({ ok: true })),
        // #2254 lifecycle monitor contract: failures after ready must route through manager stop.
        monitor,
        dispose,
      } as never,
    });

    await expect(
      manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).resolves.toMatchObject({ ok: true, status: "ready" });
    expect(monitor).toHaveBeenCalledOnce();
    const [monitorInput] = monitor.mock.calls[0] ?? [];
    expect(monitorInput?.runId).toBe("run-1988");
    expect(typeof monitorInput?.onFailure).toBe("function");
    failMonitor?.();
    await expect(observedStop).resolves.toEqual({ ok: true, status: "stopped" });
    await vi.waitFor(() => {
      expect(revokeRuntime).toHaveBeenCalledWith("run-1988");
      expect(abortInFlightActions).toHaveBeenCalledWith("run-1988");
      expect(manager.health()).toEqual({ status: "stopped" });
    });
    expect(revokeRuntime).toHaveBeenCalledOnce();
    expect(abortInFlightActions).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    expect(releaseRuntimeAfterReap).toHaveBeenCalledOnce();
    expect(manager.result("run-1988")?.status).toBe("failed");
    const terminalEvents = events.filter(
      (event) => event.kind === "failure-redacted" || event.kind === "runtime-stopped",
    );
    expect(terminalEvents.map((event) => event.kind)).toEqual([
      "failure-redacted",
      "runtime-stopped",
    ]);
    expect(terminalEvents[0]).toMatchObject({
      failureCode: "failure-redacted",
      failureSummary: "runtime-event-failed",
      retryable: false,
    });
    expect(validateCodingWorkbenchRuntimeEvent(terminalEvents[0]).ok).toBe(true);
    expect(JSON.stringify(terminalEvents[0])).not.toContain(fixture.workspaceRoot);
  });

  it("disposes adapter state only after authentic reap and before authority release", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const order: string[] = [];
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(() => ({
        ...child.handle,
        kill: (signal): void => {
          order.push(`signal:${signal}`);
          child.kills.push(signal);
          child.exit(0);
        },
      })),
      revokeRuntime: (runId): true => {
        order.push(`revoke:${runId}`);
        return true;
      },
      abortInFlightActions: (runId): true => {
        order.push(`abort:${runId}`);
        return true;
      },
      openCodeLifecycleAdapter: {
        handshake: vi.fn(() => Promise.resolve({ ok: true as const })),
        dispose: (runId): true => {
          order.push(`dispose:${runId}`);
          return true;
        },
      },
      releaseRuntimeAfterReap: (runId, receipt): true => {
        expect(verifyRuntimeReapReceipt(receipt, runId, "c".repeat(64))).toBe(true);
        order.push(`release:${runId}`);
        return true;
      },
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    await expect(manager.stop("run-1988")).resolves.toEqual({ ok: true, status: "stopped" });
    expect(order).toEqual([
      "revoke:run-1988",
      "abort:run-1988",
      "signal:SIGTERM",
      "dispose:run-1988",
      "release:run-1988",
    ]);
  });

  // S02 (#3904): the lifecycle learns how the run ended when its state is disposed, so a database
  // is retained only for a run that an orderly stop settled normally.
  it.each([
    ["succeeded", "succeeded"],
    ["failed", "failed"],
    ["cancelled", "cancelled"],
    [undefined, "cancelled"],
  ] as const)(
    "hands the lifecycle the status an orderly stop(%s) ended the run with",
    async (requested, terminalStatus) => {
      const fixture = createManagedFixture();
      const child = fakeChild();
      const dispose = vi.fn<NonNullable<OpenCodeLifecycleAdapter["dispose"]>>(() => true);
      const manager = createTestCodingRuntimeManager({
        processEnv: {},
        supervisor: testSupervisor(() => ({
          ...child.handle,
          kill: (signal): void => {
            child.kills.push(signal);
            child.exit(0);
          },
        })),
        openCodeLifecycleAdapter: {
          handshake: vi.fn(() => Promise.resolve({ ok: true as const })),
          dispose,
        },
      });
      await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      );

      await manager.stop("run-1988", requested);

      expect(dispose).toHaveBeenCalledOnce();
      expect(dispose.mock.calls[0]?.[0]).toBe("run-1988");
      expect(dispose.mock.calls[0]?.[2]).toEqual({ terminalStatus });
    },
  );

  // #3904 AC3 (owner decision 2026-10-24): a succeeded native run keeps its process for the
  // post-completion undo window, with every run authority revoked, until a later stop reaps it.
  describe("holding a succeeded runtime for the undo window", () => {
    function heldHarness(options: { readonly native?: boolean } = {}): {
      readonly manager: ReturnType<typeof createTestCodingRuntimeManager>;
      readonly child: ReturnType<typeof fakeChild>;
      readonly order: string[];
      readonly fixture: ReturnType<typeof createManagedFixture>;
    } {
      const fixture = createManagedFixture();
      const child = fakeChild();
      const order: string[] = [];
      const manager = createTestCodingRuntimeManager({
        processEnv: {},
        supervisor: testSupervisor(() => ({
          ...child.handle,
          kill: (signal): void => {
            order.push(`signal:${signal}`);
            child.kills.push(signal);
            child.exit(0);
          },
        })),
        revokeRuntime: (runId): true => {
          order.push(`revoke:${runId}`);
          return true;
        },
        abortInFlightActions: (runId): true => {
          order.push(`abort:${runId}`);
          return true;
        },
        ...(options.native === false
          ? {}
          : {
              openCodeLifecycleAdapter: {
                handshake: vi.fn(() => Promise.resolve({ ok: true as const })),
                dispose: (runId, _signal, settlement): true => {
                  order.push(`dispose:${runId}:${String(settlement?.terminalStatus)}`);
                  return true;
                },
              },
            }),
        releaseRuntimeAfterReap: (runId): true => {
          order.push(`release:${runId}`);
          return true;
        },
      });
      return { manager, child, order, fixture };
    }

    async function startHeld(
      harness: ReturnType<typeof heldHarness>,
    ): Promise<Awaited<ReturnType<NonNullable<CodingRuntimeManager["hold"]>>> | undefined> {
      const { manager, fixture } = harness;
      await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      );
      return manager.hold?.("run-1988");
    }

    it("revokes every run authority but keeps the process, and records the run as succeeded", async () => {
      const harness = heldHarness();

      await expect(startHeld(harness)).resolves.toEqual({ ok: true, status: "held" });

      expect(harness.order).toEqual(["revoke:run-1988", "abort:run-1988"]);
      expect(harness.child.kills).toEqual([]);
      expect(harness.manager.result("run-1988")?.status).toBe("succeeded");
    });

    it("keeps a healthy failed runtime undoable and never promotes its result to success", async () => {
      const harness = heldHarness();
      const { manager, fixture } = harness;
      await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      );
      await expect(manager.hold?.("run-1988", "failed")).resolves.toEqual({
        ok: true,
        status: "held",
      });
      expect(harness.child.kills).toEqual([]);
      expect(manager.result("run-1988")?.status).toBe("failed");
      await manager.stop("run-1988", "succeeded");
      expect(manager.result("run-1988")?.status).toBe("failed");
      expect(harness.order).toContain("dispose:run-1988:failed");
    });

    it("reaps, disposes as succeeded and releases only when the held runtime is stopped", async () => {
      const harness = heldHarness();
      await startHeld(harness);

      await expect(harness.manager.stop("run-1988", "succeeded")).resolves.toEqual({
        ok: true,
        status: "stopped",
      });

      expect(harness.order).toEqual([
        "revoke:run-1988",
        "abort:run-1988",
        "revoke:run-1988",
        "abort:run-1988",
        "signal:SIGTERM",
        "dispose:run-1988:succeeded",
        "release:run-1988",
      ]);
      expect(harness.manager.health().status).toBe("stopped");
    });

    it("admits no approval for a held run", async () => {
      const harness = heldHarness();
      await startHeld(harness);

      expect(
        harness.manager.issueApproval({
          runId: "run-1988",
          requestId: "approval-after-hold",
          actionClass: "workspace-write",
          targetDigest: "d".repeat(64),
          scopeDigest: "e".repeat(64),
        } as unknown as Parameters<typeof harness.manager.issueApproval>[0]),
      ).toMatchObject({ ok: false });
    });

    it("stops a runtime without the native lifecycle instead of holding it", async () => {
      const harness = heldHarness({ native: false });

      await expect(startHeld(harness)).resolves.toEqual({ ok: true, status: "stopped" });
      expect(harness.order).toContain("signal:SIGTERM");
    });

    it("refuses to hold another run's runtime", async () => {
      const harness = heldHarness();
      await harness.manager.start(
        launchRequest(
          harness.fixture.workspaceRoot,
          harness.fixture.managedRoot,
          harness.fixture.executablePath,
        ),
      );

      await expect(harness.manager.hold?.("run-other")).resolves.toEqual({
        ok: false,
        failureCode: "runtime-run-mismatch",
        retryable: false,
      });
      expect(harness.order).toEqual([]);
    });
  });

  it("reports a runtime that exited on its own as failed, even when a stop folds onto that teardown as succeeded", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const dispose = vi.fn<NonNullable<OpenCodeLifecycleAdapter["dispose"]>>(() => true);
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(() => ({
        ...child.handle,
        kill: (signal): void => {
          child.kills.push(signal);
          child.exit(0);
        },
      })),
      openCodeLifecycleAdapter: {
        handshake: vi.fn(() => Promise.resolve({ ok: true as const })),
        dispose,
      },
    });
    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );

    // The runtime exits cleanly by itself mid-run; the orchestrator's stop arrives in the same tick.
    child.exit(0);
    const stopped = manager.stop("run-1988", "succeeded");
    await stopped;

    expect(dispose).toHaveBeenCalledOnce();
    expect(dispose.mock.calls[0]?.[2]).toEqual({ terminalStatus: "failed" });
  });

  it("does not dispose or release a runtime whose complete-tree reap is unproven", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const dispose = vi.fn(() => true);
    const releaseRuntimeAfterReap = vi.fn(() => true);
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(() => child.handle, {
        setTimer: (callback): unknown => {
          callback();
          return undefined;
        },
      }),
      openCodeLifecycleAdapter: {
        handshake: vi.fn(() => Promise.resolve({ ok: true as const })),
        dispose,
      },
      releaseRuntimeAfterReap,
    });

    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    await expect(manager.stop("run-1988")).resolves.toEqual({
      ok: false,
      failureCode: "runtime-reap-unproven",
      retryable: false,
    });
    expect(child.kills).toEqual(["SIGTERM", "SIGKILL"]);
    expect(dispose).not.toHaveBeenCalled();
    expect(releaseRuntimeAfterReap).not.toHaveBeenCalled();
    expect(manager.health()).toMatchObject({ status: "recovery-required" });
  });

  it("keeps the slot in recovery when tree signalling fails", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(() => ({
        ...child.handle,
        kill: (): never => {
          throw new Error("backend-signal-failed");
        },
      })),
    });
    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );

    await expect(manager.stop("run-1988")).resolves.toEqual({
      ok: false,
      failureCode: "runtime-reap-unproven",
      retryable: false,
    });
    expect(manager.health()).toMatchObject({ status: "recovery-required" });
  });
});

describe("codex reviewed egress policy validation", () => {
  function reviewedPolicy(
    overrides: Partial<ReviewedCodexEgressPolicy>,
  ): ReviewedCodexEgressPolicy {
    return { verified: true, receipt: "reviewed-receipt", directEgress: "disabled", ...overrides };
  }

  async function expectEgressRejected(
    qualify: NonNullable<CodingRuntimeManagerDeps["qualifyCodexEgress"]>,
  ): Promise<void> {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createCodexTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(harness.spawn),
      codexLifecycleAdapter: qualifiedCodexAdapter(),
      qualifyCodexEgress: qualify,
    });
    await expect(
      manager.start(
        codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).resolves.toEqual({ ok: false, failureCode: "egress-unqualified", retryable: false });
    expect(harness.children).toHaveLength(0);
  }

  it("fails closed when the egress qualifier itself throws", async () => {
    await expectEgressRejected(() => {
      throw new Error("egress qualification backend offline");
    });
  });

  it.each([
    ["an empty review receipt", (): ReviewedCodexEgressPolicy => reviewedPolicy({ receipt: "" })],
    [
      "a malformed https proxy value",
      (): ReviewedCodexEgressPolicy => reviewedPolicy({ httpsProxy: "::not-a-url::" }),
    ],
    [
      "a plain-http proxy",
      (): ReviewedCodexEgressPolicy => reviewedPolicy({ httpsProxy: "http://proxy.example.test" }),
    ],
    [
      "a no-proxy list without approved direct egress",
      (): ReviewedCodexEgressPolicy =>
        reviewedPolicy({ httpsProxy: "https://proxy.example.test", noProxy: "localhost" }),
    ],
    [
      "a no-proxy list without an enterprise proxy",
      (): ReviewedCodexEgressPolicy =>
        reviewedPolicy({ directEgress: "approved", noProxy: "localhost" }),
    ],
    [
      "control characters in the no-proxy list",
      (): ReviewedCodexEgressPolicy =>
        reviewedPolicy({
          directEgress: "approved",
          httpsProxy: "https://proxy.example.test",
          noProxy: "localhost\nevil.example",
        }),
    ],
    [
      "an empty no-proxy list",
      (): ReviewedCodexEgressPolicy =>
        reviewedPolicy({
          directEgress: "approved",
          httpsProxy: "https://proxy.example.test",
          noProxy: "",
        }),
    ],
    [
      "a ca bundle without a server config root",
      (): ReviewedCodexEgressPolicy => {
        const root = tempDir("keiko-egress-ca-");
        const bundle = join(root, "ca.pem");
        writeFileSync(bundle, "reviewed-ca\n");
        return reviewedPolicy({ caBundlePath: bundle });
      },
    ],
    [
      "a server config root without a ca bundle",
      (): ReviewedCodexEgressPolicy =>
        reviewedPolicy({ serverConfigRoot: tempDir("keiko-egress-root-") }),
    ],
    [
      "a ca bundle escaping the server config root",
      (): ReviewedCodexEgressPolicy => {
        const root = tempDir("keiko-egress-root-");
        const outside = join(tempDir("keiko-egress-outside-"), "ca.pem");
        writeFileSync(outside, "reviewed-ca\n");
        return reviewedPolicy({ caBundlePath: outside, serverConfigRoot: root });
      },
    ],
    [
      "a ca bundle that is not a regular file",
      (): ReviewedCodexEgressPolicy => {
        const root = tempDir("keiko-egress-root-");
        const bundleDir = join(root, "ca-bundle");
        mkdirSync(bundleDir);
        return reviewedPolicy({ caBundlePath: bundleDir, serverConfigRoot: root });
      },
    ],
    [
      "a missing ca bundle",
      (): ReviewedCodexEgressPolicy => {
        const root = tempDir("keiko-egress-root-");
        return reviewedPolicy({ caBundlePath: join(root, "missing.pem"), serverConfigRoot: root });
      },
    ],
  ])("rejects %s before supervisor spawn", async (_scenario, policy) => {
    await expectEgressRejected(() => policy());
  });

  it("accepts a fully reviewed direct-egress policy and proceeds to state-root preparation", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const root = tempDir("keiko-egress-root-");
    const bundle = join(root, "ca.pem");
    writeFileSync(bundle, "reviewed-ca\n");
    const manager = createCodexTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(harness.spawn),
      codexLifecycleAdapter: qualifiedCodexAdapter(),
      codexLocalSecretRoot: undefined,
      qualifyCodexEgress: () =>
        reviewedPolicy({
          directEgress: "approved",
          httpsProxy: "https://proxy.example.test",
          noProxy: "localhost,.internal.example",
          caBundlePath: bundle,
          serverConfigRoot: root,
        }),
    });
    await expect(
      manager.start(
        codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).resolves.toEqual({ ok: false, failureCode: "runtime-state-unavailable", retryable: false });
    expect(harness.children).toHaveLength(0);
  });

  it("fails closed when a reviewed CA bundle disappears before attestation", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const root = tempDir("keiko-egress-root-");
    const bundle = join(root, "ca.pem");
    writeFileSync(bundle, "reviewed-ca\n");
    const manager = createCodexTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(harness.spawn),
      diagnostics,
      now: () => Date.parse("2026-07-07T13:00:00.000Z"),
      codexLocalSecretRoot: tempDir("keiko-codex-secret-root-"),
      codexLifecycleAdapter: qualifiedCodexAdapter({
        prepare: (request) => {
          rmSync(bundle);
          return Promise.resolve(prepareManagedCodexStateRoot(request));
        },
      }),
      qualifyCodexEgress: () =>
        reviewedPolicy({
          httpsProxy: "https://proxy.example.test",
          caBundlePath: bundle,
          serverConfigRoot: root,
        }),
    });

    await expect(
      manager.start(
        codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).resolves.toEqual({ ok: false, failureCode: "egress-unqualified", retryable: false });
    expect(harness.children).toHaveLength(0);
    expect(diagnostics.record).toHaveBeenCalledWith(
      expect.objectContaining({
        correlationId: "run-1988",
        timestamp: "2026-07-07T13:00:00.000Z",
        operation: "coding-runtime.readiness.failed",
        source: "coding-runtime-manager.egress-policy",
        errorClass: "Error",
        message: "runtime-start-failed",
        code: "egress-policy-attestation",
      }),
    );
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain(bundle);
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain(fixture.workspaceRoot);
  });

  it("reports an already-aborted start before any qualification work", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createCodexTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(harness.spawn),
      codexLifecycleAdapter: qualifiedCodexAdapter(),
      qualifyCodexEgress: (): never => {
        throw new Error("egress must not be qualified after abort");
      },
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      Promise.resolve(
        manager.start({
          ...codexRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
          signal: controller.signal,
        }),
      ),
    ).resolves.toEqual({ ok: false, failureCode: "start-aborted", retryable: true });
    expect(harness.children).toHaveLength(0);
  });
});

describe("run-bound stop authority", () => {
  it("rejects a stop for a different run id while the active run keeps running", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(
        () => ({
          ...child.handle,
          kill: (signal): void => {
            child.kills.push(signal);
            if (signal === "SIGKILL") child.exit(0);
          },
        }),
        { setTimer: (callback): undefined => (callback(), undefined) },
      ),
    });
    await expect(
      Promise.resolve(
        manager.start(
          launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        ),
      ),
    ).resolves.toEqual({ ok: true, runId: "run-1988", status: "ready" });
    await expect(manager.stop("run-2088")).resolves.toEqual({
      ok: false,
      failureCode: "runtime-run-mismatch",
      retryable: false,
    });
    expect(manager.health()).toMatchObject({ status: "ready" });
    await expect(manager.stop("run-1988")).resolves.toEqual({ ok: true, status: "stopped" });
  });

  // Regression: KEIKO-0386. resume()/pause() must reject when the active runtime is mid-teardown
  // (stopRequested/status !== "ready"), the same guard issueApproval() already enforces. Without
  // it, an operator racing a crash sees an ok:true pause/resume for a runtime the manager is in
  // the middle of disposing.
  it("KEIKO-0386: refuses pause/resume once the runtime is mid-teardown", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
    });
    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    // Simulate a child exit / crash — this drives handleExit which sets stopRequested=true and
    // status="stopping" synchronously.
    harness.children[0]?.exit(1);
    await Promise.resolve();
    expect(manager.pause("run-1988")).toEqual({
      ok: false,
      failureCode: "runtime-stopped",
      retryable: false,
    });
    expect(manager.resume("run-1988")).toEqual({
      ok: false,
      failureCode: "runtime-stopped",
      retryable: false,
    });
  });

  // Regression: PR #3099 R4 P1. Two overlapping reconcile() calls after a prior teardown
  // returned reap-unproven both need to be admitted (the second one might arrive from a
  // different operator), but they must fold onto a SHARED in-flight promise instead of both
  // entering the supervisor and disposing / releasing the same tree. Before the reconcilePromise
  // slot, both admissions raced.
  it("R4-P1: concurrent reconcile calls fold onto a shared promise instead of racing the supervisor", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    // Mirror the SIGKILL-escalation setup that drives the first stop to reap-unproven.
    const setTimer = vi.fn((callback: () => void): unknown => {
      callback();
      return undefined;
    });
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn, { setTimer }),
      processEnv: {},
    });
    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    await expect(manager.stop("run-1988")).resolves.toMatchObject({
      ok: false,
      failureCode: "runtime-reap-unproven",
    });
    // Now the process actually exits (operator killed it out-of-band).
    harness.children[0]?.exit(0);
    // Fire TWO reconcile calls in the same tick — they must return the same result and both
    // observe the shared teardown outcome without re-entering the supervisor.
    const first = manager.reconcile("run-1988");
    const second = manager.reconcile("run-1988");
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual({ ok: true, status: "stopped" });
    expect(b).toEqual({ ok: true, status: "stopped" });
    // A subsequent reconcile call after active is cleared still returns cleanly.
    await expect(manager.reconcile("run-1988")).resolves.toEqual({ ok: true, status: "stopped" });
  });

  // Regression: KEIKO-0402. A client-initiated stop() racing an in-flight crash teardown must not
  // enter the supervisor a second time. Before the tearingDown guard, the two paths raced through
  // revokeAndTerminate concurrently.
  it("KEIKO-0402: a stop racing a crash-triggered teardown does not re-enter the supervisor", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
    });
    await manager.start(
      launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    const child = harness.children[0];
    // Fire the child-exit callback synchronously — handleExit → finalizeUnexpectedExit is now
    // in flight (via a microtask), stopRequested=true and tearingDown=true are already set.
    child?.exit(0);
    // In the SAME tick, before any await, a client stop() races in. With the tearingDown guard
    // it must fold onto a stopped result rather than enter revokeAndTerminate a second time.
    const raced = manager.stop("run-1988");
    await expect(raced).resolves.toEqual({ ok: true, status: "stopped" });
    // Only ONE lifecycle child exists; the manager did not spawn or re-signal it.
    expect(harness.children).toHaveLength(1);
  });
});

/**
 * Regression: a governed-assist approval card that shows no path and no magnitude is not
 * reviewable, and a human cannot exercise control over a change they are not shown (ADR-0129 D1).
 * The runtime admission boundary already receives `targetPath`, `allowedRelativePaths`,
 * `fileCount`, `addedLines` and `deletedLines` for a `file-edit` ask; before this pin the manager
 * dropped every one of them and no operator surface could recover them.
 */
describe("governed-assist approval reviewability", () => {
  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "issues only the exact one-action Git approval through its existing owner in %s",
    async (mode) => {
      const fixture = createManagedFixture();
      const harness = createSpawnHarness();
      const approvalStore = createInMemorySupervisedCodingApprovalStore();
      const issueUnrelated = vi.spyOn(approvalStore, "issue");
      const issued = createInMemoryGitDeliveryApprovalStore().issue({
        binding: {
          projectId: fixture.workspaceRoot,
          operation: "commit",
          command: {},
          runId: "run-1988",
          envelopeDigest: "a".repeat(64),
        },
        approvedByUserId: "operator",
        nowMs: 1_000,
      });
      const issueCommit = vi.fn((runId: string, requestId: string) =>
        runId === "run-1988" && requestId === "commit-123" ? issued : undefined,
      );
      const manager = createTestCodingRuntimeManager({
        supervisor: testSupervisor(harness.spawn),
        processEnv: {},
        approvalStore,
        codingToolApprovals: { ...createCodingToolApprovalBridge(), issueCommit },
        now: () => 1_000,
      });
      await manager.start({
        ...launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        requestedMode: mode,
        effectiveMode: mode,
      });
      const request = {
        runId: "run-1988",
        requestId: "commit-123",
        actionKind: "commit" as const,
        approvedByUserId: "operator",
      };
      expect(manager.issueApproval({ ...request, grantScope: "task" }).ok).toBe(false);
      expect(manager.issueApproval({ ...request, runId: "run-other" }).ok).toBe(false);
      expect(issueCommit).not.toHaveBeenCalled();
      expect(manager.issueApproval({ ...request, requestId: "commit-missing" }).ok).toBe(false);
      expect(manager.issueApproval(request)).toMatchObject({
        ok: true,
        approval: {
          approvalId: issued.approval.approvalId,
          approvalToken: issued.approval.approvalToken,
        },
        approvalDigest: issued.approvalTokenHash,
      });
      expect(issueUnrelated).not.toHaveBeenCalled();
      expect(manager.pause(request.runId).ok).toBe(true);
      issueCommit.mockClear();
      expect(manager.issueApproval(request).ok).toBe(false);
      expect(issueCommit).not.toHaveBeenCalled();
      await manager.stop(request.runId);
    },
  );

  it("retains the reviewable changeset facts of the pending file-edit approval", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });

    await manager.start(
      governedAssistRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-2802-edit",
        kind: "workspace-write",
        actionClass: "workspace-write",
        reasonCode: "approval-required",
        actionKind: "file-edit",
        scopeLabel: "workspace-scope",
        risk: "medium",
        policyReason: "approval-required",
        targetPath: "src/a.ts",
        allowedRelativePaths: ["src/a.ts", "src/b.ts"],
        fileCount: 2,
        addedLines: 7,
        deletedLines: 3,
      }),
    );
    await settle();

    expect(events.find((event) => event.kind === "permission-requested")).toMatchObject({
      permissionRequest: { requestId: "perm-2802-edit", actionKind: "file-edit" },
    });
    expect(manager.pendingApprovalReview("run-1991", "perm-2802-edit")).toEqual({
      requestId: "perm-2802-edit",
      paths: ["src/a.ts", "src/b.ts"],
      pathsTruncated: false,
      fileCount: 2,
      addedLines: 7,
      deletedLines: 3,
    });
  });

  it("carries what a pending governed verification would run on the review channel only (ADR-0124 D6)", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const asked: unknown[] = [];
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      verificationPreview: (verifierId, correlationId) => {
        asked.push([verifierId, correlationId]);
        return {
          preview: { status: "commands", commands: ["mvn -B test"], truncated: false },
          planDigest: "d".repeat(64),
        };
      },
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });

    await manager.start(
      governedAssistRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-2802-run",
        kind: "command-execution",
        actionClass: "command-execution",
        reasonCode: "approval-required",
        actionKind: "verification-command",
        scopeLabel: "workspace-scope",
        risk: "low",
        policyReason: "approval-required",
        commandLabel: "test",
      }),
    );
    await settle();

    expect(asked).toEqual([["test", "run-1991"]]);
    expect(manager.pendingApprovalReview("run-1991", "perm-2802-run")).toEqual({
      requestId: "perm-2802-run",
      verificationPreview: { status: "commands", commands: ["mvn -B test"], truncated: false },
      paths: [],
      pathsTruncated: false,
      fileCount: 0,
      addedLines: 0,
      deletedLines: 0,
    });
    // The event stream, snapshot and evidence copy stay content-free: the ask names the verifier
    // class only, never the command line.
    expect(JSON.stringify(events)).not.toContain("mvn");
  });

  it("keeps the review facts of every queued ask, not only the latest (#3897 live lab)", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });

    await manager.start(
      governedAssistRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    // OpenCode issues parallel native edits; each ask waits in the queue with its own facts.
    for (const [requestId, path] of [
      ["perm-3897-edit", "src/a.ts"],
      ["perm-3898-edit", "src/b.ts"],
      ["perm-3899-edit", "src/c.ts"],
    ] as const) {
      harness.children[0]?.stdout.write(
        permissionLine({
          requestId,
          kind: "workspace-write",
          actionClass: "workspace-write",
          reasonCode: "approval-required",
          scopeLabel: "workspace-scope",
          risk: "medium",
          policyReason: "approval-required",
          nativeAction: { permission: "edit", resources: [path] },
        }),
      );
    }
    await settle();

    for (const [requestId, path] of [
      ["perm-3897-edit", "src/a.ts"],
      ["perm-3898-edit", "src/b.ts"],
      ["perm-3899-edit", "src/c.ts"],
    ] as const) {
      expect(manager.pendingApprovalReview("run-1991", requestId)).toMatchObject({
        requestId,
        nativeAction: { permission: "edit", resources: [path] },
        paths: [path],
      });
    }
    expect(manager.pendingApprovalReview("run-1991", "perm-3900-edit")).toBeUndefined();
  });

  it("refuses a review for a stale request id, a foreign run, and an escaping path", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });

    await manager.start(
      governedAssistRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    );
    harness.children[0]?.stdout.write(
      permissionLine({
        requestId: "perm-2802-escape",
        kind: "workspace-write",
        actionClass: "workspace-write",
        reasonCode: "approval-required",
        actionKind: "file-edit",
        scopeLabel: "workspace-scope",
        risk: "medium",
        policyReason: "approval-required",
        targetPath: "../escape.ts",
        allowedRelativePaths: ["../escape.ts"],
        fileCount: 1,
        addedLines: 1,
        deletedLines: 0,
      }),
    );
    await settle();

    expect(manager.pendingApprovalReview("run-1991", "perm-2802-escape")).toBeUndefined();
    expect(manager.pendingApprovalReview("run-1991", "perm-2802-other")).toBeUndefined();
    expect(manager.pendingApprovalReview("run-2088", "perm-2802-escape")).toBeUndefined();
  });
});

describe("immutable draft delivery manager approvals", () => {
  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "routes %s push approval through the existing exact one-action service",
    async (mode) => {
      const delivery = new DraftDeliveryFixture();
      const managed = createManagedFixture();
      const harness = createSpawnHarness();
      const bridge = createCodingToolApprovalBridge(undefined, undefined, delivery.service);
      const approvalStore = createInMemorySupervisedCodingApprovalStore();
      const unrelated = vi.spyOn(approvalStore, "issue");
      const manager = createTestCodingRuntimeManager({
        supervisor: testSupervisor(harness.spawn),
        processEnv: {},
        codingToolApprovals: bridge,
        approvalStore,
        now: () => delivery.now,
      });
      try {
        await delivery.recordVerifiedCommit();
        const proposal = await delivery.service.proposePush();
        if (proposal.status !== "recorded") throw new Error("missing proposal");
        await manager.start({
          ...launchRequest(managed.workspaceRoot, managed.managedRoot, managed.executablePath),
          runId: "run-1",
          requestedMode: mode,
          effectiveMode: mode,
        });
        const request = {
          runId: "run-1",
          requestId: proposal.record.proposalId,
          actionKind: "push" as const,
          approvedByUserId: "operator",
        };
        expect(manager.pendingApprovalReview("run-1", request.requestId)).toMatchObject({
          draftDelivery: { record: proposal.record },
        });
        expect(manager.issueApproval({ ...request, actionKind: "pull-request" }).ok).toBe(false);
        expect(manager.issueApproval({ ...request, grantScope: "task" }).ok).toBe(false);
        expect(manager.issueApproval({ ...request, runId: "other-run" }).ok).toBe(false);
        expect(manager.issueApproval(request).ok).toBe(true);
        expect(unrelated).not.toHaveBeenCalled();
        const action = {
          action: "delivery",
          actionId: "a",
          idempotencyKey: "a",
          intent: "push",
          phase: "execute",
          proposalId: request.requestId,
        } as const;
        expect(bridge.matchesDelivery?.("run-1", action)).toBe(true);
        expect(bridge.consumeDelivery?.("run-1", action)).toBeDefined();
        expect(bridge.consumeDelivery?.("run-1", action)).toBeUndefined();
        manager.pause("run-1");
        expect(manager.issueApproval(request).ok).toBe(false);
      } finally {
        await manager.stop("run-1");
        delivery.close();
      }
    },
  );

  // A queue bound ends a proposal's wait but is never recorded as a person's "no".
  function expectQueueFullRefusalIsNoDecline(
    manager: Pick<CodingRuntimeManager, "declineApproval">,
    bridge: ReturnType<typeof createCodingToolApprovalBridge>,
    proposalId: string,
  ): void {
    const refused = manager.declineApproval?.({
      runId: "run-1",
      requestId: proposalId,
      actionKind: "push",
      cause: "queue-full",
    });
    expect(refused).toBe(true);
    expect(bridge.proposalRefused?.("run-1", proposalId)).toBe(true);
    expect(bridge.proposalDeclined?.("run-1", proposalId)).toBe(false);
  }

  // PR #3625 (ADR-0124 D6): the operator's "no" to a push proposal reaches the proposal's own
  // server-side wait through the bridge, and only for the active run's own delivery proposals.
  it("records a denied push proposal's decline for its waiting call", async () => {
    const delivery = new DraftDeliveryFixture();
    const managed = createManagedFixture();
    const harness = createSpawnHarness();
    const bridge = createCodingToolApprovalBridge(undefined, undefined, delivery.service);
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      codingToolApprovals: bridge,
      now: () => delivery.now,
    });
    try {
      await delivery.recordVerifiedCommit();
      const proposal = await delivery.service.proposePush();
      if (proposal.status !== "recorded") throw new Error("missing proposal");
      await manager.start({
        ...launchRequest(managed.workspaceRoot, managed.managedRoot, managed.executablePath),
        runId: "run-1",
      });
      const proposalId = proposal.record.proposalId;

      expect(
        manager.declineApproval?.({
          runId: "other-run",
          requestId: proposalId,
          actionKind: "push",
        }),
      ).toBe(false);
      expect(
        manager.declineApproval?.({
          runId: "run-1",
          requestId: proposalId,
          actionKind: "verification-command",
        }),
      ).toBe(false);
      expect(bridge.proposalDeclined?.("run-1", proposalId)).toBe(false);

      expectQueueFullRefusalIsNoDecline(manager, bridge, proposalId);

      expect(
        manager.declineApproval?.({ runId: "run-1", requestId: proposalId, actionKind: "push" }),
      ).toBe(true);
      expect(bridge.proposalDeclined?.("run-1", proposalId)).toBe(true);
      expect(
        bridge.matchesDelivery?.("run-1", {
          action: "delivery",
          actionId: "a",
          idempotencyKey: "a",
          intent: "push",
          phase: "execute",
          proposalId,
        }),
      ).toBe(false);
    } finally {
      await manager.stop("run-1");
      delivery.close();
    }
  });
});

describe("asynchronous portable launch attestation", () => {
  it("checks a shared Windows payload at five concurrent starts and again after drift", async () => {
    const portable = createPortableRuntimeFixture();
    const harness = reapingSpawnHarness();
    const starts = Array.from({ length: 5 }, (_, index) => {
      const { workspaceRoot, managedRoot, executablePath } = createManagedFixture();
      const request = {
        ...launchRequest(workspaceRoot, managedRoot, executablePath),
        runId: `run-${String(index)}`,
      };
      const manager = createTestCodingRuntimeManager({
        processEnv: {},
        supervisor: testSupervisor(harness.spawn),
        portableRuntimeResolver: () => ({
          verification: portable.verification,
          resourceRoot: portable.resourceRoot,
          target: "windows-x64",
        }),
      });
      return { manager, request };
    });
    const startAll = (): Promise<CodingRuntimeStartResult[]> =>
      Promise.all(starts.map(({ manager, request }) => Promise.resolve(manager.start(request))));
    const results = await startAll();
    const stops = starts.map(({ manager, request }) => manager.stop(request.runId));
    for (const stopped of await Promise.all(stops)) expect(stopped).toMatchObject({ ok: true });
    for (const result of results) expect(result).toMatchObject({ ok: true });
    expect(harness.children).toHaveLength(starts.length);

    writeFileSync(join(portable.resourceRoot, portable.verification.licenseEvidencePath), "drift");
    for (const result of await startAll()) {
      expect(result).toMatchObject({ ok: false, failureCode: "archive-digest-mismatch" });
    }
    expect(harness.children).toHaveLength(starts.length);
  });

  it("services a scheduled callback before a portable payload can spawn", async () => {
    const fixture = createManagedFixture();
    const portable = createPortableRuntimeFixture();
    let callbackObserved = false;
    let observedAtSpawn = false;
    const child = fakeChild();
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(() => {
        observedAtSpawn = callbackObserved;
        return child.handle;
      }),
      portableRuntimeResolver: () => ({
        verification: portable.verification,
        resourceRoot: portable.resourceRoot,
        target: "windows-x64",
      }),
    });
    setImmediate(() => {
      callbackObserved = true;
    });
    expect(
      await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).toMatchObject({ ok: true });
    expect(observedAtSpawn).toBe(true);
  });

  it("rechecks accepted starting authority after awaiting the payload and refuses spawn", async () => {
    const fixture = createManagedFixture();
    const portable = createPortableRuntimeFixture();
    const harness = createSpawnHarness();
    let authorized = true;
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(harness.spawn),
      canSpawnRuntime: () => authorized,
      portableRuntimeResolver: () => ({
        verification: portable.verification,
        resourceRoot: portable.resourceRoot,
        target: "windows-x64",
      }),
    });
    setImmediate(() => {
      authorized = false;
    });
    expect(
      await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).toMatchObject({ ok: false, failureCode: "authority-resolution-failed" });
    expect(harness.children).toHaveLength(0);
  });
});

describe("portable attestation post-await spawn controls", () => {
  it.each(["cancel", "deadline", "root"] as const)(
    "refuses %s while the full attestation is in flight",
    async (kind) => {
      const fixture = createManagedFixture();
      const portable = createPortableRuntimeFixture();
      const harness = createSpawnHarness();
      const controller = new AbortController();
      let clock = 1000;
      let rootCurrent = true;
      const manager = createTestCodingRuntimeManager({
        processEnv: {},
        now: () => clock,
        supervisor: testSupervisor(harness.spawn),
        portableRuntimeResolver: () => ({
          verification: portable.verification,
          resourceRoot: portable.resourceRoot,
          target: "windows-x64",
        }),
        resolveWorkspaceRootAccess: () =>
          rootCurrent
            ? {
                kind: "managed-task",
                canonicalRoot: fixture.workspaceRoot,
                repositoryRoot: fixture.workspaceRoot,
                fs: nodeWorkspaceFs,
              }
            : undefined,
      });
      const changes = {
        cancel: (): void => {
          controller.abort();
        },
        deadline: (): void => {
          clock += 10000;
        },
        root: (): void => {
          rootCurrent = false;
        },
      };
      const reasons = {
        cancel: "start-aborted",
        deadline: "start-timeout",
        root: "workspace-root-denied",
      };
      setImmediate(changes[kind]);
      const result = await manager.start({
        ...launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        signal: controller.signal,
        startTimeoutMs: 100,
      });
      expect(result).toMatchObject({ ok: false, failureCode: reasons[kind] });
      expect(harness.children).toHaveLength(0);
      expect(manager.health()).toEqual({ status: "stopped" });
    },
  );

  it("checks cancellation even when the final authority callback changes it", async () => {
    const fixture = createManagedFixture();
    const controller = new AbortController();
    const harness = createSpawnHarness();
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(harness.spawn),
      canSpawnRuntime: () => {
        controller.abort();
        return true;
      },
    });
    expect(
      await manager.start({
        ...launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        signal: controller.signal,
      }),
    ).toMatchObject({ ok: false, failureCode: "start-aborted" });
    expect(harness.children).toHaveLength(0);
  });

  it("checks the attestation deadline after the final authority callback", async () => {
    const fixture = createManagedFixture();
    const portable = createPortableRuntimeFixture();
    const harness = createSpawnHarness();
    let clock = 1_000;
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      now: () => clock,
      supervisor: testSupervisor(harness.spawn),
      portableRuntimeResolver: () => ({
        verification: portable.verification,
        resourceRoot: portable.resourceRoot,
        target: "windows-x64",
      }),
      canSpawnRuntime: () => {
        clock += 1_000;
        return true;
      },
    });
    expect(
      await manager.start({
        ...launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        startTimeoutMs: 100,
      }),
    ).toMatchObject({ ok: false, failureCode: "start-timeout" });
    expect(harness.children).toHaveLength(0);
  });

  it("preserves a throwing live authority proof in body-free diagnostics and refuses spawn", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      diagnostics,
      supervisor: testSupervisor(harness.spawn),
      canSpawnRuntime: () => {
        throw new Error("private error body", { cause: new TypeError("private nested body") });
      },
    });
    expect(
      await manager.start(
        launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      ),
    ).toMatchObject({ ok: false, failureCode: "authority-resolution-failed" });
    expect(harness.children).toHaveLength(0);
    expect(diagnostics.record).toHaveBeenCalledWith(
      expect.objectContaining({
        correlationId: "run-1988",
        operation: "coding-runtime.spawn-authority",
        errorClass: "Error",
        message: "runtime-start-failed",
        causeChain: ["TypeError"],
      }),
    );
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain("private error body");
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain("private nested body");
  });
});

describe("asynchronous native custody startup", () => {
  it("tears down an unconfirmed supervisor before using its startup output", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const handshake = vi.fn(() => Promise.resolve({ ok: true as const }));
    const spawn: CodingRuntimeSpawnFn = () => ({
      ...child.handle,
      kill: (): void => {
        child.exit(0);
      },
    });
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testAsyncSupervisor(spawn, () => Promise.resolve(), undefined, false, true),
      openCodeLifecycleAdapter: { handshake },
    });
    const request = launchRequest(
      fixture.workspaceRoot,
      fixture.managedRoot,
      fixture.executablePath,
    );
    // Its end is proven, so the start names its own failure instead of an unproven end.
    await expect(manager.start(request)).resolves.toMatchObject({
      ok: false,
      failureCode: "start-timeout",
    });
    expect(handshake).not.toHaveBeenCalled();
    expect(manager.health()).toEqual({ status: "stopped" });
  });

  it("keeps Stop responsive and refuses a second start while the supervisor prepares", async () => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const custody = deferred<undefined>();
    const entered = deferred<AbortSignal>();
    const supervisor = testAsyncSupervisor(harness.spawn, (signal) => {
      entered.resolve(signal);
      return custody.promise;
    });
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor,
    });
    const request = launchRequest(
      fixture.workspaceRoot,
      fixture.managedRoot,
      fixture.executablePath,
    );
    const starting = Promise.resolve(manager.start(request));
    const signal = await Promise.race([entered.promise, starting.then(() => undefined)]);
    expect(signal).toBeInstanceOf(AbortSignal);
    try {
      expect(manager.health()).toEqual({ status: "starting", activeRunId: request.runId });
      expect(await manager.start({ ...request, runId: "another-run" })).toMatchObject({
        ok: false,
        failureCode: "runtime-already-running",
      });
      const stopping = manager.stop(request.runId);
      expect(signal?.aborted).toBe(true);
      custody.resolve(undefined);
      await expect(stopping).resolves.toEqual({ ok: true, status: "stopped" });
    } finally {
      custody.resolve(undefined);
    }
    await expect(starting).resolves.toMatchObject({ ok: false, failureCode: "start-aborted" });
    expect(harness.children).toHaveLength(0);
  });

  it.each([
    { change: "authority", failureCode: "authority-resolution-failed" },
    { change: "root", failureCode: "workspace-root-denied" },
    { change: "deadline", failureCode: "start-timeout" },
  ] as const)("rechecks $change after custody and before the process starts", async (testCase) => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const entered = deferred<undefined>();
    const custody = deferred<undefined>();
    let current = true;
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      now: () => (!current && testCase.change === "deadline" ? 10_000 : 1000),
      canSpawnRuntime: () => current || testCase.change !== "authority",
      resolveWorkspaceRootAccess: () =>
        current || testCase.change !== "root"
          ? {
              kind: "managed-task",
              canonicalRoot: fixture.workspaceRoot,
              repositoryRoot: fixture.workspaceRoot,
              fs: nodeWorkspaceFs,
            }
          : undefined,
      supervisor: testAsyncSupervisor(harness.spawn, () => {
        entered.resolve(undefined);
        return custody.promise;
      }),
    });
    const request = launchRequest(
      fixture.workspaceRoot,
      fixture.managedRoot,
      fixture.executablePath,
    );
    const starting = manager.start({ ...request, startTimeoutMs: 1_000 });
    await entered.promise;
    current = false;
    custody.resolve(undefined);
    expect(await starting).toMatchObject({ ok: false, failureCode: testCase.failureCode });
    expect(harness.children).toHaveLength(0);
    expect(manager.health()).toEqual({ status: "stopped" });
  });

  it("cuts off the handshake at the remaining budget without shrinking its request timeout", async () => {
    vi.useFakeTimers();
    const fixture = createManagedFixture();
    const child = fakeChild();
    const handshake = deferred<{ readonly ok: true }>();
    const entered = deferred<OpenCodeLifecycleHandshakeRequest>();
    let clock = 1_000;
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      now: () => clock,
      supervisor: testSupervisor(() => {
        clock += 90;
        return {
          ...child.handle,
          kill: (): void => {
            child.exit(0);
          },
        };
      }),
      openCodeLifecycleAdapter: {
        handshake(request) {
          entered.resolve(request);
          return handshake.promise;
        },
      },
    });
    const request = launchRequest(
      fixture.workspaceRoot,
      fixture.managedRoot,
      fixture.executablePath,
    );
    const starting = Promise.resolve(manager.start({ ...request, startTimeoutMs: 100 }));
    try {
      const { signal, timeoutMs } = await entered.promise;
      expect(timeoutMs).toBe(100);
      clock += 9;
      await vi.advanceTimersByTimeAsync(9);
      expect(signal?.aborted).toBe(false);
      clock += 1;
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      await expect(starting).resolves.toMatchObject({ ok: false, failureCode: "start-timeout" });
    } finally {
      handshake.resolve({ ok: true });
      await starting;
      await manager.stop(request.runId);
      vi.useRealTimers();
    }
  });

  it("disposes an OpenCode prepare that returns success after the original deadline", async () => {
    const fixture = createManagedFixture();
    const spawn = createSpawnHarness();
    const dispose = vi.fn(() => true);
    let clock = 1_000;
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      now: () => clock,
      supervisor: testSupervisor(spawn.spawn),
      openCodeLifecycleAdapter: {
        prepare: () => {
          clock += 100;
          return Promise.resolve({ ok: true });
        },
        handshake: vi.fn((): Promise<{ readonly ok: true }> => Promise.resolve({ ok: true })),
        dispose,
      },
    });
    const request = launchRequest(
      fixture.workspaceRoot,
      fixture.managedRoot,
      fixture.executablePath,
    );
    expect(await manager.start({ ...request, startTimeoutMs: 100 })).toMatchObject({
      ok: false,
      failureCode: "start-timeout",
    });
    expect(dispose).toHaveBeenCalledOnce();
    expect(spawn.children).toHaveLength(0);
  });
});

it("bounds OpenCode disposal and never releases authority when that attempt times out", async () => {
  const fixture = createManagedFixture();
  const child = fakeChild();
  let finish!: (result: boolean) => void;
  let settled = false;
  const signals: (AbortSignal | undefined)[] = [];
  const dispose = vi.fn((_runId: string, signal?: AbortSignal): Promise<boolean> => {
    signals.push(signal);
    return settled
      ? Promise.resolve(true)
      : new Promise((resolve) => {
          finish = resolve;
        });
  });
  const release = vi.fn(() => true);
  const manager = createTestCodingRuntimeManager({
    processEnv: {},
    supervisor: testSupervisor(() => ({
      ...child.handle,
      kill: (): void => {
        child.exit(0);
      },
    })),
    openCodeLifecycleAdapter: { handshake: () => Promise.resolve({ ok: true }), dispose },
    releaseRuntimeAfterReap: release,
  });
  await manager.start(
    launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
  );
  vi.useFakeTimers();
  const stopping = manager.stop("run-1988");
  let result: Awaited<typeof stopping> | undefined;
  void stopping.then((value): void => {
    result = value;
  });
  try {
    await vi.advanceTimersByTimeAsync(6);
    expect(result).toEqual({ ok: true, status: "stopped" });
    expect(signals[0]?.aborted).toBe(true);
    expect(release).not.toHaveBeenCalled();
    settled = true;
    finish(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(release).not.toHaveBeenCalled();
    expect(manager.health()).toMatchObject({ status: "stopping", cleanupPending: true });
    expect(await manager.reconcile("run-1988")).toEqual({ ok: true, status: "stopped" });
    expect(signals[1]?.aborted).toBe(false);
    expect(release).toHaveBeenCalledOnce();
  } finally {
    settled = true;
    finish(true);
    await stopping;
    vi.useRealTimers();
  }
});

it("preserves an OpenCode disposal exception without releasing authority or exposing its body", async () => {
  const fixture = createManagedFixture();
  const child = fakeChild();
  const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
  const release = vi.fn(() => true);
  const manager = createTestCodingRuntimeManager({
    processEnv: {},
    diagnostics,
    supervisor: testSupervisor(() => ({
      ...child.handle,
      kill: (): void => {
        child.exit(0);
      },
    })),
    openCodeLifecycleAdapter: {
      handshake: () => Promise.resolve({ ok: true }),
      dispose: (): never => {
        throw new Error("private-disposal-body", {
          cause: new TypeError("private-disposal-cause"),
        });
      },
    },
    releaseRuntimeAfterReap: release,
  });
  await manager.start(
    launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
  );
  expect(await manager.stop("run-1988")).toEqual({ ok: true, status: "stopped" });
  expect(release).not.toHaveBeenCalled();
  expect(manager.health()).toMatchObject({ status: "stopping", cleanupPending: true });
  expect(diagnostics.record).toHaveBeenCalledWith(
    expect.objectContaining({
      operation: "coding-runtime.opencode-composition",
      source: "coding-runtime-manager.opencode-dispose",
      errorClass: "Error",
      code: "runtime-disposal-failed",
      causeChain: ["TypeError"],
      frames: expect.any(Array) as readonly string[],
    }),
  );
  expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain("private-disposal-body");
  expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain("private-disposal-cause");
});

it("aborts the private cleanup signal when OpenCode disposal explicitly refuses completion", async () => {
  const fixture = createManagedFixture();
  const child = fakeChild();
  let disposalSignal: AbortSignal | undefined;
  const release = vi.fn(() => true);
  const manager = createTestCodingRuntimeManager({
    processEnv: {},
    supervisor: testSupervisor(() => ({
      ...child.handle,
      kill: (): void => {
        child.exit(0);
      },
    })),
    openCodeLifecycleAdapter: {
      handshake: () => Promise.resolve({ ok: true }),
      dispose: (_runId, signal): false => {
        disposalSignal = signal;
        return false;
      },
    },
    releaseRuntimeAfterReap: release,
  });
  await manager.start(
    launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
  );
  expect(await manager.stop("run-1988")).toEqual({ ok: true, status: "stopped" });
  expect(manager.health()).toMatchObject({ status: "stopping", cleanupPending: true });
  expect(disposalSignal?.aborted).toBe(true);
  expect(release).not.toHaveBeenCalled();
});

it.each(["governed-assist", "supervised-coding"] as const)(
  "delivers managed MCP approvals through the runtime in %s",
  async (mode) => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      nowIso: () => "2026-07-07T13:00:00.000Z",
    });
    await manager.start({
      ...governedAssistRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      requestedMode: mode,
      effectiveMode: mode,
    });
    const decision = decideOpenCodeNativePolicy({
      mode,
      workspaceRoot: fixture.workspaceRoot,
      nowMs: Date.parse("2026-07-07T13:00:00.000Z"),
      mcp: {
        actions: new Map([
          ["fixture-server_write", { risk: "write", remote: true, managed: true }],
        ]),
        servers: new Map(),
      },
      request: {
        runId: "run-1991",
        sessionID: "ses_fixture",
        permission: "fixture-server_write",
        resources: ["fixture"],
        agent: "build",
      },
    });
    expect(decision.effect).toBe("ask");
    if (decision.effect !== "ask") throw new Error("Expected bounded MCP approval");
    harness.children[0]?.stdout.write(`${JSON.stringify(decision.event)}\n`);
    await settle();
    expect(events.filter((event) => event.kind === "failure-redacted")).toEqual([]);
    expect(events.find((event) => event.kind === "permission-requested")).toMatchObject({
      permissionRequest: {
        requestId: decision.event.requestId,
        scopeLabel: "network-egress",
        nativePermission: "mcp",
      },
    });
    expect(JSON.stringify(events)).not.toContain("fixture-server_write");
    expect(manager.pendingApprovalReview("run-1991", decision.event.requestId)).toMatchObject({
      nativeAction: { permission: "fixture-server_write", resources: ["fixture"] },
    });
  },
);

const REVIEW_MODES = ["governed-assist", "supervised-coding", "autonomous-delivery"] as const;
const REVIEW_PREVIEW: GitHubReviewConfirmation = {
  repository: "synthetic/sample",
  repositoryId: 7,
  number: 7,
  head: "a".repeat(40),
  event: "COMMENT",
  body: "Synthetic text shown to the operator.",
  digest: "b".repeat(64),
  comments: [],
};

function nativeGitHubAsk(
  mode: (typeof REVIEW_MODES)[number],
  workspaceRoot: string,
  toolName: string,
): SidecarPermissionEvent {
  const serverName = "keiko-github";
  const permission = mcpToolAction(serverName, toolName);
  const decision = decideOpenCodeNativePolicy({
    mode,
    workspaceRoot,
    nowMs: Date.parse("2026-07-07T13:00:00.000Z"),
    mcp: {
      actions: new Map([
        [
          permission,
          {
            risk: "write",
            remote: true,
            managed: true,
            mutation: { serverName, toolName, configurationDigest: "c".repeat(64) },
          },
        ],
      ]),
      servers: new Map(),
    },
    request: {
      runId: "run-1991",
      sessionID: "ses_fixture",
      permission,
      resources: ["synthetic/sample#7"],
      agent: "build",
    },
  });
  expect(decision.effect).toBe("ask");
  if (decision.effect !== "ask" || decision.event.nativeAction === undefined)
    throw new Error("Expected a native review ask");
  return decision.event;
}

function nativeGitHubReviewAsk(
  mode: (typeof REVIEW_MODES)[number],
  workspaceRoot: string,
): SidecarPermissionEvent {
  const event = nativeGitHubAsk(mode, workspaceRoot, "github.submit-review");
  if (!event.nativeAction) throw new Error("Missing GitHub review action");
  return {
    ...event,
    approvalDigest: gitHubNativeReviewDigest(REVIEW_PREVIEW),
    nativeAction: { ...event.nativeAction, githubReview: REVIEW_PREVIEW },
  };
}

it("shows a native edit with the change it would write and keeps the change off the event stream", async () => {
  const fixture = createManagedFixture();
  const harness = createSpawnHarness();
  const events: CodingWorkbenchRuntimeEvent[] = [];
  let now = "2026-07-07T13:00:00.000Z";
  let ask: ((event: SidecarPermissionEvent) => void) | undefined;
  const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
  const manager = createTestCodingRuntimeManager({
    supervisor: testSupervisor(harness.spawn),
    processEnv: {},
    nowIso: () => now,
    diagnostics,
    onRuntimeEvent: (event) => {
      events.push(event);
    },
    openCodeLifecycleAdapter: {
      handshake: (input) => {
        ask = input.onPermission;
        return Promise.resolve({ ok: true });
      },
    },
  });
  await manager.start(
    governedAssistRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
  );
  if (!ask) throw new Error("Missing native approval channel");
  const decision = decideOpenCodeNativePolicy({
    mode: "governed-assist",
    workspaceRoot: fixture.workspaceRoot,
    nowMs: Date.parse("2026-07-07T13:00:00.000Z"),
    request: {
      runId: "run-1991",
      sessionID: "ses_fixture",
      permission: "edit",
      resources: ["src/a.ts", "src/old.ts", "src/b.ts"],
      changes: [
        {
          file: "src/a.ts",
          status: "added",
          patch: "--- src/a.ts\n+++ src/a.ts\n@@ -0,0 +1,2 @@\n+PRIVATE_LINE\n+--- x\n",
        },
        {
          file: "src/b.ts",
          status: "modified",
          patch: `--- ${fixture.workspaceRoot}/src/old.ts\n+++ x\n@@ -1,2 +1,1 @@\n-gone\n keep\n`,
        },
      ],
    },
  });
  if (decision.effect !== "ask") throw new Error("Expected an edit ask");
  ask(decision.event);
  expect(manager.pendingApprovalReview("run-1991", decision.event.requestId)).toEqual({
    requestId: decision.event.requestId,
    nativeAction: {
      permission: "edit",
      resources: ["src/a.ts", "src/old.ts", "src/b.ts"],
      changes: [
        { path: "src/a.ts", status: "added", patch: "@@ -0,0 +1,2 @@\n+PRIVATE_LINE\n+--- x\n" },
        {
          path: "src/b.ts",
          previousPath: "src/old.ts",
          status: "modified",
          patch: "@@ -1,2 +1,1 @@\n-gone\n keep\n",
        },
      ],
    },
    paths: ["src/a.ts", "src/old.ts", "src/b.ts"],
    pathsTruncated: false,
    fileCount: 3,
    addedLines: 2,
    deletedLines: 1,
  });
  expect(events.some(({ kind }) => kind === "permission-requested")).toBe(true);
  expect(JSON.stringify(events)).not.toContain("PRIVATE_LINE");
  // Reviews wait in memory: the change on the screen stays, one that has no room is left out.
  const patch = `@@ -0,0 +1 @@\n+${"x".repeat(GOVERNED_PATCH_MAX_BYTES - 32)}\n`;
  const large = ["1", "2", "3", "4", "5"].map((index) => `permission-${index}`);
  const askLarge = (requestId: string, signal = new AbortController().signal): void => {
    const edit = { changes: [{ path: "src/a.ts", status: "added" as const, patch }], digest: "" };
    const event = {
      ...decision.event,
      requestId,
      nativeAction: { permission: "edit" as const, resources: ["src/a.ts"], edit },
    };
    bindApprovalRequest(event, signal);
    ask?.(event);
  };
  const withChange = (requestIds: readonly string[]): readonly string[] =>
    requestIds.filter(
      (requestId) =>
        manager.pendingApprovalReview("run-1991", requestId)?.nativeAction?.changes !== undefined,
    );
  large.forEach((requestId) => {
    askLarge(requestId);
  });
  expect(withChange([decision.event.requestId, ...large])).toEqual([
    decision.event.requestId,
    ...large.slice(0, 3),
  ]);
  expect(manager.pendingApprovalReview("run-1991", "permission-5")?.nativeAction).toEqual({
    permission: "edit",
    resources: ["src/a.ts"],
  });
  // A change left out is said in the log, without its path or a line of it.
  const dropped = diagnostics.record.mock.calls
    .map(([record]) => record)
    .filter((record) => record.message === "approval-change-over-budget");
  expect(dropped.map(({ code }) => code?.split(":")[0])).toEqual([
    "requestId=permission-4",
    "requestId=permission-5",
  ]);
  expect(JSON.stringify(dropped)).not.toContain("src/a.ts");
  // An answered ask gives its room back.
  manager.releaseApprovalReview("run-9999", "permission-1");
  expect(withChange(["permission-1"])).toHaveLength(1);
  manager.releaseApprovalReview("run-1991", "permission-1");
  expect(manager.pendingApprovalReview("run-1991", "permission-1")).toBeUndefined();
  askLarge("permission-8");
  expect(withChange(["permission-8"])).toEqual(["permission-8"]);
  // An ask whose call has ended holds no room either, long before its answer is due.
  const ended = new AbortController();
  manager.releaseApprovalReview("run-1991", "permission-8");
  askLarge("permission-9", ended.signal);
  askLarge("permission-10");
  expect(withChange(["permission-9", "permission-10"])).toEqual(["permission-9"]);
  ended.abort();
  askLarge("permission-11");
  expect(withChange(["permission-9", "permission-11"])).toEqual(["permission-11"]);
  // So does one nobody answered in time.
  now = "2026-07-08T13:00:00.000Z";
  large.forEach((requestId) => {
    askLarge(requestId);
  });
  expect(withChange(["permission-11", ...large])).toHaveLength(1);
  // More files than the path list holds: the list is cut and says so, the change stays whole.
  const many = Array.from({ length: 60 }, (_, index) => `src/f${String(index)}.ts`);
  const small = "@@ -0,0 +1 @@\n+a\n";
  const edit = {
    changes: many.map((path) => ({ path, status: "added" as const, patch: small })),
    digest: "",
  };
  const askFiles = (
    requestId: string,
    resources: readonly string[],
    changes = edit.changes,
  ): void =>
    ask?.({
      ...decision.event,
      requestId,
      nativeAction: { permission: "edit", resources, edit: { ...edit, changes } },
    });
  askFiles("permission-6", [...many, "src/f0.ts"]);
  const review = manager.pendingApprovalReview("run-1991", "permission-6");
  expect(review).toMatchObject({ pathsTruncated: true, fileCount: 60, addedLines: 60 });
  expect(review?.paths).toHaveLength(50);
  expect(review?.nativeAction?.changes).toHaveLength(60);
  // A change the contract does not accept is never shown as if it had been checked.
  askFiles("permission-7", ["src/a.ts"], [{ path: "src/a.ts", status: "added", patch: "no hunk" }]);
  expect(manager.pendingApprovalReview("run-1991", "permission-7")).toMatchObject({
    paths: [],
    fileCount: 0,
  });
  now = "2026-07-07T13:00:00.000Z";
  // The shown ask keeps its facts while the queue behind it fills up and one more arrives.
  for (let index = 0; index <= MAX_QUEUED_APPROVALS_PER_RUN + 1; index += 1)
    askFiles(`permission-${String(100 + index)}`, ["src/f0.ts"], edit.changes.slice(0, 1));
  expect(manager.pendingApprovalReview("run-1991", "permission-100")).toMatchObject({
    fileCount: 1,
  });
  const stopping = manager.stop("run-1991");
  harness.children[0]?.exit(0);
  await stopping;
});

it.each(REVIEW_MODES)(
  "holds a native GitHub thread resolution for a person in %s",
  async (mode) => {
    const fixture = createManagedFixture();
    const harness = createSpawnHarness();
    let ask: ((event: SidecarPermissionEvent) => void) | undefined;
    const manager = createTestCodingRuntimeManager({
      supervisor: testSupervisor(harness.spawn),
      processEnv: {},
      nowIso: () => "2026-07-07T13:00:00.000Z",
      openCodeLifecycleAdapter: {
        handshake: (input) => {
          ask = input.onPermission;
          return Promise.resolve({ ok: true });
        },
      },
    });
    await manager.start({
      ...governedAssistRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      requestedMode: mode,
      effectiveMode: mode,
    });
    if (!ask) throw new Error("Missing native approval channel");
    const event = nativeGitHubAsk(mode, fixture.workspaceRoot, "github.resolve-thread");
    if (!event.nativeAction) throw new Error("Missing native action");
    const digest = "f".repeat(64);
    const resources = ["github.resolve-thread", "synthetic/sample#7", "PRRT_fixture"];
    const githubThread = { repository: "synthetic/sample", number: 7, threadId: "PRRT_fixture" };
    const nativeAction = {
      ...event.nativeAction,
      resources,
      githubThreadDigest: digest,
      githubThread,
    };
    ask({ ...event, nativeAction, approvalDigest: "a".repeat(64) });
    expect(manager.pendingApprovalReview("run-1991", event.requestId)).toBeUndefined();
    ask({ ...event, nativeAction, approvalDigest: digest });
    // The card names the thread by its facts, as Chat does, instead of raw resources (#4612).
    expect(manager.pendingApprovalReview("run-1991", event.requestId)).toMatchObject({
      nativeAction: { resources, githubThread },
    });
    const stopping = manager.stop("run-1991");
    harness.children[0]?.exit(0);
    await stopping;
  },
);

it.each(REVIEW_MODES)("holds GitHub review publication for exact approval in %s", async (mode) => {
  const fixture = createManagedFixture();
  const harness = createSpawnHarness();
  const events: CodingWorkbenchRuntimeEvent[] = [];
  let ask: ((event: SidecarPermissionEvent) => void) | undefined;
  const manager = createTestCodingRuntimeManager({
    supervisor: testSupervisor(harness.spawn),
    processEnv: {},
    nowIso: () => "2026-07-07T13:00:00.000Z",
    onRuntimeEvent: (event) => {
      events.push(event);
    },
    openCodeLifecycleAdapter: {
      handshake: (input) => {
        ask = input.onPermission;
        return Promise.resolve({ ok: true });
      },
    },
  });
  await manager.start({
    ...governedAssistRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
    requestedMode: mode,
    effectiveMode: mode,
  });
  if (ask === undefined) throw new Error("Native permission channel did not open");
  const exact = nativeGitHubReviewAsk(mode, fixture.workspaceRoot);
  ask({ ...exact, operatorStopped: true, requestId: "stopped-review" });
  expect(events).toContainEqual(expect.objectContaining({ failureCode: "operator-stopped" }));
  expect(manager.pendingApprovalReview("run-1991", "stopped-review")).toBeUndefined();
  ask({ ...exact, approvalDigest: "d".repeat(64) });
  expect(manager.pendingApprovalReview("run-1991", exact.requestId)).toBeUndefined();
  ask(exact);
  expect(events.filter(({ kind }) => kind === "permission-requested")).toHaveLength(1);
  expect(manager.pendingApprovalReview("run-1991", exact.requestId)).toMatchObject({
    nativeAction: { githubReview: REVIEW_PREVIEW },
  });
  expect(
    manager.pendingApprovalReview("run-1991", exact.requestId)?.nativeAction,
  ).not.toHaveProperty("githubThread");
  expect(JSON.stringify(events)).not.toContain(REVIEW_PREVIEW.body);
  const stopping = manager.stop("run-1991");
  ask({ ...exact, requestId: "late-ask-after-stop" });
  expect(events.filter(({ kind }) => kind === "permission-requested")).toHaveLength(1);
  expect(manager.pendingApprovalReview("run-1991", "late-ask-after-stop")).toBeUndefined();
  harness.children[0]?.exit(0);
  await expect(stopping).resolves.toMatchObject({ ok: true, status: "stopped" });
});

// #4944: a proven process end keeps the run's result, and no refused step locks the window for good.
describe("a run whose process has provably ended", () => {
  function endingRuntime(
    overrides: Partial<Parameters<typeof createTestCodingRuntimeManager>[0]> = {},
  ): {
    readonly manager: ReturnType<typeof createTestCodingRuntimeManager>;
    readonly events: CodingWorkbenchRuntimeEvent[];
    readonly activityLog: ReturnType<typeof createBufferedServerLogSink>;
    readonly start: () => Promise<unknown>;
  } {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const activityLog = createBufferedServerLogSink();
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      activityLog,
      supervisor: testSupervisor(() => ({
        ...child.handle,
        kill: (): void => {
          child.exit(0);
        },
      })),
      onRuntimeEvent: (event) => {
        events.push(event);
      },
      ...overrides,
    });
    return {
      manager,
      events,
      activityLog,
      start: async () =>
        manager.start(
          launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
        ),
    };
  }

  it("repeats a failed clean-up in the background, frees the slot and reports the end once", async () => {
    let held = true;
    const dispose = vi.fn(() => !held);
    const marked = vi.fn((): true => true);
    const run = endingRuntime({
      openCodeLifecycleAdapter: { handshake: () => Promise.resolve({ ok: true }), dispose },
      markRuntimeRecoveryRequired: marked,
    });
    await run.start();
    vi.useFakeTimers();
    try {
      await expect(run.manager.stop("run-1988", "failed")).resolves.toEqual({
        ok: true,
        status: "stopped",
      });
      expect(run.manager.result("run-1988")).toMatchObject({ status: "failed" });
      expect(run.manager.health()).toMatchObject({ status: "stopping", cleanupPending: true });
      await expect(run.start()).resolves.toMatchObject({ failureCode: "runtime-already-running" });

      await vi.advanceTimersByTimeAsync(1_000);
      expect(run.manager.health()).toMatchObject({ cleanupPending: true });
      held = false;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(run.manager.health()).toEqual({ status: "stopped" });
      expect(dispose).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(dispose).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
    expect(marked).not.toHaveBeenCalled();
    expect(run.events.filter(({ kind }) => kind === "runtime-stopped")).toHaveLength(1);
    const stages = run.activityLog.events
      .filter(({ op }) => op === "coding-runtime.reap.stage")
      .map(({ correlationId, extra }) => [correlationId, extra?.stage, extra?.outcome]);
    expect(stages).toEqual([
      ["run-1988", "cleanup-pending", "failed"],
      ["run-1988", "cleanup-finished", "reaped"],
    ]);
  });

  it("asks a step that refused once again after the proven end", async () => {
    const revokeRuntime = vi.fn(() => revokeRuntime.mock.calls.length > 1);
    const run = endingRuntime({ revokeRuntime });
    await run.start();
    await expect(run.manager.stop("run-1988")).resolves.toEqual({ ok: true, status: "stopped" });
    expect(run.manager.health()).toEqual({ status: "stopped" });
  });

  it("frees the slot on a later request once a step that kept refusing agrees", async () => {
    let refuses = true;
    const releaseRuntimeAfterReap = vi.fn((): true => true);
    const run = endingRuntime({ revokeRuntime: () => !refuses, releaseRuntimeAfterReap });
    await run.start();
    await expect(run.manager.stop("run-1988")).resolves.toMatchObject({
      failureCode: "runtime-reap-unproven",
    });
    await expect(run.manager.reconcile("run-1988")).resolves.toMatchObject({ ok: false });
    expect(releaseRuntimeAfterReap).not.toHaveBeenCalled();
    refuses = false;
    await expect(run.manager.reconcile("run-1988")).resolves.toEqual({
      ok: true,
      status: "stopped",
    });
    expect(run.manager.health()).toEqual({ status: "stopped" });
    // The run was closed when its end could not be proven; the late proof is no second end.
    expect(run.events.filter(({ kind }) => kind === "runtime-stopped")).toHaveLength(0);
    expect(releaseRuntimeAfterReap).toHaveBeenCalledOnce();
  });
});

// #4944: the production manager took the proven end of the process for the end of everything and
// released the run while one of Keiko's own actions could still write in the folder.
describe("an action of Keiko that outlives the run's process", () => {
  function composedRuntime(options: { readonly startFails?: true } = {}): {
    readonly manager: ReturnType<typeof createProductionRuntimeManager>;
    readonly reserve: ReturnType<typeof createWorkbenchStartReservation>;
    readonly folder: WorkspaceInstance;
    readonly record: ProductionRuntimeRunRecord & { readonly dispose: ReturnType<typeof vi.fn> };
    readonly released: ReturnType<typeof vi.fn>;
    readonly endAction: () => void;
    readonly start: () => Promise<unknown>;
  } {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const admission = createCodingRunAdmission();
    const folder = { managedWorktreePath: fixture.workspaceRoot } as WorkspaceInstance;
    let actionRuns = true;
    const inner = createTestCodingRuntimeManager({
      processEnv: {},
      supervisor: testSupervisor(() => ({
        ...child.handle,
        kill: (): void => {
          child.exit(0);
        },
      })),
      openCodeLifecycleAdapter: {
        handshake: () =>
          Promise.resolve(
            options.startFails === true ? { ok: false, reason: "handshake" } : { ok: true },
          ),
        dispose: () => !actionRuns,
      },
    });
    const record = {
      turnPort: {
        submitTurn: (): Promise<boolean> => Promise.resolve(true),
        abortTurn: (): Promise<boolean> => Promise.resolve(true),
        waitForTerminal: (): Promise<"succeeded"> => Promise.resolve("succeeded"),
      },
      controller: new AbortController(),
      operationGuard: createProductionRuntimeOperationGuard("run-1988", () => true),
      manager: inner,
      dispose: vi.fn(() => undefined),
    };
    const authority = {
      transition: (): true => true,
      abandonUnlaunched: (): true => true,
    } as unknown as CodingRuntimeAuthorityService;
    const released = vi.fn();
    const manager = createProductionRuntimeManager(
      new Map([["run-1988", record]]),
      authority,
      undefined,
      released,
    );
    return {
      manager,
      reserve: createWorkbenchStartReservation(admission),
      folder,
      record,
      released,
      endAction: (): void => {
        actionRuns = false;
      },
      start: async () =>
        manager.start({
          ...launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
          holdFinishingWorkspace: () => admission.holdFinishingWorkspace("run-1988", folder),
        }),
    };
  }

  function expectHeld(run: ReturnType<typeof composedRuntime>): void {
    expect(run.manager.health("run-1988")).toMatchObject({ cleanupPending: true });
    expect(run.record.dispose).not.toHaveBeenCalled();
    expect(run.released).not.toHaveBeenCalled();
    expect(run.reserve("run-other-window", run.folder)).toBe("action-finishing");
    const elsewhere = run.reserve("run-elsewhere", {
      ...run.folder,
      managedWorktreePath: tmpdir(),
    });
    expect(elsewhere).toBeTypeOf("function");
    if (typeof elsewhere === "function") elsewhere();
  }

  async function expectReleasedOnce(run: ReturnType<typeof composedRuntime>): Promise<void> {
    run.endAction();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run.manager.health("run-1988")).toEqual({ status: "stopped" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(run.record.dispose).toHaveBeenCalledOnce();
    expect(run.released).toHaveBeenCalledExactlyOnceWith("run-1988");
    expect(run.reserve("run-other-window", run.folder)).toBeTypeOf("function");
  }

  it.each(["stop", "takeover"] as const)(
    "keeps the folder and the run after %s until the action has ended, then releases both once",
    async (end) => {
      const run = composedRuntime();
      await expect(run.start()).resolves.toMatchObject({ ok: true });
      vi.useFakeTimers();
      try {
        await expect(run.manager[end]("run-1988")).resolves.toMatchObject({ ok: true });
        expectHeld(run);
        await vi.advanceTimersByTimeAsync(600);
        expectHeld(run);
        await expectReleasedOnce(run);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keeps both after a start that failed while the action still runs", async () => {
    vi.useFakeTimers();
    try {
      const run = composedRuntime({ startFails: true });
      const starting = run.start();
      await vi.advanceTimersByTimeAsync(100);
      await expect(starting).resolves.toMatchObject({ ok: false });
      expectHeld(run);
      await expectReleasedOnce(run);
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases everything else when one release fails, and names the failure", async () => {
    const fixture = createManagedFixture();
    const child = fakeChild();
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    let actionRuns = true;
    const manager = createTestCodingRuntimeManager({
      processEnv: {},
      diagnostics,
      supervisor: testSupervisor(() => ({
        ...child.handle,
        kill: (): void => {
          child.exit(0);
        },
      })),
      openCodeLifecycleAdapter: {
        handshake: () => Promise.resolve({ ok: true }),
        dispose: () => !actionRuns,
      },
    });
    const releaseFolder = vi.fn();
    await manager.start({
      ...launchRequest(fixture.workspaceRoot, fixture.managedRoot, fixture.executablePath),
      holdFinishingWorkspace: () => releaseFolder,
    });
    expect(manager.afterCleanup?.("run-1988", vi.fn())).toBe(false);
    await manager.stop("run-1988");
    const last = vi.fn();
    expect(manager.afterCleanup?.("run-other", vi.fn())).toBe(false);
    expect(
      manager.afterCleanup?.("run-1988", () => {
        throw new Error("private-release-body");
      }),
    ).toBe(true);
    expect(manager.afterCleanup?.("run-1988", last)).toBe(true);
    expect(releaseFolder).not.toHaveBeenCalled();
    actionRuns = false;
    await expect(manager.reconcile("run-1988")).resolves.toMatchObject({ ok: true });
    expect(releaseFolder).toHaveBeenCalledOnce();
    expect(last).toHaveBeenCalledOnce();
    const reported = JSON.stringify(diagnostics.record.mock.calls);
    expect(reported).toContain("cleanup-release");
    expect(reported).not.toContain("private-release-body");
  });
});

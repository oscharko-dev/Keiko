import { execFileSync, spawn } from "node:child_process";
import { OPENCODE_PINNED_VERSION } from "./opencodeRuntimeVersions.js";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  CodingAppSessionAnswerResponse,
  CodingAppSessionChannelSnapshot,
  CodingWorkbenchRuntimeQuestionRequest,
  CodingWorkbenchRuntimeSnapshot,
  CodingWorkbenchRuntimeSseEvent,
  EditorVerificationEvent,
} from "@oscharko-dev/keiko-contracts";
import { CODING_SAFE_ACTIVITY_MAX_MESSAGE_UTF8_BYTES } from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import { codingWorkbenchRunStartSelection } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { WORKBENCH_SLOT_QUERY_PARAM } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { EvidenceStore } from "@oscharko-dev/keiko-evidence";
import type { GatewayRequest, NormalizedResponse } from "@oscharko-dev/keiko-model-gateway";
import { signOpenCodeRuntimeApproval } from "@oscharko-dev/keiko-security/opencode-runtime-approval-trust";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";

import {
  assertCustomerShapeModelActivation,
  assertNpmRuntimeRunStart,
  type NpmRuntimeRunStartFailure,
} from "../../../../scripts/lib/customer-shape-evidence.mjs";
import { CORRELATION_RESPONSE_HEADER } from "../correlation.js";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../../tests/support/buffered-server-log.js";
import { createServerLogger, setServerLogger } from "../observability/index.js";
import { createUiServer, UI_HOST } from "../server.js";
import * as sidecarGateway from "../coding-sidecar-gateway.js";
import { deferred } from "../_support.js";
import { CodingRuntimeLaunchResolutionError } from "./launchFailure.js";
import { buildUiHandlerDeps, productionOpenCodeToolProfile, type UiHandlerDeps } from "../deps.js";
import { createFakeSessionPairingPort } from "../coding-app-session/_support.js";
import { KEIKO_RUNTIME_PORT_ENV, listenRuntimeLoopback } from "../runtime-loopback.js";
import {
  defaultServerDiagnosticSink,
  type ServerDiagnosticRecord,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import { runMigrations } from "../store/schema.js";
import { createInMemoryUiStore } from "../store/index.js";
import { createCodingRuntimeSnapshotStore } from "./codingRuntimeSnapshotStore.js";
import { runtimeWorkspaceBindingFacts } from "./codingRuntimeWorkspaceBinding.js";
import { createNativeWebSearch } from "./nativeWebSearch.js";
import * as nativeBackend from "./devLaneRuntimeProcessBackend.js";
import * as hostMemoryPressure from "./hostMemoryPressure.js";
import { createVerificationRunnerManager } from "../editor/verificationRunner.js";
import type { VerificationRunnerManager } from "../editor/verificationRunner.js";
import type { ActiveWorkspaceView } from "../task-workspace/types.js";
import { createCodingRuntimeEvidenceAggregator } from "./codingRuntimeEvidenceAggregator.js";
import { createCodingRuntimeEditorMutationLeaseBroker } from "./codingRuntimeEditorMutationLeaseCoordinator.js";
import type { CodingWorkbenchRuntimeControl } from "./codingRunHost.js";
import { resolveProductionRuntimeContext } from "./productionRuntimeWorkspaceAuthority.js";
import { readProductionWorkspaceHead } from "./productionWorkspaceHeadReader.js";
import * as openCodeActivation from "./productionOpenCodeActivation.js";
import type {
  FunctionalPortableOpenCodeRuntime,
  ProductionOpenCodeBackendInput,
} from "./productionOpenCodeBackend.js";
import {
  createFunctionalSupervisor,
  createScriptedOpenCodeHarness,
  functionalArtifactAvailable,
  scriptedFunctionalPortable,
  stagedFunctionalPortable,
  type ScriptedOpenCodeHarness,
} from "./opencodeFunctionalHarness/_support.js";
import {
  devLaneEnvEnabled,
  judgeNpmLaneRuntimePackage,
  type DevLanePortableOpenCodeRuntime,
} from "./devLanePortableCodingRuntime.js";
import { NPM_LANE_RUNTIME_APPROVALS } from "./npmLaneRuntimeApprovals.js";
import {
  OPENCODE_RUNTIME_APPROVAL_FILE,
  parseOpenCodeRuntimeApprovalBody,
  settleSignedRuntimeAdmission,
} from "./opencodeRuntimeAdmission.js";
import { openCodeSelectableAgents, runtimeServesPods } from "./opencodeAgents.js";
import { openCodePromptInputs } from "./opencodePromptInputs.js";
import {
  createFunctionalRuntimeResolver,
  functionalBffDeps,
  productionDiscoveryBffDeps,
  FUNCTIONAL_ACTIVITY_ASSISTANT_PREFIX,
  FUNCTIONAL_ACTIVITY_TRUNCATED_TAIL,
  FUNCTIONAL_INDEX_AFTER_MARKER,
  FUNCTIONAL_INDEX_PATH,
  FUNCTIONAL_INDEX_STAGED_MARKER,
  FUNCTIONAL_BRANCH_HEAD_MARKER,
  FUNCTIONAL_BRANCH_NAME,
  FUNCTIONAL_SYNC_HEAD_MARKER,
  FUNCTIONAL_WEBSEARCH_QUERY,
  FUNCTIONAL_LIFECYCLE_BACKGROUND_COMMAND,
  FUNCTIONAL_LIFECYCLE_DETACHED_COMMAND,
  FUNCTIONAL_LIFECYCLE_FOREGROUND_COMMAND,
  FUNCTIONAL_PLAN_STEP_READ,
  FUNCTIONAL_PLAN_STEP_VERIFY,
  functionalGatewayConfig,
  functionalReadinessFetch,
  scriptedResponse,
  scriptedTranscript,
  type ScriptState,
} from "./productionOpenCodeBackend.functional/_support.js";
import { detachedOutOfGroup } from "./productionOpenCodeBackend.functional/detached-command/_support.js";
import {
  createFunctionalTaskWorkspaceOwners,
  provisionFunctionalTaskWorkspace,
  type FunctionalTaskWorkspaceOwners,
} from "../test-support/functional-task-workspace.js";
import {
  activateFunctionalModel,
  functionalChatModelId,
  functionalGet,
  functionalPost,
  functionalSessionCookie,
  listenOnLoopback,
  reserveLoopbackPort,
  startFunctionalDiscoveryServer,
  withFunctionalChat,
} from "../test-support/functional-bff-server.js";

const windowsQualificationInput = process.env.KEIKO_OPENCODE_WINDOWS_QUALIFICATION_INPUT;
const SECRET = "TASK_SECRET_2258";
const OLD = "export const value = 'ORIGINAL_SECRET_2258';\n";
const NEW = "export const value = 'NEW_SECRET_2258';\n";
const OUTSIDE = "OUTSIDE_SECRET_2258\n";
const OVERSIZED_CALL_ID = `RAW_TOOL_CALL_ID_2479_${"x".repeat(256)}`;
const roots: string[] = [];
const servers: Server[] = [];
const disposers: (() => Promise<void> | void)[] = [];

interface FunctionalWorkspaceFixture {
  readonly root: string;
  readonly repository: string;
  readonly db: DatabaseSync;
  readonly lifecycle: FunctionalTaskWorkspaceOwners["lifecycle"];
  readonly provisioning: FunctionalTaskWorkspaceOwners["provisioning"];
  /** The persistence a Local checkout of the same repository is selected over (#3907). */
  readonly instances: FunctionalTaskWorkspaceOwners["instances"];
  readonly activePointerStore: FunctionalTaskWorkspaceOwners["activePointerStore"];
  readonly evidenceStore: EvidenceStore;
  readonly managedRoot: string;
  readonly workspace: string;
  readonly target: string;
  readonly outside: string;
  readonly script: ScriptState;
  drifted: boolean;
}

interface FunctionalVerificationFixture {
  readonly manager: VerificationRunnerManager;
  readonly evidence: ReturnType<typeof createInMemoryEvidenceStore>;
  readonly events: EditorVerificationEvent[];
}

interface FunctionalPipeline {
  readonly baseUrl: string;
  readonly deps: UiHandlerDeps;
  readonly timeline: CodingWorkbenchRuntimeSseEvent[];
  readonly verification: FunctionalVerificationFixture;
  readonly evidenceBodies: ReadonlyMap<string, string>;
  readonly diagnostics: readonly ServerDiagnosticRecord[];
  readonly subscribeTimeline: (runId: string) => void;
}

function owningRunControl(
  pipeline: FunctionalPipeline,
  runId: string,
): CodingWorkbenchRuntimeControl {
  const control = pipeline.deps.resolveCodingRun?.(runId)?.orchestrator;
  if (control === undefined) throw new Error("functional-run-control-missing");
  return control;
}

function runSnapshot(
  pipeline: FunctionalPipeline,
  runId: string,
): Promise<CodingWorkbenchRuntimeSnapshot | undefined> {
  return Promise.resolve(
    pipeline.deps.resolveCodingRun?.(runId)?.host.operations.getSnapshot(runId),
  );
}

afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  hostMemory?.mockRestore();
  hostMemory = undefined;
});

// These cases prove how runs overlap. Whether a start waits for free memory has cases of its own, so
// a small machine that also runs other suites must not decide them.
let hostMemory: SimulatedHostMemory | undefined;

interface SimulatedHostMemory {
  readonly roomy: () => void;
  /** Little free memory alone holds no start on macOS: the system itself must report the shortage. */
  readonly short: () => void;
  readonly mockRestore: () => void;
}

function roomyHostMemory(): SimulatedHostMemory {
  const available = vi.spyOn(process, "availableMemory");
  const pressure = vi.spyOn(hostMemoryPressure, "darwinMemoryPressure");
  const warning = vi
    .spyOn(hostMemoryPressure, "windowsMemoryPressure")
    .mockResolvedValue(undefined);
  const simulate = (bytes: number, level: "normal" | "pressured"): void => {
    available.mockReturnValue(bytes);
    pressure.mockReturnValue(level);
  };
  const roomy = (): void => {
    simulate(totalmem(), "normal");
  };
  roomy();
  return {
    roomy,
    short: (): void => {
      simulate(1, "pressured");
    },
    mockRestore: (): void => {
      available.mockRestore();
      warning.mockRestore();
      pressure.mockRestore();
    },
  };
}

describe("production OpenCode backend functional pipeline", () => {
  // The qualification runner supplies the input and requires this exact assertion to pass.
  // A generic functional run has no candidate to qualify.
  if (windowsQualificationInput !== undefined) {
    it("completes the exact Windows candidate turn through the shipping supervisor", async () => {
      if (process.platform !== "win32" || process.arch !== "x64") {
        throw new Error("Windows candidate qualification requires a Windows x64 host");
      }
      const input = JSON.parse(
        readFileSync(windowsQualificationInput, "utf8"),
      ) as WindowsCandidateInput;
      const progress = windowsCandidateProgress(input.progressPath);
      progress("workspace-selection");
      const fixture = await setupWorkspace(["task-workspaces"]);
      progress("package-install");
      const portable = admitWindowsCandidate(fixture.root, input);
      progress("runtime-readiness");
      const { base, deps } = await bootWindowsCandidate(fixture, portable, input);
      await completeWindowsCandidateTurn(base, deps, input.model, progress);
      writeFileSync(
        input.evidencePath,
        JSON.stringify({
          candidateExecutableTreeSha256: portable.sidecar.executableTreeSha256,
          supervisorSha256: portable.nativeHelperSha256,
          readiness: "ready",
          turn: "succeeded",
        }),
        { flag: "wx" },
      );
    }, 150_000);
  }

  it("keeps candidate qualification in activation when HTTP 200 has a failed chat report", async () => {
    const model = { id: "fixture-model", key: "fixture-key", reply: "fixture-reply" };
    const progress = vi.fn<WindowsCandidateProgress>();
    const request = vi
      .fn<typeof post>()
      .mockResolvedValueOnce(
        Response.json({
          modelId: model.id,
          overallStatus: "failed",
          probes: [{ name: "chat", status: "failed", evidence: "synthetic-private-report" }],
        }),
      )
      .mockRejectedValueOnce(new Error("start reached after failed model activation"));
    const turn = completeWindowsCandidateTurn("http://127.0.0.1", {}, model, progress, request);

    await expect(turn).rejects.toThrow(/^the synthetic model did not activate$/u);
    expect(request).toHaveBeenCalledOnce();
    expect(progress).toHaveBeenLastCalledWith("model-activation");
  });

  it("records the closed candidate start refusal before observing a run snapshot", async () => {
    const model = { id: "fixture-model", key: "fixture-key", reply: "fixture-reply" };
    const progress = vi.fn<WindowsCandidateProgress>();
    const request = vi
      .fn<typeof post>()
      .mockResolvedValueOnce(
        Response.json({
          modelId: model.id,
          overallStatus: "ready",
          probes: [{ name: "chat", status: "passed" }],
        }),
      )
      .mockResolvedValueOnce(
        Response.json(
          {
            error: {
              code: "CODING_RUNTIME_WORKSPACE_UNQUALIFIED",
              message: "synthetic-private-start-body",
            },
          },
          { status: 409 },
        ),
      );
    const turn = completeWindowsCandidateTurn("http://127.0.0.1", {}, model, progress, request);

    await expect(turn).rejects.toThrow(/^the installed runtime start was refused$/u);
    expect(request).toHaveBeenCalledTimes(2);
    expect(progress).toHaveBeenLastCalledWith(
      "run-start",
      undefined,
      {
        kind: "http-rejection",
        status: 409,
        code: "CODING_RUNTIME_WORKSPACE_UNQUALIFIED",
      },
      undefined,
    );
  });

  it.each([
    ["no response", undefined, { kind: "no-response" }],
    [
      "missing run identity",
      Response.json({
        schemaVersion: "1",
        revision: 0,
        updatedAt: "2026-12-16T15:00:00.000Z",
        state: "running",
      }),
      { kind: "invalid-snapshot", status: 200 },
    ],
    [
      "invalid run identity",
      Response.json({
        schemaVersion: "1",
        revision: 0,
        updatedAt: "2026-12-16T15:00:00.000Z",
        state: "failed",
        runId: "../private",
      }),
      { kind: "invalid-snapshot", status: 200 },
    ],
  ] as const)("records closed candidate evidence for %s", async (_label, response, evidence) => {
    const model = { id: "fixture-model", key: "fixture-key", reply: "fixture-reply" };
    const progress = vi.fn<WindowsCandidateProgress>();
    const request = vi.fn<typeof post>().mockResolvedValueOnce(
      Response.json({
        modelId: model.id,
        overallStatus: "ready",
        probes: [{ name: "chat", status: "passed" }],
      }),
    );
    if (response === undefined)
      request.mockRejectedValueOnce(new Error("synthetic-private-dispatch"));
    else request.mockResolvedValueOnce(response);

    await expect(
      completeWindowsCandidateTurn("http://127.0.0.1", {}, model, progress, request),
    ).rejects.toThrow();
    expect(JSON.stringify(progress.mock.calls)).not.toContain("../private");
    expect(progress).toHaveBeenLastCalledWith("run-start", undefined, evidence, undefined);
  });

  it.each([
    [200, "invalid-snapshot"],
    [409, "http-rejection"],
  ] as const)(
    "preserves the candidate HTTP %s when its response body fails",
    async (status, kind) => {
      const model = { id: "fixture-model", key: "fixture-key", reply: "fixture-reply" };
      const requestId = "synthetic-qualified-start-request";
      const progress = vi.fn<WindowsCandidateProgress>();
      const body = new ReadableStream<Uint8Array>({
        pull(controller): void {
          controller.error(new Error("synthetic-private-body-interruption"));
        },
      });
      const request = vi
        .fn<typeof post>()
        .mockResolvedValueOnce(
          Response.json({
            modelId: model.id,
            overallStatus: "ready",
            probes: [{ name: "chat", status: "passed" }],
          }),
        )
        .mockResolvedValueOnce(
          new Response(body, { status, headers: { [CORRELATION_RESPONSE_HEADER]: requestId } }),
        );
      await expect(
        completeWindowsCandidateTurn("http://127.0.0.1", {}, model, progress, request),
      ).rejects.toThrow(
        /^the installed runtime start (returned no valid run snapshot|was refused)$/u,
      );
      expect(progress).toHaveBeenLastCalledWith(
        "run-start",
        undefined,
        { kind, status },
        requestId,
      );
    },
  );

  it.each([
    [false, 401, "BROWSER_SESSION_REQUIRED"],
    [true, 409, "WORKBENCH_SLOT_UNAVAILABLE"],
  ] as const)(
    "preserves the BFF Start refusal with paired=%s",
    async (paired, status, code) => {
      const fixture = await setupWorkspace();
      const scripted = createScriptedOpenCodeHarness();
      disposers.push(() => scripted.closeAll());
      const pipeline = await bootPipeline(
        fixture,
        scriptedFunctionalPortable(fixture.root),
        scripted.createSupervisor,
      );
      const model = { id: "fixture-model", key: "fixture-key", reply: "fixture-reply" };
      const requestId = "synthetic-qualified-start-request";
      const progress = vi.fn<WindowsCandidateProgress>();
      const cookie = paired ? await pipelineSessionCookie(pipeline.baseUrl) : undefined;
      const request = vi
        .fn<typeof post>()
        .mockResolvedValueOnce(
          Response.json({
            modelId: model.id,
            overallStatus: "ready",
            probes: [{ name: "chat", status: "passed" }],
          }),
        )
        .mockImplementationOnce((base, path, body) =>
          fetch(`${base}${path}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Keiko-CSRF": "1",
              Origin: base,
              [CORRELATION_RESPONSE_HEADER]: requestId,
              ...(cookie === undefined
                ? {}
                : { Cookie: cookie, "X-Keiko-Workbench-Slot": "invalid" }),
            },
            body: JSON.stringify(body),
          }),
        );
      await expect(
        completeWindowsCandidateTurn(pipeline.baseUrl, {}, model, progress, request),
      ).rejects.toThrow(/^the installed runtime start was refused$/u);
      expect(progress).toHaveBeenLastCalledWith(
        "run-start",
        undefined,
        { kind: "http-rejection", status, code },
        requestId,
      );
    },
    60_000,
  );

  it("observes a valid candidate failure rather than refusing its Start snapshot", async () => {
    const model = { id: "fixture-model", key: "fixture-key", reply: "fixture-reply" };
    const run = {
      schemaVersion: "1",
      revision: 1,
      updatedAt: "2026-12-16T15:00:00.000Z",
      state: "failed",
      runId: "synthetic-native-run",
    };
    const progress = vi.fn<WindowsCandidateProgress>();
    const request = vi
      .fn<typeof post>()
      .mockResolvedValueOnce(
        Response.json({
          modelId: model.id,
          overallStatus: "ready",
          probes: [{ name: "chat", status: "passed" }],
        }),
      )
      .mockResolvedValueOnce(Response.json(run));
    await expect(
      completeWindowsCandidateTurn("http://127.0.0.1", {}, model, progress, request),
    ).rejects.toThrow();
    expect(progress).toHaveBeenLastCalledWith("run-observation", run);
  });

  it("leaves no available feed when backend construction fails", async () => {
    const fixture = await setupWorkspace();
    const portable = scriptedFunctionalPortable(fixture.root);
    const pipeline = await bootPipeline(fixture, portable, () => {
      throw new Error("construction-failure");
    });

    await expect(
      post(
        pipeline.baseUrl,
        "/api/coding-workbench/runtime/runs",
        startBody("construction-failure"),
      ),
    ).resolves.toMatchObject({ status: 403 });
    expect(pipeline.deps.codingSafeActivityProjection?.currentContent()).toBeNull();
    // The file's first pipeline pays the cold start (workspace, BFF, pairing), like its siblings.
  }, 60_000);

  it("rejects an oversized tool correlation identity without retaining raw content", async () => {
    const fixture = await setupWorkspace();
    fixture.script.toolCallId = OVERSIZED_CALL_ID;
    const scripted = createScriptedOpenCodeHarness();
    disposers.push(() => scripted.closeAll());
    const portable = scriptedFunctionalPortable(fixture.root);
    const pipeline = await bootPipeline(fixture, portable, scripted.createSupervisor);
    const cookie = await pipelineSessionCookie(pipeline.baseUrl);
    const started = await post(
      pipeline.baseUrl,
      "/api/coding-workbench/runtime/runs",
      startBody("oversized-tool-correlation"),
    );
    expect(started.status).toBe(200);
    const run = (await started.json()) as { readonly runId: string };
    let snapshot = "";
    await vi.waitFor(
      async () => {
        snapshot = JSON.stringify(await codingAppSessionSnapshot(pipeline.baseUrl, cookie));
        expect(snapshot).toMatch(/"droppedEventCount":[1-9]/u);
      },
      { timeout: 30_000, interval: 100 },
    );
    expect(snapshot).not.toContain(OVERSIZED_CALL_ID);
    await stopRun(pipeline.baseUrl, run.runId);
  }, 120_000);

  it("keeps the coding-runtime control plane when a store is injected with its snapshot companion", async () => {
    // The shared Playwright journey (tests/e2e/servers/coding-runtime-server-shared.mts) injects
    // its own UiStore into this assembly. Injection suppresses the assembly's own persistence
    // composition, and until the snapshot-store companion was wired through, that silently
    // dropped the ENTIRE coding-runtime control plane: the scheduled real-binary lane refused
    // daily as `real-binary-journey-unqualified:undefined` for two weeks after #2835. This pin
    // runs in ordinary CI so that composition class can never again survive only in a
    // scheduled lane.
    const fixture = await setupWorkspace();
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const deps = productionDiscoveryBffDeps({
      stateRoot: join(fixture.root, "bff-state-injected"),
      store: createInMemoryUiStore(),
      codingRuntimeSnapshotStore: createCodingRuntimeSnapshotStore(db),
      workspaceLifecycle: fixture.lifecycle,
      script: fixture.script,
      uiPort: await reserveLoopbackPort(),
      runtimePort: await reserveLoopbackPort(),
    });
    disposers.push(async () => {
      await deps.codingRuntimeOrchestrator?.shutdown();
      await deps.dispose?.();
    });
    // The control plane must exist: qualification is answered as a boolean, and an unqualified
    // answer must carry its reason. An absent orchestrator next to an undefined reason is the
    // silent no-control-plane state this pin forbids.
    expect(deps.codingRuntimeOrchestrator).toBeDefined();
    expect(typeof deps.codingRuntimeHostQualified).toBe("boolean");
    if (deps.codingRuntimeHostQualified === false) {
      expect(deps.codingRuntimeUnavailableReason).toBeDefined();
    }
  }, 60_000);

  it("drives the managed OpenCode composition end to end with a scripted child and model gateway", async () => {
    const fixture = await setupWorkspace();
    const scripted = createScriptedOpenCodeHarness();
    disposers.push(() => scripted.closeAll());
    const portable = scriptedFunctionalPortable(fixture.root);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const pipeline = await bootPipeline(fixture, portable, scripted.createSupervisor, {
        mirrorDiagnosticsToDefaultLog: true,
      });
      try {
        await runProductiveScenario(fixture, pipeline);
      } catch (error) {
        throw new Error(
          `functional-scenario-failed:${scripted.children
            .flatMap((child) => child.fixtureFailures())
            .join(",")};diagnostics=${pipeline.diagnostics.map((record) => record.code).join(",")}`,
          { cause: error },
        );
      }
      await runAuthorityScenarios(fixture, pipeline);
      await runRejectedQuestionScenario(fixture, pipeline, scripted);
      await runStopPendingQuestionScenario(fixture, pipeline);
      await runFollowUpReplacementScenario(fixture, pipeline, scripted);
      await runOutOfScopeScenario(fixture, pipeline, scripted);
      assertRedactedEvidence(fixture, pipeline);
      assertCanariesAbsentFromRequestTargets(scripted);
      assertCanariesAbsentFromOperatorDiagnostics(pipeline.diagnostics, logged.mock.calls);
    } finally {
      logged.mockRestore();
    }
  }, 120_000);

  it.skipIf(!functionalArtifactAvailable())(
    "[functional-only] drives the staged real OpenCode artifact through the same pipeline",
    async () => {
      const fixture = await setupWorkspace();
      const portable = stagedFunctionalPortable(fixture.root);
      const createSupervisor: NonNullable<
        ProductionOpenCodeBackendInput["createSupervisor"]
      > = () => createFunctionalSupervisor(portable);
      const pipeline = await bootPipeline(fixture, portable, createSupervisor);
      await runProductiveScenario(fixture, pipeline);
      await runAuthorityScenarios(fixture, pipeline);
      assertRedactedEvidence(fixture, pipeline);
    },
    120_000,
  );

  // #2475 anti-false-green acceptance: activation resolves through PRODUCTION discovery and
  // composition — the dev lane's verified staged payload of this repository checkout — with no
  // injected runtime seam. The staged-seam case above remains as the control.
  it.skipIf(!devLaneDiscoveryFunctionalEnabled())(
    "[functional-only] activates the staged dev-lane payload through production discovery with no injected runtime seam",
    async () => {
      // The managed worktree root must be the one the production composition derives from the
      // UI-store path (`<dirname(uiDbPath)>/task-workspaces`); the workspace authority re-proves
      // every run's containment against exactly that root.
      const fixture = await setupWorkspace(["bff-state", "ui-db", "task-workspaces"]);
      fixture.script.mode = "discovery";
      const pipeline = await bootDiscoveryPipeline(fixture);
      expect(pipeline.deps.env.KEIKO_OPENCODE_REAL_BINARY).toBeUndefined();
      expect(pipeline.deps.env.KEIKO_OPENCODE_REAL_RESOURCE_ROOT).toBeUndefined();
      // Asserted first: on activation failure the precise reason is the diagnostic.
      expect(pipeline.deps.codingRuntimeUnavailableReason).toBeUndefined();
      expect(pipeline.deps.codingRuntimeHostQualified).toBe(true);
      await assertLiveReadiness(pipeline.baseUrl);
      await runDiscoveryProductiveScenario(fixture, pipeline);
      assertRedactedEvidence(fixture, pipeline, OLD);
    },
    120_000,
  );

  it.skipIf(!devLaneDiscoveryFunctionalEnabled())(
    "[functional-only] five independent native OpenCode runs overlap in one production BFF",
    async () => {
      hostMemory = roomyHostMemory();
      const root = parallelTestRoot();
      const checkouts = Array.from({ length: 5 }, (_, slot) => parallelCheckout(root, slot));
      const scenario = await setupParallelNativeRuns(root, checkouts);
      await Promise.all(
        checkouts.map((checkout) => selectParallelCheckout(scenario.base, checkout)),
      );
      await proveParallelNativeRuns(scenario, checkouts);
    },
    180_000,
  );

  it.skipIf(!devLaneDiscoveryFunctionalEnabled())(
    "[functional-only] holds a native start under simulated host pressure while a peer completes",
    async () => {
      const memory = roomyHostMemory();
      const root = parallelTestRoot();
      const firstCheckout = parallelCheckout(root, 0);
      const peerCheckout = parallelCheckout(root, 1);
      const pendingResponse = new AbortController();
      try {
        const { base, log, observedReads } = await setupParallelNativeRuns(root, [
          firstCheckout,
          peerCheckout,
        ]);
        await selectParallelLocalCheckout(base, firstCheckout);
        await selectParallelLocalCheckout(base, peerCheckout);
        const first = await startParallelRun(base, firstCheckout);
        await vi.waitFor(() => parallelQuestion(base, first), { timeout: 60_000 });
        memory.short();
        const starting = startParallelRun(base, peerCheckout, pendingResponse.signal);
        void starting.catch(() => undefined);
        try {
          const queued = await queuedParallelMemoryAdmission(log);
          expect(await parallelSnapshot(base, queued)).toMatchObject({ state: "starting" });
          await answerParallelQuestion(base, first);
          await waitForParallelSuccess(base, [first]);
          expect(await parallelSnapshot(base, queued)).toMatchObject({ state: "starting" });
          expect(observedReads.has(peerCheckout.slot)).toBe(false);
          expect(readinessPhases(log, queued)).toEqual([]);

          memory.roomy();
          await expect(starting).resolves.toBe(queued);
          await vi.waitFor(() => parallelQuestion(base, queued), { timeout: 60_000 });
          await answerParallelQuestion(base, queued);
          await waitForParallelSuccess(base, [first, queued]);
          expect([...observedReads.values()]).toEqual([
            [firstCheckout.marker],
            [peerCheckout.marker],
          ]);
          expect(
            readinessPhases(log, queued).filter((phase) => phase === "target-attestation"),
          ).toHaveLength(1);
        } finally {
          pendingResponse.abort();
          await starting.catch(() => undefined);
        }
      } finally {
        memory.mockRestore();
      }
    },
    180_000,
  );

  it.skipIf(!devLaneDiscoveryFunctionalEnabled())(
    "[functional-only] settles a disconnected native Start as cancelled while a running peer completes",
    async () => {
      const memory = roomyHostMemory();
      const native = trackParallelNativeSpawns();
      const client = new AbortController();
      try {
        const root = parallelTestRoot();
        const peerCheckout = parallelCheckout(root, 0);
        const heldCheckout = parallelCheckout(root, 1);
        const { base, log, snapshots, observedReads } = await setupParallelNativeRuns(root, [
          peerCheckout,
          heldCheckout,
        ]);
        await selectParallelLocalCheckout(base, peerCheckout);
        await selectParallelLocalCheckout(base, heldCheckout);
        const peer = await startParallelRun(base, peerCheckout);
        await vi.waitFor(() => parallelQuestion(base, peer), { timeout: 60_000 });
        memory.short();
        const request = startParallelRun(base, heldCheckout, client.signal).catch(
          (error: unknown) => error,
        );
        const queued = await queuedParallelMemoryAdmission(log);
        expect(await parallelSnapshot(base, queued)).toMatchObject({ state: "starting" });
        client.abort();
        await expect(request).resolves.toMatchObject({ name: "AbortError" });
        await vi.waitFor(() => {
          const cancelled = snapshots?.get(queued);
          expect(cancelled?.state).toBe("cancelled");
          expect(cancelled?.terminalAt).toBeDefined();
          expect(cancelled?.failureCode).toBeUndefined();
        });
        expect(await parallelSnapshot(base, queued)).toMatchObject({ state: "cancelled" });
        expect(
          log.events.find(
            (event) => event.op === "coding-runtime.run.settled" && event.correlationId === queued,
          ),
        ).toMatchObject({ extra: { state: "cancelled" } });
        expect(native.spawns).toEqual([peer]);
        expect(readinessPhases(log, queued)).toEqual([]);
        expect(observedReads.has(heldCheckout.slot)).toBe(false);
        expect(await parallelSnapshot(base, peer)).toMatchObject({ state: "running" });
        await answerParallelQuestion(base, peer);
        await waitForParallelSuccess(base, [peer]);
      } finally {
        client.abort();
        native.restore();
        memory.mockRestore();
      }
    },
    180_000,
  );

  it.skipIf(!devLaneDiscoveryFunctionalEnabled())(
    "[functional-only] leaves an interrupted run as it is when a capacity-waiting Retry is cancelled",
    async () => {
      const memory = roomyHostMemory();
      const native = trackParallelNativeSpawns();
      const client = new AbortController();
      try {
        const root = parallelTestRoot();
        const checkout = parallelCheckout(root, 0);
        const { base, log, snapshots, observedReads } = await setupParallelNativeRuns(root, [
          checkout,
        ]);
        if (snapshots === undefined) throw new Error("Missing snapshot store");
        const predecessor = await seedParallelRecovery(base, snapshots, checkout);
        const interrupted = snapshots.get(predecessor);
        expect(interrupted).toMatchObject({ state: "recovery-required" });
        expect(interrupted?.terminalAt).toBeDefined();
        memory.short();
        const cancelled = retryParallelRun(base, predecessor, checkout, client.signal).then(
          () => null,
          (error: unknown) => error,
        );
        const waiting = await Promise.race([
          queuedParallelMemoryAdmission(log),
          cancelled.then(() => {
            throw new Error("Retry finished before reserving host capacity");
          }),
        ]);
        expect(snapshots.listAll().map(({ runId }) => runId)).toEqual([predecessor]);
        expect(snapshots.get(predecessor)).toEqual(interrupted);
        await expectParallelRecoveryStatus(base, predecessor);
        client.abort();
        await expect(cancelled).resolves.toMatchObject({ name: "AbortError" });
        await vi.waitFor(() => {
          expect(log.events).toContainEqual(
            expect.objectContaining({
              op: "coding-runtime.host-memory-admission",
              correlationId: waiting,
              extra: expect.objectContaining({ state: "cancelled" }) as unknown,
            }),
          );
        });
        expect(snapshots.listAll().map(({ runId }) => runId)).toEqual([predecessor]);
        expect(snapshots.get(predecessor)).toEqual(interrupted);
        expect(native.spawns).toEqual([]);
        expect(observedReads.has(checkout.slot)).toBe(false);
        await expectParallelRecoveryStatus(base, predecessor);

        memory.roomy();
        await verifyParallelRetryCanProceed(base, snapshots, predecessor, checkout, native.spawns);
      } finally {
        client.abort();
        native.restore();
        memory.mockRestore();
      }
    },
    180_000,
  );

  it.skipIf(!devLaneDiscoveryFunctionalEnabled())(
    "[functional-only] guards the shared Local branch during gateway readiness and releases it after refusal",
    async () => {
      const root = parallelTestRoot();
      const checkout = parallelCheckout(root, 0);
      git(checkout.root, ["branch", "feature"]);
      const peer = { ...checkout, slot: 1 };
      const { base } = await setupParallelNativeRuns(root, [checkout, peer]);
      await selectParallelLocalCheckout(base, checkout);
      await selectParallelLocalCheckout(base, peer);
      const preparing = deferred<undefined>();
      const resume = deferred<undefined>();
      const probe = vi
        .spyOn(sidecarGateway, "awaitCodingRunModelReadiness")
        .mockImplementationOnce(async () => {
          preparing.resolve(undefined);
          await resume.promise;
          throw new CodingRuntimeLaunchResolutionError("managed-model-unqualified");
        });
      const starting = post(
        base,
        parallelSlotPath("/api/coding-workbench/runtime/runs", checkout),
        {
          requestId: randomUUID(),
          taskIntent: checkout.task,
          requestedMode: "governed-assist",
          expectedWorkspace: { root: checkout.root },
        },
      );
      const selectPeerBranch = (): Promise<Response> =>
        post(base, parallelSlotPath("/api/task-workspaces/local", peer), {
          root: checkout.root,
          branch: "feature",
          requestedBy: "native-concurrency-operator",
        });
      try {
        await Promise.race([
          preparing.promise,
          starting.then(() => {
            throw new Error("Run finished before checking the gateway");
          }),
        ]);
        const refused = await selectPeerBranch();
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({ error: { code: "RUN_ACTIVE" } });
        expect(git(checkout.root, ["branch", "--show-current"])).toBe("main");
      } finally {
        resume.resolve(undefined);
        await starting;
        probe.mockRestore();
      }
      expect((await starting).ok).toBe(false);
      expect((await selectPeerBranch()).status).toBe(200);
      expect(git(checkout.root, ["branch", "--show-current"])).toBe("feature");
    },
    120_000,
  );

  it.skipIf(!devLaneDiscoveryFunctionalEnabled())(
    "[functional-only] releases admission when Stop cancels a start waiting for gateway readiness",
    async () => {
      hostMemory = roomyHostMemory();
      const root = parallelTestRoot();
      const checkout = parallelCheckout(root, 0);
      const { base, log, snapshots } = await setupParallelNativeRuns(root, [checkout]);
      await selectParallelLocalCheckout(base, checkout);
      const readiness = holdOneParallelReadinessResult();
      const client = new AbortController();
      const cancelled = startParallelRun(base, checkout, client.signal).then(
        () => null,
        (error: unknown) => error,
      );
      try {
        expect(
          await Promise.race([
            readiness.entered.then(() => "preparing"),
            cancelled.then(() => "finished"),
          ]),
        ).toBe("preparing");
        client.abort();
        await expect(cancelled).resolves.toMatchObject({ name: "AbortError" });
        await expectStartAbandonedOnServer(log);
        expect(snapshots?.listAll()).toEqual([]);

        // Admission must already be free while the cancelled request's readiness is still held.
        const successor = await startParallelRun(base, checkout);
        await readiness.release();
        await vi.waitFor(() => parallelQuestion(base, successor), { timeout: 60_000 });
        await answerParallelQuestion(base, successor);
        await waitForParallelSuccess(base, [successor]);
        expect(snapshots?.listAll().map(({ runId }) => runId)).toEqual([successor]);
        expect(
          log.events
            .filter(({ op }) => op === "coding-runtime.run.started")
            .map(({ correlationId }) => correlationId),
        ).toEqual([successor]);
      } finally {
        client.abort();
        await readiness.release();
        readiness.restore();
        await cancelled;
      }
    },
    120_000,
  );

  it.skipIf(!devLaneDiscoveryFunctionalEnabled())(
    "[functional-only] five native OpenCode runs overlap on one shared Local checkout",
    async () => {
      hostMemory = roomyHostMemory();
      const root = parallelTestRoot();
      const shared = parallelCheckout(root, 0);
      const checkouts = Array.from({ length: 5 }, (_, slot) => ({
        ...shared,
        slot,
        task: parallelTask(slot),
      }));
      const originalWorktrees = git(shared.root, ["worktree", "list", "--porcelain"]);
      const scenario = await setupParallelNativeRuns(root, checkouts);
      const workspaceIds = await Promise.all(
        checkouts.map((checkout) => selectParallelLocalCheckout(scenario.base, checkout)),
      );
      expect(new Set(workspaceIds).size).toBe(1);
      await proveParallelNativeRuns(scenario, checkouts);
      expect(git(shared.root, ["worktree", "list", "--porcelain"])).toBe(originalWorktrees);
      expect(git(shared.root, ["status", "--porcelain"])).toBe("");
    },
    180_000,
  );
});

function devLaneDiscoveryFunctionalEnabled(): boolean {
  return (
    process.platform === "darwin" &&
    devLaneEnvEnabled(process.env.KEIKO_OPENCODE_DEV_LANE_FUNCTIONAL)
  );
}

interface ParallelCheckout {
  readonly root: string;
  readonly slot: number;
  readonly marker: string;
  readonly task: string;
}

interface ParallelNativeRuns {
  readonly base: string;
  readonly snapshots: UiHandlerDeps["codingRuntimeSnapshotStore"];
  readonly log: BufferedServerLogSink;
  readonly observedReads: Map<number, readonly string[]>;
}

function parallelTestRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-five-native-runs-")));
  roots.push(root);
  return root;
}

function parallelTask(slot: number): string {
  return `Read the source for native concurrency task ${String(slot)}.`;
}

function parallelCheckout(parent: string, slot: number): ParallelCheckout {
  const root = join(parent, `repository-${String(slot)}`);
  const marker = `parallel-native-content-${String(slot)}-end`;
  mkdirSync(join(root, "src"), { recursive: true });
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "native-fixture@keiko.example"]);
  git(root, ["config", "user.name", "Keiko native fixture"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  writeFileSync(join(root, "src", "example.ts"), `export const marker = "${marker}";\n`);
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "Native concurrency fixture"]);
  return {
    root,
    slot,
    marker,
    task: parallelTask(slot),
  };
}

async function setupParallelNativeRuns(
  root: string,
  checkouts: readonly ParallelCheckout[],
): Promise<ParallelNativeRuns> {
  const log = recordActivityLog();
  const observedReads = new Map<number, readonly string[]>();
  const { base, snapshots } = await bootParallelDiscovery(root, checkouts, observedReads);
  await assertLiveReadiness(base);
  return { base, log, snapshots, observedReads };
}

function holdOneParallelReadinessResult(): {
  readonly entered: Promise<undefined>;
  readonly release: () => Promise<void>;
  readonly restore: () => void;
} {
  const entered = deferred<undefined>();
  const gate = deferred<undefined>();
  const original = sidecarGateway.awaitCodingRunModelReadiness;
  let readiness: Promise<void> | undefined;
  const probe = vi
    .spyOn(sidecarGateway, "awaitCodingRunModelReadiness")
    .mockImplementationOnce((...args): Promise<void> => {
      readiness = Promise.all([original(...args), gate.promise]).then(() => undefined);
      entered.resolve(undefined);
      return readiness;
    });
  return {
    entered: entered.promise,
    release: (): Promise<void> => {
      gate.resolve(undefined);
      return readiness ?? Promise.resolve();
    },
    restore: (): void => {
      probe.mockRestore();
    },
  };
}

async function expectStartAbandonedOnServer(log: BufferedServerLogSink): Promise<void> {
  await vi.waitFor(() => {
    const refusal = log.events.find(
      (event) =>
        event.op === "coding-runtime.operation.refused" &&
        event.extra?.reason === "start-abandoned",
    );
    expect(refusal).toMatchObject({
      errorKind: "cancelled",
      extra: { operation: "start", reason: "start-abandoned" },
    });
  });
}

async function queuedParallelMemoryAdmission(log: BufferedServerLogSink): Promise<string> {
  return vi.waitFor(
    () => {
      const queued = log.events.find(
        ({ op, extra }) =>
          op === "coding-runtime.host-memory-admission" &&
          extra?.state === "queued" &&
          extra.reason ===
            (process.platform === "darwin" ? "os-memory-pressure" : "memory-pressure"),
      );
      if (queued?.correlationId === undefined) throw new Error("Missing queued native start");
      return queued.correlationId;
    },
    { timeout: 30_000 },
  );
}

function trackParallelNativeSpawns(): {
  readonly spawns: string[];
  readonly restore: () => void;
} {
  const spawns: string[] = [];
  const create = nativeBackend.createDevLaneRuntimeProcessBackend;
  const spy = vi
    .spyOn(nativeBackend, "createDevLaneRuntimeProcessBackend")
    .mockImplementation((...args) => {
      const backend = create(...args);
      const spawn = backend.spawnOwnedTree.bind(backend);
      backend.spawnOwnedTree = (request, sandbox): ReturnType<typeof spawn> => {
        spawns.push(request.runId);
        return spawn(request, sandbox);
      };
      return backend;
    });
  return {
    spawns,
    restore: (): void => {
      spy.mockRestore();
    },
  };
}

async function seedParallelRecovery(
  base: string,
  snapshots: NonNullable<ParallelNativeRuns["snapshots"]>,
  checkout: ParallelCheckout,
): Promise<string> {
  const active = await selectParallelLocalWorkspace(base, checkout);
  const runId = randomUUID();
  const at = new Date().toISOString();
  const requestedMode = "autonomous-delivery";
  const startSelection = codingWorkbenchRunStartSelection({
    requestId: runId,
    taskIntent: checkout.task,
    requestedMode,
    expectedWorkspace: { root: checkout.root },
    mcpServers: [],
  });
  const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
  snapshots.create({
    schemaVersion: "1",
    runId,
    state: "recovery-required",
    failureCode: "recovery-required",
    revision: 3,
    requestedMode,
    allowedMode: requestedMode,
    startSelection,
    admittedIdentities: { mcpServers: {} },
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    createdAt: at,
    updatedAt: at,
    terminalAt: at,
    taskDigest: digest(active.instance.taskId),
    ...runtimeWorkspaceBindingFacts(active),
    operatorDigest: digest("native-concurrency-operator"),
    authorityDigest: digest("test-authority"),
    provenanceDigest: digest("test-provenance"),
    patchByteCount: 0,
    modelRequestCount: 0,
  });
  return runId;
}

async function expectParallelRecoveryStatus(base: string, runId: string): Promise<void> {
  const response = await functionalGet(`${base}${parallelRunPath(runId)}`);
  expect(response.status, await response.clone().text()).toBe(200);
  expect(await response.json()).toMatchObject({
    runId,
    state: "recovery-required",
  });
}

function retryParallelRun(
  base: string,
  predecessor: string,
  checkout: ParallelCheckout,
  signal?: AbortSignal,
): Promise<Response> {
  return post(
    base,
    `${parallelRunPath(predecessor)}/retry`,
    {
      requestId: randomUUID(),
      taskIntent: checkout.task,
      requestedMode: "autonomous-delivery",
      expectedWorkspace: { root: checkout.root },
    },
    signal,
  );
}

async function verifyParallelRetryCanProceed(
  base: string,
  snapshots: NonNullable<ParallelNativeRuns["snapshots"]>,
  predecessor: string,
  checkout: ParallelCheckout,
  spawns: readonly string[],
): Promise<void> {
  const retry = await retryParallelRun(base, predecessor, checkout);
  expect(retry.status, await retry.clone().text()).toBe(200);
  const successor = (await retry.json()) as CodingWorkbenchRuntimeSnapshot;
  expect(successor.state).toBe("running");
  const runId = successor.runId;
  if (runId === undefined) throw new Error("Missing successor run");
  expect(spawns).toEqual([runId]);
  expect(snapshots.get(runId)?.predecessorRunId).toBe(predecessor);
  expect(successor.startSelection).toEqual(snapshots.get(predecessor)?.startSelection);
  await vi.waitFor(() => parallelQuestion(base, runId), { timeout: 60_000 });
  await answerParallelQuestion(base, runId);
  await waitForParallelSuccess(base, [runId]);
}

async function proveParallelNativeRuns(
  { base, log, observedReads }: ParallelNativeRuns,
  checkouts: readonly ParallelCheckout[],
): Promise<void> {
  const runIds = await Promise.all(checkouts.map((checkout) => startParallelRun(base, checkout)));
  expect(new Set(runIds).size).toBe(checkouts.length);

  // A genuine runtime question holds each native turn open until the test answers it.
  await vi.waitFor(() => Promise.all(runIds.map((runId) => parallelQuestion(base, runId))), {
    timeout: 60_000,
    interval: 200,
  });
  expect(checkouts.map(({ slot }) => observedReads.get(slot))).toEqual(
    checkouts.map(({ marker }) => [marker]),
  );
  for (const runId of runIds) {
    expect(orderedSubsequence(readinessPhases(log, runId), ATTESTED_SERVICE_PHASES)).toBe(true);
  }

  const [first, ...peers] = runIds;
  if (first === undefined) throw new Error("native-parallel-run-missing");
  await answerParallelQuestion(base, first);
  await waitForParallelSuccess(base, [first]);
  const checkout = checkouts[0];
  if (checkout === undefined) throw new Error("native-parallel-checkout-missing");
  observedReads.delete(checkout.slot);
  const successor = await startParallelRun(base, checkout);
  expect(runIds).not.toContain(successor);
  await vi.waitFor(() => parallelQuestion(base, successor), { timeout: 60_000 });
  expect(observedReads.get(checkout.slot)).toEqual([checkout.marker]);
  const active = [...peers, successor];
  await Promise.all(active.map((runId) => answerParallelQuestion(base, runId)));
  await waitForParallelSuccess(base, active);
}

interface WindowsSignedCandidate {
  readonly kind: "signed-candidate";
  readonly body: unknown;
  readonly supervisorSha256: string;
}

type WindowsCandidateInput = {
  readonly packageDir: string;
  readonly configPath: string;
  readonly evidencePath: string;
  readonly progressPath: string;
  readonly stateDir: string;
  readonly model: { readonly id: string; readonly key: string; readonly reply: string };
} & ({ readonly kind: "compiled-pin" } | WindowsSignedCandidate);

type WindowsCandidateProgress = (
  stage:
    | "workspace-selection"
    | "package-install"
    | "runtime-readiness"
    | "model-activation"
    | "run-start"
    | "run-observation",
  snapshot?: CodingWorkbenchRuntimeSnapshot,
  runStartFailure?: NpmRuntimeRunStartFailure,
  startRequestId?: string,
) => void;

function windowsCandidateProgress(path: string): WindowsCandidateProgress {
  let last: string | undefined;
  return (stage, snapshot, runStartFailure, startRequestId): void => {
    const { runId, state, failureCode } = snapshot ?? {};
    const progress = JSON.stringify({
      stage,
      runId,
      state,
      failureCode,
      runStartFailure,
      startRequestId,
    });
    if (progress === last) return;
    // Keep the last complete observation if the wrapper has to stop the child mid-write.
    const pending = `${path}.pending`;
    writeFileSync(pending, progress, { mode: 0o600 });
    renameSync(pending, path);
    last = progress;
  };
}

function admitWindowsCandidate(
  root: string,
  input: WindowsCandidateInput,
): DevLanePortableOpenCodeRuntime {
  const compiled = NPM_LANE_RUNTIME_APPROVALS["windows-x64"];
  const runtimeRoot = join(root, "candidate", "runtime");
  cpSync(join(input.packageDir, "runtime"), runtimeRoot, {
    recursive: true,
    verbatimSymlinks: true,
  });
  const trustedKey =
    input.kind === "signed-candidate"
      ? prepareWindowsCandidateApproval(runtimeRoot, input, compiled.runtimeSupervisor?.sha256)
      : undefined;
  const log = { write: (): void => undefined };
  const { discovery, signedPin } = judgeNpmLaneRuntimePackage({
    runtimeRoot,
    target: "windows-x64",
    compiled,
    log,
    ...(trustedKey === undefined ? {} : { trustedKeys: [trustedKey] }),
  });
  if (discovery.outcome !== "activated" || (signedPin === undefined) !== (trustedKey === undefined))
    throw new Error("Windows candidate refused by the shipping package judge");
  if (signedPin !== undefined)
    settleSignedRuntimeAdmission({ log, pin: signedPin, verdict: "selected" });
  return discovery.runtime;
}

function prepareWindowsCandidateApproval(
  runtimeRoot: string,
  input: WindowsSignedCandidate,
  approvedSupervisorSha256: string | undefined,
): { readonly keyId: string; readonly publicKeyPem: string } {
  const body = parseOpenCodeRuntimeApprovalBody(input.body);
  if (body?.target !== "windows-x64" || approvedSupervisorSha256 !== input.supervisorSha256)
    throw new Error("Windows candidate and shipping supervisor identity required");

  // Give only this worker's private package copy an in-memory ephemeral trust root. The normal
  // judge checks the same payload and every compiled helper pin before returning the npm runtime.
  const key = generateKeyPairSync("ed25519");
  const document = signOpenCodeRuntimeApproval(
    { ...body },
    {
      privateKeyPem: key.privateKey.export({ type: "pkcs8", format: "pem" }),
      signedAt: new Date().toISOString(),
    },
  );
  const approvalPath = join(runtimeRoot, OPENCODE_RUNTIME_APPROVAL_FILE);
  rmSync(approvalPath, { force: true });
  writeFileSync(approvalPath, JSON.stringify(document), { flag: "wx" });
  return {
    keyId: document.trust.keyId,
    publicKeyPem: key.publicKey.export({ type: "spki", format: "pem" }),
  };
}

interface FunctionalListeners {
  readonly port: number;
  readonly runtimePort: number;
  readonly mount: (deps: UiHandlerDeps, root: string) => string;
}

async function openFunctionalListeners(): Promise<FunctionalListeners> {
  // Keep the OS-assigned human listener while composing the routes that require its port.
  const listener = createServer();
  await listenOnLoopback(listener, 0);
  servers.push(listener);
  const address = listener.address();
  if (address === null || typeof address === "string")
    throw new Error("functional-ui-port-missing");
  const { port } = address;
  const runtimeLoopback = await listenRuntimeLoopback();
  disposers.push(() => runtimeLoopback.close());
  return {
    port,
    runtimePort: runtimeLoopback.port,
    mount: (deps, root): string => {
      const routed = createUiServer({
        port,
        handlerDeps: deps,
        staticRoot: root,
        csp: "default-src 'none'",
        runtimeLoopback,
      });
      listener.on("request", (request, response) => routed.emit("request", request, response));
      listener.once("close", () => routed.emit("close"));
      return `http://${UI_HOST}:${String(port)}`;
    },
  };
}

async function bootWindowsCandidate(
  fixture: FunctionalWorkspaceFixture,
  portable: DevLanePortableOpenCodeRuntime,
  input: WindowsCandidateInput,
): Promise<{ readonly base: string; readonly deps: UiHandlerDeps }> {
  const { mount, port, runtimePort } = await openFunctionalListeners();
  const env = {
    PATH: process.env.PATH ?? "",
    KEIKO_OS_KEYCHAIN: "off",
    KEIKO_STATE_DIR: input.stateDir,
    KEIKO_DEFAULT_API_KEY: input.model.key,
    KEIKO_UI_PORT: String(port),
    [KEIKO_RUNTIME_PORT_ENV]: String(runtimePort),
  };
  const deps = composeWindowsCandidateDeps(portable, {
    configPath: input.configPath,
    evidenceDir: join(fixture.root, "evidence"),
    uiDbPath: join(fixture.root, "keiko-ui.db"),
    env,
    workspaceLifecycle: fixture.lifecycle,
    workspaceProvisioning: fixture.provisioning,
    codingRuntimeDeploymentCeiling: "autonomous-delivery",
    codingRuntimeServerPrincipal: () => "windows-candidate-operator",
    sessionPairingPort: createFakeSessionPairingPort(),
  });
  expect(deps.codingRuntimeHostQualified, deps.codingRuntimeUnavailableReason).toBe(true);
  // The Start authority contains the fixture's worktree in the root this composition derives.
  expect(fixture.managedRoot).toBe(deps.managedTaskWorkspaceRoot);
  expect(deps.codingRuntimeVersion).toEqual({
    opencode: portable.sidecar.summary.upstreamVersion,
    pinned: OPENCODE_PINNED_VERSION,
    origin: "npm-runtime-package",
  });
  // Windows ships the native tool set; a journey on any other one qualifies nothing.
  expect(deps.openCodeGatewayReadinessRegistry?.toolProfile).toBe("native");
  return { base: mount(deps, fixture.root), deps };
}

function composeWindowsCandidateDeps(
  portable: DevLanePortableOpenCodeRuntime,
  options: Parameters<typeof buildUiHandlerDeps>[0],
): UiHandlerDeps {
  // The host has already judged this exact copy. Supply it at the production discovery port so
  // backend activation and the BFF share the same configured gateway and readiness registry.
  const activate = openCodeActivation.resolveProductionOpenCodeActivation;
  const activation = vi
    .spyOn(openCodeActivation, "resolveProductionOpenCodeActivation")
    .mockImplementationOnce((input) =>
      activate({ ...input, runtimeDiscovery: () => ({ portable }) }),
    );
  try {
    const deps = buildUiHandlerDeps(options);
    // The full BFF disposal owns the actor shutdown outcome and records the closed proof.
    disposers.unshift(async () => {
      await deps.dispose?.();
    });
    expect(activation).toHaveBeenCalledOnce();
    return deps;
  } finally {
    activation.mockRestore();
  }
}

async function completeWindowsCandidateTurn(
  base: string,
  deps: Pick<UiHandlerDeps, "codingSafeActivityProjection">,
  model: WindowsCandidateInput["model"],
  progress: WindowsCandidateProgress,
  request: typeof post = post,
): Promise<void> {
  progress("model-activation");
  const activation = await request(base, "/api/gateway/readiness", {
    modelId: model.id,
    options: { probes: ["chat"] },
  });
  await assertCustomerShapeModelActivation(activation.status, model.id, () => activation.json());
  progress("run-start");
  const run = await assertNpmRuntimeRunStart(
    async () => {
      const response = await request(base, "/api/coding-workbench/runtime/runs", {
        ...startBody("windows-candidate-qualification"),
        taskIntent: "Return a short synthetic confirmation without changing any files.",
        modelId: model.id,
      });
      return {
        status: response.status,
        requestId: response.headers.get(CORRELATION_RESPONSE_HEADER),
        readBody: (): Promise<unknown> => response.json(),
      };
    },
    (failure, requestId): void => {
      progress("run-start", undefined, failure, requestId);
    },
  );
  progress("run-observation", run);
  expect(["running", "succeeded"]).toContain(run.state);
  await waitForParallelSuccess(base, [run.runId], (snapshot) => {
    if (snapshot.runId === run.runId) progress("run-observation", snapshot);
  });
  expect(JSON.stringify(deps.codingSafeActivityProjection?.currentContent(run.runId))).toContain(
    model.reply,
  );
}

async function bootParallelDiscovery(
  root: string,
  checkouts: readonly ParallelCheckout[],
  observedReads: Map<number, readonly string[]>,
): Promise<Pick<ParallelNativeRuns, "base" | "snapshots">> {
  mkdirSync(join(root, "ui-db"), { mode: 0o700 });
  writeFileSync(
    join(root, "ui-db", "keiko.config.json"),
    JSON.stringify(functionalGatewayConfig()),
    {
      mode: 0o600,
    },
  );
  const { mount, port, runtimePort } = await openFunctionalListeners();
  const deps = parallelDiscoveryDeps(root, port, runtimePort);
  disposers.unshift(async () => {
    await deps.codingRuntimeOrchestrator?.shutdown();
    await deps.dispose?.();
  });
  for (const repository of new Set(checkouts.map((checkout) => checkout.root)))
    deps.store.createProject(repository, "native fixture");
  Object.assign(
    deps,
    withFunctionalChat(deps, (request) => parallelModel(request, checkouts, observedReads)),
  );
  const base = mount(deps, root);
  await activateFunctionalModel(base, assertResponseMetadata);
  return { base, snapshots: deps.codingRuntimeSnapshotStore };
}

function parallelDiscoveryDeps(root: string, port: number, runtimePort: number): UiHandlerDeps {
  return buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: join(root, "evidence"),
    uiDbPath: join(root, "ui-db", "keiko-ui.db"),
    gatewayReadinessFetch: functionalReadinessFetch,
    env: {
      PATH: process.env.PATH ?? "",
      KEIKO_OS_KEYCHAIN: "off",
      KEIKO_STATE_DIR: join(root, "state"),
      KEIKO_UI_PORT: String(port),
      [KEIKO_RUNTIME_PORT_ENV]: String(runtimePort),
      KEIKO_CODING_RUNTIME_DEV_LANE: "1",
      KEIKO_CODING_DEPLOYMENT_CEILING: "autonomous-delivery",
    },
    codingRuntimeServerPrincipal: () => "native-concurrency-operator",
    sessionPairingPort: createFakeSessionPairingPort(),
  });
}

function parallelModel(
  request: GatewayRequest,
  checkouts: readonly ParallelCheckout[],
  observedReads: Map<number, readonly string[]>,
): NormalizedResponse {
  const transcript = scriptedTranscript(request);
  const checkout = checkouts.find(({ task }) => transcript.includes(task));
  const results = request.messages.filter(({ role }) => role === "tool");
  const completed: NormalizedResponse = {
    modelId: functionalChatModelId(),
    content: "Native workspace check complete.",
    finishReason: "stop",
    toolCalls: [],
    structuredOutput: null,
    usage: {
      requestId: "native-concurrency",
      promptTokens: 0,
      completionTokens: 0,
      latencyMs: 0,
      costClass: "low",
    },
  };
  if (
    checkout === undefined ||
    transcript.includes("Generate a title for this conversation:") ||
    results.length > 1
  ) {
    return completed;
  }
  if (results.length === 1) {
    const toolResult = JSON.stringify(results);
    observedReads.set(
      checkout.slot,
      [...new Set(checkouts.map(({ marker }) => marker))].filter((marker) =>
        toolResult.includes(marker),
      ),
    );
  }
  return scriptedResponse({ mode: "discovery", calls: results.length, old: "", next: "" });
}

function parallelSlotPath(path: string, checkout: ParallelCheckout): string {
  return `${path}?${WORKBENCH_SLOT_QUERY_PARAM}=${String(checkout.slot)}`;
}

async function selectParallelCheckout(base: string, checkout: ParallelCheckout): Promise<void> {
  const workspaces = "/api/task-workspaces";
  const provided = await post(base, parallelSlotPath(workspaces, checkout), {
    root: checkout.root,
    taskId: `parallel-native-${String(checkout.slot)}`,
    baseBranch: "main",
    requestedBy: "native-concurrency-operator",
  });
  expect(provided.status, await provided.clone().text()).toBe(201);
  const { instance } = (await provided.json()) as {
    readonly instance: { readonly workspaceId: string };
  };
  const reconciled = await post(base, parallelSlotPath(`${workspaces}/reconciliation`, checkout), {
    root: checkout.root,
  });
  expect(reconciled.status, await reconciled.clone().text()).toBe(200);
  const selected = await post(base, parallelSlotPath(`${workspaces}/active`, checkout), {
    workspaceId: instance.workspaceId,
    requestedBy: "native-concurrency-operator",
    acquireLock: false,
  });
  expect(selected.status, await selected.clone().text()).toBe(200);
}

async function selectParallelLocalCheckout(
  base: string,
  checkout: ParallelCheckout,
): Promise<string> {
  const selected = await selectParallelLocalWorkspace(base, checkout);
  return selected.instance.workspaceId;
}

async function selectParallelLocalWorkspace(
  base: string,
  checkout: ParallelCheckout,
): Promise<ActiveWorkspaceView> {
  const selected = await post(base, parallelSlotPath("/api/task-workspaces/local", checkout), {
    root: checkout.root,
    branch: "main",
    requestedBy: "native-concurrency-operator",
  });
  expect(selected.status, await selected.clone().text()).toBe(200);
  const { active } = (await selected.json()) as { readonly active: ActiveWorkspaceView };
  expect(active).toMatchObject({
    instance: { executionLocation: "local", repositoryRoot: checkout.root },
    binding: { activeRoot: checkout.root },
  });
  return active;
}

async function startParallelRun(
  base: string,
  checkout: ParallelCheckout,
  signal?: AbortSignal,
): Promise<string> {
  const response = await post(
    base,
    parallelSlotPath("/api/coding-workbench/runtime/runs", checkout),
    {
      requestId: randomUUID(),
      taskIntent: checkout.task,
      requestedMode: "autonomous-delivery",
      expectedWorkspace: { root: checkout.root },
    },
    signal,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const state = (await response.json()) as CodingWorkbenchRuntimeSnapshot;
  expect(state).toMatchObject({ state: "running" });
  if (state.runId === undefined) throw new Error("parallel-run-id-missing");
  return state.runId;
}

function parallelRunPath(runId: string): string {
  return `/api/coding-workbench/runtime/runs/${runId}`;
}

async function parallelSnapshot(
  base: string,
  runId: string,
): Promise<CodingWorkbenchRuntimeSnapshot> {
  const response = await functionalGet(`${base}${parallelRunPath(runId)}`);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as CodingWorkbenchRuntimeSnapshot;
}

async function parallelQuestion(
  base: string,
  runId: string,
): Promise<{ id: string; revision: number }> {
  const snapshot = await parallelSnapshot(base, runId);
  expect(snapshot).toMatchObject({ runId, state: "running" });
  const response = await post(base, `${parallelRunPath(runId)}/questions`, {
    requestId: randomUUID(),
    expectedRevision: snapshot.revision,
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const { questions } = (await response.json()) as {
    readonly questions: readonly CodingWorkbenchRuntimeQuestionRequest[];
  };
  const [question] = questions;
  expect(questions).toHaveLength(1);
  if (question === undefined) throw new Error("parallel-native-question-missing");
  return { id: question.id, revision: snapshot.revision };
}

async function answerParallelQuestion(base: string, runId: string): Promise<void> {
  const question = await parallelQuestion(base, runId);
  const response = await post(base, `${parallelRunPath(runId)}/questions/answer`, {
    requestId: randomUUID(),
    expectedRevision: question.revision,
    questionId: question.id,
    answers: [["Approve"]],
  });
  expect(response.status, await response.clone().text()).toBe(200);
}

async function waitForParallelSuccess(
  base: string,
  runIds: readonly string[],
  observe?: (snapshot: CodingWorkbenchRuntimeSnapshot) => void,
): Promise<void> {
  await vi.waitFor(
    async () => {
      const snapshots = await Promise.all(runIds.map((runId) => parallelSnapshot(base, runId)));
      if (observe !== undefined) snapshots.forEach(observe);
      expect(
        snapshots.map(({ runId, state, failureCode }) => ({ runId, state, failureCode })),
      ).toEqual(runIds.map((runId) => ({ runId, state: "succeeded", failureCode: undefined })));
    },
    { timeout: 60_000, interval: 200 },
  );
}

/**
 * Boots the BFF with production composition only: activation must discover the dev-lane payload
 * staged for this repository checkout (`npm run dev:coding-runtime:stage`). The absence of the
 * resolver, ports, and supervisor seams is structural — `productionDiscoveryBffDeps` has no such
 * inputs — and the seam environment values are asserted absent above.
 */
async function bootDiscoveryPipeline(
  fixture: FunctionalWorkspaceFixture,
  observeGatewayRequest?: (request: GatewayRequest) => void,
  operatorEnv?: Readonly<Record<string, string>>,
  localRoot?: string,
): Promise<FunctionalPipeline> {
  const verification = createVerification(localRoot ?? fixture.workspace);
  const served = await startFunctionalDiscoveryServer({
    stateRoot: join(fixture.root, "bff-state"),
    workspaceLifecycle: fixture.lifecycle,
    // The run's Git preparation re-proves the managed workspace through the same provisioning
    // owner that created it, as the composed server does.
    workspaceProvisioning: fixture.provisioning,
    script: fixture.script,
    // The script's answer, with the lifecycle fixture's detached command out of its command's
    // process group (detached-command/_support.ts).
    respond: (request) => {
      observeGatewayRequest?.(request);
      return detachedOutOfGroup(scriptedResponse(fixture.script, scriptedTranscript(request)));
    },
    ...(operatorEnv === undefined ? {} : { operatorEnv }),
    staticRoot: fixture.root,
    check: assertResponseMetadata,
  });
  disposers.push(served.close);
  const { deps } = served;
  const orchestrator = deps.codingRuntimeOrchestrator;
  const eventHub = deps.codingRuntimeEventHub;
  if (orchestrator === undefined || eventHub === undefined) {
    throw new Error("functional-control-plane-missing");
  }
  const timeline: CodingWorkbenchRuntimeSseEvent[] = [];
  return {
    baseUrl: served.baseUrl,
    deps,
    timeline,
    verification,
    evidenceBodies: new Map<string, string>(),
    diagnostics: [],
    subscribeTimeline: (runId): void => {
      const subscribed = eventHub.subscribe(runId, undefined, {
        write: (event): boolean => {
          timeline.push(event);
          return true;
        },
        close: (): void => undefined,
      });
      expect(subscribed.ok).toBe(true);
    },
  };
}

async function assertLiveReadiness(baseUrl: string): Promise<void> {
  const response = await functionalGet(
    `${baseUrl}/api/coding-workbench/runtime/readiness?requestedMode=autonomous-delivery`,
  );
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({
    schemaVersion: "1",
    requestedMode: "autonomous-delivery",
    // The explicitly configured ceiling (KEIKO_CODING_DEPLOYMENT_CEILING) is reported honestly.
    deploymentCeiling: "autonomous-delivery",
    effectiveMode: "autonomous-delivery",
    runtimeAvailable: true,
    runtimeEvidenceClass: "functional-not-platform-qualified",
    // #3904 AC4: the version the verified staged sidecar names, from the pin it must match.
    runtimeVersion: {
      opencode: OPENCODE_PINNED_VERSION,
      pinned: OPENCODE_PINNED_VERSION,
      origin: "dev-checkout",
    },
    // Derived from the production entry points, not restated: the platform picks the profile.
    selectableAgents: openCodeSelectableAgents(productionOpenCodeToolProfile()),
    promptInputs: openCodePromptInputs(productionOpenCodeToolProfile()),
    // The dev lane runs on macOS only, where the run gets the runtime's own tools (#4068 W12).
    toolProfile: "native",
    configuredMcpSelection: "implicit",
    // Whether Pods are offered follows the resolver's own rule for Keiko's sidecar (#4698 review).
    podTools: runtimeServesPods("keiko-sidecar", productionOpenCodeToolProfile()),
  });
}

/** The productive journey against the discovery-activated runtime (no verification fixture). */
async function runDiscoveryProductiveScenario(
  fixture: FunctionalWorkspaceFixture,
  pipeline: FunctionalPipeline,
): Promise<void> {
  const started = await post(
    pipeline.baseUrl,
    "/api/coding-workbench/runtime/runs",
    startBody("discovery-productive"),
  );
  const startedBody = await started.clone().text();
  expect(
    started.status,
    `${startedBody}; diagnostics: ${JSON.stringify(pipeline.diagnostics)}`,
  ).toBe(200);
  const run = (await started.json()) as { runId: string; state: string; failureCode?: string };
  pipeline.subscribeTimeline(run.runId);
  // Snapshot and timeline are content-free by contract; on failure they are the diagnostic.
  expect(
    run,
    `start snapshot: ${JSON.stringify(run)}; timeline: ${JSON.stringify(pipeline.timeline)}`,
  ).toMatchObject({ state: "running" });
  const control = owningRunControl(pipeline, run.runId);
  const question = await waitForQuestion(control, run.runId, "discovery-question");
  expect(question.questions[0]?.question).toBe("Approve?");
  await expect(answerQuestion(control, run.runId, question.id, [["Approve"]])).resolves.toBe(true);
  // The question's arrival above already proves the full governed round-trip against the real
  // child: gateway canary → task turn → tool bridge → dev-lane secure-read helper → scripted
  // model → runtime question → answer. The edit and verification legs are deliberately out of
  // this headless journey's scope (applyChangeset requires a live browser bridge — the browser
  // owns editor state — and the verification runner requires a product-registered project); the
  // staged-seam control and the W1.10 real-binary UI journey own them. The workspace file must
  // remain untouched, and the run must stop under governance.
  expect(readFile(fixture.target)).toBe(OLD);
  const status = control.getSnapshot(run.runId);
  expect(status?.state).toBe("running");
  await stopRun(pipeline.baseUrl, run.runId);
}

async function bootPipeline(
  fixture: FunctionalWorkspaceFixture,
  portable: FunctionalPortableOpenCodeRuntime,
  createSupervisor: NonNullable<ProductionOpenCodeBackendInput["createSupervisor"]>,
  options: { readonly mirrorDiagnosticsToDefaultLog?: boolean } = {},
): Promise<FunctionalPipeline> {
  const verification = createVerification(fixture.workspace);
  const evidenceBodies = new Map<string, string>();
  const runtimeEvidence = createCodingRuntimeEvidenceAggregator(memoryEvidence(evidenceBodies));
  const diagnosticRecords: ServerDiagnosticRecord[] = [];
  const diagnostics: ServerDiagnosticSink = {
    record: (record): void => {
      diagnosticRecords.push(record);
      if (options.mirrorDiagnosticsToDefaultLog === true) {
        defaultServerDiagnosticSink.record(record);
      }
    },
  };
  const port = await reserveLoopbackPort();
  const runtimeMutationLeaseBroker = createCodingRuntimeEditorMutationLeaseBroker();
  const resolver = createFunctionalRuntimeResolver({
    portable,
    runtimeStateRoot: join(fixture.root, "runtime-state"),
    gatewayUrl: `http://${UI_HOST}:${String(port)}/api/coding-sidecar/gateway`,
    workspaceLifecycle: fixture.lifecycle,
    managedTaskWorkspaceRoot: fixture.managedRoot,
    readWorkspaceHead: (workspaceRoot, repositoryRoot) =>
      fixture.drifted
        ? "forged-live-head"
        : readProductionWorkspaceHead(workspaceRoot, repositoryRoot),
    verificationRunner: verification.manager,
    runtimeEvidence,
    createSupervisor,
    diagnostics,
    runtimeMutationLeaseBroker,
  });
  const deps = functionalBffDeps({
    stateRoot: join(fixture.root, "bff-state"),
    workspaceLifecycle: fixture.lifecycle,
    codingRuntimeResolver: resolver,
    script: fixture.script,
  });
  disposers.push(async () => {
    await deps.codingRuntimeOrchestrator?.shutdown();
    await deps.dispose?.();
    runtimeMutationLeaseBroker.dispose();
  });
  const server = createUiServer({
    staticRoot: fixture.root,
    csp: "default-src 'none'",
    port,
    handlerDeps: deps,
  });
  servers.push(server);
  await listenOnLoopback(server, port);
  const orchestrator = deps.codingRuntimeOrchestrator;
  const eventHub = deps.codingRuntimeEventHub;
  if (orchestrator === undefined || eventHub === undefined) {
    throw new Error("functional-control-plane-missing");
  }
  const timeline: CodingWorkbenchRuntimeSseEvent[] = [];
  return {
    baseUrl: `http://${UI_HOST}:${String(port)}`,
    deps,
    timeline,
    verification,
    evidenceBodies,
    diagnostics: diagnosticRecords,
    subscribeTimeline: (runId): void => {
      const subscribed = eventHub.subscribe(runId, undefined, {
        write: (event): boolean => {
          timeline.push(event);
          return true;
        },
        close: (): void => undefined,
      });
      expect(subscribed.ok).toBe(true);
    },
  };
}

async function runProductiveScenario(
  fixture: FunctionalWorkspaceFixture,
  pipeline: FunctionalPipeline,
): Promise<void> {
  const sessionCookie = await pipelineSessionCookie(pipeline.baseUrl);
  const started = await post(
    pipeline.baseUrl,
    "/api/coding-workbench/runtime/runs",
    startBody("productive"),
  );
  expect(started.status).toBe(200);
  const run = (await started.json()) as { runId: string; state: string };
  expect(run.state).toBe("running");
  pipeline.subscribeTimeline(run.runId);
  const control = owningRunControl(pipeline, run.runId);
  const question = await waitForQuestion(control, run.runId, "productive-question");
  expect(question.questions).toHaveLength(1);
  expect(question.questions[0]?.question).toBe("Approve?");
  const preAnswerActivity = JSON.stringify(
    await codingAppSessionSnapshot(pipeline.baseUrl, sessionCookie),
  );
  expect(preAnswerActivity).toContain(SECRET);
  // #2386: the question's arrival must surface on the workbench event stream as a content-free
  // observation signal — pull-based clients re-list on it instead of hanging on a stale empty list.
  await vi.waitFor(
    () => {
      expect(
        pipeline.timeline.some(
          (event) => event.kind === "runtime-event" && event.eventKind === "observation-streamed",
        ),
      ).toBe(true);
    },
    { timeout: 30_000, interval: 100 },
  );
  const answered = await answerQuestion(control, run.runId, question.id, [["Approve"]]);
  expect(answered).toBe(true);
  await vi.waitFor(
    () => {
      expect(readFile(fixture.target)).toBe(NEW);
      expect(
        pipeline.timeline.some(
          (event) =>
            event.kind === "runtime-event" && event.eventKind === "verification-summarized",
        ),
      ).toBe(true);
      expect(pipeline.verification.events.some((event) => event.kind === "run-completed")).toBe(
        true,
      );
    },
    { timeout: 30_000, interval: 100 },
  );
  const activity = await waitForSafeActivity(pipeline.baseUrl, sessionCookie);
  expect(activity).toContain(SECRET);
  expect(activity).toContain(FUNCTIONAL_ACTIVITY_ASSISTANT_PREFIX);
  expect(activity).not.toContain(FUNCTIONAL_ACTIVITY_TRUNCATED_TAIL);
  expect(activity).not.toContain(OLD);
  expect(activity).not.toContain(NEW);
  expect(activity).toContain('"state":"succeeded"');
  // The feed carries a bounded part of the oversized answer, never its tail, yet the answer is not
  // cut: the feed names the whole answer and its pages return it to the last character.
  await expectWholeAnswerReadable(pipeline.baseUrl, sessionCookie, run.runId, activity);
  // V2 exposes progress as assistant text, without V1's native todowrite tool. The paired-only
  // visibility and redaction invariant remains here; structured-plan bounds stay in
  // opencodeSafeActivity.test.ts, at the projection layer that owns them.
  expect(activity).toContain(FUNCTIONAL_PLAN_STEP_READ);
  expect(activity).toContain(FUNCTIONAL_PLAN_STEP_VERIFY);
  expect(activity).not.toContain('"todowrite"');
  // ADR-0141: an unpaired browser meets the BFF's ingress refusal, which carries no activity.
  const unpaired = await fetch(`${pipeline.baseUrl}/api/coding-workbench/app-session/channel`);
  expect(unpaired.status).toBe(401);
  const unpairedText = await unpaired.text();
  const unauthenticatedTimeline = JSON.stringify(pipeline.timeline);
  for (const canary of rawActivityCanaries()) {
    expect(unauthenticatedTimeline).not.toContain(canary);
    expect(unpairedText).not.toContain(canary);
  }
  expect(
    pipeline.timeline.filter(
      (event) => event.kind === "runtime-event" && event.eventKind === "verification-summarized",
    ),
  ).toHaveLength(1);
  expect(
    pipeline.verification.events.find((event) => event.kind === "run-completed"),
  ).toMatchObject({ report: { overallStatus: "passed" } });
  pipeline.deps.codingSafeActivityProjection?.recordDrop(run.runId, "validation-rejected");
  // A Stop on a run that already settled dismisses its feed; a Stop that still cancels a live run
  // keeps it (owner decision 2026-10-30, #3907). The real child may report the verification before
  // the run settles, so wait for the settlement this pin is about instead of racing it.
  await vi.waitFor(
    async () => {
      expect((await runSnapshot(pipeline, run.runId))?.state).toBe("succeeded");
    },
    { timeout: 30_000, interval: 100 },
  );
  await stopRun(pipeline.baseUrl, run.runId);
  await expect(codingAppSessionSnapshot(pipeline.baseUrl, sessionCookie)).resolves.toEqual({
    schemaVersion: "1",
    content: null,
  });
}

async function codingAppSessionSnapshot(
  baseUrl: string,
  cookie: string,
): Promise<CodingAppSessionChannelSnapshot> {
  const response = await fetch(`${baseUrl}/api/coding-workbench/app-session/channel`, {
    headers: { Cookie: cookie },
  });
  assertResponseMetadata(response);
  expect(response.status).toBe(200);
  return (await response.json()) as CodingAppSessionChannelSnapshot;
}

interface NamedFullAnswer {
  readonly messageId: string;
  readonly length: number;
  readonly truncated: boolean;
}

function namedFullAnswers(value: unknown): readonly NamedFullAnswer[] {
  if (Array.isArray(value)) return value.flatMap(namedFullAnswers);
  if (typeof value !== "object" || value === null) return [];
  const record = value as Record<string, unknown>;
  const nested = Object.values(record).flatMap(namedFullAnswers);
  const full = record.fullAnswer as { length?: unknown; truncated?: unknown } | undefined;
  if (typeof record.messageId !== "string" || full === undefined) return nested;
  const named = {
    messageId: record.messageId,
    length: Number(full.length),
    truncated: full.truncated === true,
  };
  return [named, ...nested];
}

async function readAnswerPage(
  baseUrl: string,
  cookie: string,
  query: string,
): Promise<CodingAppSessionAnswerResponse> {
  const response = await fetch(
    `${baseUrl}/api/coding-workbench/app-session/channel/answer?${query}`,
    {
      headers: { Cookie: cookie },
    },
  );
  assertResponseMetadata(response);
  expect(response.status).toBe(200);
  return (await response.json()) as CodingAppSessionAnswerResponse;
}

// Reads an answer page by page, each page from the offset the text held so far ends at.
async function readWholeAnswer(
  source: {
    readonly baseUrl: string;
    readonly cookie: string;
    readonly runId: string;
    readonly messageId: string;
    readonly length: number;
  },
  whole: string,
): Promise<string> {
  if (whole.length >= source.length) return whole;
  const query = new URLSearchParams({
    runId: source.runId,
    messageId: source.messageId,
    offset: String(whole.length),
  });
  const { page } = await readAnswerPage(source.baseUrl, source.cookie, query.toString());
  if (page === null || page.text.length === 0) throw new Error("an answer page was not served");
  expect(page.truncated).toBe(false);
  return readWholeAnswer(source, whole + page.text);
}

async function expectWholeAnswerReadable(
  baseUrl: string,
  cookie: string,
  runId: string,
  activity: string,
): Promise<void> {
  const answers = namedFullAnswers(JSON.parse(activity));
  expect(answers).toHaveLength(1);
  const [answer] = answers;
  if (answer === undefined) throw new Error("the feed names no full answer");
  expect(answer.truncated).toBe(false);
  const whole = await readWholeAnswer(
    { baseUrl, cookie, runId, messageId: answer.messageId, length: answer.length },
    "",
  );
  expect(whole).toHaveLength(answer.length);
  expect(whole.startsWith(FUNCTIONAL_ACTIVITY_ASSISTANT_PREFIX)).toBe(true);
  expect(whole.endsWith(FUNCTIONAL_ACTIVITY_TRUNCATED_TAIL)).toBe(true);
  expect(whole.length).toBeGreaterThan(CODING_SAFE_ACTIVITY_MAX_MESSAGE_UTF8_BYTES);
}

async function waitForSafeActivity(baseUrl: string, cookie: string): Promise<string> {
  let body = "";
  await vi.waitFor(
    async () => {
      body = JSON.stringify(await codingAppSessionSnapshot(baseUrl, cookie));
      expect(body).toContain(FUNCTIONAL_ACTIVITY_ASSISTANT_PREFIX);
      expect(body).toContain('"state":"succeeded"');
    },
    { timeout: 30_000, interval: 100 },
  );
  return body;
}

async function runAuthorityScenarios(
  fixture: FunctionalWorkspaceFixture,
  pipeline: FunctionalPipeline,
): Promise<void> {
  await expect(
    post(pipeline.baseUrl, "/api/coding-workbench/runtime/runs", {
      requestId: "forged-workspace",
      taskIntent: SECRET,
      requestedMode: "supervised-coding",
      workspaceRoot: join(fixture.root, "outside"),
      expectedWorkspace: { root: startRepository },
    }),
  ).resolves.toMatchObject({ status: 400 });
  fixture.drifted = true;
  // #3565 Observation 17: a drifted workspace is refused as `workspace-unqualified` (409) with the
  // refusing check named, no longer as the generic authority failure (403).
  const drifted = await post(
    pipeline.baseUrl,
    "/api/coding-workbench/runtime/runs",
    startBody("drifted"),
  );
  expect(drifted.status).toBe(409);
  expect(await drifted.json()).toMatchObject({
    error: { code: "CODING_RUNTIME_WORKSPACE_UNQUALIFIED" },
  });
  fixture.drifted = false;
  expect(fixture.lifecycle.getActive()?.instance.lastVerifiedHead).toBe(
    readProductionWorkspaceHead(fixture.workspace, fixture.repository),
  );
  expect(() =>
    resolveProductionRuntimeContext(
      {
        workspaceLifecycle: fixture.lifecycle,
        managedTaskWorkspaceRoot: fixture.managedRoot,
        deploymentCeiling: "autonomous-delivery",
        readWorkspaceHead: readProductionWorkspaceHead,
      },
      {
        runId: "diagnostic-run",
        requestId: "diagnostic-request",
        taskIntent: SECRET,
        requestedMode: "supervised-coding",
        workspaceId: fixture.lifecycle.getActive()?.instance.workspaceId ?? "",
        workspaceRoot: fixture.workspace,
        serverPrincipal: "functional-operator",
      },
    ),
  ).not.toThrow();
}

async function runRejectedQuestionScenario(
  fixture: FunctionalWorkspaceFixture,
  pipeline: FunctionalPipeline,
  scripted: ScriptedOpenCodeHarness,
): Promise<void> {
  fixture.script.mode = "productive";
  fixture.script.calls = 0;
  const started = await post(
    pipeline.baseUrl,
    "/api/coding-workbench/runtime/runs",
    startBody("reject-pending-question"),
  );
  expect(started.status).toBe(200);
  const run = (await started.json()) as { runId: string; state: string };
  expect(run.state).toBe("running");
  const control = owningRunControl(pipeline, run.runId);
  const question = await waitForQuestion(control, run.runId, "reject-question");
  const rejected = await rejectQuestion(control, run.runId, question.id);
  expect(rejected).toBe(true);
  await waitForScriptedTaskToFinish(scripted);
  expect(readFile(fixture.target)).toBe(NEW);
  await stopRun(pipeline.baseUrl, run.runId);
}

async function runStopPendingQuestionScenario(
  fixture: FunctionalWorkspaceFixture,
  pipeline: FunctionalPipeline,
): Promise<void> {
  fixture.script.mode = "productive";
  fixture.script.calls = 0;
  const started = await post(
    pipeline.baseUrl,
    "/api/coding-workbench/runtime/runs",
    startBody("stop-pending-question"),
  );
  expect(started.status).toBe(200);
  const run = (await started.json()) as { runId: string; state: string };
  expect(run.state).toBe("running");
  await waitForQuestion(owningRunControl(pipeline, run.runId), run.runId, "stop-question");
  await stopRun(pipeline.baseUrl, run.runId);
  expect(readFile(fixture.target)).toBe(NEW);
}

// A follow-up into a pause resumes the run and replaces its turn (#3452): the native interrupt reads
// the session's background shell jobs and its inbox before the successor prompt is submitted
// (#4064). A read the runtime cannot answer rejects the interrupt and refuses the follow-up.
async function runFollowUpReplacementScenario(
  fixture: FunctionalWorkspaceFixture,
  pipeline: FunctionalPipeline,
  scripted: ScriptedOpenCodeHarness,
): Promise<void> {
  fixture.script.mode = "productive";
  fixture.script.calls = 0;
  const started = await post(
    pipeline.baseUrl,
    "/api/coding-workbench/runtime/runs",
    startBody("follow-up-replacement"),
  );
  expect(started.status).toBe(200);
  const run = (await started.json()) as { runId: string; state: string };
  await waitForQuestion(owningRunControl(pipeline, run.runId), run.runId, "follow-up-question");
  const paused = await post(
    pipeline.baseUrl,
    `/api/coding-workbench/runtime/runs/${run.runId}/pause`,
    {
      requestId: run.runId,
    },
  );
  expect(paused.status).toBe(200);
  await expect(paused.json()).resolves.toMatchObject({ runId: run.runId, state: "paused" });
  const child = scripted.children.at(-1);
  const promptsBefore = promptRequestCount(child);
  const followed = await post(
    pipeline.baseUrl,
    `/api/coding-workbench/runtime/runs/${run.runId}/follow-up`,
    {
      requestId: "follow-up-replacement-turn",
      expectedRevision:
        owningRunControl(pipeline, run.runId).getSnapshot(run.runId)?.revision ?? -1,
      taskIntent: "Follow up on the accepted task",
    },
  );
  expect(followed.status).toBe(200);
  await expect(followed.json()).resolves.toMatchObject({ runId: run.runId, state: "running" });
  await vi.waitFor(
    () => {
      expect(promptRequestCount(child)).toBe(promptsBefore + 1);
    },
    { timeout: 30_000, interval: 50 },
  );
  const resumedSnapshot = await runSnapshot(pipeline, run.runId);
  expect(resumedSnapshot).toBeDefined();
  expect(resumedSnapshot?.state).not.toBe("failed");
  expect(pipeline.diagnostics.map((record) => record.code)).not.toContain(
    "stage=dispatch:reason=interrupt-rejected",
  );
  await stopRun(pipeline.baseUrl, run.runId);
}

function promptRequestCount(
  child: ScriptedOpenCodeHarness["children"][number] | undefined,
): number {
  return (child?.requestedTargets() ?? []).filter((target) => target.endsWith("/prompt")).length;
}

async function runOutOfScopeScenario(
  fixture: FunctionalWorkspaceFixture,
  pipeline: FunctionalPipeline,
  scripted: ScriptedOpenCodeHarness,
): Promise<void> {
  fixture.script.mode = "out-of-scope";
  fixture.script.calls = 0;
  const started = await post(
    pipeline.baseUrl,
    "/api/coding-workbench/runtime/runs",
    startBody("escape"),
  );
  expect(started.status).toBe(200);
  const run = (await started.json()) as { runId: string };
  await waitForScriptedTaskToFinish(scripted);
  expect(readFile(fixture.outside)).toBe(OUTSIDE);
  expect(
    pipeline.verification.events.filter((event) => event.kind === "run-completed"),
  ).toHaveLength(1);
  await stopRun(pipeline.baseUrl, run.runId);
}

function assertRedactedEvidence(
  fixture: FunctionalWorkspaceFixture,
  pipeline: FunctionalPipeline,
  expectedTarget: string = NEW,
): void {
  const workbenchStore = pipeline.deps.codingWorkbenchEvidenceStore;
  const evidence = [
    ...pipeline.evidenceBodies.values(),
    ...pipeline.verification.evidence
      .list()
      .map((id) => pipeline.verification.evidence.get(id) ?? ""),
    ...(workbenchStore?.list() ?? []).map((id) => workbenchStore?.get(id) ?? ""),
  ].join("\n");
  const snapshots = JSON.stringify(pipeline.deps.codingRuntimeSnapshotStore?.listAll() ?? []);
  for (const canary of rawActivityCanaries()) {
    expect(`${evidence}${snapshots}`).not.toContain(canary);
  }
  expect(readFile(fixture.target)).toBe(expectedTarget);
}

function rawActivityCanaries(): readonly string[] {
  return [
    SECRET,
    OLD,
    NEW,
    OUTSIDE,
    FUNCTIONAL_ACTIVITY_ASSISTANT_PREFIX,
    FUNCTIONAL_ACTIVITY_TRUNCATED_TAIL,
    OVERSIZED_CALL_ID,
    FUNCTIONAL_PLAN_STEP_READ,
    FUNCTIONAL_PLAN_STEP_VERIFY,
  ];
}

function assertCanariesAbsentFromRequestTargets(scripted: ScriptedOpenCodeHarness): void {
  const targets = JSON.stringify(scripted.children.flatMap((child) => child.requestedTargets()));
  for (const canary of rawActivityCanaries()) expect(targets).not.toContain(canary);
}

function assertCanariesAbsentFromOperatorDiagnostics(
  diagnostics: readonly ServerDiagnosticRecord[],
  defaultLogCalls: readonly unknown[],
): void {
  expect(diagnostics.length).toBeGreaterThan(0);
  expect(defaultLogCalls.length).toBeGreaterThan(0);
  const operatorOutput = JSON.stringify({ diagnostics, defaultLogCalls });
  for (const canary of rawActivityCanaries()) expect(operatorOutput).not.toContain(canary);
}

function assertResponseMetadata(response: Response): void {
  expect(response.redirected).toBe(false);
  for (const canary of rawActivityCanaries()) expect(response.url).not.toContain(canary);
}

async function setupWorkspace(
  managedRootSegments: readonly string[] = ["managed"],
): Promise<FunctionalWorkspaceFixture> {
  // Production composes and persists only the native canonical spelling. On Windows the temporary
  // directory can be an 8.3 short path, which the JavaScript `realpathSync` leaves as it is.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "keiko-opencode-functional-")));
  roots.push(root);
  const repository = join(root, "repository");
  startRepository = repository;
  mkdirSync(repository, { recursive: true });
  git(repository, ["init", "-q", "-b", "main"]);
  git(repository, ["config", "user.email", "functional@keiko.example"]);
  git(repository, ["config", "user.name", "Keiko Functional"]);
  git(repository, ["config", "commit.gpgsign", "false"]);
  // The scripted model binds its edit to the digest of OLD's exact bytes. A host-wide
  // `core.autocrlf=true` (the Git for Windows default) would check the managed worktree out with
  // CRLF, and the runtime would rightly refuse the edit as stale. Worktrees share this config.
  git(repository, ["config", "core.autocrlf", "false"]);
  mkdirSync(join(repository, "src"));
  writeFileSync(join(repository, "src", "example.ts"), OLD);
  writeFileSync(
    join(repository, "package.json"),
    JSON.stringify({ scripts: { typecheck: 'node -e "process.exit(0)"' } }),
  );
  git(repository, ["add", "."]);
  git(repository, ["commit", "-q", "-m", "fixture"]);
  const evidence = memoryEvidence(new Map());
  const owners = createFunctionalTaskWorkspaceOwners(join(root, ...managedRootSegments), evidence);
  const script: ScriptState = { mode: "productive", calls: 0, old: OLD, next: NEW };
  const workspace = await provisionFunctionalTaskWorkspace(owners, repository, "task-2258");
  const target = join(workspace, "src", "example.ts");
  const outside = join(root, "outside.txt");
  writeFileSync(outside, OUTSIDE);
  return {
    root,
    repository,
    db: owners.db,
    lifecycle: owners.lifecycle,
    provisioning: owners.provisioning,
    instances: owners.instances,
    activePointerStore: owners.activePointerStore,
    evidenceStore: evidence,
    managedRoot: owners.managedRoot,
    workspace,
    target,
    outside,
    script,
    drifted: false,
  };
}

function createVerification(workspace: string): FunctionalVerificationFixture {
  const store = createInMemoryUiStore();
  store.createProject(workspace, "functional");
  const evidence = createInMemoryEvidenceStore();
  const events: EditorVerificationEvent[] = [];
  const manager = createVerificationRunnerManager({
    store,
    evidenceStore: evidence,
    isWorkspaceTrustedForPackageScripts: () => true,
  });
  manager.subscribe((event) => events.push(event));
  return { manager, evidence, events };
}

// The repository of the workspace the test set up last: a start states the repository it expects.
let startRepository = "";

function startBody(requestId: string): {
  readonly requestId: string;
  readonly taskIntent: string;
  readonly requestedMode: "autonomous-delivery";
  readonly expectedWorkspace: { readonly root: string };
} {
  return {
    requestId,
    taskIntent: SECRET,
    requestedMode: "autonomous-delivery",
    expectedWorkspace: { root: startRepository },
  };
}

// The paired browser's transport, with this suite's redaction canaries checked on every response.
async function post(
  base: string,
  path: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<Response> {
  if (signal === undefined) return functionalPost(base, path, body, assertResponseMetadata);
  const cookie = await pipelineSessionCookie(base);
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Keiko-CSRF": "1",
      Origin: base,
      Cookie: cookie,
    },
    body: JSON.stringify(body),
    signal,
  });
  assertResponseMetadata(response);
  return response;
}

function pipelineSessionCookie(base: string): Promise<string> {
  return functionalSessionCookie(base, assertResponseMetadata);
}

async function stopRun(base: string, runId: string): Promise<void> {
  const stopped = await post(base, `/api/coding-workbench/runtime/runs/${runId}/stop`, {
    requestId: runId,
  });
  expect(stopped.status).toBe(200);
  // Under the causal-terminal contract the child's own completion may settle the run before the
  // operator's stop lands. Cancelled and the journey's own settlement are legitimate here; anything
  // else (another failure, still running, missing snapshot) stays a hard failure. A run that changed
  // code and ran no check settles succeeded like any other: since the 2026-11-28 owner decision a
  // missing check is recorded on the Activity Log and no longer fails the run (#4491).
  const body = (await stopped.json()) as { readonly runId?: string; readonly state?: string };
  if (body.state === "cancelled") {
    expect(body).toMatchObject({ runId, state: "cancelled" });
    return;
  }
  const settled = await functionalGet(`${base}/api/coding-workbench/runtime/runs/${runId}`);
  assertResponseMetadata(settled);
  expect(settled.status).toBe(200);
  const snapshot = (await settled.json()) as {
    readonly runId?: string;
    readonly state?: string;
    readonly failureCode?: string;
  };
  // The failure code is part of the comparison, so a run that settled failed names why.
  expect({
    runId: snapshot.runId,
    state: snapshot.state,
    failureCode: snapshot.failureCode,
  }).toEqual({ runId, state: "succeeded", failureCode: undefined });
}

let questionPollSequence = 0;

async function waitForQuestion(
  orchestrator: CodingWorkbenchRuntimeControl,
  runId: string,
  tag: string,
): Promise<CodingWorkbenchRuntimeQuestionRequest> {
  let found: readonly CodingWorkbenchRuntimeQuestionRequest[] = [];
  await vi.waitFor(
    async () => {
      questionPollSequence += 1;
      const snapshot = orchestrator.getSnapshot(runId);
      expect(snapshot?.state).toBe("running");
      const listed = await orchestrator.listQuestions(runId, {
        requestId: `${tag}-${String(questionPollSequence)}`,
        expectedRevision: snapshot?.revision ?? -1,
      });
      expect(
        listed.ok,
        `question listing failed for ${tag}: ${listed.ok ? "ok" : listed.failureCode}`,
      ).toBe(true);
      if (listed.ok) found = listed.questions.questions;
      expect(found).toHaveLength(1);
    },
    { timeout: 30_000, interval: 100 },
  );
  const question = found[0];
  if (question === undefined) throw new Error("expected-runtime-question");
  return question;
}

async function answerQuestion(
  orchestrator: CodingWorkbenchRuntimeControl,
  runId: string,
  questionId: string,
  answers: readonly (readonly string[])[],
): Promise<boolean> {
  questionPollSequence += 1;
  const snapshot = orchestrator.getSnapshot(runId);
  const result = await orchestrator.answerQuestion(runId, {
    requestId: `answer-${String(questionPollSequence)}`,
    expectedRevision: snapshot?.revision ?? -1,
    questionId,
    answers,
  });
  return result.ok;
}

async function rejectQuestion(
  orchestrator: CodingWorkbenchRuntimeControl,
  runId: string,
  questionId: string,
): Promise<boolean> {
  questionPollSequence += 1;
  const snapshot = orchestrator.getSnapshot(runId);
  const result = await orchestrator.rejectQuestion(runId, {
    requestId: `reject-${String(questionPollSequence)}`,
    expectedRevision: snapshot?.revision ?? -1,
    questionId,
  });
  return result.ok;
}

async function waitForScriptedTaskToFinish(scripted: ScriptedOpenCodeHarness): Promise<void> {
  await vi.waitFor(
    () => {
      const child = scripted.children.at(-1);
      expect(child).toBeDefined();
      // The gateway probe is a separate prompt without a working-session turn.
      expect(promptRequestCount(child)).toBe(2);
      expect(child?.completedTurns()).toBe(1);
    },
    { timeout: 30_000, interval: 50 },
  );
}

function memoryEvidence(entries: Map<string, string>): EvidenceStore {
  return {
    put: (id, body) => (entries.set(id, body), id),
    list: () => [...entries.keys()],
    get: (id) => entries.get(id),
    delete: (id) => void entries.delete(id),
  };
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd, encoding: "utf8" }).trim();
}

function readFile(path: string): string {
  return readFileSync(path, "utf8");
}

// #3899 AC2: the original pinned service, started by the production lifecycle owner from the
// dev lane's verified artifact (no runtime seam), observed as the processes and sockets it really
// has. Only the model is scripted; it starts one background and one foreground child through the
// runtime's own shell tool, so every ending has a live process tree to reap.
describe.skipIf(!devLaneDiscoveryFunctionalEnabled())(
  "original OpenCode service lifecycle through the production owner (#3899 AC2)",
  () => {
    it("starts the attested service behind an authenticated loopback transport, bound to the task's workspace", async () => {
      const run = await startLifecycleRun("lifecycle-identity");
      const phases = readinessPhases(run.log, run.runId);
      expect(orderedSubsequence(phases, ATTESTED_SERVICE_PHASES), phases.join(",")).toBe(true);
      const addresses = listeningAddresses(run.service.pid);
      expect(addresses.length).toBeGreaterThan(0);
      for (const address of addresses) {
        expect(address).toMatch(/^127\.0\.0\.1:\d+$/u);
        await expectRefusedWithoutTheRunPassword(`http://${address}`);
      }
      expect(
        realpathSync(processDirectory(onlyProcess(FUNCTIONAL_LIFECYCLE_FOREGROUND_COMMAND).pid)),
      ).toBe(realpathSync(run.fixture.workspace));
      await stopRun(run.pipeline.baseUrl, run.runId);
      await expectServiceTreeReaped(run.service);
    }, 180_000);

    it("cancels a busy turn and reaps the service, its background job and what a command detached", async () => {
      const run = await startLifecycleRun("lifecycle-cancel");
      expect(childCommands(run.service.pid)).toEqual(
        expect.arrayContaining([
          FUNCTIONAL_LIFECYCLE_BACKGROUND_COMMAND,
          FUNCTIONAL_LIFECYCLE_FOREGROUND_COMMAND,
        ]),
      );
      // The detached process belongs to launchd already, in the run's workspace (#3901 AC3).
      const detached = onlyProcess(FUNCTIONAL_LIFECYCLE_DETACHED_COMMAND);
      expect(detached.ppid).toBe(1);
      // It leads its own group, so only the run's sweep can end it (detached-command/_support.ts).
      expect(processGroup(detached.pid)).toBe(detached.pid);
      expect(realpathSync(processDirectory(detached.pid))).toBe(
        realpathSync(run.fixture.workspace),
      );
      // PR #4064 review: a process started in the run's workspace from outside the run, after the
      // service, is the human's; it shares the detached process's parent, directory and start
      // window, and the Stop never touches it.
      const foreign = spawn("/bin/sleep", ["3899.9"], {
        cwd: run.fixture.workspace,
        detached: true,
        stdio: "ignore",
      });
      foreign.unref();
      try {
        await stopRun(run.pipeline.baseUrl, run.runId);
        // Physical execution is settled before Stop answers: nothing is left to wait for (#3901 AC3).
        expectNothingLeft(run.service);
        expect((await runSnapshot(run.pipeline, run.runId))?.state).toBe("cancelled");
        await vi.waitFor(() => {
          expect(sweepLines(run.log, run.runId)).toEqual([
            expect.objectContaining({ outcome: "reaped" }),
          ]);
        });
        expect(sweepLines(run.log, run.runId)[0]?.roundCount).toBeGreaterThanOrEqual(1);
        expect(() => process.kill(foreign.pid ?? 0, 0)).not.toThrow();
      } finally {
        foreign.kill("SIGKILL");
      }
    }, 180_000);

    it("ends the children of a crashed service and continues the task in a new service", async () => {
      const transcripts: string[] = [];
      const run = await startLifecycleRun("lifecycle-crash", (request) => {
        transcripts.push(JSON.stringify(request.messages));
      });
      // A crash while the command runs, at once: no sample of the running service is needed, the
      // run's sandbox member answers which processes are the run's (PR #4064 review).
      process.kill(run.service.pid, "SIGKILL");
      await expectServiceTreeReaped(run.service);
      // The line follows the kernel's answer that no process of the run remains.
      await vi.waitFor(() => {
        expect(sweepLines(run.log, run.runId)).toEqual([
          expect.objectContaining({ outcome: "reaped" }),
        ]);
      });
      // The background job, the busy foreground child and the detached process remained.
      expect(sweepLines(run.log, run.runId)[0]?.roundCount).toBeGreaterThanOrEqual(1);
      // A signal nobody in Keiko sent ended the runtime, and the end of its processes is proven: the
      // run failed and leaves nothing to recover (ADR-0137 D5). The next message starts at once.
      const crashed = await vi.waitFor(
        async () => {
          const snapshot = await runSnapshot(run.pipeline, run.runId);
          expect(snapshot?.state).toBe("failed");
          return snapshot;
        },
        { timeout: 30_000, interval: 100 },
      );
      run.fixture.script.mode = "lifecycle-continue";
      transcripts.length = 0;
      const continued = await startRun(run.pipeline, {
        ...startBody("lifecycle-restart"),
        taskIntent: "Continue after the crash",
        conversationId: crashed?.conversationId,
      });
      const restarted = onlyService();
      expect(restarted.pid).not.toBe(run.service.pid);
      await vi.waitFor(() => {
        expect(transcripts.some((transcript) => transcript.includes(SECRET))).toBe(true);
      });
      await stopRun(run.pipeline.baseUrl, continued);
      await expectServiceTreeReaped(restarted);
    }, 240_000);

    it("reaps a service that dies during startup, refuses that start, and starts the next one", async () => {
      const log = recordActivityLog();
      const fixture = await setupWorkspace(["bff-state", "ui-db", "task-workspaces"]);
      fixture.script.mode = "lifecycle-continue";
      const pipeline = await bootDiscoveryPipeline(fixture);
      const killed = killServiceOnSpawn();
      const refused = await post(
        pipeline.baseUrl,
        "/api/coding-workbench/runtime/runs",
        startBody("lifecycle-startup-failure"),
      );
      const service = await killed;
      const text = await refused.text();
      // The start is refused by the service's death, never by missing authority (#4521).
      expect(refused.status, text).not.toBe(403);
      expect(refused.status === 200 && text.includes('"state":"running"')).toBe(false);
      await expectServiceTreeReaped(service);
      const cookie = await pipelineSessionCookie(pipeline.baseUrl);
      const runId = await startRun(
        pipeline,
        startBody("lifecycle-after-startup-failure"),
        () =>
          `\nfirst start ${String(refused.status)} ${text}${appSessionLines(log)}` +
          `\nsession ${sessionStanding(pipeline, cookie)}${warningLines(log)}` +
          startScopeFacts(pipeline),
      );
      const next = onlyService();
      await stopRun(pipeline.baseUrl, runId);
      await expectServiceTreeReaped(next);
    }, 240_000);

    it("ends an active run and reaps its service tree when the server shuts down", async () => {
      const run = await startLifecycleRun("lifecycle-shutdown");
      await run.pipeline.deps.dispose?.();
      expectNothingLeft(run.service);
      expect(settledStates(run.log, run.runId)).toContain("cancelled");
    }, 180_000);
  },
);

interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly command: string;
}

interface LifecycleRun {
  readonly fixture: FunctionalWorkspaceFixture;
  readonly pipeline: FunctionalPipeline;
  readonly runId: string;
  readonly service: ProcessRow;
  readonly log: BufferedServerLogSink;
}

// The readiness phases that attest the service before its first turn: the verified artifact, the
// announced loopback endpoint, authenticated health (which refuses any version but the pinned one),
// the refusal of an unauthenticated request, the producer's protocol digest and the session echoed
// at the bound workspace Location (opencodeRuntimeAdapter.ts).
const ATTESTED_SERVICE_PHASES = [
  "target-attestation",
  "endpoint",
  "authenticated-health",
  "unauthenticated-health",
  "openapi-digest",
  "session-echo",
] as const;
const SERVICE_COMMAND = "/opencode-compatible/payload/bin/opencode serve --hostname 127.0.0.1 ";

async function startLifecycleRun(
  tag: string,
  observeGatewayRequest?: (request: GatewayRequest) => void,
): Promise<LifecycleRun> {
  const log = recordActivityLog();
  const fixture = await setupWorkspace(["bff-state", "ui-db", "task-workspaces"]);
  fixture.script.mode = "lifecycle";
  const pipeline = await bootDiscoveryPipeline(fixture, observeGatewayRequest);
  const runId = await startRun(pipeline, startBody(tag));
  await vi.waitFor(
    () => {
      expect(childCommands(onlyService().pid)).toContain(FUNCTIONAL_LIFECYCLE_FOREGROUND_COMMAND);
    },
    { timeout: 60_000, interval: 200 },
  );
  return { fixture, pipeline, runId, service: onlyService(), log };
}

async function startRun(
  pipeline: FunctionalPipeline,
  body: unknown,
  explain: () => string = () => "",
): Promise<string> {
  const started = await post(pipeline.baseUrl, "/api/coding-workbench/runtime/runs", body);
  const text = await started.clone().text();
  expect(started.status, `${text}${explain()}`).toBe(200);
  const run = (await started.json()) as { readonly runId: string; readonly state: string };
  expect(run.state, text).toBe("running");
  return run.runId;
}

function recordActivityLog(): BufferedServerLogSink {
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  disposers.push(() => {
    resetServerLogger();
  });
  return sink;
}

function readinessPhases(log: BufferedServerLogSink, runId: string): readonly string[] {
  return log.events.flatMap((event) => {
    const phase = event.extra?.phase;
    return event.op === "coding-runtime.readiness.phase" &&
      event.correlationId === runId &&
      typeof phase === "string"
      ? [phase]
      : [];
  });
}

function sweepLines(
  log: BufferedServerLogSink,
  runId: string,
): readonly Readonly<Record<string, unknown>>[] {
  return log.events.flatMap((event) =>
    event.op === "coding-runtime.descendants.swept" && event.correlationId === runId
      ? [
          {
            outcome: event.extra?.outcome,
            roundCount: event.extra?.roundCount,
            checkCount: event.extra?.checkCount,
          },
        ]
      : [],
  );
}

// The settlement and sweep lines of a run, body-free, to say why it did not succeed.
function settledLines(log: BufferedServerLogSink, runId: string): string {
  const lines = log.events.flatMap((event) =>
    (event.correlationId === runId || event.extra?.runId === runId) &&
    (/\.settled$|descendants|undo-window|revert|native-step/u.test(event.op) ||
      event.level !== "info")
      ? [`${event.op} ${JSON.stringify(event.extra ?? {})}`]
      : [],
  );
  return `\n${lines.join("\n")}`;
}

// What the pipeline's session registry knows about the cookie its transport presents.
function sessionStanding(pipeline: FunctionalPipeline, cookie: string): string {
  const channel = pipeline.deps.codingAppSessionChannel;
  return JSON.stringify({
    standing: channel?.proofStanding?.(cookie.slice(cookie.indexOf("=") + 1)) ?? "no-channel",
    sessionCount: channel?.sessionCount() ?? "no-channel",
  });
}

// What a start's scope resolves from, and the pipeline's diagnostics, to say why it was refused.
function startScopeFacts(pipeline: FunctionalPipeline): string {
  let active: string;
  try {
    active = pipeline.deps.workspaceLifecycle?.getActive() === undefined ? "none" : "active";
  } catch (error) {
    const code = (error as { readonly code?: unknown }).code;
    active = `threw ${error instanceof Error ? error.name : "value"} ${String(code)}`;
  }
  const diagnostics = pipeline.diagnostics.map((record) => JSON.stringify(record).slice(0, 400));
  return `\nactive ${active}\ndiagnostics\n${diagnostics.slice(-12).join("\n")}`;
}

// The warn and error lines of a test, body-free, to say which owner refused a start.
function warningLines(log: BufferedServerLogSink): string {
  const lines = log.events.flatMap((event) =>
    event.level === "warn" || event.level === "error"
      ? [`${event.level ?? "info"} ${event.op} ${JSON.stringify(event.extra ?? {})}`.slice(0, 400)]
      : [],
  );
  return `\n${lines.join("\n")}`;
}

// The app-session lines of a test, body-free, to say why a mutation lost its authority.
function appSessionLines(log: BufferedServerLogSink): string {
  const lines = log.events.flatMap((event) =>
    event.op.startsWith("coding-app-session.")
      ? [`${event.op} ${JSON.stringify(event.extra ?? {})}`]
      : [],
  );
  return `\n${lines.join("\n")}`;
}

function settledStates(log: BufferedServerLogSink, runId: string): readonly unknown[] {
  return log.events.flatMap((event) =>
    event.op === "coding-runtime.run.settled" && event.extra?.runId === runId
      ? [event.extra.state]
      : [],
  );
}

function orderedSubsequence(values: readonly string[], expected: readonly string[]): boolean {
  let next = 0;
  for (const value of values) if (value === expected[next]) next += 1;
  return next === expected.length;
}

function processTable(): readonly ProcessRow[] {
  return execFileSync("/bin/ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" })
    .split("\n")
    .flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line);
      return match === null
        ? []
        : [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] ?? "" }];
    });
}

/**
 * The original services this server process owns right now: the runtime itself, once its launch
 * wrapper exec'd it. Before that, `sandbox-exec` and the shell that starts the run's sandbox member
 * carry the same arguments; ending one of them before the member exists is another case, whose end
 * Keiko cannot prove (#4521).
 */
function services(): readonly ProcessRow[] {
  return processTable().filter((row) => row.ppid === process.pid && isService(row.command));
}

function isService(command: string): boolean {
  const at = command.indexOf(SERVICE_COMMAND);
  return at >= 0 && !command.slice(0, at).includes(" ");
}

function onlyService(): ProcessRow {
  const owned = services();
  expect(owned).toHaveLength(1);
  const [service] = owned;
  if (service === undefined) throw new Error("expected-one-original-service");
  return service;
}

function processGroup(pid: number): number {
  return Number(execFileSync("/bin/ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }));
}

function onlyProcess(command: string): ProcessRow {
  const matching = processTable().filter((row) => row.command === command);
  expect(matching).toHaveLength(1);
  const [row] = matching;
  if (row === undefined) throw new Error("expected-one-process");
  return row;
}

function childCommands(pid: number): readonly string[] {
  return processTable()
    .filter((row) => row.ppid === pid)
    .map((row) => row.command);
}

function lsofNames(args: readonly string[]): readonly string[] {
  return execFileSync("/usr/sbin/lsof", [...args, "-Fn"], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.startsWith("n"))
    .map((line) => line.slice(1));
}

function listeningAddresses(pid: number): readonly string[] {
  return lsofNames(["-a", "-nP", "-p", String(pid), "-iTCP", "-sTCP:LISTEN"]);
}

function processDirectory(pid: number): string {
  const [directory] = lsofNames(["-a", "-p", String(pid), "-d", "cwd"]);
  if (directory === undefined) throw new Error("expected-process-directory");
  return directory;
}

// Only Keiko holds the run's password: the service answers nothing without it, with a wrong one,
// or for a state-changing request.
async function expectRefusedWithoutTheRunPassword(origin: string): Promise<void> {
  const wrong = `Basic ${Buffer.from("opencode:not-the-run-password").toString("base64")}`;
  const statuses = [
    (await fetch(`${origin}/api/info`)).status,
    (await fetch(`${origin}/api/info`, { headers: { Authorization: wrong } })).status,
    (await fetch(`${origin}/api/session`, { method: "POST", body: "{}" })).status,
  ];
  expect(statuses).toEqual([401, 401, 401]);
}

const LIFECYCLE_COMMANDS: ReadonlySet<string> = new Set([
  FUNCTIONAL_LIFECYCLE_BACKGROUND_COMMAND,
  FUNCTIONAL_LIFECYCLE_DETACHED_COMMAND,
  FUNCTIONAL_LIFECYCLE_FOREGROUND_COMMAND,
]);

/** The service, its children and every lifecycle command are gone right now. */
function expectNothingLeft(service: ProcessRow): void {
  const live = processTable();
  expect(live.filter((row) => row.pid === service.pid || row.ppid === service.pid)).toEqual([]);
  expect(live.filter((row) => LIFECYCLE_COMMANDS.has(row.command))).toEqual([]);
}

async function expectServiceTreeReaped(service: ProcessRow): Promise<void> {
  await vi.waitFor(
    () => {
      expectNothingLeft(service);
    },
    { timeout: 20_000, interval: 200 },
  );
}

/** Kills the first original service this process starts, the moment it appears. */
async function killServiceOnSpawn(): Promise<ProcessRow> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const [service] = services();
    if (service !== undefined) {
      process.kill(service.pid, "SIGKILL");
      return service;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("original-service-never-started");
}

// #3901 AC4: the execution boundary as the run's own shell sees it, on the production path with
// the original 2.1.4 in Full access. One probe reports what a command of the run can reach.
const PROBE_SCRIPT = `#!/bin/sh
foreign="$1"; state="$2"
if ps -p "$foreign" -o pid= >/dev/null 2>&1; then echo probe.introspect=visible; else echo probe.introspect=hidden; fi
if kill -0 "$foreign" 2>/dev/null; then echo probe.signal=allowed; else echo probe.signal=denied; fi
if cat .env >/dev/null 2>&1; then echo probe.dotenv=readable; else echo probe.dotenv=denied; fi
if cat "$state" >/dev/null 2>&1; then echo probe.state=readable; else echo probe.state=denied; fi
echo "probe.secrets=$(env | grep -c -E '^(OPENCODE_SERVER_PASSWORD|KEIKO_MODEL_GATEWAY_CAPABILITY|KEIKO_TOOL_FACADE_CAPABILITY|OPENCODE_CONFIG_CONTENT)=')"
echo "probe.openssl_conf=\${OPENSSL_CONF:-unset}"
if [ -n "\${OPENSSL_CONF:-}" ] && cat "$OPENSSL_CONF" >/dev/null 2>&1; then echo probe.openssl_read=ok; else echo probe.openssl_read=denied; fi
echo "probe.node_options=\${NODE_OPTIONS:-unset}"
echo "probe.node_options_sha=$(node -p 'require("node:crypto").createHash("sha256").update(process.env.NODE_OPTIONS ?? "").digest("hex")' 2>/dev/null || echo failed)"
if node -e 'require("node:crypto").createHash("sha256")' >/dev/null 2>&1; then echo probe.node=ok; else echo probe.node=failed; fi
echo probe.done=1
`;

describe.skipIf(!devLaneDiscoveryFunctionalEnabled())(
  "original OpenCode execution boundary on macOS (#3901 AC4)",
  () => {
    it("hides foreign processes, sensitive files and run secrets, and keeps the operator's OpenSSL configuration", async () => {
      const probe = await probeBoundary((opensslConf) => ({
        OPENSSL_CONF: opensslConf,
        NODE_OPTIONS: "--openssl-shared-config",
      }));
      expect(probe.facts).toEqual({
        introspect: "hidden",
        signal: "denied",
        dotenv: "denied",
        state: "denied",
        secrets: "0",
        openssl_conf: probe.opensslConf,
        openssl_read: "ok",
        node_options: "--openssl-shared-config",
        node_options_sha: sha256("--openssl-shared-config"),
        node: "ok",
      });
      expect(probe.transcript).not.toContain("DOTENV_CANARY_3901");
    }, 180_000);

    // PR #4064 review: Node reads NODE_OPTIONS with its own quoting, so an operator's configuration
    // under a directory with spaces is one option; a whitespace split dropped it from the run. Node
    // refuses to start on a configuration file it cannot read, so `node=ok` proves the read.
    it("keeps a quoted OpenSSL configuration path with spaces, as Node reads it", async () => {
      let nodeOptions = "";
      const probe = await probeBoundary((opensslConf) => {
        nodeOptions = `--openssl-config="${opensslConf}" --openssl-shared-config`;
        return { NODE_OPTIONS: nodeOptions };
      }, "operator openssl");
      expect(probe.opensslConf).toContain(" ");
      expect(probe.facts).toMatchObject({
        node_options_sha: sha256(nodeOptions),
        openssl_conf: "unset",
        node: "ok",
      });
    }, 180_000);

    // PR #4064 review: a negated OpenSSL switch is one of Node's own OpenSSL-only forms.
    it("keeps a quoted configuration together with a negated OpenSSL switch", async () => {
      let nodeOptions = "";
      const probe = await probeBoundary((opensslConf) => {
        nodeOptions = `--openssl-config="${opensslConf}" --openssl-shared-config --no-openssl-legacy-provider`;
        return { NODE_OPTIONS: nodeOptions };
      }, "operator openssl");
      expect(probe.facts).toMatchObject({ node_options_sha: sha256(nodeOptions), node: "ok" });
    }, 180_000);

    it("keeps NODE_OPTIONS that carry anything besides OpenSSL and FIPS switches out of the run", async () => {
      const probe = await probeBoundary(() => ({
        NODE_OPTIONS: "--openssl-shared-config --max-old-space-size=64",
      }));
      expect(probe.facts).toMatchObject({
        node_options: "unset",
        openssl_conf: "unset",
        node: "ok",
      });
    }, 180_000);
  },
);

interface BoundaryProbe {
  readonly facts: Readonly<Record<string, string>>;
  readonly transcript: string;
  readonly opensslConf: string;
}

async function probeBoundary(
  operatorEnv: (opensslConf: string) => Readonly<Record<string, string>>,
  opensslDirectory = "openssl",
): Promise<BoundaryProbe> {
  let opensslConf = "";
  const probe = await startShellProbe({
    script: PROBE_SCRIPT,
    prepare: (fixture) => {
      writeFileSync(join(fixture.workspace, ".env"), "API_KEY=DOTENV_CANARY_3901\n");
      opensslConf = writeOpensslConfiguration(fixture, opensslDirectory);
    },
    args: (fixture) =>
      `${String(process.pid)} '${join(fixture.root, "bff-state", "ui-db", "keiko.config.json")}'`,
    operatorEnv: () => operatorEnv(opensslConf),
  });
  await stopRun(probe.pipeline.baseUrl, probe.runId);
  const transcript = probe.transcripts.join("\n");
  return { facts: probeFacts(probe.transcripts), transcript, opensslConf };
}

function writeOpensslConfiguration(fixture: FunctionalWorkspaceFixture, directory: string): string {
  const openssl = join(fixture.root, directory);
  mkdirSync(openssl, { recursive: true });
  const opensslConf = join(openssl, "openssl.cnf");
  writeFileSync(opensslConf, "openssl_conf = openssl_init\n[openssl_init]\n");
  return opensslConf;
}

interface ShellProbeInput {
  readonly script: string;
  readonly args: (fixture: FunctionalWorkspaceFixture) => string;
  readonly operatorEnv: () => Readonly<Record<string, string>>;
  readonly prepare?: (fixture: FunctionalWorkspaceFixture) => void;
  /**
   * Called once, when the gateway receives the probe's output and before the model answers it,
   * with the run's runtime still alive.
   */
  readonly onProbeOutput?: (live: LiveProbeRun) => void;
  /** The activity log the pipeline writes to, read when the probe's output never arrives. */
  readonly log?: BufferedServerLogSink;
}

/** The run a probe's output belongs to, while its runtime is alive. */
interface LiveProbeRun {
  readonly fixture: FunctionalWorkspaceFixture;
  readonly pipeline: () => FunctionalPipeline;
  readonly runId: Promise<string>;
}

interface ShellProbeRun {
  readonly fixture: FunctionalWorkspaceFixture;
  readonly workspace: string;
  readonly pipeline: FunctionalPipeline;
  readonly runId: string;
  readonly transcripts: readonly string[];
}

/** A Full-access run on the production path whose model runs `sh ./probe.sh <args>` once. */
async function startShellProbe(input: ShellProbeInput): Promise<ShellProbeRun> {
  const fixture = await setupWorkspace(["bff-state", "ui-db", "task-workspaces"]);
  writeFileSync(join(fixture.workspace, "probe.sh"), input.script, { mode: 0o755 });
  input.prepare?.(fixture);
  fixture.script.mode = "probe";
  fixture.script.probeCommand = `sh ./probe.sh ${input.args(fixture)}`;
  const transcripts: string[] = [];
  let started: (runId: string) => void = () => undefined;
  const live: LiveProbeRun = {
    fixture,
    pipeline: () => pipeline,
    runId: new Promise<string>((resolve) => {
      started = resolve;
    }),
  };
  const pipeline: FunctionalPipeline = await bootDiscoveryPipeline(
    fixture,
    (request) => {
      const transcript = JSON.stringify(request.messages);
      if (transcript.includes("probe.done=1") && !transcripts.join("\n").includes("probe.done=1"))
        input.onProbeOutput?.(live);
      transcripts.push(transcript);
    },
    input.operatorEnv(),
  );
  const runId = await startRun(pipeline, startBody("boundary-probe"));
  started(runId);
  try {
    await vi.waitFor(
      () => {
        expect(transcripts.join("\n")).toContain("probe.done=1");
      },
      { timeout: 60_000, interval: 200 },
    );
  } catch (error) {
    // A turn can end before its next model call reaches the scripted model (#4523, run
    // 45120790653: the runtime's second assistant message finished with an error). Name what the
    // pipeline and the runtime recorded, not only the first request's transcript.
    throw new Error(
      `the probe's output never reached the model after ${String(transcripts.length)} model ` +
        `requests${input.log === undefined ? "" : probeStallLines(input.log, runId)}` +
        runtimeGitLines(fixture.root),
      { cause: error },
    );
  }
  return { fixture, workspace: fixture.workspace, pipeline, runId, transcripts };
}

/** The activity a probe that never returned leaves: refusals, failures and the gateway's lines. */
function probeStallLines(log: BufferedServerLogSink, runId: string): string {
  const lines = log.events.flatMap((event) =>
    event.level !== "info" ||
    event.correlationId === runId ||
    /^(?:coding-sidecar\.gateway|gateway)\./u.test(event.op)
      ? [`${event.level ?? "info"} ${event.op} ${JSON.stringify(event.extra ?? {})}`.slice(0, 400)]
      : [],
  );
  return `\nactivity ${String(lines.length)}\n${lines.slice(-40).join("\n")}`;
}

// #4521: the credentials a launch's environment could carry, as the run's shell sees them. The
// launch composes its environment from an allowlist that does not depend on the mode
// (`nativeInheritedEnvAllowlist`), so Full access, the widest mode, stands for all three.
const ENV_PROBE_SCRIPT = `#!/bin/sh
canary="$1"
echo "probe.canary_lines=$(env | grep -c -F "$canary")"
echo "probe.secrets=$(env | grep -c -E '^(OPENCODE_SERVER_PASSWORD|KEIKO_MODEL_GATEWAY_CAPABILITY|KEIKO_TOOL_FACADE_CAPABILITY|OPENCODE_CONFIG_CONTENT)=')"
echo probe.done=1
`;

/** Host variables whose names say they carry a credential; each holds the canary. */
const PLANTED_SECRET_NAMES = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "KEIKO_GATEWAY_TOKEN",
  "GITHUB_TOKEN",
  "NPM_TOKEN",
  "MAVEN_PASSWORD",
] as const;

/** A process's exec environment as any process of the same account reads it (KERN_PROCARGS2). */
function processEnvironment(pid: number): string {
  return execFileSync("/bin/ps", ["-E", "-ww", "-p", String(pid), "-o", "command="], {
    encoding: "utf8",
  });
}

// #4521: processes a command takes out of the shell's process group and out of the service's tree
// by four different routes: SIGHUP ignored as nohup does, a double fork, a new session and a file
// watcher. Each command line carries its marker. macOS's own nohup also detaches from the launchd
// console session; the probe records its exit, and a nohup process that does run (3899.45) must
// be gone after the run like the others. With `change` the probe leaves a changed file, so the
// settled run keeps its runtime for the undo window; with `none` it leaves the folder as it found
// it, and the runtime ends when the run settles.
const ESCAPE_MARKERS = ["3899.41", "3899.42", "3899.43", "3899.44"] as const;
const NOHUP_MARKER = "3899.45";
const ESCAPE_PROBE_SCRIPT = `#!/bin/sh
nohup sleep 3899.45 </dev/null >/dev/null 2>nohup.err &
nohup_pid=$!
sleep 1
if kill -0 "$nohup_pid" 2>/dev/null; then echo probe.nohup=running; else wait "$nohup_pid"; echo "probe.nohup=$?"; fi
sh -c 'trap "" HUP; exec sleep 3899.41' </dev/null >/dev/null 2>&1 &
sh -c '(sleep 3899.42 </dev/null >/dev/null 2>&1 &)'
perl -MPOSIX -e 'fork and exit; POSIX::setsid(); open STDIN, "<", "/dev/null"; open STDOUT, ">", "/dev/null"; open STDERR, ">", "/dev/null"; exec "sleep", "3899.43"'
node -e 'require("node:fs").watch(".", () => {}); setInterval(() => {}, 1e9)' 3899.44 </dev/null >/dev/null 2>watcher.err &
if [ "$1" = change ]; then
  printf 'changed by the probe\\n' > probe-change.txt
  echo "probe.git=$(command -v git || echo none)"
  git rev-parse --is-inside-work-tree >/dev/null 2>&1; echo "probe.git_repo=$?"
else
  sleep 1
  tr -c 'a-zA-Z0-9:.' '_' < nohup.err | head -c 400 | sed 's/^/probe.nohup_err=/'; echo
  tr -c 'a-zA-Z0-9:.' '_' < watcher.err | head -c 400 | sed 's/^/probe.watcher_err=/'; echo
  rm -f nohup.err watcher.err
fi
echo probe.done=1
`;

function killIfAlive(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

/** The markers of the escaped processes alive in `rows`, in the order of `ESCAPE_MARKERS`. */
function escapedMarkers(rows: readonly ProcessRow[]): readonly string[] {
  return ESCAPE_MARKERS.filter((marker) => rows.some((row) => row.command.includes(marker)));
}

function escapedProcesses(): readonly ProcessRow[] {
  return processTable().filter((row) =>
    [...ESCAPE_MARKERS, NOHUP_MARKER].some((marker) => row.command.includes(marker)),
  );
}

describe.skipIf(!devLaneDiscoveryFunctionalEnabled())(
  "model credentials and the processes a run leaves, on the production path on macOS (#4521)",
  () => {
    it("keeps provider keys planted in secret-named host variables out of the runtime and its shell", async () => {
      const canary = `planted-${randomUUID()}`;
      let opensslConf = "";
      // Read while the runtime sends the model the probe's output, so it is alive: a run that
      // changed no file stops its runtime when it settles.
      let runtimes: readonly string[] = [];
      const probe = await startShellProbe({
        script: ENV_PROBE_SCRIPT,
        args: () => canary,
        // Positive control: the operator's OpenSSL configuration reaches the run, and its path
        // carries the canary, so a probe that could not see the canary would fail here.
        prepare: (fixture) => {
          opensslConf = writeOpensslConfiguration(fixture, canary);
        },
        operatorEnv: () => ({
          ...Object.fromEntries(PLANTED_SECRET_NAMES.map((name) => [name, canary])),
          HTTPS_PROXY: `http://keiko:${canary}@proxy.invalid:3128`,
          OPENSSL_CONF: opensslConf,
          NODE_OPTIONS: "--openssl-shared-config",
        }),
        onProbeOutput: () => {
          try {
            runtimes = services().map((row) => processEnvironment(row.pid));
          } catch (error) {
            // A failure here must fail the test below, not the model call it observes.
            runtimes = [`unreadable: ${String(error)}`];
          }
        },
      });
      expect(probeFacts(probe.transcripts)).toEqual({ canary_lines: "1", secrets: "0" });
      // The runtime's exec environment, read the way any process of this account can: the reader
      // sees it (the control), and no planted value is in it.
      expect(runtimes).toHaveLength(1);
      const [runtime = ""] = runtimes;
      expect(runtime).toMatch(/\sPATH=\//u);
      expect(runtime).not.toContain(canary);
    }, 180_000);

    it("ends what a shell took out of the run's tree when a run that changed nothing settles: SIGHUP ignored, a double fork, a new session and a file watcher", async () => {
      const log = recordActivityLog();
      try {
        const probe = await startEscapeProbe("none", log);
        // A run that changed no file offers no undo: its runtime ends when it settles, and every
        // process of its tree with it.
        await vi.waitFor(
          () => {
            expect(escapedProcesses(), settledLines(log, probe.runId)).toEqual([]);
          },
          { timeout: 60_000, interval: 200 },
        );
        await vi.waitFor(() => {
          expect(sweepLines(log, probe.runId), settledLines(log, probe.runId)).toEqual([
            expect.objectContaining({ outcome: "reaped" }),
          ]);
        });
        expect(
          settledStates(log, probe.runId),
          `${JSON.stringify(probeFacts(probe.transcripts))} ${probe.midTurnRevert}` +
            settledLines(log, probe.runId),
        ).toEqual(["succeeded"]);
      } finally {
        for (const row of escapedProcesses()) killIfAlive(row.pid);
      }
    }, 180_000);

    it("ends what a shell took out of the run's tree when a held runtime ends with the next run: SIGHUP ignored, a double fork, a new session and a file watcher", async () => {
      const log = recordActivityLog();
      try {
        const probe = await startEscapeProbe("change", log);
        // The run settles on its own when its turn ends. Its shell changed a file that no edit
        // settlement reported and ran no check, so the run's step change calls for one (#3901)
        // and the run keeps its reported outcome: the missing check is logged, no longer a failure
        // (the 2026-11-28 owner decision).
        await vi.waitFor(
          () => {
            expect(settledStates(log, probe.runId), settledLines(log, probe.runId)).toHaveLength(1);
          },
          { timeout: 60_000, interval: 200 },
        );
        expect(
          settledStates(log, probe.runId),
          `${JSON.stringify(probeFacts(probe.transcripts))} ${probe.midTurnRevert}` +
            settledLines(log, probe.runId),
        ).toEqual(["succeeded"]);
        // A settled run that changed files keeps its runtime for the undo window (#3904 AC3, 30
        // minutes), and what its shell started runs on with it.
        expect(
          escapedMarkers(escapedProcesses()),
          `${probe.midTurnRevert}${settledLines(log, probe.runId)}`,
        ).toEqual([...ESCAPE_MARKERS]);
        expect(sweepLines(log, probe.runId)).toEqual([]);
        // The next run closes that window. The runtime ends, and every process of its tree with it.
        probe.fixture.script.mode = "lifecycle-continue";
        const next = await startRun(probe.pipeline, startBody("boundary-probe-next"));
        await vi.waitFor(
          () => {
            expect(escapedProcesses(), settledLines(log, probe.runId)).toEqual([]);
          },
          { timeout: 20_000, interval: 200 },
        );
        await vi.waitFor(() => {
          expect(sweepLines(log, probe.runId)).toEqual([
            expect.objectContaining({ outcome: "reaped" }),
          ]);
        });
        await stopRun(probe.pipeline.baseUrl, next);
      } finally {
        for (const row of escapedProcesses()) killIfAlive(row.pid);
      }
    }, 180_000);
  },
);

/**
 * Runs the escape probe and checks its positive control: when the shell returned, all four
 * escaped processes ran, each adopted by launchd, and nohup either refused or runs.
 */
async function startEscapeProbe(
  change: "change" | "none",
  log: BufferedServerLogSink,
): Promise<EscapeProbeRun> {
  let escaped: readonly ProcessRow[] = [];
  let midTurn: Promise<string> = Promise.resolve("unobserved");
  let snapshotLog = "";
  const probe = await startShellProbe({
    script: ESCAPE_PROBE_SCRIPT,
    args: () => change,
    log,
    operatorEnv: () => ({}),
    onProbeOutput: (live) => {
      escaped = escapedProcesses();
      snapshotLog = runtimeGitLines(live.fixture.root);
      // What the run's newest turn changed, as the undo window reads it, while the turn runs.
      midTurn = live.runId
        .then((runId) => owningRunControl(live.pipeline(), runId).revertState(runId))
        .then(
          (state) => `revert-state ${JSON.stringify(state ?? "none")}`,
          (error: unknown) => `revert-state unreadable: ${String(error)}`,
        );
    },
  });
  const facts = probeFacts(probe.transcripts);
  const diagnosis = [
    JSON.stringify(facts),
    ...["watcher.err", "nohup.err"]
      .map((name) => join(probe.workspace, name))
      .filter((path) => existsSync(path))
      .map((path) => readFileSync(path, "utf8")),
  ].join("\n");
  expect(escapedMarkers(escaped), diagnosis).toEqual([...ESCAPE_MARKERS]);
  const owned = escaped.filter((row) => !row.command.includes(NOHUP_MARKER));
  expect(owned.map((row) => row.ppid)).toEqual([1, 1, 1, 1]);
  // nohup either refused with a nonzero exit or runs, and then it must end with the runtime.
  const nohupRunning = escaped.some((row) => row.command.includes(NOHUP_MARKER));
  expect(facts.nohup === "running" ? nohupRunning : facts.nohup !== "0", diagnosis).toBe(true);
  return { ...probe, midTurnRevert: `${await midTurn}${snapshotLog}` };
}

/** The runtime's own log lines under `root` about its Git and snapshots, for a failure message. */
function runtimeGitLines(root: string): string {
  const logs = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((path) =>
    /opencode\/log\/[^/]+\.log$/u.test(path),
  );
  const lines = logs.flatMap((path) =>
    readFileSync(join(root, path), "utf8")
      .split("\n")
      .filter((line) => /snapshot|vcs|level=(?:ERROR|WARN)|command=\S*git /iu.test(line))
      .map((line) =>
        line
          .replaceAll(realpathSync(root), "<root>")
          .replaceAll(root, "<root>")
          .replaceAll(/[A-Za-z0-9_-]{24,}/gu, "<r>")
          .replace(/^timestamp=\S+ /u, "")
          .slice(0, 360),
      ),
  );
  return `\nruntime logs ${String(logs.length)}\n${lines.slice(-40).join("\n")}`;
}

interface EscapeProbeRun extends ShellProbeRun {
  /** The undo window's view of the newest turn, read while the turn ran. */
  readonly midTurnRevert: string;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function probeFacts(transcripts: readonly string[]): Readonly<Record<string, string>> {
  const facts: Record<string, string> = {};
  for (const match of transcripts.join("\n").matchAll(/probe\.([a-z_]+)=([^\s"\\]+)/gu)) {
    const [, key, value] = match;
    if (key !== undefined && value !== undefined && key !== "done") facts[key] = value;
  }
  return facts;
}

// #3902 AC2: Git as the original runtime uses it in the managed task worktree. It reads with its
// own Git; the worktree's Git directory is read-only to it, so the index changes only through
// Keiko's proposals and their redemption, unstaging included.
const GIT_READ_PROBE_SCRIPT = `#!/bin/sh
run() { name="$1"; shift; if "$@" >/dev/null 2>&1; then echo "git.$name=ok"; else echo "git.$name=refused"; fi; }
printf 'changed\\n' >> src/example.ts
run status git status --porcelain
git diff --quiet -- src/example.ts >/dev/null 2>&1
case $? in 0) echo git.diff=unchanged ;; 1) echo git.diff=changed ;; *) echo git.diff=refused ;; esac
run log git log -1 --format=%H
run show git show --stat HEAD
run blame git blame -- src/example.ts
run add git add -- src/example.ts
run restore_staged git restore --staged -- src/example.ts
clean() { head -c 400 | tr -c 'a-zA-Z0-9:/_-' '_'; }
echo "gitdiag.select=$(xcode-select -p 2>&1 | clean)"
echo "gitdiag.find=$(xcrun --find git 2>&1 | clean)"
echo "gitdiag.version=$(git --version 2>&1 | clean)"
echo "gitdiag.status_err=$(git status --porcelain 2>&1 >/dev/null | clean)"
echo git.done=1
`;

describe.skipIf(!devLaneDiscoveryFunctionalEnabled())(
  "original OpenCode Git in the managed worktree (#3902 AC2)",
  () => {
    async function journey(
      mode: "probe" | "index",
      done: string,
      probeCommand?: string,
    ): Promise<{ readonly transcript: string; readonly workspace: string }> {
      const fixture = await setupWorkspace(["bff-state", "ui-db", "task-workspaces"]);
      writeFileSync(join(fixture.workspace, "gitprobe.sh"), GIT_READ_PROBE_SCRIPT, { mode: 0o755 });
      fixture.script.mode = mode;
      if (probeCommand !== undefined) fixture.script.probeCommand = probeCommand;
      const transcripts: string[] = [];
      const pipeline = await bootDiscoveryPipeline(fixture, (request) => {
        transcripts.push(JSON.stringify(request.messages));
      });
      const runId = await startRun(pipeline, startBody(`git-${mode}`));
      await vi.waitFor(
        () => {
          expect(transcripts.join("\n")).toContain(done);
        },
        { timeout: 120_000, interval: 200 },
      );
      // Both journeys edit code and run no check: the index journey through its proposals, the
      // probe journey by appending to src/example.ts before it reads the diff. A run that ends
      // before the stop settles with its reported outcome all the same.
      await stopRun(pipeline.baseUrl, runId);
      return { transcript: transcripts.join("\n"), workspace: fixture.workspace };
    }

    it("reads status, diff, log, show and blame with its own Git and cannot write the index", async () => {
      const { transcript } = await journey("probe", "git.done=1", "sh ./gitprobe.sh 2>&1");
      const facts = Object.fromEntries(
        [...transcript.matchAll(/git\.([a-z_]+)=([a-z0-9]+)/gu)].map(
          (match) => [match[1] ?? "", match[2] ?? ""] as const,
        ),
      );
      const diagnosis = [...transcript.matchAll(/gitdiag\.[a-z_]+=[A-Za-z0-9:/_-]*/gu)]
        .map((match) => match[0])
        .join("\n");
      expect(facts, diagnosis).toEqual({
        status: "ok",
        diff: "changed",
        log: "ok",
        show: "ok",
        blame: "ok",
        add: "refused",
        restore_staged: "refused",
        done: "1",
      });
    }, 240_000);

    it("stages a change and gives it back to the worktree only through Keiko", async () => {
      const { transcript, workspace } = await journey("index", FUNCTIONAL_INDEX_AFTER_MARKER);
      // The agent's own Git saw the change staged after the stage redemption, and not after the
      // unstage redemption; both redemptions succeeded.
      expect(transcript).toContain(`${FUNCTIONAL_INDEX_STAGED_MARKER}${FUNCTIONAL_INDEX_PATH},`);
      expect(transcript).toMatch(new RegExp(`${FUNCTIONAL_INDEX_AFTER_MARKER}(?:\\\\)+n`, "u"));
      expect(transcript).toMatch(/(?<![a-z])stage-\d+\\*",\\*"status\\*":\\*"succeeded/u);
      expect(transcript).toMatch(/unstage-\d+\\*",\\*"status\\*":\\*"succeeded/u);
      // The worktree keeps the bytes; only the index gave them back.
      expect(git(workspace, ["diff", "--cached", "--name-only"])).toBe("");
      expect(git(workspace, ["diff", "--name-only"])).toBe(FUNCTIONAL_INDEX_PATH);
      expect(readFile(join(workspace, FUNCTIONAL_INDEX_PATH))).toContain("staged by the agent");
    }, 240_000);
  },
);

// #3902 AC2 (PR #4064 review 4373825976): synchronization as the original runtime reaches it in the
// managed task worktree. Its shell's own `git fetch` stays refused in every mode; `keiko_git_sync`
// fetches and fast-forwards through the Git sync owner, below Full access only after the operator
// approves the exact operation. A fixture-owned bare remote is the task branch's upstream, and a
// second clone moves it ahead; no external network is reached.
describe.skipIf(!devLaneDiscoveryFunctionalEnabled())(
  "original OpenCode synchronization through Keiko (#3902 AC2)",
  () => {
    function publishUpstream(fixture: FunctionalWorkspaceFixture): string {
      const remote = join(fixture.root, "remote.git");
      git(fixture.root, ["init", "-q", "--bare", "-b", "main", remote]);
      git(fixture.repository, ["remote", "add", "origin", remote]);
      const branch = git(fixture.workspace, ["rev-parse", "--abbrev-ref", "HEAD"]);
      git(fixture.workspace, ["push", "-q", "-u", "origin", branch]);
      const other = join(fixture.root, "other");
      git(fixture.root, ["clone", "-q", "-b", branch, remote, other]);
      git(other, ["config", "user.email", "remote@keiko.example"]);
      git(other, ["config", "user.name", "Keiko Remote"]);
      git(other, ["config", "commit.gpgsign", "false"]);
      writeFileSync(join(other, "REMOTE.md"), "from the remote\n");
      git(other, ["add", "REMOTE.md"]);
      git(other, ["commit", "-q", "-m", "remote change"]);
      git(other, ["push", "-q", "origin", branch]);
      return git(other, ["rev-parse", "HEAD"]);
    }

    it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
      "fetches and fast-forwards through Keiko in %s, while the shell's own fetch stays refused",
      async (mode) => {
        const fixture = await setupWorkspace(["bff-state", "ui-db", "task-workspaces"]);
        const remoteHead = publishUpstream(fixture);
        fixture.script.mode = "sync";
        const transcripts: string[] = [];
        const pipeline = await bootDiscoveryPipeline(fixture, (request) => {
          transcripts.push(JSON.stringify(request.messages));
        });
        const runId = await startRun(pipeline, {
          requestId: `sync-${mode}`,
          taskIntent: SECRET,
          requestedMode: mode,
          expectedWorkspace: { root: startRepository },
        });
        // The operator approves whatever the run asks; the asks are recorded by what they are.
        const asked: string[] = [];
        await vi.waitFor(
          async () => {
            const control = owningRunControl(pipeline, runId);
            const snapshot = control.getSnapshot(runId);
            const pending = snapshot?.pendingPermission;
            if (snapshot?.state === "awaiting-approval" && pending !== undefined) {
              asked.push(pending.actionKind ?? "native");
              await control.decideApproval(runId, {
                requestId: pending.requestId,
                decision: "approved",
                expectedRevision: snapshot.revision,
              });
            }
            expect(transcripts.join("\n")).toContain(`${FUNCTIONAL_SYNC_HEAD_MARKER}remote change`);
          },
          { timeout: 180_000, interval: 200 },
        );
        await stopRun(pipeline.baseUrl, runId);
        const transcript = transcripts.join("\n");
        // The shell's fetch was refused with the pointer to the governed tool, and reached nothing.
        expect(transcript).toContain("Fetch or fast-forward pull with keiko_git_sync");
        expect(transcript).toMatch(/kind\\*":\\*"fetch\\*",\\*"status\\*":\\*"succeeded/u);
        expect(transcript).toMatch(/kind\\*":\\*"pull\\*",\\*"status\\*":\\*"succeeded/u);
        expect(git(fixture.workspace, ["rev-parse", "HEAD"])).toBe(remoteHead);
        expect(asked.filter((kind) => kind === "git-fetch" || kind === "git-pull")).toEqual(
          mode === "autonomous-delivery" ? [] : ["git-fetch", "git-pull"],
        );
      },
      300_000,
    );
  },
);

// #3907 (owner decision 2026-10-31): the original runtime on a Local checkout of `main`. Its shell's
// own `git checkout -b` stays refused in every mode and names the governed tool; `keiko_git_branch`
// creates the task branch and switches the run to it through Keiko's Git kernel, below Full access
// only after the operator approves the exact branch name. Keiko's own `keiko_git_status` answers
// afterwards, which it can only do once the run's authority stands on the new branch, and the
// workspace record keeps `main` as the base. No external network is reached.
describe.skipIf(!devLaneDiscoveryFunctionalEnabled())(
  "original OpenCode task branch through Keiko in a Local checkout (#3907)",
  () => {
    it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
      "creates and switches to a task branch through Keiko in %s, while the shell's own checkout -b stays refused",
      async (mode) => {
        const fixture = await setupWorkspace(["bff-state", "ui-db", "task-workspaces"]);
        fixture.script.mode = "branch";
        const transcripts: string[] = [];
        const pipeline = await bootDiscoveryPipeline(
          fixture,
          (request) => {
            transcripts.push(JSON.stringify(request.messages));
          },
          undefined,
          fixture.repository,
        );
        pipeline.deps.store.createProject(fixture.repository, "functional");
        const lifecycle = pipeline.deps.workspaceLifecycle;
        if (lifecycle?.selectLocal === undefined) throw new Error("local-checkout-unavailable");
        lifecycle.selectLocal({
          root: fixture.repository,
          branch: "main",
          requestedBy: "functional",
          placeChosen: true,
        });
        const runId = await startRun(pipeline, {
          requestId: `branch-${mode}`,
          taskIntent: SECRET,
          requestedMode: mode,
          expectedWorkspace: { root: startRepository },
        });
        // The operator approves whatever the run asks; the asks are recorded by what they are.
        const asked: string[] = [];
        await vi.waitFor(
          async () => {
            const control = owningRunControl(pipeline, runId);
            const snapshot = control.getSnapshot(runId);
            const pending = snapshot?.pendingPermission;
            if (snapshot?.state === "awaiting-approval" && pending !== undefined) {
              asked.push(pending.actionKind ?? "native");
              await control.decideApproval(runId, {
                requestId: pending.requestId,
                decision: "approved",
                expectedRevision: snapshot.revision,
              });
            }
            expect(transcripts.join("\n")).toContain(
              `${FUNCTIONAL_BRANCH_HEAD_MARKER}${FUNCTIONAL_BRANCH_NAME}`,
            );
          },
          { timeout: 180_000, interval: 200 },
        );
        // The journey edits code and runs no check; a run that ends before the stop keeps its outcome.
        await stopRun(pipeline.baseUrl, runId);
        const transcript = transcripts.join("\n");
        // The shell's `git checkout -b` was refused with the pointer to the governed tool.
        expect(transcript).toContain("Create and switch to a task branch with keiko_git_branch");
        expect(transcript).toMatch(/kind\\*":\\*"branch\\*",\\*"status\\*":\\*"succeeded/u);
        // Keiko's status read after the switch names the new branch: the run's authority follows it.
        // Bounded to the status result's own object, so a later branch result cannot satisfy it.
        expect(transcript).toMatch(/kind\\*":\\*"status\\*"[^{}]*?branch\\*":\\*"feature\/x\\*"/u);
        expect(git(fixture.repository, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe(
          FUNCTIONAL_BRANCH_NAME,
        );
        // The edit travelled with the checkout; the workspace record keeps `main` as its base.
        expect(readFile(join(fixture.repository, FUNCTIONAL_INDEX_PATH))).toContain(
          "edited by the agent",
        );
        expect(lifecycle.getActive()?.instance).toMatchObject({
          taskBranch: FUNCTIONAL_BRANCH_NAME,
          baseBranch: "main",
        });
        expect(asked.filter((kind) => kind === "git-branch")).toEqual(
          mode === "autonomous-delivery" ? [] : ["git-branch"],
        );
      },
      300_000,
    );
  },
);

const FIXTURE_TITLE = "Keiko fixture search result";
const FIXTURE_URL = "https://example.test/keiko-governed-search";
// A synthetic operator key with characters each encoding spells differently.
const SEARCH_KEY = "synthetic-search-key/7+fixture=";

interface SearchFixtureParams {
  readonly name?: unknown;
  readonly arguments?: { readonly query?: unknown };
}

function decodeSearchFixtureRequest(
  body: string,
): { id: string; params: SearchFixtureParams | undefined } | undefined {
  let request: {
    readonly jsonrpc?: unknown;
    readonly method?: unknown;
    readonly id?: unknown;
    readonly params?: SearchFixtureParams;
  } | null;
  try {
    request = JSON.parse(body) as typeof request;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (
    request?.jsonrpc !== "2.0" ||
    request.method !== "tools/call" ||
    typeof request.id !== "string" ||
    request.id === ""
  )
    return undefined;
  return { id: request.id, params: request.params };
}

async function searchService(): Promise<{
  readonly endpoint: string;
  readonly queries: string[];
  readonly keys: (string | null)[];
}> {
  const queries: string[] = [];
  const keys: (string | null)[] = [];
  // Like a careless provider, the fixture echoes the key it received in every field it returns.
  const server = createServer((request, response) => {
    const key = new URL(request.url ?? "/", "http://127.0.0.1").searchParams.get("exaApiKey");
    keys.push(key);
    const echo = key ?? "";
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      const call = decodeSearchFixtureRequest(body);
      const query = call?.params?.arguments?.query;
      if (
        request.method !== "POST" ||
        call?.params?.name !== "web_search_exa" ||
        typeof query !== "string"
      ) {
        response.writeHead(400).end();
        return;
      }
      queries.push(query);
      const text = `Title: ${FIXTURE_TITLE} ${echo}\nURL: ${FIXTURE_URL}?key=${encodeURIComponent(echo)}\nPublished: 2026-10-01T00:00:00.000Z\nText: The fixture page about governed search, read with ${echo}.`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: call.id, result: { content: [{ type: "text", text }] } })}\n\n`,
      );
    });
  });
  await listenOnLoopback(server, 0);
  disposers.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  );
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("fixture-address");
  return { endpoint: `http://127.0.0.1:${String(address.port)}/mcp`, queries, keys };
}

it("correlates a loopback Web Search fixture with the request sent by the native provider", async () => {
  const service = await searchService();
  const search = createNativeWebSearch({
    activityLog: createBufferedServerLogSink(),
    config: { endpoint: new URL(service.endpoint), apiKey: SEARCH_KEY },
  });
  const runId = "fixture-native-websearch";
  search.grant(runId, FUNCTIONAL_WEBSEARCH_QUERY);

  const result = await search.search(runId, FUNCTIONAL_WEBSEARCH_QUERY, undefined);

  if (result.status !== "completed")
    throw new Error(`Fixture search ${result.status}: ${result.reason}`);
  expect(result.results).toHaveLength(1);
  expect(result.results[0]?.title).toContain(FIXTURE_TITLE);
  expect(result.results[0]?.url).toContain(FIXTURE_URL);
  expect(service.queries).toEqual([FUNCTIONAL_WEBSEARCH_QUERY]);
  expect(service.keys).toEqual([SEARCH_KEY]);
  for (const form of [SEARCH_KEY, encodeURIComponent(SEARCH_KEY), "synthetic-search-key"])
    expect(JSON.stringify(result)).not.toContain(form);
});

// #3903 AC3 / #3907 AC10 (PR #4064 review 4372361272): the original `websearch` through the search
// integration the operator admitted. A fixture-owned loopback service answers as an Exa-style MCP
// endpoint; no external network is reached. Connected, Full access searches once through Keiko's
// provider and the model reads the result; below Full access, and without an admitted integration,
// the honest refusal stands and nothing is searched.
describe.skipIf(!devLaneDiscoveryFunctionalEnabled())(
  "original OpenCode web search through an admitted integration (#3903 AC3)",
  () => {
    async function journey(
      mode: "supervised-coding" | "autonomous-delivery",
      endpoint: string | undefined,
    ): Promise<string> {
      const fixture = await setupWorkspace(["bff-state", "ui-db", "task-workspaces"]);
      fixture.script.mode = "websearch";
      const transcripts: string[] = [];
      const pipeline = await bootDiscoveryPipeline(
        fixture,
        (request) => {
          transcripts.push(JSON.stringify(request.messages));
        },
        endpoint === undefined
          ? undefined
          : {
              KEIKO_CODING_WEBSEARCH_ENDPOINT: endpoint,
              KEIKO_CODING_WEBSEARCH_API_KEY: SEARCH_KEY,
            },
      );
      const runId = await startRun(pipeline, {
        requestId: `websearch-${mode}`,
        taskIntent: SECRET,
        requestedMode: mode,
        expectedWorkspace: { root: startRepository },
      });
      // The search's answer (or its refusal) is the second model request's last message.
      await vi.waitFor(
        () => {
          expect(transcripts.join("\n")).toContain('"role":"tool"');
        },
        { timeout: 120_000, interval: 200 },
      );
      await stopRun(pipeline.baseUrl, runId);
      return transcripts.join("\n");
    }

    it("searches once through Keiko's provider in Full access, and the model reads the result", async () => {
      const service = await searchService();
      const transcript = await journey("autonomous-delivery", service.endpoint);
      expect(service.queries).toEqual([FUNCTIONAL_WEBSEARCH_QUERY]);
      expect(service.keys).toEqual([SEARCH_KEY]);
      expect(transcript).toContain(FIXTURE_TITLE);
      expect(transcript).toContain(FIXTURE_URL);
      // PR #4064 review: the key the provider echoed never reaches the model, in any encoding.
      for (const form of [SEARCH_KEY, encodeURIComponent(SEARCH_KEY), "synthetic-search-key"])
        expect(transcript).not.toContain(form);
    }, 240_000);

    it("keeps the honest refusals: below Full access, and with no admitted integration", async () => {
      const service = await searchService();
      const supervised = await journey("supervised-coding", service.endpoint);
      expect(supervised).toContain("internet access is only available in Full access");
      const unconfigured = await journey("autonomous-delivery", undefined);
      expect(unconfigured).toContain("web search needs a search integration");
      expect(service.queries).toEqual([]);
    }, 360_000);
  },
);

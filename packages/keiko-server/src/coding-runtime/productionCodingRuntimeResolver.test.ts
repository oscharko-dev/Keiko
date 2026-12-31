import type { ProductionManagedWorktreeToolInput } from "./productionManagedWorktreeTools.js";
import { holdWorkbenchCheckout, workbenchCheckoutHeld } from "../workbench-checkout.js";
import type { McpServerDefinition } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import {
  jiraPrivateSessionReference,
  jiraSessionBindingForInput,
  type JiraHumanInputBinding,
} from "@oscharko-dev/keiko-connectors";
import { privateJiraCustodyFixture } from "../../../../tests/support/jira-private-custody-fixture.js";
import { createJiraPrivatePorts } from "../atlassian/httpPrivateIdentity.js";
/* eslint-disable @typescript-eslint/explicit-function-return-type -- Local resolver fixtures are contextually typed. */
import * as agents from "./opencodeAgents.js";
import * as processLog from "../process-log-sink.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { formatActivityLogProofLine } from "../../../../tests/support/activity-log-proof.js";
import { createCodingGitHubPodFixture } from "../../../../tests/support/coding-github-pod-fixture.js";
import {
  openCodeGatewayCatalogProjection,
  type OpenCodeToolProfile,
} from "./opencodeToolSchemas.js";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { validateSkillDiscoveryResultV1 } from "@oscharko-dev/keiko-contracts/runtime/coding-skill-discovery";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { createPairingHold } from "../coding-app-session/pairingHold.js";
import { validateCodingWorkbenchRuntimeEvent } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-validation";
import type { CodingWorkbenchRuntimeEvent, WorkspaceInstance } from "@oscharko-dev/keiko-contracts";
import type { ServerDiagnosticRecord } from "../diagnostics-log.js";
import {
  bindExplicitSkillTurns,
  createProductionAcceptedInitializationAuthority,
  managedVerificationOptions,
  operatorDecisionRequester,
  runManifestAdmission,
} from "./productionCodingRuntimeResolver.js";
import {
  CodingRuntimeAgentUnsupportedError,
  CodingRuntimeInputsUnsupportedError,
  CodingRuntimeJiraPodRefusedError,
  CodingRuntimeMcpServerNameReservedError,
  CodingRuntimeMcpServerUnavailableError,
  CodingRuntimeRetryBindingChangedError,
} from "./launchFailure.js";
import type { CodingGitHubPodBinding } from "./codingGitHubPodMcp.js";
import { createCodingKnowledgePods } from "./codingKnowledgePodMcp.js";
import { createCodingMemoryRecall } from "./codingMemoryRecallMcp.js";
import {
  codingRuntimeProjectMemoryScopes,
  createCodingRuntimeProjectMemoryPort,
} from "./codingRuntimeProjectMemory.js";
import { closeMemoryFixtures, vaultWithProjectFact } from "./test-support/projectMemory.js";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import { podFixture, specification } from "../_requirementSupport.js";
import type { CodingJiraPods } from "./codingJiraPodMcp.js";
import {
  codingJiraPodBindingSha256,
  mcpServerDefinitionSha256,
  type CodingJiraPodBinding,
  type CodingJiraPodResolution,
} from "./codingJiraPodBinding.js";
import { createExplicitSkillInvocationTracker } from "./explicitSkillInvocation.js";
import { createServerApprovedSkillCatalog } from "./skillCatalog.js";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import assert from "node:assert/strict";
import {
  FOLDER_WORKSPACE_BRANCH,
  folderWorkspaceHead,
  TASK_WORKSPACE_SCHEMA_VERSION,
} from "@oscharko-dev/keiko-contracts/runtime/task-workspace";

import { deferred } from "../_support.js";
import { EditorAgentAuthorityRegistry } from "../editor/agentAuthorityRegistry.js";
import { authorizeGitDelivery } from "../gitDelivery/runBoundAuthority.js";
import { buildBinding } from "../task-workspace/binding.js";
import type { BoundWorkspaceView } from "../task-workspace/types.js";
import { createLocalCodingRunHost } from "./localCodingRunHost.js";
import { createMaterializedPatchRegistry } from "./materializedPatchRegistry.js";
import type { CodingRuntimeLaunchRequest } from "./codingRuntimeManager.js";
import {
  createProductionCodingRuntimeHost,
  type ProductionCodingRuntimeHost,
} from "./productionCodingRuntimeHost.js";
import { RESEARCH_GRANT_DEFAULT_MAX_TTL_MS } from "./researchGrantRegistry.js";
import type { CodingRuntimeEditorMutationLeaseBroker } from "./codingRuntimeEditorMutationLeaseCoordinator.js";
import type { CiRepairExecutionBudget } from "./codingRuntimeCiRepairController.js";
import type {
  CodingRuntimeStartConfirmationClaim,
  CodingRuntimeStartConfirmationConsumer,
} from "./codingRuntimeStartConfirmation.js";
import {
  createProductionCodingRuntimeResolver,
  resolveProductionRuntimeStartConfirmationClaim,
  type ProductionCodingRuntimeResolverInput,
  type ProductionRuntimeBackendInput,
  type ProductionRuntimeBackendResolver,
  type QualifiedProductionRuntimeRun,
} from "./productionCodingRuntimeResolver.js";
import type { ProductionWorkspaceAuthorityInput } from "./productionRuntimeWorkspaceAuthority.js";
import { readProductionWorkspaceHead } from "./productionWorkspaceHeadReader.js";

const ciRepairNotifierCapture = vi.hoisted(() => ({
  current: undefined as ((runId: string) => void) | undefined,
}));

// #3873: a fixture without delivery storage composes the unavailable CI-repair budget, which refuses
// every model call. The one test that drives a run's model calls through the composed admission
// ledger replaces it with a budget that admits them; every other test composes the original.
const ciRepairBudgetOverride = vi.hoisted(() => ({
  current: undefined as CiRepairExecutionBudget | undefined,
}));

vi.mock("./productionCiRepairRuntime.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./productionCiRepairRuntime.js")>();
  return {
    ...original,
    createProductionCiRepairBudget: (
      ...args: Parameters<typeof original.createProductionCiRepairBudget>
    ): ReturnType<typeof original.createProductionCiRepairBudget> => {
      ciRepairNotifierCapture.current = args[3];
      return ciRepairBudgetOverride.current ?? original.createProductionCiRepairBudget(...args);
    },
  };
});

// F5 (#3873): the edit outcome observer the resolver hands each run's managed tool facade, captured
// at the one production composition site so a test can play the facade's part.
const editOutcomeCapture = vi.hoisted(() => ({
  observers: [] as ((outcome: { readonly kind: "refused"; readonly reasonCode: string }) => void)[],
  revisions: [] as (() => number | undefined)[],
  blocked: [] as NonNullable<ProductionManagedWorktreeToolInput["verificationBlocked"]>[],
  admitted: [] as NonNullable<ProductionManagedWorktreeToolInput["verificationAdmitted"]>[],
}));

// PR #3876 review: the registry of rendered diffs the resolver hands each run's managed tool facade,
// captured at the same composition site.
const materializedPatchesCapture = vi.hoisted(() => ({ registries: [] as unknown[] }));
const isolationCapture = vi.hoisted(() => ({ facades: [] as unknown[] }));

vi.mock("./productionManagedWorktreeTools.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./productionManagedWorktreeTools.js")>();
  return {
    ...original,
    createProductionManagedWorktreeToolFacade: (
      ...args: Parameters<typeof original.createProductionManagedWorktreeToolFacade>
    ): ReturnType<typeof original.createProductionManagedWorktreeToolFacade> => {
      const observe = args[0].observeEditOutcome;
      if (observe !== undefined) editOutcomeCapture.observers.push(observe);
      if (args[0].verificationRevision !== undefined)
        editOutcomeCapture.revisions.push(args[0].verificationRevision);
      if (args[0].verificationBlocked !== undefined)
        editOutcomeCapture.blocked.push(args[0].verificationBlocked);
      if (args[0].verificationAdmitted !== undefined)
        editOutcomeCapture.admitted.push(args[0].verificationAdmitted);
      materializedPatchesCapture.registries.push(args[0].materializedPatches);
      isolationCapture.facades.push(args[0].toolIsolation);
      return original.createProductionManagedWorktreeToolFacade(...args);
    },
  };
});

const roots: string[] = [];
const WORKSPACE_NOW = Date.parse("2026-07-13T12:00:00.000Z");

afterEach(() => {
  ciRepairBudgetOverride.current = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("production coding runtime resolver", () => {
  it.each(["direct", "code-mode"] as const)(
    "binds actual facade lifecycle to the captured %s projection",
    async (selected) => {
      const log = createBufferedServerLogSink();
      const originalSink = processLog.processServerLogSink();
      vi.spyOn(processLog, "processServerLogSink").mockReturnValue({
        ...originalSink,
        write: log.write,
      });
      const fixture = workspaceFixture();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(fixture.nowMs());
      const confirmations = confirmationFixture();
      const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
        backendRun(input.request.runId),
      );
      let profile: OpenCodeToolProfile = selected;
      const readProfile = vi.fn(() => profile);
      const backend = {
        createRun,
        get toolProfile(): OpenCodeToolProfile {
          return readProfile();
        },
      };
      const host = createProductionCodingRuntimeHost(
        resolverFor(fixture, createRun, confirmations.consumer, undefined, { backend }),
      );
      if (host === undefined) throw new Error("expected qualified composition");
      profile = selected === "direct" ? "code-mode" : "direct";
      const request = launchRequest(fixture.workspace);
      confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request),
      );
      host.launchResolver.resolve(request);
      const composed = createRun.mock.calls[0]?.[0];
      if (composed === undefined) throw new Error("expected minted composition");
      await expect(
        composed.toolFacade.execute({
          capability: composed.minted.toolFacadeCapability,
          body: JSON.stringify({
            action: "discover",
            actionId: "profile-read",
            idempotencyKey: "profile-read",
            query: "source",
            maxResults: 1,
          }),
        }),
      ).resolves.toMatchObject({ status: "denied" });
      const expected = openCodeGatewayCatalogProjection(selected).projection;
      const bindings = log.events.filter((event) => event.op.startsWith("tool-catalog.bind-"));
      expect(bindings.length).toBeGreaterThan(0);
      for (const event of bindings) {
        const line: unknown = JSON.parse(formatActivityLogProofLine(event));
        expect(line).toMatchObject({
          profileId: expected.profile.id,
          profileVersion: expected.profile.version,
          projectionDigest: expected.projectionDigest,
        });
      }
      expect(readProfile).toHaveBeenCalledOnce();
      await expect(
        composed.toolFacade.execute({
          capability: composed.minted.toolFacadeCapability,
          body: JSON.stringify({
            action: "discover",
            actionId: "profile-input",
            idempotencyKey: "profile-input",
            query: "source",
            maxResults: 1,
            toolProfile: profile,
          }),
        }),
      ).resolves.toMatchObject({ status: "invalid" });
      expect(JSON.stringify(bindings)).not.toContain("source");
      expect(JSON.stringify(bindings)).not.toContain(composed.minted.toolFacadeCapability);
    },
  );

  it("shares provider context usage between the backend and public host projection", () => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) => {
      input.contextUsage?.recordProviderSample(input.request.runId, {
        sampleId: "sample-1",
        capacityTokens: 128_000,
        reservedOutputTokens: 8_000,
        inputTokens: 42_000,
        updatedAt: "2026-09-15T06:30:00.000Z",
      });
      return backendRun(input.request.runId);
    });
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, createRun, confirmations.consumer),
    );
    if (host === undefined) throw new Error("expected qualified host");
    const request = launchRequest(fixture.workspace);
    confirmations.issue(resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request));

    host.launchResolver.resolve(request);

    expect(host.contextUsage?.read(request.runId)).toMatchObject({
      state: "available",
      usedInputTokens: 42_000,
      cumulativePromptTokens: 42_000,
    });
  });

  // Auditor blocker (customer 1.3.4): a start after an idle while was refused because nothing checked
  // its model. Every managed start now checks the model it launches with before admission; a
  // subscription start has no gateway model to check.
  it("checks the managed model of a start before admission, never a subscription start's", async () => {
    const fixture = workspaceFixture();
    const prepareManagedModel = vi.fn(() => Promise.resolve());
    const host = createProductionCodingRuntimeHost(
      resolverFor(
        fixture,
        vi.fn((input: ProductionRuntimeBackendInput) => backendRun(input.request.runId)),
        confirmationFixture().consumer,
        undefined,
        { workspaceAuthority: { ...fixture.authority, prepareManagedModel } },
      ),
    );
    if (host === undefined) throw new Error("expected qualified composition");
    if (host.launchResolver.prepare === undefined) throw new Error("expected start preparation");
    const request = {
      ...launchRequest(fixture.workspace),
      modelId: "chosen-model",
      correlationId: "start-correlation",
    };

    await host.launchResolver.prepare(request);
    expect(prepareManagedModel).toHaveBeenCalledExactlyOnceWith(
      "chosen-model",
      "start-correlation",
    );

    await host.launchResolver.prepare({ ...request, runtimePreference: "codex-subscription" });
    expect(prepareManagedModel).toHaveBeenCalledOnce();
  });

  // #4271: the model check belongs to the readiness queue and may outlast the start. A start its
  // client gave up stops waiting for it, so the lane is free for the next start.
  it.each([
    ["while the model check runs", false],
    ["before the model check began", true],
  ])("stops waiting for the model check when the client leaves %s", async (_, before) => {
    const fixture = workspaceFixture();
    let checks = 0;
    const prepareManagedModel = vi.fn((): Promise<void> => {
      checks += 1;
      return new Promise<void>(() => undefined);
    });
    const host = createProductionCodingRuntimeHost(
      resolverFor(
        fixture,
        vi.fn((input: ProductionRuntimeBackendInput) => backendRun(input.request.runId)),
        confirmationFixture().consumer,
        undefined,
        { workspaceAuthority: { ...fixture.authority, prepareManagedModel } },
      ),
    );
    if (host?.launchResolver.prepare === undefined) throw new Error("expected start preparation");
    const client = new AbortController();
    if (before) client.abort();
    const prepared = host.launchResolver.prepare({
      ...launchRequest(fixture.workspace),
      modelId: "chosen-model",
      abandoned: client.signal,
    });
    if (!before) {
      await vi.waitFor(() => {
        expect(checks).toBe(1);
      });
      client.abort();
    }
    await expect(prepared).resolves.toBeUndefined();
    // The check itself is shared and keeps running; only this start stopped waiting for it.
    expect(prepareManagedModel).toHaveBeenCalledOnce();
  });

  it("carries the admitted issue through the production context and start confirmation", () => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
      backendRun(input.request.runId),
    );
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, createRun, confirmations.consumer),
    );
    if (host === undefined) throw new Error("expected qualified host");
    const issueBinding = {
      schemaVersion: "1" as const,
      repositoryId: "repository-private",
      remoteDigest: "a".repeat(64),
      issueNumber: 42,
      issueIdDigest: "b".repeat(64),
      defaultBaseRef: "dev",
      contentRevisionDigest: "c".repeat(64),
      bindingDigest: "d".repeat(64),
    };
    const request = { ...launchRequest(fixture.workspace), issueBinding };
    const approved = resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request);
    const generic = resolveProductionRuntimeStartConfirmationClaim(
      fixture.authority,
      launchRequest(fixture.workspace),
    );
    expect(approved.bindingDigest).not.toBe(generic.bindingDigest);
    confirmations.issue(approved);
    host.launchResolver.resolve(request);
    expect(createRun.mock.calls[0]?.[0].context.issueBinding).toEqual(issueBinding);
  });

  // #3417: one server-approved skill catalog, composed once. Every run's tools are built from it,
  // and the operator's projection reads that same catalog, with the readiness it can tell itself.
  it("answers the operator's approved skills from the one catalog every run shares", () => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const host = createProductionCodingRuntimeHost(
      resolverFor(
        fixture,
        vi.fn((input: ProductionRuntimeBackendInput) => backendRun(input.request.runId)),
        confirmations.consumer,
      ),
    );
    if (host === undefined) throw new Error("expected qualified host");
    // Before any run exists: a catalog composed per run could answer nothing here.
    const composed = host.approvedSkills?.();

    expect(composed === undefined ? undefined : validateSkillDiscoveryResultV1(composed).ok).toBe(
      true,
    );
    expect(composed?.skills.map((skill) => skill.skillId)).toEqual([
      "skl_repo-structure-summary@1",
    ]);
    expect(composed?.skills[0]?.readiness).toEqual({ state: "ready" });

    const request = launchRequest(fixture.workspace);
    confirmations.issue(resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request));
    host.launchResolver.resolve(request);

    // The run composes its tools from that same catalog, so the operator's digest does not move.
    expect(host.approvedSkills?.().catalogDigest).toBe(composed?.catalogDigest);
  });

  // ADR-0137 D1: the control plane's repository-instructions loader reads AGENTS.md through the
  // one secure read port the resolver was composed with — the port every run's governed
  // `keiko_workspace_read` answers through — never a second filesystem path.
  it("exposes the composed secure workspace read port to the control plane unchanged", () => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const secureWorkspaceTextRead = {
      readText: () => Promise.resolve({ ok: false as const, reason: "denied" as const }),
    };
    const host = createProductionCodingRuntimeHost(
      resolverFor(
        fixture,
        vi.fn((input: ProductionRuntimeBackendInput) => backendRun(input.request.runId)),
        confirmations.consumer,
        undefined,
        { secureWorkspaceTextRead },
      ),
    );

    expect(host?.secureWorkspaceTextRead).toBe(secureWorkspaceTextRead);
  });

  it("hands the backend's question before a start to the control plane unchanged", () => {
    const confirmRunProtection = (): Promise<void> => Promise.resolve();
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
      backendRun(input.request.runId),
    );
    const host = createProductionCodingRuntimeHost(
      resolverFor(workspaceFixture(), createRun, confirmationFixture().consumer, undefined, {
        backend: { createRun, confirmRunProtection },
      }),
    );

    expect(host?.confirmRunProtection).toBe(confirmRunProtection);
  });

  it("starts an approved research grant lifetime at operator approval time", async () => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) => ({
      ...backendRun(input.request.runId),
      manager: {
        ...runtimeManager(input.request.runId),
        issueApproval: () => ({
          ok: true as const,
          approval: {} as never,
          approvalDigest: "b".repeat(64),
          expiresAtMs: fixture.nowMs() + 20_000,
        }),
      },
    }));
    let gatewayConfigured = true;
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, createRun, confirmations.consumer, undefined, {
        gatewayEgress: () => (gatewayConfigured ? { noProxy: [] } : undefined),
      }),
    );
    if (host === undefined) throw new Error("expected qualified host");
    const request = launchRequest(fixture.workspace);
    confirmations.issue(resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request));
    const launch = host.launchResolver.resolve(request);
    const manager = host.createManager(vi.fn());
    await manager.start({
      ...launch,
      runId: request.runId,
      workspaceRoot: fixture.workspace,
      requestedMode: request.requestedMode,
    });
    expect(researchUnavailable(host, request.runId)).toBe(false);
    const researchRequestId = host.pendingResearchApprovals?.request({
      runId: request.runId,
      url: new URL("https://example.com/reference"),
      taskId: "task-1",
      workspaceId: "workspace-1",
      nowMs: fixture.nowMs(),
    });
    if (researchRequestId === undefined) throw new Error("expected pending research approval");
    fixture.advanceNow(100_000);
    const approvalNowMs = fixture.nowMs();

    const issued = host.approvalAuthority.issue({
      runId: request.runId,
      requestId: researchRequestId,
      actionKind: "research",
      approvedByUserId: "operator-1",
      ttlMs: 20_000,
    });

    expect(issued.ok).toBe(true);
    expect(host.researchGrants?.activeGrants(request.runId, approvalNowMs)).toEqual([
      expect.objectContaining({ expiresAtMs: approvalNowMs + RESEARCH_GRANT_DEFAULT_MAX_TTL_MS }),
    ]);
    // Availability is evaluated when the gateway builds each offer. A live grant never widens a
    // missing transport binding, and restoring the binding is visible without recreating the run.
    gatewayConfigured = false;
    expect(researchUnavailable(host, request.runId)).toBe(true);
    gatewayConfigured = true;
    expect(researchUnavailable(host, request.runId)).toBe(false);
  });

  it("keeps child-agent unavailable when its per-run provider model cannot be resolved", () => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
      backendRun(input.request.runId),
    );
    const childModelPortFactory = vi.fn(() => undefined);
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, createRun, confirmations.consumer, undefined, {
        childModelId: () => "coding-safe-model",
        childModelPortFactory,
      }),
    );
    if (host === undefined) throw new Error("expected qualified host");
    const request = launchRequest(fixture.workspace);
    confirmations.issue(resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request));
    host.launchResolver.resolve(request);

    expect(childUnavailable(host, request.runId)).toBe(true);
    expect(childUnavailable(host, request.runId)).toBe(true);
    expect(childModelPortFactory).toHaveBeenCalledOnce();
    expect(childModelPortFactory).toHaveBeenCalledWith("coding-safe-model");
  });

  // #3399 (epic #3384 correction 4): threaded through the exact same chain
  // `gitDeliveryAuthority` already uses. Before this change the resolver's composed runtime
  // carried no `gitDeliveryDescriptionAuthority` field at all, so it never reached the host.
  it("exposes a live, callable description-authority port from the real production chain", () => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
      backendRun(input.request.runId),
    );
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, createRun, confirmations.consumer),
    );
    if (host === undefined) throw new Error("expected qualified host");
    expect(host.gitDeliveryDescriptionAuthority).toBeDefined();
    // Fail-closed default: nothing was minted, so a re-check for any scope finds no record.
    expect(
      host.gitDeliveryDescriptionAuthority?.current(
        {
          remoteDigest: "a".repeat(64),
          pr: { ownerAndRepo: "owner/repo", prNumber: 1 },
          snapshotDigest: "b".repeat(64),
        },
        new Date().toISOString(),
      ),
    ).toBeUndefined();
  });

  // #3401 (epic #3384 closeout, description-composition-closeout): the MINT capability, closing
  // the gap the comment above's own predecessor left open. Before this change the resolver's
  // composed runtime carried no `mintDescriptionAuthority` field at all, so
  // `createProductionWorkbenchDescriptionDispatcher` deterministically denied every scope
  // (`model-egress-denied`) in production regardless of what `gitDeliveryDescriptionAuthority`
  // would have found, because nothing ever minted a record for it to find.
  it("mints a live description authority from the accepted mode through the real production chain", () => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
      backendRun(input.request.runId),
    );
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, createRun, confirmations.consumer),
    );
    if (host === undefined) throw new Error("expected qualified host");
    expect(host.mintDescriptionAuthority).toBeDefined();
    const scope = {
      remoteDigest: "a".repeat(64),
      pr: { ownerAndRepo: "owner/repo", prNumber: 1 },
      snapshotDigest: "b".repeat(64),
    };
    const nowIso = new Date(fixture.nowMs()).toISOString();
    host.mintDescriptionAuthority?.({
      scope,
      requestedMode: "governed-assist",
      nowIso,
      correlationId: "description-test",
    });
    expect(host.gitDeliveryDescriptionAuthority?.current(scope, nowIso)).toMatchObject({
      scope,
      // The accepted action mode reaches the owning mint and stays narrower than the fixture's
      // supervised deployment ceiling. The ceiling is never used as a requested-mode default.
      effectiveMode: "governed-assist",
    });

    const unknownModeScope = { ...scope, snapshotDigest: "c".repeat(64) };
    host.mintDescriptionAuthority?.({
      scope: unknownModeScope,
      requestedMode: undefined,
      nowIso,
    } as never);
    expect(host.gitDeliveryDescriptionAuthority?.current(unknownModeScope, nowIso)).toBeUndefined();
  });

  it("routes the resolver's CI-repair settlement callback through the latest attached notifier", () => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
      backendRun(input.request.runId),
    );
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, createRun, confirmations.consumer),
    );
    if (host === undefined) throw new Error("expected qualified host");
    const first = vi.fn();
    const latest = vi.fn();
    host.attachVerifiedHeadNotifier?.(first);
    const request = launchRequest(fixture.workspace);
    confirmations.issue(resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request));
    host.launchResolver.resolve(request);
    host.attachVerifiedHeadNotifier?.(latest);

    ciRepairNotifierCapture.current?.("run-1");

    expect(first).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledExactlyOnceWith("run-1");
  });

  it.each(["singleton", "per-run"])(
    "retains only the rollback receipt route when the local run controller retires (%s)",
    async (kind) => {
      const fixture = workspaceFixture();
      const confirmations = confirmationFixture();
      const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
        backendRun(input.request.runId),
      );
      const host = createProductionCodingRuntimeHost(
        resolverFor(fixture, createRun, confirmations.consumer),
      );
      assert(host, "Missing qualified host");
      const local = createLocalCodingRunHost(host);
      const view = local.forView().forRun();
      const scope = kind === "singleton" ? local.forInjectedSingleton() : view.host;
      const active = vi.fn();
      const recordRollbackIncomplete = vi.fn();
      scope.attachEditOutcomeObserver?.(Object.assign(active, { recordRollbackIncomplete }));
      const manager = scope.createManager(vi.fn());
      const request = launchRequest(fixture.workspace);
      confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request),
      );
      editOutcomeCapture.observers.length = 0;
      const launch = scope.launchResolver.resolve(request);
      if (kind !== "singleton") view.showAdmittedRun();
      expect(await manager.start({ ...launch, ...request })).toMatchObject({ ok: true });
      const observe = editOutcomeCapture.observers[0];
      assert(observe, "Missing managed edit outcome observer");
      const restored = { kind: "refused", reasonCode: "EDIT_CANCELLED_ROLLED_BACK" } as const;
      const incomplete = { kind: "refused", reasonCode: "EDIT_ROLLBACK_INCOMPLETE" } as const;
      observe(restored);
      expect(active).toHaveBeenCalledExactlyOnceWith(request.runId, restored);
      expect(await manager.stop(request.runId)).toMatchObject({ ok: true });
      if (kind === "singleton") {
        const next = { ...request, runId: "run-2" };
        confirmations.issue(
          resolveProductionRuntimeStartConfirmationClaim(fixture.authority, next),
        );
        scope.launchResolver.resolve(next);
      } else expect(local.retireController(request.runId)).toBe(true);
      observe(restored);
      expect(recordRollbackIncomplete).not.toHaveBeenCalled();
      observe(incomplete);
      expect(recordRollbackIncomplete).toHaveBeenCalledExactlyOnceWith(request.runId);
      expect(active).toHaveBeenCalledOnce();
      local.forget(request.runId);
      observe(incomplete);
      expect(recordRollbackIncomplete).toHaveBeenCalledOnce();
    },
  );

  // F5 (#3873, live Gemma qualification): every edit a run's facade answered stayed inside that
  // facade, so eleven NO_ACTIVE_SESSION refusals reached nothing that could stop the run. The
  // facade the resolver composes per run reports each outcome, with the run's own id, through the
  // slot the control plane fills with the orchestrator's refusal bound.
  it("claims the checkout for a settled run's undo, so no commit of the person overlaps it", async () => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const applied = { ok: true, fileCount: 1, additions: 1, deletions: 0 } as const;
    const held: boolean[] = [];
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) => {
      const run = backendRun(input.request.runId);
      return {
        ...run,
        manager: {
          ...run.manager,
          hold: () => Promise.resolve({ ok: true as const, status: "held" as const }),
        },
        turnPort: {
          ...run.turnPort,
          revertState: () => Promise.resolve({ staged: false }),
          revertTurn: () => {
            held.push(workbenchCheckoutHeld(fixture.workspace));
            return Promise.resolve(applied);
          },
        },
      };
    });
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, createRun as never, confirmations.consumer),
    );
    if (host === undefined) throw new Error("expected qualified host");
    const request = launchRequest(fixture.workspace);
    confirmations.issue(resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request));
    const launch = host.launchResolver.resolve(request);
    const manager = host.createManager(() => undefined);
    await manager.start({
      ...launch,
      runId: request.runId,
      workspaceRoot: fixture.workspace,
      requestedMode: request.requestedMode,
    });
    await expect(manager.hold?.(request.runId, "succeeded")).resolves.toMatchObject({
      status: "held",
    });
    const undo = (requestId: string): ReturnType<NonNullable<typeof host.taskDispatcher.revert>> =>
      host.taskDispatcher.revert?.({
        runId: request.runId,
        requestId,
        expectedRevision: 7,
        action: "undo",
      }) ?? Promise.reject(new Error("expected an undo port"));

    const commit = holdWorkbenchCheckout(fixture.workspace);
    await expect(undo("undo-1")).resolves.toEqual({ ok: false, reason: "checkout-busy" });
    commit?.();
    // Keiko recorded the person's commit for the workspace; a head it does not know stays refused.
    fixture.setHead("2".repeat(40));
    await expect(undo("undo-2")).resolves.toEqual({ ok: false, reason: "not-admitted" });
    fixture.recordHead("2".repeat(40));
    await expect(undo("undo-3")).resolves.toEqual(applied);

    expect(held).toEqual([true]);
    expect(workbenchCheckoutHeld(fixture.workspace)).toBe(false);
  });

  it("routes a run's edit outcomes through the latest attached observer with the run's id", () => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
      backendRun(input.request.runId),
    );
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, createRun, confirmations.consumer),
    );
    if (host === undefined) throw new Error("expected qualified host");
    const first = vi.fn();
    const readRevision = vi.fn(() => 5);
    const blocked = vi.fn();
    const completed = vi.fn();
    const admitted = vi.fn(() => completed);
    const latest = Object.assign(vi.fn(), {
      verificationRevision: readRevision,
      verificationBlocked: blocked,
      verificationAdmitted: admitted,
    });
    host.attachEditOutcomeObserver?.(first);
    editOutcomeCapture.observers.length = 0;
    editOutcomeCapture.revisions.length = 0;
    editOutcomeCapture.blocked.length = 0;
    editOutcomeCapture.admitted.length = 0;
    const request = launchRequest(fixture.workspace);
    confirmations.issue(resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request));
    host.launchResolver.resolve(request);
    host.attachEditOutcomeObserver?.(latest);

    const outcome = { kind: "refused", reasonCode: "NO_ACTIVE_SESSION" } as const;
    expect(editOutcomeCapture.observers).toHaveLength(1);
    editOutcomeCapture.observers[0]?.(outcome);

    expect(first).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledExactlyOnceWith(request.runId, outcome);
    expect(editOutcomeCapture.revisions[0]?.()).toBe(5);
    expect(readRevision).toHaveBeenCalledExactlyOnceWith(request.runId);
    // #4519: the scope of a not-run check reaches the run's ledger unchanged.
    editOutcomeCapture.blocked[0]?.("VERIFICATION_NOT_RUN", "a".repeat(64), "evidence-only");
    expect(blocked).toHaveBeenCalledExactlyOnceWith(
      request.runId,
      "VERIFICATION_NOT_RUN",
      "a".repeat(64),
      "evidence-only",
    );
    expect(editOutcomeCapture.admitted[0]?.()).toBe(completed);
    expect(admitted).toHaveBeenCalledExactlyOnceWith(request.runId);
  });

  // PR #3876 review: a run's edit port registers the diff it renders in the one registry the editor
  // route reads. A facade composed without the composition's registry would register nothing, and
  // every edit beside a backslash-n would meet the engine's heuristic again, with no test red.
  it.each([
    ["hands the composition's registry to each run's tool facade", true],
    ["composes the facade without a registry when the composition has none", false],
  ] as const)("%s", (_name, supplied) => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
      backendRun(input.request.runId),
    );
    const registry = createMaterializedPatchRegistry();
    const host = createProductionCodingRuntimeHost(
      resolverFor(
        fixture,
        createRun,
        confirmations.consumer,
        undefined,
        supplied ? { materializedPatches: registry } : {},
      ),
    );
    if (host === undefined) throw new Error("expected qualified host");
    materializedPatchesCapture.registries.length = 0;
    const request = launchRequest(fixture.workspace);
    confirmations.issue(resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request));

    host.launchResolver.resolve(request);

    expect(materializedPatchesCapture.registries).toHaveLength(1);
    expect(materializedPatchesCapture.registries[0]).toBe(supplied ? registry : undefined);
  });

  it("is unavailable without a trusted confirmation consumer and causes no backend side effects", () => {
    const fixture = workspaceFixture();
    const createRun = vi.fn();
    const resolver = resolverFor(fixture, createRun);

    expect(createProductionCodingRuntimeHost(resolver)).toBeUndefined();
    expect(createRun).not.toHaveBeenCalled();
  });

  it("attaches the run lease to production composition and detaches it on stop", async () => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const detach = vi.fn();
    const attach = vi.fn(() => detach);
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
      backendRun(input.request.runId),
    );
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, createRun, confirmations.consumer, { attach }),
    );
    if (host === undefined) throw new Error("expected qualified host");
    const manager = host.createManager(vi.fn());
    const request = launchRequest(fixture.workspace);
    confirmations.issue(resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request));

    const launch = host.launchResolver.resolve(request);
    expect(attach).toHaveBeenCalledOnce();
    await manager.start({
      ...launch,
      runId: request.runId,
      workspaceRoot: fixture.workspace,
      requestedMode: request.requestedMode,
    });
    await manager.stop(request.runId);

    expect(detach).toHaveBeenCalledOnce();
  });

  it("binds a qualified backend to server authority and supports two run-bound turns", async () => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const turns: string[] = [];
    // ADR-0147 D3, autonomous-delivery amendment: the run's manifest admissions end with the run.
    const revokeRunAdmissions = vi.fn((): number => 1);
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) => ({
      manager: runtimeManager(input.request.runId),
      launch: {
        adapterKind: "opencode-compatible" as const,
        runtimeSource: "keiko-sidecar" as const,
        modelSource: "keiko-model-gateway" as const,
        executablePath: "/qualified/opencode",
        managedRoot: "/qualified",
        gatewayUrl: "http://127.0.0.1:1983/api/coding-sidecar/gateway",
        modelProfileId: "coding-safe-openai-compatible",
        args: [],
        inheritedEnvAllowlist: [],
        shutdownTimeoutMs: 1_000,
        startTimeoutMs: 1_000,
      },
      turnPort: {
        submitTurn: (_runId: string, text: string) => {
          turns.push(text);
          return Promise.resolve(true);
        },
        abortTurn: () => Promise.resolve(true),
        waitForTerminal: () => Promise.resolve("succeeded" as const),
      },
    }));
    const resolver = resolverFor(fixture, createRun, confirmations.consumer, undefined, {
      workspaceScriptTrust: { admitRunManifest: vi.fn(), revokeRunAdmissions },
    });
    const host = createProductionCodingRuntimeHost(resolver);
    if (host === undefined) throw new Error("expected qualified host");
    const manager = host.createManager(vi.fn());
    const request = {
      runId: "run-1",
      requestId: "request-1",
      taskIntent: "initial private task",
      requestedMode: "supervised-coding",
      runtimePreference: "managed-gateway",
      workspaceId: "workspace-private",
      workspaceRoot: fixture.workspace,
      serverPrincipal: "operator-private",
      correlationId: "request-runtime-start-0001",
    } as const;
    confirmations.issue(resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request));
    const launch = host.launchResolver.resolve(request);
    expect(launch.authorityEnvelopeDigest).toBe(
      createRun.mock.calls[0]?.[0].minted.authorityRef.envelopeDigest,
    );
    await expect(
      manager.start({
        ...launch,
        runId: "run-1",
        workspaceRoot: fixture.workspace,
        requestedMode: "supervised-coding",
      }),
    ).resolves.toMatchObject({ ok: true, runId: "run-1" });

    const first = await host.taskDispatcher.dispatch({
      runId: "run-1",
      requestId: "turn-1",
      expectedRevision: 1,
      taskIntent: "initial private task",
    });
    if (first.ok) await first.completion;
    const followUp = await host.taskDispatcher.dispatch({
      runId: "run-1",
      requestId: "turn-2",
      expectedRevision: 2,
      taskIntent: "follow-up private task",
    });
    if (followUp.ok) await followUp.completion;

    expect(turns).toEqual(["initial private task", "follow-up private task"]);
    expect(createRun).toHaveBeenCalledOnce();
    const backendInput = createRun.mock.calls[0]?.[0];
    expect(backendInput?.resolveWorkspaceRootAccess()).toMatchObject({
      kind: "managed-task",
      canonicalRoot: fixture.workspace,
    });
    fixture.revokeWorkspaceAccess();
    expect(backendInput?.resolveWorkspaceRootAccess()).toBeUndefined();
    expect(JSON.stringify(createRun.mock.calls[0]?.[0].minted)).not.toContain("private task");
    expect(createRun.mock.calls[0]?.[0].authorityLifecycle.revokeRuntime("run-1")).toBe(true);
    // Revoking the run drops its manifest admissions with it (ADR-0147 D3, autonomous-delivery).
    expect(revokeRunAdmissions).toHaveBeenCalledExactlyOnceWith(
      "run-1",
      "request-runtime-start-0001",
    );
    await expect(
      host.taskDispatcher.dispatch({
        runId: "run-1",
        requestId: "turn-revoked",
        expectedRevision: 3,
        taskIntent: "must not run",
      }),
    ).resolves.toEqual({ ok: false });
    expect(turns).toHaveLength(2);
  });

  it("revalidates workspace HEAD immediately before a retained adapter turn", async () => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const submitTurn = vi.fn(() => Promise.resolve(true));
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) => ({
      ...backendRun(input.request.runId),
      turnPort: {
        submitTurn,
        abortTurn: () => Promise.resolve(true),
        waitForTerminal: () => Promise.resolve("succeeded" as const),
      },
    }));
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, createRun, confirmations.consumer),
    );
    if (host === undefined) throw new Error("expected qualified host");
    const manager = host.createManager(vi.fn());
    const request = launchRequest(fixture.workspace);
    confirmations.issue(resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request));
    const launch = host.launchResolver.resolve(request);
    await manager.start({
      ...launch,
      runId: request.runId,
      workspaceRoot: fixture.workspace,
      requestedMode: request.requestedMode,
    });
    fixture.setHead("2".repeat(40));

    await expect(
      host.taskDispatcher.dispatch({
        runId: "run-1",
        requestId: "turn-drifted",
        expectedRevision: 1,
        taskIntent: "must not run",
      }),
    ).resolves.toEqual({ ok: false });
    expect(submitTurn).not.toHaveBeenCalled();
  });

  it.each([
    ["operator", { serverPrincipal: "operator-altered" }],
    ["intent", { taskIntent: "altered private task" }],
    ["mode", { requestedMode: "governed-assist" as const }],
    ["source", { runtimePreference: "codex-subscription" as const }],
  ])("denies an altered %s after confirmation", (_name, override) => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const createRun = vi.fn();
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, createRun, confirmations.consumer),
    );
    if (host === undefined) throw new Error("expected qualified host");
    const request = launchRequest(fixture.workspace);
    confirmations.issue(resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request));

    expect(() => host.launchResolver.resolve({ ...request, ...override })).toThrow();
    expect(createRun).not.toHaveBeenCalled();
  });

  it("consumes a confirmation once and rejects replay and expiry", () => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
      backendRun(input.request.runId),
    );
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, createRun, confirmations.consumer),
    );
    if (host === undefined) throw new Error("expected qualified host");
    const request = launchRequest(fixture.workspace);
    const claim = resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request);
    confirmations.issue(claim);
    host.launchResolver.resolve(request);
    expect(() => host.launchResolver.resolve({ ...request, runId: "run-replay" })).toThrow();

    const expiredFixture = workspaceFixture();
    const expired = confirmationFixture();
    const expiredCreateRun = vi.fn();
    const expiredHost = createProductionCodingRuntimeHost(
      resolverFor(expiredFixture, expiredCreateRun, expired.consumer),
    );
    if (expiredHost === undefined) throw new Error("expected qualified host");
    expired.issue(
      resolveProductionRuntimeStartConfirmationClaim(
        expiredFixture.authority,
        requestFor(expiredFixture.workspace),
      ),
      -1,
    );
    expect(() =>
      expiredHost.launchResolver.resolve(requestFor(expiredFixture.workspace)),
    ).toThrow();
    expect(expiredCreateRun).not.toHaveBeenCalled();
  });

  describe("primary agent admission at launch (#3897)", () => {
    function agentHost(
      toolProfile: OpenCodeToolProfile,
      configuredMcpSelection?: "unavailable",
      portableTarget?: "windows-x64",
      windowsMappedShell?: boolean,
    ) {
      const fixture = workspaceFixture();
      const confirmations = confirmationFixture();
      const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
        backendRun(input.request.runId),
      );
      const host = createProductionCodingRuntimeHost(
        resolverFor(fixture, createRun, confirmations.consumer, undefined, {
          backend: {
            createRun,
            toolProfile,
            configuredMcpSelection,
            portableTarget,
            windowsMappedShell,
          },
        }),
      );
      if (host === undefined) throw new Error("expected qualified host");
      const request = launchRequest(fixture.workspace);
      confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request),
      );
      return { host, createRun, request };
    }

    // The verification continuation tells a model to use its shell only where the profile has one:
    // the native profile runs OpenCode's shell, the governed profiles only `keiko_verification`.
    it.each([
      ["native", true],
      ["direct", false],
      ["code-mode", false],
    ] as const)("reports whether the %s profile hands the model a shell tool", (profile, shell) => {
      expect(agentHost(profile).host.taskHasShellTool).toBe(shell);
    });

    it("reads a run's isolation once and gives the backend the same value", () => {
      const fixture = workspaceFixture();
      const confirmations = confirmationFixture();
      const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
        backendRun(input.request.runId),
      );
      const runIsolation = vi.fn(() => "sandbox" as const);
      const host = createProductionCodingRuntimeHost(
        resolverFor(fixture, createRun, confirmations.consumer, undefined, {
          backend: { createRun, toolProfile: "native", runIsolation },
        }),
      );
      if (host === undefined) throw new Error("expected qualified host");
      const request = launchRequest(fixture.workspace);
      confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request),
      );
      expect(host.runShellWithheld?.(request.runId)).toBe(false);
      host.launchResolver.resolve(request);
      expect(runIsolation).toHaveBeenCalledTimes(1);
      expect(runIsolation).toHaveBeenCalledWith(createRun.mock.calls[0]?.[0].context);
      expect(createRun.mock.calls[0]?.[0].toolIsolation).toBe("sandbox");
      expect(isolationCapture.facades.at(-1)).toBe("sandbox");
      expect(host.runShellWithheld?.(request.runId)).toBe(true);
    });

    // ADR-0141 D2: no new browser is paired from the launch of a run without a sandbox until the run
    // is released.
    it.each([
      ["standalone", true],
      ["sandbox", false],
    ] as const)("holds pairing while a %s run lives: %s", async (isolation, held) => {
      const fixture = workspaceFixture();
      const confirmations = confirmationFixture();
      const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
        backendRun(input.request.runId),
      );
      const pairingHold = createPairingHold();
      const host = createProductionCodingRuntimeHost(
        resolverFor(fixture, createRun, confirmations.consumer, undefined, {
          backend: { createRun, toolProfile: "native", runIsolation: () => isolation },
          pairingHold,
        }),
      );
      if (host === undefined) throw new Error("expected qualified host");
      const manager = host.createManager(vi.fn());
      const request = launchRequest(fixture.workspace);
      confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request),
      );
      expect(pairingHold.held()).toBe(false);
      const launch = host.launchResolver.resolve(request);
      expect(pairingHold.held()).toBe(held);
      await manager.start({ ...launch, ...request });
      await manager.stop(request.runId);
      expect(pairingHold.held()).toBe(false);
    });

    it.each(["standalone", "sandbox"] as const)(
      "tells the launch only of a choice against the sandbox (%s)",
      (isolation) => {
        const fixture = workspaceFixture();
        const confirmations = confirmationFixture();
        const createRun = (input: ProductionRuntimeBackendInput): QualifiedProductionRuntimeRun =>
          backendRun(input.request.runId);
        const host = createProductionCodingRuntimeHost(
          resolverFor(fixture, createRun, confirmations.consumer, undefined, {
            backend: { createRun, toolProfile: "native", runIsolation: () => isolation },
          }),
        );
        if (host === undefined) throw new Error("expected qualified host");
        const request = launchRequest(fixture.workspace);
        confirmations.issue(
          resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request),
        );
        const launch = host.launchResolver.resolve(request);
        expect(launch.windowsSandboxDeclined).toBe(isolation === "standalone" ? true : undefined);
      },
    );

    it.each(["direct", "code-mode"] as const)(
      "reads no isolation for the governed %s profile",
      (toolProfile) => {
        const fixture = workspaceFixture();
        const confirmations = confirmationFixture();
        const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
          backendRun(input.request.runId),
        );
        const runIsolation = vi.fn(() => "sandbox" as const);
        const host = createProductionCodingRuntimeHost(
          resolverFor(fixture, createRun, confirmations.consumer, undefined, {
            backend: { createRun, toolProfile, runIsolation },
          }),
        );
        if (host === undefined) throw new Error("expected qualified host");
        const request = launchRequest(fixture.workspace);
        confirmations.issue(
          resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request),
        );
        host.launchResolver.resolve(request);
        expect(runIsolation).not.toHaveBeenCalled();
        expect(createRun.mock.calls[0]?.[0].toolIsolation).toBeUndefined();
      },
    );

    it("sends a Windows repair back to governed checks even with a stale shell capability", () => {
      expect(agentHost("direct", undefined, "windows-x64", true).host.taskHasShellTool).toBe(false);
    });

    it("reports shell capability only for an explicitly bound Windows mapped backend", () => {
      vi.spyOn(agents, "windowsWorkbenchShellEnabled").mockReturnValue(true);
      expect(agentHost("direct", undefined, "windows-x64", true).host.taskHasShellTool).toBe(true);
      expect(agentHost("direct", undefined, "windows-x64").host.taskHasShellTool).toBe(false);
      expect(agentHost("direct", undefined, undefined, true).host.taskHasShellTool).toBe(false);
      expect(agentHost("code-mode", undefined, "windows-x64", true).host.taskHasShellTool).toBe(
        false,
      );
    });

    it("accepts Plan on the Windows mapped runtime without admitting custom agents", () => {
      const { host, createRun, request } = agentHost("direct", undefined, "windows-x64");
      expect(() => host.launchResolver.resolve({ ...request, agent: "reviewer" })).toThrow(
        CodingRuntimeAgentUnsupportedError,
      );
      expect(createRun).not.toHaveBeenCalled();
      host.launchResolver.resolve({ ...request, agent: "plan" });
      expect(createRun).toHaveBeenCalledOnce();
    });

    it("launches a plan request on the native profile and hands the run a turn port that offers it", () => {
      const { host, createRun, request } = agentHost("native");

      host.launchResolver.resolve({ ...request, agent: "plan" });

      expect(createRun).toHaveBeenCalledOnce();
    });

    it.each(["direct", "code-mode"] as const)(
      "refuses a plan request on the governed %s profile before the confirmation is consumed or a run exists",
      (profile) => {
        const { host, createRun, request } = agentHost(profile);

        expect(() => host.launchResolver.resolve({ ...request, agent: "plan" })).toThrow(
          CodingRuntimeAgentUnsupportedError,
        );
        expect(createRun).not.toHaveBeenCalled();
        // The one-use confirmation survived the refusal: the same start without the agent proceeds.
        host.launchResolver.resolve(request);
        expect(createRun).toHaveBeenCalledOnce();
      },
    );

    it.each([
      [undefined, CodingRuntimeMcpServerUnavailableError],
      [{ mcpServers: { docs: "a".repeat(64) } }, CodingRuntimeMcpServerUnavailableError],
      ["unrecorded", CodingRuntimeRetryBindingChangedError],
    ] as const)(
      "refuses named MCP selection without a backend snapshot (predecessor %j)",
      (predecessor, error) => {
        const { host, createRun, request } = agentHost("direct");
        expect(() =>
          host.launchResolver.resolve({
            ...request,
            mcpServers: ["docs"],
            retryPredecessorIdentities: predecessor,
          }),
        ).toThrow(error);
        expect(createRun).not.toHaveBeenCalled();
        // The corrected request does not need another one-use confirmation.
        host.launchResolver.resolve(request);
        expect(createRun).toHaveBeenCalledOnce();
      },
    );

    it("refuses configured MCP on an unavailable runtime before consuming the confirmation", () => {
      const { host, createRun, request } = agentHost("direct", "unavailable");
      expect(() => host.launchResolver.resolve({ ...request, mcpServers: ["docs"] })).toThrow(
        /^mcp-runtime-unsupported$/u,
      );
      expect(createRun).not.toHaveBeenCalled();
      host.launchResolver.resolve(request);
      expect(createRun).toHaveBeenCalledOnce();
    });

    const visibleMcpServer: McpServerDefinition = {
      name: "docs",
      description: undefined,
      enabled: true,
      transport: { kind: "remote", url: "https://docs.example.test/mcp" },
      tools: { list: "read" },
    };

    it.each([
      [undefined, /^mcp-runtime-unsupported$/u],
      [
        { mcpServers: { docs: mcpServerDefinitionSha256(visibleMcpServer) } },
        /^mcp-runtime-unsupported$/u,
      ],
      [{ mcpServers: { docs: "0".repeat(64) } }, /^retry-binding-changed$/u],
      ["unrecorded", /^retry-binding-changed$/u],
    ] as const)(
      "refuses an unavailable runtime even when its backend returns an enabled server (%j)",
      (retryPredecessorIdentities, reason) => {
        const fixture = workspaceFixture();
        const confirmations = confirmationFixture();
        const consume = vi.spyOn(confirmations.consumer, "consume");
        const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
          backendRun(input.request.runId),
        );
        const admitMcpServers = (request: ProductionRuntimeBackendInput["request"]) => ({
          ...request,
          mcpServerDefinitions: [visibleMcpServer],
        });
        const host = createProductionCodingRuntimeHost(
          resolverFor(fixture, createRun, confirmations.consumer, undefined, {
            backend: {
              createRun,
              toolProfile: "direct",
              configuredMcpSelection: "unavailable",
              admitMcpServers,
            },
          }),
        );
        if (host === undefined) throw new Error("expected qualified host");
        const request = {
          ...launchRequest(fixture.workspace),
          mcpServers: [visibleMcpServer.name],
          retryPredecessorIdentities,
        };
        confirmations.issue(
          resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request, {
            admitMcpServers,
          }),
        );
        expect(() => host.launchResolver.resolve(request)).toThrow(reason);
        expect(consume).not.toHaveBeenCalled();
        expect(createRun).not.toHaveBeenCalled();
      },
    );

    it("refuses a reserved MCP server name before the confirmation is consumed or a run exists", () => {
      const fixture = workspaceFixture();
      const confirmations = confirmationFixture();
      const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
        backendRun(input.request.runId),
      );
      let clash = true;
      const admitMcpServers = vi.fn((admitted: ProductionRuntimeBackendInput["request"]) => {
        if (clash) throw new CodingRuntimeMcpServerNameReservedError();
        return { ...admitted, mcpServerDefinitions: [] };
      });
      const host = createProductionCodingRuntimeHost(
        resolverFor(fixture, createRun, confirmations.consumer, undefined, {
          backend: { createRun, toolProfile: "native", admitMcpServers },
        }),
      );
      if (host === undefined) throw new Error("expected qualified host");
      const request = launchRequest(fixture.workspace);
      // The person confirmed the start the renamed registry admits: no configured server.
      confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request, {
          admitMcpServers: (admitted) => ({ ...admitted, mcpServerDefinitions: [] }),
        }),
      );

      // A caller can never supply the snapshot: admission always takes its own (#4698).
      const forged = { ...request, mcpServerDefinitions: [{ name: "forged" }] };
      expect(() => host.launchResolver.resolve(forged as unknown as typeof request)).toThrow(
        CodingRuntimeMcpServerNameReservedError,
      );
      expect(admitMcpServers.mock.calls[0]?.[0]).not.toHaveProperty("mcpServerDefinitions");
      expect(createRun).not.toHaveBeenCalled();
      // The person renamed their server: the same confirmation still starts the run.
      clash = false;
      host.launchResolver.resolve(request);
      expect(createRun).toHaveBeenCalledOnce();
      expect(admitMcpServers).toHaveBeenCalledTimes(2);
      // The admitted snapshot is what the run is launched with (#4698).
      expect(createRun.mock.calls[0]?.[0].request.mcpServerDefinitions).toEqual([]);
    });

    const SEARCH_IDENTITY = mcpServerDefinitionSha256({
      name: "search",
      description: undefined,
      enabled: true,
      transport: { kind: "remote", url: "https://search.example.test/mcp" },
      tools: {},
    });

    // #4698 review: the launch names the configured servers it admitted, so the run's frozen start
    // selection states them and a Retry can never widen to a server enabled later.
    // A server chosen by name that is disabled or gone refuses the start instead of running without
    // it (restoring it mends that), and a Retry refuses a server whose definition changed since its
    // predecessor admitted it as changed (only a new task mends that), even beside a missing one.
    it.each([
      [undefined, undefined, ["docs", "search"]],
      [["search"], undefined, ["search"]],
      [[], undefined, []],
      [["search", "off"], undefined, "missing"],
      [["search", "gone"], undefined, "missing"],
      [["search"], { mcpServers: { search: SEARCH_IDENTITY } }, ["search"]],
      [["search", "gone"], { mcpServers: { search: SEARCH_IDENTITY } }, "missing"],
      [["search"], { mcpServers: { search: "0".repeat(64) } }, "changed"],
      [["search", "gone"], { mcpServers: { search: "0".repeat(64) } }, "changed"],
      // A predecessor that recorded nothing proves no server: any server, chosen by name or as
      // every enabled one, needs a new task with fresh consent; none still starts.
      [["search"], "unrecorded", "changed"],
      [undefined, "unrecorded", "changed"],
      [[], "unrecorded", []],
    ] as const)(
      "admits the MCP servers %j (predecessor %j) as %j",
      (selection, predecessor, admitted) => {
        const fixture = workspaceFixture();
        const confirmations = confirmationFixture();
        const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
          backendRun(input.request.runId),
        );
        const server = (name: string, enabled = true): McpServerDefinition => ({
          name,
          description: undefined,
          enabled,
          transport: { kind: "remote", url: `https://${name}.example.test/mcp` },
          tools: {},
        });
        const admitMcpServers = (
          request: ProductionRuntimeBackendInput["request"],
        ): ProductionRuntimeBackendInput["request"] => ({
          ...request,
          mcpServerDefinitions: [server("docs"), server("off", false), server("search")],
        });
        const host = createProductionCodingRuntimeHost(
          resolverFor(fixture, createRun, confirmations.consumer, undefined, {
            backend: { createRun, toolProfile: "native", admitMcpServers },
          }),
        );
        if (host === undefined) throw new Error("expected qualified host");
        const request = {
          ...launchRequest(fixture.workspace),
          ...(selection === undefined ? {} : { mcpServers: [...selection] }),
          ...(predecessor === undefined ? {} : { retryPredecessorIdentities: predecessor }),
        };
        confirmations.issue(
          resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request, {
            admitMcpServers,
          }),
        );
        if (admitted === "missing" || admitted === "changed") {
          expect(() => host.launchResolver.resolve(request)).toThrow(
            admitted === "missing"
              ? CodingRuntimeMcpServerUnavailableError
              : CodingRuntimeRetryBindingChangedError,
          );
          expect(createRun).not.toHaveBeenCalled();
          return;
        }
        const launch = host.launchResolver.resolve(request);
        expect(launch.admittedMcpServers).toEqual(admitted);
        expect(Object.keys(launch.admittedIdentities?.mcpServers ?? {})).toEqual(admitted);
      },
    );

    // #4698 review: the start confirmation binds the configured servers the run admits, so a
    // registry change between confirmation and launch is another claim, and the start is refused.
    it("refuses a start whose admitted MCP servers changed after its confirmation", () => {
      const fixture = workspaceFixture();
      const confirmations = confirmationFixture();
      const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
        backendRun(input.request.runId),
      );
      let url = "https://docs.example.test/mcp";
      const admitMcpServers = (
        request: ProductionRuntimeBackendInput["request"],
      ): ProductionRuntimeBackendInput["request"] => ({
        ...request,
        mcpServerDefinitions: [
          {
            name: "docs",
            description: undefined,
            enabled: true,
            transport: { kind: "remote", url },
            tools: {},
          },
        ],
      });
      const host = createProductionCodingRuntimeHost(
        resolverFor(fixture, createRun, confirmations.consumer, undefined, {
          backend: { createRun, toolProfile: "native", admitMcpServers },
        }),
      );
      if (host === undefined) throw new Error("expected qualified host");
      const request = launchRequest(fixture.workspace);
      const claim = resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request, {
        admitMcpServers,
      });
      expect(
        resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request).bindingDigest,
      ).not.toBe(claim.bindingDigest);
      confirmations.issue(claim);
      url = "https://elsewhere.example.test/mcp";
      expect(() => host.launchResolver.resolve(request)).toThrow("runtime-start-unconfirmed");
      expect(createRun).not.toHaveBeenCalled();
    });

    it.each(["native", "direct", "code-mode"] as const)(
      "launches an explicit default-agent request on the %s profile",
      (profile) => {
        const { host, createRun, request } = agentHost(profile);

        host.launchResolver.resolve({ ...request, agent: "build" });

        expect(createRun).toHaveBeenCalledOnce();
      },
    );

    it("refuses a plan request for a Codex subscription run, which has no agent concept", () => {
      const fixture = workspaceFixture();
      const confirmations = confirmationFixture();
      const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
        backendRun(input.request.runId),
      );
      const host = createProductionCodingRuntimeHost(
        resolverFor(fixture, createRun, confirmations.consumer, undefined, {
          backend: { createRun, toolProfile: "native" },
        }),
      );
      if (host === undefined) throw new Error("expected qualified host");
      const request = {
        ...launchRequest(fixture.workspace),
        runtimePreference: "codex-subscription" as const,
      };
      confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request),
      );

      expect(() => host.launchResolver.resolve({ ...request, agent: "plan" })).toThrow(
        CodingRuntimeAgentUnsupportedError,
      );
      expect(createRun).not.toHaveBeenCalled();
    });

    it("keeps the backend's selectable agents on the run's turn port through the explicit-skill binding", async () => {
      const selectableAgents = ["build", "plan"] as const;
      const submitTurn = vi.fn(() => Promise.resolve(true));
      const bound = bindExplicitSkillTurns(
        {
          submitTurn,
          selectableAgents,
          abortTurn: () => Promise.resolve(true),
          waitForTerminal: () => Promise.resolve("succeeded" as const),
        },
        createExplicitSkillInvocationTracker(createServerApprovedSkillCatalog()),
      );

      expect(bound.selectableAgents).toEqual(["build", "plan"]);
      await bound.submitTurn("run-1", "plan it", undefined, "plan");
      expect(submitTurn).toHaveBeenCalledWith("run-1", "plan it", undefined, "plan");
    });

    // ADR-0137 D10: a delivered message joins the running turn and starts none, so the binding
    // forwards the prompt-input operations untouched and never lets one rewrite that turn's
    // explicit-skill request; the admitted inputs of a turn ride as one more argument.
    it("keeps the backend's prompt-input operations through the explicit-skill binding", async () => {
      const admitPromptInputs = vi.fn(() => ({
        ok: false as const,
        reason: "turn-not-running" as const,
      }));
      const deliverPrompt = vi.fn(() => Promise.resolve(true));
      const submitTurn = vi.fn(() => Promise.resolve(true));
      const tracker = createExplicitSkillInvocationTracker(createServerApprovedSkillCatalog());
      const observeTurn = vi.spyOn(tracker, "observeTurn");
      const clear = vi.spyOn(tracker, "clear");
      const bound = bindExplicitSkillTurns(
        {
          submitTurn,
          admitPromptInputs,
          deliverPrompt,
          abortTurn: () => Promise.resolve(true),
          waitForTerminal: () => Promise.resolve("succeeded" as const),
        },
        tracker,
      );

      expect(bound.admitPromptInputs).toBe(admitPromptInputs);
      expect(bound.deliverPrompt).toBe(deliverPrompt);
      const inputs = { files: [], fileBytes: 0, referenceCount: 0, delivery: "steer" as const };
      await bound.deliverPrompt?.("run-1", "steer it", inputs);
      expect(deliverPrompt).toHaveBeenCalledExactlyOnceWith("run-1", "steer it", inputs);
      expect(observeTurn).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();

      await bound.submitTurn("run-1", "plain", undefined, undefined);
      expect(submitTurn).toHaveBeenLastCalledWith("run-1", "plain", undefined, undefined);
      await bound.submitTurn("run-1", "with files", undefined, undefined, inputs);
      expect(submitTurn).toHaveBeenLastCalledWith(
        "run-1",
        "with files",
        undefined,
        undefined,
        inputs,
      );
    });

    // ADR-0137 D10 (C02, S15): the first prompt's references and slash command exist on the native
    // service only; another profile refuses them before the one-use confirmation is spent.
    describe("first-prompt references and slash command at launch", () => {
      const references = [{ path: "src/app.ts" }];
      const command = { name: "review" };

      it.each([
        ["references", { references }],
        ["a command", { command }],
        ["both", { references, command }],
      ])("launches a native start that carries %s", (_label, inputs) => {
        const { host, createRun, request } = agentHost("native");

        host.launchResolver.resolve({ ...request, ...inputs });

        expect(createRun).toHaveBeenCalledOnce();
      });

      it.each(["direct", "code-mode"] as const)(
        "refuses references and a command on the governed %s profile before the confirmation is consumed",
        (profile) => {
          const { host, createRun, request } = agentHost(profile);

          expect(() => host.launchResolver.resolve({ ...request, references })).toThrow(
            CodingRuntimeInputsUnsupportedError,
          );
          expect(() => host.launchResolver.resolve({ ...request, command })).toThrow(
            CodingRuntimeInputsUnsupportedError,
          );
          expect(createRun).not.toHaveBeenCalled();
          // The one-use confirmation survived both refusals: the plain start proceeds.
          host.launchResolver.resolve(request);
          expect(createRun).toHaveBeenCalledOnce();
        },
      );

      it("refuses references and a command for a Codex subscription run, which takes neither", () => {
        const fixture = workspaceFixture();
        const confirmations = confirmationFixture();
        const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
          backendRun(input.request.runId),
        );
        const host = createProductionCodingRuntimeHost(
          resolverFor(fixture, createRun, confirmations.consumer, undefined, {
            backend: { createRun, toolProfile: "native" },
          }),
        );
        if (host === undefined) throw new Error("expected qualified host");
        const request = {
          ...launchRequest(fixture.workspace),
          runtimePreference: "codex-subscription" as const,
        };
        confirmations.issue(
          resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request),
        );

        expect(() => host.launchResolver.resolve({ ...request, references })).toThrow(
          CodingRuntimeInputsUnsupportedError,
        );
        expect(() => host.launchResolver.resolve({ ...request, command })).toThrow(
          CodingRuntimeInputsUnsupportedError,
        );
        expect(createRun).not.toHaveBeenCalled();
      });
    });

    it("keeps the backend's command operations through the explicit-skill binding", async () => {
      const listCommands = vi.fn(() => Promise.resolve([{ name: "review" }]));
      const admitCommand = vi.fn((_runId: string, inputs: unknown) =>
        Promise.resolve({ ok: true as const, inputs }),
      );
      const submitTurn = vi.fn(() => Promise.resolve(true));
      const tracker = createExplicitSkillInvocationTracker(createServerApprovedSkillCatalog());
      const observeTurn = vi.spyOn(tracker, "observeTurn");
      const bound = bindExplicitSkillTurns(
        {
          submitTurn,
          listCommands,
          admitCommand: admitCommand as never,
          abortTurn: () => Promise.resolve(true),
          waitForTerminal: () => Promise.resolve("succeeded" as const),
        },
        tracker,
      );

      expect(bound.listCommands).toBe(listCommands);
      expect(bound.admitCommand).toBe(admitCommand);
      // Listing the commands of a run starts and settles nothing, so it never touches the tracker.
      await bound.listCommands?.("run-1");
      expect(observeTurn).not.toHaveBeenCalled();
    });

    it("offers no command operation through the binding when the backend has none", () => {
      const bound = bindExplicitSkillTurns(
        {
          submitTurn: () => Promise.resolve(true),
          abortTurn: () => Promise.resolve(true),
          waitForTerminal: () => Promise.resolve("succeeded" as const),
        },
        createExplicitSkillInvocationTracker(createServerApprovedSkillCatalog()),
      );
      expect(bound.listCommands).toBeUndefined();
      expect(bound.admitCommand).toBeUndefined();
    });

    it("offers no prompt-input operation through the binding when the backend has none", () => {
      const bound = bindExplicitSkillTurns(
        {
          submitTurn: () => Promise.resolve(true),
          abortTurn: () => Promise.resolve(true),
          waitForTerminal: () => Promise.resolve("succeeded" as const),
        },
        createExplicitSkillInvocationTracker(createServerApprovedSkillCatalog()),
      );
      expect(bound.admitPromptInputs).toBeUndefined();
      expect(bound.deliverPrompt).toBeUndefined();
    });

    // C09 lab walk: the binding rebuilt the port member by member and dropped `listSchedules` and
    // `turnWaitExpired`, so neither reached a real run. Every member the backend offers survives.
    it("hands on every member of the backend's turn port, wrapping only the turn lifecycle", () => {
      const member = (): never => {
        throw new Error("not called");
      };
      const port: Required<ProductionRuntimeTurnPort> = {
        submitTurn: () => Promise.resolve(true),
        selectableAgents: ["build"],
        customAgents: true,
        admitPromptInputs: member,
        deliverPrompt: member,
        listCommands: member,
        admitCommand: member,
        listMentions: member,
        listMcpServers: member,
        mcpAuthorization: {} as never,
        abortTurn: () => Promise.resolve(true),
        turnWaitExpired: () => true,
        waitForTerminal: () => Promise.resolve("succeeded" as const),
        revertTurn: member,
        revertState: member,
        commitStagedRevert: member,
        listSchedules: member,
        listInbox: member,
        actOnInbox: member,
      };
      const bound = bindExplicitSkillTurns(
        port,
        createExplicitSkillInvocationTracker(createServerApprovedSkillCatalog()),
      );

      expect(Object.keys(bound).sort()).toEqual(Object.keys(port).sort());
      const wrapped = new Set(["submitTurn", "abortTurn", "waitForTerminal"]);
      for (const key of Object.keys(port) as (keyof ProductionRuntimeTurnPort)[]) {
        if (!wrapped.has(key)) expect(bound[key], key).toBe(port[key]);
      }
      expect(bound.turnWaitExpired?.("run-1")).toBe(true);
    });
  });

  // KfQ 3954841973: a backend process (plus its HTTP/SSE client and tool bridge) was already
  // spawned by `createRun` below by the time the lease broker rejects attachment -- verifies the
  // already-built backend is disposed instead of leaked when that happens.
  describe("Jira Pod admission at launch (owner decision 2026-10-30)", () => {
    const POD = "d5f5681e-ce98-4c3c-b27e-51d707c9d018";
    const BOUND: CodingJiraPodBinding = {
      podId: POD,
      authenticationGeneration: 3,
      verificationRevision: 1,
    };

    function fakePods(resolution: CodingJiraPodResolution) {
      const pods = {
        resolve: vi.fn(() => resolution),
        recordBind: vi.fn(),
        connections: vi.fn(),
        attach: vi.fn(),
        close: vi.fn(),
        closeRun: vi.fn(() => Promise.resolve()),
      };
      return { pods, port: pods as unknown as CodingJiraPods };
    }

    function jiraHost(
      options: {
        readonly resolution?: CodingJiraPodResolution;
        readonly toolProfile?: OpenCodeToolProfile;
        readonly withPods?: boolean;
        readonly durationMinutes?: number;
      } = {},
    ) {
      const fixture = workspaceFixture(options.durationMinutes);
      const confirmations = confirmationFixture();
      const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
        backendRun(input.request.runId),
      );
      const { pods, port } = fakePods(options.resolution ?? { ok: true, binding: BOUND });
      const host = createProductionCodingRuntimeHost(
        resolverFor(fixture, createRun, confirmations.consumer, undefined, {
          backend: { createRun, toolProfile: options.toolProfile ?? "native" },
          ...(options.withPods === false ? {} : { jiraPods: port }),
        }),
      );
      if (host === undefined) throw new Error("expected qualified host");
      const request = launchRequest(fixture.workspace);
      return { host, createRun, pods, confirmations, fixture, request };
    }

    it("binds admin opt-in to the confirmation and exposes live scopes only through the run envelope", () => {
      const { host, createRun, confirmations, fixture, request } = jiraHost();
      confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(fixture.authority, {
          ...request,
          jiraPod: BOUND,
          connectorScopes: ["issue-tracker.admin"],
        }),
      );
      host.launchResolver.resolve({
        ...request,
        jiraPodId: POD,
        connectorScopes: ["issue-tracker.admin"],
      });
      const launched = createRun.mock.calls[0]?.[0];
      expect(launched?.context.connectorScopes).toContain("issue-tracker.admin");
      expect(launched?.jiraAuthority?.currentScopes("discovery")).toContain("issue-tracker.admin");
      expect(launched?.jiraAuthority?.currentScopes("effect")).toBeUndefined();
    });
    // #4698 review: a Retry that keeps the Jira administration grant binds only the credential
    // identity its predecessor was admitted with; another token, another account or a predecessor
    // that recorded none refuses the start before the confirmation is consumed or a run exists.
    it.each([
      ["the same identity", { mcpServers: {}, jiraPod: codingJiraPodBindingSha256(BOUND) }, true],
      [
        "a replaced token",
        {
          mcpServers: {},
          jiraPod: codingJiraPodBindingSha256({ ...BOUND, authenticationGeneration: 2 }),
        },
        false,
      ],
      ["no recorded identity", { mcpServers: {} }, false],
      ["a predecessor that recorded nothing", "unrecorded", false],
    ] as const)(
      "lets an administrative Retry keep its grant only for %s",
      (_label, predecessor, admitted) => {
        const { host, createRun, pods, confirmations, fixture, request } = jiraHost();
        confirmations.issue(
          resolveProductionRuntimeStartConfirmationClaim(fixture.authority, {
            ...request,
            jiraPod: BOUND,
            connectorScopes: ["issue-tracker.admin"],
          }),
        );
        const retry = {
          ...request,
          jiraPodId: POD,
          connectorScopes: ["issue-tracker.admin"],
          retryPredecessorIdentities: predecessor,
        } as const;
        if (admitted) {
          const launch = host.launchResolver.resolve(retry);
          expect(launch.admittedIdentities?.jiraPod).toBe(codingJiraPodBindingSha256(BOUND));
          expect(createRun).toHaveBeenCalledOnce();
          return;
        }
        // The Pod is live, so no restore mends this: the wire says only a new task helps.
        expect(() => host.launchResolver.resolve(retry)).toThrow(
          CodingRuntimeRetryBindingChangedError,
        );
        expect(pods.recordBind).toHaveBeenCalledWith(
          "run-1",
          { outcome: "refused", reason: "pod-changed" },
          expect.arrayContaining(["issue-tracker.admin"]),
        );
        expect(createRun).not.toHaveBeenCalled();
      },
    );

    it("keeps a reading Retry on the live Pod identity", () => {
      const { host, createRun, confirmations, fixture, request } = jiraHost();
      confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(fixture.authority, {
          ...request,
          jiraPod: BOUND,
        }),
      );
      host.launchResolver.resolve({
        ...request,
        jiraPodId: POD,
        retryPredecessorIdentities: "unrecorded",
      });
      expect(createRun.mock.calls[0]?.[0].request.jiraPod).toEqual(BOUND);
    });

    it("binds Jira private cleanup to the existing run controller through normal manager stop", async () => {
      const { host, createRun, confirmations, fixture, request, pods } = jiraHost();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(fixture.nowMs());
      confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(fixture.authority, {
          ...request,
          jiraPod: BOUND,
        }),
      );
      const launch = host.launchResolver.resolve({ ...request, jiraPodId: POD });
      const manager = host.createManager(vi.fn());
      const backend = createRun.mock.calls[0]?.[0];
      const authority = backend?.jiraAuthority;
      if (
        authority === undefined ||
        !("signal" in authority) ||
        !(authority.signal instanceof AbortSignal)
      )
        throw new TypeError("Missing bound Jira run lifetime signal");
      expect(authority.signal.aborted).toBe(false);
      await manager.start({
        ...launch,
        runId: request.runId,
        workspaceRoot: fixture.workspace,
        requestedMode: request.requestedMode,
      });
      await manager.stop(request.runId);
      expect(authority.signal.aborted).toBe(true);
      expect(pods.closeRun).toHaveBeenCalledWith(request.runId);
    });

    async function idleRun(durationMinutes = 1) {
      const h = jiraHost({ durationMinutes });
      vi.useFakeTimers();
      const mintedAt = h.fixture.nowMs();
      vi.setSystemTime(mintedAt);
      h.confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(h.fixture.authority, {
          ...h.request,
          jiraPod: BOUND,
        }),
      );
      const launch = h.host.launchResolver.resolve({ ...h.request, jiraPodId: POD });
      const backend = h.createRun.mock.calls[0]?.[0];
      const signal = backend?.jiraAuthority?.signal;
      if (backend === undefined || signal === undefined)
        throw new TypeError("Missing bound run lifetime");
      const manager = h.host.createManager(vi.fn());
      await manager.start({
        ...launch,
        runId: h.request.runId,
        workspaceRoot: h.fixture.workspace,
        requestedMode: h.request.requestedMode,
      });
      const expiresAt = Math.min(
        Date.parse(backend.context.expiresAt),
        mintedAt + backend.context.budget.maxRuntimeMs,
      );
      return { ...h, backend, signal, manager, expiresAt, remainingMs: expiresAt - mintedAt };
    }

    function idlePrivateSession(run: Awaited<ReturnType<typeof idleRun>>, withInput: boolean) {
      const custody = privateJiraCustodyFixture("jira.login");
      custody.advance(Date.now() - (custody.binding.expiresAt - 60_000));
      const binding: JiraHumanInputBinding = {
        ...custody.binding,
        context: {
          kind: "coding",
          taskId: run.backend.context.taskId,
          runId: run.request.runId,
          callId: "idle-login",
        },
        authority: run.backend.minted.authorityRef,
        expiresAt: Date.now() + 60_000,
      };
      const sessionScope = { ...jiraSessionBindingForInput(binding), expiresAt: run.expiresAt };
      const selection = withInput
        ? (() => {
            const pending = custody.inputs.prepare(binding);
            const ready = custody.inputs.submit(pending.requestId, binding, pending.revision, {
              password: "synthetic-idle-test-password",
            });
            return { requestId: ready.requestId, revision: ready.revision, binding };
          })()
        : undefined;
      const baseUrl = "https://jira.example.invalid/context";
      const cookie = { name: "JSESSIONID", value: "synthetic-idle-test-cookie" };
      const fetchImpl = vi.fn<typeof fetch>((input, init) => {
        const url = privateFixtureUrl(input);
        if (url === `${baseUrl}/rest/api/2/myself`)
          return Promise.resolve(Response.json({ key: "actor-key", name: "Native Actor" }));
        if (url !== `${baseUrl}/rest/auth/1/session`)
          return Promise.reject(new TypeError("Unexpected private fixture URL"));
        if (init?.method === "POST") return Promise.resolve(Response.json({ session: cookie }));
        if (init?.method === "GET") return Promise.resolve(Response.json({ name: "Native Actor" }));
        if (init?.method === "DELETE") return Promise.resolve(new Response(null, { status: 204 }));
        return Promise.reject(new TypeError("Unexpected private fixture method"));
      });
      const options = {
        baseUrl,
        authRef: binding.authRef,
        credentials: custody.executionResolver,
        fetchImpl,
      };
      const vaultReads = vi.spyOn(custody.vault, "get");
      const vaultLists = vi.spyOn(custody.vault, "list");
      const vaultWrites = vi.spyOn(custody.vault, "compareAndSet");
      const ports = createJiraPrivatePorts(
        options,
        options,
        {
          invocationId: "idle-login",
          correlationId: run.request.runId,
          signal: run.signal,
          beforeEffect: () => true,
        },
        {
          sessionScope,
          lifetimeSignal: run.signal,
          ...(selection === undefined ? {} : { selection }),
        },
      );
      return {
        ...custody,
        ports,
        fetchImpl,
        sessionScope,
        cookie,
        vaultReads,
        vaultLists,
        vaultWrites,
      };
    }

    it.each([1, 2])(
      "expires an entirely idle run at its accepted %s-minute boundary and logs out once",
      async (minutes) => {
        const run = await idleRun(minutes);
        const f = idlePrivateSession(run, true);
        try {
          expect(await f.ports.identity.perform("login", {})).toMatchObject({
            ok: true,
            body: { sessionEstablished: true },
          });
          const reference = jiraPrivateSessionReference(f.sessionScope);
          f.advance(run.remainingMs - 1);
          run.fixture.advanceNow(run.remainingMs - 1);
          await vi.advanceTimersByTimeAsync(run.remainingMs - 1);
          expect(run.signal.aborted).toBe(false);
          expect(f.sealedPortEntries.get(reference)).toContain(f.cookie.value);
          expect(
            f.fetchImpl.mock.calls.filter(([, init]) => init?.method === "DELETE"),
          ).toHaveLength(0);
          f.advance(1);
          run.fixture.advanceNow(1);
          await vi.advanceTimersByTimeAsync(1);
          // No authority query, tool call, manager stop or manual abort triggers this transition.
          expect(run.signal.aborted).toBe(true);
          expect(f.sealedPortEntries.has(reference)).toBe(false);
          const logout = f.fetchImpl.mock.calls.filter(([, init]) => init?.method === "DELETE");
          expect(logout).toHaveLength(1);
          const logoutInput = logout[0]?.[0];
          if (logoutInput === undefined) throw new TypeError("Missing logout request");
          expect(privateFixtureUrl(logoutInput)).toBe(
            "https://jira.example.invalid/context/rest/auth/1/session",
          );
          expect(new Headers(logout[0]?.[1]?.headers).get("cookie")).toBe(
            `JSESSIONID=${f.cookie.value}`,
          );
          expect(new Headers(logout[0]?.[1]?.headers).has("authorization")).toBe(false);
          expect(logout[0]?.[1]?.body).toBeUndefined();
          await vi.advanceTimersByTimeAsync(run.remainingMs);
          expect(
            f.fetchImpl.mock.calls.filter(([, init]) => init?.method === "DELETE"),
          ).toHaveLength(1);
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          await run.manager.stop(run.request.runId);
          await f.ports.finish();
        }
      },
    );

    it("expires an idle run without opening or allocating unused private custody", async () => {
      const run = await idleRun();
      const f = idlePrivateSession(run, false);
      const before = [...f.sealedPortEntries];
      try {
        f.advance(run.remainingMs);
        run.fixture.advanceNow(run.remainingMs);
        await vi.advanceTimersByTimeAsync(run.remainingMs);
        expect(run.signal.aborted).toBe(true);
        expect(f.fetchImpl).not.toHaveBeenCalled();
        expect(f.vaultReads).not.toHaveBeenCalled();
        expect(f.vaultLists).not.toHaveBeenCalled();
        expect(f.vaultWrites).not.toHaveBeenCalled();
        expect([...f.sealedPortEntries]).toEqual(before);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        await run.manager.stop(run.request.runId);
        await f.ports.finish();
      }
    });

    it.each(["stop", "revoke"])(
      "clears the single idle-expiry impulse on normal %s",
      async (end) => {
        const run = await idleRun();
        expect(vi.getTimerCount()).toBe(1);
        if (end === "stop") await run.manager.stop(run.request.runId);
        else await run.backend.authorityLifecycle.revokeRuntime(run.request.runId);
        expect(run.signal.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(run.remainingMs * 2);
        expect(vi.getTimerCount()).toBe(0);
        await run.manager.stop(run.request.runId);
      },
    );

    it("refuses an administrative launch under a confirmation that approved ordinary Jira access", () => {
      const { host, createRun, confirmations, fixture, request } = jiraHost();
      confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(fixture.authority, {
          ...request,
          jiraPod: BOUND,
        }),
      );
      expect(() =>
        host.launchResolver.resolve({
          ...request,
          jiraPodId: POD,
          connectorScopes: ["issue-tracker.admin"],
        }),
      ).toThrow("runtime-start-unconfirmed");
      expect(createRun).not.toHaveBeenCalled();
    });

    it("binds the chosen Pod's identity into the confirmation claim and hands it to the backend", () => {
      const { host, createRun, pods, confirmations, fixture, request } = jiraHost();
      confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(fixture.authority, {
          ...request,
          jiraPod: BOUND,
        }),
      );

      host.launchResolver.resolve({ ...request, jiraPodId: POD });

      expect(pods.resolve).toHaveBeenCalledWith(POD);
      expect(pods.recordBind).toHaveBeenCalledWith(
        "run-1",
        { outcome: "bound" },
        expect.arrayContaining(["issue-tracker.read", "issue-tracker.write"]),
      );
      expect(createRun.mock.calls[0]?.[0].request.jiraPod).toEqual(BOUND);
    });

    it("refuses a confirmation issued for another Pod credential, so the binding cannot be swapped", () => {
      const { host, createRun, confirmations, fixture, request } = jiraHost();
      confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(fixture.authority, {
          ...request,
          jiraPod: { ...BOUND, authenticationGeneration: 2 },
        }),
      );

      expect(() => host.launchResolver.resolve({ ...request, jiraPodId: POD })).toThrow(
        "runtime-start-unconfirmed",
      );
      expect(createRun).not.toHaveBeenCalled();
    });

    it("keeps a claim without a Pod from starting a run that names one", () => {
      const { host, createRun, confirmations, fixture, request } = jiraHost();
      confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request),
      );

      expect(() => host.launchResolver.resolve({ ...request, jiraPodId: POD })).toThrow(
        "runtime-start-unconfirmed",
      );
      expect(createRun).not.toHaveBeenCalled();
    });

    it("does not change the claim, or the run, of a start without a Pod", () => {
      const { host, createRun, pods, confirmations, fixture, request } = jiraHost();
      confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request),
      );

      host.launchResolver.resolve(request);

      expect(pods.resolve).not.toHaveBeenCalled();
      expect(createRun.mock.calls[0]?.[0].request.jiraPod).toBeUndefined();
    });

    it.each(["pod-not-found", "pod-not-ready", "unavailable"] as const)(
      "refuses a %s Pod before the confirmation is consumed or a run exists",
      (reason) => {
        const { host, createRun, pods, confirmations, fixture, request } = jiraHost({
          resolution: { ok: false, reason },
        });
        confirmations.issue(
          resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request),
        );

        expect(() => host.launchResolver.resolve({ ...request, jiraPodId: POD })).toThrow(
          expect.objectContaining({ reason }),
        );
        expect(() => host.launchResolver.resolve({ ...request, jiraPodId: POD })).toThrow(
          CodingRuntimeJiraPodRefusedError,
        );
        expect(pods.recordBind).toHaveBeenCalledWith(
          "run-1",
          { outcome: "refused", reason },
          expect.arrayContaining(["issue-tracker.read", "issue-tracker.write"]),
        );
        expect(createRun).not.toHaveBeenCalled();
        // The one-use confirmation survived: the same start without the Pod proceeds.
        host.launchResolver.resolve(request);
        expect(createRun).toHaveBeenCalledOnce();
      },
    );

    it.each(["direct", "code-mode"] as const)(
      "refuses a Pod on the governed %s profile, which has no MCP relay",
      (toolProfile) => {
        const { host, createRun, pods, request } = jiraHost({ toolProfile });

        expect(() => host.launchResolver.resolve({ ...request, jiraPodId: POD })).toThrow(
          expect.objectContaining({ reason: "unsupported-runtime" }),
        );
        expect(pods.resolve).not.toHaveBeenCalled();
        expect(createRun).not.toHaveBeenCalled();
      },
    );

    it("refuses a Pod for a Codex subscription run", () => {
      const { host, createRun, request } = jiraHost();

      expect(() =>
        host.launchResolver.resolve({
          ...request,
          runtimePreference: "codex-subscription",
          jiraPodId: POD,
        }),
      ).toThrow(expect.objectContaining({ reason: "unsupported-runtime" }));
      expect(createRun).not.toHaveBeenCalled();
    });

    it("refuses a Pod when this deployment composes no Jira Pod service", () => {
      const { host, createRun, request } = jiraHost({ withPods: false });

      expect(() => host.launchResolver.resolve({ ...request, jiraPodId: POD })).toThrow(
        expect.objectContaining({ reason: "unavailable" }),
      );
      expect(createRun).not.toHaveBeenCalled();
    });
  });

  it.for(["unsupported-runtime", "pod-unavailable", "confirmation-unconfirmed"] as const)(
    "records a GitHub binding refusal without an unbind for %s",
    async (reason, { onTestFinished }) => {
      const workspace = workspaceFixture();
      const confirmations = confirmationFixture();
      const request = {
        ...launchRequest(workspace.workspace),
        runId: "github-coding-activity-test",
      };
      const github = await createCodingGitHubPodFixture(request.runId, onTestFinished);
      const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
        backendRun(input.request.runId),
      );
      const host = createProductionCodingRuntimeHost(
        resolverFor(workspace, createRun, confirmations.consumer, undefined, {
          backend: {
            createRun,
            toolProfile: reason === "unsupported-runtime" ? "direct" : "native",
          },
          githubPods: github.native,
        }),
      );
      if (host === undefined) throw new Error("Missing qualified GitHub host");
      github.activity.clear();
      const githubPodId =
        reason === "pod-unavailable" ? "d5f5681e-ce98-4c3c-b27e-51d707c9d018" : github.view.id;
      expect(() => host.launchResolver.resolve({ ...request, githubPodId })).toThrow();
      await github.native.closeRun(request.runId);
      expect(createRun).not.toHaveBeenCalled();
      expect(github.activity.events).toHaveLength(1);
      expect(github.activity.events[0]).toMatchObject({
        op: "github.pod.activity",
        correlationId: request.runId,
        extra: { action: "bind", outcome: "refused", reason },
      });
    },
  );

  it("pairs a confirmed GitHub binding on stop even if no relay tool was listed", async ({
    onTestFinished,
  }) => {
    const workspace = workspaceFixture();
    const confirmations = confirmationFixture();
    const request = {
      ...launchRequest(workspace.workspace),
      // The production runtime orchestrator projects a run UUID to a decimal evidence label.
      runId: "run-71498232386635969776547670243483002381",
    };
    const github = await createCodingGitHubPodFixture(request.runId, onTestFinished);
    const bound = github.native.resolve(github.view.id);
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
      backendRun(input.request.runId),
    );
    const host = createProductionCodingRuntimeHost(
      resolverFor(workspace, createRun, confirmations.consumer, undefined, {
        backend: { createRun, toolProfile: "native" },
        githubPods: github.native,
      }),
    );
    if (host === undefined || bound === undefined) throw new Error("Missing qualified GitHub host");
    github.activity.clear();
    const selected = { ...request, githubPodId: github.view.id };
    confirmations.issue(
      resolveProductionRuntimeStartConfirmationClaim(workspace.authority, {
        ...selected,
        githubPod: bound,
      }),
    );
    const launch = host.launchResolver.resolve(selected);
    const manager = host.createManager(vi.fn());
    const started = await manager.start({
      ...launch,
      runId: request.runId,
      workspaceRoot: workspace.workspace,
      requestedMode: request.requestedMode,
    });
    expect(started).toMatchObject({ ok: true, runId: request.runId, status: "ready" });
    expect(await manager.stop(request.runId)).toMatchObject({ ok: true, status: "stopped" });
    const lines = github.activity.events.filter(({ op }) => op === "github.pod.activity");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      correlationId: request.runId,
      extra: { action: "bind", outcome: "completed" },
    });
    expect(lines[1]).toMatchObject({
      correlationId: request.runId,
      extra: { action: "unbind", outcome: "completed" },
    });
  });

  async function knowledgeFixture(onTestFinished: (fn: () => void) => void) {
    const pods = await podFixture(
      [
        { capsuleId: "cap-coding-specs", text: specification(2).text },
        { capsuleId: "cap-coding-notes", text: specification(1).text },
      ],
      { bindPods: false },
    );
    onTestFinished(() => {
      pods.cleanup();
    });
    const activity = createBufferedServerLogSink();
    const native = createCodingKnowledgePods(activity);
    native.attach(pods.deps);
    const [first, second] = pods.capsuleIds;
    if (first === undefined || second === undefined) throw new Error("Expected two capsules.");
    return {
      native,
      activity,
      first: { kind: "capsule" as const, capsuleId: first },
      second: { kind: "capsule" as const, capsuleId: second },
    };
  }

  it.for(["unsupported-runtime", "pod-unavailable", "confirmation-unconfirmed"] as const)(
    "records a Knowledge Pod binding refusal without an unbind for %s",
    async (reason, { onTestFinished }) => {
      const workspace = workspaceFixture();
      const confirmations = confirmationFixture();
      const request = {
        ...launchRequest(workspace.workspace),
        runId: "knowledge-coding-activity-test",
      };
      const knowledge = await knowledgeFixture(onTestFinished);
      const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
        backendRun(input.request.runId),
      );
      const host = createProductionCodingRuntimeHost(
        resolverFor(workspace, createRun, confirmations.consumer, undefined, {
          backend: {
            createRun,
            toolProfile: reason === "unsupported-runtime" ? "direct" : "native",
          },
          knowledgePods: knowledge.native,
        }),
      );
      if (host === undefined) throw new Error("Missing qualified Knowledge host");
      const knowledgeScopes =
        reason === "pod-unavailable"
          ? [{ kind: "capsule" as const, capsuleId: "cap-removed" }]
          : [knowledge.first];
      expect(() => host.launchResolver.resolve({ ...request, knowledgeScopes })).toThrow(
        expect.objectContaining({
          name:
            reason === "confirmation-unconfirmed"
              ? "Error"
              : "CodingRuntimeKnowledgePodRefusedError",
        }),
      );
      await knowledge.native.closeRun(request.runId);
      expect(createRun).not.toHaveBeenCalled();
      const lines = knowledge.activity.events.filter(
        ({ op }) => op === "coding-runtime.knowledge-pod",
      );
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        correlationId: request.runId,
        extra: { action: "bind", outcome: "refused", reason },
      });
    },
  );

  it.for(["native", "direct"] as const)(
    "on %s, binds the confirmed Knowledge Pods into the run, refuses another selection, and unbinds on stop",
    async (profile, { onTestFinished }) => {
      const workspace = workspaceFixture();
      const confirmations = confirmationFixture();
      const request = {
        ...launchRequest(workspace.workspace),
        runId: "run-71498232386635969776547670243483002382",
      };
      const knowledge = await knowledgeFixture(onTestFinished);
      const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
        backendRun(input.request.runId),
      );
      const host = createProductionCodingRuntimeHost(
        resolverFor(workspace, createRun, confirmations.consumer, undefined, {
          backend: {
            createRun,
            toolProfile: profile,
            ...(profile === "direct"
              ? {
                  portableTarget: "windows-x64" as const,
                  configuredMcpSelection: "explicit" as const,
                }
              : {}),
          },
          knowledgePods: knowledge.native,
        }),
      );
      const bound = knowledge.native.resolve(request.runId, [knowledge.first]);
      if (host === undefined || bound === undefined) throw new Error("Missing qualified host");
      confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(workspace.authority, {
          ...request,
          knowledgePod: bound,
        }),
      );
      const launch = host.launchResolver.resolve({
        ...request,
        knowledgeScopes: [knowledge.first],
      });
      const manager = host.createManager(vi.fn());
      const started = await manager.start({
        ...launch,
        runId: request.runId,
        workspaceRoot: workspace.workspace,
        requestedMode: request.requestedMode,
      });
      expect(started).toMatchObject({ ok: true, runId: request.runId, status: "ready" });
      expect(createRun.mock.calls[0]?.[0].request.knowledgePod).toEqual(bound);
      // Every message handed to the run goes past the Pods, which open a new search turn for it.
      const searchTurns = vi.spyOn(knowledge.native, "newSearchTurn");
      await host.taskDispatcher.dispatch({
        runId: request.runId,
        requestId: "knowledge-follow-up",
        expectedRevision: 1,
        taskIntent: "and what about the other requirement?",
      });
      expect(searchTurns).toHaveBeenCalledExactlyOnceWith(request.runId);
      expect(await manager.stop(request.runId)).toMatchObject({ ok: true, status: "stopped" });
      const lines = knowledge.activity.events.filter(
        ({ op }) => op === "coding-runtime.knowledge-pod",
      );
      expect(lines.map(({ extra }) => extra)).toMatchObject([
        { action: "bind", outcome: "completed", count: 1 },
        { action: "unbind", outcome: "completed" },
      ]);
    },
  );

  it.for(["native", "direct"] as const)(
    "on %s, refuses a confirmation issued for another Knowledge Pod selection",
    async (profile, { onTestFinished }) => {
      const workspace = workspaceFixture();
      const confirmations = confirmationFixture();
      const request = {
        ...launchRequest(workspace.workspace),
        runId: "knowledge-coding-other-claim",
      };
      const knowledge = await knowledgeFixture(onTestFinished);
      const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
        backendRun(input.request.runId),
      );
      const host = createProductionCodingRuntimeHost(
        resolverFor(workspace, createRun, confirmations.consumer, undefined, {
          backend: {
            createRun,
            toolProfile: profile,
            ...(profile === "direct"
              ? {
                  portableTarget: "windows-x64" as const,
                  configuredMcpSelection: "explicit" as const,
                }
              : {}),
          },
          knowledgePods: knowledge.native,
        }),
      );
      const one = knowledge.native.resolve(request.runId, [knowledge.first]);
      if (host === undefined || one === undefined) throw new Error("Missing qualified host");
      confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(workspace.authority, {
          ...request,
          knowledgePod: one,
        }),
      );
      expect(() =>
        host.launchResolver.resolve({
          ...request,
          knowledgeScopes: [knowledge.first, knowledge.second],
        }),
      ).toThrow("runtime-start-unconfirmed");
      expect(createRun).not.toHaveBeenCalled();
    },
  );

  function memoryRecallFixture(
    onTestFinished: (fn: () => void) => void,
    toolProfile: "native" | "direct",
  ) {
    onTestFinished(closeMemoryFixtures);
    const activity = createBufferedServerLogSink();
    const recall = createCodingMemoryRecall(activity);
    recall.attach({});
    recall.useProjectMemory(
      createCodingRuntimeProjectMemoryPort({
        wordBackground: () => messageWordBackground(),
        vault: vaultWithProjectFact("/repo"),
        evidenceStore: createInMemoryEvidenceStore(),
        redactString: (value) => value,
      }),
    );
    const workspace = workspaceFixture();
    const confirmations = confirmationFixture();
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
      backendRun(input.request.runId),
    );
    const host = createProductionCodingRuntimeHost(
      resolverFor(workspace, createRun, confirmations.consumer, undefined, {
        backend: { createRun, toolProfile },
        memoryRecall: recall,
      }),
    );
    if (host === undefined) throw new Error("Missing qualified host");
    return { recall, activity, workspace, confirmations, createRun, host };
  }

  it("offers recall without treating backend construction as a relay binding", async ({
    onTestFinished,
  }) => {
    const f = memoryRecallFixture(onTestFinished, "native");
    const request = {
      ...launchRequest(f.workspace.workspace),
      runId: "run-28391746523018475629384756102938475610",
    };
    f.confirmations.issue(
      resolveProductionRuntimeStartConfirmationClaim(f.workspace.authority, request),
    );
    const memoryRecallScopes = codingRuntimeProjectMemoryScopes("/repo");
    const launch = f.host.launchResolver.resolve({ ...request, memoryRecallScopes });
    const manager = f.host.createManager(vi.fn());
    const started = await manager.start({
      ...launch,
      runId: request.runId,
      workspaceRoot: f.workspace.workspace,
      requestedMode: request.requestedMode,
    });
    expect(started).toMatchObject({ ok: true, runId: request.runId, status: "ready" });
    expect(f.createRun.mock.calls[0]?.[0].request.memoryRecall?.scopes).toEqual(memoryRecallScopes);
    expect(await manager.stop(request.runId)).toMatchObject({ ok: true, status: "stopped" });
    const lines = f.activity.events.filter(({ op }) => op === "coding-runtime.memory-recall");
    expect(lines).toEqual([]);
  });

  it("leaves a run that cannot take recall with its start context, refusing nothing", ({
    onTestFinished,
  }) => {
    const f = memoryRecallFixture(onTestFinished, "direct");
    const request = {
      ...launchRequest(f.workspace.workspace),
      runId: "run-55018273645509182736455091827364550918",
    };
    f.confirmations.issue(
      resolveProductionRuntimeStartConfirmationClaim(f.workspace.authority, request),
    );
    const launch = f.host.launchResolver.resolve({
      ...request,
      memoryRecallScopes: codingRuntimeProjectMemoryScopes("/repo"),
    });
    expect(launch).toBeDefined();
    expect(f.activity.events.filter(({ op }) => op === "coding-runtime.memory-recall")).toEqual([]);
  });

  it("refuses a GitHub start confirmation after its Pod's repository scope changes", async ({
    onTestFinished,
  }) => {
    const workspace = workspaceFixture();
    const confirmations = confirmationFixture();
    const requestBase = launchRequest(workspace.workspace);
    const github = await createCodingGitHubPodFixture(requestBase.runId, onTestFinished);
    const githubPodId = github.view.id;
    const request = { ...requestBase, githubPodId };
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
      backendRun(input.request.runId),
    );
    const host = createProductionCodingRuntimeHost(
      resolverFor(workspace, createRun, confirmations.consumer, undefined, {
        backend: { createRun, toolProfile: "native" },
        githubPods: github.native,
      }),
    );
    const prior = github.native.resolve(githubPodId);
    if (host === undefined || prior === undefined) throw new Error("Missing qualified GitHub host");
    const approve = (githubPod: CodingGitHubPodBinding): void => {
      confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(workspace.authority, {
          ...request,
          githubPod,
        }),
      );
    };
    approve(prior);

    const saved = await github.pods.addRepository(
      githubPodId,
      { expectedRevision: github.view.revision, repository: github.outsideRepository },
      github.context,
    );
    expect(saved).toMatchObject({ status: "saved", pod: { generation: prior.podGeneration + 1 } });
    github.fetchImpl.mockClear();
    expect(() => host.launchResolver.resolve(request)).toThrow("runtime-start-unconfirmed");
    expect(createRun).not.toHaveBeenCalled();
    expect(github.fetchImpl).not.toHaveBeenCalled();

    const current = github.native.resolve(githubPodId);
    if (current === undefined) throw new Error("Missing current GitHub Pod generation");
    approve(current);
    host.launchResolver.resolve(request);
    expect(createRun).toHaveBeenCalledOnce();
    expect(createRun.mock.calls[0]?.[0].request.githubPod).toEqual(current);
  });

  it("disposes an already-spawned backend when lease attachment fails after creation", () => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const dispose = vi.fn(() => Promise.resolve());
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) => ({
      ...backendRun(input.request.runId),
      dispose,
    }));
    const runtimeMutationLeaseBroker = { attach: () => undefined };
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, createRun, confirmations.consumer, runtimeMutationLeaseBroker),
    );
    if (host === undefined) throw new Error("expected qualified host");
    const request = launchRequest(fixture.workspace);
    confirmations.issue(resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request));

    expect(() => host.launchResolver.resolve(request)).toThrow(
      "runtime-mutation-lease-broker-unavailable",
    );
    expect(createRun).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("disposes an already-spawned backend when launch validation rejects its shape", () => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const dispose = vi.fn(() => Promise.resolve());
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) => ({
      ...backendRun(input.request.runId),
      launch: { ...backendRun(input.request.runId).launch, executablePath: "" },
      dispose,
    }));
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, createRun, confirmations.consumer),
    );
    if (host === undefined) throw new Error("expected qualified host");
    const request = launchRequest(fixture.workspace);
    confirmations.issue(resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request));

    expect(() => host.launchResolver.resolve(request)).toThrow();
    expect(createRun).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  // F9 (#3873): the composed host answers whether a run's Authority Envelope ran out of time, on the
  // composition's own clock, so a run that reached its envelope's end (run
  // `run-272120967981827964065820685403290179367`) settles under that cause, not an internal error.
  it("parks only Workbench execution time while the issued action authority continues to age", () => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
      backendRun(input.request.runId),
    );
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, createRun, confirmations.consumer),
    );
    if (host === undefined) throw new Error("expected qualified host");
    const request = launchRequest(fixture.workspace);
    confirmations.issue(resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request));
    host.launchResolver.resolve(request);

    const options = createRun.mock.calls[0]?.[0];
    if (!options?.awaitAskHuman || !options.pausedMs) throw new Error("Missing information clock.");
    fixture.advanceNow(25);
    const expiresAt = options.context.expiresAt;
    const left = Date.parse(expiresAt) - fixture.nowMs();
    options.awaitAskHuman.begin("pending-information");
    fixture.advanceNow(left - 1);
    expect(options.pausedMs()).toBe(left - 1);
    expect(host.envelopeDurationExhausted?.(request.runId)).toBe(false);
    fixture.advanceNow(1);
    expect(host.envelopeDurationExhausted?.(request.runId)).toBe(true);
    options.awaitAskHuman.finish("pending-information");
    expect(options.pausedMs()).toBe(left);
    expect(host.envelopeDurationExhausted?.(request.runId)).toBe(true);
    expect(options.context.expiresAt).toBe(expiresAt);
  });

  it("answers a run's envelope end from its minted authority on the composition clock", () => {
    const fixture = workspaceFixture();
    const confirmations = confirmationFixture();
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
      backendRun(input.request.runId),
    );
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, createRun, confirmations.consumer),
    );
    if (host === undefined) throw new Error("expected qualified host");
    const request = launchRequest(fixture.workspace);
    confirmations.issue(resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request));
    host.launchResolver.resolve(request);
    const expiresAt = createRun.mock.calls[0]?.[0].context.expiresAt;
    if (expiresAt === undefined) throw new Error("expected a composed run");

    expect(host.envelopeDurationExhausted?.(request.runId)).toBe(false);
    fixture.advanceNow(Date.parse(expiresAt) - fixture.nowMs() - 1);
    expect(host.envelopeDurationExhausted?.(request.runId)).toBe(false);
    fixture.advanceNow(1);
    expect(host.envelopeDurationExhausted?.(request.runId)).toBe(true);
    expect(host.envelopeDurationExhausted?.("run-other")).toBe(false);
  });

  // #3873: the composed host counts a run's model calls where the sidecar gateway admits and settles
  // them — the model-gateway capability's admission and settlement — and its tool calls where the run's
  // facade answers them, and answers both through `runEffort` for the run's settled line.
  it("counts the run's admitted model calls and answered tool calls for its effort roll-up", async () => {
    const fixture = workspaceFixture();
    // The capability store and its authentication read the process clock; hold it on the fixture's
    // clock from before the host is composed, so both judge the run's capabilities at one instant.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(fixture.nowMs());
    ciRepairBudgetOverride.current = {
      admitTool: () => undefined,
      admitModelCall: () => ({ accepted: true }),
      observed: () => undefined,
    };
    const confirmations = confirmationFixture();
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
      backendRun(input.request.runId),
    );
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, createRun, confirmations.consumer),
    );
    if (host === undefined) throw new Error("expected qualified host");
    const request = launchRequest(fixture.workspace);
    confirmations.issue(resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request));
    host.launchResolver.resolve(request);
    const backend = createRun.mock.calls[0]?.[0];
    const ledger = host.runtimeCapabilityAuthenticator;
    if (backend === undefined || ledger === undefined || !hasPromptSettlement(ledger)) {
      throw new Error("expected a composed run and its admission ledger");
    }
    const capability = backend.minted.modelGatewayCapability;

    // One model call the gateway admitted and, 4 s later, settled with the provider's own count. The
    // admitted reservation answers the call's identity and the settlement names it, as the gateway
    // does, so the call is timed from its own reservation.
    const reserved = ledger.admitModelCall?.(capability, 1_000);
    expect(reserved).toMatchObject({ ok: true, modelCallId: expect.any(Number) as unknown });
    fixture.advanceNow(4_000);
    vi.setSystemTime(fixture.nowMs());
    expect(
      ledger.settlePromptTokens(capability, 1_000, 1_240, modelCallIdOf(reserved)),
    ).toMatchObject({ ok: true });
    // Keiko does not limit tokens (#4346): a call estimated at ten million prompt tokens is admitted
    // like any other. It was never settled, so it is no completed model call of the effort roll-up.
    expect(ledger.admitModelCall?.(capability, 10_000_000)).toMatchObject({ ok: true });
    // A malformed edit the run's facade refused is still a refused edit.
    await expect(
      backend.toolFacade.execute({
        body: JSON.stringify({
          action: "edit",
          actionId: "action-1",
          idempotencyKey: "idem-1",
          changeset: {},
        }),
        capability: backend.minted.toolFacadeCapability,
      }),
    ).resolves.toMatchObject({ status: "invalid" });

    expect(host.runEffort?.read(request.runId)).toEqual({
      modelTurnCount: 1,
      modelDurationMs: 4_000,
      promptTokensTotal: 1_240,
      toolInvocationCount: 1,
      workspaceReadCount: 0,
      editCount: 0,
      editRefusedCount: 1,
    });
    expect(host.runEffort?.read("run-other")).toBeUndefined();
  });

  // #3873, #3897 review: native tool calls execute in the original runtime, outside the facade's
  // `execute()`, so the roll-up was zero for a run that read and edited. The runtime's validated
  // terminal calls reach the SAME effort owner the facade's own calls reach, once per call.
  it("counts a run's native tool calls from the runtime's terminal reports once, for its effort roll-up", () => {
    const fixture = workspaceFixture();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(fixture.nowMs());
    ciRepairBudgetOverride.current = {
      admitTool: () => undefined,
      admitModelCall: () => ({ accepted: true }),
      observed: () => undefined,
    };
    const confirmations = confirmationFixture();
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
      backendRun(input.request.runId),
    );
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, createRun, confirmations.consumer),
    );
    if (host === undefined) throw new Error("expected qualified host");
    const request = launchRequest(fixture.workspace);
    confirmations.issue(resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request));
    host.launchResolver.resolve(request);
    const settlement = createRun.mock.calls[0]?.[0].toolFacade.nativeSettlement;
    if (settlement === undefined) throw new Error("expected the composed run's native evidence");

    const call = (callId: string, tool: string, state: "succeeded" | "failed"): void => {
      settlement.settled({ messageId: "msg_1", callId, tool, state });
    };
    call("call_read_1", "read", "succeeded");
    call("call_edit_1", "edit", "succeeded");
    call("call_read_2", "read", "succeeded");
    // A history read after a reconnect reports the same calls again; a failed edit did not apply.
    call("call_read_1", "read", "succeeded");
    call("call_edit_1", "edit", "succeeded");
    call("call_edit_2", "edit", "failed");
    expect(host.runEffort?.read(request.runId)).toMatchObject({
      toolInvocationCount: 4,
      workspaceReadCount: 2,
      editCount: 1,
      editRefusedCount: 1,
    });
    expect(host.runEffort?.read("run-other")).toBeUndefined();
  });
});

interface PromptSettlementPort {
  readonly settlePromptTokens: (
    capability: string,
    reservedPromptTokens: number,
    actualPromptTokens: number,
    modelCallId?: number,
  ) => unknown;
}

// The identity an admitted reservation answers beside its run, as the gateway reads it.
function modelCallIdOf(reservation: unknown): number | undefined {
  if (typeof reservation !== "object" || reservation === null) return undefined;
  const id = (reservation as { readonly modelCallId?: unknown }).modelCallId;
  return typeof id === "number" ? id : undefined;
}

// The settlement half of the gateway's prompt ledger is wired by the resolver but not declared on
// the shared host interface (see `runtimeCapabilityAuthenticatorFor`); the gateway reads it the same
// way.
function hasPromptSettlement<T extends object>(value: T): value is T & PromptSettlementPort {
  return "settlePromptTokens" in value && typeof value.settlePromptTokens === "function";
}

function researchUnavailable(
  host: ProductionCodingRuntimeHost,
  runId: string,
): boolean | undefined {
  return host.runtimeCapabilityAuthenticator
    ?.unavailableOptionalTools?.(runId)
    ?.has("keiko_research_fetch");
}

function childUnavailable(host: ProductionCodingRuntimeHost, runId: string): boolean | undefined {
  return host.runtimeCapabilityAuthenticator
    ?.unavailableOptionalTools?.(runId)
    ?.has("keiko_child_agent");
}

function privateFixtureUrl(value: Parameters<typeof fetch>[0]): string {
  if (typeof value === "string") return value;
  return value instanceof URL ? value.href : value.url;
}

function resolverFor(
  fixture: ReturnType<typeof workspaceFixture>,
  createRun: ProductionRuntimeBackendResolver["createRun"],
  confirmationConsumer?: CodingRuntimeStartConfirmationConsumer,
  runtimeMutationLeaseBroker?: Pick<CodingRuntimeEditorMutationLeaseBroker, "attach">,
  overrides: Partial<ProductionCodingRuntimeResolverInput> = {},
) {
  return createProductionCodingRuntimeResolver({
    workspaceAuthority: fixture.authority,
    authorityRegistry: new EditorAgentAuthorityRegistry(),
    backend: { createRun },
    secureWorkspaceTextRead: { readText: () => Promise.resolve({ ok: false, reason: "denied" }) },
    editorAgentClient: {
      action: () =>
        Promise.resolve({
          ok: false as const,
          error: { kind: "route" as const, code: "denied", message: "denied" },
        }),
    },
    verificationRunner: { runToReport: vi.fn() },
    resolveWorkspaceRootAccess: (requestedRoot) =>
      fixture.workspaceAccessAvailable()
        ? {
            kind: "managed-task",
            canonicalRoot: requestedRoot,
            fs: nodeWorkspaceFs,
            repositoryRoot: requestedRoot,
          }
        : undefined,
    ...(confirmationConsumer ? { confirmationConsumer } : {}),
    ...(runtimeMutationLeaseBroker ? { runtimeMutationLeaseBroker } : {}),
    ...overrides,
  });
}

function confirmationFixture() {
  let record:
    | {
        readonly requestId: string;
        readonly bindingDigest: string;
        readonly expiresAtMs: number;
      }
    | undefined;
  const consumer: CodingRuntimeStartConfirmationConsumer = {
    consume: (claim) => {
      if (record?.requestId !== claim.requestId) return undefined;
      if (claim.bindingDigest !== record.bindingDigest || claim.nowMs >= record.expiresAtMs) {
        return undefined;
      }
      record = undefined;
      return { approvalDigest: "a".repeat(64) };
    },
  };
  return {
    consumer,
    issue: (claim: CodingRuntimeStartConfirmationClaim, ttlMs = 60_000): void => {
      record = { ...claim, expiresAtMs: claim.nowMs + ttlMs };
    },
  };
}

function launchRequest(workspace: string) {
  return {
    runId: "run-1",
    requestId: "request-1",
    taskIntent: "initial private task",
    requestedMode: "supervised-coding" as const,
    runtimePreference: "managed-gateway" as const,
    workspaceId: "workspace-private",
    workspaceRoot: workspace,
    serverPrincipal: "operator-private",
  };
}

function requestFor(workspace: string) {
  return launchRequest(workspace);
}

function backendRun(runId: string) {
  return {
    manager: runtimeManager(runId),
    launch: {
      adapterKind: "opencode-compatible" as const,
      runtimeSource: "keiko-sidecar" as const,
      modelSource: "keiko-model-gateway" as const,
      executablePath: "/qualified/opencode",
      managedRoot: "/qualified",
      gatewayUrl: "http://127.0.0.1:1983/api/coding-sidecar/gateway",
      modelProfileId: "coding-safe-openai-compatible",
      args: [],
      inheritedEnvAllowlist: [],
      shutdownTimeoutMs: 1_000,
      startTimeoutMs: 1_000,
    },
    turnPort: {
      submitTurn: () => Promise.resolve(true),
      abortTurn: () => Promise.resolve(true),
      waitForTerminal: () => Promise.resolve("succeeded" as const),
    },
  };
}

function runtimeManager(runId: string) {
  return {
    start: () => ({ ok: true as const, runId, status: "ready" as const }),
    issueApproval: () => ({
      ok: false as const,
      failureCode: "runtime-stopped" as const,
      retryable: false as const,
    }),
    pause: () => ({
      ok: false as const,
      failureCode: "runtime-run-mismatch" as const,
      retryable: false as const,
    }),
    resume: () => ({
      ok: false as const,
      failureCode: "runtime-run-mismatch" as const,
      retryable: false as const,
    }),
    stop: () => Promise.resolve({ ok: true as const, status: "stopped" as const }),
    takeover: () => Promise.resolve({ ok: true as const, status: "stopped" as const }),
    reconcile: () => Promise.resolve({ ok: true as const, status: "stopped" as const }),
    health: () => ({ status: "stopped" as const }),
    releaseApprovalReview: () => undefined,
    pendingApprovalReview: () => undefined,
    result: () => undefined,
  };
}

function workspaceFixture(maxDurationMinutes?: number) {
  const managed = realpathSync(mkdtempSync(join(tmpdir(), "keiko-runtime-resolver-")));
  roots.push(managed);
  const workspace = join(managed, "repo", "workspace");
  mkdirSync(workspace, { recursive: true });
  let head = "1".repeat(40);
  let workspaceAccessAvailable = true;
  let nowMs = WORKSPACE_NOW;
  const instance = {
    workspaceId: "workspace-private",
    repositoryId: "repository-private",
    repositoryRoot: workspace,
    managedWorktreePath: workspace,
    taskId: "task-private",
    taskBranch: "issue/2376-runtime",
    baseBranch: "dev",
    lastVerifiedHead: head,
    lifecycleState: "active",
    health: "healthy",
    driftMarkers: [],
  };
  return {
    workspace,
    authority: {
      workspaceLifecycle: {
        getBoundWorkspace: () => ({ instance, binding: { activeRoot: workspace } }),
      } as never,
      managedTaskWorkspaceRoot: managed,
      deploymentCeiling: "supervised-coding" as const,
      ...(maxDurationMinutes === undefined ? {} : { maxDurationMinutes }),
      readWorkspaceHead: () => head,
      now: () => new Date(nowMs),
    },
    nowMs: (): number => nowMs,
    advanceNow: (elapsedMs: number): void => {
      nowMs += elapsedMs;
    },
    setHead: (value: string): void => {
      head = value;
    },
    recordHead: (value: string): void => {
      instance.lastVerifiedHead = value;
    },
    workspaceAccessAvailable: (): boolean => workspaceAccessAvailable,
    revokeWorkspaceAccess: (): void => {
      workspaceAccessAvailable = false;
    },
  };
}

function makeParallelCheckout(root: string, index: number): BoundWorkspaceView {
  const workspace = join(root, `checkout-${String(index)}`);
  mkdirSync(workspace);
  const git = (...args: readonly string[]): string =>
    execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();
  const branch = "issue/parallel-runtime";
  git("init", "--quiet", "-b", branch);
  git(
    "-c",
    "user.name=Keiko Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=.git/disabled-hooks",
    "commit",
    "--allow-empty",
    "--quiet",
    "-m",
    "Fixture",
  );
  const head = git("rev-parse", "HEAD");
  const nowIso = new Date(WORKSPACE_NOW).toISOString();
  const instance: WorkspaceInstance = {
    schemaVersion: TASK_WORKSPACE_SCHEMA_VERSION,
    workspaceId: `workspace-parallel-${String(index)}`,
    taskId: `task-parallel-${String(index)}`,
    repositoryId: `repository-parallel-${String(index)}`,
    repositoryRoot: workspace,
    managedWorktreePath: workspace,
    gitdirIdentity: head.padEnd(64, "0"),
    executionLocation: "local",
    baseBranch: "dev",
    taskBranch: branch,
    lastVerifiedHead: head,
    lifecycleState: "active",
    health: "healthy",
    lock: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    driftMarkers: [],
    recoveryHints: [],
    auditCorrelationId: "parallel-fixture-checkout",
  };
  return { instance, binding: buildBinding(instance) };
}

function parallelWorkspaces(sharedCheckout: boolean) {
  const fixture = workspaceFixture();
  const checkouts = Array.from({ length: sharedCheckout ? 1 : 5 }, (_, index) =>
    makeParallelCheckout(fixture.authority.managedTaskWorkspaceRoot, index),
  );
  const authority: ProductionWorkspaceAuthorityInput = {
    ...fixture.authority,
    workspaceLifecycle: {
      getBoundWorkspace: (workspaceId) =>
        checkouts.find(({ instance }) => instance.workspaceId === workspaceId),
      admitTaskBranch: () => {
        throw new Error("Unexpected task branch acquisition.");
      },
      adoptTaskBranch: () => {
        throw new Error("Unexpected task branch acquisition.");
      },
    },
    readWorkspaceHead: readProductionWorkspaceHead,
    deploymentCeiling: "autonomous-delivery",
  };
  const requests = Array.from({ length: 5 }, (_, index) => {
    const checkout = checkouts[sharedCheckout ? 0 : index];
    if (checkout === undefined) throw new Error("Expected an initialized checkout.");
    return {
      ...launchRequest(checkout.binding.activeRoot),
      runId: `run-${String(900_000 + index)}`,
      requestId: `request-parallel-${String(index)}`,
      taskIntent: `Review checkout ${String(index)}.`,
      workspaceId: checkout.instance.workspaceId,
      requestedMode: "autonomous-delivery" as const,
    };
  });
  return { fixture, authority, requests };
}

function parallelRuntimeBackend(runCount: number) {
  const arrived = deferred<undefined>();
  const release = deferred<undefined>();
  const launched: string[] = [];
  const stopped: string[] = [];
  const submitted: {
    readonly boundRun: string;
    readonly requestedRun: string;
    readonly intent: string;
  }[] = [];
  const createRun = vi.fn((input: ProductionRuntimeBackendInput) => {
    const { runId } = input.request;
    const backend = backendRun(runId);
    let active = false;
    return {
      ...backend,
      manager: {
        ...backend.manager,
        start: async (request: CodingRuntimeLaunchRequest) => {
          expect(input.canSpawnRuntime?.(request)).toBe(true);
          launched.push(request.runId);
          if (launched.length === runCount) arrived.resolve(undefined);
          await release.promise;
          active = true;
          return { ok: true as const, runId, status: "ready" as const };
        },
        health: () =>
          active
            ? { status: "ready" as const, activeRunId: runId }
            : { status: "stopped" as const },
        stop: (stoppingRunId: string) => {
          stopped.push(stoppingRunId);
          active = false;
          return Promise.resolve({ ok: true as const, status: "stopped" as const });
        },
      },
      turnPort: {
        ...backend.turnPort,
        submitTurn: (requestedRun: string, intent: string) => {
          submitted.push({ boundRun: runId, requestedRun, intent });
          return Promise.resolve(true);
        },
      },
    };
  });
  return { createRun, arrived, release, launched, stopped, submitted };
}

async function proveParallelCapabilityAndDelivery(
  host: ProductionCodingRuntimeHost,
  first: ProductionRuntimeBackendInput,
  second: ProductionRuntimeBackendInput,
): Promise<void> {
  const { minted } = second;
  expect(
    host.runtimeCapabilityAuthenticator?.authenticate(minted.toolFacadeCapability, "tool-facade"),
  ).toMatchObject({ ok: true, binding: { runId: second.request.runId } });
  const request = {
    action: "discover",
    actionId: "parallel-discover",
    idempotencyKey: "parallel-discover",
    query: "files",
    maxResults: 1,
  };
  await expect(
    first.toolFacade.execute({
      capability: minted.toolFacadeCapability,
      body: JSON.stringify(request),
    }),
  ).resolves.toMatchObject({ status: "denied" });
  await expect(
    second.toolFacade.execute({
      capability: minted.toolFacadeCapability,
      body: JSON.stringify(request),
    }),
  ).resolves.toMatchObject({ status: "completed" });

  const now = new Date(WORKSPACE_NOW).toISOString();
  const scoped = (runId: string) => ({
    current: (nowIso: string) => host.gitDeliveryAuthority?.current(nowIso, runId),
  });
  const delivery = {
    projectId: second.context.workspaceRoot,
    workspaceRoot: second.context.workspaceRoot,
    operation: "push" as const,
    headBranchName: second.context.branch.headRef,
    remoteBranchName: second.context.branch.headRef,
  };
  expect(authorizeGitDelivery(scoped(second.request.runId), delivery, now)).toMatchObject({
    allowed: true,
    runId: second.request.runId,
    envelopeDigest: minted.authorityRef.envelopeDigest,
  });
  expect(authorizeGitDelivery(scoped(first.request.runId), delivery, now)).toEqual({
    allowed: false,
    reason: "workspace-out-of-envelope",
  });
}

describe("parallel runs through the production resolver and local host", () => {
  it("keeps live context and effort when a second Workbench turns over its runs", async () => {
    const { fixture, authority, requests } = parallelWorkspaces(false);
    const [firstRequest, peerRequest] = requests;
    assert(firstRequest, "Missing initial checkout");
    assert(peerRequest, "Missing peer checkout");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(fixture.nowMs());
    const confirmations = confirmationFixture();
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
      backendRun(input.request.runId),
    );
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, createRun, confirmations.consumer, undefined, {
        workspaceAuthority: authority,
      }),
    );
    assert(host, "Expected a qualified run host");
    const local = createLocalCodingRunHost(host);
    const firstView = local.forView();
    const peerView = local.forView();
    const ledger = host.runtimeCapabilityAuthenticator;
    assert(ledger, "Missing gateway ledger");
    assert(hasPromptSettlement(ledger), "Missing gateway prompt settlement");
    const start = async (
      view: typeof firstView,
      request: typeof firstRequest,
    ): Promise<ProductionRuntimeBackendInput> => {
      const { host: scope, showAdmittedRun } = view.forRun();
      confirmations.issue(resolveProductionRuntimeStartConfirmationClaim(authority, request));
      const launch = scope.launchResolver.resolve(request);
      showAdmittedRun();
      expect(await scope.createManager(vi.fn()).start({ ...launch, ...request })).toMatchObject({
        ok: true,
      });
      const backend = createRun.mock.lastCall?.[0];
      if (backend === undefined) throw new Error("Missing runtime backend input");
      backend.contextUsage?.bindGeometry(request.runId, {
        capacityTokens: 128_000,
        reservedOutputTokens: 8_000,
      });
      return backend;
    };
    const first = await start(firstView, firstRequest);
    const runId = first.request.runId;
    const usage = first.contextUsage;
    assert(usage, "Missing live context usage");
    const retainedUsage = host.contextUsage;
    assert(retainedUsage, "Missing retained context usage");
    const effort = host.runEffort;
    assert(effort, "Missing run effort");
    const capability = first.minted.modelGatewayCapability;
    const conversation = { agentKey: "primary", headKey: "first", toolBearing: true };
    const at = new Date(fixture.nowMs()).toISOString();
    const call = ledger.admitModelCall?.(capability, 1_000);
    expect(usage.recordGatewayPrompt(runId, conversation, "first", 2_000, at)).toMatchObject({
      accepted: true,
    });
    for (let index = 0; index < 17; index += 1) {
      const peerId = `run-${String(910_000 + index)}`;
      const peer = await start(peerView, { ...peerRequest, runId: peerId });
      const peerCapability = peer.minted.modelGatewayCapability;
      const peerCall = ledger.admitModelCall?.(peerCapability, 300);
      ledger.settlePromptTokens(peerCapability, 300, 400, modelCallIdOf(peerCall));
      expect(usage.recordGatewayPrompt(peerId, conversation, "peer", 400, at)).toMatchObject({
        accepted: true,
      });
      expect(await host.createManager(vi.fn()).stop(peerId)).toMatchObject({ ok: true });
    }
    expect(usage.recordGatewayPrompt(runId, conversation, "next", 2_500, at)).toMatchObject({
      accepted: true,
    });
    expect(retainedUsage.read(runId)).toMatchObject({
      usedInputTokens: 2_500,
      cumulativePromptTokens: 4_500,
    });
    ledger.settlePromptTokens(capability, 1_000, 1_200, modelCallIdOf(call));
    expect(effort.read(runId)).toMatchObject({
      modelTurnCount: 1,
      promptTokensTotal: 1_200,
    });
    expect(await host.createManager(vi.fn()).stop(runId)).toMatchObject({ ok: true });
    expect(retainedUsage.read(runId)).toMatchObject({ usedInputTokens: 2_500 });
  });

  it.each([
    ["separate checkouts", false],
    ["one shared checkout", true],
  ] as const)("starts and completes five independent runs on %s", async (_description, shared) => {
    const { fixture, authority, requests } = parallelWorkspaces(shared);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(fixture.nowMs());
    const confirmed = confirmationFixture();
    const backend = parallelRuntimeBackend(requests.length);
    const host = createProductionCodingRuntimeHost(
      resolverFor(fixture, backend.createRun, confirmed.consumer, undefined, {
        workspaceAuthority: authority,
      }),
    );
    if (host === undefined) throw new Error("Expected a qualified run host.");
    const local = createLocalCodingRunHost(host);
    const starts = requests.map((request) => {
      const { host: scope, showAdmittedRun } = local.forView().forRun();
      const manager = scope.createManager(vi.fn());
      confirmed.issue(resolveProductionRuntimeStartConfirmationClaim(authority, request));
      const launch = scope.launchResolver.resolve(request);
      showAdmittedRun();
      return { manager, request, launch };
    });
    const results = starts.map(({ manager, request, launch }) =>
      Promise.resolve(manager.start({ ...launch, ...request })),
    );
    try {
      const overlapped = await Promise.race([
        backend.arrived.promise.then(() => true),
        Promise.race(results).then(() => false),
      ]);
      expect(overlapped).toBe(true);
      expect(backend.launched).toEqual(requests.map(({ runId }) => runId));
      expect(
        new Set(backend.createRun.mock.calls.map(([input]) => input.context.workspaceRoot)).size,
      ).toBe(shared ? 1 : 5);
    } finally {
      backend.release.resolve(undefined);
    }
    expect(await Promise.all(results)).toEqual(
      requests.map(({ runId }) => ({ ok: true, runId, status: "ready" })),
    );
    if (!shared) {
      const first = backend.createRun.mock.calls[0]?.[0];
      const second = backend.createRun.mock.calls[1]?.[0];
      if (first === undefined || second === undefined) throw new Error("Missing backend input.");
      await proveParallelCapabilityAndDelivery(host, first, second);
    }
    const turns = await Promise.all(
      starts.map(async ({ manager, request }) => {
        const { runId, taskIntent } = request;
        const turn = await host.taskDispatcher.dispatch({
          runId,
          taskIntent,
          expectedRevision: 1,
          requestId: `turn-${runId}`,
        });
        if (!turn.ok) throw new Error("Expected the accepted run to dispatch its turn.");
        return { manager, runId, completion: turn.completion };
      }),
    );
    for (const { manager, runId, completion } of turns) {
      expect(await completion).toBe("succeeded");
      await expect(manager.stop(runId, "succeeded")).resolves.toMatchObject({ ok: true });
    }
    expect(backend.submitted).toEqual(
      requests.map(({ runId, taskIntent }) => ({
        boundRun: runId,
        requestedRun: runId,
        intent: taskIntent,
      })),
    );
    expect(backend.stopped).toEqual(requests.map(({ runId }) => runId));
  });
});

// Run 11 (2026-09-10): the requester built `event-operator-decision-1`, the contract rejected the id
// as evidence text, and the first version validated and discarded in one expression — the tool waited
// its full window while the run never learned it was waiting. These pins drive the REAL requester
// through the real validator; the tool fixture that only stubbed `requestOperatorDecision` proved the
// wait and never this seam.
describe("operatorDecisionRequester", () => {
  const now = (): Date => new Date("2026-09-10T17:17:05.000Z");
  const runId = "run-162123733010859537403366256760456230003";

  // ADR-0147 D3, autonomous-delivery amendment: the admission the tool facade calls after a completed
  // effect is bound to THIS run's worktree, run id and authority expiry, and is absent when the
  // composition has no trust service — every mode then keeps asking exactly as before.
  it("binds the run-manifest admission to the run's worktree, id and authority expiry", () => {
    const admitRunManifest = vi.fn();
    const composed = runManifestAdmission(
      { workspaceScriptTrust: { admitRunManifest, revokeRunAdmissions: vi.fn() } },
      { workspaceRoot: "/managed/worktree", expiresAt: "2026-09-10T20:00:00.000Z" },
      { authorityRef: { runId: "run-7", envelopeDigest: "d".repeat(64) } },
      "request-runtime-parent-0007",
    );
    composed.admitRunManifest?.();
    expect(admitRunManifest).toHaveBeenCalledExactlyOnceWith(
      "/managed/worktree",
      "run-7",
      expect.any(Function),
      "request-runtime-parent-0007",
    );
    const handedExpiry = admitRunManifest.mock.calls[0]?.[2] as () => string;
    expect(handedExpiry()).toBe("2026-09-10T20:00:00.000Z");
    expect(
      runManifestAdmission(
        {},
        { workspaceRoot: "/managed/worktree", expiresAt: "2026-09-10T20:00:00.000Z" },
        { authorityRef: { runId: "run-7", envelopeDigest: "d".repeat(64) } },
      ),
    ).toEqual({});
  });

  it("emits contract-valid open and settled events for the run", () => {
    const emitted: CodingWorkbenchRuntimeEvent[] = [];
    const request = operatorDecisionRequester(now, undefined, runId, (event) => {
      emitted.push(event);
    });
    request("workspace-script-trust");
    request("workspace-script-trust", "limit-reached");

    expect(emitted.map((event) => validateCodingWorkbenchRuntimeEvent(event).ok)).toEqual([
      true,
      true,
    ]);
    expect(emitted[0]).toMatchObject({
      kind: "operator-decision",
      runId,
      operatorDecision: "workspace-script-trust",
    });
    expect(emitted[0]?.auxiliaryOutcome).toBeUndefined();
    expect(emitted[1]).toMatchObject({ auxiliaryOutcome: "limit-reached" });
  });

  // The question about checks without the Windows sandbox reaches the windows only as this event.
  it("emits the question about unprotected checks and its answer through the real validator", () => {
    const emitted: CodingWorkbenchRuntimeEvent[] = [];
    const record = vi.fn();
    const request = operatorDecisionRequester(now, { record }, runId, (event) => {
      emitted.push(event);
    });
    request("run-without-sandbox");
    request("run-without-sandbox", "denied");

    expect(record).not.toHaveBeenCalled();
    expect(emitted).toEqual([
      expect.objectContaining({ runId, operatorDecision: "run-without-sandbox" }),
      expect.objectContaining({
        operatorDecision: "run-without-sandbox",
        auxiliaryOutcome: "denied",
      }),
    ]);
    expect(emitted[0]?.auxiliaryOutcome).toBeUndefined();
  });

  // The run id is the one caller-supplied field the contract can refuse; every shape it refuses
  // must reach the log as the diagnostic and never as a dropped event, and every shape it accepts
  // must reach the run. Table-driven over the boundaries of the evidence-label rule (a label is at
  // most 96 characters of `[A-Za-z0-9.:/_-]`): empty, spaces, a control character, the longest
  // accepted run id, and the first one beyond it (CodeRabbit review, 2026-09-10).
  it.each([
    ["an empty run id", "", false],
    ["a run id with spaces (run 11's shape)", "run id with spaces", false],
    ["a run id carrying a control character", `run-1${String.fromCharCode(7)}`, false],
    ["the longest accepted run id", `run-${"9".repeat(92)}`, true],
    ["the first run id beyond the label bound", `run-${"9".repeat(93)}`, false],
  ])("routes %s through the real validator", (_label, runId, accepted) => {
    const emitted: CodingWorkbenchRuntimeEvent[] = [];
    const records: ServerDiagnosticRecord[] = [];
    const request = operatorDecisionRequester(
      now,
      { record: (record): void => void records.push(record) },
      runId,
      (event) => {
        emitted.push(event);
      },
    );
    request("workspace-script-trust");

    if (accepted) {
      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({ runId, kind: "operator-decision" });
      expect(records).toEqual([]);
      return;
    }
    expect(emitted).toEqual([]);
    expect(records).toEqual([
      expect.objectContaining({
        operation: "coding-runtime.operator-decision",
        errorClass: "OperatorDecisionEventRejected",
        message: "coding-runtime-operator-decision-event-rejected",
      }),
    ]);
  });
});

describe("production pending-spawn lease binding", () => {
  it.each(["workspace-drift", "technical-resolver-fault"] as const)(
    "distinguishes expected refusal from %s after real pending-spawn admission",
    (kind) => {
      const fixture = workspaceFixture();
      const confirmations = confirmationFixture();
      const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
        backendRun(input.request.runId),
      );
      const failure = new Error("PRIVATE_RESOLVER_TECHNICAL_CAUSE");
      let fault = false;
      const host = createProductionCodingRuntimeHost(
        resolverFor(fixture, createRun, confirmations.consumer, undefined, {
          resolveWorkspaceRootAccess: (root) => {
            if (fault) throw failure;
            return {
              kind: "managed-task",
              canonicalRoot: root,
              repositoryRoot: root,
              fs: nodeWorkspaceFs,
            };
          },
        }),
      );
      if (host === undefined) throw new Error("expected qualified host");
      const request = launchRequest(fixture.workspace);
      confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request),
      );
      const resolved = host.launchResolver.resolve(request);
      const backend = createRun.mock.calls[0]?.[0];
      if (backend?.canSpawnRuntime === undefined)
        throw new Error("expected actual pending spawn guard");
      const launch = {
        ...resolved,
        runId: request.runId,
        workspaceRoot: fixture.workspace,
        requestedMode: request.requestedMode,
      };
      expect(backend.canSpawnRuntime(launch)).toBe(true);
      if (kind === "workspace-drift") {
        fixture.setHead("2".repeat(40));
        expect(backend.canSpawnRuntime(launch)).toBe(false);
      } else {
        fault = true;
        expect(() => backend.canSpawnRuntime?.(launch)).toThrow(failure);
      }
    },
  );

  it.each(["revoked", "expired", "root-drift", "run", "tree", "envelope", "workspace"] as const)(
    "rechecks %s using the minted starting authority",
    async (kind) => {
      const fixture = workspaceFixture();
      const confirmations = confirmationFixture();
      const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
        backendRun(input.request.runId),
      );
      const host = createProductionCodingRuntimeHost(
        resolverFor(fixture, createRun, confirmations.consumer),
      );
      if (host === undefined) throw new Error("expected qualified host");
      const request = launchRequest(fixture.workspace);
      confirmations.issue(
        resolveProductionRuntimeStartConfirmationClaim(fixture.authority, request),
      );
      const resolved = host.launchResolver.resolve(request);
      const backend = createRun.mock.calls[0]?.[0];
      if (backend?.canSpawnRuntime === undefined)
        throw new Error("expected server-owned spawn guard");
      const launch = {
        ...resolved,
        runId: request.runId,
        workspaceRoot: fixture.workspace,
        requestedMode: request.requestedMode,
      };
      expect(backend.canSpawnRuntime(launch)).toBe(true);
      if (kind === "revoked") await backend.authorityLifecycle.revokeRuntime(request.runId);
      // One minute past the minted envelope, derived from the production default (#2643).
      if (kind === "expired")
        fixture.advanceNow(runtimeMaxDurationMs(DEFAULT_RUNTIME_MAX_DURATION_MINUTES) + 60_000);
      const replacements = {
        run: { runId: "foreign-run" },
        tree: { treeBindingId: "0".repeat(64) },
        envelope: { authorityEnvelopeDigest: "0".repeat(64) },
        workspace: { workspaceRoot: `${fixture.workspace}-foreign` },
      };
      const changed = {
        ...launch,
        ...(kind in replacements ? replacements[kind as keyof typeof replacements] : {}),
      };
      if (kind === "root-drift") fixture.revokeWorkspaceAccess();
      expect(backend.canSpawnRuntime(changed)).toBe(false);
    },
  );
});

import {
  catalogRuntimeFixture,
  RUNTIME_NOW,
} from "../tool-catalog/__fixtures__/catalogRuntimeFixture.js";
import { CodingRuntimeAuthorityService } from "./runtimeAuthorityService.js";
import { createInMemoryRuntimeCapabilityStore } from "./runtimeCapabilityStore.js";
import type { ProductionRuntimeTurnPort } from "./productionCodingRuntimePorts.js";
import {
  DEFAULT_RUNTIME_MAX_DURATION_MINUTES,
  productionRuntimeAuthorityFacts,
  runtimeMaxDurationMs,
} from "./productionRuntimeWorkspaceAuthority.js";
import { messageWordBackground } from "./test-support/messageHistory.js";

function acceptedInitializationProjectionFixture() {
  const base = catalogRuntimeFixture("autonomous-delivery");
  roots.push(dirname(dirname(base.root)));
  const authority = new CodingRuntimeAuthorityService(
    new EditorAgentAuthorityRegistry(),
    () => "run-1",
    () => "nonce-init",
    undefined,
    createInMemoryRuntimeCapabilityStore({ nowMs: () => Date.now() }),
  );
  const intent = {
    schemaVersion: "1" as const,
    requestId: "request-init",
    command: "start" as const,
    taskIntent: "Read initial project instructions",
    requestedMode: "autonomous-delivery" as const,
    modelSource: "keiko-model-gateway" as const,
  };
  const confirmation = authority.confirmStart(
    intent,
    base.trusted.taskId,
    base.trusted.operatorId,
    RUNTIME_NOW,
  );
  const minted = authority.mintStart(intent, base.trusted, confirmation, RUNTIME_NOW);
  if (!minted.ok) throw new TypeError("Expected actual initial mint");
  const active = {
    instance: {
      workspaceId: base.trusted.workspaceId,
      repositoryId: base.trusted.projectId,
      repositoryRoot: base.root,
      managedWorktreePath: base.root,
      taskId: base.trusted.taskId,
      taskBranch: base.trusted.branchRef,
      baseBranch: "dev",
      lastVerifiedHead: "1".repeat(40),
      lifecycleState: "active",
      health: "healthy",
      driftMarkers: [],
    },
    binding: { activeRoot: base.root },
  };
  const workspace = {
    workspaceLifecycle: { getBoundWorkspace: () => active } as never,
    managedTaskWorkspaceRoot: dirname(dirname(base.root)),
    deploymentCeiling: "autonomous-delivery" as const,
    readWorkspaceHead: () => "1".repeat(40),
    now: () => new Date(),
  };
  const controller = new AbortController();
  const input = {
    minted,
    authority,
    context: base.trusted,
    liveFacts: () => productionRuntimeAuthorityFacts(workspace, base.trusted),
    resolveWorkspaceRootAccess: () => ({
      kind: "managed-task" as const,
      canonicalRoot: base.root,
      repositoryRoot: base.root,
      fs: nodeWorkspaceFs,
    }),
    signal: controller.signal,
    now: () => new Date(),
  };
  return { input, controller, base, minted, authority };
}

describe("accepted initialization STARTING projection", () => {
  function fixture() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(RUNTIME_NOW));
    return acceptedInitializationProjectionFixture();
  }
  it("captures the actual accepted binding and budget without delegation or authority renewal", () => {
    const f = fixture();
    const delegation = vi.spyOn(f.authority, "resolveCapabilityForDelegation");
    const projection = createProductionAcceptedInitializationAuthority(f.input);
    const guard = projection?.resolve();
    expect(guard?.check()).toBe(true);
    expect(guard?.binding).toMatchObject({
      ...f.minted.authorityRef,
      workspaceId: f.input.liveFacts().binding.workspaceId,
    });
    expect(guard?.executionBudget?.deadlineAtMs).toBeLessThanOrEqual(
      Date.parse(f.base.trusted.expiresAt),
    );
    expect(delegation).not.toHaveBeenCalled();
    expect(projection?.resolve()).toBeUndefined();
  });
  it.each(["run", "digest", "audience"] as const)(
    "refuses copied %s authority instead of granting an initialization guard",
    (change) => {
      const f = fixture();
      const minted = {
        ...f.minted,
        authorityRef: {
          ...f.minted.authorityRef,
          ...(change === "run" ? { runId: "foreign-run" } : {}),
          ...(change === "digest" ? { envelopeDigest: "f".repeat(64) } : {}),
        },
        ...(change === "audience" ? { toolFacadeCapability: f.minted.modelGatewayCapability } : {}),
      };
      expect(
        createProductionAcceptedInitializationAuthority({ ...f.input, minted }),
      ).toBeUndefined();
    },
  );
  it("captures immutable mint/context/callback fields once while revalidating actual live facts", () => {
    const f = fixture();
    const reference = vi.fn(() => f.minted.authorityRef);
    const projection = createProductionAcceptedInitializationAuthority({
      ...f.input,
      minted: {
        ...f.minted,
        get authorityRef() {
          return reference();
        },
      },
    });
    const guard = projection?.resolve();
    expect(reference).toHaveBeenCalledOnce();
    expect(guard?.check()).toBe(true);
    f.authority.transition("run-1", "ready", RUNTIME_NOW);
    expect(guard?.check()).toBe(false);
    expect(reference).toHaveBeenCalledOnce();
  });
  it("refuses changed envelope bytes on a later actual pending-spawn resolution", () => {
    const f = fixture();
    const revalidate = f.authority.revalidateCapabilityForPendingSpawn.bind(f.authority);
    let changed = false;
    vi.spyOn(f.authority, "revalidateCapabilityForPendingSpawn").mockImplementation((input) => {
      const actual = revalidate(input);
      if (!changed || !actual.ok) return actual;
      return {
        ...actual,
        envelope: {
          ...actual.envelope,
          authority: { ...actual.envelope.authority, expiresAt: "2026-09-10T12:30:00.000Z" },
        },
      };
    });
    const guard = createProductionAcceptedInitializationAuthority(f.input)?.resolve();
    expect(guard?.check()).toBe(true);
    changed = true;
    expect(guard?.check()).toBe(false);
  });
  it("refuses current-run duration exhaustion before expiry without widening operator phases", () => {
    const f = fixture();
    const guard = createProductionAcceptedInitializationAuthority(f.input)?.resolve();
    expect(guard?.check()).toBe(true);
    vi.setSystemTime(new Date(Date.parse(RUNTIME_NOW) + f.base.trusted.budget.maxRuntimeMs));
    expect(guard?.check()).toBe(false);
  });
});

// Owner decision 2026-10-30: the Workbench works in any folder. This drives a launch through the
// real composition (authority context, launch preparation, run services and the governed tool
// facade) over a folder that is not a repository, with every repository dependency a spy that must
// never be touched.
describe("a run in a plain folder through the real composition (owner decision 2026-10-30)", () => {
  function folderRunFixture() {
    const fixture = workspaceFixture();
    const identity = "f".repeat(64);
    const instance = {
      workspaceId: "workspace-private",
      repositoryId: "repository-private",
      repositoryRoot: fixture.workspace,
      managedWorktreePath: fixture.workspace,
      taskId: "task-private",
      taskBranch: FOLDER_WORKSPACE_BRANCH,
      baseBranch: FOLDER_WORKSPACE_BRANCH,
      executionLocation: "local" as const,
      workspaceKind: "folder" as const,
      gitdirIdentity: identity,
      lastVerifiedHead: folderWorkspaceHead(identity),
      lifecycleState: "active",
      health: "healthy",
      driftMarkers: [],
    };
    const readWorkspaceHead = vi.fn((): string | undefined => {
      throw new Error("a folder run must never read a repository head");
    });
    const authority = {
      ...fixture.authority,
      deploymentCeiling: "autonomous-delivery" as const,
      readWorkspaceHead,
      workspaceLifecycle: {
        getBoundWorkspace: () => ({ instance, binding: { activeRoot: fixture.workspace } }),
      } as never,
    };
    const verifiedCommit = {
      resolveWorkspace: vi.fn(),
      buffersClean: vi.fn(),
      snapshots: { get: vi.fn() },
      execution: {},
    };
    return { fixture, authority, readWorkspaceHead, verifiedCommit };
  }

  let sequence = 0;
  function toolBody(action: Record<string, unknown>): string {
    sequence += 1;
    const id = `folder-run-${String(sequence)}`;
    return JSON.stringify({ actionId: id, idempotencyKey: id, ...action });
  }

  it("prepares, mints and runs governed tools without any repository, refusing only delivery", async () => {
    const log = createBufferedServerLogSink();
    const originalSink = processLog.processServerLogSink();
    vi.spyOn(processLog, "processServerLogSink").mockReturnValue({
      ...originalSink,
      write: log.write,
    });
    const { fixture, authority, readWorkspaceHead, verifiedCommit } = folderRunFixture();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(fixture.nowMs());
    const confirmations = confirmationFixture();
    const createRun = vi.fn((input: ProductionRuntimeBackendInput) =>
      backendRun(input.request.runId),
    );
    const runToReport = vi.fn(() =>
      Promise.resolve({
        report: folderVerificationReport(fixture.workspace),
        failureOutput: [] as never[],
      }),
    );
    const resolver = resolverFor(
      { ...fixture, authority: authority as unknown as typeof fixture.authority },
      createRun,
      confirmations.consumer,
      undefined,
      {
        verifiedCommit: verifiedCommit as never,
        verificationRunner: { runToReport },
      },
    );
    const host = createProductionCodingRuntimeHost(resolver);
    if (host === undefined) throw new Error("expected qualified composition");
    const runId = "run-12345678";
    const request = {
      ...launchRequest(fixture.workspace),
      runId,
      requestedMode: "autonomous-delivery",
    };

    await host.launchResolver.prepare?.(request as never);
    confirmations.issue(
      resolveProductionRuntimeStartConfirmationClaim(authority, request as never),
    );
    const launch = host.launchResolver.resolve(request as never);
    const composed = createRun.mock.calls[0]?.[0];
    if (composed === undefined) throw new Error("expected minted composition");
    await expect(
      host.createManager(vi.fn()).start({
        ...launch,
        runId,
        workspaceRoot: fixture.workspace,
        requestedMode: "autonomous-delivery",
      }),
    ).resolves.toMatchObject({ ok: true, runId });

    // Verification is independent of any repository and runs in the folder.
    const verification = await composed.toolFacade.execute({
      capability: composed.minted.toolFacadeCapability,
      body: toolBody({ action: "verification", verifierId: "test" }),
    });
    expect(verification).toMatchObject({ status: "completed" });
    expect(runToReport).toHaveBeenCalledTimes(1);

    // Every repository tool stays registered and refuses with the one closed reason.
    for (const action of [
      { action: "git", operation: "stage", phase: "propose", paths: ["notes.txt"] },
      { action: "git", operation: "ci" },
      { action: "delivery", intent: "commit", phase: "propose", message: "feat: note" },
    ]) {
      await expect(
        composed.toolFacade.execute({
          capability: composed.minted.toolFacadeCapability,
          body: toolBody(action),
        }),
      ).resolves.toMatchObject({ status: "failed", reasonCode: "repository-required" });
    }
    const refusals = log.events.filter(
      (event) =>
        event.op === "coding-runtime.tool-result" && event.extra?.reason === "repository-required",
    );
    expect(refusals.map((event) => event.extra?.actionKind)).toEqual(["git", "git", "delivery"]);
    for (const event of refusals) expect(event.correlationId).toBe(runId);

    // No repository dependency was consulted at any point.
    expect(readWorkspaceHead).not.toHaveBeenCalled();
    expect(verifiedCommit.resolveWorkspace).not.toHaveBeenCalled();
    expect(verifiedCommit.snapshots.get).not.toHaveBeenCalled();
    expect(verifiedCommit.buffersClean).not.toHaveBeenCalled();
  });
});

function folderVerificationReport(workspaceRoot: string) {
  return {
    workspaceRoot,
    results: [
      {
        kind: "test" as const,
        scriptName: "test",
        command: "npm",
        args: ["test"],
        status: "passed" as const,
        exitCode: 0,
        signal: null,
        durationMs: 2,
        truncated: false,
        redacted: true,
        outputSummary: "command completed",
        appliedLimits: [],
      },
    ],
    overallStatus: "passed" as const,
    startedAtMs: 1,
    durationMs: 2,
    counts: {
      passed: 1,
      failed: 0,
      skipped: 0,
      denied: 0,
      "timed-out": 0,
      cancelled: 0,
      "resource-exceeded": 0,
    },
  };
}

describe("a wait for a person's decision stops the run's clock (#4883)", () => {
  it("stops the clock when the governed tool asks and starts it at every outcome", () => {
    const awaitDecision = vi.fn();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const options = managedVerificationOptions(
      {
        backend: {},
        workspaceAuthority: { now: () => new Date("2026-12-24T00:00:00.000Z") },
      } as unknown as Parameters<typeof managedVerificationOptions>[0],
      { authorityRef: { runId: "run-1" } } as unknown as Parameters<
        typeof managedVerificationOptions
      >[1],
      { awaitDecision } as unknown as Parameters<typeof managedVerificationOptions>[2],
      (event) => {
        events.push(event);
      },
    );
    options.requestOperatorDecision?.("workspace-script-trust");
    options.requestOperatorDecision?.("workspace-script-trust", "limit-reached");
    expect(awaitDecision.mock.calls).toEqual([
      ["run-1", true, "2026-12-24T00:00:00.000Z"],
      ["run-1", false, "2026-12-24T00:00:00.000Z"],
    ]);
    expect(events).toHaveLength(2);
  });
});

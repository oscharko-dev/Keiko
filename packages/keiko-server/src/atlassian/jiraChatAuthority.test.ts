import {
  AtlassianActionApprovalRegistry,
  ATLASSIAN_ACTION_APPROVAL_TTL_MS,
  ATLASSIAN_ACTION_APPROVAL_MAX_PENDING,
} from "./actionApprovals.js";
import type { JiraLivePodMetadata } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { randomUUID } from "node:crypto";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import type { JiraManagedMutationExecutor } from "@oscharko-dev/keiko-connectors";
import { createHarnessCatalogBudget, DEFAULT_LIMITS } from "@oscharko-dev/keiko-harness";
import type { ChatToolReadGrantView, RunCounters } from "@oscharko-dev/keiko-contracts";
import type { CatalogHandlerContext } from "../tool-catalog/catalogToolPorts.js";
import { createManagedProviderCatalog } from "../tool-catalog/managedProviderCatalog.js";
import { createCatalogToolBinder } from "../tool-catalog/catalogToolDispatch.js";
import { createCodingToolInvocationRegistry } from "../coding-runtime/codingToolInvocationRegistry.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { createJiraProviderForCatalog } from "./jiraProviderComposition.js";
import { JIRA_READ_TOOL_FAMILIES } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type { UiHandlerDeps } from "../deps.js";
import { KNOWLEDGE_CHAT_TOOLS } from "../requirementsToolName.js";
import { createKnowledgeRequirementsProvider } from "../requirementsTool.js";
import {
  createJiraChatCatalogAdmission,
  jiraChatCatalogConsumerPort,
  jiraChatCatalogRoutes,
  type JiraChatCatalogAction,
  type JiraChatCatalogConsumer,
  type JiraChatCatalogContext,
} from "./jiraChatCatalogConsumer.js";
import { jiraOperationBindingForTool } from "./jiraProviderComposition.js";
import type {
  JiraChatSourcePreparation,
  PreparedJiraSource,
} from "./jiraChatRequirementBinding.js";
import {
  createFileServerLogSink,
  createServerLogger,
  setServerLogger,
} from "../observability/index.js";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import {
  expectActivityLogProof,
  readPersistedActivityLog,
  persistedActivityLogLines,
} from "../../../../tests/support/activity-log-proof.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AtlassianCredentialMetadata,
  AtlassianConnectorActionType,
  CodingWorkbenchMode,
  EditorAgentGovernedAuthorityReference,
} from "@oscharko-dev/keiko-contracts";
import { createInMemoryUiStore, type Chat, type UiStore } from "../store/index.js";
import { EditorAgentAuthorityRegistry } from "../editor/agentAuthorityRegistry.js";
import {
  chatAuthorityFixture,
  CHAT_AUTHORITY_TEST_NOW,
} from "../editor/chatAuthority.test-support.js";
import {
  isCurrentJiraChatWriteApproval,
  requestJiraChatWriteApproval,
} from "./jiraChatWriteApproval.js";
import { jiraChatActorDigest } from "./jiraPodAccess.js";
import { renewRunningReadGrant } from "../chat-tool-approvals.js";
import {
  requestJiraChatReadGrant,
  mintAcceptedJiraChatAuthority,
  resolveCurrentJiraChatAuthority,
  decideGovernedJiraChatAction,
  reserveCurrentJiraChatAuthority,
  type JiraChatAuthorityDeps,
  type JiraChatAuthorityEnvelope as ChatToolAuthorityEnvelope,
} from "./jiraChatAuthority.js";

const READ_FIXTURE_TOOLS = [
  ...JIRA_READ_TOOL_FAMILIES.projectList,
  ...JIRA_READ_TOOL_FAMILIES.issueMetadata,
  ...JIRA_READ_TOOL_FAMILIES.issues,
  ...JIRA_READ_TOOL_FAMILIES.issueWorkflow,
  ...JIRA_READ_TOOL_FAMILIES.localCompositions,
] as const;
const POD = "d5f5681e-ce98-4c3c-b27e-51d707c9d018";
let store: UiStore;
let project: string;
let chat: Chat;
let metadata: AtlassianCredentialMetadata[];
let actor: string;
let deps: JiraChatAuthorityDeps;
let reference: EditorAgentGovernedAuthorityReference;

beforeEach(() => {
  project = mkdtempSync(join(realpathSync(tmpdir()), "keiko-jira-authority-"));
  store = createInMemoryUiStore();
  store.createProject(project);
  actor = "synthetic-local-operator";
  const serverPrincipal = (): string => actor;
  const actorDigest = jiraChatActorDigest({ serverPrincipal });
  if (actorDigest === undefined) throw new Error("Expected actor digest");
  const created = store.createChat(project, "Jira", "model");
  chat = store.updateChat(
    created.id,
    { jiraPodId: POD, toolMode: "governed-assist" },
    { verifiedJiraPod: { podId: POD, authenticationGeneration: 1 } },
  );
  metadata = [
    {
      schemaVersion: "1",
      authRef: "private-credential-reference",
      displayName: "Synthetic Jira",
      baseUrl: "https://jira.example.invalid",
      createdAt: 1,
      generation: 1,
      provider: "jira",
      deployment: "data-center",
      authScheme: "bearer-pat",
      livePod: {
        podId: POD,
        ownerDigest: actorDigest,
        creationRequestId: "d5f5681e-ce98-4c3c-b27e-51d707c9d019",
        verificationRevision: 1,
        verificationInProgress: false,
        verificationStatus: "ok",
      },
    },
  ];
  const registry = new EditorAgentAuthorityRegistry();
  deps = {
    store,
    serverPrincipal,
    agentAuthorityRegistry: registry,
    autonomousDeliveryDeploymentCeiling: "autonomous-delivery",
    atlassianConnectorCredentials: {
      custody: { list: (): readonly AtlassianCredentialMetadata[] => metadata },
    },
  };
  const value = chatAuthorityFixture({
    requestedMode: "governed-assist",
    subject: {
      actorDigest,
      chatId: chat.id,
      podId: POD,
      bindingGeneration: 1,
      authenticationGeneration: 1,
    },
  });
  const registration = registry.registerChat(value, "autonomous-delivery", CHAT_AUTHORITY_TEST_NOW);
  if (!registration.ok) throw new Error("Expected authority");
  reference = registration.authorityRef;
});

afterEach(() => {
  store.close();
  rmSync(project, { recursive: true, force: true });
});

function resolve(): ReturnType<typeof resolveCurrentJiraChatAuthority> {
  return resolveCurrentJiraChatAuthority(
    deps,
    chat.id,
    reference,
    CHAT_AUTHORITY_TEST_NOW,
    "fresh-state-proof",
  );
}

function updatePod(patch: Partial<JiraLivePodMetadata>): void {
  const credential = metadata[0];
  if (credential?.deployment !== "data-center" || credential.livePod === undefined)
    throw new Error("Expected Jira metadata");
  metadata = [{ ...credential, livePod: { ...credential.livePod, ...patch } }];
}

describe("accepted ordinary Chat turn authority", () => {
  function acceptedMessage(role: "user" | "assistant" = "user"): string {
    return store.createMessage({
      chatId: chat.id,
      role,
      content: "Synthetic accepted task",
      timestamp: Date.parse(CHAT_AUTHORITY_TEST_NOW),
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    }).id;
  }

  function mint(userMessageId: string): ReturnType<typeof mintAcceptedJiraChatAuthority> {
    return mintAcceptedJiraChatAuthority(deps, {
      chatId: chat.id,
      userMessageId,
      startedAtMs: Date.parse(CHAT_AUTHORITY_TEST_NOW),
      nowMs: Date.parse(CHAT_AUTHORITY_TEST_NOW),
      correlationId: "accepted-chat-authority",
    });
  }

  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "mints administration only from the stored explicit selection in %s",
    (mode) => {
      store.updateChat(chat.id, { toolMode: mode });
      const ordinary = mint(acceptedMessage());
      if (!ordinary.ok) throw new Error("Expected ordinary authority");
      expect(ordinary.envelope.connectorScopes).toEqual([
        "issue-tracker.read",
        "issue-tracker.write",
      ]);
      expect(
        decideGovernedJiraChatAction(
          "set-app-monitoring",
          deps,
          chat.id,
          ordinary.reference,
          CHAT_AUTHORITY_TEST_NOW,
          "admin-default-denied",
        ).kind,
      ).toBe("policy-denied");
      store.updateChat(
        chat.id,
        { jiraAdministrationEnabled: true },
        { verifiedJiraPod: { podId: POD, authenticationGeneration: 1 } },
      );
      const enabled = mint(acceptedMessage());
      if (!enabled.ok) throw new Error("Expected explicit administration authority");
      expect(enabled.envelope.connectorScopes).toEqual([
        "issue-tracker.read",
        "issue-tracker.write",
        "issue-tracker.admin",
      ]);
      expect(
        decideGovernedJiraChatAction(
          "set-app-monitoring",
          deps,
          chat.id,
          enabled.reference,
          CHAT_AUTHORITY_TEST_NOW,
          "admin-explicit",
        ).kind,
      ).toBe(mode === "autonomous-delivery" ? "allowed" : "review-required");
      store.updateChat(chat.id, { jiraAdministrationEnabled: false });
      expect(
        resolveCurrentJiraChatAuthority(
          deps,
          chat.id,
          enabled.reference,
          CHAT_AUTHORITY_TEST_NOW,
          "admin-withdrawn",
        ).ok,
      ).toBe(false);
      expect(
        decideGovernedJiraChatAction(
          "set-app-monitoring",
          deps,
          chat.id,
          enabled.reference,
          CHAT_AUTHORITY_TEST_NOW,
          "admin-withdrawn",
        ).kind,
      ).toBe("authority-denied");
    },
  );

  it("mints from the stored human turn and current binding with one exact deadline", () => {
    const result = mint(acceptedMessage());
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected accepted authority");
    expect(
      resolveCurrentJiraChatAuthority(
        deps,
        chat.id,
        result.reference,
        CHAT_AUTHORITY_TEST_NOW,
        "accepted-chat-authority",
      ),
    ).toMatchObject({ ok: true, envelope: result.envelope });
    expect(result.envelope.requestedMode).toBe("governed-assist");
    expect(Date.parse(result.envelope.expiresAt)).toBe(
      Date.parse(CHAT_AUTHORITY_TEST_NOW) + result.envelope.budget.maxRuntimeMs,
    );
    expect(JSON.stringify(result)).not.toMatch(
      /Synthetic accepted task|private-credential-reference/,
    );
  });

  it("reuses one canonical admission and cumulative budget on duplicate minting", async () => {
    const admitted = store.admitChatTurn("accepted-canonical-turn", {
      chatId: chat.id,
      role: "user",
      content: "Accepted canonical task",
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
      timestamp: Date.parse(CHAT_AUTHORITY_TEST_NOW),
    });
    if (admitted.kind !== "admitted") throw new Error("Expected fresh admission");
    const first = mint(admitted.userMessage.id);
    if (!first.ok) throw new Error("Expected authority");
    const registry = deps.agentAuthorityRegistry;
    if (registry === undefined) throw new Error("Missing registry");
    expect(
      registry.reserveForChat(
        first.reference,
        first.envelope.subject,
        "autonomous-delivery",
        { toolCalls: first.envelope.budget.maxToolCalls, patchBytes: 0 },
        CHAT_AUTHORITY_TEST_NOW,
      ).ok,
    ).toBe(true);
    const duplicates = await Promise.all([
      Promise.resolve().then(() => mint(admitted.userMessage.id)),
      Promise.resolve().then(() => mint(admitted.userMessage.id)),
    ]);
    expect(duplicates).toEqual([first, first]);
    expect(
      registry.reserveForChat(
        first.reference,
        first.envelope.subject,
        "autonomous-delivery",
        { toolCalls: 1, patchBytes: 0 },
        CHAT_AUTHORITY_TEST_NOW,
      ),
    ).toEqual({ ok: false, reason: "budget-exceeded" });
  });

  it("does not replace the same turn budget after a mode change or revocation", () => {
    const id = acceptedMessage();
    const first = mint(id);
    if (!first.ok) throw new Error("Expected authority");
    deps.agentAuthorityRegistry?.revoke(first.reference);
    expect(mint(id)).toEqual({ ok: false, reason: "revoked" });
    store.updateChat(chat.id, { toolMode: "autonomous-delivery" });
    expect(mint(id)).toEqual({ ok: false, reason: "invalid" });
  });

  it("refuses replay with a caller-renewed clock or a superseded human message", () => {
    const id = acceptedMessage();
    expect(
      mintAcceptedJiraChatAuthority(deps, {
        chatId: chat.id,
        userMessageId: id,
        startedAtMs: Date.parse(CHAT_AUTHORITY_TEST_NOW) + 1,
        nowMs: Date.parse(CHAT_AUTHORITY_TEST_NOW) + 1,
        correlationId: "renewed-clock",
      }).ok,
    ).toBe(false);
    acceptedMessage();
    expect(mint(id).ok).toBe(false);
  });

  it("refuses missing/nonhuman turns, missing binding and unverified credentials", () => {
    expect(mint("missing").ok).toBe(false);
    expect(mint(acceptedMessage("assistant")).ok).toBe(false);
    const message = acceptedMessage();
    updatePod({ verificationStatus: "unverified" });
    expect(mint(message).ok).toBe(false);
    updatePod({ verificationStatus: "ok" });
    store.updateChat(chat.id, { jiraPodId: null });
    expect(mint(message).ok).toBe(false);
  });

  it("reuses accepted consent across separately admitted human turns without replacing the issuer", () => {
    const first = mint(acceptedMessage());
    if (!first.ok) throw new Error("Expected accepted authority");
    const grants = new AtlassianActionApprovalRegistry(() => Date.parse(CHAT_AUTHORITY_TEST_NOW));
    const owners = { ...deps, atlassianActionApprovalRegistry: grants };
    const pending = requestJiraChatReadGrant(
      owners,
      chat.id,
      first.reference,
      CHAT_AUTHORITY_TEST_NOW,
      "first-human-turn",
    );
    if (pending.kind !== "review-required") throw new Error("Expected read consent");
    expect(
      grants.acceptChatReadGrant(
        pending.grant.grantId,
        first.envelope.subject,
        first.reference,
        "b".repeat(64),
      ).ok,
    ).toBe(true);
    const second = mint(acceptedMessage());
    if (!second.ok) throw new Error("Expected second accepted authority");
    expect(second.reference).not.toEqual(first.reference);
    expect(
      requestJiraChatReadGrant(
        owners,
        chat.id,
        second.reference,
        CHAT_AUTHORITY_TEST_NOW,
        "second-human-turn",
      ),
    ).toEqual({
      kind: "granted",
      grant: {
        ...pending.grant,
        state: "granted",
      },
    });
    expect(grants.getChatReadGrant(pending.grant.grantId)?.authority).toEqual(first.reference);
  });

  it.each([Number.NaN, -1, Number.MAX_SAFE_INTEGER])(
    "rejects invalid accepted time %s",
    (startedAtMs) => {
      expect(
        mintAcceptedJiraChatAuthority(deps, {
          chatId: chat.id,
          userMessageId: acceptedMessage(),
          startedAtMs,
          nowMs: Date.parse(CHAT_AUTHORITY_TEST_NOW),
          correlationId: "invalid-acceptance-time",
        }).ok,
      ).toBe(false);
    },
  );
});

describe("current ordinary Chat Jira authority facts", () => {
  it("resolves private metadata only from the current owned and verified binding", () => {
    expect(resolve()).toMatchObject({
      ok: true,
      credential: { authRef: "private-credential-reference" },
      envelope: { subject: { chatId: chat.id } },
    });
  });

  it("rereads binding generations rather than accepting a retained snapshot", () => {
    expect(resolve().ok).toBe(true);
    store.updateChat(chat.id, { toolMode: "autonomous-delivery" });
    expect(resolve().ok).toBe(false);
  });

  it.each(["disconnect", "close", "delete"] as const)(
    "denies after a direct store %s",
    (operation) => {
      if (operation === "disconnect") store.updateChat(chat.id, { jiraPodId: null });
      if (operation === "close") store.updateChat(chat.id, { status: "closed" });
      if (operation === "delete") store.deleteChat(chat.id);
      expect(resolve().ok).toBe(false);
    },
  );

  it.each([
    { verificationStatus: "auth-failed" },
    { verificationStatus: "unverified" },
    { verificationInProgress: true },
    { credentialOperation: "replace-token" },
    { credentialOperation: "delete" },
    { ownerDigest: "e".repeat(64) },
  ] as const)("rereads verification, custody work and ownership %j", (patch) => {
    expect(resolve().ok).toBe(true);
    updatePod(patch);
    expect(resolve().ok).toBe(false);
  });

  it("refuses a removed credential, replacement generation or changed actor", () => {
    const original = metadata;
    metadata = [];
    expect(resolve().ok).toBe(false);
    metadata = original.map((entry) => ({ ...entry, generation: 2 }));
    expect(resolve().ok).toBe(false);
    metadata = original;
    actor = "another-operator";
    expect(resolve().ok).toBe(false);
    actor = "";
    expect(resolve().ok).toBe(false);
  });

  it("fails closed without a graph registry", () => {
    deps = { ...deps, agentAuthorityRegistry: undefined };
    expect(resolve().ok).toBe(false);
  });

  it("revalidates the current deployment ceiling", () => {
    deps = { ...deps, autonomousDeliveryDeploymentCeiling: "governed-assist" };
    expect(resolve().ok).toBe(false);
  });
});

it("writes an unchanged allowed decision once however many requests a tool makes (S11 of #4173)", () => {
  const sink = createFileServerLogSink(project, { level: "debug" });
  setServerLogger(createServerLogger({ sink, level: "debug" }));
  try {
    for (let request = 0; request < 40; request += 1) expect(resolve().ok).toBe(true);
    updatePod({ verificationInProgress: true });
    for (let request = 0; request < 2; request += 1) expect(resolve().ok).toBe(false);
    updatePod({ verificationInProgress: false });
    for (let request = 0; request < 2; request += 1) expect(resolve().ok).toBe(true);
    // Another operation under the same chat has its own record of what it was allowed.
    resolveCurrentJiraChatAuthority(
      deps,
      chat.id,
      reference,
      CHAT_AUTHORITY_TEST_NOW,
      "other-state-proof",
    );
    sink.close?.();
    const current = persistedActivityLogLines(
      readPersistedActivityLog(project),
      "chat.tool-authority.operation",
    )
      .map((line) => expectActivityLogProof("chat.tool-authority.operation.current-state", line))
      .filter((entry) => entry.phase === "current-state");
    expect(current.map((entry) => [entry.correlationId, entry.readiness])).toEqual([
      ["fresh-state-proof", "ready"],
      // A refusal is never folded: each one denied a real request.
      ["fresh-state-proof", "verification-required"],
      ["fresh-state-proof", "verification-required"],
      ["fresh-state-proof", "ready"],
      ["other-state-proof", "ready"],
    ]);
  } finally {
    resetServerLogger();
  }
});

it("records closed current-state reasons through the real Activity Log without private metadata", () => {
  const sink = createFileServerLogSink(project, { level: "debug" });
  setServerLogger(createServerLogger({ sink, level: "debug" }));
  try {
    expect(resolve().ok).toBe(true);
    updatePod({ verificationInProgress: true });
    expect(resolve().ok).toBe(false);
    updatePod({ verificationInProgress: false });
    store.updateChat(chat.id, { toolMode: "autonomous-delivery" });
    expect(resolve().ok).toBe(false);
    store.updateChat(chat.id, { jiraPodId: null });
    expect(resolve().ok).toBe(false);
    sink.close?.();
    const lines = persistedActivityLogLines(
      readPersistedActivityLog(project),
      "chat.tool-authority.operation",
    );
    const records = lines.map((line) =>
      expectActivityLogProof("chat.tool-authority.operation.current-state", line),
    );
    const current = records.filter((entry) => entry.phase === "current-state");
    expect(current.map((entry) => entry.readiness)).toEqual([
      "ready",
      "verification-required",
      "authority-denied",
      "not-bound",
    ]);
    expect(current.every((entry) => entry.correlationId === "fresh-state-proof")).toBe(true);
    for (const privateValue of [
      chat.id,
      POD,
      "private-credential-reference",
      "https://jira.example.invalid",
      actor,
    ])
      expect(lines.join("\n")).not.toContain(privateValue);
  } finally {
    sink.close?.();
    resetServerLogger();
  }
});

function registerCurrentAuthority(overrides: Partial<ChatToolAuthorityEnvelope> = {}): void {
  const current = store.findChatById(chat.id);
  const binding = current?.jiraPodBinding;
  const actorDigest = jiraChatActorDigest(deps);
  if (current === undefined || binding === undefined || actorDigest === undefined)
    throw new Error("Expected current Chat authority facts");
  const value = chatAuthorityFixture({
    runId: "policy-run",
    requestedMode: current.toolMode ?? "governed-assist",
    subject: {
      actorDigest,
      chatId: chat.id,
      podId: binding.podId,
      bindingGeneration: binding.bindingGeneration,
      authenticationGeneration: binding.authenticationGeneration,
    },
    ...overrides,
  });
  const result = deps.agentAuthorityRegistry?.registerChat(
    value,
    "autonomous-delivery",
    CHAT_AUTHORITY_TEST_NOW,
    "chat-policy-proof",
  );
  if (result?.ok !== true) throw new Error("Expected current authority registration");
  reference = result.authorityRef;
}

function decide(
  action: AtlassianConnectorActionType,
): ReturnType<typeof decideGovernedJiraChatAction> {
  return decideGovernedJiraChatAction(
    action,
    deps,
    chat.id,
    reference,
    CHAT_AUTHORITY_TEST_NOW,
    "chat-policy-proof",
  );
}

function reserve(toolCalls = 1): ReturnType<typeof reserveCurrentJiraChatAuthority> {
  return reserveCurrentJiraChatAuthority(
    deps,
    chat.id,
    reference,
    { toolCalls, patchBytes: 0 },
    CHAT_AUTHORITY_TEST_NOW,
    "chat-policy-proof",
  );
}

describe("ordinary Chat composes the existing Atlassian policy", () => {
  it.each<CodingWorkbenchMode>(["governed-assist", "supervised-coding", "autonomous-delivery"])(
    "applies %s without a Coding session",
    (mode) => {
      store.updateChat(chat.id, { toolMode: mode });
      registerCurrentAuthority();
      expect(decide("jira.issue").kind).toBe(
        mode === "autonomous-delivery" ? "allowed" : "review-required",
      );
      expect(decide("create-issue").kind).toBe(
        mode === "autonomous-delivery" ? "allowed" : "review-required",
      );
      expect(decide("create-page").kind).toBe("policy-denied");
    },
  );

  it("refuses an administration scope injected without the stored human selection", () => {
    registerCurrentAuthority({
      connectorScopes: ["issue-tracker.read", "issue-tracker.write", "issue-tracker.admin"],
    });
    expect(resolve().ok).toBe(false);
    expect(decide("set-app-monitoring").kind).toBe("authority-denied");
  });

  it("never widens read-only authority in Full access", () => {
    store.updateChat(chat.id, { toolMode: "autonomous-delivery" });
    registerCurrentAuthority({ connectorScopes: ["issue-tracker.read"] });
    expect(decide("jira.issue").kind).toBe("allowed");
    expect(decide("create-issue").kind).toBe("policy-denied");
  });

  it("does not charge pending policy decisions and accumulates reservations", () => {
    registerCurrentAuthority({
      budget: { maxRuntimeMs: 60_000, maxToolCalls: 2, maxPatchBytes: 0 },
    });
    for (let i = 0; i < 4; i++) expect(decide("create-issue").kind).toBe("review-required");
    expect(reserve(1).ok).toBe(true);
    expect(reserve(1).ok).toBe(true);
    expect(reserve()).toEqual({ ok: false, reason: "budget-exceeded" });
  });

  it("rechecks current facts immediately before reservation", () => {
    expect(decide("jira.issue").kind).toBe("review-required");
    updatePod({ verificationInProgress: true });
    expect(reserve()).toEqual({ ok: false, reason: "invalid" });
    expect(decide("jira.issue")).toEqual({ kind: "authority-denied", reason: "authority-invalid" });
    updatePod({ verificationInProgress: false });
    expect(reserve().ok).toBe(true);
  });
});

it("reconstructs Chat policy and reservation through the real Activity Log", () => {
  const sink = createFileServerLogSink(project, { level: "debug" });
  setServerLogger(createServerLogger({ sink, level: "debug" }));
  try {
    expect(decide("jira.issue").kind).toBe("review-required");
    store.updateChat(chat.id, { toolMode: "autonomous-delivery" });
    registerCurrentAuthority();
    expect(decide("jira.issue").kind).toBe("allowed");
    expect(decide("create-issue").kind).toBe("allowed");
    expect(decide("create-page").kind).toBe("policy-denied");
    expect(reserve(1).ok).toBe(true);
    const lines = persistedActivityLogLines(
      readPersistedActivityLog(project),
      "chat.tool-authority.operation",
    );
    const records = lines.map((line) =>
      expectActivityLogProof("chat.tool-authority.operation.action-policy", line),
    );
    expect(
      records
        .filter((line) => line.phase === "action-policy")
        .map((line) => [line.actionType, line.actionTypeDigest, line.outcome]),
    ).toEqual([
      ["jira-read", sha256Hex("jira.issue"), "review-required"],
      ["jira-read", sha256Hex("jira.issue"), "allowed"],
      ["jira-write", sha256Hex("create-issue"), "allowed"],
      ["create-page", sha256Hex("create-page"), "policy-denied"],
    ]);
    expect(records.find((line) => line.outcome === "review-required")).toMatchObject({
      level: "info",
    });
    expect(records.find((line) => line.phase === "reserve")).toMatchObject({
      toolCalls: 1,
      outcome: "allowed",
    });
    // Keiko does not limit tokens (#4346): the reservation line counts no prompt tokens.
    expect(records.find((line) => line.phase === "reserve")).not.toHaveProperty("promptTokens");
    expect(records.every((line) => line.correlationId === "chat-policy-proof")).toBe(true);
    expect(lines.join("\n")).not.toContain("private-credential-reference");
    expect(lines.join("\n")).not.toContain(chat.id);
  } finally {
    sink.close?.();
    resetServerLogger();
  }
});

describe("ordinary Chat first-read consent admission", () => {
  let grants: AtlassianActionApprovalRegistry;
  const now = Date.parse(CHAT_AUTHORITY_TEST_NOW);
  beforeEach(() => {
    grants = new AtlassianActionApprovalRegistry(() => now, store.chatToolReadGrants);
  });

  function request(): ReturnType<typeof requestJiraChatReadGrant> {
    return requestJiraChatReadGrant(
      { ...deps, atlassianActionApprovalRegistry: grants },
      chat.id,
      reference,
      CHAT_AUTHORITY_TEST_NOW,
      "read-admission-proof",
    );
  }

  function pendingId(): string {
    const value = request();
    expect(value.kind).toBe("review-required");
    if (value.kind === "denied") throw new Error("Expected a grant request");
    return value.grant.grantId;
  }

  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "requests one explicit read grant in %s",
    (mode) => {
      store.updateChat(chat.id, { toolMode: mode });
      registerCurrentAuthority();
      const first = request();
      expect(first.kind).toBe("review-required");
      expect(request()).toEqual(first);
      if (first.kind === "denied") throw new Error("Expected grant");
      expect(first.grant.expiresAt).toBe(now + ATLASSIAN_ACTION_APPROVAL_TTL_MS);
      expect(JSON.stringify(first)).not.toMatch(
        /actorDigest|consentProofDigest|authority|authRef|baseUrl/,
      );
    },
  );

  it("reuses one pending request across current authorities without replacing its origin", () => {
    const id = pendingId();
    const origin = reference;
    registerCurrentAuthority({ runId: "next-turn" });
    expect(pendingId()).toBe(id);
    expect(grants.getChatReadGrant(id)?.authority).toEqual(origin);
  });

  it("retains consent across originating-turn changes but still requires current authority", () => {
    const id = pendingId();
    const entry = grants.getChatReadGrant(id);
    if (entry === undefined) throw new Error("Expected pending grant");
    expect(
      grants.acceptChatReadGrant(id, entry.grant.subject, entry.authority, "b".repeat(64)).ok,
    ).toBe(true);
    expect(request()).toMatchObject({ kind: "granted", grant: { grantId: id } });
    registerCurrentAuthority({ runId: "later-turn" });
    expect(request()).toMatchObject({ kind: "granted", grant: { grantId: id } });
    deps.agentAuthorityRegistry?.revoke(entry.authority);
    expect(request()).toMatchObject({ kind: "granted", grant: { grantId: id } });
    deps.agentAuthorityRegistry?.revoke(reference);
    expect(request()).toEqual({ kind: "denied", reason: "authority-denied" });
  });

  it("does not automatically ask again after rejection within the same authority", () => {
    const id = pendingId();
    const entry = grants.getChatReadGrant(id);
    if (entry === undefined) throw new Error("Expected pending grant");
    expect(grants.rejectChatReadGrant(id, entry.grant.subject, entry.authority).ok).toBe(true);
    expect(request()).toEqual({ kind: "denied", reason: "rejected" });
    registerCurrentAuthority({ runId: "new-human-turn" });
    expect(pendingId()).not.toBe(id);
  });

  it("caps the grant lifetime at the original authority expiry", () => {
    registerCurrentAuthority({ expiresAt: new Date(now + 30_000).toISOString() });
    const id = pendingId();
    expect(grants.getChatReadGrant(id)?.grant.expiresAt).toBe(now + 30_000);
  });

  it("fails closed without a graph approval owner or current read authority", () => {
    expect(
      requestJiraChatReadGrant(deps, chat.id, reference, CHAT_AUTHORITY_TEST_NOW, "missing-owner")
        .kind,
    ).toBe("denied");
    registerCurrentAuthority({ connectorScopes: ["issue-tracker.write"] });
    expect(request().kind).toBe("denied");
    updatePod({ verificationInProgress: true });
    expect(request().kind).toBe("denied");
  });

  it("records one request and causal reuse without private facts", () => {
    const sink = createFileServerLogSink(project, { level: "debug" });
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      const id = pendingId();
      expect(pendingId()).toBe(id);
      const lines = persistedActivityLogLines(
        readPersistedActivityLog(project),
        "chat.tool-authority.operation",
      );
      const records = lines.map((line) =>
        expectActivityLogProof("chat.tool-authority.operation.read-grant-admission", line),
      );
      expect(
        records.filter((line) => line.grantState === "pending").map((line) => line.affectedCount),
      ).toEqual([1, 0]);
      expect(records.every((line) => line.correlationId === "read-admission-proof")).toBe(true);
      for (const value of [id, chat.id, POD, actor, "private-credential-reference"])
        expect(lines.join("\n")).not.toContain(value);
    } finally {
      sink.close?.();
      resetServerLogger();
    }
  });

  it("fails closed when the authority expires during grant creation", () => {
    registerCurrentAuthority({ expiresAt: new Date(now + 1).toISOString() });
    grants = new AtlassianActionApprovalRegistry(() => now + 2);
    expect(request()).toEqual({ kind: "denied", reason: "unavailable" });
  });

  it("retains the shared approval capacity bound", () => {
    const current = resolve();
    if (!current.ok) throw new Error("Expected authority");
    for (let i = 0; i < ATLASSIAN_ACTION_APPROVAL_MAX_PENDING; i++) {
      expect(
        grants.createChatReadGrant({
          authority: reference,
          grant: {
            schemaVersion: "1",
            kind: "jira-chat-read-grant",
            grantId: `occupied-${String(i)}`,
            subject: { ...current.envelope.subject, bindingGeneration: i + 50 },
            disclosureVersion: "jira-chat-read-v1",
            requestedAt: now,
            expiresAt: now + ATLASSIAN_ACTION_APPROVAL_TTL_MS,
            state: "pending",
            consentProofDigest: null,
          },
        }).ok,
      ).toBe(true);
    }
    expect(request()).toEqual({ kind: "denied", reason: "capacity-exhausted" });
  });
});

describe("ordinary Chat catalog read admission", () => {
  const start = Date.parse(CHAT_AUTHORITY_TEST_NOW);
  let now = start;
  let deadlineSpan = 60_000;
  let grants: AtlassianActionApprovalRegistry;
  let requests: number;
  let notifications: number;
  let beforeConnection: () => void;
  let afterRequest: () => void;
  let responseBody: string;
  let consent: (grant: ChatToolReadGrantView) => void | Promise<void>;
  const hosts: { close: () => Promise<void> }[] = [];

  beforeEach(() => {
    now = start;
    deadlineSpan = 60_000;
    grants = new AtlassianActionApprovalRegistry(() => now);
    requests = 0;
    notifications = 0;
    beforeConnection = (): void => undefined;
    afterRequest = (): void => undefined;
    responseBody = "[]";
    consent = (view): void => {
      const entry = grants.getChatReadGrant(view.grantId);
      if (entry === undefined) throw new Error("Expected retained grant");
      expect(
        grants.acceptChatReadGrant(
          view.grantId,
          entry.grant.subject,
          entry.authority,
          "f".repeat(64),
          "catalog-consent-proof",
        ).ok,
      ).toBe(true);
    };
  });
  afterEach(async () => {
    await Promise.all(hosts.splice(0).map((host) => host.close()));
  });

  function grantEnvelope(): Pick<ChatToolAuthorityEnvelope, "subject" | "expiresAt"> {
    const current = resolveCurrentJiraChatAuthority(
      deps,
      chat.id,
      reference,
      new Date(now).toISOString(),
      "catalog-consent-proof",
    );
    if (!current.ok) throw new Error("Expected current authority");
    return current.envelope;
  }
  function grantSubject(): ChatToolAuthorityEnvelope["subject"] {
    return grantEnvelope().subject;
  }

  function context(): JiraChatCatalogContext {
    return {
      runId: "ordinary-chat-turn",
      correlationId: "catalog-consent-proof",
      chatId: chat.id,
      authority: reference.envelopeDigest,
      authorityReference: reference,
      authorityExpiresAt: new Date(
        Math.max(Date.parse("2026-07-09T13:00:00.000Z"), now + deadlineSpan),
      ).toISOString(),
      deadlineAt: new Date(now + deadlineSpan).toISOString(),
      signal: new AbortController().signal,
    };
  }

  async function catalogFixture(
    maxToolCalls = 3,
    primary: import("@oscharko-dev/keiko-activity-log").ServerLogSink = createBufferedServerLogSink(),
    withKnowledge = false,
    adminTool = false,
  ): Promise<{
    binder: ReturnType<typeof createCatalogToolBinder>;
    budget: ReturnType<typeof createHarnessCatalogBudget>;
    counters: RunCounters;
    managed: Awaited<ReturnType<typeof createManagedProviderCatalog<JiraChatCatalogConsumer>>>;
    handlers: readonly { execute: ReturnType<typeof vi.fn> }[];
    executeMutation: ReturnType<typeof vi.fn>;
  }> {
    const current = context();
    const counters: RunCounters = {
      iterations: 0,
      modelCalls: 0,
      toolCalls: 0,
      commandExecutions: 0,
      failureAttempts: 0,
      browserNavigations: 0,
    };
    const budget = createHarnessCatalogBudget({
      ...current,
      counters,
      now: () => now,
      deadlineAt: now + deadlineSpan,
      limits: { ...DEFAULT_LIMITS, maxToolCalls },
    });
    const log = {
      primary,
      diagnostics: { record: (): void => undefined },
    };
    const executeMutation = vi.fn<
      JiraManagedMutationExecutor<CatalogHandlerContext<JiraChatCatalogConsumer>>
    >(() => Promise.reject(new TypeError("Administration must not execute in this read fixture")));
    const provider = createJiraProviderForCatalog<CatalogHandlerContext<JiraChatCatalogConsumer>>(
      () => {
        beforeConnection();
        return {
          baseUrl: "https://jira.example.invalid/context",
          deployment: "data-center",
          http: async (): Promise<
            import("@oscharko-dev/keiko-connectors").AtlassianHttpBodyResult
          > => {
            requests++;
            await Promise.resolve();
            afterRequest();
            return {
              kind: "response",
              status: 200,
              bodyText: responseBody,
              bodyBytes: Buffer.byteLength(responseBody),
              truncated: false,
            };
          },
        };
      },
      adminTool ? ["jira.set-app-monitoring"] : READ_FIXTURE_TOOLS,
      executeMutation,
    );
    const managed = await createManagedProviderCatalog<JiraChatCatalogConsumer>({
      providers: withKnowledge
        ? [provider, createKnowledgeRequirementsProvider(deps as unknown as UiHandlerDeps)]
        : [provider],
      profile: { id: "jira-chat", version: 1 },
      log,
      correlationId: current.correlationId,
      now: () => now,
      routes: withKnowledge
        ? jiraChatCatalogRoutes([...READ_FIXTURE_TOOLS, ...KNOWLEDGE_CHAT_TOOLS])
        : adminTool
          ? jiraChatCatalogRoutes(["jira.set-app-monitoring"])
          : jiraChatCatalogRoutes(READ_FIXTURE_TOOLS),
    });
    hosts.push(managed);
    const admission = createJiraChatCatalogAdmission({
      deps: { ...deps, atlassianActionApprovalRegistry: grants },
      context: () => current,
      now: () => now,
      requestReadConsent: (view): Promise<void> => {
        notifications++;
        expect(requests).toBe(0);
        expect(counters.toolCalls).toBe(0);
        return Promise.resolve(consent(view));
      },
    });
    const handlers = managed.handlerBindings.map((binding) => ({
      ...binding,
      execute: vi.fn(binding.execute),
    }));
    const binder = createCatalogToolBinder<JiraChatCatalogConsumer>(
      {
        ...admission,
        consumerPort: jiraChatCatalogConsumerPort,
        projection: managed.projection,
        handlerBindings: handlers,
        budgetPort: budget.port,
        logPort: log,
      },
      {
        catalog: managed.catalog,
        context: () => current,
        now: () => now,
        mintId: randomUUID,
        invocationRegistry: createCodingToolInvocationRegistry({ now: () => now }),
      },
    );
    return { binder, budget, counters, managed, handlers, executeMutation };
  }

  async function dispatch(
    f: Awaited<ReturnType<typeof catalogFixture>>,
    suffix: string,
    args: unknown = {},
    tool = "keiko.jira.projects",
    offeredEarlier?: ReturnType<typeof f.binder.offer>,
  ): Promise<Awaited<ReturnType<typeof f.binder.dispatch>>> {
    const offered = offeredEarlier ?? f.binder.offer();
    const descriptor = f.managed.catalog.descriptors.find(
      (entry) => entry.toolRef.canonicalId === tool,
    );
    if (descriptor === undefined) throw new Error("Expected project descriptor");
    const result = await f.binder.dispatch(
      {
        kind: "bound",
        toolRef: descriptor.toolRef,
        projectionDigest: offered.binding.projectionDigest,
        offerId: offered.offerId,
        arguments: args,
      },
      { actionId: `read-${suffix}`, idempotencyKey: `read-key-${suffix}` },
    );
    if (result.kind === "settled") f.budget.acceptReceipt(result.receipt, descriptor);
    return result;
  }

  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "does not offer or execute administration with ordinary write scope in %s",
    async (mode) => {
      store.updateChat(chat.id, { toolMode: mode });
      registerCurrentAuthority();
      const f = await catalogFixture(3, createBufferedServerLogSink(), false, true);
      expect(f.binder.offer().toolRefs).toEqual([]);
      expect(
        await dispatch(
          f,
          "admin-denied",
          { expectedEnabled: false, enabled: true },
          "keiko.jira.set.app.monitoring",
        ),
      ).not.toMatchObject({ result: { status: "completed" } });
      expect(requests).toBe(0);
      expect(notifications).toBe(0);
      expect(f.handlers.every((handler) => handler.execute.mock.calls.length === 0)).toBe(true);
      expect(f.executeMutation).not.toHaveBeenCalled();
    },
  );

  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "reads through the SDK only after consent in %s",
    async (mode) => {
      store.updateChat(chat.id, { toolMode: mode });
      registerCurrentAuthority();
      const f = await catalogFixture();
      expect(f.binder.offer().toolRefs).toHaveLength(12);
      expect(notifications).toBe(0);
      expect(await dispatch(f, "first")).toMatchObject({
        kind: "settled",
        result: { status: "completed", data: { items: [] } },
      });
      expect(requests).toBe(1);
      expect(f.counters.toolCalls).toBe(1);
      expect(await dispatch(f, "second")).toMatchObject({
        kind: "settled",
        result: { status: "completed" },
      });
      expect(notifications).toBe(1);
      expect(requests).toBe(2);
      expect(f.counters.toolCalls).toBe(2);
    },
  );

  it.each(["mode", "budget"] as const)(
    "refuses handler entry when %s changes while read approval is pending",
    async (change) => {
      registerCurrentAuthority({
        budget: { maxRuntimeMs: 60_000, maxToolCalls: 1, maxPatchBytes: 0 },
      });
      const accept = consent;
      let resume = (): void => undefined;
      let entered = (_view: ChatToolReadGrantView): void => undefined;
      const waiting = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const requested = new Promise<ChatToolReadGrantView>((resolve) => {
        entered = resolve;
      });
      consent = (view): Promise<void> => {
        entered(view);
        return waiting;
      };
      const f = await catalogFixture();
      const pending = dispatch(f, `pending-${change}`);
      try {
        const view = await requested;
        expect(grants.getChatReadGrant(view.grantId)?.grant.state).toBe("pending");
        if (change === "mode") store.updateChat(chat.id, { toolMode: "autonomous-delivery" });
        else expect(reserve().ok).toBe(true);
        await accept(view);
        expect(grants.getChatReadGrant(view.grantId)?.grant.state).toBe("granted");
        resume();
        expect(await pending).toMatchObject({
          kind: "settled",
          result: { status: "denied", effectStarted: false },
        });
        for (const handler of f.handlers) expect(handler.execute).not.toHaveBeenCalled();
        expect(requests).toBe(0);
        expect(f.counters.toolCalls).toBe(0);
      } finally {
        resume();
        await pending;
      }
    },
  );

  it("hosts the requirements read on the same catalog without a Jira read grant (#4179)", async () => {
    registerCurrentAuthority();
    const f = await catalogFixture(3, undefined, true);

    // The Jira reads and the canonical Knowledge read catalog share this offer.
    expect(f.binder.offer().toolRefs).toHaveLength(
      READ_FIXTURE_TOOLS.length + KNOWLEDGE_CHAT_TOOLS.length,
    );
    const result = await dispatch(f, "knowledge", {}, "keiko.knowledge.requirements");

    // The Chat has no Knowledge Pod: the handler is entered and answers with a closed reason.
    expect(result).toMatchObject({
      kind: "settled",
      result: { status: "failed", data: { outcome: "failed", reason: "no-knowledge-pod" } },
    });
    expect(notifications).toBe(0);
    expect(requests).toBe(0);
    expect(f.handlers.filter((handler) => handler.execute.mock.calls.length > 0)).toHaveLength(1);
  });

  it("refuses the requirements read once the Chat's Jira binding is gone (#4179)", async () => {
    registerCurrentAuthority();
    const f = await catalogFixture(3, undefined, true);
    store.updateChat(chat.id, { jiraPodId: null });

    const result = await dispatch(f, "no-authority", {}, "keiko.knowledge.requirements");

    expect(result).toMatchObject({ kind: "settled" });
    expect(result).not.toMatchObject({ result: { status: "completed" } });
    for (const handler of f.handlers) expect(handler.execute).not.toHaveBeenCalled();
  });

  it("keeps the automatic read grant current for a running invocation past its first lifetime", async () => {
    registerCurrentAuthority({
      expiresAt: new Date(start + 2 * ATLASSIAN_ACTION_APPROVAL_TTL_MS).toISOString(),
      budget: {
        maxRuntimeMs: 7_200_000,
        maxToolCalls: 20,
        maxPatchBytes: 0,
      },
    });
    deadlineSpan = 2 * ATLASSIAN_ACTION_APPROVAL_TTL_MS;
    const f = await catalogFixture(5);
    const offered = f.binder.offer();
    expect(await dispatch(f, "issue", {}, "keiko.jira.projects", offered)).toMatchObject({
      result: { status: "completed" },
    });
    const issued = grants.findGrantedChatReadGrant(grantSubject());
    if (issued === undefined) throw new Error("Expected the automatic grant");
    // The long invocation re-checks its effect guard at 70 % of the lifetime and again after the
    // original expiry: the grant is renewed in place, never re-requested.
    now = start + Math.floor(ATLASSIAN_ACTION_APPROVAL_TTL_MS * 0.7);
    expect(await dispatch(f, "mid", {}, "keiko.jira.projects", offered)).toMatchObject({
      result: { status: "completed" },
    });
    expect(grants.findGrantedChatReadGrant(grantSubject())?.expiresAt).toBe(
      now + ATLASSIAN_ACTION_APPROVAL_TTL_MS,
    );
    now = start + ATLASSIAN_ACTION_APPROVAL_TTL_MS + 60_000;
    expect(await dispatch(f, "late", {}, "keiko.jira.projects", offered)).toMatchObject({
      result: { status: "completed" },
    });
    expect(grants.findGrantedChatReadGrant(grantSubject())?.grantId).toBe(issued.grantId);
    expect(notifications).toBe(1);
  });

  it.each(["binding", "actor"] as const)(
    "does not renew the grant once the %s is no longer current",
    async (change) => {
      registerCurrentAuthority({
        expiresAt: new Date(start + 2 * ATLASSIAN_ACTION_APPROVAL_TTL_MS).toISOString(),
        budget: {
          maxRuntimeMs: 7_200_000,
          maxToolCalls: 20,
          maxPatchBytes: 0,
        },
      });
      deadlineSpan = 2 * ATLASSIAN_ACTION_APPROVAL_TTL_MS;
      const f = await catalogFixture(5);
      const offered = f.binder.offer();
      expect(await dispatch(f, "issue", {}, "keiko.jira.projects", offered)).toMatchObject({
        result: { status: "completed" },
      });
      const subject = grantSubject();
      const before = grants.findGrantedChatReadGrant(subject)?.expiresAt;
      now = start + Math.floor(ATLASSIAN_ACTION_APPROVAL_TTL_MS * 0.7);
      if (change === "binding") store.updateChat(chat.id, { jiraPodId: null });
      if (change === "actor") actor = "other-operator";
      expect(await dispatch(f, "denied", {}, "keiko.jira.projects", offered)).not.toMatchObject({
        result: { status: "completed" },
      });
      expect(grants.findGrantedChatReadGrant(subject)?.expiresAt ?? before).toBe(before);
    },
  );

  it("never renews a grant past the authority envelope", async () => {
    const envelopeEnd = Date.parse("2026-07-09T13:00:00.000Z");
    registerCurrentAuthority({
      budget: {
        maxRuntimeMs: 7_200_000,
        maxToolCalls: 20,
        maxPatchBytes: 0,
      },
    });
    deadlineSpan = ATLASSIAN_ACTION_APPROVAL_TTL_MS;
    now = envelopeEnd - ATLASSIAN_ACTION_APPROVAL_TTL_MS - 100_000;
    const f = await catalogFixture(5);
    const offered = f.binder.offer();
    const again = (suffix: string): ReturnType<typeof dispatch> =>
      dispatch(f, suffix, {}, "keiko.jira.projects", offered);
    expect(await again("issue")).toMatchObject({ result: { status: "completed" } });
    now += Math.floor(ATLASSIAN_ACTION_APPROVAL_TTL_MS * 0.7);
    expect(await again("mid")).toMatchObject({ result: { status: "completed" } });
    expect(grants.findGrantedChatReadGrant(grantSubject())?.expiresAt).toBe(envelopeEnd);
    now = envelopeEnd + 1;
    expect(await again("expired")).not.toMatchObject({ result: { status: "completed" } });
  });

  it("slides the grant on each passing check, so model calls of nine minutes keep it current", async () => {
    registerCurrentAuthority({
      expiresAt: new Date(start + 2 * ATLASSIAN_ACTION_APPROVAL_TTL_MS).toISOString(),
      budget: {
        maxRuntimeMs: 7_200_000,
        maxToolCalls: 20,
        maxPatchBytes: 0,
      },
    });
    deadlineSpan = 2 * ATLASSIAN_ACTION_APPROVAL_TTL_MS;
    const f = await catalogFixture(5);
    const offered = f.binder.offer();
    const again = (suffix: string): ReturnType<typeof dispatch> =>
      dispatch(f, suffix, {}, "keiko.jira.projects", offered);
    const minutes = (count: number): number => count * 60_000;
    expect(await again("t0")).toMatchObject({ result: { status: "completed" } });
    const issued = grants.findGrantedChatReadGrant(grantSubject());
    now = start + minutes(9);
    expect(await again("t9")).toMatchObject({ result: { status: "completed" } });
    now = start + minutes(18);
    expect(await again("t18")).toMatchObject({ result: { status: "completed" } });
    expect(grants.findGrantedChatReadGrant(grantSubject())?.grantId).toBe(issued?.grantId);
    expect(notifications).toBe(1);
    // A gap longer than the lifetime lets the grant lapse: the next read needs a fresh consent.
    now += ATLASSIAN_ACTION_APPROVAL_TTL_MS + 1;
    expect(grants.findGrantedChatReadGrant(grantSubject())).toBeUndefined();
  });

  it("re-binds a previous turn's grant to the running turn's authority and keeps it current", async () => {
    const long = {
      expiresAt: new Date(start + 2 * ATLASSIAN_ACTION_APPROVAL_TTL_MS).toISOString(),
      budget: {
        maxRuntimeMs: 7_200_000,
        maxToolCalls: 20,
        maxPatchBytes: 0 as const,
      },
    };
    deadlineSpan = 2 * ATLASSIAN_ACTION_APPROVAL_TTL_MS;
    registerCurrentAuthority({ ...long, runId: "turn-a" });
    const authorityA = reference;
    const turnA = await catalogFixture(5);
    expect(await dispatch(turnA, "issue")).toMatchObject({ result: { status: "completed" } });
    const issued = grants.findGrantedChatReadGrant(grantSubject());
    registerCurrentAuthority({ ...long, runId: "turn-b" });
    const authorityB = reference;
    expect(authorityB).not.toEqual(authorityA);
    const turnB = await catalogFixture(5);
    const offered = turnB.binder.offer();
    const again = (suffix: string): ReturnType<typeof dispatch> =>
      dispatch(turnB, suffix, {}, "keiko.jira.projects", offered);
    expect(await again("t0")).toMatchObject({ result: { status: "completed" } });
    for (const minutes of [9, 18]) {
      now = start + minutes * 60_000;
      expect(await again(`t${String(minutes)}`)).toMatchObject({ result: { status: "completed" } });
    }
    const current = grants.findGrantedChatReadGrant(grantSubject());
    expect(current?.grantId).toBe(issued?.grantId);
    expect(grants.getChatReadGrant(issued?.grantId ?? "")?.authority).toEqual(authorityB);
    expect(notifications).toBe(1);
  });

  it("does not renew a grant of another subject", async () => {
    registerCurrentAuthority({
      expiresAt: new Date(start + ATLASSIAN_ACTION_APPROVAL_TTL_MS).toISOString(),
      budget: {
        maxRuntimeMs: 7_200_000,
        maxToolCalls: 20,
        maxPatchBytes: 0,
      },
    });
    const f = await catalogFixture(5);
    expect(await dispatch(f, "issue")).toMatchObject({ result: { status: "completed" } });
    const subject = grantSubject();
    const before = grants.findGrantedChatReadGrant(subject)?.expiresAt;
    now += 120_000;
    const other = { ...grantEnvelope(), subject: { ...subject, bindingGeneration: 99 } };
    renewRunningReadGrant(grants, other, reference, now, "other-subject");
    expect(grants.findGrantedChatReadGrant(subject)?.expiresAt).toBe(before);
  });

  it("does not keep the Jira grant alive for a Knowledge Pod read", async () => {
    registerCurrentAuthority({
      expiresAt: new Date(start + 2 * ATLASSIAN_ACTION_APPROVAL_TTL_MS).toISOString(),
      budget: {
        maxRuntimeMs: 7_200_000,
        maxToolCalls: 20,
        maxPatchBytes: 0,
      },
    });
    deadlineSpan = 2 * ATLASSIAN_ACTION_APPROVAL_TTL_MS;
    const f = await catalogFixture(5);
    expect(await dispatch(f, "jira")).toMatchObject({ result: { status: "completed" } });
    const before = grants.findGrantedChatReadGrant(grantSubject())?.expiresAt;
    const current = context();
    const admission = createJiraChatCatalogAdmission({
      deps: { ...deps, atlassianActionApprovalRegistry: grants },
      context: () => current,
      now: () => now,
    });
    const guardOf = (tool: JiraChatCatalogAction["tool"]): JiraChatCatalogConsumer["guard"] => {
      const admitted = admission.authorityPort.admit(current.authority, {
        actionId: `guard-${tool}`,
        idempotencyKey: `guard-key-${tool}`,
        tool,
        argumentsDigest: "a".repeat(64),
      });
      if (!admitted.ok) throw new Error("Expected admission");
      return admitted.mutationGuard;
    };
    now = start + 120_000;
    expect(guardOf(KNOWLEDGE_CHAT_TOOLS[0]).check()).toBe(true);
    expect(grants.findGrantedChatReadGrant(grantSubject())?.expiresAt).toBe(before);
    expect(guardOf(READ_FIXTURE_TOOLS[0]).check()).toBe(true);
    expect(grants.findGrantedChatReadGrant(grantSubject())?.expiresAt).toBe(
      now + ATLASSIAN_ACTION_APPROVAL_TTL_MS,
    );
  });

  it("refuses a violating write in its approval-free preflight and never dry-runs a read (#4321)", async () => {
    const current = context();
    const preflightWrite = vi.fn(() => Promise.resolve({ outcome: "rejected" }));
    const admission = createJiraChatCatalogAdmission({
      deps: { ...deps, atlassianActionApprovalRegistry: grants },
      context: () => current,
      now: () => now,
      preflightWrite,
    });
    const action = (tool: JiraChatCatalogAction["tool"]): JiraChatCatalogAction => ({
      actionId: `preflight-${tool}`,
      idempotencyKey: `preflight-key-${tool}`,
      tool,
      argumentsDigest: "a".repeat(64),
    });
    const preflight = admission.approvalPort.preflight;
    if (preflight === undefined) throw new Error("Expected an approval-free preflight");
    await expect(preflight(action("jira.create"), current)).rejects.toMatchObject({
      status: "failed",
      reason: "provider-reported-error",
      providerResult: {
        outcome: "rejected",
        operationBinding: jiraOperationBindingForTool("jira.create"),
      },
    });
    await expect(preflight(action(READ_FIXTURE_TOOLS[0]), current)).resolves.toBeUndefined();
    expect(preflightWrite).toHaveBeenCalledOnce();
  });

  it("hands the approval-free preflight the trace its write will receive (LIM27)", async () => {
    const current = context();
    const digest = "a".repeat(64);
    const trace = {
      labels: ["requirement"],
      footer: "trace",
      footerStart: "start",
      footerEnd: "end",
      replaceLabelPrefixes: [],
    };
    const prepared: PreparedJiraSource = {
      operation: "jira.create",
      argumentsDigest: digest,
      sourceDigest: "b".repeat(64),
      items: [{ ref: "single", item: {}, sourceDigest: "b".repeat(64), trace }],
      itemRefs: ["single"],
    };
    const sourcePreparation: JiraChatSourcePreparation = {
      prepareInvocation: () => Promise.resolve(undefined),
      sourceFor: (actionId, argumentsDigest) =>
        actionId === "traced" && argumentsDigest === digest ? prepared : undefined,
      sourceDigestFor: () => undefined,
      refusalFor: () => undefined,
      current: () => true,
    };
    const preflightWrite = vi.fn(() => Promise.resolve(undefined));
    const admission = createJiraChatCatalogAdmission({
      deps: { ...deps, atlassianActionApprovalRegistry: grants },
      context: () => current,
      now: () => now,
      sourcePreparation,
      preflightWrite,
    });
    const preflight = admission.approvalPort.preflight;
    if (preflight === undefined) throw new Error("Expected an approval-free preflight");
    const write = (actionId: string): JiraChatCatalogAction => ({
      actionId,
      idempotencyKey: `key-${actionId}`,
      tool: "jira.create",
      argumentsDigest: digest,
    });
    await expect(preflight(write("traced"), current)).resolves.toBeUndefined();
    await expect(preflight(write("untraced"), current)).resolves.toBeUndefined();
    expect(preflightWrite.mock.calls).toEqual([
      [write("traced"), current, trace],
      [write("untraced"), current, undefined],
    ]);
  });

  it("leaves a pending grant to expire", () => {
    registerCurrentAuthority({
      expiresAt: new Date(start + 2 * ATLASSIAN_ACTION_APPROVAL_TTL_MS).toISOString(),
    });
    const pending = requestJiraChatReadGrant(
      { ...deps, atlassianActionApprovalRegistry: grants },
      chat.id,
      reference,
      new Date(now).toISOString(),
      "pending-proof",
    );
    if (pending.kind !== "review-required") throw new Error("Expected a pending grant");
    renewRunningReadGrant(grants, grantEnvelope(), reference, now + 400_000, "pending-proof");
    expect(grants.getChatReadGrant(pending.grant.grantId)?.grant.expiresAt).toBe(
      start + ATLASSIAN_ACTION_APPROVAL_TTL_MS,
    );
    now = start + ATLASSIAN_ACTION_APPROVAL_TTL_MS + 1;
    expect(grants.getChatReadGrant(pending.grant.grantId)).toBeUndefined();
  });

  it("does not treat a completed notification as human consent", async () => {
    consent = (): void => undefined;
    const f = await catalogFixture();
    expect(await dispatch(f, "unapproved")).toMatchObject({
      kind: "settled",
      result: { status: "denied" },
      receipt: { effectStarted: false, budgetDisposition: "not-reserved" },
    });
    expect(requests).toBe(0);
    expect(f.counters.toolCalls).toBe(0);
  });

  it("rejects model authority and routing overrides before requesting consent", async () => {
    const f = await catalogFixture();
    expect(await dispatch(f, "override", { chatId: "other", authority: reference })).toMatchObject({
      kind: "settled",
      result: { status: "invalid" },
    });
    expect(notifications).toBe(0);
    expect(requests).toBe(0);
  });

  it.each(["disconnect", "reverify", "actor", "revoke"] as const)(
    "stops at the final HTTP boundary after %s",
    async (change) => {
      const f = await catalogFixture();
      beforeConnection = (): void => {
        if (change === "disconnect") store.updateChat(chat.id, { jiraPodId: null });
        if (change === "reverify") updatePod({ verificationInProgress: true });
        if (change === "actor") actor = "other-operator";
        if (change === "revoke") grants.revokeChatReadGrants(chat.id);
      };
      const result = await dispatch(f, change);
      expect(result).not.toMatchObject({ result: { status: "completed" } });
      expect(requests).toBe(0);
      expect(f.counters.toolCalls).toBe(0);
    },
  );

  it("reconstructs consent admission and a refused effect through the real Activity Log", async () => {
    const sink = createFileServerLogSink(project, { level: "debug" });
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      const f = await catalogFixture();
      expect(await dispatch(f, "logged")).toMatchObject({ result: { status: "completed" } });
      beforeConnection = (): void => {
        updatePod({ verificationInProgress: true });
      };
      expect(await dispatch(f, "refused")).not.toMatchObject({ result: { status: "completed" } });
      const lines = persistedActivityLogLines(
        readPersistedActivityLog(project),
        "chat.tool-authority.operation",
      );
      const records = lines.map((line) =>
        expectActivityLogProof("chat.tool-authority.operation.catalog-read", line),
      );
      const outcomes = new Set(
        records.filter((line) => line.phase === "catalog-read").map((line) => line.outcome),
      );
      expect([...outcomes].sort()).toEqual(["allowed", "invalid", "review-required"]);
      expect(requests).toBe(1);
      for (const value of [
        chat.id,
        POD,
        actor,
        "private-credential-reference",
        "jira.example.invalid",
      ])
        expect(lines.join("\n")).not.toContain(value);
    } finally {
      sink.close?.();
      resetServerLogger();
    }
  });

  it.each(["disconnect", "reverify", "actor", "revoke"] as const)(
    "discards a late read result after %s while retaining the performed-effect charge",
    async (change) => {
      const f = await catalogFixture();
      responseBody = JSON.stringify([{ id: "10", key: "KEIKO", name: "Late private project" }]);
      afterRequest = (): void => {
        if (change === "disconnect") store.updateChat(chat.id, { jiraPodId: null });
        if (change === "reverify") updatePod({ verificationInProgress: true });
        if (change === "actor") actor = "other-operator";
        if (change === "revoke") grants.revokeChatReadGrants(chat.id);
      };
      const result = await dispatch(f, `late-${change}`);
      expect(result).toMatchObject({
        kind: "settled",
        result: { status: "denied", reason: "effect-denied" },
        receipt: { effectStarted: true, budgetDisposition: "committed" },
      });
      expect(JSON.stringify(result)).not.toContain("Late private project");
      expect(requests).toBe(1);
      expect(f.counters.toolCalls).toBe(1);
    },
  );

  it("records a discarded late read with one committed settlement", async () => {
    const sink = createFileServerLogSink(project, { level: "debug" });
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      const f = await catalogFixture(3, sink);
      afterRequest = (): void => {
        grants.revokeChatReadGrants(chat.id, "catalog-consent-proof");
      };
      expect(await dispatch(f, "late-proof")).toMatchObject({ result: { status: "denied" } });
      const persisted = readPersistedActivityLog(project);
      const checks = persistedActivityLogLines(persisted, "chat.tool-authority.operation").map(
        (line) => expectActivityLogProof("chat.tool-authority.operation.late-read-result", line),
      );
      expect(
        checks.some((entry) => entry.phase === "catalog-read" && entry.outcome === "invalid"),
      ).toBe(true);
      const settlements = persistedActivityLogLines(persisted, "tool-catalog.invocation-settled");
      expect(settlements).toHaveLength(1);
      expect(settlements[0]).toContain('"effectStarted":true');
      expect(settlements[0]).toContain('"budgetDisposition":"committed"');
      expect(requests).toBe(1);
      expect(f.counters.toolCalls).toBe(1);
    } finally {
      sink.close?.();
      resetServerLogger();
    }
  });

  it("uses the existing Harness counter and stops at its last slot", async () => {
    const f = await catalogFixture(1);
    expect(await dispatch(f, "one")).toMatchObject({ result: { status: "completed" } });
    expect(await dispatch(f, "two")).toMatchObject({
      result: { status: "denied", reason: "budget-exhausted" },
    });
    expect(requests).toBe(1);
    expect(f.counters.toolCalls).toBe(1);
  });
});

describe("ordinary Chat exact-action write approval admission", () => {
  let approvals: AtlassianActionApprovalRegistry;
  const now = Date.parse(CHAT_AUTHORITY_TEST_NOW);
  const action = {
    invocationId: "canonical-turn-call",
    operation: "jira.comment",
    actionDigest: "a".repeat(64),
  } as const;
  beforeEach(() => {
    approvals = new AtlassianActionApprovalRegistry(() => now);
  });

  function request(digest = action.actionDigest): ReturnType<typeof requestJiraChatWriteApproval> {
    return requestJiraChatWriteApproval(
      { ...deps, atlassianActionApprovalRegistry: approvals },
      chat.id,
      reference,
      { ...action, actionDigest: digest },
      CHAT_AUTHORITY_TEST_NOW,
      "write-admission",
    );
  }

  function grantRead(): string {
    const value = requestJiraChatReadGrant(
      { ...deps, atlassianActionApprovalRegistry: approvals },
      chat.id,
      reference,
      CHAT_AUTHORITY_TEST_NOW,
      "write-read-consent",
    );
    if (value.kind === "denied") throw new Error("Expected read consent request");
    const retained = approvals.getChatReadGrant(value.grant.grantId);
    if (retained === undefined) throw new Error("Expected retained read consent");
    expect(
      approvals.acceptChatReadGrant(
        value.grant.grantId,
        retained.grant.subject,
        retained.authority,
        "b".repeat(64),
      ).ok,
    ).toBe(true);
    return value.grant.grantId;
  }

  function pending(): NonNullable<
    ReturnType<AtlassianActionApprovalRegistry["getChatWriteApproval"]>
  > {
    const value = request();
    if (value.kind === "denied" || value.kind === "allowed")
      throw new Error("Expected approval request");
    const entry = approvals.getChatWriteApproval(value.approval.approvalId);
    if (entry === undefined) throw new Error("Expected retained write approval");
    return entry;
  }

  it("gives the human the full decision time however little of the read grant is left", () => {
    let clock = now;
    approvals = new AtlassianActionApprovalRegistry(() => clock);
    store.updateChat(chat.id, { toolMode: "governed-assist" });
    registerCurrentAuthority({
      expiresAt: new Date(now + 3 * ATLASSIAN_ACTION_APPROVAL_TTL_MS).toISOString(),
      budget: {
        maxRuntimeMs: 3 * ATLASSIAN_ACTION_APPROVAL_TTL_MS,
        maxToolCalls: 20,
        maxPatchBytes: 0,
      },
    });
    const grantId = grantRead();
    clock = now + ATLASSIAN_ACTION_APPROVAL_TTL_MS - 1_000;
    const requested = requestJiraChatWriteApproval(
      { ...deps, atlassianActionApprovalRegistry: approvals },
      chat.id,
      reference,
      action,
      new Date(clock).toISOString(),
      "write-admission",
    );
    if (requested.kind !== "review-required") throw new Error("Expected a review");
    expect(requested.approval.expiresAt).toBe(clock + ATLASSIAN_ACTION_APPROVAL_TTL_MS);
    const grant = approvals.getChatReadGrant(grantId)?.grant;
    expect(grant?.state).toBe("granted");
    expect(grant?.expiresAt).toBe(requested.approval.expiresAt);
    // Past the original grant's end the decision is still open, and the grant still current.
    clock = now + ATLASSIAN_ACTION_APPROVAL_TTL_MS + 1_000;
    expect(approvals.getChatWriteApproval(requested.approval.approvalId)?.approval.state).toBe(
      "pending",
    );
    expect(approvals.getChatReadGrant(grantId)?.grant.state).toBe("granted");
  });

  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "requires the person's decision for a Jira pull-request link in %s",
    (mode) => {
      store.updateChat(chat.id, { toolMode: mode });
      registerCurrentAuthority();
      grantRead();
      const requested = requestJiraChatWriteApproval(
        { ...deps, atlassianActionApprovalRegistry: approvals },
        chat.id,
        reference,
        { ...action, operation: "jira.upsert-remote-link", reciprocalLink: true },
        CHAT_AUTHORITY_TEST_NOW,
        "link-write-admission",
      );
      expect(requested.kind).toBe("review-required");
      if (requested.kind !== "review-required") throw new Error("Missing link approval");
      expect(approvals.getChatWriteApproval(requested.approval.approvalId)?.reciprocalLink).toBe(
        true,
      );
      expect(requested.approval).not.toHaveProperty("reciprocalLink");
    },
  );

  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "requires current read consent before writes and obeys the %s policy",
    (mode) => {
      store.updateChat(chat.id, { toolMode: mode });
      registerCurrentAuthority();
      expect(request()).toEqual({ kind: "denied", reason: "authority-denied" });
      grantRead();
      expect(request().kind).toBe(mode === "autonomous-delivery" ? "allowed" : "review-required");
    },
  );

  it("refuses admin approval without opt-in and invalidates it on scope withdrawal", () => {
    grantRead();
    const adminAction = { ...action, operation: "jira.create-screen-tab" as const };
    const requestAdmin = (): ReturnType<typeof requestJiraChatWriteApproval> =>
      requestJiraChatWriteApproval(
        { ...deps, atlassianActionApprovalRegistry: approvals },
        chat.id,
        reference,
        adminAction,
        CHAT_AUTHORITY_TEST_NOW,
        "admin-approval",
      );
    expect(requestAdmin()).toEqual({ kind: "denied", reason: "authority-denied" });
    store.updateChat(
      chat.id,
      { jiraAdministrationEnabled: true },
      { verifiedJiraPod: { podId: POD, authenticationGeneration: 1 } },
    );
    registerCurrentAuthority({
      runId: "admin-approval-turn",
      connectorScopes: ["issue-tracker.read", "issue-tracker.write", "issue-tracker.admin"],
    });
    grantRead();
    const requested = requestAdmin();
    if (requested.kind !== "review-required") throw new Error("Expected admin review");
    const entry = approvals.getChatWriteApproval(requested.approval.approvalId);
    if (entry === undefined) throw new Error("Expected stored admin approval");
    expect(
      approvals.acceptChatWriteApproval(
        entry.approval.approvalId,
        entry.subject,
        entry.authority,
        adminAction,
        "c".repeat(64),
      ).ok,
    ).toBe(true);
    store.updateChat(chat.id, { jiraAdministrationEnabled: false });
    expect(
      isCurrentJiraChatWriteApproval(
        { ...deps, atlassianActionApprovalRegistry: approvals },
        entry,
        CHAT_AUTHORITY_TEST_NOW,
        "admin-withdrawn",
      ),
    ).toBe(false);
    expect(requestAdmin()).toEqual({ kind: "denied", reason: "authority-denied" });
  });

  it("reuses the exact pending, approved and claimed action without authorizing changed arguments", () => {
    grantRead();
    const entry = pending();
    expect(pending()).toEqual(entry);
    expect(request("f".repeat(64))).toEqual({ kind: "denied", reason: "invalid" });
    expect(
      approvals.acceptChatWriteApproval(
        entry.approval.approvalId,
        entry.subject,
        entry.authority,
        action,
        "c".repeat(64),
      ).ok,
    ).toBe(true);
    expect(request().kind).toBe("approved");
    expect(
      approvals.claimChatWriteApproval(
        entry.approval.approvalId,
        entry.subject,
        entry.authority,
        action,
      ).ok,
    ).toBe(true);
    expect(request().kind).toBe("claimed");
  });

  it("cannot silently recreate a rejected exact action", () => {
    grantRead();
    const entry = pending();
    expect(
      approvals.rejectChatWriteApproval(
        entry.approval.approvalId,
        entry.subject,
        entry.authority,
        action,
      ).ok,
    ).toBe(true);
    expect(request()).toEqual({ kind: "denied", reason: "rejected" });
  });

  it("never widens read-only authority even in Full access", () => {
    store.updateChat(chat.id, { toolMode: "autonomous-delivery" });
    registerCurrentAuthority({ connectorScopes: ["issue-tracker.read"] });
    grantRead();
    expect(request()).toEqual({ kind: "denied", reason: "authority-denied" });
  });

  it.each(["actor", "credential", "binding", "read-consent", "authority", "expiry"] as const)(
    "invalidates pending writes when current %s changes",
    (kind) => {
      const readId = grantRead();
      const entry = pending();
      let at = CHAT_AUTHORITY_TEST_NOW;
      if (kind === "actor") actor = "another-actor";
      if (kind === "credential") metadata = metadata.map((value) => ({ ...value, generation: 2 }));
      if (kind === "binding") store.updateChat(chat.id, { jiraPodId: null });
      if (kind === "read-consent") approvals.revokeChatReadGrant(readId);
      if (kind === "authority") deps.agentAuthorityRegistry?.revoke(reference);
      if (kind === "expiry") at = new Date(entry.approval.expiresAt).toISOString();
      expect(
        isCurrentJiraChatWriteApproval(
          { ...deps, atlassianActionApprovalRegistry: approvals },
          entry,
          at,
          "write-invalidated",
        ),
      ).toBe(false);
    },
  );

  it("bounds pending expiry to the retained read consent and emits no private approval context", () => {
    const readId = grantRead();
    const entry = pending();
    expect(entry.approval.expiresAt).toBeLessThanOrEqual(
      approvals.getChatReadGrant(readId)?.grant.expiresAt ?? 0,
    );
    expect(JSON.stringify(request())).not.toMatch(
      /actorDigest|approvalProofDigest|authority|claimId|baseUrl|authRef/,
    );
  });
});

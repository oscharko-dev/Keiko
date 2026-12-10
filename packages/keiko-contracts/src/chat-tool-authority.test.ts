import { describe, expect, it } from "vitest";
import { CODING_WORKBENCH_MODES, resolveEffectiveCodingWorkbenchMode } from "./coding-workbench.js";
import { validateCodingWorkbenchAuthorityEnvelope } from "./coding-workbench-validation.js";
import {
  chatToolAuthorityActionClasses,
  validateChatToolAuthorityEnvelope,
  validateChatToolAuthoritySubject,
  validateChatToolReadGrant,
  validateChatToolWriteApprovalView,
  MCP_SERVER_CONFIRMATION_MESSAGE_MAX,
  CHAT_TOOL_READ_GRANT_STATES,
  type ChatToolReadGrant,
  type ChatToolAuthorityEnvelope,
  type JiraChatToolAuthoritySubject,
} from "./chat-tool-authority.js";

function envelope(): ChatToolAuthorityEnvelope & {
  readonly subject: JiraChatToolAuthoritySubject;
} {
  return {
    schemaVersion: "1",
    kind: "chat-tool-authority",
    runId: "chat-authority-1",
    subject: {
      actorDigest: "a".repeat(64),
      chatId: "chat-1",
      podId: "d5f5681e-ce98-4c3c-b27e-51d707c9d018",
      bindingGeneration: 2,
      authenticationGeneration: 3,
    },
    requestedMode: "governed-assist",
    deploymentCeiling: "autonomous-delivery",
    effectiveMode: "governed-assist",
    actionClasses: ["connector-access", "network-egress"],
    connectorScopes: ["issue-tracker.read", "issue-tracker.write"],
    budget: { maxRuntimeMs: 60_000, maxToolCalls: 20, maxPatchBytes: 0 },
    expiresAt: "2026-10-27T15:00:00.000Z",
    approvalProofDigest: "b".repeat(64),
  };
}

describe("ordinary Chat tool authority contract (#4084)", () => {
  it("accepts Chat identity without a Coding workspace, branch or session", () => {
    const value = envelope();
    expect(validateChatToolAuthorityEnvelope(value)).toEqual({ ok: true, value });
    expect(validateCodingWorkbenchAuthorityEnvelope(value).ok).toBe(false);
    expect(validateChatToolAuthoritySubject(value.subject)).toEqual({
      ok: true,
      value: value.subject,
    });
  });

  it.each(CODING_WORKBENCH_MODES)("keeps the shared mode ordering for %s", (requestedMode) => {
    for (const deploymentCeiling of CODING_WORKBENCH_MODES) {
      const value = {
        ...envelope(),
        requestedMode,
        deploymentCeiling,
        effectiveMode: resolveEffectiveCodingWorkbenchMode(requestedMode, deploymentCeiling),
      };
      expect(validateChatToolAuthorityEnvelope(value).ok).toBe(true);
      const different = CODING_WORKBENCH_MODES.find((mode) => mode !== value.effectiveMode);
      expect(validateChatToolAuthorityEnvelope({ ...value, effectiveMode: different }).ok).toBe(
        false,
      );
    }
  });

  it.each([
    { actorDigest: "not-a-digest" },
    { chatId: "" },
    { podId: "not-a-pod" },
    { bindingGeneration: 0 },
    { authenticationGeneration: -1 },
    { bindingGeneration: Number.MAX_SAFE_INTEGER + 1 },
    { authenticationGeneration: 1.5 },
    { credentialRef: "credential-1" },
    { workspaceRoot: "/workspace" },
  ])("rejects malformed or widened subjects %j", (patch) => {
    const subject = { ...envelope().subject, ...patch };
    expect(validateChatToolAuthoritySubject(subject).ok).toBe(false);
    expect(validateChatToolAuthorityEnvelope({ ...envelope(), subject }).ok).toBe(false);
  });

  it.each([
    { kind: "coding-authority" },
    { schemaVersion: "2" },
    { runId: "" },
    { requestedMode: "invalid" },
    { deploymentCeiling: "invalid" },
    { actionClasses: ["connector-access", "network-egress", "file-edit"] },
    { actionClasses: ["connector-access"] },
    { connectorScopes: [] },
    { connectorScopes: ["knowledge-base.read"] },
    { connectorScopes: ["issue-tracker.read", "issue-tracker.read"] },
    { expiresAt: "2026-02-30T00:00:00.000Z" },
    { expiresAt: "tomorrow" },
    { approvalProofDigest: "" },
    { workspace: { root: "/workspace" } },
    { branch: { headRef: "dev" } },
    { authRef: "credential-1" },
  ])("rejects invalid policy or extra authority fields %j", (patch) => {
    expect(validateChatToolAuthorityEnvelope({ ...envelope(), ...patch }).ok).toBe(false);
  });

  // Keiko does not limit tokens (#4346): an envelope minted before that decision may still carry the
  // retired `budget.maxPromptTokens`; it is accepted, never required and never enforced.
  it("accepts an envelope that still carries the retired prompt-token allowance", () => {
    const value = envelope();
    expect(validateChatToolAuthorityEnvelope(value).ok).toBe(true);
    expect(
      validateChatToolAuthorityEnvelope({
        ...value,
        budget: { ...value.budget, maxPromptTokens: 50_000 },
      }).ok,
    ).toBe(true);
  });

  it.each([
    { maxToolCalls: 0 },
    { maxToolCalls: Number.POSITIVE_INFINITY },
    { maxPromptTokens: -1 },
    { maxRuntimeMs: 1.5 },
    { maxPatchBytes: 1 },
    { maxNetworkCalls: 1 },
  ])("rejects invalid budgets and any file patch authority %j", (patch) => {
    const value = envelope();
    expect(
      validateChatToolAuthorityEnvelope({ ...value, budget: { ...value.budget, ...patch } }).ok,
    ).toBe(false);
  });

  it("admits explicit administration only for Jira subjects", () => {
    const connectorScopes = ["issue-tracker.read", "issue-tracker.write", "issue-tracker.admin"];
    expect(validateChatToolAuthorityEnvelope({ ...envelope(), connectorScopes }).ok).toBe(true);
    for (const kind of ["configured-mcp", "knowledge-pods"]) {
      const subject = {
        kind,
        actorDigest: "a".repeat(64),
        chatId: "chat-1",
        configurationDigest: "b".repeat(64),
      };
      expect(
        validateChatToolAuthorityEnvelope({
          ...envelope(),
          subject,
          connectorScopes: ["issue-tracker.admin"],
        }).ok,
      ).toBe(false);
    }
  });

  it("accepts a narrower read-only connector scope", () => {
    expect(
      validateChatToolAuthorityEnvelope({ ...envelope(), connectorScopes: ["issue-tracker.read"] })
        .ok,
    ).toBe(true);
  });

  it.each([null, undefined, [], "authority", 1])("fails closed on non-record input %j", (value) => {
    expect(validateChatToolAuthorityEnvelope(value).ok).toBe(false);
    expect(validateChatToolAuthoritySubject(value).ok).toBe(false);
  });

  it("does not echo hostile keys or values in validation errors", () => {
    const privateText = "private-customer-data";
    const result = validateChatToolAuthorityEnvelope({ ...envelope(), [privateText]: privateText });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(privateText);
  });

  it.each(["envelope", "subject", "budget"] as const)("rejects inherited %s facts", (target) => {
    const value = envelope();
    const inherited: unknown = Object.create(target === "envelope" ? value : value[target]);
    const candidate = target === "envelope" ? inherited : { ...value, [target]: inherited };
    expect(validateChatToolAuthorityEnvelope(candidate).ok).toBe(false);
  });
});

function readGrant(): ChatToolReadGrant {
  return {
    schemaVersion: "1",
    kind: "jira-chat-read-grant",
    grantId: "grant-1",
    subject: envelope().subject,
    disclosureVersion: "jira-chat-read-v1",
    requestedAt: 1_700_000_000_000,
    expiresAt: 1_700_000_600_000,
    state: "pending",
    consentProofDigest: null,
  };
}

describe("generation-bound Jira Chat read consent", () => {
  it("publishes the closed read-grant states", () => {
    expect(CHAT_TOOL_READ_GRANT_STATES).toEqual([
      "pending",
      "granted",
      "rejected",
      "expired",
      "revoked",
    ]);
  });
  it.each(["pending", "granted", "rejected", "expired", "revoked"])(
    "validates the %s state",
    (state) => {
      const value = {
        ...readGrant(),
        state,
        consentProofDigest: state === "granted" ? "c".repeat(64) : null,
      };
      expect(validateChatToolReadGrant(value)).toEqual({ ok: true, value });
    },
  );

  it.each([
    { schemaVersion: "2" },
    { kind: "jira-write-grant" },
    { grantId: "" },
    { disclosureVersion: "unreviewed-disclosure" },
    { state: "approved" },
    { requestedAt: -1 },
    { requestedAt: Number.NaN },
    { expiresAt: 1_700_000_000_000 },
    { expiresAt: Number.MAX_SAFE_INTEGER + 1 },
    { state: "granted", consentProofDigest: null },
    { state: "granted", consentProofDigest: "secret" },
    { consentProofDigest: "c".repeat(64) },
    { connectorScopes: ["issue-tracker.write"] },
    { authority: "model-chosen" },
    { subject: { ...envelope().subject, authenticationGeneration: 0 } },
  ])("rejects malformed or broadened grant facts %#", (patch) => {
    expect(validateChatToolReadGrant({ ...readGrant(), ...patch }).ok).toBe(false);
  });

  it.each(["grantId", "state", "consentProofDigest", "subject"])("requires own %s facts", (key) => {
    const value: Record<string, unknown> = { ...readGrant() };
    const inherited = value[key];
    const ownFields = Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
    Object.setPrototypeOf(ownFields, { [key]: inherited });
    expect(validateChatToolReadGrant(ownFields).ok).toBe(false);
  });

  it.each([null, [], "grant"])("rejects non-object input %#", (value) => {
    expect(validateChatToolReadGrant(value).ok).toBe(false);
  });

  it("retains the acceptance proof when a granted scope expires or is revoked", () => {
    for (const state of ["expired", "revoked"])
      expect(
        validateChatToolReadGrant({ ...readGrant(), state, consentProofDigest: "c".repeat(64) }).ok,
      ).toBe(true);
  });

  it("does not echo hostile unknown fields in diagnostics", () => {
    const result = validateChatToolReadGrant({
      ...readGrant(),
      "private-token-must-not-appear": "private-value",
    });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("private-");
  });
});

describe("configured MCP Chat authority", () => {
  const subject = {
    kind: "configured-mcp",
    actorDigest: "a".repeat(64),
    chatId: "chat-mcp",
    configurationDigest: "c".repeat(64),
  };
  it("accepts a configuration-bound subject without any fabricated Pod or workspace", () => {
    expect(validateChatToolAuthoritySubject(subject)).toEqual({ ok: true, value: subject });
    const value = { ...envelope(), subject, connectorScopes: ["mcp.tools"] };
    expect(validateChatToolAuthorityEnvelope(value)).toEqual({ ok: true, value });
  });
  it.each([
    { configurationDigest: "bad" },
    { kind: "jira" },
    { podId: "d5f5681e-ce98-4c3c-b27e-51d707c9d018" },
    { bindingGeneration: 1 },
    { authenticationGeneration: 1 },
    { endpoint: "https://private.example.invalid" },
  ])("rejects mixed or unbound MCP subjects %j", (patch) => {
    expect(validateChatToolAuthoritySubject({ ...subject, ...patch }).ok).toBe(false);
  });
  it("does not permit a scope from another subject family", () => {
    expect(validateChatToolAuthorityEnvelope({ ...envelope(), subject }).ok).toBe(false);
    expect(
      validateChatToolAuthorityEnvelope({ ...envelope(), connectorScopes: ["mcp.tools"] }).ok,
    ).toBe(false);
  });
  it("keeps MCP consent distinct from Jira consent", () => {
    const value = {
      ...readGrant(),
      subject,
      kind: "mcp-chat-read-grant",
      disclosureVersion: "mcp-chat-read-v1",
    };
    expect(validateChatToolReadGrant(value)).toEqual({ ok: true, value });
    expect(validateChatToolReadGrant({ ...value, disclosureVersion: "jira-chat-read-v1" }).ok).toBe(
      false,
    );
    expect(validateChatToolReadGrant({ ...value, kind: "jira-chat-read-grant" }).ok).toBe(false);
  });
  const question = {
    kind: "mcp-chat-write",
    approvalId: "approval-1",
    chatId: "chat-mcp",
    configurationDigest: "c".repeat(64),
    invocationId: "invocation-1",
    operation: "mcp_notes_save_note",
    actionDigest: "a".repeat(64),
    requestedAt: 1,
    expiresAt: 2,
    state: "pending",
    serverConfirmation: { message: "Save the note?" },
  };
  it("carries a server's own question on an MCP write card", () => {
    expect(validateChatToolWriteApprovalView(question).ok).toBe(true);
    expect(
      validateChatToolWriteApprovalView({
        ...question,
        serverConfirmation: { message: "x".repeat(MCP_SERVER_CONFIRMATION_MESSAGE_MAX) },
      }).ok,
    ).toBe(true);
  });
  it.each([
    { message: "" },
    { message: "   " },
    { message: "x".repeat(MCP_SERVER_CONFIRMATION_MESSAGE_MAX + 1) },
    { message: "Save\u202Eit?" },
    { message: "Save it?", extra: true },
    { message: 42 },
    "Save it?",
  ])("refuses a malformed server question %#", (serverConfirmation) => {
    expect(validateChatToolWriteApprovalView({ ...question, serverConfirmation }).ok).toBe(false);
  });
});

describe("Knowledge-only Chat authority subject", () => {
  function knowledgeEnvelope(): ChatToolAuthorityEnvelope {
    return {
      ...envelope(),
      subject: {
        kind: "knowledge-pods",
        actorDigest: "a".repeat(64),
        chatId: "knowledge-chat",
        configurationDigest: "c".repeat(64),
      },
      actionClasses: ["connector-access"],
      connectorScopes: ["knowledge.read"],
    };
  }
  it("accepts exactly the selection digest and read-only scope", () => {
    const value = knowledgeEnvelope();
    expect(validateChatToolAuthorityEnvelope(value)).toEqual({ ok: true, value });
  });
  it.each([
    [],
    ["network-egress"],
    ["connector-access", "network-egress"],
    ["connector-access", "file-edit"],
    ["connector-access", "connector-access"],
  ])("refuses widened or missing action classes %j", (...actionClasses) => {
    expect(validateChatToolAuthorityEnvelope({ ...knowledgeEnvelope(), actionClasses }).ok).toBe(
      false,
    );
  });
  it.each(["mcp.tools", "issue-tracker.read", "issue-tracker.write", "knowledge.write"])(
    "refuses widened %s scope",
    (scope) => {
      expect(
        validateChatToolAuthorityEnvelope({ ...knowledgeEnvelope(), connectorScopes: [scope] }).ok,
      ).toBe(false);
    },
  );
  it("refuses credential facts, unknown subject kinds and fabricated grants", () => {
    const value = knowledgeEnvelope();
    expect(
      validateChatToolAuthoritySubject({ ...value.subject, authenticationGeneration: 1 }).ok,
    ).toBe(false);
    expect(validateChatToolAuthoritySubject({ ...value.subject, kind: "knowledge" }).ok).toBe(
      false,
    );
    expect(
      validateChatToolReadGrant({
        schemaVersion: "1",
        kind: "jira-chat-read-grant",
        grantId: "fabricated",
        subject: value.subject,
        disclosureVersion: "jira-chat-read-v1",
        state: "pending",
        consentProofDigest: null,
        requestedAt: 1,
        expiresAt: 2,
      }).ok,
    ).toBe(false);
  });
});

describe("Connected-folder Chat authority subject", () => {
  function folderEnvelope(): ChatToolAuthorityEnvelope {
    return {
      ...envelope(),
      subject: {
        kind: "connected-folder",
        actorDigest: "a".repeat(64),
        chatId: "folder-chat",
        configurationDigest: "d".repeat(64),
      },
      actionClasses: ["connector-access"],
      connectorScopes: ["folder.read"],
    };
  }
  it("accepts exactly the scope digest and the read-only folder scope", () => {
    const value = folderEnvelope();
    expect(validateChatToolAuthorityEnvelope(value)).toEqual({ ok: true, value });
    expect(validateChatToolAuthoritySubject(value.subject)).toEqual({
      ok: true,
      value: value.subject,
    });
  });
  it("derives local action classes from the subject for every local source", () => {
    expect(chatToolAuthorityActionClasses(folderEnvelope().subject)).toEqual(["connector-access"]);
    expect(chatToolAuthorityActionClasses({ kind: "knowledge-pods" })).toEqual([
      "connector-access",
    ]);
    for (const subject of [
      envelope().subject,
      { kind: "configured-mcp" },
      { kind: "folder" },
      null,
    ])
      expect(chatToolAuthorityActionClasses(subject)).toEqual([
        "connector-access",
        "network-egress",
      ]);
  });
  it.each([
    [],
    ["network-egress"],
    ["connector-access", "network-egress"],
    ["connector-access", "file-edit"],
    ["connector-access", "connector-access"],
  ])("refuses widened or missing action classes %j", (...actionClasses) => {
    expect(validateChatToolAuthorityEnvelope({ ...folderEnvelope(), actionClasses }).ok).toBe(
      false,
    );
  });
  it.each([
    ["knowledge.read"],
    ["mcp.tools"],
    ["issue-tracker.read"],
    ["issue-tracker.admin"],
    ["folder.write"],
    ["folder.read", "knowledge.read"],
    ["folder.read", "folder.read"],
    [],
  ])("refuses a foreign, widened, repeated or missing scope %j", (...connectorScopes) => {
    expect(validateChatToolAuthorityEnvelope({ ...folderEnvelope(), connectorScopes }).ok).toBe(
      false,
    );
  });
  it("keeps the folder scope away from every other subject", () => {
    const scopes = { connectorScopes: ["folder.read"] };
    expect(validateChatToolAuthorityEnvelope({ ...envelope(), ...scopes }).ok).toBe(false);
    for (const kind of ["configured-mcp", "knowledge-pods"]) {
      const subject = { ...folderEnvelope().subject, kind };
      expect(validateChatToolAuthorityEnvelope({ ...folderEnvelope(), subject }).ok).toBe(false);
    }
  });
  it.each([
    { configurationDigest: "gsi-v1:" + "d".repeat(64) },
    { configurationDigest: "D".repeat(64) },
    { configurationDigest: undefined },
    { actorDigest: "short" },
    { chatId: "" },
    { kind: "connected-folders" },
    { kind: "Connected-Folder" },
    { podId: "d5f5681e-ce98-4c3c-b27e-51d707c9d018" },
    { bindingGeneration: 1 },
    { authenticationGeneration: 1 },
    { root: "/workspace" },
    { relativePaths: ["docs"] },
  ])("refuses a hostile or widened subject %j", (patch) => {
    const subject = { ...folderEnvelope().subject, ...patch };
    expect(validateChatToolAuthoritySubject(subject).ok).toBe(false);
    expect(validateChatToolAuthorityEnvelope({ ...folderEnvelope(), subject }).ok).toBe(false);
  });
  it("refuses inherited subject fields and a fabricated consent grant", () => {
    const value = folderEnvelope();
    const inherited: unknown = Object.create(value.subject);
    expect(validateChatToolAuthoritySubject(inherited).ok).toBe(false);
    expect(
      validateChatToolReadGrant({
        schemaVersion: "1",
        kind: "jira-chat-read-grant",
        grantId: "fabricated",
        subject: value.subject,
        disclosureVersion: "jira-chat-read-v1",
        state: "pending",
        consentProofDigest: null,
        requestedAt: 1,
        expiresAt: 2,
      }).ok,
    ).toBe(false);
  });
});

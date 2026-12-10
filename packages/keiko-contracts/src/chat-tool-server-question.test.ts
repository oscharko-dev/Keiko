import { describe, expect, it } from "vitest";
import type { ChatToolWriteApprovalView } from "./chat-tool-authority.js";
import { isServerQuestionAfterApprovedCall } from "./chat-tool-server-question.js";

type McpView = Extract<ChatToolWriteApprovalView, { kind: "mcp-chat-write" }>;
const approvedCall: McpView = {
  kind: "mcp-chat-write",
  approvalId: "call-approval",
  chatId: "chat-1",
  configurationDigest: "c".repeat(64),
  invocationId: "invocation-1",
  operation: "mcp_notes_save_note",
  actionDigest: "a".repeat(64),
  requestedAt: 1,
  expiresAt: 10,
  state: "approved",
};
const question: McpView = {
  ...approvedCall,
  approvalId: "question-approval",
  actionDigest: "b".repeat(64),
  requestedAt: 2,
  expiresAt: 20,
  state: "pending",
  serverConfirmation: { message: "Save the note?" },
};

describe("a server's question after an approved call (ADR-0181 D2)", () => {
  it.each(["approved", "claimed"] as const)(
    "lets the pending question replace the %s call card",
    (state) => {
      expect(isServerQuestionAfterApprovedCall({ ...approvedCall, state }, question)).toBe(true);
    },
  );

  it.each(["pending", "rejected", "expired", "revoked"] as const)(
    "never replaces a %s call card",
    (state) => {
      expect(isServerQuestionAfterApprovedCall({ ...approvedCall, state }, question)).toBe(false);
    },
  );

  it.each([
    ["a question that is not pending", { state: "approved" }],
    ["the call's own id", { approvalId: approvedCall.approvalId }],
    ["the call's own digest", { actionDigest: approvedCall.actionDigest }],
    ["an earlier request", { requestedAt: 0 }],
    ["a question already expired when asked", { expiresAt: 2 }],
    ["another invocation", { invocationId: "invocation-2" }],
    ["another operation", { operation: "mcp_notes_delete_note" }],
    ["another configuration", { configurationDigest: "d".repeat(64) }],
  ] as const)("refuses %s", (_name, change) => {
    expect(isServerQuestionAfterApprovedCall(approvedCall, { ...question, ...change })).toBe(false);
  });

  it("refuses a second question, a card without a question and any other approval kind", () => {
    const asked: McpView = { ...approvedCall, serverConfirmation: { message: "Earlier?" } };
    expect(isServerQuestionAfterApprovedCall(asked, question)).toBe(false);
    const { serverConfirmation: _question, ...withoutQuestion } = question;
    expect(isServerQuestionAfterApprovedCall(approvedCall, withoutQuestion)).toBe(false);
    const jira = {
      ...approvedCall,
      kind: "jira-chat-write",
    } as unknown as ChatToolWriteApprovalView;
    expect(isServerQuestionAfterApprovedCall(jira, question)).toBe(false);
    expect(isServerQuestionAfterApprovedCall(approvedCall, jira)).toBe(false);
  });
});

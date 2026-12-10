import type { ChatToolWriteApprovalView } from "@oscharko-dev/keiko-contracts";
import type { ChatToolExchange } from "@oscharko-dev/keiko-contracts/bff-wire";
import { describe, expect, it } from "vitest";
import { admitsApprovalTransition } from "./chatToolApprovalTransition.js";

type McpView = Extract<ChatToolWriteApprovalView, { kind: "mcp-chat-write" }>;

const call: ChatToolExchange["call"] = {
  id: "mcp-call-1",
  name: "mcp_save_note",
  arguments: { note: "synthetic" },
};
const approvedCall: McpView = {
  kind: "mcp-chat-write",
  approvalId: "call-approval",
  chatId: "chat-1",
  configurationDigest: "a".repeat(64),
  invocationId: "b".repeat(64),
  operation: "mcp_save_note",
  actionDigest: "c".repeat(64),
  requestedAt: 1000,
  expiresAt: 2000,
  state: "approved",
};
const question: McpView = {
  ...approvedCall,
  approvalId: "question-approval",
  // The question's digest covers its text too, so it never equals the call's.
  actionDigest: "9".repeat(64),
  requestedAt: 1500,
  expiresAt: 2500,
  state: "pending",
  serverConfirmation: { message: "Save the synthetic note?" },
};

describe("a server's question about a call the person approved (ADR-0181 D2)", () => {
  it.each(["approved", "claimed"] as const)(
    "replaces the %s call card with the pending question about the same action",
    (state) => {
      expect(admitsApprovalTransition({ ...approvedCall, state }, question, call)).toBe(true);
    },
  );

  it.each([
    ["the call's own digest", { ...question, actionDigest: approvedCall.actionDigest }],
    ["another invocation", { ...question, invocationId: "e".repeat(64) }],
    ["another operation", { ...question, operation: "mcp_delete_note" }],
    ["another configuration", { ...question, configurationDigest: "f".repeat(64) }],
    ["another Chat", { ...question, chatId: "chat-2" }],
    ["an already decided question", { ...question, state: "approved" as const }],
    ["the call's own approval id", { ...question, approvalId: approvedCall.approvalId }],
    ["a request older than the call", { ...question, requestedAt: 900 }],
    ["an empty lifetime", { ...question, expiresAt: question.requestedAt }],
    ["a question carrying another field", { ...question, revokedBeforeClaim: true as const }],
  ])("refuses a question for %s", (_label, next) => {
    expect(admitsApprovalTransition(approvedCall, next, call)).toBe(false);
  });

  it.each(["pending", "rejected", "expired", "revoked"] as const)(
    "refuses a question after a %s call card",
    (state) => {
      expect(admitsApprovalTransition({ ...approvedCall, state }, question, call)).toBe(false);
    },
  );

  it("never turns a question back into a call card or into a second question", () => {
    const answered: McpView = { ...question, state: "claimed" };
    expect(
      admitsApprovalTransition(
        answered,
        { ...approvedCall, approvalId: "later", state: "pending" },
        call,
      ),
    ).toBe(false);
    expect(admitsApprovalTransition(answered, { ...question, approvalId: "second" }, call)).toBe(
      false,
    );
  });

  it("keeps the ordinary rule for the question itself: same identity, forward states only", () => {
    expect(admitsApprovalTransition(question, { ...question, state: "approved" }, call)).toBe(true);
    expect(admitsApprovalTransition({ ...question, state: "rejected" }, question, call)).toBe(
      false,
    );
  });
});

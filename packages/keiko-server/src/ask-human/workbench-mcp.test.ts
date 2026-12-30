import {
  ASK_HUMAN_LIMITS,
  ASK_HUMAN_NO_INFORMATION_INSTRUCTION,
  ASK_HUMAN_STATUS_TOOL_NAME,
  ASK_HUMAN_TOOL_NAME,
  ASK_HUMAN_WORKBENCH_SERVER_NAME,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import type { RelayedAskHumanOptions } from "@oscharko-dev/keiko-mcp";
import { expect, it, vi, type Mock } from "vitest";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  invokeRunTool,
  invokeRunToolEnvelope,
} from "../coding-runtime/test-support/runToolRelay.js";
import { openNodeUiDatabase } from "../store/db.js";
import { createProductAskHuman, type AskHumanTurn } from "./product.js";
import { createUiAskHumanStore } from "./store.js";
import { bindWorkbenchAskHumanMcp } from "./workbench-mcp.js";

const turn: AskHumanTurn = {
  surface: "workbench",
  runId: "workbench-run",
  scopeId: "workbench-conversation",
  correlationId: "workbench-run",
};
const question = {
  kind: "needs_internet",
  question: "What version did the vendor ship on Monday?",
  why: "The compatibility review needs the release version.",
};
const name = ASK_HUMAN_WORKBENCH_SERVER_NAME;

function fixture(isActive: () => boolean = () => true): {
  readonly product: ReturnType<typeof createProductAskHuman>;
  readonly ask: Mock<RelayedAskHumanOptions["ask"]>;
  readonly bound: ReturnType<typeof bindWorkbenchAskHumanMcp>;
  readonly close: () => Promise<void>;
} {
  const db = openNodeUiDatabase(":memory:");
  const store = createUiAskHumanStore(db);
  const product = createProductAskHuman({
    store,
    log: createBufferedServerLogSink(),
    secrets: () => [],
  });
  const ask = vi.fn<RelayedAskHumanOptions["ask"]>((input) => product.ask(turn, input));
  const bound = bindWorkbenchAskHumanMcp(
    {
      runId: turn.runId,
      currentScopes: (phase) => (phase === "discovery" || isActive() ? [] : undefined),
    },
    { ask, status: (id) => product.status(turn, id) },
  );
  return {
    product,
    ask,
    bound,
    close: async (): Promise<void> => {
      try {
        await bound.close();
      } finally {
        db.close();
      }
    },
  };
}

it("lists tools during discovery and opens no request until the run can act", async () => {
  let active = false;
  const { ask, bound, close } = fixture(() => active);
  const connection = bound.wrap(undefined);
  try {
    const listed = await invokeRunTool(connection, name, "tools/list", {}, turn.runId);
    expect(listed.tools?.map((tool) => tool.name)).toEqual([
      ASK_HUMAN_TOOL_NAME,
      ASK_HUMAN_STATUS_TOOL_NAME,
    ]);
    expect(Buffer.byteLength(JSON.stringify(listed.tools))).toBeLessThanOrEqual(8 * 1024);
    const args = { name: ASK_HUMAN_TOOL_NAME, arguments: question };
    await expect(
      invokeRunTool(connection, name, "tools/call", args, "other-run"),
    ).rejects.toMatchObject({ reason: "not-admitted" });
    expect(await invokeRunTool(connection, name, "tools/call", args, turn.runId)).toMatchObject({
      isError: true,
    });
    expect(ask).not.toHaveBeenCalled();
    active = true;
    expect(await invokeRunTool(connection, name, "tools/call", args, turn.runId)).toMatchObject({
      structuredContent: { status: "pending" },
    });
    expect(ask).toHaveBeenCalledTimes(1);
  } finally {
    await close();
  }
});

it("delivers the text bound to the run through the managed relay at the owner's text limit", async () => {
  const { product, bound, close } = fixture();
  const connection = bound.wrap(undefined);
  try {
    const pending = await invokeRunTool(
      connection,
      name,
      "tools/call",
      { name: ASK_HUMAN_TOOL_NAME, arguments: question },
      turn.runId,
    );
    const requestId = pending.structuredContent?.requestId;
    if (typeof requestId !== "string") throw new Error("Expected a request id.");
    const text = "a".repeat(ASK_HUMAN_LIMITS.materialMaxBytes);
    expect(
      await product.respond({ ...turn, requestId }, { action: "answer", text }, () => true),
    ).toEqual({ accepted: true });
    const result = await invokeRunTool(
      connection,
      name,
      "tools/call",
      { name: ASK_HUMAN_STATUS_TOOL_NAME, arguments: { requestId } },
      turn.runId,
    );
    expect(result.structuredContent).toMatchObject({
      resumed: true,
      result: { status: "answered", authority: "none", answer: { text } },
    });
  } finally {
    await close();
  }
});

it("withdraws the answer bytes if the run loses call authority before HTTP sends them", async () => {
  let active = true;
  const { product, bound, close } = fixture(() => active);
  const connection = bound.wrap(undefined);
  try {
    const pending = await invokeRunTool(
      connection,
      name,
      "tools/call",
      { name: ASK_HUMAN_TOOL_NAME, arguments: question },
      turn.runId,
    );
    const requestId = pending.structuredContent?.requestId;
    if (typeof requestId !== "string") throw new Error("Expected a request id.");
    expect(
      await product.respond(
        { ...turn, requestId },
        { action: "answer", text: "Version 8." },
        () => true,
      ),
    ).toEqual({ accepted: true });
    const checks: (() => boolean)[] = [];
    const args = { name: ASK_HUMAN_STATUS_TOOL_NAME, arguments: { requestId } };
    await invokeRunTool(connection, name, "tools/call", args, turn.runId, undefined, checks);
    expect(checks).toHaveLength(1);
    expect(checks.map((check) => check())).toEqual([true]);
    active = false;
    expect(checks.map((check) => check())).toEqual([false]);
  } finally {
    await close();
  }
});

it.each([
  {
    input: { question: question.question, why: question.why },
    issue: { field: "kind", problem: "missing" },
  },
  { input: { ...question, kind: "choice" }, issue: { field: "kind", problem: "wrong-type" } },
  {
    input: { ...question, options: ["Version 8"] },
    issue: { field: "input", problem: "unknown-field" },
  },
])("routes malformed information requests to the owner", async ({ input, issue }) => {
  const { bound, close, product } = fixture();
  try {
    const result = await invokeRunTool(
      bound.wrap(undefined),
      name,
      "tools/call",
      { name: ASK_HUMAN_TOOL_NAME, arguments: input },
      turn.runId,
    );
    expect(result.structuredContent).toMatchObject({
      status: "refused",
      issues: [issue],
      instruction: ASK_HUMAN_NO_INFORMATION_INSTRUCTION,
    });
    expect(await product.store.cards(turn)).toEqual([]);
  } finally {
    await close();
  }
});

it("does not reveal a different run's request through status", async () => {
  const { product, bound, close } = fixture();
  try {
    const otherTurn = { ...turn, runId: "another-run", scopeId: "another-conversation" };
    const opened = await product.ask(otherTurn, question);
    if (opened.status !== "pending") throw new Error("Expected the other run's request.");
    const { requestId } = opened;
    const result = await invokeRunTool(
      bound.wrap(undefined),
      name,
      "tools/call",
      { name: ASK_HUMAN_STATUS_TOOL_NAME, arguments: { requestId } },
      turn.runId,
    );
    expect(result.structuredContent).toEqual({
      resumed: false,
      result: {
        status: "unknown_request",
        requestId,
        instruction: ASK_HUMAN_NO_INFORMATION_INSTRUCTION,
      },
    });
    expect(await product.store.cards(otherTurn)).toMatchObject([{ requestId, state: "open" }]);
  } finally {
    await close();
  }
});

it("keeps expected invalid status arguments in the MCP tool result envelope", async () => {
  const { bound, close } = fixture();
  try {
    const invalid = await invokeRunToolEnvelope(
      bound.wrap(undefined),
      name,
      "tools/call",
      {
        name: ASK_HUMAN_STATUS_TOOL_NAME,
        arguments: { requestId: "request-fixture", extra: "unused" },
      },
      turn.runId,
    );
    expect(invalid.error).toBeUndefined();
    expect(invalid.result).toMatchObject({ isError: true });
  } finally {
    await close();
  }
});

import type {
  ChatToolBatchProgress,
  ChatToolExchange,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { isDesktopChatStreamEvent } from "@oscharko-dev/keiko-contracts/runtime/desktop-chat-stream-wire";
import { describe, expect, it } from "vitest";
import { jiraOperationNameKey } from "@oscharko-dev/keiko-connectors/jira-discovery";
import { toolEventIdentity, toolTranscriptEvents } from "./chat-stream-handlers.js";
import type { ChatMessage } from "./store/index.js";

const progress = (
  draftedCount: number,
  failedCount = 0,
  phase = "drafting",
): ChatToolBatchProgress =>
  ({
    phase,
    draftedCount,
    plannedCount: 10,
    coveredRequirementCount: draftedCount,
    requirementCount: 30,
    failedCount,
  }) as ChatToolBatchProgress;

function message(batchProgress: ChatToolBatchProgress | undefined, settled = false): ChatMessage {
  return {
    id: "message-1",
    toolTranscript: {
      schemaVersion: 1,
      exchanges: [
        {
          call: { id: "batch-1", name: "jira_draft_batch", arguments: {} },
          ...(batchProgress === undefined ? {} : { batchProgress }),
          ...(settled ? { result: { status: "completed" } } : {}),
        },
      ],
    },
  } as unknown as ChatMessage;
}

/** The identities the stream would write for these successive transcript states. */
function frames(states: readonly ChatMessage[]): readonly string[] {
  const sent = new Set<string>();
  for (const state of states)
    for (const event of toolTranscriptEvents(state)) {
      const identity = toolEventIdentity(event);
      if (identity !== undefined) sent.add(identity);
    }
  return [...sent];
}

const input = {
  requestId: `jhi_${"a".repeat(64)}`,
  revision: "12345678-1234-4123-8123-123456789abc",
  purpose: "login",
  state: "awaiting-input",
  expiresAt: 100000,
  fields: ["password"],
  optionalFields: [],
} as const;

function jiraMessage(humanInput?: ChatToolExchange["humanInput"]): ChatMessage {
  const call = { id: "call-1", name: "jira_login", arguments: {} };
  return {
    ...message(undefined),
    toolTranscript: {
      schemaVersion: 1,
      exchanges: [{ call, ...(humanInput === undefined ? {} : { humanInput }) }],
    },
  };
}

it("streams a requested Jira form, revisions and state changes once on the same call", () => {
  const revised = { ...input, revision: "87654321-1234-4123-8123-123456789abc" };
  const replaced = { ...revised, requestId: `jhi_${"b".repeat(64)}` };
  const snapshots = [
    jiraMessage(),
    jiraMessage(input),
    jiraMessage(input),
    jiraMessage(revised),
    jiraMessage(replaced),
    jiraMessage({ ...replaced, state: "ready" }),
  ];
  const identities = frames(snapshots);
  expect(identities).toHaveLength(5);
  expect(identities.join(" ")).not.toContain("password");
});

it("admits only a closed Jira view for its own streamed operation", () => {
  const [event] = toolTranscriptEvents(jiraMessage(input));
  if (event?.event !== "tool-exchange") throw new Error("Missing tool exchange");
  expect(isDesktopChatStreamEvent(event)).toBe(true);
  for (const humanInput of [null, { ...input, extra: true }, { ...input, revision: "" }]) {
    const exchange = { ...event.data.exchange, humanInput };
    expect(isDesktopChatStreamEvent({ ...event, data: { ...event.data, exchange } })).toBe(false);
  }
  const call = { ...event.data.exchange.call, name: "jira_issue" };
  const exchange = { ...event.data.exchange, call };
  expect(isDesktopChatStreamEvent({ ...event, data: { ...event.data, exchange } })).toBe(false);
});

describe("tool-exchange frames of a running draft batch", () => {
  it("writes one frame per counted page, none for a repeated state, and one for the settled call", () => {
    const states = [
      message(undefined),
      message(progress(0, 0, "outlining")),
      message(progress(0)),
      message(progress(0)),
      message(progress(4)),
      message(progress(4, 1)),
      message(progress(4, 1, "complete")),
      message(progress(4, 1, "complete"), true),
    ];
    expect(frames(states)).toHaveLength(7);
  });

  it("carries the progress on a payload the wire contract admits", () => {
    const [event] = toolTranscriptEvents(message(progress(4)));
    expect(event?.event).toBe("tool-exchange");
    expect(isDesktopChatStreamEvent(event)).toBe(true);
    expect(event).toMatchObject({ data: { exchange: { batchProgress: progress(4) } } });
  });

  it("keeps the identity of an exchange without progress unchanged", () => {
    const [event] = toolTranscriptEvents(message(undefined));
    if (event === undefined) throw new TypeError("Missing event");
    expect(toolEventIdentity(event)).toBe("exchange:batch-1:started:");
  });
});

it.each(["jira.sprint-create", "jira.sprint-move-issues"] as const)(
  "delivers the exact %s review through the browser wire",
  (operation) => {
    const call = { id: "call-1", name: jiraOperationNameKey(operation), arguments: {} };
    const chatMessage: ChatMessage = {
      id: "message-1",
      chatId: "chat-1",
      role: "user",
      content: "Review this action",
      timestamp: 1000,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
      toolTranscript: {
        schemaVersion: 1,
        exchanges: [
          {
            call,
            approval: {
              kind: "jira-chat-write",
              approvalId: "approval-1",
              chatId: "chat-1",
              podId: "d5f5681e-ce98-4c3c-b27e-51d707c9d018",
              bindingGeneration: 1,
              authenticationGeneration: 1,
              invocationId: "invocation-1",
              operation,
              actionDigest: "a".repeat(64),
              requestedAt: 1000,
              expiresAt: 2000,
              state: "pending",
            },
          },
        ],
      },
    };
    const [, frame] = toolTranscriptEvents(chatMessage);
    if (frame?.event !== "tool-write-approval") throw new TypeError("Missing approval frame");
    expect(isDesktopChatStreamEvent(frame)).toBe(true);
    expect(
      isDesktopChatStreamEvent({
        ...frame,
        data: { ...frame.data, call: { ...call, name: "jira_comment" } },
      }),
    ).toBe(false);
  },
);

it.each([
  ["github.submit-review", "github_submit_review", undefined],
  [
    "github.reply-to-review-comment",
    "github_reply_to_review_comment",
    { id: 2, author: "reviewer", path: "a.txt", line: 1, excerpt: "Parent comment" },
  ],
] as const)("streams the offered %s alias and exact preview", (operation, name, replyTo) => {
  const approval = {
    kind: "mcp-chat-write",
    approvalId: "approval-1",
    chatId: "chat-1",
    configurationDigest: "a".repeat(64),
    invocationId: "invocation-1",
    operation,
    actionDigest: "b".repeat(64),
    requestedAt: 1000,
    expiresAt: 2000,
    state: "pending",
    githubReview: {
      repository: "owner/repo",
      repositoryId: 7,
      number: 12,
      head: "c".repeat(40),
      event: "COMMENT",
      body: "Synthetic review",
      comments: [],
      digest: "d".repeat(64),
      ...(replyTo === undefined ? {} : { replyTo }),
    },
  };
  const call = { id: "call-1", name, arguments: {} };
  const event = { event: "tool-write-approval", data: { messageId: "message-1", call, approval } };
  expect(isDesktopChatStreamEvent(event)).toBe(true);
  expect(
    isDesktopChatStreamEvent({
      ...event,
      data: { ...event.data, call: { ...call, name: "github_stage_review" } },
    }),
  ).toBe(false);
});

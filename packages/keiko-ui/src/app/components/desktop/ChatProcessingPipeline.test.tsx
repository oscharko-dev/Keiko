import userEvent from "@testing-library/user-event";
import { render, screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";
import type {
  ChatToolExchange,
  ChatToolTranscript,
  ChatTurnState,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { ChatToolWriteApprovalView } from "@oscharko-dev/keiko-contracts";
import { createToolRef } from "@oscharko-dev/keiko-tool-catalog";
import { ChatProcessingPipeline } from "./ChatProcessingPipeline";
import { chatProcessingSteps, type ChatProcessingStep } from "./chat-processing-pipeline";
import { jiraToolOutcomeHelp, jiraToolState } from "./jira-tool-presentation";
import {
  CONNECTED_GIT_TOOL_CONTRACT_VERSION,
  CONNECTED_GIT_WRITE_TOOL_ID,
} from "./connected-git-tool-presentation";
import { JiraChatTools } from "./JiraChatTools";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";

function call(name = "knowledge_requirements", id = "read-1"): ChatToolExchange {
  return { call: { id, name, arguments: { view: "units" } } };
}

function completed(exchange = call()): ChatToolExchange {
  return {
    ...exchange,
    result: {
      schemaVersion: 1,
      invocationId: "invocation-1",
      toolRef: null,
      projectionDigest: null,
      effectStarted: false,
      metrics: { inputBytes: 10, outputBytes: 10, resultCount: 1, durationMs: 20 },
      status: "completed",
      reason: "none",
      page: { truncated: false, reason: "none", cursor: null },
      data: {},
    },
  };
}

const approval: ChatToolWriteApprovalView = {
  kind: "jira-chat-write",
  approvalId: "approval-1",
  chatId: "chat-1",
  podId: "11111111-1111-4111-8111-111111111111",
  bindingGeneration: 1,
  authenticationGeneration: 1,
  invocationId: "action-1",
  operation: "jira.create",
  actionDigest: "a".repeat(64),
  requestedAt: 1,
  expiresAt: 2,
  state: "pending",
};

function transcript(...exchanges: readonly ChatToolExchange[]): ChatToolTranscript {
  return { schemaVersion: 1, exchanges };
}

function githubConfirmation(
  operation: "github.submit-review" | "github.reply-to-review-comment",
): ChatToolWriteApprovalView {
  return {
    kind: "mcp-chat-write",
    approvalId: "github-approval",
    chatId: "chat-1",
    configurationDigest: "b".repeat(64),
    invocationId: "github-invocation",
    operation,
    actionDigest: "a".repeat(64),
    requestedAt: 1,
    expiresAt: 2,
    state: "revoked",
    revokedBeforeClaim: true,
    githubReview: {
      repository: "fixture/sample",
      repositoryId: 7,
      number: 12,
      head: "c".repeat(40),
      event: "COMMENT",
      body: "Synthetic review",
      comments: [],
      digest: "d".repeat(64),
    },
  };
}

it.each([
  ["github.submit-review", "githubReview.publishReview"],
  ["github.reply-to-review-comment", "githubReview.publishReply"],
] as const)("shows a withdrawn %s as a neutral publication step", (operation, label) => {
  const exchange = { ...call("github_read"), approval: githubConfirmation(operation) };
  expect(chatProcessingSteps(transcript(exchange), "cancelled", false)[1]).toMatchObject({
    label,
    state: "not-published",
  });
});

it("keeps a GitHub publication uncertain without a no-write receipt", () => {
  const previous = githubConfirmation("github.submit-review");
  if (previous.kind !== "mcp-chat-write") throw new Error("Missing GitHub confirmation");
  const { revokedBeforeClaim: _receipt, ...approval } = previous;
  const exchange = {
    ...call("github_submit_review"),
    approval: { ...approval, state: "expired" as const },
  };
  expect(chatProcessingSteps(transcript(exchange), "cancelled", false)[1]).toMatchObject({
    label: "githubReview.publishReview",
    state: "attention",
  });
});

it("uses the expiry refusal to present a GitHub publication that was never sent", () => {
  const prior = githubConfirmation("github.submit-review");
  if (prior.kind !== "mcp-chat-write") throw new Error("Missing GitHub confirmation");
  const { revokedBeforeClaim: _receipt, ...approval } = prior;
  const exchange = completed(call("github_submit_review"));
  if (exchange.result?.status !== "completed") throw new Error("Missing completed tool result");
  const refused = {
    ...exchange,
    approval: { ...approval, state: "expired" as const },
    result: { ...exchange.result, data: { outcome: "refused", reason: "approval-expired" } },
  };
  expect(chatProcessingSteps(transcript(refused), "completed", false)[1]).toMatchObject({
    label: "githubReview.publishReview",
    state: "not-published",
  });
});

it("folds a corrected GitHub read in the progress list and retains unrelated failures", () => {
  const failed = completed(call("github_read", "bad-args"));
  if (failed.result?.status !== "completed") throw new Error("Missing completed tool result");
  const bad = {
    ...failed,
    result: {
      ...failed.result,
      status: "failed" as const,
      reason: "provider-reported-error" as const,
      page: null,
      data: { reason: "unknown-operation" },
    },
  };
  const denied = {
    ...bad,
    call: { ...bad.call, id: "denied" },
    result: { ...bad.result, data: { reason: "access-forbidden" } },
  };
  const invalid = {
    ...bad,
    call: { ...bad.call, id: "invalid" },
    result: {
      ...bad.result,
      status: "invalid" as const,
      reason: "invalid-arguments" as const,
      data: null,
    },
  };
  const retry = completed(call("github_read", "retry"));
  expect(chatProcessingSteps(transcript(bad), "completed", false).map(({ id }) => id)).toContain(
    "tool:bad-args",
  );
  const steps = chatProcessingSteps(transcript(bad, invalid, denied, retry), "completed", false);
  expect(steps.map(({ id }) => id)).not.toContain("tool:bad-args");
  expect(steps.map(({ id }) => id)).not.toContain("tool:invalid");
  expect(steps.find(({ id }) => id === "tool:denied")?.state).toBe("failed");
  expect(steps.find(({ id }) => id === "tool:retry")?.state).toBe("done");
});

function humanInputCall(
  state: NonNullable<ChatToolExchange["humanInput"]>["state"],
): ChatToolExchange {
  return {
    ...call("jira_login"),
    humanInput: {
      requestId: `jhi_${"a".repeat(64)}`,
      revision: "11111111-1111-4111-8111-111111111111",
      purpose: "login",
      state,
      expiresAt: 1,
      fields: ["password"],
      optionalFields: [],
    },
  };
}

describe("canonical human-input processing states", () => {
  it("waits for human input without reporting an active Jira query or deriving expiry from the local clock", () => {
    const steps = chatProcessingSteps(
      transcript(humanInputCall("awaiting-input")),
      "pending",
      false,
    );
    expect(steps[1]?.state).toBe("input");
    expect(jiraToolState(humanInputCall("awaiting-input"), "pending")).toBe(
      "chat.jira.humanInput.waiting",
    );
    expect(steps.some((step) => step.state === "active" || step.id === "continuing")).toBe(false);
    expect(JSON.stringify(steps)).not.toMatch(/password|requestId|revision|expiresAt|cookie/iu);
  });
  it.each([
    ["awaiting-input", "cancelled", "cancelled"],
    ["awaiting-input", "failed", "failed"],
    ["awaiting-input", "completed", "blocked"],
    ["expired", "pending", "blocked"],
    ["cancelled", "pending", "cancelled"],
    ["expired", "cancelled", "cancelled"],
  ] as const)("keeps %s / %s interrupted instead of continuing", (state, turnState, expected) => {
    const steps = chatProcessingSteps(transcript(humanInputCall(state)), turnState, false);
    expect(steps[1]?.state).toBe(expected);
    expect(steps.some((step) => step.state === "active" || step.state === "input")).toBe(false);
  });
  it("retains settled remote-effect uncertainty over a stale input view", () => {
    const exchange = {
      ...completed(humanInputCall("awaiting-input")),
      mutationOutcome: "unknown" as const,
    };
    expect(chatProcessingSteps(transcript(exchange), "cancelled", false)[1]?.state).toBe(
      "attention",
    );
    expect(
      chatProcessingSteps(transcript(humanInputCall("consumed")), "pending", false)[1]?.state,
    ).toBe("active");
  });
  it.each(["en", "de"] as const)("restores a readable waiting state in %s", async (locale) => {
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    localStorage.setItem(I18N_STORAGE_KEY, locale);
    try {
      const steps = chatProcessingSteps(
        transcript(humanInputCall("awaiting-input")),
        "pending",
        false,
      );
      const view = (
        <I18nProvider>
          <ChatProcessingPipeline steps={steps} />
        </I18nProvider>
      );
      const first = render(view);
      first.unmount();
      const restored = render(view);
      const label = locale === "de" ? "Wartet auf deine Eingabe" : "Waiting for your input";
      expect(screen.getByRole("listitem", { current: "step" })).toHaveTextContent(label);
      expect(screen.getByRole("status")).toHaveTextContent(label);
      expect(restored.container.querySelector("input, textarea")).toBeNull();
      expect((await axe(restored.container)).violations).toHaveLength(0);
      restored.rerender(
        <I18nProvider>
          <ChatProcessingPipeline
            steps={chatProcessingSteps(transcript(humanInputCall("expired")), "pending", false)}
          />
        </I18nProvider>,
      );
      expect(screen.queryByRole("listitem", { current: "step" })).toBeNull();
      expect(screen.getByRole("status")).toHaveTextContent(
        locale === "de" ? "Nicht ausgeführt" : "Not performed",
      );
    } finally {
      localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });
});

describe("observed Chat processing steps", () => {
  it.each(["constructor", "toString", "__proto__"])(
    "does not use inherited view labels for %s",
    (view) => {
      for (const [name, label] of [
        ["knowledge_requirements", "chat.processing.requirements"],
        ["knowledge_documents", "chat.processing.documents"],
      ] as const) {
        const exchange = { call: { ...call(name).call, arguments: { view } } };
        expect(chatProcessingSteps(transcript(exchange), "pending", false)[1]?.label).toBe(label);
      }
    },
  );
  it("starts before the first tool event only for an explicitly enabled pending human turn", () => {
    expect(chatProcessingSteps(undefined, "pending", false)).toEqual([]);
    expect(chatProcessingSteps(transcript(), undefined, true)).toEqual([]);
    expect(chatProcessingSteps(undefined, "completed", true)).toEqual([]);
    expect(chatProcessingSteps(undefined, "pending", true).map((step) => step.state)).toEqual([
      "done",
      "active",
      "upcoming",
    ]);
    render(<JiraChatTools transcript={undefined} turnState="pending" showPending />);
    expect(screen.getByRole("region", { name: "Progress" })).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("Current step: Preparing next step");
  });

  it("does not claim processing is active while the acknowledged turn waits for the human", () => {
    const steps = chatProcessingSteps(transcript(call()), "pending", false, true);
    expect(steps.some((step) => step.state === "active")).toBe(false);
    expect(steps).toContainEqual({
      id: "decision",
      label: "chat.processing.approval",
      state: "approval",
    });
    expect(steps[0]).toEqual({ id: "request", label: "chat.processing.request", state: "done" });
  });

  it("shows actual tools and preparation between tool calls without predicting Jira creation", () => {
    const steps = chatProcessingSteps(
      transcript(completed(), completed(call("jira_projects", "projects"))),
      "pending",
      false,
    );
    expect(steps.map((step) => step.state)).toEqual(["done", "done", "done", "active", "upcoming"]);
    expect(steps.map((step) => step.label)).not.toContain("chat.jira.writeApproval.title");
    expect(steps).toHaveLength(5);
    render(<ChatProcessingPipeline steps={steps} />);
    expect(screen.getByRole("listitem", { current: "step" })).toHaveTextContent(
      "Preparing next step",
    );
    expect(screen.queryByText(/create|publish/iu)).toBeNull();
  });

  it.each([
    ["pending", "active", "upcoming"],
    ["failed", "attention", "failed"],
    ["cancelled", "cancelled", "cancelled"],
  ] as const)("retains unfinished reads when the turn is %s", (turnState, toolState, endState) => {
    const steps = chatProcessingSteps(transcript(call()), turnState, false);
    expect(steps[1]?.state).toBe(toolState);
    expect(steps.at(-1)?.state).toBe(endState);
    if (turnState !== "pending") expect(steps.some((step) => step.state === "active")).toBe(false);
  });

  it.each(["pending", "rejected", "expired", "revoked"] as const)(
    "reflects %s approval without pretending execution or remote success",
    (state) => {
      const exchange = { ...call("jira_create"), approval: { ...approval, state } };
      const steps = chatProcessingSteps(transcript(exchange), "pending", false);
      expect(steps[1]?.state).toBe(state === "pending" ? "approval" : "blocked");
    },
  );

  it.each(["completed", "failed", "cancelled"] as const)(
    "stops waiting for an undecided approval after the turn is %s",
    (turnState) => {
      const exchange = { ...call("jira_create"), approval };
      expect(chatProcessingSteps(transcript(exchange), turnState, false)[1]?.state).toBe("blocked");
    },
  );

  it("does not infer remote MCP success from an approved action's transport result", () => {
    const exchange: ChatToolExchange = {
      ...completed(call("mcp_fixture_create")),
      approval: {
        kind: "mcp-chat-write",
        approvalId: "mcp-approval",
        chatId: "chat-1",
        operation: "mcp.fixture.create",
        configurationDigest: "a".repeat(64),
        invocationId: "mcp-invocation",
        actionDigest: "b".repeat(64),
        requestedAt: 1,
        expiresAt: 2,
        state: "approved",
      },
    };
    expect(chatProcessingSteps(transcript(exchange), "completed", false)[1]?.state).toBe(
      "attention",
    );
  });

  /** An MCP write as the server settles it when its approval never led to a call (mcpChatToolTurn.test.ts). */
  function unsentMcpWrite(
    state: "rejected" | "expired" | "revoked",
    result: Partial<NonNullable<ChatToolExchange["result"]>> = {},
  ): ChatToolExchange {
    const settled = completed(call("mcp_fixture_create"));
    return {
      ...settled,
      result: {
        ...settled.result,
        status: "denied",
        reason: "approval-rejected",
        effectStarted: false,
        page: null,
        data: null,
        ...result,
      } as NonNullable<ChatToolExchange["result"]>,
      approval: {
        kind: "mcp-chat-write",
        approvalId: "mcp-approval",
        chatId: "chat-1",
        operation: "mcp_fixture_create",
        configurationDigest: "a".repeat(64),
        invocationId: "mcp-invocation",
        actionDigest: "b".repeat(64),
        requestedAt: 1,
        expiresAt: 2,
        state,
      },
    };
  }

  it("says a declined MCP write was not performed, in step with its card", () => {
    render(
      <JiraChatTools transcript={transcript(unsentMcpWrite("rejected"))} turnState="completed" />,
    );
    expect(screen.getByText("Action declined")).toBeVisible();
    // The step and the card under it say the same.
    expect(screen.getAllByText("Not performed")).toHaveLength(2);
    expect(screen.queryByText("Outcome unconfirmed")).toBeNull();
    expect(screen.queryByText("Could not complete")).toBeNull();
    expect(screen.getByText("Processing status: Completed with issues")).toBeInTheDocument();
  });

  it.each([
    ["rejected", "pending", "blocked", {}],
    ["expired", "completed", "blocked", {}],
    ["revoked", "cancelled", "cancelled", { status: "cancelled", reason: "parent-cancelled" }],
  ] as const)(
    "never calls an MCP write unconfirmed when its %s approval stopped it before it was sent (%s turn: %s)",
    (state, turnState, step, result) => {
      const exchange = unsentMcpWrite(state, result);
      expect(chatProcessingSteps(transcript(exchange), turnState, false)[1]?.state).toBe(step);
    },
  );

  it.each(["failed", "timeout", "cancelled"] as const)(
    "keeps an MCP write unconfirmed when it was started and then %s without a recorded outcome",
    (status) => {
      const exchange = unsentMcpWrite("revoked", { status, effectStarted: true });
      expect(chatProcessingSteps(transcript(exchange), "completed", false)[1]?.state).toBe(
        "attention",
      );
      // The card must not claim "Not performed" for a write that may have been sent.
      expect(jiraToolState(exchange, "completed")).not.toBe("chat.processing.blocked");
    },
  );

  it("claims nothing about a completed or unapproved MCP call that did not start", () => {
    const completedUnstarted = unsentMcpWrite("revoked", { status: "completed" });
    expect(jiraToolState(completedUnstarted, "completed")).not.toBe("chat.processing.blocked");
    const unapproved = { ...unsentMcpWrite("rejected"), approval: undefined };
    expect(jiraToolState(unapproved, "completed")).not.toBe("chat.processing.blocked");
  });

  it("keeps a recorded unknown MCP outcome unconfirmed whatever a later refused call says", () => {
    const exchange = { ...unsentMcpWrite("rejected"), mutationOutcome: "unknown" as const };
    expect(chatProcessingSteps(transcript(exchange), "completed", false)[1]?.state).toBe(
      "attention",
    );
  });

  function serverQuestionExchange(state: "rejected" | "expired" | "revoked"): ChatToolExchange {
    return {
      ...completed(call("mcp_fixture_save")),
      mutationOutcome: "unknown",
      approval: {
        kind: "mcp-chat-write",
        approvalId: "mcp-approval",
        chatId: "chat-1",
        operation: "mcp_fixture_save",
        configurationDigest: "a".repeat(64),
        invocationId: "mcp-invocation",
        actionDigest: "b".repeat(64),
        requestedAt: 1,
        expiresAt: 2,
        state,
        serverConfirmation: { message: "Save it?" },
      },
    };
  }
  it("keeps a revoked server question's effect unknown: a claimed yes can be revoked mid-write", () => {
    const exchange = serverQuestionExchange("revoked");
    expect(jiraToolState(exchange, "completed")).not.toBe("chat.mcp.write.serverDeclined");
    expect(jiraToolState(exchange, "completed")).toBe(
      jiraToolState({ ...exchange, approval: undefined }, "completed"),
    );
  });

  it.each(["rejected", "expired"] as const)(
    "names a %s server question as not confirmed and keeps its effect unconfirmed, never as not performed",
    (state) => {
      const exchange = serverQuestionExchange(state);
      expect(jiraToolState(exchange, "completed")).toBe("chat.mcp.write.serverDeclined");
      // A no to the server's question cannot prove that the server wrote nothing.
      expect(chatProcessingSteps(transcript(exchange), "completed", false)[1]?.state).toBe(
        "attention",
      );
      expect(jiraToolOutcomeHelp("chat.mcp.write.serverDeclined")).toBe(
        "chat.mcp.write.unknownHelp",
      );
    },
  );

  it("keeps a failed tool visible when the final response completed", () => {
    const original = completed();
    if (original.result === undefined) throw new Error("Missing fixture result");
    const exchange: ChatToolExchange = {
      ...original,
      result: {
        ...original.result,
        status: "failed",
        reason: "provider-reported-error",
        page: null,
        data: {},
      },
    };
    render(
      <ChatProcessingPipeline
        steps={chatProcessingSteps(transcript(exchange), "completed", false)}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Completed with issues");
    expect(screen.getAllByRole("listitem")[1]).toHaveTextContent("Failed");
    expect(screen.getAllByRole("listitem")[1]).toHaveAttribute("data-state", "failed");
  });

  // The step and the card read the same receipt, so they must not contradict each other.
  it.each(["jira_create", "jira_update_comment"])(
    "says done, never failed, when %s found that Jira already holds the result",
    (tool) => {
      const original = completed(call(tool));
      if (original.result === undefined) throw new Error("Missing fixture result");
      const exchange: ChatToolExchange = {
        ...original,
        mutationOutcome: "rejected",
        result: {
          ...original.result,
          status: "failed",
          reason: "provider-reported-error",
          page: null,
          data: {
            outcome: "rejected",
            reason: "conflict",
            unchanged: true,
            issueKey: "SYN-2",
            commentId: "91",
          },
        },
      };
      expect(jiraToolState(exchange, "completed")).toBe("chat.jira.write.unchanged");
      render(
        <ChatProcessingPipeline
          steps={chatProcessingSteps(transcript(exchange), "completed", false)}
        />,
      );
      expect(screen.getByRole("status")).not.toHaveTextContent("Completed with issues");
      expect(screen.getAllByRole("listitem")[1]).toHaveAttribute("data-state", "done");
      expect(screen.getAllByRole("listitem")[1]).not.toHaveTextContent("Failed");
      // Without the explicit no-change fact the same refusal stays a refusal.
      const refused: ChatToolExchange = {
        ...exchange,
        result: {
          ...exchange.result,
          data: { outcome: "rejected", reason: "conflict" },
        } as NonNullable<ChatToolExchange["result"]>,
      };
      expect(chatProcessingSteps(transcript(refused), "completed", false)[1]?.state).toBe(
        "blocked",
      );
    },
  );

  // A half-created draft is a known result, not an unconfirmed one.
  it("says that a partly created draft was only partly done", () => {
    const exchange: ChatToolExchange = {
      ...completed(call("jira_draft")),
      mutationOutcome: "succeeded",
    };
    const data = {
      outcome: "partial",
      items: [
        { ref: "a", state: "created", issueKey: "SYN-1" },
        { ref: "b", state: "failed" },
      ],
    };
    render(
      <ChatProcessingPipeline
        steps={chatProcessingSteps(
          transcript({
            ...exchange,
            result: { ...exchange.result!, data } as NonNullable<ChatToolExchange["result"]>,
          }),
          "completed",
          false,
        )}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Completed with issues");
    const step = screen.getAllByRole("listitem")[1];
    expect(step).toHaveTextContent("Partly done");
    expect(step).toHaveAttribute("data-state", "partial");
  });

  it("keeps a rejected action visible when the final response completed", () => {
    const exchange = {
      ...call("jira_create"),
      approval: { ...approval, state: "rejected" as const },
    };
    render(
      <ChatProcessingPipeline
        steps={chatProcessingSteps(transcript(exchange), "completed", false)}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Completed with issues");
    expect(screen.getAllByRole("listitem")[1]).toHaveTextContent("Not performed");
    expect(screen.getAllByRole("listitem")[1]).toHaveAttribute("data-state", "blocked");
  });

  it.each(["en", "de"] as const)(
    "summarizes canonical completion with an earlier refusal honestly in %s",
    async (locale) => {
      await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
      localStorage.setItem(I18N_STORAGE_KEY, locale);
      try {
        const exchanges = transcript(
          { ...completed(call("jira_create", "refused")), mutationOutcome: "not-dispatched" },
          completed(call("jira_projects", "metadata")),
          { ...completed(call("jira_create", "confirmed")), mutationOutcome: "succeeded" },
        );
        const steps = chatProcessingSteps(exchanges, "completed", false);
        expect(steps.map((step) => step.state)).toEqual([
          "done",
          "blocked",
          "done",
          "done",
          "done",
        ]);
        render(
          <I18nProvider>
            <ChatProcessingPipeline steps={steps} />
          </I18nProvider>,
        );
        expect(screen.getByRole("status")).toHaveTextContent(
          locale === "de" ? "Abgeschlossen mit Hinweisen" : "Completed with issues",
        );
        const observed = screen.getAllByRole("listitem");
        expect(observed[1]).toHaveTextContent(
          locale === "de" ? "Nicht ausgeführt" : "Not performed",
        );
        expect(observed[3]).toHaveTextContent(locale === "de" ? "Erledigt" : "Done");
        expect(screen.queryByRole("listitem", { current: "step" })).toBeNull();
      } finally {
        localStorage.removeItem(I18N_STORAGE_KEY);
      }
    },
  );

  it.each(["failed", "cancelled"] as const)(
    "retains canonical %s after a refusal and a separate confirmed write",
    (turnState) => {
      const steps = chatProcessingSteps(
        transcript(
          { ...completed(call("jira_create", "refused")), mutationOutcome: "not-dispatched" },
          { ...completed(call("jira_create", "confirmed")), mutationOutcome: "succeeded" },
        ),
        turnState,
        false,
      );
      render(<ChatProcessingPipeline steps={steps} />);
      expect(screen.getByRole("status")).toHaveTextContent(
        turnState === "failed" ? "Processing status: Failed" : "Processing status: Cancelled",
      );
      expect(screen.getAllByRole("listitem")[1]).toHaveTextContent("Not performed");
      expect(screen.getAllByRole("listitem")[1]).toHaveAttribute("data-state", "blocked");
    },
  );

  it("does not infer canonical completion from a successful separate tool", () => {
    const steps = chatProcessingSteps(
      transcript(
        { ...completed(call("jira_create", "refused")), mutationOutcome: "not-dispatched" },
        { ...completed(call("jira_create", "confirmed")), mutationOutcome: "succeeded" },
      ),
      undefined,
      false,
    );
    render(<ChatProcessingPipeline steps={steps} />);
    expect(screen.getByRole("status")).toHaveTextContent("Processing status: Not performed");
    expect(steps.some((step) => step.id === "response")).toBe(false);
  });

  it.each(["unknown", "succeeded-unconfirmed"] as const)(
    "retains %s remote outcome warnings despite a completed response and another confirmed write",
    (mutationOutcome) => {
      const steps = chatProcessingSteps(
        transcript(
          { ...completed(call("jira_create", "uncertain")), mutationOutcome },
          { ...completed(call("jira_create", "confirmed")), mutationOutcome: "succeeded" },
        ),
        "completed",
        false,
      );
      render(<ChatProcessingPipeline steps={steps} />);
      expect(screen.getByRole("status")).toHaveTextContent("Check the unconfirmed result");
      expect(screen.getAllByRole("listitem")[1]).toHaveTextContent("Outcome unconfirmed");
    },
  );

  it.each([
    ["succeeded", "done"],
    ["succeeded-unconfirmed", "attention"],
    ["unknown", "attention"],
    ["not-dispatched", "blocked"],
    ["rejected", "blocked"],
  ] as const)("preserves the recorded %s mutation outcome after cancellation", (outcome, state) => {
    const original = completed(call("jira_create"));
    if (original.result === undefined) throw new Error("Missing fixture result");
    const exchange: ChatToolExchange = {
      ...original,
      mutationOutcome: outcome,
      result: {
        ...original.result,
        status: "cancelled",
        reason: "parent-cancelled",
        page: null,
        data: null,
      },
    };
    expect(chatProcessingSteps(transcript(exchange), "cancelled", false)[1]?.state).toBe(state);
  });

  it("never infers a successful mutation from a completed transport envelope", () => {
    const steps = chatProcessingSteps(
      transcript(completed(call("jira_create"))),
      "completed",
      false,
    );
    expect(steps[1]?.state).toBe("attention");
    render(<ChatProcessingPipeline steps={steps} />);
    expect(screen.getByRole("status")).toHaveTextContent("Check the unconfirmed result");
  });

  it("respects MCP write approvals and uncertain remote outcomes", () => {
    const mcpApproval: ChatToolWriteApprovalView = {
      kind: "mcp-chat-write",
      approvalId: "mcp-approval",
      chatId: "chat-1",
      operation: "mcp.fixture.create",
      configurationDigest: "a".repeat(64),
      invocationId: "mcp-invocation",
      actionDigest: "b".repeat(64),
      requestedAt: 1,
      expiresAt: 2,
      state: "pending",
    };
    const exchange = { ...call("mcp_fixture_create"), approval: mcpApproval };
    expect(chatProcessingSteps(transcript(exchange), "pending", false)[1]?.state).toBe("approval");
    expect(
      chatProcessingSteps(
        transcript({ ...exchange, mutationOutcome: "unknown" }),
        "failed",
        false,
      )[1]?.state,
    ).toBe("attention");
  });

  it.each([
    ["knowledge_requirements", { view: "documents" }, "chat.processing.documents"],
    ["knowledge_requirements", { view: "change-queries" }, "chat.processing.changeQueries"],
    ["knowledge_requirements", { view: "changes" }, "chat.processing.changes"],
    ["knowledge_documents", { view: "read" }, "chat.processing.source"],
    ["knowledge_documents", { view: "search" }, "chat.processing.search"],
    ["knowledge_documents", { view: "inventory" }, "chat.processing.documents"],
    ["knowledge_review", {}, "chat.processing.review"],
  ] as const)("labels the genuine %s arguments %j", (name, args, label) => {
    const exchange: ChatToolExchange = { call: { ...call(name).call, arguments: args } };
    expect(chatProcessingSteps(transcript(exchange), "pending", false)[1]?.label).toBe(label);
  });

  it("keeps repeated requirements pages visible as separate observed steps", () => {
    const first = completed();
    if (first.result?.status !== "completed") throw new Error("Missing completed fixture");
    const page: ChatToolExchange = {
      ...first,
      result: {
        ...first.result,
        page: { truncated: true, reason: "result-cap", cursor: null },
        data: { nextCursor: "opaque-next-page" },
      },
    };
    const steps = chatProcessingSteps(
      transcript(page, call("knowledge_requirements", "read-2")),
      "pending",
      false,
    );
    expect(steps[1]?.state).toBe("done");
    expect(steps[2]?.state).toBe("active");
    expect(steps[1]?.id).not.toBe(steps[2]?.id);
  });
});

describe("accessible processing feedback", () => {
  it.each(["en", "de"] as const)(
    "localizes the timeline and current step in %s",
    async (locale) => {
      await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
      localStorage.setItem(I18N_STORAGE_KEY, locale);
      try {
        const { container, rerender } = render(
          <I18nProvider>
            <ChatProcessingPipeline
              steps={chatProcessingSteps(transcript(call()), "pending", false)}
            />
          </I18nProvider>,
        );
        const title = locale === "de" ? "Fortschritt" : "Progress";
        const label = locale === "de" ? "Anforderungen lesen" : "Read requirements";
        const region = screen.getByRole("region", { name: title });
        expect(within(region).getByRole("listitem", { current: "step" })).toHaveTextContent(label);
        expect(screen.getByRole("status")).toHaveTextContent(label);
        expect((await axe(container)).violations).toHaveLength(0);
        rerender(
          <I18nProvider>
            <ChatProcessingPipeline
              steps={chatProcessingSteps(transcript(completed()), "completed", false)}
            />
          </I18nProvider>,
        );
        expect(screen.queryByRole("listitem", { current: "step" })).toBeNull();
        expect(screen.getByRole("status")).toHaveTextContent(locale === "de" ? "Erledigt" : "Done");
      } finally {
        localStorage.removeItem(I18N_STORAGE_KEY);
      }
    },
  );

  it.each(["failed", "cancelled"] satisfies readonly ChatTurnState[])(
    "does not leave an active marker after %s",
    (turnState) => {
      render(
        <ChatProcessingPipeline
          steps={chatProcessingSteps(transcript(call()), turnState, false)}
        />,
      );
      expect(screen.queryByRole("listitem", { current: "step" })).toBeNull();
      expect(screen.getByRole("list", { name: "" })).toBeVisible();
    },
  );
});

it("groups consecutive completed calls while retaining the current call separately", () => {
  const earlier = Array.from({ length: 60 }, (_, index) =>
    completed(call("knowledge_requirements", `page-${String(index)}`)),
  );
  const steps = chatProcessingSteps(
    transcript(...earlier, call("knowledge_requirements", "current")),
    "pending",
    false,
  );
  render(<ChatProcessingPipeline steps={steps} />);
  expect(screen.getAllByRole("listitem")).toHaveLength(4);
  expect(screen.getByText("2. Read requirements · 60 calls")).toBeVisible();
  expect(screen.getByRole("listitem", { current: "step" })).toHaveTextContent("Read requirements");
  expect(screen.getByRole("listitem", { current: "step" })).not.toHaveTextContent("60 calls");
});

it("keeps a 250-call turn compact and lets the human expand the earlier calls", async () => {
  const steps: ChatProcessingStep[] = [
    { id: "request", label: "chat.processing.request", state: "done" },
    ...Array.from({ length: 250 }, (_, index): ChatProcessingStep => ({
      id: `tool:${String(index)}`,
      label: index % 2 === 0 ? "chat.processing.source" : "chat.processing.search",
      state: index === 249 ? "active" : "done",
    })),
    { id: "response", label: "chat.processing.response", state: "upcoming" },
  ];
  const user = userEvent.setup();
  render(<ChatProcessingPipeline steps={steps} />);
  expect(screen.getAllByRole("listitem").length).toBeLessThanOrEqual(6);
  expect(screen.getByRole("listitem", { current: "step" })).toHaveTextContent("Search source");
  const expand = screen.getByRole("button", { name: "Show 247 earlier calls" });
  expect(expand).toHaveAttribute("aria-expanded", "false");
  await user.click(expand);
  expect(screen.getAllByRole("listitem")).toHaveLength(252);
  const collapse = screen.getByRole("button", { name: "Show fewer steps" });
  expect(collapse).toHaveAttribute("aria-expanded", "true");
  await user.click(collapse);
  expect(screen.getAllByRole("listitem").length).toBeLessThanOrEqual(6);
  expect(await axe(document.body)).toHaveNoViolations();
});

it("keeps different tools separate even when they share the same presentation label", () => {
  const steps: ChatProcessingStep[] = [
    { id: "request", label: "chat.processing.request", state: "done" },
    { id: "tool:one", toolName: "mcp_first", label: "chat.mcp.tool", state: "done" },
    { id: "tool:two", toolName: "mcp_second", label: "chat.mcp.tool", state: "done" },
    { id: "response", label: "chat.processing.response", state: "done" },
  ];
  render(<ChatProcessingPipeline steps={steps} />);
  expect(screen.getAllByRole("listitem")).toHaveLength(4);
  expect(screen.queryByText(/2 calls/u)).toBeNull();
});

// #4615: a connected-folder Git change is stepped as its own card states it, never as an
// unconfirmed outcome beside a card that says Done, nor as Done beside one that says nothing changed.
describe("connected Git write steps", () => {
  function gitWrite(outcome: string, decision?: "claimed" | "rejected"): ChatToolExchange {
    const settled = completed({
      call: { id: `git-${outcome}`, name: "git_write", arguments: { operation: "git.stage" } },
    });
    const result = settled.result;
    if (result === undefined) throw new Error("Expected a settled fixture");
    return {
      ...settled,
      result: {
        ...result,
        toolRef: createToolRef(CONNECTED_GIT_WRITE_TOOL_ID, CONNECTED_GIT_TOOL_CONTRACT_VERSION),
        ...(outcome === "failed"
          ? { status: "failed", reason: "provider-reported-error", page: null }
          : {}),
        data: { operation: "git.stage", outcome, pathCount: 1 },
      },
      ...(decision === undefined
        ? {}
        : {
            approval: {
              ...githubConfirmation("github.submit-review"),
              githubReview: undefined,
              revokedBeforeClaim: undefined,
              operation: "git.stage",
              state: decision,
            } as unknown as ChatToolWriteApprovalView,
          }),
    } as ChatToolExchange;
  }

  it.each([
    ["completed", "claimed", "done"],
    ["completed", undefined, "done"],
    ["blocked", undefined, "blocked"],
    ["refused", undefined, "blocked"],
    ["approval-refused", "rejected", "blocked"],
    ["failed", "claimed", "failed"],
  ] as const)("steps a %s write (decision %s) as %s", (outcome, decision, state) => {
    const steps = chatProcessingSteps(transcript(gitWrite(outcome, decision)), "completed", false);
    expect(steps.find((step) => step.id === `tool:git-${outcome}`)?.state).toBe(state);
  });
});

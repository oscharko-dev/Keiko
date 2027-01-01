import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityTool,
} from "@oscharko-dev/keiko-contracts";
import { mcpToolAction } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import { I18nProvider } from "@/lib/i18n";
import type { UseCodingWorkbenchQuestionsResult } from "@/lib/useCodingWorkbenchQuestions";
import { Timeline } from "./CodingWorkbenchTimeline";

afterEach(cleanup);

const AT = "2026-07-19T12:00:00.000Z";

const IDLE_QUESTIONS: UseCodingWorkbenchQuestionsResult = {
  status: "empty",
  questions: [],
  errorCode: null,
  mutationFailure: null,
  answer: vi.fn(() => Promise.resolve(true)),
  reject: vi.fn(() => Promise.resolve(true)),
  retry: vi.fn(),
};

function feedOf(tools: readonly CodingSafeActivityTool[]): AvailableCodingSafeActivityFeed {
  return {
    schemaVersion: "1",
    availability: "available",
    runId: "run-1",
    updatedAt: AT,
    turns: [{ turnId: "turn-1", messages: [], tools, truncated: false }],
    truncated: false,
    droppedEventCount: 0,
  };
}

function renderTools(tools: readonly CodingSafeActivityTool[]): HTMLElement {
  return render(
    <I18nProvider>
      <Timeline
        active={false}
        events={[]}
        activity={{ status: "live", feed: feedOf(tools), errorCode: null, retry: vi.fn() }}
        questions={IDLE_QUESTIONS}
      />
    </I18nProvider>,
  ).container;
}

function row(container: HTMLElement, callIndex: number): HTMLDetailsElement {
  const rows = container.querySelectorAll<HTMLDetailsElement>(
    '[data-timeline-kind="tool"] details',
  );
  const found = rows[callIndex];
  if (found === undefined) throw new TypeError(`missing tool row ${String(callIndex)}`);
  return found;
}

describe("Jira sign-in in the Workbench transcript", () => {
  it("does not attribute a mixed program failure to one Jira read", () => {
    const tool = "execute";
    const text = '{"outcome":"failed","reason":"auth-unverified"}';
    const container = renderTools([
      {
        callId: "call-mixed",
        occurredAt: AT,
        tool,
        state: "failed",
        presentation: {
          programKind: "tool",
          mcpTool: { text: "jira_jira_issue, other_lookup", truncated: false },
          errorText: { text, truncated: false },
        },
      },
    ]);
    expect(row(container, 0)).toHaveTextContent("Tool error");
  });

  it("preserves a command failure even if its message looks like a Jira result", () => {
    const tool = mcpToolAction("jira", "jira.issue");
    const container = renderTools([
      {
        callId: "call-command",
        occurredAt: AT,
        tool,
        state: "failed",
        presentation: {
          exitCode: 1,
          mcpTool: { text: tool, truncated: false },
          errorText: {
            text: '{"outcome":"failed","reason":"auth-unverified"}',
            truncated: false,
          },
        },
      },
    ]);
    expect(row(container, 0)).not.toHaveTextContent("Jira Pod needs verification");
    expect(screen.queryByRole("status", { name: /Jira sign-in/iu })).toBeNull();
  });

  it.each([
    ["jira_jira_issue", 'Error: {"outcome":"failed","reason":"permission-denied"}', false],
    ["jira_jira_issue", 'Error: {"outcome":"failed","reason":"auth-unverified"}', true],
    ["jira_jira_issue", 'Error: {"outcome":"succeeded","reason":"auth-unverified"}', false],
    ["jira_jira_issue", "Error: Session expired", false],
    ["jira_jira_issue", 'Error: {"outcome":"failed","messages":["auth-unverified"]}', false],
    ["jira_jira_issue", 'Error: {"outcome":"failed","reason":"auth-failed"}', false],
    ["jira_jira_unknown", 'Error: {"outcome":"failed","reason":"auth-unverified"}', false],
    ["jira_jira_edit", 'Error: {"outcome":"failed","reason":"auth-unverified"}', false],
    ["other_jira_issue", 'Error: {"outcome":"failed","reason":"auth-unverified"}', false],
  ] as const)(
    "keeps other tool failures intact for %s with %s and shortened=%s",
    (tool, text, truncated) => {
      const container = renderTools([
        {
          callId: "call-other",
          occurredAt: AT,
          tool,
          state: "failed",
          presentation: {
            mcpTool: { text: tool, truncated: false },
            errorText: { text, truncated },
          },
        },
      ]);
      expect(row(container, 0)).toHaveTextContent("Tool error");
      expect(
        screen.queryByRole("status", { name: "Keiko could not confirm your Jira sign-in" }),
      ).toBeNull();
    },
  );

  it.each([
    ["mapped", "jira.issue"],
    ["native", "jira.search-post"],
  ] as const)("shows the Jira sign-in check for %s %s with one disclosure", (profile, name) => {
    const data = { outcome: "failed", reason: "auth-unverified", messages: ["Session expired"] };
    const tool = mcpToolAction("jira", name);
    const container = renderTools([
      {
        callId: "call-jira",
        occurredAt: AT,
        tool: profile === "native" ? "execute" : tool,
        state: "failed",
        presentation: {
          ...(profile === "native" ? { programKind: "tool" as const } : {}),
          input: { text: '{"issueKey":"SYN-1"}', truncated: false },
          mcpTool: { text: tool, truncated: false },
          errorText: {
            text: `Error: ${JSON.stringify(data)}\n    at <program>:1:14`,
            truncated: false,
          },
        },
      },
    ]);
    const notice = screen.getByRole("status", {
      name: "Keiko could not confirm your Jira sign-in",
    });
    expect(notice).toHaveAttribute("data-tone", "warn");
    expect(notice).toHaveTextContent("Open Knowledge Pods and verify the Jira connection.");
    const step = row(container, 0);
    expect(within(step).getByText("Jira Pod needs verification")).toBeVisible();
    expect(within(step).getAllByText("Technical details")).toHaveLength(1);
    expect(step).not.toHaveTextContent("Tool error");
    expect(within(step).getByText(/Session expired/u)).not.toBeVisible();
    fireEvent.click(within(step).getByText("Technical details"));
    expect(within(step).getByText(/Session expired/u)).toBeVisible();
  });
});

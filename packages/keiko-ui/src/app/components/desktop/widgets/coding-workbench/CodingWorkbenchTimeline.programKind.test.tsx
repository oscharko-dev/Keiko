import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityTool,
} from "@oscharko-dev/keiko-contracts";

import { I18nProvider, I18N_STORAGE_KEY, loadLocaleMessages } from "@/lib/i18n";
import type { UseCodingWorkbenchQuestionsResult } from "@/lib/useCodingWorkbenchQuestions";
import { Timeline } from "./CodingWorkbenchTimeline";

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

function call(tool: string, programKind?: "command" | "schedule" | "tool"): CodingSafeActivityTool {
  return {
    callId: `${tool}-${programKind ?? "none"}`,
    tool,
    state: "succeeded",
    occurredAt: AT,
    ...(programKind === undefined ? {} : { presentation: { programKind } }),
  };
}

function titles(tools: readonly CodingSafeActivityTool[]): readonly string[] {
  const feed: AvailableCodingSafeActivityFeed = {
    schemaVersion: "1",
    availability: "available",
    runId: "run-1",
    updatedAt: AT,
    turns: [{ turnId: "turn-1", messages: [], tools, truncated: false }],
    truncated: false,
    droppedEventCount: 0,
  };
  const { container } = render(
    <I18nProvider>
      <Timeline
        active={false}
        events={[]}
        activity={{ status: "live", feed, errorCode: null, retry: vi.fn() }}
        questions={IDLE_QUESTIONS}
      />
    </I18nProvider>,
  );
  return Array.from(container.querySelectorAll('[data-timeline-kind="tool"] p')).map(
    (node) => node.textContent ?? "",
  );
}

afterEach(() => {
  cleanup();
  window.localStorage.removeItem(I18N_STORAGE_KEY);
});

// FU-1221-31.19: a read-only MCP call read "Tool" (mapped profile) or "Ran a tool" (native profile).
describe("the row of a call that ran an MCP server's tool", () => {
  const mcpTool = { text: "docs_lookup", truncated: false };
  const PROFILES = [
    ["mapped", { ...call("docs_lookup"), presentation: { mcpTool } }],
    ["native", { ...call("execute"), presentation: { mcpTool, programKind: "tool" } }],
  ] as const;

  it.each(PROFILES)("names the action and its tool in the %s profile", async (_profile, tool) => {
    for (const [locale, title] of [
      ["en", "MCP action"],
      ["de", "MCP-Aktion"],
    ] as const) {
      await loadLocaleMessages(locale);
      window.localStorage.setItem(I18N_STORAGE_KEY, locale);
      expect(titles([tool])[0]).toBe(title);
      const subject = screen.getByText("docs_lookup");
      expect(subject).toHaveAttribute("translate", "no");
      expect(subject.closest("summary")).not.toBeNull();
      cleanup();
    }
  });

  it("marks a list of tools the feed shortened", () => {
    titles([{ ...call("execute"), presentation: { mcpTool: { ...mcpTool, truncated: true } } }]);
    expect(screen.getByText("docs_lookup…")).toBeInTheDocument();
  });
});

describe("the name of a Code Mode program row (U-56)", () => {
  it.each([
    [call("execute", "command"), "Ran a command"],
    [call("execute", "schedule"), "Scheduled task"],
    [call("execute", "tool"), "Ran a tool"],
    [call("execute"), "Ran a tool"],
    [call("automation_create"), "Scheduled task"],
    [call("automation_delete"), "Scheduled task"],
  ])("reads %# as its own words, never as the bare label Program", (tool, label) => {
    const [first] = titles([tool]);
    expect(first).toContain(label);
    expect(first).not.toContain("Program");
  });
});

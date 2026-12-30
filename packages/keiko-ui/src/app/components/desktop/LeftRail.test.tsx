// Issue #189 — tests for the LeftRail navigation controls.
// Verifies that visible features render as Workspace tool buttons and hidden/unreleased
// surfaces stay out of the rail.
// Epic #518 — also verifies aria-pressed state on toggle buttons (WCAG 4.1.2).

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LeftRail } from "./LeftRail";
import styles from "./LeftRail.module.css";
import {
  useReportWorkbenchAttention,
  useWorkbenchAttentionRegistry,
  WsContext,
} from "./context/WsContext";
import { clearKnowledgeCatalogCacheForTests } from "./knowledge-catalog";

const NO_LAUNCHED = { open: 0, limit: 5 } as const;

const ATTENTION = "A Workbench needs your attention";

function DecisionReporter({
  waiting,
  message = ATTENTION,
  id,
}: {
  readonly waiting: boolean;
  readonly id: string;
  readonly message?: string | undefined;
}): null {
  useReportWorkbenchAttention(waiting, message, id);
  return null;
}

function WorkbenchAttentionRail({
  restore,
  activeId,
  first,
  second,
  message,
}: {
  readonly restore?: (id: string) => void;
  readonly activeId?: string;
  readonly first: boolean | null;
  readonly second: boolean;
  readonly message?: string;
}): ReactNode {
  const { workbenchAttention, registerWorkbenchAttention, waitingWorkbenchId } =
    useWorkbenchAttentionRegistry(activeId);
  return (
    <WsContext.Provider value={{ active: null, winCount: 2, registerWorkbenchAttention }}>
      {first === null ? null : <DecisionReporter id="first" waiting={first} />}
      <DecisionReporter id="second" waiting={second} message={message} />
      <LeftRail
        memoryAllowed
        openTools={new Set(["coding"])}
        onTool={vi.fn()}
        onNewChat={vi.fn()}
        onOpenFiles={vi.fn()}
        onNewWorkbench={vi.fn()}
        chatCount={NO_LAUNCHED}
        workbenchCount={{ open: 2, limit: 5 }}
        workbenchAttention={workbenchAttention}
        onWaitingWorkbench={
          waitingWorkbenchId === undefined ? undefined : (): void => restore?.(waitingWorkbenchId)
        }
        theme="dark"
        onToggleTheme={vi.fn()}
      />
    </WsContext.Provider>
  );
}

function renderRail(openTools: ReadonlySet<string> = new Set()): void {
  render(
    <LeftRail
      memoryAllowed
      openTools={openTools}
      onTool={vi.fn()}
      onNewChat={vi.fn()}
      onOpenFiles={vi.fn()}
      onNewWorkbench={vi.fn()}
      chatCount={NO_LAUNCHED}
      workbenchCount={NO_LAUNCHED}
      theme="dark"
      onToggleTheme={vi.fn()}
    />,
  );
}

describe("LeftRail — workspace tool buttons", () => {
  it("visits waiting Workbenches in order without changing the launcher", async () => {
    const user = userEvent.setup();
    const restore = vi.fn();
    const view = render(<WorkbenchAttentionRail first second restore={restore} />);
    const action = { name: "Go to pending Workbench decision" };
    await user.click(screen.getByRole("button", action));
    expect(restore).toHaveBeenLastCalledWith("first");
    view.rerender(<WorkbenchAttentionRail first second activeId="first" restore={restore} />);
    const next = screen.getByRole("button", action);
    next.focus();
    await user.keyboard("{Enter}");
    expect(restore).toHaveBeenLastCalledWith("second");
    view.rerender(<WorkbenchAttentionRail first second activeId="second" restore={restore} />);
    await user.click(screen.getByRole("button", action));
    expect(restore).toHaveBeenLastCalledWith("first");
    view.rerender(<WorkbenchAttentionRail first={null} second={false} restore={restore} />);
    expect(screen.queryByRole("button", action)).toBeNull();
    expect(screen.getByRole("button", { name: "Coding Workbench" })).toBeEnabled();
  });

  it("keeps the count and clears the attention dot only after the last open decision is gone", () => {
    const view = render(<WorkbenchAttentionRail first second />);
    const button = screen.getByRole("button", { name: "Coding Workbench" });
    const dot = (): Element | null | undefined =>
      button.parentElement?.querySelector(`.${styles.cmpAttention}`);
    expect(dot()).toBeInTheDocument();
    expect(button).toHaveAccessibleDescription(
      "2 of 5 Coding Workbenches open. A Workbench needs your attention",
    );

    view.rerender(
      <WorkbenchAttentionRail
        first={null}
        second
        message="Eine Workbench braucht Aufmerksamkeit"
      />,
    );
    expect(dot()).toBeInTheDocument();
    expect(button).toHaveAccessibleDescription(
      "2 of 5 Coding Workbenches open. Eine Workbench braucht Aufmerksamkeit",
    );
    view.rerender(<WorkbenchAttentionRail first={null} second={false} />);
    expect(dot()).not.toBeInTheDocument();
    expect(button).toHaveAccessibleDescription("2 of 5 Coding Workbenches open");
  });

  it("keeps its navigation and controls accessible", async () => {
    const { container } = render(
      <LeftRail
        memoryAllowed
        openTools={new Set()}
        onTool={vi.fn()}
        onNewChat={vi.fn()}
        onOpenFiles={vi.fn()}
        onNewWorkbench={vi.fn()}
        chatCount={NO_LAUNCHED}
        workbenchCount={NO_LAUNCHED}
        theme="dark"
        onToggleTheme={vi.fn()}
      />,
    );
    expect(await axe(container)).toHaveNoViolations();
  });

  it("preserves keyboard activation of new-chat, files and chat-history actions", async () => {
    const onNewChat = vi.fn();
    const onOpenFiles = vi.fn();
    const onTool = vi.fn();
    render(
      <LeftRail
        memoryAllowed
        openTools={new Set()}
        onTool={onTool}
        onNewChat={onNewChat}
        onOpenFiles={onOpenFiles}
        onNewWorkbench={vi.fn()}
        chatCount={NO_LAUNCHED}
        workbenchCount={NO_LAUNCHED}
        theme="dark"
        onToggleTheme={vi.fn()}
      />,
    );
    const user = userEvent.setup();
    await user.tab();
    await user.keyboard("{Enter}");
    expect(onNewChat).toHaveBeenCalledOnce();
    await user.tab();
    expect(screen.getByRole("button", { name: "Coding Workbench" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Files" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onOpenFiles).toHaveBeenCalledOnce();
    expect(onTool).not.toHaveBeenCalled();
    await user.tab();
    expect(screen.getByRole("button", { name: "Chat History" })).toHaveFocus();
    await user.keyboard(" ");
    expect(onTool).toHaveBeenCalledWith("chatHistory");
  });

  it("groups the capped launchers, puts Files under them and the histories below", () => {
    renderRail();
    const newChat = screen.getByRole("button", { name: "New chat" });
    const workbench = screen.getByRole("button", { name: "Coding Workbench" });
    const files = screen.getByRole("button", { name: "Files" });
    expect(newChat.parentElement?.nextElementSibling).toContainElement(workbench);
    expect(newChat).toHaveAttribute("data-launcher", "chat");
    expect(workbench).toHaveAttribute("data-launcher", "coding");
    expect(workbench.parentElement?.parentElement?.nextElementSibling).toBe(files);
    expect(files).toHaveClass("rail-new");
    expect(files).not.toHaveAttribute("data-launcher");
    expect(files.nextElementSibling).toHaveClass("rail-div", "rail-div-launch");
    expect(files.nextElementSibling?.nextElementSibling).toContainElement(
      screen.getByRole("button", { name: "Chat History" }),
    );
  });

  it("keeps redundant diagnostic windows out of the normal navigation", () => {
    renderRail(new Set(["diagnostics"]));
    expect(screen.queryByRole("button", { name: "Diagnostics" })).not.toBeInTheDocument();
  });

  it("renders the left rail as a labeled navigation landmark", () => {
    renderRail();
    expect(
      screen.getByRole("navigation", { name: "Primary workspace navigation" }),
    ).toBeInTheDocument();
  });

  it.each([
    {
      title: "does not expose Plugins in the left rail while the product surface is hidden",
      name: "Plugins",
    },
    {
      title: "does not expose Search in the left rail while the product surface is hidden",
      name: "Search",
    },
    {
      title: "does not expose Project in the left rail while the product surface is hidden",
      name: "Project",
    },
    {
      title: "does not expose Automations in the left rail while the product surface is hidden",
      name: "Automations",
    },
    {
      title: "does not expose Keiko Mobile in the left rail while the product surface is hidden",
      name: "Keiko Mobile",
    },
    {
      title: "does not expose Relationships in the left rail while the product surface is hidden",
      name: "Relationships",
    },
    { title: "does not expose the Account user icon in the left rail", name: "Account" },
  ])("$title", ({ name }) => {
    renderRail();
    expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
  });

  it.each([
    {
      title: "renders Coding Workbench as a tool button (not a page-route link)",
      name: "Coding Workbench",
    },
    {
      title: "renders Local Knowledge as a tool button (not a page-route link)",
      name: "Knowledge Pods",
    },
  ])("$title", ({ name }) => {
    renderRail();
    expect(screen.getByRole("button", { name })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name })).not.toBeInTheDocument();
  });

  it.each([
    {
      title: "opens the Git window via onTool('governedGit') when clicked",
      name: "Git",
      tool: "governedGit",
    },
    {
      title: "opens the Local Knowledge window via onTool('localKnowledge') when clicked",
      name: "Knowledge Pods",
      tool: "localKnowledge",
    },
  ] as const)("$title", async ({ name, tool }) => {
    const onTool = vi.fn();
    const user = userEvent.setup();
    render(
      <LeftRail
        memoryAllowed
        openTools={new Set()}
        onTool={onTool}
        onNewChat={vi.fn()}
        onOpenFiles={vi.fn()}
        onNewWorkbench={vi.fn()}
        chatCount={NO_LAUNCHED}
        workbenchCount={NO_LAUNCHED}
        theme="dark"
        onToggleTheme={vi.fn()}
      />,
    );
    await user.click(screen.getByRole("button", { name }));
    expect(onTool).toHaveBeenCalledWith(tool);
  });

  it("offers no MemoriaViva button while memory is off", () => {
    render(
      <LeftRail
        memoryAllowed={false}
        openTools={new Set()}
        onTool={vi.fn()}
        onNewChat={vi.fn()}
        onOpenFiles={vi.fn()}
        onNewWorkbench={vi.fn()}
        chatCount={NO_LAUNCHED}
        workbenchCount={NO_LAUNCHED}
        theme="dark"
        onToggleTheme={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: "MemoriaViva" })).toBeNull();
    expect(screen.getByRole("button", { name: "Knowledge Pods" })).toBeInTheDocument();
  });

  it("uses the dedicated governed-coding Lift glyph at the 18px launcher size (#2694)", () => {
    renderRail();
    const button = screen.getByRole("button", { name: "Coding Workbench" });
    const icon = button.querySelector("svg");
    expect(icon).toHaveAttribute("width", "18");
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(icon?.querySelector('path[d*="M16.4 6.5"]')).toBeInTheDocument();
    expect(icon?.querySelector('path[d*="M13.5 5.5"]')).not.toBeInTheDocument();
  });

  it("marks the Git button pressed when its window is open", () => {
    renderRail(new Set(["governedGit"]));
    expect(screen.getByRole("button", { name: "Git" })).toHaveAttribute("aria-pressed", "true");
  });

  it("marks the Local Knowledge button pressed when its window is open", () => {
    renderRail(new Set(["localKnowledge"]));
    expect(screen.getByRole("button", { name: "Knowledge Pods" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  // Owner decision 2026-12-18 (#4846): the interface does not offer these three surfaces, even
  // when a window of that type is reported open.
  // renderRail passes memoryAllowed, so MemoriaViva is hidden here by the interface offer alone.
  it.each(["MemoriaViva", "Prompt Enhancer", "Quality Intelligence", "Figma Snapshot"])(
    "offers no %s button, even while its window is reported open",
    (name) => {
      renderRail(new Set(["memoria", "promptEnhancer", "quality", "figma"]));
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    },
  );
});

describe("LeftRail — aria-pressed on toggle buttons (WCAG 4.1.2)", () => {
  it("sets aria-pressed=false on tool buttons when the panel is closed", () => {
    renderRail(new Set());
    const chatHistoryBtn = screen.getByRole("button", { name: "Chat History" });
    expect(chatHistoryBtn).toHaveAttribute("aria-pressed", "false");
  });

  it("sets aria-pressed=true on tool buttons when the panel is open", () => {
    renderRail(new Set(["chatHistory"]));
    const chatHistoryBtn = screen.getByRole("button", { name: "Chat History" });
    expect(chatHistoryBtn).toHaveAttribute("aria-pressed", "true");
  });

  it("sets aria-pressed=false on the Settings button when settings panel is closed", () => {
    renderRail(new Set());
    const settingsBtn = screen.getByRole("button", { name: "Settings" });
    expect(settingsBtn).toHaveAttribute("aria-pressed", "false");
  });

  it("sets aria-pressed=true on the Settings button when settings panel is open", () => {
    renderRail(new Set(["settings"]));
    const settingsBtn = screen.getByRole("button", { name: "Settings" });
    expect(settingsBtn).toHaveAttribute("aria-pressed", "true");
  });
});

// SH-01 (WCAG 4.1.2) — theme-toggle button aria-pressed tracks the active theme.
describe("LeftRail — theme-toggle aria-pressed (SH-01)", () => {
  it("sets aria-pressed=true on the theme button when light theme is active", () => {
    render(
      <LeftRail
        memoryAllowed
        openTools={new Set()}
        onTool={vi.fn()}
        onNewChat={vi.fn()}
        onOpenFiles={vi.fn()}
        onNewWorkbench={vi.fn()}
        chatCount={NO_LAUNCHED}
        workbenchCount={NO_LAUNCHED}
        theme="light"
        onToggleTheme={vi.fn()}
      />,
    );
    // When light theme is active the button label is "Dark mode" (next action).
    expect(screen.getByRole("button", { name: "Dark mode" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("sets aria-pressed=false on the theme button when dark theme is active", () => {
    render(
      <LeftRail
        memoryAllowed
        openTools={new Set()}
        onTool={vi.fn()}
        onNewChat={vi.fn()}
        onOpenFiles={vi.fn()}
        onNewWorkbench={vi.fn()}
        chatCount={NO_LAUNCHED}
        workbenchCount={NO_LAUNCHED}
        theme="dark"
        onToggleTheme={vi.fn()}
      />,
    );
    // When dark theme is active the button label is "Light mode" (next action).
    expect(screen.getByRole("button", { name: "Light mode" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });
});

// Owner decision 2026-12-12: Chat and Coding Workbench are capped at the parallel-session limit;
// their launchers open one more per click and show how many are open.
describe("LeftRail — capped launchers", () => {
  function renderCounts(
    chat: number,
    coding: number,
    handlers: { readonly onNewChat?: () => void; readonly onNewWorkbench?: () => void } = {},
  ): ReturnType<typeof render> {
    return render(
      <LeftRail
        memoryAllowed
        openTools={new Set(coding > 0 ? ["coding"] : [])}
        onTool={vi.fn()}
        onNewChat={handlers.onNewChat ?? vi.fn()}
        onNewWorkbench={handlers.onNewWorkbench ?? vi.fn()}
        onOpenFiles={vi.fn()}
        chatCount={{ open: chat, limit: 5 }}
        workbenchCount={{ open: coding, limit: 5 }}
        theme="dark"
        onToggleTheme={vi.fn()}
      />,
    );
  }

  it("shows no badge and no count description while none is open", () => {
    renderCounts(0, 0);
    for (const name of ["New chat", "Coding Workbench"]) {
      const button = screen.getByRole("button", { name });
      expect(button).not.toHaveAttribute("aria-describedby");
      expect(button.textContent).toBe("");
      expect(button).toHaveAttribute("data-tip", name);
    }
  });

  it("names how many of the limit are open, keeping the button's own name", () => {
    renderCounts(1, 3);
    const chat = screen.getByRole("button", { name: "New chat" });
    const workbench = screen.getByRole("button", { name: "Coding Workbench" });
    expect(chat).toHaveAccessibleDescription("1 of 5 chats open");
    expect(workbench).toHaveAccessibleDescription("3 of 5 Coding Workbenches open");
    expect(workbench).toHaveAttribute("data-full", "false");
    expect(workbench).toHaveAttribute(
      "data-tip",
      "Coding Workbench · 3 of 5 Coding Workbenches open",
    );
    expect(
      workbench.parentElement?.querySelector('[aria-hidden="true"][data-full]')?.textContent,
    ).toBe("3");
    expect(workbench).not.toHaveAttribute("aria-pressed");
    // The badge and the description sit beside the button: text inside it would count as its visible
    // label and no longer match its accessible name (axe label-content-name-mismatch, WCAG 2.5.3).
    for (const button of [chat, workbench]) {
      expect(button.textContent).toBe("");
      const description = document.getElementById(button.getAttribute("aria-describedby") ?? "");
      expect(description).not.toBeNull();
      expect(button.contains(description)).toBe(false);
    }
  });

  it("marks a launcher full at the limit and says so", () => {
    renderCounts(5, 5);
    const chat = screen.getByRole("button", { name: "New chat" });
    expect(chat).toHaveAttribute("data-full", "true");
    expect(chat).toHaveAccessibleDescription("5 of 5 chats open. Limit reached");
    expect(
      chat.parentElement?.querySelector('[aria-hidden="true"][data-full="true"]')?.textContent,
    ).toBe("5");
  });

  it("opens one more Workbench per click and never toggles one closed", async () => {
    const onNewWorkbench = vi.fn();
    const user = userEvent.setup();
    renderCounts(0, 2, { onNewWorkbench });
    const workbench = screen.getByRole("button", { name: "Coding Workbench" });
    await user.click(workbench);
    await user.click(workbench);
    expect(onNewWorkbench).toHaveBeenCalledTimes(2);
  });

  it("keeps the counted launchers accessible in every state", async () => {
    for (const [chat, coding] of [
      [0, 0],
      [1, 1],
      [3, 3],
      [5, 5],
    ] as const) {
      const { container, unmount } = renderCounts(chat, coding);
      expect(await axe(container)).toHaveNoViolations();
      unmount();
    }
  });
});

describe("LeftRail — Knowledge Pods processing ring (knowledge-pods.html#mock-long-states)", () => {
  function catalogResponse(capsules: readonly Record<string, unknown>[]): Response {
    return new Response(JSON.stringify({ capsules, capsuleSets: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  async function renderWith(capsules: readonly Record<string, unknown>[]): Promise<void> {
    clearKnowledgeCatalogCacheForTests();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) =>
        String(input).includes("capsule-sets")
          ? new Response(JSON.stringify({ capsuleSets: [] }), { status: 200 })
          : catalogResponse(capsules),
      ),
    );
    renderRail();
    await Promise.resolve();
  }

  const pod = {
    id: "cap-1",
    displayName: "Annual reports",
    sourceCount: 1,
    updatedAt: 1,
  };
  const running = {
    status: "running",
    startedAt: 1,
    totalDocuments: 4,
    processedDocuments: 1,
    failedDocuments: 0,
    skippedDocuments: 0,
    resumableDocuments: 0,
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    clearKnowledgeCatalogCacheForTests();
  });

  it("shows the ring and names it while a pod is processed", async () => {
    await renderWith([{ ...pod, lifecycleState: "indexing", latestRun: running }]);
    expect(
      await screen.findByRole("button", { name: "Knowledge Pods, processing" }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("rail-ring")).toBeInTheDocument();
  });

  it("shows no ring when no pod is processed, nor for a run Keiko stopped by being closed", async () => {
    await renderWith([
      { ...pod, lifecycleState: "ready" },
      {
        ...pod,
        id: "cap-2",
        lifecycleState: "indexing",
        latestRun: { ...running, resumeJobId: "job-1" },
      },
    ]);
    await waitFor(() => {
      expect(vi.mocked(fetch)).toHaveBeenCalled();
    });
    expect(screen.getByRole("button", { name: "Knowledge Pods" })).toBeInTheDocument();
    expect(screen.queryByTestId("rail-ring")).not.toBeInTheDocument();
  });
});

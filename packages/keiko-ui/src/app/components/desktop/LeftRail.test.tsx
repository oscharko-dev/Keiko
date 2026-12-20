// Issue #189 — tests for the LeftRail navigation controls.
// Verifies that visible features render as Workspace tool buttons and hidden/unreleased
// surfaces stay out of the rail.
// Epic #518 — also verifies aria-pressed state on toggle buttons (WCAG 4.1.2).

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";
import { LeftRail } from "./LeftRail";

const NO_LAUNCHED = { open: 0, limit: 5 } as const;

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
      title: "renders MemoriaViva as a tool button instead of a page-route link",
      name: "MemoriaViva",
    },
    {
      title: "renders Quality Intelligence as a tool button (not a page-route link)",
      name: "Quality Intelligence",
    },
    {
      title: "renders Coding Workbench as a tool button (not a page-route link)",
      name: "Coding Workbench",
    },
    {
      title: "renders Local Knowledge as a tool button (not a page-route link)",
      name: "Local Knowledge",
    },
    {
      title: "renders Figma Snapshot as a tool button (not a page-route link)",
      name: "Figma Snapshot",
    },
  ])("$title", ({ name }) => {
    renderRail();
    expect(screen.getByRole("button", { name })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name })).not.toBeInTheDocument();
  });

  it.each([
    {
      title: "opens the MemoriaViva window via onTool('memoria') when clicked",
      name: "MemoriaViva",
      tool: "memoria",
    },
    {
      title: "opens the Quality Intelligence hub via onTool('quality') when clicked",
      name: "Quality Intelligence",
      tool: "quality",
    },
    {
      title: "opens the Git window via onTool('governedGit') when clicked",
      name: "Git",
      tool: "governedGit",
    },
    {
      title: "opens the Local Knowledge window via onTool('localKnowledge') when clicked",
      name: "Local Knowledge",
      tool: "localKnowledge",
    },
    {
      title: "opens the Figma Snapshot manager via onTool('figma') when clicked",
      name: "Figma Snapshot",
      tool: "figma",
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
    expect(screen.getByRole("button", { name: "Quality Intelligence" })).toBeInTheDocument();
  });

  it("marks the MemoriaViva button pressed when its window is open", () => {
    renderRail(new Set(["memoria"]));
    expect(screen.getByRole("button", { name: "MemoriaViva" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("marks the Quality Intelligence button pressed when its window is open", () => {
    renderRail(new Set(["quality"]));
    expect(screen.getByRole("button", { name: "Quality Intelligence" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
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
    expect(screen.getByRole("button", { name: "Local Knowledge" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("marks the Figma Snapshot button pressed when its window is open", () => {
    renderRail(new Set(["figma"]));
    expect(screen.getByRole("button", { name: "Figma Snapshot" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });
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
    // The guide points at this control by this id (#4710).
    expect(settingsBtn).toHaveAttribute("data-help-target", "rail.settings");
    expect(screen.getByRole("button", { name: "Coding History" })).toHaveAttribute(
      "data-help-target",
      "rail.codingHistory",
    );
    // No other rail button is a target, so a guide never marks the wrong one.
    expect(document.querySelectorAll("[data-help-target]")).toHaveLength(2);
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

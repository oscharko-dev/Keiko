// Tests for the workspace Footer.
//
// The footer keeps the centered installed version and window palette separate from diagnostics.

import type { ComponentProps, ReactNode } from "react";
import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  useReportWorkbenchAttention,
  useWorkbenchAttentionRegistry,
  WsContext,
} from "./context/WsContext";
import {
  CodingWorkbenchSlotScope,
  useWorkbenchWindowId,
} from "./widgets/coding-workbench/CodingWorkbenchSlotScope";
import { Footer } from "./Footer";
import { I18nProvider } from "@/lib/i18n";
import type { AppWindow } from "./windows/types";
function footerWindow(patch: Partial<AppWindow> & Pick<AppWindow, "id" | "type">): AppWindow {
  return {
    x: 40,
    y: 40,
    w: 320,
    h: 260,
    z: 1,
    cfg: {},
    max: false,
    zoom: 1,
    ...patch,
  };
}

function WaitingDecision(): null {
  useReportWorkbenchAttention(true, "A Workbench needs your attention", useWorkbenchWindowId());
  return null;
}

function WorkbenchWindows({
  waiting,
  select,
}: {
  readonly waiting: boolean;
  readonly select: (id: string) => void;
}): ReactNode {
  const { waitingWorkbenches, registerWorkbenchAttention } = useWorkbenchAttentionRegistry();
  return (
    <WsContext.Provider value={{ active: null, winCount: 2, registerWorkbenchAttention }}>
      <CodingWorkbenchSlotScope slot={0} windowId="waiting">
        {waiting ? <WaitingDecision /> : null}
      </CodingWorkbenchSlotScope>
      <Footer
        backendHealth={{ state: "loaded", health: { status: "ok", version: "0.2.0-test" } }}
        winCount={2}
        windows={[
          footerWindow({ id: "busy", type: "coding", cfg: { workbenchSlot: 1 }, z: 2 }),
          footerWindow({ id: "waiting", type: "coding", minimized: true }),
        ]}
        waitingWorkbenches={waitingWorkbenches}
        windowPaletteOpen
        onToggleWindowPalette={vi.fn()}
        onSelectWindow={select}
        onCloseWindowPalette={vi.fn()}
      />
    </WsContext.Provider>
  );
}

function renderFooter(
  patch: Partial<ComponentProps<typeof Footer>> = {},
): ReturnType<typeof render> {
  return render(
    <I18nProvider>
      <Footer
        backendHealth={{ state: "loaded", health: { status: "ok", version: "0.2.0-test" } }}
        winCount={0}
        windows={[]}
        windowPaletteOpen={false}
        onToggleWindowPalette={vi.fn()}
        onSelectWindow={vi.fn()}
        onCloseWindowPalette={vi.fn()}
        {...patch}
      />
    </I18nProvider>,
  );
}

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  window.localStorage.removeItem("keiko.locale");
});

describe("Footer — window status trigger", () => {
  it.each([
    {
      reason: "vault-migration-failed",
      explanation: "Memory is unavailable until its local vault is repaired.",
    },
    { reason: "vault-unreadable", explanation: "The saved Memory vault could not be opened." },
  ] as const)(
    "shows withheld Memory and its $reason cause independently of a healthy server",
    ({ reason, explanation }) => {
      renderFooter({
        backendHealth: {
          state: "loaded",
          health: {
            status: "ok",
            version: "1.2.3",
            memory: { readiness: "withheld", reason },
          },
        },
      });
      expect(screen.getByText("Memory unavailable")).toHaveAttribute(
        "title",
        expect.stringContaining(explanation),
      );
    },
  );
  it("keeps diagnostic counts and report actions out of the centered footer", () => {
    renderFooter({
      winCount: 3,
      backendHealth: {
        state: "loaded",
        health: {
          status: "ok",
          version: "1.2.3",
          diagnostics: {
            readiness: "ready",
            reasons: [],
            writer: "production-file",
            lostEvents: 0,
            retainedDiagnosticCount: 32,
            diagnosticCapacity: 32,
          },
        },
      },
    });
    expect(screen.getByText("Keiko | 1.2.3")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create error report" })).not.toBeInTheDocument();
    expect(screen.queryByText(/stored diagnostic cases/u)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "3 windows" })).toBeInTheDocument();
  });

  it("renders the version from the shell's shared health snapshot", () => {
    renderFooter({
      backendHealth: { state: "loaded", health: { status: "ok", version: "0.2.0-beta.5" } },
    });
    expect(screen.getByText("Keiko | 0.2.0-beta.5")).toBeInTheDocument();
  });

  it.each([
    ["loading", "Keiko | version loading"],
    ["unavailable", "Keiko | version unavailable"],
  ] as const)("keeps the footer present while health is %s", (state, text) => {
    renderFooter({ backendHealth: { state } });
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it("renders the workflow-readiness indicator showing the active window count", () => {
    renderFooter({ winCount: 3 });
    expect(screen.getByText(/3 windows/)).toBeInTheDocument();
  });

  it("singularises the window-count indicator when a single window is open", () => {
    renderFooter({ winCount: 1, windows: [footerWindow({ id: "files-1", type: "files" })] });
    expect(screen.getByText(/1 window\b/)).toBeInTheDocument();
  });

  it("exposes the window-count indicator as a palette trigger", async () => {
    const user = userEvent.setup();
    const onToggleWindowPalette = vi.fn();
    renderFooter({
      winCount: 2,
      windows: [
        footerWindow({ id: "files-1", type: "files", cfg: { root: "/repo" }, z: 1 }),
        footerWindow({ id: "chat-1", type: "chat", cfg: { title: "Sprint triage" }, z: 2 }),
      ],
      onToggleWindowPalette,
    });

    await user.click(screen.getByRole("button", { name: /2 windows/ }));

    expect(onToggleWindowPalette).toHaveBeenCalledTimes(1);
  });

  it("does not attach a tooltip to the self-explanatory window-count trigger", () => {
    renderFooter({ winCount: 1, windows: [footerWindow({ id: "files-1", type: "files" })] });

    const trigger = screen.getByRole("button", { name: /1 window/ });
    expect(trigger).not.toHaveAttribute("data-tip");
    expect(trigger).not.toHaveClass("ui-tip");
  });

  it("renders open and minimized windows in the footer palette", () => {
    renderFooter({
      winCount: 2,
      windowPaletteOpen: true,
      windows: [
        footerWindow({ id: "files-1", type: "files", cfg: { root: "/repo" }, z: 1 }),
        footerWindow({
          id: "chat-1",
          type: "chat",
          cfg: { title: "Sprint triage" },
          minimized: true,
          z: 2,
        }),
      ],
    });

    expect(screen.getByRole("region", { name: "Open windows" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Restore Chat window - Sprint triage" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Focus Files window - /repo" })).toBeInTheDocument();
    expect(screen.getByText("Minimized")).toBeInTheDocument();
  });

  // Issue #2723 — windowStateLabel's third state (maximized/fullscreen), alongside the already
  // covered minimized and visible states above.
  it("labels a maximized window as Fullscreen in the footer palette", () => {
    renderFooter({
      winCount: 1,
      windowPaletteOpen: true,
      windows: [footerWindow({ id: "files-1", type: "files", cfg: { root: "/repo" }, max: true })],
    });

    expect(screen.getByText("Fullscreen")).toBeInTheDocument();
  });

  it("routes attention to the waiting Workbench even when another Workbench is in front", async () => {
    const user = userEvent.setup();
    const select = vi.fn();
    const view = render(
      <I18nProvider>
        <WorkbenchWindows waiting select={select} />
      </I18nProvider>,
    );
    const trigger = screen.getByRole("button", { name: "2 windows" });
    expect(trigger).toHaveAccessibleDescription("A Workbench needs your attention");
    const card = screen.getByRole("button", {
      name: /Restore Coding Workbench window.*needs your attention/,
    });
    expect(card).toHaveTextContent("A Workbench needs your attention");
    expect(screen.getByRole("button", { name: /Coding Workbench 2 window/ })).not.toHaveTextContent(
      "needs your attention",
    );
    await user.click(card);
    expect(select).toHaveBeenCalledExactlyOnceWith("waiting");
    view.rerender(
      <I18nProvider>
        <WorkbenchWindows waiting={false} select={select} />
      </I18nProvider>,
    );
    expect(screen.queryByText("A Workbench needs your attention")).toBeNull();
    expect(card).toHaveAccessibleName("Restore Coding Workbench window");
    expect(trigger).not.toHaveAttribute("aria-describedby");
  });

  it("selects a window from the footer palette", async () => {
    const user = userEvent.setup();
    const onSelectWindow = vi.fn();
    renderFooter({
      winCount: 1,
      windowPaletteOpen: true,
      windows: [
        footerWindow({ id: "files-1", type: "files", cfg: { root: "/repo" }, minimized: true }),
      ],
      onSelectWindow,
    });

    await user.click(screen.getByRole("button", { name: "Restore Files window - /repo" }));

    expect(onSelectWindow).toHaveBeenCalledWith("files-1");
  });

  it("uses a single semantic footer landmark", () => {
    const { container } = renderFooter();
    const footers = container.querySelectorAll("footer");
    expect(footers).toHaveLength(1);
  });

  it("can receive keyboard focus as the shell status surface", async () => {
    const user = userEvent.setup();
    renderFooter();
    const footer = screen.getByRole("contentinfo", { name: "Workspace status" });
    await user.tab();
    expect(footer).not.toHaveFocus();
    footer.focus();
    expect(footer).toHaveFocus();
  });

  // SH-02 (WCAG 2.4.3) — the footer is a programmatic jump-to-region target (Alt+S);
  // tabIndex={-1} keeps it out of natural tab order while still accepting .focus() calls.
  it("has tabIndex=-1 so it is a programmatic focus target but not a natural tab stop", () => {
    renderFooter();
    const footer = screen.getByRole("contentinfo", { name: "Workspace status" });
    expect(footer).toHaveAttribute("tabindex", "-1");
  });

  // GEN-UI-FOCUS-011 (WCAG 2.4.3) — the open-windows palette is a self-managed keyboard surface: it
  // moves focus into itself on open and restores focus to the trigger when Escape dismisses it.
  describe("open-windows palette focus management", () => {
    function ControlledFooter(props: Partial<ComponentProps<typeof Footer>> = {}): ReactNode {
      const [open, setOpen] = useState(false);
      return (
        <Footer
          backendHealth={{ state: "loaded", health: { status: "ok", version: "0.2.0-test" } }}
          winCount={1}
          windows={[footerWindow({ id: "files-1", type: "files", cfg: { root: "/repo" } })]}
          windowPaletteOpen={open}
          onToggleWindowPalette={() => setOpen((value) => !value)}
          onSelectWindow={vi.fn()}
          onCloseWindowPalette={() => setOpen(false)}
          {...props}
        />
      );
    }

    it("moves focus into the palette when it opens", async () => {
      const user = userEvent.setup();
      render(<ControlledFooter />);

      await user.click(screen.getByRole("button", { name: /1 window/ }));

      const card = screen.getByRole("button", { name: "Focus Files window - /repo" });
      expect(card).toHaveFocus();
    });

    it("returns focus to the trigger when Escape closes the palette", async () => {
      const user = userEvent.setup();
      render(<ControlledFooter />);

      const trigger = screen.getByRole("button", { name: /1 window/ });
      await user.click(trigger);
      // Focus is inside the palette after opening.
      expect(screen.getByRole("button", { name: "Focus Files window - /repo" })).toHaveFocus();

      await user.keyboard("{Escape}");

      expect(
        screen.queryByRole("button", { name: "Focus Files window - /repo" }),
      ).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
    });
  });
});

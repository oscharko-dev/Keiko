import { act, fireEvent, render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState, type ReactElement } from "react";
import { I18nProvider } from "@/lib/i18n";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticMeta,
} from "@/lib/client-diagnostics";
import type { AppWindow } from "./windows/types";
import type { WindowType } from "./windows/WindowsRegistry";
import {
  useWindowTypeLimitNotice,
  type WindowTypeLimitNoticeApi,
  type WindowTypeLimitNoticeState,
} from "./WindowTypeLimitNotice";
import { WindowTypeLimitNotice } from "./WindowTypeLimitNoticeView";

function win(type: WindowType, id: string, cfg: AppWindow["cfg"] = {}): AppWindow {
  return { id, type, x: 0, y: 0, w: 10, h: 10, z: 1, cfg, max: false };
}

const FIVE_CHATS = [
  win("chat", "chat-a", { title: "Quarterly report" }),
  win("chat", "chat-b", { title: "Release notes" }),
  win("chat", "chat-c"),
  win("chat", "chat-d", { title: "Onboarding" }),
  win("chat", "chat-e", { title: "Budget" }),
];

interface Harness {
  readonly state: () => WindowTypeLimitNoticeState;
  readonly api: { readonly [K in keyof WindowTypeLimitNoticeApi]: ReturnType<typeof vi.fn> };
  readonly container: HTMLElement;
}

function renderNotice(
  initial: readonly AppWindow[] = FIVE_CHATS,
  closeHeld = false,
): Harness & { readonly finishClose: (id: string, closed?: boolean) => Promise<void> } {
  let latest: WindowTypeLimitNoticeState | null = null;
  let removeWindow: ((id: string) => void) | null = null;
  const heldCloses = new Map<string, (closed: boolean) => void>();
  const api = { add: vi.fn(() => "chat-new"), closeSettled: vi.fn(), restore: vi.fn() };
  function Host(): ReactElement {
    const [wins, setWins] = useState<readonly AppWindow[]>(initial);
    removeWindow = (id): void => {
      setWins((current) => current.filter((candidate) => candidate.id !== id));
    };
    const workspaceApi: WindowTypeLimitNoticeApi = {
      add: api.add,
      restore: api.restore,
      closeSettled: (id) => {
        api.closeSettled(id);
        // A held close (a draft or a connection teardown) settles later, through finishClose.
        if (closeHeld) return new Promise((resolve) => heldCloses.set(id, resolve));
        removeWindow?.(id);
        return Promise.resolve(true);
      },
    };
    const state = useWindowTypeLimitNotice(workspaceApi, wins);
    latest = state;
    return (
      <>
        <button type="button">Elsewhere</button>
        <WindowTypeLimitNotice state={state} wins={wins} />
      </>
    );
  }
  const view = render(
    <I18nProvider>
      <Host />
    </I18nProvider>,
  );
  return {
    state: (): WindowTypeLimitNoticeState => {
      if (latest === null) throw new Error("notice not rendered");
      return latest;
    },
    api,
    container: view.container,
    finishClose: async (id, closed = true): Promise<void> => {
      await act(async () => {
        if (closed) removeWindow?.(id);
        heldCloses.get(id)?.(closed);
        await Promise.resolve();
      });
    },
  };
}

const diagnostics: { readonly message: string; readonly meta?: ClientDiagnosticMeta }[] = [];

beforeEach(() => {
  diagnostics.length = 0;
  setClientDiagnosticWriter((message, meta) => {
    diagnostics.push(meta === undefined ? { message } : { message, meta });
  });
});

afterEach(() => {
  resetClientDiagnosticWriter();
  vi.restoreAllMocks();
});

function stageReports(): readonly NonNullable<ClientDiagnosticMeta["stageReport"]>[] {
  return diagnostics.flatMap((entry) =>
    entry.meta?.stageReport === undefined ? [] : [entry.meta.stageReport],
  );
}

describe("WindowTypeLimitNotice", () => {
  it("renders nothing until a limit is reached", () => {
    renderNotice();
    expect(screen.queryByTestId("window-type-limit-notice")).toBeNull();
    expect(stageReports()).toEqual([]);
  });

  it("explains the chat limit, lists the open chats and moves focus to the first action", async () => {
    const h = renderNotice();
    act(() => h.state().report("chat", 5, { newChatRequestId: "n1" }));

    const notice = screen.getByRole("alert");
    expect(notice).toHaveAccessibleName("5 chats are open");
    expect(notice).toHaveAccessibleDescription(/up to 5 chats open at the same time/u);
    expect(screen.getAllByRole("listitem")).toHaveLength(5);
    expect(screen.getByRole("button", { name: "Show Quarterly report" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Show Chat 3" })).toBeInTheDocument();
    expect(
      screen.getAllByRole("button", { name: /^Close .* and open the new chat$/u }),
    ).toHaveLength(5);
    expect(await axe(h.container)).toHaveNoViolations();
    expect(stageReports()).toEqual([{ stage: "chat window limit", phase: "started", ordinal: 1 }]);
  });

  it("shows a chosen chat and records the deferral without content", () => {
    const h = renderNotice();
    act(() => h.state().report("chat", 5));

    fireEvent.click(screen.getByRole("button", { name: "Show Release notes" }));

    expect(h.api.restore).toHaveBeenCalledExactlyOnceWith("chat-b");
    expect(screen.queryByRole("alert")).toBeNull();
    const settled = stageReports().at(-1);
    expect(settled).toMatchObject({
      stage: "chat window limit",
      phase: "settled",
      ordinal: 1,
      navigationOutcome: "deferred",
    });
    expect(JSON.stringify(diagnostics)).not.toContain("Release notes");
  });

  it("closes the chosen chat, then opens the refused chat exactly as it was requested", () => {
    const h = renderNotice();
    const cfg = { newChatRequestId: "n1", title: "Draft" };
    act(() => h.state().report("chat", 5, cfg));

    fireEvent.click(screen.getByRole("button", { name: "Close Budget and open the new chat" }));

    expect(h.api.closeSettled).toHaveBeenCalledExactlyOnceWith("chat-e");
    expect(h.api.add).toHaveBeenCalledExactlyOnceWith("chat", cfg);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(stageReports().at(-1)).toMatchObject({ phase: "settled", navigationOutcome: "applied" });
  });

  // Codex review of #4681: a close the window held back used to open the refused chat after the
  // person had already dismissed the notice.
  it("opens nothing when a held close lands after the notice was dismissed or replaced", async () => {
    const h = renderNotice(FIVE_CHATS, true);
    act(() => h.state().report("chat", 5));
    fireEvent.click(screen.getByRole("button", { name: "Close Budget and open the new chat" }));
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    await h.finishClose("chat-e");
    expect(h.api.add).not.toHaveBeenCalled();

    act(() => h.state().report("chat", 5));
    fireEvent.click(
      screen.getByRole("button", { name: "Close Release notes and open the new chat" }),
    );
    act(() => h.state().report("chat", 5));
    await h.finishClose("chat-b");
    expect(h.api.add).not.toHaveBeenCalled();
    expect(
      stageReports().map((report) =>
        report.phase === "settled" ? report.navigationOutcome : report.phase,
      ),
    ).toEqual(["started", "cancelled", "started", "dropped", "started"]);
  });

  // Codex review of #4681: a refused close (the person kept the chat's draft) used to leave the
  // replacement armed, so a later ordinary close of that chat still opened the refused one.
  it("keeps the notice open after a refused close, and a later close of that chat opens nothing", async () => {
    const h = renderNotice(FIVE_CHATS, true);
    act(() => h.state().report("chat", 5));
    fireEvent.click(screen.getByRole("button", { name: "Close Budget and open the new chat" }));

    await h.finishClose("chat-e", false);

    expect(screen.getByRole("alert")).toBeVisible();
    expect(h.api.add).not.toHaveBeenCalled();
    await h.finishClose("chat-e");
    expect(h.api.add).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Close Release notes and open the new chat" }),
    );
    await h.finishClose("chat-b");
    expect(h.api.add).toHaveBeenCalledOnce();
    expect(stageReports().at(-1)).toMatchObject({ phase: "settled", navigationOutcome: "applied" });
  });

  // Codex review of #4681: a layout restored after the limit was lowered keeps all its chats. The
  // notice used to name the limit as the open count and offer a one-click replacement that could
  // not free a slot.
  it("counts the open chats of a restored over-limit layout and says how many must close", async () => {
    const h = renderNotice();
    act(() => h.state().report("chat", 2));

    const notice = screen.getByRole("alert");
    expect(notice).toHaveAccessibleName("5 chats are open");
    expect(notice).toHaveAccessibleDescription(/up to 2 chats open .* Close 4 of them/u);
    expect(screen.queryByRole("button", { name: /and open the new chat$/u })).toBeNull();
    expect(screen.getAllByRole("button", { name: /^Show /u })).toHaveLength(5);
    expect(await axe(h.container)).toHaveNoViolations();
  });

  it("offers the replacement again once one close frees a slot", () => {
    const h = renderNotice(FIVE_CHATS.slice(0, 2));
    act(() => h.state().report("chat", 2));

    expect(screen.getByRole("alert")).toHaveAccessibleName("2 chats are open");
    expect(screen.getAllByRole("button", { name: /and open the new chat$/u })).toHaveLength(2);
  });

  it("counts the chats still open when one closed elsewhere, in the singular too", async () => {
    const h = renderNotice(FIVE_CHATS, true);
    act(() => h.state().report("chat", 5));
    await h.finishClose("chat-a");
    expect(screen.getByRole("alert")).toHaveAccessibleName("4 chats are open");

    act(() => h.state().report("chat", 1));
    for (const id of ["chat-b", "chat-c", "chat-d"]) await h.finishClose(id);
    expect(screen.getByRole("alert")).toHaveAccessibleName("1 chat is open");
  });

  // Codex review of #4681: a second press during a held close asked the workspace to close again,
  // and its refusal ("already closing") cleared the first replacement, so nothing opened.
  it("keeps exactly one replacement in flight when the person presses twice", async () => {
    const h = renderNotice(FIVE_CHATS, true);
    act(() => h.state().report("chat", 5));
    const budget = screen.getByRole("button", { name: "Close Budget and open the new chat" });

    budget.focus();
    fireEvent.click(budget);
    fireEvent.click(budget);
    fireEvent.click(
      screen.getByRole("button", { name: "Close Release notes and open the new chat" }),
    );

    expect(h.api.closeSettled).toHaveBeenCalledExactlyOnceWith("chat-e");
    for (const button of screen.getAllByRole("button", { name: /and open the new chat$/u })) {
      expect(button).toHaveAttribute("aria-disabled", "true");
    }
    expect(budget).toHaveFocus();
    await h.finishClose("chat-e");
    expect(h.api.add).toHaveBeenCalledOnce();
    expect(stageReports().at(-1)).toMatchObject({ phase: "settled", navigationOutcome: "applied" });
  });

  it("offers the replacement again after a refused close", async () => {
    const h = renderNotice(FIVE_CHATS, true);
    act(() => h.state().report("chat", 5));
    fireEvent.click(screen.getByRole("button", { name: "Close Budget and open the new chat" }));
    await h.finishClose("chat-e", false);

    for (const button of screen.getAllByRole("button", { name: /and open the new chat$/u })) {
      expect(button).toHaveAttribute("aria-disabled", "false");
    }
  });

  it("records a failed reopen when the slot was taken again before the chat could open", () => {
    const h = renderNotice();
    h.api.add.mockReturnValue(null as unknown as string);
    act(() => h.state().report("chat", 5));

    fireEvent.click(screen.getByRole("button", { name: "Close Budget and open the new chat" }));

    expect(stageReports().at(-1)).toMatchObject({ phase: "settled", navigationOutcome: "failed" });
  });

  it("dismisses with Escape and with Not now, recording a cancellation", () => {
    const h = renderNotice();
    act(() => h.state().report("chat", 5));
    fireEvent.keyDown(screen.getByRole("button", { name: "Show Quarterly report" }), {
      key: "Escape",
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(stageReports().at(-1)).toMatchObject({ navigationOutcome: "cancelled", ordinal: 1 });

    act(() => h.state().report("chat", 5));
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(stageReports().at(-1)).toMatchObject({ navigationOutcome: "cancelled", ordinal: 2 });
  });

  it("returns focus to where the person was once dismissed", () => {
    const h = renderNotice();
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();
    act(() => h.state().report("chat", 5));
    expect(screen.getByRole("button", { name: "Show Quarterly report" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(elsewhere).toHaveFocus();
  });

  it("drops an unresolved refusal when the next one arrives", () => {
    const h = renderNotice();
    act(() => h.state().report("chat", 5));
    act(() => h.state().report("chat", 5));
    expect(stageReports().map((report) => [report.phase, report.ordinal])).toEqual([
      ["started", 1],
      ["settled", 1],
      ["started", 2],
    ]);
    expect(stageReports()[1]).toMatchObject({ navigationOutcome: "dropped" });
  });

  it("offers only Show for Coding Workbenches, because closing one may end a running task", async () => {
    const h = renderNotice([
      win("coding", "coding"),
      win("coding", "coding-slot-1", { workbenchSlot: 1 }),
      win("chat", "chat-a"),
    ]);
    act(() => h.state().report("coding", 2));

    expect(screen.getByRole("alert")).toHaveAccessibleName("2 Coding Workbenches are open");
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /open the new chat/u })).toBeNull();
    // Each Workbench is named as its window is: the first plainly, every further one by number.
    expect(screen.getByRole("button", { name: "Show Coding Workbench" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Show Coding Workbench 2" })).toBeVisible();
    expect(await axe(h.container)).toHaveNoViolations();
    expect(stageReports()[0]).toMatchObject({ stage: "workbench window limit" });
  });

  it("ignores window types without a parallel-session limit", () => {
    const h = renderNotice();
    act(() => h.state().report("files", 5));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(stageReports()).toEqual([]);
  });
});

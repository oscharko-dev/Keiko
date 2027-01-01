import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, I18N_STORAGE_KEY, loadLocaleMessages } from "@/lib/i18n";
import {
  loadOptionalWidgetMessages,
  resetLoadedOptionalWidgetMessages,
} from "@/lib/optional-widget-i18n";
import { EditorShellActionsProvider } from "./EditorShellActionsContext";
import { DamagedDataNotice } from "./DamagedDataNotice";
import { HEALTH_POLL_INTERVAL_MS } from "./hooks/useBackendHealth";

const reported = vi.hoisted(() => vi.fn());
vi.mock("@/lib/client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  reportClientDiagnostic: reported,
}));

const EARLY = {
  store: "chats",
  at: "2026-12-30T08:41:02.003Z",
  path: "/data/ui/keiko-ui.db.corrupt.2026-12-30T08-41-02-003Z",
};
const LATE = {
  store: "chats",
  at: "2026-12-31T08:41:02.003Z",
  path: "/data/ui/keiko-ui.db.corrupt.2026-12-31T08-41-02-003Z",
};
const MEMORY = {
  store: "memory",
  at: "2026-12-29T08:41:02.003Z",
  path: "/data/memory/keiko-memory.db.corrupt.2026-12-29T08-41-02-003Z",
};

const request = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

function answer(files: unknown): Promise<Response> {
  return Promise.resolve(Response.json({ files }));
}

function show(): ReturnType<typeof render> {
  return render(
    <I18nProvider>
      <DamagedDataNotice />
    </I18nProvider>,
  );
}

/** Without the lifecycle lines of a shown message, which ride the same channel. */
function failures(): unknown[] {
  return reported.mock.calls.filter(([message]) =>
    String(message).includes("damaged data message:"),
  );
}

function closes(): unknown[] {
  return request.mock.calls
    .filter(([, init]) => init?.method === "PUT")
    .map(([, init]) => JSON.parse(typeof init?.body === "string" ? init.body : "null") as unknown);
}

beforeEach(() => {
  vi.stubGlobal("fetch", request);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  request.mockReset();
  reported.mockReset();
  localStorage.clear();
  resetLoadedOptionalWidgetMessages();
});

describe("DamagedDataNotice", () => {
  it("says nothing while nothing was damaged", async () => {
    request.mockImplementation(() => answer([]));
    const { container } = show();
    await waitFor(() => {
      expect(request).toHaveBeenCalledOnce();
    });
    expect(container).toBeEmptyDOMElement();
  });

  it("says what happened, when, where every original lies and what to do next", async () => {
    request.mockImplementation(() => answer([LATE, EARLY, MEMORY]));
    const { container } = show();
    const chats = await screen.findByRole("region", {
      name: "Your chats and projects could not be read",
    });
    expect(chats).toHaveAttribute("data-tone", "danger");
    expect(chats).toHaveTextContent(/damaged on Dec 31, 2026/u);
    expect(chats).toHaveTextContent("Nothing was deleted, the originals are here:");
    expect(chats).toHaveTextContent(LATE.path);
    expect(chats).toHaveTextContent(EARLY.path);
    expect(chats).toHaveTextContent(/If you have a backup .* end Keiko, restore it/u);
    expect(within(chats).getByRole("button", { name: "Create error report" })).toBeVisible();
    expect(within(chats).getByRole("button", { name: "Copy location" })).toBeVisible();
    const memory = screen.getByRole("region", { name: "Your memories could not be read" });
    expect(memory).toHaveTextContent("the original is here:");
    expect(screen.getAllByRole("region")).toHaveLength(2);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("speaks German to a German Keiko", async () => {
    localStorage.setItem(I18N_STORAGE_KEY, "de");
    await loadLocaleMessages("de");
    await loadOptionalWidgetMessages("de");
    request.mockImplementation(() => answer([{ ...LATE, store: "knowledge" }]));
    show();
    const message = await screen.findByRole("region", {
      name: "Deine Knowledge Pods waren nicht lesbar",
    });
    expect(message).toHaveTextContent("Gelöscht wurde nichts, das Original liegt hier:");
    expect(message).toHaveTextContent(/Wenn du eine Sicherung/u);
  });

  it("explains how to change the editor settings again and names the saved original", async () => {
    const file = {
      ...LATE,
      store: "editor",
      path: "/data/ui/editor-settings-user.json.corrupt.2026-12-31T08-41-02-003Z",
    };
    request.mockImplementation(() => answer([file]));
    const openEditorSettings = vi.fn();
    render(
      <I18nProvider>
        <EditorShellActionsProvider value={{ openEditorSettings, openCommands: vi.fn() }}>
          <DamagedDataNotice />
        </EditorShellActionsProvider>
      </I18nProvider>,
    );
    const message = await screen.findByRole("region", { name: /Editor · Settings/u });
    expect(message).toHaveTextContent("file damaged");
    expect(message).toHaveTextContent(file.path);
    fireEvent.click(within(message).getByRole("button", { name: "Open Editor settings" }));
    expect(openEditorSettings).toHaveBeenCalledTimes(1);
  });

  it("closes one message at once, for the file it showed, and leaves the others", async () => {
    request.mockImplementation(() => answer([LATE, EARLY, MEMORY]));
    show();
    const chats = await screen.findByRole("region", { name: /chats and projects/u });
    fireEvent.click(within(chats).getByRole("button", { name: "Close message" }));
    expect(screen.getAllByRole("region")).toHaveLength(1);
    expect(screen.getByRole("region", { name: /memories/u })).toBeVisible();
    await waitFor(() => {
      expect(closes()).toEqual([{ store: "chats", through: LATE.at }]);
    });
  });

  it("reports a close Keiko could not remember, and shows damage found later", async () => {
    vi.useFakeTimers();
    let files = [EARLY];
    request.mockImplementation((_url, init) =>
      init?.method === "PUT" ? Promise.reject(new TypeError("offline")) : answer(files),
    );
    show();
    // An answer is read by real I/O, which fake timers do not advance: wait for what it changes.
    await vi.waitFor(() => screen.getByRole("button", { name: "Close message" }));
    fireEvent.click(screen.getByRole("button", { name: "Close message" }));
    await vi.waitFor(() => expect(failures()).toHaveLength(1));
    expect(JSON.stringify(reported.mock.calls)).not.toContain("/data/ui");
    expect(screen.queryByRole("region")).toBeNull();
    files = [LATE, EARLY];
    await act(() => vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
    await vi.waitFor(() => expect(screen.getByRole("region")).toHaveTextContent(LATE.path));
    expect(screen.getByRole("region")).not.toHaveTextContent(EARLY.path);
  });

  it("looks again with the health of Keiko, and reports one lost connection once", async () => {
    vi.useFakeTimers();
    request.mockImplementation(() => answer([{ store: "files" }]));
    show();
    await vi.waitFor(() => expect(failures()).toHaveLength(1));
    const reads = request.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
    await vi.waitFor(() => expect(request.mock.calls.length).toBeGreaterThan(reads));
    request.mockImplementation(() => answer([LATE]));
    await act(() => vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
    await vi.waitFor(() =>
      expect(screen.getByRole("region", { name: /chats and projects/u })).toBeVisible(),
    );
    expect(failures()).toHaveLength(1);
  });

  // Last: the refused browser leaves a session repair running, whose reads would join the next case.
  it("stays silent in a browser that is not connected yet", async () => {
    request.mockImplementation(() =>
      Promise.resolve(
        Response.json(
          { error: { code: "BROWSER_SESSION_REQUIRED", message: "Connect a browser." } },
          { status: 401 },
        ),
      ),
    );
    const { container } = show();
    await waitFor(() => {
      expect(request).toHaveBeenCalled();
    });
    await act(() => Promise.resolve());
    expect(container).toBeEmptyDOMElement();
    expect(failures()).toHaveLength(0);
  });
});

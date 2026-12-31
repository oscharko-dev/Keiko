import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, I18N_STORAGE_KEY, loadLocaleMessages } from "@/lib/i18n";
import {
  loadOptionalWidgetMessages,
  resetLoadedOptionalWidgetMessages,
} from "@/lib/optional-widget-i18n";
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

  it("closes one message for the file it showed and leaves the others", async () => {
    let files: unknown[] = [LATE, EARLY, MEMORY];
    request.mockImplementation((_url, init) => {
      if (init?.method === "PUT") files = [MEMORY];
      return answer(files);
    });
    show();
    const chats = await screen.findByRole("region", { name: /chats and projects/u });
    fireEvent.click(within(chats).getByRole("button", { name: "Close message" }));
    await waitFor(() => {
      expect(screen.getAllByRole("region")).toHaveLength(1);
    });
    expect(closes()).toEqual([{ store: "chats", through: LATE.at }]);
    expect(screen.getByRole("region", { name: /memories/u })).toBeVisible();
  });

  it("keeps the message when Keiko could not remember that it was closed", async () => {
    request.mockImplementation((_url, init) =>
      init?.method === "PUT" ? Promise.reject(new TypeError("offline")) : answer([LATE]),
    );
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Close message" }));
    await waitFor(() => {
      expect(reported).toHaveBeenCalledOnce();
    });
    expect(screen.getByRole("region", { name: /chats and projects/u })).toBeVisible();
    expect(JSON.stringify(reported.mock.calls)).not.toContain("/data/ui");
  });

  it("looks again with the health of Keiko, and reports one lost connection once", async () => {
    vi.useFakeTimers();
    request.mockImplementation(() => answer([{ store: "files" }]));
    show();
    await act(() => vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
    expect(reported).toHaveBeenCalledOnce();
    request.mockImplementation(() => answer([LATE]));
    await act(() => vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
    expect(screen.getByRole("region", { name: /chats and projects/u })).toBeVisible();
  });
});

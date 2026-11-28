// ADR-0017 D11 — BrowserWidget tests. Mocks the typed BFF client + EventSource so the panel
// drives the UI through the same paths a real BFF would. Covers: render, navigate POSTs,
// SSE event display, accessible error surface for ORIGIN_NOT_ALLOWED, and screenshot apply.

import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../../../../lib/api";
import {
  browserApplyScreenshot,
  browserContent,
  browserNavigate,
  browserScreenshot,
  createBrowserSession,
  deleteBrowserSession,
  fetchBrowserStatus,
} from "../../../../../lib/browser-api";
import {
  admitDirectBrowserStream,
  resetBrowserStreamCapacityForTests,
  sharedStreamConnectionBudget,
} from "../../../../../lib/browser-stream-capacity";
import { createOriginLocksFixture } from "../../../../../test-utils/origin-locks-fixture";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
} from "../../../../../lib/client-diagnostics";
import { I18nProvider, useSetLocale } from "../../../../../lib/i18n";
import { BrowserWidget } from "./BrowserWidget";

vi.mock("../../../../../lib/browser-api", () => ({
  fetchBrowserStatus: vi.fn(),
  createBrowserSession: vi.fn(),
  deleteBrowserSession: vi.fn(),
  browserNavigate: vi.fn(),
  browserScreenshot: vi.fn(),
  browserApplyScreenshot: vi.fn(),
  browserContent: vi.fn(),
  browserEventsUrl: (id: string): string => `/api/browser/sessions/${id}/events`,
}));

type EsListener = (ev: MessageEvent<string>) => void;

class FakeEventSource {
  public static readonly CONNECTING = 0;
  public static readonly OPEN = 1;
  public static readonly CLOSED = 2;
  public readonly url: string;
  public readonly listeners = new Map<string, EsListener[]>();
  public closed = false;
  public onerror: ((ev: Event) => void) | null = null;
  public readyState = FakeEventSource.OPEN;
  public static last: FakeEventSource | null = null;

  public constructor(url: string) {
    this.url = url;
    FakeEventSource.last = this;
  }

  public addEventListener(type: string, listener: EsListener): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  public close(): void {
    this.closed = true;
  }

  public dispatch(type: string, data: string): void {
    const handlers = this.listeners.get(type) ?? [];
    for (const h of handlers) h(new MessageEvent(type, { data }));
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;
  FakeEventSource.last = null;
});

afterEach(() => {
  delete (globalThis as { EventSource?: unknown }).EventSource;
});

const sessionMeta = {
  sessionId: "session-1",
  cdpPort: 9222,
  targetId: "TARGET-1",
  status: "open" as const,
  createdAt: 1,
};

describe("BrowserWidget", () => {
  it("renders the URL and port inputs with accessible labels", () => {
    render(<BrowserWidget />);
    expect(screen.getByRole("textbox", { name: "Port" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "URL" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Apply$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Open session/i })).toHaveAttribute(
      "aria-disabled",
      "false",
    );
  });

  it("keeps the visible labels in the accessible names for label-in-name compliance", () => {
    render(<BrowserWidget />);
    expect(screen.getByRole("textbox", { name: "Port" })).toHaveAccessibleName("Port");
    expect(screen.getByRole("textbox", { name: "URL" })).toHaveAccessibleName("URL");
    expect(screen.getByRole("button", { name: /^Apply$/i })).toHaveAccessibleName("Apply");
  });

  it("opens a session, then enables Navigate / Screenshot / Close buttons", async () => {
    vi.mocked(createBrowserSession).mockResolvedValueOnce(sessionMeta);
    render(<BrowserWidget />);
    await userEvent.click(screen.getByRole("button", { name: /Open session/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Navigate$/i })).toHaveAttribute(
        "aria-disabled",
        "false",
      );
    });
    expect(screen.getByRole("button", { name: /^Close$/i })).toHaveAttribute(
      "aria-disabled",
      "false",
    );
    expect(screen.getByRole("button", { name: /^Screenshot$/i })).toHaveAttribute(
      "aria-disabled",
      "false",
    );
  });

  // Review #4573 finding 11: the session's event stream is a long-lived direct connection.
  it("counts its event stream against the persistent connection budget until it unmounts", async () => {
    resetBrowserStreamCapacityForTests();
    admitDirectBrowserStream(() => undefined);
    vi.mocked(createBrowserSession).mockResolvedValueOnce(sessionMeta);
    const before = sharedStreamConnectionBudget();
    const view = render(<BrowserWidget />);
    await userEvent.click(screen.getByRole("button", { name: /Open session/i }));
    await waitFor(() => expect(FakeEventSource.last).not.toBeNull());
    expect(sharedStreamConnectionBudget()).toBe(before - 1);
    view.unmount();
    expect(sharedStreamConnectionBudget()).toBe(before);
    resetBrowserStreamCapacityForTests();
  });

  // #4573: a stream refused for lack of a slot must not stay dead until the session changes.
  it("opens its event stream once a slot frees up after a wait beyond the acquisition deadline", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    resetBrowserStreamCapacityForTests();
    const held = Array.from({ length: 4 }, () => admitDirectBrowserStream(() => undefined));
    vi.mocked(createBrowserSession).mockResolvedValueOnce(sessionMeta);
    render(<BrowserWidget />);
    fireEvent.click(screen.getByRole("button", { name: /Open session/i }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(FakeEventSource.last).toBeNull();
    held[0]?.release();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(35_000);
    });
    expect(FakeEventSource.last).not.toBeNull();
    held.forEach((admission) => admission.release());
    vi.useRealTimers();
    resetBrowserStreamCapacityForTests();
  });

  it("POSTs navigate and reflects the SSE navigated event", async () => {
    vi.mocked(createBrowserSession).mockResolvedValueOnce(sessionMeta);
    vi.mocked(browserNavigate).mockResolvedValueOnce({
      originOnly: "http://127.0.0.1:5173",
      httpStatus: 200,
    });
    render(<BrowserWidget />);
    await userEvent.click(screen.getByRole("button", { name: /Open session/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Navigate$/i })).toHaveAttribute(
        "aria-disabled",
        "false",
      );
    });
    await userEvent.click(screen.getByRole("button", { name: /^Navigate$/i }));
    await waitFor(() => {
      expect(browserNavigate).toHaveBeenCalledWith("session-1", "http://localhost:5173");
    });
    // Drive an SSE navigated event through the fake EventSource.
    expect(FakeEventSource.last).not.toBeNull();
    act(() => {
      FakeEventSource.last?.dispatch(
        "browser:navigated",
        JSON.stringify({
          kind: "navigated",
          sessionId: "session-1",
          payload: { originOnly: "http://127.0.0.1:5173", httpStatus: 200 },
        }),
      );
    });
    await waitFor(() => {
      expect(screen.getByText("http://127.0.0.1:5173")).toBeInTheDocument();
    });
  });

  // GEN-RES-BROWSER-001 — a FATAL stream failure (readyState CLOSED, e.g. the BFF
  // restarted and no longer knows the session) previously died silently: the event log
  // just stopped. It must surface through the widget's error alert; a TRANSIENT error
  // (EventSource reconnects on its own) must stay quiet.
  it("surfaces a fatally closed event stream via role=alert", async () => {
    vi.mocked(createBrowserSession).mockResolvedValueOnce(sessionMeta);
    render(<BrowserWidget />);
    await userEvent.click(screen.getByRole("button", { name: /Open session/i }));
    await waitFor(() => {
      expect(FakeEventSource.last).not.toBeNull();
    });
    act(() => {
      const source = FakeEventSource.last;
      if (source !== null) {
        source.readyState = FakeEventSource.CLOSED;
        source.onerror?.(new Event("error"));
      }
    });
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/Live browser events disconnected/);
    });
  });

  it("stays quiet on transient event-stream errors (EventSource reconnects itself)", async () => {
    vi.mocked(createBrowserSession).mockResolvedValueOnce(sessionMeta);
    render(<BrowserWidget />);
    await userEvent.click(screen.getByRole("button", { name: /Open session/i }));
    await waitFor(() => {
      expect(FakeEventSource.last).not.toBeNull();
    });
    act(() => {
      const source = FakeEventSource.last;
      if (source !== null) {
        source.readyState = FakeEventSource.CONNECTING;
        source.onerror?.(new Event("error"));
      }
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("surfaces ORIGIN_NOT_ALLOWED via role=alert", async () => {
    vi.mocked(createBrowserSession).mockResolvedValueOnce(sessionMeta);
    vi.mocked(browserNavigate).mockRejectedValueOnce(
      new ApiError("ORIGIN_NOT_ALLOWED", "Post-navigate origin is not loopback.", 403),
    );
    render(<BrowserWidget />);
    await userEvent.click(screen.getByRole("button", { name: /Open session/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Navigate$/i })).toHaveAttribute(
        "aria-disabled",
        "false",
      );
    });
    await userEvent.click(screen.getByRole("button", { name: /^Navigate$/i }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/ORIGIN_NOT_ALLOWED/);
    expect(alert).toHaveTextContent(/Post-navigate origin is not loopback/);
  });

  it("dry-run screenshot enables Apply, then Apply persists", async () => {
    vi.mocked(createBrowserSession).mockResolvedValueOnce(sessionMeta);
    vi.mocked(browserScreenshot).mockResolvedValueOnce({
      seq: 1,
      viewportPx: { width: 1280, height: 800 },
      dataBase64: "AAAA",
      persisted: false,
    });
    vi.mocked(browserApplyScreenshot).mockResolvedValueOnce({
      seq: 1,
      viewportPx: { width: 1280, height: 800 },
      persisted: true,
      path: "browser-1.png",
      sha256: "a".repeat(64),
      bytes: 4,
    });
    render(<BrowserWidget />);
    await userEvent.click(screen.getByRole("button", { name: /Open session/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Screenshot$/i })).toHaveAttribute(
        "aria-disabled",
        "false",
      );
    });
    await userEvent.click(screen.getByRole("button", { name: /^Screenshot$/i }));
    const applyButton = await screen.findByRole("button", { name: /^Apply$/i });
    await waitFor(() => {
      expect(applyButton).toHaveAttribute("aria-disabled", "false");
    });
    await userEvent.click(applyButton);
    // uiux-fix F018 C124: text appears in the visible line AND the persistent
    // sr-only status mirror
    await waitFor(() => {
      expect(screen.getAllByText(/browser-1\.png/).length).toBeGreaterThan(0);
    });
  });

  it("fetches status when not in a session", async () => {
    vi.mocked(fetchBrowserStatus).mockResolvedValueOnce({
      reachable: true,
      userAgent: "Chrome/130",
      browserVersion: "Chrome/130",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/xyz",
    });
    render(<BrowserWidget />);
    await userEvent.click(screen.getByRole("button", { name: /^Check$/i }));
    // uiux-fix F018 C124: visible line + persistent sr-only status mirror
    await waitFor(() => {
      expect(screen.getAllByText(/Reachable: yes/).length).toBeGreaterThan(0);
    });
  });

  it("closes a session and clears state", async () => {
    vi.mocked(createBrowserSession).mockResolvedValueOnce(sessionMeta);
    vi.mocked(deleteBrowserSession).mockResolvedValueOnce(undefined);
    render(<BrowserWidget />);
    await userEvent.click(screen.getByRole("button", { name: /Open session/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Close$/i })).toHaveAttribute(
        "aria-disabled",
        "false",
      );
    });
    await userEvent.click(screen.getByRole("button", { name: /^Close$/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Open session/i })).toHaveAttribute(
        "aria-disabled",
        "false",
      );
    });
    expect(deleteBrowserSession).toHaveBeenCalledWith("session-1");
  });

  it("event log container is an accessible log region (implicit polite live region)", () => {
    // F019 C256: role="log" replaces the bare aria-live div — it carries an
    // implicit aria-live="polite" AND exposes the aria-label as accessible name.
    render(<BrowserWidget />);
    const log = screen.getByRole("log", { name: "Browser event log" });
    expect(log).toHaveClass("bw-log");
  });

  it("keeps the contrast-sensitive widget class hooks in the rendered markup", async () => {
    vi.mocked(fetchBrowserStatus).mockResolvedValueOnce({
      reachable: true,
      userAgent: "Chrome/130",
      browserVersion: "Chrome/130",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/xyz",
    });
    vi.mocked(createBrowserSession).mockResolvedValueOnce(sessionMeta);
    render(<BrowserWidget />);
    expect(document.querySelector(".bw-field-label")).toBeInTheDocument();
    expect(document.querySelector(".bw-overlay")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Close$/i })).toHaveClass("bw-btn-danger");

    await userEvent.click(screen.getByRole("button", { name: /^Check$/i }));
    // uiux-fix F018 C124: the persistent sr-only mirror matches too — assert the
    // visible .bw-status line explicitly
    await waitFor(() => {
      expect(screen.getAllByText(/Reachable: yes/).length).toBeGreaterThan(0);
    });
    const status = screen
      .getAllByText(/Reachable: yes/)
      .map((el) => el.closest(".bw-status"))
      .find((el) => el !== null);
    expect(status).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /Open session/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Navigate$/i })).toHaveAttribute(
        "aria-disabled",
        "false",
      );
    });
    expect(FakeEventSource.last).not.toBeNull();
    act(() => {
      FakeEventSource.last?.dispatch(
        "browser:navigated",
        JSON.stringify({
          kind: "navigated",
          sessionId: "session-1",
          payload: { originOnly: "http://127.0.0.1:5173", httpStatus: 200 },
        }),
      );
    });
    await waitFor(() => {
      expect(document.querySelector(".bw-status")).toHaveTextContent(/http:\/\/127\.0\.0\.1:5173/);
    });
    const logItem = document.querySelector(".bw-log-item");
    const logKind = document.querySelector(".bw-log-kind");
    expect(logItem).toBeInTheDocument();
    expect(logKind).toBeInTheDocument();
  });

  it("invokes content capture", async () => {
    vi.mocked(createBrowserSession).mockResolvedValueOnce(sessionMeta);
    vi.mocked(browserContent).mockResolvedValueOnce({
      seq: 2,
      byteLength: 9,
      redactedHtml: "<html>x</html>",
    });
    render(<BrowserWidget />);
    await userEvent.click(screen.getByRole("button", { name: /Open session/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Capture HTML/i })).toHaveAttribute(
        "aria-disabled",
        "false",
      );
    });
    await userEvent.click(screen.getByRole("button", { name: /Capture HTML/i }));
    await waitFor(() => {
      expect(browserContent).toHaveBeenCalledWith("session-1");
    });
  });

  // GEN-PERF-WIDGET-007 — the pending-screenshot data: URL must be memoized so an
  // unrelated re-render (an incoming SSE event) does not reallocate the (up to ~13 MB)
  // data URL. We assert the <img> src node is identity-stable across such a render.
  it("keeps the screenshot data URL identity-stable across an unrelated re-render", async () => {
    vi.mocked(createBrowserSession).mockResolvedValueOnce(sessionMeta);
    vi.mocked(browserScreenshot).mockResolvedValueOnce({
      seq: 1,
      viewportPx: { width: 1280, height: 800 },
      dataBase64: "QUJD",
      persisted: false,
    });
    render(<BrowserWidget />);
    await userEvent.click(screen.getByRole("button", { name: /Open session/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Screenshot$/i })).toHaveAttribute(
        "aria-disabled",
        "false",
      );
    });
    await userEvent.click(screen.getByRole("button", { name: /^Screenshot$/i }));
    const img = await screen.findByRole("img", { name: /Pending screenshot/i });
    const srcBefore = img.getAttribute("src");
    expect(srcBefore).toBe("data:image/png;base64,QUJD");

    // Fire an unrelated SSE event to force a re-render without changing pendingShot.
    expect(FakeEventSource.last).not.toBeNull();
    act(() => {
      FakeEventSource.last?.dispatch(
        "browser:page-content-captured",
        JSON.stringify({
          kind: "page-content-captured",
          sessionId: "session-1",
          payload: { byteLength: 5 },
        }),
      );
    });
    const imgAfter = await screen.findByRole("img", { name: /Pending screenshot/i });
    // Same DOM node instance and unchanged src => the memoized string was reused,
    // React did not reassign the attribute.
    expect(imgAfter).toBe(img);
    expect(imgAfter.getAttribute("src")).toBe(srcBefore);
  });
});

// #4491: the Browser event stream is a background stream. The server keeps no replay for it and has
// no state read, so a yield must be visible: the widget says events from the gap are not shown.
describe("BrowserWidget event stream yielding to an essential stream", () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, "locks");
    resetBrowserStreamCapacityForTests();
    resetClientDiagnosticWriter();
    vi.useRealTimers();
  });

  it("says events from the gap are not shown after the stream reopened, and keeps saying so after later events", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: createOriginLocksFixture(),
    });
    resetBrowserStreamCapacityForTests();
    const writer = vi.fn();
    setClientDiagnosticWriter(writer);
    vi.mocked(createBrowserSession).mockResolvedValueOnce(sessionMeta);
    render(<BrowserWidget />);
    fireEvent.click(screen.getByRole("button", { name: /Open session/i }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const first = FakeEventSource.last;
    expect(first).not.toBeNull();
    const essential = Array.from({ length: 4 }, () => admitDirectBrowserStream(() => undefined));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(first?.closed).toBe(true);
    expect(screen.queryByText(/Events from that gap are not shown/u)).toBeNull();
    essential.forEach((admission) => admission.release());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(FakeEventSource.last).not.toBe(first);
    expect(screen.getByText(/Events from that gap are not shown/u)).toBeInTheDocument();
    const messages = writer.mock.calls.map(([message]) => String(message));
    expect(messages.filter((message) => message.includes("yielded origin capacity"))).toHaveLength(
      1,
    );
    expect(
      messages.filter((message) => message.includes("browser event stream reopened")),
    ).toHaveLength(1);
    act(() => {
      FakeEventSource.last?.dispatch(
        "browser:navigated",
        JSON.stringify({
          kind: "navigated",
          sessionId: "session-1",
          payload: { originOnly: "http://localhost:3000" },
        }),
      );
    });
    // The retained history is still incomplete: a later event never removes the only warning.
    expect(screen.getByText(/Events from that gap are not shown/u)).toBeInTheDocument();
  });

  async function openSessionOnSaturatedPool(heldCount: number): Promise<{
    held: ReturnType<typeof admitDirectBrowserStream>[];
  }> {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: createOriginLocksFixture(),
    });
    resetBrowserStreamCapacityForTests();
    const held = Array.from({ length: heldCount }, () => admitDirectBrowserStream(() => undefined));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    vi.mocked(createBrowserSession).mockResolvedValueOnce(sessionMeta);
    render(<BrowserWidget />);
    fireEvent.click(screen.getByRole("button", { name: /Open session/i }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    return { held };
  }

  it("marks the history incomplete when the first admission came after an action", async () => {
    const { held } = await openSessionOnSaturatedPool(4);
    expect(FakeEventSource.last).toBeNull();
    vi.mocked(browserNavigate).mockResolvedValueOnce({
      originOnly: "http://127.0.0.1:5173",
      httpStatus: 200,
    });
    fireEvent.click(screen.getByRole("button", { name: /^Navigate$/i }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.queryByText(/Events from that gap are not shown/u)).toBeNull();
    held[0]?.release();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(35_000);
    });
    expect(FakeEventSource.last).not.toBeNull();
    expect(screen.getByText(/Events from that gap are not shown/u)).toBeInTheDocument();
    held.forEach((admission) => admission.release());
  });

  it("marks the history incomplete for a queued admission granted within a second, without an action", async () => {
    const { held } = await openSessionOnSaturatedPool(4);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(FakeEventSource.last).toBeNull();
    held[0]?.release();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(FakeEventSource.last).not.toBeNull();
    expect(screen.getByText(/Events from that gap are not shown/u)).toBeInTheDocument();
    held.forEach((admission) => admission.release());
  });

  it("marks the history incomplete when an action ran during a short queued wait", async () => {
    const { held } = await openSessionOnSaturatedPool(4);
    vi.mocked(browserNavigate).mockResolvedValueOnce({
      originOnly: "http://127.0.0.1:5173",
      httpStatus: 200,
    });
    fireEvent.click(screen.getByRole("button", { name: /^Navigate$/i }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    held[0]?.release();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(FakeEventSource.last).not.toBeNull();
    expect(screen.getByText(/Events from that gap are not shown/u)).toBeInTheDocument();
    held.forEach((admission) => admission.release());
  });

  it("does not claim a gap when the first admission is immediate", async () => {
    await openSessionOnSaturatedPool(0);
    expect(FakeEventSource.last).not.toBeNull();
    expect(screen.queryByText(/Events from that gap are not shown/u)).toBeNull();
  });

  it("releases the slot and shows the failure when no event source can be created", async () => {
    (globalThis as { EventSource?: unknown }).EventSource = undefined;
    const { held } = await openSessionOnSaturatedPool(3);
    expect(screen.getByRole("alert")).toHaveTextContent(/EVENT_STREAM_UNAVAILABLE/u);
    const waiterAdmitted = vi.fn();
    const waiter = admitDirectBrowserStream(waiterAdmitted);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(waiterAdmitted).toHaveBeenCalledOnce();
    // The stream recovers on the bounded retry once an event source can be created again.
    waiter.release();
    (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(35_000);
    });
    expect(FakeEventSource.last).not.toBeNull();
    expect(screen.queryByText(/EVENT_STREAM_UNAVAILABLE/u)).toBeNull();
    held.forEach((admission) => admission.release());
  });

  it("keeps a failed-open notice next to an action error and past the next action", async () => {
    (globalThis as { EventSource?: unknown }).EventSource = undefined;
    await openSessionOnSaturatedPool(0);
    expect(screen.getByText(/EVENT_STREAM_UNAVAILABLE/u)).toBeInTheDocument();
    vi.mocked(browserNavigate).mockRejectedValueOnce(new ApiError("ORIGIN_NOT_ALLOWED", "no", 403));
    fireEvent.click(screen.getByRole("button", { name: /^Navigate$/i }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText(/ORIGIN_NOT_ALLOWED/u)).toBeInTheDocument();
    expect(screen.getByText(/EVENT_STREAM_UNAVAILABLE/u)).toBeInTheDocument();
    vi.mocked(browserNavigate).mockResolvedValueOnce({ originOnly: "http://x", httpStatus: 200 });
    fireEvent.click(screen.getByRole("button", { name: /^Navigate$/i }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText(/EVENT_STREAM_UNAVAILABLE/u)).toBeInTheDocument();
  });
});

// #4573 audit: a rerun of the stream effect for the same session (a language switch) reconnects a
// stream that keeps no replay, so it must be flagged.
describe("BrowserWidget stream restart on a language switch", () => {
  function LocaleSwitch(): ReactNode {
    const setLocale = useSetLocale();
    return (
      <button
        type="button"
        onClick={() => {
          setLocale("de");
        }}
      >
        switch-locale
      </button>
    );
  }

  it("flags the gap when the stream reconnects for the same session", async () => {
    vi.mocked(createBrowserSession).mockResolvedValueOnce(sessionMeta);
    render(
      <I18nProvider>
        <LocaleSwitch />
        <BrowserWidget />
      </I18nProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: /Open session/i }));
    await waitFor(() => expect(FakeEventSource.last).not.toBeNull());
    const first = FakeEventSource.last;
    expect(screen.queryByText(/Events from that gap are not shown/u)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "switch-locale" }));
    await waitFor(() => expect(FakeEventSource.last).not.toBe(first));
    expect(first?.closed).toBe(true);
    expect(await screen.findByText(/Lücke/u)).toBeInTheDocument();
  });
});

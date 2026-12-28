// #4370: the restart notice against the real health reader. Only the network is replaced: a real
// server answers /api/health with its diagnostics block, and the identity must survive it for the
// notice to recognize a restart at all.
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HealthResponse } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { CORRELATION_HEADER } from "@/lib/bff-correlation";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticMeta,
} from "@/lib/client-diagnostics";
import { notifyCodingAppSessionChanged } from "@/lib/coding-app-session-client";
import {
  CONNECTED_SERVER_INSTANCE_STORAGE_KEY,
  resetServerRestartReports,
} from "@/lib/server-restart";
import { BrowserApprovalNotice } from "./BrowserApprovalNotice";
import { BrowserApprovalSettings } from "./BrowserApprovalSettings";
import { useBrowserApprovalInventory } from "./useBrowserApprovalInventory";

const BEFORE = "a".repeat(32);
const AFTER = "b".repeat(32);

let connected = true;
let instanceId = BEFORE;
/** Keiko's process is gone: the browser's `fetch` rejects as for a refused connection. */
let serverDown = false;
let reports: ClientDiagnosticMeta[] = [];

function health(): HealthResponse {
  return {
    status: "ok",
    version: "1.4.0",
    diagnostics: { readiness: "ready", reasons: [], writer: "production-file", lostEvents: 0 },
    memory: { readiness: "ready", reason: "none" },
    instanceId,
  };
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  connected = true;
  instanceId = BEFORE;
  serverDown = false;
  reports = [];
  window.sessionStorage.clear();
  resetServerRestartReports();
  setClientDiagnosticWriter((message, meta) => {
    if (message === "Browser approval inventory unavailable.") reports.push(meta ?? {});
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      if (serverDown) throw new TypeError("Failed to fetch");
      const path = new URL(String(input), "http://127.0.0.1").pathname;
      if (path === "/api/health") return json(health());
      if (path === "/api/coding-workbench/app-session/browser")
        return json(
          connected ? { state: "active", requests: [], approvals: [] } : { state: "unavailable" },
        );
      return new Response("{}", { status: 404 });
    }),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetClientDiagnosticWriter();
  window.sessionStorage.clear();
});

async function loseSession(): Promise<void> {
  connected = false;
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
}

const remembered = (): string | null =>
  window.sessionStorage.getItem(CONNECTED_SERVER_INSTANCE_STORAGE_KEY);
/** The observable end of the initial identity write; no fixed sleep. */
const identityRemembered = (instance: string): Promise<void> =>
  waitFor(() => {
    expect(remembered()).toBe(instance);
  });
/**
 * The component's thirty-second refresh timer, captured instead of waited for. Every other interval
 * (testing-library's own polling) runs for real, so no fake clock is needed and nothing sleeps.
 */
function captureRefreshTimer(): { fire: () => void } {
  const realSetInterval = globalThis.setInterval.bind(globalThis);
  const captured: (() => void)[] = [];
  vi.spyOn(globalThis, "setInterval").mockImplementation(((
    handler: () => void,
    delay?: number,
    ...rest: unknown[]
  ) => {
    if (delay !== 30_000) return realSetInterval(handler, delay, ...rest);
    captured.push(handler);
    return 0;
  }) as typeof setInterval);
  return {
    fire: (): void => {
      const latest = captured.at(-1);
      if (latest === undefined) throw new Error("The refresh timer was never started");
      latest();
    },
  };
}
const healthReads = (): number =>
  vi.mocked(fetch).mock.calls.filter(([input]) => String(input).endsWith("/api/health")).length;

describe("restart notice through the real health reader (#4370)", () => {
  it("says Keiko was restarted when the instance changed while the session was lost", async () => {
    render(<BrowserApprovalNotice />);
    await identityRemembered(BEFORE);
    expect(screen.queryByRole("button", { name: "Connect browser" })).toBeNull();
    instanceId = AFTER;
    await loseSession();
    expect(await screen.findByText(/Keiko was restarted/u)).toBeVisible();
    expect(screen.getAllByRole("button", { name: "Connect browser" })).toHaveLength(1);
  });

  it("keeps the ordinary wording when the same server instance lost the session", async () => {
    render(<BrowserApprovalNotice />);
    await identityRemembered(BEFORE);
    await loseSession();
    expect(
      await screen.findByText("Keiko opens a connected window in this browser."),
    ).toBeVisible();
    expect(screen.queryByText(/Keiko was restarted/u)).toBeNull();
  });

  // The tab stays open across a restart and nothing re-inspects the session until focus or a check, so
  // the last inspection can still read "active". The refresh timer must not record the NEW process as
  // the one this tab was connected to; that would erase the evidence of the restart (#4370).
  it("does not record the new server instance while the session is already gone", async () => {
    const refresh = captureRefreshTimer();
    render(<BrowserApprovalNotice />);
    await identityRemembered(BEFORE);
    instanceId = AFTER;
    connected = false;
    const reads = healthReads();
    await act(async () => {
      refresh.fire();
    });
    await waitFor(() => {
      expect(healthReads()).toBeGreaterThan(reads);
    });
    for (let turn = 0; turn < 20; turn += 1) await act(async () => Promise.resolve());
    expect(remembered()).toBe(BEFORE);
    await loseSession();
    expect(await screen.findByText(/Keiko was restarted/u)).toBeVisible();
  });

  it("keeps refreshing the remembered instance while the session is confirmed active", async () => {
    const refresh = captureRefreshTimer();
    render(<BrowserApprovalNotice />);
    await identityRemembered(BEFORE);
    // A restart the session survived (a remembered browser renewed on its own): still active.
    instanceId = AFTER;
    await act(async () => {
      refresh.fire();
    });
    await identityRemembered(AFTER);
  });
});

// Keiko ended hard under an open window and was started again; nobody touches the window.
describe("a connection check that failed while Keiko was down", () => {
  const FAILED =
    "The browser connection could not be verified. Retry without closing your unsaved work.";
  const INSPECT_PATH = "/api/coding-workbench/app-session/browser";
  const inspections = (): readonly (RequestInit | undefined)[] =>
    vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => String(input).endsWith(INSPECT_PATH))
      .map(([, init]) => init);
  const correlationIds = (): readonly (string | null)[] =>
    inspections().map((init) => new Headers(init?.headers).get(CORRELATION_HEADER));
  const elapse = (milliseconds: number): Promise<void> =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(milliseconds);
    });

  async function killUnderOpenWindow(): Promise<void> {
    render(<BrowserApprovalNotice compact />);
    await identityRemembered(BEFORE);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    serverDown = true;
    // Any session event of the window while Keiko is away, such as a stream's failed repair.
    await act(async () => {
      notifyCodingAppSessionChanged();
    });
    await elapse(0);
    expect(screen.getByText(FAILED)).toBeVisible();
    expect(screen.getByRole("button")).toHaveTextContent("Retry");
  }

  it("offers Connect browser by itself once Keiko is back", async () => {
    await killUnderOpenWindow();
    serverDown = false;
    connected = false;
    instanceId = AFTER;

    await elapse(5_000);

    expect(screen.getByRole("button")).toHaveTextContent("Connect browser");
    expect(
      screen.getByText("Keiko was restarted. Connect again; your chats are kept."),
    ).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    // The answer ends the repetition.
    const settled = inspections().length;
    await elapse(60_000);
    expect(inspections()).toHaveLength(settled);
  });

  it("disappears by itself when the session survived", async () => {
    await killUnderOpenWindow();
    serverDown = false;

    await elapse(5_000);

    expect(screen.queryByRole("button")).toBeNull();
  });

  it("keeps the notice through a long outage and reports it once, under the id of its reads", async () => {
    await killUnderOpenWindow();
    const before = inspections().length;

    await elapse(20_000);

    expect(inspections()).toHaveLength(before + 4);
    expect(screen.getByText(FAILED)).toBeVisible();
    expect(reports).toEqual([
      expect.objectContaining({
        correlationId: expect.any(String) as string,
        errorKind: "unavailable",
      }),
    ]);
    const outage = correlationIds().slice(before - 1);
    expect(new Set(outage)).toEqual(new Set([reports[0]?.correlationId]));
  });

  const focusWindow = async (): Promise<void> => {
    fireEvent.focus(window);
    await elapse(0);
  };

  it("reports one outage once, however often the window is focused or the session is checked", async () => {
    await killUnderOpenWindow();
    const before = inspections().length;

    await focusWindow();
    await focusWindow();
    await focusWindow();
    await act(async () => {
      notifyCodingAppSessionChanged();
    });
    await elapse(0);

    expect(inspections()).toHaveLength(before + 4);
    expect(reports).toHaveLength(1);
    expect(new Set(correlationIds().slice(before - 1))).toEqual(
      new Set([reports[0]?.correlationId]),
    );
  });

  it("reports the next outage again, under an id of its own", async () => {
    await killUnderOpenWindow();
    serverDown = false;
    await focusWindow();
    expect(screen.queryByRole("button")).toBeNull();

    serverDown = true;
    await focusWindow();
    await focusWindow();

    expect(reports).toHaveLength(2);
    expect(reports[1]?.correlationId).not.toBe(reports[0]?.correlationId);
  });

  it("reports one outage once while Settings reads the same list beside the notice", async () => {
    render(
      <>
        <BrowserApprovalNotice compact />
        <BrowserApprovalSettings />
      </>,
    );
    await identityRemembered(BEFORE);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    serverDown = true;

    await focusWindow();
    await focusWindow();
    await elapse(10_000);

    expect(screen.getAllByRole("alert")).toHaveLength(2);
    expect(reports).toHaveLength(1);
  });

  it("keeps a newer outage when a healthy read issued earlier answers late", async () => {
    let finish: (value: Response) => void = () => undefined;
    const earlier = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const fetchDefault = vi.mocked(fetch).getMockImplementation();
    if (fetchDefault === undefined) throw new Error("Missing browser fetch fixture.");
    let held = false;
    vi.mocked(fetch).mockImplementation((input, init) => {
      if (!held && String(input).endsWith(INSPECT_PATH)) {
        held = true;
        return earlier;
      }
      return fetchDefault(input, init);
    });
    const settings = renderHook(() => useBrowserApprovalInventory());
    await waitFor(() => expect(inspections()).toHaveLength(1));
    serverDown = true;
    const header = renderHook(() => useBrowserApprovalInventory());
    await waitFor(() => expect(header.result.current.failed).toBe(true));
    expect(reports).toHaveLength(1);

    await act(async () => finish(json({ state: "active", requests: [], approvals: [] })));
    await waitFor(() => expect(settings.result.current.result?.state).toBe("active"));
    act(() => header.result.current.refresh());
    await waitFor(() => expect(inspections()).toHaveLength(3));

    expect(reports).toHaveLength(1);
    expect(correlationIds().slice(1)).toEqual([
      reports[0]?.correlationId,
      reports[0]?.correlationId,
    ]);
  });

  it.each([false, true])(
    "shares one outage when reads of that outage settle out of order (newer succeeds %s)",
    async (recovered) => {
      serverDown = true;
      const notice = renderHook(() => useBrowserApprovalInventory());
      await waitFor(() => expect(notice.result.current.failed).toBe(true));
      const id = reports[0]?.correlationId;
      const fetchDefault = vi.mocked(fetch).getMockImplementation();
      if (fetchDefault === undefined) throw new Error("Missing browser fetch fixture.");
      const reads: Array<(healthy: boolean) => void> = [];
      vi.mocked(fetch).mockImplementation((input, init) => {
        if (!String(input).endsWith(INSPECT_PATH) || reads.length >= 2)
          return fetchDefault(input, init);
        return new Promise((resolve, reject) => {
          reads.push((healthy) => {
            if (healthy) resolve(json({ state: "active", requests: [], approvals: [] }));
            else reject(new TypeError("Failed to fetch"));
          });
        });
      });
      const earlier = renderHook(() => useBrowserApprovalInventory());
      await waitFor(() => expect(reads).toHaveLength(1));
      const later = renderHook(() => useBrowserApprovalInventory());
      await waitFor(() => expect(reads).toHaveLength(2));
      await act(async () => reads[1]?.(recovered));
      await act(async () => reads[0]?.(!recovered));

      expect(later.result.current.failed).toBe(!recovered);
      expect(earlier.result.current.failed).toBe(recovered);
      expect(correlationIds().slice(1)).toEqual([id, id]);
      expect(reports).toHaveLength(1);
      if (!recovered) {
        act(() => later.result.current.refresh());
        await waitFor(() => expect(inspections()).toHaveLength(4));
        expect(correlationIds().at(-1)).toBe(id);
        expect(reports).toHaveLength(1);
      }
    },
  );

  it("keeps the outage trace until a read that observed it succeeds", async () => {
    const fetchDefault = vi.mocked(fetch).getMockImplementation();
    if (fetchDefault === undefined) throw new Error("Missing browser fetch fixture.");
    const reads: Array<(healthy: boolean) => void> = [];
    vi.mocked(fetch).mockImplementation((input, init) => {
      if (!String(input).endsWith(INSPECT_PATH) || reads.length >= 2)
        return fetchDefault(input, init);
      return new Promise((resolve, reject) => {
        reads.push((healthy) => {
          if (healthy) resolve(json({ state: "active", requests: [], approvals: [] }));
          else reject(new TypeError("Failed to fetch"));
        });
      });
    });
    const earlier = renderHook(() => useBrowserApprovalInventory());
    await waitFor(() => expect(reads).toHaveLength(1));
    const later = renderHook(() => useBrowserApprovalInventory());
    await waitFor(() => expect(reads).toHaveLength(2));
    await act(async () => reads[0]?.(false));
    await act(async () => reads[1]?.(true));
    expect(earlier.result.current.failed).toBe(true);
    expect(later.result.current.failed).toBe(false);
    const id = reports[0]?.correlationId;
    expect(correlationIds()[1]).not.toBe(id);

    serverDown = true;
    act(() => earlier.result.current.refresh());
    await waitFor(() => expect(inspections()).toHaveLength(3));
    expect(reports).toHaveLength(1);
    expect(correlationIds().at(-1)).toBe(id);
  });

  it("keeps an outage no longer than somebody reads the list", async () => {
    await killUnderOpenWindow();
    cleanup();

    // Whether Keiko came back in between is unknown, so this failure is reported.
    render(<BrowserApprovalNotice compact />);
    await elapse(0);

    expect(reports).toHaveLength(2);
    expect(reports[1]?.correlationId).not.toBe(reports[0]?.correlationId);
  });

  it("stops with the notice", async () => {
    await killUnderOpenWindow();
    cleanup();
    const before = inspections().length;

    await elapse(20_000);

    expect(inspections()).toHaveLength(before);
  });
});

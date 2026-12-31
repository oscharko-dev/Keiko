// LAB-0435: the report code loads with the failure notices, not on the first click, so a page that
// has lost Keiko can still make its report. A load that failed is recorded and made up for later.
import { render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as clientDiagnostics from "@/lib/client-diagnostics";
import { I18nProvider } from "@/lib/i18n";
import type { BackendHealth } from "./hooks/useBackendHealth";
import { ShellFailureNotices } from "./ShellFailureNotices";

const chunks = vi.hoisted(() => ({ api: vi.fn(), local: vi.fn() }));
vi.mock("@/lib/support-report-api", async (original) => {
  chunks.api();
  return await original<typeof import("@/lib/support-report-api")>();
});
vi.mock("@/lib/support-report-local", async (original) => {
  chunks.local();
  return await original<typeof import("@/lib/support-report-local")>();
});

// Asks the server by itself and has its own test; here only the report code is loaded and timed.
vi.mock("./DamagedDataNotice", () => ({ DamagedDataNotice: (): null => null }));

function notices(state: "loading" | "unavailable"): React.ReactNode {
  const health: BackendHealth = { state };
  return (
    <I18nProvider>
      <ShellFailureNotices health={health} />
    </I18nProvider>
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("loads the report code before anyone asks, and makes up for a load that failed", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const diagnostic = vi.spyOn(clientDiagnostics, "reportClientDiagnostic");
  // Only the load failures count: a shown notice reports its own stage on the same channel.
  const loadFailures = (): unknown[] =>
    diagnostic.mock.calls.filter(
      ([message]) => message === "Support report code could not load ahead of use.",
    );
  const broken = (): never => {
    throw new TypeError("private chunk address");
  };
  for (let load = 0; load < 4; load += 1) chunks.api.mockImplementationOnce(broken);
  try {
    const view = render(notices("loading"));
    await vi.waitFor(() =>
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith(
        "Support report code could not load ahead of use.",
        expect.objectContaining({ kind: "other", errorKind: "unavailable" }),
      ),
    );
    expect(chunks.local).toHaveBeenCalledOnce();
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("private chunk address");

    // By itself after a pause, while Keiko may still be reachable.
    vi.advanceTimersByTime(4_999);
    expect(chunks.api).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    await vi.waitFor(() => expect(loadFailures()).toHaveLength(2));
    expect(chunks.api).toHaveBeenCalledTimes(2);

    // Not for ever: after two longer pauses it waits for the next change.
    for (const [pause, loads] of [
      [30_000, 3],
      [120_000, 4],
    ] as const) {
      vi.advanceTimersByTime(pause);
      await vi.waitFor(() => expect(loadFailures()).toHaveLength(loads));
    }
    expect(vi.getTimerCount()).toBe(0);

    // And at once when Keiko's reachability changes.
    view.rerender(notices("unavailable"));
    await vi.waitFor(() => expect(chunks.api).toHaveBeenCalledTimes(5));

    // Loaded once: neither a pending pause nor another change loads anything again.
    await import("@/lib/support-report-api");
    vi.advanceTimersByTime(200_000);
    view.rerender(notices("loading"));
    expect(chunks.api).toHaveBeenCalledTimes(5);
    expect(loadFailures()).toHaveLength(4);
  } finally {
    vi.useRealTimers();
  }
});

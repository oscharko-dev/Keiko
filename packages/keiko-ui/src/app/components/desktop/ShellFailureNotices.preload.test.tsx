// LAB-0435: the report code loads with the failure notices, not on the first click, so a page that
// has lost Keiko can still make its report. A load that failed is recorded and made up for later.
import { render, waitFor } from "@testing-library/react";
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

it("loads the report code before anyone asks for a report, and again after a failed load", async () => {
  const diagnostic = vi.spyOn(clientDiagnostics, "reportClientDiagnostic");
  chunks.api.mockImplementationOnce(() => {
    throw new TypeError("private chunk address");
  });
  const view = render(notices("loading"));
  await waitFor(() =>
    expect(diagnostic).toHaveBeenCalledWith(
      "Support report code could not load ahead of use.",
      expect.objectContaining({ kind: "other", errorKind: "unavailable" }),
    ),
  );
  expect(chunks.local).toHaveBeenCalledOnce();
  expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("private chunk address");

  view.rerender(notices("unavailable"));
  await waitFor(() => expect(chunks.api).toHaveBeenCalledTimes(2));

  // Loaded once: another change of Keiko's reachability loads nothing again.
  await import("@/lib/support-report-api");
  view.rerender(notices("loading"));
  expect(chunks.api).toHaveBeenCalledTimes(2);
  expect(diagnostic).toHaveBeenCalledOnce();
});

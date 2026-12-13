// The first-load failure surfaces load the Support report button on demand. It must still appear on
// those surfaces, and a button that cannot load must be recorded and leave the surface standing.
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import * as diagnostics from "@/lib/client-diagnostics";

afterEach(() => {
  vi.doUnmock("./SupportReportButton");
  vi.resetModules();
  vi.restoreAllMocks();
});

describe("LazySupportReportButton", () => {
  it("renders the Support report button once its code has loaded", async () => {
    const { LazySupportReportButton } = await import("./LazySupportReportButton");
    render(
      <I18nProvider>
        <p>surface</p>
        <LazySupportReportButton correlationId="corr-lazy-1" />
      </I18nProvider>,
    );
    expect(await screen.findByRole("button")).toBeInTheDocument();
    expect(screen.getByText("surface")).toBeInTheDocument();
  });

  it("records a button that cannot load, says so and keeps the failure surface standing", async () => {
    vi.doMock("./SupportReportButton", () => {
      throw new Error("chunk load failed");
    });
    const freshDiagnostics = await import("@/lib/client-diagnostics");
    const report = vi.spyOn(freshDiagnostics, "reportClientDiagnostic");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { LazySupportReportButton } = await import("./LazySupportReportButton");
    render(
      <I18nProvider>
        <p>surface</p>
        <LazySupportReportButton />
      </I18nProvider>,
    );
    await waitFor(() => {
      expect(report).toHaveBeenCalledWith(
        "Support report action could not load.",
        expect.objectContaining({ kind: "other", errorKind: "unavailable" }),
      );
    });
    expect(screen.getByText("surface")).toBeInTheDocument();
    const retry = await screen.findByRole("button", { name: "Create error report" });
    expect(retry).toHaveAttribute("aria-disabled", "false");
    expect(screen.getByText("Report unavailable. Try again.")).toBeInTheDocument();
    errorSpy.mockRestore();
    expect(diagnostics).toBeDefined();
  });
});

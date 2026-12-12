import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.doUnmock("./PairedBrowserBoundary");
  vi.resetModules();
});

// #4673: a standalone page loads the desktop's paired-browser boundary on demand.
describe("LazyPairedBrowserBoundary", () => {
  it("mounts the page inside the paired-browser boundary once its chunk arrives", async () => {
    vi.doMock("./PairedBrowserBoundary", () => ({
      PairedBrowserBoundary: ({ children }: { readonly children: ReactNode }): ReactNode => (
        <section aria-label="paired boundary">{children}</section>
      ),
    }));
    const { LazyPairedBrowserBoundary } = await import("./LazyPairedBrowserBoundary");
    render(
      <LazyPairedBrowserBoundary>
        <p>Standalone page</p>
      </LazyPairedBrowserBoundary>,
    );
    const boundary = await screen.findByRole("region", { name: "paired boundary" });
    expect(boundary).toHaveTextContent("Standalone page");
  });

  it("offers a reload and reports body-free when the boundary chunk cannot load", async () => {
    vi.doMock("./PairedBrowserBoundary", () => {
      throw new Error("chunk unavailable");
    });
    const clientDiagnostics = await import("@/lib/client-diagnostics");
    const report = vi.spyOn(clientDiagnostics, "reportClientDiagnostic");
    const { LazyPairedBrowserBoundary } = await import("./LazyPairedBrowserBoundary");
    render(
      <LazyPairedBrowserBoundary>
        <p>Standalone page</p>
      </LazyPairedBrowserBoundary>,
    );
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.getByRole("button")).toBeVisible();
    expect(screen.queryByText("Standalone page")).toBeNull();
    expect(report).toHaveBeenCalledWith(
      "Paired browser boundary could not be loaded.",
      expect.objectContaining({ kind: "other", errorKind: "unavailable" }),
    );
  });
});

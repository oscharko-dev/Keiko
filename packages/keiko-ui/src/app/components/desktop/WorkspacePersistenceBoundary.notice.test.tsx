import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.doUnmock("./WorkspaceRestorationNotice");
  vi.resetModules();
});

// #4673: the restoration notices load only when the workspace is not ready; a notice chunk that
// cannot load still leaves a reload, never an empty surface.
describe("WorkspacePersistenceBoundary restoration notice", () => {
  it("offers a reload and reports body-free when the notice chunk cannot load", async () => {
    vi.doMock("./WorkspaceRestorationNotice", () => {
      throw new Error("chunk unavailable");
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response(null, { status: 401 }))),
    );
    const clientDiagnostics = await import("@/lib/client-diagnostics");
    const report = vi.spyOn(clientDiagnostics, "reportClientDiagnostic");
    const { WorkspacePersistenceBoundary } = await import("./WorkspacePersistenceBoundary");
    render(
      <WorkspacePersistenceBoundary>
        <p>Workspace</p>
      </WorkspacePersistenceBoundary>,
    );
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.getByRole("button")).toBeVisible();
    expect(screen.queryByText("Workspace")).toBeNull();
    expect(report).toHaveBeenCalledWith(
      "Workspace restoration notice could not be loaded.",
      expect.objectContaining({ kind: "other", errorKind: "unavailable" }),
    );
  });
});

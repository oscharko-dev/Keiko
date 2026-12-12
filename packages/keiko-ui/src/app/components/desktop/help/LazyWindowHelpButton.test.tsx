import { act, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { LazyWindowHelpButton } from "./LazyWindowHelpButton";

// Match Next's App Router compiler alias, using the installed framework implementation.
vi.mock("next/dynamic", async () => {
  const appDynamic = await vi.importActual<typeof import("next/dynamic")>(
    "next/dist/shared/lib/app-dynamic",
  );
  return { default: appDynamic.default };
});
vi.mock("@/lib/client-diagnostics", async (original) => ({
  ...(await original<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic: vi.fn(),
}));
vi.mock("./helpModule", () => {
  throw new TypeError("Synthetic private help chunk failure");
});

it("keeps the window mounted and reports an unavailable help button without its body (#4650)", async () => {
  const noise = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    await act(async () => {
      render(
        <section aria-label="Files">
          <LazyWindowHelpButton topic="files" windowTitle="Files" onOpen={vi.fn()} />
        </section>,
      );
    });
    await vi.waitFor(() => {
      expect(reportClientDiagnostic).toHaveBeenCalledTimes(1);
    });
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        moduleLoadFailure: "window-help-button",
        errorKind: "unavailable",
        correlationId: expect.any(String),
        errorEvidence: expect.any(Object),
      }),
    );
    expect(JSON.stringify(vi.mocked(reportClientDiagnostic).mock.calls)).not.toContain(
      "Synthetic private",
    );
    expect(screen.getByRole("region", { name: "Files" })).toBeEmptyDOMElement();
  } finally {
    noise.mockRestore();
  }
});

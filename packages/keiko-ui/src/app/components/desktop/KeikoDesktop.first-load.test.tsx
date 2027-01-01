import type { ReactNode } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { KeikoDesktop } from "./KeikoDesktop";
import { WINDOW_STAGE_STALL_MS } from "./hooks/useWindowStageEvidence";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";

const desktop = vi.hoisted(() => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { pending, release, requested: vi.fn() };
});

vi.mock("./AppShell", async () => {
  desktop.requested();
  await desktop.pending;
  throw new Error("Loading chunk 1 failed.");
});

vi.mock("@/lib/client-diagnostics", async (original) => ({
  ...(await original<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic: vi.fn(),
}));

vi.mock("./PairedBrowserBoundary", () => ({
  PairedBrowserBoundary: ({ children }: { readonly children: ReactNode }): ReactNode => children,
}));

afterEach(() => {
  vi.useRealTimers();
});

it("loads the desktop on mount and keeps retry available through a stall and a failed import", async () => {
  expect(desktop.requested).not.toHaveBeenCalled();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { container } = render(<KeikoDesktop />);
  expect(container.querySelector(".app-boot")).toBeInTheDocument();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(WINDOW_STAGE_STALL_MS);
  });
  expect(screen.getByRole("status").tagName).toBe("OUTPUT");
  expect(screen.getByRole("status")).toHaveTextContent("Loading...");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("button", { name: "Reload Keiko" })).toBeEnabled();
  expect(reportClientDiagnostic).toHaveBeenCalledWith(
    "Desktop module could not be loaded.",
    expect.objectContaining({ errorKind: "timeout", correlationId: expect.any(String) }),
  );
  vi.useRealTimers();
  desktop.release();
  await waitFor(() =>
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "Desktop module could not be loaded.",
      expect.objectContaining({ errorKind: "unavailable", correlationId: expect.any(String) }),
    ),
  );
  expect(desktop.requested).toHaveBeenCalledOnce();
  expect(await screen.findByRole("alert")).toHaveTextContent("Part of Keiko could not be loaded");
  expect(screen.getByRole("button", { name: "Reload Keiko" })).toBeEnabled();
});

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/client-diagnostics", () => ({ reportClientDiagnostic: vi.fn() }));

afterEach(() => {
  vi.doUnmock("./helpModule");
  vi.resetModules();
  vi.clearAllMocks();
});

async function freshLoader(): Promise<typeof import("./loadHelpModule").loadHelpModule> {
  return (await import("./loadHelpModule")).loadHelpModule;
}

describe("loadHelpModule", () => {
  it("loads the help module once and shares it between callers", async () => {
    const openWindowHelp = vi.fn();
    vi.doMock("./helpModule", () => ({ openWindowHelp, reportHelpWindowsClosed: vi.fn() }));
    const load = await freshLoader();
    const first = load();
    expect(load()).toBe(first);
    expect((await first)?.openWindowHelp).toBe(openWindowHelp);
  });

  it("records a module that cannot load and tries again on the next call", async () => {
    vi.doMock("./helpModule", () => {
      throw new Error("chunk failed");
    });
    const load = await freshLoader();
    const { reportClientDiagnostic } = await import("@/lib/client-diagnostics");
    const first = load();
    await expect(first).resolves.toBeNull();
    expect(reportClientDiagnostic).toHaveBeenCalledTimes(1);
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "Window help module could not load.",
      expect.objectContaining({
        errorKind: "unavailable",
        moduleLoadFailure: "window-help-button",
      }),
    );
    const retry = load();
    expect(retry).not.toBe(first);
    await expect(retry).resolves.toBeNull();
    expect(reportClientDiagnostic).toHaveBeenCalledTimes(2);
  });
});

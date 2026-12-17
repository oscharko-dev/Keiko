import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "@/lib/client-diagnostics";
import { useActiveWorkspaceState } from "./useActiveWorkspaceState";

// A tab that outlived a Keiko update can no longer fetch the bind sequence's chunk (#4667).
vi.mock("@/lib/verified-task-workspace-binding", () => {
  throw new Error("Failed to load chunk /_next/static/chunks/36yts_mk7uv_a.js from module 73732");
});

const workspaceInput = { root: "/repos/app", taskId: "task-1", baseBranch: "main" };

afterEach(() => {
  resetClientDiagnosticWriter();
  vi.unstubAllGlobals();
});

describe("useActiveWorkspaceState when the bind sequence cannot be loaded", () => {
  it("reports the failure and says it in the person's words, never the loader's", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const diagnostics = vi.fn();
    setClientDiagnosticWriter(diagnostics);
    const { result } = renderHook(() => useActiveWorkspaceState());

    let provisioned = true;
    await act(async (): Promise<void> => {
      provisioned = await result.current.provision(workspaceInput);
    });

    expect(provisioned).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(result.current.error).toBe(
      "Keiko could not load the task workspace setup. Reload Keiko and try again.",
    );
    expect(result.current.error).not.toContain("chunk");
    expect(diagnostics).toHaveBeenCalledWith(
      "task-workspace:module-load-failed",
      expect.objectContaining({
        kind: "other",
        errorKind: "unavailable",
        moduleLoadFailure: "task-workspace-binding",
      }),
    );
  });

  it("does not ask a replacement scope to re-read after a local setup refusal", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const prior = renderHook(() => useActiveWorkspaceState());
    let refused!: Promise<boolean>;
    act(() => {
      refused = prior.result.current.provision(workspaceInput);
    });
    prior.unmount();
    const current = renderHook(() => useActiveWorkspaceState());

    await act(async () => {
      expect(await refused).toBe(false);
    });
    expect(current.result.current.error).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

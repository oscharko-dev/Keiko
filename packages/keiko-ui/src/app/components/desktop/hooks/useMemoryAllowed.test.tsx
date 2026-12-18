import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as clientDiagnostics from "@/lib/client-diagnostics";
import * as memoryApi from "@/lib/memory-api";
import { notifyMemoryVaultViewChange } from "@/lib/memory-vault-view-changes";
import { useMemoryAllowed } from "./useMemoryAllowed";

// MemoriaViva is hidden from the interface (#4846); the switch itself is tested as if offered, and
// the hidden case is proven explicitly below.
const interfaceOffer = vi.hoisted(() => ({ memory: true }));
vi.mock("../windows/interfaceOffer", () => ({
  isMemoryInterfaceOffered: (): boolean => interfaceOffer.memory,
}));

const ON = { operator: "on", person: true, effective: true, decidedBy: "none" } as const;
const OFF = { operator: "on", person: false, effective: false, decidedBy: "person" } as const;

afterEach(() => {
  vi.restoreAllMocks();
  interfaceOffer.memory = true;
});

describe("useMemoryAllowed", () => {
  it("stays false and reads nothing while the interface does not offer MemoriaViva", async () => {
    interfaceOffer.memory = false;
    const read = vi.spyOn(memoryApi, "fetchMemoryEnablement").mockResolvedValue(ON);
    const { result } = renderHook(() => useMemoryAllowed());
    act(() => notifyMemoryVaultViewChange({ kind: "invalidated", ids: [] }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(read).not.toHaveBeenCalled();
    expect(result.current).toBe(false);
  });

  it("is false until the server says memory is in force, and follows a later change", async () => {
    const read = vi.spyOn(memoryApi, "fetchMemoryEnablement").mockResolvedValue(ON);
    const { result } = renderHook(() => useMemoryAllowed());
    expect(result.current).toBe(false);
    await waitFor(() => expect(result.current).toBe(true));

    read.mockResolvedValue(OFF);
    act(() => notifyMemoryVaultViewChange({ kind: "invalidated", ids: [] }));
    await waitFor(() => expect(result.current).toBe(false));
  });

  it("stays false when the operator keeps an allowed memory off", async () => {
    const read = vi
      .spyOn(memoryApi, "fetchMemoryEnablement")
      .mockResolvedValue({ ...ON, operator: "off", effective: false, decidedBy: "operator" });
    const { result } = renderHook(() => useMemoryAllowed());
    await act(async () => {
      await read.mock.results[0]?.value;
    });
    expect(result.current).toBe(false);
  });

  it("stays false and records the failure when the first read fails", async () => {
    vi.spyOn(memoryApi, "fetchMemoryEnablement").mockRejectedValue(new Error("offline"));
    const report = vi.spyOn(clientDiagnostics, "reportClientDiagnostic");
    const { result } = renderHook(() => useMemoryAllowed());
    await waitFor(() =>
      expect(report).toHaveBeenCalledWith(
        "Keiko could not read the memory switch.",
        expect.objectContaining({ errorKind: "unavailable" }),
      ),
    );
    expect(result.current).toBe(false);
  });

  it("keeps what it knew when a later read fails", async () => {
    vi.spyOn(memoryApi, "fetchMemoryEnablement")
      .mockResolvedValueOnce(ON)
      .mockRejectedValue(new Error("offline"));
    const report = vi.spyOn(clientDiagnostics, "reportClientDiagnostic");
    const { result } = renderHook(() => useMemoryAllowed());
    await waitFor(() => expect(result.current).toBe(true));
    report.mockClear();
    act(() => notifyMemoryVaultViewChange({ kind: "invalidated", ids: [] }));
    await waitFor(() =>
      expect(report).toHaveBeenCalledWith(
        "Keiko could not read the memory switch.",
        expect.anything(),
      ),
    );
    expect(result.current).toBe(true);
  });
});

// Epic #1941 (ADR-0118) — nativeFileDialogSupported's memoization contract had zero direct test
// coverage: success is cached for the session, but a failed capability fetch is deliberately NOT
// cached (native-file-dialog.ts:15-17) so a transient BFF hiccup does not permanently hide every
// Browse button. This file proves that contract directly against the real (unmocked) module.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({
  ApiError: class ApiError extends Error {
    constructor(
      public readonly code: string,
      message: string,
      public readonly status: number,
    ) {
      super(message);
    }
  },
  fetchNativeFileDialogCapability: vi.fn(),
  openNativeFileDialog: vi.fn(),
}));

import { openNativeFileDialog, fetchNativeFileDialogCapability } from "./api";
import type { NativeFileDialogCapability, NativeFileDialogMode } from "./types";
import {
  nativeFileDialogCapability,
  nativeFileDialogSupported,
  pickWithNativeDialog,
  resetNativeFileDialogCapabilityCacheForTests,
} from "./native-file-dialog";

const mockFetchCapability = vi.mocked(fetchNativeFileDialogCapability);
const SEPARATE: readonly NativeFileDialogMode[] = ["open-file", "open-files", "open-directory"];
const mockOpenDialog = vi.mocked(openNativeFileDialog);

beforeEach(() => {
  mockFetchCapability.mockReset();
  resetNativeFileDialogCapabilityCacheForTests();
});

describe("nativeFileDialogSupported", () => {
  it("resolves the capability the BFF reports", async () => {
    mockFetchCapability.mockResolvedValueOnce({ supported: true, modes: SEPARATE });
    await expect(nativeFileDialogSupported()).resolves.toBe(true);
  });

  it("memoizes a successful answer instead of refetching on every call", async () => {
    mockFetchCapability.mockResolvedValueOnce({ supported: true, modes: SEPARATE });

    await expect(nativeFileDialogSupported()).resolves.toBe(true);
    await expect(nativeFileDialogSupported()).resolves.toBe(true);
    await expect(nativeFileDialogSupported()).resolves.toBe(true);

    expect(mockFetchCapability).toHaveBeenCalledTimes(1);
  });

  it("does NOT cache a failed capability fetch, so a later call can retry and succeed", async () => {
    mockFetchCapability.mockRejectedValueOnce(new Error("network unavailable"));
    await expect(nativeFileDialogSupported()).resolves.toBe(false);

    // The transient failure above must not have been memoized — a second call re-fetches rather
    // than permanently returning the earlier `false`.
    mockFetchCapability.mockResolvedValueOnce({ supported: true, modes: SEPARATE });
    await expect(nativeFileDialogSupported()).resolves.toBe(true);

    expect(mockFetchCapability).toHaveBeenCalledTimes(2);
  });

  it("dedupes concurrent in-flight calls into a single fetch", async () => {
    let resolveCapability: ((value: NativeFileDialogCapability) => void) | undefined;
    mockFetchCapability.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCapability = resolve;
      }),
    );

    const first = nativeFileDialogSupported();
    const second = nativeFileDialogSupported();
    resolveCapability?.({ supported: true, modes: SEPARATE });

    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    expect(mockFetchCapability).toHaveBeenCalledTimes(1);
  });
});

describe("nativeFileDialogCapability", () => {
  it("passes through the modes the server can open, including the combined dialog", async () => {
    const modes: readonly NativeFileDialogMode[] = [...SEPARATE, "open-files-or-directories"];
    mockFetchCapability.mockResolvedValueOnce({ supported: true, modes });
    await expect(nativeFileDialogCapability()).resolves.toEqual({ supported: true, modes });
  });

  it("reads a server without a mode list as the three separate dialogs", async () => {
    mockFetchCapability.mockResolvedValueOnce({ supported: true } as NativeFileDialogCapability);
    await expect(nativeFileDialogCapability()).resolves.toEqual({
      supported: true,
      modes: SEPARATE,
    });
  });

  it("reports no modes when the platform has no dialogs or the fetch fails", async () => {
    mockFetchCapability.mockResolvedValueOnce({ supported: false, modes: SEPARATE });
    await expect(nativeFileDialogCapability()).resolves.toEqual({ supported: false, modes: [] });
    resetNativeFileDialogCapabilityCacheForTests();
    mockFetchCapability.mockRejectedValueOnce(new Error("offline"));
    await expect(nativeFileDialogCapability()).resolves.toEqual({ supported: false, modes: [] });
  });
});

// #2906 review (comment 3863185762): the response's rejectedSelectionCount used to have nowhere
// to go once it reached the UI -- pickWithNativeDialog's "picked" outcome carried only `paths`, so
// the shared client that EVERY Browse surface goes through silently dropped the signal even after
// the server started sending it. This pins that the hook now threads it through unchanged.
describe("pickWithNativeDialog", () => {
  it("carries the server's rejectedSelectionCount through as rejectedCount on a picked outcome", async () => {
    mockOpenDialog.mockResolvedValueOnce({
      cancelled: false,
      selections: [{ path: "/repo/a.txt", kind: "file" }],
      rejectedSelectionCount: 2,
      partial: true,
    });

    const outcome = await pickWithNativeDialog({ mode: "open-files" });

    expect(outcome).toEqual({
      kind: "picked",
      paths: ["/repo/a.txt"],
      rejectedCount: 2,
      selections: [{ path: "/repo/a.txt", kind: "file" }],
    });
  });

  it("reports rejectedCount 0 when nothing was rejected", async () => {
    mockOpenDialog.mockResolvedValueOnce({
      cancelled: false,
      selections: [{ path: "/repo/a.txt", kind: "file" }],
      rejectedSelectionCount: 0,
      partial: false,
    });

    const outcome = await pickWithNativeDialog({ mode: "open-file" });

    expect(outcome).toMatchObject({ kind: "picked", rejectedCount: 0 });
  });

  // #4616: a selection Keiko may not use is told apart from an invalid one, so the caller can say
  // so in plain words.
  it.each([
    ["NATIVE_DIALOG_SELECTION_DENIED", { denied: true }],
    ["NATIVE_DIALOG_INVALID_SELECTION", {}],
  ] as const)("folds %s into an error outcome", async (code, extra) => {
    const { ApiError } = await import("./api");
    mockOpenDialog.mockRejectedValueOnce(new ApiError(code, "server sentence", 422));

    const outcome = await pickWithNativeDialog({ mode: "open-directory" });

    expect(outcome).toEqual({ kind: "error", message: "server sentence", ...extra });
  });
});

import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/lib/api";
import { ApiError } from "@/lib/api-shared-primitives";
import { notifyCodingAppSessionActive } from "@/lib/coding-app-session-client";
import { resetNativeFileDialogCapabilityCacheForTests } from "@/lib/native-file-dialog";
import {
  useNativeFileDialogCapability,
  useNativeFileDialogModes,
} from "./useNativeFileDialogCapability";

beforeEach(() => {
  resetNativeFileDialogCapabilityCacheForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("native file dialog capability", () => {
  // The refused read leaves the Browse buttons disabled; connecting does not reload the page.
  it("is asked again once a browser that was not connected has a session", async () => {
    const probe = vi
      .spyOn(api, "fetchNativeFileDialogCapability")
      .mockRejectedValue(new ApiError("BROWSER_SESSION_REQUIRED", "Connect a browser.", 401));
    const { result } = renderHook(() => ({
      supported: useNativeFileDialogCapability(),
      modes: useNativeFileDialogModes(),
    }));
    await waitFor(() => expect(result.current.modes.loaded).toBe(true));
    expect(result.current.supported).toBe(false);

    probe.mockResolvedValue({ supported: true, modes: ["open-directory"] });
    act(() => notifyCodingAppSessionActive());

    await waitFor(() => expect(result.current.supported).toBe(true));
    expect(result.current.modes.modes).toEqual(["open-directory"]);
  });
});

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { browserSessionWaitText } from "@/lib/api-shared-primitives";
import {
  notifyCodingAppSessionActive,
  notifyCodingAppSessionChanged,
} from "@/lib/coding-app-session-client";
import { useBrowserReconnect } from "./useBrowserReconnect";

describe("useBrowserReconnect", () => {
  it("clears the calm refusal once the session is live again", () => {
    const clear = vi.fn();
    renderHook(() => useBrowserReconnect(browserSessionWaitText(), clear));

    act(() => notifyCodingAppSessionActive());

    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("keeps it while the session state only changes, for example to lost", () => {
    const clear = vi.fn();
    renderHook(() => useBrowserReconnect(browserSessionWaitText(), clear));

    act(() => notifyCodingAppSessionChanged());

    expect(clear).not.toHaveBeenCalled();
  });

  it("leaves every other error in place", () => {
    const clear = vi.fn();
    renderHook(() => useBrowserReconnect("The disk is full.", clear));

    act(() => notifyCodingAppSessionActive());

    expect(clear).not.toHaveBeenCalled();
  });
});

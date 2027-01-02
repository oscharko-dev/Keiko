import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-shared-primitives";
import {
  notifyCodingAppSessionActive,
  notifyCodingAppSessionChanged,
} from "@/lib/coding-app-session-client";
import { useAskAgainOnSessionReturn } from "./useAskAgainOnSessionReturn";

const refused = new ApiError("BROWSER_SESSION_REQUIRED", "x", 401);

describe("useAskAgainOnSessionReturn", () => {
  it("asks a refused read again once, when the window has a session", () => {
    const askAgain = vi.fn();
    const { result } = renderHook(() => useAskAgainOnSessionReturn(askAgain));

    act(() => {
      result.current(refused);
    });
    expect(askAgain).not.toHaveBeenCalled();

    act(() => {
      notifyCodingAppSessionActive();
    });
    act(() => {
      notifyCodingAppSessionActive();
    });
    expect(askAgain).toHaveBeenCalledTimes(1);
  });

  it("requires a session strictly newer than the refusal, even within one clock tick", () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(100);
    try {
      const askAgain = vi.fn();
      const { result } = renderHook(() => useAskAgainOnSessionReturn(askAgain));
      act(() => notifyCodingAppSessionActive());
      act(() => result.current(refused));
      act(() => notifyCodingAppSessionActive());
      expect(askAgain).not.toHaveBeenCalled();

      clock.mockReturnValue(101);
      act(() => notifyCodingAppSessionActive());
      expect(askAgain).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });

  it("does not ask again for a reported loss, only for a session", () => {
    const askAgain = vi.fn();
    const { result } = renderHook(() => useAskAgainOnSessionReturn(askAgain));

    act(() => {
      result.current(refused);
    });
    act(() => {
      notifyCodingAppSessionChanged();
    });
    expect(askAgain).not.toHaveBeenCalled();

    act(() => {
      notifyCodingAppSessionActive();
    });
    expect(askAgain).toHaveBeenCalledTimes(1);
  });

  // A restarted Keiko refuses the connection first and the session afterwards.
  it("asks a read again that Keiko could not answer because it was not running", () => {
    const askAgain = vi.fn();
    const { result } = renderHook(() => useAskAgainOnSessionReturn(askAgain));

    act(() => {
      result.current(new Error("read", { cause: new TypeError("Failed to fetch") }));
    });
    act(() => {
      notifyCodingAppSessionActive();
    });

    expect(askAgain).toHaveBeenCalledTimes(1);
  });

  it("waits while busy and asks once the write has settled", () => {
    const askAgain = vi.fn();
    const { result, rerender } = renderHook(
      ({ busy }) => useAskAgainOnSessionReturn(askAgain, busy),
      { initialProps: { busy: true } },
    );
    act(() => result.current(refused));
    act(() => notifyCodingAppSessionActive());
    expect(askAgain).not.toHaveBeenCalled();

    rerender({ busy: false });

    expect(askAgain).toHaveBeenCalledOnce();
  });

  it("leaves a read that failed for another reason", () => {
    const askAgain = vi.fn();
    const { result } = renderHook(() => useAskAgainOnSessionReturn(askAgain));

    act(() => {
      result.current(new Error("disk"));
      notifyCodingAppSessionActive();
    });

    expect(askAgain).not.toHaveBeenCalled();
  });
});

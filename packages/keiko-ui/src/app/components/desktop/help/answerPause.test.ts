import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { ANSWER_PAUSE_MS, ANSWER_PAUSE_STORAGE_KEY, useAnswerPause } from "./answerPause";

vi.mock("@/lib/client-diagnostics", () => ({ reportClientDiagnostic: vi.fn() }));

beforeEach(() => {
  vi.mocked(reportClientDiagnostic).mockClear();
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const choice = (): string => renderHook(() => useAnswerPause(vi.fn())).result.current.pause;

describe("the pause before Keiko answers", () => {
  it("offers the three lengths of the issue and starts with the normal one", () => {
    expect(ANSWER_PAUSE_MS).toEqual({ short: 1_200, normal: 2_000, long: 3_000 });
    expect(choice()).toBe("normal");
  });

  it("remembers the choice for the next orb", () => {
    const { result } = renderHook(() => useAnswerPause(vi.fn()));
    act(() => {
      result.current.choose("long");
    });
    expect(result.current.pause).toBe("long");
    expect(choice()).toBe("long");
  });

  it.each(["", "2000", "toString", "LONG"])(
    "ignores a stored value it does not know (%j)",
    (value) => {
      localStorage.setItem(ANSWER_PAUSE_STORAGE_KEY, value);
      expect(choice()).toBe("normal");
    },
  );

  it("keeps the choice for this orb when the browser stores nothing, and reports both", () => {
    vi.spyOn(Object.getPrototypeOf(window.localStorage) as Storage, "getItem").mockImplementation(
      () => {
        throw new Error("blocked");
      },
    );
    vi.spyOn(Object.getPrototypeOf(window.localStorage) as Storage, "setItem").mockImplementation(
      () => {
        throw new Error("blocked");
      },
    );
    const { result } = renderHook(() => useAnswerPause(vi.fn()));
    act(() => {
      result.current.choose("short");
    });
    expect(result.current.pause).toBe("short");
    expect(vi.mocked(reportClientDiagnostic).mock.calls).toEqual(
      ["read", "write"].map((operation) => [
        `Window help answer pause ${operation} failed.`,
        expect.objectContaining({
          kind: "other",
          errorKind: "unavailable",
          errorEvidence: expect.objectContaining({ errorClass: "Error" }) as unknown,
        }),
      ]),
    );
  });
});

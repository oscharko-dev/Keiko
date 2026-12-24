import { act, renderHook } from "@testing-library/react";
import type { ModelCapability } from "@oscharko-dev/keiko-contracts";
import { describe, expect, it } from "vitest";

import { useChosenCodingModel, type ChosenCodingModelInput } from "./chosenCodingModel";

const models = (...ids: readonly string[]): readonly ModelCapability[] =>
  ids.map((id) => ({ id }) as ModelCapability);

function input(overrides: Partial<ChosenCodingModelInput>): ChosenCodingModelInput {
  const offered = overrides.offered ?? models("a");
  return {
    selectedId: null,
    savedId: null,
    configured: offered,
    offered,
    loading: false,
    settled: true,
    ...overrides,
  };
}

describe("useChosenCodingModel", () => {
  it("calls no model gone before the list was read", () => {
    const { result, rerender } = renderHook(useChosenCodingModel, {
      initialProps: input({ savedId: "b", offered: [], loading: true, settled: false }),
    });
    expect(result.current).toMatchObject({ removed: undefined, asks: false, remembered: "b" });
    rerender(input({ savedId: "b", offered: models("a", "b") }));
    expect(result.current).toMatchObject({ removed: undefined, asks: false, remembered: "b" });
    rerender(input({ savedId: "b", offered: models("a") }));
    expect(result.current).toMatchObject({ removed: "b", asks: true, remembered: "b" });
  });

  it("keeps this window's lost choice when the one another window saved is lost too", () => {
    const { result, rerender } = renderHook(useChosenCodingModel, {
      initialProps: input({ selectedId: "b", savedId: "a", offered: models("a") }),
    });
    expect(result.current.removed).toBe("b");
    rerender(input({ savedId: "a", offered: models("c") }));
    expect(result.current).toMatchObject({ removed: "b", remembered: "b" });
  });

  it("asks nothing while no other model can be chosen, and asks once one can", () => {
    const { result, rerender } = renderHook(useChosenCodingModel, {
      initialProps: input({ savedId: "b", offered: [] }),
    });
    expect(result.current).toMatchObject({ removed: "b", asks: false });
    rerender(input({ savedId: "b", offered: models("a") }));
    expect(result.current).toMatchObject({ removed: "b", asks: true });
  });

  it("lets a default it elected go, and holds the same model once the person picked it", () => {
    const { result, rerender } = renderHook(useChosenCodingModel, { initialProps: input({}) });
    act(() => result.current.adopted("a", true));
    rerender(input({ selectedId: "a", offered: models("c") }));
    expect(result.current.removed).toBeUndefined();
    act(() => result.current.picked());
    expect(result.current.removed).toBe("a");
  });
});

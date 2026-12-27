import { act, renderHook } from "@testing-library/react";
import type { ModelCapability } from "@oscharko-dev/keiko-contracts";
import { describe, expect, it } from "vitest";

import {
  UNNAMED_MODEL,
  useChosenCodingModel,
  type ChosenCodingModelInput,
} from "./chosenCodingModel";

const models = (...ids: readonly string[]): readonly ModelCapability[] =>
  ids.map((id) => ({ id }) as ModelCapability);

function input(overrides: Partial<ChosenCodingModelInput>): ChosenCodingModelInput {
  const offered = overrides.offered ?? models("a");
  return {
    selectedId: null,
    savedId: null,
    savedKnown: true,
    running: false,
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
    expect(result.current).toMatchObject({ lost: undefined, asks: false });
    rerender(input({ savedId: "b", offered: models("a", "b") }));
    expect(result.current).toMatchObject({ lost: undefined, asks: false });
    rerender(input({ savedId: "b", offered: models("a") }));
    expect(result.current).toMatchObject({ lost: "b", asks: true, listed: undefined });
  });

  it("keeps this window's lost choice when the one another window saved is lost too", () => {
    const { result, rerender } = renderHook(useChosenCodingModel, {
      initialProps: input({ selectedId: "b", savedId: "a", offered: models("a") }),
    });
    expect(result.current.lost).toBe("b");
    rerender(input({ savedId: "a", offered: models("c") }));
    expect(result.current).toMatchObject({ lost: "b", asks: true });
  });

  it("asks for a removed choice the server cannot name, and takes only that one back", () => {
    const { result, rerender } = renderHook(useChosenCodingModel, {
      initialProps: input({ savedRemoved: true }),
    });
    expect(result.current).toMatchObject({ lost: UNNAMED_MODEL, asks: true, listed: undefined });
    // Another window's pick is no answer; the choice itself, configured again, is.
    rerender(input({ savedId: "a" }));
    expect(result.current).toMatchObject({ lost: UNNAMED_MODEL, asks: true, listed: undefined });
    rerender(input({ savedId: "b", savedReturned: true, offered: models("a", "b") }));
    expect(result.current).toMatchObject({ asks: false, listed: "b" });
  });

  it("asks nothing while no other model can be chosen, and asks once one can", () => {
    const { result, rerender } = renderHook(useChosenCodingModel, {
      initialProps: input({ savedId: "b", offered: [] }),
    });
    expect(result.current).toMatchObject({ lost: "b", asks: false });
    rerender(input({ savedId: "b", offered: models("a") }));
    expect(result.current).toMatchObject({ lost: "b", asks: true });
  });

  it("lets a default it elected go, and holds the same model once the person picked it", () => {
    const { result, rerender } = renderHook(useChosenCodingModel, { initialProps: input({}) });
    act(() => result.current.adopted("a", true));
    rerender(input({ selectedId: "a", offered: models("c") }));
    expect(result.current.lost).toBeUndefined();
    act(() => result.current.picked());
    expect(result.current.lost).toBe("a");
  });

  describe("a default the window elected", () => {
    function electedA(
      known: Partial<ChosenCodingModelInput>,
    ): ReturnType<
      typeof renderHook<ReturnType<typeof useChosenCodingModel>, ChosenCodingModelInput>
    > {
      const hook = renderHook(useChosenCodingModel, { initialProps: input(known) });
      act(() => hook.result.current.adopted("a", true));
      hook.rerender(input({ selectedId: "a", ...known }));
      expect(hook.result.current.elected).toBe(true);
      return hook;
    }

    it("never takes a model another window saved later, also when it fails", () => {
      const { result, rerender } = electedA({});
      const configured = models("a", "b", "c");
      rerender(input({ selectedId: "a", savedId: "b", configured, offered: models("a", "c") }));
      expect(result.current.listed).toBeUndefined();
      rerender(input({ selectedId: "a", savedId: "b", configured, offered: models("c") }));
      expect(result.current).toMatchObject({ listed: undefined, lost: undefined });
    });

    it("gives way to the saved choice that could not be read before, but not during a run", () => {
      const { result, rerender } = electedA({ savedKnown: false });
      const late = { selectedId: "a", savedId: "b", offered: models("a", "b") };
      rerender(input({ ...late, running: true }));
      expect(result.current.listed).toBeUndefined();
      rerender(input(late));
      expect(result.current.listed).toBe("b");
      rerender(input({ ...late, offered: models("a") }));
      expect(result.current).toMatchObject({ lost: "b", asks: true });
    });

    it("gives way to a removed choice, but not during a run", () => {
      const { result, rerender } = electedA({ savedKnown: false });
      rerender(input({ selectedId: "a", savedRemoved: true, running: true }));
      expect(result.current).toMatchObject({ lost: undefined, asks: false });
      rerender(input({ selectedId: "a", savedRemoved: true }));
      expect(result.current).toMatchObject({ lost: UNNAMED_MODEL, asks: true, listed: undefined });
    });

    it("is the person's choice once the late answer names it, whatever another window saves", () => {
      const { result, rerender } = electedA({ savedKnown: false });
      const listed = { selectedId: "a", configured: models("a", "b") };
      rerender(input({ ...listed, savedId: "a" }));
      expect(result.current).toMatchObject({ listed: "a", elected: false });
      rerender(input({ ...listed, savedId: "b" }));
      expect(result.current.listed).toBe("a");
      rerender(input({ ...listed, savedId: "b", offered: models("b") }));
      expect(result.current.listed).toBe("a");
    });

    it("owes the choice that arrived during a run, not one another window saves meanwhile", () => {
      const { result, rerender } = electedA({ savedKnown: false });
      const listed = { selectedId: "a", offered: models("a", "b", "c") };
      rerender(input({ ...listed, savedId: "b", running: true }));
      rerender(input({ ...listed, savedId: "c", running: true }));
      rerender(input({ ...listed, savedId: "c" }));
      expect(result.current.listed).toBe("b");
    });

    it.each([
      { change: "gives way to another default", next: "c", offered: models("b", "c") },
      { change: "goes while no other can be elected", next: null, offered: [] },
    ])("still owes that choice when it $change during the run", ({ next, offered }) => {
      const { result, rerender } = electedA({ savedKnown: false });
      rerender(input({ selectedId: "a", savedId: "b", offered: models("a", "b"), running: true }));
      act(() => result.current.adopted(next, true));
      const configured = models("b", "c", "d");
      rerender(input({ selectedId: next, savedId: "d", configured, offered }));
      expect(result.current.listed).toBe("b");
    });

    it("owes the first answer also when the default went before it arrived", () => {
      const { result, rerender } = electedA({ savedKnown: false });
      act(() => result.current.adopted(null, true));
      const configured = models("b", "c");
      const reading = { configured: [], offered: [], loading: true, settled: false };
      rerender(input({ savedKnown: false, configured, offered: [] }));
      rerender(input({ savedId: "b", ...reading }));
      rerender(input({ savedId: "c", ...reading }));
      rerender(input({ savedId: "c", configured }));
      expect(result.current.listed).toBe("b");
    });

    it("owes the first answer also when another default replaced it before", () => {
      const { result, rerender } = electedA({ savedKnown: false });
      const configured = models("a", "b", "c");
      act(() => result.current.adopted("c", true));
      rerender(input({ selectedId: "c", savedKnown: false, configured, offered: configured }));
      rerender(input({ selectedId: "c", savedId: "b", configured, offered: configured }));
      expect(result.current.listed).toBe("b");
    });

    it("stands in for no choice once the server said there is none", () => {
      const { result, rerender } = electedA({ savedKnown: false });
      rerender(input({ selectedId: "a" }));
      rerender(input({ selectedId: "a", savedId: "b", offered: models("a", "b") }));
      expect(result.current.listed).toBeUndefined();
    });
  });
});

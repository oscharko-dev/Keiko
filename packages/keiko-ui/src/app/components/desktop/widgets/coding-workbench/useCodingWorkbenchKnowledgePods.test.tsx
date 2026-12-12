import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CapsuleListEntry, CapsuleSetListEntry } from "@/lib/local-knowledge-api";

import {
  knowledgePodChoices,
  knowledgeScopesOf,
  useCodingWorkbenchKnowledgePods,
} from "./useCodingWorkbenchKnowledgePods";

const mocks = vi.hoisted(() => ({
  catalog: {
    capsules: [] as readonly unknown[],
    capsuleSets: [] as readonly unknown[],
    loading: false,
    refreshing: false,
    loadError: null as unknown,
    refresh: vi.fn(),
    refreshOnPickerOpen: vi.fn(),
  },
}));
vi.mock("../../knowledge-catalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../knowledge-catalog")>();
  return { ...actual, useKnowledgeCatalog: (): typeof mocks.catalog => mocks.catalog };
});

function capsule(id: string, lifecycleState = "ready"): CapsuleListEntry {
  return {
    id,
    displayName: `Pod ${id}`,
    lifecycleState,
    sourceCount: 1,
    updatedAt: 1,
  } as unknown as CapsuleListEntry;
}
function set(id: string, capsuleCount = 2): CapsuleSetListEntry {
  return {
    id,
    displayName: `Set ${id}`,
    capsuleCount,
    composedAt: 1,
  } as unknown as CapsuleSetListEntry;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.catalog = {
    ...mocks.catalog,
    capsules: [capsule("specs"), capsule("fresh", "indexing")],
    capsuleSets: [set("all"), set("empty", 0)],
    loading: false,
    loadError: null,
  };
});

describe("Knowledge Pods for the next Coding run", () => {
  it("lists capsules and sets with their readiness and maps a selection to start scopes", () => {
    expect(
      knowledgePodChoices(
        [capsule("specs"), capsule("fresh", "indexing")],
        [set("all"), set("empty", 0)],
      ),
    ).toEqual([
      { id: "capsule:specs", name: "Pod specs", ready: true },
      { id: "capsule:fresh", name: "Pod fresh", ready: false },
      { id: "capsule-set:all", name: "Set all", ready: true },
      { id: "capsule-set:empty", name: "Set empty", ready: false },
    ]);
    expect(knowledgeScopesOf(["capsule:specs", "capsule-set:all", "folder:x"])).toEqual([
      { kind: "capsule", capsuleId: "specs" },
      { kind: "capsule-set", capsuleSetId: "all" },
    ]);
  });

  it("starts with none, sends what is switched on, and drops a Pod that stops being ready", () => {
    const { result, rerender } = renderHook(() => useCodingWorkbenchKnowledgePods());
    expect(result.current.knowledgeScopes).toBeUndefined();
    act(() => {
      result.current.menu.onToggle("capsule:specs", true);
      result.current.menu.onToggle("capsule-set:all", true);
      result.current.menu.onToggle("capsule:fresh", true);
    });
    expect(result.current.menu.selected).toEqual(["capsule:specs", "capsule-set:all"]);
    expect(result.current.knowledgeScopes).toEqual([
      { kind: "capsule", capsuleId: "specs" },
      { kind: "capsule-set", capsuleSetId: "all" },
    ]);
    act(() => {
      result.current.menu.onToggle("capsule-set:all", false);
    });
    expect(result.current.knowledgeScopes).toEqual([{ kind: "capsule", capsuleId: "specs" }]);
    mocks.catalog = { ...mocks.catalog, capsules: [capsule("specs", "stale")] };
    rerender();
    expect(result.current.knowledgeScopes).toBeUndefined();
    mocks.catalog = { ...mocks.catalog, capsules: [capsule("specs")], loadError: new Error("x") };
    rerender();
    expect(result.current.menu.failed).toBe(true);
    expect(result.current.knowledgeScopes).toBeUndefined();
  });

  it("refreshes the list when the menu opens", () => {
    const { result } = renderHook(() => useCodingWorkbenchKnowledgePods());
    result.current.reload();
    expect(mocks.catalog.refreshOnPickerOpen).toHaveBeenCalledTimes(1);
  });
});

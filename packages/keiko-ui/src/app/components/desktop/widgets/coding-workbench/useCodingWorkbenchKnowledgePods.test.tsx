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
    loaded: true,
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
    knowledgePod: { readiness: lifecycleState, deniedModelOperations: [] },
  } as unknown as CapsuleListEntry;
}
function set(id: string, capsuleCount = 2): CapsuleSetListEntry {
  return {
    id,
    displayName: `Set ${id}`,
    capsuleCount,
    composedAt: 1,
    knowledgePod: {
      readiness: capsuleCount > 0 ? "ready" : "unavailable",
      deniedModelOperations: [],
    },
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
    loaded: true,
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

  it("starts with none and sends every Pod shown switched on, ready or not", () => {
    const { result, rerender } = renderHook(() => useCodingWorkbenchKnowledgePods());
    expect(result.current.knowledgeScopes).toBeUndefined();
    // A new pick needs the Pod listed ready (admitsNewPick): an indexing Pod is refused.
    act(() => {
      result.current.menu.onToggle("capsule:fresh", true);
    });
    expect(result.current.knowledgeScopes).toBeUndefined();
    mocks.catalog = { ...mocks.catalog, capsules: [capsule("specs"), capsule("fresh")] };
    rerender();
    act(() => {
      result.current.menu.onToggle("capsule:specs", true);
      result.current.menu.onToggle("capsule-set:all", true);
      result.current.menu.onToggle("capsule:fresh", true);
    });
    // Picked while ready, it stops being ready: it stays switched on and goes to the server.
    mocks.catalog = {
      ...mocks.catalog,
      capsules: [capsule("specs"), capsule("fresh", "indexing")],
    };
    rerender();
    expect(result.current.menu.selected).toEqual(["capsule:specs", "capsule-set:all"]);
    expect(result.current.menu.held).toEqual(["capsule:fresh"]);
    // The held Pod goes to the server too, which refuses the start while it is unavailable.
    expect(result.current.knowledgeScopes).toEqual([
      { kind: "capsule", capsuleId: "specs" },
      { kind: "capsule-set", capsuleSetId: "all" },
      { kind: "capsule", capsuleId: "fresh" },
    ]);
    act(() => {
      result.current.menu.onToggle("capsule-set:all", false);
      result.current.menu.onToggle("capsule:fresh", false);
    });
    expect(result.current.knowledgeScopes).toEqual([{ kind: "capsule", capsuleId: "specs" }]);
    // A Pod that stops being ready stays switched on and stays in the request.
    mocks.catalog = { ...mocks.catalog, capsules: [capsule("specs", "stale")] };
    rerender();
    expect(result.current.menu.held).toEqual(["capsule:specs"]);
    expect(result.current.knowledgeScopes).toEqual([{ kind: "capsule", capsuleId: "specs" }]);
    // An unreadable catalog never drops the person's picks from the request.
    mocks.catalog = { ...mocks.catalog, capsules: [capsule("specs")], loadError: new Error("x") };
    rerender();
    expect(result.current.menu.failed).toBe(true);
    expect(result.current.knowledgeScopes).toEqual([{ kind: "capsule", capsuleId: "specs" }]);
    // Only a Pod deleted from a catalog that was read leaves the request.
    mocks.catalog = { ...mocks.catalog, capsules: [], loadError: null };
    rerender();
    expect(result.current.knowledgeScopes).toBeUndefined();
  });

  it("refreshes the list when the menu opens", () => {
    const { result } = renderHook(() => useCodingWorkbenchKnowledgePods());
    result.current.reload();
    expect(mocks.catalog.refreshOnPickerOpen).toHaveBeenCalledTimes(1);
  });

  it("offers neither a sealed ready capsule nor a set with a stale member", () => {
    const sealed = {
      ...capsule("sealed"),
      knowledgePod: { deniedModelOperations: ["rawContentRelease"] },
    } as unknown as CapsuleListEntry;
    const noSynthesis = {
      ...capsule("quiet"),
      knowledgePod: { deniedModelOperations: ["answerSynthesis"] },
    } as unknown as CapsuleListEntry;
    const staleMember = {
      ...set("mixed"),
      knowledgePod: { readiness: "stale", deniedModelOperations: [] },
    } as unknown as CapsuleSetListEntry;
    const readySet = {
      ...set("good"),
      knowledgePod: { readiness: "degraded", deniedModelOperations: [] },
    } as unknown as CapsuleSetListEntry;
    // A set's policy is resolved across its members: one sealed member seals the set.
    const sealedMember = {
      ...set("sealed"),
      knowledgePod: { readiness: "ready", deniedModelOperations: ["answerSynthesis"] },
    } as unknown as CapsuleSetListEntry;
    expect(
      knowledgePodChoices([sealed, noSynthesis], [staleMember, readySet, sealedMember]),
    ).toEqual([
      { id: "capsule:sealed", name: "Pod sealed", ready: false, unavailable: "policy-denied" },
      { id: "capsule:quiet", name: "Pod quiet", ready: false, unavailable: "policy-denied" },
      { id: "capsule-set:mixed", name: "Set mixed", ready: false },
      { id: "capsule-set:good", name: "Set good", ready: true },
      { id: "capsule-set:sealed", name: "Set sealed", ready: false, unavailable: "policy-denied" },
    ]);
  });

  it("offers no Pod or set whose summary the server did not send", () => {
    const { knowledgePod: _pod, ...bareCapsule } = capsule("bare");
    const { knowledgePod: _set, ...bareSet } = set("bare");
    expect(knowledgePodChoices([bareCapsule], [bareSet])).toEqual([
      { id: "capsule:bare", name: "Pod bare", ready: false },
      { id: "capsule-set:bare", name: "Set bare", ready: false },
    ]);
  });

  it("takes at most the contract's number of Pods and never cuts the person's selection", () => {
    mocks.catalog = {
      ...mocks.catalog,
      capsules: Array.from({ length: 17 }, (_, index) => capsule(`p${String(index)}`)),
      capsuleSets: [],
    };
    const { result } = renderHook(() => useCodingWorkbenchKnowledgePods());
    expect(result.current.menu.limit).toBe(16);
    act(() => {
      for (let index = 0; index < 17; index += 1) {
        result.current.menu.onToggle(`capsule:p${String(index)}`, true);
      }
    });
    expect(result.current.menu.selected).toHaveLength(16);
    expect(result.current.menu.selected).not.toContain("capsule:p16");
    act(() => {
      result.current.menu.onToggle("capsule:p0", false);
      result.current.menu.onToggle("capsule:p16", true);
    });
    expect(result.current.menu.selected).toHaveLength(16);
    expect(result.current.menu.selected).toContain("capsule:p16");
    expect(result.current.knowledgeScopes).toHaveLength(16);
  });

  it("keeps a chosen Pod that is unavailable for now in its place, so its return never passes the limit", () => {
    const sixteen = Array.from({ length: 16 }, (_, index) => capsule(`p${String(index)}`));
    mocks.catalog = { ...mocks.catalog, capsules: [...sixteen, capsule("spare")], capsuleSets: [] };
    const { result, rerender } = renderHook(() => useCodingWorkbenchKnowledgePods());
    act(() => {
      for (let index = 0; index < 16; index += 1)
        result.current.menu.onToggle(`capsule:p${String(index)}`, true);
    });
    expect(result.current.menu.selected).toHaveLength(16);
    // One chosen Pod re-indexes: it is held, not read, and still holds its place.
    mocks.catalog = {
      ...mocks.catalog,
      capsules: [capsule("p0", "indexing"), ...sixteen.slice(1), capsule("spare")],
    };
    rerender();
    expect(result.current.menu.selected).toHaveLength(15);
    expect(result.current.menu.held).toEqual(["capsule:p0"]);
    expect(result.current.knowledgeScopes).toHaveLength(16);
    act(() => {
      result.current.menu.onToggle("capsule:spare", true);
    });
    expect(result.current.menu.selected).not.toContain("capsule:spare");
    // When it is ready again the run reads exactly the 16 the person chose.
    mocks.catalog = { ...mocks.catalog, capsules: [...sixteen, capsule("spare")] };
    rerender();
    expect(result.current.knowledgeScopes).toHaveLength(16);
    // Switching the held Pod off frees its place for another.
    mocks.catalog = {
      ...mocks.catalog,
      capsules: [capsule("p0", "indexing"), ...sixteen.slice(1), capsule("spare")],
    };
    rerender();
    act(() => {
      result.current.menu.onToggle("capsule:p0", false);
    });
    act(() => {
      result.current.menu.onToggle("capsule:spare", true);
    });
    expect(result.current.menu.held).toEqual([]);
    expect(result.current.knowledgeScopes).toHaveLength(16);
    // A Pod deleted from the catalog holds no place.
    mocks.catalog = {
      ...mocks.catalog,
      capsules: [...sixteen.slice(2), capsule("spare"), capsule("new")],
    };
    rerender();
    act(() => {
      result.current.menu.onToggle("capsule:new", true);
    });
    expect(result.current.menu.selected).toContain("capsule:new");
  });
});

// #4698 audit: a Retry states its whole selection, so a list that cannot say a Pod is gone must
// never narrow it. Only a list read without failure that no longer names the Pod drops it.
describe("a Knowledge Pod pick filled from a recovered run", () => {
  const SEEDED = [
    { kind: "capsule", capsuleId: "specs" },
    { kind: "capsule-set", capsuleSetId: "all" },
  ] as const;

  it.each([
    ["never read", { capsules: [], capsuleSets: [], loaded: false }],
    ["loading", { capsules: [], capsuleSets: [], loading: true, loaded: false }],
    ["failed", { capsules: [], capsuleSets: [], loadError: new Error("offline"), loaded: false }],
    ["not ready", { capsules: [capsule("specs", "indexing")], capsuleSets: [set("all", 0)] }],
  ])("keeps every pick in the request while the list is %s", (_state, catalog) => {
    mocks.catalog = { ...mocks.catalog, ...catalog };
    const { result } = renderHook(() => useCodingWorkbenchKnowledgePods());
    act(() => result.current.seed(SEEDED));
    expect(result.current.knowledgeScopes).toEqual(SEEDED);
  });

  it("drops only a Pod that a list read without failure no longer names", () => {
    mocks.catalog = { ...mocks.catalog, capsules: [capsule("specs")], capsuleSets: [] };
    const { result } = renderHook(() => useCodingWorkbenchKnowledgePods());
    act(() => result.current.seed(SEEDED));
    expect(result.current.knowledgeScopes).toEqual([{ kind: "capsule", capsuleId: "specs" }]);
  });

  it("keeps a dropped pick dropped when a later read lists the Pod again", () => {
    mocks.catalog = { ...mocks.catalog, capsules: [], capsuleSets: [] };
    const { result, rerender } = renderHook(() => useCodingWorkbenchKnowledgePods());
    act(() => result.current.seed([{ kind: "capsule", capsuleId: "specs" }]));
    expect(result.current.knowledgeScopes).toBeUndefined();
    mocks.catalog = { ...mocks.catalog, capsules: [capsule("specs")] };
    rerender();
    expect(result.current.knowledgeScopes).toBeUndefined();
  });
});

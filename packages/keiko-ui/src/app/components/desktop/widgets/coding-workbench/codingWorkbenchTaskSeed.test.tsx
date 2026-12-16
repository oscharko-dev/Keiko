import { afterEach, describe, expect, it, vi } from "vitest";
import { CODING_WORKBENCH_TASK_INTENT_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ChatMessage } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { AppWindow } from "../../windows/types";
import { allocatedCodingWindow, codingTaskHandoffCfg } from "../../hooks/codingWorkbenchSlots";
import {
  parsePersistedWindows,
  sanitizePersistedWorkspace,
} from "../../hooks/workspace-persistence";
import {
  seededDraft,
  taskSeedGate,
  useCodingWorkbenchTaskSeed,
  useWindowTaskSeed,
  type CodingWorkbenchTaskSeed,
  type CodingWorkbenchTaskSeedGate,
  type CodingWorkbenchTaskSeedNotice,
  type CodingWorkbenchTaskSeedOverflow,
} from "./codingWorkbenchTaskSeed";

const reported = vi.hoisted(() => vi.fn());
const diagnostic = vi.hoisted(() => vi.fn());
const custody = vi.hoisted(() => ({
  read: vi.fn(),
  write: vi.fn(),
  readSource: vi.fn(),
}));
vi.mock("@/lib/api", async (actual) => ({
  ...(await actual<typeof import("@/lib/api")>()),
  fetchChatHandoffMessage: custody.readSource,
}));
vi.mock("@/lib/chat-draft-api", async (actual) => ({
  ...(await actual<typeof import("@/lib/chat-draft-api")>()),
  readCodingWorkbenchDraft: custody.read,
  writeCodingWorkbenchDraft: custody.write,
}));
vi.mock("@/lib/client-diagnostics", () => ({
  reportClientDiagnostic: diagnostic,
}));
vi.mock("@/lib/coding-workbench-interaction", () => ({
  reportCodingWorkbenchInteraction: reported,
}));

afterEach(() => {
  cleanup();
  reported.mockReset();
  diagnostic.mockReset();
  custody.read.mockReset();
  custody.write.mockReset();
  custody.readSource.mockReset();
});

describe("seededDraft", () => {
  it("uses the handed-over text alone for an empty draft", () => {
    expect(seededDraft("", "Fix the parser")).toBe("Fix the parser");
    expect(seededDraft(" \n ", "Fix the parser")).toBe("Fix the parser");
  });

  it("keeps the person's own words and appends the text after a blank line", () => {
    expect(seededDraft("My notes  \n", "Fix the parser")).toBe("My notes\n\nFix the parser");
  });
});

interface Props {
  readonly seed: CodingWorkbenchTaskSeed | undefined;
  readonly draft: string;
  readonly gate?: CodingWorkbenchTaskSeedGate;
}

function renderSeed(initial: Props): {
  readonly setDraft: ReturnType<typeof vi.fn<(value: string) => void>>;
  readonly onHandled: ReturnType<typeof vi.fn<() => void>>;
  readonly rerender: (props: Props) => void;
  readonly waiting: () => CodingWorkbenchTaskSeedNotice;
} {
  const setDraft = vi.fn<(value: string) => void>();
  const onHandled = vi.fn<() => void>();
  const { rerender, result } = renderHook(
    ({ seed, draft, gate = "apply" }: Props) =>
      useCodingWorkbenchTaskSeed(seed, draft, setDraft, onHandled, gate),
    { initialProps: initial },
  );
  return { setDraft, onHandled, rerender, waiting: () => result.current };
}

function pendingHandoff(
  waiting: () => CodingWorkbenchTaskSeedNotice,
): CodingWorkbenchTaskSeedOverflow {
  const notice = waiting();
  if (typeof notice !== "object" || notice?.kind !== "overflow")
    throw new Error("Chat handoff is not pending");
  return notice;
}

describe("useCodingWorkbenchTaskSeed", () => {
  it("fills the draft once per handoff and reports it body-free", () => {
    const seed = { id: "seed:1", text: "Fix the parser" };
    const { setDraft, onHandled, rerender } = renderSeed({ seed, draft: "" });
    expect(setDraft).toHaveBeenCalledExactlyOnceWith("Fix the parser");
    expect(onHandled).toHaveBeenCalledTimes(1);
    expect(reported).toHaveBeenCalledExactlyOnceWith({
      interaction: "task-seeded",
      appended: false,
    });
    rerender({ seed: { ...seed }, draft: "Fix the parser" });
    expect(setDraft).toHaveBeenCalledTimes(1);
    expect(reported).toHaveBeenCalledTimes(1);
  });

  it("appends a second handoff to the person's draft", () => {
    const { setDraft, rerender } = renderSeed({ seed: undefined, draft: "" });
    expect(setDraft).not.toHaveBeenCalled();
    rerender({ seed: { id: "seed:2", text: "Add a test" }, draft: "Fix the parser" });
    expect(setDraft).toHaveBeenCalledExactlyOnceWith("Fix the parser\n\nAdd a test");
    expect(reported).toHaveBeenCalledExactlyOnceWith({
      interaction: "task-seeded",
      appended: true,
    });
  });

  it.each([
    { length: CODING_WORKBENCH_TASK_INTENT_MAX_CHARS + 1, draft: "", reason: "seed-too-long" },
    {
      length: CODING_WORKBENCH_TASK_INTENT_MAX_CHARS,
      draft: "Keep my notes",
      reason: "draft-too-full",
    },
  ])(
    "holds a complete Chat handoff when it would exceed the shared limit: $reason",
    ({ length, draft, reason }) => {
      const seed = { id: "seed:overflow", text: "x".repeat(length) };
      const { setDraft, onHandled, waiting } = renderSeed({ seed, draft });

      expect(setDraft).not.toHaveBeenCalled();
      expect(onHandled).not.toHaveBeenCalled();
      expect(waiting()).toMatchObject({ kind: "overflow", reason, text: seed.text });
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith(
        "[keiko] Chat handoff held at the Workbench prompt limit.",
      );
    },
  );

  it("accepts a complete handoff when the saved draft and separator fill the exact shared limit", () => {
    const seed = {
      id: "seed:at-limit",
      text: "x".repeat(CODING_WORKBENCH_TASK_INTENT_MAX_CHARS - "Hi  \n\n".length),
    };
    const { setDraft, onHandled } = renderSeed({ seed, draft: "Hi  " });

    expect(setDraft).toHaveBeenCalledExactlyOnceWith("Hi  \n\n" + seed.text);
    expect(onHandled).toHaveBeenCalledOnce();
  });

  it("adds only the chosen text and preserves every byte of the existing draft", () => {
    const seed = {
      id: "seed:overflow",
      text: "x".repeat(CODING_WORKBENCH_TASK_INTENT_MAX_CHARS + 1),
    };
    const { setDraft, onHandled, waiting } = renderSeed({ seed, draft: "Preserve my draft  " });
    const first = pendingHandoff(waiting);
    expect(first.canAdd).toBe(false);
    expect(first.add()).toBe(false);
    act(() => first.edit("A selected excerpt "));
    const edited = pendingHandoff(waiting);
    expect(edited.canAdd).toBe(true);
    expect(edited.add()).toBe(true);
    expect(edited.add()).toBe(false);
    expect(setDraft).toHaveBeenCalledExactlyOnceWith("Preserve my draft  \n\nA selected excerpt ");
    expect(onHandled).toHaveBeenCalledOnce();
  });

  it("holds the complete text for explicit review after shortening the draft", () => {
    const seed = {
      id: "seed:overflow",
      text: "x".repeat(CODING_WORKBENCH_TASK_INTENT_MAX_CHARS),
    };
    const { setDraft, onHandled, rerender, waiting } = renderSeed({ seed, draft: "Draft" });
    rerender({ seed, draft: "" });

    expect(setDraft).not.toHaveBeenCalled();
    expect(onHandled).not.toHaveBeenCalled();
    expect(waiting()).toMatchObject({ reason: "ready", canAdd: true, text: seed.text });
    expect(pendingHandoff(waiting).add()).toBe(true);
    expect(setDraft).toHaveBeenCalledExactlyOnceWith(seed.text);
  });

  it("allows deliberate dismissal only while the matching handoff owns recovery", () => {
    const text = "x".repeat(CODING_WORKBENCH_TASK_INTENT_MAX_CHARS + 1);
    const seed = { id: "seed:overflow", text };
    const { setDraft, onHandled, rerender, waiting } = renderSeed({ seed, draft: "Draft" });
    const notice = pendingHandoff(waiting);
    act(() => notice.edit("Chosen text"));
    const edited = pendingHandoff(waiting);
    rerender({ seed, draft: "Draft", gate: "held" });
    expect(edited.add()).toBe(false);
    expect(edited.dismiss()).toBe(false);
    rerender({ seed, draft: "Draft", gate: "apply" });
    expect(pendingHandoff(waiting).text).toBe("Chosen text");

    rerender({ seed: { id: "seed:replacement", text }, draft: "Draft" });
    expect(edited.add()).toBe(false);
    expect(edited.dismiss()).toBe(false);
    act(() => edited.edit("Stale text"));
    expect(pendingHandoff(waiting).text).toBe(text);
    expect(pendingHandoff(waiting).dismiss()).toBe(true);
    expect(setDraft).not.toHaveBeenCalled();
    expect(onHandled).toHaveBeenCalledOnce();
  });

  // A closed window can leave a live run in the slot a new window receives: the handed-over text
  // must never become that run's follow-up.
  it("holds a handoff while the slot's run is unread or shown, and fills it once the person leaves", () => {
    const seed = { id: "seed:3", text: "Fix the parser" };
    const { setDraft, onHandled, rerender, waiting } = renderSeed({
      seed,
      draft: "",
      gate: "wait",
    });
    expect(setDraft).not.toHaveBeenCalled();
    expect(waiting()).toBeNull();
    rerender({ seed, draft: "", gate: "held" });
    expect(setDraft).not.toHaveBeenCalled();
    expect(onHandled).not.toHaveBeenCalled();
    expect(waiting()).toBe("held");
    rerender({ seed, draft: "", gate: "apply" });
    expect(setDraft).toHaveBeenCalledExactlyOnceWith("Fix the parser");
    expect(onHandled).toHaveBeenCalledTimes(1);
    rerender({ seed, draft: "Fix the parser", gate: "held" });
    expect(waiting()).toBeNull();
  });

  // A failed first read on a reused slot says nothing about the run a later read restores: the
  // handoff waits, visibly, until a read succeeds.
  it("keeps a handoff pending after a failed slot read until a read succeeds", () => {
    const seed = { id: "seed:4", text: "Fix the parser" };
    const { setDraft, onHandled, rerender, waiting } = renderSeed({
      seed,
      draft: "",
      gate: "unread",
    });
    expect(setDraft).not.toHaveBeenCalled();
    expect(onHandled).not.toHaveBeenCalled();
    expect(waiting()).toBe("unread");
    rerender({ seed, draft: "", gate: "held" });
    expect(setDraft).not.toHaveBeenCalled();
    expect(waiting()).toBe("held");
  });
});

describe("taskSeedGate", () => {
  it("waits for the slot's read, holds while a run or task is shown, else applies", () => {
    expect(taskSeedGate("idle", "fresh", false)).toBe("wait");
    expect(taskSeedGate("loading", "task", false)).toBe("wait");
    expect(taskSeedGate("ready", "task", false)).toBe("held");
    expect(taskSeedGate("ready", "fresh", false)).toBe("apply");
    expect(taskSeedGate("empty", "fresh", false)).toBe("apply");
    expect(taskSeedGate("error", "fresh", false)).toBe("unread");
    expect(taskSeedGate("unavailable", "fresh", false)).toBe("unread");
    expect(taskSeedGate("error", "task", false)).toBe("held");
  });

  // #4698 review: a reused slot's first render shows no task yet while its run names one the
  // history owner has not resolved; the draft waits instead of filling that task's composer.
  it("waits while the history owner has not resolved the slot's task, and says so when it fails", () => {
    expect(taskSeedGate("ready", "pending", false)).toBe("wait");
    expect(taskSeedGate("empty", "pending", false)).toBe("wait");
    expect(taskSeedGate("ready", "unread", false)).toBe("unread");
  });

  // #4698 review: applied before the saved draft is read, the handoff would race that draft into a
  // conflict; it waits for the base whatever the slot shows.
  it("waits while the window's saved draft is still being read", () => {
    expect(taskSeedGate("empty", "fresh", true)).toBe("wait");
    expect(taskSeedGate("ready", "fresh", true)).toBe("wait");
    expect(taskSeedGate("ready", "task", true)).toBe("wait");
  });
});

const REFERENCE = {
  chatId: "chat-source",
  messageId: "assistant-source",
  projectPath: "/repos/source-chat",
  version: 1,
};

function reviewDraft(text: string, messageId = REFERENCE.messageId): string {
  const source = { id: "handoff-restore", ...REFERENCE, messageId };
  return `${JSON.stringify(source)}\n${text}`;
}

function realHandoffWindow(original: string): AppWindow {
  return {
    ...allocatedCodingWindow(1, codingTaskHandoffCfg(original, "handoff-restore", REFERENCE)),
    type: "coding",
    x: 10,
    y: 20,
    w: 400,
    h: 300,
    z: 1,
    max: false,
    zoom: 1,
  };
}

function persistedHandoffWindow(window: AppWindow): AppWindow {
  const layout = sanitizePersistedWorkspace([window], []);
  const serialized = JSON.stringify(layout.wins);
  expect(serialized).not.toContain(window.cfg["taskSeed"]);
  const restored = parsePersistedWindows(serialized)?.[0];
  if (restored === undefined) throw new Error("Expected a restored Workbench slot");
  return restored;
}

function historicalAssistant(original: string): ChatMessage {
  return {
    chatId: REFERENCE.chatId,
    id: REFERENCE.messageId,
    role: "assistant",
    timestamp: 2,
    content: "Later regenerated answer",
    responseVersion: 2,
    responseVersions: [
      { version: 1, content: original, timestamp: 1 },
      { version: 2, content: "Later regenerated answer", timestamp: 2, supersedesVersion: 1 },
    ],
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  };
}

interface WindowSeedTest {
  readonly result: { readonly current: CodingWorkbenchTaskSeedNotice };
  readonly unmount: () => void;
  readonly applied: ReturnType<typeof vi.fn<(text: string) => void>>;
  readonly updateCfg: ReturnType<typeof vi.fn>;
}

function renderWindowSeed(window: AppWindow): WindowSeedTest {
  const applied = vi.fn<(text: string) => void>();
  const updateCfg = vi.fn();
  const view = renderHook(() => {
    const handoff = useWindowTaskSeed(window.cfg, { windowId: window.id, updateCfg });
    return useCodingWorkbenchTaskSeed(
      handoff.seed,
      "My existing draft",
      applied,
      handoff.handled,
      "apply",
    );
  });
  return { ...view, applied, updateCfg };
}

async function readyReview(
  view: ReturnType<typeof renderWindowSeed>,
): Promise<CodingWorkbenchTaskSeedOverflow> {
  await waitFor(() => expect(view.result.current).toMatchObject({ kind: "overflow" }));
  return pendingHandoff(() => view.result.current);
}

describe("private Chat handoff through Workbench layout reload", () => {
  it("round-trips the edited excerpt and requires an explicit Add in the original slot", async () => {
    const original = "A".repeat(CODING_WORKBENCH_TASK_INTENT_MAX_CHARS + 1);
    const window = realHandoffWindow(original);
    let saved = { text: "", revision: 0 };
    custody.read.mockImplementation(() => Promise.resolve(saved));
    custody.write.mockImplementation(
      (_key: string, update: { readonly text: string; readonly expectedRevision: number }) => {
        expect(update.expectedRevision).toBe(saved.revision);
        saved = { text: update.text, revision: saved.revision + 1 };
        return Promise.resolve(saved);
      },
    );
    custody.readSource.mockResolvedValue({ messages: [historicalAssistant(original)] });
    const initial = renderWindowSeed(window);
    const pending = await readyReview(initial);
    expect(pending.text).toBe(original);
    act(() => pending.edit("My shortened excerpt"));
    await act(async () => {
      await (await readyReview(initial)).persistence?.prepareClose();
    });
    expect(custody.write).toHaveBeenCalledWith("coding-handoff-slot-1", {
      text: reviewDraft("My shortened excerpt"),
      expectedRevision: 0,
    });
    initial.unmount();

    const restored = renderWindowSeed(persistedHandoffWindow(window));
    const restoredReview = await readyReview(restored);
    expect(custody.readSource).toHaveBeenCalledWith(
      expect.objectContaining(REFERENCE),
      expect.any(AbortSignal),
    );
    expect(restoredReview.text).toBe("My shortened excerpt");
    expect(restoredReview.canAdd).toBe(true);
    expect(restored.applied).not.toHaveBeenCalled();
    expect(restored.updateCfg).not.toHaveBeenCalled();
    act(() => {
      expect(restoredReview.add()).toBe(true);
    });
    expect(restored.applied).toHaveBeenCalledExactlyOnceWith(
      "My existing draft\n\nMy shortened excerpt",
    );
    expect(restored.updateCfg).toHaveBeenCalledExactlyOnceWith({
      taskSeed: undefined,
      taskSeedId: undefined,
      taskSeedReference: undefined,
    });
  });

  it("restores the selected historical reply, and allows dismissal without applying it", async () => {
    custody.read.mockResolvedValue({
      text: reviewDraft("Foreign excerpt", "different-message"),
      revision: 40,
    });
    custody.readSource.mockResolvedValue({
      messages: [historicalAssistant("Selected historical version")],
    });
    const restored = renderWindowSeed(
      persistedHandoffWindow(realHandoffWindow("Selected historical version")),
    );
    const review = await readyReview(restored);
    expect(review.text).toBe("Selected historical version");
    expect(restored.applied).not.toHaveBeenCalled();
    act(() => {
      expect(review.dismiss()).toBe(true);
    });
    expect(restored.applied).not.toHaveBeenCalled();
    expect(custody.write).not.toHaveBeenCalled();
    expect(restored.updateCfg).toHaveBeenCalledWith(
      expect.objectContaining({ taskSeedReference: undefined }),
    );
  });

  it("fails closed if the exact version is withheld, then rechecks the same reference on Retry", async () => {
    custody.read.mockResolvedValue({
      text: reviewDraft("An older private excerpt"),
      revision: 1,
    });
    const { responseVersions: _versions, ...current } = historicalAssistant("Unavailable version");
    custody.readSource
      .mockResolvedValueOnce({ messages: [current] })
      .mockResolvedValueOnce({ messages: [historicalAssistant("Recovered version")] });
    const restored = renderWindowSeed(
      persistedHandoffWindow(realHandoffWindow("Unavailable version")),
    );
    await waitFor(() =>
      expect(restored.result.current).toMatchObject({ kind: "source-unavailable" }),
    );
    const unread = restored.result.current;
    if (typeof unread !== "object" || unread?.kind !== "source-unavailable")
      throw new Error("Expected an unavailable Chat handoff");
    expect(restored.applied).not.toHaveBeenCalled();
    act(() => unread.retry());
    const review = await readyReview(restored);
    expect(review.text).toBe("An older private excerpt");
    expect(custody.readSource).toHaveBeenCalledTimes(2);
    expect(restored.applied).not.toHaveBeenCalled();
  });
});

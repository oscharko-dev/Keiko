import { chatTurnEndAnswerFingerprint } from "@oscharko-dev/keiko-contracts/bff-wire";
import { createHash } from "node:crypto";
import { useCallback, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CODING_WORKBENCH_TASK_INTENT_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ChatDraft, ChatMessage } from "@oscharko-dev/keiko-contracts/bff-wire";
import { ApiError } from "@/lib/api";
import type { AppWindow } from "../../windows/types";
import { seededDraft } from "../../hooks/chat-draft-state";
import { useWorkspace } from "../../hooks/useWorkspace";
import { allocatedCodingWindow, codingTaskHandoffCfg } from "../../hooks/codingWorkbenchSlots";
import {
  parsePersistedWindows,
  sanitizePersistedWorkspace,
} from "../../hooks/workspace-persistence";
import {
  taskSeedGate,
  useCodingWorkbenchTaskSeed,
  useWindowTaskSeed,
  type CodingWorkbenchTaskSeed,
  type CommitTaskHandoff,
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
vi.mock("@/lib/client-diagnostics", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-diagnostics")>()),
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

const HANDOFF_SOURCE = { id: "handoff-restore", ...REFERENCE };

function handoffBinding(messageId = REFERENCE.messageId): string {
  const source = { ...HANDOFF_SOURCE, messageId };
  return createHash("sha256").update(JSON.stringify(source)).digest("hex");
}

function reviewDraft(text: string, messageId = REFERENCE.messageId): string {
  return `${handoffBinding(messageId)}\n${text}`;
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

function persistedOwnedHandoffWindow(original: string): AppWindow {
  const window = realHandoffWindow(original);
  return persistedHandoffWindow({
    ...window,
    cfg: { ...window.cfg, taskSeedReference: JSON.stringify(HANDOFF_SOURCE) },
  });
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
  readonly rerender: (window: AppWindow) => void;
  readonly applied: ReturnType<typeof vi.fn<(text: string) => void>>;
  readonly updateCfg: ReturnType<typeof vi.fn<(patch: AppWindow["cfg"]) => void>>;
}

function renderWindowSeed(window: AppWindow, commit?: CommitTaskHandoff): WindowSeedTest {
  const applied = vi.fn<(text: string) => void>();
  const updateCfg = vi.fn<(patch: AppWindow["cfg"]) => void>();
  const apply: CommitTaskHandoff =
    commit ??
    ((_draft, text): Promise<boolean> => {
      applied(text);
      return Promise.resolve(true);
    });
  const view = renderHook(
    (current: AppWindow) => {
      const handoff = useWindowTaskSeed(current.cfg, {
        windowId: current.id,
        updateCfg: (patch) => updateCfg(patch),
      });
      return useCodingWorkbenchTaskSeed(
        handoff.seed,
        "My existing draft",
        applied,
        handoff.handled,
        "apply",
        apply,
      );
    },
    { initialProps: window },
  );
  return { ...view, applied, updateCfg, rerender: (current) => view.rerender(current) };
}

async function readyReview(
  view: ReturnType<typeof renderWindowSeed>,
): Promise<CodingWorkbenchTaskSeedOverflow> {
  await waitFor(() => expect(view.result.current).toMatchObject({ kind: "overflow" }));
  return pendingHandoff(() => view.result.current);
}

describe("private Chat handoff through Workbench layout reload", () => {
  it("keeps a regenerated answer free of the first response's notices on reload", async () => {
    const text = "Later regenerated answer";
    custody.readSource.mockResolvedValue({
      messages: [historicalAssistant("Original private Chat reply")],
      handoffTurn: {
        claimNotice: "no-jira-create",
        turnEnd: {
          reason: "deadline",
          answer: chatTurnEndAnswerFingerprint(text),
          completed: [],
          unconfirmed: [],
          unsettled: [],
          notDone: [],
          moreCount: 0,
          readCount: 0,
          refusedCount: 0,
        },
      },
    });
    const source = { ...HANDOFF_SOURCE, version: 2, turnUserMessageId: "user-1" };
    const cfg = { taskSeedReference: JSON.stringify(source), taskSeedId: source.id };
    const view = renderHook(() =>
      useWindowTaskSeed(cfg, { windowId: "w-1", updateCfg: () => undefined }),
    );
    await waitFor(() => expect(view.result.current.seed?.text).toBe(text));
  });

  // #4885: a restored handoff says that the answer was cut, for a regenerated version as well.
  it("restores the note of an answer the model cut at its length limit", async () => {
    const text = "Later regenerated answer";
    const answer = chatTurnEndAnswerFingerprint(text);
    custody.readSource.mockResolvedValue({
      messages: [historicalAssistant("Original private Chat reply")],
      handoffTurn: { cutAnswers: [{ reason: "length", answer }] },
    });
    const source = { ...HANDOFF_SOURCE, version: 2, turnUserMessageId: "user-1" };
    const cfg = { taskSeedReference: JSON.stringify(source), taskSeedId: source.id };
    const view = renderHook(() =>
      useWindowTaskSeed(cfg, { windowId: "w-1", updateCfg: () => undefined }),
    );
    await waitFor(() => expect(view.result.current.seed?.text).toContain("not complete"));
    expect(view.result.current.seed?.text).toContain(text);
  });

  it("keeps a reused slot's source transient until the claim is acknowledged", async () => {
    const original = "Original private Chat reply";
    const live = realHandoffWindow(original);
    let saved: ChatDraft = { text: `handoff-settled:${"c".repeat(64)}`, revision: 3 };
    let acknowledge: (() => void) | undefined;
    custody.read.mockImplementation(() => Promise.resolve(saved));
    custody.write.mockImplementation(
      () =>
        new Promise<ChatDraft>((resolve) => {
          acknowledge = (): void => {
            saved = { text: handoffBinding(), revision: 4, handoffSource: HANDOFF_SOURCE };
            resolve(saved);
          };
        }),
    );
    custody.readSource.mockResolvedValue({ messages: [historicalAssistant(original)] });
    const view = renderWindowSeed(live);
    await waitFor(() => expect(custody.write).toHaveBeenCalledOnce());

    const beforeClaim = persistedHandoffWindow(live);
    expect(beforeClaim.cfg["taskSeedReference"]).toBeUndefined();
    expect(view.updateCfg).not.toHaveBeenCalled();
    await act(async () => {
      acknowledge?.();
    });
    const reference = JSON.stringify(HANDOFF_SOURCE);
    const layout = await waitFor(() => {
      const confirmed = view.updateCfg.mock.calls.find(
        ([patch]) => patch["taskSeedReference"] === reference,
      );
      if (confirmed === undefined) throw new Error("Expected the acknowledged handoff reference");
      return persistedHandoffWindow({ ...live, cfg: { ...live.cfg, ...confirmed[0] } });
    });
    expect(layout.cfg).toEqual({
      ...allocatedCodingWindow(1, undefined).cfg,
      taskSeedReference: reference,
    });
    view.unmount();
    custody.write.mockClear();
    // The claim reached durable storage, but the browser can still lose its layout acknowledgement.
    const reopened = renderWindowSeed(beforeClaim);
    expect((await readyReview(reopened)).text).toBe(original);
    expect(custody.write).not.toHaveBeenCalled();
  });

  it("repairs an older layout reference from the current paired pending owner", async () => {
    const source = { ...HANDOFF_SOURCE, id: "server-accepted-after-reuse" };
    const binding = createHash("sha256").update(JSON.stringify(source)).digest("hex");
    custody.read.mockResolvedValue({
      text: `${binding}\nThe current owner's excerpt`,
      revision: 4,
      handoffSource: source,
    });
    custody.readSource.mockResolvedValue({ messages: [historicalAssistant("Current response")] });
    const reopened = renderWindowSeed(persistedOwnedHandoffWindow("Older response"));
    expect((await readyReview(reopened)).text).toBe("The current owner's excerpt");
    expect(custody.readSource).toHaveBeenLastCalledWith(source, expect.any(AbortSignal));
    expect(reopened.updateCfg).toHaveBeenCalledWith(
      expect.objectContaining({ taskSeedReference: JSON.stringify(source) }),
    );
    expect(custody.write).not.toHaveBeenCalled();
  });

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
      expectedRevision: 1,
    });
    initial.unmount();

    const restored = renderWindowSeed(persistedOwnedHandoffWindow(original));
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
    await waitFor(() =>
      expect(restored.applied).toHaveBeenCalledExactlyOnceWith(
        "My existing draft\n\nMy shortened excerpt",
      ),
    );
    expect(restored.updateCfg).toHaveBeenCalledExactlyOnceWith({
      taskSeed: undefined,
      taskSeedId: undefined,
      taskSeedReference: undefined,
    });
  });

  it.each([
    reviewDraft("Foreign excerpt", "different-message"),
    `handoff-settled:${handoffBinding("different-message")}`,
  ])("lets a stale restored reference dismiss without taking newer custody", async (row) => {
    custody.read.mockResolvedValue({ text: row, revision: 40 });
    custody.write.mockResolvedValue({ text: "My existing draft", revision: 40 });
    custody.readSource.mockResolvedValue({
      messages: [historicalAssistant("Selected historical version")],
    });
    const restored = renderWindowSeed(persistedOwnedHandoffWindow("Selected historical version"));
    await waitFor(() =>
      expect(restored.result.current).toMatchObject({
        kind: "source-unavailable",
        custodyUnavailable: true,
      }),
    );
    const notice = restored.result.current;
    if (typeof notice !== "object" || notice?.kind !== "source-unavailable")
      throw new Error("Expected an unavailable Chat handoff");
    act(() => notice.retry());
    expect(restored.applied).not.toHaveBeenCalled();
    expect(custody.write).not.toHaveBeenCalled();
    act(() => {
      expect(notice.dismiss()).toBe(true);
    });
    await waitFor(() =>
      expect(restored.updateCfg).toHaveBeenCalledWith(
        expect.objectContaining({ taskSeedReference: undefined }),
      ),
    );
    expect(restored.applied).not.toHaveBeenCalled();
    expect(custody.write).toHaveBeenCalledExactlyOnceWith(
      "coding-slot-1",
      expect.objectContaining({
        handoff: { binding: handoffBinding(), expectedReviewRevision: 40, action: "dismiss" },
      }),
    );
  });

  it("allows a new live handoff to claim a reused slot before adding", async () => {
    let saved = { text: `handoff-settled:${handoffBinding("different-message")}`, revision: 40 };
    custody.read.mockImplementation(() => Promise.resolve(saved));
    custody.write.mockImplementation(
      (_key: string, update: { readonly text: string; readonly expectedRevision: number }) => {
        expect(update.expectedRevision).toBe(saved.revision);
        saved = { text: update.text, revision: saved.revision + 1 };
        return Promise.resolve(saved);
      },
    );
    const live = renderWindowSeed(realHandoffWindow("New handoff"));
    await waitFor(() =>
      expect(live.applied).toHaveBeenCalledExactlyOnceWith("My existing draft\n\nNew handoff"),
    );
    expect(custody.write).toHaveBeenCalledExactlyOnceWith("coding-handoff-slot-1", {
      text: handoffBinding(),
      expectedRevision: 40,
      handoffClaim: HANDOFF_SOURCE,
    });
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
    const restored = renderWindowSeed(persistedOwnedHandoffWindow("Unavailable version"));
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

describe("durable review acknowledgement", () => {
  it("keeps recovery on a rejected composer write and consumes a later acknowledged receipt on reload", async () => {
    const excerpt = "My unsent review";
    custody.read.mockResolvedValue({ text: reviewDraft(excerpt), revision: 1 });
    custody.readSource.mockResolvedValue({ messages: [historicalAssistant("Selected reply")] });
    const commit = vi.fn<CommitTaskHandoff>().mockResolvedValue(false);
    const layout = persistedOwnedHandoffWindow("Selected reply");
    const current = renderWindowSeed(layout, commit);
    const review = await readyReview(current);
    act(() => {
      expect(review.add()).toBe(true);
    });
    await waitFor(() =>
      expect(current.result.current).toMatchObject({
        kind: "overflow",
        text: excerpt,
        resolutionFailed: true,
      }),
    );
    expect(commit).toHaveBeenCalledExactlyOnceWith(
      "My existing draft",
      `My existing draft\n\n${excerpt}`,
      {
        binding: handoffBinding(),
        expectedReviewRevision: 1,
        action: "add",
      },
    );
    expect(current.updateCfg).not.toHaveBeenCalled();
    expect(current.applied).not.toHaveBeenCalled();
    current.unmount();

    custody.read.mockResolvedValue({ text: `handoff-settled:${handoffBinding()}`, revision: 2 });
    const restored = renderWindowSeed(layout, commit);
    await waitFor(() =>
      expect(restored.updateCfg).toHaveBeenCalledExactlyOnceWith({
        taskSeed: undefined,
        taskSeedId: undefined,
        taskSeedReference: undefined,
      }),
    );
    expect(restored.result.current).toBeNull();
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("holds a fresh review while the claim is awaiting acknowledgement", async () => {
    let saved: ChatDraft = { text: "", revision: 0 };
    let acknowledge: (() => void) | undefined;
    custody.read.mockImplementation(() => Promise.resolve(saved));
    custody.write.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          acknowledge = (): void => {
            saved = { text: handoffBinding(), revision: 1, handoffSource: HANDOFF_SOURCE };
            resolve(saved);
          };
        }),
    );
    const original = "A".repeat(CODING_WORKBENCH_TASK_INTENT_MAX_CHARS + 1);
    const view = renderWindowSeed(realHandoffWindow(original));
    await waitFor(() => {
      expect(custody.write).toHaveBeenCalledExactlyOnceWith("coding-handoff-slot-1", {
        text: handoffBinding(),
        expectedRevision: 0,
        handoffClaim: HANDOFF_SOURCE,
      });
      expect(view.result.current).toBe("source-loading");
    });
    expect(view.updateCfg).not.toHaveBeenCalled();
    act(() => acknowledge?.());
    expect((await readyReview(view)).text).toBe(original);
  });

  it("cannot turn a legacy layout reference into a new claim even in an unused slot", async () => {
    custody.read.mockResolvedValue({ text: "", revision: 0 });
    custody.readSource.mockResolvedValue({ messages: [historicalAssistant("Selected reply")] });
    const view = renderWindowSeed(persistedOwnedHandoffWindow("Selected reply"));
    await waitFor(() =>
      expect(view.result.current).toMatchObject({
        kind: "source-unavailable",
        custodyUnavailable: true,
      }),
    );
    expect(custody.write).not.toHaveBeenCalled();
    expect(view.applied).not.toHaveBeenCalled();
  });

  it("keeps the layout reference until Dismiss has a durable custody acknowledgement", async () => {
    custody.read.mockRejectedValueOnce(new Error("Draft read failed"));
    custody.readSource.mockResolvedValue({ messages: [] });
    const view = renderWindowSeed(persistedOwnedHandoffWindow("Unavailable version"));
    await waitFor(() =>
      expect(view.result.current).toMatchObject({ kind: "source-unavailable", settling: false }),
    );
    const unread = view.result.current;
    if (typeof unread !== "object" || unread?.kind !== "source-unavailable")
      throw new Error("Expected an unavailable Chat handoff");
    act(() => {
      expect(unread.dismiss()).toBe(true);
    });
    await waitFor(() =>
      expect(view.result.current).toMatchObject({
        kind: "source-unavailable",
        resolutionFailed: true,
      }),
    );
    expect(view.updateCfg).not.toHaveBeenCalled();
    expect(custody.write).not.toHaveBeenCalled();

    custody.read.mockResolvedValue({ text: reviewDraft("Original excerpt"), revision: 1 });
    custody.write.mockResolvedValue({ text: "My existing draft", revision: 0 });
    act(() => unread.retry());
    await waitFor(() =>
      expect(view.result.current).toMatchObject({
        kind: "source-unavailable",
        custodyUnavailable: false,
        settling: false,
      }),
    );
    const recovered = view.result.current;
    if (typeof recovered !== "object" || recovered?.kind !== "source-unavailable")
      throw new Error("Expected an unavailable Chat handoff");
    act(() => {
      expect(recovered.dismiss()).toBe(true);
    });
    await waitFor(() => expect(view.updateCfg).toHaveBeenCalledTimes(1));
    expect(custody.write).toHaveBeenCalledExactlyOnceWith(
      "coding-slot-1",
      expect.objectContaining({
        handoff: { binding: handoffBinding(), expectedReviewRevision: 1, action: "dismiss" },
      }),
    );
  });

  it("a late acknowledgement cannot clear a replacement in the same slot", async () => {
    let saved = { text: reviewDraft("First excerpt"), revision: 1 };
    custody.read.mockImplementation(() => Promise.resolve(saved));
    custody.write.mockImplementation(
      (_key: string, update: { readonly text: string; readonly expectedRevision: number }) => {
        expect(update.expectedRevision).toBe(saved.revision);
        saved = { text: update.text, revision: saved.revision + 1 };
        return Promise.resolve(saved);
      },
    );
    custody.readSource.mockResolvedValue({ messages: [historicalAssistant("Selected reply")] });
    let acknowledge: ((accepted: boolean) => void) | undefined;
    const commit = vi.fn<CommitTaskHandoff>(
      () =>
        new Promise<boolean>((resolve) => {
          acknowledge = resolve;
        }),
    );
    const first = persistedOwnedHandoffWindow("Selected reply");
    const view = renderWindowSeed(first, commit);
    const review = await readyReview(view);
    act(() => {
      expect(review.add()).toBe(true);
    });
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
    const newer = {
      ...first,
      cfg: {
        ...first.cfg,
        ...codingTaskHandoffCfg(
          "B".repeat(CODING_WORKBENCH_TASK_INTENT_MAX_CHARS + 1),
          "replacement",
          REFERENCE,
        ),
      },
    };
    view.rerender(newer);
    await act(async () => {
      acknowledge?.(true);
    });
    await waitFor(() =>
      expect(view.result.current).toMatchObject({ kind: "overflow", reason: "seed-too-long" }),
    );
    expect(view.updateCfg).not.toHaveBeenCalled();
  });
});

interface WorkbenchCloseView {
  readonly workspace: ReturnType<typeof useWorkspace>;
  readonly notice: CodingWorkbenchTaskSeedNotice;
}

function renderWorkbenchClose(
  layout: AppWindow,
  mountHandoff = true,
  commitHandoff?: CommitTaskHandoff,
  writeThrough = false,
): {
  readonly result: { readonly current: WorkbenchCloseView };
  readonly other: AppWindow;
  readonly updateCfg: ReturnType<typeof vi.fn>;
  readonly setDraft: ReturnType<typeof vi.fn<(text: string) => void>>;
} {
  const other = { ...layout, ...allocatedCodingWindow(2, {}), x: 30 };
  window.localStorage.setItem("keiko.workspace.v4", JSON.stringify([layout, other]));
  const setDraft = vi.fn<(text: string) => void>();
  const updateCfg = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const result = renderHook(
    (): WorkbenchCloseView => {
      const hostRef = useRef(host);
      const workspace = useWorkspace(hostRef, { parallelSessionLimit: 3 });
      const window = workspace.winsById.get(layout.id);
      const { seed, handled } = useWindowTaskSeed(mountHandoff ? (window?.cfg ?? {}) : {}, {
        windowId: layout.id,
        updateCfg: (patch, accepts) => {
          if (!writeThrough) {
            updateCfg(patch);
            return;
          }
          workspace.api.updateCfgIf?.(layout.id, patch, (current) => {
            if (accepts?.(current) === false) return false;
            updateCfg(patch);
            return true;
          });
        },
      });
      const notice = useCodingWorkbenchTaskSeed(
        seed,
        "",
        setDraft,
        handled,
        "apply",
        commitHandoff,
      );
      return { workspace, notice };
    },
    { container: host },
  );
  return { ...result, other, updateCfg, setDraft };
}

function browserWouldWarnOnUnload(): boolean {
  const unload = new Event("beforeunload", { cancelable: true });
  return !window.dispatchEvent(unload);
}

interface LiveHandoffWorkspace {
  readonly result: { readonly current: ReturnType<typeof useWorkspace> };
}

function openLiveHandoff({ result }: LiveHandoffWorkspace): void {
  act(() => {
    expect(
      result.current.api.add(
        "coding",
        codingTaskHandoffCfg("Selected reply", HANDOFF_SOURCE.id, REFERENCE),
      ),
    ).toBe("coding-slot-1");
  });
}

function liveHandoffWorkspaceHost(): HTMLDivElement {
  const layout = { ...realHandoffWindow("Selected reply"), ...allocatedCodingWindow(0, {}) };
  window.localStorage.setItem("keiko.workspace.v4", JSON.stringify([layout]));
  const host = document.createElement("div");
  document.body.append(host);
  return host;
}

async function renderLiveHandoffWorkspace(): Promise<LiveHandoffWorkspace> {
  const host = liveHandoffWorkspaceHost();
  const view = renderHook(
    () => {
      const workspace = useWorkspace(useRef(host), { parallelSessionLimit: 3 });
      const windowId = "coding-slot-1";
      const cfg = workspace.winsById.get(windowId)?.cfg;
      const updateCfg = useCallback(
        (patch: AppWindow["cfg"], accepts?: (current: AppWindow["cfg"]) => boolean): void =>
          workspace.api.updateCfgIf?.(windowId, patch, accepts),
        [workspace.api],
      );
      useWindowTaskSeed(cfg ?? {}, { windowId, updateCfg });
      return workspace;
    },
    { container: host },
  );
  await waitFor(() => expect(view.result.current.winsById.has("coding")).toBe(true));
  openLiveHandoff(view);
  return view;
}

async function renderUnconfirmedHandoff(): Promise<{
  readonly view: LiveHandoffWorkspace;
  readonly releaseRead: () => void;
  readonly acknowledgeClaim: () => void;
}> {
  let finishRead: ((draft: ChatDraft) => void) | undefined;
  let acknowledgeClaim: (() => void) | undefined;
  let saved: ChatDraft = { text: "", revision: 0 };
  custody.read.mockImplementation(() => Promise.resolve(saved));
  custody.read.mockImplementationOnce(
    () =>
      new Promise<ChatDraft>((resolve) => {
        finishRead = resolve;
      }),
  );
  custody.write.mockImplementation(
    () =>
      new Promise<ChatDraft>((resolve) => {
        acknowledgeClaim = (): void => {
          saved = { text: handoffBinding(), revision: 1, handoffSource: HANDOFF_SOURCE };
          resolve(saved);
        };
      }),
  );
  const view = await renderLiveHandoffWorkspace();
  await waitFor(() => expect(custody.read).toHaveBeenCalledOnce());
  return {
    view,
    releaseRead: (): void => finishRead?.(saved),
    acknowledgeClaim: (): void => acknowledgeClaim?.(),
  };
}

function syncWorkbenchLayout(layout: AppWindow, other: AppWindow): void {
  const key = "keiko.workspace.v4";
  window.localStorage.setItem(key, JSON.stringify([layout, other]));
  const event = new Event("storage");
  Object.defineProperties(event, {
    key: { value: key },
    storageArea: { value: window.localStorage },
  });
  window.dispatchEvent(event);
}

describe("explicit workspace close of a pending Workbench handoff", () => {
  beforeEach(() => {
    window.localStorage.clear();
    Object.defineProperty(navigator, "webdriver", { configurable: true, value: true });
    custody.read.mockResolvedValue({ text: reviewDraft("The saved excerpt"), revision: 1 });
    custody.readSource.mockResolvedValue({ messages: [historicalAssistant("Selected reply")] });
  });

  afterEach(() => {
    window.localStorage.clear();
    Object.defineProperty(navigator, "webdriver", { configurable: true, value: false });
  });

  it("warns before navigation while the new Workbench host has yet to mount", async () => {
    const host = liveHandoffWorkspaceHost();
    const view = renderHook(() => useWorkspace(useRef(host), { parallelSessionLimit: 3 }), {
      container: host,
    });
    await waitFor(() => expect(view.result.current.winsById.has("coding")).toBe(true));
    expect(browserWouldWarnOnUnload()).toBe(false);
    openLiveHandoff(view);
    expect(custody.read).not.toHaveBeenCalled();
    expect(browserWouldWarnOnUnload()).toBe(true);
  });

  it("guards a live handoff until the exact private claim is read back", async () => {
    const { view, releaseRead, acknowledgeClaim } = await renderUnconfirmedHandoff();
    const live = view.result.current.winsById.get("coding-slot-1");
    if (live === undefined) throw new Error("Expected the live Workbench handoff slot");
    expect(persistedHandoffWindow(live).cfg).toEqual(allocatedCodingWindow(1, undefined).cfg);
    expect(custody.write).not.toHaveBeenCalled();
    expect(browserWouldWarnOnUnload()).toBe(true);
    await act(async () => releaseRead());
    await waitFor(() => expect(custody.write).toHaveBeenCalledOnce());
    expect(browserWouldWarnOnUnload()).toBe(true);
    await act(async () => acknowledgeClaim());
    await waitFor(() =>
      expect(view.result.current.winsById.get(live.id)?.cfg["taskSeedReference"]).toBe(
        JSON.stringify(HANDOFF_SOURCE),
      ),
    );
    expect(browserWouldWarnOnUnload()).toBe(false);
  });

  it("does not reissue a live claim from the revision retired by Close", async () => {
    custody.read
      .mockResolvedValue({ text: "", revision: 1 })
      .mockResolvedValueOnce({ text: "", revision: 0 });
    custody.write.mockRejectedValueOnce(
      new ApiError("INVALID_REQUEST", "The draft revision is stale.", 409),
    );
    const view = renderWindowSeed(realHandoffWindow("Selected reply"));
    await waitFor(() => expect(custody.read).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(view.result.current).toMatchObject({
        kind: "source-unavailable",
        custodyUnavailable: true,
      }),
    );
    const notice = view.result.current;
    if (typeof notice !== "object" || notice?.kind !== "source-unavailable")
      throw new Error("Expected the unavailable handoff review");
    act(() => notice.retry());
    await waitFor(() => expect(custody.read).toHaveBeenCalledTimes(3));
    expect(custody.write).toHaveBeenCalledExactlyOnceWith(
      "coding-handoff-slot-1",
      expect.objectContaining({ expectedRevision: 0, handoffClaim: HANDOFF_SOURCE }),
    );
    expect(view.updateCfg).not.toHaveBeenCalled();
  });

  it("allows navigation once the exact live handoff has been dismissed", async () => {
    custody.read.mockResolvedValue({ text: `handoff-settled:${handoffBinding()}`, revision: 2 });
    const view = await renderLiveHandoffWorkspace();
    await waitFor(() =>
      expect(view.result.current.winsById.get("coding-slot-1")?.cfg["taskSeedId"]).toBeUndefined(),
    );
    expect(custody.read).toHaveBeenCalledOnce();
    expect(browserWouldWarnOnUnload()).toBe(false);
    expect(custody.write).not.toHaveBeenCalled();
  });

  it("keeps a recovered handoff on Close until its exact private owner can dismiss it", async () => {
    const saved: ChatDraft = {
      text: reviewDraft("The recovered excerpt"),
      revision: 3,
      handoffSource: HANDOFF_SOURCE,
    };
    let finishRead: ((draft: ChatDraft) => void) | undefined;
    const pendingRead = new Promise<ChatDraft>((resolve) => {
      finishRead = resolve;
    });
    custody.read.mockReturnValue(pendingRead);
    const layout = persistedHandoffWindow(realHandoffWindow("Selected reply"));
    expect(layout.cfg).toEqual(allocatedCodingWindow(1, undefined).cfg);
    const view = renderWorkbenchClose(layout);
    await waitFor(() => expect(custody.read).toHaveBeenCalledWith("coding-handoff-slot-1"));
    let closed = Promise.resolve(false);
    await act(() => {
      closed = view.result.current.workspace.api.closeSettled(layout.id);
    });
    expect(view.result.current.workspace.winsById.has(layout.id)).toBe(true);
    expect(custody.write).not.toHaveBeenCalled();
    await act(async () => {
      finishRead?.(saved);
      await expect(closed).resolves.toBe(false);
    });
    await waitFor(() =>
      expect(view.result.current.notice).toMatchObject({
        kind: "overflow",
        text: "The recovered excerpt",
      }),
    );
    const settled = `handoff-settled:${handoffBinding()}`;
    custody.read.mockResolvedValue({ text: settled, revision: 4 });
    custody.write
      .mockResolvedValueOnce({ text: "My existing composer", revision: 4 })
      .mockResolvedValueOnce({ text: settled, revision: 5 });
    await act(async () => {
      await expect(view.result.current.workspace.api.closeSettled(layout.id)).resolves.toBe(true);
    });
    expect(custody.write).toHaveBeenNthCalledWith(
      1,
      layout.id,
      expect.objectContaining({
        handoff: { binding: handoffBinding(), expectedReviewRevision: 3, action: "dismiss" },
      }),
    );
    expect(custody.write).toHaveBeenNthCalledWith(2, "coding-handoff-slot-1", {
      text: "",
      expectedRevision: 4,
      closeHandoff: true,
    });
    expect(view.result.current.workspace.winsById.has(layout.id)).toBe(false);
    expect(view.result.current.workspace.winsById.has(view.other.id)).toBe(true);
  });

  it("keeps the window when another claim commits after the Close read sampled empty", async () => {
    const empty = { text: "", revision: 0 };
    let latest: ChatDraft = empty;
    let finishRead: (() => void) | undefined;
    custody.read.mockImplementationOnce(() => {
      const sampled = latest;
      return new Promise<ChatDraft>((resolve) => {
        finishRead = (): void => resolve(sampled);
      });
    });
    custody.write.mockImplementation(
      (_key: string, update: { readonly expectedRevision: number }) =>
        update.expectedRevision === latest.revision
          ? Promise.resolve(latest)
          : Promise.reject(new ApiError("INVALID_REQUEST", "The draft revision is stale.", 409)),
    );
    const layout = persistedHandoffWindow(realHandoffWindow("Selected reply"));
    const view = renderWorkbenchClose(layout, false);
    await waitFor(() => expect(view.result.current.workspace.winsById.has(layout.id)).toBe(true));
    let closed = Promise.resolve(false);
    act(() => {
      closed = view.result.current.workspace.api.closeSettled(layout.id);
    });
    await waitFor(() => expect(custody.read).toHaveBeenCalledOnce());
    latest = { text: reviewDraft("The new owner"), revision: 1, handoffSource: HANDOFF_SOURCE };
    await act(async () => {
      finishRead?.();
      await expect(closed).resolves.toBe(false);
    });
    expect(view.result.current.workspace.winsById.get(layout.id)?.cfg).toEqual(
      allocatedCodingWindow(1, undefined).cfg,
    );
    expect(custody.write).toHaveBeenCalledExactlyOnceWith("coding-handoff-slot-1", {
      text: "",
      expectedRevision: empty.revision,
      closeHandoff: true,
    });
  });

  it.each(["close", "closeSettled"] as const)(
    "%s waits for the private acknowledgement before removing an empty reused slot",
    async (entry) => {
      let finishClose: ((draft: ChatDraft) => void) | undefined;
      custody.read.mockResolvedValue({ text: "", revision: 0 });
      custody.write.mockImplementationOnce(
        () =>
          new Promise<ChatDraft>((resolve) => {
            finishClose = resolve;
          }),
      );
      const layout = persistedHandoffWindow(realHandoffWindow("Selected reply"));
      const view = renderWorkbenchClose(layout, false);
      await waitFor(() => expect(view.result.current.workspace.winsById.has(layout.id)).toBe(true));
      let closed: Promise<boolean> | undefined;
      act(() => {
        const { api } = view.result.current.workspace;
        if (entry === "close") api.close(layout.id);
        else closed = api.closeSettled(layout.id);
      });
      await waitFor(() =>
        expect(custody.write).toHaveBeenCalledExactlyOnceWith("coding-handoff-slot-1", {
          text: "",
          expectedRevision: 0,
          closeHandoff: true,
        }),
      );
      expect(custody.read).toHaveBeenCalledExactlyOnceWith("coding-handoff-slot-1");
      expect(view.result.current.workspace.winsById.has(layout.id)).toBe(true);
      await act(async () => {
        finishClose?.({ text: "", revision: 1 });
        if (closed !== undefined) await expect(closed).resolves.toBe(true);
      });
      await waitFor(() =>
        expect(view.result.current.workspace.winsById.has(layout.id)).toBe(false),
      );
    },
  );

  it("keeps a handoff restored by another tab while an older empty review read settles", async () => {
    let finishRead: ((draft: ChatDraft) => void) | undefined;
    custody.read.mockImplementation(
      () =>
        new Promise<ChatDraft>((resolve) => {
          finishRead = resolve;
        }),
    );
    const layout = persistedHandoffWindow(realHandoffWindow("Selected reply"));
    const replacement = persistedOwnedHandoffWindow("Selected reply");
    const view = renderWorkbenchClose(layout, false);
    await waitFor(() => expect(view.result.current.workspace.winsById.has(layout.id)).toBe(true));
    let closed = Promise.resolve(false);
    act(() => {
      closed = view.result.current.workspace.api.closeSettled(layout.id);
    });
    await waitFor(() => expect(custody.read).toHaveBeenCalledOnce());
    await act(async () => {
      syncWorkbenchLayout(replacement, view.other);
      expect(
        view.result.current.workspace.winsById.get(layout.id)?.cfg["taskSeedReference"],
      ).toBeUndefined();
      finishRead?.({ text: "", revision: 0 });
      await expect(closed).resolves.toBe(false);
    });
    expect(view.result.current.workspace.winsById.get(layout.id)?.cfg["taskSeedReference"]).toBe(
      replacement.cfg["taskSeedReference"],
    );
    expect(custody.write).not.toHaveBeenCalled();
  });

  it("keeps a replacement restored before the formerly mounted handoff's dismissal settles", async () => {
    let acknowledge: ((draft: ChatDraft) => void) | undefined;
    custody.write.mockImplementation(
      () =>
        new Promise<ChatDraft>((resolve) => {
          acknowledge = resolve;
        }),
    );
    const layout = persistedOwnedHandoffWindow("Selected reply");
    const replacement = {
      ...layout,
      cfg: {
        ...layout.cfg,
        taskSeedReference: JSON.stringify({ ...HANDOFF_SOURCE, id: "replacement-handoff" }),
      },
    };
    const view = renderWorkbenchClose(layout, true, undefined, true);
    await waitFor(() => expect(view.result.current.notice).toMatchObject({ kind: "overflow" }));
    let closed = Promise.resolve(false);
    act(() => {
      closed = view.result.current.workspace.api.closeSettled(layout.id);
    });
    await waitFor(() => expect(custody.write).toHaveBeenCalledOnce());
    await act(async () => {
      syncWorkbenchLayout(replacement, view.other);
      expect(view.result.current.workspace.winsById.get(layout.id)?.cfg["taskSeedReference"]).toBe(
        layout.cfg["taskSeedReference"],
      );
      acknowledge?.({ text: "", revision: 4 });
      await expect(closed).resolves.toBe(false);
    });
    expect(view.result.current.workspace.winsById.get(layout.id)?.cfg["taskSeedReference"]).toBe(
      replacement.cfg["taskSeedReference"],
    );
    expect(custody.write).toHaveBeenCalledOnce();
    expect(view.updateCfg).not.toHaveBeenCalled();
  });

  it("does not start Dismiss from a mounted owner replaced before the next render", async () => {
    const layout = persistedOwnedHandoffWindow("Selected reply");
    const replacement = {
      ...layout,
      cfg: {
        ...layout.cfg,
        taskSeedReference: JSON.stringify({ ...HANDOFF_SOURCE, id: "replacement-handoff" }),
      },
    };
    const view = renderWorkbenchClose(layout);
    await waitFor(() => expect(view.result.current.notice).toMatchObject({ kind: "overflow" }));
    await act(async () => {
      syncWorkbenchLayout(replacement, view.other);
      expect(view.result.current.workspace.winsById.get(layout.id)?.cfg["taskSeedReference"]).toBe(
        layout.cfg["taskSeedReference"],
      );
      await expect(view.result.current.workspace.api.closeSettled(layout.id)).resolves.toBe(false);
    });
    expect(custody.write).not.toHaveBeenCalled();
    expect(view.result.current.workspace.winsById.get(layout.id)?.cfg["taskSeedReference"]).toBe(
      replacement.cfg["taskSeedReference"],
    );
  });

  it("keeps a newly paired review when the former owner's Dismiss already succeeded", async () => {
    let finishDismiss: ((draft: ChatDraft) => void) | undefined;
    custody.write.mockImplementationOnce(
      () =>
        new Promise<ChatDraft>((resolve) => {
          finishDismiss = resolve;
        }),
    );
    const layout = persistedOwnedHandoffWindow("Selected reply");
    const view = renderWorkbenchClose(layout);
    await waitFor(() => expect(view.result.current.notice).toMatchObject({ kind: "overflow" }));
    let closed = Promise.resolve(false);
    act(() => {
      closed = view.result.current.workspace.api.closeSettled(layout.id);
    });
    await waitFor(() =>
      expect(custody.write).toHaveBeenCalledExactlyOnceWith(
        layout.id,
        expect.objectContaining({ handoff: expect.objectContaining({ action: "dismiss" }) }),
      ),
    );
    const nextSource = { ...HANDOFF_SOURCE, id: "another-paired-review" };
    const nextBinding = createHash("sha256").update(JSON.stringify(nextSource)).digest("hex");
    custody.read.mockResolvedValue({
      text: `${nextBinding}
A different pending excerpt`,
      revision: 3,
      handoffSource: nextSource,
    });
    await act(async () => {
      finishDismiss?.({ text: "", revision: 0 });
      await expect(closed).resolves.toBe(false);
    });
    expect(view.result.current.workspace.winsById.has(layout.id)).toBe(true);
    expect(custody.write).toHaveBeenCalledOnce();
  });

  it("awaits exact Dismiss before closing only the owning slot", async () => {
    let acknowledge: ((draft: ChatDraft) => void) | undefined;
    custody.write.mockImplementationOnce(
      () =>
        new Promise<ChatDraft>((resolve) => {
          acknowledge = resolve;
        }),
    );
    const layout = persistedOwnedHandoffWindow("Selected reply");
    const view = renderWorkbenchClose(layout);
    await waitFor(() => expect(view.result.current.notice).toMatchObject({ kind: "overflow" }));
    let closed = Promise.resolve(false);
    act(() => {
      closed = view.result.current.workspace.api.closeSettled(layout.id);
    });
    await waitFor(() =>
      expect(custody.write).toHaveBeenCalledExactlyOnceWith(
        layout.id,
        expect.objectContaining({
          handoff: { binding: handoffBinding(), expectedReviewRevision: 1, action: "dismiss" },
        }),
      ),
    );
    expect(view.result.current.workspace.winsById.get(layout.id)?.cfg["taskSeedReference"]).toBe(
      layout.cfg["taskSeedReference"],
    );
    expect(view.updateCfg).not.toHaveBeenCalled();
    const settled = `handoff-settled:${handoffBinding()}`;
    custody.read.mockResolvedValue({ text: settled, revision: 2 });
    custody.write.mockResolvedValueOnce({ text: settled, revision: 3 });
    await act(async () => {
      acknowledge?.({ text: "My existing composer", revision: 4 });
      await expect(closed).resolves.toBe(true);
    });
    expect(custody.write).toHaveBeenNthCalledWith(2, "coding-handoff-slot-1", {
      text: "",
      expectedRevision: 2,
      closeHandoff: true,
    });
    expect(view.result.current.workspace.winsById.has(layout.id)).toBe(false);
    expect(view.result.current.workspace.winsById.has(view.other.id)).toBe(true);
    expect(view.setDraft).not.toHaveBeenCalled();
  });

  it("awaits an in-flight Add without starting a competing Dismiss", async () => {
    let acknowledge: ((accepted: boolean) => void) | undefined;
    const commit = vi.fn<CommitTaskHandoff>(
      () =>
        new Promise<boolean>((resolve) => {
          acknowledge = resolve;
        }),
    );
    const layout = persistedOwnedHandoffWindow("Selected reply");
    const view = renderWorkbenchClose(layout, true, commit);
    await waitFor(() => expect(view.result.current.notice).toMatchObject({ kind: "overflow" }));
    const notice = pendingHandoff(() => view.result.current.notice);
    act(() => {
      expect(notice.add()).toBe(true);
    });
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));

    let closed = Promise.resolve(false);
    await act(() => {
      closed = view.result.current.workspace.api.closeSettled(layout.id);
    });
    expect(view.result.current.workspace.winsById.has(layout.id)).toBe(true);
    expect(custody.write).not.toHaveBeenCalled();

    const settled = `handoff-settled:${handoffBinding()}`;
    custody.read.mockResolvedValue({ text: settled, revision: 2 });
    custody.write.mockResolvedValueOnce({ text: settled, revision: 3 });
    await act(async () => {
      acknowledge?.(true);
      await expect(closed).resolves.toBe(true);
    });
    expect(view.result.current.workspace.winsById.has(layout.id)).toBe(false);
    expect(view.result.current.workspace.winsById.has(view.other.id)).toBe(true);
    expect(custody.write).toHaveBeenCalledExactlyOnceWith("coding-handoff-slot-1", {
      text: "",
      expectedRevision: 2,
      closeHandoff: true,
    });
  });

  it("leaves the handoff and original layout reference on a refused Dismiss", async () => {
    custody.write.mockRejectedValueOnce(new Error("Dismissal was refused"));
    const layout = persistedOwnedHandoffWindow("Selected reply");
    const view = renderWorkbenchClose(layout);
    await waitFor(() => expect(view.result.current.notice).toMatchObject({ kind: "overflow" }));
    await act(async () => {
      await expect(view.result.current.workspace.api.closeSettled(layout.id)).resolves.toBe(false);
    });
    expect(view.result.current.workspace.winsById.get(layout.id)?.cfg["taskSeedReference"]).toBe(
      layout.cfg["taskSeedReference"],
    );
    expect(view.result.current.notice).toMatchObject({
      kind: "overflow",
      text: "The saved excerpt",
      resolutionFailed: true,
    });
    expect(view.updateCfg).not.toHaveBeenCalled();
    expect(view.setDraft).not.toHaveBeenCalled();
  });

  it("keeps a restored handoff when Close arrives before its owner mounts", async () => {
    const layout = persistedOwnedHandoffWindow("Selected reply");
    const view = renderWorkbenchClose(layout, false);
    await waitFor(() => expect(view.result.current.workspace.winsById.has(layout.id)).toBe(true));
    await act(async () => {
      await expect(view.result.current.workspace.api.closeSettled(layout.id)).resolves.toBe(false);
    });
    expect(view.result.current.workspace.winsById.get(layout.id)?.cfg["taskSeedReference"]).toBe(
      layout.cfg["taskSeedReference"],
    );
    expect(custody.write).not.toHaveBeenCalled();
  });
});

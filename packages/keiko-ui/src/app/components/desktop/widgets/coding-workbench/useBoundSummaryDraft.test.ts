import { act, renderHook, waitFor } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { ChatDraft } from "@oscharko-dev/keiko-contracts/bff-wire";
import { ApiError } from "@/lib/api";
import { readCodingWorkbenchDraft, writeCodingWorkbenchDraft } from "@/lib/chat-draft-api";
import * as clientDiagnostics from "@/lib/client-diagnostics";
import type { CodingWorkbenchMutationState } from "@/lib/coding-workbench-live-state";
import { useClearTaskIntentOnMutationSuccess } from "./CodingWorkbenchWindow";
import { useChatDraftUnloadGuard, usePrivateDraft } from "../../hooks/useChatDraft";
import { useBoundSummaryDraft, type SummaryDraft } from "./useBoundSummaryDraft";

vi.mock("@/lib/chat-draft-api", () => ({
  readChatDraft: vi.fn(),
  writeChatDraft: vi.fn(),
  readCodingWorkbenchDraft: vi.fn(),
  writeCodingWorkbenchDraft: vi.fn(),
}));

// The private draft store as the server keeps it: what one page saved, the next page reads.
const rows = new Map<string, ChatDraft>();
beforeEach(() => {
  rows.clear();
  vi.mocked(readCodingWorkbenchDraft)
    .mockReset()
    .mockImplementation(async (key) => rows.get(key) ?? { text: "", revision: 0 });
  vi.mocked(writeCodingWorkbenchDraft)
    .mockReset()
    .mockImplementation(async (key, update) => {
      if ((rows.get(key)?.revision ?? 0) !== update.expectedRevision)
        throw new ApiError("INVALID_REQUEST", "The draft revision is stale.", 409);
      const saved = { text: update.text, revision: update.expectedRevision + 1 };
      rows.set(key, saved);
      return saved;
    });
});

function useOwnedSummaryDraft(
  target: string | undefined,
  text: string,
  setText: (text: string) => void,
  focus: () => void,
  held: boolean,
  textArrived?: boolean,
): SummaryDraft {
  const { controller } = usePrivateDraft(undefined, "coding-workbench");
  useChatDraftUnloadGuard(controller, 0);
  return useBoundSummaryDraft(target, text, setText, focus, held, controller, textArrived);
}

interface Props {
  readonly target: string | undefined;
}

function renderDraft(
  first = "run-1/main",
  saved = "saved draft",
): {
  readonly result: { readonly current: SummaryDraft };
  readonly unmount: () => void;
  readonly show: (target: string | undefined) => void;
  readonly setText: ReturnType<typeof vi.fn<(text: string) => void>>;
  readonly focus: ReturnType<typeof vi.fn<() => void>>;
} {
  const setText = vi.fn<(text: string) => void>();
  const focus = vi.fn<() => void>();
  const { result, rerender, unmount } = renderHook(
    ({ target }: Props) => useOwnedSummaryDraft(target, saved, setText, focus, false),
    { initialProps: { target: first } as Props },
  );
  return { result, unmount, show: (target): void => rerender({ target }), setText, focus };
}

describe("useBoundSummaryDraft", () => {
  // Review of #4923: a branch switch or one failed workspace read deleted the edited request.
  it.each([["another checkout", "run-1/other"] as const, ["no readable checkout", undefined]])(
    "keeps an edited request while %s is shown",
    (_, elsewhere) => {
      const { result, show, setText } = renderDraft();
      act(() => result.current.insert("Prepare a commit"));
      act(() => result.current.change("Prepare a commit without the tests"));

      show(elsewhere);
      expect(result.current).toMatchObject({ active: false, text: "saved draft" });
      act(() => result.current.change("typed elsewhere"));
      expect(setText).toHaveBeenCalledExactlyOnceWith("typed elsewhere");

      show("run-1/main");
      expect(result.current).toMatchObject({
        active: true,
        text: "Prepare a commit without the tests",
      });
    },
  );

  it("keeps each checkout's own request", () => {
    const { result, show } = renderDraft();
    act(() => result.current.insert("first"));
    show("run-1/other");
    act(() => result.current.insert("second"));
    expect(result.current.text).toBe("second");
    show("run-1/main");
    expect(result.current.text).toBe("first");
  });

  it("returns to the saved draft once the request is sent or cleared", () => {
    const { result, show, setText } = renderDraft();
    act(() => result.current.insert("Prepare a commit"));
    act(() => result.current.change(""));
    expect(result.current).toMatchObject({ active: false, text: "saved draft" });
    show("run-1/other");
    show("run-1/main");
    expect(result.current.active).toBe(false);
    expect(setText).not.toHaveBeenCalled();
  });

  it("offers nothing without a checkout to bind the request to", () => {
    const { result, show, focus } = renderDraft();
    show(undefined);
    act(() => result.current.insert("Prepare a commit"));
    expect(result.current.active).toBe(false);
    expect(focus).not.toHaveBeenCalled();
  });
});

// FU-1222-04.12: the request lived only in the page, so a reload lost what the person had edited.
describe("a summary request across a reload", () => {
  // Its own names: a page of an earlier test may still save while it closes.
  const TARGET = "run-9/main";

  it("comes back as it was edited, for its own checkout only", async () => {
    const page = renderDraft(TARGET, "");
    act(() => page.result.current.insert("Prepare a commit"));
    act(() => page.result.current.change("Prepare a commit without the tests"));
    page.unmount();
    await waitFor(() => expect(rows.get(TARGET)?.text).toBe("Prepare a commit without the tests"));

    const reloaded = renderDraft(TARGET, "");
    await waitFor(() =>
      expect(reloaded.result.current).toMatchObject({
        active: true,
        text: "Prepare a commit without the tests",
      }),
    );
    reloaded.show("run-9/other");
    await waitFor(() => expect(readCodingWorkbenchDraft).toHaveBeenCalledWith("run-9/other"));
    expect(reloaded.result.current).toMatchObject({ active: false, text: "" });
  });

  it.each([
    ["sent", (draft: SummaryDraft): void => draft.discardSent?.("Prepare a commit")],
    ["cleared", (draft: SummaryDraft): void => draft.change("")],
  ])("does not come back once it was %s", async (_, end) => {
    rows.set(TARGET, { text: "Prepare a commit", revision: 1 });
    const page = renderDraft(TARGET, "");
    await waitFor(() => expect(page.result.current.active).toBe(true));
    act(() => end(page.result.current));
    page.unmount();
    await waitFor(() => expect(rows.get(TARGET)).toEqual({ text: "", revision: 2 }));

    const reloaded = renderDraft(TARGET, "");
    await waitFor(() => expect(reloaded.result.current.persistence?.phase).toBe("saved"));
    expect(reloaded.result.current).toMatchObject({ active: false, text: "" });
  });

  interface FieldProps {
    readonly held: boolean;
    readonly target?: string | null;
  }
  // The window's own text as the composer keeps it; `held` is the person being in the composer.
  function renderField(
    saved: string,
    held: boolean,
    first = TARGET,
  ): {
    readonly result: { readonly current: SummaryDraft };
    readonly rerender: (props: FieldProps) => void;
  } {
    return renderHook(
      ({ held: inField, target = first }: FieldProps) => {
        const [text, setText] = useState(saved);
        return useOwnedSummaryDraft(target ?? undefined, text, setText, vi.fn(), inField);
      },
      { initialProps: { held } as FieldProps },
    );
  }

  // The read can answer while the person already types: their Send must not start the old request.
  it("waits until the person's own text is gone and they have left the message field", async () => {
    rows.set("run-10/main", { text: "Prepare a commit", revision: 1 });
    const { result, rerender } = renderField("", true, "run-10/main");
    act(() => result.current.change("What about"));
    await waitFor(() => expect(result.current.persistence?.phase).toBe("saved"));
    expect(result.current).toMatchObject({ active: false, text: "What about" });

    // Cleared to write something else: the next keys must not be appended to the request.
    act(() => result.current.change(""));
    expect(result.current).toMatchObject({ active: false, text: "" });
    act(() => result.current.change("N"));
    expect(result.current).toMatchObject({ active: false, text: "N" });
    act(() => result.current.change(""));
    rerender({ held: false });
    expect(result.current).toMatchObject({ active: true, text: "Prepare a commit" });

    // Once shown it stays, also while the person edits it.
    rerender({ held: true });
    act(() => result.current.change("Prepare a commit, please"));
    expect(result.current).toMatchObject({ active: true, text: "Prepare a commit, please" });
  });

  // R3-FU-1222-04.12: the restored text was on screen, then the request replaced it before Enter.
  it.each([false, true])(
    "leaves restored text of the window on screen (person in the field: %s)",
    async (held) => {
      rows.set(TARGET, { text: "Prepare a commit", revision: 1 });
      const { result, rerender } = renderField("restored follow-up", held);
      await waitFor(() => expect(result.current.persistence?.phase).toBe("saved"));
      expect(result.current).toMatchObject({ active: false, text: "restored follow-up" });
      rerender({ held: false });
      expect(result.current).toMatchObject({ active: false, text: "restored follow-up" });
      act(() => result.current.change(" "));
      expect(result.current).toMatchObject({ active: true, text: "Prepare a commit" });
    },
  );

  it.each(["run-2/main", null])(
    "keeps text visible after a history switch or a new task (target %s)",
    (other) => {
      const { result, rerender } = renderField("", false, "run-19/main");
      act(() => result.current.insert("Prepare a commit"));
      act(() => result.current.change("Prepare a focused commit"));
      rerender({ held: false, target: other });
      act(() => result.current.change("New follow-up"));
      rerender({ held: false, target: "run-19/main" });
      expect(result.current).toMatchObject({ active: false, text: "New follow-up" });
      act(() => result.current.change(""));
      expect(result.current).toMatchObject({ active: true, text: "Prepare a focused commit" });
    },
  );

  // Only text a saved draft brought stays behind the shown request; the person's own takes the field.
  it.each([
    ["a saved draft arrives behind it", true, "run-20/main", "Prepare a commit"],
    ["the person puts other text into the window", false, "run-20/main", "Window text"],
    ["a saved draft arrives with another checkout", true, "run-20/other", "Window text"],
  ])("gives the field to the right text when %s", (_, textArrived, target, shown) => {
    const first = { text: "", target: "run-20/main", textArrived: false };
    const { result, rerender } = renderHook(
      (props: typeof first) =>
        useOwnedSummaryDraft(props.target, props.text, vi.fn(), vi.fn(), true, props.textArrived),
      { initialProps: first },
    );
    act(() => result.current.insert("Prepare a commit"));
    rerender({ text: "Window text", target, textArrived });
    expect(result.current.text).toBe(shown);
    // Back at its checkout, a request that left the field waits behind the window's text.
    rerender({ text: "Window text", target: "run-20/main", textArrived });
    expect(result.current.text).toBe(shown);
  });

  it("shows a request the person asks for at once, though they are in the message field", () => {
    const { result } = renderField("", true, "run-11/main");
    act(() => result.current.insert("Prepare a commit"));
    expect(result.current).toMatchObject({ active: true, text: "Prepare a commit" });
  });

  it("shows the waiting request instead of overwriting it when another one is asked for", async () => {
    rows.set(TARGET, { text: "Prepare a commit without the tests", revision: 1 });
    const { result } = renderField("", true);
    await waitFor(() => expect(result.current.persistence?.phase).toBe("saved"));
    expect(result.current.active).toBe(false);
    act(() => result.current.insert("Check again"));
    expect(result.current).toMatchObject({
      active: true,
      text: "Prepare a commit without the tests",
    });
  });

  // Once the shown request is gone, the next one saved elsewhere is new to the person again.
  it.each([
    [
      "was sent",
      (draft: () => SummaryDraft): void => act(() => draft().discardSent?.("Prepare a commit")),
    ],
    ["was cleared", (draft: () => SummaryDraft): void => act(() => draft().change(""))],
    [
      "was sent by another page",
      (): void => {
        rows.set(TARGET, { text: "", revision: 2 });
        act(() => void window.dispatchEvent(new Event("focus")));
      },
    ],
    [
      "was sent while another checkout was shown",
      (draft: () => SummaryDraft, show: (target: string) => void): void => {
        const { discardSent } = draft();
        show("run-9/other");
        act(() => discardSent?.("Prepare a commit"));
        show(TARGET);
      },
    ],
  ])("keeps the person's own text when a later request arrives after one %s", async (_, end) => {
    const { result, rerender } = renderField("", true);
    await waitFor(() => expect(result.current.persistence?.phase).toBe("saved"));
    act(() => result.current.insert("Prepare a commit"));
    await waitFor(() => expect(rows.get(TARGET)?.revision).toBe(1));
    await waitFor(() => expect(result.current.persistence?.phase).toBe("saved"));
    expect(result.current).toMatchObject({ active: true, text: "Prepare a commit" });

    end(
      () => result.current,
      (target) => rerender({ held: true, target }),
    );
    await waitFor(() => expect(result.current.active).toBe(false));
    act(() => result.current.change("My own"));
    await waitFor(() => expect(rows.get(TARGET)).toEqual({ text: "", revision: 2 }));
    await waitFor(() => expect(result.current.persistence?.phase).toBe("saved"));

    rows.set(TARGET, { text: "Other page request", revision: 3 });
    const reads = vi.mocked(readCodingWorkbenchDraft).mock.calls.length;
    act(() => void window.dispatchEvent(new Event("focus")));
    await waitFor(() => {
      expect(vi.mocked(readCodingWorkbenchDraft).mock.calls.length).toBeGreaterThan(reads);
      expect(result.current.persistence?.pending).toBe(false);
    });
    expect(result.current).toMatchObject({ active: false, text: "My own" });
    // It was read, and is shown once the person's own text is gone and they have left the field.
    act(() => result.current.change(""));
    expect(result.current).toMatchObject({ active: false, text: "" });
    rerender({ held: false });
    expect(result.current).toMatchObject({ active: true, text: "Other page request" });
  });

  it("keeps an unsaved request on screen, says so and warns before the page is left", async () => {
    vi.mocked(writeCodingWorkbenchDraft).mockRejectedValue(new TypeError("offline"));
    const { result } = renderDraft(TARGET, "");
    await waitFor(() => expect(result.current.persistence?.phase).toBe("saved"));
    act(() => result.current.insert("Prepare a commit"));
    const leaving = new Event("beforeunload", { cancelable: true });
    act(() => void window.dispatchEvent(leaving));
    expect(leaving.defaultPrevented).toBe(true);
    await waitFor(() => expect(result.current.persistence?.phase).toBe("failed"));
    expect(result.current).toMatchObject({ active: true, text: "Prepare a commit" });
  });

  it("asks which request to keep when another page changed it", async () => {
    rows.set(TARGET, { text: "Prepare a commit", revision: 1 });
    const { result } = renderDraft(TARGET, "");
    await waitFor(() => expect(result.current.active).toBe(true));
    rows.set(TARGET, { text: "Edited in the other page", revision: 2 });
    act(() => result.current.change("Edited here"));
    await waitFor(() => expect(result.current.persistence?.phase).toBe("conflict"));
    expect(result.current.text).toBe("Edited here");
    expect(rows.get(TARGET)?.text).toBe("Edited in the other page");
  });
});

const IDLE: CodingWorkbenchMutationState = {
  status: "idle",
  kind: null,
  requestId: null,
  error: null,
};
const STARTING: CodingWorkbenchMutationState = { ...IDLE, status: "pending", kind: "start" };

describe("a sent summary request", () => {
  interface SendProps extends Props {
    readonly mutation: CodingWorkbenchMutationState;
  }
  function renderSend(): {
    readonly result: { readonly current: SummaryDraft };
    readonly show: (props: SendProps) => void;
  } {
    const { result, rerender } = renderHook(
      ({ target, mutation }: SendProps) => {
        const draft = useOwnedSummaryDraft(target, "saved draft", vi.fn(), vi.fn(), false);
        useClearTaskIntentOnMutationSuccess(mutation, draft);
        return draft;
      },
      { initialProps: { target: "task-1/main", mutation: IDLE } as SendProps },
    );
    return { result, show: rerender };
  }

  // Review of #4923: the accepted run is newer than the task's history for a moment, so no checkout
  // was bound when the answer arrived. The request stayed and came back, ready to be sent again.
  it("does not come back when its checkout is unbound while the run is accepted", () => {
    const { result, show } = renderSend();
    act(() => result.current.insert("Prepare a commit"));
    show({ target: "task-1/main", mutation: STARTING });
    show({ target: undefined, mutation: STARTING });
    show({ target: undefined, mutation: IDLE });
    show({ target: "task-1/main", mutation: IDLE });
    expect(result.current).toMatchObject({ active: false, text: "saved draft" });
  });

  it("stays when the start is refused", () => {
    const { result, show } = renderSend();
    act(() => result.current.insert("Prepare a commit"));
    show({ target: "task-1/main", mutation: STARTING });
    show({ target: "task-1/main", mutation: { ...STARTING, status: "error" } });
    expect(result.current).toMatchObject({ active: true, text: "Prepare a commit" });
  });

  it("keeps words added while the start was in flight", () => {
    const { result, show } = renderSend();
    act(() => result.current.insert("Prepare a commit"));
    show({ target: "task-1/main", mutation: STARTING });
    act(() => result.current.change("Prepare a commit and push"));
    show({ target: "task-1/main", mutation: IDLE });
    expect(result.current).toMatchObject({ active: true, text: "Prepare a commit and push" });
  });
});

// The offered request has its own saved draft. An older one read while it is being sent
// stays apart from it, so the success removes what was sent and nothing else.
describe("useBoundSummaryDraft while its request is being sent", () => {
  it.each(["pending follow-up", "prepared start"] as const)(
    "keeps an independently saved request with the same text after a %s",
    async (timing) => {
      const target = "run-1/main";
      const report = vi.spyOn(clientDiagnostics, "reportClientDiagnostic");
      onTestFinished(() => {
        report.mockRestore();
      });
      let answer = (_saved: ChatDraft): void => {};
      vi.mocked(readCodingWorkbenchDraft).mockReturnValueOnce(
        new Promise<ChatDraft>((resolve) => {
          answer = resolve;
        }),
      );
      const saved = { text: "Prepare a commit", revision: 2 };
      rows.set(target, saved);
      const { result, rerender } = renderHook(
        ({ mutation }: { readonly mutation: CodingWorkbenchMutationState }) => {
          const draft = useOwnedSummaryDraft(target, "", vi.fn(), vi.fn(), false);
          useClearTaskIntentOnMutationSuccess(mutation, draft);
          return draft;
        },
        { initialProps: { mutation: IDLE } },
      );
      act(() => result.current.insert(saved.text));
      if (timing === "prepared start") {
        const release = result.current.holdSent?.();
        await act(async () => answer(saved));
        rerender({ mutation: STARTING });
        release?.();
      } else {
        rerender({ mutation: { ...IDLE, status: "pending", kind: "follow-up" } });
        await act(async () => answer(saved));
      }
      await waitFor(() => expect(result.current.persistence?.phase).toBe("saved"));

      rerender({ mutation: IDLE });
      await act(async () => {
        expect(await result.current.persistence?.prepareClose()).toBe(true);
      });
      expect(rows.get(target)).toEqual(saved);
      expect(result.current).toMatchObject({ active: true, text: saved.text });
      expect(report).toHaveBeenCalledWith(
        "Coding Workbench kept a changed summary draft after send.",
        { composerActivity: "summary-draft-retained" },
      );
    },
  );

  it("leaves only the older saved request after the send", async () => {
    let answer = (_saved: ChatDraft): void => {};
    vi.mocked(readCodingWorkbenchDraft).mockReturnValueOnce(
      new Promise<ChatDraft>((resolve) => {
        answer = resolve;
      }),
    );
    const older = { text: "Older request", revision: 2 };
    rows.set("run-1/main", older);
    const idle = IDLE;
    const { result, rerender } = renderHook(
      ({ mutation }: { readonly mutation: CodingWorkbenchMutationState }) => {
        const draft = useOwnedSummaryDraft("run-1/main", "", vi.fn(), vi.fn(), false);
        useClearTaskIntentOnMutationSuccess(mutation, draft);
        return draft;
      },
      { initialProps: { mutation: idle } },
    );
    act(() => result.current.insert("Prepare a commit"));
    rerender({ mutation: { ...IDLE, status: "pending", kind: "follow-up" } });
    await act(async () => answer(older));
    expect(result.current.text).toBe("Prepare a commit");

    rerender({ mutation: idle });
    await waitFor(() => expect(result.current.text).toBe("Older request"));
  });

  it("shows both requests again after a failed send", async () => {
    let answer = (_saved: ChatDraft): void => {};
    vi.mocked(readCodingWorkbenchDraft).mockReturnValueOnce(
      new Promise<ChatDraft>((resolve) => {
        answer = resolve;
      }),
    );
    const older = { text: "Older request", revision: 2 };
    rows.set("run-1/main", older);
    const idle = IDLE;
    const { result, rerender } = renderHook(
      ({ mutation }: { readonly mutation: CodingWorkbenchMutationState }) => {
        const draft = useOwnedSummaryDraft("run-1/main", "", vi.fn(), vi.fn(), false);
        useClearTaskIntentOnMutationSuccess(mutation, draft);
        return draft;
      },
      { initialProps: { mutation: idle } },
    );
    act(() => result.current.insert("Prepare a commit"));
    rerender({ mutation: { ...IDLE, status: "pending", kind: "follow-up" } });
    await act(async () => answer(older));
    expect(result.current.text).toBe("Prepare a commit");

    rerender({ mutation: { ...IDLE, status: "error", kind: "follow-up" } });
    await waitFor(() => expect(result.current.text).toBe("Older request\n\nPrepare a commit"));
  });

  it("shows both requests again when Stop takes over the send", async () => {
    let answer = (_saved: ChatDraft): void => {};
    vi.mocked(readCodingWorkbenchDraft).mockReturnValueOnce(
      new Promise<ChatDraft>((resolve) => {
        answer = resolve;
      }),
    );
    const older = { text: "Older request", revision: 2 };
    rows.set("run-1/main", older);
    const idle = IDLE;
    const { result, rerender } = renderHook(
      ({ mutation }: { readonly mutation: CodingWorkbenchMutationState }) => {
        const draft = useOwnedSummaryDraft("run-1/main", "", vi.fn(), vi.fn(), false);
        useClearTaskIntentOnMutationSuccess(mutation, draft);
        return draft;
      },
      { initialProps: { mutation: idle } },
    );
    act(() => result.current.insert("Prepare a commit"));
    rerender({ mutation: { ...IDLE, status: "pending", kind: "follow-up" } });
    await act(async () => answer(older));
    expect(result.current.text).toBe("Prepare a commit");

    rerender({ mutation: { ...IDLE, status: "pending", kind: "stop" } });
    await waitFor(() => expect(result.current.text).toBe("Older request\n\nPrepare a commit"));
  });
});

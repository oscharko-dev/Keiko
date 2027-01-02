import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_DESKTOP_CHAT_INPUT_BYTES,
  MAX_DESKTOP_CHAT_INPUT_CHARS,
  type ChatDraft,
  type ChatDraftUpdate,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { ApiError } from "@/lib/api";
import {
  readChatDraft,
  readCodingWorkbenchDraft,
  writeChatDraft,
  writeCodingWorkbenchDraft,
} from "@/lib/chat-draft-api";
import { notifyCodingAppSessionChanged } from "@/lib/coding-app-session-client";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { ChatDraftController } from "./chat-draft-controller";
import { useChatDraft, useChatDraftUnloadGuard, usePrivateDraft } from "./useChatDraft";

vi.mock("@/lib/chat-draft-api", () => ({
  readChatDraft: vi.fn(),
  writeChatDraft: vi.fn(),
  readCodingWorkbenchDraft: vi.fn(),
  writeCodingWorkbenchDraft: vi.fn(),
}));
vi.mock("@/lib/client-diagnostics", () => ({ reportClientDiagnostic: vi.fn() }));

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.mocked(readChatDraft).mockReset().mockResolvedValue({ text: "", revision: 0 });
  vi.mocked(writeChatDraft)
    .mockReset()
    .mockImplementation(async (_id: string, update: ChatDraftUpdate): Promise<ChatDraft> => ({
      text: update.text,
      revision: update.expectedRevision + 1,
    }));
});
afterEach(() => {
  vi.useRealTimers();
});

// A page that hides flushes while the window closes: both drain the same write.
it("keeps a close open for a save that another drain has already started", async () => {
  const draft = new ChatDraftController(vi.fn());
  await draft.refresh("chat-a");
  draft.setText("chat-a", "typed");
  draft.flush();
  await expect(draft.prepareClose()).resolves.toBe(true);
  expect(writeChatDraft).toHaveBeenCalledOnce();
});

// A close drains saves one after another without a pause; an answer that never covers the words
// must end the drain instead of writing them again and again until the window is out of memory.
it("refuses a close when the answer to a save does not take the words over", async () => {
  let writes = 0;
  vi.mocked(writeChatDraft).mockImplementation(async (): Promise<ChatDraft> => {
    writes += 1;
    if (writes > 20) throw new Error("the drain does not end");
    return { text: "something else", revision: 1 };
  });
  const draft = new ChatDraftController(vi.fn());
  await draft.refresh("chat-a");
  draft.setText("chat-a", "typed");
  await expect(draft.prepareClose()).resolves.toBe(false);
  expect(writeChatDraft).toHaveBeenCalledOnce();
  expect(draft.entry("chat-a").text).toBe("typed");
  draft.forget("chat-a"); // drops the save still scheduled for the words that stay unsaved
});

function controller(): ChatDraftController {
  return new ChatDraftController(vi.fn());
}

const composerWrite = (retainedChars = 0): object => ({
  composerWrite: { id: expect.stringMatching(/^[0-9a-f-]{36}$/u), retainedChars },
});

describe("private chat drafts", () => {
  it("hydrates a saved draft and never persists the body in browser storage", async () => {
    const local = vi.spyOn(Object.getPrototypeOf(window.localStorage) as Storage, "setItem");
    vi.mocked(readChatDraft).mockResolvedValue({ text: "私の Entwurf", revision: 7 });
    const { result } = renderHook(() => useChatDraft("a"));
    await waitFor(() => expect(result.current.text).toBe("私の Entwurf"));
    expect(result.current.persistence.phase).toBe("saved");
    expect(local).not.toHaveBeenCalled();
    local.mockRestore();
  });

  it("keeps each chat draft isolated while switching away and back", async () => {
    const { result, rerender } = renderHook(({ id }) => useChatDraft(id), {
      initialProps: { id: "a" },
    });
    await waitFor(() => expect(result.current.persistence.phase).toBe("saved"));
    act(() => result.current.setText("A pending"));
    rerender({ id: "b" });
    expect(result.current.text).toBe("");
    await waitFor(() => expect(result.current.persistence.phase).toBe("saved"));
    act(() => result.current.setText("B pending"));
    rerender({ id: "a" });
    expect(result.current.text).toBe("A pending");
  });

  it("reports a replacement only to the composer that owns the visible draft", async () => {
    const remote = deferred<ChatDraft>();
    const replaced = vi.fn();
    vi.mocked(readChatDraft).mockImplementation((id) =>
      id === "a" ? remote.promise : Promise.resolve({ text: "Visible chat B", revision: 1 }),
    );
    const { result, rerender } = renderHook(({ id }) => useChatDraft(id, replaced), {
      initialProps: { id: "a" },
    });
    act(() => result.current.setText("Typed in chat A"));
    rerender({ id: "b" });
    await waitFor(() => expect(result.current.text).toBe("Visible chat B"));
    replaced.mockClear();

    await act(async () => remote.resolve({ text: "Stored chat A", revision: 2 }));
    await act(async () => result.current.controller.save("a"));

    expect(writeChatDraft).toHaveBeenCalledWith(
      "a",
      expect.objectContaining({ text: "Stored chat A\n\nTyped in chat A" }),
    );
    expect(result.current.text).toBe("Visible chat B");
    expect(replaced).not.toHaveBeenCalled();
  });

  it("distinguishes an unsuccessful initial read from an unsaved user edit", async () => {
    vi.mocked(readChatDraft).mockRejectedValueOnce(new TypeError("offline"));
    const { result } = renderHook(() => useChatDraft("a"));
    await waitFor(() => expect(result.current.persistence.phase).toBe("load-failed"));
    expect(result.current.text).toBe("");
    expect(result.current.persistence.hasUnsavedChanges).toBe(false);
    expect(result.current.controller.hasUnsaved()).toBe(false);
    expect(writeChatDraft).not.toHaveBeenCalled();
  });

  it("keeps a save failure stable while typing and resumes only after recovery", async () => {
    vi.useFakeTimers();
    const draft = controller();
    await draft.refresh("a");
    draft.setText("a", "local");
    vi.mocked(writeChatDraft).mockRejectedValueOnce(new TypeError("offline"));
    await draft.save("a");
    draft.setText("a", "newer local");
    await vi.advanceTimersByTimeAsync(500);
    expect(draft.entry("a")).toMatchObject({ text: "newer local", phase: "failed" });
    expect(writeChatDraft).toHaveBeenCalledOnce();
    await expect(draft.prepareClose()).resolves.toBe(false);
    await draft.refresh("a");
    await vi.advanceTimersByTimeAsync(300);
    expect(writeChatDraft).toHaveBeenLastCalledWith("a", {
      text: "newer local",
      expectedRevision: 0,
      ...composerWrite(),
    });
    expect(draft.entry("a").phase).toBe("saved");
    expect(draft.hasUnsaved()).toBe(false);
  });

  it("debounces typing and writes the authoritative expected revision", async () => {
    vi.useFakeTimers();
    const draft = controller();
    vi.mocked(readChatDraft).mockResolvedValue({ text: "old", revision: 8 });
    await draft.refresh("a");
    draft.setText("a", "first");
    await vi.advanceTimersByTimeAsync(200);
    draft.setText("a", "latest");
    await vi.advanceTimersByTimeAsync(299);
    expect(writeChatDraft).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(writeChatDraft).toHaveBeenCalledExactlyOnceWith("a", {
      text: "latest",
      expectedRevision: 8,
      ...composerWrite(),
    });
    expect(draft.entry("a").phase).toBe("saved");
    expect(draft.hasUnsaved()).toBe(false);
  });

  it("saves identical text as a new edit while the first submission still holds its draft", async () => {
    const draft = controller();
    await draft.refresh("a");
    draft.setText("a", "Same words");
    await draft.save("a");
    const first = vi.mocked(writeChatDraft).mock.lastCall?.[1].composerWrite;
    draft.holdJoin("a", "first turn");
    draft.setText("a", "Same words", true);
    draft.releaseJoin("a", "first turn");
    await draft.save("a");
    const second = vi.mocked(writeChatDraft).mock.lastCall?.[1];
    expect(first?.id).toBeDefined();
    expect(second).toMatchObject({ text: "Same words", expectedRevision: 1 });
    expect(second?.composerWrite?.id).toBeDefined();
    expect(second?.composerWrite?.id).not.toBe(first?.id);
  });

  it("keeps the active edit through a late save and reread that project the submitted text out", async () => {
    const replaced = vi.fn();
    const draft = new ChatDraftController(vi.fn(), replaced);
    await draft.refresh("a");
    draft.setText("a", "Recoverable question");
    draft.holdJoin("a", "pending turn");
    const projected = { text: "", revision: 1, submissionSettled: true } as const;
    vi.mocked(writeChatDraft).mockResolvedValueOnce(projected);
    await draft.save("a");
    vi.mocked(readChatDraft).mockResolvedValueOnce(projected);
    await draft.refresh("a");
    expect(draft.entry("a").text).toBe("Recoverable question");
    expect(replaced).not.toHaveBeenCalled();
    expect(draft.hasUnsaved()).toBe(false);
  });

  it.each([false, true])(
    "drops the retired older text when the combined write is acknowledged (submitted %s)",
    async (submitted) => {
      vi.useFakeTimers();
      const draft = controller();
      const initial = deferred<ChatDraft>();
      vi.mocked(readChatDraft).mockReturnValueOnce(initial.promise);
      const loading = draft.refresh("a");
      draft.setText("a", "Sent text");
      draft.holdJoin("a", "send");
      initial.resolve({ text: "Earlier draft", revision: 3 });
      await loading;
      vi.mocked(writeChatDraft).mockResolvedValueOnce(
        submitted
          ? { text: "", revision: 4, submissionSettled: true }
          : { text: "Sent text", revision: 4 },
      );
      await draft.save("a");
      expect(draft.entry("a").text).toBe("Sent text");
      draft.setText("a", "");
      draft.releaseJoin("a", "send");
      await vi.advanceTimersByTimeAsync(300);
      expect(draft.entry("a").text).toBe("");
      expect(
        vi
          .mocked(writeChatDraft)
          .mock.calls.slice(1)
          .map(([, update]) => update.text),
      ).not.toContain("Earlier draft");
    },
  );

  it("keeps a recovered question returned by the save that emptied another draft", async () => {
    vi.useFakeTimers();
    const draft = controller();
    vi.mocked(readChatDraft).mockResolvedValueOnce({ text: "Other draft", revision: 3 });
    await draft.refresh("a");
    draft.setText("a", "");
    vi.mocked(writeChatDraft).mockResolvedValueOnce({ text: "Recovered question", revision: 5 });
    await draft.save("a");
    await vi.advanceTimersByTimeAsync(300);
    expect(draft.entry("a")).toMatchObject({ text: "Recovered question", phase: "saved" });
    expect(draft.hasUnsaved()).toBe(false);
    expect(writeChatDraft).toHaveBeenCalledExactlyOnceWith("a", { text: "", expectedRevision: 3 });
  });

  it("joins a recovered question with typing that arrived while an earlier clear was pending", async () => {
    vi.useFakeTimers();
    const draft = controller();
    vi.mocked(readChatDraft).mockResolvedValueOnce({ text: "Other draft", revision: 3 });
    await draft.refresh("a");
    draft.setText("a", "");
    const result = deferred<ChatDraft>();
    vi.mocked(writeChatDraft).mockReturnValueOnce(result.promise);
    const clearing = draft.save("a");
    await vi.advanceTimersByTimeAsync(0);
    expect(writeChatDraft).toHaveBeenCalledOnce();
    draft.setText("a", "New words");
    result.resolve({ text: "Recovered question", revision: 5 });
    await clearing;
    expect(draft.entry("a").text).toBe("New words");
    await vi.advanceTimersByTimeAsync(300);
    expect(writeChatDraft).toHaveBeenLastCalledWith("a", {
      text: "Recovered question\n\nNew words",
      expectedRevision: 5,
      ...composerWrite(),
    });
    expect(draft.entry("a").text).toBe("Recovered question\n\nNew words");
  });

  it("preserves newer typing while an earlier save is pending", async () => {
    const draft = controller();
    await draft.refresh("a");
    const pending = deferred<ChatDraft>();
    vi.mocked(writeChatDraft).mockReturnValueOnce(pending.promise);
    draft.setText("a", "first");
    const saving = draft.save("a");
    draft.setText("a", "newer");
    pending.resolve({ text: "first", revision: 1 });
    await saving;
    expect(draft.entry("a").text).toBe("newer");
    expect(draft.hasUnsaved()).toBe(true);
    await draft.save("a");
    expect(writeChatDraft).toHaveBeenLastCalledWith("a", {
      text: "newer",
      expectedRevision: 1,
      ...composerWrite(),
    });
    expect(draft.hasUnsaved()).toBe(false);
  });

  it("preserves an explicit clear while the initial saved draft is still loading", async () => {
    vi.useFakeTimers();
    const draft = controller();
    const pending = deferred<ChatDraft>();
    vi.mocked(readChatDraft).mockReturnValueOnce(pending.promise);
    const loading = draft.refresh("a");
    draft.setText("a", "local");
    draft.setText("a", "");
    pending.resolve({ text: "remote", revision: 3 });
    await loading;
    expect(draft.entry("a")).toMatchObject({ text: "", phase: "unsaved" });
    await draft.save("a");
    expect(draft.entry("a")).toMatchObject({ text: "remote", phase: "saved" });
    expect(writeChatDraft).not.toHaveBeenCalled();
  });

  it("keeps typing during initial load without overwriting an existing saved draft", async () => {
    vi.useFakeTimers();
    const draft = controller();
    const pending = deferred<ChatDraft>();
    vi.mocked(readChatDraft).mockReturnValueOnce(pending.promise);
    const loading = draft.refresh("a");
    draft.setText("a", "local");
    pending.resolve({ text: "remote", revision: 3 });
    await loading;
    expect(draft.entry("a")).toMatchObject({ text: "local", phase: "unsaved" });
    expect(writeChatDraft).not.toHaveBeenCalled();
    await draft.save("a");
    expect(writeChatDraft).toHaveBeenCalledExactlyOnceWith("a", {
      text: "remote\n\nlocal",
      expectedRevision: 3,
      ...composerWrite(),
    });
  });

  // Text typed before the saved draft was read met a base nobody had seen. That is not
  // another window's change, so both texts are kept and saved, and nobody is asked to choose.
  describe.each(["chat", "coding-workbench"] as const)(
    "typing before the saved draft is read (%s)",
    (surface) => {
      const read = surface === "chat" ? readChatDraft : readCodingWorkbenchDraft;
      const write = surface === "chat" ? writeChatDraft : writeCodingWorkbenchDraft;
      const replaced = vi.fn();
      const saved = { text: "Saved text", revision: 3 };

      beforeEach(() => {
        vi.useFakeTimers();
        replaced.mockReset();
        vi.mocked(reportClientDiagnostic).mockClear();
        vi.mocked(read).mockReset().mockResolvedValue(saved);
        vi.mocked(write)
          .mockReset()
          .mockImplementation(async (_id: string, update: ChatDraftUpdate): Promise<ChatDraft> => ({
            text: update.text,
            revision: update.expectedRevision + 1,
          }));
      });

      async function typeWhileReading(...texts: readonly string[]): Promise<ChatDraftController> {
        const draft = new ChatDraftController(vi.fn(), replaced, surface);
        const pending = deferred<ChatDraft>();
        vi.mocked(read).mockReturnValueOnce(pending.promise);
        const loading = draft.refresh("coding");
        for (const text of texts) draft.setText("coding", text);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(write).not.toHaveBeenCalled();
        pending.resolve(saved);
        await loading;
        return draft;
      }

      it("keeps and saves both texts, without a conflict", async () => {
        const draft = await typeWhileReading("New", "New text");
        expect(draft.entry("coding").phase).toBe("unsaved");
        await vi.advanceTimersByTimeAsync(300);
        expect(write).toHaveBeenCalledExactlyOnceWith("coding", {
          text: "Saved text\n\nNew text",
          expectedRevision: 3,
          ...(surface === "chat" ? composerWrite() : {}),
        });
        expect(draft.entry("coding")).toMatchObject({
          text: "Saved text\n\nNew text",
          phase: "saved",
          conflict: false,
        });
        expect(replaced).toHaveBeenCalledOnce();
        expect(draft.hasUnsaved()).toBe(false);
        expect(vi.mocked(reportClientDiagnostic).mock.calls).toEqual([
          [expect.any(String), { composerActivity: "saved-draft-joined" }],
        ]);
      });

      it.each([
        { held: false, wide: false },
        { held: true, wide: false },
        { held: false, wide: true },
        { held: true, wide: true },
      ])("keeps oversized combined drafts separate ($held, $wide)", async ({ held, wide }) => {
        const draft = new ChatDraftController(vi.fn(), replaced, surface);
        const pending = deferred<ChatDraft>();
        const remote = {
          text: wide
            ? "é".repeat(MAX_DESKTOP_CHAT_INPUT_BYTES / 2 - 1)
            : "a".repeat(MAX_DESKTOP_CHAT_INPUT_CHARS - 1),
          revision: 3,
        };
        vi.mocked(read).mockReturnValueOnce(pending.promise);
        const loading = draft.refresh("coding");
        draft.setText("coding", "xy");
        if (held) draft.holdJoin("coding", "pending turn");
        pending.resolve(remote);
        await loading;
        await vi.advanceTimersByTimeAsync(300);
        expect(vi.mocked(write).mock.calls).toHaveLength(0);
        const entry = draft.entry("coding");
        expect(entry.text).toBe("xy");
        expect(entry.phase).toBe("conflict");
        expect(entry.base).toBe(remote);
        expect(replaced).not.toHaveBeenCalled();
        expect(reportClientDiagnostic).toHaveBeenCalledWith(expect.any(String), {
          composerActivity: "saved-draft-size-conflict",
        });
      });

      it.each([
        { previous: "  \t\n", typed: "Continue from here", exact: "  \t\n\n\nContinue from here" },
        { previous: "\nSaved line \t\n", typed: " \t", exact: "\nSaved line \t\n\n\n \t" },
        {
          previous: "Saved line  \n",
          typed: "\n  More text\t\n",
          exact: "Saved line  \n\n\n\n  More text\t\n",
        },
      ])(
        "keeps literal whitespace in both saved and newly typed drafts",
        async ({ previous, typed, exact }) => {
          const draft = new ChatDraftController(vi.fn(), replaced, surface);
          const pending = deferred<ChatDraft>();
          vi.mocked(read).mockReturnValueOnce(pending.promise);
          const loading = draft.refresh("coding");
          draft.setText("coding", typed);
          pending.resolve({ text: previous, revision: 3 });
          await loading;
          await vi.advanceTimersByTimeAsync(300);

          expect(write).toHaveBeenCalledExactlyOnceWith("coding", {
            text: exact,
            expectedRevision: 3,
            ...(surface === "chat" ? composerWrite() : {}),
          });
          expect(draft.entry("coding")).toMatchObject({ text: exact, phase: "saved" });
          expect(reportClientDiagnostic).toHaveBeenCalledWith(expect.any(String), {
            composerActivity: "saved-draft-joined",
          });
        },
      );

      it("keeps the exact held prefix while saving whitespace-only new typing", async () => {
        const draft = new ChatDraftController(vi.fn(), replaced, surface);
        const pending = deferred<ChatDraft>();
        vi.mocked(read).mockReturnValueOnce(pending.promise);
        const loading = draft.refresh("coding");
        draft.setText("coding", " \t\n");
        draft.holdJoin("coding", "in-flight request");
        pending.resolve({ text: "Earlier note \t\n", revision: 3 });
        await loading;
        await vi.advanceTimersByTimeAsync(300);

        expect(write).toHaveBeenCalledExactlyOnceWith("coding", {
          text: "Earlier note \t\n\n\n \t\n",
          expectedRevision: 3,
          ...(surface === "chat" ? composerWrite("Earlier note \t\n".length) : {}),
        });
        expect(draft.entry("coding").text).toBe(" \t\n");
        expect(replaced).not.toHaveBeenCalled();
      });

      it("persists an explicit clear of a visible whitespace-only draft", async () => {
        const draft = new ChatDraftController(vi.fn(), replaced, surface);
        vi.mocked(read).mockResolvedValueOnce({ text: " \n\t  ", revision: 3 });
        await draft.refresh("coding");
        expect(draft.entry("coding").text).toBe(" \n\t  ");
        draft.setText("coding", "");
        await vi.advanceTimersByTimeAsync(300);

        expect(write).toHaveBeenCalledExactlyOnceWith("coding", {
          expectedRevision: 3,
          text: "",
        });
        expect(draft.entry("coding")).toMatchObject({ text: "", phase: "saved" });
      });

      it("leaves the field alone until the typing pauses, then joins once", async () => {
        const draft = await typeWhileReading("New");
        await vi.advanceTimersByTimeAsync(299);
        draft.setText("coding", "New text");
        await vi.advanceTimersByTimeAsync(299);
        expect(draft.entry("coding").text).toBe("New text");
        await vi.advanceTimersByTimeAsync(1);
        draft.setText("coding", "Saved text\n\nNew text goes on");
        await vi.advanceTimersByTimeAsync(300);
        expect(write).toHaveBeenLastCalledWith("coding", {
          text: "Saved text\n\nNew text goes on",
          expectedRevision: 4,
          ...(surface === "chat" ? composerWrite() : {}),
        });
      });

      it("restores the saved draft when the typing was taken back before it was read", async () => {
        const draft = await typeWhileReading("x", "");
        await vi.advanceTimersByTimeAsync(300);
        expect(draft.entry("coding")).toMatchObject({ text: "Saved text", phase: "saved" });
        expect(draft.hasUnsaved()).toBe(false);
        expect(write).not.toHaveBeenCalled();
        expect(reportClientDiagnostic).not.toHaveBeenCalled();
      });

      it("does not double a text typed again exactly as it was saved", async () => {
        const draft = await typeWhileReading("Saved text");
        await vi.advanceTimersByTimeAsync(300);
        expect(draft.entry("coding")).toMatchObject({ text: "Saved text", phase: "saved" });
        expect(write).not.toHaveBeenCalled();
      });

      it("joins the current saved draft when it is read again before the join", async () => {
        const draft = await typeWhileReading("New text");
        vi.mocked(read).mockResolvedValue({ text: "Newer saved text", revision: 4 });
        await draft.refresh("coding");
        await expect(draft.prepareClose()).resolves.toBe(true);
        expect(write).toHaveBeenCalledExactlyOnceWith("coding", {
          text: "Newer saved text\n\nNew text",
          expectedRevision: 4,
          ...(surface === "chat" ? composerWrite() : {}),
        });
      });

      it("joins after a first read that failed", async () => {
        const draft = new ChatDraftController(vi.fn(), replaced, surface);
        vi.mocked(read).mockRejectedValueOnce(new TypeError("offline"));
        await draft.refresh("coding");
        draft.setText("coding", "New text");
        await draft.refresh("coding");
        await vi.advanceTimersByTimeAsync(300);
        expect(write).toHaveBeenCalledExactlyOnceWith("coding", {
          text: "Saved text\n\nNew text",
          expectedRevision: 3,
          ...(surface === "chat" ? composerWrite() : {}),
        });
      });

      it("saves both texts but shows only the sent one while a send holds it", async () => {
        const draft = await typeWhileReading("Sent text");
        draft.holdJoin("coding", "send");
        await vi.advanceTimersByTimeAsync(300);
        expect(write).toHaveBeenCalledExactlyOnceWith("coding", {
          text: "Saved text\n\nSent text",
          expectedRevision: 3,
          ...(surface === "chat" ? composerWrite(saved.text.length) : {}),
        });
        expect(draft.entry("coding").text).toBe("Sent text");
        // Focus reads the draft again while the send is still under way.
        vi.mocked(read).mockResolvedValue({ text: "Saved text\n\nSent text", revision: 4 });
        await draft.refresh("coding");
        await vi.advanceTimersByTimeAsync(300);
        expect(draft.entry("coding").text).toBe("Sent text");
        expect(draft.hasUnsaved()).toBe(false);
        await expect(draft.prepareClose()).resolves.toBe(true);
        expect(replaced).not.toHaveBeenCalled();
      });

      it.each([
        ["taken by the send", "", "Saved text"],
        ["kept after a failure", "Sent text", "Saved text\n\nSent text"],
      ])("shows and saves what is left once the text was %s", async (_case, left, expected) => {
        const draft = await typeWhileReading("Sent text");
        draft.holdJoin("coding", "send");
        await vi.advanceTimersByTimeAsync(300);
        draft.setText("coding", left);
        draft.releaseJoin("coding", "send");
        await vi.advanceTimersByTimeAsync(300);
        expect(draft.entry("coding")).toMatchObject({ text: expected, phase: "saved" });
        expect(vi.mocked(write).mock.lastCall?.[1].text).toBe(expected);
        expect(draft.hasUnsaved()).toBe(false);
      });

      it("waits for the last of two holds", async () => {
        const draft = await typeWhileReading("Sent text");
        draft.holdJoin("coding", 1);
        draft.holdJoin("coding", 2);
        draft.releaseJoin("coding", 1);
        await vi.advanceTimersByTimeAsync(300);
        expect(draft.entry("coding").text).toBe("Sent text");
        draft.releaseJoin("coding");
        await vi.advanceTimersByTimeAsync(300);
        expect(draft.entry("coding").text).toBe("Saved text\n\nSent text");
      });

      it("does not repeat the text when only the answer of its save was lost", async () => {
        const draft = await typeWhileReading("Sent text");
        draft.holdJoin("coding", "send");
        vi.mocked(write).mockRejectedValueOnce(new TypeError("offline"));
        await vi.advanceTimersByTimeAsync(300);
        expect(draft.entry("coding").phase).toBe("failed");
        vi.mocked(read).mockResolvedValue({ text: "Saved text\n\nSent text", revision: 4 });
        await draft.refresh("coding");
        draft.releaseJoin("coding", "send");
        await vi.advanceTimersByTimeAsync(300);
        expect(draft.entry("coding")).toMatchObject({
          text: "Saved text\n\nSent text",
          phase: "saved",
        });
        expect(write).toHaveBeenCalledOnce();
      });

      it("asks when another window changes the draft while a send holds the text", async () => {
        const draft = await typeWhileReading("Sent text");
        draft.holdJoin("coding", "send");
        vi.mocked(write).mockRejectedValueOnce(new ApiError("INVALID_REQUEST", "Conflict", 409));
        await vi.advanceTimersByTimeAsync(300);
        vi.mocked(read).mockResolvedValue({ text: "Other window", revision: 4 });
        await draft.refresh("coding");
        draft.releaseJoin("coding", "send");
        expect(draft.entry("coding")).toMatchObject({ text: "Sent text", phase: "conflict" });
        await draft.keepLocal("coding");
        expect(write).toHaveBeenLastCalledWith("coding", {
          text: "Saved text\n\nSent text",
          expectedRevision: 4,
          ...(surface === "chat" ? composerWrite() : {}),
        });
      });

      it("ignores the release of a draft that was removed meanwhile", async () => {
        const draft = await typeWhileReading("Sent text");
        draft.holdJoin("coding", "send");
        draft.forget("coding");
        draft.releaseJoin("coding", "send");
        await vi.advanceTimersByTimeAsync(300);
        expect(write).not.toHaveBeenCalled();
        expect(draft.hasUnsaved()).toBe(false);
      });

      it("still asks when another window changes the draft after it was joined", async () => {
        const draft = await typeWhileReading("New text");
        vi.mocked(write).mockRejectedValueOnce(new ApiError("INVALID_REQUEST", "Conflict", 409));
        await vi.advanceTimersByTimeAsync(300);
        expect(draft.entry("coding")).toMatchObject({
          text: "Saved text\n\nNew text",
          phase: "conflict",
        });
        await draft.restoreSaved("coding");
        draft.setText("coding", "Saved text, edited");
        await vi.advanceTimersByTimeAsync(300);
        expect(write).toHaveBeenLastCalledWith("coding", {
          text: "Saved text, edited",
          expectedRevision: 3,
          ...(surface === "chat" ? composerWrite() : {}),
        });
      });
    },
  );

  it("keeps typing the window has not drawn yet when a saved draft arrives", async () => {
    const drawn = vi.fn();
    const draft = new ChatDraftController(drawn);
    await draft.refresh("a");
    const pending = deferred<ChatDraft>();
    vi.mocked(readChatDraft).mockReturnValueOnce(pending.promise);
    const loading = draft.refresh("a");
    await waitFor(() => expect(readChatDraft).toHaveBeenCalledTimes(2));
    drawn.mockClear();
    vi.mocked(reportClientDiagnostic).mockClear();
    draft.noteText("a", "local");
    expect(drawn).not.toHaveBeenCalled();
    pending.resolve({ text: "remote", revision: 3 });
    await loading;
    expect(draft.entry("a")).toMatchObject({ text: "local", phase: "conflict" });
    expect(reportClientDiagnostic).toHaveBeenCalledExactlyOnceWith(
      "Saved draft met newer typing; typing kept.",
      { composerActivity: "typed-draft-kept" },
    );
    // Reading the same conflict again is not newer typing.
    vi.mocked(readChatDraft).mockResolvedValueOnce({ text: "remote", revision: 3 });
    await draft.refresh("a");
    expect(reportClientDiagnostic).toHaveBeenCalledOnce();
  });

  it("draws saved text that takes the input over before another key can be pressed", async () => {
    vi.mocked(readChatDraft).mockResolvedValue({ text: "", revision: 0 });
    const { result } = renderHook(() => useChatDraft("a"));
    await waitFor(() => expect(result.current.persistence.phase).toBe("saved"));
    vi.mocked(readChatDraft).mockResolvedValueOnce({ text: "saved elsewhere", revision: 1 });
    // Not wrapped in act on purpose: act would draw a render that is only scheduled.
    await result.current.controller.refresh("a");
    expect(result.current.text).toBe("saved elsewhere");
    vi.mocked(readChatDraft).mockResolvedValueOnce({ text: "saved again", revision: 2 });
    await result.current.controller.restoreSaved("a");
    expect(result.current.text).toBe("saved again");
    // Only the take-over is drawn at once: typing afterwards is drawn with React's next render.
    result.current.controller.setText("a", "typed");
    expect(result.current.text).toBe("saved again");
    await waitFor(() => expect(result.current.text).toBe("typed"));
  });

  it("draws a replacement in a shared draft without replacing the other composer", async () => {
    const replaceComposer = vi.fn();
    vi.mocked(readCodingWorkbenchDraft).mockResolvedValue({ text: "", revision: 1 });
    const { result } = renderHook(() => {
      const composer = usePrivateDraft("composer", "coding-workbench", replaceComposer);
      const summary = usePrivateDraft(
        "summary",
        "coding-workbench",
        undefined,
        composer.controller,
      );
      return { composer, summary };
    });
    await waitFor(() => expect(result.current.summary.persistence.phase).toBe("saved"));
    vi.mocked(readCodingWorkbenchDraft).mockResolvedValueOnce({
      text: "Recovered summary",
      revision: 2,
    });
    await result.current.summary.controller.refresh("summary");
    expect(result.current.summary.text).toBe("Recovered summary");
    expect(result.current.composer.text).toBe("");
    expect(replaceComposer).not.toHaveBeenCalled();
  });

  it("saves undrawn typing under its own composer write identity", async () => {
    const draft = controller();
    await draft.refresh("a");
    draft.setText("a", "Same words");
    await draft.save("a");
    const first = vi.mocked(writeChatDraft).mock.lastCall?.[1].composerWrite;
    draft.holdJoin("a", "first turn");
    draft.noteText("a", "Same words", true);
    await draft.save("a");
    const next = vi.mocked(writeChatDraft).mock.lastCall?.[1];
    expect(first?.id).toBeDefined();
    expect(next).toMatchObject({ text: "Same words", expectedRevision: 1, ...composerWrite() });
    expect(next?.composerWrite?.id).not.toBe(first?.id);
  });

  it("draws noted typing exactly once when it is published", () => {
    const drawn = vi.fn();
    const draft = new ChatDraftController(drawn);
    draft.noteText("a", "local");
    draft.setText("a", "local");
    draft.setText("a", "local");
    expect(drawn).toHaveBeenCalledOnce();
    expect(draft.entry("a")).toMatchObject({ text: "local", edited: true, editVersion: 1 });
    draft.forget("a");
  });

  it("does not erase noted typing during explicit use-saved resolution", async () => {
    const draft = controller();
    vi.mocked(readChatDraft).mockResolvedValueOnce({ text: "saved", revision: 1 });
    await draft.refresh("a");
    const pending = deferred<ChatDraft>();
    vi.mocked(readChatDraft).mockReturnValueOnce(pending.promise);
    const restoring = draft.restoreSaved("a");
    draft.noteText("a", "newer");
    pending.resolve({ text: "remote", revision: 2 });
    await restoring;
    expect(draft.entry("a")).toMatchObject({ text: "newer", phase: "conflict" });
  });

  it("saves typing during initial load when the saved draft was empty", async () => {
    const draft = controller();
    const pending = deferred<ChatDraft>();
    vi.mocked(readChatDraft).mockReturnValueOnce(pending.promise);
    const loading = draft.refresh("a");
    draft.setText("a", "local");
    pending.resolve({ text: "", revision: 2 });
    await loading;
    await draft.save("a");
    expect(writeChatDraft).toHaveBeenCalledWith("a", {
      text: "local",
      expectedRevision: 2,
      ...composerWrite(),
    });
  });

  it("asks for no choice when the saved draft that refused the revision is the same text", async () => {
    // A failed turn: the server gives the question back under a new revision, this window puts the
    // same question back into its composer.
    vi.mocked(readChatDraft)
      .mockResolvedValueOnce({ text: "", revision: 1 })
      .mockResolvedValue({ text: "question", revision: 2 });
    vi.mocked(writeChatDraft).mockRejectedValueOnce(
      new ApiError("INVALID_REQUEST", "Conflict", 409),
    );
    const draft = controller();
    await draft.refresh("a");
    draft.setText("a", "question", true);
    await draft.save("a");
    expect(draft.entry("a")).toMatchObject({
      text: "question",
      phase: "saved",
      conflict: false,
      base: { text: "question", revision: 3 },
    });
    expect(vi.mocked(writeChatDraft)).toHaveBeenLastCalledWith(
      "a",
      expect.objectContaining({ text: "question", expectedRevision: 2 }),
    );
    expect(reportClientDiagnostic).not.toHaveBeenCalledWith(
      "Private chat draft save failed.",
      expect.anything(),
    );
    expect(draft.hasUnsaved()).toBe(false);
  });

  it("leaves the choice when a send starts while the refused draft is read again", async () => {
    const saved = deferred<ChatDraft>();
    vi.mocked(readChatDraft)
      .mockResolvedValueOnce({ text: "", revision: 1 })
      .mockReturnValueOnce(saved.promise);
    vi.mocked(writeChatDraft).mockRejectedValueOnce(
      new ApiError("INVALID_REQUEST", "Conflict", 409),
    );
    const draft = controller();
    await draft.refresh("a");
    draft.setText("a", "question", true);
    const saving = draft.save("a");
    await vi.waitFor(() => {
      expect(readChatDraft).toHaveBeenCalledTimes(2);
    });
    draft.holdJoin("a", 1);
    saved.resolve({ text: "question", revision: 2 });
    await saving;
    expect(vi.mocked(writeChatDraft)).toHaveBeenCalledOnce();
  });

  it("asks for no choice when a send took its question out of the draft and failed", async () => {
    // The turn was admitted, so the server emptied the draft. A browser that is connected again
    // reads it before the failed turn has given the question back to the composer.
    vi.mocked(readChatDraft)
      .mockResolvedValueOnce({ text: "", revision: 0 })
      .mockResolvedValue({ text: "", revision: 1 });
    vi.mocked(writeChatDraft).mockResolvedValueOnce({
      text: "",
      revision: 1,
      submissionSettled: true,
    });
    const draft = controller();
    await draft.refresh("a");
    draft.setText("a", "question");
    draft.holdJoin("a", 1);
    await draft.save("a");
    draft.setText("a", "question", true);
    await draft.refresh("a");
    expect(draft.entry("a")).toMatchObject({ text: "question", conflict: false });
    draft.releaseJoin("a", 1);
    await draft.save("a");
    expect(draft.entry("a")).toMatchObject({ text: "question", phase: "saved" });
    expect(vi.mocked(writeChatDraft)).toHaveBeenLastCalledWith(
      "a",
      expect.objectContaining({ text: "question", expectedRevision: 1 }),
    );
  });

  it("keeps what was typed while the same saved text was being read", async () => {
    const saved = deferred<ChatDraft>();
    vi.mocked(readChatDraft)
      .mockResolvedValueOnce({ text: "", revision: 1 })
      .mockReturnValueOnce(saved.promise);
    vi.mocked(writeChatDraft).mockRejectedValueOnce(
      new ApiError("INVALID_REQUEST", "Conflict", 409),
    );
    const draft = controller();
    await draft.refresh("a");
    draft.setText("a", "question");
    const saving = draft.save("a");
    await vi.waitFor(() => expect(readChatDraft).toHaveBeenCalledTimes(2));
    draft.setText("a", "question, and more");
    saved.resolve({ text: "question", revision: 2 });
    await saving;
    expect(draft.entry("a")).toMatchObject({ text: "question, and more", phase: "saved" });
    expect(vi.mocked(writeChatDraft)).toHaveBeenLastCalledWith(
      "a",
      expect.objectContaining({ text: "question, and more", expectedRevision: 2 }),
    );
  });

  it("keeps the text and says it is not saved when the saved draft can't be read again", async () => {
    vi.mocked(readChatDraft)
      .mockResolvedValueOnce({ text: "", revision: 1 })
      .mockRejectedValue(new Error("offline"));
    vi.mocked(writeChatDraft).mockRejectedValueOnce(
      new ApiError("INVALID_REQUEST", "Conflict", 409),
    );
    const draft = controller();
    await draft.refresh("a");
    draft.setText("a", "question");
    await draft.save("a");
    expect(draft.entry("a")).toMatchObject({ text: "question", phase: "failed" });
    expect(draft.hasUnsaved()).toBe(true);
  });

  it("never replays a conflicting mutation on focus or repeated refresh", async () => {
    const draft = controller();
    await draft.refresh("a");
    draft.setText("a", "local");
    vi.mocked(writeChatDraft).mockRejectedValueOnce(
      new ApiError("INVALID_REQUEST", "Conflict", 409),
    );
    await draft.save("a");
    vi.mocked(readChatDraft).mockResolvedValue({ text: "other tab", revision: 2 });
    await draft.refresh("a");
    await draft.refresh("a");
    await draft.save("a");
    expect(draft.entry("a")).toMatchObject({ text: "local", phase: "conflict" });
    expect(writeChatDraft).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "retains conflict through a failed read and later recovery (edit again: %s)",
    async (editAgain) => {
      const draft = controller();
      await draft.refresh("a");
      draft.setText("a", "local");
      vi.mocked(readChatDraft).mockResolvedValue({ text: "other tab", revision: 2 });
      await draft.refresh("a");
      vi.mocked(readChatDraft).mockRejectedValueOnce(new TypeError("offline"));
      await draft.refresh("a");
      if (editAgain) draft.setText("a", "newer local");
      await draft.refresh("a");
      await draft.save("a");
      expect(writeChatDraft).not.toHaveBeenCalled();
      expect(draft.entry("a")).toMatchObject({
        text: editAgain ? "newer local" : "local",
        phase: "conflict",
      });
      await expect(draft.prepareClose()).resolves.toBe(false);
    },
  );

  it("only explicit keep-local resolution replaces the current remote revision", async () => {
    const draft = controller();
    await draft.refresh("a");
    draft.setText("a", "local");
    vi.mocked(readChatDraft).mockResolvedValue({ text: "other", revision: 9 });
    await draft.refresh("a");
    await draft.keepLocal("a");
    expect(writeChatDraft).toHaveBeenCalledExactlyOnceWith("a", {
      text: "local",
      expectedRevision: 9,
      ...composerWrite(),
    });
    expect(draft.entry("a").phase).toBe("saved");
  });

  it("explicit use-saved resolution restores the current remote text", async () => {
    const draft = controller();
    await draft.refresh("a");
    draft.setText("a", "local");
    vi.mocked(readChatDraft).mockResolvedValue({ text: "remote", revision: 5 });
    await draft.restoreSaved("a");
    expect(draft.entry("a")).toMatchObject({ text: "remote", phase: "saved" });
    expect(writeChatDraft).not.toHaveBeenCalled();
  });

  it("does not erase new typing during explicit use-saved resolution", async () => {
    const draft = controller();
    await draft.refresh("a");
    draft.setText("a", "local");
    const pending = deferred<ChatDraft>();
    vi.mocked(readChatDraft).mockReturnValueOnce(pending.promise);
    const loading = draft.restoreSaved("a");
    draft.setText("a", "new local");
    pending.resolve({ text: "remote", revision: 5 });
    await loading;
    expect(draft.entry("a")).toMatchObject({ text: "new local", phase: "conflict" });
  });

  it("retains unsaved typing after a denied read and recovers on session redemption", async () => {
    vi.mocked(readChatDraft).mockRejectedValueOnce(new ApiError("NOT_FOUND", "Unavailable", 404));
    const { result } = renderHook(() => useChatDraft("a"));
    await waitFor(() => expect(result.current.persistence.phase).toBe("unavailable"));
    act(() => result.current.setText("retained"));
    act(() => notifyCodingAppSessionChanged());
    await waitFor(() => expect(readChatDraft).toHaveBeenCalledTimes(2));
    expect(result.current.text).toBe("retained");
    await act(() => result.current.controller.save("a"));
    expect(result.current.persistence.phase).toBe("saved");
  });

  // #4068: an unpaired browser reads every draft as 404 by design, and the server records that
  // refusal. Reporting each one as a client failure buried the real ones; an offline read still is.
  it("does not report a read refused as an access decision as a client failure", async () => {
    vi.mocked(reportClientDiagnostic).mockClear();
    vi.mocked(readChatDraft).mockRejectedValueOnce(new ApiError("NOT_FOUND", "Unavailable", 404));
    const denied = renderHook(() => useChatDraft("a"));
    await waitFor(() => expect(denied.result.current.persistence.phase).toBe("unavailable"));
    expect(reportClientDiagnostic).not.toHaveBeenCalled();
    denied.unmount();

    vi.mocked(readChatDraft).mockRejectedValueOnce(new TypeError("offline"));
    const offline = renderHook(() => useChatDraft("b"));
    await waitFor(() => expect(offline.result.current.persistence.phase).toBe("load-failed"));
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "Private chat draft read failed.",
      expect.objectContaining({ errorKind: expect.any(String) as unknown as string }),
    );
  });

  it("queues session refresh behind a pending read", async () => {
    const pending = deferred<ChatDraft>();
    vi.mocked(readChatDraft).mockReturnValueOnce(pending.promise);
    const { result } = renderHook(() => useChatDraft("a"));
    act(() => notifyCodingAppSessionChanged());
    pending.resolve({ text: "stale", revision: 1 });
    vi.mocked(readChatDraft).mockResolvedValue({ text: "current", revision: 2 });
    await waitFor(() => expect(result.current.text).toBe("current"));
    expect(readChatDraft).toHaveBeenCalledTimes(2);
  });

  it("persists clearing a typed draft after admission", async () => {
    const draft = controller();
    vi.mocked(readChatDraft).mockResolvedValue({ text: "sent text", revision: 4 });
    await draft.refresh("a");
    draft.setText("a", "");
    await draft.save("a");
    expect(writeChatDraft).toHaveBeenCalledWith("a", { text: "", expectedRevision: 4 });
  });

  it("warns before unload until a dirty draft is acknowledged", async () => {
    const draft = controller();
    await draft.refresh("a");
    renderHook(() => useChatDraftUnloadGuard(draft, 0));
    draft.setText("a", "pending");
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await waitFor(() => expect(draft.hasUnsaved()).toBe(false));
    const saved = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(saved);
    expect(saved.defaultPrevented).toBe(false);
  });

  it("flushes typing before the first read without waiting for another timer", async () => {
    vi.useFakeTimers();
    const draft = controller();
    await draft.refresh("other");
    draft.setText("a", "first words");
    draft.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(writeChatDraft).toHaveBeenCalledWith("a", {
      text: "first words",
      expectedRevision: 0,
      ...composerWrite(),
    });
  });

  it.each(["latest", ""])("flushes %j as soon as the previous save settles", async (latest) => {
    vi.useFakeTimers();
    const draft = controller();
    await draft.refresh("a");
    const pending = deferred<ChatDraft>();
    vi.mocked(writeChatDraft).mockReturnValueOnce(pending.promise);
    draft.setText("a", "first");
    const saving = draft.save("a");
    await vi.advanceTimersByTimeAsync(0);
    draft.setText("a", latest);
    expect(draft.hasUnsaved()).toBe(true);
    draft.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(writeChatDraft).toHaveBeenCalledOnce();
    pending.resolve({ text: "first", revision: 1 });
    await saving;
    await vi.advanceTimersByTimeAsync(0);
    expect(writeChatDraft).toHaveBeenLastCalledWith("a", {
      text: latest,
      expectedRevision: 1,
      ...(latest === "" ? {} : composerWrite()),
    });
  });

  it("flushes a pending draft when the page hides without beforeunload", async () => {
    vi.useFakeTimers();
    const draft = controller();
    await draft.refresh("a");
    const view = renderHook(() => useChatDraftUnloadGuard(draft, 0));
    draft.setText("a", "Keep the latest edit on reload");
    window.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(0);
    expect(writeChatDraft).toHaveBeenCalledOnce();
    expect(writeChatDraft).toHaveBeenCalledWith("a", {
      text: "Keep the latest edit on reload",
      expectedRevision: 0,
      ...composerWrite(),
    });
    view.unmount();
  });

  it("warns before unload for transient attachments even with a saved draft", async () => {
    const draft = controller();
    await draft.refresh("a");
    renderHook(() => useChatDraftUnloadGuard(draft, 1));
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });
  it("waits for a confirmed private save before immediate window close", async () => {
    const draft = controller();
    await draft.refresh("a");
    const pending = deferred<ChatDraft>();
    vi.mocked(writeChatDraft).mockReturnValueOnce(pending.promise);
    draft.setText("a", "Immediately closed draft");
    const closing = draft.prepareClose();
    let closed = false;
    void closing.then((allowed) => {
      closed = allowed;
    });
    await waitFor(() => expect(writeChatDraft).toHaveBeenCalledOnce());
    expect(closed).toBe(false);
    pending.resolve({ text: "Immediately closed draft", revision: 1 });
    await expect(closing).resolves.toBe(true);
    expect(draft.hasUnsaved()).toBe(false);
  });

  it("keeps the window open when immediate close cannot save its draft", async () => {
    const draft = controller();
    await draft.refresh("a");
    vi.mocked(writeChatDraft).mockRejectedValueOnce(new TypeError("offline"));
    draft.setText("a", "Keep this text");
    await expect(draft.prepareClose()).resolves.toBe(false);
    expect(draft.entry("a")).toMatchObject({ text: "Keep this text", phase: "failed" });
  });

  it("waits for initial load and saves typing before closing", async () => {
    const draft = controller();
    const pending = deferred<ChatDraft>();
    vi.mocked(readChatDraft).mockReturnValueOnce(pending.promise);
    const loading = draft.refresh("a");
    draft.setText("a", "Typed during load");
    const closing = draft.prepareClose();
    pending.resolve({ text: "", revision: 4 });
    await loading;
    await expect(closing).resolves.toBe(true);
    expect(writeChatDraft).toHaveBeenCalledWith("a", {
      text: "Typed during load",
      expectedRevision: 4,
      ...composerWrite(),
    });
  });

  it("keeps a conflicting draft open instead of implicitly overwriting remote text", async () => {
    const draft = controller();
    await draft.refresh("a");
    draft.setText("a", "Local");
    vi.mocked(readChatDraft).mockResolvedValue({ text: "Remote", revision: 3 });
    await draft.refresh("a");
    await expect(draft.prepareClose()).resolves.toBe(false);
    expect(writeChatDraft).not.toHaveBeenCalled();
  });
  it.each(["a", "new-chat"])(
    "drains edits to %s arriving while another chat saves for close",
    async (editedChat) => {
      const draft = controller();
      await draft.refresh("a");
      await draft.refresh("b");
      const pending = deferred<ChatDraft>();
      vi.mocked(writeChatDraft).mockReturnValueOnce(pending.promise);
      draft.setText("b", "B pending");
      const closing = draft.prepareClose();
      await waitFor(() => expect(writeChatDraft).toHaveBeenCalledOnce());
      draft.setText(editedChat, "Typed during close");
      pending.resolve({ text: "B pending", revision: 1 });
      await expect(closing).resolves.toBe(true);
      expect(draft.hasUnsaved()).toBe(false);
      expect(writeChatDraft).toHaveBeenLastCalledWith(editedChat, {
        text: "Typed during close",
        expectedRevision: 0,
        ...composerWrite(),
      });
    },
  );
});

describe("private Coding Workbench drafts", () => {
  it("preserves unsaved composer words when an earlier handoff receipt acknowledges a retry", async () => {
    vi.useFakeTimers();
    const key = "coding-slot-1";
    const remote = { text: "Previously added excerpt", revision: 3 };
    vi.mocked(readCodingWorkbenchDraft).mockReset().mockResolvedValue(remote);
    vi.mocked(writeCodingWorkbenchDraft).mockReset().mockResolvedValue(remote);
    const draft = new ChatDraftController(vi.fn(), undefined, "coding-workbench");
    await draft.refresh(key);
    const local = "My newer unsaved text";
    draft.setText(key, local);
    await expect(
      draft.commitHandoff(key, local, `${local}\n\nEarlier excerpt`, {
        binding: "a".repeat(64),
        expectedReviewRevision: 1,
        action: "add",
      }),
    ).resolves.toBe(true);
    expect(draft.entry(key)).toMatchObject({ text: local, phase: "conflict", base: remote });
  });

  it("tells a saved draft that arrived from what the person typed or added", async () => {
    vi.useFakeTimers();
    const key = "coding";
    const saved = { text: "Saved text", revision: 3 };
    vi.mocked(readCodingWorkbenchDraft).mockReset().mockResolvedValue(saved);
    vi.mocked(writeCodingWorkbenchDraft)
      .mockReset()
      .mockResolvedValue({ text: "Saved text\n\nExcerpt", revision: 4 });
    const draft = new ChatDraftController(vi.fn(), undefined, "coding-workbench");
    expect(draft.entry(key).arrived).toBe(false);
    await draft.refresh(key);
    expect(draft.entry(key)).toMatchObject({ text: "Saved text", arrived: true });
    // The person adds the excerpt: that is their own change, though the server answers it.
    await expect(
      draft.commitHandoff(key, "Saved text", "Saved text\n\nExcerpt", {
        binding: "a".repeat(64),
        expectedReviewRevision: 1,
        action: "add",
      }),
    ).resolves.toBe(true);
    expect(draft.entry(key)).toMatchObject({ text: "Saved text\n\nExcerpt", arrived: false });
    await draft.refresh(key);
    expect(draft.entry(key)).toMatchObject({ text: "Saved text", arrived: true });
    draft.setText(key, "Typed");
    expect(draft.entry(key).arrived).toBe(false);
  });

  // The review was composed from the typed text alone, so committing it would drop the saved text.
  it("refuses a handoff composed before the saved draft was joined", async () => {
    vi.useFakeTimers();
    vi.mocked(readCodingWorkbenchDraft)
      .mockReset()
      .mockResolvedValue({ text: "Saved text", revision: 3 });
    vi.mocked(writeCodingWorkbenchDraft).mockReset();
    const draft = new ChatDraftController(vi.fn(), undefined, "coding-workbench");
    draft.setText("coding", "New text");
    await draft.refresh("coding");
    await expect(
      draft.commitHandoff("coding", "New text", "New text\n\nExcerpt", {
        binding: "a".repeat(64),
        expectedReviewRevision: 1,
        action: "add",
      }),
    ).resolves.toBe(false);
    expect(writeCodingWorkbenchDraft).not.toHaveBeenCalled();
  });

  it("restores the window's unsent text after a reload and saves edits to that window", async () => {
    vi.mocked(readCodingWorkbenchDraft)
      .mockReset()
      .mockResolvedValue({ text: "Synthetic task intent", revision: 3 });
    vi.mocked(writeCodingWorkbenchDraft)
      .mockReset()
      .mockImplementation(async (_id: string, update: ChatDraftUpdate): Promise<ChatDraft> => ({
        text: update.text,
        revision: update.expectedRevision + 1,
      }));
    const { result } = renderHook(() =>
      usePrivateDraft("coding-workbench-mabc12", "coding-workbench"),
    );
    await waitFor(() => expect(result.current.text).toBe("Synthetic task intent"));
    expect(readCodingWorkbenchDraft).toHaveBeenCalledWith("coding-workbench-mabc12");
    act(() => result.current.setText("Edited intent"));
    await waitFor(() =>
      expect(writeCodingWorkbenchDraft).toHaveBeenCalledWith("coding-workbench-mabc12", {
        text: "Edited intent",
        expectedRevision: 3,
      }),
    );
    expect(readChatDraft).not.toHaveBeenCalled();
    expect(writeChatDraft).not.toHaveBeenCalled();
  });

  it("keeps words typed while the window's saved text is still loading", async () => {
    const pending = deferred<ChatDraft>();
    vi.mocked(writeCodingWorkbenchDraft).mockClear();
    vi.mocked(readCodingWorkbenchDraft).mockReturnValueOnce(pending.promise);
    const { result } = renderHook(() => usePrivateDraft("window-1", "coding-workbench"));
    await waitFor(() => expect(readCodingWorkbenchDraft).toHaveBeenCalled());
    // The Workbench input reports every edit at once, so there is no frame to lose.
    await act(async () => {
      result.current.setText("typed");
      pending.resolve({ text: "saved", revision: 4 });
      await pending.promise;
    });
    expect(result.current.persistence.phase).toBe("unsaved");
    expect(result.current.text).toBe("typed");
    await act(async () => result.current.controller.save("window-1"));
    expect(writeCodingWorkbenchDraft).toHaveBeenCalledExactlyOnceWith("window-1", {
      text: "saved\n\ntyped",
      expectedRevision: 4,
    });
    expect(result.current.text).toBe("saved\n\ntyped");
  });

  it("stays local without a window identity", async () => {
    vi.mocked(readCodingWorkbenchDraft).mockReset();
    vi.mocked(writeCodingWorkbenchDraft).mockReset();
    vi.useFakeTimers();
    const { result } = renderHook(() => usePrivateDraft(undefined, "coding-workbench"));
    act(() => result.current.setText("Local only"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(result.current.text).toBe("Local only");
    expect(readCodingWorkbenchDraft).not.toHaveBeenCalled();
    expect(writeCodingWorkbenchDraft).not.toHaveBeenCalled();
  });
});

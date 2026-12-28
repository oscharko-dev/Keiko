import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readGitCommitDraft, writeGitCommitDraft } from "@/lib/chat-draft-api";
import type { GitMutationOutcome } from "./git-client-seam";
import { setClientDiagnosticWriter, resetClientDiagnosticWriter } from "@/lib/client-diagnostics";
import { windowClosePreparation } from "../../../windows/chatWindowActivity";
import { useRepositoryCommitDraft } from "./useRepositoryCommitDraft";

vi.mock("@/lib/chat-draft-api", async (original) => ({
  ...(await original<typeof import("@/lib/chat-draft-api")>()),
  readGitCommitDraft: vi.fn(),
  writeGitCommitDraft: vi.fn(),
}));

function pendingResult<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const owner = "a".repeat(64);
const root = "/repo-a";
const saved = { text: "subject\nbody", revision: 6 };
const success = { schemaVersion: "1", status: "succeeded", actionKind: "commit" } as const;
const read = vi.mocked(readGitCommitDraft);
const write = vi.mocked(writeGitCommitDraft);

beforeEach(() => {
  read.mockReset().mockResolvedValue(saved);
  write.mockReset().mockImplementation(async (_, update) => ({
    revision: update.expectedRevision + 1,
    text: update.text,
  }));
});

describe("checkout-owned commit messages", () => {
  it("keeps an edit made during a commit and the message of a different checkout", async () => {
    const { result, rerender } = renderHook((id: string) => useRepositoryCommitDraft(root, id), {
      initialProps: owner,
    });
    await waitFor(() => expect(result.current.summary).toBe("subject"));
    const pending = pendingResult<GitMutationOutcome>();
    const committing = result.current.commitMessage(() => pending.promise);
    act(() => result.current.setBody("new description"));
    read.mockResolvedValue({ text: "separate\n", revision: 1 });
    rerender("b".repeat(64));
    await waitFor(() => expect(result.current.summary).toBe("separate"));
    await act(async () => {
      pending.resolve(success);
      await committing;
    });
    expect(result.current.summary).toBe("separate");
    await act(async () => {
      await result.current.persistence?.prepareClose();
    });
    expect(write).toHaveBeenCalledExactlyOnceWith(owner + root, {
      text: "subject\nnew description",
      expectedRevision: 6,
    });
  });

  it("keeps the submitted fields when a commit fails and binds a late success to its own checkout", async () => {
    const { result, rerender } = renderHook((id: string) => useRepositoryCommitDraft(root, id), {
      initialProps: owner,
    });
    await waitFor(() => expect(result.current.summary).toBe("subject"));
    await act(async () => {
      await result.current.commitMessage(async () => ({ ...success, status: "failed" }));
    });
    expect(result.current.body).toBe("body");
    expect(write).not.toHaveBeenCalled();
    const pending = pendingResult<GitMutationOutcome>();
    const committing = result.current.commitMessage(() => pending.promise);
    read.mockResolvedValue({ text: "other\n", revision: 8 });
    rerender("b".repeat(64));
    await waitFor(() => expect(result.current.summary).toBe("other"));
    await act(async () => {
      pending.resolve(success);
      await committing;
    });
    expect(result.current.summary).toBe("other");
    expect(write).toHaveBeenCalledExactlyOnceWith(owner + root, { text: "", expectedRevision: 6 });
  });

  it("keeps a subject typed during restoration separate from the saved message", async () => {
    const pending = pendingResult<typeof saved>();
    read.mockReturnValueOnce(pending.promise);
    const { result } = renderHook(() => useRepositoryCommitDraft(root, owner));
    await waitFor(() => expect(read).toHaveBeenCalled());
    act(() => result.current.setSummary("typed first"));
    await act(async () => {
      pending.resolve(saved);
      await pending.promise;
    });
    expect(result.current.summary).toBe("typed first");
    expect(result.current.body).toBe("");
    expect(result.current.persistence?.phase).toBe("conflict");
    const lateProposal = result.current.applySuggestion;
    act(() => result.current.applySuggestion({ summary: "unrelated idea", body: "detail" }));
    expect(result.current.summary).toBe("typed first");
    expect(write).not.toHaveBeenCalled();
    await act(async () => {
      await result.current.persistence?.restoreSaved();
    });
    act(() => lateProposal({ summary: "delayed proposal", body: "late" }));
    expect(result.current.summary).toBe("subject");
    expect(result.current.body).toBe("body");
  });

  it("keeps an authored correction made while the proposed message is being submitted", async () => {
    const { result } = renderHook(() => useRepositoryCommitDraft(root, owner));
    await waitFor(() => expect(result.current.summary).toBe("subject"));
    act(() => result.current.applySuggestion({ summary: "proposal", body: "detail" }));
    const pending = pendingResult<GitMutationOutcome>();
    const committing = result.current.commitMessage(() => pending.promise);
    act(() => result.current.setSummary("my next message"));
    await act(async () => {
      pending.resolve(success);
      await committing;
      await result.current.persistence?.prepareClose();
    });
    expect(result.current.summary).toBe("my next message");
    expect(write).toHaveBeenCalledExactlyOnceWith(owner + root, {
      text: "my next message\ndetail",
      expectedRevision: saved.revision,
    });
  });

  it("retires the overlay and callback on a clean replacement from a second window", async () => {
    const { result } = renderHook(() => useRepositoryCommitDraft(root, owner));
    await waitFor(() => expect(result.current.summary).toBe("subject"));
    const pending = result.current.applySuggestion;
    act(() => result.current.applySuggestion({ summary: "checkout idea", body: "detail" }));
    expect(result.current.summary).toBe("checkout idea");
    read.mockResolvedValueOnce({ text: "next subject\nnext body", revision: 7 });
    await act(async () => {
      await result.current.persistence?.retry();
    });
    expect(result.current.summary).toBe("next subject");
    expect(result.current.body).toBe("next body");
    act(() => pending({ summary: "stale reply", body: "old" }));
    expect(result.current.summary).toBe("next subject");
    expect(write).not.toHaveBeenCalled();
  });

  it("cannot retire another window's replacement during a generated-message commit", async () => {
    const { result } = renderHook(() => useRepositoryCommitDraft(root, owner));
    await waitFor(() => expect(result.current.summary).toBe("subject"));
    act(() => result.current.applySuggestion({ summary: "checkout idea", body: "detail" }));
    const submit = result.current.commitMessage;
    read.mockResolvedValueOnce({ text: "next subject\nnext body", revision: 7 });
    await act(async () => {
      await result.current.persistence?.retry();
    });
    await act(async () => {
      await submit(async () => success);
    });
    expect(result.current.summary).toBe("next subject");
    expect(write).not.toHaveBeenCalled();
  });

  it("keeps a second window's later revision even if the author typed identical words", async () => {
    const { result } = renderHook(() => useRepositoryCommitDraft(root, owner));
    await waitFor(() => expect(result.current.summary).toBe("subject"));
    const old = result.current.commitMessage;
    const token = result.current.messageVersion;
    read.mockResolvedValueOnce({ ...saved, revision: 7 });
    await act(async () => {
      await result.current.persistence?.retry();
    });
    expect(result.current.messageVersion).not.toBe(token);
    await act(async () => {
      await old(async () => success);
    });
    expect(result.current.summary).toBe("subject");
    expect(write).not.toHaveBeenCalled();
  });

  it("retires the saved version underneath a successfully submitted suggestion", async () => {
    const { result } = renderHook(() => useRepositoryCommitDraft(root, owner));
    await waitFor(() => expect(result.current.summary).toBe("subject"));
    act(() => result.current.applySuggestion({ summary: "proposal", body: "detail" }));
    await act(async () => {
      await result.current.commitMessage(async () => success);
    });
    expect(result.current.summary).toBe("");
    expect(result.current.body).toBe("");
    expect(write).toHaveBeenCalledExactlyOnceWith(owner + root, {
      text: "",
      expectedRevision: saved.revision,
    });
  });

  it("drops a generated proposal when the same path changes verified owner and back", async () => {
    const { result, rerender } = renderHook((id: string) => useRepositoryCommitDraft(root, id), {
      initialProps: owner,
    });
    await waitFor(() => expect(result.current.summary).toBe("subject"));
    act(() => result.current.applySuggestion({ summary: "old suggestion", body: "detail" }));
    read.mockResolvedValueOnce({ text: "other", revision: 9 });
    rerender("c".repeat(64));
    await waitFor(() => expect(result.current.summary).toBe("other"));
    rerender(owner);
    expect(result.current.summary).toBe("subject");
    expect(write).not.toHaveBeenCalled();
  });

  it("keeps close pending through a delayed save and its successful commit's clear", async () => {
    const pending = pendingResult<typeof saved>();
    read.mockResolvedValue({ text: "", revision: 0 });
    write.mockReturnValueOnce(pending.promise);
    const { result } = renderHook(() => useRepositoryCommitDraft(root, owner));
    await waitFor(() => expect(result.current.persistence?.phase).toBe("saved"));
    act(() => result.current.setSummary("sent"));
    act(() => {
      void result.current.persistence?.prepareClose();
    });
    await waitFor(() => expect(write).toHaveBeenCalled());
    await act(async () => {
      await result.current.commitMessage(async () => success);
    });
    const ready = result.current.persistence?.isCloseReady();
    await act(async () => {
      pending.resolve({ text: "sent\n", revision: 1 });
      await pending.promise;
    });
    expect(ready).toBe(false);
    await waitFor(() =>
      expect(write).toHaveBeenLastCalledWith(owner + root, { text: "", expectedRevision: 1 }),
    );
    await waitFor(() => expect(result.current.persistence?.isCloseReady()).toBe(true));
  });

  it("offers a recovery copy for a delayed conflict on a displaced checkout", async () => {
    const pending = pendingResult<typeof saved>();
    read.mockReturnValueOnce(pending.promise);
    const { result, rerender } = renderHook((id: string) => useRepositoryCommitDraft(root, id), {
      initialProps: owner,
    });
    await waitFor(() => expect(read).toHaveBeenCalled());
    act(() => result.current.setSummary("my earlier checkout"));
    read.mockResolvedValueOnce({ text: "other", revision: 9 });
    rerender("c".repeat(64));
    await waitFor(() => expect(result.current.summary).toBe("other"));
    await act(async () => {
      pending.resolve(saved);
      await pending.promise;
    });
    expect(result.current.summary).toBe("other");
    expect(result.current.recovery?.text).toBe("my earlier checkout\n");
    expect(result.current.persistence?.isCloseReady()).toBe(false);
    act(() => result.current.recovery?.discard());
    expect(result.current.recovery).toBeUndefined();
    expect(result.current.persistence?.isCloseReady()).toBe(true);
    expect(write).not.toHaveBeenCalled();
  });

  it("leaves a later message alone when the committed checkout's copy was discarded meanwhile", async () => {
    write.mockRejectedValue(new Error("Fixture draft save failed"));
    const { result, rerender } = renderHook((id: string) => useRepositoryCommitDraft(root, id), {
      initialProps: owner,
    });
    await waitFor(() => expect(result.current.summary).toBe("subject"));
    act(() => result.current.setSummary("mine"));
    const pending = pendingResult<GitMutationOutcome>();
    const committing = result.current.commitMessage(() => pending.promise);
    read.mockResolvedValue({ text: "other\n", revision: 1 });
    rerender("c".repeat(64));
    await waitFor(() => expect(result.current.recovery).toBeDefined());
    act(() => result.current.recovery?.discard());
    read.mockResolvedValue({ text: "newer\n", revision: 9 });
    rerender(owner);
    await waitFor(() => expect(result.current.summary).toBe("newer"));
    await act(async () => {
      pending.resolve(success);
      await committing;
    });
    expect(result.current.summary).toBe("newer");
  });

  it("protects the Git window close while an initial read meets an edit", async ({
    onTestFinished,
  }) => {
    const evidence: string[] = [];
    setClientDiagnosticWriter((message) => evidence.push(message));
    onTestFinished(resetClientDiagnosticWriter);
    const pending = pendingResult<typeof saved>();
    read.mockReturnValueOnce(pending.promise);
    const { result, unmount } = renderHook(() =>
      useRepositoryCommitDraft(root, owner, "git-proof-window"),
    );
    await waitFor(() => expect(read).toHaveBeenCalled());
    act(() => result.current.setSummary("mine"));
    const guard = windowClosePreparation("git-proof-window");
    expect(guard?.isReady?.()).toBe(false);
    const closing = guard?.prepare?.();
    await act(async () => {
      pending.resolve(saved);
      await pending.promise;
    });
    expect(await closing).toBe(false);
    expect(evidence).toContain("Git commit message kept for explicit draft choice.");
    expect(evidence.join(" ")).not.toContain("mine");
    expect(evidence.join(" ")).not.toContain(saved.text);
    expect(result.current.persistence?.phase).toBe("conflict");
    await act(async () => {
      await result.current.persistence?.restoreSaved();
    });
    expect(guard?.isReady?.()).toBe(true);
    unmount();
    expect(windowClosePreparation("git-proof-window")).toBeUndefined();
  });

  it("keeps the generated proposal transient until an edit takes ownership of both fields", async () => {
    const { result } = renderHook(() => useRepositoryCommitDraft(root, owner));
    await waitFor(() => expect(result.current.summary).toBe("subject"));
    act(() => result.current.applySuggestion({ summary: "proposal", body: "detail" }));
    expect(result.current.summary).toBe("proposal");
    act(() => result.current.applySuggestion(undefined));
    expect(result.current.summary).toBe("subject");
    expect(write).not.toHaveBeenCalled();
    act(() => result.current.applySuggestion({ summary: "proposal", body: "detail" }));
    act(() => result.current.setBody("edited"));
    await act(async () => {
      await result.current.persistence?.prepareClose();
    });
    expect(write).toHaveBeenCalledExactlyOnceWith(owner + root, {
      text: "proposal\nedited",
      expectedRevision: 6,
    });
  });
});

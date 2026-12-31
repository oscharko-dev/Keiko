import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { axe } from "jest-axe";
import { Activity, useLayoutEffect, useState, type ReactElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  GitChangedFile,
  GitHistoryResponse,
  GitRepositoryDiffResponse,
  GitRepositoryStatusResponse,
} from "@oscharko-dev/keiko-contracts";

import { CODING_WORKBENCH_TASK_INTENT_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { MAX_DESKTOP_CHAT_INPUT_CHARS } from "@oscharko-dev/keiko-contracts/bff-wire";
import { ApiError } from "@/lib/api-shared-primitives";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticMeta,
} from "@/lib/client-diagnostics";
import { WorkbenchSlotProvider } from "@/lib/workbench-slot";
import type { CodingWorkbenchPairingState } from "@/lib/coding-workbench-live-state";
import {
  useCodingWorkbenchChanges,
  type CodingWorkbenchChangesClient,
  type UseCodingWorkbenchChangesInput,
} from "@/lib/useCodingWorkbenchChanges";
import { CodingWorkbenchChangesView, WorkbenchReviewLayer } from "./CodingWorkbenchChanges";
import {
  registerWindowClosePreparation,
  windowClosePreparation,
} from "../../windows/chatWindowActivity";
import { CodingWorkbenchSlotScope, useAnswerClose } from "./CodingWorkbenchSlotScope";
import { useModalInteractionLockState } from "../../hooks/useModalInteractionLock";
import { useAddLineReference, useWorkbenchReviewHandoff } from "./codingWorkbenchReviewHandoff";
import { CodingWorkbenchLineCommentProvider } from "./codingWorkbenchLineComment";
import { CodingWorkbenchOpenFileProvider } from "./codingWorkbenchOpenFile";
import { resetRememberedChangesSplits } from "./useChangesSplit";

// The window reads the run's changes once and hands the result to the view; this panel is that
// pairing, so the suite exercises the real hook through the real list.
function ChangesPanel(
  props: UseCodingWorkbenchChangesInput & { readonly pairing: CodingWorkbenchPairingState },
): ReactNode {
  const changes = useCodingWorkbenchChanges(props);
  return <CodingWorkbenchChangesView changes={changes} pairing={props.pairing} />;
}

const ROOT = "/managed/repository/workspace";

function changedFile(index = 0): GitChangedFile {
  return {
    path: `src/file-${String(index).padStart(3, "0")}.ts`,
    indexStatus: " ",
    worktreeStatus: "M",
    staged: false,
    unstaged: true,
    untracked: false,
    conflicted: false,
  };
}

function status(
  files: readonly GitChangedFile[] = [changedFile()],
  available = true,
): GitRepositoryStatusResponse {
  return {
    schemaVersion: "1",
    root: ROOT,
    state: available ? "available" : "unavailable",
    available,
    detached: false,
    clean: files.length === 0,
    stagedCount: files.filter((file) => file.staged).length,
    unstagedCount: files.filter((file) => file.unstaged).length,
    untrackedCount: files.filter((file) => file.untracked).length,
    conflictedCount: files.filter((file) => file.conflicted).length,
    changes: available ? files : [],
    truncated: false,
    maxChanges: 500,
  };
}

function boundedStatus(shown: number, total: number): GitRepositoryStatusResponse {
  const files = Array.from({ length: shown }, (_, index) => changedFile(index));
  return { ...status(files), truncated: true, totalChanges: total };
}

function history(available = true): GitHistoryResponse {
  return {
    schemaVersion: "1",
    root: ROOT,
    state: available ? "available" : "unavailable",
    available,
    entries: available
      ? [
          {
            sha: "a".repeat(40),
            shortSha: "aaaaaaaa",
            subject: "fixture",
            author: "Keiko",
            date: "2026-07-19T12:00:00.000Z",
            refs: ["HEAD -> task"],
            parentCount: 1,
            changedFileCount: 1,
          },
        ]
      : [],
    limit: 1,
    skip: 0,
    truncated: false,
  };
}

function diff(path = changedFile().path): GitRepositoryDiffResponse {
  return {
    schemaVersion: "1",
    root: ROOT,
    state: "available",
    available: true,
    path,
    scope: "all",
    diff: [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      "@@ -1 +1 @@",
      "-export const value = 'old';",
      "+export const value = '<img src=x onerror=alert(1)>';",
      "",
    ].join("\n"),
    truncated: false,
    maxBytes: 131_072,
  };
}

function client(
  overrides: Partial<CodingWorkbenchChangesClient> = {},
): CodingWorkbenchChangesClient {
  return {
    getStatus: vi.fn(async () => status()),
    getHistory: vi.fn(async () => history()),
    getDiff: vi.fn(async (_root, path) => diff(path)),
    ...overrides,
  };
}

function renderChanges(
  changesClient: CodingWorkbenchChangesClient,
  overrides: Partial<Parameters<typeof ChangesPanel>[0]> = {},
): ReturnType<typeof render> {
  return render(
    <ChangesPanel
      root={ROOT}
      runRoot={ROOT}
      runId="run-2482"
      changeSignal={null}
      bindingPending={false}
      pairing="paired"
      client={changesClient}
      {...overrides}
    />,
  );
}

function ReviewPanelWithComposer({
  changesClient,
  addReference,
  changeSignal = null,
  scope = ROOT,
}: {
  readonly changesClient: CodingWorkbenchChangesClient;
  readonly addReference: ((references: string) => boolean) | null;
  readonly changeSignal?: string | null;
  readonly scope?: string;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const locked = useModalInteractionLockState();
  const close = (): void => setOpen(false);
  const handoff = useWorkbenchReviewHandoff(scope, open, close);
  const changes = useCodingWorkbenchChanges({
    root: ROOT,
    runRoot: ROOT,
    runId: "run-2482",
    changeSignal,
    bindingPending: false,
    client: changesClient,
  });
  return (
    <div inert={locked} data-testid="workspace">
      <button type="button" onClick={() => setOpen(true)}>
        Review changes
      </button>
      <textarea aria-label="Task instructions" />
      <WorkbenchReviewLayer
        scope={scope}
        open={open}
        changes={changes}
        pairing="paired"
        close={close}
        returnFocus={() => null}
        addLineReference={addReference}
        handoff={handoff}
      />
      <CodingWorkbenchChangesView changes={changes} pairing="paired" hidden={open} />
    </div>
  );
}

it("releases the workspace before handing a reviewed line to the composer", async () => {
  const addReference = vi.fn((_references: string) => {
    expect(screen.getByTestId("workspace")).not.toHaveAttribute("inert");
    screen.getByRole("textbox", { name: "Task instructions" }).focus();
    return true;
  });
  render(<ReviewPanelWithComposer changesClient={client()} addReference={addReference} />);
  const trigger = screen.getByRole("button", { name: "Review changes" });
  trigger.focus();
  fireEvent.click(trigger);
  const review = screen.getByRole("dialog", { name: "Changes" });
  expect(screen.getByTestId("workspace")).toHaveAttribute("inert");
  fireEvent.click(await within(review).findByRole("button", { name: /Comment on line 1 of/u }));
  expect(addReference).not.toHaveBeenCalled();
  fireEvent.click(within(review).getByRole("button", { name: "Add to draft (1)" }));
  await waitFor(() => expect(addReference).toHaveBeenCalledOnce());
  expect(review).not.toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Task instructions" })).toHaveFocus();
});

it("jumps from the compact file selector to a named diff, keeping viewed markers", async () => {
  const changesClient = client({
    getStatus: vi.fn(async () => status([changedFile(0), changedFile(1)])),
  });
  render(<ReviewPanelWithComposer changesClient={changesClient} addReference={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const review = within(screen.getByRole("dialog", { name: "Changes" }));
  const picker = await review.findByRole("combobox", { name: "Changed files" });
  await review.findByText("Viewed");
  const second = within(picker).getByRole<HTMLOptionElement>("option", { name: "src/file-001.ts" });
  fireEvent.change(picker, { target: { value: second.value } });
  expect(review.getByRole("region", { name: "Diff for src/file-000.ts" })).toBeVisible();
  fireEvent.click(review.getByRole("button", { name: "Go to file" }));
  await waitFor(() =>
    expect(review.getByRole("region", { name: "Diff for src/file-001.ts" })).toHaveFocus(),
  );
  await waitFor(() => expect(review.getAllByText("Viewed")).toHaveLength(2));
  fireEvent.click(review.getByRole("button", { name: /^file-000\.ts\s*src/u }));
  await waitFor(() =>
    expect(review.getByRole("region", { name: "Diff for src/file-000.ts" })).toHaveFocus(),
  );
  expect(review.getAllByRole("combobox", { name: "Changed files" })).toHaveLength(1);
  expect(review.getByRole("combobox", { name: "Changed files" })).toHaveDisplayValue(
    "src/file-000.ts",
  );
  expect(review.getAllByRole("button", { name: "Go to file" })).toHaveLength(1);
});

async function openReview(): Promise<ReturnType<typeof within>> {
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const review = within(screen.getByRole("dialog", { name: "Changes" }));
  await review.findByRole("button", { name: /Comment on line 1 of/u });
  return review;
}

async function writeReviewComment(text: string): Promise<ReturnType<typeof within>> {
  const review = await openReview();
  fireEvent.click(review.getByRole("button", { name: /Comment on line 1 of/u }));
  fireEvent.change(review.getByRole("textbox"), { target: { value: text } });
  return review;
}

it("adds separate review comments to a single composer draft without sending from the viewer", async () => {
  const receive = vi.fn();
  render(<ReviewPanelWithComposer changesClient={client()} addReference={receive} />);
  const review = await openReview();
  const added = review.getByRole("button", { name: "Comment on line 1 of src/file-000.ts" });
  added.focus();
  fireEvent.click(added);
  const input = review.getByRole("textbox", { name: "Comment on `src/file-000.ts:1`" });
  expect(input).toHaveFocus();
  fireEvent.change(input, { target: { value: "What if this value is empty?" } });
  fireEvent.click(review.getByRole("button", { name: "Add comment" }));
  expect(added).toHaveFocus();
  fireEvent.click(
    review.getByRole("button", { name: "Comment on removed line 1 of src/file-000.ts" }),
  );
  const other = review.getByRole("textbox");
  fireEvent.change(other, { target: { value: "Keep the old case.\nAdd a test." } });
  fireEvent.click(review.getByRole("button", { name: "Add comment" }));
  expect(receive).not.toHaveBeenCalled();
  fireEvent.click(review.getByRole("button", { name: "Add to draft (2)" }));
  await waitFor(() =>
    expect(receive).toHaveBeenCalledExactlyOnceWith(
      "`src/file-000.ts:1` What if this value is empty?\n`src/file-000.ts` (removed line 1) Keep the old case.\nAdd a test.",
      "review",
    ),
  );
  expect((await openReview()).queryByRole("textbox")).toBeNull();
});

it("keeps a pending review note through close, restores it on cancel and drops it on a task switch", async () => {
  const clientForTask = client();
  const receive = vi.fn();
  const view = (scope: string): ReactNode => (
    <ReviewPanelWithComposer changesClient={clientForTask} addReference={receive} scope={scope} />
  );
  const { rerender } = render(view("one"));
  const review = await openReview();
  const line = review.getByRole("button", { name: /Comment on line 1 of/u });
  fireEvent.click(line);
  fireEvent.change(review.getByRole("textbox"), { target: { value: "Keep this draft." } });
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const again = await openReview();
  expect(again.getByRole("textbox")).toHaveValue("Keep this draft.");
  fireEvent.click(again.getByRole("button", { name: "Add comment" }));
  fireEvent.click(again.getByRole("button", { name: /Comment on line 1 of/u }));
  fireEvent.change(again.getByRole("textbox"), { target: { value: "Unwanted revision" } });
  fireEvent.click(again.getByRole("button", { name: "Cancel" }));
  fireEvent.click(again.getByRole("button", { name: /Comment on line 1 of/u }));
  expect(again.getByRole("textbox")).toHaveValue("Keep this draft.");
  rerender(view("two"));
  expect(screen.queryByRole("textbox", { name: /Comment on/u })).toBeNull();
  expect(screen.queryByRole("button", { name: /Add to draft/u })).toBeNull();
  expect(receive).not.toHaveBeenCalled();
});

it("brings a task's review comments back when the person returns to it", async () => {
  const taskClient = client();
  const view = (scope: string): ReactNode => (
    <ReviewPanelWithComposer changesClient={taskClient} addReference={vi.fn()} scope={scope} />
  );
  const { rerender } = render(view("one"));
  await writeReviewComment("Still to say.");
  rerender(view("two"));
  expect(screen.queryByRole("textbox", { name: /Comment on/u })).toBeNull();
  rerender(view("one"));
  expect(screen.getByRole("textbox", { name: /Comment on/u })).toHaveValue("Still to say.");
});

describe("leaving a Workbench that holds review comments", () => {
  function CloseRegistration(): ReactNode {
    const answers = useAnswerClose();
    useLayoutEffect(
      () =>
        registerWindowClosePreparation(
          "coding-review",
          async () => answers.approve(),
          answers.ready,
        ),
      [answers],
    );
    return null;
  }
  function mountReview(): () => void {
    const reviewClient = client();
    const view = (visible: boolean): ReactNode => (
      <CodingWorkbenchSlotScope slot={0} windowId="coding-review">
        <CloseRegistration />
        <Activity mode={visible ? "visible" : "hidden"}>
          <ReviewPanelWithComposer changesClient={reviewClient} addReference={vi.fn(() => true)} />
        </Activity>
      </CodingWorkbenchSlotScope>
    );
    const { rerender } = render(view(true));
    return (): void => rerender(view(false));
  }
  const closing = (): { ready: () => unknown; prepare: () => Promise<unknown> } => {
    const registered = windowClosePreparation("coding-review");
    if (registered === undefined) throw new Error("expected a close preparation");
    return {
      ready: () => registered.isReady?.(),
      prepare: () => Promise.resolve(registered.prepare?.()),
    };
  };
  const reload = (): boolean => fireEvent(window, new Event("beforeunload", { cancelable: true }));

  afterEach(() => vi.restoreAllMocks());

  it("asks before the window closes and keeps the comments on Cancel", async () => {
    const confirm = vi
      .spyOn(window, "confirm")
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    mountReview();
    const close = closing();
    expect(reload()).toBe(true);
    await writeReviewComment("Check the empty case.");
    expect(reload()).toBe(false);
    expect(close.ready()).toBe(false);
    await expect(close.prepare()).resolves.toBe(false);
    expect(confirm).toHaveBeenCalledWith(
      "Close this Workbench and discard your unsent review comments?",
    );
    expect(screen.getByRole("textbox", { name: /Comment on/u })).toHaveValue(
      "Check the empty case.",
    );
    await expect(close.prepare()).resolves.toBe(true);
    expect(close.ready()).toBe(true);
    // Words typed after the consent need a new one.
    fireEvent.change(screen.getByRole("textbox", { name: /Comment on/u }), {
      target: { value: "One more thought." },
    });
    expect(close.ready()).toBe(false);
  });

  it("closes when the comments are gone by the time the window closes", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    mountReview();
    const review = await writeReviewComment("Handed over meanwhile.");
    await expect(closing().prepare()).resolves.toBe(true);
    fireEvent.click(review.getByRole("button", { name: "Remove this line" }));
    expect(closing().ready()).toBe(true);
  });

  it("still asks while an earlier task's preview covers the Workbench", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const cover = mountReview();
    await writeReviewComment("Covered, not gone.");
    cover();
    expect(reload()).toBe(false);
    await expect(closing().prepare()).resolves.toBe(false);
    expect(confirm).toHaveBeenCalledOnce();
  });

  it("lets the window go once the comments are discarded, and for lines without words", async () => {
    const confirm = vi.spyOn(window, "confirm");
    mountReview();
    const review = await writeReviewComment("Not needed.");
    fireEvent.click(review.getByRole("button", { name: "Clear selections" }));
    fireEvent.click(review.getByRole("button", { name: "Discard all" }));
    expect(reload()).toBe(true);
    fireEvent.click(review.getByRole("button", { name: /Comment on line 1 of/u }));
    expect(reload()).toBe(true);
    await expect(closing().prepare()).resolves.toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });
});

it("asks before discarding comment text and keeps an oversized batch editable", async () => {
  const receive = vi.fn();
  render(<ReviewPanelWithComposer changesClient={client()} addReference={receive} />);
  const review = await openReview();
  fireEvent.click(review.getByRole("button", { name: /Comment on line 1 of/u }));
  const input = review.getByRole("textbox");
  fireEvent.change(input, {
    target: { value: "x".repeat(CODING_WORKBENCH_TASK_INTENT_MAX_CHARS) },
  });
  expect(review.getByRole("button", { name: "Add to draft (1)" })).toBeDisabled();
  const warning = review.getByText(/Shorten the comments/u);
  expect(warning).toBeVisible();
  expect(warning.closest("section")).toHaveAttribute("data-tone", "warn");
  expect(warning.closest("output")).toBeInTheDocument();
  fireEvent.change(input, { target: { value: "Still needed" } });
  fireEvent.click(review.getByRole("button", { name: "Add comment" }));
  fireEvent.click(review.getByRole("button", { name: "Clear selections" }));
  expect(review.getByRole("button", { name: "Keep editing" })).toHaveFocus();
  fireEvent.click(review.getByRole("button", { name: "Keep editing" }));
  fireEvent.change(review.getByRole("combobox", { name: "Selected lines" }), {
    target: { value: "`src/file-000.ts:1`" },
  });
  expect(review.getByRole("textbox")).toHaveValue("Still needed");
  fireEvent.click(review.getByRole("button", { name: "Clear selections" }));
  fireEvent.click(review.getByRole("button", { name: "Discard all" }));
  expect(screen.queryByRole("button", { name: /Add to draft/u })).toBeNull();
  expect(receive).not.toHaveBeenCalled();
});

it("cancels a new line without queuing a blank second reference", async () => {
  const receive = vi.fn();
  render(<ReviewPanelWithComposer changesClient={client()} addReference={receive} />);
  const review = await openReview();
  fireEvent.click(review.getByRole("button", { name: /Comment on line 1 of/u }));
  fireEvent.change(review.getByRole("textbox"), { target: { value: "First note" } });
  fireEvent.click(review.getByRole("button", { name: "Add comment" }));
  fireEvent.click(review.getByRole("button", { name: /Comment on removed line 1 of/u }));
  fireEvent.change(review.getByRole("textbox"), { target: { value: "Another note" } });
  fireEvent.click(review.getByRole("button", { name: "Cancel" }));
  fireEvent.click(review.getByRole("button", { name: "Add to draft (1)" }));
  await waitFor(() =>
    expect(receive).toHaveBeenCalledExactlyOnceWith("`src/file-000.ts:1` First note", "review"),
  );
});

it("protects the saved comment beneath a blank edit and returns focus on discard", async () => {
  const receive = vi.fn();
  render(<ReviewPanelWithComposer changesClient={client()} addReference={receive} />);
  const review = await openReview();
  const added = review.getByRole("button", { name: /Comment on line 1 of/u });
  fireEvent.click(added);
  fireEvent.change(review.getByRole("textbox"), { target: { value: "Please confirm." } });
  fireEvent.click(review.getByRole("button", { name: "Add comment" }));
  fireEvent.click(added);
  fireEvent.change(review.getByRole("textbox"), { target: { value: "" } });
  fireEvent.click(review.getByRole("button", { name: "Clear selections" }));
  fireEvent.click(review.getByRole("button", { name: "Discard all" }));
  expect(review.getByRole("region", { name: "Changes" })).toHaveFocus();
  expect(screen.queryByRole("button", { name: /Add to draft/u })).toBeNull();
  expect(receive).not.toHaveBeenCalled();
});

it("keeps review editable when the existing draft has no room for its comments", async () => {
  const receive = vi.fn();
  render(<ReviewPanelWithComposer changesClient={client()} addReference={receive} />);
  const task = screen.getByRole("textbox", { name: "Task instructions" });
  task.id = "coding-workbench-task-intent";
  fireEvent.change(task, {
    target: { value: "x".repeat(CODING_WORKBENCH_TASK_INTENT_MAX_CHARS - 3) },
  });
  const review = await openReview();
  fireEvent.click(review.getByRole("button", { name: /Comment on line 1 of/u }));
  fireEvent.change(review.getByRole("textbox"), { target: { value: "Keep me." } });
  fireEvent.click(review.getByRole("button", { name: "Add to draft (1)" }));
  const warning = review.getByText(/Shorten the comments/u);
  expect(warning).toBeVisible();
  expect(warning.closest("section")).toHaveAttribute("data-tone", "warn");
  expect(warning.closest("output")).toBeInTheDocument();
  expect(review.getByRole("textbox")).toHaveValue("Keep me.");
  expect(receive).not.toHaveBeenCalled();
  fireEvent.click(review.getByRole("button", { name: "Remove this line" }));
  expect(review.queryByRole("textbox")).toBeNull();
});

it("keeps marked lines when the review closes, and drops them for other work", async () => {
  const changesClient = client();
  const addReference = vi.fn(() => true);
  const view = render(
    <ReviewPanelWithComposer changesClient={changesClient} addReference={addReference} />,
  );
  const review = await openReview();
  fireEvent.click(review.getByRole("button", { name: /Comment on line 1 of/u }));
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  expect((await openReview()).getByRole("button", { name: "Add to draft (1)" })).toBeVisible();

  view.rerender(
    <ReviewPanelWithComposer
      changesClient={changesClient}
      addReference={addReference}
      scope="another task"
    />,
  );
  expect(screen.queryByRole("button", { name: "Add to draft (1)" })).toBeNull();
  expect(addReference).not.toHaveBeenCalled();
});

it("checks ownership and capacity at delivery without changing direct comments", () => {
  const change = vi.fn();
  const composer = { current: null };
  const full = "a".repeat(MAX_DESKTOP_CHAT_INPUT_CHARS);
  const view = renderHook(
    ({ draft, owned }) => useAddLineReference(draft, change, composer, owned),
    { initialProps: { draft: "", owned: false } },
  );
  const queued = view.result.current;
  view.rerender({ draft: "", owned: true });
  expect(queued?.("line", "review")).toBe(false);
  view.rerender({ draft: full, owned: false });
  expect(queued?.("line", "review")).toBe(false);
  expect(change).not.toHaveBeenCalled();
  expect(queued?.("line")).toBe(true);
  expect(change).toHaveBeenCalledWith(full + "\n\nline ");
  view.rerender({ draft: "notes", owned: false });
  expect(queued?.("line", "review")).toBe(true);
  expect(change).toHaveBeenLastCalledWith("notes\n\nline ");
});

it("retains the notes until the composer accepts the queued delivery", async () => {
  const addReference = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  render(<ReviewPanelWithComposer changesClient={client()} addReference={addReference} />);
  const review = await openReview();
  fireEvent.click(review.getByRole("button", { name: /Comment on line 1 of/u }));
  fireEvent.click(review.getByRole("button", { name: "Add to draft (1)" }));
  await waitFor(() => expect(addReference).toHaveBeenCalledOnce());

  const retry = await openReview();
  fireEvent.click(retry.getByRole("button", { name: "Add to draft (1)" }));
  await waitFor(() => expect(addReference).toHaveBeenCalledTimes(2));
  expect(addReference.mock.calls[1]).toEqual(addReference.mock.calls[0]);
  expect((await openReview()).queryByRole("button", { name: /Add to draft/u })).toBeNull();
});

it("keeps marked lines that the composer could not take when the review closed", async () => {
  const changesClient = client();
  const addReference = vi.fn(() => true);
  const view = render(
    <ReviewPanelWithComposer changesClient={changesClient} addReference={addReference} />,
  );
  const review = await openReview();
  fireEvent.click(review.getByRole("button", { name: /Comment on line 1 of/u }));
  fireEvent.click(review.getByRole("button", { name: "Add to draft (1)" }));
  view.rerender(<ReviewPanelWithComposer changesClient={changesClient} addReference={null} />);
  await act(async () => {
    await new Promise((resolve) => window.requestAnimationFrame(resolve));
  });
  expect(addReference).not.toHaveBeenCalled();

  view.rerender(
    <ReviewPanelWithComposer changesClient={changesClient} addReference={addReference} />,
  );
  const again = await openReview();
  fireEvent.click(again.getByRole("button", { name: "Add to draft (1)" }));
  await waitFor(() => expect(addReference).toHaveBeenCalledOnce());

  expect((await openReview()).queryByRole("button", { name: /Add to draft/u })).toBeNull();
});

it("drops the viewed marks when the worktree was read again", async () => {
  const changesClient = client({
    getStatus: vi.fn(async () => status([changedFile(0), changedFile(1)])),
  });
  const panel = (changeSignal: string | null): ReactElement => (
    <ReviewPanelWithComposer
      changesClient={changesClient}
      addReference={vi.fn()}
      changeSignal={changeSignal}
    />
  );
  const view = render(panel(null));
  const review = await openReview();
  fireEvent.click(review.getByRole("button", { name: /^file-001\.ts\s*src/u }));
  await waitFor(() => expect(review.getAllByText("Viewed")).toHaveLength(2));

  view.rerender(panel("an edit settled"));
  // The file on screen is the only one the person is looking at now.
  await waitFor(() => expect(review.getAllByText("Viewed")).toHaveLength(1));
  expect(
    within(review.getByRole("button", { name: /^file-001\.ts\s*src/u })).getByText("Viewed"),
  ).toBeInTheDocument();
});

// Review of #4923: the old diff stays on screen while it is read again, and counted as seen.
it("marks a file as viewed only once its new diff is on screen", async () => {
  const getDiff = vi.fn(client().getDiff);
  const getStatus = vi.fn(async () => status([changedFile(0)]));
  const changesClient = client({ getStatus, getDiff });
  const panel = (changeSignal: string | null): ReactElement => (
    <ReviewPanelWithComposer
      changesClient={changesClient}
      addReference={vi.fn()}
      changeSignal={changeSignal}
    />
  );
  const view = render(panel(null));
  const review = await openReview();
  await waitFor(() => expect(review.getAllByText("Viewed")).toHaveLength(1));
  const settled = getDiff.mock.results.at(-1)?.value as ReturnType<typeof getDiff>;
  let land = (): void => undefined;
  getDiff.mockReturnValueOnce(
    new Promise((resolve) => {
      land = (): void => resolve(settled);
    }),
  );
  getStatus.mockImplementation(async () => status([changedFile(0), changedFile(1)]));
  view.rerender(panel("an edit settled"));
  await review.findByRole("button", { name: /^file-001\.ts\s*src/u });
  await act(async () => Promise.resolve());
  expect(review.queryAllByText("Viewed")).toHaveLength(0);
  await act(async () => land());
  await waitFor(() => expect(review.getAllByText("Viewed")).toHaveLength(1));
});

it("follows the shown file to its new place in a re-read list", async () => {
  const getStatus = vi
    .fn(async () => status([changedFile(0), changedFile(1)]))
    .mockResolvedValueOnce(status([changedFile(1)]));
  const changesClient = client({ getStatus });
  const panel = (changeSignal: string | null): ReactElement => (
    <ReviewPanelWithComposer
      changesClient={changesClient}
      addReference={vi.fn()}
      changeSignal={changeSignal}
    />
  );
  const view = render(panel(null));
  const review = await openReview();
  const picker = review.getByRole("combobox", { name: "Changed files" });
  expect(picker).toHaveDisplayValue("src/file-001.ts");
  picker.focus();
  view.rerender(panel("an edit settled"));
  await waitFor(() => expect(within(picker).getAllByRole("option")).toHaveLength(2));
  expect(picker).toHaveDisplayValue("src/file-001.ts");
  expect(picker).toHaveFocus();
});

it("says in the compact file selector that a bounded list is not complete", async () => {
  const changesClient = client({ getStatus: vi.fn().mockResolvedValue(boundedStatus(3, 7)) });
  render(<ReviewPanelWithComposer changesClient={changesClient} addReference={vi.fn()} />);
  const review = await openReview();
  expect(
    review.getByRole("combobox", { name: "Showing 3 of 7 changed files" }),
  ).toBeInTheDocument();
});

it("brings the Changes card back as it was left when the review closes", async () => {
  render(<ReviewPanelWithComposer changesClient={client()} addReference={vi.fn()} />);
  await expandChanges();
  await screen.findByRole("button", { name: "Open file diff" });
  await waitFor(() => expect(document.querySelector("details")).toHaveAttribute("open"));
  await openReview();
  expect(document.querySelector("details")).toBeNull();
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(document.querySelector("details")).toHaveAttribute("open"));
});

async function expandChanges(): Promise<void> {
  const summary = await screen.findByText(/^(?:\d+ changed files?|Showing \d+ of .*|Changes)$/u, {
    selector: "summary",
  });
  fireEvent.click(summary);
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  resetClientDiagnosticWriter();
  resetRememberedChangesSplits();
});

describe("CodingWorkbenchChanges", () => {
  it("never claims an exact total after a byte cut, only that the list may be incomplete", async () => {
    const cut = { ...status([changedFile(0), changedFile(1)]), truncated: true };
    renderChanges(client({ getStatus: vi.fn().mockResolvedValue(cut) }));
    await expandChanges();

    expect(screen.getAllByText("2 changed files").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(/Showing \d+ of/u)).toBeNull();
    expect(screen.getByText(/More files changed than can be listed here/u)).toBeVisible();
  });

  it("shows the true total next to the header when the list is bounded (#4491 U-7)", async () => {
    const changesClient = client({ getStatus: vi.fn().mockResolvedValue(boundedStatus(3, 7)) });
    renderChanges(changesClient);
    await expandChanges();

    expect(screen.getAllByText("Showing 3 of 7 changed files").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(/^3 changed files$/u)).toBeNull();
    expect(screen.queryByText(/server limit/u)).toBeNull();
  });

  it("renders the bound run's real per-file diff with an honest head and escaped text", async () => {
    const changesClient = client();
    const view = renderChanges(changesClient);
    await expandChanges();

    expect(await screen.findByText("As of aaaaaaaa")).toBeVisible();
    expect(screen.getByRole("button", { name: /^file-000\.ts\s*src/u })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await waitFor(() => {
      expect(view.container.querySelector(".rv-add .rv-src")).toHaveTextContent(
        "export const value = '<img src=x onerror=alert(1)>';",
      );
    });
    expect(view.container.querySelector("img")).toBeNull();
    expect(changesClient.getStatus).toHaveBeenCalledWith(ROOT);
    expect(changesClient.getHistory).toHaveBeenCalledWith(ROOT);
    expect(changesClient.getDiff).toHaveBeenCalledWith(ROOT, "src/file-000.ts");
    expect(await axe(view.container)).toHaveNoViolations();
  });

  it("keeps edit and draft actions in the inline diff and the shared viewer read-only", async () => {
    const changesClient = client();
    render(
      <CodingWorkbenchOpenFileProvider root={ROOT} openEditorFile={vi.fn()}>
        <CodingWorkbenchLineCommentProvider value={vi.fn()}>
          <ChangesPanel
            root={ROOT}
            runRoot={ROOT}
            runId="run-2482"
            changeSignal={null}
            bindingPending={false}
            pairing="paired"
            client={changesClient}
          />
        </CodingWorkbenchLineCommentProvider>
      </CodingWorkbenchOpenFileProvider>,
    );
    await expandChanges();

    const view = await screen.findByRole("button", { name: "Open file diff" });
    expect(screen.getByRole("button", { name: /in the Editor/u })).toBeVisible();
    expect(screen.getByRole("button", { name: /Comment on line 1 of/u })).toBeVisible();
    view.focus();
    fireEvent.click(view);
    const dialog = screen.getByRole("dialog", { name: "src/file-000.ts" });
    expect(dialog).toHaveTextContent("export const value = 'old';");
    expect(dialog.querySelector("img")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /in the Editor/u })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /Comment on line 1 of/u })).toBeNull();
    expect(changesClient.getDiff).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(view).toHaveFocus());
  });

  it("returns focus to Changes when the review loses its workspace binding", async () => {
    const changesClient = client();
    const view = renderChanges(changesClient);
    await expandChanges();
    const trigger = await screen.findByRole("button", { name: "Open file diff" });
    trigger.focus();
    fireEvent.click(trigger);
    const viewer = screen.getByRole("dialog", { name: "src/file-000.ts" });
    await waitFor(() => expect(viewer.contains(document.activeElement)).toBe(true));

    view.rerender(
      <ChangesPanel
        root="/managed/other/workspace"
        runRoot={ROOT}
        runId="run-2482"
        changeSignal="workspace-changed"
        bindingPending={false}
        pairing="paired"
        client={changesClient}
      />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "task-workspace binding is no longer available",
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    const summary = screen.getByText("Changes", { selector: "summary" });
    await waitFor(() => expect(summary).toHaveFocus());
    expect(changesClient.getDiff).toHaveBeenCalledTimes(1);
  });

  describe("once the result card lists the same files", () => {
    function View({
      elsewhere,
      hidden = false,
    }: {
      readonly elsewhere: boolean;
      readonly hidden?: boolean;
    }): ReactNode {
      const [changesClient] = useState(() => client());
      const changes = useCodingWorkbenchChanges({
        root: ROOT,
        runRoot: ROOT,
        runId: "run-2482",
        changeSignal: null,
        bindingPending: false,
        client: changesClient,
      });
      return (
        <>
          <CodingWorkbenchChangesView
            changes={changes}
            pairing="paired"
            listedElsewhere={elsewhere}
            hidden={hidden}
          />
          <button type="button">Elsewhere</button>
        </>
      );
    }
    const summary = { selector: "summary" };
    const list = (): HTMLElement | null => screen.queryByText(/changed file/u, summary);

    it("gives way", async () => {
      const { rerender } = render(<View elsewhere={false} />);
      await screen.findByText(/changed file/u, summary);
      rerender(<View elsewhere />);
      expect(list()).toBeNull();
      rerender(<View elsewhere={false} />);
      expect(list()).not.toBeNull();
    });

    // A run may end while the person reads a diff of it.
    it("stays when the person has it open", async () => {
      const { rerender } = render(<View elsewhere={false} />);
      await expandChanges();
      // jsdom sends the toggle of a disclosure later; the browser sends it at once.
      const disclosure = list()?.closest("details");
      if (disclosure === null || disclosure === undefined) throw new Error("no disclosure");
      expect(disclosure.open).toBe(true);
      fireEvent(disclosure, new Event("toggle"));
      rerender(<View elsewhere />);
      expect(list()).not.toBeNull();
    });

    it("comes back open when the review covered it while the run ended", async () => {
      const { rerender } = render(<View elsewhere={false} />);
      await expandChanges();
      const disclosure = list()?.closest("details");
      if (disclosure === null || disclosure === undefined) throw new Error("no disclosure");
      fireEvent(disclosure, new Event("toggle"));
      rerender(<View elsewhere={false} hidden />);
      rerender(<View elsewhere hidden />);
      rerender(<View elsewhere />);
      expect(list()?.closest("details")?.open).toBe(true);
    });

    it("stays when the person stands on it, also after they move on", async () => {
      const { rerender } = render(<View elsewhere={false} />);
      const row = await screen.findByText(/changed file/u, summary);
      act(() => {
        row.focus();
      });
      rerender(<View elsewhere />);
      expect(row).toHaveFocus();
      act(() => {
        screen.getByRole("button", { name: "Elsewhere" }).focus();
      });
      expect(list()).not.toBeNull();
    });
  });

  // #4586 (owner): a "0 changed files" disclosure that opens to say nothing was noise. An unchanged
  // revision shows no card at all, and still never requests a diff.
  it("shows no card for an unchanged revision and requests no diff", async () => {
    const changesClient = client({ getStatus: vi.fn(async () => status([])) });
    const view = renderChanges(changesClient);

    await waitFor(() => expect(changesClient.getHistory).toHaveBeenCalledOnce());
    await act(async () => {
      await Promise.resolve();
    });
    expect(view.container).toBeEmptyDOMElement();
    expect(screen.queryByText(/0 changed files/u)).toBeNull();
    expect(changesClient.getDiff).not.toHaveBeenCalled();
  });

  it("keeps the selected file and Retry in place when the Git process fails", async () => {
    const changesClient = client();
    vi.mocked(changesClient.getDiff).mockResolvedValueOnce({
      ...diff(),
      available: false,
      state: "unavailable",
      reason: "git-error",
      diff: "",
    });
    renderChanges(changesClient);
    await expandChanges();
    expect(await screen.findByRole("alert")).toHaveTextContent("Git could not compare this file.");
    const retry = screen.getByRole("button", { name: "Retry: Compare changes" });
    fireEvent.click(retry);
    await waitFor(() => expect(retry).not.toBeInTheDocument());
    expect(changesClient.getStatus).toHaveBeenCalledOnce();
    expect(changesClient.getDiff).toHaveBeenCalledTimes(2);
  });

  it("clears content and offers a retry after a bounded-read error", async () => {
    const changesClient = client({
      getStatus: vi.fn(() => Promise.reject(new Error("redacted transport failure"))),
    });
    renderChanges(changesClient);
    await expandChanges();

    expect(await screen.findByRole("alert")).toHaveTextContent("could not be refreshed");
    expect(screen.getByRole("button", { name: "Retry: Check Git status" })).toBeVisible();
    expect(changesClient.getDiff).not.toHaveBeenCalled();
  });

  const lateStatus = (): Promise<GitRepositoryStatusResponse> =>
    Promise.resolve({ ...status([], false), reason: "timeout" });
  const browserDeadline = (): Promise<never> =>
    Promise.reject(new DOMException("late", "TimeoutError"));
  const lateDiff = (_root: string, path: string): Promise<GitRepositoryDiffResponse> =>
    Promise.resolve({ ...diff(path), available: false, reason: "timeout" });

  it.each([
    ["answered by the server", lateStatus],
    ["reached in the browser", browserDeadline],
  ] as const)(
    "says that reading took too long when the deadline was %s (FU-1221-24.1)",
    async (_origin, getStatus) => {
      renderChanges(client({ getStatus: vi.fn(getStatus) }));
      await expandChanges();

      // A spent deadline is a calm hint, not an error (design-system/messages.html).
      expect(await screen.findByText("Git took too long, so Keiko stopped.")).toBeVisible();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Retry: Check Git status" })).toBeVisible();
    },
  );

  it.each([
    ["answered by the server", lateDiff],
    ["reached in the browser", browserDeadline],
  ] as const)(
    "says calmly that loading the diff took too long when the deadline was %s (FU-1221-24.1)",
    async (_origin, getDiff) => {
      renderChanges(client({ getDiff: vi.fn(getDiff) }));
      await expandChanges();

      expect(await screen.findByText("Git took too long, so Keiko stopped.")).toBeVisible();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Retry: Compare changes" })).toBeVisible();
    },
  );

  describe("a manual retry, as in the Git window", () => {
    afterEach(() => resetClientDiagnosticWriter());

    function recordDiagnostics(): readonly (ClientDiagnosticMeta | undefined)[] {
      const metas: (ClientDiagnosticMeta | undefined)[] = [];
      setClientDiagnosticWriter((_message, meta) => {
        metas.push(meta);
      });
      return metas;
    }

    const attemptsIn = (metas: readonly (ClientDiagnosticMeta | undefined)[]): readonly unknown[] =>
      metas.flatMap((meta) => (meta?.gitRetryAttemptReport ? [meta.gitRetryAttemptReport] : []));
    const outcomesIn = (metas: readonly (ClientDiagnosticMeta | undefined)[]): readonly unknown[] =>
      metas.flatMap((meta) => (meta?.gitClientOperation ? [meta.gitClientOperation] : []));

    it("keeps the list's control busy, sends one correlation id and records its end", async () => {
      const metas = recordDiagnostics();
      let answer: (value: GitRepositoryStatusResponse) => void = () => undefined;
      const getStatus = vi
        .fn<CodingWorkbenchChangesClient["getStatus"]>()
        .mockRejectedValueOnce(new Error("redacted transport failure"))
        .mockImplementation(
          () =>
            new Promise((resolve) => {
              answer = resolve;
            }),
        );
      renderChanges(client({ getStatus }));
      await expandChanges();
      const control = await screen.findByRole("button", { name: "Retry: Check Git status" });
      control.focus();

      fireEvent.click(control);

      await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(2));
      expect(control).toHaveAttribute("aria-busy", "true");
      expect(control).toHaveFocus();
      const [attempt] = attemptsIn(metas) as { correlationId: string; operation: string }[];
      expect(attempt?.operation).toBe("status-read");
      expect(getStatus).toHaveBeenLastCalledWith(expect.any(String), {
        correlationId: attempt?.correlationId,
      });

      await act(async () => {
        answer(status([changedFile()]));
      });

      expect(outcomesIn(metas)).toEqual([{ operation: "status-read", outcome: "retry-recovered" }]);
    });

    it("keeps the focus when the retried read turns out to be not allowed", async () => {
      const getStatus = vi
        .fn<CodingWorkbenchChangesClient["getStatus"]>()
        .mockRejectedValueOnce(new Error("redacted transport failure"))
        .mockResolvedValue(status([], false));
      renderChanges(client({ getStatus }));
      await expandChanges();
      const control = await screen.findByRole("button", { name: "Retry: Check Git status" });
      control.focus();

      fireEvent.click(control);

      await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(2));
      const note = (await screen.findByText(/Changes are unavailable/u)).closest("section");
      // A hint is never an alert (design-system/messages.html, live regions).
      expect(note).toHaveAttribute("data-tone", "info");
      expect(screen.queryByRole("alert")).toBeNull();
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Retry: Check Git status" })).toHaveFocus(),
      );
    });

    it("answers a retry pressed while the workspace binding is unresolved", async () => {
      const metas = recordDiagnostics();
      const getStatus = vi
        .fn<CodingWorkbenchChangesClient["getStatus"]>()
        .mockRejectedValueOnce(new Error("redacted transport failure"))
        .mockResolvedValue(status([changedFile()]));
      const changesClient = client({ getStatus });
      const panel = (bindingPending: boolean): ReactElement => (
        <ChangesPanel
          root={ROOT}
          runRoot={ROOT}
          runId="run-2482"
          changeSignal={null}
          bindingPending={bindingPending}
          pairing="paired"
          client={changesClient}
        />
      );
      const view = render(panel(false));
      await expandChanges();
      await screen.findByRole("button", { name: "Retry: Check Git status" });
      view.rerender(panel(true));

      fireEvent.click(screen.getByRole("button", { name: "Retry: Check Git status" }));

      expect(screen.getByRole("button", { name: "Retry: Check Git status" })).toHaveAttribute(
        "aria-busy",
        "true",
      );
      expect(outcomesIn(metas)).toEqual([]);
      view.rerender(panel(false));
      await waitFor(() =>
        expect(outcomesIn(metas)).toEqual([
          { operation: "status-read", outcome: "retry-recovered" },
        ]),
      );
      expect(attemptsIn(metas)).toHaveLength(1);
    });

    it("records a retry that is still unanswered when the panel closes", async () => {
      const metas = recordDiagnostics();
      let answer: (value: GitRepositoryStatusResponse) => void = () => undefined;
      const getStatus = vi
        .fn<CodingWorkbenchChangesClient["getStatus"]>()
        .mockRejectedValueOnce(new Error("redacted transport failure"))
        .mockImplementation(
          () =>
            new Promise((resolve) => {
              answer = resolve;
            }),
        );
      const view = renderChanges(client({ getStatus }));
      await expandChanges();
      fireEvent.click(await screen.findByRole("button", { name: "Retry: Check Git status" }));
      await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(2));

      view.unmount();
      await act(async () => {
        answer(status([changedFile()]));
      });

      expect(outcomesIn(metas)).toEqual([
        { operation: "status-read", outcome: "retry-superseded" },
      ]);
    });

    it("keeps the diff's control focused and busy until the answer, and records a failure", async () => {
      const metas = recordDiagnostics();
      let fail: (reason: Error) => void = () => undefined;
      const getDiff = vi
        .fn<CodingWorkbenchChangesClient["getDiff"]>()
        .mockRejectedValueOnce(new Error("redacted diff transport failure"))
        .mockImplementation(
          () =>
            new Promise((_resolve, reject) => {
              fail = reject;
            }),
        );
      renderChanges(client({ getDiff }));
      await expandChanges();
      const control = await screen.findByRole("button", { name: "Retry: Compare changes" });
      control.focus();

      fireEvent.click(control);

      await waitFor(() => expect(getDiff).toHaveBeenCalledTimes(2));
      expect(control).toHaveAttribute("aria-busy", "true");
      expect(control).toHaveFocus();
      const [attempt] = attemptsIn(metas) as { correlationId: string; operation: string }[];
      expect(attempt?.operation).toBe("diff-read");
      expect(getDiff).toHaveBeenLastCalledWith(expect.any(String), expect.any(String), {
        correlationId: attempt?.correlationId,
      });

      await act(async () => {
        fail(new Error("redacted diff transport failure"));
      });

      expect(control).not.toHaveAttribute("aria-busy");
      expect(control).toHaveFocus();
      expect(outcomesIn(metas)).toEqual([{ operation: "diff-read", outcome: "retry-failed" }]);
    });
  });

  it("empties the view honestly when the run binding is lost", async () => {
    const changesClient = client();
    renderChanges(changesClient, { root: null });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "task-workspace binding is no longer available",
    );
    expect(changesClient.getStatus).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "Run-scoped file diff" })).not.toBeInTheDocument();
  });

  it("clears content when the managed-root session projection is unavailable", async () => {
    const changesClient = client({
      getStatus: vi.fn(async () => status([], false)),
      getHistory: vi.fn(async () => history(false)),
    });
    renderChanges(changesClient);
    await expandChanges();

    expect(await screen.findByText(/This browser may not be connected/u)).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(changesClient.getDiff).not.toHaveBeenCalled();
    expect(screen.queryByText("src/file-000.ts")).not.toBeInTheDocument();
  });

  // Release-audit F-08: the run root always lives under the managed task-workspace area, which is
  // readable only through a launcher-paired app session (ADR-0141). While the window is confirmed
  // unpaired, a read denial must name that actionable condition instead of the ambiguous denial.
  it("names the unpaired window instead of the ambiguous denial when reads are denied (F-08)", async () => {
    const changesClient = client({
      getStatus: vi.fn(async () => status([], false)),
      getHistory: vi.fn(async () => history(false)),
    });
    renderChanges(changesClient, { pairing: "unpaired" });
    await expandChanges();

    expect(
      await screen.findByText(/This browser is not connected, so no diff is shown/u),
    ).toBeVisible();
    expect(screen.queryByText(/may not be connected/u)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Retry: Check Git status" }),
    ).not.toBeInTheDocument();
  });

  // #4673: the BFF now refuses an unpaired window's Git read with 401 BROWSER_SESSION_REQUIRED
  // before any handler runs; that refusal is the same unpaired cause, not a retryable fault.
  it("names the unpaired window when the BFF refuses the read for a missing session", async () => {
    const changesClient = client({
      getStatus: vi.fn(() =>
        Promise.reject(new ApiError("BROWSER_SESSION_REQUIRED", "Connect a browser.", 401)),
      ),
    });
    renderChanges(changesClient, { pairing: "unpaired" });
    await expandChanges();

    expect(
      await screen.findByText(/This browser is not connected, so no diff is shown/u),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Retry: Check Git status" }),
    ).not.toBeInTheDocument();
  });

  // A folder without Git is a normal place to work: the window says why there is no list, calmly and
  // without a retry that cannot help.
  it("says why there is no list of changed files in a folder without Git", async () => {
    const changesClient = client({
      getStatus: vi.fn(async () => ({
        ...status([], false),
        reason: "not-a-repository" as const,
      })),
    });
    renderChanges(changesClient);

    const notice = await screen.findByRole("region", { name: "No list of changed files" });
    expect(notice).toHaveAttribute("data-tone", "hint");
    expect(notice).toHaveTextContent("This folder is not a Git repository.");
    expect(screen.queryByText("Changes")).not.toBeInTheDocument();
    expect(screen.queryByText(/may need to be paired/u)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Refresh changes" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  // #4673: an unpaired window cannot read its workspace binding, so a binding that went missing
  // while unpaired names the missing session rather than a lost binding.
  it("names the unpaired window when the binding is missing while unpaired", async () => {
    const changesClient = client();
    renderChanges(changesClient, { root: null, pairing: "unpaired" });
    await expandChanges();

    expect(
      await screen.findByText(/This browser is not connected, so no diff is shown/u),
    ).toBeVisible();
    expect(screen.queryByText(/binding is no longer available/u)).not.toBeInTheDocument();
    expect(changesClient.getStatus).not.toHaveBeenCalled();
  });

  // #2843 review corrected this expectation: the pairing hint belongs to an UNAVAILABLE read (the
  // managed root is genuinely unreadable without a paired session, so retry cannot help). A
  // transport/validation ERROR can recover on its own, so it must keep the retry control even
  // while the window is unpaired — otherwise a recoverable failure is presented as one that
  // needs the browser to be connected.
  it("keeps a transport error retryable while the window is unpaired", async () => {
    const changesClient = client({
      getStatus: vi.fn(() => Promise.reject(new Error("redacted transport failure"))),
    });
    renderChanges(changesClient, { pairing: "unpaired" });
    await expandChanges();

    expect(await screen.findByText(/could not be refreshed/u)).toBeVisible();
    expect(screen.getByRole("button", { name: "Retry: Check Git status" })).toBeVisible();
    expect(
      screen.queryByText(/This browser is not connected, so no diff is shown/u),
    ).not.toBeInTheDocument();
  });

  it("does not retarget one run to a different workspace root", async () => {
    const changesClient = client();
    const view = renderChanges(changesClient);
    await expandChanges();
    expect(await screen.findByText("As of aaaaaaaa")).toBeVisible();

    view.rerender(
      <ChangesPanel
        root="/managed/other/workspace"
        runRoot={ROOT}
        runId="run-2482"
        changeSignal="cursor-other-root"
        bindingPending={false}
        pairing="paired"
        client={changesClient}
      />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "task-workspace binding is no longer available",
    );
    expect(view.container.querySelector(".rv-add .rv-src")).toBeNull();
    expect(changesClient.getStatus).toHaveBeenCalledTimes(1);
  });

  // #3610 (W11): a single changed file read "1 changed files" in the summary and the file pane.
  it("names a single changed file in the singular", async (): Promise<void> => {
    renderChanges(client());
    await expandChanges();

    expect(await screen.findByText("1 changed file", { selector: "summary" })).toBeVisible();
    expect(screen.getByText("1 changed file", { selector: "p" })).toBeVisible();
    expect(screen.queryByText(/1 changed files/u)).not.toBeInTheDocument();
  });

  it("virtualizes a 500-file change set to a bounded 24 rendered file buttons", async () => {
    const files = Array.from({ length: 500 }, (_, index) => changedFile(index));
    renderChanges(client({ getStatus: vi.fn(async () => status(files)) }));
    await expandChanges();

    expect(screen.getByText("500 changed files", { selector: "summary" })).toBeVisible();
    const fileButtons = screen
      .getAllByRole("button")
      .filter((button) => button.textContent?.startsWith("file-"));
    expect(fileButtons).toHaveLength(24);
    expect(screen.queryByText("file-499.ts")).not.toBeInTheDocument();
  });

  // #3635: the whole-panel retry only ever renders for a whole-panel status/history failure. A
  // single-file diff failure leaves the panel "ready" (its own files list is fine), so it needs
  // its OWN retry control — reselecting the already-selected file is a no-op.
  it("offers a retry control for a failed selected-file diff and recovers on retry", async () => {
    const getDiff = vi.fn(async (_root: string, path: string) => diff(path));
    getDiff.mockRejectedValueOnce(new Error("redacted diff transport failure"));
    const changesClient = client({ getDiff });
    renderChanges(changesClient);
    await expandChanges();

    expect(await screen.findByRole("alert")).toHaveTextContent("selected file diff is unavailable");
    const retryButton = screen.getByRole("button", { name: "Retry: Compare changes" });
    // The already-selected file button is still a no-op; only the dedicated control recovers.
    fireEvent.click(screen.getByRole("button", { name: /^file-000\.ts\s*src/u }));
    expect(getDiff).toHaveBeenCalledTimes(1);

    fireEvent.click(retryButton);

    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Retry: Compare changes" }),
      ).not.toBeInTheDocument(),
    );
    expect(getDiff).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  // #3648: a failed history read must never hide the successfully read status, changed files or
  // diffs — history exists only to label the revision, and that label already falls back.
  it("keeps the changed files and diff visible when only the history read fails", async () => {
    const changesClient = client({
      getHistory: vi.fn(() => Promise.reject(new Error("redacted history transport failure"))),
    });
    const view = renderChanges(changesClient);
    await expandChanges();

    expect(await screen.findByText("As of HEAD")).toBeVisible();
    expect(screen.getByRole("button", { name: /^file-000\.ts\s*src/u })).toBeVisible();
    await waitFor(() => {
      expect(view.container.querySelector(".rv-add .rv-src")).not.toBeNull();
    });
    expect(changesClient.getDiff).toHaveBeenCalledWith(ROOT, "src/file-000.ts");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("coalesces a burst of runtime change signals into one refresh", async () => {
    vi.useFakeTimers();
    const changesClient = client();
    const view = renderChanges(changesClient);
    await act(async () => Promise.resolve());
    await act(async () => Promise.resolve());
    expect(changesClient.getStatus).toHaveBeenCalledTimes(1);

    for (const changeSignal of ["cursor-1", "cursor-2", "cursor-3"]) {
      view.rerender(
        <ChangesPanel
          root={ROOT}
          runRoot={ROOT}
          runId="run-2482"
          changeSignal={changeSignal}
          bindingPending={false}
          pairing="paired"
          client={changesClient}
        />,
      );
    }
    act(() => vi.advanceTimersByTime(399));
    expect(changesClient.getStatus).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    await act(async () => Promise.resolve());
    expect(changesClient.getStatus).toHaveBeenCalledTimes(2);
  });
});

describe("CodingWorkbenchChanges divider (#4869)", () => {
  const diagnostics: { readonly message: string; readonly meta?: ClientDiagnosticMeta }[] = [];

  function captureDiagnostics(): void {
    diagnostics.length = 0;
    setClientDiagnosticWriter((message, meta) => {
      diagnostics.push(meta === undefined ? { message } : { message, meta });
    });
  }

  function resizeReports(): readonly (ClientDiagnosticMeta & {
    readonly stageReport: NonNullable<ClientDiagnosticMeta["stageReport"]>;
  })[] {
    return diagnostics.flatMap((entry) =>
      entry.meta?.stageReport?.stage === "workbench pane resize"
        ? [{ ...entry.meta, stageReport: entry.meta.stageReport }]
        : [],
    );
  }

  async function openDivider(): Promise<HTMLElement> {
    await expandChanges();
    return screen.findByRole("separator", { name: "Resize the changed files list" });
  }

  function layoutOf(divider: HTMLElement): HTMLElement {
    const layout = divider.parentElement;
    if (layout === null) throw new Error("the divider has no layout");
    return layout;
  }

  function dragTo(divider: HTMLElement, clientX: number): void {
    vi.spyOn(layoutOf(divider), "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 0,
      width: 1000,
      height: 400,
    } as DOMRect);
    fireEvent.pointerDown(divider, { pointerId: 7 });
    fireEvent.pointerMove(divider, { buttons: 1, clientX });
    fireEvent.pointerUp(divider, { pointerId: 7 });
  }

  it("divides the changed files and the diff with a named, keyboard-operable separator", async () => {
    const view = renderChanges(client());
    const divider = await openDivider();

    expect(divider).toHaveAttribute("aria-orientation", "vertical");
    expect(divider).toHaveAttribute("aria-valuemin", "20");
    expect(divider).toHaveAttribute("aria-valuemax", "75");
    expect(divider).toHaveAttribute("aria-valuenow", "32");
    expect(divider.tabIndex).toBe(0);
    const files = document.getElementById(divider.getAttribute("aria-controls") ?? "");
    expect(files).toContainElement(screen.getByRole("button", { name: /^file-000\.ts\s*src/u }));
    expect(layoutOf(divider)).toContainElement(screen.getByLabelText("Run-scoped file diff"));
    await waitFor(() => {
      expect(view.container.querySelector(".rv-add .rv-src")).not.toBeNull();
    });
    expect(await axe(view.container)).toHaveNoViolations();
  });

  it("widens and narrows the list with the keyboard and stops at both bounds", async () => {
    renderChanges(client());
    const divider = await openDivider();
    const share = (): string => layoutOf(divider).style.getPropertyValue("--changes-files-share");

    fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(divider).toHaveAttribute("aria-valuenow", "34");
    fireEvent.keyDown(divider, { key: "ArrowRight", shiftKey: true });
    expect(divider).toHaveAttribute("aria-valuenow", "44");
    expect(share()).toBe("44%");
    fireEvent.keyDown(divider, { key: "End" });
    fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(divider).toHaveAttribute("aria-valuenow", "75");
    fireEvent.keyDown(divider, { key: "Home" });
    fireEvent.keyDown(divider, { key: "ArrowLeft", shiftKey: true });
    expect(divider).toHaveAttribute("aria-valuenow", "20");
    expect(share()).toBe("20%");
  });

  it("drags the divider within the bounds and commits the width once released", async () => {
    renderChanges(client());
    const divider = await openDivider();

    dragTo(divider, 600);
    expect(divider).toHaveAttribute("aria-valuenow", "50");
    expect(layoutOf(divider).style.getPropertyValue("--changes-files-share")).toBe("50%");
    dragTo(divider, 1080);
    expect(divider).toHaveAttribute("aria-valuenow", "75");
    dragTo(divider, 110);
    expect(divider).toHaveAttribute("aria-valuenow", "20");
  });

  it("keeps the chosen width for its Workbench window and not for another one", async () => {
    const first = renderChanges(client());
    dragTo(await openDivider(), 650);
    first.unmount();

    const again = renderChanges(client());
    expect(await openDivider()).toHaveAttribute("aria-valuenow", "55");
    again.unmount();

    render(
      <WorkbenchSlotProvider slot={2}>
        <ChangesPanel
          root={ROOT}
          runRoot={ROOT}
          runId="run-2482"
          changeSignal={null}
          bindingPending={false}
          pairing="paired"
          client={client()}
        />
      </WorkbenchSlotProvider>,
    );
    expect(await openDivider()).toHaveAttribute("aria-valuenow", "32");
  });

  it("logs a finished drag as one body-free stage under one correlation id", async () => {
    captureDiagnostics();
    renderChanges(client());
    const divider = await openDivider();
    fireEvent.pointerDown(divider, { pointerId: 3 });
    fireEvent.pointerUp(divider, { pointerId: 3 });
    expect(resizeReports()).toEqual([]);

    dragTo(divider, 560);

    const reports = resizeReports();
    expect(reports.map((report) => report.stageReport)).toEqual([
      {
        stage: "workbench pane resize",
        phase: "started",
        ordinal: 1,
        paneResize: { pane: "workbench-changed-files", input: "pointer" },
      },
      expect.objectContaining({
        stage: "workbench pane resize",
        phase: "settled",
        paneResize: { pane: "workbench-changed-files", input: "pointer", widthBucket: "40-49" },
      }),
    ]);
    expect(reports[0]?.correlationId).toBeDefined();
    expect(reports[1]?.correlationId).toBe(reports[0]?.correlationId);
    expect(JSON.stringify(diagnostics)).not.toContain("src/file-000.ts");
  });

  it("logs a burst of arrow keys as one keyboard resize, settled when the keys rest", async () => {
    captureDiagnostics();
    renderChanges(client());
    const divider = await openDivider();
    vi.useFakeTimers();

    fireEvent.keyDown(divider, { key: "ArrowRight" });
    fireEvent.keyDown(divider, { key: "ArrowRight", shiftKey: true });
    expect(resizeReports().map((report) => report.stageReport.phase)).toEqual(["started"]);
    act(() => {
      vi.advanceTimersByTime(800);
    });
    fireEvent.keyDown(divider, { key: "ArrowLeft" });

    const phases = resizeReports().map((report) => [
      report.stageReport.phase,
      report.stageReport.paneResize,
    ]);
    expect(phases).toEqual([
      ["started", { pane: "workbench-changed-files", input: "keyboard" }],
      ["settled", { pane: "workbench-changed-files", input: "keyboard", widthBucket: "40-49" }],
      ["started", { pane: "workbench-changed-files", input: "keyboard" }],
    ]);
  });

  it("finishes a keyboard resize still resting when the changes unmount", async () => {
    captureDiagnostics();
    const view = renderChanges(client());
    fireEvent.keyDown(await openDivider(), { key: "Home" });
    view.unmount();

    expect(resizeReports().map((report) => report.stageReport)).toEqual([
      expect.objectContaining({ phase: "started" }),
      expect.objectContaining({
        phase: "settled",
        paneResize: { pane: "workbench-changed-files", input: "keyboard", widthBucket: "20-29" },
      }),
    ]);
  });
});

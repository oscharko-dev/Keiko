import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorLocalHistoryEntry } from "@oscharko-dev/keiko-contracts";
import {
  EDITOR_LOCAL_HISTORY_ENCRYPTION,
  EDITOR_LOCAL_HISTORY_SCHEMA_VERSION,
} from "@oscharko-dev/keiko-contracts/runtime/editor-local-history";
import {
  isWorkspaceContentDigest,
  isWorkspaceHistoryEntryRef,
  isWorkspaceIsoInstant,
  isWorkspacePathDigest,
  isWorkspaceRootIdentityDigest,
  isWorkspaceRootRef,
  isWorkspaceVaultEntryRef,
} from "@oscharko-dev/keiko-contracts/runtime/workspace-contract-primitives";

import {
  deleteEditorLocalHistory,
  fetchEditorLocalHistory,
  fetchEditorLocalHistoryEntry,
  setEditorLocalHistoryPinned,
} from "../../../../../lib/api";
import { notifyCodingAppSessionEstablished } from "../../../../../lib/coding-app-session-client";
import { I18nProvider } from "../../../../../lib/i18n";
import {
  buildEditorHistoryDiffModel,
  editorLocalHistorySizeDelta,
  EditorFileHistoryPanel,
  historyFocusTarget,
  historyVirtualWindow,
} from "./EditorFileHistoryPanel";

vi.mock("../../../../../lib/api", async () => {
  const actual =
    await vi.importActual<typeof import("../../../../../lib/api")>("../../../../../lib/api");
  return {
    ...actual,
    deleteEditorLocalHistory: vi.fn(),
    fetchEditorLocalHistory: vi.fn(),
    fetchEditorLocalHistoryEntry: vi.fn(),
    setEditorLocalHistoryPinned: vi.fn(),
  };
});

const diffProbe: { model: ReturnType<typeof buildEditorHistoryDiffModel> | null } = { model: null };
vi.mock("next/dynamic", () => ({
  default: () =>
    function DiffProbe(props: {
      readonly model: ReturnType<typeof buildEditorHistoryDiffModel>;
    }): ReactElement {
      diffProbe.model = props.model;
      return <div data-testid="history-diff" />;
    },
}));

function checked<Value>(value: string, guard: (input: unknown) => input is Value): Value {
  if (!guard(value)) throw new Error(`Invalid test fixture: ${value}`);
  return value;
}

function entry(
  sequence: number,
  origin: EditorLocalHistoryEntry["origin"] = "user-save",
  pinned = false,
): EditorLocalHistoryEntry {
  const recordedAt = `2026-07-19T12:${String(sequence).padStart(2, "0")}:00.000Z`;
  return {
    kind: "local-history-entry",
    schemaVersion: EDITOR_LOCAL_HISTORY_SCHEMA_VERSION,
    entryRef: checked(`hist_${String(sequence).padStart(16, "0")}`, isWorkspaceHistoryEntryRef),
    workspaceId: "workspace-test",
    rootRef: checked("root_aaaaaaaaaaaaaaaa", isWorkspaceRootRef),
    rootIdentityDigest: checked("a".repeat(64), isWorkspaceRootIdentityDigest),
    relativePath: "src/app.ts",
    relativePathDigest: checked("b".repeat(64), isWorkspacePathDigest),
    predecessor: { outcome: "absent" },
    sequence,
    origin,
    recordedAt: checked(recordedAt, isWorkspaceIsoInstant),
    lastAccessedAt: checked(recordedAt, isWorkspaceIsoInstant),
    plaintextContentDigest: checked("c".repeat(64), isWorkspaceContentDigest),
    plaintextByteLength: sequence * 10,
    payloadBindingDigest: checked("d".repeat(64), isWorkspaceContentDigest),
    encryptedContent: {
      kind: "vault-reference",
      vaultEntryRef: checked(
        `vault_${String(sequence).padStart(16, "0")}`,
        isWorkspaceVaultEntryRef,
      ),
      encryption: EDITOR_LOCAL_HISTORY_ENCRYPTION,
    },
    pinned,
    pinnedAt: pinned
      ? { outcome: "known", value: checked(recordedAt, isWorkspaceIsoInstant) }
      : { outcome: "absent" },
  };
}

function renderPanel(
  overrides: {
    readonly entries?: readonly EditorLocalHistoryEntry[];
    readonly dirty?: boolean;
    readonly onRestore?: (content: string) => Promise<boolean>;
  } = {},
): ReturnType<typeof render> {
  vi.mocked(fetchEditorLocalHistory).mockResolvedValue({
    session: "active",
    entries: overrides.entries ?? [entry(3, "pre-restore", true), entry(2, "agent-apply")],
  });
  return render(
    <I18nProvider>
      <EditorFileHistoryPanel
        root="/repo"
        file="src/app.ts"
        currentContent={"export const value = 3;\n"}
        dirty={overrides.dirty ?? false}
        onClose={vi.fn()}
        onRestore={overrides.onRestore ?? vi.fn(() => Promise.resolve(true))}
      />
    </I18nProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  diffProbe.model = null;
  vi.mocked(deleteEditorLocalHistory).mockResolvedValue({ deleted: true });
  vi.mocked(setEditorLocalHistoryPinned).mockImplementation((_root, _ref, pinned) =>
    Promise.resolve({ entry: entry(3, "pre-restore", pinned) }),
  );
  vi.mocked(fetchEditorLocalHistoryEntry).mockImplementation((_root, entryRef) =>
    Promise.resolve({
      entry: entryRef.endsWith("3") ? entry(3, "pre-restore", true) : entry(2, "agent-apply"),
      content: entryRef.endsWith("3") ? "export const value = 1;\n" : "export const value = 2;\n",
    }),
  );
});

describe("EditorFileHistoryPanel", () => {
  it("renders distinct origin labels, pinned state, and an axe-clean keyboard path", async () => {
    const view = renderPanel();
    expect(
      await screen.findByRole("button", { name: /^Restore .*, restore point 3$/u }),
    ).toBeInTheDocument();
    expect(screen.getByText("Agent apply")).toBeInTheDocument();
    expect(screen.getByText("Pinned")).toBeInTheDocument();
    expect(screen.queryByText("Timeline")).not.toBeInTheDocument();

    const rows = screen.getAllByRole("button", { name: /restore point \d+$/u });
    // WCAG 2.5.3 (axe 4.14 `label-content-name-mismatch`, serious): each row's name starts with
    // its visible words, in reading order; the restore point number follows them.
    const words = (text: string | null): string[] =>
      (text ?? "")
        .normalize("NFKD")
        .toLowerCase()
        .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
        .trim()
        .split(" ")
        .filter((word) => word.length > 0);
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      // axe joins a button's text nodes exactly as written, so textContent is its visible text.
      const visible = row.textContent;
      expect(words(row.getAttribute("aria-label")).slice(0, words(visible).length)).toEqual(
        words(visible),
      );
    }
    rows[0]?.focus();
    fireEvent.keyDown(rows[0]!, { key: "ArrowDown" });
    expect(rows[1]).toHaveFocus();
    expect(await axe(view.container)).toHaveNoViolations();
  });

  it("compares a checkpoint with the live buffer through the existing diff model", async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click((await screen.findAllByText("Compare with current"))[0]!);
    expect(await screen.findByTestId("history-diff")).toBeInTheDocument();
    expect(diffProbe.model?.files[0]).toMatchObject({
      original: "export const value = 1;\n",
      modified: "export const value = 3;\n",
      hasChanges: true,
    });
  });

  it("requires confirmation, restores without persisting checkpoint content in browser storage", async () => {
    const user = userEvent.setup();
    const onRestore = vi.fn(() => Promise.resolve(true));
    renderPanel({ onRestore });
    await user.click((await screen.findAllByText("Restore"))[1]!);
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Restore version" }));
    await waitFor(() => expect(onRestore).toHaveBeenCalledWith("export const value = 1;\n"));
    expect(JSON.stringify(window.localStorage)).not.toContain("export const value");
  });

  it("surfaces a dirty-buffer conflict and never reads or restores the checkpoint", async () => {
    const user = userEvent.setup();
    const onRestore = vi.fn(() => Promise.resolve(true));
    renderPanel({ dirty: true, onRestore });
    await user.click((await screen.findAllByText("Restore"))[1]!);
    expect(await screen.findByRole("alert")).toHaveTextContent("Unsaved edits prevent restore");
    expect(fetchEditorLocalHistoryEntry).not.toHaveBeenCalled();
    expect(onRestore).not.toHaveBeenCalled();
  });

  it("confirms deletion and removes the entry without leaving dead actions", async () => {
    const user = userEvent.setup();
    renderPanel({ entries: [entry(3)] });
    await screen.findByText("User save");
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Delete restore point" }));
    await waitFor(() => expect(deleteEditorLocalHistory).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
  });
});

describe("EditorFileHistoryPanel failure surfaces", () => {
  it("shows the unpaired-session projection and the load-error retry path", async () => {
    vi.mocked(fetchEditorLocalHistory).mockResolvedValueOnce({ session: "unpaired", entries: [] });
    renderPanel();
    expect(
      await screen.findByText("Choose Connect browser to read file history."),
    ).toBeInTheDocument();
    // Connecting the browser reads the history again without reopening the panel.
    vi.mocked(fetchEditorLocalHistory).mockResolvedValueOnce({ session: "active", entries: [] });
    act(() => notifyCodingAppSessionEstablished());
    expect(
      await screen.findByText("No restore points exist for this file yet."),
    ).toBeInTheDocument();
    cleanup();

    vi.mocked(fetchEditorLocalHistory).mockRejectedValueOnce(new Error("offline"));
    vi.mocked(fetchEditorLocalHistory).mockResolvedValueOnce({
      session: "active",
      entries: [entry(2, "agent-apply")],
    });
    renderPanel();
    const retry = await screen.findByRole("button", { name: /retry|erneut/iu });
    fireEvent.click(retry);
    expect(await screen.findAllByText(/agent/iu)).not.toHaveLength(0);
  });

  it("keeps a shown list while the history is read again after a reconnect", async () => {
    vi.mocked(fetchEditorLocalHistory).mockResolvedValueOnce({
      session: "active",
      entries: [entry(2, "agent-apply")],
    });
    renderPanel();
    expect(await screen.findAllByText(/agent/iu)).not.toHaveLength(0);
    vi.mocked(fetchEditorLocalHistory).mockRejectedValueOnce(new Error("offline"));
    await act(async () => notifyCodingAppSessionEstablished());
    expect(screen.getAllByText(/agent/iu)).not.toHaveLength(0);
    expect(screen.queryByRole("button", { name: /retry/iu })).not.toBeInTheDocument();
  });

  it("prunes a checkpoint whose read 404s and notices other read failures", async () => {
    const { ApiError } =
      await vi.importActual<typeof import("../../../../../lib/api")>("../../../../../lib/api");
    vi.mocked(fetchEditorLocalHistoryEntry).mockRejectedValueOnce(
      new ApiError("ENTRY_NOT_FOUND", "gone", 404),
    );
    renderPanel({ entries: [entry(5, "user-save")] });
    const compare = await screen.findByRole("button", { name: /compare with current/iu });
    fireEvent.click(compare);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /compare with current/iu })).toBeNull();
    });

    vi.mocked(fetchEditorLocalHistoryEntry).mockRejectedValueOnce(new Error("offline"));
    renderPanel({ entries: [entry(6, "user-save")] });
    const failing = await screen.findAllByRole("button", { name: /compare with current/iu });
    fireEvent.click(failing[failing.length - 1] as HTMLElement);
    expect((await screen.findAllByText(/could not be loaded/iu)).length).toBeGreaterThan(0);
  });

  it("reports a failed restore and a failed delete without dropping the entry", async () => {
    renderPanel({
      entries: [entry(7, "user-save")],
      onRestore: vi.fn(() => Promise.resolve(false)),
    });
    fireEvent.click(await screen.findByRole("button", { name: /^restore$/iu }));
    fireEvent.click(await screen.findByRole("button", { name: /restore version/iu }));
    expect((await screen.findAllByText(/version was not restored/iu)).length).toBeGreaterThan(0);

    vi.mocked(deleteEditorLocalHistory).mockRejectedValueOnce(new Error("denied"));
    fireEvent.click(screen.getByRole("button", { name: /^delete$/iu }));
    fireEvent.click(await screen.findByRole("button", { name: /delete restore point/iu }));
    expect((await screen.findAllByText(/could not be deleted/iu)).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /^delete$/iu })).toBeInTheDocument();
  });

  it("surfaces a pin failure as a notice", async () => {
    vi.mocked(setEditorLocalHistoryPinned).mockRejectedValueOnce(new Error("denied"));
    renderPanel({ entries: [entry(8, "user-save")] });
    fireEvent.click(await screen.findByRole("button", { name: /pin restore point/iu }));
    expect(
      (await screen.findAllByText(/pinned state could not be changed/iu)).length,
    ).toBeGreaterThan(0);
  });
});

/**
 * Wave-2 audit of epic #2285, findings 1-4 (issue #2617): the confirm dialog claimed `aria-modal`
 * without Tab containment or focus restoration, and roving focus stopped at the edge of the
 * virtualized window while still swallowing the key.
 */
describe("EditorFileHistoryPanel keyboard and dialog focus", () => {
  it("contains Tab inside the confirm dialog and returns focus to the invoking action", async () => {
    const user = userEvent.setup();
    renderPanel({ entries: [entry(3, "user-save")] });
    const invoker = await screen.findByRole("button", { name: /^restore$/iu });
    await user.click(invoker);

    await screen.findByRole("alertdialog");
    const cancel = screen.getByRole("button", { name: "Cancel" });
    const confirm = screen.getByRole("button", { name: "Restore version" });
    expect(cancel).toHaveFocus();
    await user.tab();
    expect(confirm).toHaveFocus();
    await user.tab();
    expect(cancel).toHaveFocus();
    await user.tab({ shift: true });
    expect(confirm).toHaveFocus();

    fireEvent.click(cancel);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(invoker).toHaveFocus();
  });

  it("stays axe-clean while the confirm dialog is open", async () => {
    const user = userEvent.setup();
    const view = renderPanel({ entries: [entry(4, "user-save")] });
    await user.click(await screen.findByRole("button", { name: /^delete$/iu }));
    await screen.findByRole("alertdialog");
    expect(await axe(view.container)).toHaveNoViolations();
  });

  it("traverses the whole chain with Home and End, not only the virtualized window", async () => {
    const entries = Array.from({ length: 60 }, (_, index) => entry(59 - index));
    renderPanel({ entries });
    const newest = await screen.findByRole("button", { name: /, restore point 59$/u });
    expect(screen.queryByRole("button", { name: /, restore point 0$/u })).toBeNull();

    newest.focus();
    fireEvent.keyDown(newest, { key: "End" });
    const oldest = await screen.findByRole("button", { name: /, restore point 0$/u });
    await waitFor(() => expect(oldest).toHaveFocus());

    fireEvent.keyDown(oldest, { key: "Home" });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /, restore point 59$/u })).toHaveFocus(),
    );
  });

  it("leaves a key it does not act on to the browser", async () => {
    renderPanel({ entries: [entry(3), entry(2)] });
    const rows = await screen.findAllByRole("button", { name: /restore point \d+$/u });
    const first = rows[0] as HTMLElement;
    first.focus();

    const atEdge = createEvent.keyDown(first, { key: "ArrowUp" });
    fireEvent(first, atEdge);
    expect(atEdge.defaultPrevented).toBe(false);
    expect(first).toHaveFocus();

    const unknown = createEvent.keyDown(first, { key: "PageDown" });
    fireEvent(first, unknown);
    expect(unknown.defaultPrevented).toBe(false);

    const moving = createEvent.keyDown(first, { key: "ArrowDown" });
    fireEvent(first, moving);
    expect(moving.defaultPrevented).toBe(true);
    expect(rows[1]).toHaveFocus();
  });
});

describe("file-history bounded projections", () => {
  it("resolves roving-focus targets over the full chain and reports unhandled keys", () => {
    expect(historyFocusTarget(0, "ArrowDown", 60)).toBe(1);
    expect(historyFocusTarget(59, "ArrowUp", 60)).toBe(58);
    expect(historyFocusTarget(0, "End", 60)).toBe(59);
    expect(historyFocusTarget(59, "Home", 60)).toBe(0);
    expect(historyFocusTarget(0, "ArrowUp", 60)).toBeNull();
    expect(historyFocusTarget(59, "ArrowDown", 60)).toBeNull();
    expect(historyFocusTarget(0, "Home", 60)).toBeNull();
    expect(historyFocusTarget(59, "End", 60)).toBeNull();
    expect(historyFocusTarget(0, "Enter", 60)).toBeNull();
    expect(historyFocusTarget(0, "End", 0)).toBeNull();
  });

  it("virtualizes a long chain with bounded overscan and honest padding", () => {
    const windowed = historyVirtualWindow(50, 148 * 30, 148 * 3);
    expect(windowed).toEqual({ start: 27, end: 36, paddingStart: 3996, paddingEnd: 2072 });
    expect(windowed.end - windowed.start).toBeLessThan(50);
  });

  it("derives each size delta from its predecessor and bounds diff content", () => {
    expect(editorLocalHistorySizeDelta([entry(3), entry(2)], 0)).toBe(10);
    const oversized = "x".repeat(300_000);
    const model = buildEditorHistoryDiffModel("src/app.ts", oversized, "short", "bounded");
    expect(model.truncated).toBe(true);
    expect(model.files[0]?.original.length).toBeLessThan(oversized.length);
  });
});

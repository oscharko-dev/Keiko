// Issue #198 — unit tests for CapsuleActions component.
// Covers: confirmation modal opens, typed-name gate for delete, focus trap,
// all three actions call the correct injectable impl, and jest-axe on every state.

import { act, render, screen, waitFor, within } from "@testing-library/react";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticWriter,
} from "@/lib/client-diagnostics";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { ApiError } from "@/lib/api";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CapsuleActions } from "./capsule-actions";
import type { CapsuleActionsParts, CapsuleActionsProps } from "./capsule-actions";
import { LOCAL_KNOWLEDGE_FILE_FILTERS } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-file-selection";
import { INDEXING_SEARCH_MODEL_CHANGED_ERROR_CODES } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-records";
import type { CapsuleSetId, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import type {
  CapsuleActionResponse,
  CapsuleDetail,
  CapsuleDetailResponse,
} from "@/lib/local-knowledge-api";
import { translateLocalKnowledge } from "../local-knowledge-i18n";

// Epic #1941 — Browse opens the native OS dialog through the shared client. The capability hook
// and the pick call are mocked; the path-mapping helper stays REAL so the root/relative-files
// folding is exercised.
vi.mock("@/lib/native-file-dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/native-file-dialog")>();
  return {
    ...actual,
    nativeFileDialogSupported: vi.fn(async () => true),
    pickWithNativeDialog: vi.fn(async () => ({ kind: "cancelled" }) as const),
  };
});

import { pickWithNativeDialog } from "@/lib/native-file-dialog";

const mockPickWithNativeDialog = vi.mocked(pickWithNativeDialog);

const NATIVE_DOCUMENT_FILTERS = LOCAL_KNOWLEDGE_FILE_FILTERS.map((filter) => ({
  name: translateLocalKnowledge("en", `localKnowledge.detail.connect.filter.${filter.id}`),
  extensions: filter.extensions,
}));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeCapsuleId(s: string): KnowledgeCapsuleId {
  return `cap-${s}` as KnowledgeCapsuleId;
}

function okAction(capsuleId: KnowledgeCapsuleId): Promise<CapsuleActionResponse> {
  return Promise.resolve({ ok: true, capsuleId });
}

const DEFAULT_ID = makeCapsuleId("42");
const DEFAULT_NAME = "My Knowledge Base";

function progressDetail(overrides: Partial<CapsuleDetail> = {}): CapsuleDetail {
  return {
    capsule: {
      id: DEFAULT_ID,
      displayName: DEFAULT_NAME,
      tags: [],
      sourceIds: ["src-1"],
      retrievalEffort: "default",
      outputMode: "snippets",
      answerGroundingPolicy: "require-citations",
      embeddingModelIdentity: {
        provider: "openai-compatible:test",
        modelId: "text-embedding-3-large",
        vectorDimensions: 3072,
        vectorMetric: "cosine",
      },
      lifecycleState: "indexing",
      storageReference: "capsules/cap-42",
      createdAt: 1,
      updatedAt: 2,
    },
    health: {
      capsuleId: DEFAULT_ID,
      sourceIds: ["src-1"],
      lifecycleState: "indexing",
      storageSizeBytes: 100,
      documentCount: 3,
      chunkCount: 10,
      vectorCount: 4,
      embeddingIdentity: {
        provider: "openai-compatible:test",
        modelId: "text-embedding-3-large",
        vectorDimensions: 3072,
        vectorMetric: "cosine",
      },
      vectorCompatible: true,
      failedDocuments: 0,
      skippedDocuments: 0,
      unsupportedDocuments: 0,
      unsupportedGuidanceCodes: [],
      staleReasons: [],
    },
    sources: [],
    parserDiagnostics: [],
    indexingJobs: [
      {
        id: "job-1",
        capsuleId: DEFAULT_ID,
        sourceIds: ["src-1"],
        startedAt: Date.now() - 10_000,
        status: "running",
        totalDocuments: 3,
        processedDocuments: 1,
        failedDocuments: 0,
        skippedDocuments: 0,
      },
    ],
    ...overrides,
  } as CapsuleDetail;
}

function terminalDetail(
  status: "succeeded" | "failed" = "succeeded",
  overrides: { readonly id?: string; readonly finishedAt?: number } = {},
): CapsuleDetail {
  const base = progressDetail();
  return {
    ...base,
    capsule: { ...base.capsule, lifecycleState: status === "succeeded" ? "ready" : "error" },
    indexingJobs: [
      {
        ...base.indexingJobs[0],
        ...(overrides.id !== undefined ? { id: overrides.id } : {}),
        status,
        finishedAt: overrides.finishedAt ?? Date.now(),
        processedDocuments: 3,
        ...(status === "failed"
          ? { lastError: { code: "EMBEDDING_ADAPTER_FAILED", message: "gateway went away" } }
          : {}),
      },
    ],
  } as CapsuleDetail;
}

function connectedCapsuleResponse(): CapsuleDetailResponse {
  return { capsule: progressDetail().capsule };
}

beforeEach(() => {
  vi.clearAllMocks();
  // clearAllMocks keeps implementations; pin the default pick outcome so a persistent override
  // from one test can never leak into the next.
  mockPickWithNativeDialog.mockResolvedValue({ kind: "cancelled" });
});

function defaultProps(overrides: Partial<CapsuleActionsProps> = {}): CapsuleActionsProps {
  return {
    capsuleId: DEFAULT_ID,
    capsuleDisplayName: DEFAULT_NAME,
    sourceCount: 1,
    lifecycleState: "ready",
    onActionComplete: vi.fn(),
    connectCapsuleSourceImpl: vi.fn().mockResolvedValue(connectedCapsuleResponse()),
    deleteCapsuleImpl: vi.fn().mockImplementation(() => okAction(DEFAULT_ID)),
    refreshCapsuleImpl: vi.fn().mockImplementation(() => okAction(DEFAULT_ID)),
    repairCapsuleImpl: vi.fn().mockImplementation(() => okAction(DEFAULT_ID)),
    reembedCapsuleImpl: vi.fn().mockImplementation(() => okAction(DEFAULT_ID)),
    startIndexingImpl: vi.fn().mockImplementation(() => okAction(DEFAULT_ID)),
    fetchCapsuleDetailImpl: vi.fn().mockResolvedValue(progressDetail()),
    ...overrides,
  };
}

// The default layout shows the maintenance section open; the pod page places it inside Technical
// details (capsule-detail.test.tsx proves that disclosure).
async function openMaintenance(_user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await screen.findByRole("heading", { name: "Maintenance" });
}

// Process changes (refresh changed files) lives in the header's ⋯ menu.
async function openRefresh(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByRole("button", { name: `More for ${DEFAULT_NAME}` }));
  await user.click(
    screen.getByRole("menuitem", { name: /refresh changed files for Knowledge Pod/i }),
  );
}

// ---------------------------------------------------------------------------
// Modal open / close
// ---------------------------------------------------------------------------

describe("CapsuleActions — modal open and close", () => {
  it("opens the delete modal when Delete is clicked", async () => {
    const user = userEvent.setup();
    render(<CapsuleActions {...defaultProps()} />);

    await openMaintenance(user);
    await user.click(screen.getByRole("button", { name: /delete Knowledge Pod/i }));

    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveAccessibleName(`Delete “${DEFAULT_NAME}”?`);
    // One delete behaviour (knowledge-pods.html#delete): no typed name, focus starts on Cancel.
    expect(within(dialog).queryByRole("textbox")).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(within(dialog).getByText("Your files stay untouched.")).toBeInTheDocument();
  });

  it("opens the refresh modal when Refresh changed files is clicked", async () => {
    const user = userEvent.setup();
    render(<CapsuleActions {...defaultProps()} />);

    await openRefresh(user);

    const dialog = screen.getByRole("dialog");
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByText(/refresh changed files/i)).toBeInTheDocument();
  });

  it("opens the repair modal when Repair failed files is clicked", async () => {
    const user = userEvent.setup();
    render(<CapsuleActions {...defaultProps()} />);

    await openMaintenance(user);
    await user.click(
      screen.getByRole("button", { name: /repair failed files for Knowledge Pod/i }),
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByText(/repair failed files/i)).toBeInTheDocument();
  });

  it("opens the full rebuild modal when Full rebuild / rechunk is clicked", async () => {
    const user = userEvent.setup();
    render(<CapsuleActions {...defaultProps()} />);

    await openMaintenance(user);
    await user.click(
      screen.getByRole("button", { name: /full rebuild \/ rechunk: Knowledge Pod/i }),
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByText(/full rebuild \/ rechunk/i)).toBeInTheDocument();
  });

  it("closes the modal when Cancel is clicked", async () => {
    const user = userEvent.setup();
    render(<CapsuleActions {...defaultProps()} />);

    await openMaintenance(user);
    await user.click(screen.getByRole("button", { name: /delete Knowledge Pod/i }));
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /cancel/i }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("closes the modal when Escape is pressed", async () => {
    const user = userEvent.setup();
    render(<CapsuleActions {...defaultProps()} />);

    await openMaintenance(user);
    await user.click(screen.getByRole("button", { name: /delete Knowledge Pod/i }));
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Delete — one confirmation, no typed name (design-system/knowledge-pods.html#delete)
// ---------------------------------------------------------------------------

describe("CapsuleActions — delete confirmation", () => {
  it("enables Delete pod at once and keeps Enter on Cancel from deleting", async () => {
    const user = userEvent.setup();
    const deleteCapsuleImpl = vi.fn().mockImplementation(() => okAction(DEFAULT_ID));
    render(<CapsuleActions {...defaultProps({ deleteCapsuleImpl })} />);

    await openMaintenance(user);
    await user.click(screen.getByRole("button", { name: /delete Knowledge Pod/i }));

    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByRole("button", { name: "Delete pod" })).toBeEnabled();
    // Focus starts on Cancel, so Enter alone never deletes.
    await user.keyboard("{Enter}");
    expect(deleteCapsuleImpl).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("calls deleteCapsuleImpl with the correct ID when confirmed", async () => {
    const user = userEvent.setup();
    const deleteCapsuleImpl = vi.fn().mockImplementation(() => okAction(DEFAULT_ID));
    const onActionComplete = vi.fn();
    render(<CapsuleActions {...defaultProps({ deleteCapsuleImpl, onActionComplete })} />);

    await openMaintenance(user);
    await user.click(screen.getByRole("button", { name: /delete Knowledge Pod/i }));

    const dialog = screen.getByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete pod" }));

    await waitFor(() => {
      expect(deleteCapsuleImpl).toHaveBeenCalledWith(DEFAULT_ID);
    });
    expect(onActionComplete).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("routes successful delete through onDeleted instead of reloading the deleted capsule", async () => {
    const user = userEvent.setup();
    const response: CapsuleActionResponse = {
      ok: true,
      capsuleId: DEFAULT_ID,
      cleanupVerified: true,
    };
    const deleteCapsuleImpl = vi.fn().mockResolvedValue(response);
    const onDeleted = vi.fn();
    const onActionComplete = vi.fn();
    render(
      <CapsuleActions {...defaultProps({ deleteCapsuleImpl, onActionComplete, onDeleted })} />,
    );

    await openMaintenance(user);
    await user.click(screen.getByRole("button", { name: /delete Knowledge Pod/i }));

    const dialog = screen.getByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete pod" }));

    await waitFor(() => {
      expect(onDeleted).toHaveBeenCalledWith(response);
    });
    expect(onActionComplete).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("AUDIT-E1821-001: warns before navigating away when delete affects Knowledge Pod Sets", async () => {
    const user = userEvent.setup();
    const response: CapsuleActionResponse = {
      ok: true,
      capsuleId: DEFAULT_ID,
      affectedCapsuleSetIds: ["set-y" as CapsuleSetId],
      cleanupVerified: true,
    };
    const deleteCapsuleImpl = vi.fn().mockResolvedValue(response);
    const onDeleted = vi.fn();
    render(<CapsuleActions {...defaultProps({ deleteCapsuleImpl, onDeleted })} />);

    await openMaintenance(user);
    await user.click(screen.getByRole("button", { name: /delete Knowledge Pod/i }));

    const dialog = screen.getByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete pod" }));

    const notice = await screen.findByRole("alertdialog");
    expect(notice.textContent).toContain("removed from 1 Knowledge Pod Set");
    // onDeleted must not fire until the notice is acknowledged — otherwise the
    // caller navigates away before the user ever sees the warning.
    expect(onDeleted).not.toHaveBeenCalled();

    await user.click(within(notice).getByRole("button", { name: /continue/i }));

    await waitFor(() => {
      expect(onDeleted).toHaveBeenCalledWith(response);
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("shows an error banner and keeps the modal open when deleteCapsule rejects", async () => {
    const user = userEvent.setup();
    const deleteCapsuleImpl = vi.fn().mockRejectedValue(new Error("delete failed"));
    render(<CapsuleActions {...defaultProps({ deleteCapsuleImpl })} />);

    await openMaintenance(user);
    await user.click(screen.getByRole("button", { name: /delete Knowledge Pod/i }));

    const dialog = screen.getByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete pod" }));

    await waitFor(() => {
      expect(within(dialog).getByRole("alert")).toBeInTheDocument();
    });

    expect(within(dialog).getByRole("alert").textContent).toContain("delete failed");
    // Modal stays open
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Refresh action
// ---------------------------------------------------------------------------

describe("CapsuleActions — refresh action", () => {
  it("keeps detached indexing visibly active and settles from the polled job row", async () => {
    // Relocated pin (2026-08 field review): the start route now answers 202 immediately — the
    // POLLING, not the start fetch, decides when indexing is over. Busy must survive the fast
    // 202 and settle only when the job row reports a terminal state.
    const user = userEvent.setup();
    const startIndexingImpl = vi
      .fn<() => Promise<CapsuleActionResponse>>()
      .mockResolvedValue({ ok: true, capsuleId: DEFAULT_ID });
    const fetchCapsuleDetailImpl = vi.fn().mockResolvedValue(progressDetail());
    const onActionComplete = vi.fn();

    render(
      <CapsuleActions
        {...defaultProps({
          fetchCapsuleDetailImpl,
          lifecycleState: "draft",
          onActionComplete,
          startIndexingImpl,
          pollIntervalMs: 25,
        })}
      />,
    );

    await user.click(screen.getByRole("button", { name: /process now: this Knowledge Pod/i }));

    // The 202 resolved long ago, yet the run is visibly active from the polled job row: the pod
    // page's run card counts the documents of the running job (knowledge-pods.html#mock-long).
    expect(
      await screen.findByRole("img", { name: "Processing 1 of 3 documents" }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("pod-run-time")).toHaveTextContent(/^Running for /);
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
    await waitFor(() => {
      expect(fetchCapsuleDetailImpl).toHaveBeenCalledWith(DEFAULT_ID);
    });
    expect(onActionComplete).not.toHaveBeenCalled();

    // The job reaches its terminal state server-side; the next poll settles the panel.
    fetchCapsuleDetailImpl.mockResolvedValue(terminalDetail());
    await waitFor(
      () => {
        expect(onActionComplete).toHaveBeenCalledOnce();
      },
      { timeout: 4_000 },
    );
  });

  it("never settles on a stale terminal row — only the job the 202 admitted", async () => {
    // Review finding on #3221: settlement is identity-based. A previous run's terminal row —
    // even one finishing moments before the click, inside the old 5 s wall-clock grace —
    // must neither clear the busy state nor surface its stale error over the new run.
    const user = userEvent.setup();
    const startIndexingImpl = vi
      .fn<() => Promise<CapsuleActionResponse>>()
      .mockResolvedValue({ ok: true, capsuleId: DEFAULT_ID, jobId: "job-2" });
    // The polled detail carries ONLY the previous run: id job-1, freshly finished, failed.
    const fetchCapsuleDetailImpl = vi.fn().mockResolvedValue(terminalDetail("failed"));
    const onActionComplete = vi.fn();

    render(
      <CapsuleActions
        {...defaultProps({
          fetchCapsuleDetailImpl,
          lifecycleState: "draft",
          onActionComplete,
          startIndexingImpl,
          pollIntervalMs: 25,
        })}
      />,
    );

    await user.click(screen.getByRole("button", { name: /process now: this Knowledge Pod/i }));

    // Several polls deliver only the stale row; the watch must stay busy and error-free.
    await waitFor(() => {
      expect(fetchCapsuleDetailImpl.mock.calls.length).toBeGreaterThan(2);
    });
    expect(onActionComplete).not.toHaveBeenCalled();
    expect(screen.queryByText(/Processing failed/i)).not.toBeInTheDocument();

    // The admitted job's own terminal row settles the watch.
    fetchCapsuleDetailImpl.mockResolvedValue(terminalDetail("succeeded", { id: "job-2" }));
    await waitFor(() => {
      expect(onActionComplete).toHaveBeenCalledOnce();
    });
  });

  it("settles a fast id-less run on identity difference, never on an observed running row", async () => {
    // Review finding on #3221 (round 2): a repository-pod start pins no job id, and a fast run
    // can finish BETWEEN two polls — no poll ever observes it running. The watch settles on
    // identity: a terminal row whose id differs from the newest row that predated the click is
    // the new run. The stale row itself (same id) must keep the panel busy.
    const user = userEvent.setup();
    const startIndexingImpl = vi
      .fn<() => Promise<CapsuleActionResponse>>()
      .mockResolvedValue({ ok: true, capsuleId: DEFAULT_ID });
    // First polls: only the PREVIOUS run's terminal row (id job-1) — must not settle.
    const fetchCapsuleDetailImpl = vi.fn().mockResolvedValue(terminalDetail("succeeded"));
    const onActionComplete = vi.fn();

    render(
      <CapsuleActions
        {...defaultProps({
          fetchCapsuleDetailImpl,
          latestJobId: "job-1",
          lifecycleState: "draft",
          onActionComplete,
          startIndexingImpl,
          pollIntervalMs: 25,
        })}
      />,
    );

    await user.click(screen.getByRole("button", { name: /process now: this Knowledge Pod/i }));
    await waitFor(() => {
      expect(fetchCapsuleDetailImpl.mock.calls.length).toBeGreaterThan(2);
    });
    expect(onActionComplete).not.toHaveBeenCalled();

    // The new run's terminal row appears with a DIFFERENT id — never observed running.
    fetchCapsuleDetailImpl.mockResolvedValue(terminalDetail("succeeded", { id: "job-9" }));
    await waitFor(() => {
      expect(onActionComplete).toHaveBeenCalledOnce();
    });
  });

  it("re-attaches to a running job on mount and surfaces a failed terminal state", async () => {
    // Re-attach pin: a page reload during a multi-hour run (the run survives any transport
    // blip server-side) must show live progress again WITHOUT a click — and a failed job must
    // surface its error instead of silently re-enabling the Index button.
    const fetchCapsuleDetailImpl = vi.fn().mockResolvedValue(progressDetail());
    const onActionComplete = vi.fn();

    render(
      <CapsuleActions
        {...defaultProps({
          fetchCapsuleDetailImpl,
          lifecycleState: "indexing",
          onActionComplete,
          pollIntervalMs: 25,
        })}
      />,
    );

    // No click: the in-flight run attaches from the capsule's lifecycle state alone.
    expect(await screen.findByTestId("pod-run")).toBeInTheDocument();
    await waitFor(() => {
      expect(fetchCapsuleDetailImpl).toHaveBeenCalledWith(DEFAULT_ID);
    });

    fetchCapsuleDetailImpl.mockResolvedValue(terminalDetail("failed"));
    await waitFor(
      () => {
        expect(onActionComplete).toHaveBeenCalledOnce();
      },
      { timeout: 4_000 },
    );
    expect(await screen.findByText(/Processing failed/i)).toBeInTheDocument();
  });

  it("calls refreshCapsuleImpl when confirmed", async () => {
    const user = userEvent.setup();
    const refreshCapsuleImpl = vi.fn().mockImplementation(() => okAction(DEFAULT_ID));
    const onActionComplete = vi.fn();
    render(<CapsuleActions {...defaultProps({ refreshCapsuleImpl, onActionComplete })} />);

    await openRefresh(user);

    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: /refresh/i }));

    await waitFor(() => {
      expect(refreshCapsuleImpl).toHaveBeenCalledWith(DEFAULT_ID);
    });
    expect(onActionComplete).toHaveBeenCalledOnce();
  });

  it("hands a confirmed refresh to the page's run card with Pause, never a busy modal", async () => {
    const user = userEvent.setup();
    let finishRefresh: ((value: CapsuleActionResponse) => void) | undefined;
    const refreshCapsuleImpl = vi.fn(
      () =>
        new Promise<CapsuleActionResponse>((resolve) => {
          finishRefresh = resolve;
        }),
    );
    const fetchCapsuleDetailImpl = vi.fn().mockResolvedValue(progressDetail());
    const onActionComplete = vi.fn();

    render(
      <CapsuleActions
        {...defaultProps({ fetchCapsuleDetailImpl, onActionComplete, refreshCapsuleImpl })}
      />,
    );

    await openRefresh(user);
    await user.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: /^refresh$/i }),
    );

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(await screen.findByTestId("pod-run")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^pause$/i })).toBeInTheDocument();
    await waitFor(() => {
      expect(fetchCapsuleDetailImpl).toHaveBeenCalledWith(DEFAULT_ID);
    });

    finishRefresh?.({ ok: true, capsuleId: DEFAULT_ID });
    await waitFor(() => {
      expect(onActionComplete).toHaveBeenCalled();
    });
    expect(screen.queryByTestId("pod-run")).not.toBeInTheDocument();
  });

  it("treats the cancelled answer of a paused maintenance run as the pause, not an error", async () => {
    const user = userEvent.setup();
    let failRefresh: ((error: Error) => void) | undefined;
    const refreshCapsuleImpl = vi.fn(
      () =>
        new Promise<CapsuleActionResponse>((_resolve, reject) => {
          failRefresh = reject;
        }),
    );
    const cancelIndexingImpl = vi.fn().mockResolvedValue(undefined);
    const fetchCapsuleDetailImpl = vi.fn().mockResolvedValue(progressDetail());

    render(
      <CapsuleActions
        {...defaultProps({ fetchCapsuleDetailImpl, refreshCapsuleImpl, cancelIndexingImpl })}
      />,
    );

    await openRefresh(user);
    await user.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: /^refresh$/i }),
    );
    await user.click(await screen.findByRole("button", { name: /^pause$/i }));
    expect(cancelIndexingImpl).toHaveBeenCalledWith(DEFAULT_ID);

    failRefresh?.(new ApiError("indexing-cancelled", "Indexing job was cancelled.", 409));
    await waitFor(() => {
      expect(screen.queryByTestId("pod-run")).not.toBeInTheDocument();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  // The page says it once, in its one amber notice (knowledge-pods.html, Process again).
  it.each(INDEXING_SEARCH_MODEL_CHANGED_ERROR_CODES)(
    "shows no failure for a maintenance run that ended with %s",
    async (code) => {
      const user = userEvent.setup();
      const refreshCapsuleImpl = vi
        .fn()
        .mockRejectedValue(new ApiError(code, "The search model changed during the run.", 409));
      const onActionComplete = vi.fn();
      render(<CapsuleActions {...defaultProps({ refreshCapsuleImpl, onActionComplete })} />);

      await openRefresh(user);
      await user.click(
        within(screen.getByRole("dialog")).getByRole("button", { name: /^refresh$/i }),
      );

      await waitFor(() => {
        expect(onActionComplete).toHaveBeenCalledOnce();
      });
      expect(screen.queryByTestId("pod-run")).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.queryByText(/The search model changed during the run/u)).toBeNull();
    },
  );

  // Nothing ran and nothing failed: the person waits for the end of the change.
  it.each(["Process now", "Refresh"])(
    "asks to wait, in amber, when an open search model change refuses %s",
    async (step) => {
      const user = userEvent.setup();
      const refused = vi
        .fn()
        .mockRejectedValue(new ApiError("search-model-change-open", "Being changed.", 409));
      const impls = { refreshCapsuleImpl: refused, startIndexingImpl: refused };
      const lifecycleState = step === "Refresh" ? "ready" : "stale";
      render(<CapsuleActions {...defaultProps({ ...impls, lifecycleState })} />);

      if (step === "Refresh") {
        await openRefresh(user);
        await user.click(
          within(screen.getByRole("dialog")).getByRole("button", { name: /^refresh$/i }),
        );
      } else {
        await user.click(screen.getByRole("button", { name: "Process now: this Knowledge Pod" }));
      }

      const title = "The search model was being changed";
      const notice = await screen.findByRole("region", { name: title });
      expect(notice).toHaveAttribute("data-tone", "warn");
      expect(within(notice).getByRole("status")).toHaveTextContent(
        "Process this pod again once the change has ended.",
      );
      expect(within(notice).getByRole("status")).toHaveTextContent(
        "Finish or repeat it in the Knowledge Pods hub, or discard it there.",
      );
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    },
  );

  // A refused pause paused nothing: the run's own failure is still a failure.
  it("shows how the run ended after a refused pause", async () => {
    const user = userEvent.setup();
    let failRefresh: ((error: Error) => void) | undefined;
    const refreshCapsuleImpl = vi.fn(
      () =>
        new Promise<CapsuleActionResponse>((_resolve, reject) => {
          failRefresh = reject;
        }),
    );
    const cancelIndexingImpl = vi.fn().mockRejectedValue(new Error("not accepted"));
    const fetchCapsuleDetailImpl = vi.fn().mockResolvedValue(progressDetail());

    render(
      <CapsuleActions
        {...defaultProps({ fetchCapsuleDetailImpl, refreshCapsuleImpl, cancelIndexingImpl })}
      />,
    );

    await openRefresh(user);
    await user.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: /^refresh$/i }),
    );
    await user.click(await screen.findByRole("button", { name: /^pause$/i }));
    expect(await screen.findByRole("alert", { name: "Could not pause processing" })).toBeVisible();

    failRefresh?.(new Error("Capsule refresh failed."));
    expect(await screen.findByRole("alert", { name: "Processing failed" })).toHaveTextContent(
      "Capsule refresh failed.",
    );
    expect(screen.queryByRole("alert", { name: "Could not pause processing" })).toBeNull();
  });

  // Pressing Pause is a request. Only the server's cancelled answer says that the run was paused;
  // a run that failed by itself says so, whatever the pause request has answered by then.
  it.each([
    ["is still unanswered", undefined],
    ["is refused afterwards", "refuse"],
    ["was accepted", "accept"],
  ] as const)("shows and records a failed run while its pause %s", async (_name, pauseAnswer) => {
    const user = userEvent.setup();
    const diagnostic = vi.fn<ClientDiagnosticWriter>();
    setClientDiagnosticWriter(diagnostic);
    let failRefresh: ((error: Error) => void) | undefined;
    const refreshCapsuleImpl = vi.fn(
      () =>
        new Promise<CapsuleActionResponse>((_resolve, reject) => {
          failRefresh = reject;
        }),
    );
    let failPause: ((error: Error) => void) | undefined;
    const cancelIndexingImpl = vi.fn(() =>
      pauseAnswer === "accept"
        ? okAction(DEFAULT_ID)
        : new Promise<CapsuleActionResponse>((_resolve, reject) => {
            failPause = reject;
          }),
    );
    const fetchCapsuleDetailImpl = vi.fn().mockResolvedValue(progressDetail());

    render(
      <CapsuleActions
        {...defaultProps({ fetchCapsuleDetailImpl, refreshCapsuleImpl, cancelIndexingImpl })}
      />,
    );

    await openRefresh(user);
    await user.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: /^refresh$/i }),
    );
    await user.click(await screen.findByRole("button", { name: /^pause$/i }));
    await act(async () =>
      failRefresh?.(new ApiError("LOCAL_KNOWLEDGE_CONFLICT", "Capsule refresh failed.", 409)),
    );
    if (pauseAnswer === "refuse") {
      await act(async () => failPause?.(new Error("not accepted")));
    }

    expect(screen.getByRole("alert", { name: "Processing failed" })).toHaveTextContent(
      "Capsule refresh failed.",
    );
    expect(screen.queryByRole("alert", { name: "Could not pause processing" })).toBeNull();
    expect(screen.queryByTestId("pod-run")).not.toBeInTheDocument();
    expect(diagnostic).toHaveBeenCalledWith(
      "Knowledge Pod maintenance run failed.",
      expect.objectContaining({ correlationId: expect.any(String) }),
    );
    resetClientDiagnosticWriter();
  });

  it("keeps the failure and a late pause answer of one run away from the next run", async () => {
    const user = userEvent.setup();
    let failRefresh: ((error: Error) => void) | undefined;
    const refreshCapsuleImpl = vi.fn(
      () =>
        new Promise<CapsuleActionResponse>((_resolve, reject) => {
          failRefresh = reject;
        }),
    );
    let failPause: ((error: Error) => void) | undefined;
    const cancelIndexingImpl = vi.fn(
      () =>
        new Promise<CapsuleActionResponse>((_resolve, reject) => {
          failPause = reject;
        }),
    );
    const fetchCapsuleDetailImpl = vi.fn().mockResolvedValue(progressDetail());
    const props = defaultProps({ fetchCapsuleDetailImpl, refreshCapsuleImpl, cancelIndexingImpl });
    const { rerender } = render(<CapsuleActions {...props} />);

    await openRefresh(user);
    await user.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: /^refresh$/i }),
    );
    await user.click(await screen.findByRole("button", { name: /^pause$/i }));
    const previousPause = failPause;
    failRefresh?.(new Error("Capsule refresh failed."));
    await waitFor(() => {
      expect(screen.queryByTestId("pod-run")).not.toBeInTheDocument();
    });
    expect(screen.getByRole("alert", { name: "Processing failed" })).toBeVisible();

    rerender(<CapsuleActions {...props} lifecycleState="indexing" />);
    expect(await screen.findByTestId("pod-run")).toBeVisible();
    await user.click(screen.getByRole("button", { name: /^pause$/i }));
    expect(cancelIndexingImpl).toHaveBeenCalledTimes(2);
    await act(async () => previousPause?.(new Error("not accepted")));

    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: /pausing/i })).toHaveAttribute("aria-busy", "true");
  });

  it("shows a failed maintenance run as an error on the page and records it", async () => {
    const user = userEvent.setup();
    const diagnostic = vi.fn<ClientDiagnosticWriter>();
    setClientDiagnosticWriter(diagnostic);
    const refreshCapsuleImpl = vi.fn().mockRejectedValue(new Error("Capsule refresh failed."));

    render(<CapsuleActions {...defaultProps({ refreshCapsuleImpl })} />);

    await openRefresh(user);
    await user.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: /^refresh$/i }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("Capsule refresh failed.");
    expect(diagnostic).toHaveBeenCalledWith(
      "Knowledge Pod maintenance run failed.",
      expect.objectContaining({ correlationId: expect.any(String) }),
    );
    resetClientDiagnosticWriter();
  });

  it("refresh confirm button is enabled without typing a name", async () => {
    const user = userEvent.setup();
    render(<CapsuleActions {...defaultProps()} />);

    await openRefresh(user);

    const dialog = screen.getByRole("dialog");
    const confirmBtn = within(dialog).getByRole("button", { name: /refresh/i });
    expect(confirmBtn).not.toBeDisabled();
  });
});

// ---------------------------------------------------------------------------
// Repair action
// ---------------------------------------------------------------------------

describe("CapsuleActions — repair action", () => {
  it("calls repairCapsuleImpl when confirmed", async () => {
    const user = userEvent.setup();
    const repairCapsuleImpl = vi.fn().mockImplementation(() => okAction(DEFAULT_ID));
    const onActionComplete = vi.fn();
    render(<CapsuleActions {...defaultProps({ repairCapsuleImpl, onActionComplete })} />);

    await openMaintenance(user);
    await user.click(
      screen.getByRole("button", { name: /repair failed files for Knowledge Pod/i }),
    );

    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: /repair/i }));

    await waitFor(() => {
      expect(repairCapsuleImpl).toHaveBeenCalledWith(DEFAULT_ID);
    });
    expect(onActionComplete).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// Full re-embed action
// ---------------------------------------------------------------------------

describe("CapsuleActions — full re-embed action", () => {
  it("keeps the full re-embed button visible and marks it recommended when vectors are incompatible", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<CapsuleActions {...defaultProps()} />);
    await openMaintenance(user);
    expect(screen.getByRole("button", { name: /full re-embed current model/i })).toHaveAttribute(
      "data-recommended",
      "false",
    );

    rerender(<CapsuleActions {...defaultProps({ vectorCompatible: false })} />);
    expect(screen.getByRole("button", { name: /full re-embed current model/i })).toHaveAttribute(
      "data-recommended",
      "true",
    );
  });

  it("calls reembedCapsuleImpl when confirmed", async () => {
    const user = userEvent.setup();
    const reembedCapsuleImpl = vi.fn().mockImplementation(() => okAction(DEFAULT_ID));
    const onActionComplete = vi.fn();
    render(
      <CapsuleActions
        {...defaultProps({ reembedCapsuleImpl, onActionComplete, vectorCompatible: false })}
      />,
    );

    await openMaintenance(user);
    await user.click(screen.getByRole("button", { name: /full re-embed current model/i }));

    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: /re-embed/i }));

    await waitFor(() => {
      expect(reembedCapsuleImpl).toHaveBeenCalledWith(DEFAULT_ID);
    });
    expect(onActionComplete).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// Full rebuild action
// ---------------------------------------------------------------------------

describe("CapsuleActions — ready Pod reindex access", () => {
  // A ready pod is processed again through ⋯ Process changes (and Technical details › Maintenance);
  // Process now is the next step only while the pod is not ready (spec #reachable).
  it("keeps processing a ready pod again reachable through Process changes", async () => {
    const user = userEvent.setup();
    const refreshCapsuleImpl = vi.fn().mockImplementation(() => okAction(DEFAULT_ID));
    render(<CapsuleActions {...defaultProps({ lifecycleState: "ready", refreshCapsuleImpl })} />);
    expect(screen.queryByRole("button", { name: "Process now: this Knowledge Pod" })).toBeNull();
    await openRefresh(user);
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: /refresh/i }));
    await waitFor(() => expect(refreshCapsuleImpl).toHaveBeenCalledExactlyOnceWith(DEFAULT_ID));
  });

  it("offers Process now while a pod with documents is not ready", async () => {
    const user = userEvent.setup();
    const startIndexingImpl = vi.fn().mockImplementation(() => okAction(DEFAULT_ID));
    render(<CapsuleActions {...defaultProps({ lifecycleState: "stale", startIndexingImpl })} />);
    await user.click(screen.getByRole("button", { name: "Process now: this Knowledge Pod" }));
    await waitFor(() => expect(startIndexingImpl).toHaveBeenCalledExactlyOnceWith(DEFAULT_ID));
  });

  it("does not offer indexing without an attached source", () => {
    render(<CapsuleActions {...defaultProps({ lifecycleState: "ready", sourceCount: 0 })} />);
    expect(screen.queryByRole("button", { name: "Process now: this Knowledge Pod" })).toBeNull();
  });
});

describe("CapsuleActions — full rebuild action", () => {
  it("shows a calm Sync hint when a stale rebuild view is refused", async () => {
    const user = userEvent.setup();
    const diagnostic = vi.fn<ClientDiagnosticWriter>();
    setClientDiagnosticWriter(diagnostic);
    const message = "Use Sync to update this Knowledge Pod from its connection.";
    const rebuildCapsuleImpl = vi
      .fn()
      .mockRejectedValue(new ApiError("connector-sync-required", message, 409));
    render(<CapsuleActions {...defaultProps({ rebuildCapsuleImpl })} />);

    await openMaintenance(user);
    await user.click(
      screen.getByRole("button", { name: /full rebuild \/ rechunk: Knowledge Pod/i }),
    );
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: /rebuild/i }));

    const notice = await screen.findByText(message);
    expect(notice.closest("section")).toHaveAttribute("data-tone", "info");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(diagnostic).not.toHaveBeenCalledWith(
      "Knowledge Pod maintenance run failed.",
      expect.anything(),
    );
    resetClientDiagnosticWriter();
  });

  it("calls rebuildCapsuleImpl when confirmed", async () => {
    const user = userEvent.setup();
    const rebuildCapsuleImpl = vi.fn().mockImplementation(() => okAction(DEFAULT_ID));
    const onActionComplete = vi.fn();
    render(<CapsuleActions {...defaultProps({ rebuildCapsuleImpl, onActionComplete })} />);

    await openMaintenance(user);
    await user.click(
      screen.getByRole("button", { name: /full rebuild \/ rechunk: Knowledge Pod/i }),
    );

    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: /rebuild/i }));

    await waitFor(() => {
      expect(rebuildCapsuleImpl).toHaveBeenCalledWith(DEFAULT_ID);
    });
    expect(onActionComplete).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// Keyboard focus trap
// ---------------------------------------------------------------------------

describe("CapsuleActions — focus trap", () => {
  it("Tab cycles focus within the delete modal", async () => {
    const user = userEvent.setup();
    render(<CapsuleActions {...defaultProps()} />);

    await openMaintenance(user);
    await user.click(screen.getByRole("button", { name: /delete Knowledge Pod/i }));

    const dialog = screen.getByRole("alertdialog");
    // Focus should be inside dialog after opening
    const focusables = Array.from(
      dialog.querySelectorAll<HTMLElement>("button:not([disabled]),input:not([disabled])"),
    );
    expect(focusables.length).toBeGreaterThanOrEqual(2);

    // Tab through all focusable elements — no focus should escape to document.body
    for (let i = 0; i < focusables.length + 1; i++) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
  });

  it("Shift+Tab cycles backwards within the refresh modal", async () => {
    const user = userEvent.setup();
    render(<CapsuleActions {...defaultProps()} />);

    await openRefresh(user);

    const dialog = screen.getByRole("dialog");
    const focusables = Array.from(
      dialog.querySelectorAll<HTMLElement>("button:not([disabled]),input:not([disabled])"),
    );
    expect(focusables.length).toBeGreaterThanOrEqual(2);

    // Shift+Tab from first focusable should wrap to last
    for (let i = 0; i < focusables.length + 1; i++) {
      await user.tab({ shift: true });
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Accessibility
// ---------------------------------------------------------------------------

describe("CapsuleActions — a11y", () => {
  it("jest-axe: action buttons (no modal) have no violations", async () => {
    const { container } = render(<CapsuleActions {...defaultProps()} />);
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });

  it("jest-axe: delete confirmation has no violations", async () => {
    const user = userEvent.setup();
    const { container } = render(<CapsuleActions {...defaultProps()} />);

    await openMaintenance(user);
    await user.click(screen.getByRole("button", { name: /delete Knowledge Pod/i }));
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();

    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });

  it("jest-axe: refresh modal has no violations", async () => {
    const user = userEvent.setup();
    const { container } = render(<CapsuleActions {...defaultProps()} />);

    await openRefresh(user);
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });

  it("jest-axe: repair modal has no violations", async () => {
    const user = userEvent.setup();
    const { container } = render(<CapsuleActions {...defaultProps()} />);

    await openMaintenance(user);
    await user.click(
      screen.getByRole("button", { name: /repair failed files for Knowledge Pod/i }),
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });
});

// ---------------------------------------------------------------------------
// Processing starts by itself after documents are added (spec #create)
// ---------------------------------------------------------------------------

async function addOneFolder(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  mockPickWithNativeDialog.mockResolvedValueOnce({ kind: "picked", paths: ["/docs/manuals"] });
  const add = await screen.findByRole("button", { name: "Add documents" });
  await waitFor(() => expect(add).toBeEnabled());
  await user.click(add);
  await user.click(screen.getByRole("menuitem", { name: "Folder…" }));
}

describe("CapsuleActions — adding documents", () => {
  it("starts processing by itself after a successful add and shows Pause", async () => {
    const user = userEvent.setup();
    const startIndexingImpl = vi.fn().mockImplementation(() => okAction(DEFAULT_ID));
    const connectCapsuleSourceImpl = vi.fn().mockResolvedValue(connectedCapsuleResponse());
    render(
      <CapsuleActions
        {...defaultProps({
          sourceCount: 0,
          lifecycleState: "draft",
          startIndexingImpl,
          connectCapsuleSourceImpl,
          pollIntervalMs: 25,
        })}
      />,
    );

    await addOneFolder(user);

    await waitFor(() => expect(startIndexingImpl).toHaveBeenCalledExactlyOnceWith(DEFAULT_ID));
    expect(connectCapsuleSourceImpl).toHaveBeenCalledWith(DEFAULT_ID, {
      kind: "folder",
      rootPath: "/docs/manuals",
      recursive: true,
    });
    expect(screen.getByText("Added manuals.")).toHaveAttribute("role", "status");
    expect(await screen.findByRole("button", { name: /pause/i })).toBeEnabled();
  });

  it("starts nothing without a search model and shows the calm hint with one action", async () => {
    const user = userEvent.setup();
    const startIndexingImpl = vi.fn().mockImplementation(() => okAction(DEFAULT_ID));
    const onOpenModelSettings = vi.fn();
    render(
      <CapsuleActions
        {...defaultProps({
          sourceCount: 0,
          lifecycleState: "draft",
          startIndexingImpl,
          searchModelAvailable: false,
          onOpenModelSettings,
        })}
      />,
    );

    await addOneFolder(user);

    const hint = await screen.findByText(
      translateLocalKnowledge("en", "localKnowledge.searchModel.title"),
    );
    expect(hint).toBeVisible();
    // A setup state is a calm hint, never an alert or a coloured error block.
    expect(hint.closest("[role='alert']")).toBeNull();
    expect(startIndexingImpl).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Process now: this Knowledge Pod" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Open Settings › Models" }));
    expect(onOpenModelSettings).toHaveBeenCalledOnce();
  });

  it("pauses a running run through the existing cancel API", async () => {
    const user = userEvent.setup();
    const cancelIndexingImpl = vi.fn().mockResolvedValue({ ok: true });
    render(
      <CapsuleActions
        {...defaultProps({ lifecycleState: "indexing", cancelIndexingImpl, pollIntervalMs: 25 })}
      />,
    );

    await user.click(await screen.findByRole("button", { name: /pause/i }));

    await waitFor(() => expect(cancelIndexingImpl).toHaveBeenCalledExactlyOnceWith(DEFAULT_ID));
  });

  it("says that pausing did not work and keeps the run on screen", async () => {
    const user = userEvent.setup();
    const cancelIndexingImpl = vi.fn().mockRejectedValue(new Error("not accepted"));
    render(
      <CapsuleActions
        {...defaultProps({ lifecycleState: "indexing", cancelIndexingImpl, pollIntervalMs: 25 })}
      />,
    );

    await user.click(await screen.findByRole("button", { name: /pause/i }));

    expect(await screen.findByRole("alert", { name: "Could not pause processing" })).toBeVisible();
    expect(screen.queryByRole("alert", { name: "Processing failed" })).toBeNull();
    expect(screen.getByRole("button", { name: /pause/i })).toBeEnabled();
  });
});

// ---------------------------------------------------------------------------
// Header: Use in chat, quiet Delete through the shared dialog, ⋯ for the rest
// ---------------------------------------------------------------------------

describe("CapsuleActions — header actions", () => {
  it("deletes from the header through the shared delete dialog", async () => {
    const user = userEvent.setup();
    const deleteCapsuleImpl = vi.fn().mockImplementation(() => okAction(DEFAULT_ID));
    const onDeleted = vi.fn();
    render(<CapsuleActions {...defaultProps({ deleteCapsuleImpl, onDeleted })} />);

    await user.click(screen.getByRole("button", { name: `Delete Knowledge Pod ${DEFAULT_NAME}` }));
    const dialog = screen.getByRole("alertdialog", { name: /delete/i });
    // The shared dialog: asked once, no typed name.
    expect(within(dialog).queryByRole("textbox")).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: /^delete pod$/i }));

    await waitFor(() => expect(deleteCapsuleImpl).toHaveBeenCalledExactlyOnceWith(DEFAULT_ID));
    expect(onDeleted).toHaveBeenCalledOnce();
  });

  it("offers Use in chat only once the pod has documents", () => {
    const { rerender } = render(<CapsuleActions {...defaultProps({ sourceCount: 0 })} />);
    expect(screen.queryByRole("button", { name: `Use in chat: ${DEFAULT_NAME}` })).toBeNull();
    rerender(<CapsuleActions {...defaultProps({ sourceCount: 1 })} />);
    expect(screen.getByRole("button", { name: `Use in chat: ${DEFAULT_NAME}` })).toBeEnabled();
  });

  it("hands its parts to a layout, so the pod page can place them", () => {
    const layout = vi.fn((_parts: CapsuleActionsParts): null => null);
    render(<CapsuleActions {...defaultProps({ layout })} />);
    const parts = layout.mock.calls.at(-1)?.[0] ?? {};
    expect(Object.keys(parts).sort()).toEqual([
      "actionDisabled",
      "dialogs",
      "documents",
      "headerActions",
      "liveDetail",
      "maintenance",
      "nextStepRef",
      "requestAction",
      "run",
    ]);
  });
});

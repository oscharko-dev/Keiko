// Issue #198 — unit tests for CapsuleActions component.
// Covers: confirmation modal opens, typed-name gate for delete, focus trap,
// all three actions call the correct injectable impl, and jest-axe on every state.

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CapsuleActions } from "./capsule-actions";
import type { CapsuleActionsProps } from "./capsule-actions";
import { LOCAL_KNOWLEDGE_FILE_FILTERS } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-file-selection";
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

async function openMaintenance(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByText("Maintenance and deletion"));
}

// ---------------------------------------------------------------------------
// Connect source
// ---------------------------------------------------------------------------

describe("CapsuleActions — connect source", () => {
  it("clears a previous pod's source selection when the destination pod changes", async () => {
    const user = userEvent.setup();
    const props = defaultProps();
    const { rerender } = render(<CapsuleActions {...props} />);
    await user.type(screen.getByLabelText(/source path/i), "/documents/first-pod");
    rerender(
      <CapsuleActions
        {...props}
        capsuleId={makeCapsuleId("second")}
        capsuleDisplayName="Second pod"
      />,
    );
    expect(screen.getByLabelText(/source path/i)).toHaveValue("");
    expect(screen.getByRole("button", { name: /^connect$/i })).toBeDisabled();
  });

  it("connects a folder scope by default", async () => {
    const user = userEvent.setup();
    const connectCapsuleSourceImpl = vi.fn().mockResolvedValue(connectedCapsuleResponse());
    const onActionComplete = vi.fn();
    render(<CapsuleActions {...defaultProps({ connectCapsuleSourceImpl, onActionComplete })} />);

    await user.type(screen.getByLabelText(/source path/i), "/docs/manuals");
    await user.click(screen.getByRole("button", { name: /^connect$/i }));

    await waitFor(() => {
      expect(connectCapsuleSourceImpl).toHaveBeenCalledWith(DEFAULT_ID, {
        kind: "folder",
        rootPath: "/docs/manuals",
        recursive: true,
      });
    });
    expect(onActionComplete).toHaveBeenCalledOnce();
  });

  it("asks once with the file count before adding a broad folder, and keeps the form until then", async () => {
    const user = userEvent.setup();
    const connectCapsuleSourceImpl = vi
      .fn()
      .mockResolvedValueOnce({
        confirmationRequired: { reason: "file-count", fileCount: 500, capped: true },
      })
      .mockResolvedValueOnce(connectedCapsuleResponse());
    const onActionComplete = vi.fn();
    render(<CapsuleActions {...defaultProps({ connectCapsuleSourceImpl, onActionComplete })} />);

    await user.type(screen.getByLabelText(/source path/i), "/docs/archive");
    await user.click(screen.getByRole("button", { name: /^connect$/i }));

    const question = await screen.findByRole("region", {
      name: "“archive” holds a great many files",
    });
    expect(question).toHaveTextContent("more than 500 files");
    expect(onActionComplete).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/source path/i)).toHaveValue("/docs/archive");
    expect(within(question).getByRole("button", { name: "Cancel" })).toHaveFocus();

    await user.click(within(question).getByRole("button", { name: "Add this folder" }));

    await waitFor(() => expect(onActionComplete).toHaveBeenCalledOnce());
    expect(connectCapsuleSourceImpl).toHaveBeenLastCalledWith(
      DEFAULT_ID,
      { kind: "folder", rootPath: "/docs/archive", recursive: true },
      undefined,
      { confirmBroadFolder: true },
    );
  });

  it("drops the question once the path changes, so it never adds a folder it did not count", async () => {
    const user = userEvent.setup();
    const connectCapsuleSourceImpl = vi.fn().mockResolvedValue({
      confirmationRequired: { reason: "location", fileCount: 12, capped: false },
    });
    render(<CapsuleActions {...defaultProps({ connectCapsuleSourceImpl })} />);

    await user.type(screen.getByLabelText(/source path/i), "/Users/ada/Desktop");
    await user.click(screen.getByRole("button", { name: /^connect$/i }));
    await screen.findByRole("region", { name: "“Desktop” is a whole user or drive folder" });

    await user.type(screen.getByLabelText(/source path/i), "/Kunde");
    expect(
      screen.queryByRole("region", { name: /whole user or drive folder/i }),
    ).not.toBeInTheDocument();
    expect(connectCapsuleSourceImpl).toHaveBeenCalledOnce();
  });

  it("sends an optional explicit source display name", async () => {
    const user = userEvent.setup();
    const connectCapsuleSourceImpl = vi.fn().mockResolvedValue(connectedCapsuleResponse());
    render(<CapsuleActions {...defaultProps({ connectCapsuleSourceImpl })} />);

    await user.type(screen.getByLabelText(/source path/i), "/docs/manuals");
    await user.type(
      screen.getByLabelText(/display name \(optional\)/i),
      "Engineering Manuals{enter}",
    );

    await waitFor(() => {
      expect(connectCapsuleSourceImpl).toHaveBeenCalledWith(
        DEFAULT_ID,
        {
          kind: "folder",
          rootPath: "/docs/manuals",
          recursive: true,
        },
        "Engineering Manuals",
      );
    });
  });

  it("builds a file-list source when relative document paths are provided", async () => {
    const user = userEvent.setup();
    const connectCapsuleSourceImpl = vi.fn().mockResolvedValue(connectedCapsuleResponse());
    render(<CapsuleActions {...defaultProps({ connectCapsuleSourceImpl })} />);

    await user.click(screen.getByText("Index only specific documents"));
    await user.type(screen.getByLabelText(/source path/i), "/repo");
    await user.type(
      screen.getByLabelText(/relative document paths/i),
      "src/app.ts{enter}README.md{enter}src/app.ts",
    );
    await user.click(screen.getByRole("button", { name: /^connect$/i }));

    await waitFor(() => {
      expect(connectCapsuleSourceImpl).toHaveBeenCalledWith(DEFAULT_ID, {
        kind: "files",
        rootPath: "/repo",
        files: ["src/app.ts", "README.md"],
      });
    });
  });

  it("lets the user browse a folder natively instead of typing the path manually", async () => {
    const user = userEvent.setup();
    const connectCapsuleSourceImpl = vi.fn().mockResolvedValue(connectedCapsuleResponse());
    mockPickWithNativeDialog.mockResolvedValueOnce({ kind: "picked", paths: ["/repo/docs"] });

    render(<CapsuleActions {...defaultProps({ connectCapsuleSourceImpl })} />);

    const browse = screen.getByRole("button", { name: /^select folder$/i });
    await waitFor(() => expect(browse).not.toBeDisabled());
    await user.click(browse);

    await waitFor(() =>
      expect(mockPickWithNativeDialog).toHaveBeenCalledWith({
        mode: "open-directory",
        title: "Choose a folder for this Knowledge Pod",
      }),
    );
    expect(screen.getByLabelText(/source path/i)).toHaveValue("/repo/docs");
    await user.click(screen.getByRole("button", { name: /^connect$/i }));

    await waitFor(() => {
      expect(connectCapsuleSourceImpl).toHaveBeenCalledWith(DEFAULT_ID, {
        kind: "folder",
        rootPath: "/repo/docs",
        recursive: true,
      });
    });
  });

  it("folds natively picked files into a shared root and relative file list", async () => {
    const user = userEvent.setup();
    const connectCapsuleSourceImpl = vi.fn().mockResolvedValue(connectedCapsuleResponse());
    mockPickWithNativeDialog.mockResolvedValueOnce({
      kind: "picked",
      paths: ["/repo/README.md", "/repo/CHANGELOG.md"],
    });

    render(<CapsuleActions {...defaultProps({ connectCapsuleSourceImpl })} />);

    const browse = screen.getByRole("button", { name: /^select documents$/i });
    await waitFor(() => expect(browse).not.toBeDisabled());
    await user.click(browse);

    await waitFor(() =>
      expect(mockPickWithNativeDialog).toHaveBeenCalledWith({
        mode: "open-files",
        title: "Choose documents for this Knowledge Pod",
        filters: NATIVE_DOCUMENT_FILTERS,
      }),
    );
    expect(screen.getByLabelText(/source path/i)).toHaveValue("/repo");
    expect(screen.getByLabelText(/relative document paths/i)).toHaveValue(
      "README.md\nCHANGELOG.md",
    );
    await user.click(screen.getByRole("button", { name: /^connect$/i }));

    await waitFor(() => {
      expect(connectCapsuleSourceImpl).toHaveBeenCalledWith(DEFAULT_ID, {
        kind: "files",
        rootPath: "/repo",
        files: ["README.md", "CHANGELOG.md"],
      });
    });
  });

  it("retains the valid picked subset and shows the localized partial-selection notice on a mixed pick (#2906 round 3)", async () => {
    // Component-level regression for a mixed native pick (rejectedCount > 0): the transport-only
    // count test (native-file-dialog.test.ts) proves rejectedCount is computed correctly, but not
    // that this UI wiring surfaces it, or that it keeps the valid subset instead of discarding it.
    const user = userEvent.setup();
    const connectCapsuleSourceImpl = vi.fn().mockResolvedValue(connectedCapsuleResponse());
    mockPickWithNativeDialog.mockResolvedValueOnce({
      kind: "picked",
      paths: ["/repo/README.md", "/repo/CHANGELOG.md"],
      rejectedCount: 1,
    });

    render(<CapsuleActions {...defaultProps({ connectCapsuleSourceImpl })} />);

    const browse = screen.getByRole("button", { name: /^select documents$/i });
    await waitFor(() => expect(browse).not.toBeDisabled());
    await user.click(browse);

    // The valid subset is retained, not discarded, alongside the notice.
    await waitFor(() => {
      expect(screen.getByLabelText(/source path/i)).toHaveValue("/repo");
    });
    expect(screen.getByLabelText(/relative document paths/i)).toHaveValue(
      "README.md\nCHANGELOG.md",
    );
    // Real singular grammar for rejectedCount === 1 (#2906 round 3): not "1 selected item(s) ...
    // were skipped".
    expect(screen.getByRole("alert")).toHaveTextContent(
      "1 selected item could not be added and was skipped.",
    );

    await user.click(screen.getByRole("button", { name: /^connect$/i }));
    await waitFor(() => {
      expect(connectCapsuleSourceImpl).toHaveBeenCalledWith(DEFAULT_ID, {
        kind: "files",
        rootPath: "/repo",
        files: ["README.md", "CHANGELOG.md"],
      });
    });
  });

  it("uses the picked file's parent folder as the shared root for the files scope", async () => {
    const user = userEvent.setup();
    const connectCapsuleSourceImpl = vi.fn().mockResolvedValue(connectedCapsuleResponse());
    mockPickWithNativeDialog.mockResolvedValueOnce({
      kind: "picked",
      paths: ["/home/user/Desktop/Inside Agentic AI.pdf"],
    });

    render(<CapsuleActions {...defaultProps({ connectCapsuleSourceImpl })} />);

    const browse = screen.getByRole("button", { name: /^select documents$/i });
    await waitFor(() => expect(browse).not.toBeDisabled());
    await user.click(browse);

    await waitFor(() =>
      expect(screen.getByLabelText(/source path/i)).toHaveValue("/home/user/Desktop"),
    );
    expect(screen.getByLabelText(/relative document paths/i)).toHaveValue("Inside Agentic AI.pdf");
    await user.click(screen.getByRole("button", { name: /^connect$/i }));

    await waitFor(() => {
      expect(connectCapsuleSourceImpl).toHaveBeenCalledWith(DEFAULT_ID, {
        kind: "files",
        rootPath: "/home/user/Desktop",
        files: ["Inside Agentic AI.pdf"],
      });
    });
  });

  it("shows the local knowledge limits next to the connect form", () => {
    render(<CapsuleActions {...defaultProps()} />);
    expect(screen.getByText(/Maximum single file size: 1\.0 GB/i)).toBeInTheDocument();
  });

  it("surfaces a calm message when the native dialog fails and keeps manual entry usable", async () => {
    const user = userEvent.setup();
    mockPickWithNativeDialog.mockResolvedValueOnce({ kind: "busy" });

    render(<CapsuleActions {...defaultProps()} />);

    const browse = screen.getByRole("button", { name: /^select folder$/i });
    await waitFor(() => expect(browse).not.toBeDisabled());
    await user.click(browse);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "A native dialog is already open. Close it first.",
    );
    const manualInput = screen.getByLabelText(/source path/i);
    await user.type(manualInput, "/manual/path");
    expect(manualInput).toHaveValue("/manual/path");
  });
});

// ---------------------------------------------------------------------------
// Connect source — repository mode (Epic #2556 Target Outcome 2)
// ---------------------------------------------------------------------------

describe("CapsuleActions — connect source as a repository", () => {
  it("connects a repository scope when repository mode is enabled", async () => {
    const user = userEvent.setup();
    const connectCapsuleSourceImpl = vi.fn().mockResolvedValue(connectedCapsuleResponse());
    const onActionComplete = vi.fn();
    render(<CapsuleActions {...defaultProps({ connectCapsuleSourceImpl, onActionComplete })} />);

    await user.type(screen.getByLabelText(/source path/i), "/repo/keiko");
    await user.click(screen.getByRole("checkbox", { name: /connect as a code repository/i }));
    await user.click(screen.getByRole("button", { name: /^connect$/i }));

    await waitFor(() => {
      expect(connectCapsuleSourceImpl).toHaveBeenCalledWith(DEFAULT_ID, {
        kind: "repository",
        repositoryRoot: "/repo/keiko",
      });
    });
    expect(onActionComplete).toHaveBeenCalledOnce();
  });

  it("shows a repository summary instead of the folder/document summary", async () => {
    const user = userEvent.setup();
    render(<CapsuleActions {...defaultProps()} />);

    await user.type(screen.getByLabelText(/source path/i), "/repo/keiko");
    expect(screen.getByText("Selected source: /repo/keiko")).toBeInTheDocument();

    await user.click(screen.getByRole("checkbox", { name: /connect as a code repository/i }));
    expect(screen.getByText("Selected repository: /repo/keiko")).toBeInTheDocument();
    expect(screen.queryByText("Selected source: /repo/keiko")).toBeNull();
  });

  it("disables specific-file selection while repository mode is enabled", async () => {
    const user = userEvent.setup();
    render(<CapsuleActions {...defaultProps()} />);

    const nativeDocumentsButton = screen.getByRole("button", { name: /^select documents$/i });
    await waitFor(() => expect(nativeDocumentsButton).not.toBeDisabled());

    await user.click(screen.getByRole("checkbox", { name: /connect as a code repository/i }));

    expect(nativeDocumentsButton).toBeDisabled();
    const specificFilesSummary = screen
      .getByText("Index only specific documents")
      .closest("summary");
    expect(specificFilesSummary).toHaveAttribute("aria-disabled", "true");
    expect(
      screen.getByText(
        "Specific-file selection is unavailable in repository mode. The whole repository is connected as one code source.",
      ),
    ).toBeInTheDocument();
  });

  it("clears a pending specific-file selection when repository mode is enabled", async () => {
    const user = userEvent.setup();
    render(<CapsuleActions {...defaultProps()} />);

    await user.click(screen.getByText("Index only specific documents"));
    const filesTextarea = screen.getByLabelText(/relative document paths/i);
    await user.type(filesTextarea, "src/app.ts");
    expect(filesTextarea).toHaveValue("src/app.ts");

    await user.click(screen.getByRole("checkbox", { name: /connect as a code repository/i }));

    // The disclosure stays in the DOM (so a `details` re-open never needs to remount it) but is
    // collapsed, disabled, and cleared -- it no longer contributes to the connected scope.
    expect(filesTextarea).toHaveValue("");
    expect(filesTextarea).toBeDisabled();
    expect(filesTextarea).not.toBeVisible();
  });

  it("connects the ordinary folder scope, byte-identical, when repository mode stays off", async () => {
    const user = userEvent.setup();
    const connectCapsuleSourceImpl = vi.fn().mockResolvedValue(connectedCapsuleResponse());
    render(<CapsuleActions {...defaultProps({ connectCapsuleSourceImpl })} />);

    expect(
      screen.getByRole("checkbox", { name: /connect as a code repository/i }),
    ).not.toBeChecked();

    await user.type(screen.getByLabelText(/source path/i), "/docs/manuals");
    await user.click(screen.getByRole("button", { name: /^connect$/i }));

    await waitFor(() => {
      expect(connectCapsuleSourceImpl).toHaveBeenCalledWith(DEFAULT_ID, {
        kind: "folder",
        rootPath: "/docs/manuals",
        recursive: true,
      });
    });
  });

  it("jest-axe: connect form with repository mode enabled has no violations", async () => {
    const user = userEvent.setup();
    const { container } = render(<CapsuleActions {...defaultProps()} />);

    await user.type(screen.getByLabelText(/source path/i), "/repo/keiko");
    await user.click(screen.getByRole("checkbox", { name: /connect as a code repository/i }));

    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });
});

// ---------------------------------------------------------------------------
// Modal open / close
// ---------------------------------------------------------------------------

describe("CapsuleActions — modal open and close", () => {
  it("opens the delete modal when Delete is clicked", async () => {
    const user = userEvent.setup();
    render(<CapsuleActions {...defaultProps()} />);

    await openMaintenance(user);
    await user.click(screen.getByRole("button", { name: /delete Knowledge Pod/i }));

    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText(/delete Knowledge Pod/i)).toBeInTheDocument();
  });

  it("opens the refresh modal when Refresh changed files is clicked", async () => {
    const user = userEvent.setup();
    render(<CapsuleActions {...defaultProps()} />);

    await openMaintenance(user);
    await user.click(
      screen.getByRole("button", { name: /refresh changed files for Knowledge Pod/i }),
    );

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
    await user.click(screen.getByRole("button", { name: /full rebuild Knowledge Pod/i }));

    const dialog = screen.getByRole("dialog");
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByText(/full rebuild \/ rechunk/i)).toBeInTheDocument();
  });

  it("closes the modal when Cancel is clicked", async () => {
    const user = userEvent.setup();
    render(<CapsuleActions {...defaultProps()} />);

    await openMaintenance(user);
    await user.click(screen.getByRole("button", { name: /delete Knowledge Pod/i }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /cancel/i }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes the modal when Escape is pressed", async () => {
    const user = userEvent.setup();
    render(<CapsuleActions {...defaultProps()} />);

    await openMaintenance(user);
    await user.click(screen.getByRole("button", { name: /delete Knowledge Pod/i }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Delete — typed-name confirmation gate
// ---------------------------------------------------------------------------

describe("CapsuleActions — delete typed-name confirmation", () => {
  it("confirm button is disabled until the pod name is typed exactly", async () => {
    const user = userEvent.setup();
    render(<CapsuleActions {...defaultProps()} />);

    await openMaintenance(user);
    await user.click(screen.getByRole("button", { name: /delete Knowledge Pod/i }));

    const dialog = screen.getByRole("dialog");
    const confirmBtn = within(dialog).getByRole("button", { name: /delete/i });

    // Starts disabled
    expect(confirmBtn).toBeDisabled();

    // Partial match — still disabled
    await user.type(within(dialog).getByRole("textbox"), "My Knowledge");
    expect(confirmBtn).toBeDisabled();

    // Clear and type wrong case — still disabled
    await user.clear(within(dialog).getByRole("textbox"));
    await user.type(within(dialog).getByRole("textbox"), "my knowledge base");
    expect(confirmBtn).toBeDisabled();

    // Exact match — enabled
    await user.clear(within(dialog).getByRole("textbox"));
    await user.type(within(dialog).getByRole("textbox"), DEFAULT_NAME);
    expect(confirmBtn).not.toBeDisabled();
  });

  it("calls deleteCapsuleImpl with the correct ID when confirmed", async () => {
    const user = userEvent.setup();
    const deleteCapsuleImpl = vi.fn().mockImplementation(() => okAction(DEFAULT_ID));
    const onActionComplete = vi.fn();
    render(<CapsuleActions {...defaultProps({ deleteCapsuleImpl, onActionComplete })} />);

    await openMaintenance(user);
    await user.click(screen.getByRole("button", { name: /delete Knowledge Pod/i }));

    const dialog = screen.getByRole("dialog");
    await user.type(within(dialog).getByRole("textbox"), DEFAULT_NAME);
    await user.click(within(dialog).getByRole("button", { name: /^delete$/i }));

    await waitFor(() => {
      expect(deleteCapsuleImpl).toHaveBeenCalledWith(DEFAULT_ID);
    });
    expect(onActionComplete).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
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

    const dialog = screen.getByRole("dialog");
    await user.type(within(dialog).getByRole("textbox"), DEFAULT_NAME);
    await user.click(within(dialog).getByRole("button", { name: /^delete$/i }));

    await waitFor(() => {
      expect(onDeleted).toHaveBeenCalledWith(response);
    });
    expect(onActionComplete).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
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

    const dialog = screen.getByRole("dialog");
    await user.type(within(dialog).getByRole("textbox"), DEFAULT_NAME);
    await user.click(within(dialog).getByRole("button", { name: /^delete$/i }));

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

    const dialog = screen.getByRole("dialog");
    await user.type(within(dialog).getByRole("textbox"), DEFAULT_NAME);
    await user.click(within(dialog).getByRole("button", { name: /^delete$/i }));

    await waitFor(() => {
      expect(within(dialog).getByRole("alert")).toBeInTheDocument();
    });

    expect(within(dialog).getByRole("alert").textContent).toContain("delete failed");
    // Modal stays open
    expect(screen.getByRole("dialog")).toBeInTheDocument();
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

    await user.click(screen.getByRole("button", { name: /index this Knowledge Pod now/i }));

    // The 202 resolved long ago, yet the run is visibly active from the polled job row.
    expect(await screen.findByText("Indexing documents")).toBeInTheDocument();
    expect(screen.getByText(/Still working/i)).toBeInTheDocument();
    expect(screen.getByText("running")).toBeInTheDocument();
    expect(screen.getByText("1 / 3")).toBeInTheDocument();
    expect(screen.getByText("4 / 10")).toBeInTheDocument();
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

    await user.click(screen.getByRole("button", { name: /index this Knowledge Pod now/i }));

    // Several polls deliver only the stale row; the watch must stay busy and error-free.
    await waitFor(() => {
      expect(fetchCapsuleDetailImpl.mock.calls.length).toBeGreaterThan(2);
    });
    expect(onActionComplete).not.toHaveBeenCalled();
    expect(screen.queryByText(/Indexing failed/i)).not.toBeInTheDocument();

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

    await user.click(screen.getByRole("button", { name: /index this Knowledge Pod now/i }));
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
    expect(await screen.findByText("Indexing documents")).toBeInTheDocument();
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
    expect(await screen.findByText(/Indexing failed/i)).toBeInTheDocument();
  });

  it("calls refreshCapsuleImpl when confirmed", async () => {
    const user = userEvent.setup();
    const refreshCapsuleImpl = vi.fn().mockImplementation(() => okAction(DEFAULT_ID));
    const onActionComplete = vi.fn();
    render(<CapsuleActions {...defaultProps({ refreshCapsuleImpl, onActionComplete })} />);

    await openMaintenance(user);
    await user.click(
      screen.getByRole("button", { name: /refresh changed files for Knowledge Pod/i }),
    );

    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: /refresh/i }));

    await waitFor(() => {
      expect(refreshCapsuleImpl).toHaveBeenCalledWith(DEFAULT_ID);
    });
    expect(onActionComplete).toHaveBeenCalledOnce();
  });

  it("keeps long-running refreshes visibly active with live indexing progress", async () => {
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

    await openMaintenance(user);
    await user.click(
      screen.getByRole("button", { name: /refresh changed files for Knowledge Pod/i }),
    );

    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: /^refresh$/i }));

    expect(await within(dialog).findByText("Refreshing changed files")).toBeInTheDocument();
    expect(within(dialog).getByText(/Still working/i)).toBeInTheDocument();
    expect(within(dialog).getByText("running")).toBeInTheDocument();
    expect(within(dialog).getByText("1 / 3")).toBeInTheDocument();
    expect(within(dialog).getByText("4 / 10")).toBeInTheDocument();
    await waitFor(() => {
      expect(fetchCapsuleDetailImpl).toHaveBeenCalledWith(DEFAULT_ID);
    });

    finishRefresh?.({ ok: true, capsuleId: DEFAULT_ID });
    await waitFor(() => {
      expect(onActionComplete).toHaveBeenCalledOnce();
    });
  });

  it("refresh confirm button is enabled without typing a name", async () => {
    const user = userEvent.setup();
    render(<CapsuleActions {...defaultProps()} />);

    await openMaintenance(user);
    await user.click(
      screen.getByRole("button", { name: /refresh changed files for Knowledge Pod/i }),
    );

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
    expect(screen.getByRole("button", { name: /current embedding model/i })).toHaveAttribute(
      "data-recommended",
      "false",
    );

    rerender(<CapsuleActions {...defaultProps({ vectorCompatible: false })} />);
    expect(screen.getByRole("button", { name: /current embedding model/i })).toHaveAttribute(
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
    await user.click(screen.getByRole("button", { name: /current embedding model/i }));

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
  it("keeps the normal Index now action available in ready Pod details", async () => {
    const user = userEvent.setup();
    const startIndexingImpl = vi.fn().mockImplementation(() => okAction(DEFAULT_ID));
    render(<CapsuleActions {...defaultProps({ lifecycleState: "ready", startIndexingImpl })} />);
    await user.click(screen.getByRole("button", { name: "Index this Knowledge Pod now" }));
    await waitFor(() => expect(startIndexingImpl).toHaveBeenCalledExactlyOnceWith(DEFAULT_ID));
  });

  it("does not offer indexing without an attached source", () => {
    render(<CapsuleActions {...defaultProps({ lifecycleState: "ready", sourceCount: 0 })} />);
    expect(screen.queryByRole("button", { name: "Index this Knowledge Pod now" })).toBeNull();
  });
});

describe("CapsuleActions — full rebuild action", () => {
  it("calls rebuildCapsuleImpl when confirmed", async () => {
    const user = userEvent.setup();
    const rebuildCapsuleImpl = vi.fn().mockImplementation(() => okAction(DEFAULT_ID));
    const onActionComplete = vi.fn();
    render(<CapsuleActions {...defaultProps({ rebuildCapsuleImpl, onActionComplete })} />);

    await openMaintenance(user);
    await user.click(screen.getByRole("button", { name: /full rebuild Knowledge Pod/i }));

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

    const dialog = screen.getByRole("dialog");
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

    await openMaintenance(user);
    await user.click(
      screen.getByRole("button", { name: /refresh changed files for Knowledge Pod/i }),
    );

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

  it("jest-axe: delete modal (before name input) has no violations", async () => {
    const user = userEvent.setup();
    const { container } = render(<CapsuleActions {...defaultProps()} />);

    await openMaintenance(user);
    await user.click(screen.getByRole("button", { name: /delete Knowledge Pod/i }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });

  it("jest-axe: refresh modal has no violations", async () => {
    const user = userEvent.setup();
    const { container } = render(<CapsuleActions {...defaultProps()} />);

    await openMaintenance(user);
    await user.click(
      screen.getByRole("button", { name: /refresh changed files for Knowledge Pod/i }),
    );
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

// The pod page (design-system/knowledge-pods.html#pod): a header with the mark, name, state, Use in
// chat, a quiet Delete through the shared dialog and ⋯; the Documents step; the amber partly-read
// hint; and ONE Technical details disclosure, closed by default, that still reaches every function
// (#reachable).

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CapsuleHealth,
  KnowledgeCapsule,
  KnowledgeCapsuleId,
} from "@oscharko-dev/keiko-contracts";
import type { CapsuleDetail as CapsuleDetailData } from "@/lib/local-knowledge-api";
import { WorkspaceStorageScopeContext } from "@/app/components/desktop/hooks/workspace-storage";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { CapsuleDetail, sourceTitle } from "./capsule-detail";

afterEach(() => window.localStorage.removeItem("keiko.podTechnicalDetails"));

const connectCapsuleSourceMock = vi.fn();
const removeCapsuleSourceMock = vi.fn();

vi.mock("@/lib/local-knowledge-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/local-knowledge-api")>();
  return {
    ...actual,
    removeCapsuleSource: (
      ...args: Parameters<typeof actual.removeCapsuleSource>
    ): ReturnType<typeof actual.removeCapsuleSource> =>
      removeCapsuleSourceMock(...args) as ReturnType<typeof actual.removeCapsuleSource>,
    connectCapsuleSource: (
      ...args: Parameters<typeof actual.connectCapsuleSource>
    ): ReturnType<typeof actual.connectCapsuleSource> =>
      connectCapsuleSourceMock(...args) as ReturnType<typeof actual.connectCapsuleSource>,
  };
});

vi.mock("@/lib/native-file-dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/native-file-dialog")>();
  return {
    ...actual,
    nativeFileDialogSupported: vi.fn((): Promise<boolean> => Promise.resolve(false)),
  };
});

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }): React.ReactNode => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock("next/navigation", () => ({
  useSearchParams: (): URLSearchParams => new URLSearchParams("capsuleId=cap-test-1"),
  useRouter: (): { push: () => void; replace: () => void } => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: (): string => "/local-knowledge/capsule",
}));

const ID = "cap-test-1" as KnowledgeCapsuleId;

const CAPSULE = {
  id: ID,
  displayName: "Fresh Pod",
  tags: [],
  sourceIds: [],
  retrievalEffort: "default",
  outputMode: "snippets",
  answerGroundingPolicy: "require-citations",
  embeddingModelIdentity: {
    provider: "openai",
    modelId: "m",
    vectorDimensions: 8,
    vectorMetric: "cosine",
  },
  lifecycleState: "draft",
  storageReference: "capsules/cap-test-1",
  createdAt: 1,
  updatedAt: 1,
} as unknown as KnowledgeCapsule;

const HEALTH = {
  capsuleId: ID,
  sourceIds: [],
  lifecycleState: "draft",
  storageSizeBytes: 0,
  documentCount: 0,
  chunkCount: 0,
  vectorCount: 0,
  embeddingIdentity: CAPSULE.embeddingModelIdentity,
  vectorCompatible: true,
  embeddingCompatibility: {
    status: "compatible",
    reason: "current-model-matches-pinned",
    pinnedModelId: "m",
    pinnedProvider: "openai",
    pinnedVectorDimensions: 8,
    pinnedVectorMetric: "cosine",
    currentModelId: "m",
    currentProvider: "openai-compatible:test",
    message: "The pinned embedding model is configured for embeddings.",
  },
  failedDocuments: 0,
  skippedDocuments: 0,
  unsupportedDocuments: 0,
  unsupportedGuidanceCodes: [],
  staleReasons: [],
} as unknown as CapsuleHealth;

const EMPTY_POD: CapsuleDetailData = {
  capsule: CAPSULE,
  health: HEALTH,
  sources: [],
  parserDiagnostics: [],
  indexingJobs: [],
};

const CONNECTED_POD: CapsuleDetailData = {
  ...EMPTY_POD,
  sources: [
    {
      sourceId: "src-1",
      displayName: "Docs",
      scope: { kind: "folder", rootPath: "/tmp/docs", recursive: true },
      indexedCount: 0,
      failedCount: 0,
      skippedCount: 0,
    },
  ],
};

const PARTLY_READ: CapsuleDetailData = {
  ...CONNECTED_POD,
  capsule: { ...CAPSULE, lifecycleState: "ready" } as KnowledgeCapsule,
  health: {
    ...HEALTH,
    lifecycleState: "ready",
    documentCount: 3,
    failedDocuments: 2,
    chunkCount: 4,
    vectorCount: 4,
  } as CapsuleHealth,
};

// The central model changed while the pod was processed: the run stopped as a whole.
const MODEL_CHANGED_UNDER_RUN: CapsuleDetailData = {
  ...PARTLY_READ,
  capsule: { ...CAPSULE, lifecycleState: "error" } as KnowledgeCapsule,
  health: { ...PARTLY_READ.health, lifecycleState: "error" } as CapsuleHealth,
  sources: PARTLY_READ.sources.map((source) => ({ ...source, indexedCount: 1, failedCount: 2 })),
  indexingJobs: [
    {
      id: "job-identity",
      capsuleId: ID,
      sourceIds: ["src-1"],
      status: "failed",
      startedAt: 1,
      finishedAt: 2,
      totalDocuments: 3,
      processedDocuments: 1,
      failedDocuments: 2,
      skippedDocuments: 0,
      lastError: { code: "INCOMPATIBLE_EMBEDDING_IDENTITY", message: "server sentence" },
    },
  ] as unknown as CapsuleDetailData["indexingJobs"],
};

// The same two failed documents, but the run's last error says the search model was not reached.
const PARTLY_READ_SEARCH_MODEL: CapsuleDetailData = {
  ...PARTLY_READ,
  indexingJobs: [
    {
      id: "job-model",
      status: "running",
      startedAt: 1,
      totalDocuments: 5,
      processedDocuments: 1,
      failedDocuments: 2,
      skippedDocuments: 0,
      lastError: { code: "EMBEDDING_GATEWAY_UNAVAILABLE", message: "unreachable", transient: true },
    },
  ] as unknown as CapsuleDetailData["indexingJobs"],
};

const NO_SEARCH_MODEL: CapsuleDetailData = {
  ...CONNECTED_POD,
  health: {
    ...HEALTH,
    embeddingCompatibility: {
      ...(HEALTH.embeddingCompatibility as object),
      status: "unavailable",
      reason: "no-current-embedding-model",
    },
  } as unknown as CapsuleHealth,
};

// One large document under way: the pod answers no questions until it is processed.
const PROCESSING_ONE: CapsuleDetailData = {
  ...CONNECTED_POD,
  capsule: { ...CAPSULE, lifecycleState: "indexing" } as KnowledgeCapsule,
  health: { ...HEALTH, lifecycleState: "indexing" } as CapsuleHealth,
  indexingJobs: [
    {
      id: "job-1",
      status: "running",
      startedAt: 1,
      totalDocuments: 1,
      processedDocuments: 0,
      failedDocuments: 0,
      skippedDocuments: 0,
    },
  ] as unknown as CapsuleDetailData["indexingJobs"],
};

// Keiko closed mid-run: the job row still says running, and the server can continue it.
const INTERRUPTED_POD: CapsuleDetailData = {
  ...PROCESSING_ONE,
  health: {
    ...PROCESSING_ONE.health,
    indexingRecovery: {
      jobId: "job-1",
      state: "resumable",
      sourceCount: 1,
      processedDocuments: 0,
    },
  } as unknown as CapsuleHealth,
};

// Paused by the person with a previous document still searchable.
const PAUSED_POD: CapsuleDetailData = {
  ...CONNECTED_POD,
  capsule: { ...CAPSULE, lifecycleState: "ready" } as KnowledgeCapsule,
  health: { ...HEALTH, lifecycleState: "ready", documentCount: 1 } as CapsuleHealth,
  indexingJobs: [
    {
      id: "job-paused",
      status: "cancelled",
      startedAt: 1,
      totalDocuments: 1,
      processedDocuments: 0,
      failedDocuments: 0,
      skippedDocuments: 0,
    },
  ] as unknown as CapsuleDetailData["indexingJobs"],
};

function okAction(): Promise<{ ok: true; capsuleId: KnowledgeCapsuleId }> {
  return Promise.resolve({ ok: true, capsuleId: ID });
}

async function technicalDetails(): Promise<HTMLDetailsElement> {
  return (await screen.findByTestId("pod-technical-details")) as HTMLDetailsElement;
}

describe("CapsuleDetail — the pod page header", () => {
  it("shows the name as the heading, the state as a word and Use in chat as the next step", async () => {
    const ready = { ...PARTLY_READ, health: { ...PARTLY_READ.health, failedDocuments: 0 } };
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(ready)} />);
    expect(await screen.findByRole("heading", { level: 1, name: "Fresh Pod" })).toBeVisible();
    expect(screen.getByTestId("pod-page-state")).toHaveTextContent(/^Ready/u);
    expect(screen.getByRole("button", { name: "Use in chat: Fresh Pod" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "More for Fresh Pod" })).toBeEnabled();
  });

  it("puts the pencil beside the name and Use in chat, Delete and more in one row", async () => {
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(PARTLY_READ)} />);
    const use = await screen.findByRole("button", { name: "Use in chat: Fresh Pod" });
    const rename = screen.getByRole("button", { name: /^Rename/u });
    const remove = screen.getByRole("button", { name: "Delete Knowledge Pod Fresh Pod" });
    const more = screen.getByRole("button", { name: "More for Fresh Pod" });
    const row = use.parentElement;
    expect(remove.parentElement).toBe(row);
    expect(row).toContainElement(more);
    expect([use, remove, more].map((control) => control.dataset.size)).toEqual(["md", "md", "md"]);
    expect(use).toHaveAttribute("data-variant", "primary");
    expect(remove).toHaveAttribute("data-variant", "ghost");
    // Renaming is a quiet pencil on the name's line (knowledge-pods.html#pod), not a third button.
    expect(screen.getByRole("heading", { level: 1 }).parentElement).toContainElement(rename);
    expect(row).not.toContainElement(rename);
    expect(rename).toHaveTextContent(/^$/u);
  });

  it("keeps a processed empty folder out of chat", async () => {
    const data = {
      ...PAUSED_POD,
      health: { ...PAUSED_POD.health, documentCount: 0 },
      indexingJobs: [],
    };
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(data)} />);
    const chat = await screen.findByRole("button", { name: "Use in chat: Fresh Pod" });
    expect(chat).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByTestId("pod-page-state")).not.toHaveTextContent(/^Ready/u);
  });

  it("makes Use in chat the primary step only while the pod is ready", async () => {
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(PARTLY_READ)} />);
    const use = await screen.findByRole("button", { name: "Use in chat: Fresh Pod" });
    expect(use).toHaveAttribute("data-variant", "primary");
    expect(use).not.toHaveAttribute("aria-disabled");
    expect(use).not.toHaveAttribute("title");
  });

  // A tooltip alone reaches neither touch nor every assistive technology (FU-1219-04.1).
  it.each([
    {
      state: "without a search model",
      pod: NO_SEARCH_MODEL,
      reason: "Available once the pod is ready.",
    },
    {
      state: "with an interrupted run",
      pod: INTERRUPTED_POD,
      reason:
        "Available once you continue processing and it is complete. Until then this pod answers no questions.",
    },
  ])("says in the page why Use in chat is inactive $state", async ({ pod, reason }) => {
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(pod)} />);
    const use = await screen.findByRole("button", { name: "Use in chat: Fresh Pod" });
    expect(use).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText(reason)).toBeVisible();
    expect(use).toHaveAccessibleDescription(reason);
    // Said once: no tooltip repeats the line.
    expect(use).not.toHaveAttribute("title");
  });

  it("explains nothing beside Use in chat while the pod answers", async () => {
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(PARTLY_READ)} />);
    const use = await screen.findByRole("button", { name: "Use in chat: Fresh Pod" });
    expect(use).not.toHaveAttribute("aria-describedby");
    expect(screen.queryByText(/^Available once/u)).toBeNull();
  });

  it("names a measured processing count once in the header", async () => {
    const running: CapsuleDetailData = {
      ...PROCESSING_ONE,
      indexingJobs: PROCESSING_ONE.indexingJobs.map((job) => ({
        ...job,
        totalDocuments: 12,
        processedDocuments: 9,
      })),
    };
    render(
      <CapsuleDetail
        fetchDetailImpl={() => Promise.resolve(running)}
        actionImpls={{ fetchCapsuleDetailImpl: () => Promise.resolve(running) }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("pod-page-state")).toHaveTextContent(
        /^Processing 9 of 12 documents$/u,
      );
    });
  });

  // The chat picker offers a pod that is processed again; its own page must not say otherwise.
  it("offers the chat beside Pause while the pod is processed again and keeps answering", async () => {
    const again: CapsuleDetailData = {
      ...PROCESSING_ONE,
      health: { ...PROCESSING_ONE.health, answersWhileIndexing: true },
    };
    render(
      <CapsuleDetail
        fetchDetailImpl={() => Promise.resolve(again)}
        actionImpls={{ fetchCapsuleDetailImpl: () => Promise.resolve(again) }}
      />,
    );

    expect(await screen.findByRole("button", { name: "Pause" })).toBeEnabled();
    const use = screen.getByRole("button", { name: "Use in chat: Fresh Pod" });
    expect(use).not.toHaveAttribute("aria-disabled");
    expect(use).toHaveAttribute("data-variant", "ghost");
    expect(await screen.findByText(/this pod keeps answering/u)).toBeInTheDocument();
  });

  it("offers Start sync before an approved connector has brought any documents in", async () => {
    const shell: CapsuleDetailData = { ...EMPTY_POD, connectorAuthRef: "approved-connector" };
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(shell)} />);

    expect(await screen.findByRole("button", { name: /^Start sync/u })).toBeVisible();
    expect(screen.queryByRole("button", { name: /^Process now/u })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Use in chat/u })).toBeNull();
  });

  it.each([true, false])(
    "shows Interrupted for a kept index (compatible: %s)",
    async (compatible) => {
      const user = userEvent.setup();
      const start = vi.fn(okAction);
      const compatibility = HEALTH.embeddingCompatibility;
      if (compatibility === undefined) throw new Error("Missing health fixture compatibility");
      const readyBefore: CapsuleDetailData = {
        ...CONNECTED_POD,
        capsule: { ...CAPSULE, lifecycleState: "ready" },
        health: {
          ...HEALTH,
          lifecycleState: "ready",
          documentCount: 1,
          vectorCount: 3,
          vectorCompatible: compatible,
          ...(compatible
            ? {}
            : {
                embeddingCompatibility: {
                  ...compatibility,
                  status: "incompatible",
                  reason: "pinned-model-not-central",
                },
              }),
        },
        indexingJobs: [
          {
            id: "closed-job",
            status: "failed",
            startedAt: 1,
            finishedAt: 2,
            sourceIds: [],
            capsuleId: ID,
            totalDocuments: 1,
            processedDocuments: 0,
            failedDocuments: 0,
            skippedDocuments: 0,
            lastError: { code: "INDEXING_INTERRUPTED", message: "fixture stopped" },
          },
        ],
      };
      render(
        <CapsuleDetail
          fetchDetailImpl={() => Promise.resolve(readyBefore)}
          actionImpls={{ startIndexingImpl: start }}
        />,
      );
      await waitFor(() => {
        expect(screen.getByTestId("pod-page-state")).toHaveTextContent(/^Interrupted/u);
      });
      if (compatible) {
        expect(screen.getByRole("button", { name: "Use in chat: Fresh Pod" })).not.toHaveAttribute(
          "aria-disabled",
        );
      } else {
        expect(screen.getByText("This pod needs processing")).toBeVisible();
      }
      await user.click(screen.getByText("Technical details"));
      const history = screen.getByTestId("pod-tech-jobs");
      const toggle = history.querySelector("summary");
      if (toggle === null) throw new Error("Missing processing history disclosure");
      await user.click(toggle);
      expect(within(history).getByText("Interrupted")).not.toHaveAttribute("data-status", "failed");
      await user.click(screen.getByRole("button", { name: "Continue" }));
      expect(start).toHaveBeenCalledWith(ID);
    },
  );

  it("offers the chat of an interrupted pod that answers from its previous index", async () => {
    const cutOff: CapsuleDetailData = {
      ...INTERRUPTED_POD,
      health: { ...INTERRUPTED_POD.health, answersWhileIndexing: true },
    };
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(cutOff)} />);
    const use = await screen.findByRole("button", { name: "Use in chat: Fresh Pod" });
    expect(use).not.toHaveAttribute("aria-disabled");
    expect(screen.queryByText(/answers no questions/u)).toBeNull();
  });

  it("offers Pause and explains why chat is unavailable during the first processing run", async () => {
    render(
      <CapsuleDetail
        fetchDetailImpl={() => Promise.resolve(PROCESSING_ONE)}
        actionImpls={{ fetchCapsuleDetailImpl: () => Promise.resolve(PROCESSING_ONE) }}
      />,
    );
    const pause = await screen.findByRole("button", { name: "Pause" });
    const remove = screen.getByRole("button", { name: "Delete Knowledge Pod Fresh Pod" });
    // The next step sits where Use in chat sits when ready, and Delete stays reachable.
    expect(pause.parentElement).toBe(remove.parentElement);
    expect(screen.queryByRole("region", { name: "Connect a source" })).toBeNull();
    const chat = screen.getByRole("button", { name: "Use in chat: Fresh Pod" });
    expect(chat).toHaveAttribute("aria-disabled", "true");
    expect(chat).toHaveAccessibleDescription(/Available once processing is done/u);
    // One document under way reads "1 document", never "0 of 1 documents".
    expect(screen.getByTestId("pod-page-state")).toHaveTextContent(/^Processing · 1 document$/u);
    // The folder row says it is being processed and shows no stale "0 processed".
    const folders = screen.getByRole("list", { name: "Knowledge Pod sources" });
    expect(within(folders).getByTestId("pod-source-state")).toHaveTextContent("Being processed");
    expect(within(folders).queryByText(/^\d+ processed$/u)).toBeNull();
  });

  it("offers Continue on a paused pod as the one next step, as the list row does", async () => {
    const user = userEvent.setup();
    const startIndexingImpl = vi.fn(okAction);
    render(
      <CapsuleDetail
        fetchDetailImpl={() => Promise.resolve(PAUSED_POD)}
        actionImpls={{ startIndexingImpl }}
      />,
    );
    const resume = await screen.findByRole("button", { name: "Continue" });
    expect(screen.getByTestId("pod-page-state")).toHaveTextContent(/^Paused/u);
    expect(resume).toHaveAttribute("data-variant", "primary");
    expect(screen.getByRole("region", { name: "Connect a source" })).toBeVisible();
    const chat = screen.getByRole("button", { name: "Use in chat: Fresh Pod" });
    expect(chat).not.toHaveAttribute("aria-disabled");
    expect(chat).toHaveAttribute("data-variant", "ghost");
    await user.click(resume);
    expect(startIndexingImpl).toHaveBeenCalledWith(ID);
  });

  it("keeps focus in the Documents section after removing its only source by keyboard", async () => {
    const user = userEvent.setup();
    const fetchDetailImpl = vi.fn().mockResolvedValue(CONNECTED_POD);
    removeCapsuleSourceMock.mockResolvedValue({ ok: true, capsuleId: ID });
    render(<CapsuleDetail fetchDetailImpl={fetchDetailImpl} />);
    const source = await screen.findByTestId("pod-source-row");
    const menu = within(source).getByRole("button", { name: /More actions for/u });
    menu.focus();
    await user.keyboard("{Enter}{ArrowDown}{Enter}");
    const dialog = await screen.findByRole("dialog", { name: /Remove/u });
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    await waitFor(() => expect(cancel).toHaveFocus());
    fetchDetailImpl.mockResolvedValue(EMPTY_POD);
    await user.keyboard("{Tab}{Enter}");
    await waitFor(() => expect(source).not.toBeInTheDocument());
    const documents = screen.getByRole("region", { name: "Documents" });
    await waitFor(() => expect(documents).toHaveFocus());
  });

  it("removes a selected source when other sources are still connected", async () => {
    const user = userEvent.setup();
    const [existing] = CONNECTED_POD.sources;
    if (existing === undefined) throw new Error("fixture has no sources");
    const other = { ...existing, sourceId: "src-2", displayName: "Notes" };
    const fetchDetailImpl = vi
      .fn()
      .mockResolvedValue({ ...CONNECTED_POD, sources: [existing, other] });
    removeCapsuleSourceMock.mockResolvedValue({ ok: true, capsuleId: ID });
    render(<CapsuleDetail fetchDetailImpl={fetchDetailImpl} />);
    const [first] = await screen.findAllByTestId("pod-source-row");
    if (first === undefined) throw new Error("the first source did not render");
    await user.click(within(first).getByRole("button", { name: /More actions for/u }));
    await user.click(screen.getByRole("menuitem", { name: "Remove from pod" }));
    fetchDetailImpl.mockResolvedValue({ ...CONNECTED_POD, sources: [other] });
    const dialog = screen.getByRole("dialog", { name: "Remove documents from pod" });
    await user.click(within(dialog).getByRole("button", { name: "Remove" }));
    expect(removeCapsuleSourceMock).toHaveBeenLastCalledWith(ID, existing.sourceId);
    await waitFor(() => expect(screen.getAllByTestId("pod-source-row")).toHaveLength(1));
    expect(screen.getByTestId("pod-source-row")).toHaveTextContent("Notes");
  });

  it("keeps a removed source's menu inert while the document list catches up", async () => {
    const user = userEvent.setup();
    const fetchDetailImpl = vi.fn().mockResolvedValue(CONNECTED_POD);
    let settleRefresh!: (detail: CapsuleDetailData) => void;
    const held = new Promise<CapsuleDetailData>((resolve) => {
      settleRefresh = resolve;
    });
    removeCapsuleSourceMock.mockResolvedValue({ ok: true, capsuleId: ID });
    render(<CapsuleDetail fetchDetailImpl={fetchDetailImpl} />);
    const source = await screen.findByTestId("pod-source-row");
    const menu = within(source).getByRole("button", { name: /More actions for/u });
    await user.click(menu);
    await user.click(screen.getByRole("menuitem", { name: "Remove from pod" }));
    fetchDetailImpl.mockReturnValue(held);
    const dialog = screen.getByRole("dialog", { name: "Remove documents from pod" });
    await user.click(within(dialog).getByRole("button", { name: "Remove" }));

    expect(menu).toBeDisabled();
    expect(source).toBeInTheDocument();
    settleRefresh(EMPTY_POD);
    await waitFor(() => expect(source).not.toBeInTheDocument());
  });

  it("deletes through the shared delete dialog from the quiet header Delete", async () => {
    const user = userEvent.setup();
    const deleteCapsuleImpl = vi.fn(okAction);
    const onDeleted = vi.fn();
    render(
      <CapsuleDetail
        fetchDetailImpl={() => Promise.resolve(PARTLY_READ)}
        actionImpls={{ deleteCapsuleImpl }}
        onDeleted={onDeleted}
      />,
    );

    await user.click(await screen.findByRole("button", { name: "Delete Knowledge Pod Fresh Pod" }));
    const dialog = screen.getByRole("alertdialog");
    // One folder: the dialog names where the files stay (knowledge-pods.html#delete).
    expect(within(dialog).getByText("Your files in tmp › docs stay untouched.")).toBeVisible();
    await user.click(within(dialog).getByRole("button", { name: "Delete pod" }));

    await waitFor(() => expect(deleteCapsuleImpl).toHaveBeenCalledExactlyOnceWith(ID));
    expect(onDeleted).toHaveBeenCalledOnce();
  });
});

describe("CapsuleDetail — the documents' state follows the page's state", () => {
  it.each([true, false])("hands focus from Continue to Pause only while held: %s", async (stay) => {
    const user = userEvent.setup();
    let release!: (value: Awaited<ReturnType<typeof okAction>>) => void;
    const promise = new Promise<Awaited<ReturnType<typeof okAction>>>((resolve) => {
      release = resolve;
    });
    const resumeImpl = vi.fn(() => promise);
    const read = vi.fn().mockResolvedValueOnce(INTERRUPTED_POD).mockResolvedValue(PROCESSING_ONE);
    render(<CapsuleDetail fetchDetailImpl={read} resumeImpl={resumeImpl} />);
    const button = await screen.findByRole("button", { name: "Resume interrupted processing" });
    await user.click(button);
    expect(button).toHaveFocus();
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Enter}");
    await user.click(button);
    expect(resumeImpl).toHaveBeenCalledTimes(1);

    const outside = screen.getByRole("button", { name: "Delete Knowledge Pod Fresh Pod" });
    if (!stay) outside.focus();
    release(await okAction());
    const pause = await screen.findByRole("button", { name: "Pause" });
    await waitFor(() => {
      expect(stay ? pause : outside).toHaveFocus();
    });
    expect(screen.queryByRole("region", { name: "Connect a source" })).toBeNull();
  });

  it("moves focus to the Pod name if no next step remains", async () => {
    const read = vi.fn().mockResolvedValueOnce(INTERRUPTED_POD).mockResolvedValue(EMPTY_POD);
    render(<CapsuleDetail fetchDetailImpl={read} resumeImpl={okAction} />);
    const button = await screen.findByRole("button", { name: "Resume interrupted processing" });
    await userEvent.click(button);
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 })).toHaveFocus());
  });

  // Keiko closed mid-run: the job row still says running, the page says Interrupted, and the
  // folder row once said "Processing" beside it.
  it("does not call an interrupted run's folder Processing", async () => {
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(INTERRUPTED_POD)} />);
    await waitFor(() => {
      expect(screen.getByTestId("pod-page-state")).toHaveTextContent(/^Interrupted/u);
    });
    expect(screen.queryByText("Being processed")).toBeNull();
  });

  // The page was read before the run began; only the run's poll knows it is under way. The
  // header followed the poll while the folder row kept the page's first read ("Not processed").
  it("says Processing on the folder as soon as a run started on the page is polled", async () => {
    const user = userEvent.setup();
    render(
      <CapsuleDetail
        fetchDetailImpl={() => Promise.resolve(CONNECTED_POD)}
        actionImpls={{
          startIndexingImpl: vi.fn(okAction),
          fetchCapsuleDetailImpl: () => Promise.resolve(PROCESSING_ONE),
        }}
      />,
    );
    const folders = await screen.findByRole("list", { name: "Knowledge Pod sources" });
    expect(within(folders).getByTestId("pod-source-state")).not.toHaveTextContent(
      "Being processed",
    );
    await user.click(screen.getByRole("button", { name: "Process now: this Knowledge Pod" }));
    await waitFor(() => {
      expect(screen.getByTestId("pod-page-state")).toHaveTextContent(/^Processing/u);
    });
    expect(within(folders).getByTestId("pod-source-state")).toHaveTextContent("Being processed");
  });

  it("calls a running folder Processing", async () => {
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(PROCESSING_ONE)} />);
    expect(await screen.findByText("Being processed")).toBeInTheDocument();
  });
});

// A single added file was listed under its folder's name ("fixtures · Einzeldatei", Mac check
// 2026-12-19): the row now shows the file's own name, with its folder as the secondary line.
function singleFile(displayName: string): CapsuleDetailData["sources"][number] {
  return {
    sourceId: "src-file",
    displayName,
    scope: {
      kind: "files",
      rootPath: "/Users/anna/Verträge/fixtures",
      files: ["Rahmenvertrag.v2.pdf"],
    },
    indexedCount: 1,
    failedCount: 0,
    skippedCount: 0,
  };
}

describe("sourceTitle — a single added file goes by its own name", () => {
  it("names a single file by the file when the stored name came from its folder", () => {
    expect(sourceTitle(singleFile("fixtures"))).toBe("Rahmenvertrag.v2.pdf");
  });

  it("names a single file by the file when the stored name is the derived fallback or the file's", () => {
    expect(sourceTitle(singleFile("Knowledge Source"))).toBe("Rahmenvertrag.v2.pdf");
    expect(sourceTitle(singleFile("Rahmenvertrag v2 pdf"))).toBe("Rahmenvertrag.v2.pdf");
  });

  // The server derives the stored name from the NFKC-normalised, length-bounded folder name; a
  // macOS folder name arrives decomposed (NFD), so the raw names differ from the stored one.
  it("recognises the derived name of a folder whose name the server normalised or bounded", () => {
    for (const folder of ["Vertra\u0308ge", "\uFF26ixtures", `${"a".repeat(120)}`]) {
      const stored = folder.normalize("NFKC").slice(0, 100);
      const source = {
        ...singleFile(stored),
        scope: {
          kind: "files" as const,
          rootPath: `/Users/anna/${folder}`,
          files: ["Rahmenvertrag.v2.pdf"],
        },
      };
      expect(sourceTitle(source)).toBe("Rahmenvertrag.v2.pdf");
    }
  });

  it("keeps a name the person typed for the file", () => {
    expect(sourceTitle(singleFile("Vertrag 2026"))).toBe("Vertrag 2026");
  });

  it("keeps the stored name of a folder and of a several-file source", () => {
    expect(sourceTitle(CONNECTED_POD.sources[0] as CapsuleDetailData["sources"][number])).toBe(
      "Docs",
    );
    const several = {
      ...singleFile("fixtures"),
      scope: {
        kind: "files" as const,
        rootPath: "/Users/anna/fixtures",
        files: ["a.pdf", "b.pdf"],
      },
    };
    expect(sourceTitle(several)).toBe("fixtures");
  });
});

describe("CapsuleDetail — a single added file", () => {
  it("shows the file's own name with its folder as the secondary line", async () => {
    render(
      <CapsuleDetail
        fetchDetailImpl={() => Promise.resolve({ ...EMPTY_POD, sources: [singleFile("fixtures")] })}
      />,
    );
    const folders = await screen.findByRole("list", { name: "Knowledge Pod sources" });
    expect(within(folders).getByText("Rahmenvertrag.v2.pdf")).toBeInTheDocument();
    expect(within(folders).getByText(/^Verträge › fixtures/u)).toBeInTheDocument();
    expect(within(folders).queryByText(/single file/iu)).toBeNull();
    expect(folders.querySelector("[data-file-type]")?.getAttribute("data-file-type")).toBe("pdf");
  });
});

describe("CapsuleDetail — source icons", () => {
  it("draws no file type for a folder or a several-file source", async () => {
    const several = {
      ...singleFile("Zwei Verträge"),
      scope: { kind: "files" as const, rootPath: "/Users/anna/x", files: ["a.pdf", "b.pdf"] },
    };
    const sources = [...CONNECTED_POD.sources, { ...several, sourceId: "src-several" }];
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve({ ...EMPTY_POD, sources })} />);
    const folders = await screen.findByRole("list", { name: "Knowledge Pod sources" });
    expect(within(folders).getByText("Zwei Verträge")).toBeInTheDocument();
    expect(folders.querySelector("[data-file-type]")).toBeNull();
  });
});

describe("CapsuleDetail — Technical details", () => {
  it("remembers the disclosure across visits and exposes both states", async () => {
    const user = userEvent.setup();
    const page = <CapsuleDetail fetchDetailImpl={() => Promise.resolve(PARTLY_READ)} />;
    const first = render(page);
    const summary = (await screen.findByText("Technical details")).closest("summary")!;
    expect(summary).toHaveAttribute("aria-expanded", "false");
    await user.click(summary);
    await waitFor(() => expect(summary).toHaveAttribute("aria-expanded", "true"));
    first.unmount();
    const other = render(
      <WorkspaceStorageScopeContext value="other">{page}</WorkspaceStorageScopeContext>,
    );
    expect((await screen.findByText("Technical details")).closest("details")).not.toHaveAttribute(
      "open",
    );
    other.unmount();
    render(page);
    const restored = (await screen.findByText("Technical details")).closest("summary")!;
    expect(restored.parentElement).toHaveAttribute("open");
    await user.click(restored);
    await waitFor(() => expect(restored).toHaveAttribute("aria-expanded", "false"));
  });

  it("is one disclosure at the end of the page, closed by default", async () => {
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(PARTLY_READ)} />);
    const details = await technicalDetails();
    expect(details.open).toBe(false);
    expect(screen.getAllByTestId("pod-technical-details")).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: /Repair failed files for Knowledge Pod/u }),
    ).not.toBeVisible();
  });

  it("still reaches every technical function once opened", async () => {
    const user = userEvent.setup();
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(PARTLY_READ)} />);
    await user.click(await screen.findByText("Technical details"));
    expect((await technicalDetails()).open).toBe(true);

    const details = within(await technicalDetails());
    // Three summary cards, then one closed row per topic; each row opens to its controls.
    const summary = within(details.getByTestId("pod-tech-summary"));
    for (const label of ["Search model (embedding)", "Sections with vectors", "Last processing"]) {
      expect(summary.getByText(label)).toBeVisible();
    }
    const rows = ["index", "context", "maintenance", "jobs", "diagnostics", "limits", "privacy"];
    for (const id of rows) {
      const summaryElement = details.getByTestId(`pod-tech-${id}`).querySelector("summary");
      if (summaryElement === null) throw new Error(`row ${id} has no summary`);
      expect(summaryElement).toBeVisible();
      await user.click(summaryElement);
    }
    // Embedding compatibility, index status, contextual retrieval, maintenance, overview,
    // privacy, diagnostics and history.
    for (const name of [
      "Index status",
      "Contextual retrieval",
      "Maintenance",
      "Overview",
      "Privacy and deletion",
      "Health Diagnostics",
      "Processing history",
    ]) {
      expect(details.getByRole("heading", { name })).toBeVisible();
    }
    for (const name of [
      /Repair failed files for Knowledge Pod Fresh Pod/u,
      /Full rebuild \/ rechunk: Knowledge Pod Fresh Pod/u,
    ]) {
      expect(details.getByRole("button", { name })).toBeVisible();
    }
    expect(details.getByText(/A file may be up to 1\.0 GB\./u)).toBeVisible();
    expect(details.getByText("1.0 GB per file · no time limit")).toBeVisible();
  });
});

describe("CapsuleDetail — partly read and search model hints", () => {
  it.each([
    ["en", 1, "1 document could not be read"],
    ["de", 1, "1 Dokument konnte nicht gelesen werden"],
    ["de", 2, "2 Dokumente konnten nicht gelesen werden"],
  ] as const)("names %s unreadable documents (%i)", async (locale, failedDocuments, title) => {
    await loadLocaleMessages(locale);
    localStorage.setItem(I18N_STORAGE_KEY, locale);
    const data = {
      ...PARTLY_READ,
      health: { ...PARTLY_READ.health, failedDocuments },
    };
    render(
      <I18nProvider>
        <CapsuleDetail fetchDetailImpl={() => Promise.resolve(data)} />
      </I18nProvider>,
    );
    expect((await screen.findByText(title)).closest("[data-tone]")).toHaveAttribute(
      "data-tone",
      "warn",
    );
  });

  it("names the documents that could not be read in an amber hint whose Try again repairs", async () => {
    const user = userEvent.setup();
    const repairCapsuleImpl = vi.fn(okAction);
    render(
      <CapsuleDetail
        fetchDetailImpl={() => Promise.resolve(PARTLY_READ)}
        actionImpls={{ repairCapsuleImpl }}
      />,
    );
    const title = await screen.findByText("2 documents could not be read");
    const hint = title.closest("[data-tone]");
    // Attention, not an error: amber, never an alert.
    expect(hint).toHaveAttribute("data-tone", "warn");
    expect(hint).toHaveAttribute("role", "note");

    const retry = within(hint as HTMLElement).getByRole("button", { name: "Try again" });
    expect(retry).toHaveAttribute("data-variant", "default");
    await user.click(retry);
    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: /repair/i }));
    await waitFor(() => expect(repairCapsuleImpl).toHaveBeenCalledExactlyOnceWith(ID));
  });

  it("does not say that the other documents answer while the pod waits for a new search model", async () => {
    const data: CapsuleDetailData = {
      ...PARTLY_READ,
      health: {
        ...PARTLY_READ.health,
        embeddingCompatibility: {
          ...PARTLY_READ.health.embeddingCompatibility,
          status: "incompatible",
          reason: "pinned-model-not-central",
        },
      } as CapsuleHealth,
    };
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(data)} />);
    const hint = (await screen.findByText("This pod needs processing")).closest("[data-tone]");
    expect(hint).toHaveAttribute("data-tone", "warn");
    expect(hint).toHaveTextContent(/processed with a different search model/u);
    expect(screen.queryByText(/answer normally/u)).toBeNull();
    // One notice and one next step: the unreadable files come back once the pod answers again.
    expect(screen.queryByText("2 documents could not be read")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByTestId("pod-page-state")).toHaveTextContent(/^Needs processing/u);
  });

  it("names a search model outage as the cause instead of unreadable documents", async () => {
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(PARTLY_READ_SEARCH_MODEL)} />);
    const title = await screen.findByText("The search model did not process 2 documents");
    const hint = title.closest("[data-tone]");
    expect(hint).toHaveAttribute("data-tone", "warn");
    expect(within(hint as HTMLElement).getByText(/The files themselves are fine/u)).toBeVisible();
    expect(screen.queryByText("2 documents could not be read")).toBeNull();
    expect(within(hint as HTMLElement).getByRole("button", { name: "Try again" })).toBeVisible();
  });

  it("says once, in amber, that the search model changed under the run", async () => {
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(MODEL_CHANGED_UNDER_RUN)} />);
    const title = await screen.findByText("The search model changed during processing");
    const hint = title.closest("[data-tone]");
    expect(hint).toHaveAttribute("data-tone", "warn");
    expect(hint).toHaveTextContent(/2 documents were not processed\./u);
    // One next step: the header's Process now. Repairing single files would not help.
    expect(within(hint as HTMLElement).queryByRole("button")).toBeNull();
    expect(screen.getByRole("button", { name: "Process now: this Knowledge Pod" })).toBeVisible();
    expect(screen.getByTestId("pod-page-state")).toHaveTextContent(/^Needs processing/u);
    // A document that kept its previous text is not a file that could not be read.
    expect(screen.getByTestId("pod-source-state")).toHaveTextContent("2 documents not processed");
    expect(screen.queryByText("2 documents could not be read")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    // Technical details say the same as the header, not that the pod failed.
    expect(screen.getByLabelText(/^Status: /u)).toHaveTextContent("Needs processing");
    expect(screen.queryByText("Stale reasons")).toBeNull();
    expect(screen.queryByText(/Use Repair failed files/u)).toBeNull();
  });

  it("leaves nothing amber when the pod answers with the current model again", async () => {
    const data: CapsuleDetailData = {
      ...MODEL_CHANGED_UNDER_RUN,
      capsule: { ...CAPSULE, lifecycleState: "ready" } as KnowledgeCapsule,
      health: {
        ...HEALTH,
        lifecycleState: "ready",
        documentCount: 1,
        failedDocuments: 0,
      } as CapsuleHealth,
    };
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(data)} />);
    const title = await screen.findByText("The search model changed during processing");
    const hint = title.closest("[data-tone]");
    expect(hint).toHaveAttribute("data-tone", "hint");
    expect(hint).toHaveTextContent(/The pod answers with the current model/u);
  });

  it("shows no red in Technical details when the search model, not a file, failed", async () => {
    const user = userEvent.setup();
    const data: CapsuleDetailData = {
      ...PARTLY_READ,
      // The passages the model did not take have no vectors.
      health: { ...PARTLY_READ.health, chunkCount: 6, vectorCount: 4 } as CapsuleHealth,
      indexingJobs: [
        { ...PARTLY_READ_SEARCH_MODEL.indexingJobs[0], status: "succeeded", finishedAt: 2 },
        {
          ...MODEL_CHANGED_UNDER_RUN.indexingJobs[0],
          id: "job-stopped",
          failedDocuments: 0,
        },
      ] as unknown as CapsuleDetailData["indexingJobs"],
    };
    const { container } = render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(data)} />);
    await user.click(await screen.findByText("Technical details"));
    expect(screen.getAllByText("Completed, some documents not processed")[0]).toBeVisible();
    expect(screen.getByText("0 failed")).not.toHaveClass("lkd-count-fail");
    expect(container.querySelector('[data-tone="danger"]')).toBeNull();
  });

  it("shows no red for passages still without vectors after a run nobody's file stopped", async () => {
    const user = userEvent.setup();
    const data: CapsuleDetailData = {
      ...PARTLY_READ,
      health: {
        ...PARTLY_READ.health,
        failedDocuments: 0,
        chunkCount: 6,
        vectorCount: 4,
      } as CapsuleHealth,
      indexingJobs: [
        { id: "job-paused", status: "cancelled", startedAt: 1, finishedAt: 2 },
      ] as unknown as CapsuleDetailData["indexingJobs"],
    };
    const { container } = render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(data)} />);
    await user.click(await screen.findByText("Technical details"));
    expect(container.querySelector('[data-tone="danger"]')).toBeNull();
  });

  it("keeps a file that could not be read red in Technical details", async () => {
    const user = userEvent.setup();
    const data: CapsuleDetailData = {
      ...PARTLY_READ,
      health: { ...PARTLY_READ.health, chunkCount: 6, vectorCount: 4 } as CapsuleHealth,
      indexingJobs: [
        {
          ...PARTLY_READ_SEARCH_MODEL.indexingJobs[0],
          status: "succeeded",
          finishedAt: 2,
          lastError: { code: "PARSE_FAILED", message: "unreadable" },
        },
      ] as unknown as CapsuleDetailData["indexingJobs"],
    };
    const { container } = render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(data)} />);
    await user.click(await screen.findByText("Technical details"));
    expect(screen.getByText("2 failed")).toHaveClass("lkd-count-fail");
    const red = [...container.querySelectorAll('[data-tone="danger"]')].map(
      (element) => element.className,
    );
    // Missing vectors, vector coverage and the index notice still flag the failure.
    expect(red).toHaveLength(3);
    expect(screen.getByText("Processed documents").closest(".lkd-metric-card")).toHaveAttribute(
      "data-tone",
      "warn",
    );
  });

  it("counts restored documents as not processed in Technical details too", async () => {
    const user = userEvent.setup();
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(MODEL_CHANGED_UNDER_RUN)} />);
    await user.click(await screen.findByText("Technical details"));
    const details = within(await technicalDetails());
    for (const id of ["index", "jobs"]) {
      const summary = details.getByTestId(`pod-tech-${id}`).querySelector("summary");
      if (summary === null) throw new Error(`row ${id} has no summary`);
      await user.click(summary);
    }
    expect(details.getByText("2 not processed, 0 skipped")).toBeVisible();
    expect(details.getByText("2 not processed")).toBeVisible();
    expect(details.queryByText(/\d+ failed/u)).toBeNull();
  });

  // The run was refused before it read a document: the two files were unreadable in an earlier run.
  describe("when the run stopped before its first document", () => {
    const stoppedEarly = (
      code: string,
      lifecycleState: "ready" | "error",
      health: Partial<CapsuleHealth> = {},
    ): CapsuleDetailData => ({
      ...MODEL_CHANGED_UNDER_RUN,
      capsule: { ...CAPSULE, lifecycleState } as KnowledgeCapsule,
      health: { ...MODEL_CHANGED_UNDER_RUN.health, lifecycleState, ...health } as CapsuleHealth,
      indexingJobs: MODEL_CHANGED_UNDER_RUN.indexingJobs.map((job) => ({
        ...job,
        processedDocuments: 0,
        failedDocuments: 0,
        lastError: { code, message: "server sentence" },
      })) as unknown as CapsuleDetailData["indexingJobs"],
    });

    it("offers the repair of the unreadable files while the pod answers", async () => {
      const data = stoppedEarly("INCOMPATIBLE_EMBEDDING_IDENTITY", "ready");
      render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(data)} />);
      const hint = (await screen.findByText("2 documents could not be read")).closest(
        "[data-tone]",
      );
      expect(within(hint as HTMLElement).getByRole("button", { name: "Try again" })).toBeVisible();
      expect(screen.getByTestId("pod-source-state")).toHaveTextContent("2 documents unreadable");
      const status = screen.getByText(/Use Repair failed files/u);
      // The status in Technical details agrees with the page: the pod answers with this model.
      expect(status).toHaveTextContent(/^The pod answers with the current model\./u);
      expect(status.closest("[data-tone]")).toHaveAttribute("data-tone", "warn");
    });

    it("counts no document as not processed by the run", async () => {
      const data = stoppedEarly("INCOMPATIBLE_EMBEDDING_IDENTITY", "error");
      render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(data)} />);
      const title = await screen.findByText("The search model changed during processing");
      expect(title.closest("[data-tone]")).not.toHaveTextContent(/not processed/u);
      expect(screen.getByTestId("pod-source-state")).toHaveTextContent("2 documents unreadable");
    });

    it("says that a change was under way and that the next run waits for its end", async () => {
      const data = stoppedEarly("SEARCH_MODEL_CHANGE_RUNNING", "error", { failedDocuments: 0 });
      render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(data)} />);
      const title = await screen.findByText("The search model was being changed");
      const hint = title.closest("[data-tone]");
      expect(hint).toHaveAttribute("data-tone", "warn");
      expect(hint).toHaveTextContent(/once the change has ended/u);
      expect(screen.queryByText("The search model changed during processing")).toBeNull();
      expect(screen.getAllByText("Stopped: search model was being changed")).not.toHaveLength(0);
    });
  });

  it("does not name the search model when the pod waits for another reason", async () => {
    const data: CapsuleDetailData = {
      ...PARTLY_READ,
      capsule: { ...CAPSULE, lifecycleState: "stale" } as KnowledgeCapsule,
      health: { ...PARTLY_READ.health, lifecycleState: "stale" } as CapsuleHealth,
    };
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(data)} />);
    const hint = (await screen.findByText("2 documents could not be read")).closest("[data-tone]");
    expect(hint).toHaveTextContent(/The pod answers again once it has been processed again/u);
    expect(hint).not.toHaveTextContent(/search model/u);
  });

  it("shows the calm search model hint, with one action, when no search model is active", async () => {
    const user = userEvent.setup();
    const onOpenModelSettings = vi.fn();
    render(
      <CapsuleDetail
        fetchDetailImpl={() => Promise.resolve(NO_SEARCH_MODEL)}
        onOpenModelSettings={onOpenModelSettings}
      />,
    );
    expect(await screen.findByText("Activate a search model to process documents")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Process now: this Knowledge Pod" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Open Settings › Models" }));
    expect(onOpenModelSettings).toHaveBeenCalledOnce();
  });

  it("offers model setup before an approved connector's first sync", async () => {
    const shell: CapsuleDetailData = {
      ...NO_SEARCH_MODEL,
      sources: [],
      connectorAuthRef: "approved-connector",
    };
    const onOpenModelSettings = vi.fn();
    render(
      <CapsuleDetail
        fetchDetailImpl={() => Promise.resolve(shell)}
        onOpenModelSettings={onOpenModelSettings}
      />,
    );
    expect(await screen.findByText("Activate a search model to process documents")).toBeVisible();
    expect(screen.queryByRole("button", { name: /^Start sync/u })).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Open Settings › Models" }));
    expect(onOpenModelSettings).toHaveBeenCalledOnce();
  });
});

describe("the unreadable documents of an interrupted pod", () => {
  it("says to continue processing, not to wait for it", async () => {
    const data = {
      ...INTERRUPTED_POD,
      health: { ...INTERRUPTED_POD.health, failedDocuments: 2 },
    } as CapsuleDetailData;
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(data)} />);
    expect(
      await screen.findByText(/once you continue processing and it is complete\. File notes/u),
    ).toBeVisible();
  });
});

describe("Technical details of a paused first run", () => {
  it("says Paused and gives no reason from the error the server recorded", async () => {
    const data = {
      ...PAUSED_POD,
      capsule: { ...PAUSED_POD.capsule, lifecycleState: "error" },
      health: {
        ...PAUSED_POD.health,
        lifecycleState: "error",
        documentCount: 0,
        staleReasons: ["The last run ended with errors."],
      },
    } as CapsuleDetailData;
    const user = userEvent.setup();
    render(<CapsuleDetail fetchDetailImpl={() => Promise.resolve(data)} />);
    await user.click(await screen.findByText("Technical details"));
    expect(screen.getByLabelText(/Status: Paused/u)).toHaveAttribute("data-state", "draft");
    expect(screen.queryByText("Stale reasons")).toBeNull();
  });
});

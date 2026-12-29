// FU-1223-04.44 — the keyboard focus never falls to the page body because a Knowledge Pods control
// is at work or has done its work: a working button keeps it, and one that leaves hands it on.

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CapsuleSetId,
  EmbeddingMigrationStatusResponse,
  KnowledgeCapsuleId,
} from "@oscharko-dev/keiko-contracts";
import { applyBackgroundModalLock } from "@/app/components/desktop/AppShell";
import { useModalInteractionLockState } from "@/app/components/desktop/hooks/useModalInteractionLock";
import { ApiError } from "@/lib/api";
import {
  cancelEmbeddingMigration,
  deleteCapsule,
  fetchCapsuleDetail,
  fetchEmbeddingMigration,
  startEmbeddingMigration,
  type CapsuleActionResponse,
  type CapsuleDetail,
  type CapsuleListEntry,
  type CapsuleSetListEntry,
} from "@/lib/local-knowledge-api";
import { pickWithNativeDialog, nativeFileDialogSupported } from "@/lib/native-file-dialog";
import { CapsuleActions, type CapsuleActionsProps } from "./[capsuleId]/capsule-actions";
import { LOCAL_KNOWLEDGE_OVERVIEW_REQUESTED_EVENT } from "./connector-drag";
import { ConnectorGraph } from "./connector-graph";
import type { ConnectorGraphProps } from "./connector-graph-types";
import { EmbeddingMigrationPanel } from "./embedding-migration-panel";

vi.mock("@/lib/local-knowledge-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/local-knowledge-api")>()),
  deleteCapsule: vi.fn(),
  fetchCapsuleDetail: vi.fn(),
  fetchEmbeddingMigration: vi.fn(),
  startEmbeddingMigration: vi.fn(),
  cancelEmbeddingMigration: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: (): { push: () => void } => ({ push: vi.fn() }),
  useSearchParams: (): URLSearchParams => new URLSearchParams(),
}));
vi.mock("@/lib/native-file-dialog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/native-file-dialog")>()),
  nativeFileDialogSupported: vi.fn(),
  pickWithNativeDialog: vi.fn(),
}));

const fetchMock = vi.mocked(fetchEmbeddingMigration);
const startMock = vi.mocked(startEmbeddingMigration);
const cancelMock = vi.mocked(cancelEmbeddingMigration);

const ID = "cap-1" as KnowledgeCapsuleId;
const button = (name: string | RegExp): HTMLElement => screen.getByRole("button", { name });

/** A request the test answers itself, so what is on screen meanwhile can be looked at. */
function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => Promise<void>;
  readonly reject: (error: Error) => Promise<void>;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return {
    promise,
    resolve: (value) => act(async () => resolve(value)),
    reject: (error) => act(async () => reject(error)),
  };
}

/**
 * A browser drops the focus of a control that becomes disabled to the page body; jsdom leaves it
 * there, so a test would see a focus no person has. From this call
 * on the page behaves like the browser; the returned function ends it.
 */
function dropFocusOfDisabledControls(): () => void {
  const observer = new MutationObserver((): void => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.matches(":disabled")) active.blur();
  });
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["disabled"],
    subtree: true,
  });
  return (): void => observer.disconnect();
}

/** A browser refuses to focus anything under `inert`; jsdom does not know the attribute. */
function refuseFocusUnderInert(): void {
  const focus = HTMLElement.prototype.focus;
  vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (
    this: HTMLElement,
    options?: FocusOptions,
  ) {
    if (this.closest("[inert]") === null) focus.call(this, options);
  });
}

/** What the workspace does around a window: the background is inert while a dialog is open. */
function Shell({ children }: { readonly children: ReactNode }): ReactNode {
  const background = useRef<HTMLDivElement>(null);
  const modalOpen = useModalInteractionLockState();
  useEffect(() => {
    if (background.current !== null) applyBackgroundModalLock(background.current, modalOpen);
  }, [modalOpen]);
  return <div ref={background}>{children}</div>;
}

let restoreFocusModel: () => void;
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(nativeFileDialogSupported).mockResolvedValue(false);
  restoreFocusModel = dropFocusOfDisabledControls();
  refuseFocusUnderInert();
});
afterEach(() => {
  restoreFocusModel();
  vi.restoreAllMocks();
});

/** Presses a control the way a keyboard does: focus, then Enter. */
async function press(control: HTMLElement): Promise<void> {
  control.focus();
  expect(control).toHaveFocus();
  await userEvent.setup().keyboard("{Enter}");
}

describe("Knowledge Pod page", () => {
  function runDetail(status: "running" | "succeeded"): CapsuleDetail {
    return {
      capsule: { id: ID, lifecycleState: status === "running" ? "indexing" : "ready" },
      health: { failedDocuments: 0 },
      sources: [],
      indexingJobs: [
        {
          id: "job-1",
          status,
          startedAt: 1,
          totalDocuments: 1,
          processedDocuments: 0,
          failedDocuments: 0,
          skippedDocuments: 0,
        },
      ],
    } as unknown as CapsuleDetail;
  }

  function actions(overrides: Partial<CapsuleActionsProps> = {}): ReactNode {
    return (
      <CapsuleActions
        capsuleId={ID}
        capsuleDisplayName="Pod"
        sourceCount={1}
        lifecycleState="draft"
        onActionComplete={vi.fn()}
        startIndexingImpl={vi.fn().mockResolvedValue({ ok: true, capsuleId: ID, jobId: "job-1" })}
        fetchCapsuleDetailImpl={vi.fn().mockResolvedValue(runDetail("running"))}
        pollIntervalMs={5}
        {...overrides}
      />
    );
  }

  it("goes from Process now to Pause and on to the next step once the run is over", async () => {
    const fetchDetail = vi.fn().mockResolvedValue(runDetail("running"));
    function Page(): ReactNode {
      const [ready, setReady] = useState(false);
      return actions({
        fetchCapsuleDetailImpl: fetchDetail,
        lifecycleState: ready ? "ready" : "draft",
        onActionComplete: () => setReady(true),
      });
    }
    render(<Page />);

    await press(button(/^process/i));
    expect(button("Pause")).toHaveFocus();

    fetchDetail.mockResolvedValue(runDetail("succeeded"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Pause" })).toBeNull());
    expect(screen.getByRole("button", { name: "Use in chat: Pod" })).toHaveFocus();
  });

  it("goes back to Process now when the run could not start", async () => {
    const start = deferred<never>();
    render(actions({ startIndexingImpl: vi.fn(() => start.promise) }));
    await press(button(/^process/i));
    await start.reject(new Error("offline"));
    expect(screen.getByRole("alert")).toBeVisible();
    expect(button(/^process/i)).toHaveFocus();
  });

  it("keeps the focus on Pause while it is pausing, and asks only once", async () => {
    const cancel = vi.fn(() => new Promise<never>(() => undefined));
    render(actions({ cancelIndexingImpl: cancel }));
    await press(button(/^process/i));
    await press(button("Pause"));
    expect(button(/^pausing/i)).toHaveFocus();
    await userEvent.setup().keyboard("{Enter}");
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("goes from a confirmed maintenance action, inactive during its run, to Pause", async () => {
    render(
      actions({
        lifecycleState: "ready",
        repairCapsuleImpl: () => new Promise<never>(() => undefined),
      }),
    );
    await press(button(/repair/i));
    const confirm = within(screen.getByRole("dialog")).getAllByRole("button").at(-1);
    await press(confirm as HTMLElement);
    expect(button("Pause")).toHaveFocus();
  });

  async function typePath(): Promise<HTMLElement> {
    const toggle = await screen.findByRole("button", { name: "Add documents" });
    await userEvent.setup().click(toggle);
    const input = screen.getByLabelText(/folder or file/i);
    await userEvent.setup().type(input, "/tmp/a");
    return input;
  }

  it.each(["the path", "Add"])("keeps the focus on %s when the path add fails", async (from) => {
    const connect = deferred<never>();
    const connectImpl = vi.fn(() => connect.promise);
    render(actions({ connectCapsuleSourceImpl: connectImpl }));
    const input = await typePath();
    const control = from === "Add" ? button("Add") : input;
    await press(control);
    expect(control).toHaveFocus();
    // A second Enter and further typing change nothing while the add is under way.
    await userEvent.setup().keyboard("{Enter}b");
    expect(connectImpl).toHaveBeenCalledTimes(1);
    expect(input).toHaveValue("/tmp/a");

    await connect.reject(new Error("outside the workspace"));
    expect(screen.getByRole("alert")).toHaveTextContent(/outside the workspace/);
    expect(control).toHaveFocus();
  });

  it("goes back to Add documents when the path entry closes after an add", async () => {
    render(
      actions({
        searchModelAvailable: false,
        connectCapsuleSourceImpl: vi.fn().mockResolvedValue({ capsule: {} }),
      }),
    );
    await press(await typePath());
    await waitFor(() => expect(screen.queryByLabelText(/folder or file/i)).toBeNull());
    expect(button("Add documents")).toHaveFocus();
  });

  it("keeps the focus on Add documents when a picked folder cannot be added", async () => {
    vi.mocked(nativeFileDialogSupported).mockResolvedValue(true);
    vi.mocked(pickWithNativeDialog).mockResolvedValue({
      kind: "picked",
      paths: ["/tmp/a"],
    } as Awaited<ReturnType<typeof pickWithNativeDialog>>);
    const connect = deferred<never>();
    render(actions({ connectCapsuleSourceImpl: vi.fn(() => connect.promise) }));
    await press(await screen.findByRole("button", { name: "Add documents" }));
    await press(screen.getByRole("menuitem", { name: /folder/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: /^adding/i })).toHaveFocus());
    await connect.reject(new Error("refused"));
    await waitFor(() => expect(button("Add documents")).toHaveFocus());
  });
});

describe("Knowledge Pods list", () => {
  type Run = NonNullable<CapsuleListEntry["latestRun"]>;
  const pod = (
    lifecycleState: CapsuleListEntry["lifecycleState"],
    runStatus?: Run["status"],
  ): CapsuleListEntry => ({
    id: ID,
    displayName: "Pod",
    lifecycleState,
    sourceCount: 1,
    updatedAt: 1,
    ...(runStatus === undefined
      ? {}
      : { latestRun: { status: runStatus, failedDocuments: 0 } as unknown as Run }),
  });
  const WAITING = pod("draft");
  const PROCESSING = pod("indexing", "running");
  const PAUSED = pod("ready", "cancelled");
  const FAILED = pod("error", "failed");

  const list = (...capsules: CapsuleListEntry[]): { capsules: CapsuleListEntry[] } => ({
    capsules,
  });
  const heading = (): HTMLElement => screen.getByRole("heading", { level: 1 });

  /**
   * The list with one pod, or one that cannot be read; every request of a row is answered by the
   * test through `request`.
   */
  function renderList(
    first: CapsuleListEntry | Error,
    collections: readonly CapsuleSetListEntry[] = [],
  ): {
    readonly fetchPods: ReturnType<
      typeof vi.fn<NonNullable<ConnectorGraphProps["fetchCapsulesImpl"]>>
    >;
    readonly send: ReturnType<typeof vi.fn<() => Promise<CapsuleActionResponse>>>;
    readonly request: ReturnType<typeof deferred<CapsuleActionResponse>>;
  } {
    fetchMock.mockResolvedValue({
      active: { modelId: "current" },
      activeConfigured: true,
      needed: false,
      running: false,
      pods: [],
    });
    const request = deferred<CapsuleActionResponse>();
    const send = vi.fn(() => request.promise);
    const fetchPods = vi.fn<NonNullable<ConnectorGraphProps["fetchCapsulesImpl"]>>();
    if (first instanceof Error) fetchPods.mockRejectedValue(first);
    else fetchPods.mockResolvedValue(list(first));
    render(
      <Shell>
        <ConnectorGraph
          fetchCapsulesImpl={fetchPods}
          startIndexingImpl={send}
          cancelIndexingImpl={send}
          resumeCapsuleImpl={send}
          disconnectCapsuleImpl={send}
          deleteCapsuleImpl={send}
          deleteCapsuleSetImpl={async (capsuleSetId) => {
            await send();
            return { ok: true, capsuleSetId };
          }}
          fetchCapsuleSetsImpl={() => Promise.resolve({ capsuleSets: collections })}
        />
      </Shell>,
    );
    return { fetchPods, send, request };
  }

  it("moves focus to the overview heading after deleting from the Pod page", async () => {
    const model = {
      provider: "openai",
      modelId: "fixture",
      vectorDimensions: 8,
      vectorMetric: "cosine",
    } as const;
    vi.mocked(fetchCapsuleDetail).mockResolvedValue({
      capsule: {
        id: ID,
        displayName: "Pod",
        tags: [],
        sourceIds: [],
        createdAt: 1,
        updatedAt: 1,
        lifecycleState: "draft",
        embeddingModelIdentity: model,
        retrievalEffort: "default",
        outputMode: "answers",
        answerGroundingPolicy: "require-citations",
        storageReference: "test",
      },
      health: {
        capsuleId: ID,
        sourceIds: [],
        lifecycleState: "draft",
        documentCount: 0,
        failedDocuments: 0,
        vectorCount: 0,
        chunkCount: 0,
        storageSizeBytes: 0,
        embeddingIdentity: model,
        vectorCompatible: true,
        staleReasons: [],
        skippedDocuments: 0,
        unsupportedDocuments: 0,
        unsupportedGuidanceCodes: [],
      },
      sources: [],
      indexingJobs: [],
      parserDiagnostics: [],
    });
    vi.mocked(deleteCapsule).mockResolvedValue({ ok: true, capsuleId: ID });
    const { fetchPods } = renderList(WAITING);
    await press(await screen.findByRole("button", { name: "Open Knowledge Pod Pod" }));
    await press(await screen.findByRole("button", { name: "Delete Knowledge Pod Pod" }));
    const dialog = screen.getByRole("alertdialog");
    await waitFor(() =>
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus(),
    );
    fetchPods.mockResolvedValue(list());
    await press(within(dialog).getByRole("button", { name: "Delete pod" }));
    const overviewHeading = await screen.findByRole("heading", {
      name: "Knowledge Pods",
      level: 1,
    });
    await waitFor(() => expect(overviewHeading).toHaveFocus());
  });

  const STEPS = [
    ["Process now", WAITING, "Starting…", PROCESSING, "Pause"],
    ["Try again", FAILED, "Starting…", PROCESSING, "Pause"],
    ["Continue", PAUSED, "Starting…", PROCESSING, "Pause"],
    ["Pause", PROCESSING, "Pausing…", PAUSED, "Continue"],
  ] as const;

  it.each(STEPS)(
    "keeps the focus on the row's %s at work, asks only once, and goes on to the next step",
    async (label, before, working, after, nextLabel) => {
      const { fetchPods, send, request } = renderList(before);
      await press(await screen.findByRole("button", { name: `${label}: Pod` }));
      const atWork = button(`${working}: Pod`);
      await waitFor(() => expect(atWork).toHaveFocus());
      expect(atWork).toHaveAttribute("aria-disabled", "true");
      await userEvent.setup().keyboard("{Enter}");
      expect(send).toHaveBeenCalledTimes(1);

      fetchPods.mockResolvedValue(list(after));
      await request.resolve({ ok: true, capsuleId: ID });
      await waitFor(() =>
        expect(screen.getByRole("button", { name: `${nextLabel}: Pod` })).toHaveFocus(),
      );
    },
  );

  it.each(STEPS)("keeps the focus on the row's %s when it fails", async (label, before) => {
    const { send, request } = renderList(before);
    await press(await screen.findByRole("button", { name: `${label}: Pod` }));
    await request.reject(new Error("offline"));
    expect(screen.getByText(/— offline$/)).toBeVisible();
    await waitFor(() => expect(button(`${label}: Pod`)).toHaveFocus());
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the pod is being deleted", list(pod("deleting"))],
    ["the pod is gone", list()],
  ])("goes to the page's heading when %s after the request", async (_name, after) => {
    const { fetchPods, request } = renderList(WAITING);
    await press(await screen.findByRole("button", { name: "Process now: Pod" }));
    fetchPods.mockResolvedValue(after);
    await request.resolve({ ok: true, capsuleId: ID });
    await waitFor(() => expect(screen.queryByRole("button", { name: /^process now/i })).toBeNull());
    await waitFor(() => expect(heading()).toHaveFocus());
  });

  it("stays inert with the focus when the list shows the next step before the answer", async () => {
    const { fetchPods, send, request } = renderList(PROCESSING);
    await press(await screen.findByRole("button", { name: "Pause: Pod" }));
    // Any other reload of the list meanwhile; here the window is asked for its overview.
    fetchPods.mockResolvedValue(list(PAUSED));
    act(() => void window.dispatchEvent(new Event(LOCAL_KNOWLEDGE_OVERVIEW_REQUESTED_EVENT)));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Continue: Pod" })).toHaveFocus(),
    );
    await userEvent.setup().keyboard("{Enter}");
    expect(send).toHaveBeenCalledTimes(1);
    await request.resolve({ ok: true, capsuleId: ID });
    expect(button("Continue: Pod")).toHaveFocus();
    expect(button("Continue: Pod")).not.toHaveAttribute("aria-disabled");
  });

  it("keeps the row and its focus while a list that could not be read is read again", async () => {
    const { fetchPods, send, request } = renderList(WAITING);
    fetchPods.mockRejectedValue(new Error("list offline"));
    await press(await screen.findByRole("button", { name: "Process now: Pod" }));
    await request.resolve({ ok: true, capsuleId: ID });
    // The list could not be read after the start; the row stays, and so does its next step.
    expect(await screen.findByText("list offline")).toBeVisible();
    const read = deferred<{ capsules: CapsuleListEntry[] }>();
    fetchPods.mockReturnValue(read.promise);
    await press(button("Process now: Pod"));
    expect(send).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(button("Process now: Pod")).toHaveFocus());
    await read.resolve(list(PROCESSING));
    await waitFor(() => expect(button("Pause: Pod")).toHaveFocus());
  });

  /** Several of the closing dialog's attempts to give the focus back to its trigger. */
  const afterFocusRestoration = (): Promise<void> =>
    act(async () => {
      for (let frame = 0; frame < 5; frame += 1)
        await new Promise((resolve) => requestAnimationFrame(resolve));
    });

  const COLLECTION: CapsuleSetListEntry = {
    id: "set-1" as CapsuleSetId,
    displayName: "Shelf",
    capsuleCount: 1,
    composedAt: 1,
  };
  const openDelete = (name: string) => async (): Promise<void> =>
    press(await screen.findByRole("button", { name: `Delete ${name}` }));
  const openRemoval = async (): Promise<void> => {
    await press(await screen.findByRole("button", { name: "More for Pod" }));
    await press(screen.getByRole("menuitem", { name: "Remove documents from pod" }));
  };
  const CONFIRMED = [
    ["Delete of a pod", openDelete("Pod"), "Delete pod", "Delete Pod"],
    ["Delete of a collection", openDelete("Shelf"), "Delete collection", "Delete Shelf"],
    ["Remove documents", openRemoval, "Remove", "More for Pod"],
  ] as const;

  it.each(CONFIRMED)(
    "goes from a confirmed %s to the page's heading and stays there once it is done",
    async (_name, open, confirm) => {
      const { send, request } = renderList(pod("ready"), [COLLECTION]);
      await open();
      await press(button(confirm));
      await afterFocusRestoration();
      expect(heading()).toHaveFocus();
      await request.resolve({ ok: true, capsuleId: ID });
      expect(send).toHaveBeenCalledTimes(1);
      await afterFocusRestoration();
      expect(heading()).toHaveFocus();
    },
  );

  it.each(CONFIRMED)(
    "stays on the page's heading when a confirmed %s fails",
    async (_name, open, confirm, trigger) => {
      const { request } = renderList(pod("ready"), [COLLECTION]);
      await open();
      await press(button(confirm));
      // The control that opened the question works again while the dialog still tries to return.
      await request.reject(new Error("offline"));
      expect(screen.getByText(/(^|— )offline$/)).toBeVisible();
      expect(button(trigger)).toBeEnabled();
      await afterFocusRestoration();
      expect(heading()).toHaveFocus();
    },
  );

  it.each(CONFIRMED)(
    "goes back to the control that opened the question when %s is cancelled",
    async (_name, open, _confirm, trigger) => {
      const { send } = renderList(pod("ready"), [COLLECTION]);
      await open();
      await press(button("Cancel"));
      await waitFor(() => expect(button(trigger)).toHaveFocus());
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each(CONFIRMED.slice(0, 2))(
    "goes to the page's heading when the notice of a failed %s is dismissed",
    async (_name, open, confirm) => {
      const { request } = renderList(pod("ready"), [COLLECTION]);
      await open();
      await press(button(confirm));
      await request.reject(new Error("offline"));
      await press(button("Dismiss error"));
      expect(screen.queryByText(/(^|— )offline$/)).toBeNull();
      expect(heading()).toHaveFocus();
    },
  );

  const OFFLINE = new Error("list offline");
  const RETRY = "Retry loading Knowledge Pods";

  it("keeps the focus on the list's Retry while it reads, and when it fails again", async () => {
    const { fetchPods } = renderList(OFFLINE);
    const retry = await screen.findByRole("button", { name: RETRY });
    const read = deferred<{ capsules: CapsuleListEntry[] }>();
    fetchPods.mockReturnValue(read.promise);
    await press(retry);
    await waitFor(() => expect(button(RETRY)).toHaveFocus());
    expect(button(RETRY)).toHaveAttribute("aria-disabled", "true");
    // One place says that the list is being read, so a second failure is news to a screen reader.
    expect(screen.getAllByText("Loading Knowledge Pods...")).toHaveLength(1);
    expect(screen.queryByText("list offline")).toBeNull();
    await userEvent.setup().keyboard("{Enter}");
    expect(fetchPods).toHaveBeenCalledTimes(2);

    await read.reject(OFFLINE);
    expect(screen.getByText("list offline").closest("[role=alert]")).toBeVisible();
    expect(button(RETRY)).toHaveFocus();
    expect(button(RETRY)).not.toHaveAttribute("aria-disabled");
  });

  it.each([
    ["has a pod", list(WAITING)],
    ["is empty", list()],
  ])("goes from the list's Retry to the page's heading when the list %s", async (_name, answer) => {
    const { fetchPods } = renderList(OFFLINE);
    const retry = await screen.findByRole("button", { name: RETRY });
    fetchPods.mockResolvedValue(answer);
    await press(retry);
    await waitFor(() => expect(screen.queryByRole("button", { name: RETRY })).toBeNull());
    await waitFor(() => expect(heading()).toHaveFocus());
  });

  const interrupted = (id: string, displayName: string): CapsuleListEntry => ({
    ...PROCESSING,
    id: id as KnowledgeCapsuleId,
    displayName,
    latestRun: { ...(PROCESSING.latestRun as Run), resumeJobId: `job-of-${id}` },
  });
  const INTERRUPTED = interrupted(ID, "Pod");
  /** Any other reload of the list; here the window is asked for its overview. */
  const readAgain = (): Promise<void> =>
    act(async () => void window.dispatchEvent(new Event(LOCAL_KNOWLEDGE_OVERVIEW_REQUESTED_EVENT)));

  it("continues an interrupted run only once, inert until the list shows the run", async () => {
    const { fetchPods, send } = renderList(INTERRUPTED);
    await press(await screen.findByRole("button", { name: "Continue: Pod" }));
    await waitFor(() => expect(button("Starting…: Pod")).toHaveFocus());
    expect(button("Starting…: Pod")).toHaveAttribute("aria-disabled", "true");
    expect(button("Delete Pod")).toBeDisabled();
    await userEvent.setup().keyboard("{Enter}");
    // A list read before the server took the run up changes nothing.
    await readAgain();
    await userEvent.setup().keyboard("{Enter}");
    expect(send).toHaveBeenCalledTimes(1);

    // The request itself is still open: it answers only when the run ends.
    fetchPods.mockResolvedValue(list(PROCESSING));
    await readAgain();
    expect(button("Pause: Pod")).toHaveFocus();
    expect(button("Pause: Pod")).not.toHaveAttribute("aria-disabled");
    expect(button("Delete Pod")).toBeEnabled();
  });

  it("stays inert after a continued run ended until the list no longer offers it", async () => {
    const { fetchPods, send, request } = renderList(INTERRUPTED);
    await press(await screen.findByRole("button", { name: "Continue: Pod" }));
    const read = deferred<{ capsules: CapsuleListEntry[] }>();
    fetchPods.mockReturnValue(read.promise);
    await request.resolve({ ok: true, capsuleId: ID });
    await userEvent.setup().keyboard("{Enter}");
    expect(send).toHaveBeenCalledTimes(1);
    await read.resolve(list(pod("ready", "succeeded")));
    expect(button("Use in chat: Pod")).toHaveFocus();
    expect(button("Use in chat: Pod")).not.toHaveAttribute("aria-disabled");
  });

  it("offers Continue again, with the focus, when the run could not be continued", async () => {
    const { send, request } = renderList(INTERRUPTED);
    await press(await screen.findByRole("button", { name: "Continue: Pod" }));
    await request.reject(new Error("offline"));
    expect(screen.getByText(/— offline$/)).toBeVisible();
    await waitFor(() => expect(button("Continue: Pod")).toHaveFocus());
    expect(button("Continue: Pod")).not.toHaveAttribute("aria-disabled");
    await userEvent.setup().keyboard("{Enter}");
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("keeps a continued pod inert while another one is continued", async () => {
    const { fetchPods, send } = renderList(INTERRUPTED);
    await screen.findByRole("button", { name: "Continue: Pod" });
    fetchPods.mockResolvedValue(list(INTERRUPTED, interrupted("cap-2", "Other")));
    await readAgain();
    await press(button("Continue: Pod"));
    await press(button("Continue: Other"));
    expect(send).toHaveBeenCalledTimes(2);
    await press(button("Starting…: Pod"));
    await press(button("Starting…: Other"));
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe("Search model change", () => {
  const NEEDED: EmbeddingMigrationStatusResponse = {
    active: { modelId: "old-embed" },
    activeConfigured: true,
    target: { modelId: "new-embed", revision: "rev-1" },
    needed: true,
    running: false,
    pods: [{ capsuleId: "cap-a", displayName: "Alpha", documentCount: 3, chunkCount: 9 }],
  };
  const RUNNING: EmbeddingMigrationStatusResponse = {
    ...NEEDED,
    running: true,
    run: { id: "run-1", target: { modelId: "new-embed" } },
    pods: [{ ...NEEDED.pods[0]!, choice: "reindex", state: "reindexing", embeddedCount: 4 }],
  };
  const SETTLED: EmbeddingMigrationStatusResponse = { ...NEEDED, needed: false };

  function Hub(): ReactNode {
    const heading = useRef<HTMLHeadingElement>(null);
    return (
      <>
        <h1 ref={heading} tabIndex={-1}>
          Knowledge Pods
        </h1>
        <EmbeddingMigrationPanel onPodsChanged={vi.fn()} fallbackFocusRef={heading} />
      </>
    );
  }
  const banner = (): HTMLElement => screen.getByRole("heading", { name: "Search model change" });

  async function openChoices(): Promise<void> {
    await press(await screen.findByRole("button", { name: "Choose what happens to each pod" }));
    await press(button("Continue"));
    const all = screen.getByRole("group", { name: "For all pods" });
    await userEvent.setup().click(within(all).getByRole("radio", { name: "Process again" }));
  }

  it("keeps the focus on Start processing until the change runs, then on its banner", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    const start = deferred<EmbeddingMigrationStatusResponse>();
    startMock.mockReturnValue(start.promise);
    render(<Hub />);
    await openChoices();
    await press(button("Start processing"));
    expect(button(/^starting/i)).toHaveFocus();

    await start.resolve(RUNNING);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(banner()).toHaveFocus();
  });

  it("keeps the focus on Start processing after a refusal", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    const start = deferred<EmbeddingMigrationStatusResponse>();
    startMock.mockReturnValue(start.promise);
    render(<Hub />);
    await openChoices();
    await press(button("Start processing"));
    await start.reject(new Error("offline"));
    expect(screen.getByRole("alert")).toBeVisible();
    expect(button("Start processing")).toHaveFocus();
  });

  it("goes to the dialog's title when a refusal leaves Start inactive", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    startMock.mockRejectedValue(new ApiError("MIGRATION_CHOICES_INCOMPLETE", "wording", 409));
    render(<Hub />);
    await openChoices();
    const added = { ...NEEDED.pods[0]!, capsuleId: "cap-b", displayName: "Beta" };
    fetchMock.mockResolvedValue({ ...NEEDED, pods: [...NEEDED.pods, added] });
    await press(button("Start processing"));
    await waitFor(() => expect(button("Start processing")).toBeDisabled());
    expect(
      screen.getByRole("heading", { name: "What should happen to each Knowledge Pod?" }),
    ).toHaveFocus();
  });

  it("keeps the focus on Stop processing until the run is gone, then on the banner", async () => {
    fetchMock.mockResolvedValue(RUNNING);
    const stop = deferred<EmbeddingMigrationStatusResponse>();
    cancelMock.mockReturnValue(stop.promise);
    render(<Hub />);
    await screen.findByRole("button", { name: "Stop processing" });
    await press(button("Stop processing"));
    await waitFor(() => expect(button(/^stopping/i)).toHaveFocus());

    fetchMock.mockResolvedValue(NEEDED);
    await stop.resolve(NEEDED);
    await waitFor(() => expect(screen.queryByRole("button", { name: /^stopping/i })).toBeNull());
    await waitFor(() => expect(banner()).toHaveFocus());
  });

  it("goes to the page's heading when the stopped change leaves nothing behind", async () => {
    fetchMock.mockResolvedValue(RUNNING);
    cancelMock.mockResolvedValue(SETTLED);
    render(<Hub />);
    await screen.findByRole("button", { name: "Stop processing" });
    fetchMock.mockResolvedValue(SETTLED);
    await press(button("Stop processing"));
    await waitFor(() => expect(screen.queryByText("Search model change")).toBeNull());
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Knowledge Pods" })).toHaveFocus(),
    );
  });

  it.each([
    ["the banner it brings", NEEDED, "Search model change"],
    ["the page's heading when nothing is open", SETTLED, "Knowledge Pods"],
  ])("goes from Check again to %s", async (_name, answer, heading) => {
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    render(<Hub />);
    await screen.findByRole("button", { name: "Check again" });
    const check = deferred<EmbeddingMigrationStatusResponse>();
    fetchMock.mockReturnValue(check.promise);
    await press(button("Check again"));
    await waitFor(() => expect(button("Check again")).toHaveFocus());

    await check.resolve(answer);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Check again" })).toBeNull());
    await waitFor(() => expect(screen.getByRole("heading", { name: heading })).toHaveFocus());
  });

  it("goes to the page's heading when the banner leaves together with Check again", async () => {
    fetchMock.mockResolvedValueOnce(RUNNING).mockRejectedValueOnce(new Error("offline"));
    cancelMock.mockRejectedValue(new Error("offline"));
    const { rerender } = render(<Hub />);
    await screen.findByRole("button", { name: "Stop processing" });
    fetchMock.mockRejectedValue(new Error("offline"));
    rerender(<Hub />);
    const check = await screen.findByRole("button", { name: "Check again" }, { timeout: 4_000 });
    fetchMock.mockResolvedValue(SETTLED);
    await press(check);
    await waitFor(() => expect(screen.queryByText("Search model change")).toBeNull());
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Knowledge Pods" })).toHaveFocus(),
    );
  });

  it("leaves the focus where the person moved it during the check", async () => {
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    render(
      <>
        <button type="button">Elsewhere</button>
        <Hub />
      </>,
    );
    await screen.findByRole("button", { name: "Check again" });
    const check = deferred<EmbeddingMigrationStatusResponse>();
    fetchMock.mockReturnValue(check.promise);
    await press(button("Check again"));
    button("Elsewhere").focus();
    await check.resolve(NEEDED);
    expect(banner()).toBeVisible();
    expect(button("Elsewhere")).toHaveFocus();
  });
});

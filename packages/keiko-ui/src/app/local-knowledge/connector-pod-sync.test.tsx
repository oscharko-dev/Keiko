// A pod that only Jira or Confluence fills has no folder. Its row and its page offer the sync where a
// pod with documents of its own offers a run over them.

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AtlassianSyncJobState, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { notifyGatewayConfigUpdated } from "@/app/components/desktop/widgets/shared/gatewaySetupBus";
import { ApiError } from "@/lib/api";
import {
  defaultAtlassianConnectorsClient,
  type AtlassianSyncJobResult,
} from "@/lib/atlassian-connectors-api";
import * as gitHubConnectorsApi from "@/lib/github-connectors-api";
import * as gitHubPodsApi from "@/lib/github-pods-api";
import { I18N_STORAGE_KEY, I18nProvider } from "@/lib/i18n";
import * as knowledgeApi from "@/lib/local-knowledge-api";
import type { CapsuleDetail as Detail, CapsuleListEntry } from "@/lib/local-knowledge-api";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import { CapsuleDetail } from "./[capsuleId]/capsule-detail";
import { ConnectorGraph } from "./connector-graph";
import { resetPodSyncs, startPodSync } from "./pod-sync";

vi.mock("next/navigation", () => ({
  useRouter: (): { readonly push: () => void; readonly replace: () => void } => ({
    push: vi.fn(),
    replace: vi.fn(),
  }),
  useSearchParams: (): URLSearchParams => new URLSearchParams(),
  usePathname: (): string => "/local-knowledge",
}));

const ID = "connector-pod-1" as KnowledgeCapsuleId;
const AUTH_REF = "atlassian-cred:wiki";

const startSync = vi.spyOn(defaultAtlassianConnectorsClient, "startSync");
const cancelSync = vi.spyOn(defaultAtlassianConnectorsClient, "cancelSyncJob");
const getSyncJob = vi.spyOn(defaultAtlassianConnectorsClient, "getSyncJob");
const startIndexing = vi.spyOn(knowledgeApi, "startIndexing");
const refresh = vi.spyOn(knowledgeApi, "refreshCapsuleChangedFiles");
const repair = vi.spyOn(knowledgeApi, "repairCapsuleFailedFiles");
const resume = vi.spyOn(knowledgeApi, "resumeCapsuleLargeDocuments");

function ended(state: object): AtlassianSyncJobResult {
  return { job: { jobId: "job-1", ...state } as AtlassianSyncJobState, capsuleId: ID };
}

beforeEach(() => {
  vi.spyOn(knowledgeApi, "fetchEmbeddingMigration").mockResolvedValue({
    active: { modelId: "current" },
    activeConfigured: true,
    running: false,
    needed: false,
    pods: [],
  });
  vi.spyOn(defaultAtlassianConnectorsClient, "listConnectors").mockResolvedValue([]);
  vi.spyOn(gitHubPodsApi, "listGitHubPods").mockResolvedValue([]);
  vi.spyOn(gitHubConnectorsApi, "listGitHubConnections").mockResolvedValue({ connections: [] });
  startSync.mockReset().mockResolvedValue(ended({ status: "succeeded" }));
  cancelSync.mockReset().mockResolvedValue(ended({ status: "cancelled" }));
  getSyncJob.mockReset().mockResolvedValue(ended({ status: "cancelled" }));
  for (const run of [startIndexing, refresh, repair, resume]) {
    run.mockReset().mockRejectedValue(new Error("a folder run was started"));
  }
});

afterEach(() => {
  // No step of a connector pod may start a run over a folder it does not have.
  for (const run of [startIndexing, refresh, repair, resume]) expect(run).not.toHaveBeenCalled();
  resetPodSyncs();
  window.localStorage.removeItem(I18N_STORAGE_KEY);
});

function pod(overrides: Partial<CapsuleListEntry> = {}): CapsuleListEntry {
  return {
    id: ID,
    displayName: "Team Wiki",
    lifecycleState: "stale",
    sourceCount: 1,
    updatedAt: 1,
    connectorAuthRef: AUTH_REF,
    ...overrides,
  };
}

function renderOverview(
  first: CapsuleListEntry | undefined,
  afterSync = first,
  onOpenModelSettings?: () => void,
): void {
  const fetchCapsules = vi
    .fn()
    .mockResolvedValueOnce({ capsules: first === undefined ? [] : [first] })
    .mockResolvedValue({ capsules: afterSync === undefined ? [] : [afterSync] });
  render(
    <I18nProvider>
      <ConnectorGraph
        fetchCapsulesImpl={fetchCapsules}
        {...(onOpenModelSettings === undefined ? {} : { onOpenModelSettings })}
      />
    </I18nProvider>,
  );
}

describe("the overview row of a connector pod", () => {
  it("starts the sync of this pod, shows it at work and reads the pods again at its end", async () => {
    let finish!: (result: AtlassianSyncJobResult) => void;
    startSync.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const user = userEvent.setup();
    renderOverview(pod(), pod({ lifecycleState: "ready" }));

    const start = await screen.findByRole("button", { name: "Start sync: Team Wiki" });
    expect(screen.getByTestId("pod-row-state")).toHaveTextContent("Needs processing");
    expect(screen.queryByRole("button", { name: /^Process now/u })).toBeNull();
    start.focus();
    await user.keyboard("{Enter}");

    expect(startSync).toHaveBeenCalledWith(AUTH_REF, { capsuleId: ID });
    const working = await screen.findByRole("button", { name: "Syncing…: Team Wiki" });
    await waitFor(() => {
      expect(working).toHaveFocus();
    });
    await user.click(working);
    expect(startSync).toHaveBeenCalledTimes(1);
    // A sync can take minutes: the pod can still be opened or deleted.
    expect(screen.getByRole("button", { name: "Delete Team Wiki" })).toBeEnabled();

    finish(ended({ status: "succeeded" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Use in chat: Team Wiki" })).toHaveFocus();
    });
  });

  it("says why a sync failed, offers it again and hands the focus on when the notice closes", async () => {
    startSync.mockResolvedValue(ended({ status: "failed", failureReason: "auth-failed" }));
    const user = userEvent.setup();
    renderOverview(pod());
    await user.click(await screen.findByRole("button", { name: "Start sync: Team Wiki" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The sync of “Team Wiki” failed");
    expect(alert).toHaveTextContent("Re-verify the connector credential");
    expect(screen.getByRole("button", { name: "Start sync: Team Wiki" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("heading", { name: "Knowledge Pods" })).toHaveFocus();
  });

  it.each([
    ["SYNC_ALREADY_RUNNING", "“Team Wiki” is already being synced"],
    ["CREDENTIAL_NOT_FOUND", "“Team Wiki” can no longer be synced"],
  ])("does not call %s a failure", async (code, title) => {
    startSync.mockRejectedValue(new ApiError(code, "server sentence", 409));
    const user = userEvent.setup();
    renderOverview(pod());
    await user.click(await screen.findByRole("button", { name: "Start sync: Team Wiki" }));
    expect(await screen.findByText(title)).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("opens Models from the setup hint when the sync has no search model", async () => {
    startSync.mockRejectedValue(new ApiError("EMBEDDING_UNAVAILABLE", "server sentence", 409));
    const onOpenModelSettings = vi.fn();
    const user = userEvent.setup();
    const wiki = pod();
    renderOverview(wiki, wiki, onOpenModelSettings);

    await user.click(await screen.findByRole("button", { name: "Start sync: Team Wiki" }));
    expect(await screen.findByText("Activate a search model to process documents")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Open Settings › Models" }));
    expect(onOpenModelSettings).toHaveBeenCalledOnce();

    act(() => notifyGatewayConfigUpdated());

    expect(screen.queryByText("Activate a search model to process documents")).toBeNull();
    expect(startSync).toHaveBeenCalledOnce();
  });

  it("speaks German", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    await loadOptionalWidgetMessages("de");
    startSync.mockResolvedValue(ended({ status: "partial", failureReasons: ["indexing-failed"] }));
    const user = userEvent.setup();
    renderOverview(pod());
    await user.click(await screen.findByRole("button", { name: "Sync starten: Team Wiki" }));
    const title = await screen.findByText("Der Sync von „Team Wiki“ ist unvollständig");
    expect(title.closest("section")).toHaveAttribute("data-tone", "warn");
    expect(title.closest("section")).toHaveTextContent("Suchmodell");
  });
});

function detail(state: string, health: object = {}, jobs: readonly object[] = []): Detail {
  const embeddingModelIdentity = { provider: "openai", modelId: "m", vectorDimensions: 8 };
  return {
    connectorAuthRef: AUTH_REF,
    capsule: {
      id: ID,
      displayName: "Team Wiki",
      tags: [],
      sourceIds: ["s"],
      embeddingModelIdentity,
      lifecycleState: state,
      createdAt: 1,
      updatedAt: 1,
    },
    health: {
      capsuleId: ID,
      sourceIds: ["s"],
      lifecycleState: state,
      storageSizeBytes: 0,
      documentCount: 2,
      chunkCount: 0,
      vectorCount: 0,
      embeddingIdentity: embeddingModelIdentity,
      vectorCompatible: true,
      failedDocuments: 0,
      skippedDocuments: 0,
      unsupportedDocuments: 0,
      unsupportedGuidanceCodes: [],
      staleReasons: [],
      ...health,
    },
    sources: [
      {
        sourceId: "s",
        displayName: "confluence",
        scope: { kind: "files", rootPath: "/keiko-connector-pod/1", files: ["pages/1.html"] },
        indexedCount: 0,
        failedCount: 0,
        skippedCount: 0,
      },
    ],
    parserDiagnostics: [],
    indexingJobs: jobs,
  } as unknown as Detail;
}

function renderPage(data: Detail): { readonly container: HTMLElement } {
  const fetchDetailImpl = (): Promise<Detail> => Promise.resolve(data);
  return render(
    <CapsuleDetail
      capsuleId={ID}
      fetchDetailImpl={fetchDetailImpl}
      actionImpls={{ fetchCapsuleDetailImpl: fetchDetailImpl }}
    />,
  );
}

it.each(["overview", "detail"] as const)(
  "keeps its Syncing step until it has the provider job identity in %s",
  async (view) => {
    startSync.mockReturnValue(new Promise(() => undefined));
    act(() => void startPodSync(ID, AUTH_REF));
    if (view === "overview") {
      renderOverview(pod({ lifecycleState: "indexing" }));
    } else {
      const active = { jobId: "job-1", state: "active", sourceCount: 1 };
      const run = {
        id: active.jobId,
        status: "running",
        startedAt: 1,
        totalDocuments: 2,
        processedDocuments: 1,
        failedDocuments: 0,
        skippedDocuments: 0,
      };
      renderPage(detail("indexing", { indexingRecovery: active }, [run]));
      expect(await screen.findByTestId("pod-run-time")).toBeVisible();
    }

    const step = await screen.findByRole("button", { name: "Syncing…: Team Wiki" });
    expect(step).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByRole("button", { name: /Pause/u })).toBeNull();
  },
);

it.each(["overview", "detail"] as const)(
  "pauses an active connector job from a fresh %s without starting another",
  async (view) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      getSyncJob.mockResolvedValueOnce(ended({ status: "running" }));
      await act(async () => {
        if (view === "overview") renderOverview(pod({ activeSyncJobId: "job-1" }), pod());
        else renderPage(Object.assign(detail("stale"), { activeSyncJobId: "job-1" }));
      });

      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "Pause: Team Wiki" })),
      );

      expect(startSync).not.toHaveBeenCalled();
      expect(cancelSync).toHaveBeenCalledExactlyOnceWith("job-1");
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      expect(getSyncJob.mock.calls).toEqual([["job-1"], ["job-1"]]);
      expect(screen.getByText("Sync paused for “Team Wiki”")).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  },
);

it("finds a Sync started elsewhere when the open overview regains focus", async () => {
  getSyncJob.mockResolvedValueOnce(ended({ status: "running" }));
  await act(async () => renderOverview(pod(), pod({ activeSyncJobId: "job-1" })));
  expect(screen.getByRole("button", { name: "Start sync: Team Wiki" })).toBeVisible();

  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });

  expect(await screen.findByRole("button", { name: "Pause: Team Wiki" })).toBeVisible();
  expect(getSyncJob).toHaveBeenCalledExactlyOnceWith("job-1");
  expect(startSync).not.toHaveBeenCalled();
});

it("finds the first connector Sync after focus returns to a previously empty overview", async () => {
  getSyncJob.mockResolvedValueOnce(ended({ status: "running" }));
  await act(async () => renderOverview(undefined, pod({ activeSyncJobId: "job-1" })));
  expect(screen.queryByRole("button", { name: "Pause: Team Wiki" })).toBeNull();

  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });

  expect(await screen.findByRole("button", { name: "Pause: Team Wiki" })).toBeVisible();
  expect(getSyncJob).toHaveBeenCalledExactlyOnceWith("job-1");
});

it("does not offer Pause for a completed job in an older Pod snapshot", async () => {
  await act(async () => renderOverview(pod({ activeSyncJobId: "job-1" })));

  expect(getSyncJob).toHaveBeenCalledExactlyOnceWith("job-1");
  expect(screen.getByRole("button", { name: "Start sync: Team Wiki" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Pause: Team Wiki" })).toBeNull();
  expect(cancelSync).not.toHaveBeenCalled();
});

it.each(["overview", "detail"] as const)(
  "pauses the admitted connector job in %s",
  async (view) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      startSync.mockResolvedValue(ended({ status: "running" }));
      await act(async () => {
        if (view === "overview") renderOverview(pod());
        else renderPage(detail("stale"));
      });
      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "Start sync: Team Wiki" })),
      );
      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "Pause: Team Wiki" })),
      );
      expect(cancelSync).toHaveBeenCalledExactlyOnceWith("job-1");
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      expect(getSyncJob).toHaveBeenCalledExactlyOnceWith("job-1");
      expect(screen.getByText("Sync paused for “Team Wiki”")).toBeVisible();
      expect(screen.getByRole("button", { name: "Start sync: Team Wiki" })).toBeVisible();
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each(["overview", "detail"] as const)(
  "uses the search-model wait notice in %s",
  async (view) => {
    startSync.mockResolvedValue(
      ended({ status: "failed", failureReason: "search-model-change-open" }),
    );
    if (view === "overview") renderOverview(pod());
    else renderPage(detail("stale"));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Start sync: Team Wiki" }));
    expect(await screen.findByText("The search model was being changed")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  },
);

describe("the page of a connector pod", () => {
  it("offers the sync in its header and no run over a folder anywhere", async () => {
    const user = userEvent.setup();
    const { container } = renderPage(detail("stale"));
    const start = await screen.findByRole("button", { name: "Start sync: Team Wiki" });
    expect(screen.queryByRole("button", { name: "Process now: this Knowledge Pod" })).toBeNull();
    expect(screen.queryByText("Maintenance")).toBeNull();
    expect(await axe(container)).toHaveNoViolations();

    startSync.mockResolvedValue(ended({ status: "failed", failureReason: "timeout" }));
    await user.click(start);
    expect(startSync).toHaveBeenCalledWith(AUTH_REF, { capsuleId: ID });
    expect(await screen.findByRole("alert")).toHaveTextContent("The sync timed out");
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.getByRole("button", { name: "Start sync: Team Wiki" })).toHaveFocus();
  });

  it("starts the sync from the menu of a ready pod, which keeps its chat meanwhile", async () => {
    startSync.mockReturnValue(new Promise(() => undefined));
    const user = userEvent.setup();
    renderPage(detail("ready", { vectorCount: 4 }));
    await user.click(await screen.findByRole("button", { name: "More for Team Wiki" }));
    expect(screen.queryByRole("menuitem", { name: /Process changes/u })).toBeNull();
    await user.click(screen.getByRole("menuitem", { name: "Start sync" }));
    expect(startSync).toHaveBeenCalledWith(AUTH_REF, { capsuleId: ID });
    expect(await screen.findByRole("button", { name: "Syncing…: Team Wiki" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Use in chat: Team Wiki" })).toBeEnabled();
  });

  it("reads documents that failed again with the sync", async () => {
    const user = userEvent.setup();
    renderPage(detail("ready", { vectorCount: 4, failedDocuments: 1 }));
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(startSync).toHaveBeenCalledWith(AUTH_REF, { capsuleId: ID }));
  });

  it("starts an interrupted pod's sync again instead of continuing a run", async () => {
    const run = { id: "job-1", status: "running", startedAt: 1, totalDocuments: 2 };
    const data = detail(
      "indexing",
      { indexingRecovery: { jobId: "job-1", state: "resumable", sourceCount: 1 } },
      [{ ...run, processedDocuments: 0, failedDocuments: 0, skippedDocuments: 0 }],
    );
    renderPage(data);
    expect(await screen.findByRole("button", { name: "Start sync: Team Wiki" })).toBeEnabled();
    expect(screen.getByTestId("pod-page-state")).toHaveTextContent("Interrupted");
    expect(screen.queryByRole("button", { name: /interrupted processing/u })).toBeNull();
  });

  it("offers no continuation of a large document", async () => {
    const data: Detail = {
      ...detail("ready", { vectorCount: 4 }),
      largeDocumentHealth: {
        progress: [{ documentId: "d", safeDisplayName: "Page", phase: "embedding" }],
        resumableDocuments: ["d"],
        partialCoverageDocuments: 0,
        qualityWarnings: [],
      } as unknown as NonNullable<Detail["largeDocumentHealth"]>,
    };
    renderPage(data);
    const technical = await screen.findByTestId("pod-technical-details");
    expect(within(technical).getByText("Page")).toBeInTheDocument();
    expect(within(technical).queryByRole("button", { name: /resume/iu, hidden: true })).toBeNull();
  });
});

// Issue #197 — unit tests for the ConnectorGraph component.
// Uses vitest + React Testing Library (jsdom) matching the existing test pattern.
// jest-axe WCAG check at the end per GroundedAnswer.a11y.test.tsx pattern.

import detailStyles from "./capsule-detail.module.css";
import {
  act,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AnchorHTMLAttributes, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import * as knowledgeApi from "@/lib/local-knowledge-api";
import {
  defaultAtlassianConnectorsClient,
  type AtlassianConnectorMetadata,
} from "@/lib/atlassian-connectors-api";
import * as gitHubConnectorsApi from "@/lib/github-connectors-api";
import * as gitHubPodsApi from "@/lib/github-pods-api";
import { ConnectorGraph } from "./connector-graph";
import { ApiError } from "@/lib/api";
import {
  LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT,
  LOCAL_KNOWLEDGE_CONNECTOR_DRAG_TYPE,
  LOCAL_KNOWLEDGE_OVERVIEW_REQUESTED_EVENT,
  LOCAL_KNOWLEDGE_USE_IN_CHAT_EVENT,
  type LocalKnowledgeConnectorDropDetail,
  type LocalKnowledgeUseInChatDetail,
} from "./connector-drag";
import type {
  CapsulesResponse,
  CapsuleSetsResponse,
  CapsuleActionResponse,
  CapsuleDetailResponse,
  CapsuleSetActionResponse,
  CapsuleListEntry,
  CapsuleSetListEntry,
} from "@/lib/local-knowledge-api";
import type {
  CapsuleSetId,
  KnowledgeCapsuleId,
  CapsuleLifecycleState,
} from "@oscharko-dev/keiko-contracts";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { I18N_STORAGE_KEY, I18nProvider } from "@/lib/i18n";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticWriter,
} from "@/lib/client-diagnostics";

const pushMock = vi.fn();
const emptySearchParams = new URLSearchParams();

type MockLinkProps = AnchorHTMLAttributes<HTMLAnchorElement> & {
  readonly href: string;
  readonly children: ReactNode;
};

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: MockLinkProps) => (
    <a href={href} onClick={(event) => event.preventDefault()} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock }),
  useSearchParams: (): URLSearchParams => emptySearchParams,
}));

const originalPlatform = window.navigator.platform;

function stubPlatform(platform: string): void {
  Object.defineProperty(window.navigator, "platform", {
    value: platform,
    configurable: true,
  });
}

beforeEach(() => {
  pushMock.mockReset();
  // No search model change is under way; an unanswered read would show its own notice.
  vi.spyOn(knowledgeApi, "fetchEmbeddingMigration").mockResolvedValue({
    active: { modelId: "current" },
    activeConfigured: true,
    running: false,
    needed: false,
    pods: [],
  });
  // Jira and GitHub answer that they have no Pod; a test about their reads holds or fails them.
  vi.spyOn(defaultAtlassianConnectorsClient, "listConnectors").mockResolvedValue([]);
  vi.spyOn(gitHubPodsApi, "listGitHubPods").mockResolvedValue([]);
  vi.spyOn(gitHubConnectorsApi, "listGitHubConnections").mockResolvedValue({ connections: [] });
});

afterEach(() => {
  resetClientDiagnosticWriter();
  window.localStorage.removeItem(I18N_STORAGE_KEY);
  stubPlatform(originalPlatform);
});

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

function makeCapsuleId(suffix: string): KnowledgeCapsuleId {
  return `cap-${suffix}` as KnowledgeCapsuleId;
}

function makeCapsuleSetId(suffix: string): CapsuleSetId {
  return `set-${suffix}` as CapsuleSetId;
}

function makeCapsule(overrides: Partial<CapsuleListEntry> = {}): CapsuleListEntry {
  return {
    id: makeCapsuleId("1"),
    displayName: "My Capsule",
    lifecycleState: "ready",
    sourceCount: 2,
    updatedAt: 1_000_000,
    ...overrides,
  };
}

function makeCapsuleSet(overrides: Partial<CapsuleSetListEntry> = {}): CapsuleSetListEntry {
  return {
    id: makeCapsuleSetId("1"),
    displayName: "Release Set",
    capsuleCount: 2,
    composedAt: 1_000_001,
    ...overrides,
  };
}

function okAction(capsuleId: KnowledgeCapsuleId): Promise<CapsuleActionResponse> {
  return Promise.resolve({ ok: true, capsuleId });
}

function createdPod(id: KnowledgeCapsuleId, displayName: string): CapsuleDetailResponse {
  return {
    capsule: {
      id,
      displayName,
      tags: [],
      sourceIds: [],
      retrievalEffort: "default",
      outputMode: "snippets",
      answerGroundingPolicy: "require-citations",
      embeddingModelIdentity: {
        provider: "openai-compatible:test",
        modelId: "test-embedding",
        vectorDimensions: 8,
        vectorMetric: "cosine",
      },
      lifecycleState: "draft",
      storageReference: `capsules/${id}`,
      createdAt: 1,
      updatedAt: 1,
    },
  };
}

function okSetAction(capsuleSetId: CapsuleSetId): Promise<CapsuleSetActionResponse> {
  return Promise.resolve({ ok: true, capsuleSetId });
}

// Default injectable stubs
function requestOverview(): void {
  act(() => {
    window.dispatchEvent(new Event(LOCAL_KNOWLEDGE_OVERVIEW_REQUESTED_EVENT));
  });
}

function holdRead<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function emptyFetch(): Promise<CapsulesResponse> {
  return Promise.resolve({ capsules: [] });
}

function fetchWith(capsules: readonly CapsuleListEntry[]): () => Promise<CapsulesResponse> {
  return () => Promise.resolve({ capsules });
}

function fetchSetsWith(
  capsuleSets: readonly CapsuleSetListEntry[],
): () => Promise<CapsuleSetsResponse> {
  return () => Promise.resolve({ capsuleSets });
}

type User = ReturnType<typeof userEvent.setup>;

/** Opens a row's or the header's menu and chooses one entry. */
async function chooseFromMenu(user: User, menu: string, item: string | RegExp): Promise<void> {
  await user.click(await screen.findByRole("button", { name: menu }));
  await user.click(screen.getByRole("menuitem", { name: item }));
}

/** The menu entries of one trigger, closed again afterwards. */
async function menuEntries(user: User, menu: string): Promise<readonly string[]> {
  await user.click(await screen.findByRole("button", { name: menu }));
  const entries = screen.getAllByRole("menuitem").map((item) => item.textContent);
  await user.keyboard("{Escape}");
  return entries;
}

function installWorkspace(): HTMLElement {
  const workspace = document.createElement("main");
  workspace.className = "workspace";
  workspace.getBoundingClientRect = () =>
    ({
      left: 100,
      right: 900,
      top: 50,
      bottom: 750,
      width: 800,
      height: 700,
      x: 100,
      y: 50,
      toJSON: () => undefined,
    }) as DOMRect;
  document.body.appendChild(workspace);
  return workspace;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("ConnectorGraph — empty state", () => {
  it("shows the create-pod call-to-action when there are no pods", async () => {
    render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} />);

    await waitFor(() => {
      expect(screen.getByTestId("empty-state")).toBeInTheDocument();
    });

    // The primary CTA button
    const ctaButton = screen.getByRole("button", {
      name: /create your first Knowledge Pod/i,
    });
    expect(ctaButton).toBeInTheDocument();

    // The permanently-disabled "Connect to existing capsule" placeholder was
    // removed until the feature exists (uiux-fix F032, C149/C227).
    expect(screen.queryByRole("button", { name: /connect to an existing capsule/i })).toBeNull();

    // One "Create pod" button in the header opens the kinds (design-system/knowledge-pods.html#create).
    expect(screen.getByRole("button", { name: "Create pod" })).toHaveAttribute(
      "aria-haspopup",
      "menu",
    );
    expect(screen.queryByRole("button", { name: /^create Knowledge Pod$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /combine/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /add html manual/i })).toBeNull();
  });

  it("does not render the former pipeline visualization", async () => {
    render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} />);

    await waitFor(() => {
      expect(screen.getByTestId("empty-state")).toBeInTheDocument();
    });

    expect(screen.queryByRole("list", { name: /pipeline nodes/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/connector pipeline diagram/i)).not.toBeInTheDocument();
    expect(screen.queryByText("Files Window")).not.toBeInTheDocument();
    expect(screen.queryByText("Conversation Center")).not.toBeInTheDocument();
  });

  it("opens an in-app create dialog instead of using window.prompt", async () => {
    const user = userEvent.setup();
    const promptSpy = vi.spyOn(window, "prompt");
    render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} />);

    await waitFor(() => {
      expect(screen.getByTestId("empty-state")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /create your first Knowledge Pod/i }));

    expect(promptSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: /new Knowledge Pod/i })).toBeInTheDocument();
    promptSpy.mockRestore();
  });

  it("renders the create dialog in German while keeping Knowledge Pod as feature name", async () => {
    const user = userEvent.setup();
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    render(
      <I18nProvider>
        <ConnectorGraph fetchCapsulesImpl={emptyFetch} />
      </I18nProvider>,
    );

    const createButton = await screen.findByRole("button", {
      name: "Ersten Knowledge Pod erstellen",
    });
    await user.click(createButton);

    const dialog = await screen.findByRole("dialog", { name: "Neuer Knowledge Pod" });
    await waitFor(() => {
      expect(within(dialog).getByText(/Benenne diesen Knowledge Pod/i)).toBeInTheDocument();
    });
    expect(within(dialog).getByLabelText(/^Name$/u)).toBeInTheDocument();
    expect(within(dialog).queryByRole("radiogroup")).toBeNull();
    expect(screen.queryByRole("button", { name: "HTML-Handbuch hinzufügen" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Pod erstellen" })).toBeInTheDocument();
  });
});

// FU-1223-04.10: "No Knowledge Pods yet" is a statement about every kind of Pod. It may be made only
// once each list was read, and never about a list that is still being read or could not be read.
describe.each(["Jira", "GitHub"] as const)("ConnectorGraph — %s list not read", (kind) => {
  const readOf = (): MockInstance<() => Promise<readonly never[]>> =>
    (kind === "Jira"
      ? vi.spyOn(defaultAtlassianConnectorsClient, "listConnectors")
      : vi.spyOn(gitHubPodsApi, "listGitHubPods")) as unknown as MockInstance<
      () => Promise<readonly never[]>
    >;
  const loadingLine = (): HTMLElement | null => screen.queryByText("Loading Knowledge Pods...");

  /** Renders the overview and waits until the person's own list has been read, without a pod. */
  async function renderWithOwnListRead(): Promise<void> {
    const own = holdRead<CapsulesResponse>();
    render(
      <ConnectorGraph
        fetchCapsulesImpl={() => own.promise}
        fetchCapsuleSetsImpl={fetchSetsWith([])}
      />,
    );
    await act(async () => own.resolve({ capsules: [] }));
  }

  it("says that the Pods are loading until the list was read, then that there are none", async () => {
    const held = holdRead<readonly never[]>();
    readOf().mockReturnValue(held.promise);
    await renderWithOwnListRead();

    expect(screen.queryByTestId("empty-state")).toBeNull();
    expect(loadingLine()).toBeVisible();
    expect(screen.getByRole("region", { name: "All pods" })).toHaveAttribute("aria-busy", "true");

    await act(async () => held.resolve([]));
    expect(await screen.findByTestId("empty-state")).toBeVisible();
    expect(loadingLine()).toBeNull();
    expect(screen.getByRole("region", { name: "All pods" })).toHaveAttribute("aria-busy", "false");
  });

  it("leaves a failed list to its group, also while Retry reads it again", async () => {
    const user = userEvent.setup();
    const held = holdRead<readonly never[]>();
    readOf().mockRejectedValueOnce(new Error("offline")).mockReturnValue(held.promise);
    await renderWithOwnListRead();

    const group = await screen.findByRole("region", { name: kind });
    expect(await within(group).findByRole("alert")).toBeVisible();
    await waitFor(() => expect(loadingLine()).toBeNull());
    expect(screen.queryByTestId("empty-state")).toBeNull();

    await user.click(within(group).getByRole("button", { name: "Retry" }));
    expect(within(group).queryByRole("alert")).toBeNull();
    expect(screen.queryByTestId("empty-state")).toBeNull();
    expect(loadingLine()).toBeNull();

    await act(async () => held.resolve([]));
    expect(await screen.findByTestId("empty-state")).toBeVisible();
  });

  it("keeps the empty state while a list known to be empty is refreshed, until that fails", async () => {
    const read = readOf();
    await renderWithOwnListRead();
    expect(await screen.findByTestId("empty-state")).toBeVisible();

    const held = holdRead<readonly never[]>();
    read.mockReturnValue(held.promise);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(screen.getByTestId("empty-state")).toBeVisible();
    expect(loadingLine()).toBeNull();

    await act(async () => held.reject(new Error("offline")));
    await waitFor(() => expect(screen.queryByTestId("empty-state")).toBeNull());
  });

  it("shows the person's own Pods at once while the list is still being read", async () => {
    readOf().mockReturnValue(holdRead<readonly never[]>().promise);
    render(<ConnectorGraph fetchCapsulesImpl={fetchWith([makeCapsule()])} />);
    expect(await screen.findByRole("list", { name: "Knowledge Pod list" })).toBeVisible();
    expect(loadingLine()).toBeNull();
    expect(screen.queryByTestId("empty-state")).toBeNull();
  });
});

const JIRA_POD: AtlassianConnectorMetadata = {
  schemaVersion: "1",
  authRef: "synthetic-ref",
  provider: "jira",
  deployment: "data-center",
  authScheme: "bearer-pat",
  generation: 1,
  displayName: "Lab Jira",
  baseUrl: "https://jira.example.invalid",
  createdAt: 1,
  livePod: {
    kind: "jira-live",
    podId: "pod-one",
    authenticationGeneration: 1,
    verificationRevision: 1,
    verificationInProgress: false,
    verificationStatus: "ok",
    capabilities: ["live-read"],
  },
};
const GITHUB_POD: GitHubPodView = {
  id: "ce709380-30d3-4f4a-9c44-507157a34269",
  generation: 1,
  revision: 1,
  displayName: "Lab GitHub",
  connection: { id: "github:ce709380-30d3-4f4a-9c44-507157a34269", generation: 1 },
  connectionCurrent: true,
  repositories: [],
  defaultRepositoryId: 1,
  templateSource: { kind: "repository" },
};

/** The next reads of one kind's list, for a test to hold, fail or answer, and one Pod of it. */
function connectorList(kind: "Jira" | "GitHub"): {
  readonly read: MockInstance<() => Promise<readonly unknown[]>>;
  readonly pods: readonly unknown[];
} {
  const read =
    kind === "Jira"
      ? vi.spyOn(defaultAtlassianConnectorsClient, "listConnectors")
      : vi.spyOn(gitHubPodsApi, "listGitHubPods");
  return {
    read: read as unknown as MockInstance<() => Promise<readonly unknown[]>>,
    pods: kind === "Jira" ? [JIRA_POD] : [GITHUB_POD],
  };
}

/** The window gets the focus back, which reads the Jira and GitHub lists again. */
async function refreshConnectorLists(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
}

it("announces the processing count in German", async () => {
  window.localStorage.setItem(I18N_STORAGE_KEY, "de");
  render(
    <I18nProvider>
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([makeCapsule({ lifecycleState: "indexing" })])}
      />
    </I18nProvider>,
  );
  await waitFor(() => expect(podSummary()).toBe("1 Knowledge Pod, 1 wird eingelesen"));
});

it("does not announce an interrupted pod as being processed", async () => {
  const interrupted = makeCapsule({
    lifecycleState: "indexing",
    latestRun: {
      status: "running",
      startedAt: 1_000,
      totalDocuments: 1,
      processedDocuments: 0,
      failedDocuments: 0,
      skippedDocuments: 0,
      resumeJobId: "job-2",
      resumableDocuments: 1,
    },
  });
  render(<ConnectorGraph fetchCapsulesImpl={fetchWith([interrupted])} />);
  await waitFor(() => expect(podSummary()).toBe("1 Knowledge Pod"));
});

/** The overview's one summary for screen readers. */
function podSummary(): string | null | undefined {
  return screen
    .getAllByRole("status")
    .find((status) => status.classList.contains("visually-hidden"))?.textContent;
}

// FU-1223-04.10: what a screen reader hears counts every kind of Pod, and it never hears that
// there are none while a list is unread.
describe.each(["Jira", "GitHub"] as const)("ConnectorGraph — summary with the %s list", (kind) => {
  it("stays silent at 0 until the list was read, then says 0", async () => {
    const held = holdRead<readonly unknown[]>();
    connectorList(kind).read.mockReturnValue(held.promise);
    const own = holdRead<CapsulesResponse>();
    render(<ConnectorGraph fetchCapsulesImpl={() => own.promise} />);
    await act(async () => own.resolve({ capsules: [] }));
    expect(podSummary()).toBe("");

    await act(async () => held.resolve([]));
    expect(podSummary()).toBe("0 Knowledge Pods");
  });

  it("stays silent at 0 when the list failed, also while Retry reads it again", async () => {
    const user = userEvent.setup();
    const held = holdRead<readonly unknown[]>();
    const { read } = connectorList(kind);
    read.mockRejectedValueOnce(new Error("offline")).mockReturnValue(held.promise);
    render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} />);
    const group = await screen.findByRole("region", { name: kind });
    await waitFor(() => expect(screen.queryByText("Loading Knowledge Pods...")).toBeNull());
    expect(podSummary()).toBe("");

    await user.click(within(group).getByRole("button", { name: "Retry" }));
    expect(podSummary()).toBe("");
    await act(async () => held.resolve([]));
    expect(podSummary()).toBe("0 Knowledge Pods");
  });

  it.each(["en", "de"])("counts the Pod when only this list holds one (%s)", async (locale) => {
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    const { read, pods } = connectorList(kind);
    read.mockResolvedValue(pods);
    render(
      <I18nProvider>
        <ConnectorGraph fetchCapsulesImpl={emptyFetch} />
      </I18nProvider>,
    );
    await screen.findByRole("region", { name: kind });
    await waitFor(() => expect(podSummary()).toBe("1 Knowledge Pod"));
  });

  it("adds the Pod to the person's own, which it says while the list is still read", async () => {
    const { read, pods } = connectorList(kind);
    const held = holdRead<readonly unknown[]>();
    read.mockReturnValue(held.promise);
    render(<ConnectorGraph fetchCapsulesImpl={fetchWith([makeCapsule()])} />);
    await waitFor(() => expect(podSummary()).toBe("1 Knowledge Pod"));

    await act(async () => held.resolve(pods));
    expect(podSummary()).toBe("2 Knowledge Pods");
  });

  it("speaks from outside the list region, whose busy state would hold it back", async () => {
    const { read, pods } = connectorList(kind);
    read.mockResolvedValue(pods);
    render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} />);
    const summary = await screen.findByText("1 Knowledge Pod");
    expect(screen.getByRole("region", { name: "All pods" })).not.toContainElement(summary);
  });
});

// FU-1223-04.10: the empty state leaves by itself when a refresh changes what is known. The
// keyboard focus its button held goes to the page heading, whatever made the empty state leave.
describe("ConnectorGraph — focus when the empty state leaves", () => {
  async function focusCreateFirst(): Promise<void> {
    const button = await screen.findByRole("button", { name: "Create your first Knowledge Pod" });
    act(() => button.focus());
    expect(button).toHaveFocus();
  }
  const pageHeading = (): HTMLElement =>
    screen.getByRole("heading", { level: 1, name: "Knowledge Pods" });
  const emptyStateLeft = (): Promise<void> =>
    waitFor(() => expect(screen.queryByTestId("empty-state")).toBeNull());

  describe.each(["Jira", "GitHub"] as const)("after a refresh of the %s list", (kind) => {
    it("goes to the page heading when the refresh fails", async () => {
      render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} />);
      await focusCreateFirst();
      connectorList(kind).read.mockRejectedValue(new Error("offline"));
      await refreshConnectorLists();
      await emptyStateLeft();
      expect(pageHeading()).toHaveFocus();
    });

    it("goes to the page heading when the refresh finds a Pod", async () => {
      render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} />);
      await focusCreateFirst();
      const { read, pods } = connectorList(kind);
      read.mockResolvedValue(pods);
      await refreshConnectorLists();
      await emptyStateLeft();
      expect(pageHeading()).toHaveFocus();
    });

    it("leaves a focus that is elsewhere alone", async () => {
      render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} />);
      await focusCreateFirst();
      const menu = screen.getByRole("button", { name: "Create pod" });
      act(() => menu.focus());
      connectorList(kind).read.mockRejectedValue(new Error("offline"));
      await refreshConnectorLists();
      await emptyStateLeft();
      expect(menu).toHaveFocus();
    });

    it("goes to the page heading from the create dialog the button opened", async () => {
      const user = userEvent.setup();
      render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} />);
      await focusCreateFirst();
      await user.keyboard("{Enter}");
      const dialog = screen.getByRole("dialog", { name: "New Knowledge Pod" });
      connectorList(kind).read.mockRejectedValue(new Error("offline"));
      await refreshConnectorLists();
      await emptyStateLeft();
      expect(within(dialog).getByRole("textbox")).toHaveFocus();

      await user.keyboard("{Escape}");
      await waitFor(() => expect(pageHeading()).toHaveFocus());
    });
  });

  it("goes to the page heading when a refresh of the person's own list fails", async () => {
    const fetchCapsulesImpl = vi.fn(emptyFetch);
    render(<ConnectorGraph fetchCapsulesImpl={fetchCapsulesImpl} />);
    await focusCreateFirst();
    fetchCapsulesImpl.mockRejectedValue(new Error("offline"));
    requestOverview();
    await emptyStateLeft();
    expect(pageHeading()).toHaveFocus();
  });
});

// FU-1223-04.10: the design page said that the window says "loading" until every list was read.
// Each sentence it has now is held to the window here.
describe("ConnectorGraph — what the design page says about loading", () => {
  const loading = (): HTMLElement | null => screen.queryByText("Loading Knowledge Pods...");
  function overviewText(): string {
    const page = readFileSync(
      resolve(
        dirname(fileURLToPath(import.meta.url)),
        "../../../../../design-system/knowledge-pods.html",
      ),
      "utf8",
    );
    const start = page.indexOf('<section class="sec" id="overview">');
    return page.slice(start, page.indexOf("</p>", start)).replace(/\s+/gu, " ");
  }

  it("promises loading beside a failed own list to nobody, and shows none", async () => {
    expect(overviewText()).toContain(
      "That second case needs the person's own list to have been read: after it failed, only its own message speaks.",
    );
    const { read } = connectorList("Jira");
    read.mockReturnValue(holdRead<never>().promise);
    render(
      <ConnectorGraph fetchCapsulesImpl={vi.fn(() => Promise.reject(new Error("offline")))} />,
    );
    await screen.findByRole("button", { name: "Retry loading Knowledge Pods" });
    expect(loading()).toBeNull();
  });

  it("says loading while the person's own list is first read or retried, beside a Jira Pod too", async () => {
    expect(overviewText()).toContain(
      "The window says that the pods are loading while the person's own list is read for the first time or by Retry,",
    );
    const { read, pods } = connectorList("Jira");
    read.mockResolvedValue(pods);
    const own = holdRead<CapsulesResponse>();
    const fetchCapsulesImpl = vi.fn(() => own.promise);
    render(<ConnectorGraph fetchCapsulesImpl={fetchCapsulesImpl} />);
    await screen.findByRole("region", { name: "Jira" });
    expect(loading()).toBeVisible();

    await act(async () => own.reject(new Error("offline")));
    expect(loading()).toBeNull();
    fetchCapsulesImpl.mockReturnValue(holdRead<CapsulesResponse>().promise);
    await userEvent.click(screen.getByRole("button", { name: "Retry loading Knowledge Pods" }));
    expect(loading()).toBeVisible();
  });

  it("says loading for a first Jira or GitHub read only while no pod is shown", async () => {
    expect(overviewText()).toContain(
      "and while the Jira or GitHub list is read for the first time and no pod is shown yet.",
    );
    // Jira failed and says so itself; GitHub is still unread.
    connectorList("Jira").read.mockRejectedValue(new Error("offline"));
    connectorList("GitHub").read.mockReturnValue(holdRead<readonly unknown[]>().promise);
    const fetchCapsulesImpl = vi.fn(emptyFetch);
    render(<ConnectorGraph fetchCapsulesImpl={fetchCapsulesImpl} />);
    const jira = await screen.findByRole("region", { name: "Jira" });
    expect(await within(jira).findByRole("alert")).toBeVisible();
    expect(loading()).toBeVisible();

    fetchCapsulesImpl.mockImplementation(fetchWith([makeCapsule()]));
    requestOverview();
    await screen.findByRole("list", { name: "Knowledge Pod list" });
    expect(loading()).toBeNull();
  });

  it("leaves a list that could not be read to its own message", async () => {
    expect(overviewText()).toContain(
      "A list that could not be read says so itself: Jira and GitHub in their group, the person's own list in a message above the list.",
    );
    expect(overviewText()).not.toContain("Until then the window says that the pods are loading");
    connectorList("GitHub").read.mockRejectedValue(new Error("offline"));
    render(<ConnectorGraph fetchCapsulesImpl={() => Promise.reject(new Error("offline"))} />);
    const gitHub = await screen.findByRole("region", { name: "GitHub" });
    expect(await within(gitHub).findByRole("alert")).toBeVisible();
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
    expect(loading()).toBeNull();
  });
});

describe("ConnectorGraph — with capsules", () => {
  // 1.3.5 field report: the Jira Live Pods section came first and filled the page's height, so a
  // newly created Knowledge Pod appeared a screen below it. The person's own pods come first.
  it("lists the Knowledge Pods before the Jira Live Pods section", async () => {
    render(
      <ConnectorGraph fetchCapsulesImpl={fetchWith([makeCapsule({ displayName: "Policy" })])} />,
    );
    const list = await screen.findByRole("list", { name: "Knowledge Pod list" });
    const jira = screen.getByTestId("acx-panel");
    expect(list.compareDocumentPosition(jira) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(jira.className).toMatch(/cmpEmbedded/);
    expect(screen.getAllByRole("heading", { name: "Knowledge Pods" })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1, name: "Knowledge Pods" })).toBeVisible();
    expect(screen.getByRole("region", { name: "All pods" })).toContainElement(list);
    // The groups follow the kind order: Documents, then Jira, then GitHub, then Collections.
    expect(screen.getByRole("heading", { name: "Documents" })).toBeVisible();
    // One create button for every kind; no per-section create buttons in the overview.
    expect(screen.getAllByRole("button", { name: "Create pod" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Create Jira Pod" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Create GitHub Pod" })).toBeNull();
  });

  // #4612 W21: a clean installation without the standalone package offers both connections. They
  // are now kinds in the one Create pod menu, each with its mark and one line on what it is for.
  it("offers every kind of pod, with its purpose, from one Create pod menu on a clean hub", async () => {
    const user = userEvent.setup();
    render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} />);
    await user.click(await screen.findByRole("button", { name: "Create pod" }));
    const menu = screen.getByRole("menu");
    const entries = within(menu).getAllByRole("menuitem");
    expect(entries.map((entry) => entry.textContent)).toEqual([
      "DocumentsFiles and folders on this computer",
      "JiraIssues, live from your Jira",
      "GitHubRepositories, live from GitHub",
      "CollectionCreate a pod first; a collection asks several pods together.",
    ]);
  });

  it("opens the Documents create dialog from the Create pod menu", async () => {
    const user = userEvent.setup();
    render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} />);
    await chooseFromMenu(user, "Create pod", /^Documents/);
    expect(screen.getByRole("dialog", { name: "New Knowledge Pod" })).toBeVisible();
  });

  it("opens the Jira create form from the Create pod menu", async () => {
    const user = userEvent.setup();
    render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} />);
    await chooseFromMenu(user, "Create pod", /^Jira/);
    expect(await screen.findByLabelText("Address")).toBeVisible();
  });

  it("connects Jira in one dialog with the keyboard in its first field, closed by Escape", async () => {
    const user = userEvent.setup();
    render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} />);
    await chooseFromMenu(user, "Create pod", /^Jira/);
    const dialog = await screen.findByRole("dialog", { name: "Connect Jira" });
    expect(within(dialog).getByLabelText("Address")).toBeVisible();
    await waitFor(() => expect(within(dialog).getAllByRole("textbox")[0]).toHaveFocus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Connect Jira" })).toBeNull());
  });

  it("connects GitHub in the same dialog shell", async () => {
    const user = userEvent.setup();
    render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} />);
    await chooseFromMenu(user, "Create pod", /^GitHub/);
    const dialog = await screen.findByRole("dialog", { name: "Connect GitHub" });
    expect(within(dialog).getByRole("form", { name: "Create GitHub Pod" })).toBeVisible();
  });

  it("opens the GitHub Pod editor from the Create pod menu", async () => {
    const user = userEvent.setup();
    render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} />);
    await chooseFromMenu(user, "Create pod", /^GitHub/);
    expect(await screen.findByRole("form", { name: "Create GitHub Pod" })).toBeVisible();
  });

  it("disables Collection with its reason while there is no pod", async () => {
    const user = userEvent.setup();
    render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} />);
    await chooseFromMenu(user, "Create pod", /^Collection/);
    const collection = screen.getByRole("menuitem", { name: /^Collection/ });
    expect(collection).toHaveAttribute("aria-disabled", "true");
    expect(collection).toHaveTextContent("Create a pod first");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens the collection compose dialog from the Create pod menu once a pod exists", async () => {
    const user = userEvent.setup();
    render(<ConnectorGraph fetchCapsulesImpl={fetchWith([makeCapsule()])} />);
    await screen.findByRole("article", { name: "Knowledge Pod: My Capsule" });
    await chooseFromMenu(user, "Create pod", /^Collection/);
    expect(await screen.findByRole("dialog")).toBeVisible();
  });

  it("renders one row per capsule with the correct display name", async () => {
    const capsules = [
      makeCapsule({ id: makeCapsuleId("1"), displayName: "Alpha Docs" }),
      makeCapsule({ id: makeCapsuleId("2"), displayName: "Beta Notes", lifecycleState: "stale" }),
    ];
    render(<ConnectorGraph fetchCapsulesImpl={fetchWith(capsules)} />);

    await waitFor(() => {
      expect(screen.getByText("Alpha Docs")).toBeInTheDocument();
    });
    expect(screen.getByText("Beta Notes")).toBeInTheDocument();
  });

  it("reloads processing choices when Settings returns to the mounted overview", async () => {
    const held = holdRead<Awaited<ReturnType<typeof knowledgeApi.fetchEmbeddingMigration>>>();
    const current = {
      active: { modelId: "previous" },
      activeConfigured: true,
      running: false,
      needed: false,
      pods: [],
    };
    const read = vi
      .spyOn(knowledgeApi, "fetchEmbeddingMigration")
      .mockReturnValueOnce(held.promise)
      .mockResolvedValue({
        ...current,
        needed: true,
        target: { modelId: "next", revision: "rev-next" },
        pods: [{ capsuleId: "cap-1", displayName: "My Capsule", documentCount: 1, chunkCount: 2 }],
      });
    try {
      render(<ConnectorGraph fetchCapsulesImpl={fetchWith([makeCapsule()])} />);
      await screen.findByText("My Capsule");
      expect(read).toHaveBeenCalledTimes(1);
      const action = { name: "Choose what happens to each pod" };
      expect(screen.queryByRole("button", action)).toBeNull();
      requestOverview();
      expect(await screen.findByRole("button", action)).toBeVisible();
      expect(read.mock.calls[0]?.[0]?.signal?.aborted).toBe(true);
      await act(async () => {
        held.resolve(current);
        await held.promise;
      });
      expect(screen.getByRole("button", action)).toBeVisible();
    } finally {
      read.mockRestore();
    }
  });

  it.each(["ready", "error"])(
    "keeps the refreshed Pod list after an earlier %s response",
    async (outcome) => {
      const held = holdRead<CapsulesResponse>();
      const list = vi
        .fn(fetchWith([makeCapsule({ displayName: "Updated Pod" })]))
        .mockReturnValueOnce(held.promise);
      render(<ConnectorGraph fetchCapsulesImpl={list} />);
      requestOverview();
      const row = { name: "Knowledge Pod: Updated Pod" };
      expect(await screen.findByRole("article", row)).toBeVisible();
      await act(async () => {
        if (outcome === "ready") held.resolve({ capsules: [makeCapsule()] });
        else held.reject(new Error("Previous request failed"));
      });
      expect(screen.getByRole("article", row)).toBeVisible();
      expect(screen.queryByText("Previous request failed")).toBeNull();
    },
  );

  it("keeps a batched run quiet until its stored pause summary arrives", async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const run = {
      startedAt: 1_000,
      totalDocuments: 192,
      failedDocuments: 0,
      skippedDocuments: 0,
      resumableDocuments: 0,
    };
    const reading = (processedDocuments: number, searchModelWaitMs = 0): CapsulesResponse => ({
      capsules: [
        makeCapsule({
          lifecycleState: "indexing",
          latestRun: { ...run, status: "running", processedDocuments, searchModelWaitMs },
        }),
      ],
    });
    let snapshot = reading(0);
    const view = render(<ConnectorGraph fetchCapsulesImpl={async () => snapshot} />);
    const poll = async (next: CapsulesResponse): Promise<void> => {
      snapshot = next;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
    };
    try {
      await act(async () => {
        await Promise.resolve();
      });
      const live = "1 Knowledge Pod, 1 is being processed";
      expect(podSummary()).toBe(live);
      await poll(reading(64));
      expect(screen.getByText("Document 65 of 192")).toBeVisible();
      await poll(reading(64, 9_999));
      expect(screen.queryByText(/keeps waiting/u)).toBeNull();
      expect(podSummary()).toBe(live);
      await poll(reading(64, 12_000));
      expect(screen.getByText(/Keiko keeps waiting \(12 s\)/u)).toBeVisible();
      expect(podSummary()).toBe(live);
      await poll(reading(128));
      expect(screen.getByText("Document 129 of 192")).toBeVisible();
      expect(screen.queryByText(/keeps waiting/u)).toBeNull();
      expect(podSummary()).toBe(live);
      await poll({
        capsules: [
          makeCapsule({
            lifecycleState: "error",
            latestRun: {
              ...run,
              status: "cancelled",
              finishedAt: 21_000,
              processedDocuments: 128,
            },
          }),
        ],
      });
      expect(screen.getByText("128 of 192 done")).toBeVisible();
      expect(podSummary()).toBe("1 Knowledge Pod");
    } finally {
      view.unmount();
      await vi.advanceTimersToNextTimerAsync();
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps indexing polls behind a pending interactive overview refresh", async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const held = holdRead<CapsulesResponse>();
    const list = vi
      .fn(fetchWith([makeCapsule({ lifecycleState: "indexing" })]))
      .mockResolvedValueOnce({ capsules: [makeCapsule({ lifecycleState: "indexing" })] })
      .mockReturnValueOnce(held.promise);
    const view = render(<ConnectorGraph fetchCapsulesImpl={list} />);
    try {
      await act(async () => {
        await Promise.resolve();
      });
      requestOverview();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(list).toHaveBeenCalledTimes(2);
      await act(async () => {
        held.resolve({ capsules: [makeCapsule({ displayName: "Reloaded Pod" })] });
        await held.promise;
      });
      expect(screen.getByText("Reloaded Pod")).toBeVisible();
    } finally {
      view.unmount();
      // Let jsdom finish the focus update queued by unmount before dropping the polling clock.
      await vi.advanceTimersToNextTimerAsync();
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });

  it("moves focus from Settings to a Pod overview already on screen", async () => {
    render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} />);
    const overview = await screen.findByRole("heading", { level: 1, name: "Knowledge Pods" });
    const settings = document.createElement("button");
    document.body.append(settings);
    try {
      settings.focus();
      requestOverview();
      expect(overview).toHaveFocus();
    } finally {
      settings.remove();
    }
  });

  it("returns an already open Pod page to the refreshed overview when Chat requests it", async () => {
    const user = userEvent.setup();
    const fetchCapsules = vi
      .fn(fetchWith([makeCapsule({ displayName: "Pod to process again" })]))
      .mockImplementationOnce(fetchWith([makeCapsule({ displayName: "Other Pod" })]));
    render(<ConnectorGraph fetchCapsulesImpl={fetchCapsules} />);

    await user.click(await screen.findByRole("button", { name: "Open Knowledge Pod Other Pod" }));
    expect(screen.getByRole("button", { name: "Back to all Knowledge Pods" })).toBeVisible();
    act(() => {
      window.dispatchEvent(new Event(LOCAL_KNOWLEDGE_OVERVIEW_REQUESTED_EVENT));
    });

    expect(
      await screen.findByRole("button", { name: "Open Knowledge Pod Pod to process again" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Back to all Knowledge Pods" })).toBeNull();
    expect(fetchCapsules).toHaveBeenCalledTimes(2);
  });

  it("warns about a changed search model in the Pod button name and metadata", async () => {
    const capsule = makeCapsule({
      knowledgePod: {
        readiness: "degraded",
        reindexRecommended: true,
        queryEmbeddingAllowed: false,
        guidance: { code: "embedding-mismatch", scope: "pod", tone: "warning" },
      },
    });
    render(<ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} />);
    const button = await screen.findByRole("button", {
      name: /Open Knowledge Pod My Capsule.*search model changed/iu,
    });
    expect(screen.getByRole("button", { name: "More for My Capsule" })).toBeVisible();
    const warning = within(button).getByText("search model changed");
    expect(warning).toBeVisible();
    expect(warning).toHaveClass(detailStyles.cmpPodModelChanged ?? "");
    expect(button).toHaveAccessibleName(expect.stringContaining("search model changed"));
  });

  it.each([
    ["reindex-recommended", "warning"],
    ["embedding-mismatch", "warning"],
    ["policy-denied", "danger"],
  ] as const)("keeps the pod name clear when guidance is %s", async (code, tone) => {
    const capsule = makeCapsule({
      displayName: "My Documents",
      sourceCount: 0,
      lifecycleState: "draft",
      knowledgePod: {
        readiness: "degraded",
        reindexRecommended: true,
        queryEmbeddingAllowed: false,
        guidance: { code, scope: "pod", tone },
      },
    });
    render(<ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} />);

    const row = await screen.findByRole("article", { name: "Knowledge Pod: My Documents" });
    const identity = within(row).getByRole("button", {
      name: "Open Knowledge Pod My Documents",
    });
    // The name stays clear; the meta line under it is plain words, never a guidance badge.
    expect(within(identity).getByText("My Documents")).toBeVisible();
    expect(identity).toHaveTextContent(/^My DocumentsNo documents yet$/);
    expect(row.querySelector(".lk-badge")).toBeNull();
    expect(within(row).queryByText(/Knowledge Pod guidance/)).toBeNull();
    expect(within(row).queryByRole("menu")).toBeNull();
    expect(within(row).getByRole("button", { name: "More for My Documents" })).toHaveAttribute(
      "aria-haspopup",
      "menu",
    );
  });

  it("does NOT render the empty-state panel when capsules are present", async () => {
    const capsules = [makeCapsule()];
    render(<ConnectorGraph fetchCapsulesImpl={fetchWith(capsules)} />);

    await waitFor(() => {
      expect(screen.getByText("My Capsule")).toBeInTheDocument();
    });

    expect(screen.queryByTestId("empty-state")).toBeNull();
  });

  it("renders the Knowledge Pod list region with pod count in the status summary", async () => {
    const capsules = [
      makeCapsule({ id: makeCapsuleId("1"), displayName: "A" }),
      makeCapsule({ id: makeCapsuleId("2"), displayName: "B" }),
    ];
    render(<ConnectorGraph fetchCapsulesImpl={fetchWith(capsules)} />);

    await waitFor(() => {
      expect(screen.getByText("A")).toBeInTheDocument();
    });

    expect(screen.getByRole("region", { name: "All pods" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("2 Knowledge Pods");
  });

  it("renders a collection row with its state, its details in the menu and Place on canvas", async () => {
    const capsule = makeCapsule({ id: makeCapsuleId("alpha"), displayName: "Alpha Docs" });
    const capsuleSet = makeCapsuleSet({
      id: makeCapsuleSetId("release"),
      displayName: "Release Readiness",
      knowledgePod: {
        readiness: "degraded",
        counts: {
          capsuleCount: 3,
          sourceCount: 3,
          documentCount: 4,
          chunkCount: 5,
          vectorCount: 6,
        },
        setReadiness: {
          readyCount: 0,
          draftCount: 0,
          degradedCount: 1,
          unavailableCount: 1,
          deniedCount: 1,
          indexingCount: 1,
          staleCount: 0,
          errorCount: 0,
          missingCount: 1,
          reasonCodes: [
            "member-indexing",
            "member-unavailable",
            "missing-member",
            "policy-denied",
            "embedding-incompatible",
            "no-vectors",
          ],
        },
        sourceKinds: ["files"],
        degradationReasons: ["legacy-unverified-profile"],
        reindexRecommended: true,
        queryEmbeddingAllowed: false,
        guidance: { code: "reindex-recommended", scope: "pod", tone: "warning" },
      },
    });
    const workspace = installWorkspace();
    const dropListener = vi.fn();
    window.addEventListener(LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT, dropListener);

    const user = userEvent.setup();
    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([capsule])}
        fetchCapsuleSetsImpl={fetchSetsWith([capsuleSet])}
      />,
    );

    const row = await screen.findByRole("article", {
      name: "Knowledge Pod Set: Release Readiness",
    });
    expect(screen.getByRole("heading", { name: "Collections" })).toBeVisible();
    // The row shows its state as a word and its member count as the meta line.
    expect(within(row).getByTestId("pod-row-state")).toHaveTextContent("Degraded");
    expect(within(row).getByText("2 Pods")).toBeInTheDocument();
    expect(
      within(row).getByRole("button", { name: "Use in chat: Release Readiness" }),
    ).toBeEnabled();
    expect(screen.getByRole("status")).toHaveTextContent("1 Knowledge Pod, 1 Knowledge Pod Set");

    // The counts, reasons and guidance that the row used to carry at rest open from its menu.
    expect(within(row).queryByText(/reasons:/i)).toBeNull();
    await chooseFromMenu(user, "More for Release Readiness", "Details");
    expect(row).toHaveTextContent(
      /pods:? ?3.*sources:? ?3.*docs:? ?4.*chunks:? ?5.*vectors:? ?6.*ready:? ?0.*degraded:? ?1.*unavailable:? ?1.*policy denied:? ?1.*processing:? ?1.*needs processing:? ?0.*error:? ?0.*missing:? ?1.*reasons: processing, unavailable, missing, policy denied, embedding mismatch, no vectors/i,
    );
    expect(within(row).getByText("Processing again recommended")).toBeInTheDocument();

    await chooseFromMenu(user, "More for Release Readiness", "Place on canvas");

    expect(dropListener).toHaveBeenCalledTimes(1);
    const event = dropListener.mock.calls[0]?.[0] as CustomEvent<LocalKnowledgeConnectorDropDetail>;
    expect(event.detail.payload).toEqual({
      kind: "capsule-set",
      id: "set-release",
      label: "Release Readiness",
      lifecycleState: "degraded",
    });
    expect(event.detail.clientX).toBe(500);
    expect(event.detail.clientY).toBe(400);

    window.removeEventListener(LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT, dropListener);
    workspace.remove();
  });

  it("asks for confirmation before calling deleteCapsuleSet (destructive, no undo)", async () => {
    const id = makeCapsuleSetId("delete-me");
    const capsuleSet = makeCapsuleSet({ id, displayName: "Quarterly Review" });
    const deleteCapsuleSetImpl = vi.fn().mockImplementation(() => okSetAction(id));
    const user = userEvent.setup();

    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([makeCapsule()])}
        fetchCapsuleSetsImpl={fetchSetsWith([capsuleSet])}
        deleteCapsuleSetImpl={deleteCapsuleSetImpl}
      />,
    );

    await user.click(await screen.findByRole("button", { name: "Delete Quarterly Review" }));

    // The confirm dialog opens first — nothing is deleted yet (AUDIT-E1821-003).
    expect(deleteCapsuleSetImpl).not.toHaveBeenCalled();
    const dialog = screen.getByRole("alertdialog", { name: "Delete “Quarterly Review”?" });
    // The collection goes; the pods in it stay. No typed name is asked for.
    expect(dialog).toHaveTextContent("Keiko removes the collection “Quarterly Review”.");
    expect(dialog).toHaveTextContent("The pods in it stay as they are.");
    expect(dialog).toHaveTextContent("This cannot be undone.");
    expect(within(dialog).queryByRole("textbox")).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();

    await user.click(within(dialog).getByRole("button", { name: "Delete collection" }));

    await waitFor(() => {
      expect(deleteCapsuleSetImpl).toHaveBeenCalledWith(id);
    });
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });
  });

  it("shows the pending collection deletion on its row and deletes only once", async () => {
    const id = makeCapsuleSetId("delete-pending");
    const capsuleSet = makeCapsuleSet({ id, displayName: "Quarterly Review" });
    let settle: (value: CapsuleSetActionResponse) => void = () => undefined;
    const deleteCapsuleSetImpl = vi.fn().mockImplementation(
      () =>
        new Promise<CapsuleSetActionResponse>((resolve) => {
          settle = resolve;
        }),
    );
    const user = userEvent.setup();

    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([makeCapsule()])}
        fetchCapsuleSetsImpl={fetchSetsWith([capsuleSet])}
        deleteCapsuleSetImpl={deleteCapsuleSetImpl}
      />,
    );

    await user.click(await screen.findByRole("button", { name: "Delete Quarterly Review" }));
    const dialog = screen.getByRole("alertdialog", { name: "Delete “Quarterly Review”?" });
    await user.click(within(dialog).getByRole("button", { name: "Delete collection" }));

    // The dialog closes and the row itself shows that it is being deleted.
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });
    const row = screen.getByRole("article", { name: "Knowledge Pod Set: Quarterly Review" });
    expect(row).toHaveAttribute("aria-busy", "true");
    expect(within(row).getByRole("button", { name: "Delete Quarterly Review" })).toBeDisabled();
    expect(deleteCapsuleSetImpl).toHaveBeenCalledTimes(1);

    settle(await okSetAction(id));
    await waitFor(() => {
      expect(row).toHaveAttribute("aria-busy", "false");
    });
  });

  it("does NOT call deleteCapsuleSet when the confirmation is cancelled", async () => {
    const id = makeCapsuleSetId("keep-me");
    const capsuleSet = makeCapsuleSet({ id, displayName: "Keep Set" });
    const deleteCapsuleSetImpl = vi.fn().mockImplementation(() => okSetAction(id));
    const user = userEvent.setup();

    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([makeCapsule()])}
        fetchCapsuleSetsImpl={fetchSetsWith([capsuleSet])}
        deleteCapsuleSetImpl={deleteCapsuleSetImpl}
      />,
    );

    const trash = await screen.findByRole("button", { name: "Delete Keep Set" });
    await user.click(trash);
    const dialog = screen.getByRole("alertdialog", { name: "Delete “Keep Set”?" });
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(deleteCapsuleSetImpl).not.toHaveBeenCalled();
  });

  it("cancels the collection delete with Escape", async () => {
    const id = makeCapsuleSetId("escape");
    const deleteCapsuleSetImpl = vi.fn().mockImplementation(() => okSetAction(id));
    const user = userEvent.setup();
    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([makeCapsule()])}
        fetchCapsuleSetsImpl={fetchSetsWith([makeCapsuleSet({ id, displayName: "Escape Set" })])}
        deleteCapsuleSetImpl={deleteCapsuleSetImpl}
      />,
    );

    await user.click(await screen.findByRole("button", { name: "Delete Escape Set" }));
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(deleteCapsuleSetImpl).not.toHaveBeenCalled();
  });

  it("exports a capsule drag payload for dropping onto the workspace", async () => {
    const capsule = makeCapsule({ id: makeCapsuleId("drag"), displayName: "First KC" });
    render(<ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} />);

    const row = await screen.findByRole("button", {
      name: "Open Knowledge Pod First KC",
    });
    const dataTransfer = {
      effectAllowed: "none",
      setData: vi.fn(),
    };

    fireEvent.dragStart(row, { dataTransfer });

    expect(dataTransfer.effectAllowed).toBe("copy");
    expect(dataTransfer.setData).toHaveBeenCalledWith(
      LOCAL_KNOWLEDGE_CONNECTOR_DRAG_TYPE,
      JSON.stringify({
        kind: "capsule",
        id: "cap-drag",
        label: "First KC",
        lifecycleState: "ready",
      }),
    );
    expect(dataTransfer.setData).toHaveBeenCalledWith("text/plain", "First KC");
  });

  it("dispatches a connector drop event when the capsule row is dragged out to the workspace", async () => {
    const capsule = makeCapsule({ id: makeCapsuleId("drag-out"), displayName: "First KC" });
    const workspace = document.createElement("main");
    workspace.className = "workspace";
    document.body.appendChild(workspace);
    const originalElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = vi.fn(() => workspace);
    const dropListener = vi.fn((event: Event) => {
      expect(event).toBeInstanceOf(CustomEvent);
    });
    window.addEventListener(LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT, dropListener);
    render(<ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} />);

    const row = await screen.findByRole("button", {
      name: "Open Knowledge Pod First KC",
    });
    fireEvent.pointerDown(row, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 40, clientY: 44 });
    fireEvent.pointerUp(window, { clientX: 120, clientY: 140 });

    expect(dropListener).toHaveBeenCalledTimes(1);
    const event = dropListener.mock.calls[0]?.[0] as CustomEvent<LocalKnowledgeConnectorDropDetail>;
    expect(event.detail).toEqual({
      payload: {
        kind: "capsule",
        id: "cap-drag-out",
        label: "First KC",
        lifecycleState: "ready",
      },
      clientX: 120,
      clientY: 140,
      dragged: true,
    });

    window.removeEventListener(LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT, dropListener);
    document.elementFromPoint = originalElementFromPoint;
    workspace.remove();
  });

  it("does not start capsule drag-out from right click or macOS control click", async () => {
    stubPlatform("MacIntel");
    const capsule = makeCapsule({ id: makeCapsuleId("drag-blocked"), displayName: "Blocked KC" });
    const workspace = document.createElement("main");
    workspace.className = "workspace";
    document.body.appendChild(workspace);
    const originalElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = vi.fn(() => workspace);
    const dropListener = vi.fn();
    window.addEventListener(LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT, dropListener);
    render(<ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} />);

    const row = await screen.findByRole("button", {
      name: "Open Knowledge Pod Blocked KC",
    });
    fireEvent.pointerDown(row, { button: 2, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 40, clientY: 44 });
    fireEvent.pointerUp(window, { clientX: 120, clientY: 140 });
    fireEvent.pointerDown(row, { button: 0, ctrlKey: true, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 40, clientY: 44 });
    fireEvent.pointerUp(window, { clientX: 120, clientY: 140 });

    expect(dropListener).not.toHaveBeenCalled();

    window.removeEventListener(LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT, dropListener);
    document.elementFromPoint = originalElementFromPoint;
    workspace.remove();
  });

  it("resets the grabbing cursor and drops window listeners on pointercancel (GEN-PERF-MEMORY-004)", async () => {
    const capsule = makeCapsule({ id: makeCapsuleId("cancel"), displayName: "Cancel KC" });
    const workspace = document.createElement("main");
    workspace.className = "workspace";
    document.body.appendChild(workspace);
    const originalElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = vi.fn(() => workspace);
    const dropListener = vi.fn();
    window.addEventListener(LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT, dropListener);
    const removeSpy = vi.spyOn(window, "removeEventListener");
    render(<ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} />);

    const row = await screen.findByRole("button", {
      name: "Open Knowledge Pod Cancel KC",
    });
    fireEvent.pointerDown(row, { button: 0, clientX: 10, clientY: 10 });
    // Move far enough to enter the dragging state (sets body cursor to grabbing).
    fireEvent.pointerMove(window, { clientX: 60, clientY: 64 });
    expect(document.body.style.cursor).toBe("grabbing");

    // The browser steals the gesture (scroll/zoom/contextmenu): pointercancel must
    // run the same teardown — reset cursor, clear ghost, drop the window listeners —
    // and must NOT emit a drop.
    fireEvent.pointerCancel(window, { clientX: 60, clientY: 64 });
    expect(document.body.style.cursor).toBe("");
    expect(dropListener).not.toHaveBeenCalled();
    expect(removeSpy).toHaveBeenCalledWith("pointermove", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("pointerup", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("pointercancel", expect.any(Function));

    // A stray pointermove after cancel must not resurrect the grabbing cursor
    // (listener was removed).
    fireEvent.pointerMove(window, { clientX: 200, clientY: 200 });
    expect(document.body.style.cursor).toBe("");

    window.removeEventListener(LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT, dropListener);
    document.elementFromPoint = originalElementFromPoint;
    workspace.remove();
  });

  it("dispatches the same connector drop event from native dragend on the workspace", async () => {
    const capsule = makeCapsule({ id: makeCapsuleId("native"), displayName: "First KC" });
    const workspace = document.createElement("main");
    workspace.className = "workspace";
    document.body.appendChild(workspace);
    const originalElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = vi.fn(() => workspace);
    const dropListener = vi.fn();
    window.addEventListener(LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT, dropListener);
    render(<ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} />);

    const row = await screen.findByRole("button", {
      name: "Open Knowledge Pod First KC",
    });
    const dragEnd = createEvent.dragEnd(row);
    Object.defineProperties(dragEnd, {
      clientX: { value: 240 },
      clientY: { value: 260 },
    });
    fireEvent(row, dragEnd);

    expect(dropListener).toHaveBeenCalledTimes(1);
    const event = dropListener.mock.calls[0]?.[0] as CustomEvent<LocalKnowledgeConnectorDropDetail>;
    expect(event.detail.payload).toEqual({
      kind: "capsule",
      id: "cap-native",
      label: "First KC",
      lifecycleState: "ready",
    });
    expect(event.detail.clientX).toBe(240);
    expect(event.detail.clientY).toBe(260);

    window.removeEventListener(LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT, dropListener);
    document.elementFromPoint = originalElementFromPoint;
    workspace.remove();
  });
});

describe("ConnectorGraph — a collection names its pods", () => {
  const credit = makeCapsule({ id: makeCapsuleId("credit"), displayName: "Credit guidelines" });
  const products = makeCapsule({ id: makeCapsuleId("products"), displayName: "Product sheets" });
  function setWith(
    memberIds: readonly string[],
    capsuleCount = memberIds.length,
  ): CapsuleSetListEntry {
    return makeCapsuleSet({
      displayName: "Credit complete",
      capsuleCount,
      knowledgePod: {
        readiness: "ready",
        reindexRecommended: false,
        queryEmbeddingAllowed: true,
        memberIds,
      },
    });
  }

  it("shows the member pods' names as the row's meta line", async () => {
    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([credit, products])}
        fetchCapsuleSetsImpl={fetchSetsWith([setWith([String(credit.id), String(products.id)])])}
      />,
    );
    const row = await screen.findByRole("article", { name: "Knowledge Pod Set: Credit complete" });
    expect(within(row).getByText("Credit guidelines + Product sheets")).toBeInTheDocument();
  });

  it("falls back to the count when a member is unknown or there are more than three", async () => {
    const many = ["a", "b", "c", "d"].map((id) =>
      makeCapsule({ id: makeCapsuleId(id), displayName: `Pod ${id}` }),
    );
    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([credit, ...many])}
        fetchCapsuleSetsImpl={fetchSetsWith([
          { ...setWith([String(credit.id), "cap-gone"]), id: makeCapsuleSetId("unknown") },
          {
            ...setWith(many.map((capsule) => String(capsule.id))),
            id: makeCapsuleSetId("many"),
            displayName: "Everything",
          },
        ])}
      />,
    );
    const unknown = await screen.findByRole("article", {
      name: "Knowledge Pod Set: Credit complete",
    });
    expect(within(unknown).getByText("2 Pods")).toBeInTheDocument();
    const everything = screen.getByRole("article", { name: "Knowledge Pod Set: Everything" });
    expect(within(everything).getByText("4 Pods")).toBeInTheDocument();
  });
});

describe("ConnectorGraph — localized row actions", () => {
  it("names every Knowledge Pod row action in German", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    const user = userEvent.setup();
    const capsule = makeCapsule({ id: makeCapsuleId("de-row"), displayName: "Fachkonzept" });
    render(
      <I18nProvider>
        <ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} />
      </I18nProvider>,
    );

    const row = await screen.findByRole("article", { name: "Knowledge Pod: Fachkonzept" });
    expect(within(row).getByTestId("pod-row-state")).toHaveTextContent("Bereit");
    expect(
      within(row).getByRole("button", { name: "Im Chat verwenden: Fachkonzept" }),
    ).toHaveTextContent("Im Chat verwenden");
    expect(within(row).getByRole("button", { name: "Fachkonzept löschen" })).toBeEnabled();
    expect(await menuEntries(user, "Weitere Aktionen für Fachkonzept")).toEqual([
      "Öffnen",
      "Im Arbeitsbereich platzieren",
      "Dokumente aus dem Pod entfernen",
    ]);
    // The state shows once, as the row's one state word.
    expect(within(row).getAllByText("Bereit")).toHaveLength(1);
  });
});

// 1.1.13 audit (PR #3678): the German UI kept English text on the Knowledge Pod row and Set row
// (aria-labels, busy labels, readiness badges, counts, guidance) beside the German "Details" and
// "Trennen" buttons. Every string below now comes from the Local Knowledge catalog.
describe("ConnectorGraph — German Knowledge Pod surfaces", () => {
  function renderGerman(ui: ReactNode): void {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    render(<I18nProvider>{ui}</I18nProvider>);
  }

  it("localizes the next steps and offers adding documents instead of processing without a source", async () => {
    const user = userEvent.setup();
    const drafts = makeCapsule({
      id: makeCapsuleId("de-draft"),
      displayName: "Entwurfspod",
      lifecycleState: "draft",
    });
    const running = makeCapsule({
      id: makeCapsuleId("de-run"),
      displayName: "Laufender Pod",
      lifecycleState: "indexing",
    });
    const empty = makeCapsule({
      id: makeCapsuleId("de-empty"),
      displayName: "Leerer Pod",
      lifecycleState: "draft",
      sourceCount: 0,
    });
    let resolveStart: (value: CapsuleActionResponse) => void = () => undefined;
    let resolveCancel: (value: CapsuleActionResponse) => void = () => undefined;
    const startIndexingImpl = vi.fn().mockImplementation(
      () =>
        new Promise<CapsuleActionResponse>((resolve) => {
          resolveStart = resolve;
        }),
    );
    const cancelIndexingImpl = vi.fn().mockImplementation(
      () =>
        new Promise<CapsuleActionResponse>((resolve) => {
          resolveCancel = resolve;
        }),
    );
    renderGerman(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([drafts, running, empty])}
        startIndexingImpl={startIndexingImpl}
        cancelIndexingImpl={cancelIndexingImpl}
      />,
    );

    const emptyRow = await screen.findByRole("article", { name: "Knowledge Pod: Leerer Pod" });
    expect(within(emptyRow).getByTestId("pod-row-state")).toHaveTextContent("Leer");
    expect(
      within(emptyRow).getByRole("button", { name: "Dokumente hinzufügen: Leerer Pod" }),
    ).toBeEnabled();
    expect(within(emptyRow).queryByRole("button", { name: /Jetzt einlesen/ })).toBeNull();

    const draftRow = screen.getByRole("article", { name: "Knowledge Pod: Entwurfspod" });
    expect(within(draftRow).getByTestId("pod-row-state")).toHaveTextContent("Neu einlesen nötig");
    const start = within(draftRow).getByRole("button", { name: "Jetzt einlesen: Entwurfspod" });
    await user.click(start);
    expect(start).toHaveTextContent("Wird gestartet…");
    expect(start).toHaveAccessibleName("Wird gestartet…: Entwurfspod");
    resolveStart({ ok: true, capsuleId: drafts.id });

    const runningRow = screen.getByRole("article", { name: "Knowledge Pod: Laufender Pod" });
    expect(within(runningRow).getByTestId("pod-row-state")).toHaveTextContent("Wird eingelesen");
    const cancel = within(runningRow).getByRole("button", { name: "Anhalten: Laufender Pod" });
    await user.click(cancel);
    expect(cancel).toHaveTextContent("Wird angehalten…");
    resolveCancel({ ok: true, capsuleId: running.id });
    expect(screen.queryByText(/indexier/i)).toBeNull();
  });

  it("localizes the Knowledge Pod Set row: pod count, readiness, counts and reasons", async () => {
    const capsuleSet = makeCapsuleSet({
      id: makeCapsuleSetId("de-release"),
      displayName: "Release Readiness",
      capsuleCount: 3,
      knowledgePod: {
        readiness: "degraded",
        counts: {
          capsuleCount: 3,
          sourceCount: 3,
          documentCount: 4,
          chunkCount: 5,
          vectorCount: 6,
        },
        setReadiness: {
          readyCount: 0,
          draftCount: 0,
          degradedCount: 1,
          unavailableCount: 1,
          deniedCount: 1,
          indexingCount: 1,
          staleCount: 0,
          errorCount: 0,
          missingCount: 1,
          reasonCodes: ["member-indexing", "missing-member", "policy-denied", "no-vectors"],
        },
        reindexRecommended: false,
        queryEmbeddingAllowed: true,
      },
    });
    renderGerman(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([makeCapsule()])}
        fetchCapsuleSetsImpl={fetchSetsWith([capsuleSet])}
      />,
    );

    const row = await screen.findByRole("article", {
      name: "Knowledge Pod Set: Release Readiness",
    });
    expect(within(row).getByTestId("pod-row-state")).toHaveTextContent("Eingeschränkt");
    expect(within(row).getByText("3 Pods")).toBeInTheDocument();
    await chooseFromMenu(userEvent.setup(), "Weitere Aktionen für Release Readiness", "Details");
    expect(row).toHaveTextContent(
      /Bereitschaft des Knowledge Pod Sets: Eingeschränkt\..*Quellen:? ?3.*Dokumente:? ?4.*Chunks:? ?5.*Vektoren:? ?6.*bereit:? ?0.*eingeschränkt:? ?1.*nicht verfügbar:? ?1.*durch Richtlinie gesperrt:? ?1.*wird eingelesen:? ?1.*neu einlesen nötig:? ?0.*fehlgeschlagen:? ?0.*fehlend:? ?1.*Gründe: wird eingelesen, fehlend, durch Richtlinie gesperrt, keine Vektoren/,
    );
  });

  it("localizes the readiness badge of a Knowledge Pod Set for every state", async () => {
    const states = [
      ["ready", "Bereit"],
      ["indexing", "Wird eingelesen"],
      ["stale", "Neu einlesen nötig"],
      ["unavailable", "Nicht verfügbar"],
      ["error", "Fehlgeschlagen"],
      ["draft", "Entwurf"],
    ] as const;
    const sets = states.map(([readiness], index) =>
      makeCapsuleSet({
        id: makeCapsuleSetId(`de-state-${String(index)}`),
        displayName: `Set ${readiness}`,
        knowledgePod: {
          readiness,
          reindexRecommended: false,
          queryEmbeddingAllowed: true,
        },
      }),
    );
    renderGerman(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([makeCapsule()])}
        fetchCapsuleSetsImpl={fetchSetsWith(sets)}
      />,
    );

    for (const [readiness, label] of states) {
      const row = await screen.findByRole("article", {
        name: `Knowledge Pod Set: Set ${readiness}`,
      });
      expect(within(row).getByText(label)).toBeInTheDocument();
    }
  });

  it("localizes the compact pod menu and keeps its keyboard path", async () => {
    const user = userEvent.setup();
    const onOpenCapsule = vi.fn();
    renderGerman(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([makeCapsule()])}
        onOpenCapsule={onOpenCapsule}
      />,
    );

    const trigger = await screen.findByRole("button", {
      name: "Weitere Aktionen für My Capsule",
    });
    trigger.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("menuitem", { name: "Öffnen" })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Im Arbeitsbereich platzieren" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole("menu")).toBeNull();
    await user.keyboard("{Enter}{Enter}");
    expect(onOpenCapsule).toHaveBeenCalledWith(makeCapsuleId("1"));
  });
});

describe("ConnectorGraph — LK-02 keyboard add-to-workspace", () => {
  it("dispatches the connector drop event from the menu's Place on canvas (keyboard path)", async () => {
    const capsule = makeCapsule({ id: makeCapsuleId("kbdrop"), displayName: "KB Capsule" });

    // Set up a fake workspace element so getWorkspaceCenter() finds it
    const workspace = document.createElement("main");
    workspace.className = "workspace";
    // jsdom getBoundingClientRect returns zeros by default; override to a
    // non-zero rect so the button is accepted by the Workspace bounds check.
    workspace.getBoundingClientRect = () =>
      ({
        left: 100,
        right: 900,
        top: 50,
        bottom: 750,
        width: 800,
        height: 700,
        x: 100,
        y: 50,
        toJSON: () => undefined,
      }) as DOMRect;
    document.body.appendChild(workspace);

    const dropListener = vi.fn();
    window.addEventListener(LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT, dropListener);

    const user = userEvent.setup();
    render(<ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} />);

    await waitFor(() => {
      expect(screen.getByText("KB Capsule")).toBeInTheDocument();
    });

    await chooseFromMenu(user, "More for KB Capsule", "Place on canvas");

    expect(dropListener).toHaveBeenCalledTimes(1);
    const event = dropListener.mock.calls[0]?.[0] as CustomEvent<LocalKnowledgeConnectorDropDetail>;
    expect(event.detail.payload).toEqual({
      kind: "capsule",
      id: "cap-kbdrop",
      label: "KB Capsule",
      lifecycleState: "ready",
    });
    // Coordinates should be the workspace center (500, 400)
    expect(event.detail.clientX).toBe(500);
    expect(event.detail.clientY).toBe(400);

    window.removeEventListener(LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT, dropListener);
    workspace.remove();
  });

  it("does not dispatch the drop event when no workspace element is present", async () => {
    const capsule = makeCapsule({ id: makeCapsuleId("nowspc"), displayName: "No WS Capsule" });

    const dropListener = vi.fn();
    window.addEventListener(LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT, dropListener);

    const user = userEvent.setup();
    render(<ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} />);

    await waitFor(() => {
      expect(screen.getByText("No WS Capsule")).toBeInTheDocument();
    });

    // No main.workspace in the DOM — click should silently no-op
    await chooseFromMenu(user, "More for No WS Capsule", "Place on canvas");

    expect(dropListener).not.toHaveBeenCalled();

    window.removeEventListener(LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT, dropListener);
  });
});

describe("ConnectorGraph — action buttons fire correct fetch calls", () => {
  it("does not certify a selection before an external detail view actually opens", async () => {
    const diagnostic = vi.fn<ClientDiagnosticWriter>();
    setClientDiagnosticWriter(diagnostic);
    const onOpenCapsule = vi.fn();
    const user = userEvent.setup();
    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([makeCapsule({ displayName: "Selection" })])}
        onOpenCapsule={onOpenCapsule}
      />,
    );
    await chooseFromMenu(user, "More for Selection", "Open");
    expect(onOpenCapsule).toHaveBeenCalledOnce();
    expect(
      diagnostic.mock.calls.some(([message]) => message === "Knowledge Pod selection settled."),
    ).toBe(false);
  });

  it("records a failed open after successful creation without misclassifying it as a create failure", async () => {
    const diagnostic = vi.fn<ClientDiagnosticWriter>();
    setClientDiagnosticWriter(diagnostic);
    const createdId = makeCapsuleId("open-failure");
    const createCapsuleImpl = vi.fn().mockResolvedValue(createdPod(createdId, "Created Pod"));
    const onOpenCapsule = vi.fn(() => {
      throw new Error("PRIVATE opening failure");
    });
    const user = userEvent.setup();
    render(
      <ConnectorGraph
        fetchCapsulesImpl={emptyFetch}
        createCapsuleImpl={createCapsuleImpl}
        onOpenCapsule={onOpenCapsule}
      />,
    );
    await chooseFromMenu(user, "Create pod", /^Documents/);
    const dialog = screen.getByRole("dialog", { name: "New Knowledge Pod" });
    await user.type(within(dialog).getByLabelText("Name"), "Created Pod");
    await user.click(within(dialog).getByRole("button", { name: "Create pod" }));
    await waitFor(() =>
      expect(diagnostic).toHaveBeenCalledWith(
        "Knowledge Pod opening failed.",
        expect.objectContaining({
          correlationId: expect.any(String),
          errorEvidence: expect.any(Object),
        }),
      ),
    );
    expect(
      diagnostic.mock.calls.some(([message]) => message === "Knowledge Pod creation failed."),
    ).toBe(false);
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("PRIVATE opening failure");
    expect(screen.queryByRole("dialog", { name: "New Knowledge Pod" })).toBeNull();
  });

  it("setup regression: opens the newly created pod instead of leaving setup on an existing pod", async () => {
    const createdId = makeCapsuleId("new-migration");
    const onOpenCapsule = vi.fn();
    const createCapsuleImpl = vi.fn().mockResolvedValue(createdPod(createdId, "Migration"));
    const user = userEvent.setup();
    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([makeCapsule({ displayName: "Existing documents" })])}
        createCapsuleImpl={createCapsuleImpl}
        onOpenCapsule={onOpenCapsule}
      />,
    );
    await chooseFromMenu(user, "Create pod", /^Documents/);
    const dialog = screen.getByRole("dialog", { name: "New Knowledge Pod" });
    await user.type(within(dialog).getByLabelText("Name"), "Migration");
    await user.click(within(dialog).getByRole("button", { name: "Create pod" }));
    await waitFor(() => expect(onOpenCapsule).toHaveBeenCalledExactlyOnceWith(createdId));
  });

  it("setup regression: offers document setup for an empty pod and opens that exact pod", async () => {
    const emptyId = makeCapsuleId("empty-migration");
    const onOpenCapsule = vi.fn();
    const user = userEvent.setup();
    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([
          makeCapsule({ displayName: "Existing documents" }),
          makeCapsule({
            id: emptyId,
            displayName: "Migration",
            lifecycleState: "draft",
            sourceCount: 0,
          }),
        ])}
        onOpenCapsule={onOpenCapsule}
      />,
    );
    const row = await screen.findByRole("article", { name: "Knowledge Pod: Migration" });
    expect(within(row).getByTestId("pod-row-state")).toHaveTextContent("Empty");
    await user.click(within(row).getByRole("button", { name: "Add documents: Migration" }));
    expect(onOpenCapsule).toHaveBeenCalledExactlyOnceWith(emptyId);
    // An empty pod cannot answer yet, so the row does not offer it to a chat.
    expect(within(row).queryByRole("button", { name: "Use in chat: Migration" })).toBeNull();
  });

  it("setup regression: does not present an indexed pod as needing initial indexing", async () => {
    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([makeCapsule({ displayName: "Ready documents" })])}
      />,
    );
    const row = await screen.findByRole("article", { name: "Knowledge Pod: Ready documents" });
    expect(within(row).queryByRole("button", { name: /process now/i })).toBeNull();
    expect(within(row).getByTestId("pod-row-state")).toHaveTextContent("Ready");
    expect(within(row).getByRole("button", { name: "Use in chat: Ready documents" })).toBeEnabled();
  });

  it("submits only the trimmed display name", async () => {
    const createCapsuleImpl = vi
      .fn()
      .mockResolvedValue(createdPod(makeCapsuleId("create"), "Treasury Docs"));
    const user = userEvent.setup();

    render(
      <ConnectorGraph
        fetchCapsulesImpl={emptyFetch}
        createCapsuleImpl={createCapsuleImpl}
        onOpenCapsule={vi.fn()}
      />,
    );

    await chooseFromMenu(user, "Create pod", /^Documents/);
    await user.type(screen.getByLabelText(/^Name$/u), "  Treasury Docs  ");
    await user.click(
      within(screen.getByRole("dialog", { name: /new Knowledge Pod/i })).getByRole("button", {
        name: "Create pod",
      }),
    );

    await waitFor(() => {
      expect(createCapsuleImpl).toHaveBeenCalledWith({
        displayName: "Treasury Docs",
      });
    });
  });

  it.each([
    ["en", "Create pod", "Documents", "New Knowledge Pod", "Name", "Create pod", "Cancel"],
    [
      "de",
      "Pod erstellen",
      "Dokumente",
      "Neuer Knowledge Pod",
      "Name",
      "Pod erstellen",
      "Abbrechen",
    ],
  ] as const)(
    "asks only for a name in %s",
    async (locale, menu, kind, createLabel, nameLabel, submitLabel, cancelLabel) => {
      window.localStorage.setItem(I18N_STORAGE_KEY, locale);
      const user = userEvent.setup();
      render(
        <I18nProvider>
          <ConnectorGraph fetchCapsulesImpl={emptyFetch} />
        </I18nProvider>,
      );
      await chooseFromMenu(user, menu, new RegExp(`^${kind}`, "u"));
      const dialog = screen.getByRole("dialog", { name: createLabel });
      expect(within(dialog).getAllByRole("textbox")).toHaveLength(1);
      // #4335: focus must already be there when the dialog mounts, not a frame later -- text typed
      // right away would otherwise be lost.
      expect(within(dialog).getByLabelText(nameLabel, { exact: true })).toHaveFocus();
      expect(within(dialog).queryByRole("radiogroup")).toBeNull();
      expect(within(dialog).queryByRole("radio")).toBeNull();
      expect(within(dialog).getAllByRole("button")).toHaveLength(2);
      expect(within(dialog).getByRole("button", { name: submitLabel })).toBeInTheDocument();
      expect(within(dialog).getByRole("button", { name: cancelLabel })).toBeEnabled();
    },
  );

  it("rejects a blank name before sending a create request", async () => {
    const createCapsuleImpl = vi.fn();
    const user = userEvent.setup();
    render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} createCapsuleImpl={createCapsuleImpl} />);
    await chooseFromMenu(user, "Create pod", /^Documents/);
    const dialog = screen.getByRole("dialog", { name: /new Knowledge Pod/i });
    await user.type(within(dialog).getByLabelText(/^Name$/u), "   ");
    await user.click(within(dialog).getByRole("button", { name: "Create pod" }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Pod display name is required.");
    expect(within(dialog).getByRole("alert")).toHaveAttribute("data-tone", "warn");
    expect(createCapsuleImpl).not.toHaveBeenCalled();
  });

  it("keeps the name and dialog available after a failed create request", async () => {
    const createCapsuleImpl = vi.fn().mockRejectedValueOnce(new Error("Create unavailable"));
    const user = userEvent.setup();
    render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} createCapsuleImpl={createCapsuleImpl} />);
    await chooseFromMenu(user, "Create pod", /^Documents/);
    const dialog = screen.getByRole("dialog", { name: /new Knowledge Pod/i });
    await user.type(within(dialog).getByLabelText(/^Name$/u), "Retry Docs");
    await user.click(within(dialog).getByRole("button", { name: "Create pod" }));
    await waitFor(() =>
      expect(screen.getByRole("dialog", { name: /new Knowledge Pod/i })).toBeVisible(),
    );
    expect(within(dialog).getByLabelText(/^Name$/u)).toHaveValue("Retry Docs");
    expect(within(dialog).getByRole("alert")).toBeVisible();
  });

  it("calls startIndexing with the right capsule ID when Process now is clicked", async () => {
    const id = makeCapsuleId("42");
    const capsule = makeCapsule({ id, displayName: "Index Me", lifecycleState: "draft" });
    const startIndexingImpl = vi.fn().mockImplementation(() => okAction(id));
    const user = userEvent.setup();

    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([capsule])}
        startIndexingImpl={startIndexingImpl}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Index Me")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Process now: Index Me" }));

    await waitFor(() => {
      expect(startIndexingImpl).toHaveBeenCalledWith(id);
    });
  });

  it("continues an interrupted pod from its checkpoint with the job the server named (knowledge-pods.html#long)", async () => {
    const id = makeCapsuleId("int");
    const capsule = makeCapsule({
      id,
      displayName: "Interrupted Docs",
      lifecycleState: "indexing",
      latestRun: {
        status: "running",
        startedAt: 1_000,
        totalDocuments: 3,
        processedDocuments: 1,
        failedDocuments: 0,
        skippedDocuments: 0,
        resumeJobId: "job-1",
        resumableDocuments: 1,
      },
    });
    const startIndexingImpl = vi.fn().mockImplementation(() => okAction(id));
    const resumeCapsuleImpl = vi.fn().mockImplementation(() => okAction(id));
    const user = userEvent.setup();

    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([capsule])}
        startIndexingImpl={startIndexingImpl}
        resumeCapsuleImpl={resumeCapsuleImpl}
      />,
    );

    await user.click(await screen.findByRole("button", { name: "Continue: Interrupted Docs" }));

    await waitFor(() => {
      expect(resumeCapsuleImpl).toHaveBeenCalledWith(id, "job-1");
    });
    expect(startIndexingImpl).not.toHaveBeenCalled();
  });

  it("says on the row that a pod keeps answering while it is processed again", async () => {
    const capsule = makeCapsule({
      displayName: "Again",
      lifecycleState: "indexing",
      latestRun: {
        status: "running",
        startedAt: 1_000,
        totalDocuments: 3,
        processedDocuments: 1,
        failedDocuments: 0,
        skippedDocuments: 0,
        resumableDocuments: 0,
      },
      knowledgePod: {
        readiness: "indexing",
        reindexRecommended: false,
        queryEmbeddingAllowed: true,
        answersWhileIndexing: true,
      },
    });
    render(<ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} />);
    expect(await screen.findByText(/keeps answering/u)).toBeVisible();
  });

  it.each([
    ["the person pauses a continued run", "indexing-cancelled"],
    ["the search model changed under a continued run", "INCOMPATIBLE_EMBEDDING_IDENTITY"],
  ])("shows no error when %s (red only for real errors)", async (_name, code) => {
    const id = makeCapsuleId("pause-after-continue");
    const capsule = makeCapsule({
      id,
      displayName: "Annual Reports",
      lifecycleState: "indexing",
      latestRun: {
        status: "running",
        startedAt: 1_000,
        totalDocuments: 1,
        processedDocuments: 0,
        failedDocuments: 0,
        skippedDocuments: 0,
        resumeJobId: "job-2",
        resumableDocuments: 1,
      },
    });
    // The resume request answers only when its run ends; a stopped run ends it with its cause.
    const resumeCapsuleImpl = vi
      .fn()
      .mockRejectedValue(new ApiError(code, "Indexing job ended.", 409));
    const user = userEvent.setup();

    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([capsule])}
        resumeCapsuleImpl={resumeCapsuleImpl}
      />,
    );

    await user.click(await screen.findByRole("button", { name: "Continue: Annual Reports" }));

    await waitFor(() => {
      expect(resumeCapsuleImpl).toHaveBeenCalledWith(id, "job-2");
    });
    // Let the rejected request settle before reading the screen.
    await (resumeCapsuleImpl.mock.results[0]?.value as Promise<unknown>).catch(() => undefined);
    await screen.findByRole("button", { name: "Continue: Annual Reports" });
    expect(screen.queryByText(/Indexing job ended/u)).toBeNull();
  });

  it("asks to wait, in amber, when an open search model change refuses Process now", async () => {
    const id = makeCapsuleId("waits");
    const capsule = makeCapsule({ id, displayName: "Waiting Docs", lifecycleState: "stale" });
    const startIndexingImpl = vi
      .fn()
      .mockRejectedValue(new ApiError("search-model-change-open", "Being changed.", 409));
    const user = userEvent.setup();
    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([capsule])}
        startIndexingImpl={startIndexingImpl}
      />,
    );

    await user.click(await screen.findByRole("button", { name: "Process now: Waiting Docs" }));

    const title = "The search model was being changed";
    const notice = await screen.findByRole("region", { name: title });
    expect(notice).toHaveAttribute("data-tone", "warn");
    expect(notice).toHaveTextContent(
      "Finish or repeat it in the Knowledge Pods hub, or discard it there.",
    );
    expect(screen.queryByRole("alert", { name: "The action did not complete" })).toBeNull();
    await user.click(within(notice).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("region", { name: title })).toBeNull();
  });

  it("continues a paused pod by starting a run for its changed files", async () => {
    const id = makeCapsuleId("paused");
    // A pause before any passage became searchable leaves the lifecycle at "error"; the latest
    // run's "cancelled" status is what makes it Paused instead of Failed.
    const capsule = makeCapsule({
      id,
      displayName: "Paused Docs",
      lifecycleState: "error",
      latestRun: {
        status: "cancelled",
        startedAt: 1_000,
        finishedAt: 2_000,
        totalDocuments: 3,
        processedDocuments: 1,
        failedDocuments: 0,
        skippedDocuments: 0,
        resumableDocuments: 0,
      },
    });
    const startIndexingImpl = vi.fn().mockImplementation(() => okAction(id));
    const resumeCapsuleImpl = vi.fn().mockImplementation(() => okAction(id));
    const user = userEvent.setup();

    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([capsule])}
        startIndexingImpl={startIndexingImpl}
        resumeCapsuleImpl={resumeCapsuleImpl}
      />,
    );

    await user.click(await screen.findByRole("button", { name: "Continue: Paused Docs" }));

    await waitFor(() => {
      expect(startIndexingImpl).toHaveBeenCalledWith(id);
    });
    expect(resumeCapsuleImpl).not.toHaveBeenCalled();
  });

  it("offers adding documents instead of processing for capsules without attached sources", async () => {
    const id = makeCapsuleId("empty");
    const capsule = makeCapsule({
      id,
      displayName: "Empty Cap",
      lifecycleState: "draft",
      sourceCount: 0,
    });
    const startIndexingImpl = vi.fn().mockImplementation(() => okAction(id));

    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([capsule])}
        startIndexingImpl={startIndexingImpl}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Empty Cap")).toBeInTheDocument();
    });

    expect(screen.queryByRole("button", { name: /process now/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Add documents: Empty Cap" })).toBeEnabled();
    await userEvent.setup().click(screen.getByRole("button", { name: "More for Empty Cap" }));
    expect(screen.getByRole("menuitem", { name: "Open" })).toBeVisible();
    expect(startIndexingImpl).not.toHaveBeenCalled();
  });

  it("shows busy feedback on the triggered row button while the action is in flight (uiux-fix F048, C233)", async () => {
    const id = makeCapsuleId("43");
    const capsule = makeCapsule({ id, displayName: "Slow Cap", lifecycleState: "draft" });
    let resolveAction: (value: CapsuleActionResponse) => void = () => undefined;
    const startIndexingImpl = vi.fn().mockImplementation(
      () =>
        new Promise<CapsuleActionResponse>((resolve) => {
          resolveAction = resolve;
        }),
    );
    const user = userEvent.setup();

    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([capsule])}
        startIndexingImpl={startIndexingImpl}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Slow Cap")).toBeInTheDocument();
    });

    const indexBtn = screen.getByRole("button", { name: "Process now: Slow Cap" });
    await user.click(indexBtn);

    // In flight: the triggered button swaps its label, names itself by it, and announces aria-busy.
    expect(indexBtn).toHaveTextContent("Starting…");
    expect(indexBtn).toHaveAccessibleName("Starting…: Slow Cap");
    expect(indexBtn).toHaveAttribute("aria-busy", "true");
    // Inert but not natively disabled: that would drop the keyboard focus (FU-1223-04.44).
    expect(indexBtn).toHaveAttribute("aria-disabled", "true");
    expect(indexBtn).toBeEnabled();
    expect(indexBtn).toHaveFocus();
    await user.click(indexBtn);
    expect(startIndexingImpl).toHaveBeenCalledTimes(1);

    resolveAction({ ok: true, capsuleId: id });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Process now: Slow Cap" })).toHaveTextContent(
        /^Process now$/,
      );
    });
  });

  it("calls cancelIndexing with the right capsule ID when Pause is clicked", async () => {
    const id = makeCapsuleId("99");
    const capsule = makeCapsule({ id, displayName: "Running Cap", lifecycleState: "indexing" });
    const cancelIndexingImpl = vi.fn().mockImplementation(() => okAction(id));
    const user = userEvent.setup();

    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([capsule])}
        cancelIndexingImpl={cancelIndexingImpl}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Running Cap")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Pause: Running Cap" }));

    await waitFor(() => {
      expect(cancelIndexingImpl).toHaveBeenCalledWith(id);
    });
  });

  it("removes Pause when processing finishes without remounting the Knowledge Pod row", async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    let finishReload: ((response: CapsulesResponse) => void) | undefined;
    const response = new Promise<CapsulesResponse>((resolve) => {
      finishReload = resolve;
    });
    const fetchCapsulesImpl = vi
      .fn()
      .mockResolvedValueOnce({
        capsules: [makeCapsule({ displayName: "Running Pod", lifecycleState: "indexing" })],
      })
      .mockReturnValue(response);
    const view = render(<ConnectorGraph fetchCapsulesImpl={fetchCapsulesImpl} />);
    try {
      await act(async () => {
        await Promise.resolve();
      });
      const row = screen.getByRole("article", { name: "Knowledge Pod: Running Pod" });
      expect(within(row).getByRole("button", { name: "Pause: Running Pod" })).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      // A real HTTP response yields between loading and settlement; the existing row must
      // stay mounted through that pending interval as well as after the new data arrives.
      expect(screen.getByRole("article", { name: "Knowledge Pod: Running Pod" })).toBe(row);
      if (finishReload === undefined) throw new TypeError("Missing held Pod reload resolver");
      const finish = finishReload;
      await act(async () => {
        finish({
          capsules: [makeCapsule({ displayName: "Running Pod", lifecycleState: "ready" })],
        });
        await response;
      });
      expect(within(row).queryByRole("button", { name: "Pause: Running Pod" })).toBeNull();
      expect(screen.getByRole("article", { name: "Knowledge Pod: Running Pod" })).toBe(row);
      expect(fetchCapsulesImpl).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(fetchCapsulesImpl).toHaveBeenCalledTimes(2);
    } finally {
      view.unmount();
      // Let jsdom finish the focus update queued by unmount before dropping the polling clock.
      await vi.advanceTimersToNextTimerAsync();
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });

  it("asks for confirmation before calling disconnectCapsule (destructive, no undo)", async () => {
    const id = makeCapsuleId("55");
    const capsule = makeCapsule({ id, displayName: "Ready Cap", lifecycleState: "ready" });
    const disconnectCapsuleImpl = vi.fn().mockImplementation(() => okAction(id));
    const user = userEvent.setup();

    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([capsule])}
        disconnectCapsuleImpl={disconnectCapsuleImpl}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Ready Cap")).toBeInTheDocument();
    });

    await chooseFromMenu(user, "More for Ready Cap", "Remove documents from pod");

    // Row click opens the confirm dialog — nothing is deleted yet (uiux-fix F033, C064).
    expect(disconnectCapsuleImpl).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", { name: "Remove documents from pod" });
    expect(dialog.textContent).toContain("Ready Cap");
    // The server deletes the pod's read content with the link (source-lifecycle cascade), so the
    // question must say so and never promise the index stays (#4885 FU-1219-11).
    expect(dialog.textContent).toContain("The pod forgets what Keiko read from them");
    expect(dialog.textContent).not.toMatch(/stays|remains/);

    await user.click(within(dialog).getByRole("button", { name: "Remove" }));

    await waitFor(() => {
      expect(disconnectCapsuleImpl).toHaveBeenCalledWith(id);
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the list on screen while the reload after an action is in flight", async () => {
    const id = makeCapsuleId("57");
    const capsule = makeCapsule({ id, displayName: "Steady Cap", lifecycleState: "ready" });
    const fetchCapsulesImpl = vi
      .fn<() => Promise<CapsulesResponse>>()
      .mockResolvedValueOnce({ capsules: [capsule] })
      .mockReturnValue(new Promise<CapsulesResponse>(() => undefined));
    const user = userEvent.setup();

    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchCapsulesImpl}
        disconnectCapsuleImpl={vi.fn().mockImplementation(() => okAction(id))}
      />,
    );
    await screen.findByText("Steady Cap");

    await chooseFromMenu(user, "More for Steady Cap", "Remove documents from pod");
    await user.click(
      within(screen.getByRole("dialog", { name: "Remove documents from pod" })).getByRole(
        "button",
        { name: "Remove" },
      ),
    );

    await waitFor(() => expect(fetchCapsulesImpl).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Steady Cap")).toBeInTheDocument();
    expect(screen.queryByText(/Loading Knowledge Pods/iu)).toBeNull();
  });

  it("does NOT call disconnectCapsule when the confirmation is cancelled", async () => {
    const id = makeCapsuleId("56");
    const capsule = makeCapsule({ id, displayName: "Keep Cap", lifecycleState: "ready" });
    const disconnectCapsuleImpl = vi.fn().mockImplementation(() => okAction(id));
    const user = userEvent.setup();

    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([capsule])}
        disconnectCapsuleImpl={disconnectCapsuleImpl}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Keep Cap")).toBeInTheDocument();
    });

    await chooseFromMenu(user, "More for Keep Cap", "Remove documents from pod");
    const dialog = screen.getByRole("dialog", { name: "Remove documents from pod" });
    await user.click(within(dialog).getByRole("button", { name: /cancel/i }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(disconnectCapsuleImpl).not.toHaveBeenCalled();
  });

  it("opens capsule details without navigating away when Open is chosen", async () => {
    const id = makeCapsuleId("77");
    const capsule = makeCapsule({ id, displayName: "Health Cap", lifecycleState: "ready" });
    const onOpenCapsule = vi.fn();
    const user = userEvent.setup();

    render(
      <ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} onOpenCapsule={onOpenCapsule} />,
    );

    await waitFor(() => {
      expect(screen.getByText("Health Cap")).toBeInTheDocument();
    });

    await chooseFromMenu(user, "More for Health Cap", "Open");

    expect(onOpenCapsule).toHaveBeenCalledWith(id);
    expect(pushMock).not.toHaveBeenCalled();
  });
});

// The row once hid the lifecycle in details. The approved overview shows one state word per row
// (design-system/knowledge-pods.html#states); the raw lifecycle word still never reaches the row,
// and the identity stays the name plus one plain meta line.
describe("ConnectorGraph — one state word per pod row", () => {
  const stateCases: Array<{
    state: CapsuleLifecycleState;
    rawLabel: string;
    word: string;
    next: string | null;
  }> = [
    { state: "draft", rawLabel: "Draft", word: "Needs processing", next: "Process now" },
    { state: "indexing", rawLabel: "Processing", word: "Processing", next: "Pause" },
    { state: "ready", rawLabel: "Ready", word: "Ready", next: "Use in chat" },
    { state: "stale", rawLabel: "Needs processing", word: "Needs processing", next: "Process now" },
    { state: "deleting", rawLabel: "Deleting…", word: "Deleting", next: null },
    { state: "error", rawLabel: "Error", word: "Failed", next: "Try again" },
  ];

  for (const { state, rawLabel, word, next } of stateCases) {
    it(`shows "${word}" and its one next step for lifecycle "${state}"`, async () => {
      const name = `Cap-${state}`;
      const capsule = makeCapsule({ lifecycleState: state, displayName: name });
      render(<ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} />);

      const row = await screen.findByRole("article", { name: `Knowledge Pod: ${name}` });
      expect(within(row).getByTestId("pod-row-state")).toHaveTextContent(new RegExp(`^${word}$`));
      // The raw status label never shows beside the state word; where both read the same, once.
      expect(within(row).queryAllByText(rawLabel)).toHaveLength(rawLabel === word ? 1 : 0);
      const identity = within(row).getByRole("button", {
        name: `Open Knowledge Pod ${name}`,
      });
      expect(identity).toHaveTextContent(`${name}Documents added`);
      if (next === null) {
        expect(within(row).queryByRole("button", { name: new RegExp(`: ${name}$`) })).toBeNull();
        expect(within(row).getByRole("button", { name: `Delete ${name}` })).toBeDisabled();
      } else {
        expect(within(row).getByRole("button", { name: `${next}: ${name}` })).toBeEnabled();
        expect(within(row).getByRole("button", { name: `Delete ${name}` })).toBeEnabled();
      }
    });
  }

  it("marks a failed pod red and a pod that needs processing amber, never the reverse", async () => {
    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([
          makeCapsule({ id: makeCapsuleId("f"), displayName: "Broken", lifecycleState: "error" }),
          makeCapsule({ id: makeCapsuleId("s"), displayName: "Old", lifecycleState: "stale" }),
          makeCapsule({ id: makeCapsuleId("e"), displayName: "Blank", sourceCount: 0 }),
        ])}
      />,
    );
    const tone = async (name: string): Promise<string | null> =>
      within(await screen.findByRole("article", { name: `Knowledge Pod: ${name}` }))
        .getByTestId("pod-row-state")
        .getAttribute("data-tone");
    expect(await tone("Broken")).toBe("danger");
    expect(await tone("Old")).toBe("warn");
    expect(await tone("Blank")).toBe("hint");
  });
});

describe("ConnectorGraph — error states", () => {
  it("renders an alert when fetchCapsules rejects", async () => {
    const fetchCapsulesImpl = vi.fn().mockRejectedValue(new Error("network error"));

    render(<ConnectorGraph fetchCapsulesImpl={fetchCapsulesImpl} />);

    await waitFor(() => {
      const alert = screen.getByText("network error").closest('[role="alert"]');
      expect(alert).not.toBeNull();
    });

    // Retry button is reachable
    expect(
      screen.getByRole("button", { name: /retry loading Knowledge Pods/i }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("empty-state")).toBeNull();
    expect(screen.queryByRole("button", { name: /create your first Knowledge Pod/i })).toBeNull();
  });

  it("shows the empty state only after a failed load is retried successfully", async () => {
    const user = userEvent.setup();
    const fetchCapsulesImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error("network error"))
      .mockResolvedValue({ capsules: [] });
    render(<ConnectorGraph fetchCapsulesImpl={fetchCapsulesImpl} />);
    const retry = await screen.findByRole("button", { name: /retry loading Knowledge Pods/i });
    expect(screen.queryByTestId("empty-state")).toBeNull();
    await user.click(retry);
    expect(await screen.findByTestId("empty-state")).toBeInTheDocument();
    expect(screen.queryByText("network error")).toBeNull();
  });

  it("retains cached Pod rows when a reload fails", async () => {
    const user = userEvent.setup();
    const capsule = makeCapsule({ displayName: "Cached Pod", lifecycleState: "draft" });
    const fetchCapsulesImpl = vi
      .fn()
      .mockResolvedValueOnce({ capsules: [capsule] })
      .mockRejectedValue(new Error("network error"));
    render(<ConnectorGraph fetchCapsulesImpl={fetchCapsulesImpl} startIndexingImpl={okAction} />);
    await user.click(await screen.findByRole("button", { name: "Process now: Cached Pod" }));
    expect(await screen.findByText("network error")).toBeInTheDocument();
    expect(screen.getByText("Cached Pod")).toBeInTheDocument();
    expect(screen.queryByTestId("empty-state")).toBeNull();
  });

  it("keeps each pod busy and its failure visible through other actions and retries", async () => {
    const first = makeCapsule({ displayName: "First", lifecycleState: "draft" });
    const second = makeCapsule({
      id: makeCapsuleId("2"),
      displayName: "Second",
      lifecycleState: "draft",
    });
    const a = holdRead<CapsuleActionResponse>();
    const b = holdRead<CapsuleActionResponse>();
    const start = vi
      .fn()
      .mockReturnValueOnce(a.promise)
      .mockReturnValueOnce(b.promise)
      .mockImplementation(okAction);
    render(
      <ConnectorGraph fetchCapsulesImpl={fetchWith([first, second])} startIndexingImpl={start} />,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Process now: First" }));
    await user.click(screen.getByRole("button", { name: "Process now: Second" }));
    const firstRow = screen.getByText("First").closest("li");
    if (!firstRow) throw new Error("Missing pod row");
    expect(within(firstRow).getByRole("article")).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "Delete First" })).toBeDisabled();
    await act(async () => b.reject(new Error("second failed")));
    expect(screen.getByText(/second failed/)).toBeVisible();
    expect(within(firstRow).getByRole("article")).toHaveAttribute("aria-busy", "true");
    await act(async () => a.reject(new Error("first failed")));
    expect(screen.getByText(/first failed/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Process now: First" }));
    expect(screen.queryByText(/first failed/)).toBeNull();
    expect(screen.getByText(/second failed/)).toBeVisible();
  });

  it("keeps a pause failure when the earlier Continue answers late", async () => {
    const running = makeCapsule({ displayName: "Reporting", lifecycleState: "indexing" });
    const interrupted = {
      ...running,
      latestRun: {
        status: "running" as const,
        startedAt: 1_000,
        totalDocuments: 2,
        processedDocuments: 0,
        failedDocuments: 0,
        skippedDocuments: 0,
        resumeJobId: "job",
        resumableDocuments: 1,
      },
    };
    const list = vi
      .fn()
      .mockResolvedValueOnce({ capsules: [interrupted] })
      .mockResolvedValue({ capsules: [running] });
    const resume = holdRead<CapsuleActionResponse>();
    render(
      <ConnectorGraph
        fetchCapsulesImpl={list}
        resumeCapsuleImpl={() => resume.promise}
        cancelIndexingImpl={vi.fn().mockRejectedValue(new Error("pause failed"))}
      />,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Continue: Reporting" }));
    await user.click(await screen.findByRole("button", { name: "Pause: Reporting" }));
    expect(await screen.findByText(/pause failed/)).toBeVisible();
    await act(async () => resume.reject(new Error("late reply")));
    expect(screen.getByText(/pause failed/)).toBeVisible();
    expect(screen.queryByText(/late reply/)).toBeNull();
  });

  it("keeps simultaneous collection deletes independent of each other", async () => {
    const first = makeCapsuleSet({ displayName: "March" });
    const second = makeCapsuleSet({ id: makeCapsuleSetId("2"), displayName: "June" });
    const a = holdRead<CapsuleSetActionResponse>();
    const b = holdRead<CapsuleSetActionResponse>();
    const remove = vi.fn().mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([makeCapsule()])}
        fetchCapsuleSetsImpl={fetchSetsWith([first, second])}
        deleteCapsuleSetImpl={remove}
      />,
    );
    const user = userEvent.setup();
    for (const name of ["March", "June"]) {
      await user.click(await screen.findByRole("button", { name: `Delete ${name}` }));
      await user.click(screen.getByRole("button", { name: "Delete collection" }));
    }
    const trash = screen.getByRole("button", { name: "Delete June" });
    expect(screen.getByRole("button", { name: "Delete March" })).toBeDisabled();
    await act(async () => a.reject(new Error("March failed")));
    expect(trash).toBeDisabled();
    await act(async () => b.reject(new Error("June failed")));
    expect(screen.getByText(/March failed/)).toBeVisible();
    expect(screen.getByText(/June failed/)).toBeVisible();
    expect(trash).toBeEnabled();
  });

  it("renders an alert when an action rejects", async () => {
    const id = makeCapsuleId("err");
    const capsule = makeCapsule({ id, displayName: "Error Cap", lifecycleState: "draft" });
    const startIndexingImpl = vi.fn().mockRejectedValue(new Error("index failed"));
    const user = userEvent.setup();

    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([capsule])}
        startIndexingImpl={startIndexingImpl}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Error Cap")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Process now: Error Cap" }));

    await waitFor(() => {
      const alerts = screen.getAllByRole("alert");
      const hasError = alerts.some((el) => el.textContent?.includes("index failed") === true);
      expect(hasError).toBe(true);
    });
  });
});

describe("ConnectorGraph — a11y", () => {
  it("jest-axe: empty state has no violations", async () => {
    const { container } = render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} />);
    await waitFor(() => {
      expect(screen.getByTestId("empty-state")).toBeInTheDocument();
    });
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });

  it("jest-axe: Knowledge Pod list has no violations", async () => {
    const capsules = [
      makeCapsule({ id: makeCapsuleId("1"), displayName: "A Doc", lifecycleState: "ready" }),
      makeCapsule({ id: makeCapsuleId("2"), displayName: "B Doc", lifecycleState: "indexing" }),
      makeCapsule({
        id: makeCapsuleId("3"),
        displayName: "C Doc",
        lifecycleState: "stale",
        knowledgePod: {
          readiness: "degraded",
          embeddingCompatibilityStatus: "unavailable",
          embeddingCompatibilityReason: "policy-denied",
          reindexRecommended: false,
          queryEmbeddingAllowed: false,
          guidance: { code: "embedding-unavailable", scope: "pod", tone: "danger" },
        },
      }),
      makeCapsule({ id: makeCapsuleId("4"), displayName: "D Doc", lifecycleState: "error" }),
    ];
    const { container } = render(<ConnectorGraph fetchCapsulesImpl={fetchWith(capsules)} />);
    await waitFor(() => {
      expect(screen.getByText("A Doc")).toBeInTheDocument();
    });
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });

  it("jest-axe: incompatible and policy-denied guidance render without violations", async () => {
    const capsules = [
      makeCapsule({
        id: makeCapsuleId("incompatible"),
        displayName: "Incompatible Pod",
        lifecycleState: "ready",
        knowledgePod: {
          readiness: "degraded",
          embeddingCompatibilityStatus: "incompatible",
          embeddingCompatibilityReason: "fingerprint-mismatch",
          reindexRecommended: true,
          queryEmbeddingAllowed: false,
          guidance: { code: "embedding-mismatch", scope: "pod", tone: "warning" },
        },
      }),
      makeCapsule({
        id: makeCapsuleId("denied"),
        displayName: "Denied Pod",
        lifecycleState: "ready",
        knowledgePod: {
          readiness: "degraded",
          sealed: true,
          reindexRecommended: false,
          queryEmbeddingAllowed: false,
          guidance: { code: "policy-denied", scope: "pod", tone: "danger" },
        },
      }),
    ];
    const { container } = render(<ConnectorGraph fetchCapsulesImpl={fetchWith(capsules)} />);
    await waitFor(() => {
      expect(screen.getByText("Incompatible Pod")).toBeInTheDocument();
    });
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });
});

describe("ConnectorGraph — drag handle keyboard semantics (GEN-UI-KEYBOARD-004 / -INTERACTION-004)", () => {
  // The handle is never a keyboard-inert tab stop: on a pod row it opens the pod (its name is the
  // way in), so it is a tab stop that acts on Enter; placing on the canvas stays a menu item.
  it("opens the pod from its name by click and by keyboard, and keeps Place on canvas in the menu", async () => {
    const user = userEvent.setup();
    const onOpenCapsule = vi.fn();
    const capsule = makeCapsule({ id: makeCapsuleId("dh"), displayName: "Handle Cap" });
    render(
      <ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} onOpenCapsule={onOpenCapsule} />,
    );

    const handle = await screen.findByRole("button", { name: "Open Knowledge Pod Handle Cap" });
    expect(handle).toHaveAttribute("tabindex", "0");
    await user.click(within(handle).getByText("Handle Cap"));
    expect(onOpenCapsule).toHaveBeenNthCalledWith(1, makeCapsuleId("dh"));

    handle.focus();
    await user.keyboard("{Enter}");
    expect(onOpenCapsule).toHaveBeenNthCalledWith(2, makeCapsuleId("dh"));
    await user.keyboard(" ");
    expect(onOpenCapsule).toHaveBeenCalledTimes(3);

    await user.click(screen.getByRole("button", { name: "More for Handle Cap" }));
    expect(screen.getByRole("menuitem", { name: "Place on canvas" })).toBeInTheDocument();
  });

  it("does not open the pod when the pointer dragged the row", async () => {
    const onOpenCapsule = vi.fn();
    const capsule = makeCapsule({ id: makeCapsuleId("dg"), displayName: "Dragged Cap" });
    render(
      <ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} onOpenCapsule={onOpenCapsule} />,
    );

    const handle = await screen.findByRole("button", { name: "Open Knowledge Pod Dragged Cap" });
    fireEvent.pointerDown(handle, { button: 0, isPrimary: true, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 80, clientY: 80 });
    fireEvent.pointerUp(window, { clientX: 80, clientY: 80 });
    fireEvent.click(handle);
    expect(onOpenCapsule).not.toHaveBeenCalled();
  });

  it("keeps the handle of a collection, which has no page to open, out of the Tab order", async () => {
    const set = makeCapsuleSet({ displayName: "Set Handle" });
    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([makeCapsule()])}
        fetchCapsuleSetsImpl={fetchSetsWith([set])}
      />,
    );
    const handle = await screen.findByRole("button", {
      name: "Drag Knowledge Pod Set Set Handle to the workspace",
    });
    expect(handle).toHaveAttribute("tabindex", "-1");
    const user = userEvent.setup();
    handle.focus();
    expect(handle).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: /Use in chat.*Set Handle/u })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Delete Set Handle" })).toHaveFocus();
    await user.tab();
    const menu = screen.getByRole("button", { name: "More for Set Handle" });
    expect(menu).toHaveFocus();
    expect(menu).toHaveAttribute("data-variant", "ghost");
  });
});

describe("ConnectorGraph — CreateCapsuleDialog focus management (test-plan #26)", () => {
  async function openCreateDialog(): Promise<{
    user: ReturnType<typeof userEvent.setup>;
    trigger: HTMLElement;
  }> {
    const user = userEvent.setup();
    render(<ConnectorGraph fetchCapsulesImpl={emptyFetch} />);
    const trigger = await screen.findByRole("button", { name: "Create pod" });
    trigger.focus();
    await user.click(trigger);
    await user.click(screen.getByRole("menuitem", { name: /^Documents/ }));
    await screen.findByRole("dialog", { name: /new Knowledge Pod/i });
    return { user, trigger };
  }

  it("moves focus into the dialog (the name input) on open", async () => {
    await openCreateDialog();
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText(/^Name$/u));
    });
  });

  it("traps Tab within the dialog, wrapping last -> first", async () => {
    await openCreateDialog();
    const dialog = screen.getByRole("dialog", { name: /new Knowledge Pod/i });
    const submitBtn = within(dialog).getByRole("button", { name: "Create pod" });
    submitBtn.focus();
    // Tab off the last focusable wraps back to the first (the input).
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(document.activeElement).toBe(within(dialog).getByLabelText(/^Name$/u));
  });

  it("traps Shift+Tab within the dialog, wrapping first -> last", async () => {
    await openCreateDialog();
    const dialog = screen.getByRole("dialog", { name: /new Knowledge Pod/i });
    const input = within(dialog).getByLabelText(/^Name$/u);
    input.focus();
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Create pod" }));
  });

  it("closes on Escape and restores focus to the trigger", async () => {
    const { trigger } = await openCreateDialog();
    const dialog = screen.getByRole("dialog", { name: /new Knowledge Pod/i });
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /new Knowledge Pod/i })).toBeNull();
    });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("jest-axe: the create dialog has no violations", async () => {
    await openCreateDialog();
    const results = await axe(document.body);
    expect(results).toHaveNoViolations();
  });
});

describe("ConnectorGraph — DisconnectConfirmDialog focus management (test-plan #27)", () => {
  async function openDisconnectDialog(): Promise<{
    user: ReturnType<typeof userEvent.setup>;
    trigger: HTMLElement;
  }> {
    const capsule = makeCapsule({ id: makeCapsuleId("dc"), displayName: "Ready Cap" });
    const user = userEvent.setup();
    render(<ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} />);
    await waitFor(() => {
      expect(screen.getByText("Ready Cap")).toBeInTheDocument();
    });
    const trigger = screen.getByRole("button", { name: "More for Ready Cap" });
    await user.click(trigger);
    await user.click(screen.getByRole("menuitem", { name: "Remove documents from pod" }));
    await screen.findByRole("dialog", { name: "Remove documents from pod" });
    return { user, trigger };
  }

  it("moves focus into the dialog (first focusable) on open", async () => {
    await openDisconnectDialog();
    const dialog = screen.getByRole("dialog", { name: "Remove documents from pod" });
    await waitFor(() => {
      expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: /cancel/i }));
    });
  });

  it("traps Tab within the dialog, wrapping last -> first", async () => {
    await openDisconnectDialog();
    const dialog = screen.getByRole("dialog", { name: "Remove documents from pod" });
    const confirmBtn = within(dialog).getByRole("button", { name: "Remove" });
    confirmBtn.focus();
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: /cancel/i }));
  });

  it("traps Shift+Tab within the dialog, wrapping first -> last", async () => {
    await openDisconnectDialog();
    const dialog = screen.getByRole("dialog", { name: "Remove documents from pod" });
    const cancelBtn = within(dialog).getByRole("button", { name: /cancel/i });
    cancelBtn.focus();
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Remove" }));
  });

  it("re-enters the dialog when focus drops to document.body", async () => {
    await openDisconnectDialog();
    const dialog = screen.getByRole("dialog", { name: "Remove documents from pod" });
    const cancel = within(dialog).getByRole("button", { name: /cancel/i });

    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);

    const notCanceled = fireEvent.keyDown(document, { key: "Tab" });

    expect(notCanceled).toBe(false);
    expect(cancel).toHaveFocus();
  });

  it("closes on Escape and restores focus to the trigger", async () => {
    const { trigger } = await openDisconnectDialog();
    const dialog = screen.getByRole("dialog", { name: "Remove documents from pod" });
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Remove documents from pod" })).toBeNull();
    });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("jest-axe: the disconnect dialog has no violations", async () => {
    await openDisconnectDialog();
    const results = await axe(document.body);
    expect(results).toHaveNoViolations();
  });
});

describe("ConnectorGraph — manual refresh diagnostics panel (Epic #1856, Issue #1893)", () => {
  function manualRefreshCapsule(
    overrides: Partial<CapsuleListEntry["knowledgePod"]> = {},
  ): CapsuleListEntry {
    return makeCapsule({
      id: makeCapsuleId("manual"),
      displayName: "Operator Manual",
      lifecycleState: "ready",
      knowledgePod: {
        readiness: "ready",
        reindexRecommended: false,
        queryEmbeddingAllowed: true,
        ...overrides,
      },
    });
  }

  it("renders the panel, counts and reason guidance in German", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    const capsule = manualRefreshCapsule({
      manualRefresh: {
        schemaVersion: "1",
        outcome: "partial",
        sourceKind: "html-manual-local",
        counts: {
          addedPages: 1,
          changedPages: 0,
          removedPages: 0,
          movedPages: 0,
          unchangedPages: 5,
          failedPages: 2,
          deniedLinks: 1,
        },
        removalDetection: "not-evaluated-page-limit",
        crawlRunFingerprint: "fp-de-1",
        reasonCodes: ["pages-failed", "links-denied"],
        refreshedAt: 1_700_000_100_000,
      },
    });
    render(
      <I18nProvider>
        <ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} />
      </I18nProvider>,
    );

    expect(await screen.findByText("Letzte Aktualisierung")).toBeInTheDocument();
    expect(screen.getByText("Teilweise")).toBeInTheDocument();
    expect(screen.getByText("Abgelehnte Links")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Entfernte Seiten konnten in diesem Lauf nicht erkannt werden (der Crawl hat sein Seitenlimit erreicht).",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Einige Links wurden übersprungen, weil sie außerhalb des freigegebenen Umfangs lagen.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Last refresh")).toBeNull();
  });

  it("renders no panel when manualRefresh is absent", async () => {
    const { container } = render(
      <ConnectorGraph fetchCapsulesImpl={fetchWith([manualRefreshCapsule()])} />,
    );
    await waitFor(() => {
      expect(screen.getByText("Operator Manual")).toBeInTheDocument();
    });
    expect(screen.queryByText("Last refresh")).toBeNull();
    expect(container.querySelector(".lkd-manual-refresh")).toBeNull();
  });

  it("renders an updated refresh with counts and no leaked path/origin", async () => {
    const capsule = manualRefreshCapsule({
      manualRefresh: {
        schemaVersion: "1",
        outcome: "updated",
        sourceKind: "html-manual-http",
        counts: {
          addedPages: 3,
          changedPages: 2,
          removedPages: 1,
          movedPages: 0,
          unchangedPages: 10,
          failedPages: 0,
          deniedLinks: 0,
        },
        removalDetection: "evaluated",
        crawlRunFingerprint: "fp-abc123def456",
        reasonCodes: ["pages-added", "pages-changed", "pages-removed"],
        refreshedAt: 1_700_000_000_000,
      },
    });
    const { container } = render(<ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} />);
    await waitFor(() => {
      expect(screen.getByText("Last refresh")).toBeInTheDocument();
    });
    expect(screen.getByText("Updated")).toBeInTheDocument();
    expect(screen.getByText("3")).toBeInTheDocument();
    expect(screen.getByText("New pages were discovered and processed.")).toBeInTheDocument();
    expect(
      screen.getByText("Existing pages changed and were processed again."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Pages that are no longer reachable were removed from the pod."),
    ).toBeInTheDocument();
    const text = container.textContent ?? "";
    expect(text).not.toContain("http");
    expect(text).not.toContain("/keiko-html-manual");
    expect(text).not.toContain("fp-abc123def456");
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });

  it("renders a partial refresh as a warning tone with failed/denied counts", async () => {
    const capsule = manualRefreshCapsule({
      manualRefresh: {
        schemaVersion: "1",
        outcome: "partial",
        sourceKind: "html-manual-local",
        counts: {
          addedPages: 1,
          changedPages: 0,
          removedPages: 0,
          movedPages: 0,
          unchangedPages: 5,
          failedPages: 2,
          deniedLinks: 1,
        },
        removalDetection: "evaluated",
        crawlRunFingerprint: "fp-partial-1",
        reasonCodes: ["pages-failed", "links-denied"],
        refreshedAt: 1_700_000_100_000,
      },
    });
    const { container } = render(<ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} />);
    await waitFor(() => {
      expect(screen.getByText("Last refresh")).toBeInTheDocument();
    });
    expect(screen.getByText("Partial")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Some pages could not be processed again and may be temporarily unsearchable; a future successful refresh will retry them.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Some links were skipped because they fell outside the approved scope."),
    ).toBeInTheDocument();
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });

  it("renders a failed refresh as an error tone", async () => {
    const capsule = manualRefreshCapsule({
      manualRefresh: {
        schemaVersion: "1",
        outcome: "failed",
        sourceKind: "html-manual-http",
        counts: {
          addedPages: 0,
          changedPages: 0,
          removedPages: 0,
          movedPages: 0,
          unchangedPages: 0,
          failedPages: 0,
          deniedLinks: 0,
        },
        removalDetection: "not-evaluated-page-limit",
        crawlRunFingerprint: "fp-failed-1",
        reasonCodes: ["index-failed"],
        refreshedAt: 1_700_000_200_000,
      },
    });
    const { container } = render(<ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} />);
    await waitFor(() => {
      expect(screen.getByText("Last refresh")).toBeInTheDocument();
    });
    const panel = container.querySelector(".lkd-manual-refresh");
    expect(panel).not.toBeNull();
    expect(
      within(panel as HTMLElement).getByText("Failed", { selector: ".lk-badge" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Processing failed during refresh. Pages that were being processed again at the time of failure may be temporarily unsearchable until a future successful refresh repairs them.",
      ),
    ).toBeInTheDocument();
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });

  it("renders a cancelled refresh as a draft-tone badge with cancellation guidance", async () => {
    const capsule = manualRefreshCapsule({
      manualRefresh: {
        schemaVersion: "1",
        outcome: "cancelled",
        sourceKind: "html-manual-http",
        counts: {
          addedPages: 0,
          changedPages: 0,
          removedPages: 0,
          movedPages: 0,
          unchangedPages: 0,
          failedPages: 0,
          deniedLinks: 0,
        },
        removalDetection: "not-evaluated-page-limit",
        crawlRunFingerprint: "fp-cancelled-1",
        reasonCodes: ["crawl-cancelled"],
        refreshedAt: 1_700_000_400_000,
      },
    });
    const { container } = render(<ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} />);
    await waitFor(() => {
      expect(screen.getByText("Last refresh")).toBeInTheDocument();
    });
    const panel = container.querySelector(".lkd-manual-refresh");
    expect(panel).not.toBeNull();
    expect(
      within(panel as HTMLElement).getByText("Cancelled", { selector: ".lk-badge" }),
    ).toBeInTheDocument();
    expect(within(panel as HTMLElement).getByText("Cancelled").dataset["state"]).toBe("draft");
    expect(
      screen.getByText(
        "The refresh was cancelled. Pages not yet reached are unaffected; a page already being processed again at that moment may be temporarily unsearchable until a future successful refresh.",
      ),
    ).toBeInTheDocument();
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });

  it("shows a removal-skipped note when the crawl reached its page limit", async () => {
    const capsule = manualRefreshCapsule({
      manualRefresh: {
        schemaVersion: "1",
        outcome: "unchanged",
        sourceKind: "html-manual-http",
        counts: {
          addedPages: 0,
          changedPages: 0,
          removedPages: 0,
          movedPages: 0,
          unchangedPages: 40,
          failedPages: 0,
          deniedLinks: 0,
        },
        removalDetection: "not-evaluated-page-limit",
        crawlRunFingerprint: "fp-limit-1",
        reasonCodes: ["scope-limit-reached", "removal-detection-skipped"],
        refreshedAt: 1_700_000_300_000,
      },
    });
    const { container } = render(<ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} />);
    await waitFor(() => {
      expect(screen.getByText("Last refresh")).toBeInTheDocument();
    });
    expect(
      screen.getByText(
        "Removed pages could not be detected this run (the crawl reached its page limit).",
      ),
    ).toBeInTheDocument();
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });

  // The <section> in connector-graph.tsx carries BOTH `lkd-manual-refresh` and the `panelScope`
  // CSS-module class on the SAME element (see the ManualRefreshPanel className above). jsdom does
  // not apply real stylesheet box-model rules, so a descendant-combinator ("scope .lkd-manual-refresh")
  // root rule would silently never match without failing any DOM/a11y assertion above. Guard the
  // source selector at the string level, as PdfCitationPreviewWindow.test.tsx does for the same class
  // of jsdom gap.
  it("scopes the panel root rule with a compound selector, not a descendant combinator", () => {
    const css = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "manual-refresh-panel.module.css"),
      "utf8",
    );
    expect(css).toMatch(/\.panelScope:global\(\.lkd-manual-refresh\)\s*\{/);
    expect(css).not.toMatch(/\.panelScope\s+:global\(\.lkd-manual-refresh\)\s*\{/);
  });
});

describe("ConnectorGraph — responsive layout (AUDIT-E1821-004)", () => {
  it("renders the page and dialogs on the shared fluid layout classes, not fixed pixel widths", async () => {
    const capsule = makeCapsule({ displayName: "Alpha" });
    const { container } = render(<ConnectorGraph fetchCapsulesImpl={fetchWith([capsule])} />);
    await waitFor(() => {
      expect(screen.getByText("Alpha")).toBeInTheDocument();
    });
    const page = container.querySelector(".lk-page");
    expect(page).not.toBeNull();
    expect(page).not.toHaveAttribute("style");
  });

  // jsdom does not apply real stylesheet box-model rules (see the panel-scope guard above), so
  // pin the source `.lk-page` / `.mc-dialog` fluid-width rules at the string level instead of
  // relying on computed layout.
  it("keeps the page and dialog primitives fluid in globals.css instead of a fixed pixel width", () => {
    const css = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../globals.css"),
      "utf8",
    );
    const lkPageBlock = /\.lk-page\s*\{[^}]*\}/.exec(css)?.[0] ?? "";
    const mcDialogBlock = /\.mc-dialog\s*\{[^}]*\}/.exec(css)?.[0] ?? "";
    const detailCss = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "capsule-detail.module.css"),
      "utf8",
    );
    const pageRules = detailCss.match(/\.detailPage\s*\{[^}]*\}/gu);
    expect(pageRules).toBeDefined();
    for (const rule of pageRules ?? []) {
      expect(rule).not.toMatch(/(?:max-width|padding-inline):/u);
    }
    expect(lkPageBlock).toMatch(/width:\s*100%/);
    expect(mcDialogBlock).toMatch(/width:\s*min\(/);
  });
});

// design-system/knowledge-pods.html#delete: one visible, safe delete for every document pod.
type DeleteCapsule = (capsuleId: KnowledgeCapsuleId) => Promise<CapsuleActionResponse>;

describe("ConnectorGraph — delete a document pod", () => {
  function renderPod(deleteCapsuleImpl: DeleteCapsule): void {
    const capsule = makeCapsule({
      id: makeCapsuleId("del"),
      displayName: "Contracts",
      knowledgePod: {
        readiness: "ready",
        reindexRecommended: false,
        queryEmbeddingAllowed: true,
        counts: {
          capsuleCount: 1,
          sourceCount: 2,
          documentCount: 12,
          chunkCount: 40,
          vectorCount: 40,
        },
      },
    });
    render(
      <ConnectorGraph
        fetchCapsulesImpl={fetchWith([capsule])}
        deleteCapsuleImpl={deleteCapsuleImpl}
      />,
    );
  }

  it("opens one confirmation with neutral consequences and focus on Cancel", async () => {
    const deleteCapsuleImpl = vi
      .fn<DeleteCapsule>()
      .mockImplementation(() => okAction(makeCapsuleId("del")));
    const user = userEvent.setup();
    renderPod(deleteCapsuleImpl);

    await user.click(await screen.findByRole("button", { name: "Delete Contracts" }));

    const dialog = screen.getByRole("alertdialog", { name: "Delete “Contracts”?" });
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    // The title carries the trash mark; it is decoration, so the accessible name stays the question.
    const title = within(dialog).getByRole("heading", { name: "Delete “Contracts”?" });
    expect(within(title).getByTestId("delete-mark")).toHaveAttribute("aria-hidden", "true");
    expect(dialog).toHaveTextContent("Keiko forgets what it processed from 12 documents.");
    expect(dialog).toHaveTextContent("Your files stay untouched.");
    expect(dialog).toHaveTextContent("This cannot be undone.");
    // No typed name: the dialog has no text field.
    expect(within(dialog).queryByRole("textbox")).toBeNull();
    // The confirm button is the only danger-styled control in the dialog.
    const danger = dialog.querySelectorAll('[data-variant="danger"]');
    expect(danger).toHaveLength(1);
    expect(danger[0]).toHaveTextContent("Delete pod");
    expect(deleteCapsuleImpl).not.toHaveBeenCalled();
  });

  it("deletes the pod through deleteCapsule once the person confirms", async () => {
    const deleteCapsuleImpl = vi
      .fn<DeleteCapsule>()
      .mockImplementation(() => okAction(makeCapsuleId("del")));
    const user = userEvent.setup();
    renderPod(deleteCapsuleImpl);

    await user.click(await screen.findByRole("button", { name: "Delete Contracts" }));
    await user.click(screen.getByRole("button", { name: "Delete pod" }));

    await waitFor(() => {
      expect(deleteCapsuleImpl).toHaveBeenCalledExactlyOnceWith(makeCapsuleId("del"));
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("says Deleting on the row while a slow delete runs, then removes the row", async () => {
    let finish: (() => void) | undefined;
    const deleteCapsuleImpl = vi.fn<DeleteCapsule>().mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = (): void => {
            void okAction(makeCapsuleId("del")).then(resolve);
          };
        }),
    );
    const user = userEvent.setup();
    renderPod(deleteCapsuleImpl);

    await user.click(await screen.findByRole("button", { name: "Delete Contracts" }));
    await user.click(screen.getByRole("button", { name: "Delete pod" }));

    const row = await screen.findByRole("article", { name: /Contracts/u });
    await waitFor(() => {
      expect(within(row).getByText("Deleting")).toBeInTheDocument();
    });
    expect(within(row).getByRole("button", { name: "Delete Contracts" })).toBeDisabled();
    finish?.();
    // Once the server confirms, the row leaves at once, even while the list still names the pod;
    // it never stands there back at "Ready".
    await waitFor(() => {
      expect(screen.queryByRole("article", { name: /Contracts/u })).toBeNull();
    });
  });

  it("cancels with Escape and with Enter on the focused Cancel, deleting nothing", async () => {
    const deleteCapsuleImpl = vi.fn<DeleteCapsule>();
    const user = userEvent.setup();
    renderPod(deleteCapsuleImpl);

    const trash = await screen.findByRole("button", { name: "Delete Contracts" });
    await user.click(trash);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).toBeNull();

    await user.click(trash);
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(deleteCapsuleImpl).not.toHaveBeenCalled();
  });

  it("shows a failed delete in the page alert and records a correlated diagnostic", async () => {
    const diagnostic = vi.fn<ClientDiagnosticWriter>();
    setClientDiagnosticWriter(diagnostic);
    const deleteCapsuleImpl = vi.fn<DeleteCapsule>().mockRejectedValue(new Error("delete failed"));
    const user = userEvent.setup();
    renderPod(deleteCapsuleImpl);

    await user.click(await screen.findByRole("button", { name: "Delete Contracts" }));
    await user.click(screen.getByRole("button", { name: "Delete pod" }));

    await waitFor(() => {
      expect(
        screen.getAllByRole("alert").some((alert) => alert.textContent?.includes("delete failed")),
      ).toBe(true);
    });
    expect(diagnostic).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ correlationId: expect.any(String) }),
    );
  });
});

describe("ConnectorGraph — Use in chat", () => {
  it("asks the workspace to open a new chat with this pod as its knowledge source", async () => {
    const workspace = installWorkspace();
    const listener = vi.fn();
    window.addEventListener(LOCAL_KNOWLEDGE_USE_IN_CHAT_EVENT, listener);
    try {
      const user = userEvent.setup();
      render(
        <ConnectorGraph
          fetchCapsulesImpl={fetchWith([
            makeCapsule({ id: makeCapsuleId("chat"), displayName: "Handbook" }),
          ])}
        />,
      );
      await user.click(await screen.findByRole("button", { name: "Use in chat: Handbook" }));
      expect(listener).toHaveBeenCalledTimes(1);
      const event = listener.mock.calls[0]?.[0] as CustomEvent<LocalKnowledgeUseInChatDetail>;
      expect(event.detail.payload).toEqual({
        kind: "capsule",
        id: "cap-chat",
        label: "Handbook",
        lifecycleState: "ready",
      });
    } finally {
      window.removeEventListener(LOCAL_KNOWLEDGE_USE_IN_CHAT_EVENT, listener);
      workspace.remove();
    }
  });

  it("records a diagnostic instead of failing silently when no workspace is there", async () => {
    const diagnostic = vi.fn<ClientDiagnosticWriter>();
    setClientDiagnosticWriter(diagnostic);
    const listener = vi.fn();
    window.addEventListener(LOCAL_KNOWLEDGE_USE_IN_CHAT_EVENT, listener);
    try {
      const user = userEvent.setup();
      render(<ConnectorGraph fetchCapsulesImpl={fetchWith([makeCapsule()])} />);
      await user.click(await screen.findByRole("button", { name: "Use in chat: My Capsule" }));
      expect(listener).not.toHaveBeenCalled();
      expect(diagnostic).toHaveBeenCalledWith(
        "Knowledge Pod use in chat had no workspace to open a chat in.",
        expect.objectContaining({ correlationId: expect.any(String) }),
      );
    } finally {
      window.removeEventListener(LOCAL_KNOWLEDGE_USE_IN_CHAT_EVENT, listener);
    }
  });
});

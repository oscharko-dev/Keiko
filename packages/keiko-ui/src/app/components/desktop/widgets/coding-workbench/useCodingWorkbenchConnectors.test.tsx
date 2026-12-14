import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { AtlassianConnectorMetadata } from "@/lib/atlassian-connectors-api";

import type { McpServerChoice } from "../../useMcpServerChoices";
import { useCodingWorkbenchConnectors } from "./useCodingWorkbenchConnectors";

const mocks = vi.hoisted(() => ({
  servers: {
    servers: [] as readonly McpServerChoice[],
    loading: false,
    failed: false,
    reload: vi.fn(),
  },
}));
vi.mock("../../useMcpServerChoices", () => ({
  useMcpServerChoices: (): typeof mocks.servers => mocks.servers,
}));
const github = vi.hoisted(() => ({
  list: vi.fn<() => Promise<readonly GitHubPodView[]>>(),
}));
vi.mock("@/lib/github-pods-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/github-pods-api")>();
  return { ...actual, listGitHubPods: (): Promise<readonly GitHubPodView[]> => github.list() };
});

const READY_POD = "d5f5681e-ce98-4c3c-b27e-51d707c9d018";
const OTHER_POD = "0d6c5d3e-7a41-4f0e-9a52-3c1f8e4b7a10";

function pod(
  podId: string,
  name: string,
  overrides: {
    readonly verificationStatus?: string;
    readonly verificationInProgress?: boolean;
  } = {},
): AtlassianConnectorMetadata {
  return {
    provider: "jira",
    deployment: "data-center",
    authRef: `credential-${podId}`,
    displayName: name,
    baseUrl: "https://jira.example.invalid",
    createdAt: 1,
    livePod: {
      kind: "jira-live",
      podId,
      authenticationGeneration: 1,
      verificationRevision: 1,
      verificationInProgress: overrides.verificationInProgress ?? false,
      verificationStatus: overrides.verificationStatus ?? "ok",
      capabilities: ["live-read", "live-write"],
    },
  } as unknown as AtlassianConnectorMetadata;
}

beforeEach(() => {
  vi.clearAllMocks();
  github.list.mockResolvedValue([]);
  mocks.servers = {
    servers: [
      { name: "wiki", state: "connected" },
      { name: "build", state: "idle" },
      { name: "alpha", state: "idle" },
    ],
    loading: false,
    failed: false,
    reload: vi.fn(),
  };
});

describe("the Jira Pod the person picks for the next run", () => {
  it("grants administration only through a separate ready-Pod selection and drops it on every Pod switch", async () => {
    const list = vi.fn(() =>
      Promise.resolve([pod(READY_POD, "Acme Jira"), pod(OTHER_POD, "Other Jira")]),
    );
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(result.current.menu.pods).toHaveLength(2));
    expect(result.current.menu.jiraAdministrationEnabled).toBe(false);
    act(() => result.current.menu.onJiraAdministrationChange?.(true));
    expect(result.current.connectorScopes).toBeUndefined();
    act(() => result.current.menu.onPodChange(READY_POD));
    expect(result.current.connectorScopes).toBeUndefined();
    act(() => result.current.menu.onJiraAdministrationChange?.(true));
    expect(result.current.menu.jiraAdministrationEnabled).toBe(true);
    expect(result.current.connectorScopes).toEqual(["issue-tracker.admin"]);
    act(() => result.current.menu.onPodChange(OTHER_POD));
    expect(result.current.menu.jiraAdministrationEnabled).toBe(false);
    expect(result.current.connectorScopes).toBeUndefined();
    act(() => result.current.menu.onPodChange(READY_POD));
    expect(result.current.connectorScopes).toBeUndefined();
    act(() => result.current.menu.onJiraAdministrationChange?.(true));
    act(() => result.current.menu.onJiraAdministrationChange?.(false));
    expect(result.current.connectorScopes).toBeUndefined();
  });

  // R6 (#4698): a recovered run's frozen selection fills the menu, so its Retry states it.
  it("fills the menu from a recovered run's selection, keeping its grant while the list loads", async () => {
    const list = vi.fn(() => Promise.resolve([pod(READY_POD, "Acme Jira")]));
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));
    act(() => {
      result.current.seed({
        projectMemory: { enabled: false },
        jiraPodId: READY_POD,
        githubPodId: null,
        knowledgeScopes: [{ kind: "capsule", capsuleId: "specs" }],
        connectorScopes: ["issue-tracker.admin"],
        mcpServers: ["wiki"],
      });
    });
    await waitFor(() => expect(result.current.jiraPodId).toBe(READY_POD));
    expect(result.current.connectorScopes).toEqual(["issue-tracker.admin"]);
    expect(result.current.mcpServers).toEqual(["wiki"]);
    expect(result.current.knowledgeScopes).toEqual([{ kind: "capsule", capsuleId: "specs" }]);
    act(() => {
      result.current.seed({
        projectMemory: { enabled: true },
        jiraPodId: null,
        githubPodId: null,
        knowledgeScopes: [],
        connectorScopes: [],
        mcpServers: "all-enabled",
      });
    });
    expect(result.current.jiraPodId).toBeUndefined();
    expect(result.current.connectorScopes).toBeUndefined();
    expect(result.current.mcpServers).toBeUndefined();
    expect(result.current.knowledgeScopes).toBeUndefined();
  });

  it("never restores an administration opt-in after the selected Pod lost readiness", async () => {
    let pods = [pod(READY_POD, "Acme Jira")];
    const list = vi.fn(() => Promise.resolve(pods));
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(result.current.menu.pods).toHaveLength(1));
    act(() => result.current.menu.onPodChange(READY_POD));
    act(() => result.current.menu.onJiraAdministrationChange?.(true));
    expect(result.current.connectorScopes).toEqual(["issue-tracker.admin"]);
    pods = [pod(READY_POD, "Acme Jira", { verificationInProgress: true })];
    act(() => result.current.menu.onOpen?.());
    await waitFor(() => expect(result.current.connectorScopes).toBeUndefined());
    // The Pod pick stays chosen and shown as unavailable; only the grant goes (#4698).
    expect(result.current.jiraPodId).toBe(READY_POD);
    pods = [pod(READY_POD, "Acme Jira")];
    act(() => result.current.menu.onOpen?.());
    await waitFor(() => expect(result.current.menu.pods[0]?.ready).toBe(true));
    expect(result.current.jiraPodId).toBe(READY_POD);
    expect(result.current.menu.jiraAdministrationEnabled).toBe(false);
    expect(result.current.connectorScopes).toBeUndefined();
  });

  // Coordinator decision (#4698 lab audit): a failed read proves nothing about the Pod, in a run as
  // in a Chat, so the grant is kept, shown and removable, like the Pod pick.
  it("keeps administration through a failed Pod refresh and starts a new window without a selection", async () => {
    const list = vi.fn(() => Promise.resolve([pod(READY_POD, "Acme Jira")]));
    const first = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(first.result.current.menu.pods).toHaveLength(1));
    act(() => first.result.current.menu.onPodChange(READY_POD));
    act(() => first.result.current.menu.onJiraAdministrationChange?.(true));
    expect(first.result.current.connectorScopes).toEqual(["issue-tracker.admin"]);
    list.mockRejectedValueOnce(new Error("Synthetic listing unavailable"));
    act(() => first.result.current.menu.onOpen?.());
    await waitFor(() => expect(first.result.current.menu.failed).toBe(true));
    expect(first.result.current.connectorScopes).toEqual(["issue-tracker.admin"]);
    expect(first.result.current.menu.jiraAdministrationEnabled).toBe(true);
    expect(first.result.current.jiraPodId).toBe(READY_POD);
    act(() => first.result.current.menu.onOpen?.());
    await waitFor(() => expect(first.result.current.menu.loading).toBe(false));
    expect(first.result.current.connectorScopes).toEqual(["issue-tracker.admin"]);
    first.unmount();
    const next = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(next.result.current.menu.pods).toHaveLength(1));
    expect(next.result.current.jiraPodId).toBeUndefined();
    expect(next.result.current.connectorScopes).toBeUndefined();
  });

  it("offers nothing, and selects nothing, when no ready Pod exists", async () => {
    const list = vi.fn(() =>
      Promise.resolve([
        pod(READY_POD, "Unverified", { verificationStatus: "unverified" }),
        { provider: "jira", deployment: "cloud" } as unknown as AtlassianConnectorMetadata,
      ]),
    );
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));

    await waitFor(() => expect(result.current.menu.loading).toBe(false));
    expect(result.current.menu.pods).toEqual([
      { id: READY_POD, name: "Unverified", ready: false, baseUrl: "https://jira.example.invalid" },
    ]);
    expect(result.current.jiraPodId).toBeUndefined();
    expect(result.current.menu.boundPodId).toBeUndefined();
  });

  it("starts at none even with Pods to choose from, then follows an explicit pick", async () => {
    const list = vi.fn(() => Promise.resolve([pod(READY_POD, "Acme Jira")]));
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));

    await waitFor(() => expect(result.current.menu.pods).toHaveLength(1));
    expect(result.current.menu.boundPodId).toBeUndefined();
    expect(result.current.jiraPodId).toBeUndefined();

    act(() => result.current.menu.onPodChange(READY_POD));
    expect(result.current.menu.boundPodId).toBe(READY_POD);
    expect(result.current.jiraPodId).toBe(READY_POD);

    act(() => result.current.menu.onPodChange(null));
    expect(result.current.jiraPodId).toBeUndefined();
    expect(result.current.menu.boundPodId).toBeUndefined();
  });

  // #4698: a pick that lost readiness stays chosen and shown as unavailable, so the start names it
  // and the server refuses it with `jira-pod-unavailable`; it never leaves the run unseen.
  it("keeps a pick that is no longer ready chosen instead of dropping it unseen", async () => {
    let pods = [pod(READY_POD, "Acme Jira"), pod(OTHER_POD, "Other Jira")];
    const list = vi.fn(() => Promise.resolve(pods));
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(result.current.menu.pods).toHaveLength(2));
    act(() => result.current.menu.onPodChange(READY_POD));
    expect(result.current.jiraPodId).toBe(READY_POD);

    pods = [pod(READY_POD, "Acme Jira", { verificationStatus: "failed" }), pod(OTHER_POD, "Other")];
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await waitFor(() => expect(result.current.menu.pods[0]?.ready).toBe(false));
    expect(result.current.jiraPodId).toBe(READY_POD);
    expect(result.current.menu.boundPodId).toBe(READY_POD);
  });

  it("keeps a pick whose verification is running again chosen", async () => {
    let pods = [pod(READY_POD, "Acme Jira")];
    const list = vi.fn(() => Promise.resolve(pods));
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(result.current.menu.pods).toHaveLength(1));
    act(() => result.current.menu.onPodChange(READY_POD));
    expect(result.current.jiraPodId).toBe(READY_POD);

    pods = [pod(READY_POD, "Acme Jira", { verificationInProgress: true })];
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await waitFor(() => expect(result.current.menu.pods[0]?.ready).toBe(false));
    expect(result.current.jiraPodId).toBe(READY_POD);
  });

  it("keeps a dropped pick dropped when a later read lists the Pod again", async () => {
    let pods = [pod(READY_POD, "Acme Jira")];
    const list = vi.fn(() => Promise.resolve(pods));
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(result.current.menu.pods).toHaveLength(1));
    act(() => result.current.menu.onPodChange(READY_POD));
    pods = [];
    act(() => result.current.menu.onOpen?.());
    await waitFor(() => expect(result.current.jiraPodId).toBeUndefined());
    pods = [pod(READY_POD, "Acme Jira")];
    act(() => result.current.menu.onOpen?.());
    await waitFor(() => expect(result.current.menu.pods).toHaveLength(1));
    expect(result.current.jiraPodId).toBeUndefined();
  });

  it("keeps a grant through a failed read, removable, and refuses a new grant from that read", async () => {
    const list = vi.fn(() => Promise.resolve([pod(READY_POD, "Acme Jira")]));
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(result.current.menu.pods).toHaveLength(1));
    act(() => result.current.menu.onPodChange(READY_POD));
    act(() => result.current.menu.onJiraAdministrationChange?.(true));
    list.mockRejectedValueOnce(new Error("Synthetic listing unavailable"));
    act(() => result.current.menu.onOpen?.());
    await waitFor(() => expect(result.current.menu.failed).toBe(true));
    expect(result.current.connectorScopes).toEqual(["issue-tracker.admin"]);
    act(() => result.current.menu.onJiraAdministrationChange?.(false));
    expect(result.current.connectorScopes).toBeUndefined();
    // Switching it on again needs a read without failure (admitsNewPick).
    act(() => result.current.menu.onJiraAdministrationChange?.(true));
    expect(result.current.connectorScopes).toBeUndefined();
    act(() => result.current.menu.onOpen?.());
    await waitFor(() => expect(result.current.menu.failed).toBe(false));
    act(() => result.current.menu.onJiraAdministrationChange?.(true));
    expect(result.current.jiraPodId).toBe(READY_POD);
    expect(result.current.connectorScopes).toEqual(["issue-tracker.admin"]);
  });

  it("drops a pick that a list read without failure no longer names", async () => {
    let pods = [pod(READY_POD, "Acme Jira")];
    const list = vi.fn(() => Promise.resolve(pods));
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(result.current.menu.pods).toHaveLength(1));
    act(() => result.current.menu.onPodChange(READY_POD));
    pods = [];
    act(() => result.current.menu.onOpen?.());
    await waitFor(() => expect(result.current.jiraPodId).toBeUndefined());
    expect(result.current.menu.boundPodId).toBeUndefined();
  });

  it("never selects an id the listing did not offer", async () => {
    const list = vi.fn(() => Promise.resolve([pod(READY_POD, "Acme Jira")]));
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(result.current.menu.pods).toHaveLength(1));

    act(() => result.current.menu.onPodChange(OTHER_POD));

    expect(result.current.jiraPodId).toBeUndefined();
    expect(result.current.menu.boundPodId).toBeUndefined();
  });

  it("never selects a Pod that is not ready", async () => {
    const list = vi.fn(() =>
      Promise.resolve([pod(READY_POD, "Unverified", { verificationStatus: "unverified" })]),
    );
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(result.current.menu.pods).toHaveLength(1));

    act(() => result.current.menu.onPodChange(READY_POD));

    expect(result.current.jiraPodId).toBeUndefined();
  });
});

describe("the MCP servers the person picks for the next run", () => {
  const list = (): Promise<AtlassianConnectorMetadata[]> => Promise.resolve([]);

  it("offers every enabled server until the person narrows the selection", async () => {
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(result.current.menu.loading).toBe(false));
    expect(result.current.mcpServers).toBeUndefined();
    expect(result.current.menu.selectedServers).toBeUndefined();
    expect(result.current.menu.servers).toBe(mocks.servers.servers);
  });

  it("follows a narrowed selection and resets to all on null", async () => {
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(result.current.menu.loading).toBe(false));

    act(() => result.current.menu.onServersChange(["alpha", "wiki"]));
    expect(result.current.mcpServers).toEqual(["alpha", "wiki"]);
    expect(result.current.menu.selectedServers).toEqual(["alpha", "wiki"]);

    act(() => result.current.menu.onServersChange(null));
    expect(result.current.mcpServers).toBeUndefined();
    expect(result.current.menu.selectedServers).toBeUndefined();
  });

  it("keeps an explicitly empty selection distinct from all servers", async () => {
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(result.current.menu.loading).toBe(false));

    act(() => result.current.menu.onServersChange([]));

    expect(result.current.mcpServers).toEqual([]);
  });

  it("keeps the server selection independent of the Pod pick", async () => {
    const pods = (): Promise<AtlassianConnectorMetadata[]> =>
      Promise.resolve([pod(READY_POD, "Acme Jira")]);
    const { result } = renderHook(() => useCodingWorkbenchConnectors(pods));
    await waitFor(() => expect(result.current.menu.pods).toHaveLength(1));

    act(() => result.current.menu.onServersChange(["wiki"]));
    act(() => result.current.menu.onPodChange(READY_POD));
    act(() => result.current.menu.onPodChange(null));

    expect(result.current.mcpServers).toEqual(["wiki"]);
    expect(result.current.jiraPodId).toBeUndefined();
  });
});

describe("the connector menu state", () => {
  it("reports loading while either list loads and failure when either fails", async () => {
    const list = vi.fn(() => Promise.resolve([] as AtlassianConnectorMetadata[]));
    mocks.servers = { ...mocks.servers, loading: true };
    const { result, rerender } = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(list).toHaveBeenCalled());
    expect(result.current.menu.loading).toBe(true);
    expect(result.current.menu.failed).toBe(false);

    mocks.servers = { ...mocks.servers, loading: false, failed: true };
    rerender();
    await waitFor(() => expect(result.current.menu.loading).toBe(false));
    expect(result.current.menu.failed).toBe(true);
  });

  it("reports a failed Pod listing", async () => {
    const list = vi.fn(() => Promise.reject(new Error("offline")));
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(result.current.menu.failed).toBe(true));
    expect(result.current.menu.loading).toBe(false);
  });

  it("reads both lists again when the menu opens", async () => {
    const list = vi.fn(() => Promise.resolve([pod(READY_POD, "Acme Jira")]));
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(result.current.menu.pods).toHaveLength(1));
    const reads = list.mock.calls.length;

    act(() => result.current.menu.onOpen?.());

    expect(mocks.servers.reload).toHaveBeenCalledOnce();
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(reads));
  });
});

// #4698 audit: a Retry states its whole selection, so a Pod list that cannot say the Pod is gone
// (never read, still loading, failed, or showing it not ready) must never narrow it.
describe("a Jira or GitHub Pod pick filled from a recovered run", () => {
  const GITHUB_POD = "9b0f3a52-1c7e-4d8a-b6f2-5e4c3a2b1d0f";
  const SELECTION = {
    projectMemory: { enabled: true },
    jiraPodId: READY_POD,
    githubPodId: GITHUB_POD,
    knowledgeScopes: [],
    connectorScopes: [],
    mcpServers: "all-enabled",
  } as const;
  const never = (): Promise<never> =>
    new Promise(() => {
      /* never answers: the list stays loading */
    });
  function later<T>(items: T): () => Promise<T> {
    return (): Promise<T> => new Promise((resolve) => setTimeout(() => resolve(items), 60_000));
  }
  function answered<T>(items: T): () => Promise<T> {
    return (): Promise<T> => Promise.resolve(items);
  }
  const refused = (): Promise<never> => Promise.reject(new Error("Synthetic listing unavailable"));
  const gitHubPod = (connectionCurrent: boolean): GitHubPodView =>
    ({ id: GITHUB_POD, displayName: "Acme GitHub", connectionCurrent }) as unknown as GitHubPodView;
  const states: readonly (readonly [
    string,
    () => Promise<AtlassianConnectorMetadata[]>,
    () => Promise<readonly GitHubPodView[]>,
  ])[] = [
    ["never read", never, never],
    ["loading", later([pod(READY_POD, "Acme")]), later([gitHubPod(true)])],
    ["failed", refused, refused],
    [
      "not ready",
      answered([pod(READY_POD, "Acme", { verificationStatus: "unverified" })]),
      answered([gitHubPod(false)]),
    ],
  ];

  it.each(states)("keeps both Pods in the request while the list is %s", async (_s, jira, gh) => {
    github.list.mockImplementation(gh);
    const { result } = renderHook(() => useCodingWorkbenchConnectors(jira));
    act(() => result.current.seed(SELECTION));
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.jiraPodId).toBe(READY_POD);
    expect(result.current.githubPodId).toBe(GITHUB_POD);
    expect(result.current.menu.boundPodId).toBe(READY_POD);
    expect(result.current.menu.github?.boundPodId).toBe(GITHUB_POD);
  });

  it("reads the GitHub list at once, so a filled pick is judged by a read list", async () => {
    github.list.mockResolvedValue([]);
    const { result } = renderHook(() =>
      useCodingWorkbenchConnectors(() => Promise.resolve([pod(READY_POD, "Acme")])),
    );
    act(() => result.current.seed(SELECTION));
    await waitFor(() => expect(github.list).toHaveBeenCalled());
    await waitFor(() => expect(result.current.githubPodId).toBeUndefined());
    expect(result.current.jiraPodId).toBe(READY_POD);
  });

  it("keeps a dropped GitHub pick dropped when a later read lists the Pod again", async () => {
    github.list.mockResolvedValueOnce([]).mockResolvedValue([gitHubPod(true)]);
    const { result } = renderHook(() => useCodingWorkbenchConnectors(answered([])));
    act(() => result.current.seed(SELECTION));
    await waitFor(() => expect(result.current.githubPodId).toBeUndefined());
    act(() => result.current.menu.onOpen?.());
    await waitFor(() => expect(result.current.menu.github?.pods).toHaveLength(1));
    expect(result.current.githubPodId).toBeUndefined();
  });

  it("drops a held administration grant once a read shows its Pod not ready", async () => {
    const { result } = renderHook(() =>
      useCodingWorkbenchConnectors(() =>
        Promise.resolve([pod(READY_POD, "Acme", { verificationStatus: "unverified" })]),
      ),
    );
    act(() => result.current.seed({ ...SELECTION, connectorScopes: ["issue-tracker.admin"] }));
    expect(result.current.connectorScopes).toEqual(["issue-tracker.admin"]);
    await waitFor(() => expect(result.current.connectorScopes).toBeUndefined());
    expect(result.current.jiraPodId).toBe(READY_POD);
  });

  it("never takes a new pick from a list that failed or shows the Pod not ready", async () => {
    github.list.mockResolvedValue([gitHubPod(false)]);
    const { result } = renderHook(() =>
      useCodingWorkbenchConnectors(() =>
        Promise.reject(new Error("Synthetic listing unavailable")),
      ),
    );
    await waitFor(() => expect(result.current.menu.failed).toBe(true));
    await waitFor(() => expect(result.current.menu.github?.pods).toHaveLength(1));
    act(() => result.current.menu.onPodChange(READY_POD));
    act(() => result.current.menu.github?.onChange(GITHUB_POD));
    expect(result.current.jiraPodId).toBeUndefined();
    expect(result.current.githubPodId).toBeUndefined();
  });
});

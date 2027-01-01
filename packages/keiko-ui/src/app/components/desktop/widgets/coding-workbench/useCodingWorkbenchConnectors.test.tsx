import { deferred } from "@/app/memoriaviva/components/__tests__/test-support";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { AtlassianConnectorMetadata } from "@/lib/atlassian-connectors-api";
import { notifyGitHubConnectorsChanged } from "@/lib/github-pods-api";

import type { McpServerCatalogStatus, McpServerChoice } from "../../useMcpServerChoices";
import { offeredCodingWorkbenchPodTools } from "@/lib/coding-workbench-live-state";
import { useCodingWorkbenchConnectors, withPodTools } from "./useCodingWorkbenchConnectors";

const mocks = vi.hoisted(() => ({
  servers: {
    servers: [] as readonly McpServerChoice[],
    loading: false,
    failed: false,
    catalogStatus: "confirmed" as McpServerCatalogStatus,
    admitMappedPick: vi.fn<(name: string) => boolean>(),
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
      { name: "wiki", state: "connected", mappedEligibility: "eligible" },
      { name: "build", state: "idle", mappedEligibility: "eligible" },
      { name: "alpha", state: "idle", mappedEligibility: "eligible" },
    ],
    loading: false,
    failed: false,
    catalogStatus: "confirmed",
    admitMappedPick: vi.fn(
      (name: string): boolean =>
        mocks.servers.catalogStatus === "confirmed" &&
        mocks.servers.servers.some(
          (server) => server.name === name && server.mappedEligibility === "eligible",
        ),
    ),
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
    await waitFor(() => expect(first.result.current.menu.podsFailed).toBe(true));
    expect(first.result.current.connectorScopes).toEqual(["issue-tracker.admin"]);
    expect(first.result.current.menu.jiraAdministrationEnabled).toBe(true);
    expect(first.result.current.jiraPodId).toBe(READY_POD);
    act(() => first.result.current.menu.onOpen?.());
    await waitFor(() => expect(first.result.current.menu.podsLoading).toBe(false));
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

    await waitFor(() => expect(result.current.menu.podsLoading).toBe(false));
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
    await waitFor(() => expect(result.current.menu.podsFailed).toBe(true));
    expect(result.current.connectorScopes).toEqual(["issue-tracker.admin"]);
    act(() => result.current.menu.onJiraAdministrationChange?.(false));
    expect(result.current.connectorScopes).toBeUndefined();
    // Switching it on again needs a read without failure (admitsNewPick).
    act(() => result.current.menu.onJiraAdministrationChange?.(true));
    expect(result.current.connectorScopes).toBeUndefined();
    act(() => result.current.menu.onOpen?.());
    await waitFor(() => expect(result.current.menu.podsLoading).toBe(false));
    act(() => result.current.menu.onJiraAdministrationChange?.(true));
    expect(result.current.jiraPodId).toBe(READY_POD);
    expect(result.current.connectorScopes).toEqual(["issue-tracker.admin"]);
  });

  it("admits neither stale picks nor stale grants after Retry begins, and still allows clearing", async () => {
    const choices = [pod(READY_POD, "Acme Jira"), pod(OTHER_POD, "Other Jira")];
    const list = vi.fn(() => Promise.resolve(choices));
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(result.current.menu.pods).toHaveLength(2));
    act(() => result.current.menu.onPodChange(READY_POD));
    const previous = result.current.menu;
    let confirm!: (pods: AtlassianConnectorMetadata[]) => void;
    list.mockReturnValueOnce(
      new Promise((resolve) => {
        confirm = resolve;
      }),
    );
    act(() => {
      previous.onRetryPods?.();
      previous.onPodChange(OTHER_POD);
      previous.onJiraAdministrationChange?.(true);
    });

    expect(result.current.menu.podsLoading).toBe(true);
    expect(result.current.jiraPodId).toBe(READY_POD);
    expect(result.current.connectorScopes).toBeUndefined();
    act(() => result.current.menu.onPodChange(null));
    expect(result.current.jiraPodId).toBeUndefined();

    await act(async () => confirm(choices));
    expect(result.current.menu.podsLoading).toBe(false);
    act(() => result.current.menu.onPodChange(OTHER_POD));
    expect(result.current.jiraPodId).toBe(OTHER_POD);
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

  it("clears configured picks on an unavailable runtime while keeping the other connector rows", async () => {
    type Policy = NonNullable<Parameters<typeof useCodingWorkbenchConnectors>[1]>;
    const pods = (): Promise<AtlassianConnectorMetadata[]> =>
      Promise.resolve([pod(READY_POD, "Acme Jira")]);
    const { result, rerender } = renderHook(
      (policy: Policy) => useCodingWorkbenchConnectors(pods, policy),
      { initialProps: "explicit" as Policy },
    );
    await waitFor(() => expect(result.current.menu.pods).toHaveLength(1));
    act(() => result.current.menu.onServersChange(["wiki"]));
    expect(result.current.mcpServers).toEqual(["wiki"]);

    rerender("unavailable");
    expect(result.current.menu.configuredMcpSelection).toBe("unavailable");
    expect(result.current.mcpServers).toEqual([]);
    expect(result.current.menu.pods[0]?.id).toBe(READY_POD);
    act(() => result.current.menu.onServersChange(["build"]));
    expect(result.current.mcpServers).toEqual([]);
    act(() => result.current.menu.onOpen?.());
    expect(mocks.servers.reload).not.toHaveBeenCalled();

    rerender("explicit");
    expect(result.current.mcpServers).toEqual([]);
    expect(result.current.menu.configuredMcpSelection).toBe("explicit");
  });

  it("uses the current mapped catalog for additions through a saved chooser callback", async () => {
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list, "explicit"));
    await waitFor(() => expect(result.current.menu.loading).toBe(false));
    const update = result.current.menu.onServersChange;
    act(() => update(["wiki"]));
    expect(result.current.mcpServers).toEqual(["wiki"]);

    mocks.servers.catalogStatus = "checking";
    act(() => update(["wiki", "build"]));
    expect(result.current.mcpServers).toEqual(["wiki"]);

    act(() => update(["build"]));
    expect(result.current.mcpServers).toEqual([]);
  });

  it("tells the menu when the server list is being read again", () => {
    const { result, rerender } = renderHook(() => useCodingWorkbenchConnectors(list, "explicit"));
    expect(result.current.menu.mcpCatalogChecking).toBe(false);
    mocks.servers.catalogStatus = "checking";
    rerender();
    expect(result.current.menu.mcpCatalogChecking).toBe(true);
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
  // #4698 review: each list keeps its own state; nothing is saved here, so no save alert.
  it("reports the MCP list's loading and failure as its own", async () => {
    const list = vi.fn(() => Promise.resolve([] as AtlassianConnectorMetadata[]));
    mocks.servers = { ...mocks.servers, loading: true };
    const { result, rerender } = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(list).toHaveBeenCalled());
    expect(result.current.menu.loading).toBe(true);
    expect(result.current.menu.serversFailed).toBe(false);

    mocks.servers = { ...mocks.servers, loading: false, failed: true };
    rerender();
    await waitFor(() => expect(result.current.menu.loading).toBe(false));
    expect(result.current.menu.serversFailed).toBe(true);
    expect(result.current.menu.podsFailed).toBe(false);
    expect(result.current.menu.failed).toBe(false);
  });

  it("reports a failed Pod listing as the Jira list's own", async () => {
    const list = vi.fn(() => Promise.reject(new Error("offline")));
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(result.current.menu.podsFailed).toBe(true));
    expect(result.current.menu.podsLoading).toBe(false);
    expect(result.current.menu.serversFailed).toBe(false);
    expect(result.current.menu.failed).toBe(false);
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

// #4698: a list that failed or shows a Pod not ready never admits a new pick of that Pod.
describe("a Jira or GitHub Pod pick from a list that cannot admit it", () => {
  const GITHUB_POD = "9b0f3a52-1c7e-4d8a-b6f2-5e4c3a2b1d0f";
  const gitHubPod = (connectionCurrent: boolean): GitHubPodView =>
    ({ id: GITHUB_POD, displayName: "Acme GitHub", connectionCurrent }) as unknown as GitHubPodView;

  it("never takes a new pick from a list that failed or shows the Pod not ready", async () => {
    github.list.mockResolvedValue([gitHubPod(false)]);
    const { result } = renderHook(() =>
      useCodingWorkbenchConnectors(() =>
        Promise.reject(new Error("Synthetic listing unavailable")),
      ),
    );
    await waitFor(() => expect(result.current.menu.podsFailed).toBe(true));
    await waitFor(() => expect(result.current.menu.github?.pods).toHaveLength(1));
    act(() => result.current.menu.onPodChange(READY_POD));
    act(() => result.current.menu.github?.onChange(GITHUB_POD));
    expect(result.current.jiraPodId).toBeUndefined();
    expect(result.current.githubPodId).toBeUndefined();
  });

  it("withdraws a GitHub Pod choice until the post-change catalog read settles", async () => {
    github.list.mockResolvedValue([gitHubPod(true)]);
    const list = (): Promise<readonly AtlassianConnectorMetadata[]> => Promise.resolve([]);
    const first = renderHook(() => useCodingWorkbenchConnectors(list));
    const sibling = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(sibling.result.current.menu.github?.pods).toHaveLength(1));
    act(() => first.result.current.menu.github?.onChange(GITHUB_POD));
    expect(first.result.current.githubPodId).toBe(GITHUB_POD);
    const read = deferred<readonly GitHubPodView[]>();
    github.list.mockReturnValue(read.promise);
    const oldPick = sibling.result.current.menu.github?.onChange;
    act(() => {
      notifyGitHubConnectorsChanged();
      oldPick?.(GITHUB_POD);
    });
    expect(sibling.result.current.githubPodId).toBeUndefined();
    expect(sibling.result.current.menu.github?.loading).toBe(true);
    expect(first.result.current.githubPodId).toBe(GITHUB_POD);
    act(() => first.result.current.menu.github?.onChange(null));
    expect(first.result.current.githubPodId).toBeUndefined();
    await act(async () => read.resolve([gitHubPod(false)]));
    act(() => oldPick?.(GITHUB_POD));
    expect(sibling.result.current.githubPodId).toBeUndefined();
  });
});

// #4698 review: a runtime that cannot serve Pods never gets one sent, and the menu says why.
describe("the runtime's Pod capability", () => {
  it("does not read hidden Jira or GitHub lists on the Knowledge-only chooser", async () => {
    const list = vi.fn(() => Promise.resolve([pod(READY_POD, "Acme Jira")]));
    const { result, rerender } = renderHook(
      (enabled: boolean) => useCodingWorkbenchConnectors(list, "explicit", enabled),
      { initialProps: false },
    );
    act(() => result.current.menu.onOpen?.());
    expect(list).not.toHaveBeenCalled();
    expect(github.list).not.toHaveBeenCalled();
    rerender(true);
    await waitFor(() => expect(result.current.menu.pods).toHaveLength(1));
    expect(list).toHaveBeenCalledTimes(1);
    expect(github.list).toHaveBeenCalledTimes(1);
    rerender(false);
    act(() => result.current.menu.onOpen?.());
    expect(list).toHaveBeenCalledTimes(1);
    expect(github.list).toHaveBeenCalledTimes(1);
  });

  it("keeps only Knowledge scopes on the mapped relay alongside explicit server choices", async () => {
    const list = vi.fn(() => Promise.resolve([pod(READY_POD, "Acme Jira")]));
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list, "explicit"));
    await waitFor(() => expect(result.current.menu.pods).toHaveLength(1));
    act(() => result.current.menu.onPodChange(READY_POD));
    const knowledgeScopes = [{ kind: "capsule" as const, capsuleId: "cap-one" }];
    const masked = withPodTools(
      {
        ...result.current,
        knowledgeScopes,
        githubPodId: OTHER_POD,
        connectorScopes: ["issue-tracker.admin"],
      },
      "knowledge",
    );
    expect(masked.menu.knowledge).toBeDefined();
    expect(masked.menu.knowledge).toBe(result.current.menu.knowledge);
    expect(masked.menu).toMatchObject({
      pods: [],
      github: undefined,
      jiraAdministrationEnabled: false,
      knowledgeOnly: true,
    });
    expect(masked).toMatchObject({
      jiraPodId: undefined,
      githubPodId: undefined,
      connectorScopes: undefined,
      knowledgeScopes,
      mcpServers: [],
    });
  });

  it("sends a picked Pod only where readiness said the runtime serves Pods", async () => {
    const list = vi.fn(() => Promise.resolve([pod(READY_POD, "Acme Jira")]));
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(result.current.menu.pods).toHaveLength(1));
    act(() => result.current.menu.onPodChange(READY_POD));
    await waitFor(() => expect(result.current.jiraPodId).toBe(READY_POD));

    expect(withPodTools(result.current, true)).toBe(result.current);
    for (const podTools of [false, null] as const) {
      const masked = withPodTools(result.current, podTools);
      expect(masked).toMatchObject({
        jiraPodId: undefined,
        githubPodId: undefined,
        knowledgeScopes: undefined,
        connectorScopes: undefined,
      });
      expect(masked.menu).toMatchObject({
        pods: [],
        boundPodId: undefined,
        github: undefined,
        knowledge: undefined,
        podsUnsupported: podTools === false,
      });
      expect(masked.menu.servers).toBe(result.current.menu.servers);
    }
  });

  // #4698 lab audit: a Codex subscription run has no Pod tools whatever the sidecar's readiness said.
  it("sends no Pod for a Codex subscription run and restores the pick on the managed gateway", async () => {
    const list = vi.fn(() => Promise.resolve([pod(READY_POD, "Acme Jira")]));
    const { result } = renderHook(() => useCodingWorkbenchConnectors(list));
    await waitFor(() => expect(result.current.menu.pods).toHaveLength(1));
    act(() => result.current.menu.onPodChange(READY_POD));
    await waitFor(() => expect(result.current.jiraPodId).toBe(READY_POD));
    const offered = (
      runtimePreference: "managed-gateway" | "codex-subscription",
    ): ReturnType<typeof offeredCodingWorkbenchPodTools> =>
      offeredCodingWorkbenchPodTools({ runtimePreference, podTools: true });

    const codex = withPodTools(result.current, offered("codex-subscription"));
    expect(codex.jiraPodId).toBeUndefined();
    expect(codex.menu.podsUnsupported).toBe(true);

    const managed = withPodTools(result.current, offered("managed-gateway"));
    expect(managed.jiraPodId).toBe(READY_POD);
    expect(managed.menu.podsUnsupported).toBeUndefined();
  });
});

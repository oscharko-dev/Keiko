import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { Chat } from "@/lib/types";
import { ApiError } from "@/lib/api";
import {
  ATLASSIAN_CONNECTORS_CHANGED_EVENT,
  type AtlassianConnectorMetadata,
} from "@/lib/atlassian-connectors-api";
import type { updateGroundingScopes } from "@/lib/chat-grounding-mutation";
import { GITHUB_CONNECTORS_CHANGED_EVENT } from "@/lib/github-pods-api";
import { ChatConnectorsControl } from "./ChatConnectorsControl";
import type { McpServerCatalogStatus, McpServerChoice } from "./useMcpServerChoices";

const mocks = vi.hoisted(() => ({
  servers: {
    servers: [] as readonly McpServerChoice[],
    loading: false,
    catalogStatus: "confirmed" as McpServerCatalogStatus,
    failed: false,
    reload: vi.fn(),
  },
  canonical: vi.fn(),
  report: vi.fn(),
}));
vi.mock("./useMcpServerChoices", () => ({
  useMcpServerChoices: (): typeof mocks.servers => mocks.servers,
}));
vi.mock("@/lib/github-pods-api", async (original) => ({
  ...(await original<typeof import("@/lib/github-pods-api")>()),
  listGitHubPods: async (): Promise<readonly GitHubPodView[]> => [],
}));
vi.mock("@/lib/client-diagnostics", () => ({ reportClientDiagnostic: mocks.report }));
vi.mock("@/lib/chat-grounding-mutation", async (original) => ({
  ...(await original<typeof import("@/lib/chat-grounding-mutation")>()),
  canonicalGroundingChat: mocks.canonical,
}));

const CHAT: Chat = {
  id: "chat-1",
  projectPath: "/proj",
  title: "Chat",
  selectedModel: "model",
  branchLabel: undefined,
  status: undefined,
  connectedScope: undefined,
  localKnowledgeScope: undefined,
  createdAt: 1,
  updatedAt: 2,
  groundingScopeIdentity: "scope-one",
  toolModeCeiling: "autonomous-delivery",
};
const POD: AtlassianConnectorMetadata = {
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
const list = async (): Promise<AtlassianConnectorMetadata[]> => [POD];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.servers = {
    servers: [
      { name: "wiki", state: "connected" },
      { name: "build", state: "idle" },
    ],
    loading: false,
    catalogStatus: "confirmed",
    failed: false,
    reload: vi.fn(),
  };
});
afterEach(() => {
  vi.useRealTimers();
});

function deferredPersist(): {
  persist: ReturnType<typeof vi.fn<typeof updateGroundingScopes>>;
  finish: (chat: Chat) => void;
  fail: (error: unknown) => void;
} {
  let finish!: (chat: Chat) => void;
  let fail!: (error: unknown) => void;
  const persist = vi.fn<typeof updateGroundingScopes>(
    () =>
      new Promise<Chat>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      }),
  );
  return { persist, finish: (chat) => finish(chat), fail: (error) => fail(error) };
}

async function open(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  await user.click(screen.getByRole("button", { name: /Connectors/ }));
  const panel = screen.getByRole("region", { name: "Connectors" });
  await within(panel).findByRole("switch", { name: /Lab Jira/ });
  return panel;
}

describe("ChatConnectorsControl", () => {
  it("reloads both lists when opened and reflects the Chat's selection", async () => {
    const user = userEvent.setup();
    render(
      <ChatConnectorsControl
        chat={{ ...CHAT, mcpServers: ["wiki"], jiraPodBinding: binding("pod-one") }}
        onChatChanged={vi.fn()}
        list={list}
        persist={vi.fn()}
      />,
    );
    const panel = await open(user);
    expect(mocks.servers.reload).toHaveBeenCalledOnce();
    expect(within(panel).getByRole("switch", { name: /wiki/ })).toBeChecked();
    expect(within(panel).getByRole("switch", { name: /build/ })).not.toBeChecked();
    expect(within(panel).getByRole("switch", { name: /Lab Jira/ })).toBeChecked();
  });

  it("holds a server selection while the connector catalog is being checked again", async () => {
    mocks.servers.catalogStatus = "checking";
    const user = userEvent.setup();
    const persist = vi.fn();
    render(
      <ChatConnectorsControl
        chat={{ ...CHAT, mcpServers: [] }}
        onChatChanged={vi.fn()}
        list={list}
        persist={persist}
      />,
    );
    const panel = await open(user);
    const server = within(panel).getByRole("switch", { name: /wiki/ });
    expect(server).not.toBeChecked();
    expect(server).toHaveAttribute("aria-disabled", "true");
    await user.click(server);
    expect(persist).not.toHaveBeenCalled();
  });

  it("binds a GitHub Pod separately from the already connected Jira Pod", async () => {
    const user = userEvent.setup();
    const pod: GitHubPodView = {
      id: "ce709380-30d3-4f4a-9c44-507157a34269",
      displayName: "Review repository",
      revision: 1,
      generation: 1,
      connection: { id: "synthetic-connection", generation: 1 },
      connectionCurrent: true,
      repositories: [],
      defaultRepositoryId: 1,
      templateSource: { kind: "repository" },
    };
    const previous = { ...CHAT, jiraPodBinding: binding("pod-one") };
    const updated: Chat = {
      ...previous,
      githubBindingGeneration: 1,
      githubPodBinding: {
        podId: pod.id,
        bindingGeneration: 1,
        connectedAtMs: 1,
      },
    };
    const persist = vi.fn<typeof updateGroundingScopes>().mockResolvedValue(updated);
    const changed = vi.fn();
    const { rerender } = render(
      <ChatConnectorsControl
        chat={previous}
        onChatChanged={changed}
        list={list}
        listGitHub={async () => [pod]}
        persist={persist}
      />,
    );
    const menu = await open(user);
    await user.click(await within(menu).findByRole("switch", { name: "Review repository" }));
    expect(persist).toHaveBeenCalledExactlyOnceWith(
      previous,
      { githubPodId: pod.id },
      expect.any(Function),
    );
    await waitFor(() => expect(changed).toHaveBeenCalledWith(updated));
    rerender(
      <ChatConnectorsControl
        chat={updated}
        onChatChanged={changed}
        list={list}
        listGitHub={async () => [pod]}
        persist={persist}
      />,
    );
    expect(within(menu).getByRole("switch", { name: /Lab Jira/ })).toBeChecked();
    expect(within(menu).getByRole("switch", { name: "Review repository" })).toBeChecked();
  });

  it("stores no GitHub Pod picked from a list that was withdrawn meanwhile", async () => {
    const user = userEvent.setup();
    const pod = {
      id: "ce709380-30d3-4f4a-9c44-507157a34269",
      displayName: "Review repository",
      connectionCurrent: true,
    } as GitHubPodView;
    const listGitHub = vi.fn<() => Promise<readonly GitHubPodView[]>>().mockResolvedValue([pod]);
    const persist = vi.fn<typeof updateGroundingScopes>();
    render(
      <ChatConnectorsControl
        chat={CHAT}
        onChatChanged={vi.fn()}
        list={list}
        listGitHub={listGitHub}
        persist={persist}
      />,
    );
    const row = await within(await open(user)).findByRole("switch", { name: "Review repository" });
    listGitHub.mockReturnValue(new Promise(() => undefined));
    mocks.canonical.mockResolvedValue(CHAT);
    // Both in one step: the pick arrives before the menu could show that the list was withdrawn.
    act(() => {
      window.dispatchEvent(new Event(GITHUB_CONNECTORS_CHANGED_EVENT));
      row.click();
    });
    expect(persist).not.toHaveBeenCalled();
  });

  it("PATCHes the narrowed server selection and publishes the confirmed Chat", async () => {
    const user = userEvent.setup();
    const { persist, finish } = deferredPersist();
    const changed = vi.fn();
    render(
      <ChatConnectorsControl chat={CHAT} onChatChanged={changed} list={list} persist={persist} />,
    );
    const panel = await open(user);
    await user.click(within(panel).getByRole("switch", { name: /build/ }));
    expect(persist).toHaveBeenCalledExactlyOnceWith(
      CHAT,
      { mcpServers: ["wiki"] },
      expect.any(Function),
    );
    expect(changed).not.toHaveBeenCalled();
    const updated = { ...CHAT, mcpServers: ["wiki"], updatedAt: 3 };
    await act(async () => {
      finish(updated);
    });
    await waitFor(() => expect(changed).toHaveBeenCalledWith(updated));
  });

  it("PATCHes null when the selection returns to every server", async () => {
    const user = userEvent.setup();
    const persist = vi.fn<typeof updateGroundingScopes>().mockResolvedValue(CHAT);
    render(
      <ChatConnectorsControl
        chat={{ ...CHAT, mcpServers: ["wiki"] }}
        onChatChanged={vi.fn()}
        list={list}
        persist={persist}
      />,
    );
    const panel = await open(user);
    await user.click(within(panel).getByRole("switch", { name: /build/ }));
    expect(persist).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      { mcpServers: null },
      expect.any(Function),
    );
  });

  it("PATCHes the pod to bind and null to unbind", async () => {
    const user = userEvent.setup();
    const persist = vi.fn<typeof updateGroundingScopes>().mockResolvedValue(CHAT);
    const { rerender } = render(
      <ChatConnectorsControl chat={CHAT} onChatChanged={vi.fn()} list={list} persist={persist} />,
    );
    let panel = await open(user);
    await user.click(within(panel).getByRole("switch", { name: /Lab Jira/ }));
    await waitFor(() => expect(persist).toHaveBeenCalledOnce());
    expect(persist).toHaveBeenLastCalledWith(
      CHAT,
      { jiraPodId: "pod-one", jiraAdministrationEnabled: false },
      expect.any(Function),
    );
    await waitFor(() =>
      expect(
        within(screen.getByRole("region", { name: "Connectors" })).getAllByRole("switch")[0],
      ).toBeEnabled(),
    );

    const bound = { ...CHAT, jiraPodBinding: binding("pod-one") };
    rerender(
      <ChatConnectorsControl chat={bound} onChatChanged={vi.fn()} list={list} persist={persist} />,
    );
    panel = screen.getByRole("region", { name: "Connectors" });
    await user.click(within(panel).getByRole("switch", { name: /Lab Jira/ }));
    await waitFor(() => expect(persist).toHaveBeenCalledTimes(2));
    expect(persist).toHaveBeenLastCalledWith(
      bound,
      { jiraPodId: null, jiraAdministrationEnabled: false },
      expect.any(Function),
    );
  });

  it("requires a separate administration selection and displays only the confirmed Chat state", async () => {
    const user = userEvent.setup();
    const { persist, finish } = deferredPersist();
    const changed = vi.fn();
    const bound = {
      ...CHAT,
      toolMode: "autonomous-delivery" as const,
      jiraPodBinding: binding("pod-one"),
    };
    const { rerender } = render(
      <ChatConnectorsControl chat={bound} onChatChanged={changed} list={list} persist={persist} />,
    );
    const panel = await open(user);
    const toggle = within(panel).getByRole("switch", { name: "Administer the Jira instance" });
    expect(toggle).not.toBeChecked();
    await user.click(toggle);
    expect(persist).toHaveBeenCalledExactlyOnceWith(
      bound,
      { jiraAdministrationEnabled: true },
      expect.any(Function),
    );
    expect(toggle).not.toBeChecked();
    expect(toggle).toHaveAttribute("aria-disabled", "true");
    const confirmed = { ...bound, jiraAdministrationEnabled: true, updatedAt: 3 };
    await act(async () => finish(confirmed));
    expect(changed).toHaveBeenCalledWith(confirmed);
    rerender(
      <ChatConnectorsControl
        chat={confirmed}
        onChatChanged={changed}
        list={list}
        persist={persist}
      />,
    );
    expect(toggle).toBeChecked();
    await user.click(toggle);
    expect(persist).toHaveBeenLastCalledWith(
      confirmed,
      { jiraAdministrationEnabled: false },
      expect.any(Function),
    );
  });

  it("keeps a saved administration grant shown and revocable for an unready Pod", async () => {
    const user = userEvent.setup();
    const livePod = POD.livePod;
    if (livePod === undefined) throw new TypeError("Missing synthetic Jira Pod");
    const unready = async (): Promise<AtlassianConnectorMetadata[]> => [
      {
        ...POD,
        livePod: {
          ...livePod,
          verificationStatus: "unverified" as const,
        },
      },
    ];
    const persist = vi.fn<typeof updateGroundingScopes>().mockResolvedValue(CHAT);
    render(
      <ChatConnectorsControl
        chat={{ ...CHAT, jiraPodBinding: binding("pod-one"), jiraAdministrationEnabled: true }}
        onChatChanged={vi.fn()}
        list={unready}
        persist={persist}
      />,
    );
    const panel = await open(user);
    // #4698 review: the stored grant stays shown and revocable while the Pod is not ready.
    const toggle = within(panel).getByRole("switch", { name: /^Administer the Jira instance/ });
    expect(toggle).toBeChecked();
    expect(toggle).toBeEnabled();
    expect(toggle).toHaveTextContent("The Jira Pod is not ready right now.");
    await user.click(toggle);
    expect(persist).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ jiraAdministrationEnabled: false }),
      expect.anything(),
    );
  });

  it("shows a saved administration grant after a failed read and lets it be switched off", async () => {
    const user = userEvent.setup();
    const persist = vi.fn<typeof updateGroundingScopes>().mockResolvedValue(CHAT);
    render(
      <ChatConnectorsControl
        chat={{ ...CHAT, jiraPodBinding: binding("pod-one"), jiraAdministrationEnabled: true }}
        onChatChanged={vi.fn()}
        list={() => Promise.reject(new Error("offline"))}
        persist={persist}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Connectors/ }));
    const panel = screen.getByRole("region", { name: "Connectors" });
    const toggle = await within(panel).findByRole("switch", {
      name: "Administer the Jira instance",
    });
    await waitFor(() => {
      expect(toggle).toBeChecked();
    });
    expect(toggle).toBeEnabled();
    await user.click(toggle);
    expect(persist).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      { jiraAdministrationEnabled: false },
      expect.any(Function),
    );
  });

  it("PATCHes the chosen access mode, defaulting the shown mode to Full access", async () => {
    const user = userEvent.setup();
    const persist = vi.fn<typeof updateGroundingScopes>().mockResolvedValue(CHAT);
    render(
      <ChatConnectorsControl chat={CHAT} onChatChanged={vi.fn()} list={list} persist={persist} />,
    );
    const panel = await open(user);
    expect(within(panel).getByRole("radio", { name: "Full access" })).toBeChecked();
    await user.click(within(panel).getByRole("radio", { name: "Ask for approval" }));
    expect(persist).toHaveBeenCalledExactlyOnceWith(
      CHAT,
      { toolMode: "governed-assist" },
      expect.any(Function),
    );
  });

  it("shows the server-clamped effective mode and disables modes above the ceiling", async () => {
    const user = userEvent.setup();
    render(
      <ChatConnectorsControl
        chat={{
          ...CHAT,
          toolMode: "autonomous-delivery",
          toolModeCeiling: "supervised-coding",
          effectiveToolMode: "supervised-coding",
        }}
        onChatChanged={vi.fn()}
        list={list}
        persist={vi.fn()}
      />,
    );
    const panel = await open(user);
    expect(within(panel).getByRole("radio", { name: "Supervised workspace" })).toBeChecked();
    expect(within(panel).getByRole("radio", { name: "Full access" })).toBeDisabled();
  });

  it("falls back to the stored mode when the server reports no effective mode", async () => {
    const user = userEvent.setup();
    render(
      <ChatConnectorsControl
        chat={{ ...CHAT, toolMode: "supervised-coding" }}
        onChatChanged={vi.fn()}
        list={list}
        persist={vi.fn()}
      />,
    );
    const panel = await open(user);
    expect(within(panel).getByRole("radio", { name: "Supervised workspace" })).toBeChecked();
  });

  it("allows one PATCH at a time and unlocks after it settles", async () => {
    const user = userEvent.setup();
    const { persist, finish } = deferredPersist();
    render(
      <ChatConnectorsControl chat={CHAT} onChatChanged={vi.fn()} list={list} persist={persist} />,
    );
    const panel = await open(user);
    await user.click(within(panel).getByRole("switch", { name: /build/ }));
    for (const control of [
      ...within(panel).getAllByRole("switch"),
      ...within(panel).getAllByRole("radio"),
    ])
      expect(control).toHaveAttribute("aria-disabled", "true");
    expect(within(panel).getByRole("switch", { name: /build/ })).toHaveFocus();
    await user.click(within(panel).getByRole("switch", { name: /wiki/ }));
    await user.click(within(panel).getByRole("switch", { name: /Lab Jira/ }));
    expect(persist).toHaveBeenCalledOnce();
    await act(async () => {
      finish(CHAT);
    });
    const wiki = within(panel).getByRole("switch", { name: /wiki/ });
    await waitFor(() => expect(wiki).not.toHaveAttribute("aria-disabled"));
    expect(within(panel).getByRole("switch", { name: /Lab Jira/ })).toHaveFocus();
  });

  it("shows the alert, reports one body-free diagnostic and publishes nothing on failure", async () => {
    const user = userEvent.setup();
    const persist = vi
      .fn<typeof updateGroundingScopes>()
      .mockRejectedValue(new ApiError("INTERNAL", "synthetic-private-detail", 500));
    const changed = vi.fn();
    render(
      <ChatConnectorsControl chat={CHAT} onChatChanged={changed} list={list} persist={persist} />,
    );
    const panel = await open(user);
    await user.click(within(panel).getByRole("switch", { name: /build/ }));
    expect(await within(panel).findByRole("alert")).toHaveTextContent("Not saved. Try again.");
    expect(changed).not.toHaveBeenCalled();
    expect(mocks.report).toHaveBeenCalledTimes(3);
    const [message, meta] = mocks.report.mock.calls[2] as [string, Record<string, unknown>];
    expect(message).toBe("Chat connector selection failed.");
    expect(meta).toMatchObject({ kind: "other", correlationId: expect.any(String) });
    expect(JSON.stringify(meta)).not.toContain("synthetic-private-detail");
    await waitFor(() => expect(within(panel).getByRole("switch", { name: /wiki/ })).toBeEnabled());
  });

  // #4698 lab audit: a refused change never locks the Jira grant; the next attempt goes through.
  it("lets the Jira grant be tried again after a refused change", async () => {
    const user = userEvent.setup();
    const persist = vi
      .fn<typeof updateGroundingScopes>()
      .mockRejectedValueOnce(new ApiError("INTERNAL", "synthetic", 500))
      .mockResolvedValue(CHAT);
    render(
      <ChatConnectorsControl
        chat={{ ...CHAT, jiraPodBinding: binding("pod-one") }}
        onChatChanged={vi.fn()}
        list={list}
        persist={persist}
      />,
    );
    const panel = await open(user);
    const grant = (): HTMLElement =>
      within(panel).getByRole("switch", { name: "Administer the Jira instance" });
    await user.click(grant());
    expect(await within(panel).findByRole("alert")).toHaveTextContent("Not saved. Try again.");
    await waitFor(() => expect(grant()).toBeEnabled());
    await user.click(grant());
    expect(persist).toHaveBeenCalledTimes(2);
    expect(persist).toHaveBeenLastCalledWith(
      expect.anything(),
      { jiraAdministrationEnabled: true },
      expect.any(Function),
    );
  });

  // #4355: a refused Jira Pod binding carries a closed code, and the sentence says what to do.
  it.each([
    ["JIRA_POD_VERIFICATION_REQUIRED", "The Jira connection is not ready."],
    ["JIRA_AUTHENTICATION_FAILED", "Jira rejected the token of this connection."],
    ["INTERNAL", "Not saved. Try again."],
    ["NOT_FOUND", "Not saved. Try again."],
    ["INVALID_REQUEST", "Not saved. Try again."],
  ])("words a failed change with code %s as: %s", async (code, expected) => {
    const user = userEvent.setup();
    const persist = vi
      .fn<typeof updateGroundingScopes>()
      .mockRejectedValue(new ApiError(code, "Private English detail", 400));
    render(
      <ChatConnectorsControl chat={CHAT} onChatChanged={vi.fn()} list={list} persist={persist} />,
    );
    const panel = await open(user);
    await user.click(within(panel).getByRole("switch", { name: /build/ }));
    const alert = await within(panel).findByRole("alert");
    expect(alert).toHaveTextContent(expected);
    expect(alert).not.toHaveTextContent("Private English detail");
  });

  it("clears the failure on the next attempt", async () => {
    const user = userEvent.setup();
    const persist = vi
      .fn<typeof updateGroundingScopes>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(CHAT);
    render(
      <ChatConnectorsControl chat={CHAT} onChatChanged={vi.fn()} list={list} persist={persist} />,
    );
    const panel = await open(user);
    await user.click(within(panel).getByRole("switch", { name: /build/ }));
    await within(panel).findByRole("alert");
    await waitFor(() => expect(within(panel).getByRole("switch", { name: /build/ })).toBeEnabled());
    await user.click(within(panel).getByRole("switch", { name: /build/ }));
    await waitFor(() => expect(within(panel).queryByRole("alert")).toBeNull());
    expect(persist).toHaveBeenCalledTimes(2);
  });

  it("does not show a failure for a Chat other than the one that failed", async () => {
    const user = userEvent.setup();
    const { persist, fail } = deferredPersist();
    const changed = vi.fn();
    const { rerender } = render(
      <ChatConnectorsControl chat={CHAT} onChatChanged={changed} list={list} persist={persist} />,
    );
    const panel = await open(user);
    await user.click(within(panel).getByRole("switch", { name: /build/ }));
    rerender(
      <ChatConnectorsControl
        chat={{ ...CHAT, id: "chat-2" }}
        onChatChanged={changed}
        list={list}
        persist={persist}
      />,
    );
    await act(async () => {
      fail(new Error("offline"));
    });
    await waitFor(() => expect(mocks.report).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not publish a reply for a Chat that is no longer shown", async () => {
    const user = userEvent.setup();
    const { persist, finish } = deferredPersist();
    const changed = vi.fn();
    const { rerender } = render(
      <ChatConnectorsControl chat={CHAT} onChatChanged={changed} list={list} persist={persist} />,
    );
    const panel = await open(user);
    await user.click(within(panel).getByRole("switch", { name: /build/ }));
    rerender(
      <ChatConnectorsControl
        chat={{ ...CHAT, id: "chat-2" }}
        onChatChanged={changed}
        list={list}
        persist={persist}
      />,
    );
    await act(async () => {
      finish(CHAT);
    });
    expect(changed).not.toHaveBeenCalled();
  });

  it("rejects a delayed reply older than a newer canonical state of the same Chat", async () => {
    const user = userEvent.setup();
    const { persist, finish } = deferredPersist();
    const changed = vi.fn();
    const { rerender } = render(
      <ChatConnectorsControl chat={CHAT} onChatChanged={changed} list={list} persist={persist} />,
    );
    const panel = await open(user);
    await user.click(within(panel).getByRole("switch", { name: /build/ }));
    rerender(
      <ChatConnectorsControl
        chat={{ ...CHAT, updatedAt: 5 }}
        onChatChanged={changed}
        list={list}
        persist={persist}
      />,
    );
    await act(async () => {
      finish({ ...CHAT, mcpServers: ["wiki"], updatedAt: 3 });
    });
    expect(changed).not.toHaveBeenCalled();
  });

  it("publishes the interim canonical Chat that the mutation reports while it is shown", async () => {
    const user = userEvent.setup();
    const interim = { ...CHAT, updatedAt: 9 };
    const persist = vi.fn<typeof updateGroundingScopes>(async (_chat, _patch, publish) => {
      publish(interim);
      return interim;
    });
    const changed = vi.fn();
    render(
      <ChatConnectorsControl chat={CHAT} onChatChanged={changed} list={list} persist={persist} />,
    );
    const panel = await open(user);
    await user.click(within(panel).getByRole("switch", { name: /build/ }));
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
    expect(changed).toHaveBeenNthCalledWith(1, interim);
  });

  // #4698 review: a list that could not be read says so in its own section; the save alert is
  // reserved for a change the person made that was not saved.
  it("says a failed server read in the MCP section, not as a save failure", async () => {
    const user = userEvent.setup();
    mocks.servers = { ...mocks.servers, failed: true };
    render(
      <ChatConnectorsControl chat={CHAT} onChatChanged={vi.fn()} list={list} persist={vi.fn()} />,
    );
    const panel = await open(user);
    expect(within(panel).getByText("MCP servers could not be loaded.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says a failed pod listing in the Jira section, not as a save failure", async () => {
    const user = userEvent.setup();
    render(
      <ChatConnectorsControl
        chat={CHAT}
        onChatChanged={vi.fn()}
        list={() => Promise.reject(new Error("offline"))}
        persist={vi.fn()}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Connectors/ }));
    expect(await screen.findByText("Jira Pods could not be loaded.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("waits for Jira Retry to confirm stale rows before persisting a new pick", async () => {
    const user = userEvent.setup();
    const read = vi
      .fn<() => Promise<readonly AtlassianConnectorMetadata[]>>()
      .mockResolvedValue([POD]);
    const persist = vi.fn<typeof updateGroundingScopes>().mockResolvedValue({
      ...CHAT,
      jiraPodBinding: binding("pod-one"),
    });
    render(
      <ChatConnectorsControl chat={CHAT} onChatChanged={vi.fn()} list={read} persist={persist} />,
    );
    const section = within(await open(user)).getByRole("region", { name: "Jira Pods" });
    const row = within(section).getByRole("switch", { name: /Lab Jira/ });
    await waitFor(() => expect(row).not.toHaveAttribute("aria-disabled"));

    read.mockRejectedValueOnce(new Error("synthetic read failure"));
    mocks.canonical.mockResolvedValueOnce(CHAT);
    act(() => window.dispatchEvent(new Event(ATLASSIAN_CONNECTORS_CHANGED_EVENT)));
    const retry = await within(section).findByRole("button", { name: "Jira Pods: Load again" });
    expect(row).toBeDisabled();

    let confirm!: (pods: readonly AtlassianConnectorMetadata[]) => void;
    read.mockReturnValueOnce(
      new Promise((resolve) => {
        confirm = resolve;
      }),
    );
    await user.click(retry);
    expect(row).toHaveAttribute("aria-disabled", "true");
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-disabled", "true");
    expect(row).toHaveTextContent("Checking…");
    await user.click(row);
    expect(persist).not.toHaveBeenCalled();

    await act(async () => confirm([POD]));
    expect(row).not.toHaveAttribute("aria-disabled");
    await user.click(row);
    expect(persist).toHaveBeenCalledOnce();
    expect(persist.mock.calls[0]?.[1]).toEqual({
      jiraPodId: "pod-one",
      jiraAdministrationEnabled: false,
    });
  });

  it("passes the Manage handlers through", async () => {
    const user = userEvent.setup();
    const onManageServers = vi.fn();
    const onManagePods = vi.fn();
    render(
      <ChatConnectorsControl
        chat={CHAT}
        onChatChanged={vi.fn()}
        list={list}
        persist={vi.fn()}
        onManageServers={onManageServers}
        onManagePods={onManagePods}
      />,
    );
    await open(user);
    await user.click(
      within(screen.getByRole("region", { name: "MCP servers" })).getByRole("button", {
        name: "MCP servers: Manage",
      }),
    );
    await user.click(
      within(screen.getByRole("region", { name: "Jira Pods" })).getByRole("button", {
        name: "Jira Pods: Manage",
      }),
    );
    expect(onManageServers).toHaveBeenCalledOnce();
    expect(onManagePods).toHaveBeenCalledOnce();
  });

  describe("canonical refresh", () => {
    it("adopts a newer canonical Chat after a connector change event", async () => {
      const changed = vi.fn();
      const newer = { ...CHAT, updatedAt: 5 };
      mocks.canonical.mockResolvedValue(newer);
      render(
        <ChatConnectorsControl chat={CHAT} onChatChanged={changed} list={list} persist={vi.fn()} />,
      );
      act(() => {
        window.dispatchEvent(new Event(ATLASSIAN_CONNECTORS_CHANGED_EVENT));
      });
      await waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith(newer));
      expect(mocks.canonical).toHaveBeenCalledWith(CHAT, undefined, expect.any(String));
    });

    it("ignores an older canonical Chat", async () => {
      const changed = vi.fn();
      mocks.canonical.mockResolvedValue({ ...CHAT, updatedAt: 1 });
      render(
        <ChatConnectorsControl chat={CHAT} onChatChanged={changed} list={list} persist={vi.fn()} />,
      );
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(() => expect(mocks.canonical).toHaveBeenCalledOnce());
      await act(async () => {
        await Promise.resolve();
      });
      expect(changed).not.toHaveBeenCalled();
    });

    it.each([2, 3])(
      "keeps a confirmed mode at revision %i when an earlier focus read settles before the next render",
      async (updatedAt) => {
        const user = userEvent.setup();
        const { persist, finish } = deferredPersist();
        const changed = vi.fn();
        let refresh!: (chat: Chat) => void;
        mocks.canonical.mockReturnValue(
          new Promise<Chat>((resolve) => {
            refresh = resolve;
          }),
        );
        render(
          <ChatConnectorsControl
            chat={CHAT}
            onChatChanged={changed}
            list={list}
            persist={persist}
          />,
        );
        const panel = await open(user);
        act(() => window.dispatchEvent(new Event("focus")));
        await user.click(within(panel).getByRole("radio", { name: "Ask for approval" }));
        const confirmed: Chat = { ...CHAT, updatedAt, toolMode: "governed-assist" };
        await act(async () => {
          finish(confirmed);
          await Promise.resolve();
          refresh({ ...CHAT, toolMode: "autonomous-delivery" });
        });
        expect(changed).toHaveBeenCalledExactlyOnceWith(confirmed);
        expect(mocks.report).toHaveBeenCalledWith(
          "Chat connector operation settled.",
          expect.objectContaining({
            stageReport: expect.objectContaining({
              stage: "chat connector refresh",
              navigationOutcome: "stale",
            }),
          }),
        );
      },
    );

    it.each([3, 4])(
      "keeps a newer binding generation at timestamp %i when an older PATCH settles",
      async (updatedAt) => {
        const user = userEvent.setup();
        const { persist, finish } = deferredPersist();
        const changed = vi.fn();
        let refresh!: (chat: Chat) => void;
        mocks.canonical.mockReturnValue(
          new Promise<Chat>((resolve) => {
            refresh = resolve;
          }),
        );
        render(
          <ChatConnectorsControl
            chat={CHAT}
            onChatChanged={changed}
            list={list}
            persist={persist}
          />,
        );
        const panel = await open(user);
        await user.click(within(panel).getByRole("radio", { name: "Full access" }));
        act(() => window.dispatchEvent(new Event("focus")));
        const newer: Chat = {
          ...CHAT,
          updatedAt,
          jiraBindingGeneration: 3,
          toolMode: "governed-assist",
        };
        await act(async () => {
          refresh(newer);
          await Promise.resolve();
          finish({
            ...CHAT,
            updatedAt: 3,
            jiraBindingGeneration: 2,
            toolMode: "autonomous-delivery",
          });
        });
        expect(changed).toHaveBeenCalledExactlyOnceWith(newer);
      },
    );

    it.each(["read", "patch"] as const)(
      "drops a late %s from an unmounted Chat after navigating away and back",
      async (source) => {
        const user = userEvent.setup();
        const { persist, finish } = deferredPersist();
        const next = deferredPersist();
        const changed = vi.fn();
        let refresh!: (chat: Chat) => void;
        mocks.canonical.mockReturnValue(
          new Promise<Chat>((resolve) => {
            refresh = resolve;
          }),
        );
        const control = (chat: Chat, save = persist): React.JSX.Element => (
          <ChatConnectorsControl
            key={chat.id}
            chat={chat}
            onChatChanged={changed}
            list={list}
            persist={save}
          />
        );
        const { rerender } = render(control(CHAT));
        if (source === "read") {
          act(() => window.dispatchEvent(new Event("focus")));
        } else {
          const panel = await open(user);
          await user.click(within(panel).getByRole("radio", { name: "Full access" }));
        }
        const oldReply = source === "read" ? refresh : finish;
        rerender(control({ ...CHAT, id: "chat-2" }));
        rerender(control(CHAT, next.persist));
        const panel = await open(user);
        await user.click(within(panel).getByRole("radio", { name: "Ask for approval" }));
        const confirmed: Chat = {
          ...CHAT,
          updatedAt: 3,
          jiraBindingGeneration: 3,
          toolMode: "governed-assist",
        };
        await act(async () => {
          next.finish(confirmed);
        });
        await act(async () => {
          oldReply({ ...CHAT, toolMode: "autonomous-delivery" });
        });
        expect(changed).toHaveBeenCalledExactlyOnceWith(confirmed);
        expect(mocks.report).toHaveBeenCalledWith(
          "Chat connector operation settled.",
          expect.objectContaining({
            stageReport: expect.objectContaining({ navigationOutcome: "dropped" }),
          }),
        );
      },
    );

    it("orders concurrent focus reads without waiting for a parent render", async () => {
      const changed = vi.fn();
      let first!: (chat: Chat) => void;
      let second!: (chat: Chat) => void;
      mocks.canonical
        .mockReturnValueOnce(
          new Promise<Chat>((resolve) => {
            first = resolve;
          }),
        )
        .mockReturnValueOnce(
          new Promise<Chat>((resolve) => {
            second = resolve;
          }),
        );
      render(
        <ChatConnectorsControl chat={CHAT} onChatChanged={changed} list={list} persist={vi.fn()} />,
      );
      act(() => {
        window.dispatchEvent(new Event("focus"));
        window.dispatchEvent(new Event("focus"));
      });
      const newer: Chat = { ...CHAT, updatedAt: 4, toolMode: "governed-assist" };
      await act(async () => {
        second(newer);
        await Promise.resolve();
        first({ ...CHAT, updatedAt: 3, toolMode: "autonomous-delivery" });
      });
      expect(changed).toHaveBeenCalledExactlyOnceWith(newer);
    });

    it("never PATCHes a mode when the person focuses the Chat input with the menu open", async () => {
      const user = userEvent.setup();
      const persist = vi.fn<typeof updateGroundingScopes>();
      const chat: Chat = { ...CHAT, toolMode: "governed-assist" };
      mocks.canonical.mockResolvedValue(chat);
      render(
        <>
          <input aria-label="Chat input" />
          <ChatConnectorsControl
            chat={chat}
            onChatChanged={vi.fn()}
            list={list}
            persist={persist}
          />
        </>,
      );
      await open(user);
      await user.click(screen.getByRole("textbox", { name: "Chat input" }));
      act(() => window.dispatchEvent(new Event("focus")));
      await waitFor(() => expect(mocks.canonical).toHaveBeenCalledOnce());
      const panel = await open(user);
      expect(within(panel).getByRole("radio", { name: "Ask for approval" })).toBeChecked();
      expect(persist).not.toHaveBeenCalled();
    });

    it("ignores a canonical reply for a Chat that is no longer shown", async () => {
      const changed = vi.fn();
      let reply!: (chat: Chat) => void;
      mocks.canonical.mockReturnValue(
        new Promise<Chat>((resolve) => {
          reply = resolve;
        }),
      );
      const { rerender } = render(
        <ChatConnectorsControl chat={CHAT} onChatChanged={changed} list={list} persist={vi.fn()} />,
      );
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      rerender(
        <ChatConnectorsControl
          chat={{ ...CHAT, id: "chat-2" }}
          onChatChanged={changed}
          list={list}
          persist={vi.fn()}
        />,
      );
      await act(async () => {
        reply({ ...CHAT, updatedAt: 5 });
      });
      expect(changed).not.toHaveBeenCalled();
    });

    it("reports a failed canonical read without publishing", async () => {
      const changed = vi.fn();
      mocks.canonical.mockRejectedValue(new Error("offline"));
      render(
        <ChatConnectorsControl chat={CHAT} onChatChanged={changed} list={list} persist={vi.fn()} />,
      );
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(() => expect(mocks.report).toHaveBeenCalledTimes(3));
      expect(mocks.report.mock.calls[2]?.[0]).toBe("Chat connector refresh failed.");
      expect(changed).not.toHaveBeenCalled();
    });
  });
});

function binding(podId: string): NonNullable<Chat["jiraPodBinding"]> {
  return { podId, bindingGeneration: 1, authenticationGeneration: 1, connectedAtMs: 1 };
}

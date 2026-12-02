import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  GitHubConnectionView,
  GitHubPodView,
  GitHubRepositoryIdentity,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { updateChat } from "@/lib/api";
import { LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT } from "@/app/local-knowledge/connector-drag";
import { listGitHubConnections } from "@/lib/github-connectors-api";
import {
  createGitHubPod,
  listGitHubPods,
  listGitHubRepositories,
  removeGitHubPod,
  updateGitHubPod,
} from "@/lib/github-pods-api";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages, type Locale } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import type { Chat } from "@/lib/types";
import { GitHubPodsPanel } from "./GitHubPodsPanel";

vi.mock("@/lib/github-connectors-api", () => ({ listGitHubConnections: vi.fn() }));
vi.mock("@/lib/github-pods-api", async (original) => ({
  ...(await original<typeof import("@/lib/github-pods-api")>()),
  createGitHubPod: vi.fn(),
  listGitHubPods: vi.fn(),
  listGitHubRepositories: vi.fn(),
  removeGitHubPod: vi.fn(),
  updateGitHubPod: vi.fn(),
}));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  updateChat: vi.fn(),
}));
vi.mock("../../context/ChatSessionContext", async (original) => ({
  ...(await original<typeof import("../../context/ChatSessionContext")>()),
  useOptionalChatSessionActions: (): { readonly replaceChat: typeof replaceChat } => ({
    replaceChat,
  }),
  useOptionalChatSessionCatalog: (): { readonly chats: readonly Chat[] } => ({ chats: [CHAT] }),
}));

const CONNECTION = {
  id: "github:ce709380-30d3-4f4a-9c44-507157a34269",
  generation: 1,
  baseUrl: "https://github.com",
  deployment: "github-com",
  accountLogin: "synthetic-github",
  permissions: { state: "not-yet-verified" },
  verifiedAt: 1,
} satisfies GitHubConnectionView;
const ONE: GitHubRepositoryIdentity = { id: 1, owner: "org", name: "one" };
const TWO: GitHubRepositoryIdentity = { id: 2, owner: "org", name: "two" };
const THREE: GitHubRepositoryIdentity = { id: 3, owner: "org", name: "three" };
const PERMISSIONS = {
  metadata: "verified-read",
  pull_requests: "verified-read",
  contents: "not-yet-verified",
  checks: "not-yet-verified",
  statuses: "not-yet-verified",
  pullRequestWrite: "not-yet-verified",
} as const;
const POD: GitHubPodView = {
  id: "ce709380-30d3-4f4a-9c44-507157a34269",
  generation: 1,
  revision: 3,
  displayName: "Alpha",
  connection: { id: CONNECTION.id, generation: CONNECTION.generation },
  connectionCurrent: true,
  repositories: [ONE, TWO].map((repo) => ({ ...repo, permissions: PERMISSIONS })),
  defaultRepositoryId: ONE.id,
  templateSource: { kind: "repository" },
};
const OTHER = { ...POD, id: "b802d506-b328-4edd-bd0e-62f13bb3d286", displayName: "Beta" };
const CHAT: Chat = {
  id: "fixture-chat",
  projectPath: "/synthetic",
  title: "Fixture Chat",
  selectedModel: "fixture-model",
  branchLabel: undefined,
  status: "open",
  connectedScope: undefined,
  localKnowledgeScope: undefined,
  createdAt: 1,
  updatedAt: 2,
};
const replaceChat = vi.fn<(chat: Chat) => void>();
const LABELS = {
  en: {
    edit: "Edit GitHub Pod",
    save: "Save GitHub Pod",
    editRow: "Edit Alpha",
    name: "Name",
    primary: "Default repository",
    delete: "Delete Alpha",
    confirm: "Delete Alpha? It will be disconnected from chats.",
    deleteFailed: "The GitHub Pod could not be deleted. Try again.",
    choose: "Choose an open Chat",
    connect: "Connect Alpha to Chat",
    connected: "GitHub Pod connected to Chat.",
  },
  de: {
    edit: "GitHub-Pod bearbeiten",
    save: "GitHub-Pod speichern",
    editRow: "Alpha bearbeiten",
    name: "Name",
    primary: "Standard-Repository",
    delete: "Alpha löschen",
    confirm: "Alpha löschen? Der Pod wird von Chats getrennt.",
    deleteFailed: "Der GitHub-Pod konnte nicht gelöscht werden. Versuche es erneut.",
    choose: "Offenen Chat auswählen",
    connect: "Alpha mit Chat verbinden",
    connected: "GitHub-Pod mit Chat verbunden.",
  },
} as const;

async function showPods(locale: Locale): Promise<ReturnType<typeof render>> {
  vi.mocked(listGitHubPods).mockResolvedValue([POD, OTHER]);
  vi.mocked(listGitHubConnections).mockResolvedValue({ connections: [CONNECTION] });
  vi.mocked(listGitHubRepositories).mockResolvedValue({
    status: "listed",
    repositories: [ONE, TWO, THREE],
  });
  vi.mocked(updateGitHubPod).mockResolvedValue({ status: "saved", pod: POD });
  await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
  localStorage.setItem(I18N_STORAGE_KEY, locale);
  return render(
    <I18nProvider>
      <GitHubPodsPanel />
    </I18nProvider>,
  );
}

afterEach(() => {
  vi.resetAllMocks();
  localStorage.removeItem(I18N_STORAGE_KEY);
});

describe("GitHub Pods hub", () => {
  it("keeps the typed name when choosing a connection and submits the selected paged scope", async () => {
    vi.mocked(listGitHubPods).mockResolvedValue([]);
    vi.mocked(listGitHubConnections).mockResolvedValue({ connections: [CONNECTION] });
    vi.mocked(listGitHubRepositories)
      .mockResolvedValueOnce({ status: "listed", repositories: [ONE], nextPage: 2 })
      .mockResolvedValueOnce({ status: "listed", repositories: [TWO] });
    vi.mocked(createGitHubPod).mockResolvedValue({
      status: "failed",
      reason: "repository-unavailable",
    });
    const user = userEvent.setup();
    render(<GitHubPodsPanel />);
    await user.click(screen.getByRole("button", { name: "Create GitHub Pod" }));
    const form = await screen.findByRole("form", { name: "Create GitHub Pod" });
    const edit = within(form);
    await user.type(edit.getByLabelText("Name"), "Release review");
    await user.selectOptions(edit.getByLabelText("GitHub connection"), CONNECTION.id);
    expect(edit.getByLabelText("Name")).toHaveValue("Release review");
    await user.click(await edit.findByRole("checkbox", { name: "org/one" }));
    await user.click(edit.getByRole("button", { name: "Load more repositories" }));
    await user.click(await edit.findByRole("checkbox", { name: "org/two" }));
    await user.selectOptions(edit.getByLabelText("Default repository"), String(TWO.id));
    await user.selectOptions(edit.getByLabelText("Review template source"), String(ONE.id));
    await user.click(edit.getByRole("button", { name: "Save GitHub Pod" }));
    expect(createGitHubPod).toHaveBeenCalledExactlyOnceWith({
      displayName: "Release review",
      connection: { id: CONNECTION.id, generation: 1 },
      repositories: [ONE, TWO],
      defaultRepositoryId: TWO.id,
      templateSource: { kind: "organization-repository", repositoryId: ONE.id },
    });
    expect(await edit.findByRole("alert")).toBeVisible();
  });
});

describe.each(["en", "de"] as const)("GitHub Pod lifecycle in %s", (locale) => {
  const labels = LABELS[locale];

  it("uses distinguishable row actions and retains an accessible Hub", async () => {
    const { container } = await showPods(locale);
    for (const pod of [POD, OTHER]) {
      const buttons = await screen.findAllByRole("button", {
        name: new RegExp(pod.displayName, "u"),
      });
      expect(buttons).toHaveLength(5);
    }
    expect(await axe(container)).toHaveNoViolations();
  });

  it("renames a Pod without resending the repository selection", async () => {
    const user = userEvent.setup();
    await showPods(locale);
    await user.click(await screen.findByRole("button", { name: labels.editRow }));
    const edit = within(await screen.findByRole("form", { name: labels.edit }));
    const name = edit.getByLabelText(labels.name);
    await user.clear(name);
    await user.type(name, "Renamed review");
    await user.click(edit.getByRole("button", { name: labels.save }));
    expect(updateGitHubPod).toHaveBeenCalledExactlyOnceWith(POD.id, {
      expectedRevision: POD.revision,
      displayName: "Renamed review",
    });
  });

  it("persists a changed repository set and an independently chosen default", async () => {
    const user = userEvent.setup();
    await showPods(locale);
    await user.click(await screen.findByRole("button", { name: labels.editRow }));
    const edit = within(await screen.findByRole("form", { name: labels.edit }));
    await user.click(await edit.findByRole("checkbox", { name: "org/three" }));
    await user.selectOptions(edit.getByLabelText(labels.primary), String(THREE.id));
    await user.click(edit.getByRole("checkbox", { name: "org/two" }));
    await user.click(edit.getByRole("button", { name: labels.save }));
    expect(updateGitHubPod).toHaveBeenCalledExactlyOnceWith(POD.id, {
      expectedRevision: POD.revision,
      displayName: POD.displayName,
      connection: POD.connection,
      repositories: [ONE, THREE],
      defaultRepositoryId: THREE.id,
      templateSource: { kind: "repository" },
    });
  });

  it("changes just the default repository in the accessible editor", async () => {
    const user = userEvent.setup();
    const { container } = await showPods(locale);
    await user.click(await screen.findByRole("button", { name: labels.editRow }));
    const edit = within(await screen.findByRole("form", { name: labels.edit }));
    const primary = edit.getByLabelText(labels.primary);
    expect(await edit.findByRole("checkbox", { name: "org/one" })).toBeChecked();
    expect(edit.getByRole("checkbox", { name: "org/two" })).toBeChecked();
    expect(primary).toHaveValue(String(ONE.id));
    await user.selectOptions(primary, String(TWO.id));
    expect(await axe(container)).toHaveNoViolations();
    await user.click(edit.getByRole("button", { name: labels.save }));
    expect(updateGitHubPod).toHaveBeenCalledExactlyOnceWith(POD.id, {
      expectedRevision: POD.revision,
      displayName: POD.displayName,
      connection: POD.connection,
      repositories: [ONE, TWO],
      defaultRepositoryId: TWO.id,
      templateSource: { kind: "repository" },
    });
  });

  it("requires a second human action to delete the selected Pod", async () => {
    vi.mocked(removeGitHubPod).mockResolvedValue({ ok: true });
    const user = userEvent.setup();
    await showPods(locale);
    await user.click(await screen.findByRole("button", { name: labels.delete }));
    expect(removeGitHubPod).not.toHaveBeenCalled();
    expect(screen.getByText(labels.confirm)).toBeVisible();
    await user.click(screen.getByRole("button", { name: labels.delete }));
    expect(removeGitHubPod).toHaveBeenCalledExactlyOnceWith(POD);
  });

  it("announces a failed deletion accessibly and leaves the selected Pod available for retry", async () => {
    vi.mocked(removeGitHubPod)
      .mockRejectedValueOnce(new Error("Synthetic Pod delete failure"))
      .mockResolvedValueOnce({ ok: true });
    const user = userEvent.setup();
    const { container } = await showPods(locale);
    await user.click(await screen.findByRole("button", { name: labels.delete }));
    expect(screen.getByText(labels.confirm)).toBeVisible();
    expect(await axe(container)).toHaveNoViolations();
    await user.click(screen.getByRole("button", { name: labels.delete }));
    expect(await screen.findByRole("alert")).toHaveTextContent(labels.deleteFailed);
    expect(await axe(container)).toHaveNoViolations();
    const retry = screen.getByRole("button", { name: labels.delete });
    expect(retry).toBeEnabled();
    expect(removeGitHubPod).toHaveBeenCalledExactlyOnceWith(POD);
    await user.click(retry);
    expect(removeGitHubPod).toHaveBeenNthCalledWith(2, POD);
  });

  it("connects the selected Pod and selected chat through the canonical Hub action", async () => {
    const updated: Chat = {
      ...CHAT,
      githubPodBinding: { podId: POD.id, bindingGeneration: 1, connectedAtMs: 1 },
    };
    vi.mocked(updateChat).mockResolvedValue({ chat: updated });
    const user = userEvent.setup();
    await showPods(locale);
    await user.click(await screen.findByRole("button", { name: labels.connect }));
    await user.selectOptions(screen.getByLabelText(labels.choose), CHAT.id);
    expect(updateChat).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: labels.connect }));
    expect(await screen.findByText(labels.connected)).toBeVisible();
    expect(updateChat).toHaveBeenCalledExactlyOnceWith(CHAT.id, { githubPodId: POD.id });
    expect(replaceChat).toHaveBeenCalledExactlyOnceWith(updated);
  });
});

it("adds the exact GitHub Pod to the workspace through the connector drop event", async () => {
  const user = userEvent.setup();
  render(<main className="workspace" />);
  const workspace = screen.getByRole("main");
  vi.spyOn(workspace, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 200, 300));
  const drop = vi.fn();
  window.addEventListener(LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT, drop);
  try {
    await showPods("en");
    await user.click(await screen.findByRole("button", { name: "Add Alpha to workspace" }));
    expect(drop).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        detail: {
          payload: { kind: "github-live", id: POD.id, label: "Alpha" },
          clientX: 110,
          clientY: 170,
        },
      }),
    );
  } finally {
    window.removeEventListener(LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT, drop);
  }
});

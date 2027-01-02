import { deferred } from "@/app/memoriaviva/components/__tests__/test-support";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type {
  GitHubConnectionView,
  GitHubPodView,
  GitHubRepositoryIdentity,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT } from "@/app/local-knowledge/connector-drag";
import {
  endGitHubTokenRotation,
  listGitHubConnections,
  removeGitHubConnection,
  resumeGitHubTokenRotation,
  rotateGitHubToken,
  saveGitHubConnection,
  verifyGitHubConnection,
} from "@/lib/github-connectors-api";
import {
  GITHUB_CONNECTORS_CHANGED_EVENT,
  createGitHubPod,
  findGitHubRepository,
  listGitHubPods,
  listGitHubRepositories,
  removeGitHubPod,
  updateGitHubPod,
  notifyGitHubConnectorsChanged,
} from "@/lib/github-pods-api";
import { ApiError } from "@/lib/api";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages, type Locale } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import { formatGitHubResetTime } from "../panels/githubFailureMessage";
import { GitHubPodsPanel } from "./GitHubPodsPanel";

// A stand-in for one change keeps the change's contract: once it settles, however it ends, the open
// windows are told to read again (github-pods-api.test.ts holds the real functions to it).
const { changeMock } = vi.hoisted(() => ({
  changeMock: (): Mock =>
    new Proxy(vi.fn(), {
      apply: async (change, self, input): Promise<unknown> => {
        try {
          return await Reflect.apply(change, self, input);
        } finally {
          window.dispatchEvent(new Event("keiko:github-connectors-changed"));
        }
      },
    }),
}));
vi.mock("@/lib/github-connectors-api", () => ({
  endGitHubTokenRotation: changeMock(),
  listGitHubConnections: vi.fn(),
  removeGitHubConnection: changeMock(),
  resumeGitHubTokenRotation: changeMock(),
  rotateGitHubToken: changeMock(),
  saveGitHubConnection: changeMock(),
  verifyGitHubConnection: changeMock(),
}));

type Rotation = Awaited<ReturnType<typeof rotateGitHubToken>>;
vi.mock("@/lib/github-pods-api", async (original) => ({
  ...(await original<typeof import("@/lib/github-pods-api")>()),
  createGitHubPod: changeMock(),
  findGitHubRepository: vi.fn(),
  listGitHubPods: vi.fn(),
  listGitHubRepositories: vi.fn(),
  removeGitHubPod: changeMock(),
  updateGitHubPod: changeMock(),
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
const SCOPE = {
  repositories: [ONE, TWO],
  defaultRepositoryId: ONE.id,
  templateSource: { kind: "repository" },
} as const;
const LABELS = {
  en: {
    edit: "Edit GitHub Pod",
    create: "Create GitHub Pod",
    save: "Save GitHub Pod",
    more: "More actions: Alpha",
    name: "Name",
    primary: "Default repository",
    remove: "Remove Pod",
    keep: "Keep Pod",
    confirm: /^Remove this GitHub Pod\?/u,
    failed: "The action failed. Try again.",
    verify: "Verify connection",
    place: "Place on canvas",
    useInChat: "Use in chat: Alpha",
    verified: "GitHub connection verified.",
    replace: "Replace token",
    newToken: "New access token",
    saveToken: "Save token",
    cancel: "Cancel",
    update: "Update connection",
    updateChip: "Update required",
    missing: "Connection missing",
    expired: "Token expired",
    refused: "Renew access",
    refusedHint: /GitHub refused access at the last check\./u,
    account: "Signed in as synthetic-github · https://github.com",
    loadFailed: "GitHub Pods could not be loaded.",
    connectionsFailed: "GitHub connections could not be loaded.",
    retry: "Retry",
    partly:
      "The new token now serves 1 of 2 Pods. The others still use the previous token; check them one by one.",
    otherAccount:
      "This token belongs to another GitHub account. The Pod reads as synthetic-github, and a new token must be one of that account. Nothing was changed.",
    paused:
      "The token replacement is paused: the new token serves 1 of 2 Pods. Choose “Continue replacement” later; the token is not needed again. Or keep the remaining Pods on the previous token from the Pod’s menu.",
    pausedHint: "A token replacement is paused: the new token serves 1 of 2 Pods.",
    resume: "Continue replacement",
    end: "Keep the rest on the previous token",
    notReplaced:
      "The token was not replaced because no Pod uses this connection any more. Reload the list.",
    unusedKept:
      "The new token is active. A connection that is no longer used could not be deleted; remove it in the Pod form with “Remove unused connection”.",
    candidateKept:
      "The previous token is still in use. The new token was stored but could not be deleted again; remove it in the Pod form with “Remove unused connection”.",
  },
  de: {
    edit: "GitHub-Pod bearbeiten",
    save: "GitHub-Pod speichern",
    create: "GitHub-Pod erstellen",
    more: "Weitere Aktionen: Alpha",
    name: "Name",
    primary: "Standard-Repository",
    remove: "Pod entfernen",
    keep: "Pod behalten",
    confirm: /^Diesen GitHub-Pod entfernen\?/u,
    failed: "Die Aktion ist fehlgeschlagen. Versuche es erneut.",
    verify: "Verbindung prüfen",
    place: "Im Arbeitsbereich platzieren",
    useInChat: "Im Chat verwenden: Alpha",
    verified: "GitHub-Verbindung bestätigt.",
    replace: "Token ersetzen",
    newToken: "Neues Zugriffstoken",
    saveToken: "Token speichern",
    cancel: "Abbrechen",
    update: "Verbindung aktualisieren",
    updateChip: "Aktualisierung nötig",
    missing: "Verbindung fehlt",
    expired: "Token abgelaufen",
    refused: "Zugriff erneuern",
    refusedHint: /GitHub hat den Zugriff bei der letzten Prüfung abgelehnt\./u,
    account: "Angemeldet als synthetic-github · https://github.com",
    loadFailed: "GitHub-Pods konnten nicht geladen werden.",
    connectionsFailed: "GitHub-Verbindungen konnten nicht geladen werden.",
    retry: "Erneut versuchen",
    partly:
      "Der neue Token gilt jetzt für 1 von 2 Pods. Die übrigen nutzen weiter den bisherigen Token; prüfe sie einzeln.",
    otherAccount:
      "Dieser Token gehört zu einem anderen GitHub-Konto. Der Pod liest als synthetic-github, und ein neuer Token muss von diesem Konto sein. Es wurde nichts geändert.",
    paused:
      "Die Token-Ersetzung ist angehalten: Der neue Token gilt für 1 von 2 Pods. Wähle später „Ersetzung fortsetzen“; der Token muss nicht erneut eingegeben werden. Oder lass die übrigen Pods über das Pod-Menü beim bisherigen Token.",
    pausedHint: "Eine Token-Ersetzung ist angehalten: Der neue Token gilt für 1 von 2 Pods.",
    resume: "Ersetzung fortsetzen",
    end: "Rest beim bisherigen Token lassen",
    notReplaced:
      "Der Token wurde nicht ersetzt, weil kein Pod diese Verbindung mehr nutzt. Lade die Liste neu.",
    unusedKept:
      "Der neue Token ist aktiv. Eine nicht mehr genutzte Verbindung konnte nicht gelöscht werden; entferne sie im Pod-Formular über „Unbenutzte Verbindung entfernen“.",
    candidateKept:
      "Der bisherige Token ist weiter in Gebrauch. Der neue Token wurde gespeichert, konnte aber nicht wieder gelöscht werden; entferne ihn im Pod-Formular über „Unbenutzte Verbindung entfernen“.",
  },
} as const;

interface Fixture {
  readonly pods?: readonly GitHubPodView[];
  readonly connections?: readonly GitHubConnectionView[];
  /** The connection list cannot be read at all. */
  readonly connectionsFail?: boolean;
}

async function showPods(
  locale: Locale,
  { pods = [POD, OTHER], connections = [CONNECTION], connectionsFail = false }: Fixture = {},
): Promise<ReturnType<typeof render>> {
  vi.mocked(listGitHubPods).mockResolvedValue(pods);
  if (connectionsFail)
    vi.mocked(listGitHubConnections).mockRejectedValue(new Error("Synthetic listing failure"));
  else vi.mocked(listGitHubConnections).mockResolvedValue({ connections });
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

type User = ReturnType<typeof userEvent.setup>;

/** Opens the "…" menu of the Alpha card and chooses one action, as a person does. */
/** A row's next-step button is named by its action and the Pod: "Replace token: Alpha". */
function nextName(action: string, pod: string = POD.displayName): string {
  return `${action}: ${pod}`;
}

async function choose(user: User, more: string, action: string): Promise<HTMLElement> {
  const trigger = await screen.findByRole("button", { name: more });
  const card = trigger.closest("li");
  if (card === null) throw new Error("The menu is outside a Pod card.");
  await user.click(trigger);
  await user.click(screen.getByRole("menuitem", { name: action }));
  return card;
}

async function menuActions(user: User, more: string): Promise<readonly string[]> {
  await user.click(await screen.findByRole("button", { name: more }));
  const actions = screen.getAllByRole("menuitem").map((item) => item.textContent);
  await user.keyboard("{Escape}");
  return actions;
}

// The tree is unmounted before the mocks are reset: a hub refresh that is still queued would
// otherwise reach a list mock that already answers `undefined`.
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  localStorage.removeItem(I18N_STORAGE_KEY);
});

describe("GitHub Pods hub", () => {
  it("keeps the typed label when choosing a connection and submits the selected paged scope", async () => {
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
    await user.click(await screen.findByRole("button", { name: "Create GitHub Pod" }));
    const form = await screen.findByRole("form", { name: "Create GitHub Pod" });
    const edit = within(form);
    const submit = edit.getByRole("button", { name: "Create GitHub Pod" });
    expect(submit).toHaveAttribute("data-variant", "primary");
    expect(submit).toBeDisabled();
    expect(edit.getByRole("button", { name: "Cancel" })).toHaveAttribute("type", "button");
    await user.type(edit.getByLabelText("Name", { exact: true }), "Release review");
    await user.selectOptions(edit.getByLabelText("GitHub connection"), CONNECTION.id);
    expect(edit.getByLabelText("Name", { exact: true })).toHaveValue("Release review");
    await user.click(await edit.findByRole("checkbox", { name: "org/one" }));
    await user.click(edit.getByRole("button", { name: "Load more repositories" }));
    await user.click(await edit.findByRole("checkbox", { name: "org/two" }));
    await user.selectOptions(edit.getByLabelText("Default repository"), String(TWO.id));
    await user.selectOptions(edit.getByLabelText("Review template source"), String(ONE.id));
    expect(submit).toBeEnabled();
    await user.click(submit);
    expect(createGitHubPod).toHaveBeenCalledExactlyOnceWith({
      displayName: "Release review",
      connection: { id: CONNECTION.id, generation: 1 },
      repositories: [ONE, TWO],
      defaultRepositoryId: TWO.id,
      templateSource: { kind: "organization-repository", repositoryId: ONE.id },
    });
    expect(await edit.findByRole("alert")).toBeVisible();
  });

  async function connectInForm(user: User): Promise<ReturnType<typeof within>> {
    vi.mocked(listGitHubPods).mockResolvedValue([]);
    vi.mocked(listGitHubConnections)
      .mockResolvedValueOnce({ connections: [] })
      .mockResolvedValue({ connections: [CONNECTION] });
    vi.mocked(saveGitHubConnection).mockResolvedValue({ status: "saved", connection: CONNECTION });
    vi.mocked(listGitHubRepositories).mockResolvedValue({ status: "listed", repositories: [ONE] });
    vi.mocked(removeGitHubConnection).mockResolvedValue({ ok: true });
    render(<GitHubPodsPanel />);
    await user.click(await screen.findByRole("button", { name: "Create GitHub Pod" }));
    const edit = within(await screen.findByRole("form", { name: "Create GitHub Pod" }));
    await user.type(edit.getByLabelText("Name", { exact: true }), "Release review");
    expect(edit.getByLabelText("Address")).toHaveValue("https://github.com");
    expect(edit.queryByLabelText("GitHub connection")).not.toBeInTheDocument();
    await user.type(edit.getByLabelText("Access token"), "synthetic-token");
    await user.click(edit.getByRole("button", { name: "Verify connection" }));
    await user.click(await edit.findByRole("checkbox", { name: "org/one" }));
    return edit;
  }

  it.each([
    [new ApiError("DENIED", "Denied.", 403), "The connection could not be saved."],
    [new TypeError("Failed to fetch"), "the connection may or may not be saved"],
  ])("speaks of the connection when saving it fails: %s", async (error, text) => {
    vi.mocked(listGitHubPods).mockResolvedValue([]);
    vi.mocked(listGitHubConnections).mockResolvedValue({ connections: [] });
    vi.mocked(saveGitHubConnection).mockRejectedValueOnce(error);
    const user = userEvent.setup();
    render(<GitHubPodsPanel />);
    await user.click(await screen.findByRole("button", { name: "Create GitHub Pod" }));
    const edit = within(await screen.findByRole("form", { name: "Create GitHub Pod" }));
    await user.type(edit.getByLabelText("Name", { exact: true }), "Release review");
    await user.type(edit.getByLabelText("Access token"), "synthetic-token");
    await user.click(edit.getByRole("button", { name: "Verify connection" }));
    expect(await edit.findByRole("alert")).toHaveTextContent(text);
    expect(createGitHubPod).not.toHaveBeenCalled();
  });

  it("creates the connection and the Pod in one form, like a Jira Pod", async () => {
    vi.mocked(createGitHubPod).mockResolvedValue({ status: "saved", pod: POD });
    const user = userEvent.setup();
    const edit = await connectInForm(user);
    expect(saveGitHubConnection).toHaveBeenCalledExactlyOnceWith(
      "https://github.com",
      "synthetic-token",
    );
    expect(edit.queryByLabelText("Access token")).not.toBeInTheDocument();
    await user.click(edit.getByRole("button", { name: "Create GitHub Pod" }));
    expect(createGitHubPod).toHaveBeenCalledExactlyOnceWith({
      displayName: "Release review",
      connection: { id: CONNECTION.id, generation: 1 },
      repositories: [ONE],
      defaultRepositoryId: ONE.id,
      templateSource: { kind: "repository" },
    });
    await vi.waitFor(() => expect(screen.queryByRole("form")).not.toBeInTheDocument());
    expect(removeGitHubConnection).not.toHaveBeenCalled();
  });

  it("closes after a lost create once the Pod is listed, and keeps its connection", async () => {
    vi.mocked(createGitHubPod).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const user = userEvent.setup();
    const edit = await connectInForm(user);
    await user.click(edit.getByRole("button", { name: "Create GitHub Pod" }));
    expect(await edit.findByRole("alert")).toBeInTheDocument();
    vi.mocked(listGitHubPods).mockResolvedValue([
      { ...POD, displayName: "Release review", repositories: POD.repositories.slice(0, 1) },
    ]);
    act(() => notifyGitHubConnectorsChanged());
    await vi.waitFor(() => expect(screen.queryByRole("form")).not.toBeInTheDocument());
    expect(removeGitHubConnection).not.toHaveBeenCalled();
  });

  it("removes a connection the form saved when the form closes without a Pod", async () => {
    const user = userEvent.setup();
    const edit = await connectInForm(user);
    await user.click(edit.getByRole("button", { name: "Cancel" }));
    expect(createGitHubPod).not.toHaveBeenCalled();
    expect(removeGitHubConnection).toHaveBeenCalledExactlyOnceWith(CONNECTION);
  });

  it("removes a saved connection that no Pod uses from the form that lists it", async () => {
    vi.mocked(listGitHubPods).mockResolvedValue([]);
    vi.mocked(listGitHubConnections)
      .mockResolvedValueOnce({ connections: [CONNECTION] })
      .mockResolvedValue({ connections: [] });
    vi.mocked(listGitHubRepositories).mockResolvedValue({ status: "listed", repositories: [ONE] });
    vi.mocked(removeGitHubConnection).mockResolvedValue({ ok: true });
    const user = userEvent.setup();
    render(<GitHubPodsPanel />);
    await user.click(await screen.findByRole("button", { name: "Create GitHub Pod" }));
    const edit = within(await screen.findByRole("form", { name: "Create GitHub Pod" }));
    await user.click(edit.getByRole("button", { name: "Remove unused connection" }));
    expect(removeGitHubConnection).toHaveBeenCalledExactlyOnceWith({
      id: CONNECTION.id,
      generation: CONNECTION.generation,
    });
    expect(await edit.findByLabelText("Access token")).toBeVisible();
    expect(
      edit.queryByRole("button", { name: "Remove unused connection" }),
    ).not.toBeInTheDocument();
  });

  it.each([
    ["to a new connection when none is left", [], "Access token"],
    ["to the one that is left", [{ ...CONNECTION, id: "ghc_other" }], undefined],
  ] as const)(
    "moves the form %s after a removal whose answer was lost",
    async (_where, left, tokenField) => {
      vi.mocked(listGitHubPods).mockResolvedValue([]);
      vi.mocked(listGitHubConnections)
        .mockResolvedValueOnce({ connections: [CONNECTION, ...left] })
        .mockResolvedValue({ connections: left });
      vi.mocked(listGitHubRepositories).mockResolvedValue({
        status: "listed",
        repositories: [ONE],
      });
      vi.mocked(removeGitHubConnection).mockImplementationOnce(() => {
        notifyGitHubConnectorsChanged();
        return Promise.reject(new TypeError("Failed to fetch"));
      });
      const user = userEvent.setup();
      render(<GitHubPodsPanel />);
      await user.click(await screen.findByRole("button", { name: "Create GitHub Pod" }));
      const edit = within(await screen.findByRole("form", { name: "Create GitHub Pod" }));
      await user.click(edit.getByRole("button", { name: "Remove unused connection" }));
      if (tokenField !== undefined) {
        await user.type(await edit.findByLabelText(tokenField), "synthetic-pat");
        // Coming back from GitHub reads the list again: what was typed stays.
        vi.mocked(listGitHubConnections).mockReturnValue(new Promise(() => undefined));
        act(() => window.dispatchEvent(new Event("focus")));
        expect(edit.getByLabelText(tokenField)).toHaveValue("synthetic-pat");
        return;
      }
      await waitFor(() =>
        expect(listGitHubRepositories).toHaveBeenLastCalledWith(
          expect.objectContaining({ id: "ghc_other" }),
          1,
          expect.any(AbortSignal),
        ),
      );
      expect(await edit.findByRole("checkbox", { name: "org/one" })).toBeVisible();
    },
  );

  it("never offers to remove a connection that a Pod uses", async () => {
    vi.mocked(listGitHubPods).mockResolvedValue([POD]);
    vi.mocked(listGitHubConnections).mockResolvedValue({ connections: [CONNECTION] });
    vi.mocked(listGitHubRepositories).mockResolvedValue({ status: "listed", repositories: [ONE] });
    const user = userEvent.setup();
    render(<GitHubPodsPanel />);
    await user.click(await screen.findByRole("button", { name: "Create GitHub Pod" }));
    const edit = within(await screen.findByRole("form", { name: "Create GitHub Pod" }));
    expect(await edit.findByRole("checkbox", { name: "org/one" })).toBeVisible();
    expect(
      edit.queryByRole("button", { name: "Remove unused connection" }),
    ).not.toBeInTheDocument();
  });

  it("removes every connection the form saved except the one the Pod uses", async () => {
    const second = { ...CONNECTION, id: "github:b802d506-b328-4edd-bd0e-62f13bb3d286" };
    vi.mocked(createGitHubPod).mockResolvedValue({ status: "saved", pod: POD });
    const user = userEvent.setup();
    const edit = await connectInForm(user);
    vi.mocked(saveGitHubConnection).mockResolvedValue({ status: "saved", connection: second });
    vi.mocked(listGitHubConnections).mockResolvedValue({ connections: [CONNECTION, second] });
    await user.selectOptions(edit.getByLabelText("GitHub connection"), "new");
    await user.type(edit.getByLabelText("Access token"), "synthetic-second-token");
    await user.click(edit.getByRole("button", { name: "Verify connection" }));
    await user.click(await edit.findByRole("checkbox", { name: "org/one" }));
    await user.click(edit.getByRole("button", { name: "Create GitHub Pod" }));
    await vi.waitFor(() => expect(removeGitHubConnection).toHaveBeenCalledTimes(1));
    expect(createGitHubPod).toHaveBeenCalledWith(
      expect.objectContaining({ connection: { id: second.id, generation: 1 } }),
    );
    expect(removeGitHubConnection).toHaveBeenCalledExactlyOnceWith(CONNECTION);
    // The save closes the form; the hub refresh it queues is ended by the unmount in afterEach.
    await vi.waitFor(() => {
      expect(screen.queryByRole("form")).not.toBeInTheDocument();
    });
  });

  it("keeps no typed token once the person chooses an existing connection instead", async () => {
    vi.mocked(listGitHubPods).mockResolvedValue([]);
    vi.mocked(listGitHubConnections).mockResolvedValue({ connections: [CONNECTION] });
    vi.mocked(listGitHubRepositories).mockResolvedValue({
      status: "listed",
      repositories: [ONE, TWO, THREE],
    });
    const user = userEvent.setup();
    render(<GitHubPodsPanel />);
    await user.click(await screen.findByRole("button", { name: "Create GitHub Pod" }));
    const edit = within(await screen.findByRole("form", { name: "Create GitHub Pod" }));
    const choice = edit.getByLabelText("GitHub connection");
    await user.selectOptions(choice, "new");
    await user.type(edit.getByLabelText("Access token"), "synthetic-token");
    // The token fields are hidden now; a hidden field must hold no secret.
    await user.selectOptions(choice, CONNECTION.id);
    expect(edit.queryByLabelText("Access token")).not.toBeInTheDocument();
    await user.selectOptions(choice, "new");
    expect(edit.getByLabelText("Access token")).toHaveValue("");
    expect(saveGitHubConnection).not.toHaveBeenCalled();
  });

  it("removes a connection whose check ends after the form was closed", async () => {
    vi.mocked(listGitHubPods).mockResolvedValue([]);
    vi.mocked(listGitHubConnections).mockResolvedValue({ connections: [] });
    vi.mocked(removeGitHubConnection).mockResolvedValue({ ok: true });
    type Saved = Awaited<ReturnType<typeof saveGitHubConnection>>;
    let settle: (result: Saved) => void = () => undefined;
    vi.mocked(saveGitHubConnection).mockReturnValue(
      new Promise<Saved>((resolve) => {
        settle = resolve;
      }),
    );
    const user = userEvent.setup();
    const { unmount } = render(<GitHubPodsPanel />);
    await user.click(await screen.findByRole("button", { name: "Create GitHub Pod" }));
    const edit = within(await screen.findByRole("form", { name: "Create GitHub Pod" }));
    await user.type(edit.getByLabelText("Access token"), "synthetic-token");
    await user.click(edit.getByRole("button", { name: "Verify connection" }));
    unmount();
    expect(removeGitHubConnection).not.toHaveBeenCalled();
    settle({ status: "saved", connection: CONNECTION });
    await vi.waitFor(() =>
      expect(removeGitHubConnection).toHaveBeenCalledExactlyOnceWith(CONNECTION),
    );
  });

  // FU-1220-11.15: the check empties the token field, so Verify stays disabled after a failure.
  it.each([
    ["invalid-or-expired-token", false],
    ["unreachable", true],
    ["sso-authorization-required", true],
  ] as const)("shows a %s failure in the form and keeps the form open", async (reason, again) => {
    vi.mocked(listGitHubPods).mockResolvedValue([]);
    vi.mocked(listGitHubConnections).mockResolvedValue({ connections: [] });
    vi.mocked(saveGitHubConnection).mockResolvedValue({ status: "failed", reason });
    const user = userEvent.setup();
    render(<GitHubPodsPanel />);
    await user.click(await screen.findByRole("button", { name: "Create GitHub Pod" }));
    const edit = within(await screen.findByRole("form", { name: "Create GitHub Pod" }));
    await user.type(edit.getByLabelText("Access token"), "synthetic-token");
    await user.click(edit.getByRole("button", { name: "Verify connection" }));
    const alert = await edit.findByRole("alert");
    expect(alert).toBeVisible();
    expect(alert.textContent.includes("enter the access token again")).toBe(again);
    expect(edit.getByLabelText("Access token")).toHaveValue("");
  });
});

describe.each(["en", "de"] as const)("GitHub Pod lifecycle in %s", (locale) => {
  const labels = LABELS[locale];

  // The row stayed green ("Connected") beside GitHub's own refusal, and offered Use in chat.
  it.each([
    { status: "failed", reason: "invalid-or-expired-token" },
    { status: "failed", reason: "missing-permission", permissions: ["contents"] },
    { status: "failed", reason: "access-forbidden" },
    { status: "failed", reason: "sso-authorization-required" },
  ] as const)("does not call a Pod connected after a refusal: $reason", async (refusal) => {
    vi.mocked(verifyGitHubConnection).mockResolvedValue(refusal);
    const user = userEvent.setup();
    await showPods(locale, { pods: [POD] });
    const card = within(await choose(user, labels.more, labels.verify));
    expect(await card.findByRole("alert")).toBeVisible();
    expect(card.getByTestId("github-pod-state")).toHaveTextContent(labels.refused);
    expect(card.queryByText(labels.refusedHint)).not.toBeInTheDocument();
    expect(card.queryByRole("button", { name: labels.useInChat })).not.toBeInTheDocument();

    // Neither a panel that opens and closes nor a refused new token makes the old one good again.
    vi.mocked(rotateGitHubToken).mockResolvedValue({
      status: "failed",
      reason: "invalid-or-expired-token",
    });
    await user.click(card.getByRole("button", { name: nextName(labels.replace) }));
    expect(card.getByText(labels.refusedHint)).toBeVisible();
    await user.type(card.getByLabelText(labels.newToken), "synthetic-token");
    await user.click(card.getByRole("button", { name: labels.saveToken }));
    expect(await card.findByRole("alert")).toBeVisible();
    expect(card.getByTestId("github-pod-state")).toHaveTextContent(labels.refused);
    await user.click(card.getByRole("button", { name: labels.cancel }));

    // A later check that does not reach GitHub leaves the refusal, and its next step, in place.
    vi.mocked(verifyGitHubConnection).mockResolvedValue({
      status: "failed",
      reason: "unreachable",
    });
    await choose(user, labels.more, labels.verify);
    expect(await card.findByRole("alert")).toBeVisible();
    expect(card.getByText(labels.refusedHint)).toBeVisible();

    // GitHub accepts it again, for example once the person renewed the access there.
    vi.mocked(verifyGitHubConnection).mockResolvedValue({
      status: "saved",
      connection: CONNECTION,
    });
    await choose(user, labels.more, labels.verify);
    expect(await card.findByText(labels.verified)).toBeVisible();
    expect(card.queryByTestId("github-pod-state")).not.toBeInTheDocument();
  });

  it("keeps a Pod connected after a check that did not reach GitHub, or a refused new token", async () => {
    const user = userEvent.setup();
    await showPods(locale, { pods: [POD] });
    vi.mocked(verifyGitHubConnection).mockResolvedValue({
      status: "failed",
      reason: "unreachable",
    });
    const card = within(await choose(user, labels.more, labels.verify));
    expect(await card.findByRole("alert")).toBeVisible();
    expect(card.queryByTestId("github-pod-state")).not.toBeInTheDocument();
    vi.mocked(rotateGitHubToken).mockResolvedValue({
      status: "failed",
      reason: "invalid-or-expired-token",
    });
    await choose(user, labels.more, labels.replace);
    await user.type(card.getByLabelText(labels.newToken), "synthetic-token");
    await user.click(card.getByRole("button", { name: labels.saveToken }));
    expect(await card.findByRole("alert")).toBeVisible();
    expect(card.queryByTestId("github-pod-state")).not.toBeInTheDocument();
  });

  it("shows one visible action and one menu per Pod and retains an accessible Hub", async () => {
    const user = userEvent.setup();
    const { container } = await showPods(locale);
    const cards = await screen.findAllByTestId("github-pod");
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      // The drag handle, one next step, the trash and the menu.
      expect(within(card).getAllByRole("button")).toHaveLength(4);
      expect(within(card).queryByTestId("github-pod-state")).not.toBeInTheDocument();
    }
    expect(screen.getByRole("button", { name: labels.useInChat })).toBeEnabled();
    expect(await menuActions(user, labels.more)).toEqual([
      labels.verify,
      labels.edit,
      labels.replace,
      labels.remove,
      labels.place,
    ]);
    expect(await axe(container)).toHaveNoViolations();
  });

  it.each([
    { renamed: { ...ONE, name: "renamed" }, lookup: false },
    { renamed: { ...ONE, owner: "team" }, lookup: false },
    { renamed: { ...ONE, name: "renamed" }, lookup: true },
  ])("saves a renamed repository $renamed (by name: $lookup)", async ({ renamed, lookup }) => {
    const user = userEvent.setup();
    await showPods(locale);
    vi.mocked(listGitHubRepositories).mockResolvedValue({
      status: "listed",
      repositories: [renamed, TWO],
    });
    await choose(user, labels.more, labels.edit);
    const edit = within(await screen.findByRole("form", { name: labels.edit }));
    const name = `${renamed.owner}/${renamed.name}`;
    const repo = await edit.findByRole("checkbox", { name });
    if (lookup) {
      vi.mocked(findGitHubRepository).mockResolvedValue({ status: "found", repository: renamed });
      const field = locale === "en" ? "Add a repository by name" : "Repository per Name hinzufügen";
      const input = edit.getByRole("textbox", { name: field });
      await user.type(input, name + "{Enter}");
      await vi.waitFor(() => expect(input).toHaveValue(""));
    } else {
      await user.click(repo);
      await user.click(repo);
      await user.selectOptions(edit.getByLabelText(labels.primary), String(ONE.id));
    }
    await user.click(edit.getByRole("button", { name: labels.save }));
    expect(updateGitHubPod).toHaveBeenCalledExactlyOnceWith(POD.id, {
      expectedRevision: POD.revision,
      displayName: POD.displayName,
      connection: POD.connection,
      repositories: expect.arrayContaining([renamed, TWO]),
      defaultRepositoryId: ONE.id,
      templateSource: { kind: "repository" },
    });
  });

  it("renames a Pod without resending the repository selection", async () => {
    const user = userEvent.setup();
    await showPods(locale);
    await choose(user, labels.more, labels.edit);
    const edit = within(await screen.findByRole("form", { name: labels.edit }));
    const name = edit.getByLabelText(labels.name, { exact: true });
    await user.clear(name);
    await user.type(name, "Renamed review");
    await user.click(edit.getByRole("button", { name: labels.save }));
    expect(updateGitHubPod).toHaveBeenCalledExactlyOnceWith(POD.id, {
      expectedRevision: POD.revision,
      displayName: "Renamed review",
    });
  });

  // A refusal is an answer: only a lost answer leaves the outcome open.
  it.each([
    [
      new ApiError("GITHUB_POD_CHANGED", "The GitHub Pod changed.", 409),
      { en: "could not be saved", de: "konnte nicht gespeichert werden" },
    ],
    [new TypeError("Failed to fetch"), { en: "Keiko got no answer", de: "keine Antwort bekommen" }],
  ])("says what a failed save means for the Pod: %s", async (error, text) => {
    const user = userEvent.setup();
    vi.mocked(updateGitHubPod).mockRejectedValueOnce(error);
    await showPods(locale);
    await choose(user, labels.more, labels.edit);
    const edit = within(await screen.findByRole("form", { name: labels.edit }));
    await user.type(edit.getByLabelText(labels.name, { exact: true }), " 2");
    await user.click(edit.getByRole("button", { name: labels.save }));
    expect(await edit.findByRole("alert")).toHaveTextContent(text[locale]);
  });

  it("closes the form once the list shows that a save with a lost answer is stored", async () => {
    const user = userEvent.setup();
    const stored = { ...POD, revision: POD.revision + 1, displayName: "Alpha 2" };
    await showPods(locale);
    vi.mocked(updateGitHubPod).mockImplementationOnce(async () => {
      vi.mocked(listGitHubPods).mockResolvedValue([stored, OTHER]);
      throw new TypeError("Failed to fetch");
    });
    await choose(user, labels.more, labels.edit);
    const edit = within(await screen.findByRole("form", { name: labels.edit }));
    await user.type(edit.getByLabelText(labels.name, { exact: true }), " 2");
    await user.click(edit.getByRole("button", { name: labels.save }));
    await waitFor(() => {
      expect(screen.queryByRole("form", { name: labels.edit })).not.toBeInTheDocument();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("never closes over edits typed after the lost answer", async () => {
    const user = userEvent.setup();
    const stored = { ...POD, revision: POD.revision + 1, displayName: "Alpha 2" };
    await showPods(locale);
    vi.mocked(updateGitHubPod).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await choose(user, labels.more, labels.edit);
    const edit = within(await screen.findByRole("form", { name: labels.edit }));
    const name = edit.getByLabelText(labels.name, { exact: true });
    await user.type(name, " 2");
    await user.click(edit.getByRole("button", { name: labels.save }));
    expect(await edit.findByRole("alert")).toBeInTheDocument();
    await user.type(name, " newer");
    vi.mocked(listGitHubPods).mockResolvedValue([stored, OTHER]);
    act(() => notifyGitHubConnectorsChanged());
    await screen.findByRole("button", { name: labels.more.replace("Alpha", "Alpha 2") });
    await act(() => Promise.resolve());
    expect(name).toBeInTheDocument();
    expect(name).toHaveValue("Alpha 2 newer");
  });

  it("keeps the form and its message while the list still shows the old Pod", async () => {
    const user = userEvent.setup();
    await showPods(locale);
    vi.mocked(updateGitHubPod).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await choose(user, labels.more, labels.edit);
    const edit = within(await screen.findByRole("form", { name: labels.edit }));
    await user.type(edit.getByLabelText(labels.name, { exact: true }), " 2");
    await user.click(edit.getByRole("button", { name: labels.save }));
    expect(await edit.findByRole("alert")).toBeInTheDocument();
    await waitFor(() => expect(listGitHubPods).toHaveBeenCalledTimes(2));
    expect(edit.getByRole("button", { name: labels.save })).toBeEnabled();
  });

  it("persists a changed repository set and an independently chosen default", async () => {
    const user = userEvent.setup();
    await showPods(locale);
    await choose(user, labels.more, labels.edit);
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
    await choose(user, labels.more, labels.edit);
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
      ...SCOPE,
      defaultRepositoryId: TWO.id,
    });
  });

  it("requires a second human action to remove a Pod and keeps a connection another Pod uses", async () => {
    vi.mocked(removeGitHubPod).mockResolvedValue({ ok: true });
    const user = userEvent.setup();
    const { container } = await showPods(locale);
    const card = within(await choose(user, labels.more, labels.remove));
    expect(removeGitHubPod).not.toHaveBeenCalled();
    expect(card.getByRole("alertdialog")).toHaveTextContent(labels.confirm);
    expect(card.getByRole("button", { name: labels.keep })).toHaveFocus();
    expect(await axe(container)).toHaveNoViolations();
    await user.click(card.getByRole("button", { name: labels.remove }));
    expect(removeGitHubPod).toHaveBeenCalledExactlyOnceWith(POD);
    expect(removeGitHubConnection).not.toHaveBeenCalled();
  });

  it("keeps the Pod when the removal is declined", async () => {
    const user = userEvent.setup();
    await showPods(locale);
    const card = within(await choose(user, labels.more, labels.remove));
    await user.click(card.getByRole("button", { name: labels.keep }));
    expect(card.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(removeGitHubPod).not.toHaveBeenCalled();
    // The keyboard focus the closed question held goes back to the card's actions.
    expect(card.getByRole("button", { name: labels.more })).toHaveFocus();
  });

  it("hands the focus of a removed Pod to the card that takes its place", async () => {
    vi.mocked(removeGitHubPod).mockResolvedValue({ ok: true });
    const user = userEvent.setup();
    await showPods(locale);
    const card = within(await choose(user, labels.more, labels.remove));
    card.getByRole("button", { name: labels.remove }).focus();
    // The server's list no longer holds the Pod once it is removed.
    vi.mocked(listGitHubPods).mockResolvedValue([OTHER]);
    await user.keyboard("{Enter}");
    await vi.waitFor(() => {
      expect(screen.getAllByTestId("github-pod")).toHaveLength(1);
    });
    const [left] = screen.getAllByTestId("github-pod");
    await vi.waitFor(() => {
      const actions = labels.more.replace(POD.displayName, OTHER.displayName);
      expect(within(left as HTMLElement).getByRole("button", { name: actions })).toHaveFocus();
    });
  });

  it("hands the focus on when the neighbouring card is busy and its actions take none", async () => {
    vi.mocked(removeGitHubPod).mockResolvedValue({ ok: true });
    // The check of the other card never ends, so its actions stay disabled.
    vi.mocked(verifyGitHubConnection).mockReturnValue(new Promise(() => undefined));
    const user = userEvent.setup();
    await showPods(locale);
    const [, neighbour] = await screen.findAllByTestId("github-pod");
    const actions = labels.more.replace(POD.displayName, OTHER.displayName);
    await user.click(within(neighbour as HTMLElement).getByRole("button", { name: actions }));
    await user.click(screen.getByRole("menuitem", { name: labels.verify }));
    expect(within(neighbour as HTMLElement).getByRole("button", { name: actions })).toBeDisabled();
    const card = within(await choose(user, labels.more, labels.remove));
    card.getByRole("button", { name: labels.remove }).focus();
    vi.mocked(listGitHubPods).mockResolvedValue([OTHER]);
    await user.keyboard("{Enter}");
    await vi.waitFor(() => {
      expect(screen.getAllByTestId("github-pod")).toHaveLength(1);
    });
    // The only other card cannot take the focus, so it goes to Create and not to the page.
    await vi.waitFor(() => {
      expect(screen.getByRole("button", { name: labels.create })).toHaveFocus();
    });
  });

  it("hands the focus to Create when the last Pod is removed", async () => {
    vi.mocked(removeGitHubPod).mockResolvedValue({ ok: true });
    const user = userEvent.setup();
    await showPods(locale, { pods: [POD] });
    const card = within(await choose(user, labels.more, labels.remove));
    card.getByRole("button", { name: labels.remove }).focus();
    vi.mocked(listGitHubPods).mockResolvedValue([]);
    await user.keyboard("{Enter}");
    await vi.waitFor(() => {
      expect(screen.queryAllByTestId("github-pod")).toHaveLength(0);
    });
    await vi.waitFor(() => {
      expect(screen.getByRole("button", { name: labels.create })).toHaveFocus();
    });
  });

  it("leaves the focus alone when a Pod the person is not on disappears", async () => {
    await showPods(locale);
    await screen.findAllByTestId("github-pod");
    // The person is on Create; another window removes a Pod.
    const create = screen.getByRole("button", { name: labels.create });
    create.focus();
    vi.mocked(listGitHubPods).mockResolvedValue([OTHER]);
    await act(async () => {
      window.dispatchEvent(new Event("keiko:github-connectors-changed"));
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(screen.getAllByTestId("github-pod")).toHaveLength(1);
    });
    expect(create).toHaveFocus();
  });

  it("leaves the stored token to the server when the last Pod is removed", async () => {
    vi.mocked(removeGitHubPod).mockResolvedValue({ ok: true });
    const user = userEvent.setup();
    await showPods(locale, { pods: [POD] });
    const card = within(await choose(user, labels.more, labels.remove));
    await user.click(card.getByRole("button", { name: labels.remove }));
    await vi.waitFor(() => expect(removeGitHubPod).toHaveBeenCalledExactlyOnceWith(POD));
    expect(removeGitHubConnection).not.toHaveBeenCalled();
  });

  it("announces a failed removal accessibly and leaves the Pod available for retry", async () => {
    vi.mocked(removeGitHubPod)
      .mockRejectedValueOnce(new Error("Synthetic Pod delete failure"))
      .mockResolvedValueOnce({ ok: true });
    const user = userEvent.setup();
    const { container } = await showPods(locale);
    const card = within(await choose(user, labels.more, labels.remove));
    await user.click(card.getByRole("button", { name: labels.remove }));
    expect(await card.findByRole("alert")).toHaveTextContent(labels.failed);
    expect(await axe(container)).toHaveNoViolations();
    const retry = card.getByRole("button", { name: labels.remove });
    expect(retry).toBeEnabled();
    await user.click(retry);
    expect(removeGitHubPod).toHaveBeenNthCalledWith(2, POD);
  });

  it("checks the connection from the card and shows the result", async () => {
    vi.mocked(verifyGitHubConnection).mockResolvedValue({
      status: "saved",
      connection: CONNECTION,
    });
    const user = userEvent.setup();
    await showPods(locale);
    const card = within(await choose(user, labels.more, labels.verify));
    expect(await card.findByText(labels.verified)).toBeVisible();
    // Beside other Pods the announcement has to say which one is connected.
    expect(card.getByTestId("github-pod-verified")).toHaveTextContent(`Alpha: ${labels.verified}`);
    expect(verifyGitHubConnection).toHaveBeenCalledExactlyOnceWith(CONNECTION);
    expect(updateGitHubPod).not.toHaveBeenCalled();
  });

  it("shows why a connection check failed", async () => {
    vi.mocked(verifyGitHubConnection).mockResolvedValue({
      status: "failed",
      reason: "invalid-or-expired-token",
    });
    const user = userEvent.setup();
    await showPods(locale);
    const card = within(await choose(user, labels.more, labels.verify));
    expect(await card.findByRole("alert")).toBeVisible();
    expect(card.queryByText(labels.verified)).not.toBeInTheDocument();
  });

  /** Opens the token form of the Alpha card, enters a token and saves it. */
  async function replaceTokenOnCard(user: User): Promise<ReturnType<typeof within>> {
    const card = within(await choose(user, labels.more, labels.replace));
    await user.type(card.getByLabelText(labels.newToken), "synthetic-new-token");
    await user.click(card.getByRole("button", { name: labels.saveToken }));
    return card;
  }

  const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
  const OPERATION = "0c6f2b8e-4a1d-4e5f-9b7c-2d3e4f5a6b7c";
  type Settled = Extract<Rotation, { moved: number }>;
  const finished = (
    moved: number,
    total: number,
    rest: Partial<Pick<Settled, "refusal" | "unusedConnectionKept">> = {},
  ): Rotation => ({ status: "finished", moved, total, unusedConnectionKept: false, ...rest });
  const LIMITED = { status: "failed", reason: "secondary-rate-limit" } as const;
  const paused = (moved: number, total: number): Rotation => ({
    status: "paused",
    moved,
    total,
    refusal: LIMITED,
    unusedConnectionKept: false,
  });

  it("replaces the token in one server step and shows the result", async () => {
    vi.mocked(rotateGitHubToken).mockResolvedValue(finished(2, 2));
    const user = userEvent.setup();
    const { container } = await showPods(locale);
    const card = within(await choose(user, labels.more, labels.replace));
    expect(card.getByText(labels.account, { exact: false })).toBeVisible();
    expect(await axe(container)).toHaveNoViolations();
    const token = card.getByLabelText(labels.newToken);
    expect(token).toHaveFocus();
    expect(card.getByRole("button", { name: labels.saveToken })).toBeDisabled();
    await user.type(token, "synthetic-new-token");
    await user.click(card.getByRole("button", { name: labels.saveToken }));
    expect(await card.findByText(labels.verified)).toBeVisible();
    // The server owns every step: the page stores no token, moves no Pod and deletes nothing.
    expect(rotateGitHubToken).toHaveBeenCalledExactlyOnceWith(
      CONNECTION,
      "synthetic-new-token",
      expect.stringMatching(UUID),
    );
    expect(saveGitHubConnection).not.toHaveBeenCalled();
    expect(updateGitHubPod).not.toHaveBeenCalled();
    expect(removeGitHubConnection).not.toHaveBeenCalled();
    expect(card.queryByLabelText(labels.newToken)).not.toBeInTheDocument();
    // The form is gone once the work has ended; the focus it held is back on the card's actions.
    await vi.waitFor(() => {
      expect(card.getByRole("button", { name: labels.more })).toHaveFocus();
    });
  });

  it("keeps the token form open when GitHub refuses the new token", async () => {
    vi.mocked(rotateGitHubToken).mockResolvedValue({
      status: "failed",
      reason: "invalid-or-expired-token",
    });
    const user = userEvent.setup();
    await showPods(locale);
    const card = await replaceTokenOnCard(user);
    expect(await card.findByRole("alert")).toBeVisible();
    expect(card.getByLabelText(labels.newToken)).toHaveValue("");
    expect(card.queryByText(labels.verified)).not.toBeInTheDocument();
  });

  it("says how many Pods the new token serves when it cannot serve all of them", async () => {
    vi.mocked(rotateGitHubToken).mockResolvedValue(
      finished(1, 2, { refusal: { status: "failed", reason: "repository-unavailable" } }),
    );
    const user = userEvent.setup();
    await showPods(locale);
    const card = await replaceTokenOnCard(user);
    expect(await card.findByRole("alert")).toHaveTextContent(labels.partly);
    expect(card.queryByText(labels.verified)).not.toBeInTheDocument();
  });

  it("says that nothing was replaced when no Pod uses the connection any more", async () => {
    vi.mocked(rotateGitHubToken).mockResolvedValue(finished(0, 0));
    const user = userEvent.setup();
    await showPods(locale);
    const card = await replaceTokenOnCard(user);
    expect(await card.findByRole("alert")).toHaveTextContent(labels.notReplaced);
    expect(card.queryByText(labels.verified)).not.toBeInTheDocument();
  });

  it("tells the person when the previous token could not be deleted after the replacement", async () => {
    vi.mocked(rotateGitHubToken).mockResolvedValue(finished(2, 2, { unusedConnectionKept: true }));
    const user = userEvent.setup();
    await showPods(locale);
    const card = await replaceTokenOnCard(user);
    expect(await card.findByRole("alert")).toHaveTextContent(labels.unusedKept);
    // Success is not claimed while a stored token is left that no card shows.
    expect(card.queryByText(labels.verified)).not.toBeInTheDocument();
  });

  it("says that the new token is still stored when no Pod took it and it could not be deleted", async () => {
    vi.mocked(rotateGitHubToken).mockResolvedValue(finished(0, 2, { unusedConnectionKept: true }));
    const user = userEvent.setup();
    await showPods(locale);
    const card = await replaceTokenOnCard(user);
    // Both outcomes are said: the replacement failed, and the stored new token is still there.
    expect(await card.findByRole("alert")).toHaveTextContent(
      `${labels.failed} ${labels.candidateKept}`,
    );
    expect(card.queryByText(labels.verified)).not.toBeInTheDocument();
  });

  it("says only why the replacement failed when the unused new token was deleted again", async () => {
    vi.mocked(rotateGitHubToken).mockResolvedValue(finished(0, 2));
    const user = userEvent.setup();
    await showPods(locale);
    const card = await replaceTokenOnCard(user);
    const alert = await card.findByRole("alert");
    expect(alert).toHaveTextContent(labels.failed);
    expect(alert).not.toHaveTextContent(labels.candidateKept);
  });

  it("sends the same attempt again after a lost reply, so no second token is stored", async () => {
    vi.mocked(rotateGitHubToken)
      .mockRejectedValueOnce(new Error("Synthetic lost reply"))
      .mockResolvedValueOnce(finished(2, 2));
    const user = userEvent.setup();
    await showPods(locale);
    const card = await replaceTokenOnCard(user);
    expect(await card.findByRole("alert")).toHaveTextContent(labels.failed);
    // The form is still open: the person sends the token once more.
    await user.type(card.getByLabelText(labels.newToken), "synthetic-new-token");
    await user.click(card.getByRole("button", { name: labels.saveToken }));
    expect(await card.findByText(labels.verified)).toBeVisible();
    const keys = vi.mocked(rotateGitHubToken).mock.calls.map(([, , key]) => key);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(UUID);
    // One attempt, named by one key: the server resumes it instead of starting a second one.
    expect(keys[1]).toBe(keys[0]);
  });

  it("names a new attempt when another token is sent after a lost reply", async () => {
    vi.mocked(rotateGitHubToken)
      .mockRejectedValueOnce(new Error("Synthetic lost reply"))
      .mockResolvedValueOnce(finished(2, 2));
    const user = userEvent.setup();
    await showPods(locale);
    const card = await replaceTokenOnCard(user);
    expect(await card.findByRole("alert")).toHaveTextContent(labels.failed);
    // The form is still open, and the person now enters a different token.
    await user.type(card.getByLabelText(labels.newToken), "synthetic-other-token");
    await user.click(card.getByRole("button", { name: labels.saveToken }));
    expect(await card.findByText(labels.verified)).toBeVisible();
    const calls = vi.mocked(rotateGitHubToken).mock.calls;
    expect(calls.map(([, token]) => token)).toEqual([
      "synthetic-new-token",
      "synthetic-other-token",
    ]);
    // The outcome of the first token's attempt must not be answered for the second token.
    expect(calls[1]?.[2]).toMatch(UUID);
    expect(calls[1]?.[2]).not.toBe(calls[0]?.[2]);
  });

  it("leaves a paused replacement to Continue and names a new attempt for a token sent again", async () => {
    vi.mocked(rotateGitHubToken)
      .mockResolvedValueOnce(paused(1, 2))
      .mockResolvedValueOnce(finished(2, 2));
    const user = userEvent.setup();
    await showPods(locale);
    const first = await replaceTokenOnCard(user);
    expect(await first.findByRole("alert")).toHaveTextContent(labels.paused);
    // The form closed. The person opens it again and enters the same token.
    const second = await replaceTokenOnCard(user);
    expect(await second.findByText(labels.verified)).toBeVisible();
    const [one, two] = vi.mocked(rotateGitHubToken).mock.calls.map(([, , key]) => key);
    // The paused attempt goes on through the operation the server reports, never through a key
    // this page kept: a key of it would be refused for a later replacement.
    expect(two).toMatch(UUID);
    expect(two).not.toBe(one);
  });

  it("names a new attempt for a later replacement, also with the same token text", async () => {
    vi.mocked(rotateGitHubToken).mockResolvedValue(finished(2, 2));
    const user = userEvent.setup();
    await showPods(locale);
    const first = await replaceTokenOnCard(user);
    expect(await first.findByText(labels.verified)).toBeVisible();
    const second = await replaceTokenOnCard(user);
    await vi.waitFor(() => expect(rotateGitHubToken).toHaveBeenCalledTimes(2));
    expect(await second.findByText(labels.verified)).toBeVisible();
    const [one, two] = vi.mocked(rotateGitHubToken).mock.calls.map(([, , key]) => key);
    // The first attempt is finished; its key is not spent on the connection that replaced it.
    expect(two).toMatch(UUID);
    expect(two).not.toBe(one);
  });

  it("refuses a token of another GitHub account and keeps the form open", async () => {
    vi.mocked(rotateGitHubToken).mockResolvedValue({
      status: "refused",
      reason: "different-account",
    });
    const user = userEvent.setup();
    await showPods(locale);
    const card = await replaceTokenOnCard(user);
    expect(await card.findByRole("alert")).toHaveTextContent(labels.otherAccount);
    // Nothing was changed, and another token can be entered at once.
    expect(card.getByLabelText(labels.newToken)).toHaveValue("");
    expect(card.queryByText(labels.verified)).not.toBeInTheDocument();
  });

  it("never sends one connection's retry key for another connection with the same token", async () => {
    const second = { ...CONNECTION, id: "github:5d0e1a42-8f2b-4c11-9d6e-3a7b2c1f0e99" };
    const beta = { ...OTHER, connection: { id: second.id, generation: second.generation } };
    vi.mocked(rotateGitHubToken)
      .mockRejectedValueOnce(new Error("Synthetic lost reply"))
      .mockResolvedValueOnce(finished(1, 1));
    const user = userEvent.setup();
    await showPods(locale, { pods: [POD, beta], connections: [CONNECTION, second] });
    const first = await replaceTokenOnCard(user);
    expect(await first.findByRole("alert")).toHaveTextContent(labels.failed);
    // The same token is valid for another connection: its card starts an attempt of its own.
    const [, other] = screen.getAllByTestId("github-pod");
    const card = within(other as HTMLElement);
    const actions = labels.more.replace(POD.displayName, OTHER.displayName);
    await user.click(card.getByRole("button", { name: actions }));
    await user.click(screen.getByRole("menuitem", { name: labels.replace }));
    await user.type(card.getByLabelText(labels.newToken), "synthetic-new-token");
    await user.click(card.getByRole("button", { name: labels.saveToken }));
    await vi.waitFor(() => expect(rotateGitHubToken).toHaveBeenCalledTimes(2));
    const calls = vi.mocked(rotateGitHubToken).mock.calls;
    expect(calls.map(([identity]) => identity.id)).toEqual([CONNECTION.id, second.id]);
    expect(calls[1]?.[2]).toMatch(UUID);
    expect(calls[1]?.[2]).not.toBe(calls[0]?.[2]);
  });

  it("names a new attempt once the connection changed after a lost reply", async () => {
    const changed = { ...CONNECTION, generation: 2, accountLogin: "synthetic-github-next" };
    const moved = { ...POD, connection: { id: CONNECTION.id, generation: 2 } };
    vi.mocked(rotateGitHubToken)
      .mockRejectedValueOnce(new Error("Synthetic lost reply"))
      .mockResolvedValueOnce(finished(2, 2));
    const user = userEvent.setup();
    await showPods(locale);
    await screen.findAllByTestId("github-pod");
    // Meanwhile another token is saved under the connection: the next listing has a new generation.
    vi.mocked(listGitHubPods).mockResolvedValue([
      moved,
      { ...OTHER, connection: moved.connection },
    ]);
    vi.mocked(listGitHubConnections).mockResolvedValue({ connections: [changed] });
    const card = await replaceTokenOnCard(user);
    expect(await card.findByRole("alert")).toHaveTextContent(labels.failed);
    expect(await card.findByText(/synthetic-github-next/u)).toBeVisible();
    await user.type(card.getByLabelText(labels.newToken), "synthetic-new-token");
    await user.click(card.getByRole("button", { name: labels.saveToken }));
    await vi.waitFor(() => expect(rotateGitHubToken).toHaveBeenCalledTimes(2));
    const calls = vi.mocked(rotateGitHubToken).mock.calls;
    expect(calls[1]?.[0]).toMatchObject({ id: CONNECTION.id, generation: 2 });
    // The kept key named an attempt for the earlier generation; this is another one.
    expect(calls[1]?.[2]).not.toBe(calls[0]?.[2]);
  });

  it("names a new attempt once the server refused the one a key named", async () => {
    vi.mocked(rotateGitHubToken)
      .mockRejectedValueOnce(new ApiError("GITHUB_POD_CHANGED", "The GitHub Pod changed.", 409))
      .mockResolvedValueOnce(finished(2, 2));
    const user = userEvent.setup();
    await showPods(locale);
    const card = await replaceTokenOnCard(user);
    expect(await card.findByRole("alert")).toHaveTextContent(labels.failed);
    await user.type(card.getByLabelText(labels.newToken), "synthetic-new-token");
    await user.click(card.getByRole("button", { name: labels.saveToken }));
    expect(await card.findByText(labels.verified)).toBeVisible();
    const [one, two] = vi.mocked(rotateGitHubToken).mock.calls.map(([, , key]) => key);
    // A refused key would be refused again; the same token gets a fresh attempt.
    expect(two).not.toBe(one);
  });

  it("says that GitHub's request limit paused the replacement and how to go on", async () => {
    vi.mocked(rotateGitHubToken).mockResolvedValue(paused(1, 2));
    const user = userEvent.setup();
    await showPods(locale);
    const card = await replaceTokenOnCard(user);
    const alert = await card.findByRole("alert");
    expect(alert).toHaveTextContent(labels.paused);
    // Not the wording for a Pod the token cannot serve: nothing is wrong with the token.
    expect(alert).not.toHaveTextContent(labels.partly);
    expect(card.queryByText(labels.verified)).not.toBeInTheDocument();
  });

  it("starts a new attempt after a replacement that finished with Pods left behind", async () => {
    vi.mocked(rotateGitHubToken)
      .mockResolvedValueOnce(
        finished(1, 2, { refusal: { status: "failed", reason: "repository-unavailable" } }),
      )
      .mockResolvedValueOnce(finished(1, 1));
    const user = userEvent.setup();
    await showPods(locale);
    const first = await replaceTokenOnCard(user);
    expect(await first.findByRole("alert")).toHaveTextContent(labels.partly);
    await replaceTokenOnCard(user);
    await vi.waitFor(() => expect(rotateGitHubToken).toHaveBeenCalledTimes(2));
    const [one, two] = vi.mocked(rotateGitHubToken).mock.calls.map(([, , key]) => key);
    // A finished attempt is answered as it ended; the Pods left need an attempt of their own.
    expect(two).toMatch(UUID);
    expect(two).not.toBe(one);
  });

  it("goes on with a paused replacement from the card, without asking for the token", async () => {
    const rotation = { moved: 1, total: 2, operation: OPERATION };
    vi.mocked(resumeGitHubTokenRotation).mockResolvedValue(finished(2, 2));
    const user = userEvent.setup();
    const { container } = await showPods(locale, {
      pods: [
        { ...POD, rotation },
        { ...OTHER, rotation },
      ],
    });
    const [alpha] = await screen.findAllByTestId("github-pod");
    const card = within(alpha as HTMLElement);
    // Every Pod of the replacement says how far it got and offers to go on.
    expect(card.getByText(labels.pausedHint)).toBeVisible();
    expect(await axe(container)).toHaveNoViolations();
    // A replacement that already moved Pods is continued, not started again.
    expect(await menuActions(user, labels.more)).not.toContain(labels.replace);
    // The list answers without the paused replacement once it finished.
    vi.mocked(listGitHubPods).mockResolvedValue([POD, OTHER]);
    await user.click(card.getByRole("button", { name: nextName(labels.resume) }));
    expect(await card.findByText(labels.verified)).toBeVisible();
    // The card names the operation it shows, so it cannot act on a later replacement.
    expect(resumeGitHubTokenRotation).toHaveBeenCalledExactlyOnceWith(CONNECTION, OPERATION);
    expect(rotateGitHubToken).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(
        screen.queryByRole("button", { name: nextName(labels.resume) }),
      ).not.toBeInTheDocument();
    });
  });

  it("says that the replacement is still paused when going on was stopped again", async () => {
    const rotation = { moved: 1, total: 2, operation: OPERATION };
    vi.mocked(resumeGitHubTokenRotation).mockResolvedValue(paused(1, 2));
    const user = userEvent.setup();
    await showPods(locale, {
      pods: [
        { ...POD, rotation },
        { ...OTHER, rotation },
      ],
    });
    const [alpha] = await screen.findAllByTestId("github-pod");
    const card = within(alpha as HTMLElement);
    await user.click(card.getByRole("button", { name: nextName(labels.resume) }));
    const alert = await card.findByRole("alert");
    expect(alert).toHaveTextContent(labels.paused);
    // The card says it once: the notice of the answer, not the hint of the list as well.
    expect(card.queryByText(labels.pausedHint)).not.toBeInTheDocument();
  });

  it("ends a paused replacement from the menu and keeps the rest on the previous token", async () => {
    const rotation = { moved: 1, total: 2, operation: OPERATION };
    vi.mocked(endGitHubTokenRotation).mockResolvedValue(
      finished(1, 2, { refusal: { status: "failed", reason: "primary-rate-limit" } }),
    );
    const user = userEvent.setup();
    await showPods(locale, {
      pods: [
        { ...POD, rotation },
        { ...OTHER, rotation },
      ],
    });
    const [alpha] = await screen.findAllByTestId("github-pod");
    const card = within(alpha as HTMLElement);
    vi.mocked(listGitHubPods).mockResolvedValue([POD, OTHER]);
    await choose(user, labels.more, labels.end);
    // The count the server reports, as for any replacement that left Pods on the previous token.
    expect(await card.findByRole("alert")).toHaveTextContent(labels.partly);
    expect(endGitHubTokenRotation).toHaveBeenCalledExactlyOnceWith(CONNECTION, OPERATION);
    expect(resumeGitHubTokenRotation).not.toHaveBeenCalled();
    expect(rotateGitHubToken).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(
        screen.queryByRole("button", { name: nextName(labels.resume) }),
      ).not.toBeInTheDocument();
    });
  });

  it("names GitHub's reset time in the language Keiko is shown in, not the browser's", async () => {
    const resetAt = 1_900_000_000;
    const rotation = { moved: 1, total: 2, operation: OPERATION };
    vi.mocked(resumeGitHubTokenRotation).mockResolvedValue({
      status: "paused",
      moved: 1,
      total: 2,
      refusal: { status: "failed", reason: "primary-rate-limit", resetAt },
      unusedConnectionKept: false,
    });
    const user = userEvent.setup();
    await showPods(locale, {
      pods: [
        { ...POD, rotation },
        { ...OTHER, rotation },
      ],
    });
    const [alpha] = await screen.findAllByTestId("github-pod");
    const card = within(alpha as HTMLElement);
    await user.click(card.getByRole("button", { name: nextName(labels.resume) }));
    expect(await card.findByRole("alert")).toHaveTextContent(
      formatGitHubResetTime(resetAt, locale),
    );
  });

  it("offers to end only a replacement that already moved Pods", async () => {
    const rotation = { moved: 0, total: 2, operation: OPERATION };
    const user = userEvent.setup();
    await showPods(locale, {
      pods: [
        { ...POD, rotation },
        { ...OTHER, rotation },
      ],
    });
    // One that moved none is replaced by a new attempt, so the menu offers that instead.
    const actions = await menuActions(user, labels.more);
    expect(actions).toContain(labels.replace);
    expect(actions).not.toContain(labels.end);
  });

  it("says in the open form that the connections failed only while they are not being read", async () => {
    const user = userEvent.setup();
    await showPods(locale, { connectionsFail: true });
    await choose(user, labels.more, labels.edit);
    const form = await screen.findByRole("form", { name: labels.edit });
    expect(await within(form).findByRole("alert")).toHaveTextContent(labels.connectionsFailed);
    vi.mocked(listGitHubConnections).mockReturnValue(deferred<never>().promise);
    act(() => window.dispatchEvent(new Event("focus")));
    expect(within(form).queryByRole("alert")).toBeNull();
  });

  it("lets a Pod be renamed while the connections cannot be read", async () => {
    const user = userEvent.setup();
    // The connection list cannot be read, for example while the store is busy; the Pods can.
    await showPods(locale, { connectionsFail: true });
    await choose(user, labels.more, labels.edit);
    const form = within(await screen.findByRole("form", { name: labels.edit }));
    const name = form.getByLabelText(labels.name, { exact: true });
    await user.clear(name);
    await user.type(name, "Renamed Alpha");
    // No token is asked for: the Pod keeps the connection it has.
    expect(form.queryByLabelText("Access token")).not.toBeInTheDocument();
    await user.click(form.getByRole("button", { name: labels.save }));
    await vi.waitFor(() => expect(updateGitHubPod).toHaveBeenCalledTimes(1));
    expect(updateGitHubPod).toHaveBeenCalledWith(POD.id, {
      expectedRevision: POD.revision,
      displayName: "Renamed Alpha",
    });
  });

  it.each([
    ["the window regains the focus", "focus"],
    ["a connector changed", GITHUB_CONNECTORS_CHANGED_EVENT],
  ])("refreshes a shown list quietly when %s", async (_when, event) => {
    await showPods(locale);
    expect(await screen.findAllByTestId("github-pod")).toHaveLength(2);
    type Listed = Awaited<ReturnType<typeof listGitHubPods>>;
    let settle: (pods: Listed) => void = () => undefined;
    vi.mocked(listGitHubPods).mockReturnValue(
      new Promise<Listed>((resolve) => {
        settle = resolve;
      }),
    );
    await act(async () => {
      window.dispatchEvent(new Event(event));
      await Promise.resolve();
    });
    // The cards stay in place while the refresh is under way: no loading text moves them.
    expect(screen.getAllByTestId("github-pod")).toHaveLength(2);
    expect(screen.queryByText(locale === "de" ? "Wird geladen …" : "Loading…")).toBeNull();
    await act(async () => {
      settle([POD]);
      await Promise.resolve();
    });
    expect(await screen.findAllByTestId("github-pod")).toHaveLength(1);
  });

  it("offers one repair action for a Pod whose connection changed", async () => {
    const renewed = { ...CONNECTION, generation: 2 };
    const stale = { ...POD, connectionCurrent: false };
    const user = userEvent.setup();
    await showPods(locale, { pods: [stale], connections: [renewed] });
    const card = within((await screen.findAllByTestId("github-pod"))[0] as HTMLElement);
    expect(card.getByTestId("github-pod-state")).toHaveTextContent(labels.updateChip);
    // A Pod that needs repair cannot be placed on the canvas: the menu does not offer it.
    expect(await menuActions(user, labels.more)).not.toContain(labels.place);
    await user.click(card.getByRole("button", { name: nextName(labels.update) }));
    expect(updateGitHubPod).toHaveBeenCalledExactlyOnceWith(POD.id, {
      expectedRevision: POD.revision,
      connection: { id: CONNECTION.id, generation: 2 },
      ...SCOPE,
    });
  });

  it("sends a Pod whose connection was removed to its editor", async () => {
    const user = userEvent.setup();
    await showPods(locale, { pods: [{ ...POD, connectionCurrent: false }], connections: [] });
    const card = within((await screen.findAllByTestId("github-pod"))[0] as HTMLElement);
    await waitFor(() => {
      expect(card.getByTestId("github-pod-state")).toHaveTextContent(labels.missing);
    });
    expect(await menuActions(user, labels.more)).toEqual([labels.remove]);
    await user.click(card.getByRole("button", { name: nextName(labels.edit) }));
    expect(await screen.findByRole("form", { name: labels.edit })).toBeVisible();
  });

  it("asks for a new token once the stored one has expired", async () => {
    // The server's shape for this state: the token has an end date in the past and the Pod's
    // connection is reported as no longer current.
    const expired = { ...CONNECTION, expiresAt: "2000-01-01T00:00:00.000Z" };
    const user = userEvent.setup();
    await showPods(locale, {
      pods: [{ ...POD, connectionCurrent: false }],
      connections: [expired],
    });
    const card = within((await screen.findAllByTestId("github-pod"))[0] as HTMLElement);
    await waitFor(() => {
      expect(card.getByTestId("github-pod-state")).toHaveTextContent(labels.expired);
    });
    expect(card.queryByRole("button", { name: nextName(labels.update) })).not.toBeInTheDocument();
    await user.click(card.getByRole("button", { name: nextName(labels.replace) }));
    expect(card.getByLabelText(labels.newToken)).toHaveFocus();
    expect(updateGitHubPod).not.toHaveBeenCalled();
  });

  it("names the day a token ends in the language Keiko is shown in", async () => {
    // Noon in the zone the test runs in: the day shown is the 6th wherever that is.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 3, 12) });
    try {
      const soon = { ...CONNECTION, expiresAt: new Date(2026, 11, 6, 12).toISOString() };
      await showPods(locale, { connections: [soon] });
      const [card] = await screen.findAllByTestId("github-pod");
      const line =
        locale === "de" ? "Token läuft am 06.12.2026 ab" : "Token expires on Dec 6, 2026";
      await vi.waitFor(() => {
        expect(card).toHaveTextContent(line);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("turns to Replace token when the shown token ends while the card stays open", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const soon = { ...CONNECTION, expiresAt: new Date(Date.now() + 60_000).toISOString() };
      await showPods(locale, { connections: [soon] });
      const card = within((await screen.findAllByTestId("github-pod"))[0] as HTMLElement);
      expect(card.queryByTestId("github-pod-state")).not.toBeInTheDocument();
      // The token ends, and the server then reports the connection as no longer current.
      vi.mocked(listGitHubPods).mockResolvedValue([
        { ...POD, connectionCurrent: false },
        { ...OTHER, connectionCurrent: false },
      ]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(61_000);
        window.dispatchEvent(new Event("keiko:github-connectors-changed"));
        await vi.advanceTimersByTimeAsync(10);
      });
      await waitFor(() => {
        expect(card.getByTestId("github-pod-state")).toHaveTextContent(labels.expired);
      });
      expect(card.getByRole("button", { name: nextName(labels.replace) })).toBeVisible();
      expect(card.queryByRole("button", { name: nextName(labels.update) })).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows an expiry that arrives already passed with a refreshed connection", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      // The card mounts while the token's end is unknown, and its clock stays at that moment.
      await showPods(locale);
      const card = within((await screen.findAllByTestId("github-pod"))[0] as HTMLElement);
      expect(card.queryByTestId("github-pod-state")).not.toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      // The refreshed connection names an end after the mount and before the present.
      const ended = { ...CONNECTION, expiresAt: new Date(Date.now() - 30_000).toISOString() };
      vi.mocked(listGitHubConnections).mockResolvedValue({ connections: [ended] });
      vi.mocked(listGitHubPods).mockResolvedValue([
        { ...POD, connectionCurrent: false },
        { ...OTHER, connectionCurrent: false },
      ]);
      await act(async () => {
        window.dispatchEvent(new Event("keiko:github-connectors-changed"));
        await vi.advanceTimersByTimeAsync(10);
      });
      await vi.waitFor(() => {
        expect(card.getByTestId("github-pod-state")).toHaveTextContent(labels.expired);
      });
      expect(card.queryByRole("button", { name: nextName(labels.update) })).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  // The overview always passes `createRequest`; it hides an empty group, never one being read again.
  it.each([
    ["the Pods", true, false],
    ["the connections", false, true],
    ["both lists", true, true],
  ])("keeps Retry in place, inert, while %s are read again", async (_what, pods, connections) => {
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    localStorage.setItem(I18N_STORAGE_KEY, locale);
    const lost = new Error("Synthetic listing failure");
    vi.mocked(listGitHubPods).mockResolvedValue([]);
    vi.mocked(listGitHubConnections).mockResolvedValue({ connections: [] });
    if (pods) vi.mocked(listGitHubPods).mockRejectedValueOnce(lost);
    if (connections) vi.mocked(listGitHubConnections).mockRejectedValueOnce(lost);
    render(
      <I18nProvider>
        <GitHubPodsPanel createRequest={0} />
      </I18nProvider>,
    );
    expect(await screen.findByRole("alert")).toBeVisible();
    const failPods = deferred<undefined>();
    const settleConnections = deferred<Awaited<ReturnType<typeof listGitHubConnections>>>();
    vi.mocked(listGitHubPods).mockReturnValueOnce(
      failPods.promise.then(() => Promise.reject(lost)),
    );
    vi.mocked(listGitHubConnections).mockReturnValueOnce(settleConnections.promise);
    const calls = vi.mocked(listGitHubPods).mock.calls.length;
    const retry = screen.getByRole("button", { name: labels.retry });
    const live = screen.getByRole("status");
    expect(live).toBeEmptyDOMElement();
    retry.focus();
    const user = userEvent.setup();
    await user.keyboard("[Enter]");
    const expectWaiting = (): void => {
      expect(screen.getByRole("status")).toBe(live);
      expect(retry).toHaveFocus();
      expect(retry).toHaveAttribute("aria-disabled", "true");
      expect(screen.getByRole("status")).toHaveTextContent(
        locale === "de" ? "Wird geladen …" : "Loading…",
      );
      expect(screen.queryByRole("alert")).toBeNull();
    };
    expectWaiting();
    await user.keyboard("[Enter]");
    expect(listGitHubPods).toHaveBeenCalledTimes(calls + 1);
    await act(async () => failPods.resolve(undefined));
    expectWaiting();
    await act(async () => settleConnections.resolve({ connections: [CONNECTION] }));
    expect(screen.getByRole("alert")).toHaveTextContent(labels.loadFailed);
    expect(retry).toHaveFocus();
    expect(retry).not.toHaveAttribute("aria-disabled");
    vi.mocked(listGitHubPods).mockResolvedValueOnce([POD]);
    await user.keyboard("[Enter]");
    await waitFor(() => expect(retry).not.toBeInTheDocument());
    expect(screen.getByRole("region", { name: "GitHub" })).toHaveFocus();
  });

  it.each(["pods", "connections", "both"])(
    "leaves a failed read for Retry when focus returns (%s)",
    async (failed) => {
      const failure = new Error("Synthetic listing failure");
      vi.mocked(listGitHubPods).mockResolvedValue([]);
      vi.mocked(listGitHubConnections).mockResolvedValue({ connections: [] });
      if (failed !== "connections") vi.mocked(listGitHubPods).mockRejectedValue(failure);
      if (failed !== "pods") vi.mocked(listGitHubConnections).mockRejectedValue(failure);
      render(
        <I18nProvider>
          <GitHubPodsPanel />
        </I18nProvider>,
      );
      const alert = await screen.findByRole("alert");
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      if (failed !== "connections") expect(listGitHubPods).toHaveBeenCalledTimes(1);
      expect(listGitHubConnections).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("alert")).toBe(alert);
    },
  );

  it("leaves a failed Pod read for Retry when focus returns as the alert appears", async () => {
    vi.mocked(listGitHubConnections).mockResolvedValue({ connections: [] });
    vi.mocked(listGitHubPods).mockRejectedValue(new Error("Synthetic listing failure"));
    // The observer runs right after the commit that shows the alert, before passive effects do.
    const focusOnAlert = new MutationObserver(() => {
      if (screen.queryByRole("alert") === null) return;
      focusOnAlert.disconnect();
      window.dispatchEvent(new Event("focus"));
    });
    focusOnAlert.observe(document.body, { childList: true, subtree: true });
    render(
      <I18nProvider>
        <GitHubPodsPanel />
      </I18nProvider>,
    );
    const alert = await screen.findByRole("alert");
    expect(listGitHubPods).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert")).toBe(alert);
  });

  it("reports a refused connection list before the pending Pod read settles", async () => {
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    localStorage.setItem(I18N_STORAGE_KEY, locale);
    const pods = deferred<readonly GitHubPodView[]>();
    vi.mocked(listGitHubPods).mockReturnValue(pods.promise);
    vi.mocked(listGitHubConnections).mockRejectedValue(new Error("offline"));
    render(
      <I18nProvider>
        <GitHubPodsPanel createRequest={0} />
      </I18nProvider>,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(labels.connectionsFailed);
    await act(async () => pods.resolve([]));
    expect(screen.getByRole("alert")).toHaveTextContent(labels.connectionsFailed);
  });

  it("never calls a list empty that failed while the connections are still being read", async () => {
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    localStorage.setItem(I18N_STORAGE_KEY, locale);
    const connections = deferred<Awaited<ReturnType<typeof listGitHubConnections>>>();
    vi.mocked(listGitHubConnections).mockReturnValue(connections.promise);
    vi.mocked(listGitHubPods).mockRejectedValue(new Error("Synthetic listing failure"));
    render(
      <I18nProvider>
        <GitHubPodsPanel />
      </I18nProvider>,
    );
    await act(async () => undefined);
    expect(screen.getByRole("alert")).toHaveTextContent(labels.loadFailed);
    expect(document.querySelector(".acx-empty")).toBeNull();
    await act(async () => connections.resolve({ connections: [] }));
    expect(await screen.findByRole("alert")).toHaveTextContent(labels.loadFailed);
  });

  it("leaves the empty message to the owning overview after a successful Retry", async () => {
    vi.mocked(listGitHubPods).mockRejectedValueOnce(new Error("offline")).mockResolvedValue([]);
    vi.mocked(listGitHubConnections).mockResolvedValue({ connections: [] });
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    localStorage.setItem(I18N_STORAGE_KEY, locale);
    const count = vi.fn();
    render(
      <I18nProvider>
        <GitHubPodsPanel createRequest={0} onPodCount={count} />
      </I18nProvider>,
    );
    await userEvent.setup().click(await screen.findByRole("button", { name: labels.retry }));
    await waitFor(() => expect(count).toHaveBeenLastCalledWith(0));
    const group = screen.getByRole("region", { name: "GitHub" });
    expect(group).toHaveFocus();
    expect(group).not.toHaveTextContent(/No GitHub Pods yet|Noch keine GitHub-Pods/u);
  });

  it("answers a Retry that finds no Pods in the overview and keeps the focus there", async () => {
    vi.mocked(listGitHubPods)
      .mockRejectedValueOnce(new Error("Synthetic listing failure"))
      .mockResolvedValue([]);
    vi.mocked(listGitHubConnections).mockResolvedValue({ connections: [] });
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    localStorage.setItem(I18N_STORAGE_KEY, locale);
    const user = userEvent.setup();
    render(
      <I18nProvider>
        <GitHubPodsPanel createRequest={0} />
      </I18nProvider>,
    );
    const retry = await screen.findByRole("button", { name: labels.retry });
    retry.focus();
    await user.keyboard("[Enter]");
    await waitFor(() => expect(retry).not.toBeInTheDocument());
    const group = screen.getByRole("region", { name: "GitHub" });
    expect(group).toHaveFocus();
    const empty = locale === "de" ? "Noch keine GitHub-Pods." : "No GitHub Pods yet.";
    expect(group).toHaveTextContent(empty);
    // A later refresh of the empty list leaves the line in place instead of blinking.
    vi.mocked(listGitHubPods).mockReturnValueOnce(deferred<readonly []>().promise);
    act(() => window.dispatchEvent(new Event(GITHUB_CONNECTORS_CHANGED_EVENT)));
    expect(group).toHaveTextContent(empty);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("offers a retry when the connections could not be read", async () => {
    vi.mocked(listGitHubPods).mockResolvedValue([POD]);
    vi.mocked(listGitHubConnections)
      .mockRejectedValueOnce(new Error("Synthetic listing failure"))
      .mockResolvedValue({ connections: [CONNECTION] });
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    localStorage.setItem(I18N_STORAGE_KEY, locale);
    const user = userEvent.setup();
    render(
      <I18nProvider>
        <GitHubPodsPanel />
      </I18nProvider>,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(labels.connectionsFailed);
    expect(await menuActions(user, labels.more)).toEqual([
      labels.edit,
      labels.remove,
      labels.place,
    ]);
    await user.click(screen.getByRole("button", { name: labels.retry }));
    await vi.waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(await menuActions(user, labels.more)).toContain(labels.verify);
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
    await user.click(await screen.findByRole("button", { name: "More actions: Alpha" }));
    await user.click(screen.getByRole("menuitem", { name: "Place on canvas" }));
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

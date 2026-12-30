import { useState, type ReactNode } from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_GITHUB_POD_REPOSITORIES,
  type GitHubRepositoryIdentity,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { findGitHubRepository, listGitHubRepositories } from "@/lib/github-pods-api";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages, type Locale } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import { GitHubRepositoryPicker } from "./GitHubRepositoryPicker";
import { scopeAfterAdd, scopeAfterToggle, type GitHubPodScope } from "./githubPodScope";

vi.mock("@/lib/github-pods-api", () => ({
  findGitHubRepository: vi.fn(),
  listGitHubRepositories: vi.fn(),
}));

const CONNECTION = { id: "fixture-connection", generation: 1 };
const ONE = { id: 1, owner: "fixture", name: "one" } as const;
const TWO = { id: 2, owner: "fixture", name: "two" } as const;
const LABELS = {
  en: {
    group: "Repositories",
    empty: "This connection has no accessible repositories.",
    more: "Load more repositories",
    retry: "Retry",
    limit: "This Pod has reached the repository limit",
    failure: "GitHub has temporarily limited the request rate.",
    retrySeconds: "Retry in 30 seconds.",
    permissions: "Required permissions: pull_requests",
    transportFailure: "GitHub repositories could not be loaded.",
    byName: "Add a repository by name",
    checking: "Checking the repository…",
    add: "Add",
    invalidName: "Enter the repository as owner/name.",
    unavailable: "The token cannot see this repository.",
    lookupFailed: "The repository could not be checked. Try again.",
  },
  de: {
    group: "Repositorys",
    empty: "Über diese Verbindung sind keine Repositorys erreichbar.",
    more: "Weitere Repositorys laden",
    retry: "Erneut versuchen",
    limit: "Dieser Pod hat die maximale Anzahl an Repositorys erreicht",
    failure: "GitHub drosselt die Anfragerate vorübergehend.",
    retrySeconds: "Versuche es in 30 Sekunden erneut.",
    permissions: "Erforderliche Berechtigungen: pull_requests",
    transportFailure: "GitHub-Repositorys konnten nicht geladen werden.",
    byName: "Repository per Name hinzufügen",
    checking: "Repository wird geprüft …",
    add: "Hinzufügen",
    invalidName: "Gib das Repository als owner/name ein.",
    unavailable: "Das Token kann dieses Repository nicht lesen.",
    lookupFailed: "Das Repository konnte nicht geprüft werden. Versuche es erneut.",
  },
} as const;

const FAR = { id: 3000, owner: "fixture", name: "page-100" } as const;

// The Pod form's own selection rules, so a late lookup answer meets the draft as it is then.
function Selectable({
  initial = [],
}: {
  readonly initial?: readonly GitHubRepositoryIdentity[];
}): ReactNode {
  const [scope, setScope] = useState<GitHubPodScope>(() => ({
    repositories: initial,
    defaultId: initial[0]?.id,
    templateId: undefined,
  }));
  return (
    <>
      <GitHubRepositoryPicker
        connection={CONNECTION}
        selected={scope.repositories}
        onToggle={(entry) => setScope((previous) => scopeAfterToggle(previous, entry))}
        onAdd={(entry) => setScope((previous) => scopeAfterAdd(previous, entry))}
        disabled={false}
      />
      <output aria-label="Selected repositories">
        {scope.repositories.map(({ owner, name }) => `${owner}/${name}`).join(",")}
      </output>
    </>
  );
}

async function show(locale: Locale, picker: ReactNode): Promise<ReturnType<typeof render>> {
  await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
  localStorage.setItem(I18N_STORAGE_KEY, locale);
  return render(<I18nProvider>{picker}</I18nProvider>);
}

const ALMOST_FULL = Array.from({ length: MAX_GITHUB_POD_REPOSITORIES - 1 }, (_, index) => ({
  id: index + 10,
  owner: "fixture",
  name: `retained-${String(index)}`,
}));

function SelectionAtLimit(): ReactNode {
  return <Selectable initial={ALMOST_FULL} />;
}

function selectedNames(): readonly string[] {
  const shown = screen.getByRole("status", { name: "Selected repositories" }).textContent;
  return shown === "" ? [] : shown.split(",");
}

// A lookup whose answer the test releases once the selection changed meanwhile.
function heldLookup(): () => void {
  let release: () => void = () => undefined;
  vi.mocked(findGitHubRepository).mockReturnValueOnce(
    new Promise((resolve) => {
      release = (): void => {
        resolve({ status: "found", repository: FAR });
      };
    }),
  );
  return () => {
    release();
  };
}

afterEach(() => {
  vi.resetAllMocks();
  localStorage.removeItem(I18N_STORAGE_KEY);
});

describe.each(["en", "de"] as const)("GitHub repository picker in %s", (locale) => {
  const labels = LABELS[locale];

  it("explains an empty successful repository listing", async () => {
    vi.mocked(listGitHubRepositories).mockResolvedValue({ status: "listed", repositories: [] });
    const { container } = await show(
      locale,
      <GitHubRepositoryPicker
        connection={CONNECTION}
        selected={[]}
        onToggle={vi.fn()}
        onAdd={vi.fn()}
        disabled={false}
      />,
    );
    expect(await screen.findByText(labels.empty)).toBeVisible();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
  });

  it.each([1, 2])(
    "shows a page %i failure and retries that page without discarding earlier rows",
    async (page) => {
      const list = vi.mocked(listGitHubRepositories);
      if (page === 2)
        list.mockResolvedValueOnce({ status: "listed", repositories: [ONE], nextPage: 2 });
      list.mockResolvedValueOnce({
        status: "failed",
        reason: "secondary-rate-limit",
        retryAfterSeconds: 30,
      });
      list.mockResolvedValueOnce({ status: "listed", repositories: [TWO] });
      const user = userEvent.setup();
      const { container } = await show(
        locale,
        <GitHubRepositoryPicker
          connection={CONNECTION}
          selected={[]}
          onToggle={vi.fn()}
          onAdd={vi.fn()}
          disabled={false}
        />,
      );
      const group = within(screen.getByRole("group", { name: labels.group }));
      if (page === 2) await user.click(await group.findByRole("button", { name: labels.more }));
      expect(await group.findByRole("alert")).toHaveTextContent(labels.failure);
      expect(group.getByRole("alert")).toHaveTextContent(labels.retrySeconds);
      if (page === 2) expect(group.getByRole("checkbox", { name: "fixture/one" })).toBeVisible();
      expect(await axe(container)).toHaveNoViolations();
      const retry = group.getByRole("button", { name: labels.retry });
      expect(retry).toHaveAttribute("data-variant", "ghost");
      await user.click(retry);
      expect(await group.findByRole("checkbox", { name: "fixture/two" })).toBeVisible();
      expect(list.mock.calls.at(-1)?.[1]).toBe(page);
      expect(group.queryByRole("alert")).toBeNull();
    },
  );

  it("announces a rejected repository request and lets the user retry it", async () => {
    const list = vi.mocked(listGitHubRepositories);
    list.mockRejectedValueOnce(new Error("Synthetic repository request failure"));
    list.mockResolvedValueOnce({ status: "listed", repositories: [ONE] });
    const user = userEvent.setup();
    const { container } = await show(
      locale,
      <GitHubRepositoryPicker
        connection={CONNECTION}
        selected={[]}
        onToggle={vi.fn()}
        onAdd={vi.fn()}
        disabled={false}
      />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(labels.transportFailure);
    expect(await axe(container)).toHaveNoViolations();
    await user.click(screen.getByRole("button", { name: labels.retry }));
    expect(await screen.findByRole("checkbox", { name: "fixture/one" })).toBeVisible();
    expect(list.mock.calls.map((call) => call[1])).toEqual([1, 1]);
  });

  it("selects a repository named by owner and name without paging the account", async () => {
    vi.mocked(listGitHubRepositories).mockResolvedValue({
      status: "listed",
      repositories: [ONE],
      nextPage: 2,
    });
    vi.mocked(findGitHubRepository).mockResolvedValue({ status: "found", repository: FAR });
    const user = userEvent.setup();
    const { container } = await show(locale, <Selectable />);
    await screen.findByRole("checkbox", { name: "fixture/one" });
    await user.type(
      screen.getByRole("textbox", { name: labels.byName }),
      " fixture/page-100 {Enter}",
    );
    expect(await screen.findByRole("checkbox", { name: "fixture/page-100" })).toBeChecked();
    expect(screen.getByRole("textbox", { name: labels.byName })).toHaveValue("");
    expect(findGitHubRepository).toHaveBeenCalledExactlyOnceWith(
      CONNECTION,
      "fixture/page-100",
      expect.any(AbortSignal),
    );
    expect(listGitHubRepositories).toHaveBeenCalledOnce();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("looks up a repository whose owner contains an underscore, as the product contract does", async () => {
    vi.mocked(listGitHubRepositories).mockResolvedValue({ status: "listed", repositories: [] });
    vi.mocked(findGitHubRepository).mockResolvedValue({
      status: "found",
      repository: { id: 77, owner: "mona_acme", name: "repo" },
    });
    const user = userEvent.setup();
    await show(locale, <Selectable />);
    await user.type(screen.getByRole("textbox", { name: labels.byName }), "mona_acme/repo{Enter}");
    expect(await screen.findByRole("checkbox", { name: "mona_acme/repo" })).toBeChecked();
    expect(findGitHubRepository).toHaveBeenCalledExactlyOnceWith(
      CONNECTION,
      "mona_acme/repo",
      expect.any(AbortSignal),
    );
  });

  it("keeps a repository checked in the list while its lookup by name was running", async () => {
    vi.mocked(listGitHubRepositories).mockResolvedValue({
      status: "listed",
      repositories: [ONE, FAR],
    });
    const release = heldLookup();
    const user = userEvent.setup();
    await show(locale, <Selectable initial={[ONE]} />);
    const far = await screen.findByRole("checkbox", { name: "fixture/page-100" });
    await user.type(
      screen.getByRole("textbox", { name: labels.byName }),
      "fixture/page-100{Enter}",
    );
    await user.click(far);
    expect(far).toBeChecked();
    release();
    await waitFor(() => {
      expect(screen.getByRole("textbox", { name: labels.byName })).toHaveValue("");
    });
    expect(far).toBeChecked();
    expect(selectedNames()).toEqual(["fixture/one", "fixture/page-100"]);
  });

  it("selects no repository past the limit when the list filled it during a lookup", async () => {
    vi.mocked(listGitHubRepositories).mockResolvedValue({
      status: "listed",
      repositories: [ONE, TWO],
    });
    const release = heldLookup();
    const user = userEvent.setup();
    await show(locale, <SelectionAtLimit />);
    const one = await screen.findByRole("checkbox", { name: "fixture/one" });
    await user.type(
      screen.getByRole("textbox", { name: labels.byName }),
      "fixture/page-100{Enter}",
    );
    await user.click(one);
    expect(screen.getByText(labels.checking)).toBeInTheDocument();
    release();
    await waitFor(() => {
      expect(screen.queryByText(labels.checking)).not.toBeInTheDocument();
    });
    // The name the full selection could not take stays, next to the limit notice.
    expect(screen.getByRole("textbox", { name: labels.byName })).toHaveValue("fixture/page-100");
    expect(one).toBeChecked();
    expect(selectedNames()).toHaveLength(MAX_GITHUB_POD_REPOSITORIES);
    expect(selectedNames()).not.toContain("fixture/page-100");
  });

  it("explains a malformed name without asking the server, and a refused one", async () => {
    vi.mocked(listGitHubRepositories).mockResolvedValue({ status: "listed", repositories: [] });
    const lookup = vi.mocked(findGitHubRepository);
    lookup.mockResolvedValueOnce({ status: "failed", reason: "repository-unavailable" });
    lookup.mockRejectedValueOnce(new Error("Synthetic lookup request failure"));
    const user = userEvent.setup();
    const { container } = await show(locale, <Selectable />);
    const field = screen.getByRole("textbox", { name: labels.byName });
    await user.type(field, "only-an-owner");
    await user.click(screen.getByRole("button", { name: labels.add }));
    expect(await screen.findByRole("alert")).toHaveTextContent(labels.invalidName);
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAccessibleDescription(labels.invalidName);
    expect(screen.getByRole("alert")).toHaveAttribute("data-tone", "warn");
    expect(lookup).not.toHaveBeenCalled();
    await user.clear(field);
    await user.type(field, "fixture/hidden{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent(labels.unavailable);
    expect(field).not.toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveValue("fixture/hidden");
    expect(await axe(container)).toHaveNoViolations();
    await user.click(screen.getByRole("button", { name: labels.add }));
    expect(await screen.findByRole("alert")).toHaveTextContent(labels.lookupFailed);
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("keeps GitHub's facts in a refused repository lookup", async () => {
    vi.mocked(listGitHubRepositories).mockResolvedValue({ status: "listed", repositories: [] });
    vi.mocked(findGitHubRepository).mockResolvedValueOnce({
      status: "failed",
      reason: "missing-permission",
      permissions: ["pull_requests"],
    });
    const user = userEvent.setup();
    await show(locale, <Selectable />);
    await user.type(screen.getByRole("textbox", { name: labels.byName }), "fixture/hidden{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent(labels.permissions);
  });

  it("announces the shared selection limit, preserves unselect, and disables other rows", async () => {
    vi.mocked(listGitHubRepositories).mockResolvedValue({
      status: "listed",
      repositories: [ONE, TWO],
    });
    const user = userEvent.setup();
    const { container } = await show(locale, <SelectionAtLimit />);
    const one = await screen.findByRole("checkbox", { name: "fixture/one" });
    const two = screen.getByRole("checkbox", { name: "fixture/two" });
    await user.click(one);
    const limit = screen.getByText(
      new RegExp(`${labels.limit}.*${String(MAX_GITHUB_POD_REPOSITORIES)}`, "u"),
    );
    expect(limit).toBeVisible();
    expect(limit.closest("output")).toHaveRole("status");
    expect(limit.closest("section")).toHaveAttribute("data-tone", "warn");
    expect(two).toBeDisabled();
    expect(one).toBeEnabled();
    expect(await axe(container)).toHaveNoViolations();
    await user.click(one);
    expect(two).toBeEnabled();
    expect(screen.queryByText(new RegExp(labels.limit, "u"))).toBeNull();
  });
});

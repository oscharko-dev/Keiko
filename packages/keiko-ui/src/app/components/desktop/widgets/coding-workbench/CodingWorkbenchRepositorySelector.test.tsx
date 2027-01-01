import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectWithAvailability } from "@/lib/types";
import { ApiError } from "@/lib/api";
import { useRepositoryBranchState } from "../../hooks/useRepositoryBranchState";
import { notifyProjectRemoved } from "../../hooks/useChatSession";
import { notifyGitRepositoryStateInvalidated } from "../cards/git-repository-state-events";

import {
  branchOptions,
  CodingWorkbenchRepositorySelector,
} from "./CodingWorkbenchRepositorySelector";
import { RECONNECT_TIMEOUT_MS, useRepositoryReconnect } from "./useRepositoryReconnect";

const selectableRepositories = vi.hoisted(() => vi.fn());
vi.mock("./codingWorkbenchRepositories", () => ({ selectableRepositories }));

const listBranches = vi.hoisted(() => vi.fn());
const reconnectRepository = vi.hoisted(() => vi.fn());
vi.mock("../cards/git-client/git-client-seam", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../cards/git-client/git-client-seam")>();
  return {
    ...actual,
    DEFAULT_GIT_CLIENT: { ...actual.DEFAULT_GIT_CLIENT, listBranches, reconnectRepository },
  };
});

const reportClientDiagnostic = vi.hoisted(() => vi.fn());
vi.mock("@/lib/client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic,
}));

function project(path: string, available = true): ProjectWithAvailability {
  return {
    path,
    name: path.split("/").at(-1) ?? path,
    favorite: false,
    createdAt: 1,
    lastOpenedAt: 1,
    available,
    workspaceAvailable: available,
  };
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function branchList(names: readonly string[], current = names[0]): unknown {
  return {
    schemaVersion: "1",
    root: "/repos/plain-folder",
    state: "available",
    available: true,
    branches: names.map((name) => ({
      name,
      headRefHash: "a".repeat(40),
      current: name === current,
    })),
    truncated: false,
  };
}

function selector(
  overrides: Partial<Parameters<typeof CodingWorkbenchRepositorySelector>[0]> = {},
): React.ReactElement {
  return (
    <CodingWorkbenchRepositorySelector
      root="/repos/plain-folder"
      branch={null}
      location="local"
      locked={false}
      onSelect={vi.fn()}
      onSelectBranch={vi.fn()}
      onSelectLocation={vi.fn()}
      onOpenGit={vi.fn()}
      placement="setup"
      {...overrides}
    />
  );
}

function renderSelector(
  overrides: Partial<Parameters<typeof CodingWorkbenchRepositorySelector>[0]> = {},
): ReturnType<typeof render> {
  return render(selector(overrides));
}

afterEach(() => {
  vi.clearAllMocks();
});

it("keeps Escape focus on the repository trigger across a short readiness lock", async () => {
  const user = userEvent.setup();
  selectableRepositories.mockResolvedValue([project("/repos/plain-folder")]);
  listBranches.mockResolvedValue(branchList(["main"]));
  const view = renderSelector();
  const trigger = screen.getByRole("combobox", { name: "Choose coding repository" });
  await user.click(trigger);
  expect(screen.getByRole("listbox")).toBeVisible();
  await user.keyboard("{Escape}");
  view.rerender(selector({ busy: true }));
  expect(trigger).toHaveAttribute("aria-busy", "true");
  expect(trigger).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(screen.queryByRole("listbox")).toBeNull();
  view.rerender(selector());

  await waitFor(() => expect(trigger).toHaveFocus());
  expect(screen.queryByRole("listbox")).toBeNull();
});

it("keeps the empty repository menu operable during a catalog refresh", async () => {
  const user = userEvent.setup();
  const refresh = deferred<ProjectWithAvailability[]>();
  selectableRepositories.mockResolvedValueOnce([]).mockReturnValueOnce(refresh.promise);
  renderSelector({ root: null });
  const trigger = screen.getByRole("combobox", { name: "Choose coding repository" });
  await waitFor(() => expect(trigger).toHaveTextContent("Select a repository"));

  await user.click(trigger);
  expect(selectableRepositories).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("listbox")).toBeVisible();
  await user.keyboard("{Escape}");
  expect(trigger).toHaveFocus();

  await act(async () => refresh.resolve([]));
});

it.each(["Choose coding repository", "Choose coding branch", "Work in"])(
  "holds the %s menu and its focus during a binding change",
  async (name) => {
    const user = userEvent.setup();
    const choose = vi.fn();
    const choices = { onSelect: choose, onSelectBranch: choose, onSelectLocation: choose };
    selectableRepositories.mockResolvedValue([project("/repos/plain-folder")]);
    listBranches.mockResolvedValue(branchList(["main", "dev"]));
    const view = renderSelector(choices);
    const trigger = screen.getByRole("combobox", { name });
    await waitFor(() => expect(trigger).toBeEnabled());
    await user.click(trigger);
    const list = screen.getByRole("listbox");
    expect(list).toBeVisible();
    const focused = document.activeElement;
    const [option] = screen.getAllByRole("option");
    if (option === undefined) throw new Error("Missing test option.");

    view.rerender(selector({ ...choices, busy: true }));
    expect(trigger).toHaveAttribute("aria-busy", "true");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(list).toBeVisible();
    expect(document.activeElement).toBe(focused);
    await user.click(option);
    expect(choose).toHaveBeenCalledOnce();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger).toHaveFocus();
  },
);

it("keeps an open branch menu usable while reloading the same repository", async () => {
  const user = userEvent.setup();
  const refresh = deferred<unknown>();
  const root = "/repos/plain-folder";
  selectableRepositories.mockResolvedValue([project(root)]);
  listBranches
    .mockResolvedValueOnce(branchList(["main", "dev"]))
    .mockReturnValueOnce(refresh.promise);
  renderSelector({ root });
  const trigger = screen.getByRole("combobox", { name: "Choose coding branch" });
  await waitFor(() => expect(trigger).toBeEnabled());
  await user.click(trigger);
  expect(screen.getByRole("listbox")).toBeVisible();
  const focused = document.activeElement;

  act(() => notifyGitRepositoryStateInvalidated(root));
  expect(trigger).toHaveAttribute("aria-busy", "true");
  expect(screen.getByRole("listbox")).toBeVisible();
  expect(screen.getByRole("option", { name: "dev" })).not.toHaveAttribute("aria-disabled");
  expect(document.activeElement).toBe(focused);

  await act(async () => refresh.resolve(branchList(["main", "dev"])));
  expect(screen.getByRole("option", { name: "dev" })).not.toHaveAttribute("aria-disabled");
});

describe("branchOptions (#I)", () => {
  it("leaves an ordinary current branch selectable", () => {
    const options = branchOptions("main", [{ name: "main" }, { name: "dev" }], true, "unavailable");
    expect(options[0]).toEqual({ value: "main", label: "main" });
  });

  it("does not flag the stored branch while the branch list has not finished loading", () => {
    const options = branchOptions("release", [], false, "unavailable");
    expect(options[0]).toEqual({ value: "release", label: "release" });
  });

  // #I: a stored branch chosen before it was deleted (or chosen for a different repository, #E)
  // must not appear as an ordinary selectable option once the definitive list has loaded and does
  // not contain it — it is marked the same way an unregistered root already is.
  it("marks a stored branch missing from the loaded list as disabled with the unavailable badge", () => {
    const options = branchOptions("release", [{ name: "main" }], true, "unavailable");
    expect(options[0]).toEqual({
      value: "release",
      label: "release",
      disabled: true,
      badge: "unavailable",
    });
    expect(options[1]).toEqual({ value: "main", label: "main" });
  });
});

// #3873 live review: the Workbench's listboxes exposed nameless options in the accessibility tree.
// The repository, branch and "Work in" selectors share the same select, so each is checked here.
describe("CodingWorkbenchRepositorySelector option names", () => {
  const AXE_OPTIONS = { rules: { region: { enabled: false } } } as const;

  async function expectNamedOptions(names: readonly string[]): Promise<void> {
    for (const name of names) {
      expect(screen.getByRole("option", { name })).toHaveAttribute("aria-label", name);
    }
    expect(await axe(document.body, AXE_OPTIONS)).toHaveNoViolations();
  }

  it("names every repository, branch and Work in option by its visible text", async () => {
    const user = userEvent.setup();
    selectableRepositories.mockResolvedValue([
      project("/repos/plain-folder"),
      project("/repos/archive", false),
    ]);
    listBranches.mockResolvedValue(branchList(["main", "feature/long-branch-name"]));
    renderSelector({ placement: "composer" });

    const repository = screen.getByRole("combobox", { name: "Choose coding repository" });
    await waitFor(() => expect(repository).toBeEnabled());
    await user.click(repository);
    await expectNamedOptions([
      "plain-folder, /repos/plain-folder",
      "archive, /repos/archive · choose to remove it from Keiko, unavailable",
    ]);
    await user.keyboard("{Escape}");

    const branch = screen.getByRole("combobox", { name: "Choose coding branch" });
    await waitFor(() => expect(branch).toBeEnabled());
    await user.click(branch);
    await expectNamedOptions(["main", "feature/long-branch-name"]);
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("combobox", { name: "Work in" }));
    await expectNamedOptions(["Local", "New local worktree"]);
  });
});

// A folder whose parent became inaccessible is listed `readable: false` for the one cause the
// catalog keeps (`unresolvable-name`): it may be a person's repository, so it stays visible, can
// never be chosen for a coding run and can only be removed (#4666). A folder refused for any other
// reason (Keiko's own program folder, ADR-0121 D9) never reaches the selector: the real
// `selectableRepositories` filters it, which codingWorkbenchRepositories.test.ts pins.
describe("CodingWorkbenchRepositorySelector folders the read surface refuses", () => {
  it("lists an inaccessible folder as unavailable and does not let it be chosen", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    selectableRepositories.mockResolvedValue([
      { ...project("/mnt/archive"), readable: false, readDenial: "unresolvable-name" },
      { ...project("/work/app"), readable: true },
    ]);
    listBranches.mockResolvedValue(branchList(["main"]));
    renderSelector({ placement: "composer", root: "/work/app", onSelect });

    const repository = screen.getByRole("combobox", { name: "Choose coding repository" });
    await waitFor(() => expect(repository).toBeEnabled());
    await user.click(repository);

    const refused = screen.getByRole("option", {
      name: "archive, /mnt/archive · choose to remove it from Keiko, unavailable",
    });
    expect(screen.getByRole("option", { name: "app, /work/app" })).toBeEnabled();
    await user.click(refused);
    // Choosing it never makes it the working repository: it only offers to remove the
    // registration, the one thing that can be done with it (#4666).
    expect(onSelect).not.toHaveBeenCalled();
    expect(
      await screen.findByRole("alertdialog", { name: "Remove archive from Keiko?" }),
    ).toBeInTheDocument();
  });
});

// Walk of 1.5.3: two registered folders with the same name were two identical options. Each option
// now shows its path under the name, like the Git window's repository picker, and keeps a unique
// accessible name.
describe("CodingWorkbenchRepositorySelector folders that share a name", () => {
  it("tells two same-named folders apart by their path in the options", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    selectableRepositories.mockResolvedValue([
      { ...project("/work/app"), name: "app" },
      { ...project("/home/me/app"), name: "app" },
    ]);
    listBranches.mockResolvedValue(branchList(["main"]));
    renderSelector({ placement: "composer", root: "/work/app", onSelect });

    const repository = screen.getByRole("combobox", { name: "Choose coding repository" });
    await waitFor(() => expect(repository).toBeEnabled());
    await user.click(repository);

    const names = screen.getAllByRole("option").map((option) => option.getAttribute("aria-label"));
    expect(names).toEqual([
      "app, /work/app",
      "app, /home/me/app",
      "Clone repository…",
      "Open folder…",
      "Remove repository…",
    ]);
    expect(new Set(names).size).toBe(names.length);

    await user.click(screen.getByRole("option", { name: "app, /home/me/app" }));
    expect(onSelect).toHaveBeenCalledWith("/home/me/app");
  });
});

describe("CodingWorkbenchRepositorySelector recovery notices", () => {
  it("#B shows the Git-unavailable notice and Open Git once a registered root's branch read fails", async () => {
    selectableRepositories.mockResolvedValue([project("/repos/plain-folder")]);
    listBranches.mockRejectedValue(new Error("redacted: not a git repository"));
    const onOpenGit = vi.fn();
    renderSelector({ onOpenGit });

    expect(await screen.findByRole("alert")).toHaveTextContent("Git status could not be read");
    expect(screen.getByRole("button", { name: "Open Git" })).toBeInTheDocument();
  });

  // Owner decision 2026-10-30: the Workbench works in any folder. An ordinary folder still answers
  // the branch read with HTTP 200 and `available: false` (PR #3625 review), but that is no longer a
  // failure: it is folder mode, with a non-blocking hint, no alert, no Open Git escape and a Local
  // location that cannot be changed. A rejected read (above) keeps its Git-unavailable notice.
  it("treats an ordinary folder as folder mode: a hint, no alert and no Open Git", async () => {
    selectableRepositories.mockResolvedValue([project("/repos/plain-folder")]);
    listBranches.mockResolvedValue({
      ...(branchList([]) as object),
      available: false,
      state: "unavailable",
      reason: "not-a-repository",
    });
    renderSelector();

    await waitFor(() =>
      expect(screen.getByTestId("coding-workbench-folder-hint")).toHaveTextContent(
        "Not a Git repository",
      ),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open Git" })).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Choose coding branch" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Work in" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Work in" })).toHaveTextContent("Local");
    expect(
      await axe(document.body, { rules: { region: { enabled: false } } }),
    ).toHaveNoViolations();
  });

  // #4068: the Windows broker confines only a new worktree, so readiness offers that location alone.
  // The Work in control then shows it, offers nothing else, and an ordinary folder says it cannot
  // run here instead of promising to work in place.
  it("offers only the worktree location the runtime can confine", async () => {
    selectableRepositories.mockResolvedValue([project("/repos/plain-folder")]);
    listBranches.mockResolvedValue(branchList(["main"]));
    renderSelector({ location: "worktree", offeredLocations: ["worktree"] });

    await waitFor(() => expect(listBranches).toHaveBeenCalled());
    const location = screen.getByRole("combobox", { name: "Work in" });
    expect(location).toHaveTextContent("New local worktree");
    expect(location).toBeDisabled();
    expect(screen.queryByTestId("coding-workbench-folder-unsupported")).not.toBeInTheDocument();
  });

  it("names no place while the person has not chosen one, and still offers both", async () => {
    selectableRepositories.mockResolvedValue([project("/repos/plain-folder")]);
    listBranches.mockResolvedValue(branchList(["main"]));
    const onSelectLocation = vi.fn();
    renderSelector({ location: null, branch: "main", onSelectLocation });

    await waitFor(() => expect(listBranches).toHaveBeenCalled());
    const location = screen.getByRole("combobox", { name: "Work in" });
    expect(location).toHaveTextContent("Select an option");
    fireEvent.click(location);
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Local",
      "New local worktree",
    ]);
    fireEvent.click(screen.getByRole("option", { name: "Local" }));
    expect(onSelectLocation).toHaveBeenCalledExactlyOnceWith("local");
  });

  it("names no place in an ordinary folder either until the person has chosen it", async () => {
    selectableRepositories.mockResolvedValue([project("/repos/plain-folder")]);
    listBranches.mockResolvedValue({
      ...(branchList([]) as object),
      available: false,
      state: "unavailable",
      reason: "not-a-repository",
    });
    renderSelector({ location: null });

    expect(await screen.findByTestId("coding-workbench-folder-hint")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Work in" })).not.toHaveTextContent("Local");
  });

  it("says an ordinary folder cannot run where only a worktree is confined", async () => {
    selectableRepositories.mockResolvedValue([project("/repos/plain-folder")]);
    listBranches.mockResolvedValue({
      ...(branchList([]) as object),
      available: false,
      state: "unavailable",
      reason: "not-a-repository",
    });
    renderSelector({ offeredLocations: ["worktree"] });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Keiko runs a coding task only in a new worktree of a Git repository",
    );
    expect(screen.queryByTestId("coding-workbench-folder-hint")).not.toBeInTheDocument();
  });

  it("retries the composer and readiness branch reads for the same root together", async () => {
    const root = "/repos/plain-folder";
    selectableRepositories.mockResolvedValue([project(root)]);
    listBranches.mockResolvedValue({
      available: false,
      state: "unavailable",
      reason: "git-error",
      branches: [],
    });
    const { result } = renderHook(useRepositoryBranchState, { initialProps: root });
    renderSelector({ placement: "composer", root });
    await waitFor(() => expect(result.current.gitRefusal).toBe("git-error"));
    const retry = await screen.findByRole("button", { name: "Retry" });
    // The selector and the window read on their own, so one answer may arrive after the other.
    const held = deferred<undefined>();
    let calls = 0;
    listBranches.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) await held.promise;
      return branchList(["main"]);
    });
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(calls).toBe(2);
    held.resolve(undefined);
    await waitFor(() => expect(result.current.response?.available).toBe(true));
  });

  it("explains a failed Git command and retries without switching to folder mode", async () => {
    selectableRepositories.mockResolvedValue([project("/repos/plain-folder")]);
    listBranches
      .mockResolvedValueOnce({
        available: false,
        state: "unavailable",
        reason: "git-error",
        branches: [],
      })
      .mockResolvedValue(branchList(["main"]));
    renderSelector();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveAttribute("data-tone", "danger");
    expect(alert).toHaveTextContent("The Git command to read branches failed.");
    expect(screen.queryByTestId("coding-workbench-folder-hint")).not.toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(listBranches).toHaveBeenCalledTimes(2);
  });

  it("names a repository of another account instead of guessing an ordinary folder", async () => {
    selectableRepositories.mockResolvedValue([project("/repos/plain-folder")]);
    listBranches.mockResolvedValue({
      ...(branchList([]) as object),
      available: false,
      state: "unsafe",
      reason: "unsafe-repository",
    });
    renderSelector();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Git does not open this repository because its folder belongs to another account.",
    );
    expect(screen.queryByTestId("coding-workbench-folder-hint")).not.toBeInTheDocument();
  });

  it("does not show the Git-unavailable notice once the branch read succeeds", async () => {
    selectableRepositories.mockResolvedValue([project("/repos/plain-folder")]);
    listBranches.mockResolvedValue(branchList(["main"]));
    renderSelector();

    await waitFor(() => expect(listBranches).toHaveBeenCalled());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  // #3873 F1 (live Gemma qualification): a repository below a denied read-surface path — a worktree
  // under a tool's state directory such as `.claude/` — read "may not be a Git repository" although
  // the Git window named the server's `DENIED` refusal. The notice names that policy decision, and
  // like every notice here it echoes no part of the path.
  it("names a read-surface refusal as a policy decision, not a missing Git repository", async () => {
    const root = "/repos/tooling/.claude/worktrees/task";
    selectableRepositories.mockResolvedValue([project(root)]);
    listBranches.mockRejectedValue(
      new ApiError("DENIED", "The requested path is excluded from the read surface.", 403),
    );
    renderSelector({ root });

    const notice = await screen.findByRole("alert");
    expect(notice).toHaveTextContent(/excluded from the read surface/iu);
    expect(notice).toHaveTextContent(/policy decision, not a missing Git repository/iu);
    expect(notice).not.toHaveTextContent(/may not be a Git repository/iu);
    for (const segment of ["/repos", "tooling", ".claude", "worktrees", "task"]) {
      expect(notice).not.toHaveTextContent(segment);
    }
    expect(screen.getByRole("button", { name: "Open Git" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Choose coding branch" })).toBeDisabled();
  });

  // #4371 F21: with no project chosen the Workbench says so once and leads to choosing a folder.
  it("says no project is chosen yet and offers one button that leads to choosing a folder", async () => {
    selectableRepositories.mockResolvedValue([]);
    const onOpenGit = vi.fn();
    renderSelector({ root: null, onOpenGit });

    const hint = await screen.findByTestId("coding-workbench-no-project");
    await waitFor(() => expect(hint).toHaveTextContent("No project chosen yet: choose a folder."));
    expect(hint).toHaveAttribute("data-tone", "hint");
    expect(hint.tagName).toBe("OUTPUT");
    expect(hint.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Open Git" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Choose folder" }));
    expect(onOpenGit).toHaveBeenCalledTimes(1);
  });

  it("does not say it once a project is chosen", async () => {
    selectableRepositories.mockResolvedValue([project("/repos/plain-folder")]);
    listBranches.mockResolvedValue(branchList(["main"]));
    renderSelector();

    await screen.findByRole("combobox", { name: "Choose coding branch" });
    expect(screen.queryByTestId("coding-workbench-no-project")).not.toBeInTheDocument();
  });

  it("#C reports a catalog failure with closed errorKind, correlationId and error evidence", async () => {
    const failure = new ApiError("SERVICE_UNAVAILABLE", "redacted", 503);
    failure.correlationId = "corr-repo-1";
    selectableRepositories.mockRejectedValueOnce(failure);
    renderSelector();

    await waitFor(() => expect(reportClientDiagnostic).toHaveBeenCalled());
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "[keiko] coding workbench repository catalog unavailable",
      expect.objectContaining({
        kind: "other",
        errorKind: "unavailable",
        correlationId: "corr-repo-1",
        errorEvidence: expect.objectContaining({ errorClass: "ApiError" }),
      }),
    );
  });

  it("#C classifies a transport TypeError as unavailable with no correlation id", async () => {
    selectableRepositories.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    renderSelector();

    await waitFor(() => expect(reportClientDiagnostic).toHaveBeenCalled());
    const [, meta] = reportClientDiagnostic.mock.calls[0] as [string, Record<string, unknown>];
    expect(meta.errorKind).toBe("unavailable");
    expect(meta.correlationId).toBeUndefined();
  });

  it("#D offers a reachable retry that recovers the catalog in the composer placement", async () => {
    const user = userEvent.setup();
    selectableRepositories.mockRejectedValueOnce(new Error("redacted transport failure"));
    selectableRepositories.mockResolvedValueOnce([project("/repos/plain-folder")]);
    listBranches.mockResolvedValue(branchList(["main"]));
    renderSelector({ placement: "composer" });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("could not be loaded");
    expect(alert).toHaveAttribute("data-tone", "danger");
    const retryButton = screen.getByRole("button", { name: "Retry" });

    await user.click(retryButton);

    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(selectableRepositories).toHaveBeenCalledTimes(2);
  });
});

// #4491: a repository cloned again at the same path reads as unavailable until it is reconnected in
// Git; once the Workbench learns the folder's workspace is back, the catalog is read again so the
// notice clears without reopening the window.
describe("CodingWorkbenchRepositorySelector after a folder's workspace came back", () => {
  it("reads the catalog again when the refresh key changes", async () => {
    selectableRepositories
      .mockResolvedValueOnce([{ ...project("/repos/plain-folder"), workspaceAvailable: false }])
      .mockResolvedValue([project("/repos/plain-folder")]);
    listBranches.mockResolvedValue(branchList(["main"]));
    const view = renderSelector({ catalogRefreshKey: "unbound" });
    expect(
      await screen.findByText(/The folder behind this repository changed/u),
    ).toBeInTheDocument();

    view.rerender(
      <CodingWorkbenchRepositorySelector
        root="/repos/plain-folder"
        branch={null}
        location="local"
        locked={false}
        onSelect={vi.fn()}
        onSelectBranch={vi.fn()}
        onSelectLocation={vi.fn()}
        onOpenGit={vi.fn()}
        placement="setup"
        catalogRefreshKey="bound"
      />,
    );

    await waitFor(() =>
      expect(screen.queryByText(/The folder behind this repository changed/u)).toBeNull(),
    );
    expect(selectableRepositories).toHaveBeenCalledTimes(2);
  });
});

// U-16: a folder deleted and cloned again at the same path is refused by the server on purpose. It
// stays an enabled option with its reason, and choosing it is the explicit act that reconnects it.
describe("CodingWorkbenchRepositorySelector reconnect of a changed folder (U-16)", () => {
  function interactions(): unknown[] {
    return reportClientDiagnostic.mock.calls
      .map(
        ([, evidence]) =>
          (evidence as { codingWorkbenchInteraction?: unknown }).codingWorkbenchInteraction,
      )
      .filter((entry) => entry !== undefined);
  }

  const drifted = { ...project("/work/cloned"), workspaceAvailable: false };

  async function openPicker(
    overrides: Partial<Parameters<typeof renderSelector>[0]> = {},
  ): Promise<ReturnType<typeof userEvent.setup>> {
    const user = userEvent.setup();
    listBranches.mockResolvedValue(branchList(["main"]));
    renderSelector({ placement: "composer", root: "/work/app", ...overrides });
    const repository = screen.getByRole("combobox", { name: "Choose coding repository" });
    await waitFor(() => expect(repository).toBeEnabled());
    await user.click(repository);
    return user;
  }

  it("offers a changed folder as an enabled option with its reason and no call on mount", async () => {
    selectableRepositories.mockResolvedValue([project("/work/app"), drifted]);
    await openPicker();
    const option = screen.getByRole("option", { name: /cloned, Changed since it was added/u });
    expect(option).toBeEnabled();
    expect(reconnectRepository).not.toHaveBeenCalled();
  });

  it("never chooses or reconnects a missing folder, and only offers its removal", async () => {
    selectableRepositories.mockResolvedValue([project("/work/app"), project("/work/gone", false)]);
    const onSelect = vi.fn();
    const user = await openPicker({ onSelect });
    const option = screen.getByRole("option", {
      name: "gone, /work/gone · choose to remove it from Keiko, unavailable",
    });
    await user.click(option);
    expect(reconnectRepository).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(
      await screen.findByRole("alertdialog", { name: "Remove gone from Keiko?" }),
    ).toBeInTheDocument();
  });

  it("reconnects once on choosing it, then reloads the catalog, then selects it", async () => {
    const order: string[] = [];
    selectableRepositories.mockImplementation(() => {
      order.push("catalog");
      return Promise.resolve([project("/work/app"), drifted]);
    });
    reconnectRepository.mockImplementation(() => {
      order.push("reconnect");
      return Promise.resolve({ project: project("/work/cloned") });
    });
    const onSelect = vi.fn(() => order.push("select"));
    const user = await openPicker({ onSelect });
    await user.click(screen.getByRole("option", { name: /cloned, Changed since it was added/u }));
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith("/work/cloned"));
    expect(reconnectRepository).toHaveBeenCalledTimes(1);
    expect(reconnectRepository).toHaveBeenCalledWith("/work/cloned");
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(order.slice(order.indexOf("reconnect"))).toEqual(["reconnect", "catalog", "select"]);
  });

  // U-44: typing the name and pressing Enter reconnected the folder but left the previous
  // repository selected; the person had to choose it a second time.
  it("selects the changed folder chosen with Enter in the search, with one reconnect", async () => {
    selectableRepositories.mockResolvedValue([project("/work/app"), drifted]);
    reconnectRepository.mockResolvedValue({ project: project("/work/cloned") });
    const onSelect = vi.fn();
    const user = await openPicker({ onSelect });
    await user.type(screen.getByPlaceholderText(/search/iu), "cloned{Enter}");
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith("/work/cloned"));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(reconnectRepository).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalledWith("/work/app");
    expect(interactions()).toEqual([
      { interaction: "repository-reconnected", outcome: "selected" },
    ]);
  });

  it("records that a reconnect finished after the selector was gone, without selecting", async () => {
    selectableRepositories.mockResolvedValue([project("/work/app"), drifted]);
    let finish: (value: unknown) => void = () => undefined;
    reconnectRepository.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const onSelect = vi.fn();
    const user = await openPicker({ onSelect });
    await user.click(screen.getByRole("option", { name: /cloned, Changed since it was added/u }));
    cleanup();
    finish({ project: project("/work/cloned") });
    await waitFor(() =>
      expect(interactions()).toEqual([
        { interaction: "repository-reconnected", outcome: "selector-gone" },
      ]),
    );
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("locks the field with a label while a folder reconnects, then selects it and unlocks", async () => {
    selectableRepositories.mockResolvedValue([project("/work/app"), drifted]);
    let finish: (value: unknown) => void = () => undefined;
    reconnectRepository.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const onSelect = vi.fn();
    const user = await openPicker({ onSelect });
    await user.click(screen.getByRole("option", { name: /cloned, Changed since it was added/u }));
    expect(await screen.findByText("Reconnecting…")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    expect(onSelect).not.toHaveBeenCalled();
    finish({ project: project("/work/cloned") });
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith("/work/cloned"));
    await waitFor(() => expect(screen.queryByText("Reconnecting…")).toBeNull());
    expect(screen.getByRole("combobox", { name: "Choose coding repository" })).not.toHaveAttribute(
      "aria-disabled",
    );
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("lets a real later choice win over the reconnecting folder and still reads the catalog", async () => {
    let finish: (value: unknown) => void = () => undefined;
    reconnectRepository.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const onSelect = vi.fn();
    const reload = vi.fn();
    const { result } = renderHook(() =>
      useRepositoryReconnect(
        [project("/work/app"), drifted, project("/work/other")],
        reload,
        onSelect,
      ),
    );
    act(() => result.current.choose("/work/cloned"));
    act(() => result.current.choose("/work/other"));
    expect(onSelect).toHaveBeenCalledWith("/work/other");
    await act(async () => finish({ project: project("/work/cloned") }));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(interactions()).toEqual([
      { interaction: "repository-reconnected", outcome: "superseded" },
    ]);
  });

  it("keeps a removed registration out of the selection when a reconnect answer arrives late", async () => {
    let finish: (value: unknown) => void = () => undefined;
    reconnectRepository.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const onSelect = vi.fn();
    const { result } = renderHook(() => useRepositoryReconnect([drifted], vi.fn(), onSelect));
    act(() => result.current.choose(drifted.path));
    expect(reconnectRepository).toHaveBeenCalledExactlyOnceWith(drifted.path);
    act(() => notifyProjectRemoved(drifted.path));
    expect(result.current.reconnecting).toBe(false);
    await act(async () => finish({ project: project(drifted.path) }));
    expect(result.current.reconnecting).toBe(false);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("passes the verified physical root from a successful explicit reconnect", async () => {
    const root = "/work/verified";
    reconnectRepository.mockResolvedValue({
      project: { ...project(drifted.path), workspaceRoot: root },
    });
    const onSelect = vi.fn();
    const onReconnected = vi.fn();
    const { result } = renderHook(() =>
      useRepositoryReconnect([drifted], vi.fn(), onSelect, onReconnected),
    );
    await act(async () => result.current.reconnectSelected(drifted.path));
    expect(onSelect).not.toHaveBeenCalled();
    expect(onReconnected).toHaveBeenCalledExactlyOnceWith(drifted.path, root);
  });

  it("remembers whether the failed attempt came from the picker or from the button", async () => {
    reconnectRepository.mockRejectedValue(new Error("refused"));
    const { result } = renderHook(() =>
      useRepositoryReconnect([project("/work/app"), drifted], vi.fn(), vi.fn()),
    );
    await act(async () => result.current.choose("/work/cloned"));
    expect(result.current.failedFrom).toBe("picker");
    await act(async () => result.current.reconnectSelected("/work/cloned"));
    expect(result.current.failedFrom).toBe("button");
    act(() => result.current.choose("/work/app"));
    expect(result.current.failedFrom).toBeNull();
    expect(result.current.failed).toBe(false);
  });

  it("reports a throwing follow-up on its own and still reports the reconnect", async () => {
    reconnectRepository.mockResolvedValue({ project: project("/work/cloned") });
    const onSelect = vi.fn(() => {
      throw new Error("select handler failed");
    });
    const { result } = renderHook(() =>
      useRepositoryReconnect([project("/work/app"), drifted], vi.fn(), onSelect),
    );
    await act(async () => result.current.choose("/work/cloned"));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(result.current.failed).toBe(false);
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "[keiko] coding workbench repository reconnect follow-up failed",
      expect.objectContaining({ kind: "other", correlationId: expect.any(String) }),
    );
    expect(reportClientDiagnostic).not.toHaveBeenCalledWith(
      "[keiko] coding workbench repository reconnect failed",
      expect.anything(),
    );
    expect(interactions()).toEqual([
      { interaction: "repository-reconnected", outcome: "selected" },
    ]);
  });

  it("ends a hung reconnect as a timeout failure and unlocks", async () => {
    vi.useFakeTimers();
    try {
      reconnectRepository.mockReturnValue(new Promise(() => undefined));
      const onSelect = vi.fn();
      const { result } = renderHook(() =>
        useRepositoryReconnect([project("/work/app"), drifted], vi.fn(), onSelect),
      );
      act(() => result.current.choose("/work/cloned"));
      expect(result.current.reconnecting).toBe(true);
      await act(async () => vi.advanceTimersByTimeAsync(RECONNECT_TIMEOUT_MS));
      expect(result.current.reconnecting).toBe(false);
      expect(result.current.failed).toBe(true);
      expect(onSelect).not.toHaveBeenCalled();
      expect(reportClientDiagnostic).toHaveBeenCalledWith(
        "[keiko] coding workbench repository reconnect failed",
        expect.objectContaining({ errorKind: "timeout" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the status region mounted and empty until a reconnect runs, and keeps focus", async () => {
    selectableRepositories.mockResolvedValue([project("/work/app"), drifted]);
    reconnectRepository.mockReturnValue(new Promise(() => undefined));
    const user = await openPicker();
    const region = screen.getByRole("status");
    expect(region).toBeEmptyDOMElement();
    await user.click(screen.getByRole("option", { name: /cloned, Changed since it was added/u }));
    expect(await screen.findByText("Reconnecting…")).toBeInTheDocument();
    expect(screen.getByRole("status")).toBe(region);
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toHaveFocus(),
    );
  });

  it("treats a reconnect that leaves the workspace unavailable as a failure", async () => {
    selectableRepositories.mockResolvedValue([project("/work/app"), drifted]);
    reconnectRepository.mockResolvedValue({ project: drifted });
    const onSelect = vi.fn();
    const user = await openPicker({ onSelect });
    const reads = selectableRepositories.mock.calls.length;
    await user.click(screen.getByRole("option", { name: /cloned, Changed since it was added/u }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not be reconnected/u);
    expect(onSelect).not.toHaveBeenCalled();
    expect(selectableRepositories.mock.calls).toHaveLength(reads);
    const call = reportClientDiagnostic.mock.calls.find(([message]) =>
      String(message).includes("reconnect failed"),
    );
    const detail = call?.[1] as { errorKind?: string; correlationId?: string } | undefined;
    expect(detail?.errorKind).toBe("conflict");
    expect(detail?.correlationId).toEqual(expect.any(String));
    expect(JSON.stringify(call)).not.toContain("/work/cloned");
  });

  it("clears the failure once a healthy folder is chosen", async () => {
    selectableRepositories.mockResolvedValue([project("/work/app"), drifted, project("/work/ok")]);
    reconnectRepository.mockRejectedValue(new ApiError("SERVICE_UNAVAILABLE", "redacted", 503));
    const user = await openPicker();
    await user.click(screen.getByRole("option", { name: /cloned, Changed since it was added/u }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await user.click(screen.getByRole("combobox", { name: "Choose coding repository" }));
    await user.click(screen.getByRole("option", { name: "ok, /work/ok" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  // Both invariants now live at the hook that owns them: the picker is locked during a reconnect,
  // so only a direct `choose` can repeat or overtake a choice.
  it("sends one request for a repeated choice of the same folder", () => {
    reconnectRepository.mockReturnValue(new Promise(() => undefined));
    const { result } = renderHook(() =>
      useRepositoryReconnect([project("/work/app"), drifted], vi.fn(), vi.fn()),
    );
    act(() => result.current.choose("/work/cloned"));
    act(() => result.current.choose("/work/cloned"));
    expect(reconnectRepository).toHaveBeenCalledTimes(1);
  });

  it("lets only the latest choice apply when an earlier reconnect resolves late", async () => {
    const other = { ...project("/work/other"), workspaceAvailable: false };
    const settle: Record<string, (value: unknown) => void> = {};
    reconnectRepository.mockImplementation(
      (path: string) =>
        new Promise((resolve) => {
          settle[path] = resolve;
        }),
    );
    const onSelect = vi.fn();
    const { result } = renderHook(() =>
      useRepositoryReconnect([project("/work/app"), drifted, other], vi.fn(), onSelect),
    );
    act(() => result.current.choose("/work/cloned"));
    act(() => result.current.choose("/work/other"));
    await act(async () => settle["/work/other"]?.({ project: project("/work/other") }));
    expect(onSelect).toHaveBeenCalledWith("/work/other");
    await act(async () => settle["/work/cloned"]?.({ project: project("/work/cloned") }));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("applies nothing when the picker unmounts during the reconnect", async () => {
    selectableRepositories.mockResolvedValue([project("/work/app"), drifted]);
    let settle: (value: unknown) => void = () => undefined;
    reconnectRepository.mockReturnValue(new Promise((resolve) => (settle = resolve)));
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const onSelect = vi.fn();
    const user = await openPicker({ onSelect });
    await user.click(screen.getByRole("option", { name: /cloned, Changed since it was added/u }));
    cleanup();
    const reads = selectableRepositories.mock.calls.length;
    settle({ project: project("/work/cloned") });
    await Promise.resolve();
    expect(onSelect).not.toHaveBeenCalled();
    expect(selectableRepositories.mock.calls).toHaveLength(reads);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("never reconnects a refused folder even when its workspace is not current", async () => {
    selectableRepositories.mockResolvedValue([
      project("/work/app"),
      {
        ...drifted,
        path: "/mnt/archive",
        name: "archive",
        readable: false,
        readDenial: "unresolvable-name",
      },
    ]);
    const onSelect = vi.fn();
    const user = await openPicker({ onSelect });
    const option = screen.getByRole("option", {
      name: "archive, /mnt/archive · choose to remove it from Keiko, unavailable",
    });
    await user.click(option);
    expect(reconnectRepository).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(
      await screen.findByRole("alertdialog", { name: "Remove archive from Keiko?" }),
    ).toBeInTheDocument();
  });

  it("shows a visible error and a body-free diagnostic when the reconnect fails", async () => {
    selectableRepositories.mockResolvedValue([project("/work/app"), drifted]);
    reconnectRepository.mockRejectedValue(new ApiError("SERVICE_UNAVAILABLE", "redacted", 503));
    const onSelect = vi.fn();
    const user = await openPicker({ onSelect });
    await user.click(screen.getByRole("option", { name: /cloned, Changed since it was added/u }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not be reconnected/u);
    expect(onSelect).not.toHaveBeenCalled();
    const call = reportClientDiagnostic.mock.calls.find(([message]) =>
      String(message).includes("reconnect failed"),
    );
    expect(call).toBeDefined();
    expect(JSON.stringify(call)).not.toContain("/work/cloned");
  });

  it("has no axe violations with a changed folder offered", async () => {
    selectableRepositories.mockResolvedValue([project("/work/app"), drifted]);
    await openPicker();
    expect(
      await axe(document.body, { rules: { region: { enabled: false } } }),
    ).toHaveNoViolations();
  });
});

// Opening the list while Keiko is still reading called the person's own project
// unavailable, and the workspace binding then closed the list under the pointer.
describe("the repository list while Keiko is still reading", () => {
  const ROOT = "/repos/plain-folder";

  it("says it is loading instead of calling the chosen project unavailable", async () => {
    const user = userEvent.setup();
    const catalog = deferred<ProjectWithAvailability[]>();
    selectableRepositories.mockReturnValue(catalog.promise);
    listBranches.mockResolvedValue(branchList(["main"]));
    renderSelector({ placement: "composer" });
    await user.click(screen.getByRole("combobox", { name: "Choose coding repository" }));

    const own = screen.getByRole("option", { name: /plain-folder/u });
    expect(own).toBeEnabled();
    expect(own).not.toHaveTextContent("unavailable");
    expect(screen.getByText("Loading repositories…")).toBeVisible();

    await act(async () => catalog.resolve([project(ROOT)]));
    expect(screen.getByRole("listbox")).toBeVisible();
    expect(screen.queryByText("Loading repositories…")).toBeNull();
  });

  it("keeps the open list while the workspace is bound, and takes a choice at once", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    selectableRepositories.mockResolvedValue([project(ROOT), project("/repos/other")]);
    listBranches.mockResolvedValue(branchList(["main"]));
    const view = renderSelector({ placement: "composer", onSelect });
    await user.click(screen.getByRole("combobox", { name: "Choose coding repository" }));

    view.rerender(selector({ placement: "composer", onSelect, busy: true }));
    const other = await screen.findByRole("option", { name: /other/u });
    await user.click(other);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("/repos/other");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("closes the open list when the field is locked, also after a wait", async () => {
    const user = userEvent.setup();
    selectableRepositories.mockResolvedValue([project(ROOT), project("/repos/other")]);
    listBranches.mockResolvedValue(branchList(["main"]));
    const view = renderSelector({ placement: "composer" });
    await user.click(screen.getByRole("combobox", { name: "Choose coding repository" }));
    view.rerender(selector({ placement: "composer", busy: true }));
    view.rerender(selector({ placement: "composer", locked: true }));

    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("takes a keyboard choice while the workspace is bound", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    selectableRepositories.mockResolvedValue([project(ROOT), project("/repos/other")]);
    listBranches.mockResolvedValue(branchList(["main"]));
    const view = renderSelector({ placement: "composer", onSelect });
    await user.click(screen.getByRole("combobox", { name: "Choose coding repository" }));
    await screen.findByRole("option", { name: /other/u });
    view.rerender(selector({ placement: "composer", onSelect, busy: true }));
    await user.keyboard("other{Enter}");
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("/repos/other");
  });

  it.each(["Choose coding repository", "Work in", "Choose coding branch"])(
    "closes the open list of %s when a change such as a start is under way",
    async (name) => {
      const user = userEvent.setup();
      selectableRepositories.mockResolvedValue([project(ROOT), project("/repos/other")]);
      listBranches.mockResolvedValue(branchList(["main", "dev"]));
      const view = renderSelector({ placement: "composer" });
      const trigger = screen.getByRole("combobox", { name });
      await waitFor(() => expect(trigger).toBeEnabled());
      await user.click(trigger);
      expect(screen.getByRole("listbox")).toBeVisible();
      view.rerender(selector({ placement: "composer", busy: "changing" }));
      expect(screen.queryByRole("listbox")).toBeNull();
      await user.click(trigger);
      expect(screen.queryByRole("listbox")).toBeNull();
    },
  );
});

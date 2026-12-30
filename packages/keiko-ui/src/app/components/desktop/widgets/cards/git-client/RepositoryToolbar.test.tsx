// Issue #3400 (epic #3384) — regression coverage for the "Connect to Chat" toolbar action.
//
// Before this change RepositoryToolbar had no way to reach Chat at all: `onConnectToChat` did not
// exist on its props, so no click could ever open the connect surface (git-chat-ui-mount item).

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";
import type { GitBranchListEntry } from "@/lib/api";
import type { GitRepositoryStatusResponse, ProjectWithAvailability } from "@/lib/types";
import { RepositoryToolbar, type RepositoryToolbarProps } from "./RepositoryToolbar";
import { deriveSyncView } from "./SyncControl";

const REPO: ProjectWithAvailability = {
  path: "/repos/alpha",
  name: "alpha",
  favorite: false,
  createdAt: 0,
  lastOpenedAt: 0,
  available: true,
  workspaceAvailable: true,
};

const BRANCHES: readonly GitBranchListEntry[] = [
  { name: "main", headRefHash: "aaa", current: true },
];

const STATUS: GitRepositoryStatusResponse = {
  schemaVersion: "1",
  root: REPO.path,
  state: "available",
  available: true,
  detached: false,
  clean: true,
  branch: "main",
  stagedCount: 0,
  unstagedCount: 0,
  untrackedCount: 0,
  conflictedCount: 0,
  changes: [],
  truncated: false,
  maxChanges: 50,
};

const SYNC_VIEW = deriveSyncView(null, false);

function baseProps(): Omit<
  RepositoryToolbarProps,
  "onOpenEditor" | "onOpenFiles" | "onConnectToChat"
> {
  return {
    repositories: [REPO],
    selectedPath: REPO.path,
    branches: BRANCHES,
    branchesLoading: false,
    branchesError: null,
    status: STATUS,
    branchBusy: false,
    syncView: SYNC_VIEW,
    syncBusy: false,
    syncOutcome: null,
    syncError: null,
    summaryError: null,
    summaryBusy: false,
    onSelectRepository: vi.fn(),
    onSwitchBranch: vi.fn(),
    onCreateBranch: vi.fn(),
    onRetryBranches: vi.fn(),
    onRunSync: vi.fn(),
    onRetrySummary: vi.fn(),
  };
}

it("uses the density-aware shared button size for sync", () => {
  render(<RepositoryToolbar {...baseProps()} />);
  const sync = screen.getByRole("button", { name: /^Run sync:/u });
  expect(sync).toHaveAttribute("data-variant", "primary");
  expect(sync).toHaveAttribute("data-size", "md");
});

it.each([
  ["Pull succeeded", false, "status"],
  ["Push failed", true, "alert"],
] as const)("keeps %s visible beside a failed Git summary", (message, failed, role) => {
  const summaryError = "Could not read the sync state.";
  const props = baseProps();
  render(
    <RepositoryToolbar
      {...props}
      syncView={{ ...props.syncView, readFailed: true, description: summaryError }}
      syncOutcome={{ message, failed }}
      summaryError={summaryError}
    />,
  );
  expect(screen.getByText(message)).toHaveAttribute("role", role);
  expect(screen.getByText(summaryError)).toHaveAttribute("role", "alert");
  expect(screen.getByRole("button", { name: /^Retry: /u })).toBeVisible();
});

describe("RepositoryToolbar — Connect to Chat", () => {
  it("renders no Connect to Chat button when the callback is not supplied", () => {
    render(<RepositoryToolbar {...baseProps()} />);
    expect(screen.queryByRole("button", { name: "Connect to Chat" })).not.toBeInTheDocument();
  });

  it("renders a Connect to Chat button and invokes the callback on click", () => {
    const onConnectToChat = vi.fn();
    render(<RepositoryToolbar {...baseProps()} onConnectToChat={onConnectToChat} />);
    const button = screen.getByRole("button", { name: "Connect to Chat" });
    button.click();
    expect(onConnectToChat).toHaveBeenCalledTimes(1);
  });

  it("never renders Connect to Chat before a repository is selected", () => {
    render(<RepositoryToolbar {...baseProps()} selectedPath={null} onConnectToChat={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Connect to Chat" })).not.toBeInTheDocument();
  });

  // #3390: with one repository connected, the toolbar was the operator's only surface and it had
  // no way to add another local checkout -- the connect panel (and with it the Add repository
  // dialog) only renders while nothing is bound. The Repository menu now carries that action.
  it("offers Add repository in the Repository menu and reports it without selecting a path", async () => {
    const user = userEvent.setup();
    const onAddRepository = vi.fn();
    const props = baseProps();
    render(<RepositoryToolbar {...props} onAddRepository={onAddRepository} />);
    await user.click(screen.getByRole("combobox", { name: "Repository" }));
    await user.click(await screen.findByRole("option", { name: "Add repository" }));
    expect(onAddRepository).toHaveBeenCalledTimes(1);
    expect(props.onSelectRepository).not.toHaveBeenCalled();
  });

  it("lists only repositories in the menu when the toolbar cannot add one", async () => {
    const user = userEvent.setup();
    render(<RepositoryToolbar {...baseProps()} />);
    await user.click(screen.getByRole("combobox", { name: "Repository" }));
    expect(await screen.findByRole("option", { name: /alpha/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Add repository" })).not.toBeInTheDocument();
  });

  // #4667: a repository whose location Keiko cannot read stays listed but cannot be opened.
  it("lists a repository whose location cannot be read as unavailable, never as a choice", async () => {
    const user = userEvent.setup();
    const locked: ProjectWithAvailability = {
      ...REPO,
      path: "/repos/locked",
      name: "locked",
      available: false,
      readable: false,
      readDenial: "unresolvable-name",
    };
    const props = { ...baseProps(), repositories: [REPO, locked] };
    render(<RepositoryToolbar {...props} />);
    await user.click(screen.getByRole("combobox", { name: "Repository" }));
    const option = await screen.findByRole("option", { name: /locked/ });
    expect(option).toBeDisabled();
    expect(option).toHaveTextContent("Unavailable");
    await user.click(option);
    expect(props.onSelectRepository).not.toHaveBeenCalled();
  });

  // A locked window keeps the Repository picker disabled so its bound task-workspace project cannot
  // be swapped out. The Add repository action must still reach the operator — otherwise a locked
  // window is the only surface and it hides that entry entirely (#3390 follow-up).
  it("keeps Add repository clickable when the Repository picker is locked", async () => {
    const user = userEvent.setup();
    const onAddRepository = vi.fn();
    const onSelectRepository = vi.fn();
    render(
      <RepositoryToolbar
        {...baseProps()}
        onSelectRepository={onSelectRepository}
        repositorySelectionLocked
        onAddRepository={onAddRepository}
      />,
    );

    // The disabled KeikoSelect must not carry the Add repository option (it could not be clicked
    // there anyway), and there must be a separate always-clickable button that fires the callback
    // without switching the bound project.
    const combobox = screen.getByRole("combobox", { name: "Repository" });
    expect(combobox).toHaveAttribute("disabled");

    const addButton = screen.getByRole("button", { name: "Add repository" });
    await user.click(addButton);
    expect(onAddRepository).toHaveBeenCalledTimes(1);
    expect(onSelectRepository).not.toHaveBeenCalled();
  });

  it("jest-axe: no violations with Connect to Chat, Open in Editor and Open Files all present", async () => {
    const { container } = render(
      <RepositoryToolbar
        {...baseProps()}
        onConnectToChat={vi.fn()}
        onOpenEditor={vi.fn()}
        onOpenFiles={vi.fn()}
      />,
    );
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });
});

describe("RepositoryToolbar — an unfinished Git operation", () => {
  it.each(["merge", "rebase", "cherry-pick", "revert"] as const)(
    "disables New branch and branch switching while a %s is in progress",
    (operationInProgress) => {
      render(
        <RepositoryToolbar
          {...baseProps()}
          branches={[...BRANCHES, { name: "dev", headRefHash: "bbb", current: false }]}
          status={{ ...STATUS, operationInProgress }}
        />,
      );
      const newBranch = screen.getByRole("button", { name: "New branch" });
      const switcher = screen.getByRole("button", { name: "Branch: main" });
      expect(newBranch).toBeDisabled();
      expect(switcher).toBeDisabled();
      expect(newBranch).toHaveAttribute("title", expect.stringContaining("Finish it or abort it"));
      expect(switcher).toHaveAttribute("title", expect.stringContaining("Finish it or abort it"));
    },
  );

  it("keeps both enabled when no operation is in progress", () => {
    render(
      <RepositoryToolbar
        {...baseProps()}
        branches={[...BRANCHES, { name: "dev", headRefHash: "bbb", current: false }]}
      />,
    );
    expect(screen.getByRole("button", { name: "New branch" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Branch: main" })).toBeEnabled();
  });
});

// U-35 (#4491): at a window width of about 530 px the Sync label overlapped the repository path and
// the sync status crowded the repository block. Each cell is bounded by the toolbar, its text
// columns may shrink, and the sync status wraps inside its own cell. jsdom has no layout:
// GitClient.module.css.test.ts pins those rules, and here the elements that need them carry them.
describe("RepositoryToolbar — narrow window layout (U-35)", () => {
  it("gives every toolbar cell the class that bounds it by the toolbar", () => {
    render(<RepositoryToolbar {...baseProps()} />);
    const cells = Array.from(screen.getByRole("banner").children).filter((child) =>
      /cmpCell/u.test(child.className),
    );
    expect(cells.length).toBeGreaterThanOrEqual(3);
    for (const cell of cells) expect(cell.className).toMatch(/cmpCell(?![A-Z])/u);
  });

  it("puts the sync status in the row that wraps inside its own cell", () => {
    render(<RepositoryToolbar {...baseProps()} />);
    const status = screen.getByRole("status");
    expect(status.className).toMatch(/cmpSyncStatus/u);
    expect(status.parentElement?.className).toMatch(/cmpSync(?![A-Z])/u);
  });
});

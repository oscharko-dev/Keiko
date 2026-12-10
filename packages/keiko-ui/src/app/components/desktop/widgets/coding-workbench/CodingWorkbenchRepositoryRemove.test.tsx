// A registered repository can be removed from Keiko from the composer's repository menu, after an
// explicit confirmation; a repository that holds Coding tasks asks a second, explicit question.

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { CODING_HISTORY_CHANGED } from "@/lib/coding-history-api";
import type { ProjectWithAvailability } from "@/lib/types";
import { CodingWorkbenchRepositorySelector } from "./CodingWorkbenchRepositorySelector";
import {
  ActiveWorkspaceProvider,
  type ActiveWorkspaceApi,
} from "../../context/ActiveWorkspaceContext";

const selectableRepositories = vi.hoisted(() => vi.fn());
vi.mock("./codingWorkbenchRepositories", () => ({ selectableRepositories }));

const deleteProject = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  deleteProject,
}));

const listBranches = vi.hoisted(() => vi.fn());
vi.mock("../cards/git-client/git-client-seam", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../cards/git-client/git-client-seam")>();
  return {
    ...actual,
    DEFAULT_GIT_CLIENT: { ...actual.DEFAULT_GIT_CLIENT, listBranches },
  };
});

const reportClientDiagnostic = vi.hoisted(() => vi.fn());
vi.mock("@/lib/client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic,
}));

function project(path: string): ProjectWithAvailability {
  return {
    path,
    name: path.split("/").at(-1) ?? path,
    favorite: false,
    createdAt: 1,
    lastOpenedAt: 1,
    available: true,
    workspaceAvailable: true,
  };
}

function activeWorkspace(refresh: () => Promise<boolean>): ActiveWorkspaceApi {
  const settled = (): Promise<boolean> => Promise.resolve(true);
  return {
    instances: [],
    activeBinding: null,
    activeInstance: null,
    activeRoot: null,
    loading: false,
    switching: false,
    error: null,
    inventoryUnavailable: false,
    refresh,
    switchTo: settled,
    clearActive: settled,
    pause: settled,
    resume: settled,
    prepareHandoff: settled,
    repair: settled,
    provision: settled,
  };
}

async function openMenu(
  locked = false,
  others: readonly ProjectWithAvailability[] = [],
  onSelect: (root: string) => void = vi.fn(),
  refresh: () => Promise<boolean> = vi.fn(() => Promise.resolve(true)),
): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup();
  selectableRepositories.mockResolvedValue([project("/work/app"), ...others]);
  listBranches.mockResolvedValue({
    schemaVersion: "1",
    root: "/work/app",
    state: "available",
    available: true,
    branches: [{ name: "main", headRefHash: "a".repeat(40), current: true }],
    truncated: false,
  });
  render(
    <ActiveWorkspaceProvider value={activeWorkspace(refresh)}>
      <CodingWorkbenchRepositorySelector
        root="/work/app"
        branch={null}
        location="local"
        locked={locked}
        onSelect={onSelect}
        onSelectBranch={vi.fn()}
        onSelectLocation={vi.fn()}
        onOpenGit={vi.fn()}
        placement="composer"
      />
    </ActiveWorkspaceProvider>,
  );
  const repository = screen.getByRole("combobox", { name: "Choose coding repository" });
  await waitFor(() => expect(repository).toBeEnabled());
  await user.click(repository);
  return user;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("Coding Workbench removes a repository from Keiko", () => {
  it("removes it after the confirmation and reloads the list", async () => {
    deleteProject.mockResolvedValue(undefined);
    const user = await openMenu();
    const loads = selectableRepositories.mock.calls.length;
    await user.click(screen.getByRole("option", { name: "Remove repository…" }));
    expect(screen.getByRole("alertdialog", { name: "Remove app from Keiko?" })).toBeInTheDocument();
    expect(deleteProject).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(deleteProject).toHaveBeenCalledTimes(1);
    expect(deleteProject).toHaveBeenCalledWith("/work/app", { removeCodingHistory: false });
    expect(selectableRepositories.mock.calls.length).toBeGreaterThan(loads);
  });

  it("tells an open Coding History that tasks went with the repository", async () => {
    deleteProject.mockResolvedValue(undefined);
    const changed = vi.fn();
    window.addEventListener(CODING_HISTORY_CHANGED, changed);
    try {
      const user = await openMenu();
      await user.click(screen.getByRole("option", { name: "Remove repository…" }));
      await user.click(screen.getByRole("button", { name: "Remove" }));
      await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    } finally {
      window.removeEventListener(CODING_HISTORY_CHANGED, changed);
    }
  });

  it("notifies nothing and records no diagnostic for a cancelled or confirmation-only answer", async () => {
    deleteProject.mockRejectedValueOnce(new ApiError("PROJECT_HAS_CODING_TASKS", "has tasks", 409));
    const changed = vi.fn();
    window.addEventListener(CODING_HISTORY_CHANGED, changed);
    try {
      const user = await openMenu();
      await user.click(screen.getByRole("option", { name: "Remove repository…" }));
      await user.click(screen.getByRole("button", { name: "Remove" }));
      await screen.findByRole("button", { name: "Remove with Coding tasks" });
      expect(changed).not.toHaveBeenCalled();
      expect(reportClientDiagnostic).not.toHaveBeenCalledWith(
        expect.stringContaining("repository removal failed"),
        expect.anything(),
      );
    } finally {
      window.removeEventListener(CODING_HISTORY_CHANGED, changed);
    }
  });

  it("ends the window's choice of a removed repository and tells the session it is gone", async () => {
    deleteProject.mockResolvedValue(undefined);
    const removed: unknown[] = [];
    const listener = (event: Event): void => {
      removed.push((event as CustomEvent<unknown>).detail);
    };
    window.addEventListener("keiko:project-removed", listener);
    try {
      const onSelect = vi.fn();
      const refresh = vi.fn(() => Promise.resolve(true));
      const user = await openMenu(false, [], onSelect, refresh);
      await user.click(screen.getByRole("option", { name: "Remove repository…" }));
      await user.click(screen.getByRole("button", { name: "Remove" }));
      await waitFor(() => expect(onSelect).toHaveBeenCalledWith(""));
      expect(removed).toEqual([{ projectPath: "/work/app" }]);
      // The binding the window still holds names the removed repository: read the server's again.
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keiko:project-removed", listener);
    }
  });

  it("removes nothing when the person cancels", async () => {
    const user = await openMenu();
    await user.click(screen.getByRole("option", { name: "Remove repository…" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(deleteProject).not.toHaveBeenCalled();
  });

  it("asks a second question when Coding tasks would go with it, then removes them too", async () => {
    deleteProject
      .mockRejectedValueOnce(new ApiError("PROJECT_HAS_CODING_TASKS", "has tasks", 409))
      .mockResolvedValueOnce(undefined);
    const user = await openMenu();
    await user.click(screen.getByRole("option", { name: "Remove repository…" }));
    await user.click(screen.getByRole("button", { name: "Remove" }));
    const second = await screen.findByRole("button", { name: "Remove with Coding tasks" });
    expect(deleteProject).toHaveBeenCalledTimes(1);
    await user.click(second);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(deleteProject).toHaveBeenLastCalledWith("/work/app", { removeCodingHistory: true });
  });

  it("names a Coding run that still holds the slot when it refuses the removal", async () => {
    deleteProject
      .mockRejectedValueOnce(new ApiError("PROJECT_HAS_CODING_TASKS", "has tasks", 409))
      .mockRejectedValueOnce(new ApiError("ACTIVE_RUN_CONFLICT", "run active", 409));
    const user = await openMenu();
    await user.click(screen.getByRole("option", { name: "Remove repository…" }));
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await user.click(await screen.findByRole("button", { name: "Remove with Coding tasks" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "A Coding run is still active or waits for you to confirm its recovery.",
    );
    expect(screen.getByRole("button", { name: "Remove with Coding tasks" })).toBeEnabled();
  });

  it("offers to remove a registration whose folder is gone when it is chosen", async () => {
    deleteProject.mockResolvedValue(undefined);
    const gone = { ...project("/work/moved-away"), available: false, workspaceAvailable: false };
    const onSelect = vi.fn();
    const refresh = vi.fn(() => Promise.resolve(true));
    const user = await openMenu(false, [gone], onSelect, refresh);
    await user.click(await screen.findByRole("option", { name: /moved-away/u }));
    expect(
      await screen.findByRole("alertdialog", { name: "Remove moved-away from Keiko?" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(deleteProject).toHaveBeenCalledWith("/work/moved-away", { removeCodingHistory: false });
    // The window keeps working in its own repository: only the gone registration left.
    expect(onSelect).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("keeps the dialog open and says so when the removal fails", async () => {
    deleteProject.mockRejectedValue(new ApiError("INTERNAL", "boom", 500));
    const user = await openMenu();
    await user.click(screen.getByRole("option", { name: "Remove repository…" }));
    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Keiko could not remove this repository.",
    );
    expect(screen.getByRole("button", { name: "Remove" })).toBeEnabled();
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "[keiko] coding workbench repository removal failed",
      expect.objectContaining({ kind: "other", correlationId: expect.any(String) }),
    );
  });
});

// A registered repository can be removed from Keiko from the composer's repository menu, after an
// explicit confirmation; a repository that holds Coding tasks asks a second, explicit question.

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { CODING_HISTORY_CHANGED } from "@/lib/coding-history-api";
import type { ProjectWithAvailability } from "@/lib/types";
import { CodingWorkbenchRepositorySelector } from "./CodingWorkbenchRepositorySelector";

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

async function openMenu(locked = false): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup();
  selectableRepositories.mockResolvedValue([project("/work/app")]);
  listBranches.mockResolvedValue({
    schemaVersion: "1",
    root: "/work/app",
    state: "available",
    available: true,
    branches: [{ name: "main", headRefHash: "a".repeat(40), current: true }],
    truncated: false,
  });
  render(
    <CodingWorkbenchRepositorySelector
      root="/work/app"
      branch={null}
      location="local"
      locked={locked}
      onSelect={vi.fn()}
      onSelectBranch={vi.fn()}
      onSelectLocation={vi.fn()}
      onOpenGit={vi.fn()}
      placement="composer"
    />,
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

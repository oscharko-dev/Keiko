import { act, render, screen, waitFor } from "@testing-library/react";
import { RECONNECT_TIMEOUT_MS } from "./useRepositoryReconnect";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectWithAvailability } from "@/lib/types";

import { CodingWorkbenchRepositorySelector } from "./CodingWorkbenchRepositorySelector";

const selectableRepositories = vi.hoisted(() => vi.fn());
vi.mock("./codingWorkbenchRepositories", () => ({ selectableRepositories }));

const listBranches = vi.hoisted(() => vi.fn());
vi.mock("../cards/git-client/git-client-seam", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../cards/git-client/git-client-seam")>();
  return { ...actual, DEFAULT_GIT_CLIENT: { ...actual.DEFAULT_GIT_CLIENT, listBranches } };
});

const reconnectProject = vi.hoisted(() => vi.fn());
const deleteProject = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  reconnectProject,
  deleteProject,
}));

const reportClientDiagnostic = vi.hoisted(() => vi.fn());
vi.mock("@/lib/client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic,
}));

const ROOT = "/repos/cloned-again";

function project(available: boolean, workspaceAvailable: boolean): ProjectWithAvailability {
  return {
    path: ROOT,
    name: "cloned-again",
    favorite: false,
    createdAt: 1,
    lastOpenedAt: 1,
    available,
    workspaceAvailable,
  };
}

function branchList(): unknown {
  return {
    schemaVersion: "1",
    root: ROOT,
    state: "available",
    available: true,
    branches: [{ name: "main", headRefHash: "a".repeat(40), current: true }],
    truncated: false,
  };
}

function renderSelector(onReconnected?: () => void): ReturnType<typeof render> {
  return render(
    <CodingWorkbenchRepositorySelector
      root={ROOT}
      branch={null}
      location="local"
      locked={false}
      onSelect={vi.fn()}
      onSelectBranch={vi.fn()}
      onSelectLocation={vi.fn()}
      onOpenGit={vi.fn()}
      onReconnected={onReconnected}
      placement="setup"
    />,
  );
}

afterEach(() => {
  vi.clearAllMocks();
});

// A repository deleted and cloned again at the same path stays registered but is no longer
// connected to its directory: the hint is there from the first render, without opening the picker,
// and one click reconnects it.
describe("CodingWorkbenchRepositorySelector reconnect action", () => {
  it("shows the hint and a Reconnect action on load, before the picker is opened", async () => {
    selectableRepositories.mockResolvedValue([project(true, false)]);
    listBranches.mockResolvedValue(branchList());
    renderSelector();
    // The text names the way out that is on screen: the Reconnect button, never a removal.
    const help = await screen.findByText(/The folder behind this repository changed/u);
    expect(help).toHaveTextContent(/Choose Reconnect repository/u);
    expect(help).not.toHaveTextContent(/remove/iu);
    expect(screen.getByRole("button", { name: "Reconnect repository" })).toBeEnabled();
  });

  it("reconnects in one click, reads the catalog again and tells the window", async () => {
    const user = userEvent.setup();
    selectableRepositories
      .mockResolvedValueOnce([project(true, false)])
      .mockResolvedValue([project(true, true)]);
    listBranches.mockResolvedValue(branchList());
    reconnectProject.mockResolvedValue({
      project: { ...project(true, true), workspaceRoot: ROOT },
    });
    const onReconnected = vi.fn();
    renderSelector(onReconnected);
    await user.click(await screen.findByRole("button", { name: "Reconnect repository" }));
    expect(reconnectProject).toHaveBeenCalledWith(ROOT);
    await waitFor(() => expect(onReconnected).toHaveBeenCalledTimes(1));
    expect(selectableRepositories).toHaveBeenCalledTimes(2);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Reconnect repository" })).toBeNull(),
    );
  });

  it("says in plain words that it could not reconnect, and does not tell the window", async () => {
    const user = userEvent.setup();
    selectableRepositories.mockResolvedValue([project(true, false)]);
    listBranches.mockResolvedValue(branchList());
    reconnectProject.mockRejectedValue(new Error("refused"));
    const onReconnected = vi.fn();
    renderSelector(onReconnected);
    await user.click(await screen.findByRole("button", { name: "Reconnect repository" }));
    expect(await screen.findByText(/could not reconnect this repository/u)).toBeInTheDocument();
    expect(onReconnected).not.toHaveBeenCalled();
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "[keiko] coding workbench repository reconnect failed",
      expect.objectContaining({ kind: "other" }),
    );
  });

  // #4667: removing the repository through the notice's own button left the notice and the button.
  it("takes the failure notice away once its repository is removed", async () => {
    const user = userEvent.setup();
    selectableRepositories.mockResolvedValue([project(true, false)]);
    listBranches.mockResolvedValue(branchList());
    reconnectProject.mockRejectedValue(new Error("refused"));
    deleteProject.mockResolvedValue(undefined);
    renderSelector();
    await user.click(await screen.findByRole("button", { name: "Reconnect repository" }));
    await screen.findByText(/could not reconnect this repository/u);
    await user.click(screen.getByRole("button", { name: "Remove repository…" }));
    await user.click(await screen.findByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(screen.queryByText(/could not reconnect this repository/u)).toBeNull(),
    );
    expect(deleteProject).toHaveBeenCalledWith(ROOT, { removeCodingHistory: false });
    expect(screen.queryByRole("button", { name: "Remove repository…" })).toBeNull();
  });

  it("shows the failure notice when the server answers but the workspace stays unavailable", async () => {
    const user = userEvent.setup();
    selectableRepositories.mockResolvedValue([project(true, false)]);
    listBranches.mockResolvedValue(branchList());
    reconnectProject.mockResolvedValue({ project: { workspaceAvailable: false } });
    const onReconnected = vi.fn();
    renderSelector(onReconnected);
    await user.click(await screen.findByRole("button", { name: "Reconnect repository" }));
    expect(await screen.findByText(/could not reconnect this repository/u)).toBeInTheDocument();
    expect(onReconnected).not.toHaveBeenCalled();
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "[keiko] coding workbench repository reconnect failed",
      expect.objectContaining({ errorKind: "conflict", correlationId: expect.any(String) }),
    );
  });

  it("ends a hung reconnect at the deadline with the failure notice", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      selectableRepositories.mockResolvedValue([project(true, false)]);
      listBranches.mockResolvedValue(branchList());
      reconnectProject.mockReturnValue(new Promise(() => undefined));
      renderSelector(vi.fn());
      await user.click(await screen.findByRole("button", { name: "Reconnect repository" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RECONNECT_TIMEOUT_MS);
      });
      expect(await screen.findByText(/could not reconnect this repository/u)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Reconnect repository" })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers no Reconnect for a repository that is gone from disk", async () => {
    selectableRepositories.mockResolvedValue([project(false, false)]);
    listBranches.mockResolvedValue(branchList());
    renderSelector();
    await screen.findByText(/Keiko cannot find this repository's folder/u);
    expect(screen.queryByRole("button", { name: "Reconnect repository" })).toBeNull();
  });
});

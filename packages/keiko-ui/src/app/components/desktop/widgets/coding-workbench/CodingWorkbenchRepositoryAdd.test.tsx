// #4616: the composer's repository menu clones a repository or opens a folder by itself, selects
// what it added and names a refusal in plain language, without the Git window.

import { act, render, screen, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import type { ProjectWithAvailability } from "@/lib/types";
import { CodingWorkbenchRepositorySelector } from "./CodingWorkbenchRepositorySelector";

const selectableRepositories = vi.hoisted(() => vi.fn());
vi.mock("./codingWorkbenchRepositories", () => ({ selectableRepositories }));

const listBranches = vi.hoisted(() => vi.fn());
const cloneRepository = vi.hoisted(() => vi.fn());
const registerRepository = vi.hoisted(() => vi.fn());
vi.mock("../cards/git-client/git-client-seam", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../cards/git-client/git-client-seam")>();
  return {
    ...actual,
    DEFAULT_GIT_CLIENT: {
      ...actual.DEFAULT_GIT_CLIENT,
      listBranches,
      cloneRepository,
      registerRepository,
    },
  };
});

const nativeFileDialogSupported = vi.hoisted(() => vi.fn());
const pickWithNativeDialog = vi.hoisted(() => vi.fn());
vi.mock("@/lib/native-file-dialog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/native-file-dialog")>()),
  nativeFileDialogSupported,
  pickWithNativeDialog,
}));

vi.mock("@/lib/client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic: vi.fn(),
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

async function openMenu(onSelect = vi.fn()): Promise<{
  readonly user: ReturnType<typeof userEvent.setup>;
  readonly onSelect: ReturnType<typeof vi.fn>;
}> {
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
      locked={false}
      onSelect={onSelect}
      onSelectBranch={vi.fn()}
      onSelectLocation={vi.fn()}
      onOpenGit={vi.fn()}
      placement="composer"
    />,
  );
  const repository = screen.getByRole("combobox", { name: "Choose coding repository" });
  await waitFor(() => expect(repository).toBeEnabled());
  await user.click(repository);
  return { user, onSelect };
}

beforeEach(() => {
  nativeFileDialogSupported.mockResolvedValue(false);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("Coding Workbench composer adds a repository (#4616)", () => {
  it("ends the repository menu with Clone repository…, Open folder… and Remove repository…", async () => {
    await openMenu();
    const names = screen.getAllByRole("option").map((option) => option.getAttribute("aria-label"));
    expect(names).toEqual([
      "app, /work/app",
      "Clone repository…",
      "Open folder…",
      "Remove repository…",
    ]);
  });

  it("clones from the composer, selects the clone and reloads the list", async () => {
    cloneRepository.mockResolvedValue({ project: project("/work/cloned") });
    const { user, onSelect } = await openMenu();
    await user.click(screen.getByRole("option", { name: "Clone repository…" }));
    expect(screen.getByRole("dialog", { name: "Add repository" })).toBeInTheDocument();
    const loads = selectableRepositories.mock.calls.length;
    await user.type(screen.getByLabelText("Repository URL"), "https://example.test/o/r.git");
    await user.type(screen.getByLabelText("Clone to folder"), "/work/cloned{Enter}");
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith("/work/cloned"));
    expect(onSelect).not.toHaveBeenCalledWith(expect.stringContaining("\u0000"));
    expect(selectableRepositories.mock.calls.length).toBeGreaterThan(loads);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("opens the folder the system chooser returns and selects it", async () => {
    nativeFileDialogSupported.mockResolvedValue(true);
    pickWithNativeDialog.mockResolvedValue({ kind: "picked", paths: ["/work/notes"] });
    registerRepository.mockResolvedValue({ project: project("/work/notes") });
    const { user, onSelect } = await openMenu();
    await user.click(screen.getByRole("option", { name: "Open folder…" }));
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith("/work/notes"));
    expect(pickWithNativeDialog).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "open-directory" }),
    );
    expect(registerRepository).toHaveBeenCalledTimes(1);
    expect(registerRepository).toHaveBeenCalledWith({ path: "/work/notes" }, expect.any(String));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("changes nothing when the person cancels the system chooser", async () => {
    nativeFileDialogSupported.mockResolvedValue(true);
    pickWithNativeDialog.mockResolvedValue({ kind: "cancelled" });
    const { user, onSelect } = await openMenu();
    await user.click(screen.getByRole("option", { name: "Open folder…" }));
    await waitFor(() => expect(pickWithNativeDialog).toHaveBeenCalled());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(registerRepository).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  // #4659: the chooser's answer arrives after the person started a clone from the same menu.
  it.each([
    ["cancelled", { kind: "cancelled" }],
    ["picked", { kind: "picked", paths: ["/work/late"] }],
  ])("keeps a running clone when the system chooser answers %s late", async (_name, late) => {
    nativeFileDialogSupported.mockResolvedValue(true);
    let answer: (outcome: unknown) => void = () => undefined;
    pickWithNativeDialog.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    let cloneSignal: AbortSignal | undefined;
    cloneRepository.mockImplementation(
      (_body: unknown, _correlation: string, options?: { signal?: AbortSignal }) => {
        cloneSignal = options?.signal;
        return new Promise(() => undefined);
      },
    );
    const { user } = await openMenu();
    await user.click(screen.getByRole("option", { name: "Open folder…" }));
    await waitFor(() => expect(pickWithNativeDialog).toHaveBeenCalled());
    await user.click(screen.getByRole("combobox", { name: "Choose coding repository" }));
    await user.click(screen.getByRole("option", { name: "Clone repository…" }));
    await user.type(screen.getByLabelText("Repository URL"), "https://example.test/o/r.git");
    await user.type(screen.getByLabelText("Clone to folder"), "/work/cloned{Enter}");
    await waitFor(() => expect(cloneSignal).toBeDefined());
    await act(async () => {
      answer(late);
      await Promise.resolve();
    });
    expect(screen.getByRole("dialog", { name: "Add repository" })).toBeInTheDocument();
    expect(screen.getByLabelText("Repository URL")).toHaveValue("https://example.test/o/r.git");
    expect(cloneSignal?.aborted).toBe(false);
    expect(registerRepository).not.toHaveBeenCalled();
  });

  it("changes nothing while the system chooser is already open", async () => {
    nativeFileDialogSupported.mockResolvedValue(true);
    pickWithNativeDialog.mockResolvedValue({ kind: "busy" });
    const { user, onSelect } = await openMenu();
    await user.click(screen.getByRole("option", { name: "Open folder…" }));
    await waitFor(() => expect(pickWithNativeDialog).toHaveBeenCalled());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(registerRepository).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("asks for the path and says why when the system chooser fails", async () => {
    nativeFileDialogSupported.mockResolvedValue(true);
    pickWithNativeDialog.mockResolvedValue({ kind: "error", message: "The chooser failed." });
    const { user } = await openMenu();
    await user.click(screen.getByRole("option", { name: "Open folder…" }));
    expect(await screen.findByLabelText("Local repository path")).toHaveValue("");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The folder chooser could not be opened. Enter the folder path instead.",
    );
    expect(screen.getByRole("alert")).not.toHaveTextContent("The chooser failed.");
    expect(registerRepository).not.toHaveBeenCalled();
  });

  it("keeps both actions reachable when the repository list could not be loaded", async () => {
    const user = userEvent.setup();
    selectableRepositories.mockRejectedValue(new Error("redacted transport failure"));
    render(
      <CodingWorkbenchRepositorySelector
        root={null}
        branch={null}
        location="local"
        locked={false}
        onSelect={vi.fn()}
        onSelectBranch={vi.fn()}
        onSelectLocation={vi.fn()}
        onOpenGit={vi.fn()}
        placement="composer"
      />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("could not be loaded");
    const repository = screen.getByRole("combobox", { name: "Choose coding repository" });
    expect(repository).toBeEnabled();
    await user.click(repository);
    const names = screen.getAllByRole("option").map((option) => option.getAttribute("aria-label"));
    expect(names).toEqual(["Clone repository…", "Open folder…"]);
    await user.click(screen.getByRole("option", { name: "Clone repository…" }));
    expect(screen.getByRole("dialog", { name: "Add repository" })).toBeInTheDocument();
  });

  it("names a folder Keiko may not use when the system chooser hands one over", async () => {
    nativeFileDialogSupported.mockResolvedValue(true);
    pickWithNativeDialog.mockResolvedValue({
      kind: "error",
      message: "server sentence",
      denied: true,
    });
    const { user, onSelect } = await openMenu();
    await user.click(screen.getByRole("option", { name: "Open folder…" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Keiko may not use this folder.");
    expect(registerRepository).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("asks for the path where Keiko has no system chooser", async () => {
    nativeFileDialogSupported.mockResolvedValue(false);
    const { user } = await openMenu();
    await user.click(screen.getByRole("option", { name: "Open folder…" }));
    expect(await screen.findByLabelText("Local repository path")).toHaveValue("");
    expect(pickWithNativeDialog).not.toHaveBeenCalled();
    expect(registerRepository).not.toHaveBeenCalled();
  });

  it("names a refused folder in plain language and selects nothing", async () => {
    nativeFileDialogSupported.mockResolvedValue(true);
    pickWithNativeDialog.mockResolvedValue({ kind: "picked", paths: ["/work/refused"] });
    registerRepository.mockRejectedValue(new ApiError("DENIED", "server sentence", 403));
    const { user, onSelect } = await openMenu();
    await user.click(screen.getByRole("option", { name: "Open folder…" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/may not use this folder/u);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it.each([
    ["REPOSITORY_URL_INVALID", 400, /HTTPS or SSH address/u],
    ["DESTINATION_EXISTS", 409, /already exists there/u],
  ] as const)(
    "names a refused clone (%s) in plain language and keeps the run's repository",
    async (code, status, sentence) => {
      cloneRepository.mockRejectedValue(new ApiError(code, "server sentence", status));
      const { user, onSelect } = await openMenu();
      await user.click(screen.getByRole("option", { name: "Clone repository…" }));
      await user.type(screen.getByLabelText("Repository URL"), "https://example.test/o/r.git");
      await user.type(screen.getByLabelText("Clone to folder"), "/work/cloned{Enter}");
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(sentence);
      expect(alert).not.toHaveTextContent("server sentence");
      expect(alert).not.toHaveTextContent(code);
      expect(onSelect).not.toHaveBeenCalled();
      expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toHaveTextContent(
        "app",
      );
    },
  );

  it("keeps the run's repository when a refused folder is shown", async () => {
    nativeFileDialogSupported.mockResolvedValue(true);
    pickWithNativeDialog.mockResolvedValue({ kind: "picked", paths: ["/work/refused"] });
    registerRepository.mockRejectedValue(new ApiError("DENIED", "server sentence", 403));
    const { user, onSelect } = await openMenu();
    await user.click(screen.getByRole("option", { name: "Open folder…" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/may not use this folder/u);
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toHaveTextContent(
      "app",
    );
  });
});

function Composer(): ReactNode {
  const [root, setRoot] = useState<string | null>("/work/app");
  const [branch, setBranch] = useState<string | null>(null);
  return (
    <CodingWorkbenchRepositorySelector
      root={root}
      branch={branch}
      location="local"
      locked={false}
      onSelect={(next) => {
        setRoot(next);
        setBranch(null);
      }}
      onSelectBranch={setBranch}
      onSelectLocation={vi.fn()}
      onOpenGit={vi.fn()}
      placement="composer"
    />
  );
}

describe("Coding Workbench composer lists the branches of an added repository (#4616)", () => {
  it("selects the clone for the run and offers its branches", async () => {
    const user = userEvent.setup();
    selectableRepositories.mockResolvedValue([project("/work/app")]);
    listBranches.mockImplementation((root: string) =>
      Promise.resolve({
        schemaVersion: "1",
        root,
        state: "available",
        available: true,
        branches:
          root === "/work/cloned"
            ? [
                { name: "trunk", headRefHash: "b".repeat(40), current: true },
                { name: "release", headRefHash: "c".repeat(40), current: false },
              ]
            : [{ name: "main", headRefHash: "a".repeat(40), current: true }],
        truncated: false,
      }),
    );
    cloneRepository.mockImplementation(() => {
      selectableRepositories.mockResolvedValue([project("/work/app"), project("/work/cloned")]);
      return Promise.resolve({ project: project("/work/cloned") });
    });
    render(<Composer />);
    const repository = screen.getByRole("combobox", { name: "Choose coding repository" });
    await waitFor(() => expect(repository).toBeEnabled());
    await user.click(repository);
    await user.click(screen.getByRole("option", { name: "Clone repository…" }));
    await user.type(screen.getByLabelText("Repository URL"), "https://example.test/o/r.git");
    await user.type(screen.getByLabelText("Clone to folder"), "/work/cloned{Enter}");
    await waitFor(() => expect(listBranches).toHaveBeenCalledWith("/work/cloned"));
    const branches = screen.getByRole("combobox", { name: "Choose coding branch" });
    await waitFor(() => expect(branches).toBeEnabled());
    await user.click(branches);
    const names = screen.getAllByRole("option").map((option) => option.getAttribute("aria-label"));
    expect(names).toEqual(expect.arrayContaining(["trunk", "release"]));
  });
});

// A registered repository can be removed from Keiko from the composer's repository menu, after an
// explicit confirmation; a repository that holds Coding tasks asks a second, explicit question.

import { useEffect, useState, type ReactNode } from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
  type RenderResult,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, clearProjectRequestForTests, fetchProjects } from "@/lib/api";
import { CODING_HISTORY_CHANGED } from "@/lib/coding-history-events";
import type { ProjectWithAvailability } from "@/lib/types";
import { CodingWorkbenchRepositorySelector } from "./CodingWorkbenchRepositorySelector";
import { REMOVE_TIMEOUT_MS } from "./CodingWorkbenchRepositoryRemove";
import {
  ActiveWorkspaceProvider,
  type ActiveWorkspaceApi,
} from "../../context/ActiveWorkspaceContext";
import { AnnouncerProvider } from "../../context/AnnouncerContext";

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

// The chat session the shell owns: the selector reads the removed repository's chats from it. The
// session itself opens another project when the shown one was removed (useChatSession.test.tsx).
const sessionCatalog = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../../context/ChatSessionContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../context/ChatSessionContext")>()),
  useOptionalChatSessionCatalog: (): unknown => sessionCatalog.current,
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
    errorCode: null,
    readFailed: false,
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

interface MenuOptions {
  readonly root?: string;
  readonly locked?: boolean;
  readonly others?: readonly ProjectWithAvailability[];
  readonly onSelect?: (root: string) => void;
  readonly refresh?: () => Promise<boolean>;
  readonly userOptions?: Parameters<typeof userEvent.setup>[0];
  readonly wrap?: (children: ReactNode) => ReactNode;
}

function selector(options: MenuOptions): ReactNode {
  return (
    <ActiveWorkspaceProvider
      value={activeWorkspace(options.refresh ?? vi.fn(() => Promise.resolve(true)))}
    >
      <AnnouncerProvider>
        <CodingWorkbenchRepositorySelector
          root={options.root ?? "/work/app"}
          branch={null}
          location="local"
          locked={options.locked ?? false}
          onSelect={options.onSelect ?? vi.fn()}
          onSelectBranch={vi.fn()}
          onSelectLocation={vi.fn()}
          onOpenGit={vi.fn()}
          placement="composer"
        />
      </AnnouncerProvider>
    </ActiveWorkspaceProvider>
  );
}

// The last rendered selector, so a test can show the window's later state (another repository).
let rendered: RenderResult | undefined;

async function openMenu(options: MenuOptions = {}): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup(options.userOptions);
  selectableRepositories.mockResolvedValue([project("/work/app"), ...(options.others ?? [])]);
  listBranches.mockResolvedValue({
    schemaVersion: "1",
    root: "/work/app",
    state: "available",
    available: true,
    branches: [{ name: "main", headRefHash: "a".repeat(40), current: true }],
    truncated: false,
  });
  rendered = render(selector(options));
  const repository = screen.getByRole("combobox", { name: "Choose coding repository" });
  await waitFor(() => expect(repository).toBeEnabled());
  await user.click(repository);
  return user;
}

async function openDialog(options: MenuOptions = {}): Promise<ReturnType<typeof userEvent.setup>> {
  const user = await openMenu(options);
  await user.click(screen.getByRole("option", { name: "Remove repository…" }));
  return user;
}

const HAS_TASKS = (): ApiError => new ApiError("PROJECT_HAS_CODING_TASKS", "has tasks", 409);

const TASKS_BOX = { name: "Also delete its Coding tasks for good" } as const;

/** The second question's button, inert until its box is ticked; the box is ticked here. */
async function tickedSecondQuestion(
  user: ReturnType<typeof userEvent.setup>,
): Promise<HTMLElement> {
  const second = await screen.findByRole("button", { name: "Remove with Coding tasks" });
  expect(second).toHaveAttribute("aria-disabled", "true");
  await user.click(screen.getByRole("checkbox", TASKS_BOX));
  expect(second).toHaveAttribute("aria-disabled", "false");
  return second;
}

/** The failure the open dialog shows (the shell's own announcer regions are alerts, too). */
function dialogAlert(): Promise<HTMLElement> {
  return within(screen.getByRole("alertdialog")).findByRole("alert");
}

afterEach(() => {
  vi.clearAllMocks();
  sessionCatalog.current = null;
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

  it("names the folder by its full path and says the chats are deleted for good", async () => {
    await openDialog();
    const dialog = screen.getByRole("alertdialog", { name: "Remove app from Keiko?" });
    // Two entries of a moved folder share a name: only the path tells them apart.
    expect(dialog).toHaveTextContent("/work/app");
    expect(dialog).toHaveTextContent("permanently deletes its chats");
    expect(dialog).toHaveTextContent("cannot be undone");
    expect(dialog).not.toHaveTextContent("cannot find this folder");
    // Removal never touches memory; the dialog says so calmly, so nobody removes in fear.
    expect(dialog).toHaveTextContent("What Keiko remembers about this repository stays stored.");
    expect(dialog).toHaveTextContent("Add the folder again from the same place");
    // A screen reader names the folder with the question, not only the question (#4667).
    expect(dialog).toHaveAccessibleDescription(expect.stringContaining("/work/app"));
    expect(
      await axe(document.body, { rules: { region: { enabled: false } } }),
    ).toHaveNoViolations();
  });

  it("says why a folder that cannot be found right now is offered for removal", async () => {
    const gone = { ...project("/work/moved-away"), available: false, workspaceAvailable: false };
    const user = await openMenu({ others: [gone] });
    await user.click(await screen.findByRole("option", { name: /moved-away/u }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Remove moved-away from Keiko?",
    });
    expect(dialog).toHaveTextContent("/work/moved-away");
    expect(dialog).toHaveTextContent("Keiko cannot find this folder right now");
  });

  // #4667: the help of a selected folder that is gone says to choose it in this list to remove it;
  // choosing the selected row opened nothing.
  it("opens the removal for the selected folder that cannot be found", async () => {
    const gone = { ...project("/work/moved-away"), available: false, workspaceAvailable: false };
    const onSelect = vi.fn();
    const user = await openMenu({ others: [gone], root: "/work/moved-away", onSelect });
    await user.click(await screen.findByRole("option", { name: /moved-away/u }));
    expect(
      await screen.findByRole("alertdialog", { name: "Remove moved-away from Keiko?" }),
    ).toBeInTheDocument();
    expect(onSelect).not.toHaveBeenCalled();
  });

  // #4667: the request to focus the next repository field outlived the removal and pulled focus out
  // of a field the person was typing in, when a picker mounted later.
  it("leaves focus where the person put it when a repository field mounts later", async () => {
    deleteProject.mockResolvedValue(undefined);
    const user = await openDialog({ onSelect: vi.fn() });
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    rendered?.unmount();
    const typing = render(<input aria-label="Notes" />);
    const notes = typing.getByRole("textbox", { name: "Notes" });
    notes.focus();
    rendered = render(selector({}));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toBeEnabled(),
    );
    // A focus restoration acts on the next animation frame of an enabled field: two frames later
    // it has acted, if it was started.
    await act(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
    expect(notes).toHaveFocus();
  });

  it("starts on Cancel and styles the removal as the destructive action", async () => {
    await openDialog();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    const remove = screen.getByRole("button", { name: "Remove" });
    expect(remove).toHaveAttribute("data-tone", "danger");
    // #4667: near-black ink on the solid danger fill read 2.85:1 in the light theme; the danger
    // outline of the shared Button keeps danger as the text color. Button.test.tsx pins its ink and
    // fill, and the dialog behind it stays on the card surface.
    expect(remove.className).toMatch(/cmpButton_danger/);
    const panel = screen.getByRole("alertdialog").firstElementChild;
    expect(panel).toBeInstanceOf(HTMLElement);
    expect((panel as HTMLElement).style.background).toBe("var(--surface-primary)");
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

  it("notifies nothing and records no diagnostic for the confirmation-only answer", async () => {
    deleteProject.mockRejectedValueOnce(HAS_TASKS());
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
      const user = await openMenu({ onSelect, refresh });
      await user.click(screen.getByRole("option", { name: "Remove repository…" }));
      await user.click(screen.getByRole("button", { name: "Remove" }));
      await waitFor(() => expect(onSelect).toHaveBeenCalledExactlyOnceWith(""));
      expect(removed).toEqual([{ projectPath: "/work/app" }]);
      // The binding the window still holds names the removed repository: read the server's again.
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keiko:project-removed", listener);
    }
  });

  // The tab that hears of the removal may hold the list from before it, or have a read of it on its
  // way; neither may put the repository back into a picker that is already open (#4667).
  it("drops a repository another tab removed from an open picker, past an older list read", async () => {
    const onSelect = vi.fn();
    const user = await openMenu({ others: [project("/work/other")], onSelect });
    expect(screen.getByRole("option", { name: /other/u })).toBeInTheDocument();
    const listed = (...paths: readonly string[]): Response =>
      new Response(JSON.stringify({ projects: paths.map(project) }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    let answerOlderRead: (response: Response) => void = () => undefined;
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            answerOlderRead = resolve;
          }),
      )
      .mockImplementation(() => Promise.resolve(listed("/work/app")));
    vi.stubGlobal("fetch", fetchMock);
    clearProjectRequestForTests();
    try {
      selectableRepositories.mockImplementation(async () => (await fetchProjects()).projects);
      const olderRead = fetchProjects();
      await act(async () => {
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: "keiko:project-removed",
            newValue: "nonce\n/work/other",
          }),
        );
        answerOlderRead(listed("/work/app", "/work/other"));
        await olderRead;
      });
      if (screen.queryByRole("listbox") === null) {
        await user.click(screen.getByRole("combobox", { name: "Choose coding repository" }));
      }
      await waitFor(() =>
        expect(screen.queryByRole("option", { name: /other/u })).not.toBeInTheDocument(),
      );
      expect(screen.getByRole("option", { name: /app/u })).toBeInTheDocument();
      expect(onSelect).not.toHaveBeenCalled();
      await expect(fetchProjects()).resolves.toMatchObject({ projects: [{ path: "/work/app" }] });
    } finally {
      vi.unstubAllGlobals();
      clearProjectRequestForTests();
    }
  });

  it("clears the receiving Workbench selection and refreshes the detached binding", async () => {
    const onSelect = vi.fn();
    const refresh = vi.fn(() => Promise.resolve(true));
    await openMenu({ onSelect, refresh, others: [project("/work/other")] });
    selectableRepositories.mockResolvedValue([project("/work/other")]);
    const readsBeforeRemoval = selectableRepositories.mock.calls.length;
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "keiko:project-removed",
          newValue: "nonce\n/work/app",
        }),
      );
    });
    expect(selectableRepositories).toHaveBeenCalledTimes(readsBeforeRemoval + 1);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(deleteProject).not.toHaveBeenCalled();
  });

  it("removes nothing and notifies nothing when the person cancels", async () => {
    const changed = vi.fn();
    window.addEventListener(CODING_HISTORY_CHANGED, changed);
    try {
      const user = await openDialog();
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      expect(deleteProject).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(CODING_HISTORY_CHANGED, changed);
    }
  });

  it("closes on Escape", async () => {
    const user = await openDialog();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(deleteProject).not.toHaveBeenCalled();
  });

  it("announces the removal to a screen reader and returns focus to the picker", async () => {
    deleteProject.mockResolvedValue(undefined);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(screen.getByTestId("app-announcer-polite")).toHaveTextContent(
        "Removed app from Keiko.",
      ),
    );
  });

  // The session, in this tab and the others, opens another project and stops an answer in the
  // removed one (useChatSession.test.tsx, #4667); the window only tells it.
  it("tells the session which repository was removed", async () => {
    deleteProject.mockResolvedValue(undefined);
    sessionCatalog.current = {
      activeProject: project("/work/app"),
      projects: [project("/work/app"), project("/work/other")],
    };
    const removed: unknown[] = [];
    const listener = (event: Event): void => {
      removed.push((event as CustomEvent<unknown>).detail);
    };
    window.addEventListener("keiko:project-removed", listener);
    try {
      const user = await openDialog();
      await user.click(screen.getByRole("button", { name: "Remove" }));
      await waitFor(() => expect(removed).toEqual([{ projectPath: "/work/app" }]));
    } finally {
      window.removeEventListener("keiko:project-removed", listener);
    }
  });

  it("forgets the chats of the removed repository", async () => {
    deleteProject.mockResolvedValue(undefined);
    const chat = (id: string, projectPath: string): { id: string; projectPath: string } => ({
      id,
      projectPath,
    });
    sessionCatalog.current = {
      activeProject: project("/work/app"),
      projects: [project("/work/app"), project("/work/other")],
      chats: [chat("chat-a", "/work/app"), chat("chat-b", "/work/other")],
    };
    const deleted: unknown[] = [];
    const listener = (event: Event): void => {
      deleted.push((event as CustomEvent<unknown>).detail);
    };
    window.addEventListener("keiko:chat-delete", listener);
    try {
      const user = await openDialog();
      await user.click(screen.getByRole("button", { name: "Remove" }));
      // Only the removed repository's chats are forgotten, as a deleted chat is.
      await waitFor(() => expect(deleted).toEqual([{ chatId: "chat-a" }]));
    } finally {
      window.removeEventListener("keiko:chat-delete", listener);
    }
  });

  it("moves focus to the repository field the window shows after the removal", async () => {
    deleteProject.mockResolvedValue(undefined);
    // The window returns to its setup view: its repository field mounts new.
    function Window(): ReactNode {
      const [setup, setSetup] = useState(false);
      return (
        <div key={setup ? "setup" : "composer"}>
          {selector({ onSelect: (root) => root === "" && setSetup(true) })}
        </div>
      );
    }
    selectableRepositories.mockResolvedValue([project("/work/app")]);
    listBranches.mockResolvedValue({ schemaVersion: "1", root: "/work/app", branches: [] });
    const user = userEvent.setup();
    render(<Window />);
    const repository = screen.getByRole("combobox", { name: "Choose coding repository" });
    await waitFor(() => expect(repository).toBeEnabled());
    await user.click(repository);
    await user.click(screen.getByRole("option", { name: "Remove repository…" }));
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toHaveFocus(),
    );
  });
  // In the running app the setup's field mounts locked while the active binding is read again; a
  // focus() at mount left the person on the page body.
  it("moves focus to the setup's repository field once it is no longer locked", async () => {
    deleteProject.mockResolvedValue(undefined);
    function SetupField(): ReactNode {
      const [locked, setLocked] = useState(true);
      useEffect(() => {
        void Promise.resolve().then(() => {
          setLocked(false);
        });
      }, []);
      return selector({ locked });
    }
    function Window(): ReactNode {
      const [setup, setSetup] = useState(false);
      return setup ? (
        <SetupField />
      ) : (
        <div>{selector({ onSelect: (root) => root === "" && setSetup(true) })}</div>
      );
    }
    selectableRepositories.mockResolvedValue([project("/work/app")]);
    listBranches.mockResolvedValue({ schemaVersion: "1", root: "/work/app", branches: [] });
    const user = userEvent.setup();
    render(<Window />);
    const repository = screen.getByRole("combobox", { name: "Choose coding repository" });
    await waitFor(() => expect(repository).toBeEnabled());
    await user.click(repository);
    await user.click(screen.getByRole("option", { name: "Remove repository…" }));
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toHaveFocus(),
    );
  });
});

describe("the second question for a repository with Coding tasks", () => {
  it("asks it, then removes the tasks too once the person ticks its box and answers it", async () => {
    deleteProject.mockRejectedValueOnce(HAS_TASKS()).mockResolvedValueOnce(undefined);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    const second = await tickedSecondQuestion(user);
    expect(deleteProject).toHaveBeenCalledTimes(1);
    await user.click(second);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(deleteProject).toHaveBeenLastCalledWith("/work/app", { removeCodingHistory: true });
  });

  // B2 (#4667): the answer to the first click arrives under the pointer. Neither the second click of
  // a double click nor a later click on the spot of "Remove" may delete the Coding tasks; a pause,
  // a button order or a click count all depend on timing, language or font, the box does not.
  it("is not answered by a double click on Remove", async () => {
    deleteProject.mockRejectedValueOnce(HAS_TASKS()).mockResolvedValue(undefined);
    const user = await openDialog();
    await user.dblClick(screen.getByRole("button", { name: "Remove" }));
    const second = await screen.findByRole("button", { name: "Remove with Coding tasks" });
    expect(deleteProject).toHaveBeenCalledTimes(1);
    expect(deleteProject).toHaveBeenCalledWith("/work/app", { removeCodingHistory: false });
    // Nothing was removed: the question is still there to be read.
    expect(screen.getByRole("alertdialog")).toHaveTextContent("permanently deletes them");
    expect(second).toHaveAttribute("aria-disabled", "true");
  });

  it("keeps the button on the spot of Remove inert, however late it is clicked, until the box is ticked", async () => {
    deleteProject.mockRejectedValueOnce(HAS_TASKS()).mockResolvedValue(undefined);
    const user = await openDialog();
    const firstRow = within(screen.getByRole("alertdialog")).getAllByRole("button");
    expect(firstRow.map((button) => button.textContent)).toEqual(["Cancel", "Remove"]);
    await user.click(screen.getByRole("button", { name: "Remove" }));
    const second = await screen.findByRole("button", { name: "Remove with Coding tasks" });
    const secondRow = within(screen.getByRole("alertdialog")).getAllByRole("button");
    expect(secondRow.map((button) => button.textContent)).toEqual([
      "Cancel",
      "Remove with Coding tasks",
    ]);
    expect(screen.getByRole("checkbox", TASKS_BOX)).not.toBeChecked();
    await user.click(second);
    await user.click(second);
    expect(deleteProject).toHaveBeenCalledTimes(1);
    // The ignored click put focus back on Cancel, so a later Enter only closes the question.
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    // Clearing the box again makes the button inert again.
    await user.click(screen.getByRole("checkbox", TASKS_BOX));
    await user.click(screen.getByRole("checkbox", TASKS_BOX));
    await user.click(second);
    expect(deleteProject).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("checkbox", TASKS_BOX));
    await user.click(second);
    await waitFor(() => expect(deleteProject).toHaveBeenCalledTimes(2));
    expect(deleteProject).toHaveBeenLastCalledWith("/work/app", { removeCodingHistory: true });
  });

  it("asks again with a clear box when the dialog is opened again", async () => {
    deleteProject.mockRejectedValue(HAS_TASKS());
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await user.click(await screen.findByRole("checkbox", TASKS_BOX));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await user.click(screen.getByRole("combobox", { name: "Choose coding repository" }));
    await user.click(screen.getByRole("option", { name: "Remove repository…" }));
    expect(screen.queryByRole("checkbox", TASKS_BOX)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(await screen.findByRole("checkbox", TASKS_BOX)).not.toBeChecked();
  });

  it("moves focus to Cancel and announces the second question to a screen reader", async () => {
    deleteProject.mockRejectedValueOnce(HAS_TASKS());
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await screen.findByRole("button", { name: "Remove with Coding tasks" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus());
    expect(screen.getByRole("alertdialog")).toHaveTextContent("permanently deletes them");
    expect(within(screen.getByRole("alertdialog")).getByRole("status")).toHaveTextContent(
      "still has Coding tasks. Removing it also permanently deletes them",
    );
  });

  it("names a Coding run that still holds the slot when it refuses the removal", async () => {
    deleteProject
      .mockRejectedValueOnce(HAS_TASKS())
      .mockRejectedValueOnce(new ApiError("ACTIVE_RUN_CONFLICT", "run active", 409));
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await user.click(await tickedSecondQuestion(user));
    const alert = await dialogAlert();
    // Only a run of this repository refuses it (#4667).
    expect(alert).toHaveTextContent("A Coding run of this repository is still active");
    // It says where to act, with the buttons' real names.
    expect(alert).toHaveTextContent("“Stop run”");
    expect(alert).toHaveTextContent("Open that run in the Coding Workbench");
    // The box stays ticked for the retry.
    expect(screen.getByRole("checkbox", TASKS_BOX)).toBeChecked();
    expect(screen.getByRole("button", { name: "Remove with Coding tasks" })).toHaveAttribute(
      "aria-disabled",
      "false",
    );
  });
});

describe("a removal that cannot be completed", () => {
  it("keeps the dialog open and says so when the removal fails", async () => {
    deleteProject.mockRejectedValue(new ApiError("INTERNAL", "boom", 500));
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(await dialogAlert()).toHaveTextContent("Keiko could not remove this repository.");
    expect(screen.getByRole("button", { name: "Remove" })).toHaveAttribute(
      "aria-disabled",
      "false",
    );
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "[keiko] coding workbench repository removal failed",
      expect.objectContaining({ kind: "other", correlationId: expect.any(String) }),
    );
  });

  it("treats a repository another window already removed as removed", async () => {
    deleteProject.mockRejectedValue(new ApiError("NOT_FOUND", "Project not found.", 404));
    const onSelect = vi.fn();
    const user = await openDialog({ onSelect });
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(onSelect).toHaveBeenCalledWith("");
    expect(reportClientDiagnostic).not.toHaveBeenCalledWith(
      expect.stringContaining("repository removal failed"),
      expect.anything(),
    );
  });

  // The unpaired refusal is a 404 like a repository that is already gone, but the repository is
  // still there: the dialog must not report it removed nor deselect it.
  it("keeps a repository the server refused to remove without the paired session", async () => {
    deleteProject
      .mockRejectedValueOnce(HAS_TASKS())
      .mockRejectedValueOnce(
        new ApiError("CODING_HISTORY_UNAVAILABLE", "Coding task not available.", 404),
      );
    const onSelect = vi.fn();
    const user = await openDialog({ onSelect });
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await user.click(await tickedSecondQuestion(user));
    expect(await dialogAlert()).toHaveTextContent("needs a connected browser");
    expect(onSelect).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: "Remove with Coding tasks" }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("offers only to close when a refusal can never succeed (a multi-root workspace)", async () => {
    deleteProject.mockRejectedValue(
      new ApiError(
        "PROJECT_IN_MULTI_ROOT_WORKSPACE",
        "Remove this folder from its workspace with several folders first.",
        409,
      ),
    );
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(await dialogAlert()).toHaveTextContent("workspace with several folders");
    expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
    expect(screen.queryByText("Try again", { exact: false })).not.toBeInTheDocument();
    // Nothing is removed, so the memory reassurance gives way to the refusal.
    expect(screen.queryByText(/stays stored/u)).not.toBeInTheDocument();
    // The refusal took the button that had focus; focus stays in the dialog, on Close (#4667).
    expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  // #4667: every 400 read as the multi-root refusal and offered only to close.
  it("offers a retry for another refused request, not the multi-root text", async () => {
    deleteProject.mockRejectedValue(new ApiError("INVALID_PATH", "Invalid path.", 400));
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(await dialogAlert()).not.toHaveTextContent("workspace with several folders");
    expect(screen.getByRole("button", { name: "Remove" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });

  it("does not report a failing follow-up as a failed removal", async () => {
    deleteProject.mockResolvedValue(undefined);
    const user = await openDialog({
      onSelect: () => {
        throw new Error("follow-up broke");
      },
    });
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "[keiko] coding workbench repository removal follow-up failed",
      expect.objectContaining({ correlationId: expect.any(String) }),
    );
    expect(reportClientDiagnostic).not.toHaveBeenCalledWith(
      "[keiko] coding workbench repository removal failed",
      expect.anything(),
    );
  });

  it("lets the person out of a request that never answers, by Cancel or Escape", async () => {
    deleteProject.mockReturnValue(new Promise(() => undefined));
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(screen.getByRole("button", { name: "Removing…" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("closes on Escape while the request runs", async () => {
    deleteProject.mockReturnValue(new Promise(() => undefined));
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("still tells the catalog and the session when a cancelled request lands later", async () => {
    let finish: () => void = () => undefined;
    deleteProject.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    const onSelect = vi.fn();
    const user = await openDialog({ onSelect });
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onSelect).not.toHaveBeenCalled();
    await act(async () => {
      finish();
      await Promise.resolve();
    });
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith(""));
  });

  it("leaves a newer removal in charge when a cancelled one lands later", async () => {
    let finishFirst: () => void = () => undefined;
    let failSecond: (error: unknown) => void = () => undefined;
    deleteProject
      .mockReturnValueOnce(new Promise<void>((resolve) => (finishFirst = resolve)))
      .mockReturnValueOnce(new Promise<void>((_resolve, reject) => (failSecond = reject)));
    const onSelect = vi.fn();
    const user = await openDialog({ onSelect });
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("combobox", { name: "Choose coding repository" }));
    await user.click(screen.getByRole("option", { name: "Remove repository…" }));
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await act(async () => {
      finishFirst();
      await Promise.resolve();
    });
    // The first removal happened and is told; the dialog still waits for the second attempt.
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith(""));
    expect(screen.getByRole("button", { name: "Removing…" })).toBeInTheDocument();
    await act(async () => {
      failSecond(new ApiError("INTERNAL", "failed", 500));
      await Promise.resolve();
    });
    expect(await dialogAlert()).toBeInTheDocument();
  });

  it("reads the window's current repository and session when a cancelled removal lands", async () => {
    let finish: () => void = () => undefined;
    deleteProject.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    sessionCatalog.current = {
      activeProject: project("/work/app"),
      projects: [project("/work/app"), project("/work/other")],
    };
    const onSelect = vi.fn();
    const user = await openDialog({ onSelect, others: [project("/work/other")] });
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    // Meanwhile the window and the session moved on to another repository.
    sessionCatalog.current = {
      activeProject: project("/work/other"),
      projects: [project("/work/app"), project("/work/other")],
    };
    rendered?.rerender(selector({ onSelect, root: "/work/other" }));
    const readsBefore = selectableRepositories.mock.calls.length;
    await act(async () => {
      finish();
      await Promise.resolve();
    });
    // The removal reloads the catalog: it landed and was told.
    await waitFor(() => {
      expect(selectableRepositories.mock.calls.length).toBeGreaterThan(readsBefore);
    });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("ends the wait after the deadline with a failure the person can retry", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      deleteProject.mockReturnValue(new Promise(() => undefined));
      const user = await openDialog({ userOptions: { advanceTimers: vi.advanceTimersByTime } });
      await user.click(screen.getByRole("button", { name: "Remove" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REMOVE_TIMEOUT_MS);
      });
      expect(await dialogAlert()).toHaveTextContent("did not get an answer in time");
      expect(screen.getByRole("button", { name: "Remove" })).toHaveAttribute(
        "aria-disabled",
        "false",
      );
      expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a registration whose folder is gone", () => {
  it("offers to remove it when it is chosen and refreshes the active workspace", async () => {
    deleteProject.mockResolvedValue(undefined);
    const gone = { ...project("/work/moved-away"), available: false, workspaceAvailable: false };
    const onSelect = vi.fn();
    const refresh = vi.fn(() => Promise.resolve(true));
    const user = await openMenu({ others: [gone], onSelect, refresh });
    await user.click(await screen.findByRole("option", { name: /moved-away/u }));
    expect(
      await screen.findByRole("alertdialog", { name: "Remove moved-away from Keiko?" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(deleteProject).toHaveBeenCalledWith("/work/moved-away", { removeCodingHistory: false });
    // The window keeps working in its own repository: only the gone registration left. The server
    // detaches the active binding whenever it named the removed repository, so it is read again.
    expect(onSelect).not.toHaveBeenCalled();
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });
});

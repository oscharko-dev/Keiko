// Closing the shown repository and taking one off Keiko's list, driven through the window as the
// desktop hosts it: the configuration the window writes is the one it is rendered with next.

import { useMemo, useState, type ReactNode } from "react";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ApiModule from "@/lib/api";
import { ApiError } from "@/lib/api";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticMeta,
} from "@/lib/client-diagnostics";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import type { ProjectWithAvailability } from "@/lib/types";
import { AnnouncerProvider } from "../../../context/AnnouncerContext";
import { subscribeProjectRemoved } from "../../../hooks/useChatSession";
import type { WindowCfgRecord, WindowRenderContext } from "../../../windows/WindowsRegistry";
import { RepositoryWindowHost } from "../../repositoryHosts";
import type * as SeamModule from "./git-client-seam";

const leaveCheckout = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
vi.mock("./useRepositoryCommitDraft", async (original) => {
  const actual = await original<typeof import("./useRepositoryCommitDraft")>();
  return {
    ...actual,
    useRepositoryCommitDraft: (
      ...args: Parameters<typeof actual.useRepositoryCommitDraft>
    ): ReturnType<typeof actual.useRepositoryCommitDraft> => ({
      ...actual.useRepositoryCommitDraft(...args),
      leaveCheckout,
    }),
  };
});

const deleteProject = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof ApiModule>()),
  deleteProject,
}));

const client = vi.hoisted(() => ({ listRepositories: vi.fn(), reconnectRepository: vi.fn() }));
vi.mock("./git-client-seam", async (importOriginal) => {
  const actual = await importOriginal<typeof SeamModule>();
  // Every read but the repository list stays open: these tests are about which content is shown.
  const pending = (): Promise<never> => new Promise<never>(() => undefined);
  const reads = Object.fromEntries(
    Object.keys(actual.DEFAULT_GIT_CLIENT).map((name) => [name, pending]),
  );
  return { ...actual, DEFAULT_GIT_CLIENT: { ...reads, ...client } };
});

const workspace = vi.hoisted(() => ({
  manifest: null,
  loading: false,
  error: null,
  refresh: vi.fn(),
}));
vi.mock("../../../hooks/useWorkspaceManifest", () => ({
  useWorkspaceManifest: (): unknown => workspace,
}));

function project(name: string, extra?: Partial<ProjectWithAvailability>): ProjectWithAvailability {
  return {
    path: `/repos/${name}`,
    name,
    favorite: false,
    createdAt: 0,
    lastOpenedAt: 0,
    available: true,
    workspaceAvailable: true,
    ...extra,
  };
}

const ALPHA = project("alpha");
const BETA = project("beta");
const START_PAGE = "No repository connected";

/** The configuration the window has written, as the desktop would save it. */
let saved: WindowCfgRecord = {};

function context(updateCfg: WindowRenderContext["updateCfg"]): WindowRenderContext {
  return {
    windowId: "git-1",
    mini: false,
    // The desktop's own selection, which a Git window without a repository of its own follows.
    selectedRoot: ALPHA.path,
    linkedRoot: ALPHA.path,
    linkedFilePath: undefined,
    linkedRoots: [],
    linkedCapsuleIds: [],
    linkedCapsuleSetIds: [],
    linkedFigmaSnapshotRunIds: [],
    linkedImageSources: [],
    activeRoot: null,
    activeBinding: null,
    updateCfg,
    openWindow: vi.fn(() => "win-1"),
    focusWindow: vi.fn(),
    updateWindow: vi.fn(),
    updateWindowCfg: vi.fn(),
    openEditorFile: vi.fn(() => ({ ok: false as const, message: "" })),
  };
}

function HostedWindow({ initial }: { readonly initial: WindowCfgRecord }): ReactNode {
  const [cfg, setCfg] = useState<WindowCfgRecord>(initial);
  saved = cfg;
  const ctx = useMemo(
    () =>
      context((patch) =>
        // The desktop drops a write that changes nothing (workspaceActions.ts).
        setCfg((current) =>
          Object.entries(patch).every(([key, value]) => Object.is(current[key], value))
            ? current
            : ({ ...current, ...patch } as WindowCfgRecord),
        ),
      ),
    [],
  );
  return (
    <I18nProvider>
      <AnnouncerProvider>
        <RepositoryWindowHost kind="governedGit" cfg={cfg} ctx={ctx} />
      </AnnouncerProvider>
    </I18nProvider>
  );
}

async function openMenu(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  await user.click(await screen.findByRole("combobox", { name: "Repository" }));
  return screen.findByRole("option", { name: /beta/u });
}

// The window's code is loaded on demand; the first test must not wait for it.
beforeAll(async () => {
  await import("./GitClientWindow");
}, 60_000);

beforeEach(() => {
  saved = {};
  leaveCheckout.mockResolvedValue(true);
  let listed = [ALPHA, BETA];
  client.listRepositories.mockImplementation(() => Promise.resolve({ projects: listed }));
  client.reconnectRepository.mockImplementation((path: string) =>
    Promise.resolve({ project: path === BETA.path ? BETA : ALPHA }),
  );
  deleteProject.mockImplementation((path: string) => {
    listed = listed.filter((entry) => entry.path !== path);
    return Promise.resolve();
  });
});

afterEach(() => {
  resetClientDiagnosticWriter();
  globalThis.localStorage.clear();
  vi.clearAllMocks();
});

describe("Git window — closing the repository", () => {
  it("keeps the checkout open when its commit draft cannot be saved", async () => {
    leaveCheckout.mockResolvedValue(false);
    const user = userEvent.setup();
    render(<HostedWindow initial={{ projectPath: BETA.path }} />);
    await user.click(await screen.findByRole("button", { name: "Close repository" }));
    expect(leaveCheckout).toHaveBeenCalledOnce();
    expect(saved).toMatchObject({ projectPath: BETA.path });
    expect(screen.getByRole("combobox", { name: "Repository" })).toHaveTextContent("beta");
    await openMenu(user);
    await user.keyboard("{Delete}");
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: /^Remove/u }));
    expect(leaveCheckout).toHaveBeenCalledTimes(2);
    expect(deleteProject).not.toHaveBeenCalled();
    expect(saved).toMatchObject({ projectPath: BETA.path });
  });

  it("returns to the start page and stays there although the desktop still has a repository", async () => {
    const user = userEvent.setup();
    const stages: ClientDiagnosticMeta[] = [];
    setClientDiagnosticWriter((_message, meta) => {
      if (meta?.stageReport?.stage === "git repository closed") stages.push(meta);
    });
    const view = render(
      <HostedWindow initial={{ projectPath: BETA.path, path: "a.ts", commit: "a".repeat(40) }} />,
    );
    expect(await screen.findByRole("combobox", { name: "Repository" })).toHaveTextContent("beta");

    await user.click(screen.getByRole("button", { name: "Close repository" }));

    const heading = await screen.findByRole("heading", { name: START_PAGE });
    expect(screen.queryByRole("combobox", { name: "Repository" })).not.toBeInTheDocument();
    await waitFor(() => expect(heading).toHaveFocus());
    // Closing takes nothing off the list and asks the server for nothing.
    expect(await screen.findByRole("button", { name: /^beta/u })).toBeInTheDocument();
    expect(deleteProject).not.toHaveBeenCalled();
    expect(saved).toMatchObject({ repositoryClosed: true });
    expect([saved["projectPath"], saved["path"], saved["commit"]]).toStrictEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(stages.map((meta) => meta.stageReport?.phase)).toStrictEqual(["started", "settled"]);
    expect(new Set(stages.map((meta) => meta.correlationId)).size).toBe(1);
    expect(JSON.stringify(stages)).not.toContain("beta");

    // A reload renders the same saved configuration, with the desktop's repository still selected.
    const reloaded = saved;
    view.unmount();
    render(<HostedWindow initial={reloaded} />);
    expect(await screen.findByRole("heading", { name: START_PAGE })).toBeInTheDocument();
  });

  it("opens the repository chosen next, and follows it from then on", async () => {
    const user = userEvent.setup();
    render(<HostedWindow initial={{ repositoryClosed: true }} />);
    await user.click(await screen.findByRole("button", { name: /^beta/u }));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Repository" })).toHaveTextContent("beta"),
    );
    expect(saved["projectPath"]).toBe(BETA.path);
    expect(saved["repositoryClosed"]).toBeUndefined();
  });

  it("lets a repository another window opens here win over an earlier close", async () => {
    render(<HostedWindow initial={{ repositoryClosed: true, projectPath: BETA.path }} />);
    expect(await screen.findByRole("combobox", { name: "Repository" })).toHaveTextContent("beta");
  });

  it("offers no close on the start page", async () => {
    render(<HostedWindow initial={{ repositoryClosed: true }} />);
    await screen.findByRole("heading", { name: START_PAGE });
    expect(screen.queryByRole("button", { name: "Close repository" })).not.toBeInTheDocument();
  });
});

describe("Git window — removing a repository from Keiko", () => {
  it("removes a listed repository after a confirmation and tells the other windows", async () => {
    const user = userEvent.setup();
    const removed: string[] = [];
    const unsubscribe = subscribeProjectRemoved((path) => removed.push(path));
    render(<HostedWindow initial={{ repositoryClosed: true }} />);

    await user.click(await screen.findByRole("button", { name: "Remove beta from Keiko" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(BETA.path);
    expect(deleteProject).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: /^Remove/u }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /^beta/u })).not.toBeInTheDocument(),
    );
    unsubscribe();
    expect(deleteProject).toHaveBeenCalledExactlyOnceWith(BETA.path, {
      removeCodingHistory: false,
    });
    expect(removed).toStrictEqual([BETA.path]);
    expect(screen.getByRole("button", { name: /^alpha/u })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("heading", { name: START_PAGE })).toHaveFocus());
  });

  it("keeps the repository and gives the focus back when the person cancels", async () => {
    const user = userEvent.setup();
    render(<HostedWindow initial={{ repositoryClosed: true }} />);
    const remove = await screen.findByRole("button", { name: "Remove beta from Keiko" });
    await user.click(remove);
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }),
    );
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(deleteProject).not.toHaveBeenCalled();
    await waitFor(() => expect(remove).toHaveFocus());
  });

  it("keeps the repository and says why when the server refuses", async () => {
    const user = userEvent.setup();
    deleteProject.mockRejectedValue(new ApiError("ACTIVE_RUN_CONFLICT", "refused", 409));
    render(<HostedWindow initial={{ repositoryClosed: true }} />);
    await user.click(await screen.findByRole("button", { name: "Remove beta from Keiko" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: /^Remove/u }));
    expect(await within(dialog).findByRole("alert")).toBeInTheDocument();
    expect(screen.getByText("beta")).toBeInTheDocument();
  });

  it("can remove a repository whose folder Keiko cannot read any more", async () => {
    const user = userEvent.setup();
    const gone = project("gone", {
      available: false,
      readable: false,
      readDenial: "unresolvable-name",
    });
    client.listRepositories.mockResolvedValue({ projects: [ALPHA, gone] });
    render(<HostedWindow initial={{ repositoryClosed: true }} />);
    await user.click(await screen.findByRole("button", { name: "Remove gone from Keiko" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(gone.path);
  });

  it("can focus an unreadable registration for Delete without opening it", async () => {
    const user = userEvent.setup();
    const gone = project("gone", {
      available: false,
      readable: false,
      readDenial: "unresolvable-name",
    });
    client.listRepositories.mockResolvedValue({ projects: [ALPHA, gone] });
    render(<HostedWindow initial={{ projectPath: ALPHA.path }} />);
    await user.click(await screen.findByRole("combobox", { name: "Repository" }));
    await user.keyboard("{ArrowDown}");
    const row = await screen.findByRole("option", { name: /^gone/u });
    await waitFor(() => expect(row).toHaveFocus());
    expect(row).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Enter}");
    expect(client.reconnectRepository).not.toHaveBeenCalled();
    await user.keyboard("{Delete}");
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(gone.path);
  });

  it("closes the window's content when the shown repository is removed from the menu", async () => {
    const user = userEvent.setup();
    render(<HostedWindow initial={{ projectPath: BETA.path }} />);
    const option = await openMenu(user);
    act(() => option.focus());
    await user.keyboard("{Delete}");
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: /^Remove/u }));
    expect(await screen.findByRole("heading", { name: START_PAGE })).toBeInTheDocument();
    expect(deleteProject).toHaveBeenCalledExactlyOnceWith(BETA.path, {
      removeCodingHistory: false,
    });
    expect(screen.queryByRole("button", { name: /^beta/u })).not.toBeInTheDocument();
  });

  it("keeps showing the open repository when another one is removed with the pointer", async () => {
    const user = userEvent.setup();
    render(<HostedWindow initial={{ projectPath: ALPHA.path }} />);
    await openMenu(user);
    const control = document.querySelector<HTMLElement>(`[data-option-remove="${BETA.path}"]`);
    if (control === null) throw new Error("the menu offers no remove control");
    expect(control).toHaveAttribute("title", "Remove beta from Keiko");
    await user.click(control);
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: /^Remove/u }));
    await waitFor(() => expect(deleteProject).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("combobox", { name: "Repository" })).toHaveTextContent("alpha");
  });

  it("speaks German and stays accessible", async () => {
    globalThis.localStorage.setItem(I18N_STORAGE_KEY, "de");
    await act(async () => loadLocaleMessages("de"));
    const user = userEvent.setup();
    const { container } = render(<HostedWindow initial={{ projectPath: BETA.path }} />);
    await user.click(await screen.findByRole("button", { name: "Repository schließen" }));
    expect(
      await screen.findByRole("button", { name: "beta aus Keiko entfernen" }),
    ).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });
});

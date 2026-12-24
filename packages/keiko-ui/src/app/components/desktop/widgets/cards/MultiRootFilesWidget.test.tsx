import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  WorkspaceManifest,
  WorkspaceRootDescriptor,
  WorkspaceRootRef,
} from "@oscharko-dev/keiko-contracts";
import { WORKSPACE_TRUST_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/workspace-trust";
import { I18nProvider } from "@/lib/i18n";
import type { WorkspaceManifestView } from "../../hooks/useWorkspaceManifest";
import type { OpenEditorFileResult } from "../../hooks/useWorkspace.types";
import { fetchProjects } from "../../../../../lib/api";
import { MultiRootFilesWidget } from "./MultiRootFilesWidget";

const rootGroupCss = readFileSync(
  join(import.meta.dirname, "MultiRootFilesWidget.module.css"),
  "utf8",
).replace(/\s+/g, " ");

vi.mock("../../../../../lib/api", () => ({
  fetchProjects: vi.fn().mockResolvedValue({
    projects: [{ id: "p3", name: "Repo C", path: "/repo-c", available: true }],
  }),
}));

vi.mock("../../workspace-trust/useWorkspaceTrust", () => ({
  useWorkspaceTrust: (projectId: string) => ({
    status: {
      kind: "workspace-trust-status",
      schemaVersion: WORKSPACE_TRUST_SCHEMA_VERSION,
      projectId,
      trust: projectId === "/repo-a" ? "trusted" : "restricted",
      decidedBy: "server",
      reason: projectId === "/repo-a" ? "human-grant" : "human-revocation",
      revision: 1,
    },
  }),
}));

type ReportActiveFile = (
  path: string | null,
  root: string | null,
  activeDirectoryPath?: string | null,
) => void;
// What each root's tree would report, by root, so a test can drive it.
const reports = vi.hoisted(() => new Map<string, unknown>());

vi.mock("./FilesWidget", () => ({
  FilesWidget: ({
    root,
    onOpenFile,
    onActiveFileChange,
  }: {
    readonly root: string;
    readonly onOpenFile: (root: string, path: string) => OpenEditorFileResult | void;
    readonly onActiveFileChange: unknown;
  }) => (
    <div
      role="tree"
      aria-label={`Files ${root}`}
      data-report={String(reports.set(root, onActiveFileChange).size)}
    >
      {root === "/repo-a" ? null : (
        <button
          type="button"
          role="treeitem"
          aria-selected="false"
          onClick={(event) => {
            const result = onOpenFile(root, "src/app.ts");
            event.currentTarget.dataset.opened = String(result?.ok);
          }}
        >
          Open {root}
        </button>
      )}
    </div>
  ),
}));

function root(
  rootRef: string,
  canonicalRoot: string,
  displayName: string,
): WorkspaceRootDescriptor {
  return {
    rootRef: rootRef as WorkspaceRootRef,
    canonicalRoot,
    displayName,
    identityDigest: "a".repeat(64) as WorkspaceRootDescriptor["identityDigest"],
    sourceDigest: { outcome: "absent" },
  };
}

function manifest(
  roots: readonly WorkspaceRootDescriptor[] = [
    root("root-a", "/repo-a", "Repo A"),
    root("root-b", "/repo-b", "Repo B"),
  ],
): WorkspaceManifest {
  return {
    kind: "workspace-manifest",
    schemaVersion: 1,
    manifestRef: "manifest-a" as WorkspaceManifest["manifestRef"],
    manifestDigest: "b".repeat(64) as WorkspaceManifest["manifestDigest"],
    workspaceId: "workspace-a",
    revision: 1,
    roots,
    focusedRootRef: roots[0]!.rootRef,
  };
}

function workspace(current: WorkspaceManifest): WorkspaceManifestView {
  return {
    manifest: current,
    pathReadAuthority: "available",
    loading: false,
    mutating: false,
    issue: null,
    refresh: vi.fn(async () => undefined),
    addRoot: vi.fn(async () => true),
    removeRoot: vi.fn(async () => true),
    reorderRoots: vi.fn(async () => true),
    focusRoot: vi.fn(async () => true),
  };
}

afterEach(() => vi.clearAllMocks());

describe("MultiRootFilesWidget", () => {
  it("renders every root, trust state, and root-management action", async () => {
    const current = manifest();
    const view = workspace(current);
    const onOpenFile = vi
      .fn()
      .mockReturnValueOnce({ ok: false, message: "workspace full" })
      .mockReturnValueOnce({ ok: true, windowId: "editor-1" });
    const user = userEvent.setup();
    render(
      <I18nProvider>
        <MultiRootFilesWidget
          manifest={current}
          workspace={view}
          onActiveFileChange={vi.fn()}
          onOpenFile={onOpenFile}
          onOpenGitDelivery={vi.fn()}
        />
      </I18nProvider>,
    );
    await screen.findByRole("option", { name: "Repo C" });

    expect(screen.getByRole("button", { name: "Repo A /repo-a" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(screen.getByLabelText("Trusted workspace")).toBeVisible();
    expect(screen.getByLabelText("Restricted Mode")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Focus root: Repo B" }));
    expect(view.focusRoot).toHaveBeenCalledWith("root-b");
    await user.click(screen.getByRole("button", { name: "Move root up: Repo B" }));
    expect(view.reorderRoots).toHaveBeenCalledWith("root-b", ["root-b", "root-a"]);
    await user.click(screen.getByRole("button", { name: "Remove root: Repo B" }));
    expect(view.removeRoot).toHaveBeenCalledWith("root-b", "root-b");
    vi.mocked(view.focusRoot).mockClear();
    const openFile = screen.getByRole("treeitem", { name: "Open /repo-b" });
    await user.click(openFile);
    expect(openFile).toHaveAttribute("data-opened", "false");
    expect(view.focusRoot).not.toHaveBeenCalled();

    await user.click(openFile);
    expect(onOpenFile).toHaveBeenCalledWith("/repo-b", "src/app.ts");
    expect(openFile).toHaveAttribute("data-opened", "true");
    expect(view.focusRoot).toHaveBeenCalledExactlyOnceWith("root-b");
  });

  it("starts every root toggle's and action's accessible name with its visible text", async () => {
    // WCAG 2.5.3 (axe 4.14 `label-content-name-mismatch`, serious). A treeitem's visible text is
    // its whole DOM subtree, so a root that holds its own file tree cannot be a treeitem: each
    // root is a disclosure whose toggle is named by its visible name and path.
    const current = manifest();
    const { container } = render(
      <I18nProvider>
        <MultiRootFilesWidget
          manifest={current}
          workspace={workspace(current)}
          onActiveFileChange={vi.fn()}
          onOpenFile={vi.fn()}
          onOpenGitDelivery={vi.fn()}
        />
      </I18nProvider>,
    );
    await screen.findByRole("option", { name: "Repo C" });
    const words = (text: string | null): string[] =>
      (text ?? "")
        .normalize("NFKD")
        .toLowerCase()
        .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
        .trim()
        .split(" ")
        .filter((word) => word.length > 0);
    const groups = Array.from(container.querySelectorAll<HTMLElement>("[data-root-group]"));
    expect(groups).toHaveLength(2);
    expect(container.querySelector("[role='treeitem'][data-root-group]")).toBeNull();
    for (const group of groups) {
      expect(group).toHaveAttribute("role", "listitem");
      for (const button of Array.from(group.querySelectorAll<HTMLElement>("button[aria-label]"))) {
        const visible = words(button.textContent);
        expect(words(button.getAttribute("aria-label")).slice(0, visible.length)).toEqual(visible);
      }
      const toggle = group.querySelector<HTMLElement>("button[data-root-group-header]");
      expect(toggle).not.toHaveAttribute("aria-label");
      const controlled = toggle?.getAttribute("aria-controls") ?? "";
      expect(document.getElementById(controlled)?.querySelector("[role='tree']")).not.toBeNull();
    }
    expect(screen.getByRole("button", { name: "Focused: root Repo A" })).toHaveTextContent(
      "Focused",
    );
  });

  it("does not offer a project the server refuses to read as a root to add", async () => {
    vi.mocked(fetchProjects).mockResolvedValueOnce({
      projects: [
        {
          path: "/keiko-state",
          name: "State",
          favorite: false,
          createdAt: 1,
          lastOpenedAt: 1,
          available: true,
          readable: false,
        },
        {
          path: "/repo-c",
          name: "Repo C",
          favorite: false,
          createdAt: 1,
          lastOpenedAt: 1,
          available: true,
        },
      ],
    });
    const current = manifest();
    render(
      <I18nProvider>
        <MultiRootFilesWidget
          manifest={current}
          workspace={workspace(current)}
          onActiveFileChange={vi.fn()}
          onOpenFile={vi.fn()}
          onOpenGitDelivery={vi.fn()}
        />
      </I18nProvider>,
    );
    await screen.findByRole("option", { name: "Repo C" });
    expect(screen.queryByRole("option", { name: "State" })).toBeNull();
  });

  it("uses roving tabindex with ArrowUp, ArrowDown, Home, and End across root groups", async (): Promise<void> => {
    const current = manifest();
    render(
      <I18nProvider>
        <MultiRootFilesWidget
          manifest={current}
          workspace={workspace(current)}
          onActiveFileChange={vi.fn()}
          onOpenFile={vi.fn()}
          onOpenGitDelivery={vi.fn()}
        />
      </I18nProvider>,
    );
    await screen.findByRole("option", { name: "Repo C" });
    const rootA = screen.getByRole("button", { name: "Repo A /repo-a" });
    const rootB = screen.getByRole("button", { name: "Repo B /repo-b" });

    expect(rootA).toHaveAttribute("tabindex", "0");
    expect(rootB).toHaveAttribute("tabindex", "-1");
    rootA.focus();
    fireEvent.keyDown(rootA, { key: "ArrowUp" });
    expect(rootA).toHaveFocus();
    fireEvent.keyDown(rootA, { key: "ArrowDown" });
    expect(rootB).toHaveFocus();
    expect(rootA).toHaveAttribute("tabindex", "-1");
    expect(rootB).toHaveAttribute("tabindex", "0");
    fireEvent.keyDown(rootB, { key: "ArrowUp" });
    expect(rootA).toHaveFocus();
    fireEvent.keyDown(rootA, { key: "End" });
    expect(rootB).toHaveFocus();
    fireEvent.keyDown(rootB, { key: "ArrowDown" });
    expect(rootB).toHaveFocus();
    fireEvent.keyDown(rootB, { key: "Home" });
    expect(rootA).toHaveFocus();
    fireEvent.keyDown(rootA, { key: "ArrowLeft" });
    expect(rootA).toHaveAttribute("aria-expanded", "false");
    fireEvent.keyDown(rootA, { key: "ArrowRight" });
    expect(rootA).toHaveAttribute("aria-expanded", "true");
  });

  it("supports tree keys from the expanded-state control", async (): Promise<void> => {
    const current = manifest();
    const { container } = render(
      <I18nProvider>
        <MultiRootFilesWidget
          manifest={current}
          workspace={workspace(current)}
          onActiveFileChange={vi.fn()}
          onOpenFile={vi.fn()}
          onOpenGitDelivery={vi.fn()}
        />
      </I18nProvider>,
    );
    await screen.findByRole("option", { name: "Repo C" });
    const headers = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button[data-root-group-header]"),
    );
    const rootA = screen.getByRole("button", { name: "Repo A /repo-a" });
    const rootB = screen.getByRole("button", { name: "Repo B /repo-b" });
    const rootBHeader = headers[1]!;

    rootBHeader.focus();
    fireEvent.keyDown(rootBHeader, { key: "ArrowLeft" });
    expect(rootBHeader).toHaveAttribute("aria-expanded", "false");
    expect(rootB).toHaveAttribute("aria-expanded", "false");
    fireEvent.keyDown(rootBHeader, { key: "ArrowRight" });
    expect(rootBHeader).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(rootBHeader, { key: "ArrowUp" });
    expect(rootA).toHaveFocus();
  });

  it("leaves nested file-tree key events with the nested tree", async (): Promise<void> => {
    const current = manifest();
    render(
      <I18nProvider>
        <MultiRootFilesWidget
          manifest={current}
          workspace={workspace(current)}
          onActiveFileChange={vi.fn()}
          onOpenFile={vi.fn()}
          onOpenGitDelivery={vi.fn()}
        />
      </I18nProvider>,
    );
    await screen.findByRole("option", { name: "Repo C" });
    const nestedFile = screen.getByRole("treeitem", { name: "Open /repo-b" });

    nestedFile.focus();
    fireEvent.keyDown(nestedFile, { key: "ArrowUp" });

    expect(nestedFile).toHaveFocus();
  });

  it("synchronizes the roving tab stop when the focused root changes", async (): Promise<void> => {
    const current = manifest();
    const { rerender } = render(
      <I18nProvider>
        <MultiRootFilesWidget
          manifest={current}
          workspace={workspace(current)}
          onActiveFileChange={vi.fn()}
          onOpenFile={vi.fn()}
          onOpenGitDelivery={vi.fn()}
        />
      </I18nProvider>,
    );
    await screen.findByRole("option", { name: "Repo C" });
    const rootA = screen.getByRole("button", { name: "Repo A /repo-a" });
    const rootB = screen.getByRole("button", { name: "Repo B /repo-b" });
    const next = {
      ...current,
      revision: current.revision + 1,
      focusedRootRef: current.roots[1]!.rootRef,
    };

    rerender(
      <I18nProvider>
        <MultiRootFilesWidget
          manifest={next}
          workspace={workspace(next)}
          onActiveFileChange={vi.fn()}
          onOpenFile={vi.fn()}
          onOpenGitDelivery={vi.fn()}
        />
      </I18nProvider>,
    );

    expect(rootA).toHaveAttribute("tabindex", "-1");
    expect(rootB).toHaveAttribute("tabindex", "0");
  });

  it("exposes expanded state on the focusable root control", async (): Promise<void> => {
    const current = manifest();
    const { container } = render(
      <I18nProvider>
        <MultiRootFilesWidget
          manifest={current}
          workspace={workspace(current)}
          onActiveFileChange={vi.fn()}
          onOpenFile={vi.fn()}
          onOpenGitDelivery={vi.fn()}
        />
      </I18nProvider>,
    );
    await screen.findByRole("option", { name: "Repo C" });
    const headers = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button[data-root-group-header]"),
    );
    const rootB = headers[1]!;

    expect(rootB).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(rootB);
    expect(rootB).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps root-group focus visible in keyboard and pointer modalities", (): void => {
    expect(rootGroupCss).toContain(
      ".cmpRootGroup:focus-visible { outline: var(--focus-width, 2px) solid var(--focus-ring);",
    );
    expect(rootGroupCss).toContain(
      ':global(:root[data-input-modality="pointer"]) .cmpRootGroup:focus { outline: var(--focus-width, 2px) solid var(--focus-ring) !important;',
    );
  });

  it("moves a root's badge and buttons below its name instead of squeezing them", (): void => {
    // A narrow Files window squeezed the trust badge to one letter per line and the name to nothing.
    expect(rootGroupCss).toContain(
      ".cmpRootHeader { display: flex; flex-wrap: wrap; align-items: center; gap: 5px;",
    );
    expect(rootGroupCss).toContain(".cmpRootToggle { display: flex; flex: 1 1 12rem;");
  });

  it("allows the root toolbar to shrink inside a narrow explorer", (): void => {
    expect(rootGroupCss).toContain(
      ".cmpToolbar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; min-width: 0;",
    );
  });

  it.each([
    {
      state: "empty",
      roots: [root("root-a", "/repo-a", "Repo A")],
    },
    {
      state: "populated",
      roots: [root("root-b", "/repo-b", "Repo B")],
    },
  ])("has no axe violations for a $state root", async ({ roots }): Promise<void> => {
    const current = manifest(roots);
    const { container } = render(
      <I18nProvider>
        <MultiRootFilesWidget
          manifest={current}
          workspace={workspace(current)}
          onActiveFileChange={vi.fn()}
          onOpenFile={vi.fn()}
          onOpenGitDelivery={vi.fn()}
        />
      </I18nProvider>,
    );
    await screen.findByRole("option", { name: "Repo C" });

    expect(await axe(container)).toHaveNoViolations();
  });

  // FU-1221-23.2: selecting a file reports no directory, which must not forget the root's folder.
  it("brings back a root's folder after a file was selected in it and focus moved away", () => {
    const onActiveFileChange = vi.fn();
    const view = (focusedRootRef: string): ReactElement => {
      const current = { ...manifest(), focusedRootRef: focusedRootRef as WorkspaceRootRef };
      return (
        <I18nProvider>
          <MultiRootFilesWidget
            manifest={current}
            workspace={workspace(current)}
            onActiveFileChange={onActiveFileChange}
            onOpenFile={vi.fn()}
            onOpenGitDelivery={vi.fn()}
          />
        </I18nProvider>
      );
    };
    const { rerender } = render(view("root-a"));
    const report = reports.get("/repo-a") as ReportActiveFile;
    act(() => {
      report(null, "/repo-a", "src");
      report("src/app.ts", "/repo-a");
    });
    rerender(view("root-b"));
    onActiveFileChange.mockClear();

    rerender(view("root-a"));

    expect(onActiveFileChange).toHaveBeenCalledWith("src/app.ts", "/repo-a", "src");
  });
});

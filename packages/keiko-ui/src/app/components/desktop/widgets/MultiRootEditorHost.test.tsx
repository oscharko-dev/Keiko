import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { useEffect, useState, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  WorkspaceManifest,
  WorkspaceRootDescriptor,
  WorkspaceRootRef,
} from "@oscharko-dev/keiko-contracts";
import { I18nProvider } from "@/lib/i18n";
import type { WorkspaceManifestView } from "../hooks/useWorkspaceManifest";
import type { EditorWidgetProps } from "./cards/EditorWidget";
import { MultiRootEditorHost } from "./MultiRootEditorHost";
import { createInitialLayout } from "./cards/editorPaneGeometry";
import { serializeEditorLayoutStateV2 } from "@oscharko-dev/keiko-contracts/runtime/editor-layout";

const disposeRoot = vi.fn();
const useWorkspaceTrustMock = vi.fn((_root: string) => ({ status: undefined }));
vi.mock("@oscharko-dev/keiko-editor", () => ({
  disposeEditorModelRegistryRoot: (...args: unknown[]) => disposeRoot(...args),
}));

// Issue #2619 — every mounted editor instance records the root identity it was handed, so a test can
// prove the host binds each root explicitly instead of leaning on the focused one.
const mountedBindings: {
  root: string | undefined;
  rootRef: string | undefined;
  rootSelectionLocked: boolean | undefined;
  windowId: string | undefined;
}[] = [];

// Lazily loaded editor chunks reach the `next/dynamic` stand-ins below in declaration order.
vi.mock(
  "@/lib/client-only-component",
  () => import("@/test-utils/client-only-component-via-dynamic"),
);
vi.mock("next/dynamic", () => ({
  default: () => {
    function EditorProbe(props: EditorWidgetProps): ReactNode {
      const [dirty, setDirty] = useState(false);
      const { layoutJson, onWorkspaceChange, root, sessionActive } = props;
      mountedBindings.push({
        root,
        rootRef: props.safetyRootBinding?.rootRef,
        rootSelectionLocked: props.rootSelectionLocked,
        windowId: props.windowId,
      });
      useEffect(() => {
        if (sessionActive === false) return;
        onWorkspaceChange?.({
          root,
          layoutJson: layoutJson ?? `layout:${root ?? "none"}:initial`,
        });
      }, [layoutJson, onWorkspaceChange, root, sessionActive]);
      if (sessionActive === false) return null;
      return (
        <div data-testid={`editor-${root ?? "none"}`}>
          <span>{layoutJson ?? "empty"}</span>
          <span>{dirty ? "Dirty buffer" : "Clean buffer"}</span>
          <button type="button" onClick={() => setDirty(true)}>
            Edit buffer
          </button>
          <button
            type="button"
            onClick={() =>
              onWorkspaceChange?.({
                root,
                file: "src/changed.ts",
                openFiles: ["src/changed.ts"],
                layoutJson: `layout:${root ?? "none"}:changed`,
              })
            }
          >
            Change layout
          </button>
        </div>
      );
    }
    return EditorProbe;
  },
}));

vi.mock("../workspace-trust/useWorkspaceTrust", () => ({
  useWorkspaceTrust: (root: string) => useWorkspaceTrustMock(root),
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

function manifest(roots?: readonly WorkspaceRootDescriptor[]): WorkspaceManifest {
  const currentRoots = roots ?? [
    root("root-a", "/repo-a", "Repo A"),
    root("root-b", "/repo-b", "Repo B"),
  ];
  return {
    kind: "workspace-manifest",
    schemaVersion: 1,
    manifestRef: "manifest-a" as WorkspaceManifest["manifestRef"],
    manifestDigest: "b".repeat(64) as WorkspaceManifest["manifestDigest"],
    workspaceId: "workspace-a",
    revision: 1,
    roots: currentRoots,
    focusedRootRef: currentRoots[0]!.rootRef,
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

function Harness({ current }: { readonly current: WorkspaceManifest }): ReactNode {
  const [cfg, setCfg] = useState<Record<string, unknown>>({
    root: "/repo-a",
    layoutJson: "layout:/repo-a:initial",
  });
  const view = workspace(current);
  return (
    <I18nProvider>
      <button
        type="button"
        onClick={() =>
          setCfg((value) => ({
            ...value,
            root: "/repo-a",
            file: "src/opened.ts",
            openFiles: ["src/opened.ts"],
            layoutJson: "layout:/repo-a:opened",
          }))
        }
      >
        Request external open
      </button>
      <MultiRootEditorHost
        manifest={current}
        workspace={view}
        configuredRoot={typeof cfg["root"] === "string" ? cfg["root"] : undefined}
        cfg={cfg}
        buildBaseProps={() => ({ windowId: "editor-window" })}
        updateCfg={(patch) => setCfg((value) => ({ ...value, ...patch }))}
      />
    </I18nProvider>
  );
}

afterEach(() => {
  vi.clearAllMocks();
  mountedBindings.length = 0;
});

// Issue #2619 (ADR-0147 D1) — `selectedRoot()` in this host also falls back to the focused root, and
// that is the deliberate exception, not an oversight: the host mounts EVERY root with its own
// explicit `root` and `safetyRootBinding`, so focus only decides which already-bound tab is visible.
// No mutation ever borrows a root it was not given. Named here so the distinction stays deliberate
// rather than assumed.
describe("MultiRootEditorHost focused-root exception (#2619)", () => {
  it("binds every root explicitly, so focus only selects the visible tab", () => {
    render(
      <I18nProvider>
        <MultiRootEditorHost
          manifest={manifest()}
          workspace={workspace(manifest())}
          // No configured root at all — the case where `selectedRoot()` consults focus.
          configuredRoot={undefined}
          cfg={{}}
          buildBaseProps={() => ({ windowId: "editor-window" })}
          updateCfg={vi.fn()}
        />
      </I18nProvider>,
    );

    const bindings = new Map(mountedBindings.map((entry) => [entry.root, entry.rootRef]));
    // Both roots are mounted, each carrying its OWN identity — never the focused root's.
    expect(bindings.get("/repo-a")).toBe("root-a");
    expect(bindings.get("/repo-b")).toBe("root-b");
    expect(mountedBindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ root: "/repo-a", windowId: "editor-window-root-a" }),
        expect.objectContaining({ root: "/repo-b", windowId: "editor-window-root-b" }),
      ]),
    );
    // Nothing mounted without a root, and nothing inherited another root's binding.
    for (const entry of mountedBindings) {
      expect(entry.root).toBeDefined();
      expect(entry.rootRef).toBeDefined();
      expect(entry.rootSelectionLocked).toBe(true);
    }
  });
});

describe("MultiRootEditorHost", () => {
  it("hides trust presentation only for the verified managed root", () => {
    const current = manifest();
    render(
      <I18nProvider>
        <MultiRootEditorHost
          manifest={current}
          workspace={workspace(current)}
          configuredRoot="/repo-a"
          cfg={{ root: "/repo-a" }}
          buildBaseProps={(targetRoot) => ({
            windowId: "editor-window",
            workspaceTrustUiAvailable: targetRoot !== "/repo-a",
          })}
          updateCfg={vi.fn()}
        />
      </I18nProvider>,
    );

    const managedTab = screen.getByRole("tab", { name: /Repo A/u });
    const ordinaryTab = screen.getByRole("tab", { name: /Repo B/u });
    expect(managedTab.querySelector("[data-trust]")).toBeNull();
    expect(ordinaryTab.querySelector('[data-trust="restricted"]')).not.toBeNull();
    expect(useWorkspaceTrustMock).toHaveBeenCalledWith("/repo-a");
    expect(useWorkspaceTrustMock).toHaveBeenCalledWith("/repo-b");
  });

  it("retains dirty host and layout state while switching roots", async () => {
    const user = userEvent.setup();
    render(<Harness current={manifest()} />);

    expect(screen.getByTestId("editor-/repo-a")).toHaveTextContent("layout:/repo-a:initial");
    await user.click(screen.getByRole("button", { name: "Edit buffer" }));
    await user.click(screen.getByRole("button", { name: "Change layout" }));
    await user.click(screen.getByRole("tab", { name: /Repo B/u }));
    expect(screen.getByTestId("editor-/repo-b")).toHaveTextContent("Clean buffer");
    await user.click(screen.getByRole("tab", { name: /Repo A/u }));

    expect(screen.getByTestId("editor-/repo-a")).toHaveTextContent("Dirty buffer");
    expect(screen.getByTestId("editor-/repo-a")).toHaveTextContent("layout:/repo-a:changed");
  });

  it("adopts an external open request into the target root's session exactly once", async () => {
    // Regression: per-root sessions took precedence over cfg, so once a root had a session the
    // root/file/layoutJson patch openEditorFile writes was ignored and "open in editor" from
    // search, Problems, local history or an agent proposal silently did nothing.
    const user = userEvent.setup();
    render(<Harness current={manifest()} />);

    // A session now exists for /repo-a, and the user has moved it away from the initial layout.
    await user.click(screen.getByRole("button", { name: "Change layout" }));
    expect(screen.getByTestId("editor-/repo-a")).toHaveTextContent("layout:/repo-a:changed");

    await user.click(screen.getByRole("button", { name: "Request external open" }));

    expect(screen.getByTestId("editor-/repo-a")).toHaveTextContent("layout:/repo-a:opened");
  });

  // Issue #2621 — the forced-disposal assertion that used to live here moved to
  // `SelectionAwareWorkspaceHosts.test.tsx` ("removed-root model disposal"), together with the diff
  // itself. It passed here only because this harness mounts the host directly; in the product the
  // 2 -> 1 transition unmounts it, so the assertion described a path the user never takes. The
  // `not.toHaveBeenCalled()` below is a deliberate negative control, not leftover scaffolding: the
  // keiko-editor mock is still installed, so it fails the moment a disposal returns to this layer
  // and starts double-disposing behind the host that now owns it.
  it("remains axe-clean after a root leaves the manifest", async () => {
    const current = manifest();
    const view = render(<Harness current={current} />);
    view.rerender(<Harness current={manifest([current.roots[0]!])} />);

    expect(disposeRoot).not.toHaveBeenCalled();
    expect(await axe(view.container)).toHaveNoViolations();
  });

  it("drops a stale reveal when the user selects another root by hand", async () => {
    // A reveal request names its target root in the same cfg patch that carries the line range, and
    // cfg keys outlive the request. Without clearing them, clicking a tab re-pointed `cfg.root` at
    // the new root and handed it a jump-to-line that was addressed to the root just left.
    const user = userEvent.setup();
    const updateCfg = vi.fn();
    render(
      <I18nProvider>
        <MultiRootEditorHost
          manifest={manifest()}
          workspace={workspace(manifest())}
          configuredRoot="/repo-a"
          cfg={{
            root: "/repo-a",
            revealLineStart: 7,
            revealLineEnd: 10,
            revealRequestId: "reveal-1",
          }}
          buildBaseProps={() => ({ windowId: "editor-window" })}
          updateCfg={updateCfg}
        />
      </I18nProvider>,
    );

    await user.click(screen.getByRole("tab", { name: /Repo B/u }));

    // The session bootstrap writes cfg on mount, so the tab click is the most recent patch.
    const patch: unknown = updateCfg.mock.calls.at(-1)?.[0];
    if (typeof patch !== "object" || patch === null) {
      throw new Error("expected updateCfg to have been called with a patch object");
    }
    const cfgPatch = patch as Record<string, unknown>;
    expect(cfgPatch["root"]).toBe("/repo-b");
    // Explicitly present and undefined: an absent key would leave the stale reveal in cfg, because
    // the window merges the patch into the existing config instead of replacing it.
    expect(Object.keys(cfgPatch)).toEqual(
      expect.arrayContaining(["revealLineStart", "revealLineEnd", "revealRequestId"]),
    );
    expect(cfgPatch["revealLineStart"]).toBeUndefined();
    expect(cfgPatch["revealLineEnd"]).toBeUndefined();
    expect(cfgPatch["revealRequestId"]).toBeUndefined();
  });

  it.each(["src/original.ts", "src/changed.ts"])(
    "clears persisted source reveal only when the active file changes from %s",
    async (file) => {
      const updateCfg = vi.fn<(patch: Record<string, unknown>) => void>();
      const layoutJson = serializeEditorLayoutStateV2(
        createInitialLayout({ root: "/repo-a", file, openFiles: [file], layoutJson: undefined }),
      );
      render(
        <I18nProvider>
          <MultiRootEditorHost
            manifest={manifest()}
            workspace={workspace(manifest())}
            configuredRoot="/repo-a"
            cfg={{
              root: "/repo-a",
              layoutJson,
              revealLineStart: 58_000,
              revealRequestId: "citation",
            }}
            buildBaseProps={() => ({ windowId: "editor-window" })}
            updateCfg={updateCfg}
          />
        </I18nProvider>,
      );
      expect(updateCfg.mock.calls.some(([patch]) => Object.hasOwn(patch, "revealRequestId"))).toBe(
        false,
      );
      await userEvent.click(screen.getByRole("button", { name: "Change layout" }));
      const patch = updateCfg.mock.calls.find(([value]) => value["file"] === "src/changed.ts")?.[0];
      if (file === "src/original.ts") {
        expect(patch).toMatchObject({
          revealLineStart: undefined,
          revealLineEnd: undefined,
          revealRequestId: undefined,
        });
      } else {
        expect(patch).toBeDefined();
        expect(Object.keys(patch ?? {})).not.toContain("revealRequestId");
      }
    },
  );
});

// Issue #2768 — `role="tablist"`/`role="tab"` is a contract: arrow-key traversal, ONE tab stop, and
// a tab that names the panel it governs. Declaring the roles without them announced the switcher as
// a tablist while it behaved like a plain button row.
describe("MultiRootEditorHost tablist keyboard contract (#2768)", () => {
  it("keeps exactly one tab stop and moves it with the arrow keys", async () => {
    const user = userEvent.setup();
    render(<Harness current={manifest()} />);

    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(2);
    // A roving tab stop is what keeps Tab from walking through every root before reaching the
    // editor; without it each tab was its own stop.
    expect(tabs.filter((tab) => tab.getAttribute("tabindex") === "0")).toHaveLength(1);
    expect(screen.getByRole("tab", { name: /Repo A/u })).toHaveAttribute("tabindex", "0");

    await user.tab();
    await user.tab();
    expect(screen.getByRole("tab", { name: /Repo A/u })).toHaveFocus();

    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: /Repo B/u })).toHaveFocus();
    expect(screen.getByRole("tab", { name: /Repo B/u })).toHaveAttribute("tabindex", "0");
    expect(screen.getByRole("tab", { name: /Repo A/u })).toHaveAttribute("tabindex", "-1");

    // Wrap-around, and Home/End, are part of the same contract.
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: /Repo A/u })).toHaveFocus();
    await user.keyboard("{End}");
    expect(screen.getByRole("tab", { name: /Repo B/u })).toHaveFocus();
    await user.keyboard("{Home}");
    expect(screen.getByRole("tab", { name: /Repo A/u })).toHaveFocus();
  });

  it("moves focus without selecting, so arrowing does not fire a focusRoot per key press", async () => {
    const user = userEvent.setup();
    const current = manifest();
    const view = workspace(current);
    render(
      <I18nProvider>
        <MultiRootEditorHost
          manifest={current}
          workspace={view}
          configuredRoot="/repo-a"
          cfg={{ root: "/repo-a" }}
          buildBaseProps={() => ({ windowId: "editor-window" })}
          updateCfg={vi.fn()}
        />
      </I18nProvider>,
    );

    await user.tab();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: /Repo B/u })).toHaveFocus();
    // Manual activation (WAI-ARIA APG): selecting a root is a server round trip, so it must not
    // happen once per arrow key. Repo A is still the selected tab until Enter commits the move.
    expect(view.focusRoot).not.toHaveBeenCalled();
    expect(screen.getByRole("tab", { name: /Repo B/u })).toHaveAttribute("aria-selected", "false");

    await user.keyboard("{Enter}");
    expect(view.focusRoot).toHaveBeenCalledWith("root-b");
  });

  it("names the panel each tab governs so the relationship is discoverable", () => {
    render(<Harness current={manifest()} />);

    const tab = screen.getByRole("tab", { name: /Repo A/u });
    // `hidden` panels are excluded from the a11y tree, so only the selected root's panel is exposed
    // — which is exactly the one a screen reader follows the tab into.
    const panel = screen.getByRole("tabpanel");

    expect(tab).toHaveAttribute("aria-controls", panel.id);
    expect(panel).toHaveAttribute("aria-labelledby", tab.id);
  });
});

// Qodo review on PR #2770 — the roving tab stop is deliberately separate from the selection so
// ARROWING can move focus without selecting. A selection that changes on its own is the other case:
// `activeRoot` derives from `configuredRoot`/the manifest, so `openEditorFile` writing another root
// into cfg, or a `focusRoot` raised elsewhere, moves the selected tab without `selectRoot` running.
describe("MultiRootEditorHost roving tab stop vs external selection (#2770 review)", () => {
  function hostAt(current: WorkspaceManifest, configuredRoot: string): ReactNode {
    return (
      <I18nProvider>
        <MultiRootEditorHost
          manifest={current}
          workspace={workspace(current)}
          configuredRoot={configuredRoot}
          cfg={{ root: configuredRoot }}
          buildBaseProps={() => ({ windowId: "editor-window" })}
          updateCfg={vi.fn()}
        />
      </I18nProvider>
    );
  }

  it("moves the tab stop to a root selected without selectRoot ever running", () => {
    const current = manifest();
    const { rerender } = render(hostAt(current, "/repo-a"));

    expect(screen.getByRole("tab", { name: /Repo A/u })).toHaveAttribute("tabindex", "0");

    rerender(hostAt(current, "/repo-b"));

    // Selection and tab stop must not part company: leaving tabIndex=0 on Repo A while Repo B is
    // aria-selected and its tabpanel is the visible one points keyboard and screen-reader users at
    // the wrong panel.
    expect(screen.getByRole("tab", { name: /Repo B/u })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: /Repo B/u })).toHaveAttribute("tabindex", "0");
    expect(screen.getByRole("tab", { name: /Repo A/u })).toHaveAttribute("tabindex", "-1");
  });
});

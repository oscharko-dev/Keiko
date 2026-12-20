// Epic #532 — pure scope-list + Files↔Chat binding helpers used by the relationship-edge wiring.
// Epic #189 Slice 3 M1 — plural connector-scope helpers + Connector↔Chat binding.
// Epic #710 #718 — linkedConnectorCapsuleIds reader.

import { afterEach, describe, expect, it } from "vitest";
import { isCodingWorkbenchDraftWindowId } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { ChatConnectorSelection } from "@/lib/types";
import { reportConnectionUnbindFailure } from "./useWorkspace";
import { ApiError } from "@/lib/api-shared-primitives";
import { setClientDiagnosticWriter, resetClientDiagnosticWriter } from "@/lib/client-diagnostics";

afterEach(() => resetClientDiagnosticWriter());
import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from "react";
import {
  activeEditorPane,
  createEditorLayoutStateV2,
  serializeEditorLayoutStateV2,
} from "@oscharko-dev/keiko-contracts/runtime/editor-layout";
import {
  MAX_SCOPES,
  appendConnectorScope,
  appendScope,
  connectorChatBind,
  filesChatBindScope,
  effectiveLocalKnowledgeScopes,
  effectiveScopes,
  filesChatBindRoot,
  filesVisibleScope,
  gitChangeChatBind,
  isWorkspaceWindowSelectable,
  moveSelectedWorkspaceWindows,
  makeConnectActions,
  makeLayoutActions,
  makeMutations,
  makeSnapActions,
  normalizeWorkspaceSelection,
  removeConnectorScope,
  removeConnectedScope,
  removeScope,
  replaceWorkspaceSelection,
  resolvedFilesRoot,
  boundScopeOf,
  appendConnectedScope,
  isRootConnected,
  isScopeConnected,
  hasOtherFilesScopeOwner,
  restoredConnectionScope,
  toggleWorkspaceSelection,
  classifyToolToggle,
  totalSourceCap,
} from "./workspaceActions";
import { connectedScopeFingerprint } from "./workspaceScopeIdentity";
import type { AppWindow, Connection, ConnectingState, View } from "../windows/types";
import type { ChatConnectedScope, ChatGitChangeScope, ChatLocalKnowledgeScope } from "@/lib/types";
import { DEFAULT_GROUNDING_LIMITS } from "@/lib/types";
import { besideWindow } from "../help/helpWindowPlacement";
import { WIN_TYPES } from "../windows/WindowsRegistry";
import type { ChatBindingTarget, ChatUnbindTarget, ConnectionOutcome } from "./useWorkspace.types";
import {
  EDITOR_SIDEBAR_DEFAULT_WIDTH,
  EDITOR_SIDEBAR_MIN_WIDTH,
  EDITOR_SIDEBAR_PERSISTED_MAX_WIDTH,
} from "../editorSidebarSizing";
import { MAX_WORKSPACE_WINDOWS } from "./workspace-persistence";

function win(type: AppWindow["type"], cfg: AppWindow["cfg"] = {}, id = `${type}-1`): AppWindow {
  return { id, type, x: 0, y: 0, w: 10, h: 10, z: 1, cfg, max: false };
}

function deferredValue<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle): void => {
    resolve = settle;
  });
  return { promise, resolve };
}

function scope(root: string, connectedAtMs = 1): ChatConnectedScope {
  return { kind: "workspace-root", relativePaths: [], root, connectedAtMs };
}

function editorLayoutJson(
  root: string,
  file: string,
  openFiles: readonly string[],
  sidebarWidth = EDITOR_SIDEBAR_DEFAULT_WIDTH,
): string {
  const layout = createEditorLayoutStateV2({
    root,
    file,
    openFiles,
    defaultSidebarWidth: EDITOR_SIDEBAR_DEFAULT_WIDTH,
    minSidebarWidth: EDITOR_SIDEBAR_MIN_WIDTH,
    maxSidebarWidth: EDITOR_SIDEBAR_PERSISTED_MAX_WIDTH,
  });
  return serializeEditorLayoutStateV2({
    ...layout,
    sidebarWidth,
  });
}

describe("effectiveScopes", () => {
  it("prefers the connectedScopes list over the singular field", () => {
    const list = [scope("/a"), scope("/b")];
    expect(effectiveScopes({ connectedScopes: list, connectedScope: list[0] })).toBe(list);
  });

  it("falls back to a 1-element list from the singular field", () => {
    const single = scope("/a");
    expect(effectiveScopes({ connectedScope: single })).toEqual([single]);
  });

  it("is empty when neither field is set", () => {
    expect(effectiveScopes({})).toEqual([]);
  });
});

describe("appendScope", () => {
  it("appends a new absolute root", () => {
    const next = appendScope([scope("/a")], "/b", 5);
    expect(next).not.toBeNull();
    expect(next?.map((s) => s.root)).toEqual(["/a", "/b"]);
    expect(next?.[1]).toMatchObject({
      kind: "workspace-root",
      relativePaths: [],
      connectedAtMs: 5,
    });
  });

  it("de-dupes a root already present (returns the same list reference)", () => {
    const current = [scope("/a")];
    expect(appendScope(current, "/a", 9)).toBe(current);
  });

  it("returns null for a non-absolute root", () => {
    expect(appendScope([], "relative/dir", 1)).toBeNull();
    expect(appendScope([], "", 1)).toBeNull();
  });

  // Release 0.2.0 — the 17th source must be PREVENTED, not swapped in: at the cap the list
  // is returned unchanged (same reference) so callers can surface the limit to the user.
  // (Pre-0.2.0 behaviour silently evicted the oldest source, leaving a dangling edge.)
  it("returns the list unchanged at the MAX_SCOPES cap (no silent eviction)", () => {
    const full = Array.from({ length: MAX_SCOPES }, (_unused, i) => scope(`/d${String(i)}`));
    const next = appendScope(full, "/new", 1);
    expect(next).toBe(full);
    expect(full.some((s) => s.root === "/d0")).toBe(true);
  });

  it("still de-dupes an already-connected root while at the cap", () => {
    const full = Array.from({ length: MAX_SCOPES }, (_unused, i) => scope(`/d${String(i)}`));
    expect(appendScope(full, "/d3/", 1)).toBe(full);
  });

  // Audit finding (a): trailing-slash dedup — "/x" and "/x/" must be treated as the same root.
  it("de-dupes a root that differs from the stored root only by a trailing slash", () => {
    const current = [scope("/x")];
    expect(appendScope(current, "/x/", 9)).toBe(current);
    const current2 = [scope("/x/")];
    expect(appendScope(current2, "/x", 9)).toBe(current2);
  });
});

describe("removeScope", () => {
  it("removes the matching root and keeps the rest", () => {
    expect(removeScope([scope("/a"), scope("/b")], "/a").map((s) => s.root)).toEqual(["/b"]);
  });

  it("returns an empty list when the last source is removed", () => {
    expect(removeScope([scope("/a")], "/a")).toEqual([]);
  });

  it("is a no-op when the root is not present", () => {
    expect(removeScope([scope("/a")], "/x").map((s) => s.root)).toEqual(["/a"]);
  });

  // Release 0.2.0 — disconnect must match the bound root even when the unbind-time spelling
  // differs by a trailing separator (the bind path normalises; remove must mirror it).
  it("removes a root that differs only by a trailing slash", () => {
    expect(removeScope([scope("/a"), scope("/b")], "/a/").map((s) => s.root)).toEqual(["/b"]);
    expect(removeScope([scope("/a/")], "/a")).toEqual([]);
  });
});

describe("resolvedFilesRoot", () => {
  it("returns the resolvedRoot cfg when absolute", () => {
    expect(resolvedFilesRoot(win("files", { resolvedRoot: "/Users/me/docs" }))).toBe(
      "/Users/me/docs",
    );
  });

  it("falls back to the configured root", () => {
    expect(resolvedFilesRoot(win("files", { root: "/srv/data" }))).toBe("/srv/data");
  });

  it("returns null for a non-files window", () => {
    expect(resolvedFilesRoot(win("chat"))).toBeNull();
  });

  it("returns null when only a non-absolute fallback would apply", () => {
    expect(resolvedFilesRoot(win("files", { root: "src" }))).toBeNull();
    expect(resolvedFilesRoot(win("files", {}))).toBeNull();
  });
});

describe("filesChatBindRoot", () => {
  it("returns the files root for a Files↔Chat pair in either order", () => {
    const f = win("files", { resolvedRoot: "/data/x" });
    const c = win("chat");
    expect(filesChatBindRoot(f, c)).toBe("/data/x");
    expect(filesChatBindRoot(c, f)).toBe("/data/x");
  });

  it("returns null for any non Files↔Chat pairing", () => {
    expect(
      filesChatBindRoot(win("files", { resolvedRoot: "/x" }), win("files", {}, "files-2")),
    ).toBeNull();
    expect(filesChatBindRoot(win("chat"), win("terminal"))).toBeNull();
    expect(filesChatBindRoot(win("terminal"), win("agents"))).toBeNull();
  });

  it("returns null when the files window has no resolvable absolute root", () => {
    expect(filesChatBindRoot(win("files", { root: "src" }), win("chat"))).toBeNull();
  });
});

describe("filesVisibleScope", () => {
  it("binds the repository root when the Files card is at the root view", () => {
    expect(filesVisibleScope(win("files", { resolvedRoot: "/repo" }), 10)).toEqual({
      kind: "workspace-root",
      relativePaths: [],
      root: "/repo",
      connectedAtMs: 10,
    });
  });

  it("uses the configured repository root for repository-bound Files windows", () => {
    expect(
      filesVisibleScope(
        win("files", {
          root: "/repo",
          resolvedRoot: "/worktrees/active-task",
          rootBinding: "coding-repository",
        }),
        15,
      ),
    ).toEqual({
      kind: "workspace-root",
      relativePaths: [],
      root: "/repo",
      connectedAtMs: 15,
    });
  });

  it("repairs a legacy Files window before binding it to Chat", () => {
    expect(
      filesVisibleScope(
        win("files", {
          root: "/repos/product",
          resolvedRoot: "/repos/product/.keiko/dev/ui/task-workspaces/repo/ws-1",
        }),
        16,
      ),
    ).toEqual({
      kind: "workspace-root",
      relativePaths: [],
      root: "/repos/product",
      connectedAtMs: 16,
    });
  });

  it("binds the opened directory when the Files card is inside a folder", () => {
    expect(
      filesVisibleScope(
        win("files", { resolvedRoot: "/repo", activeDirectoryPath: "packages" }),
        11,
      ),
    ).toEqual({
      kind: "directory",
      relativePaths: ["packages"],
      root: "/repo",
      connectedAtMs: 11,
    });
  });

  it("binds the previewed file before the containing directory", () => {
    expect(
      filesVisibleScope(
        win("files", {
          resolvedRoot: "/repo",
          activeDirectoryPath: "packages",
          activeFilePath: "packages/keiko-ui/package.json",
        }),
        12,
      ),
    ).toEqual({
      kind: "files",
      relativePaths: ["packages/keiko-ui/package.json"],
      root: "/repo",
      connectedAtMs: 12,
    });
  });
});

describe("filesChatBindScope", () => {
  it("returns the Files visible scope for a Files↔Chat pair in either order", () => {
    const files = win("files", { resolvedRoot: "/repo", activeDirectoryPath: "packages" });
    const chat = win("chat");
    expect(filesChatBindScope(files, chat, 13)).toMatchObject({
      kind: "directory",
      relativePaths: ["packages"],
      root: "/repo",
      connectedAtMs: 13,
    });
    expect(filesChatBindScope(chat, files, 14)).toMatchObject({
      kind: "directory",
      relativePaths: ["packages"],
      root: "/repo",
      connectedAtMs: 14,
    });
  });

  it("returns null for non Files↔Chat pairings", () => {
    expect(
      filesChatBindScope(win("files", { resolvedRoot: "/repo" }), win("quality"), 1),
    ).toBeNull();
  });
});

// ─── Epic #189 Slice 3 M1 — LK scope helpers ─────────────────────────────────

function lkCapsule(id: string, ms = 1): ChatLocalKnowledgeScope {
  return {
    kind: "capsule",
    capsuleId: id as ChatLocalKnowledgeScope extends { kind: "capsule"; capsuleId: infer I }
      ? I
      : never,
    connectedAtMs: ms,
  };
}

function lkSet(id: string, ms = 1): ChatLocalKnowledgeScope {
  return {
    kind: "capsule-set",
    capsuleSetId: id as ChatLocalKnowledgeScope extends {
      kind: "capsule-set";
      capsuleSetId: infer I;
    }
      ? I
      : never,
    connectedAtMs: ms,
  };
}

describe("effectiveLocalKnowledgeScopes", () => {
  it("prefers the plural list over the singular field", () => {
    const list = [lkCapsule("c1"), lkSet("s1")];
    expect(effectiveLocalKnowledgeScopes({ localKnowledgeScopes: list })).toBe(list);
  });

  it("falls back to a 1-element list from the singular field", () => {
    const single = lkCapsule("c1");
    expect(effectiveLocalKnowledgeScopes({ localKnowledgeScope: single })).toEqual([single]);
  });

  it("is empty when neither field is set", () => {
    expect(effectiveLocalKnowledgeScopes({})).toEqual([]);
  });
});

describe("appendConnectorScope", () => {
  it("appends a capsule scope to an empty list", () => {
    const scope = lkCapsule("c1");
    const next = appendConnectorScope([], scope, 16);
    expect(next).toEqual([scope]);
  });

  it("de-dupes a capsule already present (returns the same list reference)", () => {
    const scope = lkCapsule("c1");
    const current = [scope];
    expect(appendConnectorScope(current, lkCapsule("c1"), 16)).toBe(current);
  });

  it("appends a capsule-set scope distinct from an existing capsule with same id string", () => {
    const capsule = lkCapsule("x1");
    const capsuleSet = lkSet("x1");
    const next = appendConnectorScope([capsule], capsuleSet, 16);
    expect(next).toHaveLength(2);
  });

  // Release 0.2.0 — the over-limit connector must be PREVENTED, not swapped in: at the cap
  // the list is returned unchanged (same reference) so callers can surface the limit.
  it("returns the list unchanged at the cap (no silent eviction)", () => {
    const full = Array.from({ length: 4 }, (_, i) => lkCapsule(`c${String(i)}`));
    const next = appendConnectorScope(full, lkCapsule("cNew"), 4);
    expect(next).toBe(full);
    expect(full.some((s) => s.kind === "capsule" && s.capsuleId === "c0")).toBe(true);
  });

  it("still de-dupes an already-connected capsule while at the cap", () => {
    const full = Array.from({ length: 4 }, (_, i) => lkCapsule(`c${String(i)}`));
    expect(appendConnectorScope(full, lkCapsule("c2"), 4)).toBe(full);
  });
});

describe("removeConnectorScope", () => {
  it("removes the matching capsule by key", () => {
    const list = [lkCapsule("c1"), lkSet("s1")];
    const result = removeConnectorScope(list, "capsule:c1");
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual(lkSet("s1"));
  });

  it("removes the matching capsule-set by key", () => {
    const list = [lkCapsule("c1"), lkSet("s1")];
    const result = removeConnectorScope(list, "set:s1");
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual(lkCapsule("c1"));
  });

  it("returns an empty list when the last scope is removed", () => {
    expect(removeConnectorScope([lkCapsule("c1")], "capsule:c1")).toEqual([]);
  });

  it("is a no-op when the key is not present", () => {
    const list = [lkCapsule("c1")];
    expect(removeConnectorScope(list, "capsule:c99")).toEqual(list);
  });
});

describe("connectorChatBind", () => {
  it("returns a capsule scope for a Connector↔Chat pair (capsule selected)", () => {
    const connector = win("connector", { selectedKind: "capsule", selectedId: "cap-abc" });
    const chat = win("chat");
    const result = connectorChatBind(connector, chat);
    expect(result).not.toBeNull();
    expect(result?.kind).toBe("capsule");
    if (result?.kind === "capsule") expect(result.capsuleId).toBe("cap-abc");
  });

  it("returns a capsule-set scope for a Connector↔Chat pair (capsule-set selected)", () => {
    const connector = win("connector", { selectedKind: "capsule-set", selectedId: "set-xyz" });
    const chat = win("chat");
    const result = connectorChatBind(connector, chat);
    expect(result).not.toBeNull();
    expect(result?.kind).toBe("capsule-set");
    if (result?.kind === "capsule-set") expect(result.capsuleSetId).toBe("set-xyz");
  });

  it("works in either order (chat first or connector first)", () => {
    const connector = win("connector", { selectedKind: "capsule", selectedId: "cap-abc" });
    const chat = win("chat");
    expect(connectorChatBind(chat, connector)).not.toBeNull();
  });

  it("returns null when no connector window is involved", () => {
    expect(connectorChatBind(win("files", { resolvedRoot: "/x" }), win("chat"))).toBeNull();
    expect(connectorChatBind(win("chat"), win("terminal"))).toBeNull();
  });

  it("returns null when the connector has no selectedId", () => {
    const connector = win("connector", { selectedKind: "capsule", selectedId: "" });
    expect(connectorChatBind(connector, win("chat"))).toBeNull();
  });

  it("returns null when the connector has a whitespace-only selectedId", () => {
    const connector = win("connector", { selectedKind: "capsule", selectedId: "   " });
    expect(connectorChatBind(connector, win("chat"))).toBeNull();
  });

  it("trims the selectedId before binding a connector to chat", () => {
    const connector = win("connector", { selectedKind: "capsule", selectedId: " cap-abc " });
    const result = connectorChatBind(connector, win("chat"));
    expect(result).toMatchObject({ kind: "capsule", capsuleId: "cap-abc" });
  });

  it("returns null when the connector cfg is missing selectedKind", () => {
    const connector = win("connector", { selectedId: "cap-abc" });
    expect(connectorChatBind(connector, win("chat"))).toBeNull();
  });
});

describe("gitChangeChatBind", () => {
  it("returns the Git comparison selection for a governed Git↔Chat pair", () => {
    const git = win("governedGit", {
      gitChangeBaseRef: "dev",
      gitChangeHeadRef: "feature/x",
    });
    expect(gitChangeChatBind(git, win("chat"))).toEqual({
      baseRef: "dev",
      headRef: "feature/x",
    });
  });

  it("returns null when the Git comparison has no distinct base branch", () => {
    const git = win("governedGit", {
      gitChangeBaseRef: "feature/x",
      gitChangeHeadRef: "feature/x",
    });
    expect(gitChangeChatBind(git, win("chat"))).toBeNull();
  });
});

describe("linkedGitChangeComparisons", () => {
  it("returns every Git comparison connected to the chat, including pending bindings", () => {
    const { linkedGitChangeComparisons } = makeConnectHarness(
      [
        win("chat", {}, "chat-1"),
        win("governedGit", {}, "git-a"),
        win("governedGit", {}, "git-b"),
        win("files", { resolvedRoot: "/repo" }, "files-1"),
      ],
      [
        {
          ...conn("chat-1", "git-a"),
          boundGitChangeBaseRef: "dev",
          boundGitChangeHeadRef: "feature/a",
          boundGitChangeRelationshipId: "rel-a",
        },
        {
          ...conn("git-b", "chat-1"),
          boundGitChangeBaseRef: "dev",
          boundGitChangeHeadRef: "feature/b",
        },
        conn("chat-1", "files-1"),
      ],
    );

    expect(linkedGitChangeComparisons("chat-1")).toEqual([
      {
        connectionId: "chat-1~git-a",
        baseRef: "dev",
        headRef: "feature/a",
        pending: false,
      },
      {
        connectionId: "git-b~chat-1",
        baseRef: "dev",
        headRef: "feature/b",
        pending: true,
      },
    ]);
  });

  it("skips stale Git connector edges that do not carry a valid comparison snapshot", () => {
    const { linkedGitChangeComparisons } = makeConnectHarness(
      [win("chat", {}, "chat-1"), win("governedGit", {}, "git-1")],
      [
        {
          ...conn("chat-1", "git-1"),
          boundGitChangeBaseRef: "feature/x",
          boundGitChangeHeadRef: "feature/x",
        },
      ],
    );

    expect(linkedGitChangeComparisons("chat-1")).toEqual([]);
  });
});

// ─── Epic #710 #718 — linkedConnectorCapsuleIds ──────────────────────────────

function ref<T>(value: T): MutableRefObject<T> {
  return { current: value };
}

interface ConnectHarnessOverrides {
  readonly onConnectionOutcome?: (outcome: ConnectionOutcome) => void;
  readonly connecting?: ConnectingState | null;
  readonly setConns?: Dispatch<SetStateAction<Connection[]>>;
  readonly onScopeBind?: (
    chatWindowId: string,
    scope: ChatConnectedScope,
    target?: ChatBindingTarget,
  ) => boolean | Promise<boolean>;
  readonly onScopeUnbind?: (
    chatWindowId: string,
    scope: ChatConnectedScope,
    target?: ChatUnbindTarget,
  ) => boolean | Promise<boolean>;
  readonly onConnectorBind?: (
    chatWindowId: string,
    scope: ChatConnectorSelection,
    target?: ChatBindingTarget,
  ) => boolean | Promise<boolean>;
  readonly onConnectorUnbind?: (
    chatWindowId: string,
    scope: ChatConnectorSelection,
    target?: ChatUnbindTarget,
  ) => boolean | Promise<boolean>;
  readonly onGitChangeBind?: (
    chatWindowId: string,
    selection: { readonly baseRef: string; readonly headRef: string },
    target?: ChatBindingTarget,
  ) => ChatGitChangeScope | false | null | Promise<ChatGitChangeScope | false | null>;
  readonly onGitChangeUnbind?: (
    chatWindowId: string,
    relationshipId: string,
    target?: ChatUnbindTarget,
  ) => boolean | Promise<boolean>;
  readonly onConnectionUnbindFailure?: () => void;
}

function makeConnectHarness(
  wins: AppWindow[],
  conns: Connection[],
  overrides: ConnectHarnessOverrides = {},
): ReturnType<typeof makeConnectActions> {
  const winsRef = ref(wins);
  const connsRef = ref<Connection[]>([...conns]);
  const connsByEndpoint = new Map<string, Connection[]>();
  for (const c of conns) {
    const a = connsByEndpoint.get(c.a);
    if (a === undefined) connsByEndpoint.set(c.a, [c]);
    else a.push(c);
    const b = connsByEndpoint.get(c.b);
    if (b === undefined) connsByEndpoint.set(c.b, [c]);
    else b.push(c);
  }
  // Keep `connsRef.current` in sync with every `setConns` call so `isDuplicate(connsRef.current,
  // …)` inside the actions reflects the same live state React would carry through the ref in
  // production (#3506 review — the deferred-bind cleanup depends on that read).
  const providedSetConns = overrides.setConns;
  const setConns: Dispatch<SetStateAction<Connection[]>> = (action) => {
    const next =
      typeof action === "function"
        ? (action as (previous: Connection[]) => Connection[])(connsRef.current)
        : action;
    connsRef.current = next;
    if (providedSetConns !== undefined) providedSetConns(next);
  };
  return makeConnectActions({
    wsRef: { current: null } as RefObject<HTMLElement | null>,
    viewRef: ref<View>({ zoom: 1, x: 0, y: 0 }),
    winsRef,
    connsRef,
    winsByIdRef: ref<ReadonlyMap<string, AppWindow>>(new Map(wins.map((w) => [w.id, w]))),
    connsByIdRef: ref<ReadonlyMap<string, Connection>>(new Map(conns.map((c) => [c.id, c]))),
    connsByEndpointRef: ref<ReadonlyMap<string, readonly Connection[]>>(connsByEndpoint),
    connectingRef: ref<ConnectingState | null>(overrides.connecting ?? null),
    connectCleanupRef: ref<(() => void) | null>(null),
    focus: () => undefined,
    setConns,
    setConnecting: (() => undefined) as Dispatch<SetStateAction<ConnectingState | null>>,
    onConnectionOutcome: overrides.onConnectionOutcome,
    onScopeBind: overrides.onScopeBind,
    onScopeUnbind: overrides.onScopeUnbind,
    onConnectorBind: overrides.onConnectorBind,
    onConnectorUnbind: overrides.onConnectorUnbind,
    onGitChangeBind: overrides.onGitChangeBind,
    onGitChangeUnbind: overrides.onGitChangeUnbind,
    onConnectionUnbindFailure: overrides.onConnectionUnbindFailure,
  });
}

function conn(a: string, b: string): Connection {
  return { id: `${a}~${b}`, a, b };
}

function gitScope(relationshipId = "rel-git-1"): ChatGitChangeScope {
  return {
    kind: "git-change",
    relationshipId,
    remoteDigest: "d".repeat(64),
    comparisonLabel: "dev...feature/x",
    baseRef: "dev",
    headRef: "feature/x",
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    mergeBaseSha: "a".repeat(40),
    snapshotDigest: "c".repeat(64),
    fileCount: 1,
    totalFiles: 1,
    omittedFiles: 0,
    truncatedFiles: 0,
    descriptionStatus: "current",
    connectedAtMs: 1,
  };
}

function applyState<T>(store: { value: T }, update: SetStateAction<T>): void {
  store.value = typeof update === "function" ? (update as (previous: T) => T)(store.value) : update;
}

const layoutViewport = { x: 10, y: 20, w: 900, h: 600 };

describe("workspace window selection helpers (Issue #2057)", () => {
  it("treats visible windows as selectable even when maximized", () => {
    expect(isWorkspaceWindowSelectable(win("chat", {}, "chat-1"))).toBe(true);
    expect(isWorkspaceWindowSelectable({ ...win("chat", {}, "chat-1"), minimized: true })).toBe(
      false,
    );
    expect(isWorkspaceWindowSelectable({ ...win("chat", {}, "chat-1"), max: true })).toBe(true);
  });

  it("normalizes selection by pruning stale, duplicate, and minimized ids", () => {
    const wins = [
      win("files", {}, "files-1"),
      { ...win("chat", {}, "chat-1"), minimized: true },
      { ...win("quality", {}, "quality-1"), max: true },
      win("terminal", {}, "terminal-1"),
    ];

    expect(
      normalizeWorkspaceSelection(wins, {
        focusedWindowId: "quality-1",
        selectedWindowIds: ["files-1", "missing", "files-1", "chat-1", "quality-1", "terminal-1"],
      }),
    ).toEqual({
      focusedWindowId: "quality-1",
      selectedWindowIds: ["files-1", "quality-1", "terminal-1"],
    });
  });

  it("replaces and toggles selection against the current eligible window list", () => {
    const wins = [
      win("files", {}, "files-1"),
      win("chat", {}, "chat-1"),
      { ...win("quality", {}, "quality-1"), max: true },
    ];

    const replaced = replaceWorkspaceSelection(wins, ["files-1", "quality-1", "chat-1"]);
    expect(replaced).toEqual({
      focusedWindowId: "chat-1",
      selectedWindowIds: ["files-1", "quality-1", "chat-1"],
    });

    const toggledOff = toggleWorkspaceSelection(wins, replaced, "files-1");
    expect(toggledOff).toEqual({
      focusedWindowId: "files-1",
      selectedWindowIds: ["quality-1", "chat-1"],
    });

    expect(toggleWorkspaceSelection(wins, toggledOff, "quality-1")).toEqual({
      focusedWindowId: "quality-1",
      selectedWindowIds: ["chat-1"],
    });
  });

  it("moves only eligible selected windows while preserving offsets and content config", () => {
    const filesCfg = { resolvedRoot: "/repo" };
    const maximized = { ...win("terminal", {}, "terminal-1"), max: true, x: 640, y: 100 };
    const wins = [
      { ...win("files", filesCfg, "files-1"), x: 40, y: 50, w: 200, h: 120 },
      { ...win("chat", {}, "chat-1"), x: 280, y: 90, w: 240, h: 160 },
      maximized,
    ];

    const moved = moveSelectedWorkspaceWindows(
      wins,
      ["files-1", "chat-1", "terminal-1"],
      { dx: 25, dy: 30 },
      layoutViewport,
    );

    expect(moved.wins).not.toBe(wins);
    expect(moved.appliedDelta).toEqual({ dx: 25, dy: 30 });
    expect(moved.wins[0]).toMatchObject({ id: "files-1", x: 65, y: 80 });
    expect(moved.wins[1]).toMatchObject({ id: "chat-1", x: 305, y: 120 });
    expect(moved.wins[2]).toBe(maximized);
    expect(moved.wins[0]?.cfg).toBe(filesCfg);
  });

  it("clamps grouped moves to the shared title-bar recovery bounds", () => {
    const wins = [
      { ...win("files", {}, "files-1"), x: 40, y: 50, w: 300, h: 120 },
      { ...win("chat", {}, "chat-1"), x: 260, y: 80, w: 260, h: 160 },
    ];

    const moved = moveSelectedWorkspaceWindows(
      wins,
      ["files-1", "chat-1"],
      { dx: -1_000, dy: -1_000 },
      layoutViewport,
    );

    expect(moved.appliedDelta).toEqual({ dx: -390, dy: -30 });
    expect(moved.wins[0]).toMatchObject({ x: -350, y: 20 });
    expect(moved.wins[1]).toMatchObject({ x: -130, y: 50 });
  });

  it("returns the same window list for empty, stale, ineligible, or zero-delta moves", () => {
    const wins = [win("files", {}, "files-1"), { ...win("chat", {}, "chat-1"), minimized: true }];

    for (const result of [
      moveSelectedWorkspaceWindows(wins, [], { dx: 1, dy: 1 }, layoutViewport),
      moveSelectedWorkspaceWindows(wins, ["missing"], { dx: 1, dy: 1 }, layoutViewport),
      moveSelectedWorkspaceWindows(wins, ["chat-1"], { dx: 1, dy: 1 }, layoutViewport),
      moveSelectedWorkspaceWindows(wins, ["files-1"], { dx: 0, dy: 0 }, layoutViewport),
    ]) {
      expect(result.wins).toBe(wins);
      expect(result.appliedDelta).toEqual({ dx: 0, dy: 0 });
    }
  });
});

describe("layout and snap actions", () => {
  it("tiles all windows into a deterministic grid and clears stale maximize geometry", () => {
    const store = {
      value: [
        { ...win("files", {}, "files-1"), prev: { x: 1, y: 1, w: 2, h: 2 }, max: true },
        { ...win("chat", {}, "chat-1"), minimized: true },
        win("quality", {}, "quality-1"),
      ] as AppWindow[],
    };
    const actions = makeLayoutActions({
      setWins: (update) => applyState(store, update),
      worldVP: () => layoutViewport,
    });

    actions.tileAll();

    expect(store.value).toHaveLength(3);
    expect(store.value.map((w) => w.max)).toEqual([false, false, false]);
    expect(store.value.map((w) => w.minimized)).toEqual([false, false, false]);
    expect(store.value[0]).toMatchObject({ x: 22, y: 32 });
    expect(store.value[1]?.x).toBeGreaterThan(store.value[0]?.x ?? 0);
    expect("prev" in store.value[0]!).toBe(false);
  });

  it("does not commit a second tile layout when geometry is already settled", () => {
    const store = {
      value: [win("editor", {}, "editor-1")] as AppWindow[],
    };
    const actions = makeLayoutActions({
      setWins: (update) => applyState(store, update),
      worldVP: () => layoutViewport,
    });

    actions.tileAll();
    const first = store.value;

    actions.tileAll();

    expect(store.value).toBe(first);
    expect(store.value[0]).toBe(first[0]);
  });

  it("splits the two frontmost visible windows and leaves minimized windows untouched", () => {
    const minimized = { ...win("terminal", {}, "terminal-1"), minimized: true, z: 20 };
    const store = {
      value: [
        { ...win("files", {}, "files-1"), z: 5 },
        { ...win("chat", {}, "chat-1"), z: 10 },
        { ...win("quality", {}, "quality-1"), z: 1 },
        minimized,
      ] as AppWindow[],
    };
    const actions = makeLayoutActions({
      setWins: (update) => applyState(store, update),
      worldVP: () => layoutViewport,
    });

    actions.splitFront();

    expect(store.value.find((w) => w.id === "chat-1")).toMatchObject({
      x: layoutViewport.x,
      y: layoutViewport.y,
      w: layoutViewport.w / 2,
      h: layoutViewport.h,
    });
    expect(store.value.find((w) => w.id === "files-1")).toMatchObject({
      x: layoutViewport.x + layoutViewport.w / 2,
      y: layoutViewport.y,
      w: layoutViewport.w / 2,
      h: layoutViewport.h,
    });
    expect(store.value.find((w) => w.id === "terminal-1")).toBe(minimized);
  });

  it("leaves a single visible window alone when split front has no second window", () => {
    const editor = win("editor", {}, "editor-1");
    const store = {
      value: [editor] as AppWindow[],
    };
    const actions = makeLayoutActions({
      setWins: (update) => applyState(store, update),
      worldVP: () => layoutViewport,
    });

    actions.splitFront();

    expect(store.value).toEqual([editor]);
    expect(store.value[0]).toBe(editor);
  });

  it("does not commit a second split layout when geometry is already settled", () => {
    const store = {
      value: [
        { ...win("files", {}, "files-1"), z: 5 },
        { ...win("editor", {}, "editor-1"), z: 10 },
      ] as AppWindow[],
    };
    const actions = makeLayoutActions({
      setWins: (update) => applyState(store, update),
      worldVP: () => layoutViewport,
    });

    actions.splitFront();
    const first = store.value;

    actions.splitFront();

    expect(store.value).toBe(first);
    expect(store.value[0]).toBe(first[0]);
    expect(store.value[1]).toBe(first[1]);
  });

  it("cascades floating windows inside the current viewport with increasing z-order", () => {
    const store = {
      value: [
        { ...win("files", {}, "files-1"), max: true },
        { ...win("chat", {}, "chat-1"), minimized: true },
      ] as AppWindow[],
    };
    const actions = makeLayoutActions({
      setWins: (update) => applyState(store, update),
      worldVP: () => layoutViewport,
    });

    actions.cascade();

    expect(store.value[0]).toMatchObject({ x: 34, y: 44, w: 560, h: 420, z: 1 });
    expect(store.value[1]).toMatchObject({ x: 64, y: 74, w: 560, h: 420, z: 2 });
    expect(store.value.every((w) => w.max === false && w.minimized === false)).toBe(true);
  });

  it("previews and commits a maximize snap with a restore rectangle", () => {
    let preview: unknown = undefined;
    const snapZone = ref<"maxi" | null>(null);
    const updates: Array<{ id: string; patch: Partial<AppWindow> }> = [];
    const actions = makeSnapActions({
      setSnapPrev: (update) => {
        const store = { value: preview };
        applyState(store, update as SetStateAction<unknown>);
        preview = store.value;
      },
      snapZone,
      worldVP: () => layoutViewport,
      update: (id, patch) => {
        updates.push({ id, patch });
      },
    });

    actions.setSnap("maxi");
    expect(preview).toMatchObject(layoutViewport);
    actions.commitSnap("chat-1");

    expect(snapZone.current).toBeNull();
    expect(updates).toEqual([
      {
        id: "chat-1",
        patch: expect.objectContaining({
          max: true,
          x: layoutViewport.x,
          y: layoutViewport.y,
          w: layoutViewport.w,
          h: layoutViewport.h,
          prev: { x: layoutViewport.x + 40, y: layoutViewport.y + 40, w: 480, h: 360 },
        }),
      },
    ]);
  });
});

describe("connected workspace source readers", () => {
  it("chooses the highest-z linked Files window with an active file for single-source context", () => {
    const harness = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("files", { resolvedRoot: "/repo-a" }, "files-a"),
        win("files", { resolvedRoot: "/repo-b", activeFilePath: "src/main.ts" }, "files-b"),
        win("files", { resolvedRoot: "/repo-c", activeFilePath: "docs/spec.md" }, "files-c"),
      ].map((w) =>
        w.id === "files-b" ? { ...w, z: 20 } : w.id === "files-c" ? { ...w, z: 10 } : w,
      ),
      [conn("quality", "files-a"), conn("quality", "files-b"), conn("quality", "files-c")],
    );

    expect(harness.linkedFilesContext("quality")).toEqual({
      id: "files-b",
      root: "/repo-b",
      activeFilePath: "src/main.ts",
    });
  });

  it("dedupes and caps linked file roots at the release source limit", () => {
    const files = Array.from({ length: MAX_SCOPES + 4 }, (_unused, i) =>
      win("files", { resolvedRoot: i === 3 ? "/repo-2/" : `/repo-${String(i)}` }, `files-${i}`),
    );
    const harness = makeConnectHarness(
      [win("quality", {}, "quality"), ...files],
      files.map((w) => conn("quality", w.id)),
    );

    expect(harness.linkedAllFilesRoots("quality")).toHaveLength(MAX_SCOPES);
    expect(harness.linkedAllFilesRoots("quality")).toContain("/repo-2");
  });

  it("dedupes and caps connected Figma snapshot run ids", () => {
    const figmas = Array.from({ length: MAX_SCOPES + 3 }, (_unused, i) =>
      win("figma", { snapshotRunId: i === 2 ? "run-1" : `run-${String(i)}` }, `figma-${i}`),
    );
    const harness = makeConnectHarness(
      [win("quality", {}, "quality"), ...figmas, win("figma", { snapshotRunId: "   " }, "blank")],
      [...figmas.map((w) => conn("quality", w.id)), conn("quality", "blank")],
    );

    const ids = harness.linkedFigmaSnapshotRunIds("quality");
    expect(ids).toHaveLength(MAX_SCOPES);
    expect(ids.filter((id) => id === "run-1")).toHaveLength(1);
    expect(ids).not.toContain("   ");
  });
});

describe("scope normalization helpers", () => {
  it("normalizes connected file scopes by path kind, relative path and Windows separators", () => {
    const current = [
      {
        kind: "files",
        relativePaths: ["src/main.ts"],
        root: "C:\\repo\\",
        connectedAtMs: 1,
      } satisfies ChatConnectedScope,
    ];
    const duplicate: ChatConnectedScope = {
      kind: "files",
      relativePaths: ["/src\\main.ts/"],
      root: "C:/repo",
      connectedAtMs: 2,
    };

    expect(isScopeConnected(current, duplicate)).toBe(true);
    expect(appendConnectedScope(current, duplicate)).toBe(current);
    expect(removeConnectedScope(current, duplicate)).toEqual([]);
  });

  it("rejects invalid connected scopes and preserves total source-cap parity", () => {
    expect(
      appendConnectedScope([], { kind: "workspace-root", relativePaths: [], connectedAtMs: 1 }),
    ).toBeNull();
    expect(isRootConnected([scope("C:/repo/")], "C:\\repo")).toBe(true);
    expect(
      totalSourceCap({
        maxConnectedSources: 12,
        maxLocalKnowledgeSources: 16,
      }),
    ).toBe(16);
  });

  it("reconstructs bind-time file snapshots for workspace roots, directories and files", () => {
    expect(boundScopeOf({ boundRoot: "/repo" })).toMatchObject({
      kind: "workspace-root",
      root: "/repo",
      relativePaths: [],
    });
    expect(
      boundScopeOf({
        boundRoot: "/repo/",
        boundScopeKind: "directory",
        boundRelativePath: "/src/",
      }),
    ).toMatchObject({ kind: "directory", root: "/repo", relativePaths: ["src"] });
    expect(
      boundScopeOf({
        boundRoot: "/repo",
        boundScopeKind: "files",
        boundRelativePath: "\\src\\main.ts",
      }),
    ).toMatchObject({ kind: "files", root: "/repo", relativePaths: ["src/main.ts"] });
    expect(boundScopeOf({ boundRoot: "/repo", boundScopeKind: "files" })).toBeNull();
  });

  it("restores only an exact canonical scope from its timestamp-independent private digest", () => {
    const canonical: ChatConnectedScope = {
      kind: "files",
      root: "C:/repo",
      relativePaths: ["src/main.ts"],
      connectedAtMs: 1,
    };
    const normalized: ChatConnectedScope = {
      ...canonical,
      root: "C:\\repo\\",
      relativePaths: ["/src\\main.ts/"],
      connectedAtMs: 999,
    };
    const digest = connectedScopeFingerprint(normalized);
    expect(digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(connectedScopeFingerprint(canonical)).toBe(digest);
    expect(restoredConnectionScope({ boundScopeFingerprint: digest }, [canonical])).toBe(canonical);
    expect(
      restoredConnectionScope({ boundScopeFingerprint: digest }, [
        { ...canonical, kind: "directory" },
      ]),
    ).toBeNull();
    expect(
      restoredConnectionScope({ boundScopeFingerprint: digest?.toUpperCase() }, [canonical]),
    ).toBeNull();
    expect(
      restoredConnectionScope({ boundScopeFingerprint: "0".repeat(64) }, [canonical]),
    ).toBeNull();
    expect(
      restoredConnectionScope({ boundScopeFingerprint: digest }, [canonical, canonical]),
    ).toBeNull();
  });

  it("preserves another restored scope owner even when its visible root is unavailable", () => {
    const owned = scope("/manuals/Scale");
    const edge: Connection = {
      id: "other-edge",
      a: "files-other",
      b: "chat-owner",
      boundScopeElided: true,
      boundScopeFingerprint: connectedScopeFingerprint(owned),
    };
    const input = {
      windows: [
        win("files", {}, "files-other"),
        win("chat", { chatId: "saved-chat" }, "chat-owner"),
      ],
      connections: [edge],
      scope: owned,
      conversationId: "saved-chat",
      excludedConnectionId: "current-edge",
      releasedConnections: new Set<string>(),
      acknowledgedScopes: new Map<string, ChatConnectedScope>(),
      conversationForWindow: (): string => "saved-chat",
    };
    expect(hasOtherFilesScopeOwner(input)).toBe(true);
    expect(hasOtherFilesScopeOwner({ ...input, scope: scope("/manuals/Distinct") })).toBe(false);
    expect(hasOtherFilesScopeOwner({ ...input, releasedConnections: new Set([edge.id]) })).toBe(
      false,
    );
    expect(
      hasOtherFilesScopeOwner({ ...input, conversationForWindow: (): string => "another-chat" }),
    ).toBe(false);
  });
});

// SonarCloud S8786 — the trailing-slash trimmer previously used `/\/+$/u`. That single quantified
// atom is anchored only at `$`, so on a string that never ends in "/" the engine retries the
// greedy run from every start position before giving up: O(n^2) backtracking, not the O(n) a
// bounded pattern like this looks like it should be. Same for the (now-removed) `/^\/+/u` +
// trailing chain in normaliseRelativePath. root/openRoot/path here are workspace-selected or
// chat/model-supplied identifiers, so an attacker-shaped value (many separators, no matching
// trailing char) must stay cheap rather than degrade into a multi-second stall.
describe("trailing-slash normalization — regex-safety regression (S8786)", () => {
  it("normalizes adversarial-shaped roots and relative paths in linear time and with unchanged results", () => {
    const n = 50_000;
    // Non-slash prefix/suffix so a naive backtracking trailing-slash regex cannot short-circuit
    // via the leading-slash strip and cannot match at the end either — forcing a full rescan.
    const adversarialRoot = `/repo${"/".repeat(n)}z`;
    const adversarialRelativePath = `y${"/".repeat(n)}z`;

    const start = Date.now();
    const scope = filesVisibleScope(
      win("files", { resolvedRoot: adversarialRoot, activeFilePath: adversarialRelativePath }),
      42,
    );
    const zc: MutableRefObject<number> = { current: 1 };
    const { openEditorFile } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins: () => undefined,
      zc,
      worldVP: () => layoutViewport,
    });
    const openResult = openEditorFile({
      root: adversarialRoot,
      path: "src/a.ts",
    });
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(1500);
    expect(scope).toEqual({
      kind: "files",
      relativePaths: ["y" + "/".repeat(n) + "z"],
      root: "/repo" + "/".repeat(n) + "z",
      connectedAtMs: 42,
    });
    expect(openResult.ok).toBe(true);
  });
});

describe("linkedConnectorCapsuleIds (Epic #710 #718)", () => {
  it("returns empty when the quality window has no connections", () => {
    const { linkedConnectorCapsuleIds } = makeConnectHarness([win("quality", {}, "quality")], []);
    expect(linkedConnectorCapsuleIds("quality")).toEqual([]);
  });

  it("returns the capsuleId from a connected Connector window (capsule kind)", () => {
    const { linkedConnectorCapsuleIds } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("connector", { selectedKind: "capsule", selectedId: "cap-abc" }, "conn-1"),
      ],
      [conn("quality", "conn-1")],
    );
    expect(linkedConnectorCapsuleIds("quality")).toEqual(["cap-abc"]);
  });

  it("works when the quality window is on the b-side of the connection", () => {
    const { linkedConnectorCapsuleIds } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("connector", { selectedKind: "capsule", selectedId: "cap-xyz" }, "conn-1"),
      ],
      [conn("conn-1", "quality")],
    );
    expect(linkedConnectorCapsuleIds("quality")).toEqual(["cap-xyz"]);
  });

  it("returns multiple capsule ids for multiple connected Connector windows", () => {
    const { linkedConnectorCapsuleIds } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("connector", { selectedKind: "capsule", selectedId: "cap-1" }, "conn-1"),
        win("connector", { selectedKind: "capsule", selectedId: "cap-2" }, "conn-2"),
      ],
      [conn("quality", "conn-1"), conn("quality", "conn-2")],
    );
    const ids = linkedConnectorCapsuleIds("quality");
    expect(ids).toHaveLength(2);
    expect(ids).toContain("cap-1");
    expect(ids).toContain("cap-2");
  });

  it("excludes capsule-set kind connectors (those flow through linkedConnectorCapsuleSetIds)", () => {
    const { linkedConnectorCapsuleIds } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("connector", { selectedKind: "capsule-set", selectedId: "set-1" }, "conn-1"),
      ],
      [conn("quality", "conn-1")],
    );
    expect(linkedConnectorCapsuleIds("quality")).toEqual([]);
  });

  it("excludes a connector with an empty selectedId", () => {
    const { linkedConnectorCapsuleIds } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("connector", { selectedKind: "capsule", selectedId: "" }, "conn-1"),
      ],
      [conn("quality", "conn-1")],
    );
    expect(linkedConnectorCapsuleIds("quality")).toEqual([]);
  });

  it("excludes a connector with a whitespace-only selectedId (parity with the server's trim guard)", () => {
    // A blank id would reach the server and be rejected with a QI_BAD_REQUEST 400; the reader treats
    // it as "no selection" and skips it so Generate never sends an unusable capsule source.
    const { linkedConnectorCapsuleIds } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("connector", { selectedKind: "capsule", selectedId: "   " }, "conn-1"),
      ],
      [conn("quality", "conn-1")],
    );
    expect(linkedConnectorCapsuleIds("quality")).toEqual([]);
  });

  it("deduplicates the same capsuleId from two connectors", () => {
    const { linkedConnectorCapsuleIds } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("connector", { selectedKind: "capsule", selectedId: "cap-dup" }, "conn-1"),
        win("connector", { selectedKind: "capsule", selectedId: "cap-dup" }, "conn-2"),
      ],
      [conn("quality", "conn-1"), conn("quality", "conn-2")],
    );
    expect(linkedConnectorCapsuleIds("quality")).toEqual(["cap-dup"]);
  });

  it("ignores connections to non-connector windows", () => {
    const { linkedConnectorCapsuleIds } = makeConnectHarness(
      [win("quality", {}, "quality"), win("files", { resolvedRoot: "/data" }, "files-1")],
      [conn("quality", "files-1")],
    );
    expect(linkedConnectorCapsuleIds("quality")).toEqual([]);
  });

  it("caps the capsule list at MAX_SCOPES when more than 16 capsule connectors are bound", () => {
    // The reader caps at MAX_SCOPES so the QI Generate request never exceeds the server's source
    // limit (mirrors the linkedAllFilesRoots cap). Without this test an off-by-one regression in the
    // `ids.length >= MAX_SCOPES` break would silently let 17+ capsule sources through.
    const connectors = Array.from({ length: 20 }, (_unused, i) =>
      win(
        "connector",
        { selectedKind: "capsule", selectedId: `cap-${String(i)}` },
        `conn-${String(i)}`,
      ),
    );
    const conns = connectors.map((w) => conn("quality", w.id));
    const { linkedConnectorCapsuleIds } = makeConnectHarness(
      [win("quality", {}, "quality"), ...connectors],
      conns,
    );
    expect(linkedConnectorCapsuleIds("quality")).toHaveLength(MAX_SCOPES);
  });
});

describe("linkedConnectorCapsuleSetIds (Epic #710 #718)", () => {
  it("returns the capsuleSetId from a connected Connector window (capsule-set kind)", () => {
    const { linkedConnectorCapsuleSetIds } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("connector", { selectedKind: "capsule-set", selectedId: "set-abc" }, "conn-1"),
      ],
      [conn("quality", "conn-1")],
    );
    expect(linkedConnectorCapsuleSetIds("quality")).toEqual(["set-abc"]);
  });

  it("excludes capsule kind connectors (those flow through linkedConnectorCapsuleIds)", () => {
    const { linkedConnectorCapsuleSetIds } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("connector", { selectedKind: "capsule", selectedId: "cap-1" }, "conn-1"),
      ],
      [conn("quality", "conn-1")],
    );
    expect(linkedConnectorCapsuleSetIds("quality")).toEqual([]);
  });

  it("deduplicates and returns multiple capsule-set ids", () => {
    const { linkedConnectorCapsuleSetIds } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("connector", { selectedKind: "capsule-set", selectedId: "set-1" }, "conn-1"),
        win("connector", { selectedKind: "capsule-set", selectedId: "set-1" }, "conn-2"),
        win("connector", { selectedKind: "capsule-set", selectedId: "set-2" }, "conn-3"),
      ],
      [conn("quality", "conn-1"), conn("quality", "conn-2"), conn("quality", "conn-3")],
    );
    expect(linkedConnectorCapsuleSetIds("quality")).toEqual(["set-1", "set-2"]);
  });

  it("works when the quality window is on the b-side of the connection", () => {
    const { linkedConnectorCapsuleSetIds } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("connector", { selectedKind: "capsule-set", selectedId: "set-xyz" }, "conn-1"),
      ],
      [conn("conn-1", "quality")],
    );
    expect(linkedConnectorCapsuleSetIds("quality")).toEqual(["set-xyz"]);
  });

  it("excludes a connector with an empty selectedId", () => {
    const { linkedConnectorCapsuleSetIds } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("connector", { selectedKind: "capsule-set", selectedId: "" }, "conn-1"),
      ],
      [conn("quality", "conn-1")],
    );
    expect(linkedConnectorCapsuleSetIds("quality")).toEqual([]);
  });

  it("ignores connections to non-connector windows", () => {
    const { linkedConnectorCapsuleSetIds } = makeConnectHarness(
      [win("quality", {}, "quality"), win("files", { resolvedRoot: "/data" }, "files-1")],
      [conn("quality", "files-1")],
    );
    expect(linkedConnectorCapsuleSetIds("quality")).toEqual([]);
  });

  it("caps the capsule-set list at MAX_SCOPES when more than 16 capsule-set connectors are bound", () => {
    const connectors = Array.from({ length: 20 }, (_unused, i) =>
      win(
        "connector",
        { selectedKind: "capsule-set", selectedId: `set-${String(i)}` },
        `conn-${String(i)}`,
      ),
    );
    const conns = connectors.map((w) => conn("quality", w.id));
    const { linkedConnectorCapsuleSetIds } = makeConnectHarness(
      [win("quality", {}, "quality"), ...connectors],
      conns,
    );
    expect(linkedConnectorCapsuleSetIds("quality")).toHaveLength(MAX_SCOPES);
  });
});

// ─── Epic #750 #756 — linkedFigmaSnapshotRunIds ──────────────────────────────
//
// The Figma Snapshot reader is the direct parallel of the connector capsule reader above (same
// dedupe / cap / window-type-exclusion / blank-skip semantics) but reads cfg.snapshotRunId from
// "figma" windows. It previously had ZERO coverage, so a regression in the window-type filter, the
// blank guard, the dedupe set, or the MAX_SCOPES cap was invisible.
describe("linkedFigmaSnapshotRunIds (Epic #750 #756)", () => {
  it("returns empty when the quality window has no connections", () => {
    const { linkedFigmaSnapshotRunIds } = makeConnectHarness([win("quality", {}, "quality")], []);
    expect(linkedFigmaSnapshotRunIds("quality")).toEqual([]);
  });

  it("returns the snapshotRunId from a connected Figma Snapshot window", () => {
    const { linkedFigmaSnapshotRunIds } = makeConnectHarness(
      [win("quality", {}, "quality"), win("figma", { snapshotRunId: "fig-abc" }, "fig-1")],
      [conn("quality", "fig-1")],
    );
    expect(linkedFigmaSnapshotRunIds("quality")).toEqual(["fig-abc"]);
  });

  it("does not expose scoped Figma View cards through the legacy whole-snapshot run-id fallback", () => {
    const { linkedFigmaSnapshotRunIds } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win(
          "figmaView",
          {
            snapshotRunId: "fig-view",
            selectedScreenIdsJson: JSON.stringify(["screen-1"]),
            selectedScreenName: "Login mask",
          },
          "fig-view-1",
        ),
      ],
      [conn("quality", "fig-view-1")],
    );
    expect(linkedFigmaSnapshotRunIds("quality")).toEqual([]);
  });

  it("works when the quality window is on the b-side of the connection", () => {
    const { linkedFigmaSnapshotRunIds } = makeConnectHarness(
      [win("quality", {}, "quality"), win("figma", { snapshotRunId: "fig-xyz" }, "fig-1")],
      [conn("fig-1", "quality")],
    );
    expect(linkedFigmaSnapshotRunIds("quality")).toEqual(["fig-xyz"]);
  });

  it("returns multiple snapshot run ids for multiple connected Figma windows", () => {
    const { linkedFigmaSnapshotRunIds } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("figma", { snapshotRunId: "fig-1" }, "f1"),
        win("figma", { snapshotRunId: "fig-2" }, "f2"),
      ],
      [conn("quality", "f1"), conn("quality", "f2")],
    );
    const ids = linkedFigmaSnapshotRunIds("quality");
    expect(ids).toHaveLength(2);
    expect(ids).toContain("fig-1");
    expect(ids).toContain("fig-2");
  });

  it("ignores connections to non-figma windows", () => {
    const { linkedFigmaSnapshotRunIds } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("connector", { selectedKind: "capsule", selectedId: "cap-1" }, "conn-1"),
        win("files", { resolvedRoot: "/data" }, "files-1"),
      ],
      [conn("quality", "conn-1"), conn("quality", "files-1")],
    );
    expect(linkedFigmaSnapshotRunIds("quality")).toEqual([]);
  });

  it("excludes a figma window with an empty snapshotRunId", () => {
    const { linkedFigmaSnapshotRunIds } = makeConnectHarness(
      [win("quality", {}, "quality"), win("figma", { snapshotRunId: "" }, "fig-1")],
      [conn("quality", "fig-1")],
    );
    expect(linkedFigmaSnapshotRunIds("quality")).toEqual([]);
  });

  it("excludes a figma window with a whitespace-only snapshotRunId (parity with the capsule reader's trim guard)", () => {
    // A blank run id would reach the server and be rejected; the reader trims and treats it as "no
    // selection" so Generate never sends an unusable figma-snapshot source.
    const { linkedFigmaSnapshotRunIds } = makeConnectHarness(
      [win("quality", {}, "quality"), win("figma", { snapshotRunId: "   " }, "fig-1")],
      [conn("quality", "fig-1")],
    );
    expect(linkedFigmaSnapshotRunIds("quality")).toEqual([]);
  });

  it("deduplicates the same snapshotRunId from two whole-snapshot Figma windows", () => {
    const { linkedFigmaSnapshotRunIds } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("figma", { snapshotRunId: "fig-dup" }, "fig-1"),
        win("figma", { snapshotRunId: "fig-dup" }, "fig-2"),
      ],
      [conn("quality", "fig-1"), conn("quality", "fig-2")],
    );
    expect(linkedFigmaSnapshotRunIds("quality")).toEqual(["fig-dup"]);
  });

  it("caps the snapshot list at MAX_SCOPES when more than 16 whole-snapshot Figma windows are bound", () => {
    // Mirrors the capsule reader cap: without this an off-by-one regression in the
    // `ids.length >= MAX_SCOPES` break would let 17+ figma sources through to Generate.
    const figmas = Array.from({ length: 20 }, (_unused, i) =>
      win("figma", { snapshotRunId: `fig-${String(i)}` }, `fig-${String(i)}`),
    );
    const conns = figmas.map((w) => conn("quality", w.id));
    const { linkedFigmaSnapshotRunIds } = makeConnectHarness(
      [win("quality", {}, "quality"), ...figmas],
      conns,
    );
    expect(linkedFigmaSnapshotRunIds("quality")).toHaveLength(MAX_SCOPES);
  });
});

describe("linkedFigmaSnapshotSources — scoped screen sources", () => {
  it("returns a figma-snapshot source scoped to the selected screen ids", () => {
    const { linkedFigmaSnapshotSources } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win(
          "figmaView",
          {
            snapshotRunId: "fig-abc",
            selectedScreenIdsJson: JSON.stringify(["screen-1"]),
            selectedScreenName: "Login mask",
          },
          "fig-1",
        ),
      ],
      [conn("quality", "fig-1")],
    );
    expect(linkedFigmaSnapshotSources("quality")).toEqual([
      {
        kind: "figma-snapshot",
        label: "Login mask",
        snapshotRunId: "fig-abc",
        screenIds: ["screen-1"],
      },
    ]);
  });

  it("returns a JSON-labelled figma-snapshot source from a standalone Figma JSON window", () => {
    const { linkedFigmaSnapshotSources } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win(
          "figmaJson",
          {
            snapshotRunId: "fig-abc",
            screenId: "screen-1",
            selectedScreenIdsJson: JSON.stringify(["screen-1"]),
            selectedScreenName: "Login mask",
          },
          "fig-json-1",
        ),
      ],
      [conn("quality", "fig-json-1")],
    );
    expect(linkedFigmaSnapshotSources("quality")).toEqual([
      {
        kind: "figma-snapshot",
        label: "JSON · Login mask",
        snapshotRunId: "fig-abc",
        screenIds: ["screen-1"],
      },
    ]);
  });

  it("keeps a whole snapshot and a scoped screen from the same run as separate sources", () => {
    const { linkedFigmaSnapshotSources } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("figma", { snapshotRunId: "fig-abc" }, "fig-whole"),
        win(
          "figmaView",
          {
            snapshotRunId: "fig-abc",
            selectedScreenIdsJson: JSON.stringify(["screen-1"]),
            selectedScreenName: "Login mask",
          },
          "fig-scoped",
        ),
      ],
      [conn("quality", "fig-whole"), conn("quality", "fig-scoped")],
    );
    expect(linkedFigmaSnapshotSources("quality")).toEqual([
      { kind: "figma-snapshot", label: "fig-abc", snapshotRunId: "fig-abc" },
      {
        kind: "figma-snapshot",
        label: "Login mask",
        snapshotRunId: "fig-abc",
        screenIds: ["screen-1"],
      },
    ]);
  });

  it("drops a scoped Figma View card whose selected-screen cfg is malformed (fail-safe — never widens to the whole board)", () => {
    // A window opened via "Add to workspace" is SCOPED (it carries selectedScreenName and a
    // selectedScreenIdsJson key). When that JSON is corrupt the scope cannot be resolved, so the
    // window must contribute NOTHING rather than silently degrading to a whole-snapshot ingestion —
    // the scoped-snapshot no-leak invariant. (Previously this fell back to the whole board, leaking
    // every unrelated screen into the QI run.) Only a genuinely unscoped figma window ingests the
    // full snapshot.
    const { linkedFigmaSnapshotSources } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win(
          "figmaView",
          {
            snapshotRunId: "fig-abc",
            selectedScreenIdsJson: "{not-json",
            selectedScreenName: "Ignored mask",
          },
          "fig-1",
        ),
      ],
      [conn("quality", "fig-1")],
    );
    expect(linkedFigmaSnapshotSources("quality")).toEqual([]);
  });

  it("still ingests the whole snapshot for an UNSCOPED figma window (no scope markers)", () => {
    // The fail-safe above must NOT regress the legacy path: a plain figma window connected directly
    // (no selectedScreenIdsJson, no selectedScreenName) is intentionally a whole-snapshot source.
    const { linkedFigmaSnapshotSources } = makeConnectHarness(
      [win("quality", {}, "quality"), win("figma", { snapshotRunId: "fig-abc" }, "fig-1")],
      [conn("quality", "fig-1")],
    );
    expect(linkedFigmaSnapshotSources("quality")).toEqual([
      { kind: "figma-snapshot", label: "fig-abc", snapshotRunId: "fig-abc" },
    ]);
  });

  it("drops a scoped Figma View card whose selectedScreenIdsJson was lost on reload (name kept, ids gone)", () => {
    // Persistence drops an over-cap/invalid selectedScreenIdsJson but keeps selectedScreenName. On
    // reload such a window is still a SCOPED window with an unresolvable scope → it must contribute
    // nothing, never the whole board.
    const { linkedFigmaSnapshotSources } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("figmaView", { snapshotRunId: "fig-abc", selectedScreenName: "Login mask" }, "fig-1"),
      ],
      [conn("quality", "fig-1")],
    );
    expect(linkedFigmaSnapshotSources("quality")).toEqual([]);
  });

  it("dedupes two scoped windows selecting the same screens in a different order", () => {
    const { linkedFigmaSnapshotSources } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win(
          "figmaView",
          {
            snapshotRunId: "fig-abc",
            selectedScreenIdsJson: JSON.stringify(["screen-2", "screen-1"]),
            selectedScreenName: "A",
          },
          "fig-1",
        ),
        win(
          "figmaView",
          {
            snapshotRunId: "fig-abc",
            selectedScreenIdsJson: JSON.stringify(["screen-1", "screen-2"]),
            selectedScreenName: "B",
          },
          "fig-2",
        ),
      ],
      [conn("quality", "fig-1"), conn("quality", "fig-2")],
    );
    const sources = linkedFigmaSnapshotSources("quality");
    expect(sources).toHaveLength(1);
    // Canonical (sorted) screen ids regardless of selection order.
    expect(sources[0]?.screenIds).toEqual(["screen-1", "screen-2"]);
  });
});

describe("linkedImageSources — standalone image sources", () => {
  it("returns an image source for a connected Figma Image window", () => {
    const { linkedImageSources } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win(
          "figmaImage",
          {
            snapshotRunId: "fig-abc",
            screenId: "screen-1",
            selectedScreenName: "Login mask",
            imageSrc: "/api/figma/snapshots/fig-abc/screens/0/image",
          },
          "fig-image-1",
        ),
      ],
      [conn("quality", "fig-image-1")],
    );

    expect(linkedImageSources("quality")).toEqual([
      {
        kind: "image",
        label: "Image · Login mask",
        sourceKind: "figma-snapshot-screen",
        snapshotRunId: "fig-abc",
        screenId: "screen-1",
      },
    ]);
  });

  it("dedupes repeated image windows for the same run and screen", () => {
    const { linkedImageSources } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win(
          "figmaImage",
          { snapshotRunId: "fig-abc", screenId: "screen-1", selectedScreenName: "A" },
          "fig-image-1",
        ),
        win(
          "figmaImage",
          { snapshotRunId: "fig-abc", screenId: "screen-1", selectedScreenName: "B" },
          "fig-image-2",
        ),
      ],
      [conn("quality", "fig-image-1"), conn("quality", "fig-image-2")],
    );

    expect(linkedImageSources("quality")).toHaveLength(1);
    expect(linkedImageSources("quality")[0]?.label).toBe("Image · A");
  });

  it("does not expose image windows through figma-snapshot JSON source readers", () => {
    const harness = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win(
          "figmaImage",
          { snapshotRunId: "fig-abc", screenId: "screen-1", selectedScreenName: "Login mask" },
          "fig-image-1",
        ),
      ],
      [conn("quality", "fig-image-1")],
    );

    expect(harness.linkedFigmaSnapshotRunIds("quality")).toEqual([]);
    expect(harness.linkedFigmaSnapshotSources("quality")).toEqual([]);
  });
});

describe("makeMutations.update", () => {
  it("treats equal serializable cfg patches as no-ops even when arrays are re-created", () => {
    const editor = win(
      "editor",
      {
        root: "/repo",
        file: "src/a.ts",
        openFiles: ["src/a.ts", "src/b.ts"],
        layoutJson: editorLayoutJson("/repo", "src/a.ts", ["src/a.ts", "src/b.ts"]),
      },
      "editor-1",
    );
    const store = { value: [editor] as AppWindow[] };
    const { update } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins: (next) => applyState(store, next),
      zc: { current: 1 },
      worldVP: () => layoutViewport,
    });
    const before = store.value;

    update("editor-1", {
      cfg: {
        root: "/repo",
        file: "src/a.ts",
        openFiles: ["src/a.ts", "src/b.ts"],
        layoutJson: editorLayoutJson("/repo", "src/a.ts", ["src/a.ts", "src/b.ts"]),
      },
    });

    expect(store.value).toBe(before);
    expect(store.value[0]).toBe(editor);
  });

  it("still applies changed nested cfg values", () => {
    const editor = win(
      "editor",
      {
        root: "/repo",
        file: "src/a.ts",
        openFiles: ["src/a.ts"],
        layoutJson: editorLayoutJson("/repo", "src/a.ts", ["src/a.ts"]),
      },
      "editor-1",
    );
    const store = { value: [editor] as AppWindow[] };
    const { update } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins: (next) => applyState(store, next),
      zc: { current: 1 },
      worldVP: () => layoutViewport,
    });

    update("editor-1", {
      cfg: {
        ...editor.cfg,
        openFiles: ["src/a.ts", "src/b.ts"],
      },
    });

    expect(store.value[0]).not.toBe(editor);
    expect(store.value[0]?.cfg["openFiles"]).toEqual(["src/a.ts", "src/b.ts"]);
  });
});

describe("makeMutations.add — visible initial geometry", () => {
  function allocate(
    type: AppWindow["type"],
    viewport: { x: number; y: number; w: number; h: number },
    entry: "add" | "toggle" | "editor" = "add",
  ): AppWindow {
    let wins: AppWindow[] | null = [];
    const setWins: Dispatch<SetStateAction<AppWindow[] | null>> = (update) => {
      wins = typeof update === "function" ? update(wins) : update;
    };
    const actions = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins,
      zc: { current: 0 },
      worldVP: () => viewport,
    });
    if (entry === "toggle") actions.toggleTool(type);
    else if (entry === "editor") actions.openEditorFile({ root: "/fixture", path: "index.ts" });
    else actions.add(type);
    const created = (wins as AppWindow[] | null)?.at(-1);
    if (created === undefined) throw new Error("Expected allocated window");
    return created;
  }

  it.each(["coding", "chat"] as const)(
    "keeps new %s controls inside a reduced workspace",
    (type) => {
      const viewport = { x: 140, y: 80, w: 1100, h: 540 };
      const created = allocate(type, viewport);
      expect(created.x).toBeGreaterThanOrEqual(viewport.x);
      expect(created.y).toBeGreaterThanOrEqual(viewport.y);
      expect(created.x + created.w).toBeLessThanOrEqual(viewport.x + viewport.w);
      expect(created.y + created.h).toBeLessThanOrEqual(viewport.y + viewport.h);
      expect(created.w).toBeGreaterThanOrEqual(WIN_TYPES[type].min.w);
      expect(created.h).toBeGreaterThanOrEqual(WIN_TYPES[type].min.h);
      expect(created.max).toBe(false);
    },
  );

  it("mints a Coding Workbench id that keys its private composer draft (#4271)", () => {
    const created = allocate("coding", { x: 0, y: 0, w: 1400, h: 1000 });
    expect(isCodingWorkbenchDraftWindowId(created.id)).toBe(true);
  });

  it("retains registry defaults when the workspace has room", () => {
    const created = allocate("coding", { x: 0, y: 0, w: 1400, h: 1000 });
    expect(created).toMatchObject({ w: WIN_TYPES.coding.w, h: WIN_TYPES.coding.h, max: false });
  });

  it.each(["toggle", "editor"] as const)(
    "keeps %s allocation inside the same reduced work area",
    (entry) => {
      const viewport = { x: 140, y: 80, w: 1100, h: 540 };
      const type = entry === "editor" ? "editor" : "coding";
      const created = allocate(type, viewport, entry);
      expect(created.x + created.w).toBeLessThanOrEqual(viewport.x + viewport.w);
      expect(created.y + created.h).toBeLessThanOrEqual(viewport.y + viewport.h);
      expect(created.w).toBeGreaterThanOrEqual(WIN_TYPES[type].min.w);
      expect(created.h).toBeGreaterThanOrEqual(WIN_TYPES[type].min.h);
    },
  );

  it("preserves usable type minima when the workspace is smaller", () => {
    const created = allocate("coding", { x: 0, y: 0, w: 200, h: 160 });
    expect(created).toMatchObject({ w: WIN_TYPES.coding.min.w, h: WIN_TYPES.coding.min.h });
  });
});

describe("makeMutations.add — one Help window per topic (#4649)", () => {
  function harness(): {
    add: ReturnType<typeof makeMutations>["add"];
    update: (id: string, patch: Partial<AppWindow>) => void;
    guides: () => readonly AppWindow[];
  } {
    let wins: AppWindow[] | null = [];
    const setWins: Dispatch<SetStateAction<AppWindow[] | null>> = (fn) => {
      wins = typeof fn === "function" ? fn(wins) : fn;
    };
    const zc = { current: 0 };
    const worldVP = (): { x: number; y: number; w: number; h: number } => ({
      x: 0,
      y: 0,
      w: 1600,
      h: 1000,
    });
    const { add } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins,
      zc,
      worldVP,
    });
    return {
      add,
      update: (id, patch): void => {
        wins = (wins ?? []).map((w) => (w.id === id ? { ...w, ...patch } : w));
      },
      guides: () => (wins ?? []).filter((w) => w.type === "help"),
    };
  }

  it("focuses and restores the open guide when the same topic is asked for again", () => {
    const h = harness();
    const chat = h.add("help", { topic: "chat" });
    const files = h.add("help", { topic: "files" });
    expect(chat).not.toBeNull();
    expect(files).not.toBe(chat);
    if (chat === null) return;
    h.update(chat, { minimized: true });

    expect(h.add("help", { topic: "chat" })).toBe(chat);
    expect(h.guides()).toHaveLength(2);
    const reopened = h.guides().find((w) => w.id === chat);
    const other = h.guides().find((w) => w.id === files);
    expect(reopened?.minimized).toBe(false);
    expect(reopened?.z).toBeGreaterThan(other?.z ?? Infinity);
    expect(reopened?.cfg["topic"]).toBe("chat");
  });

  // The open guide points at the controls of the window it was last asked from (#4710).
  it("follows to the window the guide is asked from again", () => {
    const h = harness();
    const guide = h.add("help", { topic: "chat", sourceWindowId: "chat-1" });
    expect(h.add("help", { topic: "chat", sourceWindowId: "chat-2" })).toBe(guide);
    expect(h.guides()).toHaveLength(1);
    expect(h.guides()[0]?.cfg).toEqual({ topic: "chat", sourceWindowId: "chat-2" });
    // Asked from a link in another guide, it keeps the window it knew.
    expect(h.add("help", { topic: "chat" })).toBe(guide);
    expect(h.guides()[0]?.cfg).toEqual({ topic: "chat", sourceWindowId: "chat-2" });
  });

  // A guide that covers the window it explains hides the controls it points at (#4710). The guide's
  // opener supplies the place; the workspace applies it to a new window and keeps its own otherwise.
  describe("opens beside the window it was asked from", () => {
    const HELP = WIN_TYPES.help;

    function guideFor(source: Partial<AppWindow>): {
      readonly guide: AppWindow | undefined;
      readonly fallback: AppWindow | undefined;
    } {
      const h = harness();
      const files = h.add("files");
      if (files === null) throw new Error("no source window");
      h.update(files, { y: 80, h: 500, ...source });
      h.add("help", { topic: "files", sourceWindowId: files }, besideWindow(files));
      // The place a guide gets when it was not asked from a window: the ordinary cascade.
      const plain = harness();
      plain.add("files");
      plain.add("help", { topic: "files" });
      return { guide: h.guides()[0], fallback: plain.guides()[0] };
    }

    it("to its right when the view has room there", () => {
      const { guide } = guideFor({ x: 100, w: 600 });
      expect(guide).toMatchObject({ x: 716, y: 80, w: HELP.w, h: HELP.h });
    });

    it("to its left when only that side has room", () => {
      const { guide } = guideFor({ x: 900, w: 600 });
      expect(guide).toMatchObject({ x: 900 - 16 - HELP.w, y: 80 });
    });

    it("stays inside the view when the source sits low", () => {
      const { guide } = guideFor({ x: 100, w: 600, y: 700, h: 280 });
      expect(guide).toMatchObject({ x: 716, y: 1000 - HELP.h - 16 });
    });

    it.each([
      ["right edge when there is more room on the right", { x: 100, w: 1100 }, 1600 - HELP.w - 16],
      ["left edge when there is more room on the left", { x: 300, w: 1100 }, 16],
    ] as const)("leans to the view's %s", (_case, source, x) => {
      // Neither side holds the whole guide: it covers as little of the source as it can.
      expect(guideFor(source).guide).toMatchObject({ x, y: 80 });
    });

    it.each([
      ["the source is minimized", { x: 100, w: 600, minimized: true }],
      ["the source fills the workspace", { x: 100, w: 600, max: true }],
    ] as const)("takes the ordinary place when %s", (_case, source) => {
      const { guide, fallback } = guideFor(source);
      expect(fallback).toBeDefined();
      expect({ x: guide?.x, y: guide?.y }).toEqual({ x: fallback?.x, y: fallback?.y });
    });

    it("takes the ordinary place when the window it names is not open", () => {
      const h = harness();
      h.add("files");
      h.add("help", { topic: "files", sourceWindowId: "files-gone" }, besideWindow("files-gone"));
      const plain = harness();
      plain.add("files");
      plain.add("help", { topic: "files" });
      expect(h.guides()[0]).toMatchObject({ x: plain.guides()[0]?.x, y: plain.guides()[0]?.y });
    });
  });
});

describe("makeMutations.add — QI run-card dedup (#270)", () => {
  function harness(): {
    add: ReturnType<typeof makeMutations>["add"];
    cards: () => readonly AppWindow[];
  } {
    let wins: AppWindow[] | null = [];
    const setWins: Dispatch<SetStateAction<AppWindow[] | null>> = (fn) => {
      wins = typeof fn === "function" ? fn(wins) : fn;
    };
    const zc = { current: 0 };
    const worldVP = (): { x: number; y: number; w: number; h: number } => ({
      x: 0,
      y: 0,
      w: 1000,
      h: 800,
    });
    const { add } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins,
      zc,
      worldVP,
    });
    return { add, cards: () => (wins ?? []).filter((w) => w.type === "qiRun") };
  }

  it("focuses the existing card when the same runId is opened again (no duplicate)", () => {
    const h = harness();
    const id1 = h.add("qiRun", { runId: "qi-run-1" });
    const id2 = h.add("qiRun", { runId: "qi-run-1" });
    expect(id2).toBe(id1);
    expect(h.cards()).toHaveLength(1);
  });

  it("merges incoming cfg into the existing card when the same runId is reopened", () => {
    const h = harness();
    const id1 = h.add("qiRun", { runId: "qi-run-1" });
    const id2 = h.add("qiRun", {
      runId: "qi-run-1",
      connectedSourcesJson: JSON.stringify([
        { kind: "workspace", label: "specs", path: "/abs/specs" },
      ]),
    });
    expect(id2).toBe(id1);
    expect(h.cards()).toHaveLength(1);
    expect(h.cards()[0]?.cfg).toMatchObject({
      runId: "qi-run-1",
      connectedSourcesJson: JSON.stringify([
        { kind: "workspace", label: "specs", path: "/abs/specs" },
      ]),
    });
  });

  it("overwrites carried source handles with an explicit empty set when a run row is reopened", () => {
    const h = harness();
    const staleHandles = JSON.stringify([
      { kind: "workspace", label: "specs", path: "/abs/specs" },
    ]);
    const id1 = h.add("qiRun", {
      runId: "qi-run-1",
      connectedSourcesJson: staleHandles,
    });
    const id2 = h.add("qiRun", { runId: "qi-run-1", connectedSourcesJson: "[]" });
    expect(id2).toBe(id1);
    expect(h.cards()).toHaveLength(1);
    expect(h.cards()[0]?.cfg).toMatchObject({
      runId: "qi-run-1",
      connectedSourcesJson: "[]",
    });
  });

  it("opens a separate card for a different runId", () => {
    const h = harness();
    h.add("qiRun", { runId: "qi-run-1" });
    h.add("qiRun", { runId: "qi-run-2" });
    expect(h.cards()).toHaveLength(2);
  });
});

// GEN-DUP-NEAR-007 — a scoped Figma-view card (a "figma" add carrying selectedScreenIdsJson) must
// take its geometry from the registry's figmaView entry, not from hardcoded literals. This pins the
// spawned card's w/h/min* to WIN_TYPES.figmaView (clamped against the figma-manager minimums) so a
// future WIN_TYPES.figmaView geometry change cannot silently diverge from the spawn path.
// #4068: the server keeps the Workbench composer draft under the window's own id. The id the shell
// mints is the producer here, so the test asks it rather than restating its shape; the draft route
// had refused every real Workbench window because the two disagreed.
describe("makeMutations.add — the Coding Workbench window id keys its private draft", () => {
  it("mints an id the draft route admits", () => {
    let wins: AppWindow[] | null = [];
    const setWins: Dispatch<SetStateAction<AppWindow[] | null>> = (fn) => {
      wins = typeof fn === "function" ? fn(wins) : fn;
    };
    const { add } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins,
      zc: { current: 0 },
      worldVP: () => ({ x: 0, y: 0, w: 2000, h: 2000 }),
    });

    const id = add("coding");
    const chat = add("chat");
    if (id === null || chat === null) throw new Error("Expected both windows to open.");

    expect((wins ?? []).map((w) => w.type)).toEqual(["coding", "chat"]);
    expect(isCodingWorkbenchDraftWindowId(id)).toBe(true);
    expect(isCodingWorkbenchDraftWindowId(chat)).toBe(false);
  });
});

describe("makeMutations.add — scoped Figma-view card geometry (#GEN-DUP-NEAR-007)", () => {
  it("sources the spawned figma-view card geometry from WIN_TYPES.figmaView", () => {
    let wins: AppWindow[] | null = [];
    const setWins: Dispatch<SetStateAction<AppWindow[] | null>> = (fn) => {
      wins = typeof fn === "function" ? fn(wins) : fn;
    };
    const { add } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins,
      zc: { current: 0 },
      worldVP: () => ({ x: 0, y: 0, w: 2000, h: 2000 }),
    });

    const id = add("figma", { selectedScreenIdsJson: JSON.stringify(["screen-1"]) });
    const card = (wins ?? []).find((w) => w.id === id);
    if (card === undefined) throw new Error("Expected a spawned figma-view card.");

    const fv = WIN_TYPES.figmaView;
    const figma = WIN_TYPES.figma;
    expect(card.w).toBe(Math.max(fv.w, Math.max(figma.min.w, fv.min.w)));
    expect(card.h).toBe(Math.max(fv.h, Math.max(figma.min.h, fv.min.h)));
    // The registry values are the source of truth: w/h come straight from figmaView, and the
    // minimums are the figma-manager minimums clamped up to at least the figmaView minimums.
    expect(card.w).toBe(fv.w);
    expect(card.h).toBe(fv.h);
  });
});

describe("makeMutations.add — per-conversation Chat windows", () => {
  it("keeps the existing chat window when a different conversation opens", () => {
    let wins: AppWindow[] | null = [win("chat", { chatId: "chat-1", title: "Chat 1" }, "chat")];
    const setWins: Dispatch<SetStateAction<AppWindow[] | null>> = (fn) => {
      wins = typeof fn === "function" ? fn(wins) : fn;
    };
    const { add } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins,
      zc: { current: 4 },
      worldVP: () => ({ x: 0, y: 0, w: 1000, h: 800 }),
    });

    const id = add("chat", { chatId: "chat-2", title: "Chat 2" });

    expect(id).not.toBe("chat");
    expect(wins?.filter((window) => window.type === "chat")).toHaveLength(2);
    expect(wins?.find((window) => window.id === "chat")?.cfg).toEqual({
      chatId: "chat-1",
      title: "Chat 1",
    });
    expect(wins?.find((window) => window.id === id)?.cfg).toEqual({
      chatId: "chat-2",
      memoryEnabled: false,
      title: "Chat 2",
    });
  });

  // GEN-PERF-CHAT-001 — the old singleton prevented multiple hosts from fighting over one global
  // active-chat pointer by deleting the first window. Hosts now own isolated sessions, so the pin
  // moves to the actual invariant: different conversations get different windows and identities.
  it("add('chat', A) then add('chat', B) preserves both chat windows", () => {
    let wins: AppWindow[] | null = [];
    const setWins: Dispatch<SetStateAction<AppWindow[] | null>> = (fn) => {
      wins = typeof fn === "function" ? fn(wins) : fn;
    };
    const { add } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins,
      zc: { current: 1 },
      worldVP: () => ({ x: 0, y: 0, w: 1000, h: 800 }),
    });

    const firstId = add("chat", { chatId: "A", title: "Chat A" });
    const secondId = add("chat", { chatId: "B", title: "Chat B" });

    expect(firstId).not.toBeNull();
    expect(secondId).not.toBeNull();
    expect(secondId).not.toBe(firstId);
    const chatWindows = (wins ?? []).filter((w) => w.type === "chat");
    expect(chatWindows).toHaveLength(2);
    expect(chatWindows.map((window) => window.cfg["chatId"])).toEqual(["A", "B"]);
    expect(chatWindows.map((window) => window.cfg["memoryEnabled"])).toEqual([false, false]);
  });

  it("enforces the global workspace bound while still focusing an existing chat", () => {
    let wins: AppWindow[] | null = Array.from({ length: MAX_WORKSPACE_WINDOWS }, (_, index) => ({
      ...win("chat", { chatId: `chat-${String(index)}` }, `chat-window-${String(index)}`),
      minimized: index === 0,
      z: index + 1,
    }));
    const setWins: Dispatch<SetStateAction<AppWindow[] | null>> = (fn) => {
      wins = typeof fn === "function" ? fn(wins) : fn;
    };
    const onWindowLimitReached = vi.fn();
    const { add } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      onWindowLimitReached,
      setWins,
      zc: { current: MAX_WORKSPACE_WINDOWS },
      worldVP: () => ({ x: 0, y: 0, w: 1000, h: 800 }),
    });

    expect(add("chat", { chatId: "overflow-chat" })).toBeNull();
    expect(onWindowLimitReached).toHaveBeenCalledExactlyOnceWith(MAX_WORKSPACE_WINDOWS);
    expect(wins).toHaveLength(MAX_WORKSPACE_WINDOWS);
    expect(add("chat", { chatId: "chat-0" })).toBe("chat-window-0");
    expect(onWindowLimitReached).toHaveBeenCalledOnce();
    expect(wins?.find((window) => window.id === "chat-window-0")?.minimized).toBe(false);
  });

  it("reports a live window-cap rejection before React evaluates a deferred updater", () => {
    const wins = Array.from({ length: MAX_WORKSPACE_WINDOWS }, (_, index) =>
      win("chat", { chatId: `chat-${String(index)}` }, `chat-window-${String(index)}`),
    );
    const winsRef: MutableRefObject<AppWindow[]> = { current: wins };
    const setWins = vi.fn<Dispatch<SetStateAction<AppWindow[] | null>>>();
    const onWindowLimitReached = vi.fn();
    const { add } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      onWindowLimitReached,
      setWins,
      winsRef,
      zc: { current: MAX_WORKSPACE_WINDOWS },
      worldVP: () => ({ x: 0, y: 0, w: 1000, h: 800 }),
    });

    expect(add("chat", { chatId: "overflow-chat" })).toBeNull();
    expect(onWindowLimitReached).toHaveBeenCalledExactlyOnceWith(MAX_WORKSPACE_WINDOWS);
    expect(setWins).not.toHaveBeenCalled();
  });

  it("preserves an explicit memory preference while defaulting a new chat window off", () => {
    let wins: AppWindow[] | null = [];
    const setWins: Dispatch<SetStateAction<AppWindow[] | null>> = (fn) => {
      wins = typeof fn === "function" ? fn(wins) : fn;
    };
    const { add } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins,
      zc: { current: 1 },
      worldVP: () => ({ x: 0, y: 0, w: 1000, h: 800 }),
    });

    add("chat", { chatId: "new-chat" });
    add("chat", { chatId: "restored-chat", memoryEnabled: true });

    const chatWindows = (wins ?? []).filter((window) => window.type === "chat");
    expect(chatWindows[0]?.cfg["memoryEnabled"]).toBe(false);
    expect(chatWindows[1]?.cfg["memoryEnabled"]).toBe(true);
  });

  it("focuses the existing window when the same conversation opens again", () => {
    let wins: AppWindow[] | null = [
      { ...win("chat", { chatId: "A", title: "Chat A" }, "chat-a"), minimized: true, z: 1 },
    ];
    const setWins: Dispatch<SetStateAction<AppWindow[] | null>> = (fn) => {
      wins = typeof fn === "function" ? fn(wins) : fn;
    };
    const { add } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins,
      zc: { current: 4 },
      worldVP: () => ({ x: 0, y: 0, w: 1000, h: 800 }),
    });

    expect(add("chat", { chatId: "A", title: "Ignored duplicate" })).toBe("chat-a");
    expect(wins).toHaveLength(1);
    expect(wins?.[0]).toMatchObject({
      id: "chat-a",
      minimized: false,
      z: 5,
      cfg: { chatId: "A", title: "Chat A" },
    });
  });
});

describe("makeMutations.openEditorFile", () => {
  function harness(
    initial: readonly AppWindow[] = [],
    vp: typeof layoutViewport | null = layoutViewport,
  ): {
    readonly openEditorFile: ReturnType<typeof makeMutations>["openEditorFile"];
    readonly wins: () => readonly AppWindow[];
  } {
    const store = { value: [...initial] as AppWindow[] | null };
    const zc: MutableRefObject<number> = { current: 10 };
    const winsRef: MutableRefObject<AppWindow[]> = { current: store.value ?? [] };
    const { openEditorFile } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins: (update) => {
        applyState(store, update);
        winsRef.current = store.value ?? [];
      },
      zc,
      worldVP: () => vp,
      winsRef,
    });
    return { openEditorFile, wins: () => store.value ?? [] };
  }

  it("reuses the editor for the same root and reveals the requested line range", () => {
    const editor = {
      ...win(
        "editor",
        { root: "/repo", file: "src/old.ts", openFiles: ["src/old.ts"] },
        "editor-1",
      ),
      minimized: true,
    };
    const h = harness([editor, win("chat", {}, "chat-1")]);

    const result = h.openEditorFile({
      root: "/repo/",
      path: "/packages/keiko-harness/src/context.ts",
      lineStart: 50,
      lineEnd: 57,
    });

    expect(result).toEqual({ ok: true, windowId: "editor-1" });
    const editors = h.wins().filter((w) => w.type === "editor");
    expect(editors).toHaveLength(1);
    expect(editors[0]).toMatchObject({
      id: "editor-1",
      minimized: false,
      cfg: {
        root: "/repo",
        file: "packages/keiko-harness/src/context.ts",
        rootBinding: "coding-repository",
        openFiles: ["src/old.ts", "packages/keiko-harness/src/context.ts"],
        revealLineStart: 50,
        revealLineEnd: 57,
      },
    });
    expect(typeof editors[0]?.cfg["revealRequestId"]).toBe("string");
  });

  it.each([null, "coding-repository"] as const)(
    "opens an Editor with the requested Files binding (%s) when the same root has a different binding",
    (rootBinding): void => {
      const existingBinding = rootBinding === null ? "coding-repository" : undefined;
      const h = harness([
        win(
          "editor",
          { root: "/repo", rootBinding: existingBinding, file: "src/old.ts" },
          "editor-existing",
        ),
      ]);

      const opened = h.openEditorFile({ root: "/repo", path: "src/new.ts", rootBinding });

      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new TypeError("Files accepted no Editor window");
      expect(opened.windowId).not.toBe("editor-existing");
      expect(h.wins()).toHaveLength(2);
      const editor = h.wins().find((window) => window.id === opened.windowId);
      expect(editor?.cfg).toMatchObject({ root: "/repo", file: "src/new.ts" });
      expect(editor?.cfg["rootBinding"]).toBe(rootBinding ?? undefined);
      expect(h.wins().find((window) => window.id === "editor-existing")?.cfg).toMatchObject({
        rootBinding: existingBinding,
        file: "src/old.ts",
      });
    },
  );

  it("clears a previous citation jump on an ordinary file open", () => {
    const h = harness([
      win(
        "editor",
        {
          root: "/repo",
          file: "src/old.ts",
          revealLineStart: 42,
          revealLineEnd: 44,
          revealRequestId: "old-reveal",
        },
        "editor-1",
      ),
    ]);
    expect(h.openEditorFile({ root: "/repo", path: "src/next.ts" }).ok).toBe(true);
    const cfg = h.wins().find((window) => window.id === "editor-1")?.cfg;
    expect(cfg?.["revealLineStart"]).toBeUndefined();
    expect(cfg?.["revealLineEnd"]).toBeUndefined();
    expect(cfg?.["revealRequestId"]).toBeUndefined();
  });

  it.each([false, true])("keeps managed task root binding when reuse=%s", (reuse) => {
    const root = "/repo/.keiko/dev/ui/task-workspaces/repo/ws-1";
    const h = harness(reuse ? [win("editor", { root, file: "old.ts" }, "task-editor")] : []);
    expect(h.openEditorFile({ root, path: "next.ts" }).ok).toBe(true);
    const editor = h.wins().find((w) => w.type === "editor");
    expect(editor?.cfg["rootBinding"]).toBeUndefined();
    expect(editor?.cfg["root"]).toBe(root);
    expect(editor?.cfg["file"]).toBe("next.ts");
  });

  it("updates a reused editor's persisted layout so a stale active tab cannot override the target", () => {
    const staleFile = "packages/keiko-harness/src/context.test.ts";
    const targetFile = "packages/keiko-harness/src/context.ts";
    const h = harness([
      win(
        "editor",
        {
          root: "/repo",
          file: staleFile,
          openFiles: [staleFile],
          layoutJson: editorLayoutJson("/repo", staleFile, [staleFile], 1_800),
        },
        "editor-1",
      ),
    ]);

    const result = h.openEditorFile({
      root: "/repo",
      path: targetFile,
      lineStart: 50,
      lineEnd: 57,
    });

    expect(result).toEqual({ ok: true, windowId: "editor-1" });
    const editor = h.wins().find((w) => w.id === "editor-1");
    if (editor === undefined) throw new Error("Expected reused editor window.");
    expect(editor.cfg).toMatchObject({
      file: targetFile,
      openFiles: [staleFile, targetFile],
      revealLineStart: 50,
      revealLineEnd: 57,
    });
    const openFiles = editor.cfg["openFiles"];
    const layout = createEditorLayoutStateV2({
      root: "/repo",
      file: String(editor.cfg["file"] ?? ""),
      openFiles: Array.isArray(openFiles) ? openFiles : [],
      layoutJson:
        typeof editor.cfg["layoutJson"] === "string" ? editor.cfg["layoutJson"] : undefined,
      defaultSidebarWidth: EDITOR_SIDEBAR_DEFAULT_WIDTH,
      minSidebarWidth: EDITOR_SIDEBAR_MIN_WIDTH,
      maxSidebarWidth: EDITOR_SIDEBAR_PERSISTED_MAX_WIDTH,
    });
    expect(activeEditorPane(layout).activeFile).toBe(targetFile);
    expect(activeEditorPane(layout).openFiles).toEqual([staleFile, targetFile]);
    expect(layout.sidebarWidth).toBe(1_800);
  });

  it("opens a new editor for a new root without duplicating an existing different-root editor", () => {
    const h = harness([
      win("editor", { root: "/repo-a", file: "src/a.ts", openFiles: ["src/a.ts"] }, "editor-a"),
    ]);

    const result = h.openEditorFile({ root: "/repo-b", path: "src/b.ts", lineStart: 8 });

    expect(result.ok).toBe(true);
    expect(h.wins().filter((w) => w.type === "editor")).toHaveLength(2);
    const opened = h.wins().find((w) => w.type === "editor" && w.id !== "editor-a");
    expect(opened).toMatchObject({
      type: "editor",
      cfg: {
        root: "/repo-b",
        file: "src/b.ts",
        openFiles: ["src/b.ts"],
        revealLineStart: 8,
        revealLineEnd: 8,
      },
    });
  });

  it("rejects a new editor when the workspace-wide window limit is reached", () => {
    const initial = Array.from({ length: MAX_WORKSPACE_WINDOWS }, (_, index) =>
      win("files", {}, `files-${String(index)}`),
    );
    const store = { value: initial as AppWindow[] | null };
    const winsRef: MutableRefObject<AppWindow[]> = { current: initial };
    const onWindowLimitReached = vi.fn();
    const { openEditorFile } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      onWindowLimitReached,
      setWins: (update) => applyState(store, update),
      zc: { current: MAX_WORKSPACE_WINDOWS },
      worldVP: () => layoutViewport,
      winsRef,
    });

    const result = openEditorFile({ root: "/repo", path: "src/a.ts" });

    expect(result.ok).toBe(false);
    expect(store.value).toHaveLength(MAX_WORKSPACE_WINDOWS);
    expect(onWindowLimitReached).toHaveBeenCalledExactlyOnceWith(MAX_WORKSPACE_WINDOWS);
  });

  it("strips a re-included root prefix so an absolute reference stays root-relative (#1374)", () => {
    // Issue #1374: a reference that re-includes the selected root (e.g. "/repo/src/a.ts") must be
    // reduced to the bare root-relative identifier the BFF expects, not persisted as a malformed
    // "repo/src/a.ts" that would resolve outside the root.
    const h = harness([
      win("editor", { root: "/repo", file: "src/old.ts", openFiles: ["src/old.ts"] }, "editor-1"),
    ]);

    const result = h.openEditorFile({ root: "/repo", path: "/repo/src/a.ts" });

    expect(result).toEqual({ ok: true, windowId: "editor-1" });
    const editor = h.wins().find((w) => w.type === "editor");
    expect(editor?.cfg).toMatchObject({ root: "/repo", file: "src/a.ts" });
  });

  it("rejects a traversal-escaping repository reference (#1374)", () => {
    const h = harness();

    const result = h.openEditorFile({ root: "/repo", path: "../../etc/passwd" });

    expect(result).toEqual({
      ok: false,
      message: "This repository reference is not a valid file path.",
    });
    expect(h.wins().filter((w) => w.type === "editor")).toHaveLength(0);
  });

  it("returns a user-facing error when viewport geometry is unavailable", () => {
    const h = harness([], null);

    const result = h.openEditorFile({ root: "/repo", path: "src/a.ts" });

    expect(result).toEqual({
      ok: false,
      message: "Unable to open editor because the workspace viewport is not ready.",
    });
    expect(h.wins()).toEqual([]);
  });

  it("returns success synchronously even when React defers the queued state updater", () => {
    const editor = win("editor", { root: "/repo", file: "src/old.ts" }, "editor-1");
    const queued: SetStateAction<AppWindow[] | null>[] = [];
    const winsRef: MutableRefObject<AppWindow[]> = { current: [editor] };
    const { openEditorFile } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins: (update) => {
        queued.push(update);
      },
      zc: { current: 1 },
      worldVP: () => layoutViewport,
      winsRef,
    });

    const result = openEditorFile({ root: "/repo", path: "src/new.ts", lineStart: 3 });

    expect(result).toEqual({ ok: true, windowId: "editor-1" });
    expect(queued).toHaveLength(1);
  });
});

describe("makeMutations.maximize", () => {
  function harness(
    initial: AppWindow[],
    vp = { x: 0, y: 0, w: 1000, h: 800 },
  ): {
    maximize: ReturnType<typeof makeMutations>["maximize"];
    windows: () => readonly AppWindow[];
  } {
    let wins: AppWindow[] | null = initial;
    const setWins: Dispatch<SetStateAction<AppWindow[] | null>> = (fn) => {
      wins = typeof fn === "function" ? fn(wins) : fn;
    };
    const { maximize } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins,
      zc: { current: 10 },
      worldVP: () => vp,
    });
    return { maximize, windows: () => wins ?? [] };
  }

  it("restores a maximized window to its previous frame", () => {
    const h = harness([
      {
        ...win("files", {}, "files-1"),
        x: 20,
        y: 30,
        w: 300,
        h: 340,
      },
    ]);

    h.maximize("files-1");
    expect(h.windows()[0]).toMatchObject({
      max: true,
      prev: { x: 20, y: 30, w: 300, h: 340 },
      x: 0,
      y: 0,
      w: 1000,
      h: 800,
    });

    h.maximize("files-1");
    expect(h.windows()[0]).toMatchObject({
      max: false,
      x: 20,
      y: 30,
      w: 300,
      h: 340,
    });
    expect(h.windows()[0]?.prev).toBeUndefined();
  });

  it("recovers a maximized window without prev to the type default frame", () => {
    const type = "files";
    const h = harness([
      {
        ...win(type, {}, "files-1"),
        x: 0,
        y: 0,
        w: 1000,
        h: 800,
        max: true,
      },
    ]);

    h.maximize("files-1");

    expect(h.windows()[0]).toMatchObject({
      max: false,
      w: WIN_TYPES[type].w,
      h: WIN_TYPES[type].h,
    });
    expect(h.windows()[0]?.x).toBeGreaterThan(0);
    expect(h.windows()[0]?.y).toBeGreaterThan(0);
    expect(h.windows()[0]?.prev).toBeUndefined();
  });
});

describe("makeMutations.minimize/restore", () => {
  function harness(initial: AppWindow[]): {
    focus: ReturnType<typeof makeMutations>["focus"];
    minimize: ReturnType<typeof makeMutations>["minimize"];
    restore: ReturnType<typeof makeMutations>["restore"];
    windows: () => readonly AppWindow[];
  } {
    let wins: AppWindow[] | null = initial;
    const setWins: Dispatch<SetStateAction<AppWindow[] | null>> = (fn) => {
      wins = typeof fn === "function" ? fn(wins) : fn;
    };
    const { focus, minimize, restore } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins,
      zc: { current: 10 },
      worldVP: () => ({ x: 0, y: 0, w: 1000, h: 800 }),
    });
    return { focus, minimize, restore, windows: () => wins ?? [] };
  }

  it("marks a window minimized without removing it", () => {
    const h = harness([win("files", {}, "files-1")]);

    h.minimize("files-1");

    expect(h.windows()).toHaveLength(1);
    expect(h.windows()[0]).toMatchObject({ id: "files-1", minimized: true });
  });

  it("restores a minimized window and raises it", () => {
    const h = harness([{ ...win("files", {}, "files-1"), minimized: true, z: 3 }]);

    h.restore("files-1");

    expect(h.windows()[0]).toMatchObject({ id: "files-1", minimized: false, z: 11 });
  });

  it("keeps the same window-list reference when focusing the already-front window", () => {
    const h = harness([
      { ...win("files", {}, "files-1"), z: 1 },
      { ...win("chat", {}, "chat-1"), z: 10 },
    ]);
    const before = h.windows();

    h.focus("chat-1");

    expect(h.windows()).toBe(before);
  });

  it("raises a non-front window when focused", () => {
    const h = harness([
      { ...win("files", {}, "files-1"), z: 1 },
      { ...win("chat", {}, "chat-1"), z: 10 },
    ]);

    h.focus("files-1");

    expect(h.windows().find((w) => w.id === "files-1")).toMatchObject({ z: 11 });
  });

  it("raises above the current maximum z even when the z counter is stale", () => {
    const h = harness([
      { ...win("files", {}, "files-1"), z: 1 },
      { ...win("chat", {}, "chat-1"), z: 100 },
    ]);

    h.focus("files-1");

    expect(h.windows().find((w) => w.id === "files-1")).toMatchObject({ z: 101 });
  });

  it("keeps the same window-list reference when restoring an already-front visible window", () => {
    const h = harness([
      { ...win("files", {}, "files-1"), z: 1 },
      { ...win("chat", {}, "chat-1"), z: 10 },
    ]);
    const before = h.windows();

    h.restore("chat-1");

    expect(h.windows()).toBe(before);
  });
});

describe("makeMutations.toggleTool — Local Knowledge singleton", () => {
  it("opens a new tool above a persisted window when the z counter is stale", () => {
    let wins: AppWindow[] | null = [{ ...win("chat", { chatId: "chat-1" }, "chat-1"), z: 10 }];
    const { toggleTool } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins: (update) => {
        wins = typeof update === "function" ? update(wins) : update;
      },
      zc: { current: 0 },
      worldVP: () => ({ x: 0, y: 0, w: 1000, h: 800 }),
    });

    toggleTool("settings");

    expect(wins?.find((window) => window.id === "settings")).toMatchObject({ z: 11 });
  });

  it("restores an existing navigation window above a later chat window", () => {
    let wins: AppWindow[] | null = [
      { ...win("settings", {}, "settings"), minimized: true, z: 2 },
      { ...win("chat", { chatId: "chat-1" }, "chat-1"), z: 100 },
    ];
    const { toggleTool } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins: (update) => {
        wins = typeof update === "function" ? update(wins) : update;
      },
      zc: { current: 2 },
      worldVP: () => ({ x: 0, y: 0, w: 1000, h: 800 }),
    });

    toggleTool("settings");

    expect(wins?.find((window) => window.id === "settings")).toMatchObject({
      minimized: false,
      z: 101,
    });
  });

  it("opens one Local Knowledge tool window and minimizes it (never closes it) on the next toggle", () => {
    let wins: AppWindow[] | null = [];
    const setWins: Dispatch<SetStateAction<AppWindow[] | null>> = (fn) => {
      wins = typeof fn === "function" ? fn(wins) : fn;
    };
    const { toggleTool } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins,
      zc: { current: 0 },
      worldVP: () => ({ x: 0, y: 0, w: 1000, h: 800 }),
    });

    toggleTool("localKnowledge");
    expect(wins?.filter((w) => w.type === "localKnowledge")).toHaveLength(1);

    toggleTool("localKnowledge");
    expect(wins?.filter((w) => w.type === "localKnowledge")).toHaveLength(1);
    expect(wins?.find((w) => w.type === "localKnowledge")?.minimized).toBe(true);

    toggleTool("localKnowledge");
    expect(wins?.find((w) => w.type === "localKnowledge")?.minimized).toBe(false);
  });

  it("raises an open window that sits behind another window instead of removing it", () => {
    let wins: AppWindow[] | null = [
      { ...win("governedGit", {}, "governedGit"), z: 1 },
      { ...win("chat", { chatId: "chat-1" }, "chat-1"), z: 5 },
    ];
    const { toggleTool } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins: (update) => {
        wins = typeof update === "function" ? update(wins) : update;
      },
      zc: { current: 5 },
      worldVP: () => ({ x: 0, y: 0, w: 1000, h: 800 }),
    });

    toggleTool("governedGit");

    expect(wins).toHaveLength(2);
    expect(wins?.find((w) => w.id === "governedGit")).toMatchObject({ z: 6 });
    expect(wins?.find((w) => w.id === "governedGit")?.minimized).not.toBe(true);
  });

  it("classifies a launcher click from one list: open, restore, raise or minimize", () => {
    const back = { ...win("governedGit", {}, "governedGit"), z: 1 };
    const front = { ...win("chat", { chatId: "chat-1" }, "chat-1"), z: 5 };
    expect(classifyToolToggle([back, front], "governedGit")).toBe("raise");
    expect(classifyToolToggle([back, front], "chat")).toBe("minimize");
    expect(classifyToolToggle([{ ...back, minimized: true }, front], "governedGit")).toBe(
      "restore",
    );
    expect(classifyToolToggle(null, "governedGit")).toBe("open");
    // A z tie is never frontmost, so the click raises rather than closing.
    expect(classifyToolToggle([back, { ...front, z: 1 }], "governedGit")).toBe("raise");
  });

  it("setToolOpen sets an explicit state regardless of stacking", () => {
    let wins: AppWindow[] | null = [
      { ...win("governedGit", {}, "governedGit"), z: 1 },
      { ...win("chat", { chatId: "chat-1" }, "chat-1"), z: 5 },
    ];
    const { setToolOpen } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins: (update) => {
        wins = typeof update === "function" ? update(wins) : update;
      },
      zc: { current: 5 },
      worldVP: () => ({ x: 0, y: 0, w: 1000, h: 800 }),
    });

    setToolOpen("governedGit", false);
    expect(wins?.find((w) => w.id === "governedGit")?.minimized).toBe(true);
    setToolOpen("governedGit", false);
    expect(wins?.find((w) => w.id === "governedGit")?.minimized).toBe(true);
    setToolOpen("governedGit", true);
    expect(wins?.find((w) => w.id === "governedGit")).toMatchObject({ minimized: false, z: 6 });
    setToolOpen("governedGit", true);
    expect(wins?.find((w) => w.id === "governedGit")?.z).toBe(6);
    setToolOpen("settings", false);
    expect(wins?.some((w) => w.id === "settings")).toBe(false);
  });

  it("treats a window beneath only minimized windows as frontmost and minimizes it", () => {
    let wins: AppWindow[] | null = [
      { ...win("governedGit", {}, "governedGit"), z: 1 },
      { ...win("chat", { chatId: "chat-1" }, "chat-1"), z: 9, minimized: true },
    ];
    const { toggleTool } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins: (update) => {
        wins = typeof update === "function" ? update(wins) : update;
      },
      zc: { current: 9 },
      worldVP: () => ({ x: 0, y: 0, w: 1000, h: 800 }),
    });

    toggleTool("governedGit");

    expect(wins?.find((w) => w.id === "governedGit")?.minimized).toBe(true);
    expect(wins).toHaveLength(2);
  });

  it("reports a blocked click, not an open, when the window limit stops it or nothing is measured", () => {
    let wins: AppWindow[] | null = Array.from({ length: MAX_WORKSPACE_WINDOWS }, (_, index) =>
      win("files", {}, `files-${String(index)}`),
    );
    const winsRef: MutableRefObject<AppWindow[]> = { current: wins };
    const setWins = (update: SetStateAction<AppWindow[] | null>): void => {
      wins = typeof update === "function" ? update(wins) : update;
      winsRef.current = wins ?? [];
    };
    const limited = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins,
      zc: { current: MAX_WORKSPACE_WINDOWS },
      worldVP: () => layoutViewport,
      winsRef,
    });
    expect(limited.toggleTool("localKnowledge")).toBe("blocked");
    const unmeasured = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins,
      zc: { current: 0 },
      worldVP: () => null,
      winsRef,
    });
    expect(unmeasured.toggleTool("settings")).toBe("blocked");
    const noRef = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins,
      zc: { current: 0 },
      worldVP: () => layoutViewport,
    });
    expect(noRef.toggleTool("settings")).toBe("blocked");
  });

  it("answers what it applied when the latest list is unknown, and stays silent when nothing is measured", () => {
    let wins: AppWindow[] | null = [];
    const setWins = (update: SetStateAction<AppWindow[] | null>): void => {
      wins = typeof update === "function" ? update(wins) : update;
    };
    const noRef = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins,
      zc: { current: 0 },
      worldVP: () => layoutViewport,
    });
    expect(noRef.toggleTool("settings")).toBe("open");
    expect(wins?.map((w) => w.type)).toEqual(["settings"]);

    const full: AppWindow[] = Array.from({ length: MAX_WORKSPACE_WINDOWS }, (_, index) =>
      win("files", {}, `files-${String(index)}`),
    );
    const onWindowLimitReached = vi.fn();
    const unmeasured = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins,
      zc: { current: 0 },
      worldVP: () => null,
      winsRef: { current: full },
      onWindowLimitReached,
    });
    expect(unmeasured.toggleTool("localKnowledge")).toBe("blocked");
    expect(onWindowLimitReached).not.toHaveBeenCalled();
  });

  it("open on an already frontmost window keeps the list identity so React skips a render", () => {
    const only = [{ ...win("governedGit", {}, "governedGit"), z: 3 }];
    let next: AppWindow[] | null = null;
    const { setToolOpen } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins: (update) => {
        next = typeof update === "function" ? update(only) : update;
      },
      zc: { current: 3 },
      worldVP: () => ({ x: 0, y: 0, w: 1000, h: 800 }),
    });
    setToolOpen("governedGit", true);
    expect(next).toBe(only);
  });

  it("raises the background window after a minimize and restore cycle on the other launcher", () => {
    let wins: AppWindow[] | null = [];
    const winsRef: MutableRefObject<AppWindow[]> = { current: [] };
    const { toggleTool } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins: (update) => {
        wins = typeof update === "function" ? update(wins) : update;
        winsRef.current = wins ?? [];
      },
      zc: { current: 0 },
      worldVP: () => ({ x: 0, y: 0, w: 1000, h: 800 }),
      winsRef,
    });
    const visible = (): string[] =>
      (wins ?? []).filter((w) => w.minimized !== true).map((w) => w.type);

    toggleTool("governedGit");
    toggleTool("coding");
    toggleTool("coding"); // frontmost: minimized
    expect(visible()).toEqual(["governedGit"]);
    toggleTool("coding"); // restored in front
    expect(toggleTool("governedGit")).toBe("raise");
    expect(visible().toSorted()).toEqual(["coding", "governedGit"]);
    const z = (type: string): number => wins?.find((w) => w.type === type)?.z ?? 0;
    expect(z("governedGit")).toBeGreaterThan(z("coding"));
  });

  it("does not open a tool beyond the workspace-wide window limit", () => {
    let wins: AppWindow[] | null = Array.from({ length: MAX_WORKSPACE_WINDOWS }, (_, index) =>
      win("files", {}, `files-${String(index)}`),
    );
    const winsRef: MutableRefObject<AppWindow[]> = { current: wins };
    const onWindowLimitReached = vi.fn();
    const { toggleTool } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      onWindowLimitReached,
      setWins: (update) => {
        wins = typeof update === "function" ? update(wins) : update;
        winsRef.current = wins ?? [];
      },
      zc: { current: MAX_WORKSPACE_WINDOWS },
      worldVP: () => layoutViewport,
      winsRef,
    });

    toggleTool("localKnowledge");

    expect(wins).toHaveLength(MAX_WORKSPACE_WINDOWS);
    expect(onWindowLimitReached).toHaveBeenCalledExactlyOnceWith(MAX_WORKSPACE_WINDOWS);
  });

  it("merges cfg into an existing singleton when add focuses it", () => {
    let wins: AppWindow[] | null = [win("governedGit", {}, "governedGit")];
    const setWins: Dispatch<SetStateAction<AppWindow[] | null>> = (fn) => {
      wins = typeof fn === "function" ? fn(wins) : fn;
    };
    const { add } = makeMutations({
      windowCapacity: () => MAX_WORKSPACE_WINDOWS,
      setWins,
      zc: { current: 4 },
      worldVP: () => ({ x: 0, y: 0, w: 1000, h: 800 }),
    });

    const id = add("governedGit", { projectPath: "/repo" });

    expect(id).toBe("governedGit");
    expect(wins).toHaveLength(1);
    expect(wins?.[0]).toMatchObject({
      type: "governedGit",
      cfg: { projectPath: "/repo" },
      z: 5,
    });
  });
});

// ─── Epic #729 #731 — linkedAllFilesRoots (N+1 multiple folders reader) ──────────

describe("linkedAllFilesRoots (Epic #729 #731)", () => {
  it("returns empty when the quality window has no connections", () => {
    const { linkedAllFilesRoots } = makeConnectHarness([win("quality", {}, "quality")], []);
    expect(linkedAllFilesRoots("quality")).toEqual([]);
  });

  // Issue #2723 — connectedWindow returns null when the connection's other endpoint window no
  // longer exists (e.g. it closed while a stale connection entry lingered); the reader must skip
  // that connection rather than throw.
  it("skips a connection whose other endpoint window no longer exists", () => {
    const { linkedAllFilesRoots } = makeConnectHarness(
      [win("quality", {}, "quality")],
      [conn("quality", "files-removed")],
    );
    expect(linkedAllFilesRoots("quality")).toEqual([]);
  });

  it("returns BOTH roots for two connected Files windows (not just the first)", () => {
    const { linkedAllFilesRoots } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("files", { resolvedRoot: "/work/a" }, "files-1"),
        win("files", { resolvedRoot: "/work/b" }, "files-2"),
      ],
      [conn("quality", "files-1"), conn("quality", "files-2")],
    );
    expect(linkedAllFilesRoots("quality")).toEqual(["/work/a", "/work/b"]);
  });

  it("works when the quality window is on the b-side of the connection", () => {
    const { linkedAllFilesRoots } = makeConnectHarness(
      [win("quality", {}, "quality"), win("files", { resolvedRoot: "/work/c" }, "files-1")],
      [conn("files-1", "quality")],
    );
    expect(linkedAllFilesRoots("quality")).toEqual(["/work/c"]);
  });

  it("deduplicates the same root connected from two Files windows", () => {
    const { linkedAllFilesRoots } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("files", { resolvedRoot: "/work/dup" }, "files-1"),
        win("files", { resolvedRoot: "/work/dup" }, "files-2"),
      ],
      [conn("quality", "files-1"), conn("quality", "files-2")],
    );
    expect(linkedAllFilesRoots("quality")).toEqual(["/work/dup"]);
  });

  it("excludes a Files window with only the 'src' sentinel (no real root to bind)", () => {
    const { linkedAllFilesRoots } = makeConnectHarness(
      [win("quality", {}, "quality"), win("files", {}, "files-1")],
      [conn("quality", "files-1")],
    );
    expect(linkedAllFilesRoots("quality")).toEqual([]);
  });

  it("excludes non-Files connected windows", () => {
    const { linkedAllFilesRoots } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("connector", { selectedKind: "capsule", selectedId: "cap-1" }, "conn-1"),
      ],
      [conn("quality", "conn-1")],
    );
    expect(linkedAllFilesRoots("quality")).toEqual([]);
  });

  it("caps the list at MAX_SCOPES when more than 16 Files windows are connected", () => {
    const filesWins = Array.from({ length: 20 }, (_unused, i) =>
      win("files", { resolvedRoot: `/work/f${String(i)}` }, `files-${String(i)}`),
    );
    const conns = filesWins.map((w) => conn("quality", w.id));
    const { linkedAllFilesRoots } = makeConnectHarness(
      [win("quality", {}, "quality"), ...filesWins],
      conns,
    );
    expect(linkedAllFilesRoots("quality")).toHaveLength(MAX_SCOPES);
  });
});

// ─── Epic #709 #714 — linkedFilesContext (single-file binding window selection) ──

describe("linkedFilesContext (Epic #709 #714)", () => {
  it("returns null when the hub has no connected Files windows", () => {
    const { linkedFilesContext } = makeConnectHarness([win("quality", {}, "quality")], []);
    expect(linkedFilesContext("quality")).toBeNull();
  });

  it("reaches a Files window connected AFTER a connector edge — the connector must not hide it", () => {
    // A connector edge preceding the files edge previously made linkedFilesContext return null on the
    // first (non-files) connection and stop, dropping the focused file + folder root entirely.
    const { linkedFilesContext, linkedFilesRoot } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        win("connector", { selectedKind: "capsule", selectedId: "cap-1" }, "conn-1"),
        win("files", { resolvedRoot: "/work/spec", activeFilePath: "fk.md" }, "files-1"),
      ],
      [conn("quality", "conn-1"), conn("quality", "files-1")],
    );
    const ctx = linkedFilesContext("quality");
    expect(ctx?.root).toBe("/work/spec");
    expect(ctx?.activeFilePath).toBe("fk.md");
    expect(linkedFilesRoot("quality")).toBe("/work/spec");
  });

  it("returns the FOCUSED Files window's context even when another was connected first", () => {
    // files-1 (connected first) has no focused file; files-2 (higher z) does. The focused file must
    // win so it becomes the single-file run source, not be silently dropped to a folder binding.
    const { linkedFilesContext } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        { ...win("files", { resolvedRoot: "/work/a" }, "files-1"), z: 1 },
        {
          ...win("files", { resolvedRoot: "/work/b", activeFilePath: "spec.md" }, "files-2"),
          z: 2,
        },
      ],
      [conn("quality", "files-1"), conn("quality", "files-2")],
    );
    const ctx = linkedFilesContext("quality");
    expect(ctx?.root).toBe("/work/b");
    expect(ctx?.activeFilePath).toBe("spec.md");
  });

  it("prefers the highest-z (most recently focused) connected Files window that has a focused file", () => {
    const { linkedFilesContext } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        { ...win("files", { resolvedRoot: "/work/a", activeFilePath: "a.md" }, "files-1"), z: 9 },
        { ...win("files", { resolvedRoot: "/work/b", activeFilePath: "b.md" }, "files-2"), z: 3 },
      ],
      [conn("quality", "files-1"), conn("quality", "files-2")],
    );
    expect(linkedFilesContext("quality")?.activeFilePath).toBe("a.md");
  });

  it("falls back to the highest-z Files window when none has a focused file (folder binding)", () => {
    const { linkedFilesContext } = makeConnectHarness(
      [
        win("quality", {}, "quality"),
        { ...win("files", { resolvedRoot: "/work/a" }, "files-1"), z: 2 },
        { ...win("files", { resolvedRoot: "/work/b" }, "files-2"), z: 7 },
      ],
      [conn("quality", "files-1"), conn("quality", "files-2")],
    );
    const ctx = linkedFilesContext("quality");
    expect(ctx?.root).toBe("/work/b");
    expect(ctx?.activeFilePath).toBeUndefined();
  });

  // Audit finding (b): a Files window with no configured root must not fabricate "src" as root.
  it("returns null when the connected Files window has no real root (no 'src' sentinel)", () => {
    const { linkedFilesContext, linkedFilesRoot } = makeConnectHarness(
      [win("quality", {}, "quality"), win("files", {}, "files-1")],
      [conn("quality", "files-1")],
    );
    expect(linkedFilesContext("quality")).toBeNull();
    expect(linkedFilesRoot("quality")).toBeNull();
  });
});

// Audit finding (c): QI Generate path — quality window linked to a rootless Files window must not
// produce a "src" workspace source (which would cause a server-side 400 or stale-CWD ingest).
describe("linkedFilesRoot for quality window with rootless Files (audit finding c)", () => {
  it("returns null so buildConnectedRunSources receives no workspace source", () => {
    const { linkedFilesRoot } = makeConnectHarness(
      [win("quality", {}, "quality"), win("files", {}, "files-1")],
      [conn("quality", "files-1")],
    );
    // A null linkedRoot means connectedRoot=null in buildConnectedRunSources, so rawRoots=[] and
    // no workspace source is added — the QI Generate request stays clean.
    expect(linkedFilesRoot("quality")).toBeNull();
  });
});

// Release 0.2.0 — the bind callback may VETO the edge (source limit reached): no edge is drawn,
// so the workspace never shows a connection that does not ground anything. Accepted binds snapshot
// WHAT they bound onto the Connection so unbind paths survive later cfg changes.
describe("confirmConnect — bind veto + bind-time snapshot (Release 0.2.0)", () => {
  const evt = {
    preventDefault: () => undefined,
    stopPropagation: () => undefined,
  } as unknown as Parameters<ReturnType<typeof makeConnectActions>["confirmConnect"]>[1];

  function collectingSetConns(store: {
    conns: Connection[];
  }): Dispatch<SetStateAction<Connection[]>> {
    return (action) => {
      store.conns = typeof action === "function" ? action(store.conns) : action;
    };
  }

  async function flushAsyncBind(): Promise<void> {
    await Promise.resolve();
  }

  it.each(["missing", "files-2"])(
    "does not announce a scope failure for the unattempted target %s",
    (toId) => {
      const outcomes: ConnectionOutcome[] = [];
      const onScopeBind = vi.fn();
      const harness = makeConnectHarness(
        [win("files", {}, "files-1"), win("files", {}, "files-2")],
        [],
        {
          connecting: { from: "files-1", x: 0, y: 0 },
          onScopeBind,
          onConnectionOutcome: (outcome) => outcomes.push(outcome),
        },
      );
      harness.confirmConnect(toId, evt);
      expect(outcomes).toEqual([{ kind: "not-connected" }]);
      expect(onScopeBind).not.toHaveBeenCalled();
      expect(harness.cancelConnect()).toBe(false);
    },
  );

  it("reports cancellation only while the current connection gesture is active", () => {
    const outcomes: ConnectionOutcome[] = [];
    const harness = makeConnectHarness([win("files", {}, "files-1")], [], {
      connecting: { from: "files-1", x: 0, y: 0 },
      onConnectionOutcome: (outcome) => outcomes.push(outcome),
    });

    expect(harness.cancelConnect()).toBe(true);
    expect(harness.cancelConnect()).toBe(false);
    expect(outcomes).toEqual([{ kind: "cancelled" }]);
  });

  it("reports pending then connected only after the scope bind acknowledges", async () => {
    const acceptance = deferredValue<boolean>();
    const outcomes: ConnectionOutcome[] = [];
    const harness = makeConnectHarness(
      [win("files", { resolvedRoot: "/data/docs" }, "files-1"), win("chat", {}, "chat-1")],
      [],
      {
        connecting: { from: "files-1", x: 0, y: 0 },
        onScopeBind: () => acceptance.promise,
        onConnectionOutcome: (outcome) => outcomes.push(outcome),
      },
    );
    harness.confirmConnect("chat-1", evt);
    expect(outcomes).toEqual([{ kind: "pending" }]);
    expect(harness.cancelConnect()).toBe(false);
    expect(outcomes.map((outcome) => outcome.kind)).not.toContain("cancelled");
    acceptance.resolve(true);
    await acceptance.promise;
    await flushAsyncBind();
    expect(outcomes).toEqual([
      { kind: "pending" },
      { kind: "connected", fromId: "files-1", toId: "chat-1" },
    ]);
    expect(outcomes.map((outcome) => outcome.kind)).not.toContain("cancelled");
  });

  it("announces a pending acknowledgement separately after a newer gesture is cancelled", async () => {
    const acceptance = deferredValue<boolean>();
    const outcomes: ConnectionOutcome[] = [];
    const wins = [
      win("files", { resolvedRoot: "/data/docs" }, "files-1"),
      win("chat", {}, "chat-1"),
    ];
    const overrides: ConnectHarnessOverrides = {
      connecting: { from: "files-1", x: 0, y: 0 },
      onScopeBind: () => acceptance.promise,
      onConnectionOutcome: (outcome) => outcomes.push(outcome),
    };
    makeConnectHarness(wins, [], overrides).confirmConnect("chat-1", evt);
    expect(outcomes.at(-1)?.kind).toBe("pending");
    makeConnectHarness(wins, [], {
      ...overrides,
      connecting: { from: "files-2", x: 0, y: 0 },
    }).cancelConnect();
    const cancelledCount = outcomes.length;
    expect(outcomes.at(-1)?.kind).toBe("cancelled");
    acceptance.resolve(true);
    await acceptance.promise;
    await flushAsyncBind();
    expect(outcomes).toHaveLength(cancelledCount + 1);
    expect(outcomes.at(-2)?.kind).toBe("cancelled");
    expect(outcomes.at(-1)).toEqual({ kind: "connected", fromId: "files-1", toId: "chat-1" });
  });

  it("reports a rejected scope bind and preserves explicit cancellation", async () => {
    const outcomes: ConnectionOutcome[] = [];
    const overrides: ConnectHarnessOverrides = {
      connecting: { from: "files-1", x: 0, y: 0 },
      onScopeBind: () => false,
      onConnectionOutcome: (outcome) => outcomes.push(outcome),
    };
    const wins = [
      win("files", { resolvedRoot: "/data/docs" }, "files-1"),
      win("chat", {}, "chat-1"),
    ];
    const rejected = makeConnectHarness(wins, [], overrides);
    rejected.confirmConnect("chat-1", evt);
    await flushAsyncBind();
    expect(outcomes).toEqual([{ kind: "pending" }, { kind: "rejected" }]);
    const cancelled = makeConnectHarness(wins, [], overrides);
    cancelled.cancelConnect();
    expect(outcomes.at(-1)?.kind).toBe("cancelled");
  });

  it("does not draw the edge when onScopeBind vetoes the bind", async () => {
    const store = { conns: [] as Connection[] };
    const harness = makeConnectHarness(
      [win("files", { resolvedRoot: "/data/docs" }, "files-1"), win("chat", {}, "chat-1")],
      [],
      {
        connecting: { from: "files-1", x: 0, y: 0 },
        setConns: collectingSetConns(store),
        onScopeBind: () => false,
      },
    );
    harness.confirmConnect("chat-1", evt);
    await flushAsyncBind();
    expect(store.conns).toHaveLength(0);
  });

  it("draws a quality↔connector edge WITHOUT firing the chat onConnectorBind callback (#710 #718)", async () => {
    // The QI hub reads a connected connector's capsule per-render (linkedConnectorCapsuleIds); it must
    // NOT go through the chat localKnowledgeScopes bind path. connectorChatBind requires one side to be
    // a chat window, so for a quality↔connector pair it returns null, chatWindowId stays null, and
    // onConnectorBind is never invoked — yet the relationship edge is still drawn so the reader sees it.
    const store = { conns: [] as Connection[] };
    let connectorBindCalls = 0;
    const harness = makeConnectHarness(
      [
        win("quality", {}, "quality-1"),
        win("connector", { selectedKind: "capsule", selectedId: "cap-abc" }, "conn-1"),
      ],
      [],
      {
        connecting: { from: "quality-1", x: 0, y: 0 },
        setConns: collectingSetConns(store),
        onConnectorBind: () => {
          connectorBindCalls += 1;
          return true;
        },
      },
    );
    harness.confirmConnect("conn-1", evt);
    await flushAsyncBind();
    expect(connectorBindCalls).toBe(0);
    expect(store.conns).toHaveLength(1);
    // The edge carries no chat-bind snapshot fields — it is a plain relationship edge the QI hub reads.
    expect(store.conns[0]?.boundConnectorId).toBeUndefined();
    expect(store.conns[0]?.boundChatWindowId).toBeUndefined();
  });

  it("draws the edge with a boundRoot snapshot when onScopeBind accepts", async () => {
    const store = { conns: [] as Connection[] };
    const harness = makeConnectHarness(
      [win("files", { resolvedRoot: "/data/docs" }, "files-1"), win("chat", {}, "chat-1")],
      [],
      {
        connecting: { from: "files-1", x: 0, y: 0 },
        setConns: collectingSetConns(store),
        onScopeBind: () => true,
      },
    );
    harness.confirmConnect("chat-1", evt);
    await flushAsyncBind();
    expect(store.conns).toHaveLength(1);
    expect(store.conns[0]?.boundRoot).toBe("/data/docs");
    expect(store.conns[0]?.boundScopeKind).toBe("workspace-root");
    expect(store.conns[0]?.boundScopeFingerprint).toBe(
      connectedScopeFingerprint(scope("/data/docs")),
    );
    expect(store.conns[0]?.boundRelativePath).toBeUndefined();
  });

  it("draws the edge with the visible directory scope when a Files card is inside a folder", async () => {
    const store = { conns: [] as Connection[] };
    const bound: ChatConnectedScope[] = [];
    const harness = makeConnectHarness(
      [
        win("files", { resolvedRoot: "/data/docs", activeDirectoryPath: "src" }, "files-1"),
        win("chat", {}, "chat-1"),
      ],
      [],
      {
        connecting: { from: "files-1", x: 0, y: 0 },
        setConns: collectingSetConns(store),
        onScopeBind: (_chatWindowId, scope) => {
          bound.push(scope);
          return true;
        },
      },
    );
    harness.confirmConnect("chat-1", evt);
    await flushAsyncBind();
    expect(bound[0]).toMatchObject({
      kind: "directory",
      relativePaths: ["src"],
      root: "/data/docs",
    });
    expect(store.conns[0]).toMatchObject({
      boundRoot: "/data/docs",
      boundScopeKind: "directory",
      boundRelativePath: "src",
    });
  });

  it("draws the edge with the previewed file scope when a file is open", async () => {
    const store = { conns: [] as Connection[] };
    const harness = makeConnectHarness(
      [
        win(
          "files",
          { resolvedRoot: "/data/docs", activeDirectoryPath: "src", activeFilePath: "src/a.ts" },
          "files-1",
        ),
        win("chat", {}, "chat-1"),
      ],
      [],
      {
        connecting: { from: "files-1", x: 0, y: 0 },
        setConns: collectingSetConns(store),
        onScopeBind: () => true,
      },
    );
    harness.confirmConnect("chat-1", evt);
    await flushAsyncBind();
    expect(store.conns[0]).toMatchObject({
      boundRoot: "/data/docs",
      boundScopeKind: "files",
      boundRelativePath: "src/a.ts",
    });
  });

  it("does not draw the edge when onScopeBind resolves false after persistence failure", async () => {
    const store = { conns: [] as Connection[] };
    const harness = makeConnectHarness(
      [win("files", { resolvedRoot: "/data/docs" }, "files-1"), win("chat", {}, "chat-1")],
      [],
      {
        connecting: { from: "files-1", x: 0, y: 0 },
        setConns: collectingSetConns(store),
        onScopeBind: async () => false,
      },
    );
    harness.confirmConnect("chat-1", evt);
    await flushAsyncBind();
    expect(store.conns).toHaveLength(0);
  });

  it("draws the edge after onScopeBind resolves true", async () => {
    const store = { conns: [] as Connection[] };
    const harness = makeConnectHarness(
      [win("files", { resolvedRoot: "/data/docs" }, "files-1"), win("chat", {}, "chat-1")],
      [],
      {
        connecting: { from: "files-1", x: 0, y: 0 },
        setConns: collectingSetConns(store),
        onScopeBind: async () => true,
      },
    );
    harness.confirmConnect("chat-1", evt);
    expect(store.conns).toHaveLength(0);
    await flushAsyncBind();
    expect(store.conns).toHaveLength(1);
    expect(store.conns[0]?.boundRoot).toBe("/data/docs");
  });

  it("discards an accepted edge when the chat changed before the bind settled", async (): Promise<void> => {
    const store = { conns: [] as Connection[] };
    const chatCfg: AppWindow["cfg"] = { chatId: "chat-old", projectPath: "/repo-old" };
    let observedTarget: ChatBindingTarget | undefined;
    let resolveBind!: (accepted: boolean) => void;
    const acceptance = new Promise<boolean>((resolve): void => {
      resolveBind = resolve;
    });
    const harness = makeConnectHarness(
      [win("files", { resolvedRoot: "/data/docs" }, "files-1"), win("chat", chatCfg, "chat-1")],
      [],
      {
        connecting: { from: "files-1", x: 0, y: 0 },
        setConns: collectingSetConns(store),
        onScopeBind: (_chatWindowId, _scope, target): Promise<boolean> => {
          observedTarget = target;
          return acceptance;
        },
      },
    );

    harness.confirmConnect("chat-1", evt);
    expect(observedTarget?.conversationId).toBe("chat-old");
    expect(observedTarget?.projectPath).toBe("/repo-old");
    expect(observedTarget?.isCurrent()).toBe(true);
    chatCfg["chatId"] = "chat-new";
    expect(observedTarget?.isCurrent()).toBe(false);
    resolveBind(true);
    await acceptance;
    await flushAsyncBind();
    await flushAsyncBind();

    expect(store.conns).toHaveLength(0);
  });

  it("applies an accepted edge when its chat identity stays current", async (): Promise<void> => {
    const store = { conns: [] as Connection[] };
    let resolveBind!: (accepted: boolean) => void;
    const acceptance = new Promise<boolean>((resolve): void => {
      resolveBind = resolve;
    });
    const harness = makeConnectHarness(
      [
        win("files", { resolvedRoot: "/data/docs" }, "files-1"),
        win("chat", { chatId: "chat-old" }, "chat-1"),
      ],
      [],
      {
        connecting: { from: "files-1", x: 0, y: 0 },
        setConns: collectingSetConns(store),
        onScopeBind: (): Promise<boolean> => acceptance,
      },
    );

    harness.confirmConnect("chat-1", evt);
    resolveBind(true);
    await acceptance;
    await flushAsyncBind();
    await flushAsyncBind();

    expect(store.conns).toHaveLength(1);
  });

  it("waits for the exact Jira Pod acknowledgement and never creates an edge on refusal", async () => {
    const store = { conns: [] as Connection[] };
    let finish!: (accepted: boolean) => void;
    const accepted = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    const bind = vi.fn(() => accepted);
    const harness = makeConnectHarness(
      [
        win("connector", { selectedKind: "jira-live", selectedId: "jira-one" }, "conn-1"),
        win("chat", { chatId: "chat-a" }, "chat-1"),
      ],
      [],
      {
        connecting: { from: "conn-1", x: 0, y: 0 },
        setConns: collectingSetConns(store),
        onConnectorBind: bind,
      },
    );
    harness.confirmConnect("chat-1", evt);
    expect(bind).toHaveBeenCalledWith(
      "chat-1",
      expect.objectContaining({ kind: "jira-live", podId: "jira-one" }),
      expect.any(Object),
    );
    expect(store.conns).toHaveLength(0);
    finish(false);
    await accepted;
    await flushAsyncBind();
    expect(store.conns).toHaveLength(0);
  });

  it.each([true, false])(
    "creates the exact GitHub lasso edge only after acceptance %s",
    async (ok) => {
      const podId = "fa9fcaa1-04e6-41ac-9748-423991f02f1d";
      const store = { conns: [] as Connection[] };
      const pending = deferredValue<boolean>();
      const bind = vi.fn(() => pending.promise);
      const harness = makeConnectHarness(
        [
          win("connector", { selectedKind: "github-live", selectedId: podId }, "conn-1"),
          win("chat", { chatId: "chat-github", projectPath: "/synthetic" }, "chat-1"),
        ],
        [],
        {
          connecting: { from: "conn-1", x: 0, y: 0 },
          setConns: collectingSetConns(store),
          onConnectorBind: bind,
        },
      );
      harness.confirmConnect("chat-1", evt);
      expect(bind).toHaveBeenCalledExactlyOnceWith(
        "chat-1",
        { kind: "github-live", podId, connectedAtMs: expect.any(Number) },
        expect.objectContaining({ conversationId: "chat-github", projectPath: "/synthetic" }),
      );
      expect(store.conns).toEqual([]);
      pending.resolve(ok);
      await pending.promise;
      await flushAsyncBind();
      expect(store.conns).toEqual(
        ok
          ? [
              expect.objectContaining({
                boundConnectorKind: "github-live",
                boundConnectorId: podId,
              }),
            ]
          : [],
      );
    },
  );

  it("rejects a late Jira acknowledgement after the source node selects a different Pod", async () => {
    const store = { conns: [] as Connection[] };
    const cfg = { selectedKind: "jira-live", selectedId: "jira-one" };
    let finish!: (accepted: boolean) => void;
    const acceptance = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    const harness = makeConnectHarness(
      [win("connector", cfg, "conn-1"), win("chat", { chatId: "chat-a" }, "chat-1")],
      [],
      {
        connecting: { from: "conn-1", x: 0, y: 0 },
        setConns: collectingSetConns(store),
        onConnectorBind: () => acceptance,
      },
    );
    harness.confirmConnect("chat-1", evt);
    cfg.selectedId = "jira-two";
    finish(true);
    await acceptance;
    await flushAsyncBind();
    expect(store.conns).toHaveLength(0);
  });

  it("runs programmatic Jira connection through the same acknowledgement boundary", async () => {
    const store = { conns: [] as Connection[] };
    const bind = vi.fn(() => false);
    const harness = makeConnectHarness(
      [
        win("connector", { selectedKind: "jira-live", selectedId: "jira-one" }, "conn-1"),
        win("chat", {}, "chat-1"),
      ],
      [],
      { setConns: collectingSetConns(store), onConnectorBind: bind },
    );
    harness.connect("conn-1", "chat-1");
    await flushAsyncBind();
    expect(bind).toHaveBeenCalledOnce();
    expect(store.conns).toHaveLength(0);
  });

  it("does not draw the edge when onConnectorBind vetoes the bind", async () => {
    const store = { conns: [] as Connection[] };
    const harness = makeConnectHarness(
      [
        win("connector", { selectedKind: "capsule", selectedId: "cap-a" }, "conn-1"),
        win("chat", {}, "chat-1"),
      ],
      [],
      {
        connecting: { from: "conn-1", x: 0, y: 0 },
        setConns: collectingSetConns(store),
        onConnectorBind: () => false,
      },
    );
    harness.confirmConnect("chat-1", evt);
    await flushAsyncBind();
    expect(store.conns).toHaveLength(0);
  });

  it("draws the edge with a connector snapshot when onConnectorBind accepts", async () => {
    const store = { conns: [] as Connection[] };
    const harness = makeConnectHarness(
      [
        win("connector", { selectedKind: "capsule", selectedId: "cap-a" }, "conn-1"),
        win("chat", {}, "chat-1"),
      ],
      [],
      {
        connecting: { from: "conn-1", x: 0, y: 0 },
        setConns: collectingSetConns(store),
        onConnectorBind: () => true,
      },
    );
    harness.confirmConnect("chat-1", evt);
    await flushAsyncBind();
    expect(store.conns).toHaveLength(1);
    expect(store.conns[0]?.boundConnectorKind).toBe("capsule");
    expect(store.conns[0]?.boundConnectorId).toBe("cap-a");
  });

  it("draws a Git↔Chat edge immediately, then attaches the confirmed relationship scope", async () => {
    const store = { conns: [] as Connection[] };
    const deferredScope = deferredValue<ChatGitChangeScope>();
    const seenSelections: Array<{ readonly baseRef: string; readonly headRef: string }> = [];
    const harness = makeConnectHarness(
      [
        win("governedGit", { gitChangeBaseRef: "dev", gitChangeHeadRef: "feature/x" }, "git-1"),
        win("chat", { chatId: "chat-private", projectPath: "/repo" }, "chat-1"),
      ],
      [],
      {
        connecting: { from: "git-1", x: 0, y: 0 },
        setConns: collectingSetConns(store),
        onGitChangeBind: (_chatWindowId, selection) => {
          seenSelections.push(selection);
          return deferredScope.promise;
        },
      },
    );
    harness.confirmConnect("chat-1", evt);
    expect(seenSelections).toEqual([{ baseRef: "dev", headRef: "feature/x" }]);
    expect(store.conns[0]).toMatchObject({
      a: "git-1",
      b: "chat-1",
      boundChatWindowId: "chat-1",
      boundGitChangeBaseRef: "dev",
      boundGitChangeHeadRef: "feature/x",
    });
    expect(store.conns[0]?.boundGitChangeRelationshipId).toBeUndefined();
    deferredScope.resolve(gitScope());
    await deferredScope.promise;
    await flushAsyncBind();
    expect(store.conns[0]).toMatchObject({
      a: "git-1",
      b: "chat-1",
      boundChatWindowId: "chat-1",
      boundGitChangeBaseRef: "dev",
      boundGitChangeHeadRef: "feature/x",
      boundGitChangeRelationshipId: "rel-git-1",
    });
  });

  it("removes the immediate Git↔Chat edge again when the git-change bind is vetoed", async () => {
    const store = { conns: [] as Connection[] };
    const harness = makeConnectHarness(
      [
        win("governedGit", { gitChangeBaseRef: "dev", gitChangeHeadRef: "feature/x" }, "git-1"),
        win("chat", { chatId: "chat-private", projectPath: "/repo" }, "chat-1"),
      ],
      [],
      {
        connecting: { from: "git-1", x: 0, y: 0 },
        setConns: collectingSetConns(store),
        onGitChangeBind: () => Promise.resolve(false as const),
      },
    );
    harness.confirmConnect("chat-1", evt);
    expect(store.conns).toHaveLength(1);
    await flushAsyncBind();
    expect(store.conns).toHaveLength(0);
  });

  it("does not draw a Git↔Chat edge when the Git comparison has no distinct base", async () => {
    const store = { conns: [] as Connection[] };
    const outcomes: ConnectionOutcome[] = [];
    const onGitChangeBind = vi.fn();
    const harness = makeConnectHarness(
      [
        win(
          "governedGit",
          { gitChangeBaseRef: "feature/x", gitChangeHeadRef: "feature/x" },
          "git-1",
        ),
        win("chat", { chatId: "chat-private" }, "chat-1"),
      ],
      [],
      {
        connecting: { from: "git-1", x: 0, y: 0 },
        setConns: collectingSetConns(store),
        onGitChangeBind,
        onConnectionOutcome: (outcome) => outcomes.push(outcome),
      },
    );
    harness.confirmConnect("chat-1", evt);
    await flushAsyncBind();
    expect(onGitChangeBind).not.toHaveBeenCalled();
    expect(store.conns).toHaveLength(0);
    expect(outcomes).toEqual([{ kind: "not-connected" }]);
  });

  it("still draws non-binding edges when no callbacks are wired", async () => {
    const store = { conns: [] as Connection[] };
    const outcomes: ConnectionOutcome[] = [];
    const harness = makeConnectHarness(
      [win("files", { resolvedRoot: "/data/docs" }, "files-1"), win("quality", {}, "quality")],
      [],
      {
        connecting: { from: "files-1", x: 0, y: 0 },
        setConns: collectingSetConns(store),
        onConnectionOutcome: (outcome) => outcomes.push(outcome),
      },
    );
    harness.confirmConnect("quality", evt);
    await flushAsyncBind();
    expect(store.conns).toHaveLength(1);
    expect(outcomes).toEqual([
      { kind: "pending" },
      { kind: "connected", fromId: "files-1", toId: "quality" },
    ]);
  });

  // #3506 review — rejecting a duplicate Git↔Chat bind at the source. Without this guard, a
  // second confirm on an already-bound pair reached `onGitChangeBind`, the server minted a NEW
  // relationship, and the edge's `boundGitChangeRelationshipId` was overwritten — the original
  // relationship stayed active on the server but became unreachable through the UI.
  it("does not re-invoke onGitChangeBind when the Git↔Chat pair is already bound", async () => {
    const outcomes: ConnectionOutcome[] = [];
    const store = {
      conns: [
        {
          id: "git-1~chat-1",
          a: "git-1",
          b: "chat-1",
          boundChatWindowId: "chat-1",
          boundGitChangeBaseRef: "dev",
          boundGitChangeHeadRef: "feature/x",
          boundGitChangeRelationshipId: "rel-git-1",
        },
      ] as Connection[],
    };
    const onGitChangeBind = vi.fn();
    const harness = makeConnectHarness(
      [
        win("governedGit", { gitChangeBaseRef: "dev", gitChangeHeadRef: "feature/x" }, "git-1"),
        win("chat", { chatId: "chat-private", projectPath: "/repo" }, "chat-1"),
      ],
      store.conns,
      {
        connecting: { from: "git-1", x: 0, y: 0 },
        setConns: collectingSetConns(store),
        onGitChangeBind,
        onConnectionOutcome: (outcome) => outcomes.push(outcome),
      },
    );
    harness.confirmConnect("chat-1", evt);
    await flushAsyncBind();
    expect(onGitChangeBind).not.toHaveBeenCalled();
    expect(outcomes).toEqual([{ kind: "connected", fromId: "git-1", toId: "chat-1" }]);
    // The pre-existing edge (with its original relationship id) survives untouched — no new
    // relationship replaces it.
    expect(store.conns).toEqual([
      {
        id: "git-1~chat-1",
        a: "git-1",
        b: "chat-1",
        boundChatWindowId: "chat-1",
        boundGitChangeBaseRef: "dev",
        boundGitChangeHeadRef: "feature/x",
        boundGitChangeRelationshipId: "rel-git-1",
      },
    ]);
  });

  it.each(["throw", "reject"] as const)(
    "keeps the actual cause and request identity when late Git cleanup fails by %s",
    async (outcome) => {
      const writer = vi.fn();
      setClientDiagnosticWriter(writer);
      const failure = new ApiError("INTERNAL", "private body", 503);
      failure.correlationId = "git-cleanup-request-123";
      failure.cause = new TypeError("private endpoint");
      const pending = deferredValue<ChatGitChangeScope>();
      const cfg = { chatId: "old-private-chat", projectPath: "/private" };
      const harness = makeConnectHarness(
        [
          win("governedGit", { gitChangeBaseRef: "dev", gitChangeHeadRef: "HEAD" }, "git-1"),
          win("chat", cfg, "chat-1"),
        ],
        [],
        {
          connecting: { from: "git-1", x: 0, y: 0 },
          onGitChangeBind: () => pending.promise,
          onGitChangeUnbind: () => {
            if (outcome === "throw") throw failure;
            return Promise.reject(failure);
          },
          onConnectionUnbindFailure: reportConnectionUnbindFailure,
        },
      );
      harness.confirmConnect("chat-1", evt);
      cfg.chatId = "new-private-chat";
      pending.resolve(gitScope("private-relationship"));
      await vi.waitFor(() => expect(writer).toHaveBeenCalledOnce());
      expect(writer).toHaveBeenCalledExactlyOnceWith(
        "[keiko] workspace connection unbind callback failed",
        expect.objectContaining({
          correlationId: "git-cleanup-request-123",
          errorKind: "unavailable",
          errorEvidence: expect.objectContaining({
            errorClass: "ApiError",
            causeChain: ["TypeError"],
          }),
        }),
      );
      expect(JSON.stringify(writer.mock.calls)).not.toMatch(/private/);
    },
  );

  it.each(["retargeted", "closed"] as const)(
    "releases the original Git relationship if the endpoint is %s just before acceptance",
    async (change) => {
      const store = { conns: [] as Connection[] };
      const pending = deferredValue<ChatGitChangeScope>();
      const cfg = { chatId: "original-chat", projectPath: "/original" };
      const onGitChangeUnbind = vi.fn(() => true);
      const harness = makeConnectHarness(
        [
          win("governedGit", { gitChangeBaseRef: "dev", gitChangeHeadRef: "feature/x" }, "git-1"),
          win("chat", cfg, "chat-1"),
        ],
        [],
        {
          connecting: { from: "git-1", x: 0, y: 0 },
          setConns: collectingSetConns(store),
          onGitChangeBind: () => pending.promise,
          onGitChangeUnbind,
        },
      );
      harness.confirmConnect("chat-1", evt);
      cfg.chatId = change === "retargeted" ? "new-chat" : "";
      cfg.projectPath = "/new";
      pending.resolve(gitScope("owned-relationship"));
      await flushAsyncBind();
      expect(onGitChangeUnbind).toHaveBeenCalledExactlyOnceWith("chat-1", "owned-relationship", {
        conversationId: "original-chat",
        projectPath: "/original",
      });
      expect(store.conns).toEqual([]);
    },
  );

  // #3506 review — a deferred bind whose optimistic edge is removed before it settles must
  // hand the just-minted server relationship back through `onGitChangeUnbind`. Without this,
  // the visible edge disappears while the remote relationship remains — a leak with no UI
  // handle to release it.
  it("unbinds a Git↔Chat relationship whose optimistic edge was removed before the bind settled", async () => {
    const store = { conns: [] as Connection[] };
    const deferredScope = deferredValue<ChatGitChangeScope>();
    const onGitChangeUnbind = vi.fn(() => true);
    const harness = makeConnectHarness(
      [
        win("governedGit", { gitChangeBaseRef: "dev", gitChangeHeadRef: "feature/x" }, "git-1"),
        win("chat", { chatId: "chat-private", projectPath: "/repo" }, "chat-1"),
      ],
      [],
      {
        connecting: { from: "git-1", x: 0, y: 0 },
        setConns: collectingSetConns(store),
        onGitChangeBind: () => deferredScope.promise,
        onGitChangeUnbind,
      },
    );
    harness.confirmConnect("chat-1", evt);
    // The optimistic edge is drawn immediately (no relationship id yet).
    expect(store.conns).toHaveLength(1);
    expect(store.conns[0]?.boundGitChangeRelationshipId).toBeUndefined();

    // The operator disconnects before the bind resolves. The edge carries no relationship id,
    // so removeConn has no unbind work to perform — the edge is removed locally at once.
    harness.removeConn("git-1~chat-1");
    expect(store.conns).toHaveLength(0);
    expect(onGitChangeUnbind).not.toHaveBeenCalled();

    // Server accept arrives with a valid relationship id; the settle path must release it.
    deferredScope.resolve(gitScope("rel-deferred"));
    await deferredScope.promise;
    await flushAsyncBind();

    expect(onGitChangeUnbind).toHaveBeenCalledOnce();
    expect(onGitChangeUnbind).toHaveBeenCalledWith("chat-1", "rel-deferred", {
      conversationId: "chat-private",
      projectPath: "/repo",
    });
    // No zombie edge sneaks back into the store from the settle path.
    expect(store.conns).toHaveLength(0);
  });
});

// Release 0.2.0 — unbind must remove the source the edge BOUND, not whatever the window's cfg
// points at NOW (the user may have navigated the Files window / re-selected another capsule).
describe("removeConn — unbinds the bind-time snapshot, not the current cfg", () => {
  it.each(["/manuals/Distinct", undefined])(
    "routes an elided owned edge through teardown before removing it locally (%s)",
    async (visibleRoot) => {
      const edge: Connection = {
        id: "owned-edge",
        a: "files-1",
        b: "chat-1",
        boundScopeElided: true,
        boundScopeFingerprint: connectedScopeFingerprint(scope("/manuals/Scale")),
      };
      const store = { conns: [edge] };
      const onScopeUnbind = vi.fn(() => false);
      const harness = makeConnectHarness(
        [
          win("files", { root: visibleRoot, rootBinding: "coding-repository" }, "files-1"),
          win("chat", { chatId: "saved-chat" }, "chat-1"),
        ],
        [edge],
        {
          onScopeUnbind,
          setConns: (action): void => {
            store.conns = typeof action === "function" ? action(store.conns) : action;
          },
        },
      );
      harness.removeConn(edge.id);
      await vi.waitFor(() => expect(onScopeUnbind).toHaveBeenCalledOnce());
      expect(onScopeUnbind).toHaveBeenCalledWith(
        "chat-1",
        expect.objectContaining({ kind: "workspace-root" }),
        expect.anything(),
        edge.id,
      );
      expect(store.conns).toEqual([edge]);
    },
  );

  it("retains the edge when an asynchronous server unbind is rejected", async () => {
    const files = win("files", { resolvedRoot: "/data/docs" }, "files-1");
    const chat = win("chat", { chatId: "chat-private", projectPath: "/private" }, "chat-1");
    const edge: Connection = {
      id: "files-1~chat-1",
      a: "files-1",
      b: "chat-1",
      boundRoot: "/data/docs",
    };
    const store = { conns: [edge] };
    const unbind = deferredValue<boolean>();
    const onScopeUnbind = vi.fn((): boolean | Promise<boolean> =>
      onScopeUnbind.mock.calls.length === 1 ? unbind.promise : false,
    );
    const setConns: Dispatch<SetStateAction<Connection[]>> = (action): void => {
      store.conns = typeof action === "function" ? action(store.conns) : action;
    };
    const harness = makeConnectHarness([files, chat], [edge], {
      setConns,
      onScopeUnbind,
    });

    harness.removeConn(edge.id);
    expect(onScopeUnbind).toHaveBeenCalledOnce();
    expect(store.conns).toEqual([edge]);
    unbind.resolve(false);
    await unbind.promise;

    await vi.waitFor(() => {
      harness.removeConn(edge.id);
      expect(onScopeUnbind).toHaveBeenCalledTimes(2);
    });

    expect(store.conns).toEqual([edge]);
  });

  it("notifies the redacted diagnostic boundary when an unbind callback rejects", async () => {
    const onConnectionUnbindFailure = vi.fn();
    const files = win("files", { resolvedRoot: "/data/docs" }, "files-1");
    const chat = win("chat", { chatId: "chat-private", projectPath: "/private" }, "chat-1");
    const edge: Connection = {
      id: "files-1~chat-1",
      a: "files-1",
      b: "chat-1",
      boundRoot: "/data/docs",
    };
    const store = { conns: [edge] };
    const setConns: Dispatch<SetStateAction<Connection[]>> = (action): void => {
      store.conns = typeof action === "function" ? action(store.conns) : action;
    };
    const harness = makeConnectHarness([files, chat], [edge], {
      setConns,
      onScopeUnbind: () => Promise.reject(new TypeError("customer-specific detail")),
      onConnectionUnbindFailure,
    });

    harness.removeConn(edge.id);

    await vi.waitFor(() => {
      expect(onConnectionUnbindFailure).toHaveBeenCalledOnce();
    });
    expect(store.conns).toEqual([edge]);
  });

  it("removes the edge only after an asynchronous server unbind is accepted", async () => {
    const files = win("files", { resolvedRoot: "/data/docs" }, "files-1");
    const chat = win("chat", { chatId: "chat-private", projectPath: "/private" }, "chat-1");
    const edge: Connection = {
      id: "files-1~chat-1",
      a: "files-1",
      b: "chat-1",
      boundRoot: "/data/docs",
    };
    const store = { conns: [edge] };
    const unbind = deferredValue<boolean>();
    const setConns: Dispatch<SetStateAction<Connection[]>> = (action): void => {
      store.conns = typeof action === "function" ? action(store.conns) : action;
    };
    const harness = makeConnectHarness([files, chat], [edge], {
      setConns,
      onScopeUnbind: () => unbind.promise,
    });

    harness.removeConn(edge.id);
    expect(store.conns).toEqual([edge]);
    unbind.resolve(true);
    await unbind.promise;
    await Promise.resolve();
    await Promise.resolve();

    expect(store.conns).toEqual([]);
  });

  it("passes an immutable chat target to asynchronous unbind handlers", () => {
    const onScopeUnbind = vi.fn();
    const files = win("files", { resolvedRoot: "/data/docs" }, "files-1");
    const chat = win("chat", { chatId: "chat-private", projectPath: "/private" }, "chat-1");
    const edge: Connection = {
      id: "files-1~chat-1",
      a: "files-1",
      b: "chat-1",
      boundRoot: "/data/docs",
    };
    const harness = makeConnectHarness([files, chat], [edge], { onScopeUnbind });

    harness.removeConn(edge.id);

    expect(onScopeUnbind).toHaveBeenCalledWith(
      "chat-1",
      expect.objectContaining({ root: "/data/docs" }),
      { conversationId: "chat-private", projectPath: "/private" },
      edge.id,
    );
  });

  it("can remove a reset edge without mutating the conversation it previously bound", (): void => {
    const unboundScopes: ChatConnectedScope[] = [];
    const unboundConnectors: ChatConnectorSelection[] = [];
    const files = win("files", { resolvedRoot: "/data/docs" }, "files-1");
    const chat = win("chat", {}, "chat-1");
    const edge: Connection = {
      id: "files-1~chat-1",
      a: "files-1",
      b: "chat-1",
      boundRoot: "/data/docs",
    };
    const store = { conns: [edge] };
    const setConns: Dispatch<SetStateAction<Connection[]>> = (action): void => {
      store.conns = typeof action === "function" ? action(store.conns) : action;
    };
    const harness = makeConnectHarness([files, chat], [edge], {
      setConns,
      onScopeUnbind: (_chatWindowId, scope): boolean => {
        unboundScopes.push(scope);
        return true;
      },
      onConnectorUnbind: (_chatWindowId, scope): boolean => {
        unboundConnectors.push(scope);
        return true;
      },
    });

    harness.removeConn(edge.id, { unbind: false });

    expect(store.conns).toHaveLength(0);
    expect(unboundScopes).toEqual([]);
    expect(unboundConnectors).toEqual([]);
  });

  it("unbinds the bound capsule even after the connector window selected another capsule", () => {
    const unbound: ChatConnectorSelection[] = [];
    const connector = win(
      "connector",
      // The window cfg has MOVED ON to cap-b since the bind.
      { selectedKind: "capsule", selectedId: "cap-b" },
      "conn-1",
    );
    const chat = win("chat", {}, "chat-1");
    const edge: Connection = {
      id: "conn-1~chat-1",
      a: "conn-1",
      b: "chat-1",
      boundConnectorKind: "capsule",
      boundConnectorId: "cap-a",
    };
    const harness = makeConnectHarness([connector, chat], [edge], {
      onConnectorUnbind: (_chatWindowId, scope) => {
        unbound.push(scope);
        return true;
      },
    });
    harness.removeConn("conn-1~chat-1");
    expect(unbound).toHaveLength(1);
    expect(unbound[0]).toMatchObject({ kind: "capsule", capsuleId: "cap-a" });
  });

  it("unbinds the Git-change relationship id stored on the edge", () => {
    const unbound: string[] = [];
    const git = win("governedGit", {}, "git-1");
    const chat = win("chat", { chatId: "chat-private", projectPath: "/repo" }, "chat-1");
    const edge: Connection = {
      id: "git-1~chat-1",
      a: "git-1",
      b: "chat-1",
      boundChatWindowId: "chat-1",
      boundGitChangeRelationshipId: "rel-git-1",
    };
    const harness = makeConnectHarness([git, chat], [edge], {
      onGitChangeUnbind: (_chatWindowId, relationshipId) => {
        unbound.push(relationshipId);
        return true;
      },
    });
    harness.removeConn("git-1~chat-1");
    expect(unbound).toEqual(["rel-git-1"]);
  });

  it("unbinds the bound root even after the Files window navigated elsewhere", () => {
    const unbound: ChatConnectedScope[] = [];
    const files = win("files", { resolvedRoot: "/data/other" }, "files-1");
    const chat = win("chat", {}, "chat-1");
    const edge: Connection = {
      id: "files-1~chat-1",
      a: "files-1",
      b: "chat-1",
      boundRoot: "/data/docs",
    };
    const harness = makeConnectHarness([files, chat], [edge], {
      onScopeUnbind: (_chatWindowId, scope) => {
        unbound.push(scope);
        return true;
      },
    });
    harness.removeConn("files-1~chat-1");
    expect(unbound[0]).toMatchObject({
      kind: "workspace-root",
      relativePaths: [],
      root: "/data/docs",
    });
  });

  it("unbinds the bound directory even after the Files window navigated elsewhere", () => {
    const unbound: ChatConnectedScope[] = [];
    const files = win("files", { resolvedRoot: "/data/other" }, "files-1");
    const chat = win("chat", {}, "chat-1");
    const edge: Connection = {
      id: "files-1~chat-1",
      a: "files-1",
      b: "chat-1",
      boundRoot: "/data/docs",
      boundScopeKind: "directory",
      boundRelativePath: "src",
    };
    const harness = makeConnectHarness([files, chat], [edge], {
      onScopeUnbind: (_chatWindowId, scope) => {
        unbound.push(scope);
        return true;
      },
    });
    harness.removeConn("files-1~chat-1");
    expect(unbound[0]).toMatchObject({
      kind: "directory",
      relativePaths: ["src"],
      root: "/data/docs",
    });
  });

  it("falls back to cfg-derivation for pre-snapshot edges", () => {
    const unbound: ChatConnectedScope[] = [];
    const files = win("files", { resolvedRoot: "/data/docs", activeFilePath: "a.ts" }, "files-1");
    const chat = win("chat", {}, "chat-1");
    const harness = makeConnectHarness([files, chat], [conn("files-1", "chat-1")], {
      onScopeUnbind: (_chatWindowId, scope) => {
        unbound.push(scope);
        return true;
      },
    });
    harness.removeConn("files-1~chat-1");
    expect(unbound[0]).toMatchObject({
      kind: "files",
      relativePaths: ["a.ts"],
      root: "/data/docs",
    });
  });
});

// ─── AC2 Chat-parity drift guard (Issue #731 / Epic #729) ────────────────────
//
// MAX_SCOPES (the QI hub's connected-source cap, workspaceActions.ts) and
// DEFAULT_GROUNDING_LIMITS.maxConnectedSources (Chat's grounding cap from
// @oscharko-dev/keiko-contracts) must stay in sync. A change to one without
// updating the other silently breaks the parity contract: Chat users would see
// a different source limit than QI users.
//
// Server-side precedent: runIngestion.test.ts pins the same invariant against
// DEFAULT_GROUNDING_LIMITS.maxConnectedSources (Issue #730 / #731 audit).
// This test extends that guard to the UI layer.
describe("MAX_SCOPES — AC2 Chat-parity drift guard (Issue #731 / Epic #729)", () => {
  it("matches DEFAULT_GROUNDING_LIMITS.maxConnectedSources so the QI hub cap stays in sync with Chat", () => {
    // If Chat's grounding default changes, this test will fail and force an intentional
    // decision about whether MAX_SCOPES should change too. The alternative — silently
    // leaving the values misaligned — would mean QI accepts a different number of sources
    // than Chat, violating the N+1 parity AC.
    expect(MAX_SCOPES).toBe(DEFAULT_GROUNDING_LIMITS.maxConnectedSources);
  });
});

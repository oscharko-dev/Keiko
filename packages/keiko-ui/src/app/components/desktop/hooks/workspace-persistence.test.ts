import { render, screen } from "@testing-library/react";
import { createElement } from "react";
import { describe, expect, it, vi, onTestFinished } from "vitest";
import * as diagnostics from "@/lib/client-diagnostics";
import { createHash } from "node:crypto";
import {
  FOLDER_WORKSPACE_ID_PREFIX,
  LOCAL_CHECKOUT_WORKSPACE_ID_PREFIX,
  TASK_WORKSPACE_ID_DIGEST_LENGTH,
  TASK_WORKSPACE_ID_PREFIX,
} from "@oscharko-dev/keiko-contracts/runtime/task-workspace";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import type { PendingTaskPlace } from "./pendingTaskPlace";
import { secureRandomId } from "@/lib/secure-random";
import { listAtlassianConnectors } from "@/lib/atlassian-connectors-api";
import { fetchCapsules, fetchCapsuleSets } from "@/lib/local-knowledge-api";
import { ConnectorPickerWidget } from "../widgets/cards/ConnectorPickerWidget";
import type { AppWindow, Connection } from "../windows/types";
import {
  MAX_PERSISTED_CONNECTION_SCAN,
  parsePersistedConnections,
  parsePersistedWindows,
  persistedReferenceShape,
  sanitizePersistedConnections,
  sanitizePersistedWorkspace,
  sanitizePersistedWindows,
} from "./workspace-persistence";
import {
  EDITOR_SIDEBAR_MIN_WIDTH,
  EDITOR_SIDEBAR_PERSISTED_MAX_WIDTH,
} from "../editorSidebarSizing";
import { subText } from "../windows/connectionUtils";
import { isSecretShapedString } from "./isSecretShapedString";
import { chatReferenceFingerprint } from "../widgets/chatReferenceFingerprint";
import { connectedScopeFingerprint } from "./workspaceScopeIdentity";
import { allocatedCodingWindow } from "./codingWorkbenchSlots";
import { workPlacesOf, workPlacesPatch } from "../widgets/coding-workbench/workbenchWorkPlace";

// These tests exercise a surface the interface hides (#4846). The feature stays in the product, so
// it is tested as if offered; interfaceOffer.entry-paths.test.ts proves the hide itself.
vi.mock("../windows/interfaceOffer", () => ({
  INTERFACE_HIDDEN_WINDOW_TYPES: new Set(),
  isWindowTypeOffered: (): boolean => true,
  isFigmaSetupOffered: (): boolean => true,
}));

vi.mock("@/lib/atlassian-connectors-api", async (original) => ({
  ...(await original<typeof import("@/lib/atlassian-connectors-api")>()),
  listAtlassianConnectors: vi.fn(),
}));
vi.mock("@/lib/local-knowledge-api", async (original) => ({
  ...(await original<typeof import("@/lib/local-knowledge-api")>()),
  fetchCapsules: vi.fn(),
  fetchCapsuleSets: vi.fn(),
}));

function win(patch: Partial<AppWindow> & Pick<AppWindow, "id" | "type">): AppWindow {
  return {
    x: 10,
    y: 20,
    w: 320,
    h: 240,
    z: 1,
    cfg: {},
    max: false,
    zoom: 1,
    ...patch,
  };
}

// A hostile persisted window record whose `type` is an own property of Object.prototype
// rather than a real WindowType. Deliberately untyped (`unknown`, not AppWindow) — this is
// exactly the shape localStorage hands back after `JSON.parse`, and it must NOT type-check
// as a real AppWindow so the test exercises the same "trust nothing" boundary production
// code runs through. `cfg` is omitted unless the caller supplies one, matching the two
// distinct hostile shapes F1 (no cfg) and F1b (cfg present) target.
function hostileWindow(type: string, extra: Record<string, unknown> = {}): unknown {
  return { id: `evil-${type}`, type, x: 0, y: 0, w: 100, h: 100, z: 2, max: false, ...extra };
}

describe("workspace-persistence", () => {
  it("round-trips an oversized Chat handoff only as its scoped message identity", () => {
    const handoff = JSON.stringify({
      id: "handoff-fixture",
      chatId: "chat-fixture",
      messageId: "message-fixture",
      projectPath: "/repos/chat-source",
      version: 2,
    });
    const allocated = allocatedCodingWindow(1, {
      newWorkbench: true,
      taskSeed: "private Chat body ".repeat(4_000),
      taskSeedId: "handoff-fixture",
      taskSeedReference: handoff,
    });
    const persisted = sanitizePersistedWorkspace([win({ ...allocated, type: "coding" })], []);
    const serialized = JSON.stringify(persisted.wins);
    expect(serialized).not.toContain("private Chat body");
    expect(parsePersistedWindows(serialized)?.[0]).toMatchObject({
      id: "coding-slot-1",
      cfg: { workbenchSlot: 1, taskSeedReference: handoff },
    });
    expect(parsePersistedWindows(serialized)?.[0]?.cfg).not.toHaveProperty("taskSeedId");
  });

  it("keeps existing Agent run reports and their links when retired windows are dropped", () => {
    const run = win({
      id: "agents-result",
      type: "agents",
      cfg: { runId: "run-existing", workflow: "verify", inputJson: "old preset input" },
    });
    const files = win({ id: "files-1", type: "files" });
    const kept = { id: "agents-result~files-1", a: run.id, b: files.id };
    const restored = sanitizePersistedWorkspace(
      [
        run,
        files,
        win({ id: "agents-preset", type: "agents", cfg: { workflow: "unit-test-generation" } }),
        hostileWindow("docbrowser", { cfg: { target: "file:///retired.html" } }),
      ],
      [kept, { id: "agents-preset~files-1", a: "agents-preset", b: files.id }],
    );
    expect(restored.wins).toEqual([
      { ...run, cfg: { runId: "run-existing", workflow: "verify" } },
      files,
    ]);
    expect(restored.conns).toEqual([kept]);
  });

  it("preserves a Jira Pod node selection through save and reload", () => {
    const selected = win({
      id: "connector-jira",
      type: "connector",
      cfg: {
        presentation: "node",
        selectedKind: "jira-live",
        selectedId: "b0e5678a-2974-4a6b-a56c-9e74fc989a85",
      },
    });
    const saved = sanitizePersistedWindows([selected]);
    expect(saved).toEqual([selected]);
    expect(parsePersistedWindows(JSON.stringify(saved))).toEqual([selected]);
    expect(sanitizePersistedWorkspace(saved, []).wins).toEqual([selected]);
  });

  it("renders the restored Jira node from persisted renderer props instead of the empty picker", async () => {
    const podId = "b0e5678a-2974-4a6b-a56c-9e74fc989a85";
    vi.mocked(listAtlassianConnectors).mockResolvedValue([
      {
        schemaVersion: "1",
        authRef: "synthetic-jira",
        provider: "jira",
        deployment: "data-center",
        authScheme: "bearer-pat",
        generation: 1,
        displayName: "Restored Jira",
        baseUrl: "https://jira.example.invalid",
        createdAt: 1,
        livePod: {
          kind: "jira-live",
          podId,
          authenticationGeneration: 1,
          verificationRevision: 1,
          verificationStatus: "ok",
          verificationInProgress: false,
          capabilities: ["live-read"],
        },
      },
    ]);
    vi.mocked(fetchCapsules).mockResolvedValue({ capsules: [] });
    vi.mocked(fetchCapsuleSets).mockResolvedValue({ capsuleSets: [] });
    const saved = sanitizePersistedWindows([
      win({
        id: "connector-jira",
        type: "connector",
        cfg: { presentation: "node", selectedKind: "jira-live", selectedId: podId },
      }),
    ]);
    const restored = parsePersistedWindows(JSON.stringify(saved))?.[0];
    if (restored === undefined) throw new TypeError("Missing restored Jira node");
    render(createElement(ConnectorPickerWidget, { ...restored.cfg, onSelect: vi.fn() }));
    expect(await screen.findByText("Restored Jira")).toBeVisible();
    expect(screen.queryByText("Verified Jira Pod")).not.toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Jira" })).toBeVisible();
    expect(screen.getByTestId("knowledge-connector-node")).toBeVisible();
    expect(fetchCapsules).not.toHaveBeenCalled();
    expect(fetchCapsuleSets).not.toHaveBeenCalled();
  });

  it.each([
    { selectedKind: "capsule", selectedId: "cap-policy" },
    { selectedKind: "capsule-set", selectedId: "set-policy" },
  ])(
    "retains the closed $selectedKind selection without copied labels or readiness",
    (selection) => {
      const node = win({
        id: "connector-local",
        type: "connector",
        cfg: {
          ...selection,
          presentation: "node",
          selectedLabel: "Old display name",
          selectedState: "ready",
          token: "never-persist-this",
          authRef: "atlassian-cred:AAAAAAAAAAAAAAAAAAAAAA",
          authority: "allowed",
        },
      });
      const saved = sanitizePersistedWindows([node]);
      const expected = { ...selection, presentation: "node" };
      expect(saved[0]?.cfg).toEqual(expected);
      expect(parsePersistedWindows(JSON.stringify(saved))?.[0]?.cfg).toEqual(expected);
    },
  );

  it.each([
    { selectedKind: "another-kind", selectedId: "cap-policy" },
    { selectedKind: "jira-live", selectedId: "not-a-pod-uuid" },
    { selectedKind: "jira-live", selectedId: "1404206d-9ab6-4bca-8853-813867352087" },
    { selectedKind: "capsule", selectedId: `ghp_${"A".repeat(36)}` },
    { selectedKind: "capsule", selectedId: "../other" },
    { selectedKind: "capsule", selectedId: "https://other.example" },
    { selectedKind: "capsule", selectedId: " leading-space" },
    { selectedKind: "capsule", selectedId: "a".repeat(257) },
    { selectedKind: "capsule", selectedId: "" },
    { selectedKind: "capsule", selectedId: 42 },
    { selectedKind: "capsule" },
    { selectedId: "cap-policy" },
  ])("drops a malformed or secret-shaped connector selection atomically (%j)", (cfg) => {
    const hostile = {
      ...win({ id: "connector-hostile", type: "connector" }),
      cfg: { presentation: "node", ...cfg },
    };
    const saved = sanitizePersistedWindows([hostile]);
    expect(saved[0]?.cfg).toEqual({});
    expect(parsePersistedWindows(JSON.stringify(saved))?.[0]?.cfg).toEqual({});
  });

  it.each(["another-presentation", "NODE", true, 42])(
    "refuses an unrecognized connector display marker (%j)",
    (presentation) => {
      const selection = { selectedKind: "capsule", selectedId: "cap-policy" };
      const saved = sanitizePersistedWindows([
        win({ id: "connector-local", type: "connector", cfg: { ...selection, presentation } }),
      ]);
      expect(saved[0]?.cfg).toEqual(selection);
    },
  );

  it.each([
    { newChatModelSelection: "explicit" },
    { newChatModelSelection: "explicit", newChatModelId: `ghp_${"A".repeat(36)}` },
    { newChatModelSelection: "automatic", newChatModelId: "another-model" },
  ])("keeps an invalid pending model choice visibly blocked (%j)", (snapshot): void => {
    const pending = win({
      id: "blocked-chat-window",
      type: "chat",
      cfg: { newChatRequestId: "shared-creation", ...snapshot },
    });
    const blocked = [
      {
        ...pending,
        cfg: { newChatRequestId: "shared-creation", newChatModelSelection: "unavailable" },
      },
    ];
    const saved = sanitizePersistedWindows([pending]);
    expect(saved).toEqual(blocked);
    expect(parsePersistedWindows(JSON.stringify(saved))).toEqual(blocked);
  });

  it("retains a pending Chat creation intent through every workspace round trip", (): void => {
    const pending = win({
      id: "shared-chat-window",
      type: "chat",
      cfg: { title: "Shared conversation", newChatRequestId: "shared-creation" },
    });
    const saved = sanitizePersistedWindows([pending]);
    expect(saved).toEqual([pending]);
    expect(parsePersistedWindows(JSON.stringify(saved))).toEqual([pending]);
    expect(sanitizePersistedWorkspace(saved, []).wins).toEqual([pending]);
  });

  it.each([
    "",
    " leading-space",
    "trailing-space ",
    "a".repeat(161),
    "../other",
    "request/other",
    "[REDACTED]",
    "1404206d-9ab6-4bca-8853-813867352087",
    `ghp_${"A".repeat(36)}`,
    true,
    42,
    { requestId: "request-a" },
  ])("rejects a malformed or secret-shaped Chat creation intent (%j)", (newChatRequestId): void => {
    const pending = {
      ...win({ id: "shared-chat-window", type: "chat" }),
      cfg: { newChatRequestId },
    };
    expect(sanitizePersistedWindows([pending])[0]?.cfg).toEqual({});
  });

  it("drops retired diagnostic windows on reload while preserving ordinary windows", () => {
    const chat = win({ id: "chat-kept", type: "chat" });
    const retired = { ...chat, id: "retired-diagnostics", type: "diagnostics" };
    expect(parsePersistedWindows(JSON.stringify([retired, chat]))).toEqual([chat]);
  });

  it.each(["files", "editor"] as const)(
    "retains only the closed explicit %s project binding",
    (type) => {
      const retained = sanitizePersistedWindows([
        win({
          id: "project-window",
          type,
          cfg: { root: "/documents", rootBinding: "coding-repository" },
        }),
      ]);
      expect(retained[0]?.cfg).toEqual({ root: "/documents", rootBinding: "coding-repository" });
      for (const rootBinding of ["another-root", true, 42, { root: "/other" }]) {
        const rejected = sanitizePersistedWindows([
          { ...win({ id: "project-window", type }), cfg: { root: "/documents", rootBinding } },
        ]);
        expect(rejected[0]?.cfg).toEqual({ root: "/documents" });
      }
    },
  );

  it("drops retired folder pins from saved windows", () => {
    for (const keep of [true, false]) {
      const retained = sanitizePersistedWindows([
        win({ id: "pinned-chat", type: "chat", cfg: { keepFilesFolder: keep } }),
      ]);
      expect(retained[0]?.cfg).toEqual({});
    }
    for (const keep of ["/private/source", "true", 1, null, { root: "/private/source" }]) {
      const rejected = sanitizePersistedWindows([
        { ...win({ id: "pinned-chat", type: "chat" }), cfg: { keepFilesFolder: keep } },
      ]);
      expect(rejected[0]?.cfg).toEqual({});
    }
    expect(
      sanitizePersistedWindows([
        win({ id: "files", type: "files", cfg: { keepFilesFolder: true } }),
      ])[0]?.cfg,
    ).toEqual({});
  });

  // #4271: the Workbench's repository, branch and location selection lived only in memory. After a
  // reload the window fell back to whichever of the shell's project and the active task binding
  // loaded first, and bound that root in place of the person's choice.
  it("retains the run a Coding Workbench window left with New task (#4491)", () => {
    const leftRunId = "run-151092160354828483334367423787048065939";
    const [retained] = sanitizePersistedWindows([
      win({ id: "coding-1", type: "coding", cfg: { leftRunId } }),
    ]);
    expect(retained?.cfg).toEqual({ leftRunId });
    for (const value of [" run-1", "run 1", "x".repeat(2_049), 42]) {
      const [dropped] = sanitizePersistedWindows([
        win({ id: "coding-1", type: "coding", cfg: { leftRunId: value } }),
      ]);
      expect(dropped?.cfg).toEqual({});
    }
  });

  // Every way a window can stand when New task asks for a worktree, with the ids made the way the
  // product makes them. The hold must survive each of them, or a reload frees Start.
  const digest = (seed: string): string => createHash("sha256").update(seed).digest("hex");
  const workspaceIds = [
    `${TASK_WORKSPACE_ID_PREFIX}${digest("worktree").slice(0, TASK_WORKSPACE_ID_DIGEST_LENGTH)}`,
    `${LOCAL_CHECKOUT_WORKSPACE_ID_PREFIX}${digest("local")}`,
    `${FOLDER_WORKSPACE_ID_PREFIX}${digest("folder")}`,
  ];
  const heldAgainst = (previous: string): Required<PendingTaskPlace> => ({
    request: {
      root: "/repos/a",
      baseBranch: "main",
      taskId: `coding-${secureRandomId("task")}`,
    },
    previous,
    correlationId: newClientCorrelationId(),
  });
  const kept = (value: unknown): unknown =>
    sanitizePersistedWindows([
      win({ id: "coding-1", type: "coding", cfg: { pendingTaskPlace: value as string } }),
    ])[0]?.cfg.pendingTaskPlace;

  it.each(workspaceIds)("retains a held worktree asked for from %s (N153)", (previous) => {
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    for (const withUuid of [true, false]) {
      if (!withUuid)
        vi.stubGlobal("crypto", {
          getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
        });
      const held = JSON.stringify(heldAgainst(previous));
      const report = vi.spyOn(diagnostics, "reportClientDiagnostic");
      expect(kept(held)).toBe(held);
      expect(report).not.toHaveBeenCalled();
      report.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("retains a held worktree whose random id reads like a card number (N153)", () => {
    const held = heldAgainst(workspaceIds[0] ?? "");
    const digits = JSON.stringify({
      ...held,
      request: { ...held.request, taskId: "coding-19711960-5630-4842-ae64-85824ef5b354" },
    });
    expect(kept(digits)).toBe(digits);
  });

  it("keeps the hold without its retry when the layout refuses a part of the request", () => {
    const held = heldAgainst(workspaceIds[0] ?? "");
    const report = vi.spyOn(diagnostics, "reportClientDiagnostic");
    for (const request of [
      { ...held.request, root: "relative/path" },
      { ...held.request, baseBranch: "-main" },
      { ...held.request, taskId: "a b" },
    ]) {
      const correlationId = newClientCorrelationId();
      const entry = JSON.stringify({ ...held, request, correlationId });
      report.mockClear();
      for (let save = 0; save < 3; save += 1) {
        expect(kept(entry)).toBe(JSON.stringify({ previous: held.previous, correlationId }));
      }
      expect(report.mock.calls).toEqual([
        ["[keiko] coding task held workspace saved without retry", { correlationId }],
      ]);
      // The saved form survives the next reload as it is, and there is nothing more to say.
      // A fresh id, as after a real reload: nothing has been said about this hold yet.
      const stripped = JSON.stringify({
        previous: held.previous,
        correlationId: newClientCorrelationId(),
      });
      report.mockClear();
      expect(kept(stripped)).toBe(stripped);
      expect(report).not.toHaveBeenCalled();
    }
    report.mockRestore();
  });

  it("drops a held entry that is not whole, and says so (N153)", () => {
    const held = heldAgainst(workspaceIds[0] ?? "");
    const quiet = vi.spyOn(diagnostics, "reportClientDiagnostic");
    expect(kept(undefined)).toBeUndefined();
    expect(quiet).not.toHaveBeenCalled();
    quiet.mockRestore();
    for (const damaged of [
      "{",
      "null",
      "[]",
      42,
      JSON.stringify({ ...held, previous: "" }),
      JSON.stringify({ ...held, previous: "ws a" }),
      JSON.stringify({ ...held, correlationId: "a b" }),
      JSON.stringify({ ...held, correlationId: "a_b" }),
      JSON.stringify({ ...held, request: { root: "/repos/a", baseBranch: "main" } }),
    ]) {
      const report = vi.spyOn(diagnostics, "reportClientDiagnostic");
      expect(kept(damaged)).toBeUndefined();
      expect(report.mock.calls.map(([note]) => note)).toEqual([
        "[keiko] coding task held workspace entry unreadable",
      ]);
      report.mockRestore();
    }
  });

  // U-3: the marker of a repository a run pinned survives a reload; a layout saved before it existed
  // still loads, and only `true` is kept.
  it("retains the pinned-repository marker and still loads layouts without it", () => {
    const [pinned] = sanitizePersistedWindows([
      win({
        id: "coding-1",
        type: "coding",
        cfg: { repositoryPath: "/repos/a", repositoryPinned: true },
      }),
    ]);
    expect(pinned?.cfg).toEqual({ repositoryPath: "/repos/a", repositoryPinned: true });
    const [legacy] = sanitizePersistedWindows([
      win({ id: "coding-1", type: "coding", cfg: { repositoryPath: "/repos/a" } }),
    ]);
    expect(legacy?.cfg).toEqual({ repositoryPath: "/repos/a" });
    for (const value of [false, "true", 1]) {
      const [dropped] = sanitizePersistedWindows([
        win({ id: "coding-1", type: "coding", cfg: { repositoryPinned: value } }),
      ]);
      expect(dropped?.cfg).toEqual({});
    }
  });

  it("retains the Coding Workbench's repository, branch and location selection", () => {
    const selection = {
      repositoryPath: "/repos/selected",
      targetBranch: "feature/x",
      targetBranchRoot: "/repos/selected",
      executionLocation: "worktree",
      executionLocationRoot: "/repos/selected",
      // Without it a window whose worktree is gone would open its own checkout after a reload.
      followedWorktreeRoots: ["/repos/selected", "/repos/other"],
      localWorkRoots: ["/repos/place"],
      openWorkRoots: ["/repos/asked"],
      workPlacesRecorded: true,
    };
    const [retained] = sanitizePersistedWindows([
      win({
        id: "coding-1",
        type: "coding",
        cfg: { ...selection, historySelection: "task-1", unknownKey: "dropped" },
      }),
    ]);
    expect(retained?.cfg).toEqual(selection);
    for (const repositoryPath of [
      "/repos/ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      "/repos/.env",
      "x".repeat(2_049),
      42,
    ]) {
      const [dropped] = sanitizePersistedWindows([
        {
          ...win({ id: "coding-1", type: "coding" }),
          cfg: {
            repositoryPath,
            executionLocationRoot: repositoryPath,
            followedWorktreeRoots: [repositoryPath],
          },
        },
      ]);
      expect(dropped?.cfg).toEqual({});
    }
    for (const executionLocation of ["remote", "", true, 1, { location: "local" }]) {
      const [rejected] = sanitizePersistedWindows([
        { ...win({ id: "coding-1", type: "coding" }), cfg: { executionLocation } },
      ]);
      expect(rejected?.cfg).toEqual({});
    }
  });

  // Empty means "no worktree"; a list that lost an entry must not say the same.
  it("retains an empty list of followed worktrees", () => {
    const [retained] = sanitizePersistedWindows([
      win({ id: "coding-1", type: "coding", cfg: { followedWorktreeRoots: [] } }),
    ]);
    expect(retained?.cfg).toEqual({ followedWorktreeRoots: [] });
    const [damaged] = sanitizePersistedWindows([
      win({
        id: "coding-1",
        type: "coding",
        cfg: { workPlacesRecorded: true, followedWorktreeRoots: ["/repos/a", "/repos/.env"] },
      }),
    ]);
    expect(damaged?.cfg).toEqual({ followedWorktreeRoots: ["/repos/a"] });
  });

  // A field the record writes and the layout drops would answer the next start's question by itself.
  it("brings the whole record of where a window worked through a reload", () => {
    const record = {
      complete: true,
      worktreeRoots: ["/repos/a"],
      localRoots: ["/repos/b"],
      openRoots: ["/repos/c"],
    };
    const reloaded = (cfg: AppWindow["cfg"]): AppWindow["cfg"] =>
      sanitizePersistedWindows([win({ id: "coding-1", type: "coding", cfg })])[0]?.cfg ?? {};
    expect(workPlacesOf(reloaded(workPlacesPatch(record)))).toEqual(record);
    const damaged = { ...record, openRoots: ["/repos/c", "/repos/.env"] };
    expect(workPlacesOf(reloaded(workPlacesPatch(damaged)))).toMatchObject({
      complete: false,
      openRoots: ["/repos/c"],
    });
  });

  it.each(["openWorkRoots", "followedWorktreeRoots", "localWorkRoots"])(
    "keeps valid roots in a damaged %s without inferring Local for an unknown folder",
    (key) => {
      const cfg = {
        workPlacesRecorded: true,
        openWorkRoots: [],
        followedWorktreeRoots: [],
        [key]: ["/repos/a", "/repos/.env", "/repos/b"],
      };
      const [saved] = sanitizePersistedWindows([win({ id: "coding", type: "coding", cfg })]);
      expect(saved?.cfg[key]).toEqual(["/repos/a", "/repos/b"]);
      expect(workPlacesOf(saved?.cfg ?? {}).complete).toBe(false);
    },
  );

  // An unreadable modern record stays distinct from a layout that never recorded task identities.
  it("retains which worktree a window worked in, and drops a hostile entry alone", () => {
    const worktree = { root: "/repos/a", taskId: "PROJ-7 fix: login", baseBranch: "feature/x" };
    const kept = JSON.stringify(worktree);
    const restored = (entries: unknown): unknown =>
      sanitizePersistedWindows([
        { ...win({ id: "coding-1", type: "coding" }), cfg: { followedWorktreeTasks: entries } },
      ])[0]?.cfg["followedWorktreeTasks"];
    const credentialShapedTask = ["ghp", "A".repeat(36)].join("_");
    const hostile = [
      { ...worktree, root: "relative" },
      { ...worktree, root: "/repos/.env" },
      { ...worktree, taskId: credentialShapedTask },
      { ...worktree, taskId: "two\nlines" },
      { ...worktree, taskId: "x".repeat(513) },
      { ...worktree, baseBranch: "--upload-pack" },
    ].map((entry) => JSON.stringify(entry));
    expect(restored([...hostile, "{", 7, kept])).toEqual([kept]);
    expect(restored([JSON.stringify({ ...worktree, extra: "dropped" })])).toEqual([kept]);
    expect(restored(Array.from({ length: 40 }, () => kept))).toHaveLength(32);
    expect(restored([])).toEqual([]);
    expect(restored(kept)).toEqual([]);
    expect(restored(undefined)).toBeUndefined();
  });

  it("retains only the closed Coding Workbench Git binding marker", () => {
    const retained = sanitizePersistedWindows([
      win({
        id: "git-1",
        type: "governedGit",
        cfg: {
          projectPath: "/repo",
          rootBinding: "coding-repository",
          ignoredBinding: "another-root",
        },
      }),
    ]);
    const rejected = sanitizePersistedWindows([
      win({
        id: "git-2",
        type: "governedGit",
        cfg: { projectPath: "/other", rootBinding: "another-root" },
      }),
    ]);

    expect(retained[0]?.cfg).toEqual({
      projectPath: "/repo",
      rootBinding: "coding-repository",
    });
    expect(rejected[0]?.cfg).toEqual({ projectPath: "/other" });
  });

  it("keeps a Git window on its start page across a reload, by the set marker only", () => {
    // The workspace holds one Git window, so each saved state is read on its own.
    const reloadedCfg = (repositoryClosed: boolean | string): unknown =>
      sanitizePersistedWindows([
        win({ id: "git-1", type: "governedGit", cfg: { repositoryClosed } }),
      ])[0]?.cfg;
    expect(reloadedCfg(true)).toEqual({ repositoryClosed: true });
    expect(reloadedCfg("yes")).toEqual({});
  });

  // #3563 made the Coding Workbench remember the repository a person chose, so the window reopens
  // on it. The sanitizer had no `coding` keys and dropped that choice on every save and reload: a
  // restored Workbench fell back to whatever folder the shell held, which in the customer-shape
  // qualification was sometimes the Yarn project instead of the provisioned repository.
  it("retains the Coding Workbench's own repository, branch and location across a reload", () => {
    const cfg = {
      repositoryPath: "/repos/synthetic-repository",
      targetBranch: "feature/review",
      targetBranchRoot: "/repos/synthetic-repository",
      executionLocation: "worktree",
    };
    const retained = parsePersistedWindows(
      JSON.stringify([win({ id: "workbench", type: "coding", cfg })]),
    );
    expect(retained?.[0]?.cfg).toEqual(cfg);
  });

  it("keeps POSIX and Windows drive roots and drops every other root or branch shape", () => {
    for (const root of ["/repos/a b", "C:\\repos\\keiko", "D:/repos/keiko"]) {
      const kept = sanitizePersistedWindows([
        {
          ...win({ id: "w", type: "coding" }),
          cfg: { repositoryPath: root, targetBranchRoot: root },
        },
      ]);
      expect(kept[0]?.cfg).toEqual({ repositoryPath: root, targetBranchRoot: root });
    }
    const rejected: readonly Record<string, unknown>[] = [
      ...[
        "../../x",
        "~/x",
        "file:///etc",
        "\\\\srv\\sh",
        "\\\\?\\C:\\x",
        "//srv/sh",
        "/a\nb",
        "rel/x",
      ].flatMap((root) => [{ repositoryPath: root }, { targetBranchRoot: root }]),
      ...["a..b", "-x", "a b", "a\nb", "a:b", "a~1", "x.lock", "a/", "/a", "a//b", "a@{1}"].map(
        (targetBranch) => ({ targetBranch }),
      ),
    ];
    for (const cfg of rejected) {
      const sanitized = sanitizePersistedWindows([
        { ...win({ id: "workbench", type: "coding" }), cfg },
      ]);
      expect(sanitized[0]?.cfg).toEqual({});
    }
  });

  it("drops a Coding Workbench selection that is not a bounded, secret-free value", () => {
    const secretRoot = `/repos/ghp_${"a".repeat(36)}`;
    expect(isSecretShapedString(secretRoot)).toBe(true);
    const rejected: readonly Record<string, unknown>[] = [
      { repositoryPath: "" },
      { repositoryPath: "   " },
      { repositoryPath: 42 },
      { repositoryPath: `/${"r".repeat(4_096)}` },
      { repositoryPath: secretRoot },
      { targetBranch: "" },
      { targetBranch: `refs/${"b".repeat(1_024)}` },
      { targetBranchRoot: secretRoot },
      { executionLocation: "remote" },
      { executionLocation: true },
      // A pending Coding History hand-off is consumed once by the mounted window; replaying it
      // after a reload would reopen a task nobody asked for.
      { historySelection: "task:1" },
    ];
    for (const cfg of rejected) {
      const sanitized = sanitizePersistedWindows([
        { ...win({ id: "workbench", type: "coding" }), cfg },
      ]);
      expect(sanitized[0]?.cfg).toEqual({});
    }
  });

  // Epic #3384 live-flow defect (#3401 "Review description"): the governed pull request window is
  // opened with the exact server-held retained description proposal in its cfg, but the persistence
  // whitelist only knew `projectPath`/`headBranchName`, so one desktop reload silently dropped the
  // binding and the card fell back to an empty description form that never issued the retained
  // review. The four binding keys must survive persistence with closed, fail-closed value shapes.
  it("retains the exact retained-description binding of a governed pull request window", () => {
    const digest = "a".repeat(64);
    const retained = sanitizePersistedWindows([
      win({
        id: "pr-1",
        type: "governedPullRequest",
        cfg: {
          projectPath: "/repo",
          headBranchName: "feature",
          descriptionOwnerAndRepo: "owner/repo",
          descriptionPrNumber: 42,
          descriptionProposalId: "proposal-1",
          descriptionSnapshotDigest: digest,
        },
      }),
    ]);
    expect(retained[0]?.cfg).toEqual({
      projectPath: "/repo",
      headBranchName: "feature",
      descriptionOwnerAndRepo: "owner/repo",
      descriptionPrNumber: 42,
      descriptionProposalId: "proposal-1",
      descriptionSnapshotDigest: digest,
    });

    const hostile = sanitizePersistedWindows([
      win({
        id: "pr-2",
        type: "governedPullRequest",
        cfg: {
          projectPath: "/repo",
          descriptionOwnerAndRepo: "owner/../repo",
          descriptionPrNumber: "42",
          descriptionProposalId: "../escape",
          descriptionSnapshotDigest: "not-a-digest",
        },
      }),
      win({
        id: "pr-3",
        type: "governedPullRequest",
        cfg: {
          projectPath: "/repo",
          descriptionPrNumber: -1,
          descriptionSnapshotDigest: digest.toUpperCase(),
        },
      }),
      win({
        id: "pr-4",
        type: "governedPullRequest",
        cfg: {
          projectPath: "/repo",
          // Above the contracts-owned GITHUB_ISSUE_NUMBER_MAX ceiling and a repo with a path escape.
          descriptionPrNumber: 1_000_000_001,
          descriptionOwnerAndRepo: "owner/../repo",
        },
      }),
    ]);
    expect(hostile[0]?.cfg).toEqual({ projectPath: "/repo" });
    expect(hostile[1]?.cfg).toEqual({ projectPath: "/repo" });
    expect(hostile[2]?.cfg).toEqual({ projectPath: "/repo" });
  });

  it("drops transient windows and preserves PDF preview as a safe shell only", () => {
    const persisted = sanitizePersistedWindows([
      win({ id: "browser-1", type: "debug", cfg: { url: "https://example.test" } }),
      win({
        id: "pdf-preview-1",
        type: "pdfCitationPreview",
        cfg: {
          documentLabel: "Policy wording.pdf",
          currentPage: 7,
          pageNumber: 7,
          anchorQuality: "page-only",
          zoomMode: "manual",
          zoomValue: 1.44,
          rotation: 91,
          sessionHandle: "preview-session-must-not-persist",
          sourcePath: "/Users/alice/customer/policy.pdf",
          pdfBytes: "JVBERi0xLjQK",
        },
      }),
      win({ id: "review-1", type: "agents", cfg: { runId: "run-123" } }),
    ]);

    expect(persisted.map((entry) => entry.id)).toEqual(["pdf-preview-1", "review-1"]);
    expect(persisted[0]?.cfg).toEqual({
      documentLabel: "Policy wording.pdf",
      currentPage: 7,
      pageNumber: 7,
      anchorQuality: "page-only",
      zoomMode: "manual",
      zoomValue: 1.4,
      rotation: 90,
    });
    expect(JSON.stringify(persisted)).not.toContain("preview-session-must-not-persist");
    expect(JSON.stringify(persisted)).not.toContain("/Users/alice");
    expect(JSON.stringify(persisted)).not.toContain("JVBERi0xLjQK");
  });

  it("persists evidence-reference windows as declared references only", () => {
    const persisted = sanitizePersistedWindows([
      win({
        id: "review-1",
        type: "agents",
        cfg: {
          runId: "run-123",
          rawEvidence: '{"secret":"must-not-persist"}',
        },
      }),
    ]);

    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.cfg).toEqual({ runId: "run-123" });
  });

  it("drops server-owned durable.config payloads from the browser-local snapshot", () => {
    const persisted = sanitizePersistedWindows([
      win({
        id: "settings",
        type: "settings",
        cfg: {
          wallpaper: "aurora",
          apiKey: "must-not-persist-here",
        },
      }),
    ]);

    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.cfg).toEqual({});
  });

  // 0.3.0 release audit — the chat window's "still untitled" state is a structural cfg marker, not
  // a comparison against display copy. A marker that the persistence allowlist drops would be
  // silently reconstructed from the title text on the next reload, which is exactly the
  // locale-dependent behaviour it replaced, so the round trip is pinned here.
  it("persists the structural untitled-chat marker across a reload", () => {
    // Only the front-most chat window survives the snapshot, so each state is sanitized on its own.
    const untitled = sanitizePersistedWindows([
      win({
        id: "chat-untitled",
        type: "chat",
        cfg: { title: "Neuer Chat", titleIsDefault: true },
      }),
    ]);
    const named = sanitizePersistedWindows([
      win({
        id: "chat-named",
        type: "chat",
        cfg: { title: "Sprint triage", titleIsDefault: false },
      }),
    ]);

    expect(untitled[0]?.cfg).toEqual({ title: "Neuer Chat", titleIsDefault: true });
    expect(named[0]?.cfg).toEqual({ title: "Sprint triage", titleIsDefault: false });
    expect(subText("chat", untitled[0]?.cfg)).toBeNull();
    expect(subText("chat", named[0]?.cfg)).toBe("Sprint triage");
  });

  it("preserves allowed non-secret config references in the browser-local snapshot", () => {
    const persisted = sanitizePersistedWindows([
      win({ id: "chat-1", type: "chat", cfg: { title: "Sprint triage" } }),
      win({ id: "files-1", type: "files", cfg: { root: "/Users/alice/work/keiko" } }),
      win({
        id: "editor-1",
        type: "editor",
        cfg: {
          file: "packages/keiko-ui/src/index.ts",
          openFiles: ["packages/keiko-ui/src/index.ts", "package.json"],
        },
      }),
      win({ id: "editor-2", type: "editor", cfg: { file: "./.env.example" } }),
      win({ id: "review-1", type: "agents", cfg: { runId: "run-2026-06-07-001" } }),
    ]);

    expect(persisted.map((entry) => [entry.id, entry.cfg])).toEqual([
      ["chat-1", { title: "Sprint triage" }],
      ["files-1", { root: "/Users/alice/work/keiko" }],
      [
        "editor-1",
        {
          file: "packages/keiko-ui/src/index.ts",
          openFiles: ["packages/keiko-ui/src/index.ts", "package.json"],
        },
      ],
      ["editor-2", { file: "./.env.example" }],
      ["review-1", { runId: "run-2026-06-07-001" }],
    ]);
  });

  it("preserves sanitized editor split layout state in the browser-local snapshot", () => {
    const layoutJson = JSON.stringify({
      version: 1,
      panes: [
        { id: "pane-1", file: "src/app.ts", openFiles: ["src/app.ts", "package.json"] },
        { id: "pane-2", file: "README.md", openFiles: ["README.md", "./.env"] },
      ],
      activePaneId: "pane-2",
      direction: "column",
      splitRatio: 82,
      sidebarWidth: Number.MAX_SAFE_INTEGER,
      sidebarCollapsed: true,
    });

    const persisted = sanitizePersistedWindows([
      win({
        id: "editor-1",
        type: "editor",
        cfg: { root: "/repo", file: "README.md", layoutJson },
      }),
    ]);

    const savedLayout = JSON.parse(String(persisted[0]?.cfg.layoutJson));
    expect(savedLayout).toEqual(
      expect.objectContaining({
        activePaneId: "pane-2",
        direction: "column",
        splitRatio: 75,
        sidebarWidth: EDITOR_SIDEBAR_PERSISTED_MAX_WIDTH,
        sidebarCollapsed: true,
      }),
    );
    expect(savedLayout.panes).toEqual([
      { id: "pane-1", file: "src/app.ts", openFiles: ["src/app.ts", "package.json"] },
      { id: "pane-2", file: "README.md", openFiles: ["README.md"] },
    ]);
  });

  it("sanitizes editor layout v2 active files through the same secret/path filter as open files", () => {
    const layoutJson = JSON.stringify({
      schemaVersion: 2,
      root: `token=${"t".repeat(20)}`,
      activePaneId: "pane-env",
      tree: {
        type: "split",
        id: "root",
        direction: "row",
        ratio: 50,
        first: { type: "pane", paneId: "pane-env" },
        second: {
          type: "split",
          id: "right",
          direction: "column",
          ratio: 50,
          first: { type: "pane", paneId: "pane-token" },
          second: { type: "pane", paneId: "pane-traversal" },
        },
      },
      panes: {
        "pane-env": {
          id: "pane-env",
          activeFile: ".env",
          openFiles: ["src/app.ts", ".env"],
          tabOrder: [".env", "src/app.ts"],
        },
        "pane-token": {
          id: "pane-token",
          activeFile: `token=${"z".repeat(20)}`,
          openFiles: ["docs/readme.md"],
          tabOrder: [`token=${"z".repeat(20)}`, "docs/readme.md"],
        },
        "pane-traversal": {
          id: "pane-traversal",
          activeFile: "../.ssh",
          openFiles: ["src/safe.ts"],
          tabOrder: ["../.ssh", "src/safe.ts"],
        },
      },
    });

    const persisted = sanitizePersistedWindows([
      win({
        id: "editor-1",
        type: "editor",
        cfg: { root: "/repo", file: "src/app.ts", layoutJson },
      }),
    ]);

    const savedLayout = JSON.parse(String(persisted[0]?.cfg.layoutJson));
    expect(savedLayout.root).toBe("");
    expect(savedLayout.panes["pane-env"]).toEqual(
      expect.objectContaining({ activeFile: "src/app.ts", openFiles: ["src/app.ts"] }),
    );
    expect(savedLayout.panes["pane-token"]).toEqual(
      expect.objectContaining({ activeFile: "docs/readme.md", openFiles: ["docs/readme.md"] }),
    );
    expect(savedLayout.panes["pane-traversal"]).toEqual(
      expect.objectContaining({ activeFile: "src/safe.ts", openFiles: ["src/safe.ts"] }),
    );
    expect(JSON.stringify(savedLayout)).not.toContain(".env");
    expect(JSON.stringify(savedLayout)).not.toContain("token=");
    expect(JSON.stringify(savedLayout)).not.toContain("../.ssh");
  });

  it("preserves the legal empty final editor pane and its presentation state", () => {
    const layoutJson = JSON.stringify({
      schemaVersion: 2,
      root: "/repo",
      activePaneId: "pane-1",
      tree: { type: "pane", paneId: "pane-1" },
      panes: {
        "pane-1": {
          id: "pane-1",
          activeFile: "",
          openFiles: [],
          tabOrder: [],
        },
      },
      sidebarWidth: 372,
      sidebarCollapsed: true,
      outlinePanelVisible: false,
    });

    const persisted = sanitizePersistedWindows([
      win({ id: "editor-1", type: "editor", cfg: { root: "/repo", layoutJson } }),
    ]);
    const savedLayout = JSON.parse(String(persisted[0]?.cfg.layoutJson));

    expect(savedLayout).toEqual(
      expect.objectContaining({
        sidebarWidth: 372,
        sidebarCollapsed: true,
        outlinePanelVisible: false,
      }),
    );
    expect(savedLayout.panes["pane-1"]).toEqual({
      id: "pane-1",
      activeFile: "",
      openFiles: [],
      tabOrder: [],
    });
  });

  it("clamps a persisted empty editor pane to the shared narrow sidebar bound", () => {
    const layoutJson = JSON.stringify({
      schemaVersion: 2,
      root: "/repo",
      activePaneId: "pane-1",
      tree: { type: "pane", paneId: "pane-1" },
      panes: {
        "pane-1": {
          id: "pane-1",
          activeFile: "",
          openFiles: [],
          tabOrder: [],
        },
      },
      sidebarWidth: -1_000,
    });

    const persisted = sanitizePersistedWindows([
      win({ id: "editor-1", type: "editor", cfg: { root: "/repo", layoutJson } }),
    ]);
    const savedLayout = JSON.parse(String(persisted[0]?.cfg.layoutJson));

    expect(savedLayout.sidebarWidth).toBe(EDITOR_SIDEBAR_MIN_WIDTH);
    expect(savedLayout.panes["pane-1"].openFiles).toEqual([]);
  });

  it("rejects a persisted split that tries to retain an empty sibling pane", () => {
    const layoutJson = JSON.stringify({
      schemaVersion: 2,
      root: "/repo",
      activePaneId: "pane-1",
      tree: {
        type: "split",
        id: "split-1",
        direction: "row",
        ratio: 50,
        first: { type: "pane", paneId: "pane-1" },
        second: { type: "pane", paneId: "pane-2" },
      },
      panes: {
        "pane-1": {
          id: "pane-1",
          activeFile: "src/app.ts",
          openFiles: ["src/app.ts"],
          tabOrder: ["src/app.ts"],
        },
        "pane-2": {
          id: "pane-2",
          activeFile: "",
          openFiles: [],
          tabOrder: [],
        },
      },
      sidebarWidth: 372,
    });

    const persisted = sanitizePersistedWindows([
      win({ id: "editor-1", type: "editor", cfg: { root: "/repo", layoutJson } }),
    ]);

    expect(persisted[0]?.cfg.layoutJson).toBeUndefined();
  });

  it("persists bounded per-root editor layouts through one sanitized scalar cfg field", () => {
    const layoutJson = JSON.stringify({
      schemaVersion: 2,
      root: "/repo-a",
      activePaneId: "pane-1",
      tree: { type: "pane", paneId: "pane-1" },
      panes: {
        "pane-1": {
          id: "pane-1",
          activeFile: "src/app.ts",
          openFiles: ["src/app.ts", "../secret"],
          tabOrder: ["src/app.ts", "../secret"],
        },
      },
      sidebarWidth: 260,
      sidebarCollapsed: false,
    });
    const rootSessionsJson = JSON.stringify({
      schemaVersion: 1,
      sessions: [{ rootRef: "root-a", root: "/repo-a", layoutJson }],
    });

    const persisted = sanitizePersistedWindows([
      win({ id: "editor-1", type: "editor", cfg: { rootSessionsJson } }),
    ]);

    const envelope = JSON.parse(String(persisted[0]?.cfg.rootSessionsJson));
    const savedLayout = JSON.parse(String(envelope.sessions[0].layoutJson));
    expect(savedLayout.panes["pane-1"].openFiles).toEqual(["src/app.ts"]);
    expect(JSON.stringify(envelope)).not.toContain("../secret");
  });

  it("migrates legacy scoped Figma windows to repeatable Figma View cards", () => {
    const persisted = sanitizePersistedWindows([
      win({
        id: "figma-1",
        type: "figma",
        cfg: {
          snapshotRunId: "fs-abc-123",
          selectedScreenIdsJson: JSON.stringify(["3:1466"]),
          selectedScreenName: "Bedarfsermittlung",
          irJson: '{"must":"not persist"}',
          imageBytes: "iVBORw0KGgo=",
        },
      }),
    ]);

    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.type).toBe("figmaView");
    expect(persisted[0]?.cfg).toEqual({
      snapshotRunId: "fs-abc-123",
      selectedScreenIdsJson: JSON.stringify(["3:1466"]),
      selectedScreenName: "Bedarfsermittlung",
    });
    expect(JSON.stringify(persisted)).not.toContain("must");
    expect(JSON.stringify(persisted)).not.toContain("iVBORw0KGgo");
  });

  it("normalizes persisted Figma Snapshot managers to a singleton", () => {
    const persisted = sanitizePersistedWindows([
      win({ id: "figma-old", type: "figma", z: 1, cfg: { snapshotRunId: "fs-old" } }),
      win({ id: "figma-current", type: "figma", z: 5, cfg: { snapshotRunId: "fs-current" } }),
      win({ id: "chat-1", type: "chat", cfg: { title: "Design review" } }),
    ]);

    expect(persisted.map((entry) => entry.id)).toEqual(["figma-current", "chat-1"]);
    expect(persisted[0]?.cfg).toEqual({ snapshotRunId: "fs-current" });
  });

  it("normalizes persisted singleton windows while preserving distinct chats", () => {
    const persisted = sanitizePersistedWindows([
      win({ id: "quality-old", type: "quality", z: 2, cfg: { stale: "old" } }),
      win({ id: "quality-current", type: "quality", z: 6, cfg: { fresh: "current" } }),
      win({
        id: "chat-a",
        type: "chat",
        z: 1,
        cfg: { chatId: "A", memoryEnabled: false, projectPath: "/repo-a", title: "A" },
      }),
      win({ id: "chat-b", type: "chat", z: 3, cfg: { chatId: "B", title: "B" } }),
    ]);

    expect(persisted.map((entry) => entry.id)).toEqual(["quality-current", "chat-a", "chat-b"]);
    expect(persisted.filter((entry) => entry.type === "chat").map((entry) => entry.cfg)).toEqual([
      { chatId: "A", memoryEnabled: false, projectPath: "/repo-a", title: "A" },
      { chatId: "B", title: "B" },
    ]);
  });

  it("keeps only the frontmost window when persisted physical ids collide", () => {
    const persisted = sanitizePersistedWindows([
      win({ id: "duplicate", type: "chat", z: 2, cfg: { chatId: "A", title: "A" } }),
      win({ id: "duplicate", type: "chat", z: 6, cfg: { chatId: "B", title: "B" } }),
      win({ id: "chat-c", type: "chat", z: 4, cfg: { chatId: "C", title: "C" } }),
    ]);

    expect(persisted.map((entry) => [entry.id, entry.cfg["chatId"]])).toEqual([
      ["duplicate", "B"],
      ["chat-c", "C"],
    ]);
  });

  it("never persists a private editor-handoff project path", () => {
    const persisted = sanitizePersistedWindows([
      win({
        id: "chat-private-handoff",
        type: "chat",
        cfg: {
          chatId: "private-chat",
          projectPath: "/Users/customer/private-repository",
          projectPathPrivacy: "omit",
          title: "Private handoff",
        },
      }),
    ]);

    expect(persisted[0]?.cfg).toEqual({
      chatId: "private-chat",
      projectPathPrivacy: "omit",
      title: "Private handoff",
    });
    expect(JSON.stringify(persisted)).not.toContain("/Users/customer/private-repository");
  });

  it("preserves standalone Figma JSON references without persisting raw JSON payloads", () => {
    const persisted = sanitizePersistedWindows([
      win({
        id: "figma-json-1",
        type: "figmaJson",
        cfg: {
          snapshotRunId: "fs-abc-123",
          screenId: "3:1466",
          selectedScreenIdsJson: JSON.stringify(["3:1466"]),
          selectedScreenName: "Bedarfsermittlung",
          irJson: '{"must":"not persist"}',
          rawJson: '{"must":"not persist"}',
        },
      }),
    ]);

    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.cfg).toEqual({
      snapshotRunId: "fs-abc-123",
      screenId: "3:1466",
      selectedScreenIdsJson: JSON.stringify(["3:1466"]),
      selectedScreenName: "Bedarfsermittlung",
    });
    expect(JSON.stringify(persisted)).not.toContain("must");
  });

  it("rejects opaque-reference and figma-screen-id values containing a supplementary-plane character", () => {
    // "😀" (U+1F600) is 2 UTF-16 code units. isAllowedReferenceChar()/the figma
    // screen-id char check iterate with `for (const char of value)` (one Unicode code
    // point per step) and read it via codePointAt(0); the emoji must still fall
    // outside every allowed ASCII range and be rejected, exactly as the pre-rename
    // charCodeAt(0) comparison did.
    const persisted = sanitizePersistedWindows([
      win({ id: "review-1", type: "agents", cfg: { runId: "run-😀-123" } }),
      win({
        id: "figma-json-1",
        type: "figmaJson",
        cfg: { snapshotRunId: "fs-abc-123", screenId: "screen-😀-1" },
      }),
    ]);

    expect(persisted.find((entry) => entry.id === "review-1")).toBeUndefined();
    expect(persisted.find((entry) => entry.id === "figma-json-1")?.cfg).toEqual({
      snapshotRunId: "fs-abc-123",
    });
  });

  it("preserves standalone Figma image references without persisting raw image data or external URLs", () => {
    const persisted = sanitizePersistedWindows([
      win({
        id: "figma-image-1",
        type: "figmaImage",
        cfg: {
          snapshotRunId: "fs-abc-123",
          screenId: "3:1466",
          selectedScreenName: "Bedarfsermittlung",
          imageSrc: "/api/figma/snapshots/fs-abc-123/screens/0/image",
          rawPngBase64: "iVBORw0KGgo=",
          externalImage: "https://example.invalid/screen.png",
        },
      }),
    ]);

    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.cfg).toEqual({
      snapshotRunId: "fs-abc-123",
      screenId: "3:1466",
      selectedScreenName: "Bedarfsermittlung",
      imageSrc: "/api/figma/snapshots/fs-abc-123/screens/0/image",
    });
    expect(JSON.stringify(persisted)).not.toContain("iVBORw0KGgo");
    expect(JSON.stringify(persisted)).not.toContain("example.invalid");
  });

  it("drops unsafe Figma image preview routes before browser-local persistence", () => {
    const persisted = sanitizePersistedWindows([
      win({
        id: "figma-image-1",
        type: "figmaImage",
        cfg: {
          snapshotRunId: "fs-abc-123",
          screenId: "3:1466",
          selectedScreenName: "Bedarfsermittlung",
          imageSrc: "https://example.invalid/screen.png",
        },
      }),
    ]);

    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.cfg).toEqual({
      snapshotRunId: "fs-abc-123",
      screenId: "3:1466",
      selectedScreenName: "Bedarfsermittlung",
    });
  });

  it("drops malformed scoped Figma references before browser-local persistence", () => {
    const persisted = sanitizePersistedWindows([
      win({
        id: "figma-1",
        type: "figma",
        cfg: {
          snapshotRunId: "fs-abc-123",
          selectedScreenIdsJson: JSON.stringify(["screen 1"]),
          selectedScreenName: `token=${"t".repeat(20)}`,
        },
      }),
    ]);

    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.cfg).toEqual({ snapshotRunId: "fs-abc-123" });
  });

  it("preserves minimized window state in the browser-local snapshot", () => {
    const persisted = sanitizePersistedWindows([
      win({ id: "files-1", type: "files", cfg: { root: "/repo" }, minimized: true }),
    ]);

    expect(persisted).toEqual([
      win({ id: "files-1", type: "files", cfg: { root: "/repo" }, minimized: true }),
    ]);
    expect(parsePersistedWindows(JSON.stringify(persisted))).toEqual(persisted);
  });

  it("redacts or drops secret-shaped config values before browser-local persistence", () => {
    const openAiKey = `sk-${"a".repeat(24)}`;
    const gitHubToken = `ghp_${"A".repeat(36)}`;
    const slackToken = `xoxb-${"1".repeat(12)}-${"a".repeat(18)}`;
    const bearerToken = `Bearer ${"z".repeat(16)}`;
    const persisted = sanitizePersistedWindows([
      win({ id: "chat-1", type: "chat", cfg: { title: bearerToken } }),
      win({
        id: "files-1",
        type: "files",
        cfg: { root: "https://user:pass@example.test/repo.git" },
      }),
      win({
        id: "editor-1",
        type: "editor",
        cfg: { file: "./.env", openFiles: ["./.env", "src/app.ts"] },
      }),
      win({ id: "review-1", type: "agents", cfg: { runId: gitHubToken } }),
      win({ id: "review-2", type: "agents", cfg: { runId: slackToken, rawEvidence: openAiKey } }),
    ]);

    expect(persisted.map((entry) => [entry.id, entry.cfg])).toEqual([
      ["chat-1", { title: "[REDACTED]" }],
      ["files-1", {}],
      ["editor-1", { openFiles: ["src/app.ts"] }],
    ]);
    expect(JSON.stringify(persisted)).not.toContain(openAiKey);
    expect(JSON.stringify(persisted)).not.toContain(gitHubToken);
    expect(JSON.stringify(persisted)).not.toContain(slackToken);
    expect(JSON.stringify(persisted)).not.toContain(bearerToken);
  });

  // The real-CI pin (#3557): the chat id from a CI failure is one the payment-card rule misreads as a
  // card number (the 16 digits across its last hyphen pass the Luhn check). Persisted as the
  // redaction marker alone, it left the restored chat window reporting its live conversation as
  // deleted. The binding must survive the round trip, without any stored form that works around
  // the heuristic (#3557 review): the id itself is redacted, and its one-way fingerprint persists,
  // through which the restored window finds its chat again (SelectionAwareWorkspaceHosts.test.tsx,
  // "reopens a chat whose id persistence redacts"). Every other reference field judges the id by
  // its content and drops it; the server no longer issues such ids (`newReferenceId`).
  it("keeps the binding of a server-issued UUID that the payment-card rule misreads as a card number", async () => {
    const id = "1404206d-9ab6-4bca-8853-813867352087";
    expect(isSecretShapedString(id)).toBe(true);
    const fingerprint = await chatReferenceFingerprint(id);
    const digest = "a".repeat(64);
    const { wins: persisted } = sanitizePersistedWorkspace(
      [
        win({
          id: "chat-1",
          type: "chat",
          cfg: { chatId: id, chatIdFingerprint: fingerprint, title: "Deploy status" },
        }),
        win({
          id: "pr-1",
          type: "governedPullRequest",
          cfg: {
            projectPath: "/repo",
            descriptionOwnerAndRepo: "owner/repo",
            descriptionPrNumber: 42,
            descriptionProposalId: id,
            descriptionSnapshotDigest: digest,
          },
        }),
        win({ id: "review-1", type: "agents", cfg: { runId: id } }),
        win({ id: "qi-run-1", type: "qiRun", cfg: { runId: id } }),
        win({ id: "figma-1", type: "figma", cfg: { snapshotRunId: `fs-${id}` } }),
      ],
      [],
    );

    expect(persisted.map((entry) => [entry.id, entry.cfg])).toEqual([
      ["chat-1", { chatId: "[REDACTED]", chatIdFingerprint: fingerprint, title: "Deploy status" }],
      [
        "pr-1",
        {
          projectPath: "/repo",
          descriptionOwnerAndRepo: "owner/repo",
          descriptionPrNumber: 42,
          descriptionSnapshotDigest: digest,
        },
      ],
      ["qi-run-1", {}],
      ["figma-1", {}],
    ]);
    expect(JSON.stringify(persisted)).not.toContain("8853-813867352087");
    // A reload keeps the binding: the restored window carries the fingerprint it rebinds through.
    expect(parsePersistedWindows(JSON.stringify(persisted))?.[0]?.cfg).toEqual({
      chatId: "[REDACTED]",
      chatIdFingerprint: fingerprint,
      title: "Deploy status",
    });
  });

  // Only a well-formed SHA-256 fingerprint persists: it is never read as anything but a digest.
  it.each([
    ["an uppercase digest", "A".repeat(64)],
    ["a short digest", "a".repeat(63)],
    ["free text", "patient-Alice-Jones"],
    ["a chat id", "1404206d-9ab6-4bca-8853-813867352087"],
  ])("drops a chat fingerprint that is %s", (_label, chatIdFingerprint) => {
    const persisted = sanitizePersistedWindows([
      win({ id: "chat-1", type: "chat", cfg: { chatId: "[REDACTED]", chatIdFingerprint } }),
    ]);

    expect(persisted[0]?.cfg).toEqual({ chatId: "[REDACTED]" });
  });

  // #3557 review: a chat the person chose for a redacted snapshot stays a choice across a reload
  // until they keep it. The marker is closed: only `true` persists, anything else is dropped.
  it("persists the chosen-chat marker when it is set", () => {
    const fingerprint = "a".repeat(64);
    const persisted = sanitizePersistedWindows([
      win({
        id: "chat-1",
        type: "chat",
        cfg: { chatId: "[REDACTED]", chatIdFingerprint: fingerprint, chatIdChosen: true },
      }),
    ]);

    expect(persisted[0]?.cfg).toEqual({
      chatId: "[REDACTED]",
      chatIdFingerprint: fingerprint,
      chatIdChosen: true,
    });
  });

  it.each([
    ["kept", false],
    ["text", "true"],
    ["a number", 1],
  ])("drops a chosen-chat marker that is %s", (_label, chatIdChosen) => {
    const persisted = sanitizePersistedWindows([
      win({ id: "chat-1", type: "chat", cfg: { chatId: "[REDACTED]", chatIdChosen } }),
    ]);

    expect(persisted[0]?.cfg).toEqual({ chatId: "[REDACTED]" });
  });

  // #3557 review (P1): a restored snapshot is untrusted, and shape is no proof of server issuance.
  // A hyphenated PAN-shaped v4 value in it is redacted like any other string, never kept verbatim,
  // and a compact 32-hex value is an opaque string that is never expanded into that shape.
  it("redacts a hyphenated PAN-shaped reference and never expands a compact one", () => {
    const hostile = "deadbeef-cafe-4abe-8853-813867352087";
    const compact = "deadbeefcafe4abe8853813867352087";
    expect(isSecretShapedString(hostile)).toBe(true);

    const raw = JSON.stringify([
      win({ id: "chat-1", type: "chat", cfg: { chatId: hostile } }),
      win({ id: "chat-2", type: "chat", cfg: { chatId: compact } }),
      win({
        id: "pr-1",
        type: "governedPullRequest",
        cfg: { projectPath: "/repo", descriptionProposalId: hostile },
      }),
      win({
        id: "pr-2",
        type: "governedPullRequest",
        cfg: { projectPath: "/repo", descriptionProposalId: compact },
      }),
    ]);
    const restored = parsePersistedWindows(raw) ?? [];

    expect(restored.map((entry) => [entry.id, entry.cfg])).toEqual([
      ["chat-1", { chatId: "[REDACTED]" }],
      ["chat-2", { chatId: compact }],
      ["pr-1", { projectPath: "/repo" }],
      ["pr-2", { projectPath: "/repo", descriptionProposalId: compact }],
    ]);
    expect(JSON.stringify(restored)).not.toContain(hostile);
    expect(JSON.stringify(sanitizePersistedWindows(restored))).not.toContain(hostile);
  });

  // #3557 review (P1): isSafeOpaqueReference used to accept ANY v4-shaped value outright,
  // regardless of which field it was checked for. review.runId is a plain user-editable text field
  // (the New Window dialog's "Run ID" text input AND ReviewWidget's own inline input both write it
  // directly from what the user types), so a user could type this v4-shaped, Luhn-valid-tail value
  // straight in and have it persist verbatim, unredacted — even though isSecretShapedString
  // correctly flags it. The prior regression test only covered an invalid-v4 lookalike, which never
  // reached the exemption branch at all and so proved nothing about this path.
  it("never persists a v4-shaped PAN lookalike typed into a persisted agent run reference", () => {
    const typedByUser = "deadbeef-cafe-4abe-8853-813867352087";
    expect(isSecretShapedString(typedByUser)).toBe(true);
    const persisted = sanitizePersistedWindows([
      win({ id: "review-1", type: "agents", cfg: { runId: typedByUser } }),
    ]);

    expect(persisted).toEqual([]);
    expect(JSON.stringify(persisted)).not.toContain(typedByUser);
  });

  it("still redacts a card number that is not a canonical UUID", () => {
    const pan = "4111 1111 1111 1111";
    const persisted = sanitizePersistedWindows([
      win({ id: "chat-1", type: "chat", cfg: { chatId: pan, title: pan } }),
      win({ id: "review-1", type: "agents", cfg: { runId: "4111-1111-1111-1111" } }),
    ]);

    expect(persisted.map((entry) => [entry.id, entry.cfg])).toEqual([
      ["chat-1", { chatId: "[REDACTED]", title: "[REDACTED]" }],
    ]);
  });

  // No exemption anywhere. A value that merely has a UUID's shape (here with a Luhn-valid 4111…
  // tail and neither the v4 version nor variant nibble) is redacted in the title and in the
  // reference fields alike.
  it("never exempts a UUID-shaped card number in any field", () => {
    const lookalike = "deadbeef-cafe-babe-4111-111111111111";
    expect(isSecretShapedString(lookalike)).toBe(true);
    const { wins: persisted } = sanitizePersistedWorkspace(
      [
        win({ id: "chat-1", type: "chat", cfg: { chatId: lookalike, title: lookalike } }),
        win({ id: "review-1", type: "agents", cfg: { runId: lookalike } }),
        win({ id: "figma-1", type: "figma", cfg: { snapshotRunId: lookalike } }),
      ],
      [],
    );

    expect(persisted.map((entry) => [entry.id, entry.cfg])).toEqual([
      ["chat-1", { chatId: "[REDACTED]", title: "[REDACTED]" }],
      ["figma-1", {}],
    ]);
    expect(JSON.stringify(persisted)).not.toContain("4111-111111111111");
  });

  it("classifies a restored reference by its closed shape only", () => {
    expect(persistedReferenceShape("[REDACTED]")).toBe("redacted");
    expect(persistedReferenceShape("1404206d-9ab6-4bca-8853-813867352087")).toBe("uuid");
    expect(persistedReferenceShape("chat-a")).toBe("opaque");
    expect(persistedReferenceShape("deadbeef-cafe-babe-4111-111111111111")).toBe("opaque");
  });

  it("scrubs secret-shaped config values during browser-local restore", () => {
    const raw = JSON.stringify([
      win({ id: "files-1", type: "files", cfg: { root: `token=${"t".repeat(20)}` } }),
      win({ id: "review-1", type: "agents", cfg: { runId: "run-123" } }),
    ]);

    expect(parsePersistedWindows(raw)).toEqual([
      win({ id: "files-1", type: "files", cfg: {} }),
      win({ id: "review-1", type: "agents", cfg: { runId: "run-123" } }),
    ]);
  });

  it("rejects malformed or unsupported persisted window records on restore", () => {
    const raw = JSON.stringify([
      win({ id: "review-1", type: "agents", cfg: { runId: "run-123" } }),
      { id: "browser-1", type: "debug", x: 1, y: 2, w: 3, h: 4, z: 5, cfg: {}, max: false },
      { id: "bad-1", type: "not-a-window-type", x: 1, y: 2, w: 3, h: 4, z: 5, cfg: {}, max: false },
      { id: "bad-2", type: "agents", x: "oops", y: 2, w: 3, h: 4, z: 5, cfg: {}, max: false },
    ]);

    expect(parsePersistedWindows(raw)).toEqual([
      win({ id: "review-1", type: "agents", cfg: { runId: "run-123" } }),
    ]);
  });

  it("clamps persisted window content zoom on restore", () => {
    const raw = JSON.stringify([
      win({ id: "files-low", type: "files", zoom: 0.01 }),
      win({ id: "files-high", type: "files", zoom: 99 }),
    ]);

    expect((parsePersistedWindows(raw) ?? []).map((entry) => [entry.id, entry.zoom])).toEqual([
      ["files-low", 0.5],
      ["files-high", 2],
    ]);
  });

  it("drops stale persisted connections whose endpoints were removed by boundary enforcement", () => {
    const wins = sanitizePersistedWindows([
      win({ id: "review-1", type: "agents", cfg: { runId: "run-123" } }),
      win({ id: "browser-1", type: "debug", cfg: { url: "https://example.test" } }),
    ]);
    const conns: Connection[] = [
      { id: "c-1", a: "review-1", b: "browser-1" },
      { id: "c-2", a: "review-1", b: "review-1" },
    ];

    expect(sanitizePersistedConnections(conns, wins)).toEqual([
      { id: "c-2", a: "review-1", b: "review-1" },
    ]);
  });

  it("restores only connections that still point at supported persisted windows", () => {
    const wins = [
      win({ id: "review-1", type: "agents", cfg: { runId: "run-123" } }),
      win({ id: "files-1", type: "files", cfg: { root: "/repo" } }),
    ];
    const raw = JSON.stringify([
      { id: "c-1", a: "review-1", b: "files-1" },
      { id: "c-2", a: "review-1", b: "missing-1" },
      { id: "c-3", a: "files-1", b: 42 },
    ]);

    expect(parsePersistedConnections(raw, wins)).toEqual([
      { id: "c-1", a: "review-1", b: "files-1" },
    ]);
  });

  it("preserves only the acknowledged scope digest across workspace hydration", () => {
    const scope = {
      kind: "directory",
      root: "/private/manuals",
      relativePaths: ["chapters"],
      connectedAtMs: 1,
    } as const;
    const digest = connectedScopeFingerprint(scope);
    const snapshot = sanitizePersistedWorkspace(
      [
        win({ id: "files-1", type: "files" }),
        win({ id: "chat-1", type: "chat", cfg: { chatId: "saved-chat" } }),
      ],
      [
        {
          id: "owned-edge",
          a: "files-1",
          b: "chat-1",
          boundRoot: scope.root,
          boundScopeKind: scope.kind,
          boundRelativePath: "chapters",
          boundScopeFingerprint: digest,
        },
      ],
    );
    expect(snapshot.conns[0]).toMatchObject({
      boundScopeElided: true,
      boundScopeFingerprint: digest,
    });
    expect(JSON.stringify(snapshot.conns)).not.toContain("/private/manuals");
    expect(JSON.stringify(snapshot.conns)).not.toContain("chapters");
  });

  it.each(["A".repeat(64), "f".repeat(63), "/private/manuals", "[REDACTED]"])(
    "drops a malformed persisted ownership digest %s",
    (digest) => {
      const snapshot = sanitizePersistedWorkspace(
        [win({ id: "files-1", type: "files" }), win({ id: "chat-1", type: "chat" })],
        [
          {
            id: "owned-edge",
            a: "files-1",
            b: "chat-1",
            boundScopeElided: true,
            boundScopeFingerprint: digest,
          },
        ],
      );
      expect(snapshot.conns[0]?.boundScopeFingerprint).toBeUndefined();
      expect(snapshot.conns[0]?.boundScopeElided).toBe(true);
    },
  );

  it("omits raw path bind snapshots from browser-local connection persistence", () => {
    const wins = [
      win({ id: "files-1", type: "files", cfg: { root: "/repo" } }),
      win({ id: "chat-1", type: "chat", cfg: {} }),
    ];
    const conns: Connection[] = [
      { id: "c-1", a: "files-1", b: "chat-1", boundRoot: "/data/docs" },
      {
        id: "c-2",
        a: "files-1",
        b: "chat-1",
        boundConnectorKind: "capsule",
        boundConnectorId: "cap-a",
      },
    ];
    expect(sanitizePersistedConnections(conns, wins)).toEqual([
      { id: "c-1", a: "files-1", b: "chat-1", boundScopeElided: true },
      {
        id: "c-2",
        a: "files-1",
        b: "chat-1",
        boundConnectorKind: "capsule",
        boundConnectorId: "cap-a",
      },
    ]);
  });

  it("strips malformed snapshot fields instead of trusting the persisted blob", () => {
    const wins = [
      win({ id: "files-1", type: "files", cfg: { root: "/repo" } }),
      win({ id: "chat-1", type: "chat", cfg: {} }),
    ];
    const raw = JSON.stringify([
      // boundRoot wrong type; connector kind not in the union; connector id empty.
      { id: "c-1", a: "files-1", b: "chat-1", boundRoot: 42 },
      { id: "c-2", a: "files-1", b: "chat-1", boundConnectorKind: "weird", boundConnectorId: "x" },
      { id: "c-3", a: "files-1", b: "chat-1", boundConnectorKind: "capsule", boundConnectorId: "" },
    ]);
    expect(parsePersistedConnections(raw, wins)).toEqual([
      { id: "c-1", a: "files-1", b: "chat-1" },
      { id: "c-2", a: "files-1", b: "chat-1" },
      { id: "c-3", a: "files-1", b: "chat-1" },
    ]);
  });

  // #3506 review — the server-side Git↔Chat relationship id is the ONLY handle disconnect can
  // pass to `onGitChangeUnbind`. If persistence drops it, a reload leaves the visible edge in
  // place but the remote relationship becomes unreachable from the UI — a leak. Keep the triplet
  // (base ref, head ref, relationship id) across hydration.
  it("preserves the Git↔Chat relationship snapshot across the persistence round trip", () => {
    const wins = [
      win({ id: "git-1", type: "governedGit", cfg: {} }),
      win({ id: "chat-1", type: "chat", cfg: {} }),
    ];
    const conns: Connection[] = [
      {
        id: "c-1",
        a: "git-1",
        b: "chat-1",
        boundChatWindowId: "chat-1",
        boundGitChangeBaseRef: "dev",
        boundGitChangeHeadRef: "feature/x",
        boundGitChangeRelationshipId: "rel-git-1",
      },
    ];
    expect(sanitizePersistedConnections(conns, wins)).toEqual([
      {
        id: "c-1",
        a: "git-1",
        b: "chat-1",
        boundChatWindowId: "chat-1",
        boundGitChangeBaseRef: "dev",
        boundGitChangeHeadRef: "feature/x",
        boundGitChangeRelationshipId: "rel-git-1",
      },
    ]);
  });

  it("drops malformed Git↔Chat snapshot fields instead of trusting the persisted blob", () => {
    const wins = [
      win({ id: "git-1", type: "governedGit", cfg: {} }),
      win({ id: "chat-1", type: "chat", cfg: {} }),
    ];
    const raw = JSON.stringify([
      // Wrong types and empty strings must all fall away — no half-snapshot survives.
      {
        id: "c-1",
        a: "git-1",
        b: "chat-1",
        boundGitChangeBaseRef: 42,
        boundGitChangeHeadRef: "",
        boundGitChangeRelationshipId: null,
      },
    ]);
    expect(parsePersistedConnections(raw, wins)).toEqual([{ id: "c-1", a: "git-1", b: "chat-1" }]);
  });

  it("clamps hostile geometry magnitudes instead of trusting persisted numbers", () => {
    // Finite but absurd values passed the old Number.isFinite-only checks and
    // reached layout math; a z beyond safe-integer precision even froze focus
    // ordering (zc.current + 1 === zc.current at 1e18).
    const persisted = sanitizePersistedWindows([
      win({ id: "files-1", type: "files", x: -1e300, y: 5e15, w: 1e15, h: -400, z: 1e18 }),
    ]);
    expect(persisted).toHaveLength(1);
    const clamped = persisted[0]!;
    expect(clamped.x).toBe(-1_000_000);
    expect(clamped.y).toBe(1_000_000);
    expect(clamped.w).toBe(32_768);
    expect(clamped.h).toBe(1);
    expect(clamped.z).toBe(1_000_000_000);
  });

  it("clamps restored prev geometry with the same bounds", () => {
    const persisted = sanitizePersistedWindows([
      win({ id: "files-1", type: "files", prev: { x: 9e9, y: -9e9, w: 0, h: 1e9 } }),
    ]);
    expect(persisted[0]?.prev).toEqual({ x: 1_000_000, y: -1_000_000, w: 1, h: 32_768 });
  });

  it("bounds window and connection counts to the server snapshot caps", () => {
    // Mirrors the server's MAX_WORKSPACE_WINDOWS/MAX_WORKSPACE_CONNECTIONS: the
    // localStorage parse path otherwise accepted unbounded arrays the server
    // would reject, leaving local state permanently divergent.
    const many = Array.from({ length: 150 }, (_, i) =>
      win({ id: `files-${String(i)}`, type: "files" }),
    );
    const persisted = sanitizePersistedWindows(many);
    expect(persisted).toHaveLength(128);

    const endpoints = [win({ id: "files-1", type: "files" }), win({ id: "chat-1", type: "chat" })];
    const conns: Connection[] = Array.from({ length: 600 }, (_, i) => ({
      id: `c-${String(i)}`,
      a: "files-1",
      b: "chat-1",
    }));
    expect(sanitizePersistedConnections(conns, endpoints)).toHaveLength(512);
  });

  it("keeps only the frontmost persisted window for each bound chat identity", () => {
    const persisted = sanitizePersistedWindows([
      win({ id: "chat-old", type: "chat", z: 2, cfg: { chatId: "chat-a" } }),
      win({ id: "chat-other", type: "chat", z: 4, cfg: { chatId: "chat-b" } }),
      win({ id: "chat-front", type: "chat", z: 8, cfg: { chatId: "chat-a" } }),
    ]);

    expect(persisted.map((window) => window.id)).toEqual(["chat-other", "chat-front"]);
  });

  it("fills the capacity with unique windows after duplicate persisted identities", () => {
    const duplicates = Array.from({ length: 128 }, (_, index) =>
      win({
        id: `chat-copy-${String(index)}`,
        type: "chat",
        z: index + 1,
        cfg: { chatId: "chat-shared" },
      }),
    );
    const unique = Array.from({ length: 127 }, (_, index) =>
      win({ id: `files-${String(index)}`, type: "files", z: 200 + index }),
    );

    const persisted = sanitizePersistedWindows([...duplicates, ...unique]);

    expect(persisted).toHaveLength(128);
    expect(persisted.map((window) => window.id)).toContain("chat-copy-127");
    expect(persisted.map((window) => window.id)).toContain("files-126");
  });

  it("remaps and deduplicates edges when duplicate restored chats collapse", () => {
    const snapshot = sanitizePersistedWorkspace(
      [
        win({ id: "files-1", type: "files" }),
        win({ id: "chat-old", type: "chat", z: 2, cfg: { chatId: "chat-shared" } }),
        win({ id: "chat-front", type: "chat", z: 8, cfg: { chatId: "chat-shared" } }),
      ],
      [
        {
          id: "connection-old",
          a: "files-1",
          b: "chat-old",
          boundChatWindowId: "chat-old",
        },
        {
          id: "connection-front",
          a: "files-1",
          b: "chat-front",
          boundChatWindowId: "chat-front",
        },
      ],
    );

    expect(snapshot.wins.map((window) => window.id)).toEqual(["files-1", "chat-front"]);
    expect(snapshot.conns).toEqual([
      {
        id: "connection-old",
        a: "files-1",
        b: "chat-front",
        boundChatWindowId: "chat-front",
      },
    ]);
  });

  it("preserves distinct connection records when no endpoint was remapped", () => {
    const snapshot = sanitizePersistedWorkspace(
      [win({ id: "files-1", type: "files" }), win({ id: "chat-1", type: "chat" })],
      [
        { id: "scope-edge", a: "files-1", b: "chat-1", boundScopeElided: true },
        {
          id: "connector-edge",
          a: "chat-1",
          b: "files-1",
          boundConnectorKind: "capsule",
          boundConnectorId: "capsule-1",
        },
      ],
    );

    expect(snapshot.conns.map((connection) => connection.id)).toEqual([
      "scope-edge",
      "connector-edge",
    ]);
  });

  it.each(["scope-first", "connector-first"] as const)(
    "preserves distinct remapped semantic connections in %s order",
    (order) => {
      const scopeEdge: Connection = {
        id: "scope-edge",
        a: "files-1",
        b: "chat-old",
        boundChatWindowId: "chat-old",
        boundScopeElided: true,
      };
      const connectorEdge: Connection = {
        id: "connector-edge",
        a: "files-1",
        b: "chat-front",
        boundChatWindowId: "chat-front",
        boundConnectorKind: "capsule",
        boundConnectorId: "capsule-1",
      };
      const connections =
        order === "scope-first" ? [scopeEdge, connectorEdge] : [connectorEdge, scopeEdge];
      const snapshot = sanitizePersistedWorkspace(
        [
          win({ id: "files-1", type: "files" }),
          win({ id: "chat-old", type: "chat", z: 1, cfg: { chatId: "shared-chat" } }),
          win({ id: "chat-front", type: "chat", z: 2, cfg: { chatId: "shared-chat" } }),
        ],
        connections,
      );

      expect(snapshot.conns.map((connection) => connection.id)).toEqual(
        connections.map((connection) => connection.id),
      );
      expect(snapshot.conns.every((connection) => connection.b === "chat-front")).toBe(true);
    },
  );

  it("bounds hostile duplicate window scans before later entries reach hydration", () => {
    const duplicates = Array.from({ length: 4_096 }, (_, index) =>
      win({
        id: `duplicate-${String(index)}`,
        type: "chat",
        z: index + 1,
        cfg: { chatId: "same-chat" },
      }),
    );
    const persisted = sanitizePersistedWindows([
      ...duplicates,
      win({ id: "beyond-hostile-scan", type: "files" }),
    ]);

    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.id).not.toBe("beyond-hostile-scan");
  });

  it("keeps only the first valid connection for a duplicate connection id", () => {
    const wins = [win({ id: "files-1", type: "files" }), win({ id: "chat-1", type: "chat" })];
    expect(
      sanitizePersistedConnections(
        [
          { id: "duplicate-id", a: "files-1", b: "chat-1" },
          { id: "duplicate-id", a: "chat-1", b: "files-1" },
        ],
        wins,
      ),
    ).toEqual([{ id: "duplicate-id", a: "files-1", b: "chat-1" }]);
  });

  it("discards non-object persisted connection records without throwing", () => {
    const wins = [win({ id: "files-1", type: "files" }), win({ id: "chat-1", type: "chat" })];

    expect(sanitizePersistedConnections([null], wins)).toEqual([]);
  });

  it("bounds hostile invalid connection scans and reports the limit", () => {
    const wins = [win({ id: "files-1", type: "files" }), win({ id: "chat-1", type: "chat" })];
    let limitReports = 0;

    expect(
      sanitizePersistedConnections(
        Array.from({ length: MAX_PERSISTED_CONNECTION_SCAN + 1 }, () => null),
        wins,
        (): void => {
          limitReports += 1;
        },
      ),
    ).toEqual([]);
    expect(limitReports).toBe(1);
  });

  it("prevents rejected duplicate IDs from marking an endpoint pair as collapsed", () => {
    const snapshot = sanitizePersistedWorkspace(
      [
        win({ id: "files-1", type: "files" }),
        win({ id: "chat-old", type: "chat", z: 1, cfg: { chatId: "shared-chat" } }),
        win({ id: "chat-front", type: "chat", z: 2, cfg: { chatId: "shared-chat" } }),
      ],
      [
        { id: "kept-id", a: "files-1", b: "chat-front" },
        { id: "kept-id", a: "files-1", b: "chat-old" },
        { id: "distinct-id", a: "files-1", b: "chat-front" },
      ],
    );

    expect(snapshot.conns.map((connection) => connection.id)).toEqual(["kept-id", "distinct-id"]);
  });

  it("flattens progressive duplicate-window aliases onto the final survivor", () => {
    const snapshot = sanitizePersistedWorkspace(
      [
        win({ id: "files-1", type: "files" }),
        win({ id: "chat-back", type: "chat", z: 1, cfg: { chatId: "shared-chat" } }),
        win({ id: "chat-middle", type: "chat", z: 2, cfg: { chatId: "shared-chat" } }),
        win({ id: "chat-front", type: "chat", z: 3, cfg: { chatId: "shared-chat" } }),
      ],
      [{ id: "edge", a: "files-1", b: "chat-back", boundChatWindowId: "chat-back" }],
    );

    expect(snapshot.conns).toEqual([
      {
        id: "edge",
        a: "files-1",
        b: "chat-front",
        boundChatWindowId: "chat-front",
      },
    ]);
  });

  it("rejects over-length generic text cfg values (reject, not truncate)", () => {
    const longPath = `src/${"a".repeat(3000)}.ts`;
    const okPath = "src/components/app.ts";
    const persisted = sanitizePersistedWindows([
      win({ id: "files-1", type: "files", cfg: { activeFilePath: longPath, root: okPath } }),
    ]);
    expect(persisted[0]?.cfg).toEqual({ root: okPath });
  });

  it("fails closed on absurdly deep editor split trees", () => {
    const pane = { id: "p1", activeFile: "src/a.ts", openFiles: ["src/a.ts"] };
    const deepLayout = (depth: number): string => {
      let node: unknown = { type: "pane", paneId: "p1" };
      for (let i = 0; i < depth; i += 1) {
        node = {
          type: "split",
          id: `s${String(i)}`,
          direction: "row",
          ratio: 50,
          first: node,
          second: { type: "pane", paneId: "p1" },
        };
      }
      return JSON.stringify({
        schemaVersion: 2,
        activePaneId: "p1",
        tree: node,
        panes: { p1: pane },
      });
    };

    const shallow = sanitizePersistedWindows([
      win({ id: "editor-1", type: "editor", cfg: { layoutJson: deepLayout(8) } }),
    ]);
    expect(shallow[0]?.cfg["layoutJson"]).toBeDefined();

    const hostile = sanitizePersistedWindows([
      win({ id: "editor-1", type: "editor", cfg: { layoutJson: deepLayout(64) } }),
    ]);
    expect(hostile[0]?.cfg["layoutJson"]).toBeUndefined();
  });

  it("drops stale persisted Keiko Twin windows while preserving valid layout entries (#2950)", () => {
    const raw = [win({ id: "good-1", type: "chat" }), hostileWindow("keiko")];

    const persisted = sanitizePersistedWindows(raw as unknown as AppWindow[]);

    expect(persisted.map((window) => window.id)).toEqual(["good-1"]);
  });

  // #3557 review: a restored window id reaches DOM attributes, connection ids and the binding
  // evidence (the server logs its digest), so it is held to the closed shape the app mints; a
  // window with any other id is dropped.
  describe("restored window ids", () => {
    it("keeps a window whose id has the shape the app mints", () => {
      const raw = [
        win({ id: "chat-mfr3k2x1-2", type: "chat" }),
        win({ id: "files", type: "files" }),
        win({ id: "w".repeat(128), type: "chat" }),
      ];
      expect(sanitizePersistedWindows(raw).map((entry) => entry.id)).toEqual([
        "chat-mfr3k2x1-2",
        "files",
        "w".repeat(128),
      ]);
    });

    it.each([
      ["an empty id", ""],
      ["an oversized id", "w".repeat(129)],
      ["an id outside the safe alphabet", "chat 1"],
      ["an id that joins two window ids", "files-1~chat-1"],
      ["an id carrying markup", "<img src=x>"],
    ])("drops a window with %s", (_label, id) => {
      const raw = [win({ id: "good-1", type: "chat" }), win({ id, type: "chat" })];
      expect(sanitizePersistedWindows(raw).map((entry) => entry.id)).toEqual(["good-1"]);
    });
  });

  // F1/F1b — hasWindowType used `value in WIN_TYPES` rather than Object.hasOwn. The `in`
  // operator also matches inherited Object.prototype properties, so a persisted window
  // record whose type is "toString", "constructor", or "__proto__" was treated as a real,
  // known WindowType.
  describe("rejects hostile persisted window types that collide with Object.prototype", () => {
    const HOSTILE_TYPES = ["toString", "constructor", "__proto__"] as const;

    it.each(HOSTILE_TYPES)(
      "does not admit a corrupted window whose type is the inherited property %s",
      (hostileType) => {
        // No `cfg` at all: sanitizeCfgForPersistence short-circuits on a non-record cfg,
        // so this hostile record survives sanitizeWindow (pre-fix) with type still set to
        // the Object.prototype member — a corrupted window that later explodes wherever
        // WIN_TYPES[type]/WIN_META[type] is dereferenced during render (WindowFrame's
        // selectBody runs OUTSIDE WindowBodyBoundary's coverage), white-screening the
        // entire desktop rather than just the one window.
        const raw = [win({ id: "good-1", type: "chat" }), hostileWindow(hostileType)];
        const persisted = sanitizePersistedWindows(raw as unknown as AppWindow[]);
        expect(persisted.map((entry) => entry.id)).toEqual(["good-1"]);
      },
    );

    it.each(HOSTILE_TYPES)(
      "does not throw when the hostile record of type %s also carries a cfg object (F1b)",
      (hostileType) => {
        // With `cfg` present, pre-fix sanitizeCfgForPersistence spreads
        // `INTERNAL_CFG_KEYS[type]`/`WIN_TYPES[type].config` — both inherited,
        // non-nullish, non-iterable Object.prototype members for these type strings — into
        // an array literal, which throws synchronously. That throw escapes the
        // `sanitizePersistedWindows` loop uncaught.
        const raw = [
          win({ id: "good-1", type: "chat", cfg: { title: "Sprint triage" } }),
          hostileWindow(hostileType, { cfg: {} }),
        ];
        expect(() => sanitizePersistedWindows(raw as unknown as AppWindow[])).not.toThrow();
      },
    );

    it.each(HOSTILE_TYPES)(
      "preserves the rest of a persisted snapshot instead of losing it whole (F1b, type %s)",
      (hostileType) => {
        // parsePersistedWindows wraps sanitizePersistedWindows in a try/catch, so pre-fix
        // the uncaught throw above is swallowed there and the WHOLE snapshot is silently
        // discarded (parsePersistedWindows returns null) — a data-loss failure mode with no
        // crash and no message, taking every OTHER valid window down with the hostile one.
        const raw = JSON.stringify([
          win({ id: "good-1", type: "chat", cfg: { title: "Sprint triage" } }),
          hostileWindow(hostileType, { cfg: {} }),
        ]);
        const parsed = parsePersistedWindows(raw);
        expect(parsed).not.toBeNull();
        expect(parsed?.map((entry) => entry.id)).toEqual(["good-1"]);
      },
    );
  });
});

describe("parallel Coding Workbench windows (owner decision 2026-12-12)", () => {
  it("restores each Workbench with its own slot and keeps one window per slot", () => {
    const first = win({ id: "coding", type: "coding", cfg: {}, z: 1 });
    const second = win({ id: "coding-slot-1", type: "coding", cfg: { workbenchSlot: 1 }, z: 2 });
    const duplicate = win({ id: "coding-x", type: "coding", cfg: { workbenchSlot: 1 }, z: 3 });
    const saved = sanitizePersistedWindows([first, second, duplicate]);
    expect(saved.map((w) => w.id).sort()).toEqual(["coding", "coding-x"]);
    expect(saved.find((w) => w.id === "coding-x")?.cfg["workbenchSlot"]).toBe(1);
  });

  it("never restores a slot outside the closed range", () => {
    const hostile = win({ id: "coding-slot-1", type: "coding", cfg: { workbenchSlot: 42 } });
    const [restored] = sanitizePersistedWindows([hostile]);
    expect(restored?.cfg["workbenchSlot"]).toBeUndefined();
  });
});

// A folder path, root or branch is an address. A 13 to 19 digit number in it that passes the card
// check digit is not a card: replaced by the placeholder, the window lost its chat after a restart.
describe("saved addresses with a card-shaped number", () => {
  const folder = "/Users/kim/work/order-1798092053840";
  const card = "4111111111111111";
  const cfgOf = (type: AppWindow["type"], cfg: AppWindow["cfg"]): AppWindow["cfg"] | undefined =>
    sanitizePersistedWindows([win({ id: `${type}-1`, type, cfg })])[0]?.cfg;

  it.each([folder, `C:\\work\\${card}\\app`])("keeps a chat's project path %s", (projectPath) => {
    expect(cfgOf("chat", { chatId: "chat-1", projectPath })).toMatchObject({ projectPath });
  });

  it("keeps the folders of the files window and the workbench", () => {
    expect(cfgOf("files", { root: folder, resolvedRoot: folder })).toMatchObject({
      root: folder,
      resolvedRoot: folder,
    });
    expect(
      cfgOf("coding", { repositoryPath: folder, targetBranch: "fix/1798092053840" }),
    ).toMatchObject({ repositoryPath: folder, targetBranch: "fix/1798092053840" });
  });

  it("keeps a head branch, an editor file and the files of a saved layout", () => {
    const branch = "fix/1798092053840";
    expect(cfgOf("governedPullRequest", { headBranchName: branch })).toEqual({
      headBranchName: branch,
    });
    expect(cfgOf("editor", { file: `orders/${card}.ts` })).toEqual({ file: `orders/${card}.ts` });
    const file = `orders/${card}.ts`;
    const layoutJson = JSON.stringify({
      version: 1,
      panes: [{ id: "pane-1", file, openFiles: [file] }],
    });
    expect(cfgOf("editor", { layoutJson })?.["layoutJson"]).toContain(file);
  });

  it("keeps the folder a saved editor layout is rooted in", () => {
    const layoutJson = JSON.stringify({
      schemaVersion: 2,
      root: folder,
      tree: { type: "pane", paneId: "pane-1" },
      panes: { "pane-1": { activeFile: "a.ts", openFiles: ["a.ts"], tabOrder: ["a.ts"] } },
    });
    expect(cfgOf("editor", { layoutJson })?.["layoutJson"]).toContain(folder);
  });

  // Without a chat id the placeholder stays: a dropped path would let a pending new chat be
  // created in whichever project is open.
  it("keeps the placeholder of a chat window that has no chat yet", () => {
    const cfg = { newChatRequestId: "chat-request-1", projectPath: "[REDACTED]" };
    expect(cfgOf("chat", cfg)).toEqual(cfg);
  });

  it("keeps an open editor file named after such a number", () => {
    expect(cfgOf("editor", { openFiles: [`orders/${card}.ts`] })).toEqual({
      openFiles: [`orders/${card}.ts`],
    });
  });

  it.each([
    "/srv/AKIAIOSFODNN7EXAMPLE/app",
    "/home/kim/.ssh/id_ed25519",
    "https://kim:hunter2hunter2@example.test/repo",
    "/srv/password=hunter2/app",
  ])("still redacts a credential in a project path: %s", (projectPath) => {
    expect(cfgOf("chat", { chatId: "chat-1", projectPath })?.["projectPath"]).toBe("[REDACTED]");
    expect(
      cfgOf("chat", { newChatRequestId: "chat-request-1", projectPath })?.["projectPath"],
    ).toBe("[REDACTED]");
  });

  it("still redacts a card number that is free text, not an address", () => {
    expect(cfgOf("chat", { title: card })).toEqual({ title: "[REDACTED]" });
  });

  it.each([
    "4111 1111 1111 1111",
    "card 4111 1111 1111 1111 exp 12/29",
    "https://pay.example.test/x?card=4111111111111111",
  ])("still redacts text that is not a folder, typed into a folder field: %s", (value) => {
    expect(cfgOf("files", { root: value })).toEqual({});
    expect(cfgOf("chat", { projectPath: value })).toEqual({ projectPath: "[REDACTED]" });
  });

  it("still refuses card text in a branch field and a URL in a file field", () => {
    expect(cfgOf("governedPullRequest", { headBranchName: `card ${card}` })).toEqual({});
    const url = `https://pay.example.test/x#${card}`;
    expect(cfgOf("editor", { openFiles: [url, "a.ts"] })).toEqual({ openFiles: ["a.ts"] });
  });

  it("keeps a network share with such a number", () => {
    const share = `\\\\srv\\share\\${card}`;
    expect(cfgOf("files", { root: share })).toEqual({ root: share });
  });

  // Windows saved by an earlier version: the placeholder names no folder. Without it the window
  // finds its chat by the chat id it still holds.
  it("drops a project path an earlier version replaced by the placeholder, and says so", () => {
    const report = vi.spyOn(diagnostics, "reportClientDiagnostic");
    expect(cfgOf("chat", { chatId: "chat-1", projectPath: "[REDACTED]" })).toEqual({
      chatId: "chat-1",
    });
    expect(report).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ errorKind: "validation-failed" }),
    );
  });
});

// FU-1219-66.20 — the Knowledge Pods window comes back in the view it was left in. The registered
// window runs with its real render function, and its configuration takes the real persistence path.

import { useState, type ReactNode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { LOCAL_KNOWLEDGE_OVERVIEW_REQUESTED_EVENT } from "@/app/local-knowledge/connector-drag";
import * as knowledgeApi from "@/lib/local-knowledge-api";
import { parsePersistedWindows, sanitizePersistedWindows } from "../hooks/workspace-persistence";
import type { AppWindow } from "../windows/types";
import { WIN_TYPES, type WindowRenderContext } from "../windows/WindowsRegistry";
import "./index";
// The window loads this view on first use. Loaded here, its import time never counts against the
// first test's wait.
import "@/app/local-knowledge/connector-graph";

vi.mock("next/navigation", () => ({
  useRouter: (): { readonly push: () => void } => ({ push: vi.fn() }),
  useSearchParams: (): URLSearchParams => new URLSearchParams(),
}));

const POD_ID = "3f0c9a52-7f0b-4f7e-9d5b-0d6f2f4b8a11" as KnowledgeCapsuleId;
const BACK = "Back to all Knowledge Pods";
const OPEN_POD = "Open Knowledge Pod Credit guidelines";

let saved: AppWindow;

function PodsWindow({ initial }: { readonly initial: AppWindow }): ReactNode {
  const [win, setWin] = useState(initial);
  saved = win;
  const ctx: WindowRenderContext = {
    windowId: win.id,
    mini: false,
    linkedRoot: null,
    linkedFilePath: undefined,
    linkedRoots: [],
    linkedCapsuleIds: [],
    linkedCapsuleSetIds: [],
    linkedFigmaSnapshotRunIds: [],
    linkedImageSources: [],
    activeRoot: null,
    activeBinding: null,
    updateCfg: (patch) => setWin((current) => ({ ...current, cfg: { ...current.cfg, ...patch } })),
    openWindow: vi.fn(() => null),
    focusWindow: vi.fn(),
    updateWindow: vi.fn(),
    updateWindowCfg: vi.fn(),
    openEditorFile: vi.fn(() => ({ ok: false as const, message: "" })),
  };
  return <>{WIN_TYPES.localKnowledge.render(win.cfg, ctx)}</>;
}

function openWindow(cfg: AppWindow["cfg"] = {}): void {
  const initial: AppWindow = {
    id: "localKnowledge",
    type: "localKnowledge",
    x: 0,
    y: 0,
    w: 800,
    h: 600,
    z: 1,
    max: false,
    zoom: 1,
    cfg,
  };
  render(<PodsWindow initial={initial} />);
}

/** Saves the window, drops the page and opens what the saved layout holds. */
function reload(): void {
  const stored = JSON.stringify(sanitizePersistedWindows([saved]));
  cleanup();
  const [restored] = parsePersistedWindows(stored) ?? [];
  if (restored === undefined) throw new Error("The Knowledge Pods window was not restored.");
  render(<PodsWindow initial={restored} />);
}

beforeEach(() => {
  vi.spyOn(knowledgeApi, "fetchEmbeddingMigration").mockResolvedValue({
    active: { modelId: "current" },
    activeConfigured: true,
    running: false,
    needed: false,
    pods: [],
  });
  vi.spyOn(knowledgeApi, "fetchCapsuleSets").mockResolvedValue({ capsuleSets: [] });
  vi.spyOn(knowledgeApi, "fetchCapsules").mockResolvedValue({
    capsules: [
      {
        id: POD_ID,
        displayName: "Credit guidelines",
        lifecycleState: "ready",
        sourceCount: 1,
        updatedAt: 1,
      },
    ],
  });
  // The page around the pod is under test, not the pod's content: its read stays open.
  vi.spyOn(knowledgeApi, "fetchCapsuleDetail").mockReturnValue(new Promise(() => undefined));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Knowledge Pods window after a reload", () => {
  it("reopens on the pod page it was left on", async () => {
    openWindow();
    await userEvent.click(await screen.findByRole("button", { name: OPEN_POD }));
    expect(screen.getByRole("button", { name: BACK })).toBeVisible();

    reload();

    expect(await screen.findByRole("button", { name: BACK })).toBeVisible();
    expect(knowledgeApi.fetchCapsuleDetail).toHaveBeenLastCalledWith(POD_ID);
  });

  it.each([
    ["All pods", (): Promise<void> => userEvent.click(screen.getByRole("button", { name: BACK }))],
    [
      "a request for the overview",
      (): Promise<void> =>
        act(async () => {
          window.dispatchEvent(new Event(LOCAL_KNOWLEDGE_OVERVIEW_REQUESTED_EVENT));
        }),
    ],
  ])("reopens on the list after %s", async (_name, leave) => {
    openWindow({ openPodId: POD_ID });
    expect(await screen.findByRole("button", { name: BACK })).toBeVisible();
    await leave();
    expect(await screen.findByRole("button", { name: OPEN_POD })).toBeVisible();

    reload();

    expect(await screen.findByRole("button", { name: OPEN_POD })).toBeVisible();
    expect(screen.queryByRole("button", { name: BACK })).toBeNull();
  });

  it("leads from a pod deleted meanwhile back to the list, for good", async () => {
    vi.mocked(knowledgeApi.fetchCapsuleDetail).mockRejectedValue(
      new Error("Capsule not found (NOT_FOUND)"),
    );
    openWindow({ openPodId: POD_ID });
    expect(await screen.findByText(/no longer exists/u)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "All pods" }));
    expect(await screen.findByRole("button", { name: OPEN_POD })).toBeVisible();

    reload();

    expect(await screen.findByRole("button", { name: OPEN_POD })).toBeVisible();
    expect(screen.queryByText(/no longer exists/u)).toBeNull();
  });

  it.each(["", "../secrets", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345", 7])(
    "opens the list when the saved pod reference is %j",
    async (hostile) => {
      openWindow({ openPodId: hostile });
      reload();
      expect(await screen.findByRole("button", { name: OPEN_POD })).toBeVisible();
      expect(saved.cfg).toEqual({});
    },
  );
});

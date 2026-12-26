import { act, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { workspaceApiFixture } from "../../../test-utils/workspace-api-fixture";
import { AppShellFrame } from "./AppShell";
import type { UseWorkspaceResult } from "./hooks/useWorkspace.types";
import { Workspace } from "./Workspace";

// Match Next's App Router compiler alias, using the installed framework implementation.
vi.mock("next/dynamic", async () => {
  const appDynamic = await vi.importActual<typeof import("next/dynamic")>(
    "next/dist/shared/lib/app-dynamic",
  );
  return { default: appDynamic.default };
});
vi.mock("@/lib/client-diagnostics", async (original) => ({
  ...(await original<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic: vi.fn(),
}));
function failed(): never {
  throw new TypeError("Synthetic private chunk failure40");
}
vi.mock("./WorkspaceShader", () => failed());
vi.mock("./windows/ConnectionsLayer", () => failed());
vi.mock("./useKnowledgeUseInChat", () => failed());
vi.mock("./KeikoAvatarScene", () => failed());
const words = vi.hoisted(() => ({ lost: true }));
vi.mock("./WorkspaceWords", async (original) => {
  if (words.lost) failed();
  return original<typeof import("./WorkspaceWords")>();
});

const ws: UseWorkspaceResult = {
  wins: [],
  winsById: new Map(),
  snapPrev: null,
  layoutLocked: false,
  palOpen: false,
  setPalOpen: vi.fn(),
  conns: [],
  connecting: null,
  selection: { focusedWindowId: null, selectedWindowIds: [] },
  view: { x: 0, y: 0, zoom: 1 },
  api: workspaceApiFixture({
    copySelectedWindows: vi.fn(() => ({ captured: 1, skipped: 0, overflow: 0 })),
  }),
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const settled = async (): Promise<void> => {
  await act(async () => {
    await vi.dynamicImportSettled();
  });
};

it("keeps the desktop without its optional parts and says an outcome once its words load", async () => {
  render(
    <AppShellFrame>
      <Workspace ws={ws} wsRef={createRef<HTMLDivElement>()} onNewChat={() => undefined} />
    </AppShellFrame>,
  );
  await settled();

  // The failed parts are recorded, and the desktop stands.
  const surface = screen.getByRole("main", { name: "Workspace surface" });
  expect(screen.queryByRole("alert")).toBeNull();
  const reports = vi
    .mocked(reportClientDiagnostic)
    .mock.calls.filter(([message]) => message === "Optional desktop module could not load.");
  expect(reports).toHaveLength(5);
  for (const [, evidence] of reports) {
    expect(evidence).toEqual(
      expect.objectContaining({ errorKind: "unavailable", correlationId: expect.any(String) }),
    );
  }
  expect(JSON.stringify(reports)).not.toContain("Synthetic private");

  // The live region stands without its words, and keeps an outcome past the time it is shown for.
  const status = (): HTMLElement => screen.getByTestId("workspace-clipboard-status");
  expect(status()).toBeEmptyDOMElement();
  fireEvent.keyDown(surface, { key: "c", ctrlKey: true });
  await settled();
  act(() => {
    vi.advanceTimersByTime(20_000);
  });
  expect(status()).toBeEmptyDOMElement();
  expect(status()).toHaveAttribute("data-visible", "true");

  // The next gesture asks for the words again; from then on they are shown for their time.
  words.lost = false;
  fireEvent.keyDown(surface, { key: "c", ctrlKey: true });
  await vi.waitFor(async () => {
    await settled();
    expect(status()).toHaveTextContent("1 window copied");
  });
  act(() => {
    vi.advanceTimersByTime(5_000);
  });
  expect(status()).toHaveTextContent("1 window copied");
  act(() => {
    vi.advanceTimersByTime(1_000);
  });
  expect(status()).toBeEmptyDOMElement();
});

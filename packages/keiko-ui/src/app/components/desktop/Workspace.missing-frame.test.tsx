// The page outlived an update: the server no longer ships the chunk of the window frame. The failed
// load used to reach the shell's boundary, which replaced the whole desktop.
import { createRef } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { beforeEach, expect, it, vi } from "vitest";
import * as diagnostics from "@/lib/client-diagnostics";
import { workspaceApiFixture } from "../../../test-utils/workspace-api-fixture";
import type { UseWorkspaceResult } from "./hooks/useWorkspace.types";
import { MissingWindow } from "./widgets/WindowChunkFallback";
import type { AppWindow } from "./windows/types";
import { Workspace } from "./Workspace";

vi.mock("./WorkspaceShader", () => ({ WorkspaceShader: (): null => null }));
vi.mock("./windows/WindowFrame", () => ({
  get WindowFrame(): never {
    throw Object.assign(new Error("Loading chunk 7 failed."), { name: "ChunkLoadError" });
  },
}));

const WINDOW: AppWindow = {
  id: "open",
  type: "agents",
  x: 40,
  y: 60,
  w: 320,
  h: 260,
  z: 3,
  cfg: {},
  max: false,
  zoom: 1,
  minimized: false,
};

beforeEach(() => {
  window.localStorage.setItem("keiko.locale", "en");
});

it("keeps the desktop and says in the window's own place that a reload brings it back", async () => {
  const reported = vi
    .spyOn(diagnostics, "reportClientDiagnostic")
    .mockImplementation(() => undefined);
  const ws: UseWorkspaceResult = {
    wins: [WINDOW],
    winsById: new Map([[WINDOW.id, WINDOW]]),
    snapPrev: null,
    layoutLocked: false,
    palOpen: false,
    setPalOpen: vi.fn(),
    conns: [],
    connecting: null,
    selection: { focusedWindowId: null, selectedWindowIds: [] },
    view: { x: 0, y: 0, zoom: 1 },
    api: workspaceApiFixture(),
  };
  const { container } = render(
    <Workspace ws={ws} wsRef={createRef<HTMLDivElement>()} onNewChat={() => undefined} />,
  );
  const message = await screen.findByRole("alert");
  expect(message).toHaveTextContent("Part of Keiko could not be loaded");
  expect(message).toHaveStyle({ width: "320px", transform: "translate3d(40px, 60px, 0)" });
  expect(container.querySelector(".ws-scene")).not.toBeNull();
  expect(reported).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ errorKind: "unavailable" }),
  );
  reported.mockRestore();
});

it("reloads on the one thing it offers", async () => {
  const reload = vi.fn();
  const { container } = render(<MissingWindow win={WINDOW} reload={reload} />);
  fireEvent.click(screen.getByRole("button", { name: "Reload Keiko" }));
  expect(reload).toHaveBeenCalledTimes(1);
  expect(await axe(container)).toHaveNoViolations();
});

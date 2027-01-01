// The page outlived an update: the server no longer ships the chunk of the window frame. The failed
// load used to reach the shell's boundary, which replaced the whole desktop.
import { createRef } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { beforeEach, expect, it, vi } from "vitest";
import * as diagnostics from "@/lib/client-diagnostics";
import { workspaceApiFixture } from "../../../test-utils/workspace-api-fixture";
import type { UseWorkspaceResult } from "./hooks/useWorkspace.types";
import { MissingWindow } from "./windows/MissingWindow";
import type { AppWindow } from "./windows/types";
import { Workspace } from "./Workspace";

vi.mock("./WorkspaceShader", () => ({ WorkspaceShader: (): null => null }));
vi.mock("./windows/WindowFrame", () => ({
  get WindowFrame(): never {
    throw Object.assign(new Error("Loading chunk 7 failed."), { name: "ChunkLoadError" });
  },
}));

const fetched = vi.hoisted(() => ({ message: 0 }));
vi.mock("./windows/MissingWindow", async (original) => {
  const real = await original<typeof import("./windows/MissingWindow")>();
  return {
    get MissingWindow(): typeof real.MissingWindow {
      fetched.message += 1;
      return real.MissingWindow;
    },
  };
});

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

function workspace(wins: AppWindow[]): UseWorkspaceResult {
  return {
    wins,
    winsById: new Map(wins.map((win) => [win.id, win])),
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
}

beforeEach(() => {
  window.localStorage.setItem("keiko.locale", "en");
});

it("keeps the desktop and says in the window's own place that a reload brings it back", async () => {
  const reported = vi
    .spyOn(diagnostics, "reportClientDiagnostic")
    .mockImplementation(() => undefined);
  const ws = workspace([WINDOW]);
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

it("fetches the message with the desktop, while the old build is still there", async () => {
  fetched.message = 0;
  render(
    <Workspace
      ws={workspace([])}
      wsRef={createRef<HTMLDivElement>()}
      onNewChat={() => undefined}
    />,
  );
  await vi.waitFor(() => {
    expect(fetched.message).toBe(1);
  });
});

it("names no landmark twice when two windows miss their part", async () => {
  const { container } = render(
    <>
      <MissingWindow win={WINDOW} />
      <MissingWindow win={{ ...WINDOW, id: "second" }} />
    </>,
  );
  expect(screen.queryByRole("region")).toBeNull();
  expect(await axe(container)).toHaveNoViolations();
});

it("reloads on the one thing it offers", async () => {
  const reload = vi.fn();
  const { container } = render(<MissingWindow win={WINDOW} reload={reload} />);
  fireEvent.click(screen.getByRole("button", { name: "Reload Keiko" }));
  expect(reload).toHaveBeenCalledTimes(1);
  // The report's own code went with the old build, so a button for it could only fail.
  expect(screen.getAllByRole("button")).toHaveLength(1);
  expect(await axe(container)).toHaveNoViolations();
});

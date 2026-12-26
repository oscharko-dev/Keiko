import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceUndoStackApi } from "@oscharko-dev/keiko-contracts";
import { workspaceApiFixture } from "../../../test-utils/workspace-api-fixture";
import { AppShellCommandPalette } from "./AppShellCommandPalette";

// MemoriaViva is hidden from the interface (#4846); the memory switch is proven as if it were offered.
vi.mock("./windows/interfaceOffer", async (original) => ({
  ...(await original<typeof import("./windows/interfaceOffer")>()),
  isWindowTypeOffered: (): boolean => true,
}));

const UNDO: WorkspaceUndoStackApi = {
  canUndo: false,
  canRedo: false,
  undoLabel: null,
  redoLabel: null,
  push: vi.fn(),
  undo: vi.fn(),
  redo: vi.fn(),
  clear: vi.fn(),
};

function showPalette(memoryAllowed: boolean): void {
  render(
    <AppShellCommandPalette
      api={workspaceApiFixture()}
      toggleTool={vi.fn()}
      openPalettePick={vi.fn()}
      theme="dark"
      toggleTheme={vi.fn()}
      undoStack={UNDO}
      memoryAllowed={memoryAllowed}
      editorHost={null}
      shortcutLabels={new Map()}
      opener={null}
      onClose={vi.fn()}
    />,
  );
}

describe("AppShellCommandPalette", () => {
  it("lists MemoriaViva while memory is allowed", () => {
    showPalette(true);
    expect(screen.getByText(/^Open Settings/u)).toBeInTheDocument();
    expect(screen.getByText(/^Open MemoriaViva/u)).toBeInTheDocument();
  });

  it("leaves MemoriaViva out while memory is not allowed", () => {
    showPalette(false);
    expect(screen.getByText(/^Open Settings/u)).toBeInTheDocument();
    expect(screen.queryByText(/^Open MemoriaViva/u)).not.toBeInTheDocument();
  });
});

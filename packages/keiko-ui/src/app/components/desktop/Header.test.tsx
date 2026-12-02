// uiux-fix F013 — header chrome behavior (C023/C059/C157/C291/C399):
// the window buttons are wired to the workspace API instead of being dead
// controls, the tab strip no longer advertises a non-existent tab model,
// and the project tab exposes its full name via title once truncated.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { I18N_STORAGE_KEY, I18nProvider } from "@/lib/i18n";
import { Header, type HeaderWorkspaceZoom } from "./Header";

type HeaderProps = Parameters<typeof Header>[0];
type ZoomControls = HeaderWorkspaceZoom & {
  onZoomTo: Mock<(zoom: number) => void>;
  onFit: Mock<() => void>;
  onReset: Mock<() => void>;
};

function zoomControls(zoom = 1, canFit = true): ZoomControls {
  return {
    zoom,
    canFit,
    onZoomTo: vi.fn<(zoom: number) => void>(),
    onFit: vi.fn<() => void>(),
    onReset: vi.fn<() => void>(),
  };
}

function renderHeader(overrides: Partial<HeaderProps> = {}): HeaderProps {
  const props = {
    workspaceZoom: zoomControls(),
    layoutLocked: false,
    onToggleLayoutLock: vi.fn(),
    onTileAll: vi.fn(),
    onSplitFront: vi.fn(),
    onCascade: vi.fn(),
    ...overrides,
  };
  render(<Header {...props} />);
  return props;
}

afterEach(() => {
  window.localStorage.clear();
});

describe("Header window controls (C023)", () => {
  it("does not expose the Expand window control", () => {
    renderHeader();
    expect(screen.queryByRole("button", { name: "Expand window" })).not.toBeInTheDocument();
  });

  it("does not expose the Restore window control", () => {
    renderHeader();
    expect(screen.queryByRole("button", { name: "Restore window" })).not.toBeInTheDocument();
  });

  it("no longer announces a 'Minimize window' action (no minimize state exists)", () => {
    renderHeader();
    expect(screen.queryByRole("button", { name: "Minimize window" })).toBeNull();
  });
});

describe("Header workspace zoom (owner decision 2026-11-30)", () => {
  it("sits left of the layout tools and steps, fits and resets the workspace zoom", () => {
    const workspaceZoom = zoomControls(1);
    renderHeader({ workspaceZoom });
    const names = screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"));
    expect(names.slice(0, 5)).toEqual([
      "Zoom out",
      "Fit workspace to windows",
      "100% - reset",
      "Zoom in",
      "Lock layout",
    ]);
    expect(screen.getByRole("group", { name: "Workspace zoom" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(workspaceZoom.onZoomTo).toHaveBeenLastCalledWith(1.2);
    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    expect(workspaceZoom.onZoomTo).toHaveBeenLastCalledWith(0.8);
    fireEvent.click(screen.getByRole("button", { name: "Fit workspace to windows" }));
    expect(workspaceZoom.onFit).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "100% - reset" }));
    expect(workspaceZoom.onReset).toHaveBeenCalledOnce();
  });

  it("snaps a step across 100% onto 100% and shows the rounded percentage", () => {
    const workspaceZoom = zoomControls(0.9);
    renderHeader({ workspaceZoom });
    expect(screen.getByRole("button", { name: "90% - reset" })).toHaveTextContent("90%");
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(workspaceZoom.onZoomTo).toHaveBeenLastCalledWith(1);
  });

  it("disables each zoom action at its limit, fit without windows, and all of them while locked", () => {
    renderHeader({ workspaceZoom: zoomControls(2.5, false) });
    expect(screen.getByRole("button", { name: "Zoom in" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Zoom out" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Fit workspace to windows" })).toBeDisabled();
    cleanup();
    renderHeader({ workspaceZoom: zoomControls(0.3) });
    expect(screen.getByRole("button", { name: "Zoom out" })).toBeDisabled();
    cleanup();
    renderHeader({ layoutLocked: true });
    for (const name of ["Zoom out", "Fit workspace to windows", "100% - reset", "Zoom in"]) {
      expect(screen.getByRole("button", { name })).toBeDisabled();
    }
  });
});

describe("Header release controls", () => {
  it("exposes a reversible layout lock and disables arrangement commands while locked", () => {
    const props = renderHeader({ layoutLocked: true });
    const lock = screen.getByRole("button", { name: "Lock layout" });
    expect(lock).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(lock);
    expect(props.onToggleLayoutLock).toHaveBeenCalledOnce();
    for (const name of ["Tile all windows", "Split front windows", "Cascade windows"]) {
      expect(screen.getByRole("button", { name })).toBeDisabled();
    }
  });

  it("exposes layout controls without the retired quick-access search", () => {
    renderHeader();
    expect(screen.queryByRole("button", { name: "New window" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open quick access" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button")).toHaveLength(8);
  });
});

describe("Header context control", () => {
  it("keeps repository controls on their owning surfaces", () => {
    renderHeader();
    expect(document.querySelector(".hd-context")).toBeNull();
  });
});

describe("Header editor selector", () => {
  it("does not expose the Preferred editor control in the header", () => {
    renderHeader();
    expect(screen.queryByRole("button", { name: /Preferred editor/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/Editor:/)).not.toBeInTheDocument();
  });
});

describe("Header agent mode switch", () => {
  it("does not expose the Agent mode switch in the header", () => {
    renderHeader();
    expect(screen.queryByRole("group", { name: "Agent mode" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "You" })).not.toBeInTheDocument();
  });
});

describe("Header connection status", () => {
  it("does not expose the shell connection status pill in the header", () => {
    renderHeader();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByText("Connected")).not.toBeInTheDocument();
    expect(document.querySelector(".tb-status")).toBeNull();
  });
});

describe("Header split action wording (F039 C401)", () => {
  it("uses 'Split front windows' for tooltip and aria-label", () => {
    renderHeader();
    const btn = screen.getByRole("button", { name: "Split front windows" });
    expect(btn.getAttribute("data-tip")).toBe("Split front windows");
  });

  it("localizes header window-control labels when German is selected", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    render(
      <I18nProvider>
        <Header
          workspaceZoom={zoomControls()}
          layoutLocked={false}
          onToggleLayoutLock={vi.fn()}
          onTileAll={vi.fn()}
          onSplitFront={vi.fn()}
          onCascade={vi.fn()}
        />
      </I18nProvider>,
    );

    expect(await screen.findByRole("button", { name: "Vordere Fenster teilen" })).toHaveAttribute(
      "data-tip",
      "Vordere Fenster teilen",
    );
  });
});

describe("Header tab strip", () => {
  it("renders no dead 'New tab' button (no tab model exists)", () => {
    renderHeader();
    expect(screen.queryByRole("button", { name: "New tab" })).toBeNull();
  });

  it("does not expose the project tab in the header", () => {
    renderHeader();
    expect(document.querySelector(".tb-tabs")).toBeNull();
  });
});

describe("Header brand (C399)", () => {
  it("keeps the logo decorative next to the visible wordmark (no 'Keiko Keiko')", () => {
    const { container } = render(
      <Header
        workspaceZoom={zoomControls()}
        layoutLocked={false}
        onToggleLayoutLock={vi.fn()}
        onTileAll={vi.fn()}
        onSplitFront={vi.fn()}
        onCascade={vi.fn()}
      />,
    );
    const logo = container.querySelector(".hd-logo");
    expect(logo?.getAttribute("alt")).toBe("");
  });
});

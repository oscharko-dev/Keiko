import { useRef, type ReactNode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  KEIKO_AVATAR_SCENE_IMAGES,
  KeikoAvatarScene,
  WorkspaceEmptyScene,
} from "./KeikoAvatarScene";
import styles from "./KeikoAvatarScene.module.css";

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
}

function WorkspaceHarness({ onNewChat }: { readonly onNewChat: () => void }): ReactNode {
  const gridRef = useRef<HTMLDivElement>(null);
  return (
    <div>
      <div ref={gridRef} data-testid="grid" className={styles.cmpSceneBackdrop} />
      <WorkspaceEmptyScene onNewChat={onNewChat} backdropRef={gridRef} />
    </div>
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("KeikoAvatarScene", () => {
  it("shows the workspace scene as a decorative picture with a 2x source", () => {
    const { container } = render(<WorkspaceEmptyScene onNewChat={vi.fn()} />);

    const image = container.querySelector("img");
    expect(image).not.toBeNull();
    expect(image?.getAttribute("alt")).toBe("");
    expect(image?.getAttribute("src")).toBe(KEIKO_AVATAR_SCENE_IMAGES.workspace.src);
    expect(image?.getAttribute("srcset")).toContain("@2x.png 2x");
    expect(image?.getAttribute("width")).toBe("320");
    expect(image?.getAttribute("height")).toBe("240");
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("starts a new chat from a named button that carries the empty-state description", () => {
    const onNewChat = vi.fn();
    render(<WorkspaceEmptyScene onNewChat={onNewChat} />);

    const button = screen.getByRole("button", { name: "Start a new chat" });
    expect(button).toHaveAccessibleDescription("Empty workspace. Open a window to start working.");
    // The picture stands alone: the only text is the button's visually hidden description.
    const scene = button.closest("[data-avatar-scene='workspace']");
    expect(scene?.querySelectorAll("p, h1, h2, h3")).toHaveLength(0);
    expect(scene?.textContent).toBe("Empty workspace. Open a window to start working.");
    expect(scene?.querySelector(".visually-hidden")?.textContent).toBe(scene?.textContent);

    fireEvent.click(button);
    expect(onNewChat).toHaveBeenCalledTimes(1);
  });

  it("renders the workbench scene without any control or announced content", () => {
    const { container } = render(<KeikoAvatarScene scene="workbench" />);

    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("img")).toBeNull();
    const image = container.querySelector("img");
    expect(image?.getAttribute("alt")).toBe("");
    expect(image?.getAttribute("src")).toBe(KEIKO_AVATAR_SCENE_IMAGES.workbench.src);
    expect(container.querySelector("[data-avatar-scene='workbench']")).not.toBeNull();
  });

  it("passes axe in both scenes", async () => {
    const { container } = render(
      <main>
        <WorkspaceEmptyScene onNewChat={vi.fn()} />
        <KeikoAvatarScene scene="workbench" />
      </main>,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe("useSceneBackdropFade", () => {
  it("couples the backdrop fade to the scene's measured centre and half-size", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.dataset.testid === "grid" ? rect(100, 50, 1200, 800) : rect(540, 300, 320, 300);
    });

    render(<WorkspaceHarness onNewChat={vi.fn()} />);

    const grid = screen.getByTestId("grid");
    expect(grid.style.getPropertyValue("--scene-fade-x")).toBe("600.0px");
    expect(grid.style.getPropertyValue("--scene-fade-y")).toBe("400.0px");
    expect(grid.style.getPropertyValue("--scene-fade-rx")).toBe("160.0px");
    expect(grid.style.getPropertyValue("--scene-fade-ry")).toBe("150.0px");
  });

  it("follows the scene when either box resizes and releases the backdrop on unmount", () => {
    const callbacks: Array<() => void> = [];
    const disconnect = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          callbacks.push(callback);
        }
        observe(): void {}
        disconnect(): void {
          disconnect();
        }
      },
    );
    let sceneWidth = 320;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.dataset.testid === "grid" ? rect(0, 0, 800, 600) : rect(0, 0, sceneWidth, 300);
    });

    const { unmount } = render(<WorkspaceHarness onNewChat={vi.fn()} />);
    const grid = screen.getByTestId("grid");
    expect(grid.style.getPropertyValue("--scene-fade-rx")).toBe("160.0px");

    sceneWidth = 200;
    callbacks.forEach((callback) => {
      callback();
    });
    expect(grid.style.getPropertyValue("--scene-fade-rx")).toBe("100.0px");

    unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it("removes the coupling when the scene leaves so the grid shows in full", () => {
    function Toggle({ show }: { readonly show: boolean }): ReactNode {
      const gridRef = useRef<HTMLDivElement>(null);
      return (
        <div>
          <div ref={gridRef} data-testid="grid" />
          {show ? <WorkspaceEmptyScene onNewChat={vi.fn()} backdropRef={gridRef} /> : null}
        </div>
      );
    }
    const { rerender } = render(<Toggle show />);
    const grid = screen.getByTestId("grid");
    expect(grid.style.getPropertyValue("--scene-fade-x")).not.toBe("");

    rerender(<Toggle show={false} />);
    expect(grid.style.getPropertyValue("--scene-fade-x")).toBe("");
    expect(grid.style.getPropertyValue("--scene-fade-ry")).toBe("");
  });
});

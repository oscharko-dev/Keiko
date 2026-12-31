import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { ComposerBar, useComposerControl, type ComposerControl } from "./ComposerBar";
import { openComposerMenu } from "./_composerMenuTestSupport";

let rowWidth = 0;

function Control(control: ComposerControl): ReactNode {
  const { reduced } = useComposerControl(control);
  if (reduced && control.shortWidth === undefined) return null;
  return control.width === 0 ? null : (
    <button type="button">{reduced ? `${control.id} short` : `${control.id} in row`}</button>
  );
}

type Menu = NonNullable<ComposerControl["menu"]>;

function menu(label: string, more: Partial<Menu> = {}): Menu {
  return { label, icon: null, onSelect: vi.fn(), ...more };
}

describe("ComposerBar", () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => rowWidth);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("keeps everything in a wide row and lists only what always lives behind the plus", () => {
    rowWidth = 900;
    render(
      <ComposerBar actions={2}>
        <Control id="attach" width={0} always menu={menu("Attach")} />
        <Control id="pause" width={34} menu={menu("Pause")} />
      </ComposerBar>,
    );
    expect(screen.getByRole("button", { name: "pause in row" })).toBeVisible();
    const entries = openComposerMenu().getAllByRole("button");
    expect(entries.map((entry: HTMLElement) => entry.textContent)).toEqual(["Attach"]);
  });

  it("moves what no longer fits behind the plus, where it still works", async () => {
    const user = userEvent.setup();
    rowWidth = 120;
    const pause = menu("Pause");
    render(
      <ComposerBar actions={2}>
        <Control id="pause" width={34} menu={pause} />
        <Control id="model" width={140} shortWidth={34} />
      </ComposerBar>,
    );
    expect(screen.queryByRole("button", { name: "pause in row" })).toBeNull();
    expect(screen.getByRole("button", { name: "model short" })).toBeVisible();
    await user.click(openComposerMenu().getByRole("button", { name: "Pause" }));
    expect(pause.onSelect).toHaveBeenCalledOnce();
    expect(screen.queryByRole("region", { name: "Add and more" })).toBeNull();
    expect(screen.getByRole("button", { name: "Add and more" })).toHaveFocus();
  });

  it("says on the plus what is on behind it, and only while the row does not show it", () => {
    const connectors = (
      <Control
        id="connectors"
        width={48}
        always
        menu={menu("Connectors", { detail: "2", active: true })}
      />
    );
    rowWidth = 900;
    const { unmount } = render(<ComposerBar actions={1}>{connectors}</ComposerBar>);
    expect(screen.getByRole("button", { name: "Add and more" })).toBeVisible();
    unmount();
    rowWidth = 80;
    render(<ComposerBar actions={1}>{connectors}</ComposerBar>);
    expect(
      screen.getByRole("button", { name: "Add and more. Active: Connectors: 2" }),
    ).toBeVisible();
  });

  it("never moves a control that is in use", () => {
    rowWidth = 80;
    render(
      <ComposerBar actions={1}>
        <Control id="dictation" width={34} pinned menu={menu("Dictate")} />
        <Control id="attach" width={0} always menu={menu("Attach")} />
      </ComposerBar>,
    );
    expect(screen.getByRole("button", { name: "dictation in row" })).toBeVisible();
  });

  it("shows a reading as text, closes on Escape and is accessible", async () => {
    const user = userEvent.setup();
    rowWidth = 80;
    render(
      <ComposerBar actions={1}>
        <Control
          id="speed"
          width={34}
          menu={{ label: "Model speed", icon: null, detail: "42 tokens/s" }}
        />
      </ComposerBar>,
    );
    const opened = openComposerMenu();
    expect(opened.queryByRole("button")).toBeNull();
    expect(opened.getByText("42 tokens/s")).toBeVisible();
    expect(
      await axe(document.body, { rules: { region: { enabled: false } } }),
    ).toHaveNoViolations();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("region", { name: "Add and more" })).toBeNull();
  });

  it("walks the menu with the arrow keys, past what is locked and round its ends", async () => {
    const user = userEvent.setup();
    rowWidth = 900;
    render(
      <ComposerBar actions={1}>
        <Control id="attach" width={0} always menu={menu("Attach")} />
        <Control id="queue" width={0} always menu={menu("Queue", { disabled: true })} />
        <Control id="connectors" width={0} always menu={menu("Connectors")} />
      </ComposerBar>,
    );
    screen.getByRole("button", { name: "Add and more" }).focus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("button", { name: "Add and more" })).toHaveFocus();
    await user.keyboard("{Enter}{ArrowDown}");
    expect(screen.getByRole("button", { name: "Attach" })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("button", { name: "Connectors" })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("button", { name: "Attach" })).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(screen.getByRole("button", { name: "Connectors" })).toHaveFocus();
  });

  it("shows no plus where nothing stands behind it", () => {
    rowWidth = 900;
    render(<ComposerBar actions={1}>{null}</ComposerBar>);
    expect(screen.queryByRole("button")).toBeNull();
  });
});

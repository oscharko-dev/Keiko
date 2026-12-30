import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ConnectDialog } from "./ConnectDialog";

afterEach(() => {
  cleanup();
});

describe("ConnectDialog initial focus", () => {
  it("moves focus from the opener into the first field on open", () => {
    const view = render(<button type="button">Connect</button>);
    const opener = screen.getByRole("button", { name: "Connect" });
    opener.focus();
    expect(opener).toHaveFocus();
    view.rerender(
      <>
        <button type="button">Connect</button>
        <ConnectDialog mark={null} title="Connect" onClose={() => undefined}>
          <input aria-label="Name" />
          <input aria-label="Address" />
        </ConnectDialog>
      </>,
    );
    expect(opener).toBeInTheDocument();
    expect(screen.getByLabelText("Name")).toHaveFocus();
  });

  it("starts the keyboard in the first field", () => {
    render(
      <ConnectDialog mark={null} title="Connect" onClose={() => undefined}>
        <input aria-label="Name" />
        <input aria-label="Address" />
      </ConnectDialog>,
    );
    expect(screen.getByLabelText("Name")).toHaveFocus();
  });

  it("keeps a focus that already moved into the dialog before the mount effect ran", () => {
    // `autoFocus` focuses during the commit, before passive effects: the same window in which a
    // person (or a test) who already reached a field and pressed Tab would lose the place.
    render(
      <ConnectDialog mark={null} title="Connect" onClose={() => undefined}>
        <input aria-label="Name" />
        {/* eslint-disable-next-line jsx-a11y/no-autofocus -- reproduces an earlier focus. */}
        <input aria-label="Address" autoFocus />
      </ConnectDialog>,
    );
    expect(screen.getByLabelText("Address")).toHaveFocus();
  });
});

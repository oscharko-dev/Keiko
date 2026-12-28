// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ConfirmDialog } from "./ConfirmDialog";

describe("ConfirmDialog actions", () => {
  it.each(["primary", "danger"] as const)(
    "aligns Cancel and %s actions with visible frames",
    (tone) => {
      render(
        <ConfirmDialog
          title="Push this branch?"
          body="Others can see this work on the server."
          cancelLabel="Cancel"
          confirmLabel="Confirm"
          tone={tone}
          onCancel={(): void => undefined}
          onConfirm={(): void => undefined}
        />,
      );

      const cancel = screen.getByRole("button", { name: "Cancel" });
      const confirmButton = screen.getByRole("button", { name: "Confirm" });
      expect(confirmButton.style.height).toBe(cancel.style.height);
      expect(confirmButton.style.padding).toBe(cancel.style.padding);
      expect(confirmButton.style.borderStyle).toBe("solid");
      expect(confirmButton.style.borderWidth).toBe(cancel.style.borderWidth);
      if (tone === "primary") expect(confirmButton.style.borderColor).toBe("transparent");
    },
  );
});

describe("ConfirmDialog in a small window", () => {
  // jsdom lays nothing out: these are the three declarations that keep the actions reachable at
  // 320 x 256 (400 % zoom).
  it("scrolls its panel and wraps its actions rather than cutting them off", () => {
    render(
      <ConfirmDialog
        title="Create a Git repository?"
        body="A new repository is created in this folder."
        cancelLabel="Cancel"
        confirmLabel="Create Git repository"
        onCancel={(): void => undefined}
        onConfirm={(): void => undefined}
      />,
    );
    const actions = screen.getByRole("button", { name: "Cancel" }).parentElement;
    expect(actions).toHaveStyle({ flexWrap: "wrap" });
    const panel = actions?.parentElement;
    expect(panel?.style.maxHeight).toContain("100vh");
    expect(panel?.style.maxHeight).toContain("32px");
    expect(panel?.style.overflowY).toBe("auto");
  });
});

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";

import { SetupHint } from "./SetupHint";

describe("SetupHint (#4848)", () => {
  it("says the step as a polite status, never an alert, with keyboard-reachable actions", async () => {
    const primary = vi.fn();
    const secondary = vi.fn();
    const { container } = render(
      <main>
        <SetupHint
          id="hint-text"
          mark="model"
          title="Activate a model to get started"
          body="Your models are set up."
          actions={[
            { label: "Activate a model", onSelect: primary, primary: true },
            { label: "Choose a repository", onSelect: secondary },
          ]}
        />
      </main>,
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("id", "hint-text");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toHaveTextContent("Activate a model to get started");
    expect(status).toHaveTextContent("Your models are set up.");
    // The actions sit beside the status, so the live region announces the sentence only.
    expect(within(status).queryByRole("button")).toBeNull();
    const user = userEvent.setup();
    await user.tab();
    expect(screen.getByRole("button", { name: "Activate a model" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(primary).toHaveBeenCalledOnce();
    await user.tab();
    await user.keyboard("{Enter}");
    expect(secondary).toHaveBeenCalledOnce();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("renders no action row without actions", () => {
    render(
      <SetupHint
        mark="repository"
        title="Choose where Keiko works"
        body="Pick one."
        actions={[]}
      />,
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByTestId("setup-hint")).toHaveTextContent("Choose where Keiko works");
  });
});

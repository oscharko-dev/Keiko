import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import { AnnouncerProvider } from "./context/AnnouncerContext";
import { SetupHint } from "./SetupHint";

describe("SetupHint (#4848)", () => {
  it("keeps keyboard focus on the same step across a translation change", () => {
    const hint = (label: string): ReactNode => (
      <SetupHint
        mark="model"
        title="Choose a model"
        body="Open the settings."
        actions={[{ label, onSelect: vi.fn(), primary: true }]}
      />
    );
    const { rerender } = render(hint("Choose a model"));
    screen.getByRole("button").focus();
    rerender(hint("Modell wählen"));
    expect(screen.getByRole("button", { name: "Modell wählen" })).toHaveFocus();
  });
  it("announces the step through the live region that was there before it (FU-1218-28.2)", () => {
    const hint = (title: string): ReactNode => (
      <SetupHint mark="model" title={title} body="Your models are set up." actions={[]} />
    );
    const { rerender } = render(<AnnouncerProvider>{null}</AnnouncerProvider>);
    const region = screen.getByTestId("app-announcer-polite");
    expect(region).toBeEmptyDOMElement();
    rerender(<AnnouncerProvider>{hint("Activate a model")}</AnnouncerProvider>);
    expect(region).toHaveTextContent("Activate a model. Your models are set up.");
    rerender(<AnnouncerProvider>{hint("Choose a model")}</AnnouncerProvider>);
    expect(region).toHaveTextContent("Choose a model. Your models are set up.");
    // The hint is no second live region, so nothing is read twice.
    expect(within(screen.getByTestId("setup-hint")).queryByRole("status")).toBeNull();
    expect(screen.getByTestId("app-announcer-assertive")).toBeEmptyDOMElement();
  });

  it("shows the step as text, never an alert, with keyboard-reachable actions", async () => {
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
    const text = container.querySelector<HTMLElement>("#hint-text");
    expect(text).toHaveTextContent("Activate a model to get started");
    expect(text).toHaveTextContent("Your models are set up.");
    // A control described by this id is described by the sentence, not by the action labels.
    expect(within(text as HTMLElement).queryByRole("button")).toBeNull();
    const user = userEvent.setup();
    await user.tab();
    const action = screen.getByRole("button", { name: "Activate a model" });
    expect(action).toHaveAttribute("data-variant", "primary");
    expect(action).toHaveFocus();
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

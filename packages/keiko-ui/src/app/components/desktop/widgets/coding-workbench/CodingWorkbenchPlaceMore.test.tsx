import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import KeikoSelect from "../../KeikoSelect";
import { PlaceMore } from "./CodingWorkbenchPlaceMore";

const onChoose = vi.fn();

function More({
  chosen,
  onOpenGit,
}: {
  readonly chosen?: string;
  readonly onOpenGit?: () => void;
}): React.ReactElement {
  return (
    <PlaceMore chosen={chosen} onOpenGit={onOpenGit}>
      <KeikoSelect
        ariaLabel="Choose coding branch"
        value="main"
        sections={[
          {
            options: [
              { value: "main", label: "main" },
              { value: "release", label: "release" },
            ],
          },
        ]}
        onValueChange={onChoose}
      />
    </PlaceMore>
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("the strip's …", () => {
  it("keeps its panel open while a choice is made from the list it holds", async () => {
    const user = userEvent.setup();
    render(<More />);
    const more = screen.getByRole("button", { name: "More" });
    await user.click(more);
    const panel = screen.getByRole("region", { name: "Branch" });
    await user.click(within(panel).getByRole("combobox", { name: "Choose coding branch" }));
    await user.click(screen.getByRole("option", { name: "release" }));
    expect(onChoose).toHaveBeenCalledExactlyOnceWith("release");
    expect(panel).toBeInTheDocument();
  });

  it("closes the list and then the panel with Escape, and returns the focus", async () => {
    const user = userEvent.setup();
    render(<More />);
    const more = screen.getByRole("button", { name: "More" });
    await user.click(more);
    await user.click(screen.getByRole("combobox", { name: "Choose coding branch" }));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("region", { name: "Branch" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("region", { name: "Branch" })).toBeNull();
    expect(more).toHaveFocus();
  });

  it("names a chosen branch and offers the Git window while a task fixes the place", async () => {
    const user = userEvent.setup();
    const openGit = vi.fn();
    const view = render(<More chosen="release" onOpenGit={openGit} />);
    await user.click(screen.getByRole("button", { name: "More. Branch: release" }));
    await user.click(screen.getByRole("button", { name: "Open Git" }));
    expect(openGit).toHaveBeenCalledOnce();
    expect(await axe(view.baseElement)).toHaveNoViolations();
  });
});

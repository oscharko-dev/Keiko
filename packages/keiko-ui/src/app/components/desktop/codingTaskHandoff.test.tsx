import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { CodingTaskHandoffProvider, StartCodingTaskButton } from "./codingTaskHandoff";

afterEach(() => {
  cleanup();
});

const LABEL = "Start a coding task from this answer";

describe("StartCodingTaskButton", () => {
  it("hands the answer to the Coding Workbench when activated", () => {
    const start = vi.fn<(text: string) => void>();
    render(
      <CodingTaskHandoffProvider value={start}>
        <StartCodingTaskButton text="Rename the helper" label={LABEL} />
      </CodingTaskHandoffProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: LABEL }));
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith("Rename the helper");
  });

  it("is accessible", async () => {
    const { container } = render(
      <CodingTaskHandoffProvider value={vi.fn()}>
        <StartCodingTaskButton text="Rename the helper" label={LABEL} />
      </CodingTaskHandoffProvider>,
    );
    expect(await axe(container)).toHaveNoViolations();
  });

  it("renders nothing where no Workbench can be opened", () => {
    render(<StartCodingTaskButton text="Rename the helper" label={LABEL} />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("renders nothing for an empty answer", () => {
    render(
      <CodingTaskHandoffProvider value={vi.fn()}>
        <StartCodingTaskButton text={"  \n "} label={LABEL} />
      </CodingTaskHandoffProvider>,
    );
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});

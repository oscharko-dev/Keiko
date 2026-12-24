import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { FirstRunGatewaySetup } from "./FirstRunGatewaySetup";

function Dialog({
  onAwaitingContinue,
}: {
  readonly onAwaitingContinue?: (() => void) | undefined;
}): ReactNode {
  return (
    <button type="button" onClick={onAwaitingContinue}>
      findings
    </button>
  );
}

describe("FirstRunGatewaySetup", () => {
  it("leaves once a clean setup made the models available", () => {
    const { rerender } = render(<FirstRunGatewaySetup needed Dialog={Dialog} />);
    rerender(<FirstRunGatewaySetup needed={false} Dialog={Dialog} />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("stays while a result with findings waits to be read", async () => {
    // keiko-lab #37: the catalog refresh unmounted the dialog, findings and all.
    const { rerender } = render(<FirstRunGatewaySetup needed Dialog={Dialog} />);
    await userEvent.click(screen.getByRole("button"));
    rerender(<FirstRunGatewaySetup needed={false} Dialog={Dialog} />);
    expect(screen.getByRole("button", { name: "findings" })).toBeInTheDocument();
  });
});

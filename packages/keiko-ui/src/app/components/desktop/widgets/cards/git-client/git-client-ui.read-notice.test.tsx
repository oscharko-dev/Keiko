import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { GitReadNotice } from "./git-client-ui";

describe("GitReadNotice", () => {
  // design-system/messages.html: only a failure interrupts a screen reader.
  it.each([
    ["a failed read", {}, "alert"],
    ["a read that is only not allowed", { note: "Open the task in the Workbench." }, "status"],
    ["a read that ran out of time", { timedOut: true }, "status"],
  ] as const)("announces %s as %s", (_case, over, role) => {
    render(
      <GitReadNotice
        read="gitHistory"
        message="No history"
        timedOut={false}
        busy={false}
        onRetry={vi.fn()}
        {...over}
      />,
    );
    expect(screen.getByRole(role)).toBeInTheDocument();
    expect(screen.queryByRole(role === "alert" ? "status" : "alert")).not.toBeInTheDocument();
  });
});

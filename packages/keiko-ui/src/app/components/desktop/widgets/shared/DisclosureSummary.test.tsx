import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { DisclosureSummary } from "./DisclosureSummary";
import styles from "./DisclosureSummary.module.css";

describe("DisclosureSummary", () => {
  it("opens its details and carries the shared chevron instead of the browser's triangle", async () => {
    const { container } = render(
      <details>
        <DisclosureSummary>Advanced settings</DisclosureSummary>
        <p>Inside</p>
      </details>,
    );
    const summary = screen.getByText("Advanced settings");
    expect(summary).toHaveClass(styles.cmpSummary ?? "");
    expect(summary.querySelector("[aria-hidden='true'] > svg")).not.toBeNull();
    expect(summary).toHaveTextContent(/^Advanced settings$/u);
    await userEvent.click(summary);
    expect(container.querySelector("details")).toHaveAttribute("open");
  });
});

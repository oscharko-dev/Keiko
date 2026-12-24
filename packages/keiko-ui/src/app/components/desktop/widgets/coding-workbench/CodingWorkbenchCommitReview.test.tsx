import { render, screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { CodingWorkbenchCommitReview } from "./CodingWorkbenchCommitReview";
import { translateCodingWorkbench, type CodingWorkbenchTranslate } from "./coding-workbench-i18n";

type Commit = NonNullable<Parameters<typeof CodingWorkbenchCommitReview>[0]["commit"]>;

const t: CodingWorkbenchTranslate = (key, values) => translateCodingWorkbench("en", key, values);

function commit(coveredChecks?: Commit["result"]["coveredChecks"]): Commit {
  return {
    message: "feat: x",
    result: { ...(coveredChecks === undefined ? {} : { coveredChecks }) },
  } as unknown as Commit;
}

describe("the commit a person approves (FU-1221-37.1)", () => {
  it("names each check it covers with its package", async () => {
    const { container } = render(
      <CodingWorkbenchCommitReview
        commit={commit([
          { kind: "test", packageDir: "packages/web" },
          { kind: "test", packageDir: "." },
          { kind: "lint", packageDir: "packages/api" },
        ])}
        t={t}
      />,
    );
    const list = screen.getByRole("region", { name: "Checks that passed on this staged change" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["Tests (packages/web)", "Tests (project root)", "Lint (packages/api)"]);
    expect((await axe(container)).violations).toEqual([]);
  });

  it("says nothing about checks when none is recorded", () => {
    render(<CodingWorkbenchCommitReview commit={commit()} t={t} />);
    expect(
      screen.queryByRole("region", { name: "Checks that passed on this staged change" }),
    ).not.toBeInTheDocument();
  });
});

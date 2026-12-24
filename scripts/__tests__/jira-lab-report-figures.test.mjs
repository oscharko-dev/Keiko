import { describe, expect, it } from "vitest";

import { checker } from "../testing/jira-chat-lab/report-figures.mjs";

describe("the figure check of the Jira report lab", () => {
  it("fails a figure that only reads the same once written as JSON", () => {
    const checks = [];
    const check = checker(checks);
    // Days divided by missing hours per day, against a report without the figure.
    check("open person days", Math.round(8 / undefined), null);
    check("open person days over zero", 8 / 0, null);
    check("same figure", { open: 1.5 }, { open: 1.5 });
    expect(checks.map(({ passed }) => passed)).toEqual([false, false, true]);
  });
});

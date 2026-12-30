import { beforeEach, describe, expect, it, vi } from "vitest";

import { dispatchQualification } from "../testing/jira-chat-lab/api-qualification-runtime.mjs";
import {
  assigneeChecks,
  checker,
  epicChecks,
  report,
} from "../testing/jira-chat-lab/report-figures.mjs";

vi.mock("../testing/jira-chat-lab/api-qualification-runtime.mjs", () => ({
  dispatchQualification: vi.fn(),
}));

const answer = (data) => ({ dispatch: { result: { data } } });
const failed = (checks) => checks.filter(({ passed }) => !passed);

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

describe("the report of the Jira report lab", () => {
  beforeEach(() => {
    vi.mocked(dispatchQualification).mockReset();
  });

  it("continues an answer that is still reading and carries no report yet", async () => {
    vi.mocked(dispatchQualification)
      .mockResolvedValueOnce(answer({ status: "reading", reportId: "r1" }))
      .mockResolvedValueOnce(answer({ status: "complete", reportId: "r1", report: {} }));
    await expect(report({}, "chat", { projectKey: "RPTA" })).resolves.toMatchObject({ calls: 2 });
    expect(vi.mocked(dispatchQualification).mock.calls[1][3]).toEqual({ reportId: "r1" });
  });

  it("rejects a reading response without a continuation id even if it has a report", async () => {
    vi.mocked(dispatchQualification)
      .mockResolvedValueOnce(answer({ status: "reading", report: {} }))
      .mockResolvedValueOnce(answer({ status: "complete", report: {} }));
    await expect(report({}, "chat", { projectKey: "RPTA" })).rejects.toThrow("did not answer");
    expect(dispatchQualification).toHaveBeenCalledTimes(1);
  });

  it("fails a finished answer without a report", async () => {
    vi.mocked(dispatchQualification).mockResolvedValueOnce(answer({ status: "complete" }));
    await expect(report({}, "chat", { projectKey: "RPTA" })).rejects.toThrow("did not answer");
  });
});

describe("the listed rows of the Jira report lab", () => {
  const row = { name: "A", open: 1, estimate: 3600, unestimated: 0 };
  const expected = { A: { issues: 1, openHours: 1, openUnestimated: 0 } };

  it.each([
    ["an additional person", [row, { ...row, name: "B" }]],
    ["a person listed twice", [row, row]],
  ])("fails %s", (_, items) => {
    const checks = [];
    assigneeChecks(checker(checks), "RPTA", expected, { section: { items } });
    expect(failed(checks)).not.toEqual([]);
  });

  it("fails an additional epic", () => {
    const epic = { key: "K-1", members: { total: 1, done: 0, estimate: { remaining: 3600 } } };
    const want = { E1: { issues: 1, done: 0, openHours: 1 } };
    const run = (items) => {
      const checks = [];
      epicChecks(checker(checks), want, { E1: "K-1" }, { section: { items } });
      return failed(checks);
    };
    expect(run([epic])).toEqual([]);
    expect(run([epic, { ...epic, key: "K-2" }])).not.toEqual([]);
  });
});

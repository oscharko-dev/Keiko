import { describe, expect, it } from "vitest";

import { createCodingJiraRunNames } from "./codingJiraWriteReview.js";

describe("the names a run's Jira reads gave its ids", () => {
  it("names the project by name and key, the issue type and the field, from the reads of the run", () => {
    const names = createCodingJiraRunNames();
    names.note("jira.projects", {
      items: [
        { id: "10002", key: "REQ", name: "Anforderungen" },
        { id: 7, name: "bad" },
      ],
    });
    names.note("jira_issue-types", { items: [{ id: "10003", name: "Task" }] });
    names.note("jira.create-fields", { items: [{ id: "customfield_1", name: "Team" }] });
    names.note("jira.issue", { items: [{ id: "99", name: "ignored" }] });

    expect(
      names.review({
        tool: "jira.create",
        arguments: { projectId: "10002", issueTypeId: "10003" },
      }),
    ).toEqual({
      tool: "jira.create",
      input: { projectId: "10002", issueTypeId: "10003" },
      names: {
        projects: [["10002", "Anforderungen (REQ)"]],
        issueTypes: [["10003", "Task"]],
        fields: [["customfield_1", "Team"]],
      },
    });
  });

  it("names the project from a single project read, which answers with its own id, key and name", () => {
    const names = createCodingJiraRunNames();
    names.note("jira.project", {
      projectId: "10002",
      projectKey: "REQ",
      projectName: "Anforderungen Schadenmeldung",
      reviewSnapshot: { id: "ignored" },
    });
    names.note("jira.project", { projectKey: "NOID" });
    expect(names.review({ tool: "jira.create", arguments: {} }).names.projects).toEqual([
      ["10002", "Anforderungen Schadenmeldung (REQ)"],
    ]);
  });

  it("lets a later read of an id win and stays within its bound", () => {
    const names = createCodingJiraRunNames();
    names.note("jira.projects", { items: [{ id: "1", key: "A", name: "Old" }] });
    names.note("jira.projects", { items: [{ id: "1", key: "A", name: "Renamed" }] });
    for (let index = 2; index < 200; index += 1)
      names.note("jira.issue-types", { items: [{ id: String(index), name: `T${String(index)}` }] });
    const review = names.review({ tool: "jira.create", arguments: {} });
    expect(review.names.projects).toEqual([["1", "Renamed (A)"]]);
    expect(review.names.issueTypes).toHaveLength(64);
    expect(review.names.issueTypes.at(-1)).toEqual(["199", "T199"]);
  });
});

it("keeps overlapping dry runs with identical arguments separate", () => {
  const names = createCodingJiraRunNames();
  const request = {};
  const rival = {};
  const capture = names.startReview(request);
  names.startReview(rival);
  capture(
    [
      {
        id: "priority",
        name: "Priority",
        kind: "option",
        required: false,
        hasDefaultValue: false,
        richText: false,
        operations: ["set"],
        allowedValues: [{ id: "1", label: "High" }],
      },
    ],
    { priority: { id: "1" } },
  );
  const call = { tool: "jira.create", arguments: { fields: { priority: { id: "1" } } } };
  expect(names.review({ ...call, request }).names.choices).toEqual([["priority", "1", "High"]]);
  expect(names.review({ ...call, request: rival }).names.choices).toEqual([]);
});

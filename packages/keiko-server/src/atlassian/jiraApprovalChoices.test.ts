import { expect, it } from "vitest";
import { approvalChoices } from "./jiraApprovalChoices.js";

it("keeps only selected, unambiguous Jira labels and handles repeated ids across draft types", () => {
  const fields = {
    id: "customfield_5",
    name: "Area",
    required: true,
    hasDefaultValue: false,
    richText: false,
    operations: ["set"],
    kind: "options",
  } as const;
  const preview = approvalChoices();
  preview.collect(
    [
      {
        ...fields,
        allowedValues: [
          { id: "502", label: "Logistics" },
          { id: "503", label: "Other" },
        ],
      },
    ],
    { customfield_5: [{ id: "502" }] },
  );
  expect(preview.snapshot()).toEqual([["customfield_5", "502", "Logistics"]]);
  preview.collect([{ ...fields, allowedValues: [{ id: "502", label: "Sales" }] }], {
    customfield_5: { id: "502" },
  });
  expect(preview.snapshot()).toEqual([["customfield_5", "502", "502"]]);
});

it("shows only the selected sprint name for a numeric Jira value", () => {
  const preview = approvalChoices();
  preview.collect(
    [
      {
        id: "customfield_42",
        name: "Sprint",
        required: false,
        hasDefaultValue: false,
        richText: false,
        operations: ["set"],
        kind: "opaque",
        sprintReference: true,
        reviewChoices: [
          { id: "502", label: "Logistics" },
          { id: "503", label: "502" },
        ],
      },
    ],
    { customfield_42: 502 },
  );
  expect(preview.snapshot()).toEqual([["customfield_42", "502", "Logistics"]]);
});

it("uses the supplied account display name and keeps unidentified users visible", () => {
  const preview = approvalChoices();
  preview.collect(
    [
      {
        id: "assignee",
        kind: "user",
        name: "Owner",
        required: false,
        hasDefaultValue: false,
        richText: false,
        operations: ["set"],
        allowedValues: [{ accountId: "a", label: "Example user" }],
      },
    ],
    { assignee: { accountId: "a" } },
  );
  expect(preview.snapshot()).toEqual([["assignee", "a", "Example user"]]);
});

it("reads child options only below the selected parent and excludes redacted display text", () => {
  const preview = approvalChoices((value) => (value === "Restricted" ? "[removed]" : value));
  preview.collect(
    [
      {
        id: "customfield_2",
        name: "Team",
        required: false,
        hasDefaultValue: false,
        richText: false,
        kind: "option",
        operations: ["set"],
        allowedValues: [
          { id: "1", label: "Operations", children: [{ id: "2", label: "Logistics" }] },
          { id: "3", label: "Restricted", children: [{ id: "2", label: "Sales" }] },
        ],
      },
    ],
    { customfield_2: { id: "1", child: { id: "2" } } },
  );
  expect(preview.snapshot()).toEqual([
    ["customfield_2", "1", "Operations"],
    ["customfield_2", "2", "Logistics"],
  ]);
});

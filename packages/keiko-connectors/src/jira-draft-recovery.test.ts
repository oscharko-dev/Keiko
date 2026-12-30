import { expect, it } from "vitest";
import { LABEL_FIELD } from "../../../tests/support/jira-managed-remote.js";
import { parseJiraDraft, reconcileJiraDraftItem, type JiraDraftItem } from "./jira-draft.js";
import { parseJiraFieldMetadata } from "./jira-field-metadata.js";
import type { JiraMutationRequest } from "./jira-managed-mutation-metadata.js";

const summary = "Schedule review";

function reviewedItem(extra: Record<string, unknown> = {}): JiraDraftItem {
  const draft = parseJiraDraft({
    items: [
      { ref: "one", projectId: "10000", issueTypeId: "10001", fields: { summary }, ...extra },
    ],
  });
  const item = draft?.items[0];
  if (item === undefined) throw new Error("Missing draft item");
  return item;
}

function recover(item: JiraDraftItem, candidates: readonly Record<string, unknown>[]) {
  const metadata = parseJiraFieldMetadata([LABEL_FIELD]);
  if (!metadata.ok) throw new Error("Missing labels field");
  const request: JiraMutationRequest = (path) => {
    const query = new URLSearchParams(path.split("?")[1]).get("jql") ?? "";
    const hits = query.includes("summary ~") ? candidates : [];
    const issues = hits.map((fields, index) => ({
      key: `SYN-${String(index + 1)}`,
      id: String(10001 + index),
      fields: { summary, description: null, ...fields },
    }));
    const body = { startAt: 0, maxResults: 50, total: issues.length, issues };
    return Promise.resolve({ ok: true, status: 200, body });
  };
  return reconcileJiraDraftItem(request, item, metadata.fields, undefined);
}

it.each([{ labels: [] }, { labels: ["user-label"] }])(
  "requires review after identity markers disappear ($labels)",
  async ({ labels }) => {
    const result = await recover(reviewedItem(), [{ labels }]);
    expect(result).toMatchObject({ kind: "refused", attempt: { reason: "conflict" } });
  },
);

it("allows differently described work with no identity markers", async () => {
  expect(await recover(reviewedItem(), [{ labels: [], description: "Independent work" }])).toEqual({
    kind: "absent",
  });
});

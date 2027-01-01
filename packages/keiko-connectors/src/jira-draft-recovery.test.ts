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

function currentMarker(item: JiraDraftItem): string {
  return item.identity.replace("keiko-draft-", "keiko-draft-v2-");
}

function revision(index: number): string {
  return [
    "----",
    "Keiko traceability",
    "Requirement: REQ-1 · Title",
    "Reference: 0123abcd:REQ-1",
    `Requirement digest: ${String(index).padStart(12, "0")}`,
    "End of Keiko traceability",
  ].join("\n");
}

function recover(
  item: JiraDraftItem,
  candidates: readonly Record<string, unknown>[],
): ReturnType<typeof reconcileJiraDraftItem> {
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

it("asks about equally titled work nobody marked, and creates it once the person says so", async () => {
  const unmarked = [{ labels: [], description: "Independent work" }];
  expect(await recover(reviewedItem(), unmarked)).toMatchObject({
    kind: "refused",
    attempt: { reason: "conflict" },
  });
  const distinct = await recover({ ...reviewedItem(), distinctFrom: ["SYN-1"] }, unmarked);
  expect(distinct).toEqual({ kind: "absent" });
});

it("refuses an over-budget revision set even if its first position matches", async () => {
  const item = reviewedItem();
  const candidates = Array.from({ length: 10 }, (_, index) => {
    const description = revision(index);
    const approved = reviewedItem({ fields: { summary, description } });
    return { labels: [currentMarker(approved)], description, issuelinks: [] };
  });
  const result = await recover(item, candidates);
  expect(result).toMatchObject({ kind: "refused", attempt: { reason: "conflict" } });
});

it("recovers a matching position from an earlier revision", async () => {
  const item = reviewedItem();
  const description = revision(1);
  const old = reviewedItem({ fields: { summary, description } });
  const hit = { labels: [currentMarker(old)], description, issuelinks: [] };
  expect(await recover(item, [hit])).toMatchObject({ kind: "existing" });
});

const links = [{ type: "Blocks", direction: "outward", issueKey: "SYN-7" }];

it.each([
  { name: "a verified empty scope", stored: [] },
  { name: "an omitted field with a verified plain approval", stored: undefined },
])("recognizes an earlier footer with $name", async ({ stored }) => {
  const submitted = reviewedItem({ links, fields: { summary, description: revision(2) } });
  const description = revision(1);
  const old = reviewedItem({ fields: { summary, description } });
  const fields = {
    labels: [currentMarker(old)],
    description: description.replaceAll("\n", "\r\n"),
    issuelinks: stored,
  };
  expect(await recover(submitted, [fields])).toMatchObject({ kind: "absent" });
});

it("keeps the approved issue when its live links have since been removed", async () => {
  const description = revision(1);
  const former = reviewedItem({ fields: { summary, description }, links });
  const issue = { labels: [currentMarker(former)], description, issuelinks: [] };
  const retry = reviewedItem({ fields: { summary, description: revision(2) }, links });
  expect(await recover(retry, [issue])).toMatchObject({ kind: "existing" });
});

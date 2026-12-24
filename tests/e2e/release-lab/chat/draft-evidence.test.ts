import { expect, it } from "vitest";
import {
  assertDraft,
  evidence,
} from "../../../../scripts/testing/release-lab/chat/draft-evidence.mjs";

function events(action: string, status: number, phase: string): Record<string, string | number>[] {
  const base = {
    op: "chat.draft.operation",
    surface: "chat",
    action,
    correlationId: action + String(status),
    loss: "none",
    completeness: "complete",
  };
  return [
    { ...base, phase: "started", httpStatus: 0 },
    { ...base, phase, httpStatus: status },
  ];
}
it("requires a correlated stale save refusal and rejects lifecycle loss or exposed text", () => {
  const rows = [
    ...events("read", 200, "completed"),
    ...events("save", 200, "completed"),
    ...events("save", 409, "rejected"),
  ];
  const markers = ["private-value"];
  expect(() => {
    evidence(rows, markers);
  }).not.toThrow();
  for (const altered of [rows.slice(0, -1), rows.slice(1), [...rows].reverse()])
    expect(() => {
      evidence(altered, markers);
    }).toThrow(/lifecycle/u);
  expect(() => {
    evidence([...rows, { extra: { unexpected: markers[0] } }], markers);
  }).toThrow(/body-in-log/u);
  expect(() => {
    evidence(
      rows.map((item) => ({ ...item, loss: "unknown" })),
      markers,
    );
  }).toThrow(/incomplete/u);
  expect(() => {
    evidence(
      rows.map((item, index) => (index === 1 ? { ...item, completeness: "partial" } : item)),
      markers,
    );
  }).toThrow(/incomplete/u);
});
it("refuses a check without a canary and evidence from another surface", () => {
  const rows = [
    ...events("read", 200, "completed"),
    ...events("save", 200, "completed"),
    ...events("save", 409, "rejected"),
  ];
  for (const markers of [[], [""]]) {
    expect(() => {
      evidence(rows, markers);
    }).toThrow("missing-canary");
  }
  expect(() => {
    evidence(rows, ["private-value"], "workbench");
  }).toThrow("missing-draft-lifecycle");
  expect(() => {
    evidence(
      rows.map((row) => ({ ...row, surface: "workbench" })),
      ["private-value"],
      "workbench",
    );
  }).not.toThrow();
});
it("requires the revision even for a cleared draft", () => {
  const expected = { text: "", revision: 2 };
  expect(() => {
    assertDraft(expected, expected);
  }).not.toThrow();
  expect(() => {
    assertDraft(expected, { ...expected, revision: 0 });
  }).toThrow(/wrong-draft/u);
  expect(() => {
    assertDraft(expected, { ...expected, text: "resurrected" });
  }).toThrow(/wrong-draft/u);
});

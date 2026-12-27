import { Buffer } from "node:buffer";
import { it, expect } from "vitest";
import {
  byteScenario,
  countScenario,
  exactBudget,
  marker,
  utf8EdgeScenario,
} from "../../../../scripts/testing/release-lab/chat/document-budget.mjs";

it.each([-1, 0, 1])(
  "LAB-0391 keeps the last file whole up to the reserved marker and cuts it one byte later: %i",
  (offset) => {
    const scenario = byteScenario(offset);
    const cut = offset === 1;
    const reserved = Buffer.byteLength(marker);
    expect(scenario.truncated).toBe(cut);
    expect(scenario.files.reduce((sum, item) => sum + item.buffer.length, 0)).toBe(
      262144 - reserved + offset,
    );
    const documents = scenario.expected.map(({ name, buffer }, index) => ({
      displayName: name,
      text: buffer.toString("utf8"),
      extractedBytes: buffer.length,
      truncated: cut && index === 3,
      truncationMarker: cut && index === 3 ? marker : undefined,
    }));
    expect(() => {
      exactBudget(documents, scenario);
    }).not.toThrow();
    expect(() => {
      exactBudget([...documents].reverse(), scenario);
    }).toThrow(/order/u);
    expect(() => {
      exactBudget(
        documents.map((row) => ({ ...row, extractedBytes: row.extractedBytes - 1 })),
        scenario,
      );
    }).toThrow(/bytes/u);
    expect(() => {
      exactBudget(
        documents.map((row, index) =>
          index === 3
            ? { ...row, truncated: !cut, truncationMarker: cut ? undefined : marker }
            : row,
        ),
        scenario,
      );
    }).toThrow(/marker/u);
    expect(documents.reduce((sum, row) => sum + row.extractedBytes, 0)).toBe(
      262144 - reserved + Math.min(offset, 0),
    );
  },
);
it.each([-1, 0, 1])(
  "LAB-0391 detects a missing last admitted file at count offset %i",
  (offset) => {
    const scenario = countScenario(offset);
    expect(scenario.files).toHaveLength(16 + offset);
    const documents = scenario.expected.map(({ name, buffer }) => ({
      displayName: name,
      text: buffer.toString("utf8"),
      extractedBytes: buffer.length,
      truncated: false,
    }));
    expect(() => {
      exactBudget(documents, scenario);
    }).not.toThrow();
    expect(() => {
      exactBudget(documents.slice(0, -1), scenario);
    }).toThrow(/count/u);
  },
);

it("LAB-0391 refuses a replacement character introduced at the UTF-8 boundary", () => {
  const scenario = utf8EdgeScenario();
  const documents = scenario.expected.map(({ name, buffer }, index) => {
    const truncated = index === scenario.expected.length - 1;
    return {
      displayName: name,
      text: buffer.toString("utf8"),
      extractedBytes: buffer.length,
      truncated,
      truncationMarker: truncated ? marker : undefined,
    };
  });
  exactBudget(documents, scenario);
  const last = documents.at(-1);
  const damaged = [...documents.slice(0, -1), { ...last, text: (last?.text ?? "") + "\uFFFD" }];
  expect(() => {
    exactBudget(damaged, scenario);
  }).toThrow("document-bytes");
});

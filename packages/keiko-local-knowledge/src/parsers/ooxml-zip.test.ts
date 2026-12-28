import { deflateRawSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import {
  classifyOoxmlZipError,
  isOoxmlEntryOversized,
  readOoxmlZipEntries,
  type OoxmlZipReadPlan,
} from "./ooxml-zip.js";
import { zipTextEntries } from "./parser-test-fixtures.js";
import { buildParserOptions } from "./registry.js";

const PLAN: OoxmlZipReadPlan = {
  format: "test",
  isWanted: (name) => name.startsWith("a/"),
  maxEntryInflatedBytes: 1024,
};

const TWICE = zipTextEntries([
  { name: "a/one.xml", content: "first" },
  { name: "b/skip.xml", content: "skipped" },
  { name: "a/one.xml", content: "second" },
]);

async function failureOf(run: Promise<unknown>): Promise<unknown> {
  try {
    await run;
  } catch (error) {
    return error;
  }
  throw new Error("expected the read to fail");
}

describe("readOoxmlZipEntries plan options", () => {
  const options = buildParserOptions();

  it("rejects a part listed twice", async () => {
    const error = await failureOf(readOoxmlZipEntries(TWICE, options, options.now(), PLAN));
    expect(classifyOoxmlZipError(error)).toBe("malformed");
  });

  it("leaves the walk unbounded when the plan carries no entry or total ceiling", async () => {
    const bytes = zipTextEntries([
      { name: "a/one.xml", content: "x".repeat(40) },
      { name: "a/two.xml", content: "y".repeat(40) },
      { name: "b/three.xml", content: "z" },
    ]);
    const parts = await readOoxmlZipEntries(bytes, options, options.now(), PLAN);
    expect([...parts.keys()]).toEqual(["a/one.xml", "a/two.xml"]);
  });

  it("enforces the entry and total ceilings when the plan sets them", async () => {
    const bytes = zipTextEntries([
      { name: "a/one.xml", content: "x".repeat(40) },
      { name: "a/two.xml", content: "y".repeat(40) },
    ]);
    const entries = await failureOf(
      readOoxmlZipEntries(bytes, options, options.now(), { ...PLAN, maxEntries: 1 }),
    );
    expect(classifyOoxmlZipError(entries)).toBe("budget");
    const total = await failureOf(
      readOoxmlZipEntries(bytes, options, options.now(), { ...PLAN, maxTotalInflatedBytes: 60 }),
    );
    expect(classifyOoxmlZipError(total)).toBe("malformed");
  });

  // FU-1223-01.3: repeated markup deflates far beyond 100:1 in a valid package; only the inflated
  // size, never the ratio, decides whether a part is read.
  it.each([
    ["about 114:1", "<c/>".repeat(700)],
    ["about 1000:1, the most deflate reaches", "x".repeat(1024 * 1024)],
  ])("reads a valid part compressed %s", async (_label, content) => {
    const bytes = zipTextEntries([{ name: "a/one.xml", content }]);
    const plan = { ...PLAN, maxEntryInflatedBytes: content.length };
    expect(content.length / deflateRawSync(content).byteLength).toBeGreaterThan(100);
    const parts = await readOoxmlZipEntries(bytes, options, options.now(), plan);
    expect(parts.get("a/one.xml")).toBe(content);
  });

  it("refuses a highly compressed part above the size ceiling as oversized", async () => {
    const bytes = zipTextEntries([{ name: "a/one.xml", content: "x".repeat(1024 * 1024) }]);
    const error = await failureOf(readOoxmlZipEntries(bytes, options, options.now(), PLAN));
    expect(isOoxmlEntryOversized(error)).toBe(true);
  });

  it("honours an abort signal", async () => {
    const aborted = buildParserOptions({ signal: AbortSignal.abort() });
    const stopped = await failureOf(readOoxmlZipEntries(TWICE, aborted, aborted.now(), PLAN));
    expect(classifyOoxmlZipError(stopped)).toBe("cancelled");
  });
});

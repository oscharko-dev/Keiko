// FU-1223-01.3: docs/connected-context-document-extraction.md names the size limits behind the
// `oversized` outcome. The expected numbers are what each parser really hands to the shared package
// reader at the documented file limit, so a changed limit turns the document red.

import { readFileSync } from "node:fs";

import { DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { extractBoundedDocumentText } from "./bounded-document-extraction.js";
import type { OoxmlZipReadPlan } from "./parsers/ooxml-zip.js";
import { encode } from "./parsers/parser-test-fixtures.js";

const plans = vi.hoisted((): OoxmlZipReadPlan[] => []);
vi.mock("./parsers/ooxml-zip.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./parsers/ooxml-zip.js")>();
  const readOoxmlZipEntries: typeof actual.readOoxmlZipEntries = (bytes, options, at, plan) => {
    plans.push(plan);
    return actual.readOoxmlZipEntries(bytes, options, at, plan);
  };
  // The .xlsx parser reads its parts as bytes; both readers take the plan.
  const readOoxmlZipEntryBytes: typeof actual.readOoxmlZipEntryBytes = (
    bytes,
    options,
    at,
    plan,
  ) => {
    plans.push(plan);
    return actual.readOoxmlZipEntryBytes(bytes, options, at, plan);
  };
  return { ...actual, readOoxmlZipEntries, readOoxmlZipEntryBytes };
});

const DOCUMENT = readFileSync(
  new URL("../../../docs/connected-context-document-extraction.md", import.meta.url),
  "utf8",
).replaceAll(/\s+/gu, " ");
const MAX_FILE_BYTES = DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY.largeFileThresholdBytes;

function mib(bytes: number | undefined): string {
  return `${String((bytes ?? Number.NaN) / (1024 * 1024))} MiB`;
}

async function planOf(extension: string): Promise<OoxmlZipReadPlan | undefined> {
  await extractBoundedDocumentText(
    { bytes: encode("no package"), extension },
    {
      maxInputBytes: MAX_FILE_BYTES,
      maxOutputBytes: 1024,
      maxUnits: 10,
      timeoutMs: 5_000,
      now: () => 0,
    },
  );
  return plans[0];
}

beforeEach(() => {
  plans.length = 0;
});

describe("the documented causes of an oversized document", () => {
  it("names the file size and the unpacked size in the diagnostic table", () => {
    expect(DOCUMENT).toContain(
      `| File over ${mib(MAX_FILE_BYTES)}, or Office content above its unpacked limit | \`oversized\` | \`size-exceeded\` |`,
    );
  });

  it("names the limit of one .docx part, which has no limit for all parts together", async () => {
    const plan = await planOf("docx");
    expect(plan?.maxTotalInflatedBytes).toBeUndefined();
    expect(DOCUMENT).toContain(`\`.docx\`: ${mib(plan?.maxEntryInflatedBytes)} per part;`);
  });

  it.each(["xlsx", "pptx"])("names both limits of a .%s", async (extension) => {
    const plan = await planOf(extension);
    expect(DOCUMENT).toContain(
      `\`.${extension}\`: ${mib(plan?.maxEntryInflatedBytes)} per part, ${mib(plan?.maxTotalInflatedBytes)} for all parts together`,
    );
  });
});

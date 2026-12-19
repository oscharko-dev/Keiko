import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  namesConcreteTitle,
  sourceTestTitles,
} from "../../scripts/testing/release-lab/journey-match.mjs";

// All-round release lab (#4857): the journey catalogue counts coverage in user goals. A case that
// names a test that no longer exists would keep a goal "covered" over nothing, so every reference
// is resolved against the spec source here, and the status must agree with the cases it lists.

const E2E_ROOT = resolve(import.meta.dirname);
const CATALOGUE = join(E2E_ROOT, "journeys", "catalogue.json");
const STATUSES = ["covered", "partial", "gap"] as const;
type Status = (typeof STATUSES)[number];

interface JourneyCase {
  readonly spec: string;
  readonly title: string;
}

interface Journey {
  readonly id: string;
  readonly goal: string;
  readonly surface: string;
  readonly status: Status;
  readonly gap?: string;
  readonly cases: readonly JourneyCase[];
  readonly userFindings: readonly number[];
}

interface Catalogue {
  readonly schemaVersion: number;
  readonly labVersion: string;
  readonly journeys: readonly Journey[];
}

const catalogue = JSON.parse(readFileSync(CATALOGUE, "utf8")) as Catalogue;

function testTitles(spec: string): readonly string[] {
  return sourceTestTitles(readFileSync(join(E2E_ROOT, spec), "utf8"));
}

describe("journey catalogue (#4857)", () => {
  it("has a known schema, a lab version and unique, ordered journey ids", () => {
    expect(catalogue.schemaVersion).toBe(1);
    expect(catalogue.labVersion).toMatch(/^\d+$/u);
    const ids = catalogue.journeys.map((journey) => journey.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^J\d{2,3}$/u);
  });

  it.each(catalogue.journeys)("$id resolves every case to an existing test", (journey) => {
    expect(STATUSES).toContain(journey.status);
    expect(journey.goal.length).toBeGreaterThan(10);
    for (const reference of journey.cases) {
      expect(existsSync(join(E2E_ROOT, reference.spec)), reference.spec).toBe(true);
      expect(reference.title.length, `${journey.id} names no title`).toBeGreaterThan(0);
      const found = testTitles(reference.spec).includes(reference.title);
      expect(found, `${journey.id}: "${reference.title}" in ${reference.spec}`).toBe(true);
    }
  });

  it.each(catalogue.journeys)("$id has a status that agrees with its cases", (journey) => {
    if (journey.status === "gap") expect(journey.cases).toHaveLength(0);
    else expect(journey.cases.length).toBeGreaterThan(0);
    if (journey.status === "partial") expect(journey.gap?.length ?? 0).toBeGreaterThan(10);
    for (const issue of journey.userFindings)
      expect(Number.isInteger(issue) && issue > 0).toBe(true);
  });

  it("resolves only full, active test titles (negative controls)", () => {
    const source = [
      'test("sends a chat message and streams a reply @smoke", async () => {});',
      'test.skip("a skipped journey", async () => {});',
      '// test("a commented journey", async () => {});',
      'test.describe("a describe block @smoke", () => {});',
      "test(`opens ${String(5)} chats in ${locale}`, async () => {});",
    ].join("\n");
    expect(sourceTestTitles(source)).toStrictEqual([
      "sends a chat message and streams a reply @smoke",
      "opens ${String(5)} chats in ${locale}",
    ]);
    expect(testTitles("chat-send.smoke.spec.ts")).not.toContain("sends a chat message");
  });

  it("maps a parameterised source title to its concrete titles only", () => {
    const title = "opens ${String(5)} chats in ${locale}";
    expect(namesConcreteTitle(title, "opens 5 chats in de")).toBe(true);
    expect(namesConcreteTitle(title, "opens 5 chats in de and more")).toBe(true);
    expect(namesConcreteTitle(title, "xopens 5 chats in de")).toBe(false);
    expect(namesConcreteTitle("sends a chat message", "sends a chat message twice")).toBe(false);
    expect(namesConcreteTitle("${name}", "")).toBe(false);
  });

  it("keeps comment punctuation and escaped quotes inside test titles", () => {
    const source = [
      String.raw`test("keeps \"quoted\" // and /* literal text */", async () => {});`,
      String.raw`const ignored = 'test("inside a string", async () => {});';`,
      "// test('inside a comment', async () => {});",
      "fixtures.test('a member call', async () => {});",
      "test('a later test', async () => {});",
    ].join("\n");
    expect(sourceTestTitles(source)).toStrictEqual([
      'keeps "quoted" // and /* literal text */',
      "a later test",
    ]);
  });

  it("matches template expressions with nested braces and requires a literal part", () => {
    const title = 'opens ${format({ label: "a } b" })} chats in ${locale}';
    expect(sourceTestTitles(`test(\`${title}\`, async () => {});`)).toStrictEqual([title]);
    expect(namesConcreteTitle(title, "opens three chats in en")).toBe(true);
    expect(namesConcreteTitle(title, "opens three tabs in en")).toBe(false);
    expect(sourceTestTitles("test(`${name}`, async () => {});")).toStrictEqual([]);
    expect(namesConcreteTitle("${name}", "an unrelated title")).toBe(false);
  });
});

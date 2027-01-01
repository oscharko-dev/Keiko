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

  it("requires a Tier 1 title for every additional non-gap journey", () => {
    const missing = catalogue.journeys
      .filter((journey) => journey.status !== "gap")
      .filter((journey) => !journey.cases.some(({ title }) => title.includes("@smoke")))
      .map((journey) => journey.id);
    // Keep this inventory in step with the dedicated environments in docs/qa/release-lab.md.
    expect(missing).toEqual(["J17", "J19", "J24", "J31", "J39"]);
  });

  it("binds first setup, activation, recovery and resend to an installed smoke case", () => {
    const file = "model-lifetime-4905.spec.ts";
    const source = readFileSync(join(E2E_ROOT, file), "utf8");
    const title = testTitles(file).find((candidate) => candidate.includes("@smoke"));
    expect(title).toBeDefined();
    for (const id of ["J02", "J03", "J04", "J06"]) {
      expect(catalogue.journeys.find((journey) => journey.id === id)?.cases).toContainEqual({
        spec: file,
        title,
      });
    }
    expect(source).toContain("artifact?.bin");
    expect(source).toContain("artifact?.installDir");
    expect(source).not.toContain("|| artifactUnderTest() !== undefined");
    expect(source).toContain('getByRole("alert")');
  });

  it("binds the installed verification proof to a host without containers", () => {
    const journey = catalogue.journeys.find(({ id }) => id === "J39");
    expect(journey?.cases).toEqual([
      {
        spec: "editor-run-verification-2215.spec.ts",
        title:
          "installed Editor runs a clean check and reports a lint failure without Docker or Podman @installed-verification",
      },
    ]);
    const source = readFileSync(join(E2E_ROOT, "editor-run-verification-2215.spec.ts"), "utf8");
    expect(source).toContain("artifactUnderTest()");
    expect(source).toContain("probeBackends()");
    expect(source).toContain("Verification: passed");
    expect(source).toContain("Verification: failed");
    expect(source).toContain('"Open Problems"');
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
});

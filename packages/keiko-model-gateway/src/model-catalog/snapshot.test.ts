// Integrity of the shipped catalogue snapshot (#4980). Every expectation derives from the snapshot
// and its own provenance, so a refresh by the update script keeps this test meaningful.

import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { MODEL_CATALOG_MODELS, MODEL_CATALOG_PROVENANCE } from "./snapshot.generated.js";
import type { CatalogModel, CatalogProviderId, CatalogTokenPrices } from "./types.js";

const PROVIDERS: readonly CatalogProviderId[] = ["anthropic", "deepseek", "google", "openai"];
const SHA256 = /^[0-9a-f]{64}$/u;

function undefinedPaths(value: unknown, path: string): string[] {
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) =>
    child === undefined ? [`${path}.${key}`] : undefinedPaths(child, `${path}.${key}`),
  );
}

function expectPrices(prices: CatalogTokenPrices): void {
  for (const price of Object.values(prices)) {
    if (typeof price === "number") expect(price).toBeGreaterThanOrEqual(0);
  }
}

function expectLimits(model: CatalogModel): void {
  for (const limit of [model.contextWindow, model.inputLimit, model.outputLimit]) {
    if (limit !== undefined) {
      expect(Number.isInteger(limit)).toBe(true);
      expect(limit).toBeGreaterThan(0);
    }
  }
}

describe("model catalogue snapshot", () => {
  it("matches the digest its provenance names", () => {
    const digest = createHash("sha256").update(JSON.stringify(MODEL_CATALOG_MODELS)).digest("hex");
    expect(digest).toBe(MODEL_CATALOG_PROVENANCE.snapshotSha256);
  });

  it("names its source, date and digests", () => {
    expect(MODEL_CATALOG_PROVENANCE.sourceUrl).toBe("https://models.dev/api.json");
    expect(MODEL_CATALOG_PROVENANCE.sourceDate).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
    expect(MODEL_CATALOG_PROVENANCE.sourceSha256).toMatch(SHA256);
    for (const provider of PROVIDERS) {
      expect(MODEL_CATALOG_PROVENANCE.multiplierSourceSha256[provider]).toMatch(SHA256);
    }
  });

  it("counts every provider's models as its provenance says, and every provider has some", () => {
    for (const provider of PROVIDERS) {
      const count = MODEL_CATALOG_MODELS.filter((model) => model.provider === provider).length;
      expect(count).toBeGreaterThan(0);
      expect(count).toBe(MODEL_CATALOG_PROVENANCE.modelCounts[provider]);
    }
    expect(MODEL_CATALOG_MODELS).toHaveLength(
      Object.values(MODEL_CATALOG_PROVENANCE.modelCounts).reduce((sum, count) => sum + count, 0),
    );
  });

  it("is sorted by provider and id, without a repeated entry", () => {
    const keys = MODEL_CATALOG_MODELS.map((model) => `${model.provider}\u0000${model.id}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual([...keys].sort((left, right) => (left < right ? -1 : 1)));
  });

  it("leaves an unstated value absent instead of storing undefined", () => {
    expect(undefinedPaths(MODEL_CATALOG_MODELS, "models")).toEqual([]);
  });

  it("states only plausible limits, prices and factors", () => {
    for (const model of MODEL_CATALOG_MODELS) {
      expectLimits(model);
      if (model.pricing === undefined) continue;
      expectPrices(model.pricing);
      for (const tier of model.pricing.contextTiers ?? []) {
        expectPrices(tier);
        expect(tier.fromContextTokens).toBeGreaterThan(0);
      }
      const factor = model.pricing.timeOfDayFactor;
      if (factor !== undefined) {
        expect(Math.min(factor.input, factor.output)).toBeGreaterThanOrEqual(1);
        expect(Math.max(factor.input, factor.output)).toBeGreaterThan(1);
      }
    }
  });

  it("derives image input from the stated modalities only", () => {
    for (const model of MODEL_CATALOG_MODELS) {
      expect(model.imageInput).toBe(model.inputModalities?.includes("image"));
    }
  });
});

// Lookups over the shipped model catalogue (#4980): exact ids, frozen results, honest spend prices.

import { describe, expect, it } from "vitest";

import {
  catalogSpendLimitPricing,
  listCatalogModels,
  lookupCatalogModel,
  MODEL_CATALOG_PROVENANCE,
} from "./index.js";
import { MODEL_CATALOG_MODELS } from "./snapshot.generated.js";
import type { CatalogModel, CatalogProviderId } from "./types.js";

const PROVIDERS: readonly CatalogProviderId[] = ["anthropic", "deepseek", "google", "openai"];

function unfrozenPaths(value: unknown, path: string): string[] {
  if (typeof value !== "object" || value === null) return [];
  const own = Object.isFrozen(value) ? [] : [path];
  return [
    ...own,
    ...Object.entries(value).flatMap(([key, child]) => unfrozenPaths(child, `${path}.${key}`)),
  ];
}

function syntheticModel(pricing: CatalogModel["pricing"]): CatalogModel {
  return {
    provider: "deepseek",
    id: "synthetic",
    name: "Synthetic",
    toolCalling: true,
    reasoning: { supported: false },
    ...(pricing === undefined ? {} : { pricing }),
  };
}

describe("listCatalogModels", () => {
  it("returns each provider's snapshot entries in snapshot order", () => {
    for (const provider of PROVIDERS) {
      const expected = MODEL_CATALOG_MODELS.filter((model) => model.provider === provider);
      expect(listCatalogModels(provider)).toEqual(expected);
    }
  });

  it("returns an empty, frozen list for a provider the catalogue lacks", () => {
    const models = listCatalogModels("mistral" as CatalogProviderId);
    expect(models).toEqual([]);
    expect(Object.isFrozen(models)).toBe(true);
  });

  it("hands out frozen lists and entries, down to nested values", () => {
    for (const provider of PROVIDERS) {
      expect(unfrozenPaths(listCatalogModels(provider), provider)).toEqual([]);
    }
    const first = listCatalogModels("deepseek")[0];
    expect(() => {
      (first as { contextWindow?: number }).contextWindow = 1;
    }).toThrow(TypeError);
  });
});

describe("lookupCatalogModel", () => {
  it("finds every listed entry by its exact provider and id", () => {
    for (const provider of PROVIDERS) {
      for (const model of listCatalogModels(provider)) {
        expect(lookupCatalogModel(provider, model.id)).toBe(model);
      }
    }
  });

  it("never answers a near miss with another entry: case, whitespace, prefix, suffix, provider", () => {
    for (const provider of PROVIDERS) {
      for (const { id } of listCatalogModels(provider)) {
        const misses = [id.toUpperCase(), ` ${id}`, `${id} `, id.slice(0, -1), `${id}-latest`];
        for (const miss of misses) {
          const hit = lookupCatalogModel(provider, miss);
          if (hit !== undefined) expect([hit.provider, hit.id]).toEqual([provider, miss]);
        }
        expect(lookupCatalogModel(provider, ` ${id}`)).toBeUndefined();
        for (const other of PROVIDERS.filter((candidate) => candidate !== provider)) {
          const hit = lookupCatalogModel(other, id);
          if (hit !== undefined) expect([hit.provider, hit.id]).toEqual([other, id]);
        }
      }
    }
  });

  it("answers undefined for unknown, empty and prototype ids", () => {
    for (const id of ["", "unknown-model", "__proto__", "constructor", "toString"]) {
      expect(lookupCatalogModel("openai", id)).toBeUndefined();
    }
    expect(lookupCatalogModel("mistral" as CatalogProviderId, "anything")).toBeUndefined();
  });

  it("answers nothing for a prototype key used as the provider", () => {
    for (const provider of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      expect(lookupCatalogModel(provider as CatalogProviderId, "constructor")).toBeUndefined();
      expect(listCatalogModels(provider as CatalogProviderId)).toEqual([]);
    }
  });
});

describe("MODEL_CATALOG_PROVENANCE", () => {
  it("is frozen, nested records included", () => {
    expect(unfrozenPaths(MODEL_CATALOG_PROVENANCE, "provenance")).toEqual([]);
  });
});

describe("catalogSpendLimitPricing", () => {
  it("is undefined when the source states no price, so a spend limit can fail closed", () => {
    expect(catalogSpendLimitPricing(syntheticModel(undefined))).toBeUndefined();
  });

  it("returns the base list price when nothing raises it", () => {
    expect(catalogSpendLimitPricing(syntheticModel({ input: 1, output: 2 }))).toEqual({
      inputUsdPerMillionTokens: 1,
      outputUsdPerMillionTokens: 2,
    });
  });

  it("takes the highest context tier and bills reasoning at the higher price", () => {
    const pricing = {
      input: 1,
      output: 2,
      reasoning: 3,
      contextTiers: [{ fromContextTokens: 200_000, input: 4, output: 2.5 }],
    };
    expect(catalogSpendLimitPricing(syntheticModel(pricing))).toEqual({
      inputUsdPerMillionTokens: 4,
      outputUsdPerMillionTokens: 3,
    });
  });

  it("prices prompt tokens at the cache write price when that is higher, in every tier", () => {
    const base = { input: 10, output: 50, cacheWrite: 12.5 };
    expect(catalogSpendLimitPricing(syntheticModel(base))).toEqual({
      inputUsdPerMillionTokens: 12.5,
      outputUsdPerMillionTokens: 50,
    });
    const tiered = {
      input: 3,
      output: 15,
      cacheWrite: 3.75,
      contextTiers: [{ fromContextTokens: 200_000, input: 6, output: 22.5, cacheWrite: 7.5 }],
    };
    expect(catalogSpendLimitPricing(syntheticModel(tiered))).toEqual({
      inputUsdPerMillionTokens: 7.5,
      outputUsdPerMillionTokens: 22.5,
    });
  });

  it("raises each side by its peak-hour factor", () => {
    const pricing = { input: 0.25, output: 1, timeOfDayFactor: { input: 2, output: 3 } };
    const result = catalogSpendLimitPricing(syntheticModel(pricing));
    expect(result).toEqual({ inputUsdPerMillionTokens: 0.5, outputUsdPerMillionTokens: 3 });
    expect(Object.isFrozen(result)).toBe(true);
  });

  it("never prices a shipped entry below any input, cache write, output or reasoning price", () => {
    for (const model of MODEL_CATALOG_MODELS) {
      const result = catalogSpendLimitPricing(model);
      if (model.pricing === undefined) {
        expect(result).toBeUndefined();
        continue;
      }
      const bands = [model.pricing, ...(model.pricing.contextTiers ?? [])];
      const promptPrices = bands.flatMap((band) => [band.input, band.cacheWrite ?? 0]);
      const outputPrices = bands.flatMap((band) => [band.output, band.reasoning ?? 0]);
      expect(result?.inputUsdPerMillionTokens).toBeGreaterThanOrEqual(Math.max(...promptPrices));
      expect(result?.outputUsdPerMillionTokens).toBeGreaterThanOrEqual(Math.max(...outputPrices));
    }
  });

  it("prices every shipped entry with a peak-hour factor above its highest off-peak price", () => {
    // Derived from the snapshot: a refresh without any peak-hour factor leaves nothing to check here.
    const peaked = MODEL_CATALOG_MODELS.filter((model) => model.pricing?.timeOfDayFactor);
    for (const model of peaked) {
      const pricing = model.pricing;
      if (pricing === undefined) continue;
      const result = catalogSpendLimitPricing(model);
      const factor = pricing.timeOfDayFactor ?? { input: 1, output: 1 };
      const offPeakPricing = { ...pricing };
      Reflect.deleteProperty(offPeakPricing, "timeOfDayFactor");
      const offPeak = catalogSpendLimitPricing({ ...model, pricing: offPeakPricing });
      expect(result?.inputUsdPerMillionTokens).toBeCloseTo(
        (offPeak?.inputUsdPerMillionTokens ?? 0) * factor.input,
      );
      expect(result?.outputUsdPerMillionTokens).toBeCloseTo(
        (offPeak?.outputUsdPerMillionTokens ?? 0) * factor.output,
      );
      expect(Math.max(factor.input, factor.output)).toBeGreaterThan(1);
    }
  });
});

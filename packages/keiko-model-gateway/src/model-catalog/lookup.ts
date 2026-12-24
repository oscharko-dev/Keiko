// Lookups over the shipped model catalogue (#4980). Pure and offline: the data is compiled into the
// package, so nothing here reads a file or the network, and every result is frozen.

import type { ModelCapabilityPricing } from "@oscharko-dev/keiko-contracts";

import {
  MODEL_CATALOG_MODELS,
  MODEL_CATALOG_PROVENANCE as SNAPSHOT_PROVENANCE,
} from "./snapshot.generated.js";
import type { CatalogModel, CatalogProvenance, CatalogProviderId } from "./types.js";

function freezeDeep<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeDeep(child);
  return Object.freeze(value);
}

const MODELS: readonly CatalogModel[] = freezeDeep(MODEL_CATALOG_MODELS);

/** Provenance of the shipped snapshot: source, date, digests and models per provider. */
export const MODEL_CATALOG_PROVENANCE: CatalogProvenance = freezeDeep(SNAPSHOT_PROVENANCE);

const BY_PROVIDER: ReadonlyMap<string, ReadonlyMap<string, CatalogModel>> = ((): Map<
  string,
  Map<string, CatalogModel>
> => {
  const index = new Map<string, Map<string, CatalogModel>>();
  for (const model of MODELS) {
    const models = index.get(model.provider) ?? new Map<string, CatalogModel>();
    models.set(model.id, model);
    index.set(model.provider, models);
  }
  return index;
})();

const LISTS: ReadonlyMap<string, readonly CatalogModel[]> = new Map(
  [...BY_PROVIDER].map(([provider, models]) => [provider, Object.freeze([...models.values()])]),
);

const NO_MODELS: readonly CatalogModel[] = Object.freeze([]);

/**
 * The catalogue entry for exactly this provider and model id, or `undefined`. Ids match exactly:
 * no prefix, alias, case or date matching, so an unknown id never borrows another model's facts.
 */
export function lookupCatalogModel(
  provider: CatalogProviderId,
  modelId: string,
): CatalogModel | undefined {
  return BY_PROVIDER.get(provider)?.get(modelId);
}

/** Every catalogue entry of one provider, sorted by id; empty for a provider the catalogue lacks. */
export function listCatalogModels(provider: CatalogProviderId): readonly CatalogModel[] {
  return LISTS.get(provider) ?? NO_MODELS;
}

/**
 * The highest text list price the catalogue states for a model, for a spend limit that should not
 * count too little. Prompt tokens take the higher of the input and the cache write price (a spend
 * limit prices cache writes as prompt tokens), output tokens the higher of the output and the
 * reasoning price; each is the highest across the base price and every context tier, raised by the
 * peak-hour factor.
 * Prices the source does not list, such as audio tokens or longer-lived cache writes, are not
 * covered. `undefined` when the source states no price, so a spend limit can fail closed instead of
 * treating the model as free.
 */
export function catalogSpendLimitPricing(model: CatalogModel): ModelCapabilityPricing | undefined {
  const pricing = model.pricing;
  if (pricing === undefined) return undefined;
  const bands = [pricing, ...(pricing.contextTiers ?? [])];
  const input = Math.max(...bands.map((band) => Math.max(band.input, band.cacheWrite ?? 0)));
  const output = Math.max(...bands.map((band) => Math.max(band.output, band.reasoning ?? 0)));
  const factor = pricing.timeOfDayFactor ?? { input: 1, output: 1 };
  return Object.freeze({
    inputUsdPerMillionTokens: input * factor.input,
    outputUsdPerMillionTokens: output * factor.output,
  });
}

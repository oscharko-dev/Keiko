// Types of the public model catalogue that ships with Keiko (#4980, epic #4978).
//
// The catalogue states what DeepSeek, Anthropic, Google and OpenAI publish about their own models,
// as collected by models.dev. It is a lookup source, never the capability registry: nothing here
// grants a model to a workflow, and customer or deployment model ids are never part of it. Every
// optional field is absent when the source does not state it; no default stands in for a statement.

/** The providers the catalogue covers, in the order the snapshot sorts them. */
export type CatalogProviderId = "anthropic" | "deepseek" | "google" | "openai";

/** Reasoning controls the provider states for a model, in the provider's own words. */
export interface CatalogReasoning {
  /** Whether the model reasons (chain of thought) at all. */
  readonly supported: boolean;
  /** Present when reasoning can be switched on and off per request. */
  readonly toggle?: true;
  /**
   * The provider's effort values, verbatim and in the provider's order (for example `low`,
   * `high`, `max`). Translating them into Keiko's levels is the caller's decision.
   */
  readonly efforts?: readonly string[];
  /** The bounds of a reasoning token budget, where the provider states them. */
  readonly budgetTokens?: { readonly min?: number; readonly max?: number };
  /** Present when earlier reasoning is returned interleaved with the answer. */
  readonly interleaved?: true;
  /** The response field that carries interleaved reasoning, for example `reasoning_content`. */
  readonly interleavedField?: string;
}

/** List prices in USD per million tokens. */
export interface CatalogTokenPrices {
  readonly input: number;
  readonly output: number;
  readonly reasoning?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

/** Prices that apply once a request's context reaches `fromContextTokens`. */
export interface CatalogPriceTier extends CatalogTokenPrices {
  readonly fromContextTokens: number;
}

/**
 * Factors above 1 that raise the text prices at certain times of day (peak hours). `input` applies
 * to the input-side prices (cache write included), `output` to the output and reasoning prices.
 * Service tier, batch and regional factors are deliberately not part of the catalogue.
 */
export interface CatalogTimeOfDayFactor {
  readonly input: number;
  readonly output: number;
}

export interface CatalogPricing extends CatalogTokenPrices {
  readonly contextTiers?: readonly CatalogPriceTier[];
  readonly timeOfDayFactor?: CatalogTimeOfDayFactor;
}

export interface CatalogModel {
  readonly provider: CatalogProviderId;
  /** The provider's model id, exactly as the provider and models.dev spell it. */
  readonly id: string;
  readonly name: string;
  /** A specialised model type, verbatim (for example `embedding`, `image`, `speech`). */
  readonly type?: string;
  /** The lifecycle the source states, verbatim (for example `beta`, `deprecated`). */
  readonly status?: string;
  readonly contextWindow?: number;
  readonly inputLimit?: number;
  readonly outputLimit?: number;
  readonly toolCalling: boolean;
  readonly structuredOutput?: boolean;
  readonly reasoning: CatalogReasoning;
  readonly inputModalities?: readonly string[];
  readonly outputModalities?: readonly string[];
  /** Whether `inputModalities` names images; absent when the source states no modalities. */
  readonly imageInput?: boolean;
  readonly pricing?: CatalogPricing;
  readonly releaseDate?: string;
  readonly lastUpdated?: string;
}

/** Where the shipped snapshot came from and how to recognise it. */
export interface CatalogProvenance {
  readonly sourceUrl: string;
  readonly multiplierSourceUrl: string;
  /** The day the source served the data (`YYYY-MM-DD`): its `Last-Modified`, else its `Date`. */
  readonly sourceDate: string;
  /** SHA-256 of the bytes of `sourceUrl` as read. */
  readonly sourceSha256: string;
  /** SHA-256 of each provider document the time-of-day factors were read from. */
  readonly multiplierSourceSha256: Readonly<Record<CatalogProviderId, string>>;
  /** SHA-256 of `JSON.stringify` of the shipped model list. */
  readonly snapshotSha256: string;
  readonly modelCounts: Readonly<Record<CatalogProviderId, number>>;
}

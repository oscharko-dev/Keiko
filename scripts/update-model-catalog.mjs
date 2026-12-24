#!/usr/bin/env node
// Refreshes the model catalogue that ships with Keiko (#4980, epic #4978) from models.dev.
//
//   node scripts/update-model-catalog.mjs
//   node scripts/update-model-catalog.mjs --from-dir <dir> --source-date <YYYY-MM-DD>
//
// A maintainer runs it; the product never does and never reaches models.dev. It reads
// https://models.dev/api.json (the v1 API) for the facts and, from each provider's v2 document, only
// the peak-hour price factors that v1 leaves out. `--from-dir` reads `api.json` and
// `v2-<provider>.json` from a folder instead. Every kept value is checked; malformed, truncated or
// unreachable input fails before anything is written, including an unknown, empty or unreadable
// price condition, an unknown factor shape on a peak-hour multiplier, a context_over_200k price that
// repeats no context tier and a model missing from its provider's v2 document; so does a target
// that is not a snapshot.
// The snapshot is canonical (sorted, fixed field order, formatted with the repository's Prettier)
// and is left untouched when its data and its rendering did not change, so two runs on the same
// input change nothing. `--allow-shrink` permits a provider to lose more than half of its models
// (the guard compares counts, not ids). `--out <path>` writes elsewhere (tests).

import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { format, resolveConfig } from "prettier";

import { sha256 } from "./lib/digest.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const CATALOG_PROVIDERS = Object.freeze(["anthropic", "deepseek", "google", "openai"]);
export const SOURCE_URL = "https://models.dev/api.json";
export const MULTIPLIER_SOURCE_URL =
  "https://models.dev/experimental/v2.0/providers/{provider}.json";
export const SNAPSHOT_PATH = join(
  REPO_ROOT,
  "packages/keiko-model-gateway/src/model-catalog/snapshot.generated.ts",
);

const MAX_SOURCE_BYTES = 32 * 1024 * 1024;
const MAX_PROVIDER_BYTES = 4 * 1024 * 1024;
const MAX_TOKENS = 100_000_000;
const MAX_PRICE = 100_000;
const MAX_FACTOR = 100;
const MAX_LIST = 64;
const MAX_CONDITION_DEPTH = 16;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;
const WORD_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/u;
const DATE_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\d|3[01]))?$/u;
// Control, format (bidi overrides, zero-width) and line or paragraph separator characters: a name
// lands in a checked-in source file and in the interface, where they could disguise text.
const UNSAFE_NAME_CHARACTER = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const FORBIDDEN_KEYS = Object.freeze(["__proto__", "constructor", "prototype"]);

// Every condition key the v2 schema knows (models.dev packages/core/src/schema-v2.ts). A key outside
// this list fails the run: the script cannot tell whether it is about time and never guesses.
const KNOWN_CONDITION_KEYS = new Set([
  "context",
  "duration",
  "megapixels",
  "input_images",
  "service_tier",
  "region",
  "date",
  "utc_days",
  "utc_hours",
  "holiday",
  "thinking",
  "resolution",
  "quality",
  "aspect_ratio",
  "generate_audio",
  "mode",
  "input_video",
  "fps",
  "steps",
  "search_context_size",
  "speaker_labels",
  "keyterms_prompt",
  "domain",
  "websocket",
  "style",
  "voice_control",
  "batch",
]);
const TIME_OF_DAY_KEYS = new Set(["utc_days", "utc_hours", "holiday"]);
const CONDITION_COMBINATORS = new Set(["all", "any", "not"]);
// The comparisons a condition value may make. Anything else, an empty value included, fails the
// run: an unreadable condition could apply always.
// The models.dev v2 schema (CostConditionV2) also allows `min_items` with a whole count.
const CONDITION_OPERATORS = new Set(["equals", "in", "gt", "gte", "lt", "lte", "min_items"]);
// Keys the schema lets compare only for equality or membership (`batch` has its own rule below).
const EQUALITY_ONLY_KEYS = new Set(["utc_days", "holiday", "service_tier", "search_context_size"]);
const EQUALITY_OPERATORS = new Set(["equals", "in"]);
// A factor object names the cost parts it scales (`{ text = 2, audio = 2 }`); inside `text`, only
// the input and output sides are known. Any other key fails the run rather than be skipped.
const FACTOR_KEYS = new Set(["text", "image", "audio", "video", "web_search"]);
const TEXT_FACTOR_KEYS = new Set(["input", "output"]);

export class CatalogUpdateError extends Error {}

function fail(reason) {
  throw new CatalogUpdateError(reason);
}

/** Source text quoted in a message: JSON-escaped and short, so it cannot fake output lines. */
function quoted(value) {
  return JSON.stringify(String(value).slice(0, 64));
}

function withoutUndefined(entries) {
  return Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));
}

function requireRecord(value, where) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(`${where} is not an object`);
  }
  const forbidden = FORBIDDEN_KEYS.find((key) => Object.hasOwn(value, key));
  if (forbidden !== undefined) fail(`${where} carries the forbidden key ${forbidden}`);
  return value;
}

function requireKnownKeys(record, known, where) {
  const unknown = Object.keys(record).find((key) => !known.has(key));
  if (unknown !== undefined) fail(`${where} names the unknown key ${quoted(unknown)}`);
}

function requireArray(value, where) {
  if (!Array.isArray(value)) fail(`${where} is not a list`);
  if (value.length > MAX_LIST) fail(`${where} has more than ${String(MAX_LIST)} items`);
  return value;
}

function requireBoolean(value, where) {
  if (typeof value !== "boolean") fail(`${where} is not a boolean`);
  return value;
}

function optionalBoolean(value, where) {
  return value === undefined ? undefined : requireBoolean(value, where);
}

function requireNumber(value, maximum, where) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > maximum) {
    fail(`${where} is not a number between 0 and ${String(maximum)}`);
  }
  return value;
}

function optionalPrice(value, where) {
  return value === undefined ? undefined : requireNumber(value, MAX_PRICE, where);
}

function requireTokens(value, where) {
  if (!Number.isInteger(requireNumber(value, MAX_TOKENS, where))) fail(`${where} is not whole`);
  return value;
}

function optionalTokens(value, where) {
  return value === undefined ? undefined : requireTokens(value, where);
}

// models.dev writes 0 where a limit does not apply (an image model has no context window). A zero
// is no usable statement about a window, so it stays absent rather than look like one.
function optionalLimit(value, where) {
  const tokens = optionalTokens(value, where);
  return tokens === 0 ? undefined : tokens;
}

function requireWord(value, where) {
  if (typeof value !== "string" || !WORD_PATTERN.test(value)) fail(`${where} is not a short word`);
  return value;
}

function optionalWord(value, where) {
  return value === undefined ? undefined : requireWord(value, where);
}

function requireWords(value, where) {
  const words = requireArray(value, where).map((item, index) =>
    requireWord(item, `${where}[${index}]`),
  );
  if (new Set(words).size !== words.length) fail(`${where} repeats a value`);
  return words;
}

function isCalendarDate(value) {
  const match = DATE_PATTERN.exec(value);
  if (match === null) return false;
  if (match[3] === undefined) return true;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return new Date(Date.UTC(year, month - 1, day)).getUTCDate() === day;
}

function optionalDate(value, where) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !isCalendarDate(value)) fail(`${where} is not a date`);
  return value;
}

function requireName(value, where) {
  if (typeof value !== "string" || value.trim() === "" || value.length > 200) {
    fail(`${where} is not a name`);
  }
  if (UNSAFE_NAME_CHARACTER.test(value)) fail(`${where} carries a control or format character`);
  return value;
}

function compareText(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function limitFields(value, where) {
  if (value === undefined) return {};
  const limit = requireRecord(value, where);
  return {
    contextWindow: optionalLimit(limit.context, `${where}.context`),
    inputLimit: optionalLimit(limit.input, `${where}.input`),
    outputLimit: optionalLimit(limit.output, `${where}.output`),
  };
}

function budgetTokens(option, where) {
  const budget = withoutUndefined({
    min: optionalTokens(option.min, `${where}.min`),
    max: optionalTokens(option.max, `${where}.max`),
  });
  if (budget.min !== undefined && budget.max !== undefined && budget.min > budget.max) {
    fail(`${where}.min is above its max`);
  }
  return Object.keys(budget).length === 0 ? undefined : budget;
}

function reasoningOption(option, where, fields) {
  if (option.type === "toggle") return { ...fields, toggle: true };
  if (option.type === "effort") {
    return { ...fields, efforts: requireWords(option.values, `${where}.values`) };
  }
  if (option.type === "budget_tokens") {
    return { ...fields, budgetTokens: budgetTokens(option, where) };
  }
  return fail(`${where}.type ${quoted(option.type)} is not a known reasoning option`);
}

function reasoningOptionFields(value, where) {
  if (value === undefined) return {};
  const seen = new Set();
  let fields = {};
  for (const [index, item] of requireArray(value, where).entries()) {
    const option = requireRecord(item, `${where}[${index}]`);
    if (seen.has(option.type)) fail(`${where} repeats the option ${quoted(option.type)}`);
    seen.add(option.type);
    fields = reasoningOption(option, `${where}[${index}]`, fields);
  }
  return fields;
}

function interleavedFields(value, where) {
  if (value === undefined || value === false) return {};
  if (value === true) return { interleaved: true };
  const interleaved = requireRecord(value, where);
  return { interleaved: true, interleavedField: requireWord(interleaved.field, `${where}.field`) };
}

function reasoningFields(model, where) {
  const supported = requireBoolean(model.reasoning, `${where}.reasoning`);
  const fields = {
    ...reasoningOptionFields(model.reasoning_options, `${where}.reasoning_options`),
    ...interleavedFields(model.interleaved, `${where}.interleaved`),
  };
  if (!supported && Object.values(fields).some((field) => field !== undefined)) {
    fail(`${where} states reasoning controls for a model without reasoning`);
  }
  return withoutUndefined({
    supported,
    toggle: fields.toggle,
    efforts: fields.efforts,
    budgetTokens: fields.budgetTokens,
    interleaved: fields.interleaved,
    interleavedField: fields.interleavedField,
  });
}

// Modalities carry no order, so they are sorted; effort values keep the provider's order.
function optionalModalities(value, where) {
  return value === undefined ? undefined : requireWords(value, where).toSorted(compareText);
}

function modalityFields(value, where) {
  if (value === undefined) return {};
  const modalities = requireRecord(value, where);
  const input = optionalModalities(modalities.input, `${where}.input`);
  return {
    inputModalities: input,
    outputModalities: optionalModalities(modalities.output, `${where}.output`),
    imageInput: input === undefined ? undefined : input.includes("image"),
  };
}

function tokenPrices(prices, where) {
  return {
    input: requireNumber(prices.input, MAX_PRICE, `${where}.input`),
    output: requireNumber(prices.output, MAX_PRICE, `${where}.output`),
    reasoning: optionalPrice(prices.reasoning, `${where}.reasoning`),
    cacheRead: optionalPrice(prices.cache_read, `${where}.cache_read`),
    cacheWrite: optionalPrice(prices.cache_write, `${where}.cache_write`),
  };
}

function contextTier(value, where) {
  const tier = requireRecord(value, where);
  const band = requireRecord(tier.tier, `${where}.tier`);
  if (band.type !== "context") fail(`${where}.tier.type is not "context"`);
  const fromContextTokens = requireTokens(band.size, `${where}.tier.size`);
  return withoutUndefined({ fromContextTokens, ...tokenPrices(tier, where) });
}

function contextTiers(value, where) {
  if (value === undefined) return undefined;
  const tiers = requireArray(value, where).map((item, index) =>
    contextTier(item, `${where}[${index}]`),
  );
  const sizes = tiers.map((tier) => tier.fromContextTokens);
  if (new Set(sizes).size !== sizes.length) fail(`${where} repeats a context size`);
  return tiers.toSorted((left, right) => left.fromContextTokens - right.fromContextTokens);
}

// `context_over_200k` is an older spelling of a context tier's prices. It must repeat a tier, so
// a higher price it alone states can never be lost.
function requireRepeatedTier(value, tiers, where) {
  if (value === undefined) return;
  const prices = withoutUndefined(tokenPrices(requireRecord(value, where), where));
  const repeats = (tiers ?? []).some((tier) =>
    Object.entries(prices).every(([key, price]) => tier[key] === price),
  );
  if (!repeats) fail(`${where} states prices no context tier carries`);
}

function pricingField(value, timeOfDayFactor, where) {
  if (value === undefined) return undefined;
  const cost = requireRecord(value, where);
  const tiers = contextTiers(cost.tiers, `${where}.tiers`);
  requireRepeatedTier(cost.context_over_200k, tiers, `${where}.context_over_200k`);
  return withoutUndefined({ ...tokenPrices(cost, where), contextTiers: tiers, timeOfDayFactor });
}

function isScalar(value) {
  return ["string", "number", "boolean"].includes(typeof value);
}

function isValidOperand(operator, operand) {
  if (operator === "in") {
    return Array.isArray(operand) && operand.length > 0 && operand.every(isScalar);
  }
  if (operator === "min_items") return Number.isInteger(operand) && operand >= 0;
  if (operator === "equals") return isScalar(operand);
  return typeof operand === "number" || typeof operand === "string";
}

// One comparison per condition value, as the schema has it, with an operator the key allows.
function requireConditionValue(key, value, where) {
  const operators = Object.keys(requireRecord(value, where));
  if (operators.length !== 1) fail(`${where} must make exactly one comparison`);
  const [operator] = operators;
  if (!CONDITION_OPERATORS.has(operator)) {
    fail(`${where} uses the unknown operator ${quoted(operator)}`);
  }
  if (EQUALITY_ONLY_KEYS.has(key) && !EQUALITY_OPERATORS.has(operator)) {
    fail(`${where} compares with ${operator}, which this condition does not allow`);
  }
  // `batch` compares only `equals` with a boolean (schema-v2 CostConditionsV2.batch).
  if (key === "batch" && (operator !== "equals" || typeof value.equals !== "boolean")) {
    fail(`${where} must compare equals with true or false`);
  }
  if (!isValidOperand(operator, value[operator])) {
    fail(`${where}.${operator} is not a valid comparison value`);
  }
}

function collectCombinator(key, condition, where, keys, depth) {
  const parts = key === "not" ? [condition] : requireArray(condition, `${where}.${key}`);
  if (parts.length === 0) fail(`${where}.${key} lists no condition`);
  parts.forEach((part, index) =>
    collectConditionKeys(part, `${where}.${key}[${index}]`, keys, depth + 1),
  );
}

function collectConditionKeys(value, where, keys, depth = 0) {
  if (depth > MAX_CONDITION_DEPTH) {
    fail(`${where} nests deeper than ${String(MAX_CONDITION_DEPTH)} levels`);
  }
  const when = requireRecord(value, where);
  if (Object.keys(when).length === 0) fail(`${where} names no price condition`);
  for (const [key, condition] of Object.entries(when)) {
    if (CONDITION_COMBINATORS.has(key)) {
      collectCombinator(key, condition, where, keys, depth);
    } else if (KNOWN_CONDITION_KEYS.has(key)) {
      requireConditionValue(key, condition, `${where}.${key}`);
      keys.add(key);
    } else {
      fail(`${where} names the unknown price condition ${quoted(key)}`);
    }
  }
  return keys;
}

// An empty condition, at any depth, would apply always; the script cannot place it and fails there.
function isTimeOfDayCondition(when, where) {
  const keys = collectConditionKeys(when, where, new Set());
  return [...keys].every((key) => TIME_OF_DAY_KEYS.has(key));
}

function factorSide(text, name, where) {
  const value = text[name];
  if (value === undefined) return 1;
  if (typeof value === "object" && value !== null) {
    fail(`${where}.text.${name} uses an unsupported factor side shape`);
  }
  return requireNumber(value, MAX_FACTOR, `${where}.text.${name}`);
}

// A plain factor scales every price; an object scales only the cost parts it names, so a factor
// without `text` leaves the text prices as they are. The input side also covers the cache write
// price, the output side the reasoning price.
function textFactors(value, where) {
  if (typeof value === "number") {
    const factor = requireNumber(value, MAX_FACTOR, where);
    return { input: factor, output: factor };
  }
  const factor = requireRecord(value, where);
  requireKnownKeys(factor, FACTOR_KEYS, where);
  if (factor.text === undefined) return undefined;
  if (typeof factor.text === "number") return textFactors(factor.text, `${where}.text`);
  const text = requireRecord(factor.text, `${where}.text`);
  requireKnownKeys(text, TEXT_FACTOR_KEYS, `${where}.text`);
  return { input: factorSide(text, "input", where), output: factorSide(text, "output", where) };
}

/**
 * The product of the factors above 1 that apply only at certain times (UTC hours, UTC weekdays,
 * holidays), per text price side. Service tier, batch, region, date and any other condition never
 * count. `undefined` when no such factor exists.
 */
export function timeOfDayFactor(value, where) {
  if (value === undefined) return undefined;
  let input = 1;
  let output = 1;
  for (const [index, item] of requireArray(value, where).entries()) {
    const multiplier = requireRecord(item, `${where}[${index}]`);
    if (!isTimeOfDayCondition(multiplier.when, `${where}[${index}].when`)) continue;
    const factors = textFactors(multiplier.factor, `${where}[${index}].factor`);
    if (factors === undefined) continue;
    input *= Math.max(factors.input, 1);
    output *= Math.max(factors.output, 1);
  }
  return input === 1 && output === 1 ? undefined : { input, output };
}

function toCatalogModel(provider, id, value, factor) {
  const where = `${provider}/${id}`;
  const model = requireRecord(value, where);
  if (model.id !== undefined && model.id !== id) fail(`${where}.id differs from its key`);
  return withoutUndefined({
    provider,
    id,
    name: requireName(model.name, `${where}.name`),
    type: optionalWord(model.type, `${where}.type`),
    status: optionalWord(model.status, `${where}.status`),
    ...limitFields(model.limit, `${where}.limit`),
    toolCalling: requireBoolean(model.tool_call, `${where}.tool_call`),
    structuredOutput: optionalBoolean(model.structured_output, `${where}.structured_output`),
    reasoning: reasoningFields(model, where),
    ...modalityFields(model.modalities, `${where}.modalities`),
    pricing: pricingField(model.cost, factor, `${where}.cost`),
    releaseDate: optionalDate(model.release_date, `${where}.release_date`),
    lastUpdated: optionalDate(model.last_updated, `${where}.last_updated`),
  });
}

function parseJsonBytes(bytes, where) {
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return fail(`${where} is not valid JSON`);
    throw error;
  }
}

function v2Multipliers(v2Models, id, where) {
  if (!Object.hasOwn(v2Models, id)) fail(`${where} is missing from the provider's v2 document`);
  const cost = requireRecord(v2Models[id], `${where} (v2)`).cost;
  if (cost === undefined) return undefined;
  return requireRecord(cost, `${where} (v2).cost`).multipliers;
}

function providerModels(provider, api, v2Bytes) {
  const v1 = requireRecord(requireRecord(api[provider], provider).models, `${provider}.models`);
  const ids = Object.keys(v1).toSorted(compareText);
  if (ids.length === 0) fail(`${provider} lists no models`);
  const v2 = requireRecord(parseJsonBytes(v2Bytes, `v2-${provider}.json`), `v2-${provider}.json`);
  const v2Models = requireRecord(v2.models, `v2-${provider}.json models`);
  return ids.map((id) => {
    if (!ID_PATTERN.test(id)) fail(`${provider} model id ${quoted(id)} is not a model id`);
    const where = `${provider}/${id}`;
    const factor = timeOfDayFactor(v2Multipliers(v2Models, id, where), `${where} (v2) multipliers`);
    return toCatalogModel(provider, id, v1[id], factor);
  });
}

/** Builds the checked catalogue and its provenance from the raw source bytes. */
export function buildCatalog({ apiBytes, providerBytes, sourceDate }) {
  if (typeof sourceDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(sourceDate)) {
    fail("the source date is not YYYY-MM-DD");
  }
  if (!isCalendarDate(sourceDate)) fail("the source date is not a calendar day");
  const api = requireRecord(parseJsonBytes(apiBytes, "api.json"), "api.json");
  const models = [];
  const modelCounts = {};
  const multiplierSourceSha256 = {};
  for (const provider of CATALOG_PROVIDERS) {
    const entries = providerModels(provider, api, providerBytes[provider]);
    models.push(...entries);
    modelCounts[provider] = entries.length;
    multiplierSourceSha256[provider] = sha256(providerBytes[provider]);
  }
  const provenance = {
    sourceUrl: SOURCE_URL,
    multiplierSourceUrl: MULTIPLIER_SOURCE_URL,
    sourceDate,
    sourceSha256: sha256(apiBytes),
    multiplierSourceSha256,
    snapshotSha256: sha256(JSON.stringify(models)),
    modelCounts,
  };
  return { models, provenance };
}

/**
 * The snapshot module's source text, formatted with the repository's Prettier settings (resolved for
 * the shipped snapshot's path, so a copy written elsewhere has the same bytes).
 */
export async function renderSnapshot({ models, provenance }) {
  const text = [
    "// GENERATED by scripts/update-model-catalog.mjs from models.dev. Do not edit by hand: run the",
    "// script and review the diff (#4980).",
    "//",
    "// Data: models.dev (https://models.dev), MIT License, Copyright (c) 2025 models.dev. The full",
    "// licence notice ships in Keiko's NOTICE file.",
    "",
    'import type { CatalogModel, CatalogProvenance } from "./types.js";',
    "",
    `export const MODEL_CATALOG_PROVENANCE: CatalogProvenance = ${JSON.stringify(provenance)};`,
    "",
    `export const MODEL_CATALOG_MODELS: readonly CatalogModel[] = ${JSON.stringify(models)};`,
    "",
  ].join("\n");
  const options = (await resolveConfig(SNAPSHOT_PATH)) ?? {};
  return format(text, { ...options, parser: "typescript" });
}

async function boundedBytes(response, maximum, where) {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > maximum) fail(`${where} declares more than ${String(maximum)} bytes`);
  if (response.body === null) fail(`${where} has no body`);
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > maximum) fail(`${where} is larger than ${String(maximum)} bytes`);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, length);
}

async function download(url, maximum, fetchImpl) {
  const response = await fetchImpl(url, {
    redirect: "error",
    headers: { accept: "application/json" },
  });
  if (response.redirected === true) fail(`${url} redirected`);
  if (response.status !== 200) fail(`${url} answered HTTP ${String(response.status)}`);
  const bytes = await boundedBytes(response, maximum, url);
  return { bytes, headers: response.headers };
}

// The day the source served its data: `Last-Modified` when sent, otherwise `Date`.
function sourceDateFromHeaders(headers) {
  const value = headers.get("last-modified") ?? headers.get("date");
  const time = value === null ? Number.NaN : Date.parse(value);
  if (Number.isNaN(time)) fail(`${SOURCE_URL} sent no usable Last-Modified or Date header`);
  return new Date(time).toISOString().slice(0, 10);
}

/** Reads api.json and the four v2 provider documents from models.dev, in parallel. */
export async function fetchSources(fetchImpl) {
  const urls = CATALOG_PROVIDERS.map((p) => MULTIPLIER_SOURCE_URL.replace("{provider}", p));
  const [api, ...providers] = await Promise.all([
    download(SOURCE_URL, MAX_SOURCE_BYTES, fetchImpl),
    ...urls.map((url) => download(url, MAX_PROVIDER_BYTES, fetchImpl)),
  ]);
  const providerBytes = Object.fromEntries(
    CATALOG_PROVIDERS.map((provider, index) => [provider, providers[index].bytes]),
  );
  return { apiBytes: api.bytes, providerBytes, sourceDate: sourceDateFromHeaders(api.headers) };
}

function readBoundedFile(path, maximum) {
  if (!existsSync(path) || !statSync(path).isFile()) fail(`${path} is not a file`);
  const bytes = readFileSync(path);
  if (bytes.length > maximum) fail(`${path} is larger than ${String(maximum)} bytes`);
  return bytes;
}

/** Reads the same sources from a folder: `api.json` and `v2-<provider>.json`. */
export function readSourcesFromDir(directory, sourceDate) {
  const providerBytes = {};
  for (const provider of CATALOG_PROVIDERS) {
    providerBytes[provider] = readBoundedFile(
      join(directory, `v2-${provider}.json`),
      MAX_PROVIDER_BYTES,
    );
  }
  const apiBytes = readBoundedFile(join(directory, "api.json"), MAX_SOURCE_BYTES);
  return { apiBytes, providerBytes, sourceDate };
}

const VALUE_OPTIONS = new Map([
  ["--from-dir", "fromDir"],
  ["--source-date", "sourceDate"],
  ["--out", "out"],
]);

export function parseArgs(argv) {
  const options = { allowShrink: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--allow-shrink") {
      options.allowShrink = true;
      continue;
    }
    const name = VALUE_OPTIONS.get(argument);
    const value = argv[index + 1];
    if (name === undefined) fail(`unknown argument ${quoted(argument)}`);
    if (value === undefined || value.startsWith("--")) fail(`${argument} needs a value`);
    options[name] = value;
    index += 1;
  }
  if ((options.fromDir === undefined) !== (options.sourceDate === undefined)) {
    fail("--from-dir and --source-date go together");
  }
  return options;
}

function requireSnapshotShape(module, target) {
  const models = module.MODEL_CATALOG_MODELS;
  const provenance = module.MODEL_CATALOG_PROVENANCE;
  const shaped =
    Array.isArray(models) &&
    typeof provenance === "object" &&
    provenance !== null &&
    typeof provenance.snapshotSha256 === "string" &&
    typeof provenance.modelCounts === "object" &&
    provenance.modelCounts !== null;
  if (!shaped) fail(`${target} is not a model catalogue snapshot`);
  return { models, provenance };
}

/** The snapshot currently on disk with its text, or undefined when there is none yet. */
export async function readCurrentSnapshot(target) {
  if (!existsSync(target)) return undefined;
  const bytes = readFileSync(target);
  const url = `${pathToFileURL(target).href}?sha256=${sha256(bytes)}`;
  const snapshot = requireSnapshotShape(await import(url), target);
  return { ...snapshot, text: bytes.toString("utf8") };
}

function guardShrink(current, next, allowShrink) {
  if (current === undefined || allowShrink) return;
  for (const provider of CATALOG_PROVIDERS) {
    const before = current.provenance.modelCounts[provider] ?? 0;
    const after = next.provenance.modelCounts[provider];
    if (after * 2 < before) {
      fail(`${provider} would shrink from ${String(before)} to ${String(after)} models`);
    }
  }
}

/** Model ids added, removed and changed between two model lists. */
export function diffModels(before, after) {
  const key = (model) => `${model.provider}/${model.id}`;
  const old = new Map(before.map((model) => [key(model), JSON.stringify(model)]));
  const fresh = new Map(after.map((model) => [key(model), JSON.stringify(model)]));
  return {
    added: [...fresh.keys()].filter((id) => !old.has(id)),
    removed: [...old.keys()].filter((id) => !fresh.has(id)),
    changed: [...fresh.keys()].filter((id) => old.has(id) && old.get(id) !== fresh.get(id)),
  };
}

/**
 * Removes a temporary file after a failed write. If that fails too, the clean-up error becomes the
 * original error's cause, or both are returned in an AggregateError when the original is no Error or
 * already has a cause.
 */
export function removeAfterFailure(temporary, error, remove) {
  try {
    remove(temporary, { force: true });
  } catch (cleanup) {
    if (error instanceof Error && error.cause === undefined) {
      error.cause = cleanup;
      return error;
    }
    return new AggregateError([error, cleanup], "the write failed and its clean-up failed too");
  }
  return error;
}

/**
 * Writes through a fresh temporary file in the same folder, then renames it over the target. A file
 * already at the temporary path is never followed, overwritten or removed; a failed clean-up of its
 * own temporary file never hides the original error (see removeAfterFailure). `suffix` and `remove`
 * are injectable for tests.
 */
export function writeAtomically(target, text, { suffix = randomUUID, remove = rmSync } = {}) {
  const temporary = `${target}.${suffix()}.tmp`;
  const descriptor = openSync(temporary, "wx");
  try {
    try {
      writeFileSync(descriptor, text, "utf8");
    } finally {
      closeSync(descriptor);
    }
    renameSync(temporary, target);
  } catch (error) {
    throw removeAfterFailure(temporary, error, remove);
  }
}

// Current when the file's own models match its recorded digest and the new data, its source URLs and
// counts match, and the file is exactly what this script renders for it, so a hand edit to the
// models, URLs or counts or a change to the rendering still gets rewritten. The recorded source date
// and source digests are kept on purpose: a run on another day over the same data changes nothing.
async function isCurrent(current, next) {
  if (current?.provenance.snapshotSha256 !== next.provenance.snapshotSha256) return false;
  if (sha256(JSON.stringify(current.models)) !== current.provenance.snapshotSha256) return false;
  const { provenance } = current;
  const sameSource =
    provenance.sourceUrl === next.provenance.sourceUrl &&
    provenance.multiplierSourceUrl === next.provenance.multiplierSourceUrl &&
    JSON.stringify(provenance.modelCounts) === JSON.stringify(next.provenance.modelCounts);
  return sameSource && current.text === (await renderSnapshot(current));
}

function reportCounts(log, next) {
  const counts = CATALOG_PROVIDERS.map((p) => `${p} ${String(next.provenance.modelCounts[p])}`);
  log(`update-model-catalog: models ${counts.join(", ")}`);
}

function reportChanges(log, changes) {
  for (const [kind, ids] of Object.entries(changes)) {
    if (ids.length > 0) log(`update-model-catalog: ${kind} ${ids.join(", ")}`);
  }
}

function loadSources(options, fetchImpl) {
  return options.fromDir === undefined
    ? fetchSources(fetchImpl ?? globalThis.fetch)
    : readSourcesFromDir(options.fromDir, options.sourceDate);
}

/** Runs the refresh. Resolves to the process exit code; throws CatalogUpdateError on bad input. */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log ?? console.log;
  const options = parseArgs(argv);
  const next = buildCatalog(await loadSources(options, deps.fetchImpl));
  const target = options.out ?? SNAPSHOT_PATH;
  const current = await readCurrentSnapshot(target);
  guardShrink(current, next, options.allowShrink);
  reportCounts(log, next);
  if (await isCurrent(current, next)) {
    log("update-model-catalog: PASS — the snapshot is current, nothing written");
    return 0;
  }
  writeAtomically(target, await renderSnapshot(next));
  reportChanges(log, diffModels(current?.models ?? [], next.models));
  log(`update-model-catalog: PASS — wrote snapshot ${next.provenance.snapshotSha256}`);
  return 0;
}

if (isMainModule(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      const reason = error instanceof CatalogUpdateError ? error.message : String(error);
      console.error(`update-model-catalog: FAIL — ${reason}`);
      process.exitCode = 1;
    },
  );
}

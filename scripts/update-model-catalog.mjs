#!/usr/bin/env node
// Refreshes the model catalogue that ships with Keiko (#4980, epic #4978) from models.dev.
//
//   node scripts/update-model-catalog.mjs
//   node scripts/update-model-catalog.mjs --from-dir <dir> --source-date <YYYY-MM-DD>
//
// A maintainer runs it; the product never does and never reaches models.dev. It reads
// https://models.dev/api.json (the v1 API) for the facts and, from each provider's v2 document, only
// the peak-hour price factors that v1 leaves out. `--from-dir` reads `api.json` and
// `v2-<provider>.json` from a folder instead. Every kept value is checked; malformed or truncated
// input fails before anything is written. The snapshot is canonical (sorted, fixed field order,
// formatted with the repository's Prettier) and is left untouched when its data did not change, so
// two runs on the same input change nothing. `--allow-shrink` permits a provider to lose more than
// half of its models. `--out <path>` writes elsewhere (tests).

import { Buffer } from "node:buffer";
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;
const WORD_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/u;
const DATE_PATTERN = /^\d{4}-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?$/u;
const SOURCE_DATE_PATTERN = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u;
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

export class CatalogUpdateError extends Error {}

function fail(reason) {
  throw new CatalogUpdateError(reason);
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

// models.dev writes 0 where a limit does not apply (an image model has no context window). A zero
// is no usable statement about a window, so it stays absent rather than look like one.
function optionalLimit(value, where) {
  if (value === undefined) return undefined;
  const tokens = requireTokens(value, where);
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

function optionalDate(value, where) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !DATE_PATTERN.test(value)) fail(`${where} is not a date`);
  return value;
}

function requireName(value, where) {
  if (typeof value !== "string" || value.trim() === "" || value.length > 200) {
    fail(`${where} is not a name`);
  }
  if (/\p{Cc}/u.test(value)) fail(`${where} carries a control character`);
  return value;
}

function requireId(value, where) {
  if (!ID_PATTERN.test(value)) fail(`${where} is not a model id`);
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
    min: option.min === undefined ? undefined : requireTokens(option.min, `${where}.min`),
    max: option.max === undefined ? undefined : requireTokens(option.max, `${where}.max`),
  });
  return Object.keys(budget).length === 0 ? undefined : budget;
}

function reasoningOption(option, where, fields) {
  if (option.type === "toggle") return { ...fields, toggle: true };
  if (option.type === "effort")
    return { ...fields, efforts: requireWords(option.values, `${where}.values`) };
  if (option.type === "budget_tokens")
    return { ...fields, budgetTokens: budgetTokens(option, where) };
  return fail(`${where}.type is not a known reasoning option`);
}

function reasoningOptionFields(value, where) {
  if (value === undefined) return {};
  const seen = new Set();
  let fields = {};
  for (const [index, item] of requireArray(value, where).entries()) {
    const option = requireRecord(item, `${where}[${index}]`);
    if (seen.has(option.type)) fail(`${where} repeats the option ${String(option.type)}`);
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
  const fields = {
    supported: requireBoolean(model.reasoning, `${where}.reasoning`),
    ...reasoningOptionFields(model.reasoning_options, `${where}.reasoning_options`),
    ...interleavedFields(model.interleaved, `${where}.interleaved`),
  };
  return withoutUndefined({
    supported: fields.supported,
    toggle: fields.toggle,
    efforts: fields.efforts,
    budgetTokens: fields.budgetTokens,
    interleaved: fields.interleaved,
    interleavedField: fields.interleavedField,
  });
}

function modalityFields(value, where) {
  if (value === undefined) return {};
  const modalities = requireRecord(value, where);
  const input =
    modalities.input === undefined ? undefined : requireWords(modalities.input, `${where}.input`);
  const output =
    modalities.output === undefined
      ? undefined
      : requireWords(modalities.output, `${where}.output`);
  return {
    inputModalities: input,
    outputModalities: output,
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

function pricingField(value, timeOfDayFactor, where) {
  if (value === undefined) return undefined;
  const cost = requireRecord(value, where);
  return withoutUndefined({
    ...tokenPrices(cost, where),
    contextTiers: contextTiers(cost.tiers, `${where}.tiers`),
    timeOfDayFactor,
  });
}

function collectConditionKeys(value, where, keys) {
  const when = requireRecord(value, where);
  for (const [key, condition] of Object.entries(when)) {
    if (CONDITION_COMBINATORS.has(key)) {
      const parts = key === "not" ? [condition] : requireArray(condition, `${where}.${key}`);
      parts.forEach((part, index) => collectConditionKeys(part, `${where}.${key}[${index}]`, keys));
    } else if (KNOWN_CONDITION_KEYS.has(key)) {
      requireRecord(condition, `${where}.${key}`);
      keys.add(key);
    } else {
      fail(`${where} names the unknown price condition ${key}`);
    }
  }
  return keys;
}

function isTimeOfDayCondition(when, where) {
  const keys = collectConditionKeys(when, where, new Set());
  return keys.size > 0 && [...keys].every((key) => TIME_OF_DAY_KEYS.has(key));
}

// A plain factor scales every price; an object scales only the prices it names, so a factor
// without `text` leaves the text prices as they are.
function textFactors(value, where) {
  if (typeof value === "number") {
    const factor = requireNumber(value, MAX_FACTOR, where);
    return { input: factor, output: factor };
  }
  const text = requireRecord(value, where).text;
  if (text === undefined) return undefined;
  if (typeof text === "number") return textFactors(text, `${where}.text`);
  const sides = requireRecord(text, `${where}.text`);
  const side = (name) =>
    sides[name] === undefined ? 1 : requireNumber(sides[name], MAX_FACTOR, `${where}.text.${name}`);
  return { input: side("input"), output: side("output") };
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
    if (error instanceof SyntaxError) return fail(`${where} is not complete JSON`);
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
    const where = `${provider}/${requireId(id, `${provider} model id ${JSON.stringify(id)}`)}`;
    const factor = timeOfDayFactor(v2Multipliers(v2Models, id, where), `${where} (v2) multipliers`);
    return toCatalogModel(provider, id, v1[id], factor);
  });
}

/** Builds the checked catalogue and its provenance from the raw source bytes. */
export function buildCatalog({ apiBytes, providerBytes, sourceDate }) {
  if (typeof sourceDate !== "string" || !SOURCE_DATE_PATTERN.test(sourceDate)) {
    fail("the source date is not YYYY-MM-DD");
  }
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
    "// licence notice ships in the repository's NOTICE file.",
    "",
    'import type { CatalogModel, CatalogProvenance } from "./types.js";',
    "",
    `export const MODEL_CATALOG_PROVENANCE: CatalogProvenance = ${JSON.stringify(provenance)};`,
    "",
    `export const MODEL_CATALOG_MODELS: CatalogModel[] = ${JSON.stringify(models)};`,
    "",
  ].join("\n");
  const options = (await resolveConfig(SNAPSHOT_PATH)) ?? {};
  return format(text, { ...options, parser: "typescript" });
}

async function boundedBytes(response, maximum, where) {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > maximum) fail(`${where} declares more than ${String(maximum)} bytes`);
  if (response.body === null) fail(`${where} has no body`);
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    // NOSONAR javascript:S9382 -- each read consumes the same stream and remaining byte budget.
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > maximum) fail(`${where} is larger than ${String(maximum)} bytes`);
      chunks.push(Buffer.from(next.value));
    }
    return Buffer.concat(chunks, length);
  } finally {
    await reader.cancel();
  }
}

async function download(url, maximum, fetchImpl) {
  const response = await fetchImpl(url, {
    redirect: "error",
    headers: { accept: "application/json" },
  });
  if (response.redirected === true) fail(`${url} redirected`);
  if (response.status !== 200) fail(`${url} answered HTTP ${String(response.status)}`);
  return { bytes: await boundedBytes(response, maximum, url), date: response.headers.get("date") };
}

function sourceDateFromHeader(value) {
  const time = value === null ? Number.NaN : Date.parse(value);
  if (Number.isNaN(time)) fail(`${SOURCE_URL} sent no usable Date header`);
  return new Date(time).toISOString().slice(0, 10);
}

/** Reads api.json and the four v2 provider documents from models.dev. */
export async function fetchSources(fetchImpl) {
  const api = await download(SOURCE_URL, MAX_SOURCE_BYTES, fetchImpl);
  const providerBytes = {};
  for (const provider of CATALOG_PROVIDERS) {
    const url = MULTIPLIER_SOURCE_URL.replace("{provider}", provider);
    providerBytes[provider] = (await download(url, MAX_PROVIDER_BYTES, fetchImpl)).bytes;
  }
  return { apiBytes: api.bytes, providerBytes, sourceDate: sourceDateFromHeader(api.date) };
}

function readBoundedFile(path, maximum) {
  if (!existsSync(path)) fail(`${path} does not exist`);
  if (statSync(path).size > maximum) fail(`${path} is larger than ${String(maximum)} bytes`);
  return readFileSync(path);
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
    if (name === undefined) fail(`unknown argument ${argument}`);
    if (value === undefined || value.startsWith("--")) fail(`${argument} needs a value`);
    options[name] = value;
    index += 1;
  }
  if ((options.fromDir === undefined) !== (options.sourceDate === undefined)) {
    fail("--from-dir and --source-date go together");
  }
  return options;
}

/** The snapshot currently on disk, or undefined when there is none yet. */
export async function readCurrentSnapshot(target) {
  if (!existsSync(target)) return undefined;
  const bytes = readFileSync(target);
  const url = `${pathToFileURL(target).href}?sha256=${sha256(bytes)}`;
  const module = await import(url);
  return { models: module.MODEL_CATALOG_MODELS, provenance: module.MODEL_CATALOG_PROVENANCE };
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

function writeAtomically(target, text) {
  const temporary = `${target}.${String(process.pid)}.tmp`;
  try {
    writeFileSync(temporary, text, "utf8");
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function report(log, next, changes) {
  const counts = CATALOG_PROVIDERS.map((p) => `${p} ${String(next.provenance.modelCounts[p])}`);
  log(`update-model-catalog: models ${counts.join(", ")}`);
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
  if (current?.provenance.snapshotSha256 === next.provenance.snapshotSha256) {
    log("update-model-catalog: PASS — the snapshot is current, nothing written");
    return 0;
  }
  writeAtomically(target, await renderSnapshot(next));
  report(log, next, diffModels(current?.models ?? [], next.models));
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

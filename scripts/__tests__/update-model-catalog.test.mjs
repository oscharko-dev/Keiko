// Tests for scripts/update-model-catalog.mjs (#4980). Hermetic: inputs are small synthetic documents
// shaped after the field list in the models.dev README ("API Reference",
// https://github.com/anomalyco/models.dev#api-reference) and the v2 cost schema
// (packages/core/src/schema-v2.ts in the same repository); fetch is a stub; files go to a fresh
// temporary folder.

import { Buffer } from "node:buffer";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, resolveConfig } from "prettier";
import { afterEach, describe, expect, it } from "vitest";

import { checkProperty } from "../../tests/support/property-testing.ts";
import {
  buildCatalog,
  CatalogUpdateError,
  diffModels,
  fetchSources,
  main,
  parseArgs,
  readCurrentSnapshot,
  removeAfterFailure,
  renderSnapshot,
  SNAPSHOT_PATH,
  timeOfDayFactor,
  writeAtomically,
} from "../update-model-catalog.mjs";

const PROVIDERS = ["anthropic", "deepseek", "google", "openai"];
const SOURCE_DATE = "2026-12-24";
const PEAK_HOURS = {
  utc_days: { in: ["mon", "tue", "wed", "thu", "fri"] },
  any: [{ all: [{ utc_hours: { gte: "01:00" } }, { utc_hours: { lt: "04:00" } }] }],
  not: { holiday: { equals: "CN" } },
};

function v1Model(id, overrides = {}) {
  return {
    id,
    name: `Model ${id}`,
    attachment: false,
    reasoning: false,
    tool_call: true,
    release_date: "2026-01-02",
    last_updated: "2026-02-03",
    modalities: { input: ["text"], output: ["text"] },
    open_weights: false,
    limit: { context: 128_000, output: 8_192 },
    cost: { input: 1, output: 2 },
    ...overrides,
  };
}

function fixture() {
  const api = {};
  const v2 = {};
  for (const provider of PROVIDERS) {
    const ids = [`${provider}-b`, `${provider}-a`];
    api[provider] = {
      id: provider,
      name: provider,
      models: Object.fromEntries(ids.map((id) => [id, v1Model(id)])),
    };
    v2[provider] = {
      id: provider,
      name: provider,
      models: Object.fromEntries(ids.map((id) => [id, { id }])),
    };
  }
  return { api, v2 };
}

function sourcesOf({ api, v2 }, apiText = JSON.stringify(api)) {
  return {
    apiBytes: Buffer.from(apiText),
    providerBytes: Object.fromEntries(
      PROVIDERS.map((p) => [p, Buffer.from(JSON.stringify(v2[p]))]),
    ),
    sourceDate: SOURCE_DATE,
  };
}

function build(mutate) {
  const documents = fixture();
  mutate?.(documents);
  return buildCatalog(sourcesOf(documents));
}

function model(catalog, provider, id) {
  return catalog.models.find((entry) => entry.provider === provider && entry.id === id);
}

function withMultipliers(multipliers) {
  return build(({ v2 }) => {
    v2.deepseek.models["deepseek-a"].cost = { multipliers };
  });
}

const temporaryRoots = [];

function temporaryFolder() {
  const root = mkdtempSync(join(tmpdir(), "update-model-catalog-"));
  temporaryRoots.push(root);
  return root;
}

function writeSources(documents, apiText = JSON.stringify(documents.api)) {
  const folder = temporaryFolder();
  writeFileSync(join(folder, "api.json"), apiText);
  for (const provider of PROVIDERS) {
    writeFileSync(join(folder, `v2-${provider}.json`), JSON.stringify(documents.v2[provider]));
  }
  return folder;
}

async function run(args) {
  const lines = [];
  const code = await main(args, { log: (line) => lines.push(line) });
  return { code, lines };
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("buildCatalog", () => {
  it("keeps the four providers, sorted by provider and id, with provenance", () => {
    const catalog = build(({ api }) => {
      api.mistral = { models: { other: v1Model("other") } };
    });
    expect(catalog.models.map((entry) => `${entry.provider}/${entry.id}`)).toEqual(
      PROVIDERS.flatMap((p) => [`${p}/${p}-a`, `${p}/${p}-b`]),
    );
    expect(catalog.provenance).toMatchObject({
      sourceUrl: "https://models.dev/api.json",
      sourceDate: SOURCE_DATE,
      modelCounts: { anthropic: 2, deepseek: 2, google: 2, openai: 2 },
    });
    expect(catalog.provenance.sourceSha256).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("maps the stated fields and leaves unstated ones absent", () => {
    const catalog = build(({ api }) => {
      api.deepseek.models["deepseek-a"] = v1Model("deepseek-a", {
        type: "embedding",
        status: "beta",
        structured_output: true,
        reasoning: true,
        reasoning_options: [
          { type: "toggle" },
          { type: "effort", values: ["low", "high", "max"] },
          { type: "budget_tokens", min: 0, max: 24_576 },
        ],
        interleaved: { field: "reasoning_content" },
        modalities: { input: ["text", "image"], output: ["text"] },
        limit: { context: 1_048_576, input: 0, output: 393_216 },
        cost: {
          input: 0.66,
          output: 1.98,
          reasoning: 1.98,
          cache_read: 0.022,
          input_audio: 9,
          tiers: [
            { input: 3, output: 4, tier: { type: "context", size: 400_000 } },
            { input: 2, output: 3, cache_read: 0.1, tier: { type: "context", size: 200_000 } },
          ],
        },
      });
    });
    expect(model(catalog, "deepseek", "deepseek-a")).toEqual({
      provider: "deepseek",
      id: "deepseek-a",
      name: "Model deepseek-a",
      type: "embedding",
      status: "beta",
      contextWindow: 1_048_576,
      outputLimit: 393_216,
      toolCalling: true,
      structuredOutput: true,
      reasoning: {
        supported: true,
        toggle: true,
        efforts: ["low", "high", "max"],
        budgetTokens: { min: 0, max: 24_576 },
        interleaved: true,
        interleavedField: "reasoning_content",
      },
      inputModalities: ["image", "text"],
      outputModalities: ["text"],
      imageInput: true,
      pricing: {
        input: 0.66,
        output: 1.98,
        reasoning: 1.98,
        cacheRead: 0.022,
        contextTiers: [
          { fromContextTokens: 200_000, input: 2, output: 3, cacheRead: 0.1 },
          { fromContextTokens: 400_000, input: 3, output: 4 },
        ],
      },
      releaseDate: "2026-01-02",
      lastUpdated: "2026-02-03",
    });
  });

  it("states nothing about limits, modalities, prices or dates the source leaves out", () => {
    const catalog = build(({ api }) => {
      const bare = v1Model("openai-a");
      for (const key of ["limit", "modalities", "cost", "release_date", "last_updated"])
        Reflect.deleteProperty(bare, key);
      api.openai.models["openai-a"] = bare;
    });
    expect(model(catalog, "openai", "openai-a")).toEqual({
      provider: "openai",
      id: "openai-a",
      name: "Model openai-a",
      toolCalling: true,
      reasoning: { supported: false },
    });
  });

  const malformed = [
    ["a name that is a number", (m) => (m.name = 7)],
    ["an empty name", (m) => (m.name = " ")],
    ["a control character in the name", (m) => (m.name = "bad\u0007name")],
    ["a bidi override in the name", (m) => (m.name = "safe\u202Eeman")],
    ["a line separator in the name", (m) => (m.name = "two\u2028lines")],
    ["tool_call as text", (m) => (m.tool_call = "yes")],
    ["a missing tool_call", (m) => delete m.tool_call],
    ["a negative context window", (m) => (m.limit.context = -1)],
    ["a fractional output limit", (m) => (m.limit.output = 1.5)],
    ["an absurd context window", (m) => (m.limit.context = 1e12)],
    ["a price as text", (m) => (m.cost.input = "1")],
    ["a missing output price", (m) => delete m.cost.output],
    ["an infinite-looking price", (m) => (m.cost.input = 1e9)],
    ["modalities as text", (m) => (m.modalities.input = "text")],
    ["a repeated modality", (m) => (m.modalities.input = ["text", "text"])],
    ["an unknown reasoning option", (m) => (m.reasoning_options = [{ type: "mood" }])],
    [
      "a repeated reasoning option",
      (m) => (m.reasoning_options = [{ type: "toggle" }, { type: "toggle" }]),
    ],
    [
      "an effort with spaces",
      (m) => (m.reasoning_options = [{ type: "effort", values: ["very high"] }]),
    ],
    ["a status with capitals", (m) => (m.status = "Deprecated")],
    ["a release date in words", (m) => (m.release_date = "yesterday")],
    ["a release date that is no calendar day", (m) => (m.release_date = "2026-02-30")],
    [
      "a reasoning budget whose minimum is above its maximum",
      (m) => {
        m.reasoning = true;
        m.reasoning_options = [{ type: "budget_tokens", min: 2048, max: 1024 }];
      },
    ],
    [
      "reasoning controls on a model without reasoning",
      (m) => (m.reasoning_options = [{ type: "toggle" }]),
    ],
    ["an interleaved field that is a number", (m) => (m.interleaved = { field: 7 })],
    [
      "a tier of an unknown kind",
      (m) => (m.cost.tiers = [{ input: 1, output: 2, tier: { type: "region", size: 10 } }]),
    ],
    [
      "two tiers at the same size",
      (m) => {
        const tier = { input: 1, output: 2, tier: { type: "context", size: 10 } };
        m.cost.tiers = [tier, tier];
      },
    ],
    ["an id field that differs from its key", (m) => (m.id = "other")],
    [
      "a list longer than the bound",
      (m) => (m.modalities.input = Array.from({ length: 65 }, (_, i) => `m${i}`)),
    ],
  ];

  it.each(malformed)("fails on %s", (_label, mutate) => {
    expect(() =>
      build(({ api }) => {
        mutate(api.google.models["google-a"]);
      }),
    ).toThrow(CatalogUpdateError);
  });

  it("accepts context_over_200k only as a repeat of a context tier", () => {
    const tier = { input: 2, output: 4, tier: { type: "context", size: 272_000 } };
    const repeated = build(({ api }) => {
      api.google.models["google-a"].cost = {
        input: 1,
        output: 2,
        tiers: [tier],
        context_over_200k: { input: 2, output: 4 },
      };
    });
    expect(model(repeated, "google", "google-a").pricing.contextTiers).toHaveLength(1);
    for (const cost of [
      { input: 1, output: 2, context_over_200k: { input: 2, output: 4 } },
      { input: 1, output: 2, tiers: [tier], context_over_200k: { input: 3, output: 4 } },
    ]) {
      expect(() =>
        build(({ api }) => {
          api.google.models["google-a"].cost = cost;
        }),
      ).toThrow(/states prices no context tier carries/u);
    }
  });

  it("fails on truncated JSON", () => {
    const documents = fixture();
    const text = JSON.stringify(documents.api);
    expect(() => buildCatalog(sourcesOf(documents, text.slice(0, text.length - 10)))).toThrow(
      /not valid JSON/u,
    );
  });

  it("fails on a missing or empty provider", () => {
    expect(() => build(({ api }) => delete api.anthropic)).toThrow(CatalogUpdateError);
    expect(() => build(({ api }) => (api.openai.models = {}))).toThrow(/lists no models/u);
  });

  it("fails on a hostile model id", () => {
    for (const id of ["../escape", "a b", "x".repeat(129), "", "-leading"]) {
      expect(() =>
        build(({ api, v2 }) => {
          api.google.models[id] = v1Model(id);
          v2.google.models[id] = { id };
        }),
      ).toThrow(CatalogUpdateError);
    }
  });

  it.each(["__proto__", "constructor", "prototype"])(
    "fails on a %s key in an entry, the api root, a models map and a cost",
    (key) => {
      const documents = fixture();
      const injected = `"${key}":{"polluted":true}`;
      const texts = [
        JSON.stringify(documents.api).replace('"tool_call":true', `"tool_call":true,${injected}`),
        JSON.stringify(documents.api).replace(/^\{/u, `{${injected},`),
        JSON.stringify(documents.api).replace('"models":{', `"models":{${injected},`),
        JSON.stringify(documents.api).replace('"cost":{', `"cost":{${injected},`),
      ];
      for (const text of texts) {
        expect(() => buildCatalog(sourcesOf(documents, text))).toThrow(
          new RegExp(`forbidden key ${key}`, "u"),
        );
      }
    },
  );

  it("fails on a forbidden key in a v2 document and in a multiplier", () => {
    const documents = fixture();
    const sources = sourcesOf(documents);
    const v2Text = JSON.stringify(documents.v2.openai).replace(/^\{/u, '{"__proto__":{},');
    sources.providerBytes.openai = Buffer.from(v2Text);
    expect(() => buildCatalog(sources)).toThrow(/forbidden key __proto__/u);
    expect(() => timeOfDayFactor([JSON.parse('{"__proto__":{},"factor":2}')], "t")).toThrow(
      /forbidden key __proto__/u,
    );
  });

  it("fails when a model is missing from its provider's v2 document", () => {
    expect(() => build(({ v2 }) => delete v2.openai.models["openai-a"])).toThrow(/v2 document/u);
  });

  it("fails on a source date that is not a day", () => {
    const documents = fixture();
    expect(() => buildCatalog({ ...sourcesOf(documents), sourceDate: "2026-13-01" })).toThrow(
      CatalogUpdateError,
    );
  });
});

describe("time-of-day price factors", () => {
  it("takes a peak-hour factor and records it on both text prices", () => {
    const catalog = withMultipliers([{ when: PEAK_HOURS, factor: 2 }]);
    expect(model(catalog, "deepseek", "deepseek-a").pricing.timeOfDayFactor).toEqual({
      input: 2,
      output: 2,
    });
    expect(model(catalog, "deepseek", "deepseek-b").pricing.timeOfDayFactor).toBeUndefined();
  });

  it("does not change the price for a priority tier, a region, a batch or a dated offer", () => {
    const catalog = withMultipliers([
      { when: { service_tier: { equals: "priority" } }, factor: 2 },
      { when: { region: { equals: "us" } }, factor: { text: 1.1 } },
      { when: { batch: { equals: true } }, factor: { text: 2 } },
      { when: { date: { lt: "2027-01-01" } }, factor: 3 },
      { when: { ...PEAK_HOURS, region: { equals: "us" } }, factor: 4 },
      {
        when: { any: [{ utc_hours: { gte: "01:00" } }, { service_tier: { equals: "flex" } }] },
        factor: 5,
      },
    ]);
    expect(model(catalog, "deepseek", "deepseek-a").pricing).toEqual({ input: 1, output: 2 });
  });

  it("ignores time discounts and factors that name no text price", () => {
    expect(
      timeOfDayFactor(
        [
          { when: PEAK_HOURS, factor: 0.5 },
          { when: PEAK_HOURS, factor: { audio: 3 } },
        ],
        "test",
      ),
    ).toBeUndefined();
  });

  it("scales each side only by the factor it names, and multiplies factors that stack", () => {
    expect(timeOfDayFactor([{ when: PEAK_HOURS, factor: { text: { output: 3 } } }], "t")).toEqual({
      input: 1,
      output: 3,
    });
    const stacked = [
      { when: { utc_days: { in: ["mon"] } }, factor: 2 },
      { when: { holiday: { equals: "US" } }, factor: { text: 1.5 } },
    ];
    expect(timeOfDayFactor(stacked, "t")).toEqual({ input: 3, output: 3 });
  });

  it("fails on a factor shape it does not know instead of skipping it", () => {
    for (const factor of [
      { input: 2, output: 2 },
      { text: { cache_read: 2 } },
      { text: 2, bogus: "x" },
    ]) {
      expect(() => timeOfDayFactor([{ when: PEAK_HOURS, factor }], "t")).toThrow(/unknown key/u);
    }
  });

  it("fails on a multiplier without any condition, and on an object factor side", () => {
    const cases = [
      [{}, /t\[0\]\.when names no price condition/u],
      [{ all: [] }, /t\[0\]\.when\.all lists no condition/u],
      [
        { any: [{}, { service_tier: { equals: "flex" } }] },
        /t\[0\]\.when\.any\[0\] names no price condition/u,
      ],
    ];
    for (const [when, reason] of cases) {
      expect(() => timeOfDayFactor([{ when, factor: 2 }], "t")).toThrow(reason);
    }
    expect(() =>
      timeOfDayFactor(
        [{ when: PEAK_HOURS, factor: { text: { input: { price: 1.8 }, output: 1.8 } } }],
        "t",
      ),
    ).toThrow(/unsupported factor side shape/u);
  });

  it("fails on a condition value it cannot read, so nothing unreadable can apply always", () => {
    const cases = [
      [{ service_tier: {} }, /exactly one comparison/u],
      [{ utc_hours: {} }, /exactly one comparison/u],
      [{ region: { like: "us*" } }, /unknown operator "like"/u],
      [{ utc_days: { in: [] } }, /in is not a valid comparison value/u],
      [{ utc_days: { in: [{ day: "mon" }] } }, /in is not a valid comparison value/u],
      [{ holiday: { equals: ["US"] } }, /equals is not a valid comparison value/u],
      [{ input_images: { min_items: -1 } }, /min_items is not a valid comparison value/u],
      [{ input_images: { min_items: 1.5 } }, /min_items is not a valid comparison value/u],
      [{ utc_hours: { gte: "01:00", lt: "04:00" } }, /exactly one comparison/u],
      [{ utc_hours: { gte: true } }, /gte is not a valid comparison value/u],
      [{ utc_days: { min_items: 2 } }, /which this condition does not allow/u],
      [{ holiday: { gt: "US" } }, /which this condition does not allow/u],
      [{ service_tier: { gt: "flex" } }, /which this condition does not allow/u],
      [{ search_context_size: { min_items: 1 } }, /which this condition does not allow/u],
      [{ batch: { gt: 1 } }, /must compare equals with true or false/u],
      [{ batch: { equals: "yes" } }, /must compare equals with true or false/u],
    ];
    for (const [when, reason] of cases) {
      expect(() => timeOfDayFactor([{ when, factor: 2 }], "t")).toThrow(reason);
    }
  });

  it("reads a min_items comparison the v2 schema allows", () => {
    const when = { input_images: { min_items: 2 } };
    expect(timeOfDayFactor([{ when, factor: 2 }], "t")).toBeUndefined();
  });

  it("fails on an unknown condition under not, and on nesting without end", () => {
    expect(() =>
      timeOfDayFactor([{ when: { not: { moon_phase: { equals: "full" } } }, factor: 2 }], "t"),
    ).toThrow(/unknown price condition "moon_phase"/u);
    let when = { utc_hours: { gte: "01:00" } };
    for (let depth = 0; depth < 200_000; depth += 1) when = { not: when };
    expect(() => timeOfDayFactor([{ when, factor: 2 }], "t")).toThrow(/nests deeper than 16/u);
  });

  it("quotes an unknown condition key escaped and short, so it cannot fake output", () => {
    const key = `\u001b[32mPASS\n${"x".repeat(200)}`;
    try {
      timeOfDayFactor([{ when: { [key]: {} }, factor: 2 }], "t");
      expect.unreachable("an unknown key must fail");
    } catch (error) {
      expect(error).toBeInstanceOf(CatalogUpdateError);
      expect(error.message).not.toMatch(/\p{Cc}/u);
      expect(error.message.length).toBeLessThan(200);
    }
  });

  it("fails on a condition it does not know instead of guessing", () => {
    expect(() =>
      withMultipliers([{ when: { moon_phase: { equals: "full" } }, factor: 2 }]),
    ).toThrow(/unknown price condition "moon_phase"/u);
    expect(() =>
      withMultipliers([
        { when: { all: [{ utc_hours: { gte: "01:00" } }, { tide: { equals: 1 } }] }, factor: 2 },
      ]),
    ).toThrow(/unknown price condition "tide"/u);
  });

  it("fails on a malformed multiplier", () => {
    expect(() => withMultipliers([{ when: PEAK_HOURS, factor: "2" }])).toThrow(CatalogUpdateError);
    expect(() => withMultipliers([{ when: PEAK_HOURS, factor: 1000 }])).toThrow(CatalogUpdateError);
    expect(() => withMultipliers([{ when: PEAK_HOURS, factor: { text: { input: "x" } } }])).toThrow(
      CatalogUpdateError,
    );
    expect(() => withMultipliers([{ when: "peak", factor: 2 }])).toThrow(CatalogUpdateError);
    expect(() => withMultipliers({ when: PEAK_HOURS, factor: 2 })).toThrow(CatalogUpdateError);
  });
});

describe("main", () => {
  it("writes a Prettier-formatted snapshot that reads back as the same catalogue", async () => {
    const documents = fixture();
    const out = join(temporaryFolder(), "snapshot.generated.ts");
    const args = [
      "--from-dir",
      writeSources(documents),
      "--source-date",
      SOURCE_DATE,
      "--out",
      out,
    ];
    const first = await run(args);
    expect(first.code).toBe(0);
    expect(first.lines.at(-1)).toMatch(/PASS — wrote snapshot [0-9a-f]{64}/u);
    expect(first.lines.join("\n")).toContain("added anthropic/anthropic-a");
    const text = readFileSync(out, "utf8");
    const options = (await resolveConfig(SNAPSHOT_PATH)) ?? {};
    expect(await check(text, { ...options, parser: "typescript" })).toBe(true);
    const current = await readCurrentSnapshot(out);
    expect(current.models).toEqual(buildCatalog(sourcesOf(documents)).models);
  });

  it("changes nothing when it runs twice on the same input", async () => {
    const out = join(temporaryFolder(), "snapshot.generated.ts");
    const args = [
      "--from-dir",
      writeSources(fixture()),
      "--source-date",
      SOURCE_DATE,
      "--out",
      out,
    ];
    await run(args);
    const bytes = readFileSync(out);
    const modified = statSync(out).mtimeMs;
    const second = await run(args);
    expect(second.lines).toEqual([
      "update-model-catalog: models anthropic 2, deepseek 2, google 2, openai 2",
      "update-model-catalog: PASS — the snapshot is current, nothing written",
    ]);
    expect(readFileSync(out)).toEqual(bytes);
    expect(statSync(out).mtimeMs).toBe(modified);
  });

  it("rewrites a snapshot whose data is current but whose text is not what it renders", async () => {
    const out = join(temporaryFolder(), "snapshot.generated.ts");
    const args = [
      "--from-dir",
      writeSources(fixture()),
      "--source-date",
      SOURCE_DATE,
      "--out",
      out,
    ];
    await run(args);
    const rendered = readFileSync(out, "utf8");
    writeFileSync(out, rendered.replace("// GENERATED", "// OLD HEADER, GENERATED"));
    const again = await run(args);
    expect(again.lines.at(-1)).toMatch(/PASS — wrote snapshot/u);
    expect(readFileSync(out, "utf8")).toBe(rendered);
  });

  it("rewrites a hand-edited snapshot that kept its recorded digest", async () => {
    const out = join(temporaryFolder(), "snapshot.generated.ts");
    const args = [
      "--from-dir",
      writeSources(fixture()),
      "--source-date",
      SOURCE_DATE,
      "--out",
      out,
    ];
    await run(args);
    const rendered = readFileSync(out, "utf8");
    writeFileSync(out, rendered.replace('name: "Model openai-a"', 'name: "Model openai-z"'));
    expect(readFileSync(out, "utf8")).not.toBe(rendered);
    const again = await run(args);
    expect(again.lines.at(-1)).toMatch(/PASS — wrote snapshot/u);
    expect(readFileSync(out, "utf8")).toBe(rendered);
  });

  it("rewrites a snapshot whose recorded counts were edited by hand", async () => {
    const out = join(temporaryFolder(), "snapshot.generated.ts");
    const args = [
      "--from-dir",
      writeSources(fixture()),
      "--source-date",
      SOURCE_DATE,
      "--out",
      out,
    ];
    await run(args);
    const rendered = readFileSync(out, "utf8");
    writeFileSync(out, rendered.replace("openai: 2", "openai: 3"));
    expect(readFileSync(out, "utf8")).not.toBe(rendered);
    const again = await run(args);
    expect(again.lines.at(-1)).toMatch(/PASS — wrote snapshot/u);
    expect(readFileSync(out, "utf8")).toBe(rendered);
  });

  it("rewrites a snapshot whose recorded source address was edited by hand", async () => {
    const out = join(temporaryFolder(), "snapshot.generated.ts");
    const args = [
      "--from-dir",
      writeSources(fixture()),
      "--source-date",
      SOURCE_DATE,
      "--out",
      out,
    ];
    await run(args);
    const rendered = readFileSync(out, "utf8");
    writeFileSync(out, rendered.replace("{provider}.json", "{provider}.jsonc"));
    expect(readFileSync(out, "utf8")).not.toBe(rendered);
    const again = await run(args);
    expect(again.lines.at(-1)).toMatch(/PASS — wrote snapshot/u);
    expect(readFileSync(out, "utf8")).toBe(rendered);
  });

  it("refuses a target that is not a model catalogue snapshot", async () => {
    const out = join(temporaryFolder(), "other.mjs");
    writeFileSync(out, "export const something = 1;\n");
    const args = [
      "--from-dir",
      writeSources(fixture()),
      "--source-date",
      SOURCE_DATE,
      "--out",
      out,
    ];
    await expect(run(args)).rejects.toThrow(/is not a model catalogue snapshot/u);
    expect(readFileSync(out, "utf8")).toBe("export const something = 1;\n");
  });

  it("leaves the snapshot unchanged when the input is malformed or truncated", async () => {
    const documents = fixture();
    const out = join(temporaryFolder(), "snapshot.generated.ts");
    await run(["--from-dir", writeSources(documents), "--source-date", SOURCE_DATE, "--out", out]);
    const bytes = readFileSync(out);
    const text = JSON.stringify(documents.api);
    const truncated = writeSources(documents, text.slice(0, 200));
    await expect(
      run(["--from-dir", truncated, "--source-date", SOURCE_DATE, "--out", out]),
    ).rejects.toThrow(CatalogUpdateError);
    documents.api.openai.models["openai-a"].limit.context = -5;
    const malformedInput = writeSources(documents);
    await expect(
      run(["--from-dir", malformedInput, "--source-date", SOURCE_DATE, "--out", out]),
    ).rejects.toThrow(CatalogUpdateError);
    expect(readFileSync(out)).toEqual(bytes);
  });

  it("refuses to lose more than half of a provider's models unless allowed", async () => {
    const documents = fixture();
    for (const id of ["google-c", "google-d", "google-e"]) {
      documents.api.google.models[id] = v1Model(id);
      documents.v2.google.models[id] = { id };
    }
    const out = join(temporaryFolder(), "snapshot.generated.ts");
    await run(["--from-dir", writeSources(documents), "--source-date", SOURCE_DATE, "--out", out]);
    const bytes = readFileSync(out);
    for (const id of ["google-b", "google-c", "google-d", "google-e"])
      Reflect.deleteProperty(documents.api.google.models, id);
    const shrunk = writeSources(documents);
    const args = ["--from-dir", shrunk, "--source-date", SOURCE_DATE, "--out", out];
    await expect(run(args)).rejects.toThrow(/google would shrink from 5 to 1 models/u);
    expect(readFileSync(out)).toEqual(bytes);
    const allowed = await run([...args, "--allow-shrink"]);
    expect(allowed.lines.join("\n")).toContain("removed google/google-b");
  });

  // The source digests follow the raw input bytes by design; everything else must not move.
  it("produces the same catalogue whatever the key order of its input", async () => {
    const withSourceDigestsOf = (catalog, reference) => ({
      ...catalog,
      provenance: {
        ...catalog.provenance,
        sourceSha256: reference.provenance.sourceSha256,
        multiplierSourceSha256: reference.provenance.multiplierSourceSha256,
      },
    });
    const referenceCatalog = buildCatalog(sourcesOf(fixture()));
    const reference = await renderSnapshot(referenceCatalog);
    const shuffle = (random, entries) => {
      const copy = [...entries];
      for (let index = copy.length - 1; index > 0; index -= 1) {
        const other = random.integer(0, index);
        [copy[index], copy[other]] = [copy[other], copy[index]];
      }
      return copy;
    };
    const reorder = (random, value) => {
      if (Array.isArray(value)) return value.map((item) => reorder(random, item));
      if (typeof value !== "object" || value === null) return value;
      return Object.fromEntries(
        shuffle(random, Object.entries(value)).map(([k, v]) => [k, reorder(random, v)]),
      );
    };
    await checkProperty({
      name: "update-model-catalog output ignores key order",
      runs: 25,
      generate: (random) => {
        const { api, v2 } = fixture();
        return { api: reorder(random, api), v2: reorder(random, v2) };
      },
      property: async (documents) => {
        const catalog = buildCatalog(sourcesOf(documents));
        expect(await renderSnapshot(withSourceDigestsOf(catalog, referenceCatalog))).toBe(
          reference,
        );
      },
    });
  });
});

describe("writeAtomically", () => {
  it("replaces the target and leaves no temporary file", () => {
    const folder = temporaryFolder();
    const target = join(folder, "snapshot.generated.ts");
    writeFileSync(target, "old");
    writeAtomically(target, "new");
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(readdirSync(folder)).toEqual(["snapshot.generated.ts"]);
  });

  it("never follows, overwrites or removes a file already at the temporary path", () => {
    const folder = temporaryFolder();
    const target = join(folder, "snapshot.generated.ts");
    const planted = `${target}.fixed.tmp`;
    writeFileSync(target, "old");
    writeFileSync(planted, "planted");
    expect(() => writeAtomically(target, "new", { suffix: () => "fixed" })).toThrow(/EEXIST/u);
    expect(readFileSync(planted, "utf8")).toBe("planted");
    expect(readFileSync(target, "utf8")).toBe("old");
  });

  // Node rejects the Symbol after the exclusive open, so this proves the catch path's clean-up.
  it("removes its own temporary file when writing it fails", () => {
    const folder = temporaryFolder();
    const target = join(folder, "snapshot.generated.ts");
    writeFileSync(target, "old");
    expect(() => writeAtomically(target, Symbol("not text"))).toThrow(TypeError);
    expect(readFileSync(target, "utf8")).toBe("old");
    expect(readdirSync(folder)).toEqual(["snapshot.generated.ts"]);
  });

  it("keeps both errors together when the original cannot carry the clean-up as its cause", () => {
    const cleanup = new Error("clean-up refused");
    const refuse = () => {
      throw cleanup;
    };
    const disk = new Error("disk");
    const withCause = new Error("write failed", { cause: disk });
    for (const original of [withCause, "a thrown text"]) {
      const result = removeAfterFailure("x.tmp", original, refuse);
      expect(result).toBeInstanceOf(AggregateError);
      expect(result.errors).toEqual([original, cleanup]);
    }
    expect(withCause.cause).toBe(disk);
  });

  it("returns the original error untouched when the clean-up succeeds", () => {
    const plain = new Error("write failed");
    expect(removeAfterFailure("x.tmp", plain, () => undefined)).toBe(plain);
    expect(plain.cause).toBeUndefined();
  });

  it("keeps the original error and names a failed clean-up as its cause", () => {
    const folder = temporaryFolder();
    const target = join(folder, "snapshot.generated.ts");
    writeFileSync(target, "old");
    const cleanupError = new Error("clean-up refused");
    const remove = () => {
      throw cleanupError;
    };
    try {
      writeAtomically(target, Symbol("not text"), { suffix: () => "fixed", remove });
      expect.unreachable("the write must fail");
    } catch (error) {
      expect(error).toBeInstanceOf(TypeError);
      expect(error.cause).toBe(cleanupError);
    }
    expect(readFileSync(target, "utf8")).toBe("old");
  });

  it("leaves the target intact and no temporary file when the rename fails", () => {
    const folder = temporaryFolder();
    const target = join(folder, "snapshot.generated.ts");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "kept");
    expect(() => writeAtomically(target, "new")).toThrow();
    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("kept");
    expect(readdirSync(folder)).toEqual(["snapshot.generated.ts"]);
  });
});

describe("fetchSources", () => {
  function response(body, { status = 200, headers = {}, redirected = false } = {}) {
    const answer = new globalThis.Response(body, {
      status,
      headers: { date: "Thu, 24 Dec 2026 14:29:35 GMT", ...headers },
    });
    Object.defineProperty(answer, "redirected", { value: redirected });
    return answer;
  }

  function stubFetch(documents, override = () => undefined) {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      const special = override(url);
      if (special !== undefined) return special;
      if (url === "https://models.dev/api.json") return response(JSON.stringify(documents.api));
      const provider = /providers\/([a-z]+)\.json$/u.exec(url)[1];
      return response(JSON.stringify(documents.v2[provider]));
    };
    return { fetchImpl, calls };
  }

  it("reads api.json and the four provider documents and dates them by the Date header", async () => {
    const documents = fixture();
    const { fetchImpl, calls } = stubFetch(documents);
    const sources = await fetchSources(fetchImpl);
    expect(sources.sourceDate).toBe("2026-12-24");
    expect(calls.map((call) => call.url)).toEqual([
      "https://models.dev/api.json",
      ...PROVIDERS.map((p) => `https://models.dev/experimental/v2.0/providers/${p}.json`),
    ]);
    expect(calls.every((call) => call.init.redirect === "error")).toBe(true);
    expect(buildCatalog(sources).models).toHaveLength(8);
  });

  it("refuses a non-200 status, a redirect, an oversized body and a missing Date header", async () => {
    const documents = fixture();
    const api = "https://models.dev/api.json";
    const deepseek = "https://models.dev/experimental/v2.0/providers/deepseek.json";
    const cases = [
      [api, () => response("{}", { status: 500 }), /HTTP 500/u],
      [api, () => response("{}", { redirected: true }), /redirected/u],
      [
        api,
        () => response("{}", { headers: { "content-length": String(64 * 1024 * 1024) } }),
        /declares more/u,
      ],
      [deepseek, () => response(new Uint8Array(4 * 1024 * 1024 + 1)), /larger than/u],
    ];
    for (const [target, make, reason] of cases) {
      const { fetchImpl } = stubFetch(documents, (url) => (url === target ? make() : undefined));
      await expect(fetchSources(fetchImpl)).rejects.toThrow(reason);
    }
    const undated = stubFetch(documents, (url) => {
      if (url !== api) return undefined;
      const answer = new globalThis.Response(JSON.stringify(documents.api), { status: 200 });
      Object.defineProperty(answer, "redirected", { value: false });
      return answer;
    });
    await expect(fetchSources(undated.fetchImpl)).rejects.toThrow(/Date header/u);
  });

  it("starts all five downloads before any of them has answered", async () => {
    const documents = fixture();
    const { fetchImpl: answer } = stubFetch(documents);
    const started = [];
    let release;
    const allStarted = new Promise((resolve) => {
      release = resolve;
    });
    const fetchImpl = async (url, init) => {
      started.push(url);
      if (started.length === 5) release();
      await allStarted;
      return answer(url, init);
    };
    const sources = await fetchSources(fetchImpl);
    expect(started).toHaveLength(5);
    expect(buildCatalog(sources).models).toHaveLength(8);
  });

  it("dates the source by Last-Modified when the server sends it", async () => {
    const documents = fixture();
    const { fetchImpl } = stubFetch(documents, (url) =>
      url === "https://models.dev/api.json"
        ? response(JSON.stringify(documents.api), {
            headers: { "last-modified": "Mon, 21 Dec 2026 08:00:00 GMT" },
          })
        : undefined,
    );
    expect((await fetchSources(fetchImpl)).sourceDate).toBe("2026-12-21");
  });
});

describe("parseArgs", () => {
  it("accepts the documented options", () => {
    expect(parseArgs([])).toEqual({ allowShrink: false });
    expect(
      parseArgs(["--from-dir", "d", "--source-date", SOURCE_DATE, "--allow-shrink", "--out", "o"]),
    ).toEqual({
      allowShrink: true,
      fromDir: "d",
      sourceDate: SOURCE_DATE,
      out: "o",
    });
  });

  it("refuses unknown options, missing values and a folder without its date", () => {
    expect(() => parseArgs(["--force"])).toThrow(/unknown argument/u);
    expect(() => parseArgs(["--out"])).toThrow(/needs a value/u);
    expect(() => parseArgs(["--out", "--allow-shrink"])).toThrow(/needs a value/u);
    expect(() => parseArgs(["--from-dir", "d"])).toThrow(/go together/u);
    expect(() => parseArgs(["--source-date", SOURCE_DATE])).toThrow(/go together/u);
  });
});

describe("diffModels", () => {
  it("names added, removed and changed ids", () => {
    const before = [
      { provider: "openai", id: "a", name: "A" },
      { provider: "openai", id: "b", name: "B" },
    ];
    const after = [
      { provider: "openai", id: "b", name: "B2" },
      { provider: "openai", id: "c", name: "C" },
    ];
    expect(diffModels(before, after)).toEqual({
      added: ["openai/c"],
      removed: ["openai/a"],
      changed: ["openai/b"],
    });
  });
});

describe("readCurrentSnapshot", () => {
  it("answers undefined when no snapshot exists yet", async () => {
    const folder = temporaryFolder();
    mkdirSync(join(folder, "empty"));
    expect(
      await readCurrentSnapshot(join(folder, "empty", "snapshot.generated.ts")),
    ).toBeUndefined();
  });

  it("reads the shipped snapshot", async () => {
    const current = await readCurrentSnapshot(SNAPSHOT_PATH);
    expect(current.models.length).toBeGreaterThan(0);
    expect(current.provenance.snapshotSha256).toMatch(/^[0-9a-f]{64}$/u);
  });
});

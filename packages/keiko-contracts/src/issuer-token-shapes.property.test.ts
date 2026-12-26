import { describe, expect, it } from "vitest";
import { arrayOf, checkProperty, type Generator } from "../../../tests/support/property-testing.js";
import { containsIssuerToken, replaceIssuerTokens } from "./issuer-token-shapes.js";

const SMALL = "abcdefghijklmnopqrstuvwxyz";
const CAPITALS = SMALL.toUpperCase();
const DIGITS = "0123456789";
const HEX = `${DIGITS}abcdef`;
const ALNUM = `${SMALL}${CAPITALS}${DIGITS}`;
const URL_SAFE = `${ALNUM}_-`;
const BASE32 = `${CAPITALS}234567`;
// Every form of these shapes looks for the signs of generated text at the start of the body.
const SIGNS = "aB1Cd2EF";

// `min` characters, or up to 20 more.
function run(alphabet: string, min: number, more = 20): Generator<string> {
  return (random) => arrayOf((r) => r.pick(Array.from(alphabet)), min, min + more)(random).join("");
}

function joined(...parts: readonly (string | Generator<string>)[]): Generator<string> {
  return (random) => parts.map((part) => (typeof part === "string" ? part : part(random))).join("");
}

interface Shape {
  /** Every prefix of the shape; `|` splits it here, so no credential mark stands in this file. */
  readonly prefixes: readonly string[];
  readonly body: Generator<string>;
  /** What the token has before its mark. */
  readonly lead?: Generator<string>;
}

const JWT = joined("eyJ", run(URL_SAFE, 20), ".eyJ", run(URL_SAFE, 20), ".", run(URL_SAFE, 20));
const GITLAB_KINDS = "dt rt rtr cbt jsrt ptt ft imt wt oas soat ffct hcat".split(" ");

// Shapes that count wherever their prefix stands, also right after a letter.
const ANYWHERE: readonly Shape[] = [
  { prefixes: ["github|_pat_"], body: joined(run(ALNUM, 22, 0), "_", run(ALNUM, 59)) },
  { prefixes: Array.from("oprsu").map((kind) => `gh|${kind}_`), body: run(ALNUM, 36) },
  {
    prefixes: Array.from("oprsu").map((kind) => `gh|${kind}_`),
    body: joined(run(DIGITS, 1, 19), "_", JWT),
  },
  { prefixes: ["np|m_"], body: run(ALNUM, 36) },
  { prefixes: ["gl|pat-", "gl|agent-"], body: joined(SIGNS, run(URL_SAFE, 42)) },
  { prefixes: GITLAB_KINDS.map((kind) => `gl|${kind}-`), body: joined(SIGNS, run(URL_SAFE, 12)) },
  {
    prefixes: ["pat", ...GITLAB_KINDS].map((kind) => `gl|${kind}-`),
    body: joined("A", run(URL_SAFE, 26), ".01.", run(`${DIGITS}${SMALL}`, 9, 0)),
  },
  { prefixes: ["gl|cbt-", "gl|cbt-64_"], body: JWT },
  { prefixes: ["GOC|SPX-"], body: run(URL_SAFE, 28) },
  { prefixes: Array.from("oprs").map((kind) => `do|${kind}_v1_`), body: run(HEX, 64) },
  {
    prefixes: ["Q|~"],
    lead: joined(run(ALNUM, 3, 0), run(DIGITS, 1, 0)),
    body: run(URL_SAFE, 31),
  },
  {
    prefixes: [...Array.from(SMALL).map((kind) => `xox|${kind}-`), "xoxe|.xoxp-"],
    body: joined(run(DIGITS, 10), "-", run(URL_SAFE, 8)),
  },
  {
    prefixes: ["xoxe|.xoxb-1-", "xoxe|-1-", "xoxr|-1-"],
    body: joined(run(DIGITS, 10), run(URL_SAFE, 8)),
  },
  { prefixes: ["xox|d-"], body: run(`${URL_SAFE}%`, 60) },
  {
    prefixes: ["xapp|-1-"],
    body: joined(run(BASE32, 8), "-", run(DIGITS, 8), "-", run(ALNUM, 20)),
  },
  { prefixes: ["xwfp|-"], body: joined(run(DIGITS, 8), run(URL_SAFE, 8)) },
  {
    prefixes: ["services", "workflows", "triggers"].map((kind) => `hooks.slack|.com/${kind}/`),
    body: joined(run(BASE32, 8), "/", run(ALNUM, 8), "/", run(ALNUM, 16), "/", run(ALNUM, 1)),
  },
  { prefixes: ["ATA|TT3", "ATC|TT3"], body: run(`${URL_SAFE}=`, 40) },
  { prefixes: Array.from("abpu").map((kind) => `sq|${kind}_`), body: run(HEX, 40) },
  { prefixes: ["dckr|_pat_", "dckr|_oat_"], body: run(URL_SAFE, 27) },
  { prefixes: ["pypi|-AgE"], body: run(URL_SAFE, 40) },
  { prefixes: [".atlas|v1."], lead: run(ALNUM, 14, 0), body: run(URL_SAFE, 60) },
  { prefixes: ["api|_org_"], body: joined(SIGNS, run(ALNUM, 26)) },
  { prefixes: ["gs|k_", "pp|lx-"], body: run(ALNUM, 48) },
  { prefixes: ["nv|api-"], body: run(URL_SAFE, 60) },
  { prefixes: ["ls|v2_pt_", "ls|v2_sk_"], body: joined(run(HEX, 32, 0), "_", run(HEX, 10, 0)) },
  { prefixes: ["wh|sec_"], body: run(`${ALNUM}+/`, 32) },
  {
    prefixes: ["at", "ca", "pa", "ss", "ua"].map((kind) => `shp|${kind}_`),
    body: run(HEX, 32),
  },
  { prefixes: ["gl|sa_"], body: joined(run(ALNUM, 32, 0), "_", run(HEX, 8, 0)) },
  { prefixes: ["lin|_api_"], body: run(ALNUM, 40) },
  { prefixes: ["PM|AK-"], body: joined(run(HEX, 24, 0), "-", run(HEX, 34)) },
  {
    prefixes: ["dt0|c01.", "dt0|s16."],
    body: joined(run(BASE32, 24, 0), ".", run(BASE32, 64)),
  },
  { prefixes: ["NR|AK-"], body: run(BASE32, 27) },
  { prefixes: ["AGE-SECRET|-KEY-1"], body: run(BASE32, 58) },
  { prefixes: ["op|s_eyJ", "sntr|ys_eyJ"], body: run(`${URL_SAFE}+/=`, 40) },
  { prefixes: ["sntr|yu_"], body: run(HEX, 64) },
  { prefixes: ["ruby|gems_"], body: run(HEX, 48) },
  { prefixes: ["HR|KU-"], body: run(URL_SAFE, 58) },
];

// Shapes with a short prefix, or one ordinary words end in: they must stand apart.
const APART: readonly Shape[] = [
  { prefixes: ["KI", "SI", "BI", "CC"].map((kind) => `A|${kind}A`), body: run(BASE32, 16, 0) },
  { prefixes: ["AI|za"], body: run(URL_SAFE, 35) },
  { prefixes: ["ya|29.", "ya|29.c."], body: run(URL_SAFE, 30) },
  { prefixes: ["A|Q.A"], body: run(URL_SAFE, 40) },
  { prefixes: ["da|pi", "do|se"], body: run(HEX, 32) },
  { prefixes: ["AZ|DO"], lead: run(ALNUM, 76, 0), body: run(ALNUM, 4, 0) },
  {
    prefixes: ["+A|St", "AC|Db"],
    lead: run(`${ALNUM}+/`, 76, 0),
    body: joined(run(`${ALNUM}+/`, 6, 0), "=="),
  },
  { prefixes: ["AT|BB"], body: run(ALNUM, 32) },
  { prefixes: ["BB|DC-"], body: run(`${URL_SAFE}+/@`, 40) },
  { prefixes: ["AK|Cp"], body: run(ALNUM, 60) },
  { prefixes: ["cmVm|dGtu"], body: run(ALNUM, 40) },
  { prefixes: Array.from("brs").map((kind) => `h|v${kind}.`), body: run(URL_SAFE, 80) },
  { prefixes: ["h|vs."], body: joined(SIGNS, run(URL_SAFE, 16)) },
  { prefixes: ["h|f_"], body: joined(SIGNS, run(ALNUM, 26)) },
  { prefixes: ["r|8_"], body: run(ALNUM, 37) },
  { prefixes: ["xa|i-"], body: run(`${ALNUM}_`, 70) },
  {
    prefixes: ["k_live_", "k_test_", "k_org_live_"].flatMap((kind) => [`s|${kind}`, `r|${kind}`]),
    body: run(ALNUM, 24),
  },
  { prefixes: ["S|G."], body: joined(run(URL_SAFE, 22, 0), ".", run(URL_SAFE, 43)) },
  { prefixes: ["gl|c_"], body: run(`${ALNUM}+/`, 40) },
  { prefixes: ["nt|n_"], body: run(ALNUM, 40) },
  {
    prefixes: ["pt", "st", "st.dev", "ct", "sa", "scim", "audit"].map((kind) => `dp|.${kind}.`),
    body: run(ALNUM, 40),
  },
  { prefixes: ["pu|l-"], body: run(HEX, 40) },
  { prefixes: ["oy|2"], body: run(`${DIGITS}${SMALL}`, 43, 0) },
  { prefixes: ["fi|gd_"], body: run(URL_SAFE, 40) },
];

interface Drawn {
  readonly before: string;
  readonly token: string;
  readonly after: string;
}

const BOUNDARIES = ["", " ", "key_", "token=", '"', "https://u:", "\\n", "%3D", "\\u003d", "\n"];
const ENDS = ["", " ", '"', ", then", "\n", "…", ")"];

function drawn(shape: Shape, prefix: string, contexts: readonly string[]): Generator<Drawn> {
  return (random) => ({
    before: random.pick(contexts),
    token: `${shape.lead?.(random) ?? ""}${prefix.split("|").join("")}${shape.body(random)}`,
    after: random.pick(ENDS),
  });
}

function rows(shapes: readonly Shape[]): readonly (readonly [string, Shape])[] {
  return shapes.flatMap((shape) => shape.prefixes.map((prefix) => [prefix, shape] as const));
}

function expectWholeTokenRemoved({ before, token, after }: Drawn): void {
  expect(containsIssuerToken(`${before}${token}${after}`)).toBe(true);
  expect(replaceIssuerTokens(`${before}${token}${after}`, "[X]")).toBe(`${before}[X]${after}`);
}

describe("issuer token shapes, for any body and any text around it", () => {
  // Not shrunk: a cut context can end in a letter, where a token that must stand apart is left alone.
  it.each(rows([...ANYWHERE, ...APART]))("removes a whole %s token", async (prefix, shape) => {
    await checkProperty({
      name: `issuer token ${prefix} apart`,
      runs: 40,
      generate: drawn(shape, prefix, BOUNDARIES),
      property: expectWholeTokenRemoved,
    });
  });

  it.each(rows(ANYWHERE))("removes a %s token glued to a word", async (prefix, shape) => {
    await checkProperty({
      name: `issuer token ${prefix} glued`,
      runs: 40,
      generate: drawn(shape, prefix, ["x", " word", "7"]),
      property: expectWholeTokenRemoved,
    });
  });

  it.each(rows(APART))("leaves the letters %s inside a longer word", async (prefix, shape) => {
    await checkProperty({
      name: `issuer token ${prefix} inside a word`,
      runs: 40,
      generate: drawn(shape, prefix, ["x", " word", "7"]),
      property: ({ before, token, after }) => {
        const text = `${before}${token}${after}`;
        expect(replaceIssuerTokens(text, "[X]")).toBe(text);
      },
    });
  });

  // A text with a mark inside a token is searched with all rows, any other without those rows.
  it.each(rows([...ANYWHERE, ...APART]))(
    "removes a %s token beside one whose mark stands inside it",
    async (prefix, shape) => {
      const other: Shape = { prefixes: ["Q|~"], lead: run(DIGITS, 4, 0), body: run(ALNUM, 31) };
      await checkProperty<readonly [Drawn, Drawn]>({
        name: `issuer token ${prefix} beside a buried mark`,
        runs: 40,
        generate: (random) => [
          drawn(shape, prefix, BOUNDARIES)(random),
          drawn(other, "Q|~", [" "])(random),
        ],
        property: ([one, two]) => {
          const text = `${one.before}${one.token} ${two.token}`;
          expect(replaceIssuerTokens(text, "[X]")).toBe(`${one.before}[X] [X]`);
        },
      });
    },
  );

  it("leaves names of ordinary words as they are, also of words that end like a prefix", async () => {
    // Joined to long names. `configd` ends in the letters of a prefix, as do `task` and `disk` before
    // `live` or `test`; the longest word is as long as the body such a prefix needs.
    const words =
      "configd task_live disk_test task disk weighs burgh shelf live test org api token get network all active for the interface pipeline registry production concurrentconnectionpool 2024 v2";
    await checkProperty<{ readonly parts: readonly string[]; readonly separator: string }>({
      name: "ordinary names are no issuer token",
      runs: 2_000,
      generate: (random) => ({
        parts: arrayOf((r) => r.pick(words.split(" ")), 2, 16)(random),
        separator: random.pick(["_", "-", ".", "/", " "]),
      }),
      property: ({ parts, separator }) => {
        const name = parts.join(separator);
        for (const text of [name, name.toUpperCase()])
          expect(replaceIssuerTokens(text, "[X]")).toBe(text);
      },
    });
  });
});

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { checkTrackedDefect, reviewContracts } from "./audit.mjs";
import highFollowUps from "./high-follow-ups.json" with { type: "json" };
import { exportedAssertion } from "./installed.mjs";
import { testProof } from "./references.mjs";

// A miniature contract and lab for exercising the checker itself. Never counted as product evidence.
const DOCUMENT = "Read at most eight documents.";
const FILE = "tests/read-documents.test.ts";
const POSITIVE =
  'test("reads eight", async ({ page }) => { await expect(page.getByRole("row")).toHaveCount(8); });';
const NEGATIVE =
  'test("rejects nine", async ({ page }) => { await expect(page.getByRole("row")).not.toHaveCount(9); });';
const SOURCE = ['import { test, expect, describe } from "vitest";', POSITIVE, NEGATIVE].join("\n");
function digest(text) {
  return createHash("sha256").update(text).digest("hex");
}

// A source that registers no such proof has none to pin. The checker must refuse it by itself.
function reviewedProof(source, title) {
  try {
    return testProof(FILE, source, title);
  } catch {
    return digest(source);
  }
}

function fixture(source = SOURCE) {
  const pointer = (title) => ({ path: FILE, title, proofSha256: reviewedProof(source, title) });
  return {
    id: "document-limit",
    lines: [1, 1],
    sha256: digest(DOCUMENT),
    promise: "Only the first eight documents may enter the prompt.",
    surface: "server",
    cases: [
      {
        positive: pointer("reads eight"),
        negative: pointer("rejects nine"),
        pathKind: "server",
        mocks: [],
        breaks: "Nine eligible documents must never yield a ninth entry.",
      },
    ],
  };
}

function review(rows, text = DOCUMENT, source = SOURCE) {
  return reviewContracts(text, rows, (file) => (file === FILE ? source : undefined)).problems;
}

export function extraContractText(text) {
  const updated = DOCUMENT + "\n" + text;
  return review([fixture()], updated);
}

function mutate(edit) {
  const row = fixture();
  edit(row, row.cases[0]);
  return review([row]);
}

function changeTest(replacement) {
  const text = SOURCE.replace(NEGATIVE, replacement);
  return review([fixture(text)], DOCUMENT, text);
}

function sourceControls(row) {
  return [
    ["valid", review([row])],
    ["CRLF", review([row], DOCUMENT + "\r\n")],
    ["repeated assertion", changeTest(POSITIVE.replace("reads eight", "rejects nine"))],
    [
      "empty loop control",
      changeTest(
        'test("rejects nine", async ({ page }) => { for (const item of []) { await expect(page.getByRole(item)).toHaveCount(8); } });',
      ),
    ],
    ["changed quantity", review([row], DOCUMENT.replace("eight", "nine"))],
    ["new prose", review([row], DOCUMENT + "\nKeep original ordering.")],
    ["new heading", review([row], DOCUMENT + "\n## Never read twice")],
    ["empty inventory", review([])],
    ["deleted contract", review([row], "")],
    ["duplicate id", review([row, row])],
    [
      "unowned lines",
      mutate((item) => {
        item.lines = [2, 2];
      }),
    ],
  ];
}

// Keep only the refusal under test, so another problem cannot make a control pass.
function refusals(problems, reason) {
  return problems.filter((problem) => problem.includes(reason));
}

function movedPassageControls() {
  const row = fixture();
  const next = "Keep the reviewed order.";
  const following = { ...fixture(), id: "document-order", lines: [2, 2], sha256: digest(next) };
  const reorder = (text) =>
    review([row, following], text).filter((problem) => /new order|changed wording/u.test(problem));
  return [
    ["moved passage", review([row], "\n\n" + DOCUMENT)],
    [
      "repeated moved passage",
      refusals(review([row], `\n${DOCUMENT}\n${DOCUMENT}`), "review changed wording"),
    ],
    [
      "moved and changed passage",
      refusals(review([row], "\n" + DOCUMENT.replace("eight", "nine")), "review changed wording"),
    ],
    ["passages moved together", reorder(`\n${DOCUMENT}\n${next}`)],
    ["passages in a new order", reorder(`${next}\n${DOCUMENT}`)],
  ];
}

const SLICED = [
  'import { beforeEach, describe, expect, test } from "vitest";',
  'import { probe } from "./probe.js";',
  'import { other } from "./other.js";',
  "const LIMIT = 8;",
  "const observe = () => probe(LIMIT);",
  "const unrelated = () => other(1);",
  'test("stands alone", () => { expect(unrelated()).toBe(1); });',
  'test("leaves no trace", () => { expect(other(3)).toBe(3); });',
  'describe.each(["native"])("suite %s", (name) => {',
  "beforeEach(() => { probe.reset(); });",
  'test("reads eight", () => { expect(observe()).toBe(8); });',
  'test("rejects nine", () => { expect(observe()).not.toBe(9); });',
  "});",
].join("\n");

const COUNT = "const calls = probe.count++;";

// Writes that run when the test file loads. The fingerprint must show every form.
const LOADED_WRITES = {
  "new write in a default": "const ready = (probe.state = 1);",
  "new increment in a declaration": COUNT,
  "new decrement in a declaration": COUNT.replace("++", "--"),
  "new compound write in a declaration": COUNT.replace("++", " += 1"),
  "new deletion in a declaration": "const gone = delete probe.state;",
  "new write in a function called in place": "const ready = (() => { probe.state = 1; })();",
  "new write in a function expression called in place":
    "const ready = (function () { probe.state = 1; })();",
};

// Code that runs when the test file loads, in declarations that no code names.
const UNNAMED_RUNS = {
  "new plain call in an unnamed declaration": "const quiet = probe.install();",
  "new call in an unnamed function called in place": "const quiet = (() => probe.install())();",
  "new static initializer in an unnamed class": "class Quiet { static ready = probe.install(); }",
};

// Neither a function body nor an instance field runs when the file loads.
const DEFERRED_CODE = {
  "new function that writes when called": "const later = () => { probe.state = 1; };",
  "new instance field in an unnamed class": "class Later { ready = probe.install(); }",
};

// Change one part of a test file after its proofs were reviewed. Only text that a named proof runs
// or reads may ask for a new review.
// A module mock is hoisted over the whole file, under either name of Vitest's helpers.
function moduleMockControls(stale) {
  const atModule = stale("const LIMIT", 'vi.mock("./probe.js");\nconst LIMIT');
  const inTests = ["vi", "vitest"].map((helper) => [
    `module mock inside another test${helper === "vi" ? "" : ` through ${helper}`}`,
    stale("expect(other(3))", `${helper}.mock("./probe.js"); expect(other(3))`),
  ]);
  return [...inTests, ["new module setup", atModule]];
}

function proofSliceControls() {
  const change = (before, after) => {
    const source = SLICED.replace(before, after);
    if (source === SLICED) throw new Error(`control changes nothing: ${before}`);
    return review([fixture(SLICED)], DOCUMENT, source);
  };
  const stale = (before, after) => refusals(change(before, after), "review changed test proof");
  const wholeFile = fixture(SLICED);
  wholeFile.cases[0].positive = { path: FILE, title: "reads eight", sha256: digest(SLICED) };
  return [
    ["edited unrelated test", change("toBe(1)", "toBe(2)")],
    ["edited unrelated helper", change("other(1)", "other(2)")],
    ["edited comment", change("const LIMIT", "// The documented bound.\nconst LIMIT")],
    ["changed helper", stale("probe(LIMIT)", "probe(LIMIT, true)")],
    ["changed constant behind a helper", stale("LIMIT = 8", "LIMIT = 9")],
    ["changed import source", stale("./probe.js", "./stub.js")],
    ["changed suite hook", stale("probe.reset()", "probe.stub()")],
    ["changed suite table", stale('["native"]', '["direct"]')],
    ["changed suite parameter", stale("(name) =>", "(name = 9) =>")],
    [
      "new spy outside the test",
      stale("const LIMIT", 'const quiet = vi.spyOn(probe, "run");\nconst LIMIT'),
    ],
    [
      "new static block",
      stale("const LIMIT", "class Quiet { static { probe.stub(); } }\nconst LIMIT"),
    ],
    ...moduleMockControls(stale),
    [
      "changed test environment",
      stale("import { before", "// @vitest-environment jsdom\nimport { before"),
    ],
    ...Object.entries({ ...LOADED_WRITES, ...UNNAMED_RUNS }).map(([name, statement]) => [
      name,
      stale("const LIMIT", statement + "\nconst LIMIT"),
    ]),
    ...Object.entries(DEFERRED_CODE).map(([name, statement]) => [
      name,
      change("const LIMIT", statement + "\nconst LIMIT"),
    ]),
    [
      "whole-file pin on a test",
      refusals(review([wholeFile], DOCUMENT, SLICED), "installed evidence requires a named entry"),
    ],
  ];
}

function caseControls() {
  return [
    [
      "missing case",
      mutate((item) => {
        item.cases = [];
      }),
    ],
    [
      "duplicate case",
      mutate((item, pair) => {
        item.cases.push(pair);
      }),
    ],
    [
      "missing control",
      mutate((_, pair) => {
        delete pair.negative;
      }),
    ],
    [
      "same control",
      mutate((_, pair) => {
        pair.negative = pair.positive;
      }),
    ],
  ];
}

export function contractControls() {
  const row = fixture();
  return [
    ...sourceControls(row),
    ...movedPassageControls(),
    ...caseControls(),
    ...proofSliceControls(),
    ...bindingControls(),
    ...registrationControls(row),
    ...discoveryControls(),
    ...clonedAssertionControls(),
    ...runtimeSkipControls(),
    ...instrumentControls(),
    ...unavailableControls(),
    ...trackedDefectControls(),
    ...tableControls(),
    ...decisionControls(),
    ...memoryControls(),
  ];
}

// These controls compare reviewed fingerprints with product files that any change may touch.
// Release qualification runs them with the inventory. Each names whether the checker must accept it.
export function reviewedSourceControls() {
  const accepted = new Set(["tracked contract with reviewed case", "bound workflow dependency"]);
  return [...trackedDefectBindingControls(), ...resolverWorkflowControls()].map(
    ([name, problems]) => ({ name, problems, accepted: accepted.has(name) }),
  );
}

function trackedDefectControls() {
  const id = "offline-report";
  const { contractSha256: sha256, surface, ...trackedDefect } = highFollowUps[id];
  const row = { id, sha256, surface, trackedDefect };
  const variants = [
    ["reviewed HIGH entry", row],
    ["omitted HIGH entry", { ...row, trackedDefect: undefined }],
    [
      "another issue for HIGH entry",
      {
        ...row,
        trackedDefect: { ...trackedDefect, url: trackedDefect.url.replace("4931", "4905") },
      },
    ],
    ["lower severity", { ...row, trackedDefect: { ...trackedDefect, severity: "MEDIUM" } }],
    ["different HIGH entry", { ...row, trackedDefect: { ...trackedDefect, entry: "LAB-0427" } }],
    [
      "changed HIGH entry fingerprint",
      { ...row, trackedDefect: { ...trackedDefect, entrySha256: "0".repeat(64) } },
    ],
    ["different tracked contract", { ...row, id: "document-limit" }],
    ["changed tracked contract wording", { ...row, sha256: digest(DOCUMENT) }],
    ["changed tracked contract surface", { ...row, surface: "server" }],
  ];
  // Prove that the inventory review itself applies the disposition check to a recorded gap.
  const unreviewed = { ...fixture(), id, gap: "open", trackedDefect };
  const disposition = "expected the reviewed HIGH entry in #4931 for this contract";
  const inventoryReview = [
    "tracked gap with unreviewed wording",
    review([unreviewed]).filter((problem) => problem.endsWith(disposition)),
  ];
  const checks = variants.map(([name, candidate]) => {
    try {
      checkTrackedDefect(candidate);
      return [name, []];
    } catch (error) {
      return [name, [error.message]];
    }
  });
  return [...checks, inventoryReview];
}

function trackedDefectBindingControls() {
  const inventory = JSON.parse(
    routeSource("docs/qa/instruments/release-lab/contracts/inventory.json"),
  );
  const reviewed = inventory.find(({ id }) => id === "offline-report");
  const [first, last] = reviewed.lines;
  const contract = routeSource("docs/feature-contracts.md")
    .replaceAll("\r\n", "\n")
    .split("\n")
    .slice(first - 1, last)
    .join("\n");
  const row = { ...reviewed, lines: [1, last - first + 1] };
  const valid = reviewContracts(contract, [row], routeSource);
  const changed = { ...row, trackedDefect: { ...row.trackedDefect, entry: "LAB-0427" } };
  const invalid = reviewContracts(contract, [changed], routeSource);
  return [
    [
      "tracked contract with reviewed case",
      valid.trackedHigh[0] === row.id ? valid.problems : ["missing reviewed HIGH disposition"],
    ],
    [
      "unmatched HIGH entry cannot track a contract",
      invalid.trackedHigh.length === 0
        ? invalid.problems.filter((problem) =>
            problem.endsWith("expected the reviewed HIGH entry in #4931 for this contract"),
          )
        : [],
    ],
  ];
}

function instrumentControls() {
  return [
    ...installedControls(),
    ...runnerControls(),
    ...wireObserverControls(),
    ...archiveControls(),
    ...nativeFolderControls(),
    ...assertionBoundaryControls(),
    ...unreachedControls(),
    ...vacuousControls(),
    ...conditionalAssertionControls(),
    ...vacuityControls(),
    ...reachabilityControls(),
    ...shadowedNameControls(),
    ...ruleControls(),
  ];
}

function inspectHelper(body, keyword = "export ") {
  const source = `${keyword}function assertProof(sample) { ${body} }`;
  const tree = ts.createSourceFile("proof.mjs", source, ts.ScriptTarget.Latest, true);
  const canReject = exportedAssertion(tree, "assertProof", { matchers: false });
  return canReject ? [] : ["installed helper has no failure path"];
}

function assertionBoundaryControls() {
  const inspect = inspectHelper;
  const reject = "if (!sample) throw new Error('proof-failed');";
  return [
    ["installed helper can reject", inspect(reject)],
    [
      "installed helper rejects wrong failure",
      inspect(
        "try { operation(sample); } catch (error) { if (matches(error)) return; throw error; }",
      ),
    ],
    ["inert installed helper", inspect("return sample;")],
    ["dead installed helper", inspect("const enabled = false; if (enabled) { " + reject + " }")],
    ["suppressed installed helper failure", inspect("try { " + reject + " } catch {}")],
  ];
}

function resolverWorkflowControls() {
  const path = "scripts/testing/release-lab/publication/release-tree.mjs";
  const pointer = (title) => ({
    path,
    title,
    entry: "npmFolderPrVersionResolver",
    labId: "LAB-0422",
    sha256: digest(routeSource(path)),
  });
  const row = fixture();
  row.surface = "binary";
  const [pair] = row.cases;
  pair.pathKind = "binary";
  pair.positive = pointer("assertNpmFolderPrResolver");
  pair.negative = pointer("rejectBlindNpmFolderPrResolver");
  const changed = (path, before, after) => (file) =>
    file === path ? routeSource(file).replace(before, after) : routeSource(file);
  const workflow = changed(
    ".github/workflows/npm-folder-qualify.yml",
    "publishable == 'true'",
    "publishable == 'false'",
  );
  const script = changed(
    "scripts/resolve-npm-folder-version.mjs",
    "if (!npmHasVersion(",
    "if (npmHasVersion(",
  );
  return [
    ["bound workflow dependency", reviewContracts(DOCUMENT, [row], routeSource).problems],
    ["changed workflow dependency", reviewContracts(DOCUMENT, [row], workflow).problems],
    ["changed workflow script", reviewContracts(DOCUMENT, [row], script).problems],
  ];
}

function nativeFolderControls() {
  const path = "scripts/testing/release-lab/folders/index.mjs";
  const pointer = (title) => ({
    path,
    title,
    entry: "runNativeFolders",
    labId: "LAB-0141",
    sha256: digest(routeSource(path)),
  });
  const row = fixture();
  row.surface = "binary";
  const [pair] = row.cases;
  pair.pathKind = "binary";
  pair.positive = pointer("proveStandaloneNativeStart");
  pair.negative = pointer("rejectStandaloneNativeBoundary");
  const diverted = (file) =>
    file.endsWith("/qualify.mjs")
      ? routeSource(file).replace(
          '"native-folders": nativeFoldersReport',
          '"native-folders": caseReport',
        )
      : routeSource(file);
  const wrongForm = {
    ...row,
    cases: [{ ...pair, negative: pointer("rejectNpmCorruptInstall") }],
  };
  return [
    ["native folder command", reviewContracts(DOCUMENT, [row], routeSource).problems],
    ["diverted native folder command", reviewContracts(DOCUMENT, [row], diverted).problems],
    [
      "unrelated native folder control",
      reviewContracts(DOCUMENT, [wrongForm], routeSource).problems,
    ],
  ];
}

function moduleSwitch(value) {
  const control = NEGATIVE.replace("await expect", "if (enabled) await expect");
  return changeTest("const enabled = " + value + ";\n" + control);
}

function hookControl(body) {
  return changeTest(NEGATIVE + "\ntest.beforeEach((ctx) => { " + body + " });");
}

const stub = (body) => 'test("rejects nine", async () => { ' + body + " });";

function unreachedControls() {
  return [
    ["constant true return", changeTest(stub("if (true) return; expect(result).toBe(9);"))],
    ["return inside a block", changeTest(stub("{ return; } expect(result).toBe(9);"))],
    ["loop left early", changeTest(stub("for (;;) { break; expect(result).toBe(9); }"))],
    ["module switch off", moduleSwitch("false")],
    ["module switch on", moduleSwitch("true")],
    ["hook that skips", hookControl("ctx.skip();")],
    ["hook that prepares", hookControl("prepare(ctx);")],
    ["hook with a skip option", hookControl("if (options.skip) return; assert.fail();")],
    [
      "hook that hands on a skip option",
      hookControl("seed(options.skip); const s = options.skip;"),
    ],
    [
      "hook that skips in its callbacks",
      hookControl("load().then((cursor) => cursor.skip(10)); pages.map((page) => page.fail);"),
    ],
    [
      "hook with a helper that reads an option",
      changeTest(
        NEGATIVE +
          "\nfunction seed(options) { if (options.skip) return; }\ntest.beforeEach(() => { seed({}); });",
      ),
    ],
    ["hook that skips rows", hookControl("db.find().skip(10); server.close();")],
    [
      "named hook that skips",
      changeTest(NEGATIVE + "\nfunction prepare(ctx) { ctx.skip(); }\ntest.beforeEach(prepare);"),
    ],
    ...skippingHooks().map(([name, hook]) => [name, changeTest(NEGATIVE + "\n" + hook)]),
    [
      "skipping hook of a sibling suite",
      changeTest(
        NEGATIVE + '\ndescribe("other", () => { beforeEach((ctx) => { ctx.skip(); }); });',
      ),
    ],
    ...exitControls(),
    ...bindingScopeControls(),
  ];
}

function skippingHooks() {
  return [
    ["hook that skips through test info", "test.beforeEach(({ page }, info) => { info.skip(); });"],
    ["hook that marks a case", "test.beforeEach(({ page }, info) => { info.fixme(); });"],
    ["hook that skips through the runner", "test.beforeEach(() => { test.info().skip(); });"],
    ["hook that skips through an alias", "test.beforeEach((ctx) => { const c = ctx; c.skip(); });"],
    ["wrapped hook that skips", "test.beforeEach(guard((ctx) => ctx.skip()));"],
    [
      "hook that skips through a reference",
      "test.beforeEach((ctx) => { const s = ctx.skip; s(); });",
    ],
    ["hook that calls a skip indirectly", "test.beforeEach((ctx) => { ctx.skip.call(ctx); });"],
    ["hook that expects a failure", "test.beforeEach((_, info) => { info.fail(); });"],
    [
      "hook with a helper declared twice",
      "function ready(c) { c.skip(); }\ntest.beforeEach((ctx) => { ready(ctx); });\n" +
        "function other() { function ready() {} }",
    ],
    ["titled hook that skips", 'test.beforeEach("ready", (_, info) => { info.skip(); });'],
    ["hook with a destructured skip", "test.beforeEach(({ skip }) => { skip(); });"],
    [
      "hook in a constant that skips",
      "const prepare = (ctx) => { ctx.skip(); };\ntest.beforeEach(prepare);",
    ],
  ];
}

const AFTER = " expect(result).toBe(9);";

function exitControls() {
  const exits = {
    "exit in a try block": "try { return; } finally { close(); }",
    "exit in finally": "try { work(); } finally { return; }",
    "exit in try and catch": "try { return; } catch { return; }",
    "exit in a labelled block": "done: { return; }",
    "exit in every switch clause": "switch (kind) { case 1: return; default: return; }",
    "exit in a do loop": "do { return; } while (more);",
    "endless loop": "while (true) { work(); }",
    "endless loop without a condition": "for (;;) { work(); }",
    "endless loop around a callback with a loop":
      "while (true) { run(() => { for (;;) { break; } }); }",
    "exit by an error": "throw new Error();",
    "exit in both branches": "if (kind) return; else return;",
  };
  const runs = {
    "caught exit": "try { return; } catch { work(); }",
    "left label": "done: { if (kind) break done; return; }",
    "switch without default": "switch (kind) { case 1: return; }",
    "switch clause that breaks": "switch (kind) { case 1: break; default: return; }",
    "loop with an exit": "while (true) { if (kind) break; }",
    "exit in one branch": "if (kind) return;",
    "switch that runs on": "switch (kind) { case 1: return; default: work(); }",
    "loop that continues": "do { if (kind) continue; return; } while (more);",
  };
  return Object.entries({ ...exits, ...runs }).map(([name, body]) => [
    name,
    changeTest(stub(body + AFTER)),
  ]);
}

function collectionControls() {
  const filled = "run((value) => values.push(value)); expect(values).toEqual([9]);";
  return [
    ["collection filled inside the test", changeTest(stub("const values = []; " + filled))],
    [
      "list handed over by name",
      changeTest(stub("const seen = []; run({ seen }); expect(seen).toEqual([9]);")),
    ],
    ["seeded list that grows", changeTest("const values = [1];\n" + stub(filled))],
    [
      "object changed by other code",
      changeTest(
        "const state = { calls: 0 };\n" + stub("run(state); expect(state).toEqual({ calls: 9 });"),
      ),
    ],
    [
      "constant list for an observed value",
      changeTest(stub("expect([8, 7]).not.toContain(run());")),
    ],
    [
      "constant value for a loose matcher",
      changeTest(stub("expect({ nine: 9 }).toEqual(expect.any(Object));")),
    ],
    [
      "local list that nobody fills",
      changeTest(stub("const values = [9]; expect(values).toEqual([9]);")),
    ],
    [
      "loop left by continue",
      changeTest(stub("for (const row of rows) { continue; expect(row).toBe(9); }")),
    ],
  ];
}

function bindingScopeControls() {
  const guarded = NEGATIVE.replace("await expect", "if (enabled) await expect");
  return [
    [
      "parameter hiding a module switch",
      changeTest("const enabled = false;\n" + guarded.replace("{ page }", "{ page, enabled }")),
    ],
    ["switch declared after the test", changeTest(guarded + "\nconst enabled = false;")],
    ...collectionControls(),
    [
      "constant module array",
      changeTest("const nine = [9];\n" + stub("expect(nine).toEqual([9]);")),
    ],
    [
      "constant module object",
      changeTest("const nine = { value: 9 };\n" + stub("expect(nine).toEqual({ value: 9 });")),
    ],
    [
      "constant empty rows",
      changeTest(
        "const rows = [] as const;\n" + stub("for (const row of rows) expect(row).toBe(9);"),
      ),
    ],
    [
      "object filled by other code",
      changeTest("const seen = {};\nlisten(seen);\n" + stub("expect(seen).toEqual({ value: 9 });")),
    ],
    [
      "collection filled by other code",
      changeTest(
        "const events = [];\nlisten((event) => events.push(event));\n" +
          stub("for (const event of events) expect(event).toBe(9);"),
      ),
    ],
    [
      "nested block that exits before the test",
      changeTest('describe("dead", () => { { return; } ' + NEGATIVE + "});"),
    ],
  ];
}

function vacuousControls() {
  return [
    ["empty loop", changeTest(stub("[].forEach(value => expect(value).toBe(9));"))],
    [
      "empty typed iteration",
      changeTest(stub("for (const value of ([] as const)) expect(value).toBe(9);")),
    ],
    ["constant false while", changeTest(stub("while ((false)) expect(result).toBe(9);"))],
    ["constant false for", changeTest(stub("for (; false;) expect(result).toBe(9);"))],
    [
      "caught assertion",
      changeTest(stub("try { await expect(result).toHaveCount(9); } catch { return; }")),
    ],
    [
      "assertion suppressed by finally",
      changeTest(stub("try { await expect(result).toHaveCount(9); } finally { return; }")),
    ],
    [
      "assertion suppressed inside nested cleanup",
      changeTest(
        stub("try { await expect(result).toHaveCount(9); } finally { try { return; } catch {} }"),
      ),
    ],
    [
      "discarded asynchronous assertion",
      changeTest(stub("await expect(result).toHaveCount(9).catch(() => undefined);")),
    ],
    [
      "constant object matcher",
      changeTest(stub("expect(({ observed: 9 }) as const).toEqual({ observed: 9 });")),
    ],
    ["literal local assertion", changeTest(stub("const answer = 9; expect(answer).toBe(9);"))],
    ["unreachable negated branch", changeTest(stub("if (!true) expect(result).toBe(9);"))],
    [
      "unreachable constant branch",
      changeTest(stub("const enabled = false; if (enabled) expect(result).toBe(9);")),
    ],
    ["unused assertion callback", changeTest(stub("discard(() => expect(answer).toBe(9));"))],
    ["vacuous literal", changeTest(stub("expect(true).toBe(true);"))],
    ["short circuit", changeTest(stub("false && expect(result).toBe(9);"))],
    ["conditional constant", changeTest(stub("true ? true : expect(result).toBe(9);"))],
    ["post-exit suite", changeTest('describe("dead", () => { return; ' + NEGATIVE + "});")],
    ["control only calls positive", installed("export function rejects() { reads(); }")],
  ];
}

const rejecting = (body) => "export function rejects() { " + body + " }";
const asserted = "check(probe() !== 9);";

// Paths that leave the case without the check, whatever form the unread condition has.
const UNCERTAIN = {
  "check after a possible return": "if (probe.optional) return; " + asserted,
  "check in one clause": "switch (probe.kind) { case 1: " + asserted + " }",
  "check missing in the default":
    "switch (probe.kind) { case 1: " + asserted + " break; default: work(); }",
  "check behind a clause that breaks":
    "switch (probe.kind) { case 1: break; default: " + asserted + " }",
  "check in a loop over observed rows": "for (const row of probe.rows) check(row);",
  "check in a loop over spread rows": "for (const row of [...probe.rows]) check(row);",
  "check in a loop on an observation": "while (probe.more) " + asserted,
  "check after a possible continue":
    "do { if (probe.skip) continue; " + asserted + " } while (probe.more);",
  "check after a break of an endless loop":
    "while (true) { if (probe.done) break; " + asserted + " }",
  "check after a labelled break": "done: { if (probe.done) break done; " + asserted + " }",
  "check before a handler that goes on": "try { " + asserted + " } catch { work(); }",
  "check after a loop that may return":
    "do { if (probe.done) return; } while (probe.more); " + asserted,
  "check dropped by a return in finally": "try { " + asserted + " } finally { return; }",
  "check only in a handler": "try { probe.run(); } catch { " + asserted + " }",
  "check dropped by a possible return in finally":
    "try { " + asserted + " } finally { if (probe.quiet) return; }",
  "check in a default of a destructured name":
    "const { value = " + asserted.slice(0, -1) + " } = probe;",
  "check in a class body": "class Late { value = " + asserted + " }",
};

// Every path that leaves the case without a failure made the check.
const CERTAIN = {
  "check in every clause":
    "switch (probe.kind) { case 1: " + asserted + " break; default: " + asserted + " }",
  "check reached by falling through":
    "switch (probe.kind) { case 1: work(); default: " + asserted + " }",
  "check after a possible throw": "if (probe.broken) throw new Error(); " + asserted,
  "check after a possible exit that checks":
    "if (probe.optional) { " + asserted + " return; } " + asserted,
  "check before a possible return": asserted + " if (probe.optional) return; work();",
  "check in a loop over written rows": 'for (const row of ["light", "dark"]) check(probe(row));',
  "check in a do loop": "do { " + asserted + " } while (probe.more);",
  "check before the break of an endless loop":
    "for (;;) { " + asserted + " if (probe.done) break; }",
  "check behind an endless loop": "for (;;) { if (probe.done) break; } " + asserted,
  "check at the only break of an endless loop":
    "for (;;) { if (probe.done) { " + asserted + " break; } }",
  "check beside a continue of an endless loop":
    "for (;;) { if (probe.again) continue; " + asserted + " return; }",
  "check beside a labelled continue of an endless loop":
    "retry: for (;;) { for (const row of probe.rows) { if (row) continue retry; } " +
    asserted +
    " return; }",
  "check behind a switch": "switch (probe.kind) { case 1: break; default: work(); } " + asserted,
  "check behind a labelled block": "done: { if (probe.done) break done; } " + asserted,
  "check in the branch that runs": "if (true) " + asserted,
  "check in the other branch that runs": "if (false) work(); else " + asserted,
  "check in a counted loop head": "for (let row = " + asserted + " probe.more; row++) work();",
  "check in a condition": "if (" + asserted.slice(0, -1) + ") work();",
  "check in a loop head": "for (const row of rows(" + asserted.slice(0, -1) + ")) work(row);",
  "check in a switch head": "switch (" + asserted.slice(0, -1) + ") { case 1: work(); }",
  "check in a returned value": "return " + asserted,
  "check of a failure that must come":
    "try { probe.run(); } catch { " + asserted + " return; } throw new Error();",
  "check in finally": "try { probe.run(); } finally { " + asserted + " }",
  "check before cleanup": "try { " + asserted + " } finally { work(); }",
  "check before a handler that throws again":
    "try { " + asserted + " } catch (error) { throw error; }",
};

const EXPECT = 'import { expect } from "@playwright/test";\n';
const observes = "expect(probe()).toBe(9);";

// A matcher follows the same rule as a check.
const MATCHERS = {
  "matcher in an installed case": observes,
  "matcher under an unknown condition": "if (probe.optional) " + observes,
  "matcher after a possible return": "if (probe.optional) return; " + observes,
  "matcher on both sides of a condition": "if (probe.optional) " + observes + " else " + observes,
  "matcher in a condition": "if (" + observes.slice(0, -1) + ") work();",
};

function flowControls() {
  const flows = Object.entries({ ...UNCERTAIN, ...CERTAIN });
  return [
    ...flows.map(([name, body]) => [name, installed(rejecting(body))]),
    ...Object.entries(MATCHERS).map(([name, body]) => [name, installed(EXPECT + rejecting(body))]),
  ];
}

// What an imported or local helper of the lab must do so that a call of it proves something.
function helperControls() {
  const verify = () => undefined;
  const inspect = (body, helpers = 'import { check } from "./other.mjs";') => {
    const source = helpers + "\nexport function assertProof(sample) { " + body + " }";
    const tree = ts.createSourceFile("proof.mjs", source, ts.ScriptTarget.Latest, true);
    const canReject = exportedAssertion(tree, "assertProof", { matchers: false, verify });
    return canReject ? [] : ["installed helper has no failure path"];
  };
  const refuse = "function refuse() { throw new Error(); }";
  const report = "function refuse(problem) { if (problem) throw new Error(); }";
  return [
    ["helper that checks", inspect("check(sample.value);")],
    ["helper that checks on a condition", inspect("if (sample.optional) check(sample.value);")],
    ["helper that refuses on a condition", inspect("if (sample.wrong) refuse();", refuse)],
    ["helper that may refuse on a condition", inspect("if (sample.on) refuse(sample);", report)],
    [
      "unreviewed assertion under a condition",
      installed(
        'import { assertAdmission } from "./proof.mjs";\n' +
          rejecting(asserted + " if (probe.optional) assertAdmission();"),
      ),
    ],
  ];
}

function conditionalAssertionControls() {
  return [
    ...flowControls(),
    ...helperControls(),
    [
      "assertion under an unknown condition",
      installed("export function rejects() { if (probe.optional) check(probe() !== 9); }"),
    ],
    [
      "assertion missing on one path of an else-if",
      installed(
        "export function rejects() { if (probe.a) check(probe() !== 9); else if (probe.b) check(probe() < 9); }",
      ),
    ],
    [
      "assertion on both sides of a condition",
      installed(
        "export function rejects() { if (probe.optional) check(probe() !== 9); else check(probe() < 9); }",
      ),
    ],
    [
      "guard helper under a condition",
      installed(
        "function guard() { check(probe() !== 9); }\nexport function rejects() { if (probe.optional) guard(); }",
      ),
    ],
  ];
}

// Conditions that can never fail a check, whatever the installed application does.
const CONSTANT_CONDITIONS = {
  "an array": "[]",
  "an object": "{}",
  "a negative number": "-1",
  "a literal comparison": "1 === 1",
  "a filled template": "`x${probe()}`",
  "a regular expression": "/a/",
  "a doubly negated array": "!![]",
  "a function": "() => false",
  "a new object": "new Set()",
  "a type name": "typeof probe()",
  "a negated constant sum": "!(1 - 1)",
  "a positive number": "+1",
  "a comparison with void": "1 !== void 0",
  "a comparison with undefined": "1 !== undefined",
  "a template of a constant": "`${1}`",
  "a compared list": "[1] === 1",
  "a compared object": "({ a: 1 }) === 1",
  "a compared shorthand": "({ undefined }) === 1",
  "a compared constant spread": "[{ ...{ a: 1 } }] === 1",
  "a filled list": "[probe()]",
  "a filled object": "{ a: probe() }",
  "a function expression": "function () {}",
  "a class": "class {}",
  "a true alternative": "true || probe()",
  "a written choice": "true ? 1 : 2",
  infinity: "Infinity",
  "no number": "NaN",
  "a comparison with null": "null === null",
  "a comparison with false": "false === null",
};

// Conditions that the installed application decides.
const OPEN_CONDITIONS = {
  "a comparison with a spread": "[1, { ...probe() }] === 0",
  "a template without text": "`${probe()}`",
  "an observed choice": "probe.ready ? 1 : 0",
};

const POLLS = {
  "polled constant of a block": "() => { return 9; }",
  "polled constant of a function": "function () { return 9; }",
  "polled constant beside a nested function":
    "() => { [].map(() => { return read(); }); return 9; }",
  "polled observation of a block": "async () => { if (ready) return read(); return 9; }",
};

const ASSERTION_BODIES = {
  "matcher of a negative number": "expect(-1).toBe(-1);",
  "matcher of a constant sum": "expect(1 + 1).toBe(2);",
  "polled constant": "await expect.poll(() => 9).toBe(9);",
  "polled observation": "await expect.poll(() => read()).toBe(9);",
  "polled constant of a named callback": "const nine = () => 9; await expect.poll(nine).toBe(9);",
  "polled constant of a declared function":
    "function nine() { return 9; } await expect.poll(nine).toBe(9);",
  "polled observation of a declared function":
    "function nine() { return read(); } await expect.poll(nine).toBe(9);",
  "polled function of another module": "await expect.poll(read).toBe(9);",
  "poll wrapped over lines": "await expect\n  .poll(() => read())\n  .toBe(9);",
  "wrapped loose matcher": "expect({ nine: 9 }).toEqual(expect\n  .any(Object));",
  "poll without a callback": "await expect.poll().toBe(9);",
  "soft assertion": "expect.soft(result).toBe(9);",
};

const aliased = (body) => 'import { check as verify } from "./proof.mjs";\n' + rejecting(body);

function vacuityControls() {
  return [
    ...Object.entries({ ...CONSTANT_CONDITIONS, ...OPEN_CONDITIONS }).map(([name, condition]) => [
      "check of " + name,
      installed(rejecting("check(" + condition + ");")),
    ]),
    ["aliased check of a constant", installed(aliased("verify(true);"))],
    ["aliased check without a condition", installed(aliased("verify();"))],
    ["aliased check of an observation", installed(aliased("verify(probe() !== 9);"))],
    [
      "aliased check under an unknown condition",
      installed(aliased("if (probe.optional) verify(probe() !== 9);")),
    ],
    ...Object.entries(POLLS).map(([name, callback]) => [
      name,
      changeTest(stub("await expect.poll(" + callback + ").toBe(9);")),
    ]),
    ...Object.entries(ASSERTION_BODIES).map(([name, body]) => [name, changeTest(stub(body))]),
  ];
}

// Code that never runs, or only on a condition the checker cannot read.
const UNREACHED = {
  "check after a return in a case": "switch (probe.kind) { case 1: return; " + asserted + " }",
  "check after a return in a default": "switch (probe.kind) { default: return; " + asserted + " }",
  "check assigned only when unset": "probe.done ||= " + asserted,
  "check assigned only when set": "probe.done &&= " + asserted,
  "check assigned only when missing": "probe.done ??= " + asserted,
  "check passed to an optional call": "probe.target?.run(check(probe() !== 9));",
};

const DEAD_CONDITIONS = {
  "an undefined condition": "undefined",
  "a void condition": "void 0",
  "an unequal comparison": "1 === 2",
  "a false conjunction": "false && probe()",
  "a false alternative": "false || 0",
  "an equal pair compared unequal": "1 !== 1",
};

// An assertion whose failure a later handler receives.
const SWALLOWED = {
  "check handled by a second then": "await check(probe()).then(() => {}, () => {});",
  "check collected by allSettled": "await Promise.allSettled([check(probe())]);",
  "check collected by a voided allSettled": "void Promise.allSettled([check(probe())]);",
  "check collected by a wrapped allSettled": "(await Promise.allSettled([check(probe())]));",
};

// The left operand and the condition of a ternary run on every path.
const ALWAYS_RUN = {
  "check left of an or": "const value = check(probe() !== 9) || 1;",
  "check left of a nullish default": "const value = check(probe() !== 9) ?? 1;",
  "check as a ternary condition": "const value = check(probe() !== 9) ? 1 : 2;",
  "check before an optional call": "check(probe() !== 9)?.toString();",
  "check in a judged allSettled": "report(await Promise.allSettled([check(probe() !== 9)]));",
  "check followed by one then": "await check(probe() !== 9).then(() => 0);",
  "check in another allSettled": "pool.allSettled([check(probe() !== 9)]);",
};

function reachabilityControls() {
  const dead = Object.entries(DEAD_CONDITIONS).map(([name, condition]) => [
    "assertion behind " + name,
    changeTest(stub("if (" + condition + ") expect(result).toBe(9);")),
  ]);
  const bodies = Object.entries({ ...UNREACHED, ...SWALLOWED, ...ALWAYS_RUN });
  return [...dead, ...bodies.map(([name, body]) => [name, installed(rejecting(body))])];
}

// A local name is not the imported assertion or the case function that it hides.
function shadowedNameControls() {
  const clause = (outer, inner) =>
    changeTest(
      "const ready = " +
        outer +
        ";\n" +
        stub(
          "switch (kind) { case 1: const ready = " +
            inner +
            "; if (ready) expect(result).toBe(9); }",
        ),
    );
  return [
    ["parameter named check", installed("export function rejects(check) { check(probe()); }")],
    ["local named check", installed(rejecting("const check = () => {}; check(probe());"))],
    [
      "local hides a case function",
      installed(rejecting(asserted), "reads(); const rejects = () => {}; rejects();"),
    ],
    ["constant of a case clause", clause("probe()", "false")],
    ["value of a case clause", clause("false", "probe()")],
  ];
}

// A loop variable hides the module switch of the same name.
const HIDDEN_BY_LOOP = "for (const enabled of flags) { if (enabled) expect(result).toBe(9); }";

const TEST_BODIES = {
  "switch declared later in the test": "if (late) expect(result).toBe(9); const late = false;",
  "empty list only iterated": "const rows = []; for (const row of rows) expect(row).toBe(9);",
  "frozen empty list handed on":
    "const rows = [] as const; keep(rows); for (const row of rows) expect(row).toBe(9);",
  "null condition": "if (null) expect(result).toBe(9);",
  "empty text condition": 'if ("") expect(result).toBe(9);',
  "unequal text condition": 'if ("a" === "b") expect(result).toBe(9);',
  "zero condition": "if (0) expect(result).toBe(9);",
  "assertion after an or": "done || expect(result).toBe(9);",
  "assertion after a nullish default": "done ?? expect(result).toBe(9);",
  "handler that may return":
    "try { expect(result).toBe(9); } catch (error) { if (known) return; throw error; }",
  "labelled break inside cleanup":
    "try { expect(result).toBe(9); } finally { done: { break done; } }",
  "switch break inside cleanup":
    "try { expect(result).toBe(9); } finally { switch (kind) { case 1: break; } }",
  "assertion in cleanup": "try { work(); } finally { expect(result).toBe(9); }",
  "assertion caught by name": 'await expect(result).toBe(9)["catch"](() => {});',
  "assertion in the branch that runs": "if (false) work(); else expect(result).toBe(9);",
  "call that is no matcher": "expect(result).describe(9);",
  "text observed by a matcher": 'expect("nine").toBe("nine");',
  "undefined observed by a matcher": "expect(undefined).toBe(undefined);",
  "false conjunction observed by a matcher": "expect(false && read()).toBe(false);",
  "unreachable return in a cleanup clause":
    "try { expect(result).toBe(9); } finally { switch (kind) { case 1: throw error; return; } }",
};

const HELPER_BODIES = {
  "handler whose caught error hides a switch":
    "const enabled = false; try { run(sample); } catch (enabled) { if (enabled) throw enabled; }",
  "handler without an attempt": "try {} catch { throw new Error(); }",
  "handler whose failure the cleanup drops":
    "try { run(sample); } catch (error) { throw error; } finally { return; }",
  "matcher without an expect import": "expect(sample).toBe(9);",
};

const LOCAL_PROOF = "function requireProof(value) { if (!value) throw new Error(); }\n";

function requiredProofControl() {
  const source = LOCAL_PROOF + "export function assertProof() { requireProof(true); }";
  const tree = ts.createSourceFile("proof.mjs", source, ts.ScriptTarget.Latest, true);
  const canReject = exportedAssertion(tree, "assertProof", { matchers: false });
  return canReject ? [] : ["installed helper has no failure path"];
}

function installedRuleControls() {
  const admission = 'import { assertAdmission } from "./proof.mjs";\n';
  return [
    ["check without a condition", installed(rejecting("check();"))],
    ["matcher in a module without expect", installed(rejecting("expect(probe()).toBe(9);"))],
    ["entry without export", installed(rejecting(asserted), undefined, "LAB-0150", "")],
    ["entry that is its own case", ownEntry()],
    [
      "unreviewed assertion of the lab module",
      installed(admission + rejecting("assertAdmission();")),
    ],
  ];
}

function ownEntry() {
  const body = "check(probe()); reads(); rejects();";
  const { path, source, row, pair } = installedFixture(rejecting(asserted), { body });
  pair.negative.title = pair.negative.entry;
  const read = (file) => (file === path ? source : routeSource(file));
  return reviewContracts(DOCUMENT, [row], read).problems;
}

function ruleControls() {
  return [
    ...Object.entries(TEST_BODIES).map(([name, body]) => [name, changeTest(stub(body))]),
    ...Object.entries(HELPER_BODIES).map(([name, body]) => [name, inspectHelper(body)]),
    ["private installed helper", inspectHelper("throw new Error();", "")],
    ["loop variable hides a switch", changeTest("const enabled = false;\n" + stub(HIDDEN_BY_LOOP))],
    ["required proof of a constant", requiredProofControl()],
    ...installedRuleControls(),
  ];
}

function clonedAssertionControls() {
  return [
    [
      "identical quoted assertion",
      changeTest(POSITIVE.replace("reads eight", "rejects nine").replaceAll('"row"', "'row'")),
    ],
    [
      "identical proof with renamed local",
      renamedControl(
        "const rows = probe(); expect(rows).toHaveCount(8);",
        "const entries = probe(); expect(entries).toHaveCount(8);",
      ),
    ],
    [
      "identical proof with inert statement",
      changeTest(
        POSITIVE.replace("reads eight", "rejects nine").replace("await expect", "; await expect"),
      ),
    ],
    [
      "different observed input",
      renamedControl(
        "const rows = probe(8); expect(rows).toHaveCount(8);",
        "const entries = probe(9); expect(entries).toHaveCount(8);",
      ),
    ],
  ];
}

function renamedControl(positive, negative) {
  const source = SOURCE.replace(
    POSITIVE,
    'test("reads eight", () => { ' + positive + " });",
  ).replace(NEGATIVE, 'test("rejects nine", () => { ' + negative + " });");
  return review([fixture(source)], DOCUMENT, source);
}

function archiveControls() {
  const path = "scripts/testing/release-lab/folders/index.mjs";
  const source = routeSource(path);
  const sha256 = digest(source.replaceAll("\r\n", "\n"));
  function inspect(surface, labId) {
    const row = fixture();
    row.surface = surface;
    const pair = row.cases[0];
    pair.pathKind = surface;
    const pointer = (title) => ({ path, entry: "run", labId, title, sha256 });
    pair.positive = pointer("prunedRuntime");
    pair.negative = pointer("changedFile");
    return reviewContracts(DOCUMENT, [row], routeSource).problems;
  }
  return [
    ["archive contents", inspect("archive", "LAB-0113")],
    ["wrong folder form", inspect("archive", "LAB-0141")],
    ["archive claiming first launch", inspect("binary", "LAB-0113")],
    ["archive claiming a browser", inspect("browser", "LAB-0113")],
  ];
}

function memoryControls() {
  const owner = "docs/owner-decisions.md";
  const adr = "docs/adr/ADR-0146-mode-aware-memory-capture.md";
  const policy = { path: adr, lines: [106, 122], sha256: digest("Refuse" + "\n".repeat(16)) };
  const decision = {
    path: owner,
    lines: [54, 56],
    sha256: digest("Refuse\n\n"),
    superseded: "Review",
  };
  const headings = {
    owner: "## Coding Workbench availability and Memory learning (2026-09-27)",
    adr: "### D2 — A routine fact is accepted at once; the mode does not hold it for review",
  };
  function run(document, pin, under = headings) {
    const row = { ...fixture(), id: "memory-mode", decision: { ...decision, adr: pin } };
    const files = new Map([
      [owner, "\n".repeat(52) + under.owner + "\nRefuse\n\n"],
      [adr, "\n".repeat(104) + under.adr + "\n" + document + "\n".repeat(16)],
      [FILE, SOURCE],
    ]);
    return reviewContracts(DOCUMENT, [row], (path) => files.get(path)).problems;
  }
  return [
    ["memory decision", run("Refuse", policy)],
    ["changed memory ADR", run("Review", policy)],
    ["missing memory ADR", run("Refuse", undefined)],
    [
      "memory decision under another heading",
      run("Refuse", policy, { ...headings, owner: "## Another decision" }),
    ],
    [
      "memory ADR under another heading",
      run("Refuse", policy, { ...headings, adr: "### D3 — Another rule" }),
    ],
  ];
}

function bindingControls() {
  return [
    [
      "unbound control",
      mutate((_, pair) => {
        pair.negative.title = "unknown";
      }),
    ],
    [
      "missing file",
      mutate((_, pair) => {
        pair.positive.path = "tests/unknown.test.ts";
      }),
    ],
    [
      "path outside lab",
      mutate((_, pair) => {
        pair.negative.path = "../elsewhere.test.ts";
      }),
    ],
    [
      "missing fault",
      mutate((_, pair) => {
        delete pair.breaks;
      }),
    ],
    ...installedBindingControls(),
    [
      "unnamed mocks",
      mutate((_, pair) => {
        pair.mocks = [""];
      }),
    ],
    [
      "wrong path",
      mutate((_, pair) => {
        pair.pathKind = "owner";
      }),
    ],
  ];
}

function installedBindingControls() {
  return [
    [
      "mixed installed controls",
      mutate((_, pair) => {
        pair.positive.labId = "LAB-0112";
        pair.negative.labId = "LAB-0110";
      }),
    ],
    [
      "out-of-band installed binding",
      mutate((_, pair) => {
        pair.positive.labId = "LAB-0112";
        pair.negative.labId = "LAB-0112";
      }),
    ],
  ];
}

function registrationControls(row) {
  return [
    ["changed assertion", review([row], DOCUMENT, SOURCE.replace("Count(9)", "Count(10)"))],
    ["no assertion", changeTest('test("rejects nine", () => {});')],
    ["comment", changeTest("// " + NEGATIVE)],
    ["skipped", changeTest(NEGATIVE.replace("test(", "test.skip("))],
    ["runtime skip", changeTest(NEGATIVE.replace("await expect", "test.skip(); await expect"))],
    ["skipped suite", changeTest('describe.skip("disabled", () => {' + NEGATIVE + "});")],
    ["only", changeTest(NEGATIVE.replace("test(", "test.only("))],
    ["ambiguous title", changeTest(NEGATIVE + "\n" + NEGATIVE)],
    ["disabled branch", changeTest("if (false) { " + NEGATIVE + " }")],
  ];
}

function discoveryControls() {
  function run(path, surface, source = SOURCE) {
    const row = fixture(source);
    const [pair] = row.cases;
    row.surface = surface;
    pair.pathKind = surface;
    pair.positive.path = path;
    pair.negative.path = path;
    return reviewContracts(DOCUMENT, [row], () => source).problems;
  }
  const browser = SOURCE.replace('"vitest"', '"@playwright/test"');
  const browserPath = "tests/e2e/read-documents.spec.ts";
  return [
    ["editor JSX discovery", run("packages/keiko-editor/src/read.test.tsx", "owner")],
    ["UI JSX discovery", run("packages/keiko-ui/src/app/read.test.tsx", "owner")],
    ["uncollected Vitest JSX", run("packages/keiko-server/src/read.test.tsx", "server")],
    ["uncollected UI test", run("packages/keiko-ui/src/read.test.ts", "owner")],
    ["development browser evidence", run(browserPath, "browser", browser)],
    ["development browser relabeled server evidence", run(browserPath, "server", browser)],
  ];
}

function routeSource(file) {
  return readFileSync(resolve(import.meta.dirname, "../../../..", file), "utf8");
}

function installedFixture(control, options = {}) {
  const { body = "reads(); rejects();", labId = "LAB-0150", keyword = "export " } = options;
  const path = "scripts/testing/release-lab/desktop/support.mjs";
  const source = [
    'import { check } from "./proof.mjs";',
    keyword + "function analyzeDownloads() {" + body + "}",
    "export function reads() { check(probe() === 8); }",
    control,
  ].join("\n");
  const row = fixture(source);
  row.surface = "browser";
  const pair = row.cases[0];
  pair.pathKind = row.surface;
  const pointer = (title) => ({
    path,
    title,
    labId,
    entry: "analyzeDownloads",
    sha256: digest(source),
  });
  pair.positive = pointer("reads");
  pair.negative = pointer("rejects");
  pair.mocks = ["mock-loopback provider"];
  return { path, source, row, pair };
}

function installed(control, body, labId, keyword, edit = (text) => text) {
  const options = { body, labId, keyword };
  const { path, source, row } = installedFixture(control, options);
  const read = (file) => (file === path ? source : edit(routeSource(file), file));
  return reviewContracts(DOCUMENT, [row], read).problems;
}

function installedFileMutations(control, mutations) {
  return mutations.map(([name, suffix, edit]) => [
    name,
    installed(control, undefined, undefined, undefined, (source, file) =>
      file.endsWith(suffix) ? edit(source) : source,
    ),
  ]);
}

function changeReleasePlans(source, change) {
  const catalog = JSON.parse(source);
  return JSON.stringify({ ...catalog, cases: change(catalog.cases) });
}

function installedControls() {
  const control = "export function rejects() { check(probe() !== 9); }";
  const { path, source, row, pair } = installedFixture(control);
  pair.mocks = [];
  const undeclared = reviewContracts(DOCUMENT, [row], (file) =>
    file === path ? source : routeSource(file),
  ).problems;
  return [
    ["installed", installed(control)],
    ...installedFileMutations(control, [
      [
        "replaced installed observer",
        "/desktop/proof.mjs",
        (source) =>
          source.replace("if (!condition) throw new LabCheckError(code, options);", "return;"),
      ],
    ]),
    ["unreported installed model mock", undeclared],
    ...routeControls(control),
    ...orphanControls(control),
  ];
}

function routeControls(control) {
  return [
    ...installedFileMutations(control, [
      [
        "unrelated installed case",
        "/plans.json",
        (source) =>
          changeReleasePlans(source, (plans) => [
            ...plans,
            { id: "LAB-9999", driver: "other", model: "none", ui: false },
          ]),
      ],
      [
        "changed installed plan",
        "/plans.json",
        (source) =>
          changeReleasePlans(source, (plans) =>
            plans.map((plan) =>
              plan.id === "LAB-0150" ? { ...plan, model: "local-profile" } : plan,
            ),
          ),
      ],
      [
        "redirected driver",
        "/driver-modules.generated.mjs",
        (source) =>
          source.replace('import("../desktop/index.mjs")', 'import("../editor/index.mjs")'),
      ],
      [
        "dropped desktop listing",
        "/dispatch.mjs",
        (source) =>
          source.replace("const casePlans = releasePlans.cases;", "const casePlans = [];"),
      ],
      [
        "inert command dispatch",
        "/dispatch.mjs",
        (source) => source.replace("return module[entry](options)", "return {}"),
      ],
    ]),
    ["empty route", installed(control, undefined, "")],
    ["unregistered route", installed(control, undefined, "LAB-9999")],
    ["wrong desktop route", installed(control, undefined, "LAB-0381")],
  ];
}

function orphanControls(control) {
  return [
    ...installedFileMutations(control, [
      [
        "missing dispatch",
        "/plans.json",
        (source) => source.replaceAll('"LAB-0150"', '"LAB-9999"'),
      ],
      [
        "detached desktop export",
        "/desktop/index.mjs",
        (source) => source.replace("await analyzeDownloads(", "await other("),
      ],
      [
        "missing cases command",
        "/qualify.mjs",
        (source) => source.replace("cases: caseReport", "cases: otherReport"),
      ],
    ]),
    ["detached function", installed(control, "reads(); /* rejects(); */")],
    ["unreachable function", installed(control, "reads(); if (false) rejects();")],
    ["unused wrapper", installed(control, "reads(); const unused = () => rejects();")],
    ["after return", installed(control, "reads(); return; rejects();")],
    ["vacuous installed assertion", installed("export function rejects() { check(true); }")],
    ["unexported function", installed(control.replace("export ", ""))],
    ["missing installed assertion", installed("export function rejects() {}")],
    [
      "unbound installed assertion",
      installed("export function rejects() { assertAdmission(probe()); }"),
    ],
    ["ambiguous installed function", installed(control + control)],
  ];
}

const direct = [
  'import { check } from "../desktop/proof.mjs";',
  "export function reads() { check(probe() === 8); }",
  "export function rejects() { check(probe() !== 9); }",
].join("\n");

const nested = 'import { reads } from "./picker.mjs"; export function deactivation() { reads(); }';
const chained = direct.replace("reads() {", "reads() { rejects();");

const run =
  'import { reads, rejects } from "./picker.mjs"; export function deactivation() { reads(); rejects(); }';

function checkRunner(source, helper = direct, entrySha256 = digest(source), surface = "browser") {
  const path = "scripts/testing/release-lab/models/picker.mjs";
  const entryPath = "scripts/testing/release-lab/models/deactivation.mjs";
  const row = fixture(helper);
  row.surface = surface;
  const pair = row.cases[0];
  pair.pathKind = row.surface;
  const pointer = (title) => ({
    path,
    entryPath,
    entrySha256,
    title,
    entry: "deactivation",
    labId: "LAB-0110",
    sha256: digest(helper),
  });
  pair.positive = pointer("reads");
  pair.negative = pointer("rejects");
  pair.mocks = ["mock-loopback provider"];
  const read = (file) => {
    if (file === path) return helper;
    if (file === entryPath) return source;
    return routeSource(file);
  };
  return reviewContracts(DOCUMENT, [row], read).problems;
}

function runnerBoundaryControls() {
  return [
    [
      "runner import of a private helper",
      checkRunner(
        run.replace("reads, rejects }", "both }").replace("reads(); rejects();", "both();"),
        direct + "\nfunction both() { reads(); rejects(); }",
      ),
    ],
    [
      "unreviewed assertion of the runner",
      checkRunner(
        'import { assertAdmission } from "../desktop/proof.mjs";\n' +
          run.replace("reads(); rejects();", "assertAdmission(); reads(); rejects();"),
      ),
    ],
  ];
}

function runnerControls() {
  return [
    ["installed helper", checkRunner(run)],
    ["browser proof for binary promise", checkRunner(run, direct, digest(run), "binary")],
    ["missing helper call", checkRunner(run.replace("rejects();", ""))],
    ["missing runner import", checkRunner(run.replace(", rejects", ""))],
    ["wrong helper import", checkRunner(run.replace("picker.mjs", "other.mjs"))],
    ["changed runner", checkRunner(run + "\n", direct, digest(run))],
    ["nested installed helper", checkRunner(nested, chained)],
    ["detached nested helper", checkRunner(nested)],
    [
      "dead nested helper",
      checkRunner(
        nested,
        direct.replace("check(probe() === 8);", "check(probe() === 8); return; rejects();"),
      ),
    ],
    ["wrong nested import", checkRunner(nested.replace("reads }", "run }"), chained)],
    ["private nested import", checkRunner(nested, chained.replace("export ", ""))],
    ...runnerBoundaryControls(),
  ];
}

function wireObserverControls() {
  const path = "scripts/testing/release-lab/models/transport.mjs";
  const observer = "scripts/testing/release-lab/models/observed-model.mjs";
  const text = routeSource(path);
  const row = fixture(text);
  const pair = row.cases[0];
  row.surface = "browser";
  pair.pathKind = "browser";
  const pointer = (title) => ({
    path,
    title,
    labId: "LAB-0060",
    entry: "retryTransport",
    sha256: digest(text),
  });
  pair.positive = pointer("assertGroundedSynthesis");
  pair.negative = pointer("rejectPhysicalSynthesisCount");
  const altered = (file) => {
    const source = routeSource(file);
    return file === observer ? source.replace("= scan.found;", "= [true];") : source;
  };
  return [
    ["document wire observer", reviewContracts(DOCUMENT, [row], routeSource).problems],
    ["replaced document wire observer", reviewContracts(DOCUMENT, [row], altered).problems],
  ];
}

function unavailableControls() {
  return [
    ["skipIf", changeTest(NEGATIVE.replace("test(", "test.skipIf(true)("))],
    ["unreachable matcher", changeTest(NEGATIVE.replace("await expect", "return; await expect"))],
    ["unused matcher", changeTest(NEGATIVE.replace("await expect", "const unused = () => expect"))],
    ["fixme", changeTest(NEGATIVE.replace("test(", "test.fixme("))],
    ["expected failure", changeTest(NEGATIVE.replace("await expect", "test.fail(); await expect"))],
    [
      "unreachable assertion",
      changeTest(NEGATIVE.replace("await expect", "if(false) await expect")),
    ],
    [
      "context-only evidence",
      mutate((item, pair) => {
        item.support = [pair.positive, pair.negative];
        item.cases = [];
      }),
    ],
    [
      "unresolved conflict",
      mutate((item) => {
        item.gap = "Conflicting owner decision.";
      }),
    ],
    [
      "test claiming installed proof",
      mutate((item, pair) => {
        item.surface = "binary";
        pair.pathKind = "binary";
      }),
    ],
  ];
}

function runtimeSkipControls() {
  return [
    [
      "runtime context skip",
      changeTest(NEGATIVE.replace("await expect", "ctx.skip(); await expect")),
    ],
    [
      "indexed context skip",
      changeTest(NEGATIVE.replace("await expect", 'ctx["skip"](); await expect')),
    ],
    [
      "destructured runtime skip",
      changeTest(
        NEGATIVE.replace("await expect", "const { skip: stop } = ctx; stop(); await expect"),
      ),
    ],
    [
      "destructured context shortcut",
      changeTest(NEGATIVE.replace("({ page }) => {", "({ page, skip }) => { skip();")),
    ],
  ];
}

function tableControls() {
  const suite = (argument) => {
    const source = [
      'import { test, expect, describe } from "vitest";',
      `describe.each(${argument})("suite %s", () => {`,
      POSITIVE,
      NEGATIVE,
      "});",
    ].join("\n");
    const row = fixture(source);
    row.surface = "server";
    row.cases[0].pathKind = row.surface;
    row.cases[0].positive.path = "tests/limits.test.ts";
    row.cases[0].negative.path = "tests/limits.test.ts";
    return reviewContracts(DOCUMENT, [row], () => source).problems;
  };
  const fix = (argument) => {
    const source = SOURCE.replace(
      NEGATIVE,
      NEGATIVE.replace("test(", "test.each(" + argument + ")("),
    );
    const row = fixture(source);
    row.surface = "owner";
    row.cases[0].pathKind = row.surface;
    row.cases[0].positive.path = "tests/limits.test.ts";
    row.cases[0].negative.path = "tests/limits.test.ts";
    return reviewContracts(DOCUMENT, [row], () => source).problems;
  };
  return [
    ["static suite table", suite('["native", "direct"] as const')],
    ["empty suite table", suite("[]")],
    ["dynamic suite table", suite("rows")],
    ["static table", fix("[8, 9] as const")],
    ["static tuple table", fix('[[undefined, "default"], [1, "one"]] as const')],
    ["dynamic tuple table", fix("[[1, dynamicValue]]")],
    ["static object table", fix("[{ failed: true as const }, { count: 1 }]")],
    ["computed object key", fix("[{ [name]: true }]")],
    ["dynamic object table", fix("[{ count: value }]")],
    ["empty table", fix("[]")],
    ["dynamic table", fix("values")],
    ["conditional table", fix("[...values]")],
  ];
}

const SLOW_WAIT = "## Keiko waits for slow gateways and MCP servers (2026-12-12)";

function decisionControls() {
  const owner = "docs/owner-decisions.md";
  const old = "Physical attempts count.";
  const revised = "Logical attempts count.";
  const { installed, row } = synthesisFixture();
  row.decision = {
    path: owner,
    lines: [496, 510],
    sha256: digest(revised + "\n".repeat(14)),
    issue: "https://github.com/oscharko-dev/Keiko/issues/4905#issuecomment-7886664348",
    superseded: old,
  };
  function run(item, wording = revised, under = SLOW_WAIT) {
    const read = (file) =>
      file === owner
        ? "\n".repeat(494) + under + "\n" + wording + "\n".repeat(25)
        : installed(file);
    return reviewContracts(DOCUMENT, [item], read).problems;
  }
  const workbench = {
    ...fixture(),
    id: "workbench-deadlines",
    surface: "browser",
    decision: {
      ...row.decision,
      lines: [496, 521],
      sha256: digest(revised + "\n".repeat(25)),
    },
  };
  return [
    ["confirmed decision", run(row)],
    ["missing decision", run({ ...row, decision: undefined })],
    ["changed decision", run(row, old)],
    ["decision under another heading", run(row, revised, "## Another decision")],
    ["unverified decision", run({ ...row, decision: { ...row.decision, issue: "unconfirmed" } })],
    ["invented waiver", run({ ...row, id: "another-promise" })],
    ["waived evidence", run({ ...row, cases: [] })],
    ["missing synthesis browser evidence", run({ ...row, components: {} })],
    [
      "missing synthesis ceiling evidence",
      run({ ...row, components: { installedTransport: row.components.installedTransport } }),
    ],
    ["missing components", run(workbench)],
    ["missing mode denials", run({ ...fixture(), id: "coding-modes", surface: "browser" })],
    [
      "missing mandated row",
      reviewContracts(DOCUMENT, [fixture()], () => SOURCE, ["synthesis-grant"]).problems,
    ],
  ];
}

function synthesisFixture() {
  const file = "tests/limits.test.ts";
  const source = [
    'import { test, expect } from "vitest";',
    'test("reads eight", () => { expect(probe()).toBe(8); });',
    'test("rejects nine", () => { expect(probe()).not.toBe(9); });',
  ].join("\n");
  const browser = installedFixture(
    [
      "export function rejects() { check(probe() !== 9); }",
      "export function verifiesCeiling() { check(readBudget() === 2); }",
      "export function rejectsExtraAttempt() { check(readBudget() < 3); }",
    ].join("\n"),
    { body: "reads(); rejects(); verifiesCeiling(); rejectsExtraAttempt();" },
  );
  const ceiling = {
    ...browser.pair,
    positive: { ...browser.pair.positive, title: "verifiesCeiling" },
    negative: { ...browser.pair.negative, title: "rejectsExtraAttempt" },
  };
  const row = {
    ...fixture(source),
    id: "synthesis-grant",
    surface: "owner",
    components: { installedTransport: browser.pair, installedCeiling: ceiling },
  };
  const [pair] = row.cases;
  pair.pathKind = "owner";
  pair.positive.path = file;
  pair.negative.path = file;
  function installed(path) {
    if (path === file) return source;
    if (path === FILE) return SOURCE;
    if (path === browser.path) return browser.source;
    return routeSource(path);
  }
  return { installed, row };
}

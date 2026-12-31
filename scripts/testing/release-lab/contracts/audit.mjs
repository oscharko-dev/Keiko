import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isLabEntryPoint } from "../entry-point.mjs";
import highFollowUps from "./high-follow-ups.json" with { type: "json" };
import { digest, referenceChecker } from "./references.mjs";

const DOCUMENT = "docs/feature-contracts.md";
const INVENTORY = "docs/qa/instruments/release-lab/contracts/inventory.json";
const OWNER = "docs/owner-decisions.md";
const MEMORY = "docs/adr/ADR-0146-mode-aware-memory-capture.md";
const CONFIRMATION = "https://github.com/oscharko-dev/Keiko/issues/4905#issuecomment-7886664348";
// A moved passage is followed only while it stays under the heading it was reviewed under.
const SLOW_WAIT = "## Keiko waits for slow gateways and MCP servers (2026-12-12)";
const DECISIONS = new Map([
  ["workbench-deadlines", { span: [496, 521], heading: SLOW_WAIT }],
  ["synthesis-grant", { span: [496, 510], heading: SLOW_WAIT }],
  [
    "memory-mode",
    {
      span: [54, 56],
      heading: "## Coding Workbench availability and Memory learning (2026-09-27)",
    },
  ],
]);
const MEMORY_DECISION = {
  span: [106, 122],
  heading: "### D2 — A routine fact is accepted at once; the mode does not hold it for review",
};
const COMPONENTS = new Map([
  ["workbench-deadlines", ["browser", { client: "owner", server: "server" }]],
  ["synthesis-grant", ["owner", { installedTransport: "browser", installedCeiling: "browser" }]],
  ["coding-modes", ["browser", { paths: "server", delivery: "server", unsupported: "server" }]],
  ["historical-registry", ["binary", { versionChange: "owner" }]],
  ["answer-copy", ["browser", { speechPreparation: "browser" }]],
  ["desktop-platforms", ["archive", { linuxFallback: "browser" }]],
]);

function named(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function track(set, key, kind) {
  if (set.has(key)) throw new Error(`duplicate ${kind} ${key}`);
  set.add(key);
}

function bindSource(lines, row, owned, file) {
  if (!Array.isArray(row.lines) || row.lines.length !== 2) throw new Error("expected line pair");
  const [first, last] = row.lines;
  if (!row.lines.every(Number.isSafeInteger) || first < 1 || first > last || last > lines.length)
    throw new Error("invalid line range");
  const start = locate(lines, first, last - first + 1, row.sha256);
  if (start === undefined) throw new Error(`review changed wording at ${file}:${first}-${last}`);
  for (let n = start; n < start + last - first + 1; n++) track(owned, n, "line");
  return start;
}

// An edit above a passage moves it without changing it. Follow the reviewed wording when exactly
// one passage still has it. Changed, removed or repeated wording needs a new review.
function locate(lines, first, length, sha256) {
  const matches = (start) => {
    const text = lines.slice(start - 1, start - 1 + length).join("\n");
    return text.trim() !== "" && digest(text) === sha256;
  };
  if (matches(first)) return first;
  const found = [];
  for (let start = 1; start + length - 1 <= lines.length; start++)
    if (matches(start)) found.push(start);
  return found.length === 1 ? found[0] : undefined;
}

function requireSource(state, decision, file, { span: [first, last], heading }) {
  if (decision?.path !== file || decision.lines?.[0] !== first || decision.lines[1] !== last)
    throw new Error(`expected ${file}:${first}-${last}`);
  const source = state.readSource(file).replaceAll("\r\n", "\n").split("\n");
  const start = bindSource(source, decision, new Set(), file);
  if (source.slice(0, start).findLast((line) => /^#{1,6} /u.test(line)) !== heading)
    throw new Error(`review moved decision in ${file}: expected under "${heading}"`);
}

// A newer decision resolves older wording. It cannot supply a case or replace a control.
function checkDecision(row, state) {
  const reviewed = DECISIONS.get(row.id);
  const decision = row.decision;
  if (!reviewed) {
    if (decision !== undefined) throw new Error("unreviewed contract override");
    return;
  }
  if (!named(decision?.superseded)) throw new Error("missing superseded wording");
  requireSource(state, decision, OWNER, reviewed);
  if (row.id === "memory-mode") requireSource(state, decision.adr, MEMORY, MEMORY_DECISION);
  else if (decision.issue !== CONFIRMATION) throw new Error("missing confirmed owner decision");
}

function checkComponents(row, state) {
  const specification = COMPONENTS.get(row.id);
  if (!specification) {
    if (row.components !== undefined) throw new Error("unexpected component evidence");
    return;
  }
  const [surface, required] = specification;
  if (row.surface !== surface) throw new Error(`expected ${surface} evidence for ${row.id}`);
  for (const [component, surface] of Object.entries(required)) {
    const pair = row.components?.[component];
    if (!pair) throw new Error(`missing ${component} evidence for ${row.id}`);
    checkPair(pair, { surface }, state);
  }
  if (Object.keys(row.components).length !== Object.keys(required).length)
    throw new Error(`unexpected component evidence for ${row.id}`);
}

function checkPairMetadata(pair, row) {
  if (pair.pathKind !== row.surface) throw new Error("lab path does not exercise this surface");
  if (!named(pair.breaks)) throw new Error("missing negative-control fault");
  if (!Array.isArray(pair.mocks) || !pair.mocks.every(named)) throw new Error("name every mock");
  if (pair.positive?.labId !== pair.negative?.labId)
    throw new Error("positive case and negative control need the same installed lab");
}

function checkMocks(declared, recorded) {
  for (const mock of new Set(recorded)) {
    if (!declared.some((name) => name === mock || name.startsWith(mock + " ")))
      throw new Error(`declare installed ${mock} substitution`);
  }
}

function checkPair(pair, row, state) {
  checkPairMetadata(pair, row);
  const positive = state.check(pair.positive, row.surface, pair.negative);
  const negative = state.check(pair.negative, row.surface, pair.positive);
  checkMocks(pair.mocks, [...positive.mocks, ...negative.mocks]);
  if (positive.id === negative.id || positive.shape === negative.shape)
    throw new Error("positive case cannot be its own control");
  track(state.pairs, [positive.id, negative.id].sort().join(" / "), "proof pair");
}

function checkRow(row, state) {
  if (!named(row.id) || !/^[a-z][a-z0-9-]+$/u.test(row.id))
    throw new Error("missing or invalid id");
  track(state.ids, row.id, "id");
  const start = bindSource(state.lines, row, state.owned, DOCUMENT);
  state.passages.push({ id: row.id, recorded: row.lines[0], start });
  checkDecision(row, state);
  checkComponents(row, state);
  if (!named(row.promise)) throw new Error("missing promise");
  if (!["browser", "binary", "owner", "server", "archive"].includes(row.surface))
    throw new Error("unknown product surface");
  checkEvidence(row, state);
  checkDisposition(row, state);
}

// Each pin identifies an existing HIGH entry read from #4931 during review. It grants no
// installed coverage and applies only to the reviewed wording of this specific obligation.
export function checkTrackedDefect({ id, sha256, surface, trackedDefect }) {
  if (!Object.hasOwn(highFollowUps, id)) throw new Error("unreviewed HIGH contract defect");
  const { contractSha256, surface: reviewedSurface, ...reviewed } = highFollowUps[id];
  if (
    sha256 !== contractSha256 ||
    surface !== reviewedSurface ||
    !isDeepStrictEqual(trackedDefect, reviewed)
  )
    throw new Error("expected the reviewed HIGH entry in #4931 for this contract");
}

function checkEvidence(row, state) {
  const support = new Set();
  for (const reference of row.support ?? [])
    track(support, state.check(reference, "support").id, "supporting reference");
  if (!Array.isArray(row.cases) || !row.cases.length)
    throw new Error(`needs ${row.surface} case and negative control — ${row.gap ?? row.promise}`);
  for (const pair of row.cases) checkPair(pair, row, state);
}

function checkDisposition(row, state) {
  if (row.trackedDefect !== undefined || Object.hasOwn(highFollowUps, row.id)) {
    if (!named(row.gap)) throw new Error("missing the recorded gap for the reviewed HIGH defect");
    checkTrackedDefect(row);
    state.trackedHigh.push(row.id);
  } else if (row.gap !== undefined) throw new Error(`open evidence gap — ${row.gap}`);
}

// A passage under another heading can mean something else, so moved wording keeps its order. A row
// whose `lines` stayed behind while other moved rows were refreshed reads as a new order too.
function reordered(passages) {
  const sorted = passages.toSorted((left, right) => left.recorded - right.recorded);
  const at = sorted.findIndex((row, index) => index > 0 && row.start < sorted[index - 1].start);
  if (at < 0) return [];
  const [before, after] = [sorted[at - 1], sorted[at]];
  return [
    `${DOCUMENT}: review passages in a new order: ${after.id} (line ${after.start}) now precedes ` +
      `${before.id} (line ${before.start}); refresh the \`lines\` of every moved row`,
  ];
}

function missingLines(lines, owned) {
  const absent = [];
  for (const [index, text] of lines.entries()) {
    if (text.trim() && !owned.has(index + 1)) absent.push(index + 1);
  }
  return absent.length ? [`${DOCUMENT}: unbound lines ${absent.join(", ")}`] : [];
}

function describeFailure(row, error) {
  return `${row?.id ?? "invalid row"} (${DOCUMENT}:${row?.lines?.[0] ?? "?"}) — ${error.message}`;
}

export function reviewContracts(document, rows, readSource, required = []) {
  if (!Array.isArray(rows) || !rows.length)
    return { obligations: 0, trackedHigh: [], problems: ["empty contract inventory"] };
  const lines = document.replaceAll("\r\n", "\n").split("\n");
  const state = {
    lines,
    readSource,
    owned: new Set(),
    passages: [],
    ids: new Set(),
    pairs: new Set(),
    trackedHigh: [],
    check: referenceChecker(readSource),
  };
  const problems = [];
  for (const row of rows) {
    try {
      checkRow(row, state);
    } catch (error) {
      problems.push(describeFailure(row, error));
    }
  }
  problems.push(...reordered(state.passages), ...missingLines(lines, state.owned));
  for (const id of required)
    if (!state.ids.has(id)) problems.push(`missing required obligation for ${id}`);
  return { obligations: rows.length, trackedHigh: state.trackedHigh, problems };
}

function auditContracts(root = resolve(import.meta.dirname, "../../../..")) {
  const read = (file) => readFileSync(join(root, file), "utf8");
  const required = new Set([...DECISIONS.keys(), ...COMPONENTS.keys()]);
  return reviewContracts(read(DOCUMENT), JSON.parse(read(INVENTORY)), read, required);
}

export function report({ reviewedSourceControls }, audit = auditContracts) {
  const { obligations, trackedHigh, problems } = audit();
  for (const { name, accepted, problems: found } of reviewedSourceControls())
    if (accepted !== (found.length === 0))
      problems.push(
        `checker control "${name}" gave the wrong verdict: ${found.join("; ") || "none"}`,
      );
  for (const id of trackedHigh) process.stdout.write(`TRACKED ${id} — reviewed HIGH in #4931\n`);
  for (const problem of problems) process.stderr.write(`FAIL ${problem}\n`);
  process.stdout.write(
    `${problems.length ? "FAIL" : "PASS"} reviewed ${obligations} obligations, ${problems.length} problems\n`,
  );
  if (problems.length) process.exitCode = 1;
}

// The controls import this module. Awaiting them at the top level would deadlock both.
if (isLabEntryPoint(import.meta.url)) void import("./controls.mjs").then(report);

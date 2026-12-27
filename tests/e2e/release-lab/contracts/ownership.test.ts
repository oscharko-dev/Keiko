import { describe, expect, it, vi } from "vitest";
import * as workspace from "@oscharko-dev/keiko-workspace";
import {
  CONNECTED_CONTEXT_SCHEMA_VERSION,
  DEFAULT_EXPLORATION_BUDGET,
  type EvidenceAtom,
  type RetrievalQuery,
} from "@oscharko-dev/keiko-contracts/connected-context";
import type { SearchScope } from "@oscharko-dev/keiko-workspace";
import { memFs } from "@oscharko-dev/keiko-workspace/testing";
import { createStructuralAdapterRequestContext } from "@oscharko-dev/keiko-workspace/code-intelligence";
import {
  collectDiscoveredSymbolTraceEvidence,
  GROUNDED_TRACE_SEARCH_LIMITS,
  type FollowSymbolTraceEvidence,
  type RouteTraceCoverageEntry,
} from "../../../../packages/keiko-server/src/grounded-symbol-trace.js";
import {
  _readKeptExcerptsForTests,
  type ExcerptReadSummary,
} from "../../../../packages/keiko-server/src/grounded-orchestrator.js";

const root = "/workspace";
const searchScope: SearchScope = {
  scopeId: "lab-route",
  relativePaths: [],
  workspace: {
    root,
    selectedRoot: root,
    name: "connected-route",
    version: "1.0.0",
    sourceDirs: ["src"],
    testDirs: [],
    testFramework: "vitest",
    languages: ["typescript"],
    ignoreLines: [],
  },
};

async function trace(body: string): Promise<readonly RouteTraceCoverageEntry[]> {
  const fs = memFs(root, {
    "src/routes.ts":
      'import { handleItem } from "./entry.js";\nrouter.post("/api/items", handleItem);',
    "src/entry.ts": [
      'import { loadInventory } from "./inventory.js";',
      "export async function handleItem(item) {",
      body,
      "}",
    ].join("\n"),
    "src/inventory.ts": "export function loadInventory(item) { return item.id; }",
  });
  return (await discover(fs, "Trace POST /api/items through inventory loading")).entries;
}

interface Trace {
  readonly entries: readonly RouteTraceCoverageEntry[];
  readonly evidence: FollowSymbolTraceEvidence;
  readonly query: RetrievalQuery;
}

async function discover(fs: ReturnType<typeof memFs>, text: string): Promise<Trace> {
  const query: RetrievalQuery = {
    kind: "natural-language",
    text,
    caseSensitive: false,
    maxResults: 500,
    emittedAtMs: 1,
  };
  const nowMs = (): number => 1;
  const requestContext = createStructuralAdapterRequestContext(
    searchScope,
    GROUNDED_TRACE_SEARCH_LIMITS,
    fs,
    { nowMs },
  );
  const { atoms } = await requestContext.searchText(query, GROUNDED_TRACE_SEARCH_LIMITS);
  const evidence = await collectDiscoveredSymbolTraceEvidence({
    scope: {
      schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
      scopeId: searchScope.scopeId,
      workspaceRoot: root,
      kind: "workspace-root",
      relativePaths: [],
      conversationId: undefined,
      connectedAtMs: 1,
      explicitConnection: true,
    },
    query,
    atoms,
    anchors: [],
    retrievalIntent: "targeted-code-search",
    searchScope,
    fs,
    nowMs,
    requestContext,
  });
  if (!evidence.routeCoverage) throw new Error("Missing route evidence");
  return { entries: evidence.routeCoverage.entries, evidence, query };
}

describe("nearest-owner evidence for connected calls", () => {
  it("binds assigned, statement, returned and awaited calls to the selected handler", async () => {
    for (const prefix of ["const result = ", "", "return ", "await "]) {
      const entries = await trace(prefix + "loadInventory(item);");
      const handler = entries.find((entry) => entry.atom.scopePath === "src/entry.ts");
      const target = entries.find((entry) => entry.atom.scopePath === "src/inventory.ts");
      if (!handler || !target) throw new Error("Missing connected handler or target");
      expect(target.parentIdentity).toBe(handler.definitionIdentity);
      expect(target.parentWitness).toMatchObject({
        parentIdentity: handler.definitionIdentity,
        targetIdentity: target.definitionIdentity,
        ownedSourceCall: true,
      });
      expect(target.parentWitness?.callerSpan).toBeDefined();
    }
  });

  it("refuses a reference or a shadowed call as proof of the imported handler edge", async () => {
    for (const body of [
      "return loadInventory;",
      "const loadInventory = item => item; return loadInventory(item);",
    ]) {
      const entries = await trace(body);
      expect(entries.some((entry) => entry.atom.scopePath === "src/entry.ts")).toBe(true);
      const imported = entries.filter((entry) => entry.atom.scopePath === "src/inventory.ts");
      expect(imported.some((entry) => entry.parentWitness?.ownedSourceCall)).toBe(false);
    }
  });
});

const detail = "  // inventory pricing, scope, shipping rules and purchase options.\n";
const gap = "// paused\n".repeat(34);

function graph(extra: number): Record<string, string> {
  const files = {
    "src/routes.ts":
      'import { handleItem } from "./entry.js";\nrouter.post("/api/items", handleItem);',
    "src/entry.ts": [
      'import { readStock } from "./stock.js";',
      'import { countSales } from "./sales.js";',
      'import { maintainLedger } from "./ledger.js";',
      "export function handleItem(item) {",
      "  maintainLedger(item);",
      "  countSales(item);",
      "  return readStock(item);",
      "}",
    ].join("\n"),
    "src/stock.ts": [
      "export function readStock(item) {",
      detail.repeat(8),
      "  return computeStock(item);",
      "}",
      gap,
      "function computeStock(item) {",
      detail.repeat(8),
      "  return finish(item);",
      "}",
      gap,
      "function finish(item) {",
      detail.repeat(3),
      "  return item.count;",
      "}",
    ].join("\n"),
    "src/sales.ts": [
      "export function countSales(item) {",
      detail.repeat(8),
      "  return item.sales;",
      "}",
    ].join("\n"),
    "src/ledger.ts": [
      "export function maintainLedger(item) {",
      detail.repeat(extra),
      "  return item.previous;",
      "}",
    ].join("\n"),
  };
  return files;
}

const grant = 4096;

interface Selection extends Trace {
  readonly result: ExcerptReadSummary;
  readonly complete: readonly RouteTraceCoverageEntry[];
}

async function selected(lines: number, spent = 0): Promise<Selection> {
  const files = graph(lines);
  const fs = memFs(root, files);
  const trace = await discover(fs, "Trace POST /api/items through inventory stock and sales");
  return readSelection(files, fs, trace, spent);
}

async function readSelection(
  files: Record<string, string>,
  fs: ReturnType<typeof memFs>,
  trace: Trace,
  spent: number,
): Promise<Selection> {
  const { entries, query, evidence } = trace;
  const atomsByPath = new Map<string, EvidenceAtom[]>();
  for (const atom of evidence.atoms) {
    const group = atomsByPath.get(atom.scopePath) ?? [];
    group.push(atom);
    atomsByPath.set(atom.scopePath, group);
  }
  const result = await _readKeptExcerptsForTests([...atomsByPath.keys()], {
    query,
    fs,
    searchScope,
    nowMs: () => 1,
    atomsByPath,
    deadlineAtMs: Infinity,
    routeCoverage: evidence.routeCoverage,
    budget: { ...DEFAULT_EXPLORATION_BUDGET, excerptBytesMax: grant },
    initialUsage: {
      searchCalls: 0,
      filesRead: 0,
      excerptBytes: spent,
      modelInputTokens: 0,
      modelOutputTokens: 0,
      elapsedMs: 0,
      rerankCalls: 0,
    },
  });
  const complete = entries.filter((entry) => {
    const path = entry.atom.scopePath;
    const source = files[path];
    const range = entry.atom.lineRange;
    if (!range || !source) throw new Error("Missing source or observed range");
    const body = source
      .split("\n")
      .slice(range.startLine - 1, range.endLine)
      .join("\n");
    return result.excerpts.get(path)?.some((window) => window.content.includes(body));
  });
  return { ...trace, result, complete };
}

const stock = "src/stock.ts";
const ledger = "src/ledger.ts";
const sales = "src/sales.ts";

function nominations(lines: number, owned: boolean): Record<string, string> {
  const files = graph(lines);
  const entry = "src/entry.ts";
  const source = files[entry];
  const head = files[stock];
  const body = files[ledger];
  if (!source || !head || !body) throw new Error("Missing file turn fixture");
  files[entry] = source.replace(
    "  maintainLedger(item);\n  countSales(item);",
    "  countSales(item);\n  maintainLedger(item);",
  );
  files[stock] = head.replace("return computeStock(item);", "return item.count;");
  if (owned)
    files[ledger] = [
      body.replace("return item.previous;", "return finishLedger(item);"),
      gap,
      "function finishLedger(item) {",
      detail.repeat(8),
      " return item.previous;",
      "}",
    ].join("\n");
  return files;
}

interface Funding {
  readonly entries: readonly RouteTraceCoverageEntry[];
  readonly funded: readonly RouteTraceCoverageEntry[];
  readonly requests: readonly workspace.ReadExcerptRequest[];
}

// The control drops only the ownership marker at the allocator boundary. The actual discovered
// bodies, scores, parent links, and source-currentness assertions are retained.
function referenceControl(
  trace: Trace,
  files: Readonly<Record<string, string>>,
  referenceDefinitions: readonly string[],
): Trace {
  if (referenceDefinitions.length === 0) return trace;
  const { routeCoverage } = trace.evidence;
  if (!routeCoverage) throw new Error("Missing route coverage for the reference control");
  const entries = trace.entries.map((entry) => {
    if (!referenceDefinitions.includes(namedDefinition(files, entry))) return entry;
    const witness = entry.parentWitness;
    if (witness?.ownedSourceCall !== true)
      throw new Error("Missing owned source witness for the control");
    return { ...entry, parentWitness: { ...witness, ownedSourceCall: undefined } };
  });
  return {
    ...trace,
    entries,
    evidence: { ...trace.evidence, routeCoverage: { ...routeCoverage, entries } },
  };
}

// A deferred read can return a complete body without funding its file turn. Observe
// the actual workspace request before the ordinary and deferred queues are drained.
async function funding(
  files: Record<string, string>,
  query: string,
  referenceDefinitions: readonly string[] = [],
): Promise<Funding> {
  // Discovery reads complete declarations to certify their ownership. Those reads
  // precede the excerpt grant and cannot count as funded selection windows.
  const fs = memFs(root, files);
  const trace = referenceControl(await discover(fs, query), files, referenceDefinitions);
  const native = workspace.readExcerpt;
  const requests: workspace.ReadExcerptRequest[] = [];
  const observer = vi.spyOn(workspace, "readExcerpt").mockImplementation((...args) => {
    requests.push(args[1]);
    return native(...args);
  });
  try {
    const { entries, result, complete } = await readSelection(files, fs, trace, 0);
    expect(result.bytesConsumed).toBeLessThanOrEqual(grant);
    const funded = entries.filter(({ atom }) => {
      const { scopePath, lineRange } = atom;
      if (!lineRange) throw new Error("Missing declaration range");
      return requests.some(
        (request) =>
          request.scopePath === scopePath &&
          request.ranges?.some(
            (window) =>
              window.startLine <= lineRange.startLine && window.endLine >= lineRange.endLine,
          ),
      );
    });
    for (const entry of funded) expect(complete).toContain(entry);
    return { entries, funded, requests };
  } finally {
    observer.mockRestore();
  }
}

async function competing(lines: number, owned: boolean, tie: boolean): Promise<readonly string[]> {
  const query = "Trace POST /api/items through inventory stock" + (tie ? "" : " and sales");
  const { entries, funded } = await funding(nominations(lines, owned), query);
  const [handler, first, second, third, child] = entries;
  if (!first || !second || !third) throw new Error("Missing competing file nominations");
  expect(entries.map((entry) => entry.atom.scopePath)).toEqual([
    "src/entry.ts",
    stock,
    sales,
    ledger,
    ...(owned ? [ledger] : []),
  ]);
  if (tie) expect(second.atom.score).toBe(third.atom.score);
  else expect(second.atom.score).toBe(first.atom.score);
  expect(third.atom.score).toBeLessThan(first.atom.score);
  if (owned)
    expect(child?.parentWitness).toMatchObject({
      ownedSourceCall: true,
      parentIdentity: third.definitionIdentity,
    });
  expect(funded).toContain(handler);
  expect(funded).toContain(first);
  return funded.map((entry) => entry.atom.scopePath);
}

describe("connected funding recorded at the workspace reader", () => {
  it("funds a feasible lower head before a tied fallback", async () => {
    expect(await competing(10, false, false)).toEqual(["src/entry.ts", stock, ledger]);
  });

  it("refuses an infeasible lower nomination and funds the tied fallback", async () => {
    expect(await competing(19, false, false)).toEqual(["src/entry.ts", stock, sales]);
  });

  it("gives a later equal-score head priority when it owns a selected child", async () => {
    expect(await competing(10, true, true)).toEqual(["src/entry.ts", stock, ledger]);
  });

  it("withdraws that priority when the call is removed and both heads are terminal", async () => {
    expect(await competing(10, false, true)).toEqual(["src/entry.ts", stock, sales]);
  });
});

interface Continuation {
  readonly committed: boolean;
  readonly salesLines: 7 | 8;
  readonly overflow: boolean;
}

function continuationFiles({
  committed,
  salesLines,
  overflow,
}: Continuation): Record<string, string> {
  const files = nominations(committed ? 8 : 10, true);
  const body = files[ledger];
  const sale = files[sales];
  if (!body || !sale) throw new Error("Missing file turn fixture");
  if (committed)
    files[stock] = [
      "export function readStock(item) {",
      detail,
      "  return readStockDetail(item);",
      "}",
      gap,
      "function readStockDetail(item) {",
      detail.repeat(8),
      "  return item.count;",
      "}",
    ].join("\n");
  files[sales] = sale.replace(detail.repeat(8), detail.repeat(salesLines));
  const indent = (committed ? "  " : " ") + (overflow ? " " : "");
  files[ledger] = [
    body
      .replaceAll("finishLedger", "complete")
      .replace(" return item.previous;", indent + "return display(item);"),
    gap,
    "function display(item) {",
    detail.repeat(8),
    " return item.previous;",
    "}",
  ].join("\n");
  return files;
}

async function continuation(options: Continuation): Promise<readonly string[]> {
  const { entries, funded } = await funding(
    continuationFiles(options),
    "Trace POST /api/items through inventory read stock ledger sales",
  );
  const [head, child, leaf] = entries.filter((entry) => entry.atom.scopePath === ledger);
  const alternative = entries.find((entry) => entry.atom.scopePath === sales);
  if (!head || !child || !leaf || !alternative) throw new Error("Missing owned continuation");
  expect(head.atom.score).toBe(alternative.atom.score);
  expect(child.atom.score).toBeLessThan(head.atom.score);
  expect(child.parentWitness).toMatchObject({
    ownedSourceCall: true,
    parentIdentity: head.definitionIdentity,
  });
  expect(leaf.parentWitness).toMatchObject({
    ownedSourceCall: true,
    parentIdentity: child.definitionIdentity,
  });
  const joint = entries.filter((entry) => entry !== leaf && entry !== alternative);
  const observed = joint.reduce((bytes, entry) => bytes + entry.observedBytes, 0);
  expect(observed).toBe(options.overflow ? 2049 : 2048);
  for (const entry of joint) if (entry !== child) expect(funded).toContain(entry);
  expect(funded).not.toContain(leaf);
  return funded.map((entry) => entry.atom.scopePath);
}

describe("owned continuations under competing file heads", () => {
  it("uses the feasible canonical target ahead of a weaker owned continuation", async () => {
    const result = await continuation({ committed: false, salesLines: 7, overflow: false });
    expect(result).toEqual(["src/entry.ts", stock, sales, ledger]);
  });
  it("rejects an oversized canonical alternative while funding an exact-fit owned chain", async () => {
    const result = await continuation({ committed: false, salesLines: 8, overflow: false });
    expect(result).toEqual(["src/entry.ts", stock, ledger, ledger]);
  });
  it("denies a one-byte overrun and keeps the feasible joint when both alternatives fail", async () => {
    const result = await continuation({ committed: false, salesLines: 8, overflow: true });
    expect(result).toEqual(["src/entry.ts", stock, ledger]);
  });
  it("retains a source turn ahead of a feasible competing terminal under a funded head", async () => {
    const result = await continuation({ committed: true, salesLines: 7, overflow: false });
    expect(result).toEqual(["src/entry.ts", stock, ledger, stock, ledger]);
  });
  it("releases the refused continuation to deferred admission when a terminal still fits", async () => {
    const result = await continuation({ committed: true, salesLines: 7, overflow: true });
    expect(result).toEqual(["src/entry.ts", stock, sales, ledger, stock]);
  });
  it("refuses a source overrun without displacing either original funded prefix", async () => {
    const result = await continuation({ committed: true, salesLines: 8, overflow: true });
    expect(result).toEqual(["src/entry.ts", stock, ledger, stock]);
  });
});

const checkpointQuery = "Trace POST /api/items through inventory allocation priority receipts";

function paddedDefinition(
  declaration: string,
  subject: string,
  bytes: number,
  result = "value",
): string {
  return paddedSource(`${declaration} {\n  // ${subject}\n  // \n  return ${result};\n}`, bytes);
}

function paddedSource(body: string, bytes: number): string {
  const padding = bytes - Buffer.byteLength(body);
  if (padding < 0) throw new Error("Definition exceeds the fixture size");
  return body.replace("  // \n", `  // ${"x".repeat(padding)}\n`);
}

const highCheckpointScore = "inventory allocation priority";
const lowCheckpointScore = "inventory allocation";
const canonicalSubject = "inventory allocation priority receipts";

interface CheckpointFile {
  readonly path: string;
  readonly name: string;
  readonly subject: string;
  readonly bytes: number;
}

function checkpointHead(calls: readonly string[]): string {
  return [
    "export function handleItem(value) {",
    "  // inventory allocation priority receipts",
    ...calls.map((name) => `  ${name}(value);`),
    "  return value;",
    "}",
  ].join("\n");
}

function checkpointGraph(
  head: string,
  prefix: readonly string[],
  files: readonly CheckpointFile[],
): Record<string, string> {
  return {
    "src/routes.ts": [
      'import { handleItem } from "./entry.js";',
      'router.post("/api/items", handleItem);',
    ].join("\n"),
    "src/entry.ts": [
      ...files.map(({ path, name }) => `import { ${name} } from "./${path}.js";`),
      [head, ...prefix].join(`\n${gap}\n`),
    ].join("\n"),
    ...Object.fromEntries(
      files.map(({ path, name, subject, bytes }) => [
        `src/${path}.ts`,
        paddedDefinition(`export function ${name}(value)`, subject, bytes),
      ]),
    ),
  };
}

const checkpointFillers: readonly CheckpointFile[] = [
  { path: "housekeeping-a", name: "housekeepingA", subject: "housekeeping", bytes: 1900 },
  { path: "housekeeping-b", name: "housekeepingB", subject: "housekeeping", bytes: 1900 },
];

function checkpointFiles(extra: number): Record<string, string> {
  const files: readonly CheckpointFile[] = [
    { path: "first", name: "firstFile", subject: lowCheckpointScore, bytes: 430 },
    { path: "second", name: "secondFile", subject: lowCheckpointScore, bytes: 430 },
    ...checkpointFillers,
  ];
  const head = checkpointHead(["retainEarly", "retainLate", ...files.map(({ name }) => name)]);
  const early = paddedDefinition("function retainEarly(value)", highCheckpointScore, 410);
  const late = paddedDefinition(
    "function retainLate(value)",
    highCheckpointScore,
    2048 - Buffer.byteLength(head) - 410 - 430 - 430 + extra,
  );
  return checkpointGraph(head, [early, late], files);
}

function rollingCheckpointFiles(extra: number): Record<string, string> {
  const primary: readonly CheckpointFile[] = [
    { path: "first", name: "firstFile", subject: lowCheckpointScore, bytes: 430 },
    { path: "second", name: "secondFile", subject: lowCheckpointScore, bytes: 610 },
  ];
  const head = checkpointHead([
    "retainEarly",
    "retainLate",
    "retainTail",
    ...primary.map(({ name }) => name),
    "backupFile",
    ...checkpointFillers.map(({ name }) => name),
  ]);
  const lateCost = 400;
  const backupCost = 2048 - Buffer.byteLength(head) - 410 - lateCost - 430 + extra;
  const backups: readonly CheckpointFile[] = [
    { path: "backup", name: "backupFile", subject: lowCheckpointScore, bytes: backupCost },
  ];
  const prefix = [
    paddedDefinition("function retainEarly(value)", highCheckpointScore, 410),
    paddedDefinition("function retainLate(value)", highCheckpointScore, lateCost),
    paddedDefinition("function retainTail(value)", highCheckpointScore, 220),
  ];
  return checkpointGraph(head, prefix, [...primary, ...backups, ...checkpointFillers]);
}

function familyCheckpointFiles(zeroScore: boolean): Record<string, string> {
  const subject = zeroScore ? "routine housekeeping" : lowCheckpointScore;
  const files: readonly CheckpointFile[] = [
    { path: "first", name: "firstFile", subject, bytes: 430 },
    { path: "second", name: "secondFile", subject, bytes: 430 },
    ...checkpointFillers,
  ];
  const head = checkpointHead([
    "retainEarly",
    "retainLate",
    ...files.map(({ name }) => name),
    "retainRelated",
  ]);
  const prefix = [
    paddedDefinition("function retainEarly(value)", highCheckpointScore, 410),
    paddedDefinition(
      "function retainLate(value)",
      highCheckpointScore,
      2049 - Buffer.byteLength(head) - 410 - 430 - 430,
    ),
    paddedDefinition("function retainRelated(value)", subject, 640),
  ];
  return checkpointGraph(head, prefix, files);
}

function ownedFallbackFiles(
  extra: number,
  comparison?: "branching" | "terminal",
): Record<string, string> {
  const files: readonly CheckpointFile[] = [
    { path: "first", name: "firstFile", subject: lowCheckpointScore, bytes: 430 },
    { path: "second", name: "secondFile", subject: lowCheckpointScore, bytes: 700 },
    ...checkpointFillers,
  ];
  const head = checkpointHead([
    "retainEarly",
    "retainLate",
    "retainOwned",
    ...files.map(({ name }) => name),
  ]);
  const prefixSubject = comparison === undefined ? highCheckpointScore : canonicalSubject;
  const ownedSubject = comparison === undefined ? lowCheckpointScore : highCheckpointScore;
  const prefix = [
    paddedDefinition("function retainEarly(value)", prefixSubject, 410),
    paddedDefinition("function retainLate(value)", prefixSubject, 400),
    paddedDefinition(
      "function retainOwned(value)",
      ownedSubject,
      2048 - Buffer.byteLength(head) - 410 - 400 - 430 + extra,
      comparison === "terminal" ? "value" : "finishOwned(value)",
    ),
    paddedDefinition("function finishOwned(value)", "housekeeping", 1900),
  ];
  return checkpointGraph(head, prefix, files);
}

type ProgressCheckpoint = "initial" | "late" | "overrun" | "after-owned" | "before-owned";

function laterProgressCheckpoint(checkpoint: ProgressCheckpoint): boolean {
  return checkpoint === "late" || checkpoint === "overrun";
}

function competingProgressFiles(ownedFirst: boolean): Record<string, string> {
  const ownedSubject = ownedFirst ? lowCheckpointScore : "inventory";
  const files: readonly CheckpointFile[] = [
    { path: "competing", name: "competingFile", subject: highCheckpointScore, bytes: 300 },
    { path: "first", name: "firstFile", subject: lowCheckpointScore, bytes: 350 },
    { path: "second", name: "secondFile", subject: lowCheckpointScore, bytes: 300 },
    { path: "third", name: "thirdFile", subject: lowCheckpointScore, bytes: 330 },
    { path: "owned", name: "retainOwned", subject: ownedSubject, bytes: 300 },
    { path: "housekeeping", name: "housekeepingA", subject: "housekeeping", bytes: 1900 },
  ];
  const head = checkpointHead([
    "retainEarly",
    "competingFile",
    "retainLate",
    "retainOwned",
    "firstFile",
    "secondFile",
    "thirdFile",
    "housekeepingA",
    "spareHead",
  ]);
  const prefix = [
    paddedDefinition("function retainEarly(value)", highCheckpointScore, 160),
    paddedDefinition("function retainLate(value)", highCheckpointScore, 330),
  ];
  const fixture = checkpointGraph(head, prefix, files);
  const entry = fixture["src/entry.ts"];
  if (entry === undefined) throw new Error("Missing progress fixture route entry");
  fixture["src/entry.ts"] = entry.replace("{ retainOwned }", "{ retainOwned, spareHead }");
  fixture["src/owned.ts"] = [
    paddedDefinition("export function retainOwned(value)", ownedSubject, 300, "finishOwned(value)"),
    paddedDefinition("function finishOwned(value)", "housekeeping", 400),
    paddedDefinition("export function spareHead(value)", highCheckpointScore, 2200),
  ].join(`\n${gap}\n`);
  return fixture;
}

function progressCheckpointFiles(checkpoint: ProgressCheckpoint): Record<string, string> {
  if (checkpoint === "after-owned" || checkpoint === "before-owned")
    return competingProgressFiles(checkpoint === "after-owned");
  const files: readonly CheckpointFile[] = [
    { path: "competing", name: "competingFile", subject: highCheckpointScore, bytes: 360 },
    { path: "first", name: "firstFile", subject: lowCheckpointScore, bytes: 365 },
    { path: "second", name: "secondFile", subject: lowCheckpointScore, bytes: 360 },
    { path: "third", name: "thirdFile", subject: lowCheckpointScore, bytes: 360 },
    { path: "housekeeping", name: "housekeepingA", subject: "housekeeping", bytes: 1900 },
  ];
  const head = checkpointHead([
    "retainEarly",
    "competingFile",
    "retainLate",
    "retainOwned",
    ...files.slice(1).map(({ name }) => name),
  ]);
  const ownedBytes = 250;
  // The earlier joint can fit a second file. A later joint tests whether the
  // allocator preserves that candidate after selecting a complete owned child.
  const lateBytes = 2048 - Buffer.byteLength(head) - 210 - 365 - ownedBytes;
  const prefix = [
    paddedDefinition("function retainEarly(value)", highCheckpointScore, 210),
    paddedDefinition(
      "function retainLate(value)",
      highCheckpointScore,
      laterProgressCheckpoint(checkpoint) ? lateBytes : 2050,
    ),
    paddedDefinition(
      "function retainOwned(value)",
      "inventory",
      ownedBytes + Number(checkpoint === "overrun"),
      "finishOwned(value)",
    ),
    paddedDefinition("function finishOwned(value)", "housekeeping", 1900),
  ];
  return checkpointGraph(head, prefix, files);
}

function closedCheckpointFiles(branching: boolean): Record<string, string> {
  const head = checkpointHead([
    "retainEarly",
    "retainLate",
    "retainOwned",
    "firstFile",
    "secondFile",
    "rivalFile",
    ...checkpointFillers.map(({ name }) => name),
  ]);
  const secondBytes = 2048 - Buffer.byteLength(head) - 410 - 400 - 430;
  const files: readonly CheckpointFile[] = [
    { path: "first", name: "firstFile", subject: lowCheckpointScore, bytes: 430 },
    { path: "second", name: "secondFile", subject: lowCheckpointScore, bytes: secondBytes },
    { path: "rival", name: "rivalFile", subject: canonicalSubject, bytes: secondBytes },
    ...checkpointFillers,
  ];
  const prefix = [
    paddedDefinition("function retainEarly(value)", canonicalSubject, 410),
    paddedDefinition("function retainLate(value)", canonicalSubject, 400),
    paddedDefinition(
      "function retainOwned(value)",
      highCheckpointScore,
      secondBytes + 1,
      branching ? "finishOwned(value)" : "value",
    ),
    paddedDefinition("function finishOwned(value)", "housekeeping", 1900),
  ];
  return checkpointGraph(head, prefix, files);
}

const connectorQuery = `${checkpointQuery} pricing forecast`;

interface ConnectorOptions {
  readonly strongerHead: boolean;
  readonly ownedLeaf: boolean;
}

function connectorFiles(strongerHead: boolean): Record<string, string> {
  const files: readonly CheckpointFile[] = [
    { path: "chain", name: "readChain", subject: "inventory allocation priority", bytes: 430 },
    { path: "rival", name: "rivalFile", subject: "inventory allocation", bytes: 800 },
    ...["fillA", "fillB", "fillC", "fillD"].map((name) => ({
      path: name,
      name,
      subject: "housekeeping",
      bytes: 1900,
    })),
  ];
  const head = checkpointHead([
    "retainEarly",
    ...files.map(({ name }) => name),
    "unfundableHead",
  ]).replace(
    "inventory allocation priority receipts",
    "inventory allocation priority receipts pricing forecast",
  );
  const prefix = [
    paddedDefinition(
      "function retainEarly(value)",
      "inventory allocation priority receipts pricing",
      410,
    ),
  ];
  const fixture = checkpointGraph(head, prefix, files);
  const entry = fixture["src/entry.ts"];
  if (entry === undefined) throw new Error("Missing selected route entry");
  fixture["src/entry.ts"] = entry.replace("{ readChain }", "{ readChain, unfundableHead }");
  fixture["src/chain.ts"] = [
    paddedDefinition(
      "export function readChain(value)",
      "inventory allocation priority",
      430,
      "continueChain(value)",
    ),
    paddedDefinition("function continueChain(value)", "inventory", 380, "finishChain(value)"),
    paddedDefinition("function finishChain(value)", "housekeeping", 350),
    paddedDefinition(
      "export function unfundableHead(value)",
      strongerHead ? "inventory allocation priority receipts" : "housekeeping",
      2200,
    ),
  ].join(`\n${gap}\n`);
  return fixture;
}

function competingOwner(size: number): string {
  return [
    paddedDefinition(
      "export function readOwner(value)",
      lowCheckpointScore,
      size,
      "readChild(value)",
    ),
    paddedDefinition("function readChild(value)", "inventory", 430, "readLeaf(value)"),
    paddedDefinition("function readLeaf(value)", "housekeeping", 1900),
  ].join(`\n${gap}\n`);
}

function borrowedFixtureFiles(extra: number): Record<string, string> {
  // The handler fits its initial share. The first unpaid relevance body ties
  // with the canonical candidates so the lower-score owner starts the next turn.
  const headSize = 256;
  const initialSize = 360;
  const ownerSize = 400;
  const nomineeSize = 360;
  const prefixSize = 300;
  const highSize = 2048 - headSize - initialSize - ownerSize - nomineeSize - prefixSize;
  const files: readonly CheckpointFile[] = [
    { path: "initial", name: "beginPurchase", subject: canonicalSubject, bytes: initialSize },
    { path: "canonical", name: "canonicalNominee", subject: canonicalSubject, bytes: nomineeSize },
    { path: "owner", name: "readOwner", subject: lowCheckpointScore, bytes: ownerSize },
    { path: "high", name: "highLoan", subject: canonicalSubject, bytes: highSize + extra },
    { path: "low", name: "lowLoan", subject: lowCheckpointScore, bytes: 350 },
    { path: "housekeeping", name: "housekeepingA", subject: "housekeeping", bytes: 1900 },
  ];
  const head = paddedSource(
    checkpointHead(files.map(({ name }) => name)).replace(
      "  return value;",
      "  // \n  return value;",
    ),
    headSize,
  );
  const fixture = checkpointGraph(head, [], files);
  fixture["src/canonical.ts"] = [
    paddedSource(
      [
        "export function canonicalNominee(value) {",
        `  // ${canonicalSubject}`,
        "  // ",
        "  canonicalTail(value);",
        "  return canonicalPrefix(value);",
        "}",
      ].join("\n"),
      nomineeSize,
    ),
    paddedDefinition("function canonicalPrefix(value)", canonicalSubject, prefixSize),
    paddedDefinition("function canonicalTail(value)", highCheckpointScore, 350),
  ].join(`\n${gap}\n`);
  fixture["src/owner.ts"] = competingOwner(ownerSize);
  return fixture;
}

function nomineeFallbackFiles(committed: boolean): Record<string, string> {
  const ownerSize = 430;
  const files: readonly CheckpointFile[] = [
    { path: "owner", name: "readOwner", subject: lowCheckpointScore, bytes: ownerSize },
    { path: "canonical", name: "canonicalHead", subject: canonicalSubject, bytes: 150 },
    { path: "alternative", name: "alternativeFile", subject: lowCheckpointScore, bytes: 600 },
    ...checkpointFillers,
  ];
  const head = paddedSource(
    checkpointHead([...files.map(({ name }) => name), "canonicalNominee"]).replace(
      "  return value;",
      "  // \n  return value;",
    ),
    460,
  );
  const fixture = checkpointGraph(head, [], files);
  const entry = fixture["src/entry.ts"];
  if (entry === undefined) throw new Error("Missing selected route entry");
  fixture["src/entry.ts"] = entry.replace(
    "{ canonicalHead }",
    "{ canonicalHead, canonicalNominee }",
  );
  fixture["src/owner.ts"] = competingOwner(ownerSize);
  fixture["src/canonical.ts"] = [
    paddedDefinition(
      "export function canonicalHead(value)",
      canonicalSubject,
      committed ? 150 : 350,
    ),
    paddedDefinition("export function canonicalNominee(value)", canonicalSubject, 650),
  ].join(`\n${gap}\n`);
  return fixture;
}

interface ResumeOptions {
  readonly committed: boolean;
  readonly branching: boolean;
}

function resumptionFiles(committed: boolean): Record<string, string> {
  const ownerSize = 430;
  const resumeSize = committed ? 120 : 360;
  const files: readonly CheckpointFile[] = [
    { path: "owner", name: "readOwner", subject: lowCheckpointScore, bytes: ownerSize },
    { path: "paid", name: "resumeHead", subject: canonicalSubject, bytes: resumeSize },
    { path: "backup", name: "resumeBackup", subject: lowCheckpointScore, bytes: 520 },
    ...checkpointFillers,
  ];
  const head = paddedSource(
    checkpointHead([
      "canonicalNominee",
      ...files.map(({ name }) => name),
      "resumeTerminal",
    ]).replace("  return value;", "  // \n  return value;"),
    460,
  );
  const nominee = paddedDefinition("function canonicalNominee(value)", canonicalSubject, 450);
  const fixture = checkpointGraph(head, [nominee], files);
  const entry = fixture["src/entry.ts"];
  if (entry === undefined) throw new Error("Missing selected route entry");
  fixture["src/entry.ts"] = entry.replace("{ resumeHead }", "{ resumeHead, resumeTerminal }");
  fixture["src/owner.ts"] = competingOwner(ownerSize);
  fixture["src/paid.ts"] = [
    paddedDefinition(
      "export function resumeHead(value)",
      canonicalSubject,
      resumeSize,
      "resumeChild(value)",
    ),
    paddedDefinition("export function resumeTerminal(value)", canonicalSubject, 330),
    paddedDefinition("function resumeChild(value)", "inventory", 320, "resumeLeaf(value)"),
    paddedDefinition("function resumeLeaf(value)", "housekeeping", 250),
  ].join(`\n${gap}\n`);
  return fixture;
}

interface LocalParentOptions {
  readonly committed: boolean;
  readonly strongerExternalHead: boolean;
}

function localParentFiles({
  committed,
  strongerExternalHead,
}: LocalParentOptions): Record<string, string> {
  const files: readonly CheckpointFile[] = [
    { path: "first", name: "firstFile", subject: lowCheckpointScore, bytes: 500 },
    { path: "rival", name: "rivalFile", subject: "inventory", bytes: 430 },
    ...checkpointFillers,
  ];
  const head = checkpointHead([
    "retainEarly",
    ...files.map(({ name }) => name),
    "unfundableHead",
    "localHead",
  ]);
  const prefix = [
    paddedDefinition("function retainEarly(value)", canonicalSubject, 410),
    paddedDefinition(
      "function localHead(value)",
      lowCheckpointScore,
      committed ? 110 : 448,
      "continueLocal(value)",
    ),
    paddedDefinition("function continueLocal(value)", "maintenance", 380, "finishLocal(value)"),
    paddedDefinition("function finishLocal(value)", "housekeeping", 350),
  ];
  const fixture = checkpointGraph(head, prefix, files);
  const entry = fixture["src/entry.ts"];
  const first = fixture["src/first.ts"];
  if (entry === undefined || first === undefined) throw new Error("Missing selected source bodies");
  fixture["src/entry.ts"] = entry.replace("{ firstFile }", "{ firstFile, unfundableHead }");
  fixture["src/first.ts"] = [
    first,
    paddedDefinition(
      "export function unfundableHead(value)",
      strongerExternalHead ? highCheckpointScore : "housekeeping",
      2200,
    ),
  ].join(`\n${gap}\n`);
  return fixture;
}

function namedDefinition(
  files: Readonly<Record<string, string>>,
  entry: RouteTraceCoverageEntry,
): string {
  const line = entry.atom.lineRange?.startLine;
  const source =
    line === undefined ? undefined : files[entry.atom.scopePath]?.split("\n")[line - 1];
  const name = /\bfunction (\w+)\(/u.exec(source ?? "")?.[1];
  if (name === undefined) throw new Error(`Missing declaration for ${entry.atom.scopePath}`);
  return name;
}

function requiredDefinition(
  files: Readonly<Record<string, string>>,
  entries: readonly RouteTraceCoverageEntry[],
  name: string,
): RouteTraceCoverageEntry {
  const entry = entries.find((candidate) => namedDefinition(files, candidate) === name);
  if (entry === undefined) throw new Error(`Missing expected declaration ${name}`);
  return entry;
}

function exactFunding(
  files: Readonly<Record<string, string>>,
  selection: Funding,
): ReadonlySet<string> {
  for (const { atom } of selection.funded) {
    expect(
      selection.requests.some(
        (request) =>
          request.scopePath === atom.scopePath &&
          request.ranges?.some(
            ({ startLine, endLine }) =>
              startLine === atom.lineRange?.startLine && endLine === atom.lineRange.endLine,
          ),
      ),
    ).toBe(true);
  }
  return new Set(selection.funded.map((entry) => namedDefinition(files, entry)));
}

async function retainedCheckpoint(extra: number): Promise<ReadonlySet<string>> {
  const files = checkpointFiles(extra);
  const selected = await funding(files, checkpointQuery);
  const { entries } = selected;
  const head = requiredDefinition(files, entries, "handleItem");
  const early = requiredDefinition(files, entries, "retainEarly");
  const late = requiredDefinition(files, entries, "retainLate");
  const first = requiredDefinition(files, entries, "firstFile");
  const second = requiredDefinition(files, entries, "secondFile");
  expect(head.atom.score).toBeGreaterThan(early.atom.score);
  expect(early.atom.score).toBe(late.atom.score);
  expect(late.atom.score).toBeGreaterThan(first.atom.score);
  expect(second.atom.score).toBe(first.atom.score);
  expect(first.atom.scopePath).not.toBe(second.atom.scopePath);
  expect(
    [head, early, late, first, second].reduce((bytes, entry) => bytes + entry.observedBytes, 0),
  ).toBe(2048 + extra);
  return exactFunding(files, selected);
}

async function rollingCheckpoint(extra: number): Promise<ReadonlySet<string>> {
  const files = rollingCheckpointFiles(extra);
  const selected = await funding(files, checkpointQuery);
  const body = (name: string): RouteTraceCoverageEntry =>
    requiredDefinition(files, selected.entries, name);
  const prefix = [body("handleItem"), body("retainEarly")];
  const late = body("retainLate");
  const tail = body("retainTail");
  const first = body("firstFile");
  const second = body("secondFile");
  const backup = body("backupFile");
  const bytes = (...entries: readonly RouteTraceCoverageEntry[]): number =>
    entries.reduce((sum, entry) => sum + entry.observedBytes, 0);
  expect([second, backup].every((candidate) => candidate.atom.score === first.atom.score)).toBe(
    true,
  );
  expect(new Set([first, second, backup].map(({ atom }) => atom.scopePath)).size).toBe(3);
  expect([late, tail].every((entry) => entry.atom.score > first.atom.score)).toBe(true);
  expect(bytes(...prefix, first, second)).toBeLessThan(2048);
  expect(bytes(...prefix, late, first, second)).toBeGreaterThan(2048);
  expect(bytes(...prefix, late, first, backup)).toBe(2048 + extra);
  expect(bytes(...prefix, late, tail, first)).toBeLessThan(2048);
  expect(bytes(...prefix, late, tail, first, backup)).toBeGreaterThan(2048);
  expect(bytes(...prefix, tail, first, second)).toBeLessThanOrEqual(2048);
  return exactFunding(files, selected);
}

async function certifiedFamilyCheckpoint(
  related: boolean,
  zeroScore: boolean,
  rankedIsReference = false,
): Promise<ReadonlySet<string>> {
  const files = familyCheckpointFiles(zeroScore);
  const control = related ? [] : ["retainRelated"];
  if (rankedIsReference) control.push("retainEarly", "retainLate");
  const selected = await funding(files, checkpointQuery, control);
  const body = (name: string): RouteTraceCoverageEntry =>
    requiredDefinition(files, selected.entries, name);
  const head = body("handleItem");
  const early = body("retainEarly");
  const sibling = body("retainRelated");
  const first = body("firstFile");
  expect(sibling.atom.scopePath).toBe(early.atom.scopePath);
  expect(early.parentWitness?.ownedSourceCall === true).toBe(!rankedIsReference);
  expect(early.parentIdentity).toBe(head.definitionIdentity);
  expect(sibling.parentIdentity).toBe(head.definitionIdentity);
  expect(sibling.parentWitness?.ownedSourceCall === true).toBe(related);
  expect(sibling.atom.score).toBe(first.atom.score);
  if (zeroScore) expect(first.atom.score).toBe(0);
  else expect(first.atom.score).toBeGreaterThan(0);
  return exactFunding(files, selected);
}

async function ownedFallbackCheckpoint(extra: number): Promise<ReadonlySet<string>> {
  const files = ownedFallbackFiles(extra);
  const selected = await funding(files, checkpointQuery);
  const body = (name: string): RouteTraceCoverageEntry =>
    requiredDefinition(files, selected.entries, name);
  const head = body("handleItem");
  const early = body("retainEarly");
  const late = body("retainLate");
  const owned = body("retainOwned");
  const leaf = body("finishOwned");
  const first = body("firstFile");
  const second = body("secondFile");
  expect(owned.parentWitness?.ownedSourceCall).toBe(true);
  expect(owned.parentIdentity).toBe(head.definitionIdentity);
  expect(leaf.parentWitness?.ownedSourceCall).toBe(true);
  expect(leaf.parentIdentity).toBe(owned.definitionIdentity);
  expect(owned.atom.score).toBe(first.atom.score);
  expect(second.atom.score).toBe(first.atom.score);
  expect(late.atom.score).toBeGreaterThan(owned.atom.score);
  expect(
    head.observedBytes + early.observedBytes + first.observedBytes + owned.observedBytes,
  ).toBeLessThan(2048);
  expect(
    head.observedBytes + early.observedBytes + first.observedBytes + second.observedBytes,
  ).toBeLessThan(2048);
  const rawJoint =
    head.observedBytes + early.observedBytes + late.observedBytes + first.observedBytes;
  expect(rawJoint + second.observedBytes).toBeGreaterThan(2048);
  expect(rawJoint + owned.observedBytes).toBe(2048 + extra);
  return exactFunding(files, selected);
}

async function selectedBranchingProgress(
  comparison: "branching" | "terminal",
): Promise<ReadonlySet<string>> {
  const files = ownedFallbackFiles(1, comparison);
  const selection = await funding(files, checkpointQuery);
  const body = (name: string): RouteTraceCoverageEntry =>
    requiredDefinition(files, selection.entries, name);
  const owner = body("retainOwned");
  const head = body("handleItem");
  const early = body("retainEarly");
  const first = body("firstFile");
  const second = body("secondFile");
  expect(owner.atom.score).toBeGreaterThan(first.atom.score);
  expect(early.atom.score).toBeGreaterThan(owner.atom.score);
  expect(owner.parentIdentity).toBe(head.definitionIdentity);
  expect(owner.parentWitness?.ownedSourceCall).toBe(true);
  const initialJoint = head.observedBytes + early.observedBytes + first.observedBytes;
  expect(initialJoint + second.observedBytes).toBeLessThan(2048);
  expect(initialJoint + owner.observedBytes).toBeLessThan(2048);
  expect(initialJoint + owner.observedBytes + body("retainLate").observedBytes).toBe(2049);
  if (comparison === "branching") {
    const leaf = body("finishOwned");
    expect(leaf.parentIdentity).toBe(owner.definitionIdentity);
    expect(leaf.parentWitness?.ownedSourceCall).toBe(true);
  }
  return exactFunding(files, selection);
}

async function selectedProgressCheckpoint(
  checkpoint: ProgressCheckpoint,
): Promise<ReadonlySet<string>> {
  const files = progressCheckpointFiles(checkpoint);
  const selection = await funding(files, checkpointQuery);
  const body = (name: string): RouteTraceCoverageEntry =>
    requiredDefinition(files, selection.entries, name);
  const early = body("retainEarly");
  const late = body("retainLate");
  const owner = body("retainOwned");
  const competing = body("competingFile");
  const first = body("firstFile");
  const second = body("secondFile");
  const third = body("thirdFile");
  const head = body("handleItem");
  expect(
    new Set([head, first, competing, second, third].map(({ atom }) => atom.scopePath)).size,
  ).toBe(5);
  expect([competing, late].every(({ atom }) => atom.score === early.atom.score)).toBe(true);
  expect([second, third].every(({ atom }) => atom.score === first.atom.score)).toBe(true);
  expect(head.atom.score).toBeGreaterThan(early.atom.score);
  expect(early.atom.score).toBeGreaterThan(first.atom.score);
  if (checkpoint === "after-owned") expect(owner.atom.score).toBe(first.atom.score);
  else expect(first.atom.score).toBeGreaterThan(owner.atom.score);
  expect(owner.parentWitness?.ownedSourceCall).toBe(true);
  expect(body("finishOwned").parentWitness?.ownedSourceCall).toBe(true);
  const earlier = head.observedBytes + early.observedBytes + first.observedBytes;
  expect(
    earlier + competing.observedBytes + second.observedBytes + third.observedBytes,
  ).toBeLessThan(2048);
  expect(earlier + owner.observedBytes).toBeLessThan(2048);
  if (laterProgressCheckpoint(checkpoint)) {
    const later = earlier + late.observedBytes;
    expect(
      [competing, second, third].every(({ observedBytes }) => later + observedBytes > 2048),
    ).toBe(true);
    expect(later + owner.observedBytes).toBe(2048 + Number(checkpoint === "overrun"));
  }
  if (checkpoint === "after-owned" || checkpoint === "before-owned") {
    const leaf = body("finishOwned");
    const spare = body("spareHead");
    expect(owner.atom.scopePath).not.toBe(late.atom.scopePath);
    expect(owner.atom.scopePath).toBe(spare.atom.scopePath);
    expect(spare.atom.score).toBe(late.atom.score);
    expect(spare.observedBytes).toBeGreaterThan(2048);
    const competingBytes = competing.observedBytes + second.observedBytes;
    expect(earlier + owner.observedBytes + leaf.observedBytes).toBeLessThan(2048);
    expect(earlier + owner.observedBytes + competingBytes + third.observedBytes).toBeLessThan(2048);
    expect(earlier + late.observedBytes + competingBytes + third.observedBytes).toBeGreaterThan(
      2048,
    );
    expect(earlier + late.observedBytes + owner.observedBytes + competingBytes).toBeLessThan(2048);
    expect(
      earlier + late.observedBytes + owner.observedBytes + competingBytes + leaf.observedBytes,
    ).toBeGreaterThan(2048);
  }
  return exactFunding(files, selection);
}

async function selectedClosedCheckpoint(branching: boolean): Promise<ReadonlySet<string>> {
  const files = closedCheckpointFiles(branching);
  const selection = await funding(files, checkpointQuery);
  const body = (name: string): RouteTraceCoverageEntry =>
    requiredDefinition(files, selection.entries, name);
  const head = body("handleItem");
  const early = body("retainEarly");
  const late = body("retainLate");
  const owner = body("retainOwned");
  const first = body("firstFile");
  const second = body("secondFile");
  const rival = body("rivalFile");
  expect(new Set([head, first, second, rival].map(({ atom }) => atom.scopePath)).size).toBe(4);
  expect(early.atom.score).toBe(late.atom.score);
  expect(late.atom.score).toBe(rival.atom.score);
  expect(rival.atom.score).toBeGreaterThan(owner.atom.score);
  expect(owner.atom.score).toBeGreaterThan(first.atom.score);
  expect(second.atom.score).toBe(first.atom.score);
  expect(owner.parentWitness?.ownedSourceCall).toBe(true);
  if (branching) expect(body("finishOwned").parentWitness?.ownedSourceCall).toBe(true);
  const earlier = head.observedBytes + early.observedBytes + first.observedBytes;
  const later = earlier + late.observedBytes;
  expect(earlier + owner.observedBytes).toBeLessThan(2048);
  expect(later + owner.observedBytes).toBe(2049);
  expect(later + second.observedBytes).toBe(2048);
  expect(later + rival.observedBytes).toBe(2048);
  return exactFunding(files, selection);
}

async function selectedConnector(options: ConnectorOptions): Promise<ReadonlySet<string>> {
  const files = connectorFiles(options.strongerHead);
  const selection = await funding(files, connectorQuery, options.ownedLeaf ? [] : ["finishChain"]);
  const body = (name: string): RouteTraceCoverageEntry =>
    requiredDefinition(files, selection.entries, name);
  const connector = body("readChain");
  const alternative = body("rivalFile");
  const child = body("continueChain");
  const leaf = body("finishChain");
  const unfundable = body("unfundableHead");
  expect(unfundable.atom.scopePath).toBe(connector.atom.scopePath);
  expect(body("retainEarly").atom.score).toBeGreaterThan(unfundable.atom.score);
  expect(unfundable.atom.score > connector.atom.score).toBe(options.strongerHead);
  expect(connector.atom.score).toBeGreaterThan(alternative.atom.score);
  expect(alternative.atom.score).toBeGreaterThan(child.atom.score);
  expect(child.atom.score).toBeGreaterThan(leaf.atom.score);
  expect(child.parentWitness?.ownedSourceCall).toBe(true);
  expect(child.parentIdentity).toBe(connector.definitionIdentity);
  expect(leaf.parentIdentity).toBe(child.definitionIdentity);
  expect(leaf.parentWitness?.ownedSourceCall === true).toBe(options.ownedLeaf);
  const joint =
    body("handleItem").observedBytes + body("retainEarly").observedBytes + connector.observedBytes;
  expect(joint + child.observedBytes + leaf.observedBytes).toBeLessThan(2048);
  expect(joint + alternative.observedBytes).toBeLessThan(2048);
  expect(joint + alternative.observedBytes + child.observedBytes).toBeGreaterThan(2048);
  return exactFunding(files, selection);
}

async function selectedBorrower(extra: number): Promise<ReadonlySet<string>> {
  const files = borrowedFixtureFiles(extra);
  const selection = await funding(files, checkpointQuery);
  const body = (name: string): RouteTraceCoverageEntry =>
    requiredDefinition(files, selection.entries, name);
  const owner = body("readOwner");
  const child = body("readChild");
  const initial = body("beginPurchase");
  const canonical = body("canonicalNominee");
  const prefix = body("canonicalPrefix");
  const tail = body("canonicalTail");
  const high = body("highLoan");
  const low = body("lowLoan");
  expect(body("handleItem").atom.score).toBeGreaterThan(initial.atom.score);
  expect(canonical.atom.score).toBe(high.atom.score);
  expect(canonical.atom.score).toBe(initial.atom.score);
  expect(canonical.atom.score).toBe(prefix.atom.score);
  expect(canonical.atom.scopePath).toBe(prefix.atom.scopePath);
  expect(canonical.atom.scopePath).toBe(tail.atom.scopePath);
  expect(canonical.atom.scopePath).not.toBe(initial.atom.scopePath);
  expect(new Set([canonical, high, low].map(({ atom }) => atom.scopePath)).size).toBe(3);
  expect(prefix.parentIdentity).toBe(canonical.definitionIdentity);
  expect(high.atom.score).toBeGreaterThan(low.atom.score);
  expect(high.atom.score).toBeGreaterThan(tail.atom.score);
  expect(tail.atom.score).toBeGreaterThan(low.atom.score);
  expect(low.atom.score).toBe(owner.atom.score);
  expect(owner.atom.score).toBeGreaterThan(child.atom.score);
  expect(child.parentWitness?.ownedSourceCall).toBe(true);
  const retained =
    body("handleItem").observedBytes +
    initial.observedBytes +
    owner.observedBytes +
    canonical.observedBytes +
    prefix.observedBytes;
  expect(retained + high.observedBytes).toBe(2048 + extra);
  expect(retained + low.observedBytes).toBeLessThan(2048);
  expect(retained + tail.observedBytes).toBeLessThan(2048);
  expect(retained + low.observedBytes + tail.observedBytes).toBeGreaterThan(2048);
  return exactFunding(files, selection);
}

async function selectedNomineeFallback(committed: boolean): Promise<ReadonlySet<string>> {
  const files = nomineeFallbackFiles(committed);
  const selection = await funding(files, checkpointQuery);
  const body = (name: string): RouteTraceCoverageEntry =>
    requiredDefinition(files, selection.entries, name);
  const owner = body("readOwner");
  const canonicalHead = body("canonicalHead");
  const canonical = body("canonicalNominee");
  const other = body("alternativeFile");
  expect(canonicalHead.atom.scopePath).toBe(canonical.atom.scopePath);
  expect(canonicalHead.atom.score).toBe(canonical.atom.score);
  expect(canonical.atom.score).toBeGreaterThan(other.atom.score);
  expect(owner.atom.score).toBe(other.atom.score);
  const retained =
    body("handleItem").observedBytes + owner.observedBytes + canonicalHead.observedBytes;
  expect(retained + canonical.observedBytes).toBeLessThan(2048);
  expect(retained + other.observedBytes).toBeLessThan(2048);
  expect(retained + canonical.observedBytes + other.observedBytes).toBeGreaterThan(2048);
  return exactFunding(files, selection);
}

async function selectedResumption(options: ResumeOptions): Promise<ReadonlySet<string>> {
  const files = resumptionFiles(options.committed);
  const selection = await funding(files, checkpointQuery, options.branching ? [] : ["resumeLeaf"]);
  const body = (name: string): RouteTraceCoverageEntry =>
    requiredDefinition(files, selection.entries, name);
  const canonical = body("canonicalNominee");
  const resumed = body("resumeHead");
  const child = body("resumeChild");
  const leaf = body("resumeLeaf");
  const terminal = body("resumeTerminal");
  const backup = body("resumeBackup");
  expect(canonical.atom.scopePath).not.toBe(resumed.atom.scopePath);
  expect(resumed.atom.score).toBe(canonical.atom.score);
  expect(terminal.atom.score).toBe(resumed.atom.score);
  expect(terminal.atom.scopePath).toBe(resumed.atom.scopePath);
  expect(child.atom.score).toBeLessThan(resumed.atom.score);
  expect(backup.atom.score).toBe(body("readOwner").atom.score);
  expect(child.parentIdentity).toBe(resumed.definitionIdentity);
  expect(child.parentWitness?.ownedSourceCall).toBe(true);
  expect(leaf.parentIdentity).toBe(child.definitionIdentity);
  expect(leaf.parentWitness?.ownedSourceCall === true).toBe(options.branching);
  const retained =
    canonical.observedBytes +
    resumed.observedBytes +
    body("handleItem").observedBytes +
    body("readOwner").observedBytes;
  expect(retained + child.observedBytes).toBeLessThan(2048);
  const continued = retained + child.observedBytes + leaf.observedBytes;
  if (options.committed) {
    expect(retained + terminal.observedBytes).toBeLessThan(2048);
    expect(continued).toBeLessThan(2048);
    expect(continued + terminal.observedBytes).toBeGreaterThan(2048);
  } else {
    expect(continued).toBeGreaterThan(2048);
  }
  return exactFunding(files, selection);
}

async function selectedLocalParent(options: LocalParentOptions): Promise<ReadonlySet<string>> {
  const files = localParentFiles(options);
  const selection = await funding(files, checkpointQuery, ["localHead"]);
  const body = (name: string): RouteTraceCoverageEntry =>
    requiredDefinition(files, selection.entries, name);
  const parent = body("localHead");
  const child = body("continueLocal");
  const first = body("firstFile");
  const alternative = body("unfundableHead");
  expect(parent.atom.scopePath).toBe(body("retainEarly").atom.scopePath);
  expect(parent.parentWitness?.ownedSourceCall).toBeUndefined();
  expect(child.parentIdentity).toBe(parent.definitionIdentity);
  expect(child.parentWitness?.ownedSourceCall).toBe(true);
  expect(parent.atom.score).toBe(first.atom.score);
  expect(alternative.atom.scopePath).toBe(first.atom.scopePath);
  expect(alternative.atom.score > first.atom.score).toBe(options.strongerExternalHead);
  expect(body("retainEarly").atom.score).toBeGreaterThan(alternative.atom.score);
  const joint =
    body("handleItem").observedBytes +
    body("retainEarly").observedBytes +
    parent.observedBytes +
    first.observedBytes;
  expect(joint + body("rivalFile").observedBytes).toBeLessThan(2048);
  if (options.committed)
    expect(joint + child.observedBytes + body("finishLocal").observedBytes).toBeLessThan(2048);
  return exactFunding(files, selection);
}

describe("two pending whole-file checkpoints", () => {
  it("retains both nominated files and the compatible later prefix at the connected grant", async () => {
    expect(await retainedCheckpoint(0)).toEqual(
      new Set(["handleItem", "retainEarly", "retainLate", "firstFile", "secondFile"]),
    );
  });

  it("keeps the earlier two-file checkpoint when the later higher-scored prefix costs one byte too many", async () => {
    expect(await retainedCheckpoint(1)).toEqual(
      new Set(["handleItem", "retainEarly", "firstFile", "secondFile"]),
    );
  });

  it("retains the latest feasible second-file body through a later first-file-only prefix", async () => {
    expect(await rollingCheckpoint(0)).toEqual(
      new Set(["handleItem", "retainEarly", "retainLate", "firstFile", "backupFile"]),
    );
  });

  it("retains the original second file and its compatible tail when the replacement overruns the later checkpoint", async () => {
    expect(await rollingCheckpoint(1)).toEqual(
      new Set(["handleItem", "retainEarly", "retainTail", "firstFile", "secondFile"]),
    );
  });
});

describe("certified ties in a paid physical-file turn", () => {
  it("withdraws the second file when a tied certified sibling fits from the first-file checkpoint", async () => {
    expect(await certifiedFamilyCheckpoint(true, false)).toEqual(
      new Set(["handleItem", "retainEarly", "retainLate", "firstFile"]),
    );
  });

  it("retains the second file when the equally scored same-file sibling is only referenced", async () => {
    expect(await certifiedFamilyCheckpoint(false, false)).toEqual(
      new Set(["handleItem", "retainEarly", "firstFile", "secondFile"]),
    );
  });

  it("retains the second file when the ranked entry lacks the certificate that would admit its sibling", async () => {
    expect(await certifiedFamilyCheckpoint(true, false, true)).toEqual(
      new Set(["handleItem", "retainEarly", "firstFile", "secondFile"]),
    );
  });

  it("withdraws the second file for a fitting certified sibling at a zero-score tie", async () => {
    expect(await certifiedFamilyCheckpoint(true, true)).toEqual(
      new Set(["handleItem", "retainEarly", "retainLate", "firstFile"]),
    );
  });

  it("retains both zero-score file bodies when the matching same-file reference has no ownership", async () => {
    expect(await certifiedFamilyCheckpoint(false, true)).toEqual(
      new Set(["handleItem", "retainEarly", "firstFile", "secondFile"]),
    );
  });
});

describe("owned opportunity after a change to the guarded joint", () => {
  it("retries the owned continuation on the enlarged first-file joint and keeps its exact fit", async () => {
    expect(await ownedFallbackCheckpoint(0)).toEqual(
      new Set(["handleItem", "retainEarly", "retainLate", "retainOwned", "firstFile"]),
    );
  });

  it("retains the enlarged first-file fallback when the earlier owned result overruns the new raw joint", async () => {
    expect(await ownedFallbackCheckpoint(1)).toEqual(
      new Set(["handleItem", "retainEarly", "retainLate", "firstFile"]),
    );
  });
});

describe("credit for a newly guarded owned continuation", () => {
  it("withdraws the feasible second-file opportunity after guarding a branch with an owned child", async () => {
    expect(await selectedBranchingProgress("branching")).toEqual(
      new Set(["handleItem", "retainEarly", "retainLate", "firstFile"]),
    );
  });

  it("keeps the feasible second-file joint when the otherwise equal proposal owns only a terminal body", async () => {
    expect(await selectedBranchingProgress("terminal")).toEqual(
      new Set(["handleItem", "retainEarly", "firstFile", "secondFile"]),
    );
  });

  it("keeps a second file after global competition changes the proposal without funding an owned child", async () => {
    expect(await selectedProgressCheckpoint("initial")).toEqual(
      new Set([
        "handleItem",
        "retainEarly",
        "firstFile",
        "competingFile",
        "secondFile",
        "thirdFile",
      ]),
    );
  });

  it("clears the previously guarded second file when a later checkpoint funds the owned child", async () => {
    expect(await selectedProgressCheckpoint("late")).toEqual(
      new Set(["handleItem", "retainEarly", "retainLate", "retainOwned", "firstFile"]),
    );
  });

  it("preserves the earlier second-file checkpoint when the later owned child misses by one byte", async () => {
    expect(await selectedProgressCheckpoint("overrun")).toEqual(
      new Set([
        "handleItem",
        "retainEarly",
        "firstFile",
        "competingFile",
        "secondFile",
        "thirdFile",
      ]),
    );
  });

  it("preserves actual owned progress when global competition subsequently changes the proposal", async () => {
    expect(await selectedProgressCheckpoint("after-owned")).toEqual(
      new Set([
        "handleItem",
        "retainEarly",
        "retainLate",
        "firstFile",
        "retainOwned",
        "competingFile",
        "secondFile",
      ]),
    );
  });

  it("leaves the second file eligible when competition wins before the first owned child is funded", async () => {
    expect(await selectedProgressCheckpoint("before-owned")).toEqual(
      new Set([
        "handleItem",
        "retainEarly",
        "firstFile",
        "competingFile",
        "secondFile",
        "thirdFile",
        "retainOwned",
      ]),
    );
  });

  it("keeps the second file disqualified when a later checkpoint could fund it but can no longer fund the owned child", async () => {
    expect(await selectedClosedCheckpoint(true)).toEqual(
      new Set(["handleItem", "retainEarly", "retainLate", "firstFile", "rivalFile"]),
    );
  });

  it("retains the later second-file body when no owned progress disqualified it earlier", async () => {
    expect(await selectedClosedCheckpoint(false)).toEqual(
      new Set(["handleItem", "retainEarly", "retainLate", "firstFile", "secondFile"]),
    );
  });
});

describe("connecting a whole-body continuation to the actual physical file head", () => {
  it("funds a newly guarded whole connector and reaches the weaker terminal through its newly selected child", async () => {
    expect(await selectedConnector({ strongerHead: false, ownedLeaf: true })).toEqual(
      new Set(["handleItem", "retainEarly", "readChain", "continueChain", "finishChain"]),
    );
  });

  it("keeps the original joint and selects the rival when the guarded connector falls below the actual file head", async () => {
    expect(await selectedConnector({ strongerHead: true, ownedLeaf: true })).toEqual(
      new Set(["handleItem", "retainEarly", "readChain", "rivalFile"]),
    );
  });

  it("leaves the terminal reference outside funded continuation ranges when the first child owns no selected body", async () => {
    expect(await selectedConnector({ strongerHead: false, ownedLeaf: false })).toEqual(
      new Set(["handleItem", "retainEarly", "readChain", "rivalFile"]),
    );
  });
});

describe("canonical proposal and the borrowed comparison", () => {
  it("keeps the canonical body and admits the distinct file at the canonical score when its body fits", async () => {
    expect(await selectedBorrower(0)).toEqual(
      new Set([
        "handleItem",
        "beginPurchase",
        "readOwner",
        "canonicalNominee",
        "canonicalPrefix",
        "highLoan",
      ]),
    );
  });

  it("keeps the canonical body and admits the lower borrowed-floor file when the canonical-score option exceeds the grant", async () => {
    expect(await selectedBorrower(1)).toEqual(
      new Set([
        "handleItem",
        "beginPurchase",
        "readOwner",
        "canonicalNominee",
        "canonicalPrefix",
        "lowLoan",
      ]),
    );
  });

  it("retains the committed head while selecting the feasible alternative from the original pre-child state", async () => {
    expect(await selectedNomineeFallback(true)).toEqual(
      new Set(["handleItem", "readOwner", "canonicalHead", "alternativeFile"]),
    );
  });

  it("retains the guarded canonical proposal when the head becomes funded only inside that proposal", async () => {
    expect(await selectedNomineeFallback(false)).toEqual(
      new Set(["handleItem", "readOwner", "canonicalHead", "canonicalNominee"]),
    );
  });
});

describe("resuming a funded physical file under global competition", () => {
  it("resumes the committed external head and grows its owned branch while retaining the canonical body", async () => {
    expect(await selectedResumption({ committed: true, branching: true })).toEqual(
      new Set([
        "handleItem",
        "readOwner",
        "canonicalNominee",
        "resumeHead",
        "resumeChild",
        "resumeLeaf",
      ]),
    );
  });

  it("applies fresh-target admission when the external head is too large to have been committed", async () => {
    expect(await selectedResumption({ committed: false, branching: true })).toEqual(
      new Set(["handleItem", "canonicalNominee", "resumeHead", "resumeTerminal", "resumeLeaf"]),
    );
  });

  it("uses the pending physical-file backup when the paid head has only a terminal owned child", async () => {
    expect(await selectedResumption({ committed: true, branching: false })).toEqual(
      new Set(["handleItem", "readOwner", "canonicalNominee", "resumeHead", "resumeBackup"]),
    );
  });
});

describe("extending an individually committed relevance-file parent", () => {
  it("keeps the external body and continues the committed relevance-file parent at the nominated head score", async () => {
    expect(await selectedLocalParent({ committed: true, strongerExternalHead: false })).toEqual(
      new Set([
        "handleItem",
        "retainEarly",
        "localHead",
        "continueLocal",
        "finishLocal",
        "firstFile",
      ]),
    );
  });

  it("keeps the external joint without extending a parent that was funded provisionally in that joint", async () => {
    expect(await selectedLocalParent({ committed: false, strongerExternalHead: false })).toEqual(
      new Set(["handleItem", "retainEarly", "localHead", "firstFile", "rivalFile"]),
    );
  });

  it("uses the physical external head score when its selected body has a lower score", async () => {
    expect(await selectedLocalParent({ committed: true, strongerExternalHead: true })).toEqual(
      new Set(["handleItem", "retainEarly", "localHead", "firstFile", "rivalFile"]),
    );
  });
});

describe("connected retrieval with a fixed excerpt grant", () => {
  it("keeps all tied stock definitions and the separate sales body with a short ledger", async () => {
    const { entries, complete, result } = await selected(1);
    expect(entries).toHaveLength(6);
    expect(complete).toEqual(entries);
    const bodies = entries.filter((entry) => entry.atom.scopePath === stock);
    expect(bodies).toHaveLength(3);
    const [head, middle, leaf] = bodies;
    if (!head || !middle || !leaf) throw new Error("Missing connected chain");
    expect(middle.atom.score).toBe(head.atom.score);
    expect(leaf.atom.score).toBeLessThan(middle.atom.score);
    expect(middle.parentWitness).toMatchObject({
      parentIdentity: head.definitionIdentity,
      ownedSourceCall: true,
    });
    expect(leaf.parentWitness).toMatchObject({
      parentIdentity: middle.definitionIdentity,
      ownedSourceCall: true,
    });
    expect(result.observation?.deferredDefinitionRangeCount).toBe(0);
    expect(result.bytesConsumed).toBeLessThanOrEqual(grant);
  });
  it("keeps deferred definitions distinct from a compact caller when a larger competing body fits", async () => {
    const { entries, complete, result } = await selected(10);
    const bodies = entries.filter((entry) => entry.atom.scopePath === stock);
    const [head, middle, leaf] = bodies;
    if (!head || !middle || !leaf) throw new Error("Missing connected chain");
    expect(complete).toContain(head);
    expect(complete).not.toContain(middle);
    expect(complete).toContain(leaf);
    expect(complete.some((entry) => entry.atom.scopePath === ledger)).toBe(true);
    const witness = leaf.parentWitness;
    if (!witness) throw new Error("Missing caller witness");
    expect(witness.parentIdentity).toBe(middle.definitionIdentity);
    expect(result.excerpts.get(stock)).toContainEqual(expect.objectContaining(witness.lineRange));
    expect(result.observation?.deferredDefinitionRangeCount).toBeGreaterThan(0);
    expect(result.bytesConsumed).toBeLessThanOrEqual(grant);
  });
  it("refuses an oversized ledger without starving the competing whole stock chain and sales file", async () => {
    const { entries, complete, result } = await selected(140);
    expect(entries).toHaveLength(6);
    expect(complete).toEqual(entries.filter((entry) => entry.atom.scopePath !== ledger));
    expect(complete.some((entry) => entry.atom.scopePath === "src/sales.ts")).toBe(true);
    expect(result.observation?.truncatedWindowCount).toBeGreaterThan(0);
    expect(result.observation?.stopReasons).toContain("byte-grant");
    expect(result.bytesConsumed).toBeLessThanOrEqual(grant);
  });
  it("refuses fresh fair-only reads after admission consumed the complete grant", async () => {
    const { entries, complete, result } = await selected(1, grant);
    expect(entries).toHaveLength(6);
    expect(complete).toEqual([]);
    expect(result.excerpts.size).toBe(0);
    expect(result.observation?.stopReasons).toContain("byte-grant");
  });
});

import { percentile } from "./lib/percentile.mjs";
export { percentile } from "./lib/percentile.mjs";
// Deterministic retrieval-latency gate (enterprise retrieval M3). Mirrors the standalone
// budget-script pattern of editor-bundle-size.mjs: pure exported helpers (unit-tested in
// scripts/__tests__/) plus a runner that measures `searchText` over a FIXED synthetic in-memory
// repository and fails (process.exit(1)) when the p95 exceeds a generous committed budget.
//
// Why a script (not an in-suite vitest assertion): wall-clock inside the parallel test runner is
// noisy and would gate on machine load. A standalone script with a fixed fixture, warmup discard,
// and a generous percentile ceiling catches algorithmic (e.g. O(n^2)) regressions with low flake.
// It is deterministic in WORKLOAD (byte-identical fixture, no RNG, no clock in the fixture build);
// only the measured durations vary, and the budget is a ceiling, not an exact match.
//
// SCOPE — read this before citing the gate (KEIKO-0234). Despite the name "retrieval-latency", this
// measures workspace searchText and the Pod keyword coverage loop separately. It does NOT cover Local Knowledge's
// USearch/HNSW ANN semantic retrieval path (ADR-0164). That path is gated separately by
// `check:knowledge-m2-closeout`, whose ann-active proof carries absolute build/query ceilings
// against the production timeouts (KEIKO-0362). A green run here is not evidence about it. Same
// caveat, same reason, as the one check-grounded-retrieval-quality.mjs carries on the quality side.

import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { TextEncoder } from "node:util";

import { DEFAULT_SEARCH_LIMITS, searchText } from "@oscharko-dev/keiko-workspace";

import {
  lexicalGroupMatch,
  lexicalGroupWeight,
  lexicalQueryTermGroups,
} from "../packages/keiko-local-knowledge/dist/retrieval/lexical-normalization.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_BUDGET_PATH = resolve(HERE, "check-retrieval-latency.budget.json");
// Resolved and joined with the host's own rules: searchText asks for `D:\bench\src\…` on Windows, and
// a fixture that answered only `/` paths was searched as an empty folder and passed.
const MEM_ROOT = resolve("/bench");

// ─── Pure helpers (unit-tested) ─────────────────────────────────────────────────

// Nearest-rank percentile over a copy of `samples` (ascending). `p` is 0..100. Empty → 0.

export function evaluateLatencyBudget({ observedMs, budgetMs }) {
  return { ok: observedMs <= budgetMs, observedMs, budgetMs };
}

// ─── Synthetic fixture (deterministic, in-memory) ───────────────────────────────

function buildFixtureFiles(fileCount) {
  const files = {
    "README.md":
      "# Bench fixture\n\nA synthetic polyglot repository used only for the latency gate.\n",
    "pom.xml":
      "<project>\n  <properties>\n    <maven.compiler.release>21</maven.compiler.release>\n  </properties>\n</project>\n",
    "go.mod": "module bench/svc\n\ngo 1.23.0\n",
  };
  for (let i = 0; i < fileCount; i += 1) {
    const dir = `src/mod${String(i % 64)}`;
    files[`${dir}/file${String(i)}.ts`] =
      `// module ${String(i)}\nexport function handler${String(i)}(input: string): string {\n  return input.repeat(${String((i % 5) + 1)});\n}\n`;
  }
  return files;
}

function dirEntry(name, isDirectory) {
  return { name, isDirectory, isFile: !isDirectory, isSymbolicLink: false };
}

// Minimal in-memory WorkspaceFs (mirrors the test-only _memfs); inlined here because that helper is
// internal to keiko-workspace and not part of the public surface.
//
// Lookups are O(1) over precomputed maps. The first version of this fixture resolved every path
// with `keys.find(...)` — O(fileCount) per fs call — which made the measured p95 ~86% fixture
// overhead: real algorithmic regressions in searchText would have hidden inside fixture noise,
// and fixture-sensitive refactors would have looked like product regressions. The gate must
// spend its time in keiko-workspace code, not in its own harness.
function buildFixtureIndex(files) {
  const contentByAbs = new Map();
  const childrenByDir = new Map();
  const ensureDir = (dirAbs) => {
    let children = childrenByDir.get(dirAbs);
    if (children === undefined) {
      children = new Map();
      childrenByDir.set(dirAbs, children);
    }
    return children;
  };
  ensureDir(MEM_ROOT);
  for (const [rel, content] of Object.entries(files)) {
    contentByAbs.set(join(MEM_ROOT, rel), content);
    const parts = rel.split("/");
    let parent = MEM_ROOT;
    for (let i = 0; i < parts.length; i += 1) {
      const isLast = i === parts.length - 1;
      ensureDir(parent).set(parts[i], !isLast);
      const childAbs = join(parent, parts[i]);
      if (!isLast) {
        ensureDir(childAbs);
      }
      parent = childAbs;
    }
  }
  return { contentByAbs, childrenByDir };
}

function encodedContent(contentByAbs, encoder, abs) {
  const content = contentByAbs.get(abs);
  if (content === undefined) {
    return undefined;
  }
  return encoder.encode(content);
}

async function* iterateFixtureDirectory(children) {
  if (children === undefined) return;
  for (const [name, isDirectory] of children) {
    yield dirEntry(name, isDirectory);
  }
}

function buildFixtureFs(files) {
  const { contentByAbs, childrenByDir } = buildFixtureIndex(files);
  const encoder = new TextEncoder();
  return {
    readFileUtf8: (abs) => {
      const content = contentByAbs.get(abs);
      if (content === undefined) {
        throw new Error(`ENOENT: ${abs}`);
      }
      return content;
    },
    stat: (abs) => {
      const content = contentByAbs.get(abs);
      if (content === undefined) {
        return { size: 0, isFile: false, isDirectory: true, isSymbolicLink: false };
      }
      return {
        size: Buffer.byteLength(content, "utf8"),
        isFile: true,
        isDirectory: false,
        isSymbolicLink: false,
      };
    },
    readDir: (abs) => {
      const children = childrenByDir.get(abs);
      if (children === undefined) {
        return [];
      }
      return [...children.entries()].map(([name, isDirectory]) => dirEntry(name, isDirectory));
    },
    iterateDirectory: (abs) => iterateFixtureDirectory(childrenByDir.get(abs)),
    realPath: (abs) => abs,
    exists: (abs) => contentByAbs.has(abs) || childrenByDir.has(abs),
    readFileBytes: (abs, maxBytes) => {
      const encoded = encodedContent(contentByAbs, encoder, abs);
      if (encoded === undefined) {
        return Promise.reject(new Error(`ENOENT: ${abs}`));
      }
      return Promise.resolve(encoded.subarray(0, Math.min(encoded.length, Math.max(0, maxBytes))));
    },
    readFileRange: (abs, startByte, length) => {
      const encoded = encodedContent(contentByAbs, encoder, abs);
      if (encoded === undefined) {
        return Promise.reject(new Error(`ENOENT: ${abs}`));
      }
      const start = Math.max(0, startByte);
      return Promise.resolve(encoded.subarray(start, Math.min(encoded.length, start + length)));
    },
  };
}

function buildScope() {
  return {
    workspace: {
      root: MEM_ROOT,
      name: "bench",
      version: "0.0.0",
      testFramework: "unknown",
      sourceDirs: ["src"],
      testDirs: ["tests"],
      languages: ["typescript", "javascript"],
      ignoreLines: [],
    },
    scopeId: "bench",
    relativePaths: [],
  };
}

async function measureLatency(budget, onFail) {
  const files = buildFixtureFiles(budget.fixtureFileCount);
  const fs = buildFixtureFs(files);
  const scope = buildScope();
  const query = {
    kind: "natural-language",
    text: "Which Java version does this project use and where is the handler function?",
    caseSensitive: false,
    maxResults: 100,
    emittedAtMs: 0,
  };
  const expectedFiles = Object.keys(files).length;
  const run = async () => {
    const found = await searchText(scope, query, DEFAULT_SEARCH_LIMITS, {
      fs,
      searchHints: { retrievalIntent: "project-metadata" },
    });
    // The time of a search that did not read the whole fixture says nothing about the engine.
    if (found.filesScanned !== expectedFiles) {
      onFail(`searched ${String(found.filesScanned)} of ${String(expectedFiles)} fixture files`);
    }
  };
  for (let i = 0; i < budget.warmupIterations; i += 1) {
    await run(); // NOSONAR javascript:S9382 -- one search at a time: parallel ones would time each other
  }
  const samples = [];
  for (let i = 0; i < budget.iterations; i += 1) {
    const start = performance.now();
    await run(); // NOSONAR javascript:S9382 -- one search at a time: parallel ones would time each other
    samples.push(performance.now() - start);
  }
  return samples;
}

// Isolate per-passage scoring from index reads. Model a 50k-passage Pod with common,
// rare and absent groups. Exercise both candidate pools at capacity, with long partial matches.
function measureKeywordCoverage(budget, onLog, onFail) {
  const groups = lexicalQueryTermGroups(["project", "handler", "configuration", "rollback"]);
  const weights = {
    groups: [25000, 500, 3, 0].map((count) => lexicalGroupWeight(count, 50000)),
    identifying: lexicalGroupWeight(1, 50000),
    absent: lexicalGroupWeight(0, 50000),
  };
  const passages = Array.from({ length: 600 }, (_, index) => {
    const words = Array.from({ length: 180 }, (_, word) => `module${index}value${word}`);
    return `project ${words.join(" ")} ${index < 3 ? "configuration" : "handler"}`;
  });
  const samples = [];
  for (let i = 0; i < budget.warmupIterations + budget.iterations; i += 1) {
    const start = performance.now();
    for (const passage of passages) {
      const { share } = lexicalGroupMatch(passage, groups, weights);
      if (share !== 0.5) throw new Error("Unexpected keyword coverage in fixture");
    }
    if (i >= budget.warmupIterations) samples.push(performance.now() - start);
  }
  const observedMs = percentile(samples, budget.percentile);
  const { budgetMs } = budget.keywordCoverage;
  const result = evaluateLatencyBudget({ observedMs, budgetMs });
  const summary = `keyword coverage: p${String(budget.percentile)}=${observedMs.toFixed(1)}ms over ${String(passages.length)} passages (budget ${String(budgetMs)}ms)`;
  onLog(summary);
  if (!result.ok) onFail(summary);
  return result;
}

export async function runRetrievalLatencyCheck({
  budgetPath = DEFAULT_BUDGET_PATH,
  log,
  fail,
} = {}) {
  const onLog = log ?? ((message) => console.log(message));
  const onFail =
    fail ??
    ((message) => {
      console.error(`retrieval-latency check failed: ${message}`);
      process.exit(1);
    });
  const budget = JSON.parse(readFileSync(budgetPath, "utf8"));
  const samples = await measureLatency(budget, onFail);
  const observedMs = percentile(samples, budget.percentile);
  const result = evaluateLatencyBudget({ observedMs, budgetMs: budget.budgetMs });
  onLog(
    `retrieval-latency: p${String(budget.percentile)}=${observedMs.toFixed(1)}ms over ${String(
      budget.iterations,
    )} iterations on a ${String(budget.fixtureFileCount)}-file fixture (budget ${String(
      budget.budgetMs,
    )}ms).`,
  );
  if (!result.ok) {
    onFail(
      `p${String(budget.percentile)} ${observedMs.toFixed(1)}ms exceeds budget ${String(budget.budgetMs)}ms`,
    );
  }
  const keywordCoverage = measureKeywordCoverage(budget, onLog, onFail);
  return { ...result, keywordCoverage, ok: result.ok && keywordCoverage.ok };
}

// Run when invoked directly, not when imported by a test.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runRetrievalLatencyCheck();
}

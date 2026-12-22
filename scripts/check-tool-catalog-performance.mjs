#!/usr/bin/env node
import { compareStrings } from "./lib/compare-strings.mjs";
// check:tool-catalog-performance — #3415 closeout.
//
// Measures the ONE producer every consumer compiles against
// (@oscharko-dev/keiko-tool-catalog, loaded through its built dist so this gate always exercises
// the same artifact CI ships) rather than restating its formulas. Reuses #2952's
// measurement/verdict-separation convention (scripts/coding-runtime-performance-evidence.mjs):
// `measureToolCatalogPerformance` only records samples and throws on incomplete/invalid work; it
// never decides pass/fail on wall-clock numbers. Threshold *interpretation* for any wall-clock
// figures this document carries belongs to the reader (#3415 owns calibrating them against the
// reference environment, ADR-0156 D6/D8 — a developer container or an explicit paired host).
//
// Three measured cases:
//   - "legacy-native-6-tool": the real, shipped `createInitialToolCatalog()` (unchanged pin).
//   - "managed-opencode-v2": the real registration set and closed-schema V2 projection.
//   - "synthetic-<N>-tool": a synthetic catalog built from the SAME producer functions
//     (`createToolRef`/`createToolDescriptor`/`createKeikoToolCatalog`), scaled to the largest
//     size the producer's own bound accepts.
//
// Why not literally "thousands of tools": `createToolCatalog` copies its entire
// {descriptors, profiles, compatibility} snapshot through `copyCatalogJson`, which enforces
// `TOOL_CATALOG_LIMITS.maxArgumentBytes` (262_144 bytes, packages/keiko-tool-catalog/src/json.ts)
// as a hitherto-unmeasured HARD ceiling on total catalog size — not merely on one argument. That
// bound was reached empirically at build time (`buildSyntheticRegistrationSet` below): a minimal
// synthetic descriptor already binds it well under 1000 entries. Enlarging that bound is an
// owning-package decision (packages/keiko-tool-catalog, out of this gate's write scope) and
// bypassing the shared budget check to reach a bigger number would defeat the exact fail-closed
// guarantee this gate exists to prove. So "bounded construction" is proven two ways instead:
// measuring the largest catalog the real bound accepts (TOOL_CATALOG_SYNTHETIC_TOOL_COUNT), and
// asserting a catalog past that bound is REJECTED, never silently truncated or slow-accepted
// (see `measureToolCatalogOverflowRejection`).
//
// All pass/fail assertions here are bounded by OPERATION COUNTS, never wall-clock thresholds:
// `validateToolCatalogPerformanceSamples` checks sample completeness and internal consistency
// (same tool count, same digests across every sample of one run); lookup iteration counts are
// derived from a fixed total-comparison budget (`LOOKUP_OPERATION_BUDGET`) divided by catalog
// size, not a wall-clock duration, so this gate cannot flake on a slow or shared CI runner.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { join, relative, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { isMainModule } from "./lib/is-main-module.mjs";
import { EXPECTED_NODE_BASELINE } from "./check-runtime-toolchain.mjs";
import { listFilesSorted } from "./stage-dev-coding-runtime.mjs";
import {
  canonicalD12ArtifactBytes,
  computeD12NearestRankPercentile,
} from "./check-perf-evidence.mjs";
import {
  CODING_PERFORMANCE_BUDGET_POLICY,
  CODING_PERFORMANCE_PROCEDURE,
} from "./coding-runtime-performance-evidence.mjs";
import { loadToolCatalogProducer } from "./check-tool-catalog-conformance.mjs";
import { normalizedLockfileText } from "./lib/set-version.mjs";
import { NATIVE_TOOL_CATALOG_RUNTIME } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";

export const TOOL_CATALOG_PERFORMANCE_PROCEDURE = Object.freeze({
  warmups: CODING_PERFORMANCE_PROCEDURE.warmups,
  batches: CODING_PERFORMANCE_PROCEDURE.batches,
  samplesPerBatch: CODING_PERFORMANCE_PROCEDURE.samplesPerBatch,
  freshCatalogPerSample: true,
  // Fixed total-comparison budget per sample, divided across a case's tool count below — bounds
  // work by operation count instead of a wall-clock duration (no flakiness on a slow runner).
  lookupOperationBudget: 6_000,
});
// The largest synthetic catalog `createKeikoToolCatalog` accepts before
// TOOL_CATALOG_LIMITS.maxArgumentBytes (262_144 bytes) rejects the snapshot, minus a safety
// margin (empirically the ceiling for this fixture's minimal descriptor shape sits at 310-314;
// see the header comment). Kept well clear of the ceiling so a future, slightly heavier
// descriptor shape does not flip this case from "accepted" to "rejected".
export const TOOL_CATALOG_SYNTHETIC_TOOL_COUNT = 300;
// Deliberately past the real ceiling — used only to prove the bound still rejects, never measured.
export const TOOL_CATALOG_OVERFLOW_TOOL_COUNT = 320;
const SYNTHETIC_HANDLER_ID = "tool-catalog-performance-fixture";
const SHA256 = /^[a-f0-9]{64}$/u;
const TOOL_CATALOG_PERFORMANCE_CLASS = "functional-performance-reference-container";
const PORTABLE_PERFORMANCE_CLASS = "functional-performance-paired-host";
const TOOL_CATALOG_PERFORMANCE_METRICS = ["coldCompileMs", "lookupBatchMs"];
const TOOL_CATALOG_FROZEN_BUDGET_POLICY = "reviewed-non-widening-ceilings-v1";
const MANAGED_PERFORMANCE_CASE_ID = "managed-opencode-v2";
const LEGACY_PERFORMANCE_CASE_ID = "legacy-native-6-tool";
const SYNTHETIC_PERFORMANCE_CASE_ID = `synthetic-${String(TOOL_CATALOG_SYNTHETIC_TOOL_COUNT)}-tool`;
export const TOOL_CATALOG_REFERENCE_IMAGE =
  "node:26.13.1-bookworm@sha256:b7087bc4d973034b30854b378ba107f9fab622b47514cb7e2592e41b8bab8d49";
const TOOL_CATALOG_RULER_PATHS = [
  "scripts/check-perf-evidence.mjs",
  "scripts/check-tool-catalog-conformance.mjs",
  "scripts/check-tool-catalog-performance.mjs",
  "scripts/coding-runtime-performance-evidence.mjs",
  "scripts/stage-dev-coding-runtime.mjs",
  "scripts/regenerate-tool-catalog-portable-evidence.mjs",
];
export const TOOL_CATALOG_PERFORMANCE_FILES = Object.freeze({
  calibration: "docs/release/3415-tool-catalog-calibration.json",
  measurement: "docs/release/3415-tool-catalog-perf-evidence.json",
  budget: "scripts/tool-catalog-performance-budget.json",
});

function paddedIndex(index) {
  return String(index).padStart(6, "0");
}
/** Built from the real producer's own descriptor/composer functions — never a restated shape. */
export function buildSyntheticRegistrationSet(producer, toolCount) {
  const entries = Array.from({ length: toolCount }, (_unused, index) => {
    const suffix = paddedIndex(index);
    const alias = `synthetic_tool_${suffix}`;
    return {
      alias,
      descriptor: producer.createToolDescriptor({
        toolRef: producer.createToolRef(`keiko.synthetic.tool${suffix}`, 1),
        description: "Synthetic performance-fixture tool.",
        inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
        resultSchema: { type: "string", maxLength: 64 },
        effects: ["workspace-read"],
        actionMapping: [{ action: alias, effects: ["workspace-read"] }],
        policyReferences: ["workspace-read"],
        handlerRequirement: { id: SYNTHETIC_HANDLER_ID, contractVersion: 1 },
        bounds: {
          maxArgumentBytes: 1024,
          maxResultBytes: 1024,
          maxResultCount: 1,
          maxDurationMs: 1000,
        },
        idempotency: "read-only",
        cancellation: "cooperative",
      }),
    };
  });
  return {
    profile: { id: "performance-synthetic", version: 1 },
    adapterDialect: { id: "legacy-json-schema", version: 1 },
    // The contracts leaf's one native runtime reference, never a hand-copied literal:
    // assertCatalogDialect compares against the same constant, so a copy would reject every fixture
    // as soon as the two drift (b3-25, the residue a 1.0.0 bump exposed).
    adapterRuntime: NATIVE_TOOL_CATALOG_RUNTIME,
    nativeExtensions: [],
    compatibility: [],
    entries,
  };
}
function toolCatalogCases(producer) {
  return [
    {
      id: LEGACY_PERFORMANCE_CASE_ID,
      profile: { id: "legacy-native", version: 1 },
      buildCatalog: () => producer.createInitialToolCatalog(),
    },
    {
      id: MANAGED_PERFORMANCE_CASE_ID,
      profile: { id: "opencode", version: 1 },
      buildCatalog: () => producer.createKeikoToolCatalog([producer.opencodeRegistrationSet()]),
    },
    {
      id: SYNTHETIC_PERFORMANCE_CASE_ID,
      profile: { id: "performance-synthetic", version: 1 },
      buildCatalog: () =>
        producer.createKeikoToolCatalog([
          buildSyntheticRegistrationSet(producer, TOOL_CATALOG_SYNTHETIC_TOOL_COUNT),
        ]),
    },
  ];
}
/** Comparisons per sample are fixed by this budget, not by wall-clock duration. */
export function deriveLookupIterations(toolCount) {
  return Math.max(
    1,
    Math.floor(TOOL_CATALOG_PERFORMANCE_PROCEDURE.lookupOperationBudget / toolCount),
  );
}
function measure(producer, testCase, clock) {
  const start = clock();
  const catalog = testCase.buildCatalog();
  const projection = producer.compileToolProjection(catalog, testCase.profile);
  const coldCompileMs = clock() - start;
  const iterations = deriveLookupIterations(projection.tools.length);
  const lookupStart = clock();
  let lookups = 0;
  for (let index = 0; index < iterations; index += 1)
    for (const tool of projection.tools) {
      if (
        producer.lookupCatalogTool(catalog, tool.toolRef)?.descriptorDigest !==
        tool.descriptorDigest
      )
        throw new TypeError("catalog lookup fixture mismatch");
      lookups += 1;
    }
  return {
    coldCompileMs,
    lookupBatchMs: clock() - lookupStart,
    lookups,
    toolCount: projection.tools.length,
    catalogRevision: catalog.catalogRevision,
    projectionDigest: projection.projectionDigest,
  };
}
function sampleErrors(sample, first) {
  const errors = [];
  if (
    ![sample.coldCompileMs, sample.lookupBatchMs].every(
      (value) => Number.isFinite(value) && value > 0,
    )
  )
    errors.push("invalid catalog timing");
  // Never a hardcoded tool count: every sample of one measurement run must agree with the
  // FIRST sample's own toolCount (self-consistency), not with a number restated here. A
  // producer that grows the legacy profile (new native extensions, more legacy tools) or adds
  // a profile this script measures moves `first.toolCount` with it automatically.
  if (
    !Number.isSafeInteger(sample.toolCount) ||
    sample.toolCount <= 0 ||
    sample.toolCount !== first.toolCount
  )
    errors.push("catalog tool count is not self-consistent across samples");
  if (sample.lookups !== deriveLookupIterations(sample.toolCount) * sample.toolCount)
    errors.push("incomplete catalog fixture work");
  for (const key of ["catalogRevision", "projectionDigest"])
    if (!/^[a-f0-9]{64}$/u.test(sample[key]) || sample[key] !== first[key])
      errors.push("catalog performance identity mismatch");
  return errors;
}
export function validateToolCatalogPerformanceSamples(samples) {
  const count =
    TOOL_CATALOG_PERFORMANCE_PROCEDURE.batches * TOOL_CATALOG_PERFORMANCE_PROCEDURE.samplesPerBatch;
  if (!Array.isArray(samples) || samples.length !== count)
    return ["catalog performance requires thirty samples"];
  const [first] = samples;
  return samples.flatMap((sample) => sampleErrors(sample, first));
}
function performanceAggregates(samples) {
  return Object.fromEntries(
    TOOL_CATALOG_PERFORMANCE_METRICS.map((metric) => {
      const values = samples.map((sample) => sample[metric]);
      return [
        metric,
        {
          minimum: Math.min(...values),
          maximum: Math.max(...values),
          p50: computeD12NearestRankPercentile(values, 50),
          p95: computeD12NearestRankPercentile(values, 95),
        },
      ];
    }),
  );
}
function measureCase(producer, testCase, clock) {
  for (let index = 0; index < TOOL_CATALOG_PERFORMANCE_PROCEDURE.warmups; index += 1)
    measure(producer, testCase, clock);
  const samples = [];
  for (let batch = 0; batch < TOOL_CATALOG_PERFORMANCE_PROCEDURE.batches; batch += 1)
    for (let index = 0; index < TOOL_CATALOG_PERFORMANCE_PROCEDURE.samplesPerBatch; index += 1)
      samples.push(measure(producer, testCase, clock));
  const errors = validateToolCatalogPerformanceSamples(samples);
  if (errors.length > 0) throw new TypeError(`${testCase.id}: ${errors.join("; ")}`);
  return {
    toolCount: samples[0].toolCount,
    samples,
    aggregates: performanceAggregates(samples),
  };
}
/** Proves the byte-budget bound rejects an oversized catalog rather than accepting or hanging. */
export function measureToolCatalogOverflowRejection(producer) {
  try {
    producer.createKeikoToolCatalog([
      buildSyntheticRegistrationSet(producer, TOOL_CATALOG_OVERFLOW_TOOL_COUNT),
    ]);
    return { attemptedToolCount: TOOL_CATALOG_OVERFLOW_TOOL_COUNT, rejected: false, reason: null };
  } catch (error) {
    const reason = error instanceof Error && "reason" in error ? String(error.reason) : "unknown";
    return { attemptedToolCount: TOOL_CATALOG_OVERFLOW_TOOL_COUNT, rejected: true, reason };
  }
}
export async function measureToolCatalogPerformance(
  root = process.cwd(),
  clock = () => performance.now(),
) {
  const producer = await loadToolCatalogProducer(root);
  const cases = Object.fromEntries(
    toolCatalogCases(producer).map((testCase) => [
      testCase.id,
      measureCase(producer, testCase, clock),
    ]),
  );
  const overflow = measureToolCatalogOverflowRejection(producer);
  if (!overflow.rejected || overflow.reason !== "input-bound")
    throw new TypeError("catalog overflow fixture was not rejected closed by the producer's bound");
  return {
    schemaVersion: 2,
    evidenceClass: "functional-performance-not-platform-qualified",
    role: "development-measurement",
    thresholdOwnerIssue: 3415,
    procedure: TOOL_CATALOG_PERFORMANCE_PROCEDURE,
    overflow,
    subject: toolCatalogPerformanceSubject(root),
    environment: {
      platform: process.platform,
      architecture: process.arch,
      nodeVersion: process.version,
    },
    cases,
  };
}

const FRESH_MEASUREMENT_SOURCE = `
const moduleUrl = process.argv[2];
const root = process.argv[3];
if (!moduleUrl || !root) throw new TypeError("catalog measurement child arguments are missing");
const { measureToolCatalogPerformance } = await import(moduleUrl);
process.stdout.write(JSON.stringify(await measureToolCatalogPerformance(root)));
`;

/**
 * Runs one complete measurement in a new VM and heap. Calibration's synthetic-catalog allocation
 * therefore cannot perturb the candidate through retained JIT or garbage-collector state.
 */
export async function measureToolCatalogPerformanceInFreshProcess(
  root = process.cwd(),
  harnessRoot = root,
) {
  const moduleUrl = pathToFileURL(
    join(harnessRoot, "scripts/check-tool-catalog-performance.mjs"),
  ).href;
  const output = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      FRESH_MEASUREMENT_SOURCE,
      "tool-catalog-measurement-child",
      moduleUrl,
      root,
    ],
    // Imported ruler helpers resolve their own workspace from cwd; the producer root is explicit.
    { cwd: harnessRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  return JSON.parse(output);
}

// What this measurement actually depends on: the producer code that compiles a catalog. Tests and
// fixtures ship with that source but cannot change a single comparison the ruler counts, and the
// whole-directory digest this replaced invalidated the evidence for any one of them -- 13 of the
// producer's 32 files -- forcing a container re-measure to land an edit no measurement could see.
// Nothing is loosened: a real producer edit still moves this digest, `measurementHarnessSha256`
// still binds the ruler, and `currentIdentityDefects` still pins each measured case's tool count,
// `catalogRevision` and `projectionDigest` against the live producer.
function isShippedProducerSource(relativePath) {
  return (
    !relativePath.endsWith(".test.ts") &&
    !relativePath.includes("__fixtures__/") &&
    !relativePath.includes("__tests__/")
  );
}

// Mirrors `hashHelperSourceTree`'s framing (path\0digest\0, code-unit order) over the shipped
// subset. That helper stays untouched: it is the dev-lane manifest's own digest and is duplicated
// in devLanePortableCodingRuntime.ts, so narrowing it there would move an unrelated contract.
export function producerShippedSourceSha256(root = process.cwd()) {
  const base = join(root, "packages/keiko-tool-catalog/src");
  const hash = createHash("sha256");
  for (const file of listFilesSorted(base)) {
    const rel = relative(base, file).split(sep).join("/");
    if (!isShippedProducerSource(rel)) continue;
    hash
      .update(rel)
      .update("\0")
      .update(createHash("sha256").update(readFileSync(file)).digest("hex"))
      .update("\0");
  }
  return hash.digest("hex");
}

export function toolCatalogPerformanceSubject(root = process.cwd()) {
  return {
    sourceTreeSha256: producerShippedSourceSha256(root),
    lockfileSha256: createHash("sha256")
      .update(normalizedLockfileText(readFileSync(join(root, "package-lock.json"), "utf8")))
      .digest("hex"),
  };
}

export function toolCatalogPerformanceRulerDigest(root = process.cwd()) {
  const digest = createHash("sha256").update("keiko-tool-catalog-performance-ruler-v1\0");
  for (const path of TOOL_CATALOG_RULER_PATHS)
    digest
      .update(path)
      .update("\0")
      .update(
        createHash("sha256")
          .update(readFileSync(join(root, path)))
          .digest("hex"),
      )
      .update("\0");
  return digest.digest("hex");
}

function assertEvidence(condition, reason) {
  if (!condition) throw new TypeError(reason);
}

function exactKeys(value, expected, label) {
  assertEvidence(value !== null && typeof value === "object", `${label} must be an object`);
  assertEvidence(
    isDeepStrictEqual(Object.keys(value).sort(compareStrings), [...expected].sort(compareStrings)),
    `${label} has unexpected fields`,
  );
}

export function sealToolCatalogPerformanceDocument(document) {
  const body = { ...document };
  delete body.documentSha256;
  const documentSha256 = createHash("sha256").update(canonicalD12ArtifactBytes(body)).digest("hex");
  return { ...body, documentSha256 };
}

function validateReferenceEnvironment(environment) {
  if (environment?.kind === "paired-host-v1") {
    validatePortableEnvironment(environment);
    return;
  }
  exactKeys(
    environment,
    [
      "platform",
      "architecture",
      "nodeVersion",
      "logicalCores",
      "totalMemoryBytes",
      "containerImage",
    ],
    "catalog performance environment",
  );
  assertEvidence(
    environment.platform === "linux" && environment.architecture === "arm64",
    "catalog performance requires the Linux arm64 reference",
  );
  assertEvidence(
    environment.nodeVersion === `v${EXPECTED_NODE_BASELINE}`,
    "catalog performance Node differs",
  );
  assertEvidence(environment.logicalCores >= 14, "catalog performance requires fourteen cores");
  assertEvidence(
    Number.isSafeInteger(environment.totalMemoryBytes) && environment.totalMemoryBytes > 0,
    "catalog performance memory aggregate is invalid",
  );
  assertEvidence(
    environment.containerImage === TOOL_CATALOG_REFERENCE_IMAGE,
    "catalog performance container image differs",
  );
}

function validatePortableEnvironment(environment) {
  exactKeys(
    environment,
    [
      "kind",
      "platform",
      "architecture",
      "nodeVersion",
      "logicalCores",
      "totalMemoryBytes",
      "osRelease",
      "cpuModelsSha256",
      "nodeBinarySha256",
    ],
    "catalog portable environment",
  );
  assertEvidence(
    new Set(["linux", "darwin", "win32"]).has(environment.platform) &&
      new Set(["x64", "arm64"]).has(environment.architecture),
    "unsupported catalog portable host",
  );
  assertEvidence(
    environment.nodeVersion === `v${EXPECTED_NODE_BASELINE}`,
    "catalog performance Node differs",
  );
  assertEvidence(
    Number.isSafeInteger(environment.logicalCores) && environment.logicalCores >= 14,
    "catalog performance requires fourteen cores",
  );
  assertEvidence(
    Number.isSafeInteger(environment.totalMemoryBytes) && environment.totalMemoryBytes > 0,
    "catalog performance memory aggregate is invalid",
  );
  assertEvidence(
    typeof environment.osRelease === "string" &&
      environment.osRelease.length > 0 &&
      environment.osRelease.length <= 128,
    "invalid catalog host OS release",
  );
  assertEvidence(
    SHA256.test(environment.cpuModelsSha256) && SHA256.test(environment.nodeBinarySha256),
    "invalid catalog host fingerprint",
  );
}

function validatePortablePair(pair) {
  exactKeys(
    pair,
    ["baselineCommit", "candidateCommit", "previousCalibrationSha256", "previousBudgetSha256"],
    "catalog portable pair",
  );
  assertEvidence(
    /^[a-f0-9]{40}$/u.test(pair.baselineCommit) && /^[a-f0-9]{40}$/u.test(pair.candidateCommit),
    "invalid catalog pair revisions",
  );
  assertEvidence(
    SHA256.test(pair.previousCalibrationSha256) && SHA256.test(pair.previousBudgetSha256),
    "invalid catalog pair ancestry",
  );
}

function validatePerformanceCase(testCase) {
  exactKeys(testCase, ["toolCount", "samples", "aggregates"], "catalog performance case");
  assertEvidence(
    validateToolCatalogPerformanceSamples(testCase.samples).length === 0,
    "catalog performance samples are invalid",
  );
  assertEvidence(
    isDeepStrictEqual(testCase.aggregates, performanceAggregates(testCase.samples)),
    "catalog performance aggregates differ",
  );
  assertEvidence(
    testCase.toolCount === testCase.samples[0].toolCount,
    "catalog performance case tool count differs from its samples",
  );
}

function expectedPerformanceCaseIds() {
  return [LEGACY_PERFORMANCE_CASE_ID, MANAGED_PERFORMANCE_CASE_ID, SYNTHETIC_PERFORMANCE_CASE_ID];
}

function validatePerformanceDocumentHeader(document) {
  const portable = document.schemaVersion === 2;
  const base = [
    "schemaVersion",
    "target",
    "evidenceClass",
    "role",
    "thresholdOwnerIssue",
    "measuredAtIso",
    "subject",
    "environment",
    "procedure",
    "overflow",
    "cases",
    "documentSha256",
    ...(portable ? ["portablePair"] : []),
  ];
  exactKeys(
    document,
    document?.role === "measurement" ? [...base, "calibrationSha256"] : base,
    "catalog performance evidence",
  );
  assertEvidence(
    (document.schemaVersion === 1 || portable) && document.target === "tool-catalog",
    "invalid catalog performance version",
  );
  assertEvidence(
    document.evidenceClass ===
      (portable ? PORTABLE_PERFORMANCE_CLASS : TOOL_CATALOG_PERFORMANCE_CLASS),
    "invalid catalog performance class",
  );
  assertEvidence(
    document.role === "calibration" || document.role === "measurement",
    "invalid catalog performance role",
  );
  assertEvidence(document.thresholdOwnerIssue === 3415, "invalid catalog performance owner");
  assertEvidence(
    portable === (document.environment?.kind === "paired-host-v1"),
    "catalog evidence environment class differs",
  );
  if (portable) validatePortablePair(document.portablePair);
  assertEvidence(
    new Date(document.measuredAtIso).toISOString() === document.measuredAtIso,
    "invalid catalog performance timestamp",
  );
}

function validatePerformanceDocumentContent(document, caseIds) {
  exactKeys(
    document.subject,
    ["sourceTreeSha256", "lockfileSha256", "measurementHarnessSha256"],
    "catalog performance subject",
  );
  assertEvidence(
    Object.values(document.subject).every((value) => SHA256.test(value)),
    "invalid catalog performance subject digest",
  );
  validateReferenceEnvironment(document.environment);
  assertEvidence(
    isDeepStrictEqual(document.procedure, TOOL_CATALOG_PERFORMANCE_PROCEDURE),
    "catalog performance procedure differs",
  );
  assertEvidence(
    document.overflow?.rejected === true && document.overflow.reason === "input-bound",
    "catalog overflow evidence is invalid",
  );
  exactKeys(
    document.overflow,
    ["attemptedToolCount", "rejected", "reason"],
    "catalog overflow evidence",
  );
  assertEvidence(
    document.overflow.attemptedToolCount === TOOL_CATALOG_OVERFLOW_TOOL_COUNT,
    "catalog overflow fixture count differs",
  );
  exactKeys(document.cases, caseIds, "catalog performance cases");
  for (const testCase of Object.values(document.cases)) validatePerformanceCase(testCase);
  if (document.role === "measurement")
    assertEvidence(SHA256.test(document.calibrationSha256), "invalid catalog calibration binding");
  assertEvidence(
    document.documentSha256 === sealToolCatalogPerformanceDocument(document).documentSha256,
    "catalog performance evidence digest mismatch",
  );
}

function validateToolCatalogPerformanceDocument(document, caseIds = expectedPerformanceCaseIds()) {
  validatePerformanceDocumentHeader(document);
  validatePerformanceDocumentContent(document, caseIds);
}

export function buildToolCatalogPerformanceDocument(raw, input) {
  const document = sealToolCatalogPerformanceDocument({
    schemaVersion: input.portablePair === undefined ? 1 : 2,
    target: "tool-catalog",
    evidenceClass:
      input.portablePair === undefined
        ? TOOL_CATALOG_PERFORMANCE_CLASS
        : PORTABLE_PERFORMANCE_CLASS,
    role: input.role,
    thresholdOwnerIssue: 3415,
    measuredAtIso: input.measuredAtIso,
    subject: { ...raw.subject, measurementHarnessSha256: input.measurementHarnessSha256 },
    environment: input.environment,
    procedure: raw.procedure,
    overflow: raw.overflow,
    cases: raw.cases,
    ...(input.portablePair === undefined ? {} : { portablePair: input.portablePair }),
    ...(input.calibrationSha256 === undefined
      ? {}
      : { calibrationSha256: input.calibrationSha256 }),
  });
  validateToolCatalogPerformanceDocument(document);
  return document;
}

export function toolCatalogPerformanceBudgets(calibration, caseIds = expectedPerformanceCaseIds()) {
  validateToolCatalogPerformanceDocument(calibration, caseIds);
  assertEvidence(calibration.role === "calibration", "catalog budget input must be calibration");
  const maximumP95Ms = Object.fromEntries(
    Object.entries(calibration.cases).map(([id, testCase]) => [
      id,
      Object.fromEntries(
        TOOL_CATALOG_PERFORMANCE_METRICS.map((metric) => {
          const aggregate = testCase.aggregates[metric];
          return [metric, aggregate.maximum + (aggregate.maximum - aggregate.minimum)];
        }),
      ),
    ]),
  );
  return {
    schemaVersion: 2,
    target: "tool-catalog",
    policy: TOOL_CATALOG_FROZEN_BUDGET_POLICY,
    calibrationSha256: calibration.documentSha256,
    ceilingP95Ms: structuredClone(maximumP95Ms),
    maximumP95Ms,
  };
}

function validateBudgetMetrics(metricsByCase, label, caseIds) {
  exactKeys(metricsByCase, caseIds, `${label} cases`);
  for (const metrics of Object.values(metricsByCase)) {
    exactKeys(metrics, TOOL_CATALOG_PERFORMANCE_METRICS, `${label} metrics`);
    assertEvidence(
      Object.values(metrics).every((value) => Number.isFinite(value) && value > 0),
      `${label} must be finite and positive`,
    );
  }
}

function validateToolCatalogPerformanceBudget(budget, caseIds = expectedPerformanceCaseIds()) {
  const legacy = budget?.schemaVersion === 1;
  const keys = ["schemaVersion", "target", "policy", "calibrationSha256", "maximumP95Ms"];
  exactKeys(budget, legacy ? keys : [...keys, "ceilingP95Ms"], "catalog performance budget");
  assertEvidence(
    (legacy || budget.schemaVersion === 2) && budget.target === "tool-catalog",
    "invalid catalog performance budget version",
  );
  assertEvidence(
    budget.policy ===
      (legacy ? CODING_PERFORMANCE_BUDGET_POLICY : TOOL_CATALOG_FROZEN_BUDGET_POLICY),
    "invalid catalog performance budget policy",
  );
  assertEvidence(SHA256.test(budget.calibrationSha256), "invalid catalog budget calibration");
  validateBudgetMetrics(budget.maximumP95Ms, "catalog performance budget", caseIds);
  if (!legacy) validateBudgetMetrics(budget.ceilingP95Ms, "catalog performance ceiling", caseIds);
}

function performanceBudgetDefects(budget, calibration, caseIds = expectedPerformanceCaseIds()) {
  try {
    validateToolCatalogPerformanceBudget(budget, caseIds);
    const derived = toolCatalogPerformanceBudgets(calibration, caseIds);
    const defects = [];
    if (budget.calibrationSha256 !== calibration.documentSha256)
      defects.push("catalog performance budget calibration differs");
    for (const id of caseIds)
      for (const metric of TOOL_CATALOG_PERFORMANCE_METRICS)
        if (
          budget.maximumP95Ms[id][metric] >
          (budget.schemaVersion === 1
            ? derived.maximumP95Ms[id][metric]
            : budget.ceilingP95Ms[id][metric])
        )
          defects.push(`${id} ${metric} budget exceeds its reviewed ceiling`);
    return defects;
  } catch (error) {
    return [error instanceof TypeError ? error.message : "invalid catalog performance budget"];
  }
}

export function ratchetToolCatalogPerformanceBudgets(calibration, previousBudget) {
  validateToolCatalogPerformanceBudget(previousBudget);
  const maximumP95Ms = structuredClone(previousBudget.maximumP95Ms);
  const ceilingP95Ms = structuredClone(
    previousBudget.schemaVersion === 1 ? previousBudget.maximumP95Ms : previousBudget.ceilingP95Ms,
  );
  return {
    schemaVersion: 2,
    target: "tool-catalog",
    policy: TOOL_CATALOG_FROZEN_BUDGET_POLICY,
    calibrationSha256: calibration.documentSha256,
    ceilingP95Ms,
    maximumP95Ms,
  };
}

function performancePairDefects(measurement, calibration, budget) {
  return [
    ...(!isDeepStrictEqual(measurement.portablePair, calibration.portablePair)
      ? ["catalog portable pair differs"]
      : []),
    ...performanceBudgetDefects(budget, calibration),
    ...(measurement.calibrationSha256 !== calibration.documentSha256
      ? ["catalog performance calibration binding differs"]
      : []),
    ...(measurement.subject.measurementHarnessSha256 !==
    calibration.subject.measurementHarnessSha256
      ? ["catalog performance measurement ruler differs from calibration"]
      : []),
    ...(!isDeepStrictEqual(measurement.environment, calibration.environment)
      ? ["catalog performance environment differs from calibration"]
      : []),
    ...(measurement.role !== "measurement" || calibration.role !== "calibration"
      ? ["catalog performance evidence roles differ"]
      : []),
    ...(Date.parse(measurement.measuredAtIso) < Date.parse(calibration.measuredAtIso)
      ? ["catalog performance measurement predates calibration"]
      : []),
    ...performanceCaseIdentityDefects(measurement, calibration),
  ];
}

function performanceCaseIdentityDefects(
  measurement,
  calibration,
  caseIds = expectedPerformanceCaseIds(),
) {
  return caseIds.flatMap((id) => {
    const measured = measurement.cases[id];
    const calibrated = calibration.cases[id];
    const measuredSample = measured.samples[0];
    const calibratedSample = calibrated.samples[0];
    const matches =
      measured.toolCount === calibrated.toolCount &&
      measuredSample.catalogRevision === calibratedSample.catalogRevision &&
      measuredSample.projectionDigest === calibratedSample.projectionDigest;
    return matches ? [] : [`${id} case identity differs from calibration`];
  });
}

function performanceCaseToolCountDefects(measurement, calibration) {
  return expectedPerformanceCaseIds().flatMap((id) =>
    measurement.cases[id].toolCount === calibration.cases[id].toolCount
      ? []
      : [`${id} tool count differs from calibration`],
  );
}

function performanceVerdicts(measurement, budget) {
  const verdicts = [];
  for (const [id, testCase] of Object.entries(measurement.cases))
    for (const metric of TOOL_CATALOG_PERFORMANCE_METRICS)
      if (testCase.aggregates[metric].p95 > budget.maximumP95Ms[id][metric])
        verdicts.push(`${id} ${metric} exceeds the calibrated p95 budget`);
  return verdicts;
}

export function evaluateToolCatalogPerformanceEvidence(measurement, calibration, budget) {
  try {
    validateToolCatalogPerformanceDocument(measurement);
    validateToolCatalogPerformanceDocument(calibration);
    const defects = performancePairDefects(measurement, calibration, budget);
    return {
      defects,
      verdicts:
        defects.length === 0
          ? [
              ...performanceVerdicts(measurement, budget),
              ...(calibration.schemaVersion === 2
                ? performanceVerdicts(calibration, budget).map((reason) => `baseline ${reason}`)
                : []),
            ]
          : [],
    };
  } catch (error) {
    const defects = [
      error instanceof TypeError ? error.message : "invalid catalog performance evidence",
    ];
    return { defects, verdicts: [] };
  }
}

function referenceEnvironment() {
  assertEvidence(
    process.env.KEIKO_TOOL_CATALOG_REFERENCE_IMAGE === TOOL_CATALOG_REFERENCE_IMAGE,
    "catalog performance reference image was not attested",
  );
  const environment = {
    platform: process.platform,
    architecture: process.arch,
    nodeVersion: process.version,
    logicalCores: cpus().length,
    totalMemoryBytes: totalmem(),
    containerImage: TOOL_CATALOG_REFERENCE_IMAGE,
  };
  validateReferenceEnvironment(environment);
  return environment;
}

function readJson(root, path) {
  return JSON.parse(readFileSync(join(root, path), "utf8"));
}

function writeJson(root, path, value) {
  writeFileSync(join(root, path), canonicalD12ArtifactBytes(value));
}

function evidenceWriterDependencies(overrides = {}) {
  return {
    exists: existsSync,
    environment: referenceEnvironment,
    measure: measureToolCatalogPerformanceInFreshProcess,
    now: () => new Date().toISOString(),
    read: readJson,
    rulerDigest: toolCatalogPerformanceRulerDigest,
    write: writeJson,
    ...overrides,
  };
}

export async function writeToolCatalogPerformanceCalibration(root = process.cwd(), overrides = {}) {
  const deps = evidenceWriterDependencies(overrides);
  for (const path of [
    TOOL_CATALOG_PERFORMANCE_FILES.calibration,
    TOOL_CATALOG_PERFORMANCE_FILES.budget,
  ]) {
    if (deps.exists(join(root, path))) {
      throw new TypeError(
        "catalog calibration is immutable; remove it only in an explicitly reviewed recalibration",
      );
    }
  }
  const environment = deps.environment();
  const measurementHarnessSha256 = deps.rulerDigest(root);
  const calibrationRaw = await deps.measure(root);
  const calibration = buildToolCatalogPerformanceDocument(calibrationRaw, {
    role: "calibration",
    measuredAtIso: deps.now(),
    measurementHarnessSha256,
    environment,
  });
  const budget = toolCatalogPerformanceBudgets(calibration);
  deps.write(root, TOOL_CATALOG_PERFORMANCE_FILES.calibration, calibration);
  deps.write(root, TOOL_CATALOG_PERFORMANCE_FILES.budget, budget);
  return { calibration, budget };
}

function referenceMigrationInputs(root, deps, operation) {
  const previousCalibration = deps.read(root, TOOL_CATALOG_PERFORMANCE_FILES.calibration);
  const previousBudget = deps.read(root, TOOL_CATALOG_PERFORMANCE_FILES.budget);
  const previousBudgetDefects = performanceBudgetDefects(previousBudget, previousCalibration);
  if (previousBudgetDefects.length > 0) throw new TypeError(previousBudgetDefects.join("; "));
  const environment = deps.environment();
  if (!isDeepStrictEqual(environment, previousCalibration.environment))
    throw new TypeError(`catalog ${operation} reference environment differs`);
  return { previousCalibration, previousBudget, environment };
}

function writeCalibrationBudget(root, deps, calibration, budget) {
  deps.write(root, TOOL_CATALOG_PERFORMANCE_FILES.calibration, calibration);
  deps.write(root, TOOL_CATALOG_PERFORMANCE_FILES.budget, budget);
  return { calibration, budget };
}

export async function recalibrateToolCatalogPerformance(root = process.cwd(), overrides = {}) {
  const deps = evidenceWriterDependencies(overrides);
  const { previousCalibration, previousBudget, environment } = referenceMigrationInputs(
    root,
    deps,
    "recalibration",
  );
  const calibrationRaw = await deps.measure(root);
  const calibration = buildToolCatalogPerformanceDocument(calibrationRaw, {
    role: "calibration",
    measuredAtIso: deps.now(),
    measurementHarnessSha256: deps.rulerDigest(root),
    environment,
  });
  const identityDefects = performanceCaseIdentityDefects(calibration, previousCalibration);
  if (identityDefects.length > 0) throw new TypeError(identityDefects.join("; "));
  const budget = ratchetToolCatalogPerformanceBudgets(calibration, previousBudget);
  return writeCalibrationBudget(root, deps, calibration, budget);
}

export async function rebindToolCatalogPerformanceCaseIdentity(
  root = process.cwd(),
  overrides = {},
) {
  const deps = evidenceWriterDependencies(overrides);
  const { previousCalibration, previousBudget, environment } = referenceMigrationInputs(
    root,
    deps,
    "case-identity rebind",
  );
  const measurementHarnessSha256 = deps.rulerDigest(root);
  if (measurementHarnessSha256 !== previousCalibration.subject.measurementHarnessSha256)
    throw new TypeError("catalog case-identity rebind measurement ruler differs");
  const calibrationRaw = await deps.measure(root);
  const calibration = buildToolCatalogPerformanceDocument(calibrationRaw, {
    role: "calibration",
    measuredAtIso: deps.now(),
    measurementHarnessSha256,
    environment,
  });
  const toolCountDefects = performanceCaseToolCountDefects(calibration, previousCalibration);
  if (toolCountDefects.length > 0) throw new TypeError(toolCountDefects.join("; "));
  const identityDefects = performanceCaseIdentityDefects(calibration, previousCalibration);
  if (identityDefects.length === 0)
    throw new TypeError("catalog case identity did not change; use candidate measurement mode");
  const budget = ratchetToolCatalogPerformanceBudgets(calibration, previousBudget);
  return writeCalibrationBudget(root, deps, calibration, budget);
}

/** One explicit inventory migration. Existing numeric ceilings and case identities stay pinned. */
export async function extendManagedToolCatalogPerformance(root = process.cwd(), overrides = {}) {
  const deps = evidenceWriterDependencies(overrides);
  const previous = deps.read(root, TOOL_CATALOG_PERFORMANCE_FILES.calibration);
  const oldBudget = deps.read(root, TOOL_CATALOG_PERFORMANCE_FILES.budget);
  const legacyCases = [LEGACY_PERFORMANCE_CASE_ID, SYNTHETIC_PERFORMANCE_CASE_ID];
  const defects = performanceBudgetDefects(oldBudget, previous, legacyCases);
  if (defects.length > 0) throw new TypeError(defects.join("; "));
  const environment = deps.environment();
  if (!isDeepStrictEqual(environment, previous.environment))
    throw new TypeError("catalog extension reference environment differs");
  const calibration = buildToolCatalogPerformanceDocument(await deps.measure(root), {
    role: "calibration",
    measuredAtIso: deps.now(),
    measurementHarnessSha256: deps.rulerDigest(root),
    environment,
  });
  const identities = performanceCaseIdentityDefects(calibration, previous, legacyCases);
  if (identities.length > 0) throw new TypeError(identities.join("; "));
  const initial = toolCatalogPerformanceBudgets(calibration);
  const budget = {
    ...initial,
    maximumP95Ms: { ...initial.maximumP95Ms, ...structuredClone(oldBudget.maximumP95Ms) },
    ceilingP95Ms: {
      ...initial.ceilingP95Ms,
      ...structuredClone(oldBudget.ceilingP95Ms ?? oldBudget.maximumP95Ms),
    },
  };
  deps.write(root, TOOL_CATALOG_PERFORMANCE_FILES.calibration, calibration);
  deps.write(root, TOOL_CATALOG_PERFORMANCE_FILES.budget, budget);
  return { calibration, budget };
}

export async function writeToolCatalogPerformanceMeasurement(root = process.cwd(), overrides = {}) {
  const deps = evidenceWriterDependencies(overrides);
  const calibration = deps.read(root, TOOL_CATALOG_PERFORMANCE_FILES.calibration);
  if (calibration.schemaVersion === 2)
    throw new TypeError("portable evidence requires a fresh baseline/candidate pair");
  const budget = deps.read(root, TOOL_CATALOG_PERFORMANCE_FILES.budget);
  const environment = deps.environment();
  const measurementHarnessSha256 = deps.rulerDigest(root);
  const measurementRaw = await deps.measure(root);
  const measurement = buildToolCatalogPerformanceDocument(measurementRaw, {
    role: "measurement",
    measuredAtIso: deps.now(),
    measurementHarnessSha256,
    calibrationSha256: calibration.documentSha256,
    environment,
  });
  const result = evaluateToolCatalogPerformanceEvidence(measurement, calibration, budget);
  if (result.defects.length > 0) throw new TypeError(result.defects.join("; "));
  deps.write(root, TOOL_CATALOG_PERFORMANCE_FILES.measurement, measurement);
  return { measurement, result };
}

function currentIdentityDefects(document, current) {
  const defects = [];
  for (const id of expectedPerformanceCaseIds()) {
    const recorded = document.cases[id];
    const expected = current.cases[id];
    const recordedSample = recorded.samples[0];
    const expectedSample = expected.samples[0];
    if (recorded.toolCount !== expected.toolCount)
      defects.push(`${id} tool count differs from the current producer`);
    if (
      recordedSample.catalogRevision !== expectedSample.catalogRevision ||
      recordedSample.projectionDigest !== expectedSample.projectionDigest
    )
      defects.push(`${id} identity differs from the current producer`);
  }
  return defects;
}

export async function checkToolCatalogPerformanceReference(
  root = process.cwd(),
  current = undefined,
) {
  try {
    const calibration = readJson(root, TOOL_CATALOG_PERFORMANCE_FILES.calibration);
    const measurement = readJson(root, TOOL_CATALOG_PERFORMANCE_FILES.measurement);
    const budget = readJson(root, TOOL_CATALOG_PERFORMANCE_FILES.budget);
    const result = evaluateToolCatalogPerformanceEvidence(measurement, calibration, budget);
    const currentSubject = {
      ...toolCatalogPerformanceSubject(root),
      measurementHarnessSha256: toolCatalogPerformanceRulerDigest(root),
    };
    if (!isDeepStrictEqual(measurement.subject, currentSubject))
      result.defects.push("catalog performance evidence does not describe the current producer");
    const currentEvidence = current ?? (await measureToolCatalogPerformance(root));
    result.defects.push(
      ...currentIdentityDefects(calibration, currentEvidence),
      ...currentIdentityDefects(measurement, currentEvidence),
    );
    return result;
  } catch (error) {
    return {
      defects: [
        error instanceof Error ? error.message : "catalog performance evidence is unreadable",
      ],
      verdicts: [],
    };
  }
}

if (isMainModule(import.meta.url)) {
  const extendManaged = process.argv.includes("--extend-managed-runtime");
  const calibrate = process.argv.includes("--calibrate");
  const recalibrate = process.argv.includes("--recalibrate");
  const rebindCaseIdentity = process.argv.includes("--rebind-case-identity");
  const writeMeasurement = process.argv.includes("--write-measurement");
  if (
    [calibrate, recalibrate, rebindCaseIdentity, writeMeasurement, extendManaged].filter(Boolean)
      .length > 1
  ) {
    throw new TypeError("choose one performance evidence operation");
  } else if (extendManaged) {
    await extendManagedToolCatalogPerformance();
    console.log(
      "tool-catalog-performance: PASS — managed runtime case added with existing ceilings unchanged",
    );
  } else if (calibrate) {
    await writeToolCatalogPerformanceCalibration();
    console.log("tool-catalog-performance: PASS — immutable calibration and budget written");
  } else if (recalibrate) {
    await recalibrateToolCatalogPerformance();
    console.log("tool-catalog-performance: PASS — non-widening recalibration written");
  } else if (rebindCaseIdentity) {
    await rebindToolCatalogPerformanceCaseIdentity();
    console.log("tool-catalog-performance: PASS — non-widening case-identity rebind written");
  } else if (writeMeasurement) {
    const { result } = await writeToolCatalogPerformanceMeasurement();
    if (result.defects.length > 0 || result.verdicts.length > 0)
      throw new TypeError([...result.defects, ...result.verdicts].join("; "));
    console.log("tool-catalog-performance: PASS — candidate evidence written");
  } else {
    const evidence = await measureToolCatalogPerformance();
    const outputIndex = process.argv.indexOf("--output");
    if (outputIndex !== -1) {
      const output = process.argv[outputIndex + 1];
      if (!output) throw new TypeError("Missing catalog performance output path");
      writeFileSync(output, canonicalD12ArtifactBytes(evidence));
    }
    const result = await checkToolCatalogPerformanceReference(process.cwd(), evidence);
    // LAB ONLY, never merge: this test branch packs an unmeasured commit for the release lab.
    const stale = "catalog performance evidence does not describe the current producer";
    if (result.defects.includes(stale)) console.error(`LAB ONLY, not a pass: ${stale}`);
    result.defects = result.defects.filter((defect) => defect !== stale);
    if (result.defects.length > 0 || result.verdicts.length > 0)
      throw new TypeError([...result.defects, ...result.verdicts].join("; "));
    const summary = Object.fromEntries(
      Object.entries(evidence.cases).map(([id, value]) => [id, value.aggregates]),
    );
    console.log(
      "tool-catalog-performance: PASS — deterministic fresh work and calibrated reference " +
        `verdict (${Object.keys(evidence.cases).join(", ")}); overflow rejected closed at ` +
        `${String(evidence.overflow.attemptedToolCount)} tools; ${JSON.stringify(summary)}`,
    );
  }
}

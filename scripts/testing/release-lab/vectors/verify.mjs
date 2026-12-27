import { join } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { isLabEntryPoint } from "../entry-point.mjs";
import { check, mustReject } from "../desktop/proof.mjs";
import {
  header,
  installed,
  recordReceipt,
  requireFreshReceipt,
  repo,
  requireUnchangedInstallations,
} from "../qualification/installed.mjs";
import { assertSearch, assertEviction, assertRss, corpus, nearest, partition } from "./corpus.mjs";

async function openRuntime(artifact) {
  const folder = join(
    artifact.installDir,
    "node_modules/@oscharko-dev/keiko/node_modules/@oscharko-dev/keiko-local-knowledge/dist/retrieval",
  );
  const service = await import(pathToFileURL(join(folder, "usearch-ann-index.js")).href);
  const manifest = await import(pathToFileURL(join(folder, "usearch-runtime-manifest.js")).href);
  const target = manifest.usearchRuntimeTargetKey(process.platform, process.arch);
  check(target, "unsupported-target");
  const profile = service.USEARCH_ANN_PROFILE;
  check(
    profile.exactScanThreshold === 20000 &&
      profile.connectivity === 32 &&
      profile.expansionAdd === 256 &&
      profile.expansionSearch === 768,
    "vector-profile",
  );
  const binaryPath = join(repo, ".usearch", profile.version, target, "usearch.node");
  return {
    profile,
    search: (request) => service.searchUsearchAnnIndex({ ...request, binaryPath }),
    clear: service.clearUsearchAnnCacheForGroup,
  };
}

async function exactBoundary(runtime, rows) {
  const entries = corpus(rows, 32);
  const loads = { value: 0 };
  const part = partition("exact-" + String(rows), entries, loads);
  const queryVector = entries.at(-1).vector;
  const request = { partition: part, queryVector, candidateLimit: 8 };
  try {
    const expected = nearest(entries, queryVector, request.candidateLimit);
    const observed = await runtime.search(request);
    assertSearch(observed, expected, "exact");
    await mustReject("vector-mode", () =>
      assertSearch({ ...observed, mode: "ann" }, expected, "exact"),
    );
    const maxIndexBytes = observed.estimatedIndexBytes;
    assertSearch(await runtime.search({ ...request, maxIndexBytes }), expected, "exact");
    const denied = await runtime.search({ ...request, maxIndexBytes: maxIndexBytes - 1 });
    check(
      !denied.ok && denied.reason === "index-bytes-over-bound" && loads.value === 1,
      "vector-tight-budget",
    );
    return { rows, mode: observed.mode, estimatedBytes: maxIndexBytes };
  } finally {
    runtime.clear(part.cacheGroupKey);
  }
}

async function oversized(runtime, request) {
  let loaded = false;
  const partition = {
    ...request.partition,
    cacheKey: "oversize",
    rowCount: 100000,
    loadEntries: () => {
      loaded = true;
      return [];
    },
  };
  const refused = await runtime.search({
    ...request,
    partition,
    maxIndexBytes: Number.MAX_SAFE_INTEGER,
  });
  check(!refused.ok && refused.reason === "index-bytes-over-bound" && !loaded, "vector-oversize");
}

async function parallelQueries(runtime, request, entries) {
  // Use unmodified native search. Concurrent calls enter the same worker's query queue.
  const probes = [0, 1255, 7001, 12500, 19999, 20000].map((index) => entries[index].vector);
  const references = probes.map((query) => nearest(entries, query, request.candidateLimit));
  const results = await Promise.all(
    probes.map((queryVector) => runtime.search({ ...request, queryVector })),
  );
  for (const [index, result] of results.entries()) assertSearch(result, references[index], "ann");
  await mustReject("vector-recall", () => assertSearch(results[0], references[1], "ann"));
  await mustReject("vector-mode", () =>
    assertSearch({ ...results[0], mode: "exact" }, references[0], "ann"),
  );
  return results;
}

async function pressure(runtime) {
  const entries = corpus(20001, 704);
  const queryVector = entries[10].vector;
  const reference = nearest(entries, queryVector, 1);
  const first = { value: 0 };
  const second = { value: 0 };
  const a = { partition: partition("knowledge", entries, first), queryVector, candidateLimit: 1 };
  const repoEntries = entries.map(({ id, vector }) => ({ id: "repo-" + id, vector }));
  const repoReference = nearest(repoEntries, queryVector, 1);
  const b = { partition: partition("repo", repoEntries, second), queryVector, candidateLimit: 1 };
  try {
    await oversized(runtime, a);
    const results = await parallelQueries(runtime, a, entries);
    const start = results[0];
    const cold = first.value;
    const peer = await runtime.search(b);
    assertSearch(peer, repoReference, "ann");
    assertSearch(await runtime.search(b), repoReference, "ann");
    const other = second.value;
    assertSearch(await runtime.search(a), reference, "ann");
    const bytes = [start.estimatedIndexBytes, peer.estimatedIndexBytes];
    assertEviction(...bytes, [cold, other, first.value]);
    await mustReject("vector-eviction", () => assertEviction(...bytes, [cold, other, cold]));
    return {
      rows: entries.length,
      mode: start.mode,
      queries: results.length,
      estimatedBytes: start.estimatedIndexBytes,
      loads: [first.value, second.value],
    };
  } finally {
    runtime.clear(a.partition.cacheGroupKey);
    runtime.clear(b.partition.cacheGroupKey);
  }
}

async function verify({ artifact, subject }) {
  const version = header("installed-vector-service", "release-lab-installed-vector-service");
  const runtime = await openRuntime(artifact);
  const baseline = process.memoryUsage.rss();
  const observations = [];
  for (const rows of [19999, 20000]) observations.push(await exactBoundary(runtime, rows));
  observations.push(await pressure(runtime));
  const peakDeltaBytes = process.resourceUsage().maxRSS * 1024 - baseline;
  assertRss(peakDeltaBytes);
  await mustReject("vector-process-memory", () => assertRss(512 * 1024 * 1024 + 1));
  return {
    ...version,
    id: "LAB-0036",
    profile: runtime.profile,
    subject,
    observations,
    peakDeltaBytes,
    negativeControl: "passed",
    passed: true,
  };
}

export async function main(args) {
  const { values, tokens } = parseArgs({
    args,
    options: { artifact: { type: "string" }, out: { type: "string" } },
    tokens: true,
  });
  check(tokens.length === 2 && values.artifact && values.out, "vector-inputs");
  requireFreshReceipt(values.out);
  const candidate = installed(values.artifact);
  const result = await verify(candidate);
  requireUnchangedInstallations(candidate);
  recordReceipt(values.out, result);
}

if (isLabEntryPoint(import.meta.url)) {
  try {
    await main(process.argv.slice(2));
    process.stdout.write("PASS installed vector service\n");
  } catch (error) {
    const code =
      error instanceof Error && /^(?:vector-[a-z-]+|unsupported-target)$/u.test(error.message)
        ? " " + error.message
        : "";
    process.stderr.write("FAIL installed vector service" + code + "\n");
    process.exitCode = 1;
  }
}

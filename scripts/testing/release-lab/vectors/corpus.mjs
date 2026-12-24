import { check } from "../desktop/proof.mjs";

// A fixed dense corpus. Generate the same entries on both hosts without sharing graph state.
function source(seed) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2147483648 - 1;
  };
}

export function corpus(rows, dimensions) {
  const next = source(4857);
  const values = new Float32Array(rows * dimensions);
  const entries = [];
  for (let index = 0; index < rows; index++) {
    const vector = values.subarray(index * dimensions, (index + 1) * dimensions);
    let length = 0;
    for (let k = 0; k < dimensions; k++) {
      const value = next();
      vector[k] = value;
      length += value * value;
    }
    const divisor = Math.sqrt(length);
    for (let k = 0; k < dimensions; k++) vector[k] /= divisor;
    entries.push({ id: String(index).padStart(6, "0"), vector });
  }
  return entries;
}

function similarity(a, b) {
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let k = 0; k < a.length; k++) {
    dot += a[k] * b[k];
    aa += a[k] * a[k];
    bb += b[k] * b[k];
  }
  return dot / (Math.sqrt(aa) * Math.sqrt(bb));
}

export function nearest(entries, queryVector, limit) {
  const ordered = entries.map(({ vector, id }) => ({ id, score: similarity(vector, queryVector) }));
  return ordered.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit);
}

export function partition(cacheKey, entries, loadCount) {
  const identity = {
    provider: "release-lab",
    modelId: "deterministic",
    vectorDimensions: entries[0].vector.length,
    vectorMetric: "cosine",
    normalization: "l2",
    instructionVersion: "v1",
    embeddingSpaceFingerprint: "dense-v1",
  };
  return {
    cacheKey,
    cacheGroupKey: cacheKey,
    revision: "initial",
    identity,
    rowCount: entries.length,
    loadEntries: () => {
      loadCount.value++;
      return entries;
    },
  };
}

const budget = 256 * 1024 * 1024;
export function assertSearch(actual, reference, mode) {
  check(actual.ok === true, `vector-search-${actual.reason ?? "refused"}`);
  check(actual.mode === mode, "vector-mode");
  check(
    Number.isSafeInteger(actual.estimatedIndexBytes) &&
      actual.estimatedIndexBytes > 0 &&
      actual.estimatedIndexBytes <= budget,
    "vector-index-size",
  );
  const matches = actual.candidates.filter(
    (row, i) =>
      row.id === reference[i]?.id &&
      Number.isFinite(row.score) &&
      Math.abs(row.score - reference[i].score) < 1e-6,
  );
  check(
    reference.length > 0 &&
      actual.candidates.length === reference.length &&
      matches.length === reference.length,
    "vector-recall",
  );
}

export function assertEviction(first, second, loads) {
  check(first <= budget && second <= budget && first + second > budget, "vector-no-pressure");
  check(
    loads.length === 3 && loads[0] === 1 && loads[1] === 1 && loads[2] === 2,
    "vector-eviction",
  );
}

export function assertRss(deltaBytes) {
  check(
    Number.isSafeInteger(deltaBytes) && deltaBytes >= 0 && deltaBytes <= 512 * 1024 * 1024,
    "vector-process-memory",
  );
}

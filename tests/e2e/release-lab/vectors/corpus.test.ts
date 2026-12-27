import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  assertEviction,
  assertRss,
  assertSearch,
  corpus,
  nearest,
} from "../../../../scripts/testing/release-lab/vectors/corpus.mjs";
import { main as installedVectorCommand } from "../../../../scripts/testing/release-lab/vectors/verify.mjs";

const mib = 1024 * 1024;

it("LAB-0036 refuses to qualify without both an installed artifact and a receipt destination", async () => {
  await expect(installedVectorCommand([])).rejects.toThrow("vector-inputs");
});

it("LAB-0036 refuses an occupied receipt destination before it opens the artifact", async () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-occupied-vector-receipt-"));
  const out = join(root, "receipt.json");
  try {
    writeFileSync(out, "{}");
    const args = ["--artifact", join(root, "missing.json"), "--out", out];
    await expect(installedVectorCommand(args)).rejects.toThrow("receipt destination unavailable");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("LAB-0036 checks identity and finite cosine ranking independently of the installed index", () => {
  const values = [
    { id: "orthogonal", vector: Float32Array.of(0, 3) },
    { id: "opposed", vector: Float32Array.of(-2, 0) },
    { id: "matching", vector: Float32Array.of(4, 0) },
  ];
  const reference = nearest(values, Float32Array.of(1, 0), 3);
  expect(reference).toEqual([
    { id: "matching", score: 1 },
    { id: "orthogonal", score: 0 },
    { id: "opposed", score: -1 },
  ]);
  const result = { ok: true, mode: "exact", estimatedIndexBytes: mib, candidates: reference };
  assertSearch(result, reference, "exact");
  for (const score of [Number.NaN, Number.POSITIVE_INFINITY, 0.9]) {
    expect(() => {
      const candidates = reference.map((row) => ({ ...row, score }));
      assertSearch({ ...result, candidates }, reference, "exact");
    }).toThrow("vector-recall");
  }
  expect(() => {
    assertSearch({ ...result, candidates: [...reference].reverse() }, reference, "exact");
  }).toThrow("vector-recall");
  expect(() => {
    assertSearch({ ...result, mode: "ann" }, reference, "exact");
  }).toThrow("vector-mode");
  expect(() => {
    assertSearch({ ...result, ok: false, reason: "runtime-unavailable" }, reference, "exact");
  }).toThrow("vector-search-runtime-unavailable");
});

it("LAB-0036 produces the same nonzero vectors across hosts", () => {
  const first = corpus(4, 16);
  const second = corpus(4, 16);
  expect(first).toEqual(second);
  expect(new Set(first.map((row) => row.id)).size).toBe(4);
  for (const { vector, id } of first) {
    const matches = nearest(first, vector, 1);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.id).toBe(id);
    expect(matches[0]?.score).toBeCloseTo(1, 6);
  }
});

it("LAB-0036 fails when both indexes could fit or the evicted index stays warm", () => {
  assertEviction(136 * mib, 132 * mib, [1, 1, 2]);
  expect(() => {
    assertEviction(128 * mib, 128 * mib, [1, 1, 2]);
  }).toThrow("vector-no-pressure");
  expect(() => {
    assertEviction(136 * mib, 132 * mib, [1, 1, 1]);
  }).toThrow("vector-eviction");
  assertRss(512 * mib);
  for (const bytes of [-1, Number.NaN, 512 * mib + 1]) {
    expect(() => {
      assertRss(bytes);
    }).toThrow("vector-process-memory");
  }
});

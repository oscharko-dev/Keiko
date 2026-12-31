import { getPriority } from "node:os";
import { afterEach, expect, it, vi } from "vitest";

import { requireNormalPriority } from "../lib/measurement-host.mjs";
import { measureCodingRuntimeSample } from "../coding-runtime-performance-harness.mjs";
import { produceCodingPerformanceEvidence } from "../coding-runtime-performance-producer.mjs";
import {
  measureToolCatalogPerformance,
  measureToolCatalogPerformanceInFreshProcess,
  writeToolCatalogPerformanceMeasurement,
} from "../check-tool-catalog-performance.mjs";
import {
  regeneratePortableToolCatalogEvidence,
  measurePortableToolCatalogPair,
} from "../regenerate-tool-catalog-portable-evidence.mjs";
import { regenerateToolCatalogPerformanceEvidence } from "../regenerate-tool-catalog-perf-evidence.mjs";

vi.mock("node:os", { spy: true });
afterEach(() => vi.mocked(getPriority).mockReset());

it.each([1, -3, 19, NaN, undefined])("rejects priority %s", (nice) => {
  expect(() => requireNormalPriority(() => nice)).toThrow(/nice 0/u);
});

it("accepts normal priority", () => {
  expect(requireNormalPriority(() => 0)).toBe(0);
});

it("refuses shifted priority before setup, writes or sampling", async () => {
  vi.mocked(getPriority).mockReturnValue(5);
  const status = vi.fn();
  await expect(produceCodingPerformanceEvidence()).rejects.toThrow(/nice 0/u);
  await expect(measureCodingRuntimeSample()).rejects.toThrow(/nice 0/u);
  await expect(measureToolCatalogPerformance()).rejects.toThrow(/nice 0/u);
  await expect(measureToolCatalogPerformanceInFreshProcess()).rejects.toThrow(/nice 0/u);
  await expect(writeToolCatalogPerformanceMeasurement()).rejects.toThrow(/nice 0/u);
  await expect(measurePortableToolCatalogPair({})).rejects.toThrow(/nice 0/u);
  await expect(regeneratePortableToolCatalogEvidence({ baseline: "dev" })).rejects.toThrow(
    /nice 0/u,
  );
  expect(() => regenerateToolCatalogPerformanceEvidence({ status })).toThrow(/nice 0/u);
  expect(status).not.toHaveBeenCalled();
});

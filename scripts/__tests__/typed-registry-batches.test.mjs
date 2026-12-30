import { expect, it, vi } from "vitest";
import { generateTypedActivityLogRegistry } from "../generate-op-catalog.mjs";
import { withTypedRegistryFixture } from "./support/typed-registry-fixture.mjs";

// Count the checker lifetimes directly on a tiny graph, without depending on GC timing or RSS.
const scans = vi.hoisted(() => []);
vi.mock("typescript", async (importOriginal) => {
  const { default: ts } = await importOriginal();
  function createProgram(options) {
    const program = ts.createProgram(options);
    const checker = program.getTypeChecker();
    const resolve = checker.getResolvedSignature;
    const files = new Set();
    scans.push(files);
    checker.getResolvedSignature = (call, ...args) => {
      files.add(call.getSourceFile());
      return resolve(call, ...args);
    };
    return program;
  }
  return { default: { ...ts, createProgram } };
});

it("bounds signature resolution and checks indirect calls across the batch boundary", () => {
  const sources = Object.fromEntries(
    Array.from({ length: 520 }, (_, index) => [
      `packages/fixture/src/file-${String(index)}.ts`,
      "export const result = Math.abs(-1);",
    ]),
  );
  sources["packages/fixture/src/last.ts"] = [
    'import { send } from "./fixture.js";',
    "send({}, {}, {});",
    "const activityLogEvent: number = true;",
  ].join("\n");
  withTypedRegistryFixture(
    "fixture",
    'export { activityLogEvent as send } from "../../keiko-contracts/src/observability.js";',
    (root) => {
      const registry = generateTypedActivityLogRegistry(root, []);
      const visited = scans.flatMap((files) => [...files]);
      expect(scans.filter((files) => files.size > 0).length).toBeGreaterThan(1);
      expect(visited).toHaveLength(Object.keys(sources).length);
      expect(new Set(visited).size).toBe(visited.length);
      expect(registry.violations).toContainEqual(
        expect.objectContaining({
          code: "typescript-diagnostic",
          site: "packages/fixture/src/last.ts:3",
        }),
      );
      expect(registry.violations).toContainEqual(
        expect.objectContaining({
          code: "emission-unregistered",
          site: "packages/fixture/src/last.ts:2",
        }),
      );
    },
    sources,
  );
});

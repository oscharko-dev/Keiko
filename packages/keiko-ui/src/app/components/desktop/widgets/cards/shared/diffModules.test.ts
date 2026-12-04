import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The production bundle evaluates each module once, in import order. When two modules of the
// shared diff view import each other and one reads the other's constant while it is evaluated, the
// bundle throws before the constant exists and every window that shows a diff fails to open. The
// test runner evaluates modules differently and never shows that, so the rule is pinned on the
// import graph itself: no module of this folder reaches itself again through value imports.

const folder = dirname(fileURLToPath(import.meta.url));
const MODULE = /^(?!.*\.test\.tsx?$).+\.tsx?$/u;
// A value import or re-export of a sibling module; `import type` and `export type` vanish from the
// bundle and cannot form a cycle there.
const SIBLING = /^(?:import|export)\s+(?!type\s)[^;]*?\bfrom\s+"\.\/([^"/]+)";/gmu;

function siblingImports(file: string): readonly string[] {
  const source = readFileSync(join(folder, file), "utf8");
  return [...source.matchAll(SIBLING)].flatMap(([, name]) => (name === undefined ? [] : [name]));
}

function graph(): ReadonlyMap<string, readonly string[]> {
  const modules = readdirSync(folder).filter((file) => MODULE.test(file));
  const byName = new Map(modules.map((file) => [file.replace(/\.tsx?$/u, ""), file]));
  return new Map(
    modules.map((file) => [
      file,
      siblingImports(file).flatMap((name) => {
        const target = byName.get(name);
        return target === undefined ? [] : [target];
      }),
    ]),
  );
}

// The modules from which `start` is reached again, as one path, or `undefined`.
function cycleFrom(
  start: string,
  edges: ReadonlyMap<string, readonly string[]>,
): readonly string[] | undefined {
  const seen = new Set<string>();
  const walk = (file: string, path: readonly string[]): readonly string[] | undefined => {
    for (const next of edges.get(file) ?? []) {
      if (next === start) return [...path, next];
      if (seen.has(next)) continue;
      seen.add(next);
      const found = walk(next, [...path, next]);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return walk(start, [start]);
}

describe("shared diff modules", () => {
  it("finds the value imports between the modules of this folder", () => {
    // A positive control: the graph is not empty, so a broken pattern cannot pass vacuously.
    const edges = graph();
    expect(edges.get("diffView.tsx")).toContain("diffSplitView.tsx");
    expect(edges.get("diffSplitView.tsx")).toContain("diffLineContent.tsx");
  });

  it("import each other without a cycle", () => {
    const edges = graph();
    const cycles = [...edges.keys()].flatMap((file) => {
      const cycle = cycleFrom(file, edges);
      return cycle === undefined ? [] : [cycle.join(" -> ")];
    });
    expect(cycles).toEqual([]);
  });
});

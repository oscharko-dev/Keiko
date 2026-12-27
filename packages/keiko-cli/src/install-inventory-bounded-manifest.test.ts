// The manifest size limit holds on the file that is read, and the open cannot wait on a pipe.
import { constants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyInstallFolder } from "./install-inventory-classifier.js";
import { defaultInstallInventoryContext } from "./install-inventory.js";
import { layoutFor, targetForHost } from "./portable-shared.js";
import { readBoundedRegularFile } from "./small-state-file.js";

const recorded = vi.hoisted(() => ({ opened: [] as [string, unknown][], whole: [] as string[] }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>): number => {
      recorded.opened.push([String(args[0]), args[1]]);
      return actual.openSync(...args);
    },
    readFileSync: (
      ...args: Parameters<typeof actual.readFileSync>
    ): ReturnType<typeof actual.readFileSync> => {
      recorded.whole.push(String(args[0]));
      return actual.readFileSync(...args);
    },
  };
});

const roots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "keiko-bounded-manifest-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  recorded.opened.length = 0;
  recorded.whole.length = 0;
});

describe("bounded manifest reads", () => {
  it("reads up to the limit and refuses a larger file, opening without blocking", () => {
    const file = join(makeRoot(), "manifest.json");
    writeFileSync(file, "x".repeat(8), "utf8");

    expect(readBoundedRegularFile(file, 8)).toBe("x".repeat(8));
    expect(readBoundedRegularFile(file, 7)).toBeUndefined();

    // Windows has no O_NONBLOCK and no pipes in the file system.
    const nonBlocking = process.platform === "win32" ? 0 : constants.O_NONBLOCK;
    const [, flags] = recorded.opened[0] ?? [];
    expect(Number(flags) & nonBlocking).toBe(nonBlocking);
  });

  it("reads a portable setup manifest through the bounded reader", () => {
    const root = makeRoot();
    const target = targetForHost(process.platform, process.arch);
    if (target === undefined) throw new Error("no portable target for this host");
    const layout = layoutFor(target, join(root, "Keiko"));
    mkdirSync(dirname(layout.setupManifestPath), { recursive: true });
    writeFileSync(layout.setupManifestPath, "{}", "utf8");
    mkdirSync(layout.appRoot, { recursive: true });
    const scope = defaultInstallInventoryContext({ cwd: root, home: root, env: {}, argv: [] });
    recorded.whole.length = 0;

    classifyInstallFolder(layout.installRoot, scope);

    expect(recorded.opened.map(([path]) => path)).toContain(layout.setupManifestPath);
    expect(recorded.whole).not.toContain(layout.setupManifestPath);
  });
});

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  UI_INPUT_PATHS,
  uiInputDigest,
  uiInputFiles,
  uiOutputProblem,
  writeUiInputStamp,
} from "../lib/ui-output-freshness.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const roots = [];

function write(root, path, content) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function builtCheckout() {
  const root = mkdtempSync(join(tmpdir(), "keiko-ui-output-"));
  roots.push(root);
  write(root, "package-lock.json", "{}");
  write(root, "packages/keiko-ui/src/app/page.tsx", "export default 1;");
  write(root, "packages/keiko-editor/src/index.ts", "export const editor = 1;");
  write(root, "packages/keiko-ui/out/index.html", "<html></html>");
  writeUiInputStamp(root, uiInputDigest(root));
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("the static UI export is judged only when it was built from the present sources", () => {
  it("accepts the export of the present sources", () => {
    expect(uiOutputProblem(builtCheckout())).toBeUndefined();
  });

  it.each([
    ["a changed design token", "design-system/keiko-tokens.css"],
    ["a changed compiler setting", "tsconfig.base.json"],
    ["a changed page", "packages/keiko-ui/src/app/page.tsx"],
    ["a new component", "packages/keiko-ui/src/app/card.tsx"],
    ["a changed editor package", "packages/keiko-editor/src/index.ts"],
    ["changed dependencies", "package-lock.json"],
  ])("refuses the export after %s", (_change, path) => {
    const root = builtCheckout();
    write(root, path, "export default 2;");
    expect(uiOutputProblem(root)).toContain("npm run build:ui");
  });

  it("refuses an export that carries no stamp", () => {
    const root = builtCheckout();
    rmSync(join(root, "packages/keiko-ui/out/.ui-input.sha256"));
    expect(uiOutputProblem(root)).toContain("was not built from the present sources");
  });

  it("keeps the export when the Finder left its file in a source folder", () => {
    const root = builtCheckout();
    write(root, "packages/keiko-ui/src/app/.DS_Store", "Bud1");
    expect(uiOutputProblem(root)).toBeUndefined();
  });

  it("keeps the export when only a test changed", () => {
    const root = builtCheckout();
    write(root, "packages/keiko-ui/src/app/page.test.tsx", "it();");
    write(root, "packages/keiko-ui/src/app/__tests__/helper.ts", "export {};");
    expect(uiOutputProblem(root)).toBeUndefined();
  });

  it("leaves a missing export to the check that needs it", () => {
    const root = builtCheckout();
    rmSync(join(root, "packages/keiko-ui/out"), { recursive: true });
    expect(uiOutputProblem(root)).toBeUndefined();
  });

  it("refuses an old packaged copy when the export itself is gone", () => {
    const root = builtCheckout();
    rmSync(join(root, "packages/keiko-ui/out"), { recursive: true });
    write(root, "dist/ui/static/index.html", "<html></html>");
    expect(uiOutputProblem(root)).toContain("was not built from the present sources");
  });

  it("exits with the build command for an outdated export", () => {
    const script = join(repoRoot, "scripts/check-ui-output-fresh.mjs");
    const root = builtCheckout();
    expect(spawnSync(process.execPath, [script, root]).status).toBe(0);
    write(root, "packages/keiko-ui/src/app/page.tsx", "export default 2;");
    const refused = spawnSync(process.execPath, [script, root], { encoding: "utf8" });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("npm run build:ui");
  });

  it("names only inputs that exist", () => {
    for (const path of UI_INPUT_PATHS) expect(() => readPath(path), path).not.toThrow();
  });

  it("covers the workspace packages, the imported stylesheets and the compiler settings", () => {
    const covered = new Set(uiInputFiles(repoRoot));
    const read = (path) => readFileSync(join(repoRoot, path), "utf8");
    const manifest = JSON.parse(read("packages/keiko-ui/package.json"));
    for (const name of Object.keys(manifest.dependencies)) {
      if (!name.startsWith("@oscharko-dev/")) continue;
      expect(UI_INPUT_PATHS).toContain(`packages/${name.slice("@oscharko-dev/".length)}/src`);
    }
    const imports = [...covered]
      .filter((path) => path.startsWith("packages/keiko-ui/src/") && path.endsWith(".css"))
      .flatMap((path) =>
        [...read(path).matchAll(/@import\s+"(\.[^"]+)"/gu)].map(([, target]) =>
          posix.join(posix.dirname(path), target),
        ),
      );
    expect(imports.some((path) => path.startsWith("design-system/"))).toBe(true);
    // What lands in `dist` is generated by the build from the design system, whose files are covered.
    const generated = "packages/keiko-ui/dist/";
    expect(imports.filter((path) => !covered.has(path) && !path.startsWith(generated))).toEqual([]);
    expect(covered).toContain("design-system/product-token-bindings.json");
    for (const config of [...covered].filter((path) => /tsconfig[^/]*\.json$/u.test(path))) {
      const base = /"extends":\s*"([^"]+)"/u.exec(read(config))?.[1];
      if (base !== undefined) {
        expect(covered).toContain(posix.join(posix.dirname(config), base));
      }
    }
  });

  it("stamps the sources as they were before the dependencies are compiled, once the export is written", () => {
    const build = readFileSync(join(repoRoot, "scripts/build-ui.mjs"), "utf8");
    const order = [
      "const inputDigest = uiInputDigest(repoRoot)",
      "compileUiDependencies(repoRoot);",
      '"@oscharko-dev/keiko-ui"]',
      "await writeCspHashes();",
      "writeUiInputStamp(repoRoot, inputDigest)",
    ].map((text) => build.lastIndexOf(text));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect(order).toEqual(order.toSorted((left, right) => left - right));
  });

  it.each(["check:editor-bundle-size", "check:editor-release-evidence"])(
    "runs before %s",
    (script) => {
      const manifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
      expect(manifest.scripts[script]).toMatch(/^node scripts\/check-ui-output-fresh\.mjs && /u);
    },
  );
});

function readPath(path) {
  const result = spawnSync("git", ["ls-files", "--error-unmatch", "--", path], { cwd: repoRoot });
  if (result.status !== 0) throw new Error(`not tracked: ${path}`);
}

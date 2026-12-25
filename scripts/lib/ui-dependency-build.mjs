// The UI is built from the compiled packages it depends on. They are compiled before it, with the
// native compiler as every build here is (nothing to do when they are current), so that the export,
// and its stamp, cannot rest on an older `dist`.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { buildPackages } from "../build-packages.mjs";

const SCOPE = "@oscharko-dev/";

function projectsOf(root) {
  const manifest = JSON.parse(readFileSync(join(root, "packages/keiko-ui/package.json"), "utf8"));
  return Object.keys(manifest.dependencies)
    .filter((name) => name.startsWith(SCOPE))
    .map((name) => join("packages", name.slice(SCOPE.length), "tsconfig.json"));
}

/**
 * Compiles the UI's packages with the guard of the package build: the native compiler sometimes
 * leaves a file empty, and only a forced build writes it again. The guard reads every package's
 * output, so the second attempt builds them all.
 */
export function compileUiDependencies(root, run = spawnSync) {
  const compiler = join(root, "node_modules", "@typescript", "native", "bin", "tsc");
  let attempts = 0;
  buildPackages({
    root,
    runCompiler: () => {
      const projects = attempts++ > 0 ? ["tsconfig.packages.json", "--force"] : projectsOf(root);
      return run(process.execPath, [compiler, "-b", ...projects], {
        cwd: root,
        stdio: "inherit",
      });
    },
  });
}

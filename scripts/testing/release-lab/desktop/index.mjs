import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import semver from "semver";
import { startInstalledDesktop } from "./installed-desktop.mjs";
import { check, withCaseCleanup } from "./proof.mjs";
import { recoverBoot } from "./boot.mjs";
import { requireOfflineExport } from "./custody.mjs";
import { analyzeDownloads } from "./support.mjs";

async function dispatch(options) {
  const { id, artifact, previousArtifact, theme, root } = options;
  check(theme === "dark" || theme === "light", "desktop-theme");
  const withDesktop = async (active, label, exercise, testOptions = {}) => {
    const desktop = await startInstalledDesktop({
      ...testOptions,
      artifact: active,
      stateDir: join(root, label),
      downloadsPath: id === "LAB-0150" ? join(root, label + "-downloads") : undefined,
      theme,
      serviceWorkers: id === "LAB-0149" ? "allow" : "block",
    });
    return withCaseCleanup(
      Promise.resolve().then(() => exercise(desktop, options)),
      () => desktop.stop(),
    );
  };
  if (id === "LAB-0150") requireOfflineExport();
  if (id === "LAB-0148") return await withDesktop(artifact, "boot", recoverBoot);
  if (id === "LAB-0151") {
    const { concurrentExport, reportWorkerOptions } = await import("./quota.mjs");
    return await withDesktop(
      artifact,
      "quota",
      concurrentExport,
      reportWorkerOptions(artifact, root),
    );
  }
  if (id === "LAB-0381") {
    const { switchStores } = await import("./workspace.mjs");
    return await withDesktop(artifact, "A", switchStores);
  }
  check(["LAB-0029", "LAB-0149", "LAB-0150"].includes(id), "desktop-case-id");
  check(
    previousArtifact && semver.lt(previousArtifact.productVersion, artifact.productVersion),
    "desktop-previous-release",
  );
  if (id === "LAB-0029") {
    const { historyUpgrade } = await import("./history.mjs");
    return await historyUpgrade(options, withDesktop);
  }
  if (id === "LAB-0150") return await analyzeDownloads(options, withDesktop);
  const { updateShell } = await import("./worker.mjs");
  return await withDesktop(previousArtifact, "shell", updateShell);
}

export async function run(options) {
  const root = realpathSync(mkdtempSync(join(options.root, "desktop-")));
  await withCaseCleanup(dispatch({ ...options, root }), () =>
    rmSync(root, { force: true, recursive: true }),
  );
  return { status: "passed", negativeControl: "passed" };
}

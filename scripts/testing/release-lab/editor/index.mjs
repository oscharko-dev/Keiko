import { join } from "node:path";
import { startInstalledDesktop } from "../desktop/installed-desktop.mjs";
import { check, withCaseCleanup } from "../desktop/proof.mjs";

async function dispatch(options) {
  if (options.id === "LAB-0046") return (await import("./recovery.mjs")).recover(options);
  if (options.id === "LAB-0049") return (await import("./watch.mjs")).conflict(options);
  if (options.id === "LAB-0051") return (await import("./replace.mjs")).supersede(options);
  if (options.id === "LAB-0052") return (await import("./limits.mjs")).boundaries(options);
  throw new Error("editor-case");
}

export async function run({ id, artifact, theme, root }) {
  check(theme === "light" || theme === "dark", "editor-theme");
  const desktop = await startInstalledDesktop({ artifact, theme, stateDir: join(root, "state") });
  const errors = [];
  await withCaseCleanup(
    Promise.resolve().then(async () => {
      desktop.context.on("weberror", () => errors.push("page-error"));
      await dispatch({ id, root, theme, desktop, page: desktop.page });
      check(errors.length === 0, "editor-page-error");
    }),
    () => desktop.stop(),
  );
  return { status: "passed", negativeControl: "passed" };
}

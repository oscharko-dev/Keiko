// The weekly OpenCode release watch's question (.github/workflows/opencode-release-watch.yml):
// prints `current`, or `newer=<version>` when upstream published a release newer than the pin.
// It loads no built package, so the lane asks it before anything is installed or built; only a
// newer release then needs the detailed report (scripts/opencode-upgrade-report.mjs).
import { fileURLToPath } from "node:url";

import { watchAnswer } from "./lib/opencode-upstream.mjs";

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length > 2) throw new Error("usage: node scripts/opencode-release-watch.mjs");
    const deps = {
      fetchFn: globalThis.fetch,
      token: process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN,
    };
    process.stdout.write(`${await watchAnswer(deps)}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

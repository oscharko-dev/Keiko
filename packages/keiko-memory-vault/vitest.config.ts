import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const contractsMemorySubpath = fileURLToPath(
  new URL("../keiko-contracts/src/memory.ts", import.meta.url),
);

// node:sqlite is a Node 22 built-in surfaced behind `--experimental-sqlite`. Surfacing the flag
// on the per-package vitest runner matches the keiko-server/store pattern so the test runner does
// not depend on a parent process having set the flag.
export default defineConfig({
  resolve: {
    alias: {
      "@oscharko-dev/keiko-contracts/memory": contractsMemorySubpath,
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    execArgv: ["--experimental-sqlite", "--disable-warning=ExperimentalWarning"],
    // The lock-contention test waits the production open path's full 5-second busy_timeout (#639)
    // before SQLITE_BUSY surfaces, which equals Vitest's 5-second default, so a per-package run
    // timed out while the root and coverage configs (15 s) passed. Use the repository's 15-second
    // bound, as the sibling package configs do.
    testTimeout: 15_000,
  },
});

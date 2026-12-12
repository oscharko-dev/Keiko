import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET } from "./file-history-2531.js";

// Every human route needs a paired browser session (ADR-0141, #4673). A suite pairs once in its
// global setup (`paired-browser-state.ts`) against the launcher secret it hands its server, and
// every browser context and `request` fixture of the suite starts from that storage state.

const STORAGE_STATE_ENV = "KEIKO_E2E_PAIRED_BROWSER_STATE";

/** The global setup that pairs the suite's browser state against its server. */
export const PAIRED_BROWSER_GLOBAL_SETUP = join(
  process.cwd(),
  "tests",
  "e2e",
  "support",
  "paired-browser-state.ts",
);

/**
 * Where the paired storage state lives for this run. The path is fixed in the environment when the
 * runner first evaluates the configuration, so its workers, which evaluate it again, read the same
 * file the global setup wrote.
 */
export function pairedBrowserStorageState(): string {
  process.env[STORAGE_STATE_ENV] ??= join(
    tmpdir(),
    `keiko-e2e-paired-browser-${randomUUID()}.json`,
  );
  return process.env[STORAGE_STATE_ENV];
}

/** The server environment that makes the launcher secret the global setup pairs against. */
export const PAIRED_BROWSER_SERVER_ENV: Readonly<Record<string, string>> = Object.freeze({
  KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET,
});

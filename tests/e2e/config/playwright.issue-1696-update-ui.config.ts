import { defineConfig, devices } from "@playwright/test";
import { join } from "node:path";
import { e2eStateDir } from "../support/e2e-state-dir.js";
import { HERMETIC_OUTBOUND_ENV } from "../support/dev-server-env.js";
import { FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET } from "../support/file-history-2531.js";

// Issue #3405 (Epic #3403) - browser evidence for the governed update UI:
// Settings entry point, startup notice, update window state hierarchy, tokenized themes,
// responsive/manual path, progress status, and axe-backed accessibility proof. CI runs the
// @real-bff-outage journey through the retained npm command below.

const root = process.cwd();
const publicPort = Number(process.env.KEIKO_E2E_UI_PORT ?? "32201");
// Workers load this config again in their own processes; the runner's id travels to them through
// the environment, so every process names the same state directory (and paired browser state).
process.env.KEIKO_E2E_UPDATE_UI_STATE_ID ??=
  process.env.GITHUB_RUN_ID ?? `issue-3405-update-ui-${String(process.pid)}`;
const stateId = process.env.KEIKO_E2E_UPDATE_UI_STATE_ID;
const stateDir = e2eStateDir(stateId);
const fixtureConfigPath = join(root, "tests", "e2e", "fixtures", "keiko.e2e.config.json");
const runtimeConfigPath = join(stateDir, "keiko.e2e.config.json");
// #4673: the workspace routes the fixtures seed through need a launcher-paired browser session.
const browserStorageState = join(stateDir, "paired-browser.json");
const prepareRuntimeConfig = [
  "const fs = require('node:fs');",
  `fs.mkdirSync(${JSON.stringify(stateDir)}, { recursive: true });`,
  `fs.copyFileSync(${JSON.stringify(fixtureConfigPath)}, ${JSON.stringify(runtimeConfigPath)});`,
].join(" ");

export default defineConfig({
  globalSetup: join(root, "tests", "e2e", "support", "paired-browser-state.ts"),
  testDir: join(root, "tests", "e2e"),
  testMatch: "update-ui-1696.spec.ts",
  fullyParallel: false,
  workers: 1,
  timeout: 600_000,
  expect: {
    timeout: 20_000,
  },
  reporter: process.env.CI ? [["github"], ["line"]] : "line",
  use: {
    baseURL: `http://127.0.0.1:${String(publicPort)}`,
    storageState: browserStorageState,
    permissions: ["clipboard-write"],
    trace: "off",
    video: "off",
    screenshot: "off",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 980 } },
    },
  ],
  webServer: {
    cwd: root,
    command:
      `node -e ${JSON.stringify(prepareRuntimeConfig)} && ` +
      "npm run build && npm run prepare:bin && npm run build:ui && " +
      `node dist/cli/index.js ui --port ${String(publicPort)} ` +
      `--config ${runtimeConfigPath} ` +
      `--ui-db ${join(stateDir, "ui", "ui.sqlite")}`,
    url: `http://127.0.0.1:${String(publicPort)}`,
    reuseExistingServer: false,
    timeout: 240_000,
    env: {
      ...HERMETIC_OUTBOUND_ENV,
      KEIKO_OS_KEYCHAIN: "off",
      KEIKO_STATE_DIR: stateDir,
      KEIKO_UI_DATA_DIR: join(stateDir, "ui"),
      KEIKO_MEMORY_DIR: join(stateDir, "memory"),
      KEIKO_CONFIG_FILE: runtimeConfigPath,
      KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET,
    },
  },
});

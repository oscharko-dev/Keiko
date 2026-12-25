import { defineConfig, devices } from "@playwright/test";
import { join } from "node:path";
import { e2eStateDir } from "../support/e2e-state-dir.js";
import { HERMETIC_OUTBOUND_ENV } from "../support/dev-server-env.js";
import { modelMockWebServer } from "../support/model-mock-web-server.js";
import { FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET } from "../support/file-history-2531.js";

// Issue #4977: the first run of a new installation, through the real stack. No gateway is
// configured, so this config owns its own empty state and shares nothing with other journeys.

const root = process.cwd();
const publicPort = Number(process.env.KEIKO_E2E_UI_PORT ?? "32211");
const modelPort = Number(process.env.KEIKO_E2E_MODEL_PORT ?? "32212");
process.env.KEIKO_E2E_GATEWAY_SETUP_STATE_ID ??=
  process.env.GITHUB_RUN_ID ?? `issue-4977-gateway-setup-${String(process.pid)}`;
const stateDir = e2eStateDir(process.env.KEIKO_E2E_GATEWAY_SETUP_STATE_ID);
const browserStorageState = join(stateDir, "paired-browser.json");
const createStateDir = `require('node:fs').mkdirSync(${JSON.stringify(stateDir)}, { recursive: true });`;
process.env.KEIKO_E2E_GATEWAY_SETUP_MODEL_URL = `http://127.0.0.1:${String(modelPort)}/v1`;

export default defineConfig({
  globalSetup: join(root, "tests", "e2e", "support", "paired-browser-state.ts"),
  testDir: join(root, "tests", "e2e"),
  testMatch: "gateway-setup-4977.spec.ts",
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 20_000 },
  reporter: process.env.CI ? [["github"], ["line"]] : "line",
  use: {
    baseURL: `http://127.0.0.1:${String(publicPort)}`,
    storageState: browserStorageState,
    trace: "off",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    modelMockWebServer(
      root,
      join(root, "tests", "e2e", "support", "model-mock-server.mjs"),
      modelPort,
    ),
    {
      cwd: root,
      command:
        `node -e ${JSON.stringify(createStateDir)} && ` +
        `node dist/cli/index.js ui --port ${String(publicPort)} ` +
        `--config ${join(stateDir, "keiko.config.json")} ` +
        `--ui-db ${join(stateDir, "ui", "ui.sqlite")}`,
      url: `http://127.0.0.1:${String(publicPort)}`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        ...HERMETIC_OUTBOUND_ENV,
        KEIKO_OS_KEYCHAIN: "off",
        KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET,
        KEIKO_STATE_DIR: stateDir,
        KEIKO_UI_DATA_DIR: join(stateDir, "ui"),
        KEIKO_MEMORY_DIR: join(stateDir, "memory"),
      },
    },
  ],
});

import { defineConfig, devices } from "@playwright/test";
import { join } from "node:path";
import { e2eStateDir } from "../support/e2e-state-dir.js";
import { HERMETIC_OUTBOUND_ENV } from "../support/dev-server-env.js";
import {
  PAIRED_BROWSER_GLOBAL_SETUP,
  PAIRED_BROWSER_SERVER_ENV,
  pairedBrowserStorageState,
} from "../support/paired-browser-config.js";

// Issue #4652 - the producer of the shipped help screenshots. It is a generator, not a test suite:
// `npm run generate:help-screenshots` starts it inside the pinned Linux gates image, and
// `npm run check:help-screenshots` is the gate that proves its output is current. It therefore lives
// outside tests/e2e/config/, whose files must each belong to a `test:e2e:*` lane.

const root = process.cwd();
const port = Number(process.env.KEIKO_E2E_UI_PORT ?? "32465");
const modelPort = Number(process.env.KEIKO_E2E_MODEL_PORT ?? "32466");
const modelMockScript = join(root, "tests", "e2e", "support", "model-mock-server.mjs");
const stateDir = e2eStateDir(`help-screenshots-${String(process.pid)}`);
const fixtureConfigPath = join(root, "tests", "e2e", "help-screenshots", "keiko.help.config.json");
const runtimeConfigPath = join(stateDir, "keiko.config.json");
// A loopback stand-in with a fake key answers the activation check; no real model is ever asked.
const modelBaseUrl = `http://127.0.0.1:${String(modelPort)}/v1`;
const prepareRuntimeConfig = [
  "const fs = require('node:fs');",
  `fs.mkdirSync(${JSON.stringify(stateDir)}, { recursive: true });`,
  `const config = JSON.parse(fs.readFileSync(${JSON.stringify(fixtureConfigPath)}, 'utf8'));`,
  `for (const provider of config.providers) provider.baseUrl = ${JSON.stringify(modelBaseUrl)};`,
  `fs.writeFileSync(${JSON.stringify(runtimeConfigPath)}, JSON.stringify(config));`,
].join(" ");

// Chromium rasterizes on several threads, repaints only what changed, and picks CPU-specific drawing
// code. Each of these shifts single colour values between runs, so two runs would never be
// byte-identical.
const DETERMINISTIC_RASTER_ARGS = [
  "--disable-gpu",
  "--disable-partial-raster",
  "--disable-skia-runtime-opts",
  "--force-color-profile=srgb",
  "--num-raster-threads=1",
];

export default defineConfig({
  globalSetup: PAIRED_BROWSER_GLOBAL_SETUP,
  testDir: join(root, "tests", "e2e", "help-screenshots"),
  testMatch: "help-screenshots.producer.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 20_000 },
  reporter: "line",
  use: {
    ...devices["Desktop Chrome"],
    baseURL: `http://127.0.0.1:${String(port)}`,
    storageState: pairedBrowserStorageState(),
    viewport: { width: 1440, height: 980 },
    launchOptions: { args: DETERMINISTIC_RASTER_ARGS },
    timezoneId: "UTC",
    reducedMotion: "reduce",
    // A controlling service worker would answer requests before `page.route` sees them.
    serviceWorkers: "block",
    trace: "off",
    video: "off",
    screenshot: "off",
  },
  webServer: [
    {
      cwd: root,
      command: `node ${JSON.stringify(modelMockScript)}`,
      url: `http://127.0.0.1:${String(modelPort)}/healthz`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: {
        ...HERMETIC_OUTBOUND_ENV,
        KEIKO_OS_KEYCHAIN: "off",
        KEIKO_E2E_MODEL_PORT: String(modelPort),
      },
    },
    {
      cwd: root,
      command:
        `node -e ${JSON.stringify(prepareRuntimeConfig)} && ` +
        `node dist/cli/index.js ui --port ${String(port)} ` +
        `--config ${runtimeConfigPath} --ui-db ${join(stateDir, "ui", "ui.sqlite")}`,
      url: `http://127.0.0.1:${String(port)}`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        ...HERMETIC_OUTBOUND_ENV,
        ...PAIRED_BROWSER_SERVER_ENV,
        KEIKO_OS_KEYCHAIN: "off",
        KEIKO_STATE_DIR: stateDir,
        KEIKO_UI_DATA_DIR: join(stateDir, "ui"),
        KEIKO_MEMORY_DIR: join(stateDir, "memory"),
        KEIKO_CONFIG_FILE: runtimeConfigPath,
      },
    },
  ],
});

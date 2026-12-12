import { defineConfig, devices } from "@playwright/test";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { devServerEnv } from "./support/dev-server-env.js";
import { modelMockWebServer } from "./support/model-mock-web-server.js";
import { e2eStateDir } from "./support/e2e-state-dir.js";
import {
  PAIRED_BROWSER_GLOBAL_SETUP,
  PAIRED_BROWSER_SERVER_ENV,
  pairedBrowserStorageState,
} from "./support/paired-browser-config.js";

const root = process.cwd();
const publicPort = Number(process.env.KEIKO_E2E_UI_PORT ?? "32551");
const bffPort = Number(process.env.KEIKO_E2E_BFF_PORT ?? "32552");
const nextPort = Number(process.env.KEIKO_E2E_NEXT_PORT ?? "32553");
const modelPort = Number(process.env.KEIKO_E2E_MODEL_PORT ?? "32554");
const stateId = `memoriaviva-m1-${process.env.GITHUB_RUN_ID ?? String(process.pid)}`;
const stateDir = e2eStateDir(stateId);
const fixtureConfigPath = join(root, "tests", "e2e", "fixtures", "keiko.e2e.config.json");
const runtimeConfigPath = join(stateDir, "keiko.e2e.config.json");
const modelMock = join(
  root,
  "tests",
  "e2e",
  "support",
  "memoriaviva-m1-certification-model-mock.mjs",
);
const modelBaseUrl = `http://127.0.0.1:${String(modelPort)}/v1`;
const prepareRuntimeConfig = [
  "const fs = require('node:fs');",
  `fs.mkdirSync(${JSON.stringify(stateDir)}, { recursive: true });`,
  `const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(fixtureConfigPath)}, 'utf8'));`,
  `for (const provider of cfg.providers ?? []) { provider.baseUrl = ${JSON.stringify(modelBaseUrl)}; }`,
  `fs.writeFileSync(${JSON.stringify(runtimeConfigPath)}, JSON.stringify(cfg, null, 2));`,
].join(" ");

export default defineConfig({
  globalSetup: PAIRED_BROWSER_GLOBAL_SETUP,
  testDir: join(root, "tests", "e2e"),
  testMatch: "memoriaviva-m1-certification.spec.ts",
  fullyParallel: false,
  workers: 1,
  timeout: 180_000,
  expect: { timeout: 20_000 },
  reporter: process.env.CI ? [["github"], ["line"]] : "line",
  use: {
    storageState: pairedBrowserStorageState(),
    // The dev runner answers a document request on 127.0.0.1 with a redirect to localhost, so the
    // paired session is issued for the origin the browser actually stays on.
    baseURL: `http://localhost:${String(publicPort)}`,
    trace: "retain-on-failure",
    viewport: { width: 1440, height: 1000 },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    modelMockWebServer(root, modelMock, modelPort),
    {
      cwd: root,
      command:
        `node -e ${JSON.stringify(prepareRuntimeConfig)} && ` +
        "npm run build:packages && node tests/e2e/support/seed-legacy-memory-proposals.mjs && node scripts/dev-runner.mjs",
      url: `http://127.0.0.1:${String(publicPort)}`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        ...devServerEnv({ publicPort, bffPort, nextPort, stateDir, runtimeConfigPath }),
        ...PAIRED_BROWSER_SERVER_ENV,
        KEIKO_MEMORY_DIR: join(stateDir, `memory-${randomUUID()}`),
        KEIKO_MEMORY_KEY: randomBytes(32).toString("base64"),
        KEIKO_CODING_DEPLOYMENT_CEILING: "autonomous-delivery",
      },
    },
  ],
});

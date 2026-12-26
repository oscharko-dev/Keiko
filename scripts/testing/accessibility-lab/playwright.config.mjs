// Accessibility lab (#4958): the Playwright configuration of the bench. `run.mjs` starts it and
// hands it the run through the environment: free loopback ports, a random launcher secret, a
// throwaway state directory and the folder the raw measurements go to. Started on its own it refuses,
// so a run can never fall back to fixed ports or a shared state directory.
import { defineConfig, devices } from "@playwright/test";
import { join } from "node:path";
import { devServerEnv } from "../../../tests/e2e/support/dev-server-env.js";
import { modelMockWebServer } from "../../../tests/e2e/support/model-mock-web-server.js";
import { labStorageEnv, readLabEnv } from "./lab-env.mjs";

const root = process.cwd();
const lab = readLabEnv(process.env);
const labDir = join(root, "scripts", "testing", "accessibility-lab");

export default defineConfig({
  testDir: labDir,
  testMatch: "*.spec.mjs",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  // One test walks every surface under every condition; the run is long on purpose and is bounded
  // by the surface and step limits in the bench, not by a wall clock that would cut coverage.
  timeout: 0,
  expect: { timeout: 15_000 },
  reporter: [["line"]],
  outputDir: join(lab.outDir, "playwright"),
  use: {
    baseURL: `http://localhost:${String(lab.ports.ui)}`,
    viewport: { width: 1280, height: 1024 },
    deviceScaleFactor: 1,
    serviceWorkers: "block",
    trace: "off",
  },
  projects: [
    {
      name: "negative-control",
      testMatch: "negative-control.spec.mjs",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 1024 } },
    },
    {
      name: "keiko",
      testMatch: "bench.spec.mjs",
      dependencies: ["negative-control"],
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 1024 } },
    },
  ],
  webServer: [
    modelMockWebServer(
      root,
      join(root, "tests", "e2e", "support", "model-mock-server.mjs"),
      lab.ports.model,
    ),
    {
      cwd: root,
      command: "node scripts/dev-runner.mjs",
      url: `http://127.0.0.1:${String(lab.ports.ui)}`,
      reuseExistingServer: false,
      timeout: 180_000,
      env: {
        ...devServerEnv({
          publicPort: lab.ports.ui,
          bffPort: lab.ports.bff,
          nextPort: lab.ports.next,
          stateDir: lab.stateDir,
          runtimeConfigPath: lab.runtimeConfigPath,
        }),
        ...labStorageEnv(lab.stateDir),
        KEIKO_DEV_UI_STATIC_ROOT: join(root, "dist", "ui", "static"),
        KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: lab.secret,
      },
    },
  ],
});

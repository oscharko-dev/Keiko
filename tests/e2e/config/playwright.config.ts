import { defineConfig, devices, type PlaywrightTestConfig } from "@playwright/test";
import { join } from "node:path";
import { devServerEnv, HERMETIC_OUTBOUND_ENV } from "../support/dev-server-env.js";
import { modelMockWebServer } from "../support/model-mock-web-server.js";
import { e2eStateDir } from "../support/e2e-state-dir.js";
import { FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET } from "../support/file-history-2531.js";
import { artifactServerCommand, artifactUnderTest } from "../support/artifact-under-test.js";

const root = process.cwd();
const publicPort = Number(process.env.KEIKO_E2E_UI_PORT ?? "32183");
const bffPort = Number(process.env.KEIKO_E2E_BFF_PORT ?? "32184");
const nextPort = Number(process.env.KEIKO_E2E_NEXT_PORT ?? "32185");
// GEN-TEST-RELEASE-GATE-002: deterministic loopback model provider port for the chat send smoke.
const modelPort = Number(process.env.KEIKO_E2E_MODEL_PORT ?? "32186");
const modelMockScript = join(root, "tests", "e2e", "support", "model-mock-server.mjs");
const modelBaseUrl = `http://127.0.0.1:${String(modelPort)}/v1`;
// The state directory must be UNIQUE PER BROWSER RUN, not per workflow run. `GITHUB_RUN_ID` is
// identical for every step of a job, so the Chromium, Firefox and WebKit smoke lanes — separate
// `playwright test` invocations — resolved the SAME directory and later engines inherited the first
// engine's memory database, UI data and workspace state. A journey that asserts an empty starting state
// ("disabled capture stays empty") then reads the previous engine's leftovers and fails for a
// reason that has nothing to do with the engine under test.
//
// Derived from `--project` on the command line rather than a new env var each script must remember
// to set: the flag is already how the lanes differ, so isolation cannot be forgotten. The config
// deliberately refuses an absent or multi-project selector: one invocation owns one webServer and
// therefore one durable state directory, so running several projects together would still share
// state even if their names were added to the directory string. Playwright's CLI accepts BOTH
// `--project=<name>` and the space-separated, variadic `--project <name...>` form; exactly one
// concrete value is required in either spelling (PR #3355 review, IDX57 follow-up).
function inlineProject(argument: string | undefined): string | undefined {
  return argument?.startsWith("--project=") === true
    ? argument.slice("--project=".length)
    : undefined;
}

function appendSpaceProjects(
  argv: readonly string[],
  firstValueIndex: number,
  selected: string[],
): number {
  let valueIndex = firstValueIndex;
  while (valueIndex < argv.length && argv[valueIndex]?.startsWith("-") === false) {
    selected.push(argv[valueIndex] ?? "");
    valueIndex += 1;
  }
  return valueIndex;
}

function selectedProjects(argv: readonly string[]): string[] {
  const selected: string[] = [];
  for (let index = 2; index < argv.length; index += 1) {
    const argument = argv[index];
    const inline = inlineProject(argument);
    if (inline !== undefined) selected.push(inline);
    else if (argument === "--project") {
      index = appendSpaceProjects(argv, index + 1, selected) - 1;
    }
  }
  return selected;
}

function selectedProject(argv: readonly string[]): string {
  const selected = selectedProjects(argv);
  const project = selected[0];
  const validProject = /^[A-Za-z0-9_.-]+$/u;
  if (selected.length === 1 && project !== undefined && validProject.test(project)) {
    // Playwright evaluates this config again inside each test worker, whose argv no longer contains
    // the CLI selector. Only the already-validated parent value is inherited, and only in an actual
    // worker process; a user invocation without --project still fails closed below.
    process.env.KEIKO_E2E_VALIDATED_PROJECT = project;
    return project;
  }
  const inheritedProject = process.env.KEIKO_E2E_VALIDATED_PROJECT;
  if (
    selected.length === 0 &&
    process.env.TEST_WORKER_INDEX !== undefined &&
    inheritedProject !== undefined &&
    validProject.test(inheritedProject)
  ) {
    return inheritedProject;
  }
  throw new Error(
    "playwright.config.ts requires exactly one concrete --project so its single webServer has one isolated state directory",
  );
}

const projectArgument = selectedProject(process.argv);
function validatedStateId(project: string): string {
  const inherited = process.env.KEIKO_E2E_VALIDATED_STATE_ID;
  if (process.env.TEST_WORKER_INDEX !== undefined && inherited?.endsWith(`-${project}`) === true) {
    return inherited;
  }
  const stateId = `${process.env.GITHUB_RUN_ID ?? String(process.pid)}-${project}`;
  process.env.KEIKO_E2E_VALIDATED_STATE_ID = stateId;
  return stateId;
}

const stateId = validatedStateId(projectArgument);
const stateDir = e2eStateDir(stateId);
const fixtureConfigPath = join(root, "tests", "e2e", "fixtures", "keiko.e2e.config.json");
const runtimeConfigPath = join(stateDir, "keiko.e2e.config.json");
const browserStorageState = join(stateDir, "paired-browser.json");
// GEN-TEST-RELEASE-GATE-002: copy the fixture config but repoint every provider baseUrl at the
// deterministic loopback mock so a real chat send reaches a reachable, byte-deterministic provider
// instead of the intentionally-unreachable https://provider.invalid. The gateway egress policy
// permits loopback and the config schema permits http:// for loopback hosts, so no product code
// changes. Non-sending smoke specs are unaffected (they never dispatch a model call).
// The mock model reads pictures. That is set here and not in the shared fixture, because the fixture
// belongs to the performance measurement and a change there makes its committed evidence stale.
const prepareRuntimeConfig = [
  "const fs = require('node:fs');",
  `fs.mkdirSync(${JSON.stringify(stateDir)}, { recursive: true });`,
  `const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(fixtureConfigPath)}, 'utf8'));`,
  `for (const provider of cfg.providers ?? []) { provider.baseUrl = ${JSON.stringify(modelBaseUrl)}; }`,
  "for (const capability of cfg.capabilities ?? []) { capability.supportsImageInput = true; }",
  `fs.writeFileSync(${JSON.stringify(runtimeConfigPath)}, JSON.stringify(cfg, null, 2));`,
].join(" ");

// #4857 (all-round release lab, Tier 1): with KEIKO_E2E_ARTIFACT the same journeys run against the
// installed artifact a customer receives; without it, against the development runner below.
const artifact = artifactUnderTest();
const pairingSetup = join(root, "tests", "e2e", "support", "paired-browser-state.ts");

type WebServer = Exclude<NonNullable<PlaywrightTestConfig["webServer"]>, readonly unknown[]>;

function keikoWebServer(): WebServer {
  const prepare = `node -e ${JSON.stringify(prepareRuntimeConfig)}`;
  const common = {
    cwd: root,
    url: `http://127.0.0.1:${String(publicPort)}`,
    reuseExistingServer: false,
    timeout: 120_000,
  };
  if (artifact !== undefined) {
    const server = artifactServerCommand({
      artifact,
      publicPort,
      stateDir,
      runtimeConfigPath,
      launcherSecret: FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET,
    });
    return {
      ...common,
      cwd: server.cwd,
      command: `${prepare} && ${server.command}`,
      env: { ...HERMETIC_OUTBOUND_ENV, ...server.env },
    };
  }
  return {
    ...common,
    command: `${prepare} && node scripts/dev-runner.mjs`,
    env: {
      ...devServerEnv({ publicPort, bffPort, nextPort, stateDir, runtimeConfigPath }),
      KEIKO_DEV_UI_STATIC_ROOT: join(root, "dist", "ui", "static"),
      KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET,
    },
  };
}

export default defineConfig({
  globalSetup:
    artifact === undefined
      ? pairingSetup
      : [join(root, "tests", "e2e", "support", "artifact-shell-setup.ts"), pairingSetup],
  testDir: join(root, "tests", "e2e"),
  // Playwright's default testMatch also collects *.test.ts, which are vitest suites here
  // (e.g. the *.static.test.ts source-shape tests) and crash at collection time.
  testMatch: "**/*.spec.ts",
  // Issue #2474 — the Code-task journeys (#2385/#2386) boot dedicated TEST-ONLY server entries
  // through their owned configs (playwright.code-task-*.config.ts); collected here they would run
  // against this dev-runner server and fail. Run them via the test:e2e:code-task:* scripts.
  // #4977: the first-run journey needs its own unconfigured server.
  testIgnore: ["code-task-*.spec.ts", "gateway-setup-*.spec.ts"],
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  reporter: process.env.CI
    ? [["github"], ["line"], ["../../../scripts/lib/slow-test-playwright-reporter.mjs"]]
    : "line",
  use: {
    // Match the dev runner's canonical browser hostname so host-scoped cookies reach the app.
    baseURL: `http://localhost:${String(publicPort)}`,
    storageState: browserStorageState,
    trace: "retain-on-failure",
    // #4123: the release build registers Keiko's shell service worker, and a page it controls after
    // a reload no longer passes its requests through `page.route`, so a journey's mocked routes
    // stopped answering after `page.reload()`. Under `next dev` the development worker removed
    // itself, so no worker ever controlled a journey page; blocking registration keeps that.
    serviceWorkers: "block",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
    // Firefox is a DECLARED support target (keiko-ui's browserslist) and, on the Windows fleets this
    // product is deployed to, the one real second engine next to Edge/Chrome — which are both
    // Chromium and therefore already covered by the project above. Until now nothing exercised Gecko
    // at all: 45 Playwright configs, none with Firefox, and CI installed only the Chromium binary. A
    // support claim no test can fail is a claim, not a guarantee. The first run of this project
    // found four real cross-engine defects in the specs (see support/window-chrome.ts).
    {
      name: "firefox",
      use: { ...devices["Desktop Firefox"] },
    },
    // Playwright WebKit is the executable cross-engine proxy for Keiko's declared Safari floor.
    // It catches WebKit DOM/layout/module-worker regressions in the same required @smoke journeys,
    // but its patched Linux runtime is not byte-identical to Safari 17.4 on Apple platforms and is
    // therefore not evidence for Safari-only OS integration or media-stack behaviour.
    {
      name: "webkit",
      use: { ...devices["Desktop Safari"] },
    },
  ],
  webServer: [
    // GEN-TEST-RELEASE-GATE-002: the deterministic model provider must be up before a chat send
    // dispatches. It is a tiny loopback HTTP server (no build), so it starts fast and independently.
    modelMockWebServer(root, modelMockScript, modelPort),
    // #4123: the journeys run against the static export Keiko ships, which the dev runner's BFF
    // serves, and no `next dev` starts. A Next development server stalled for five to ten seconds
    // in the middle of a WebKit suite while it served its development chunks, so a window that
    // asserts on its first render failed on server load rather than on product behaviour.
    // The packages and the export are built by the npm script before Playwright starts (#4673):
    // built here, a full UI build ran inside this server's start timeout and a slow runner timed
    // out before any test ran. The dev runner refuses to start without the export's index.html.
    keikoWebServer(),
  ],
});

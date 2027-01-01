// Release-only proof of the staged package on the field customer's install and gateway shape.
// The browser, BFF, sidecar, and model gateway are real; only the model endpoint is a local twin.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { chromium, expect } from "@playwright/test";
import { encodeCodingAppSessionPairingFragment } from "../../packages/keiko-contracts/dist/coding-app-session.js";
import { mintLauncherPairingAttestation } from "../../packages/keiko-server/dist/index.js";
import {
  installIntoWithYarn,
  packRoot,
  persistentVendorSeedDir,
  seedThenPack,
  seedVendoredRegistry,
} from "../installable-package-smoke.mjs";
import { prepareRuntimeStagingPlan } from "../stage-publish-package.mjs";
import { customerShapeRipgrepEnvironment } from "../lib/customer-shape-ripgrep.mjs";
import { FIRST_WORKBENCH_WINDOW_ID } from "../lib/first-workbench-window-id.mjs";
import { workspaceStorageArgs } from "../lib/workspace-storage-fixture.mjs";
import { isMainModule } from "../lib/is-main-module.mjs";
import {
  CUSTOMER_SHAPE_API_KEY,
  CUSTOMER_SHAPE_MODEL,
  CUSTOMER_SHAPE_REPLY,
  startCustomerShapeLiteLlmTwin,
  writeCustomerShapeGatewayConfig,
} from "../lib/customer-shape-litellm-twin.mjs";
import {
  activityLogLines,
  assertCustomerShapeModelActivation,
  assertNpmReleaseTarball,
  assertNpmRuntimeAdmission,
  closedNpmStartFailure,
  assertNpmRuntimeReadiness,
  assertNpmRuntimeRunStart,
  completedTurnEvidence,
  completedToolRoundTripEvidence,
  customerShapeChooserClass,
  customerShapeFailureSummary,
  customerShapeFolderClass,
  customerShapeRequestEvidence,
  customerShapeSupportReportCorrelations,
  customerShapeSupportReportEvidence,
  customerShapeSupportTimelineEvidence,
  customerShapeWorkbenchFolderFacts,
  linkedFailureEvidence,
  npmRuntimeCandidateIdentity,
  npmRuntimeInstalledPath,
  npmWorkspaceSelectionPost,
  withNpmRuntimeFailureEvidence,
} from "../lib/customer-shape-evidence.mjs";
import { CODING_RUNTIME_RELEASES_FILE } from "../lib/coding-runtime-releases.mjs";
import { sha256 } from "../lib/digest.mjs";
import { resolveHostExecutable } from "../lib/host-executable.mjs";
import { hostNpmInvocation } from "../lib/host-npm-invocation.mjs";
import { platformRuntimePackages } from "../release-workspace-policy.mjs";
import {
  beforeLabRequestDeadline,
  openApiSession,
  selectLabCheckout,
} from "./coding-workbench-lab/lab-common.mjs";
import { requestRunStart, watchRunWithCleanup } from "./coding-workbench-lab/wb-run.mjs";

const CSRF = { "X-Keiko-CSRF": "1" };
const TURN_TIMEOUT_MS = 120_000;
// Playwright's click waits without a bound for an actionable target. A Start button that something
// hides or covers hung until the start-response wait timed out as an unhandled rejection.
const START_CLICK_TIMEOUT_MS = 30_000;
// The Workbench restores its window and then its repository catalog after the reload; a human sees
// the chooser settle on the repository before they press Start.
const WORKBENCH_FOLDER_TIMEOUT_MS = 30_000;

function run(command, args, options) {
  return execFileSync(command, args, {
    encoding: "utf8",
    timeout: 120_000,
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
}

export async function reservePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("port reservation failed");
  await new Promise((resolve) => server.close(resolve));
  return address.port;
}

export function createRepository(root, remote) {
  mkdirSync(root, { recursive: true });
  run("git", ["init", "-b", "main", root]);
  writeFileSync(join(root, "README.md"), "Synthetic release qualification repository.\n");
  run("git", ["add", "README.md"], { cwd: root });
  run(
    "git",
    [
      "-c",
      "user.name=Keiko Qualification",
      "-c",
      "user.email=qualify@example.invalid",
      "commit",
      "-m",
      "Initial synthetic fixture",
    ],
    { cwd: root },
  );
  run("git", ["remote", "add", "origin", remote], { cwd: root });
}

export function lifecycle(
  project,
  stateDir,
  port,
  configPath,
  pairingSecret,
  { npmRuntime = false } = {},
) {
  const bin = join(project, "node_modules", "@oscharko-dev", "keiko", "dist", "cli", "index.js");
  const args = ["--host", "127.0.0.1", "--port", String(port), "--state-dir", stateDir];
  const inherited = npmRuntime
    ? Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("KEIKO_")),
      )
    : process.env;
  const env = {
    ...inherited,
    KEIKO_OS_KEYCHAIN: "off",
    KEIKO_CONFIG_FILE: configPath,
    KEIKO_DEFAULT_API_KEY: CUSTOMER_SHAPE_API_KEY,
    KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: pairingSecret,
    KEIKO_CODING_DEPLOYMENT_CEILING: "autonomous-delivery",
    // OpenCode's glob and grep need ripgrep and the installed tree carries none (#3897): hand the
    // runtime the provisioned, digest-verified executable instead of letting it try to download.
    ...(npmRuntime ? {} : customerShapeRipgrepEnvironment()),
  };
  return (action) =>
    run(process.execPath, [bin, action, ...args, ...(action === "start" ? ["--no-open"] : [])], {
      cwd: project,
      env,
    });
}

function reportQualificationFailure(stateDir, twin, firstRequest, phase) {
  let lines;
  try {
    lines = activityLogLines(stateDir);
  } catch {
    process.stderr.write(`customer-shape ${phase}: Activity Log unavailable\n`);
    return;
  }
  process.stderr.write(
    `customer-shape ${phase}: ${JSON.stringify(customerShapeFailureSummary(lines, twin.requests, firstRequest))}\n`,
  );
}

function exportFailureReport(project, stateDir, runId, bin) {
  const directory = join(project, `failure-support-${randomBytes(8).toString("hex")}`);
  run(
    process.execPath,
    [
      bin,
      "support",
      "export",
      "--state-dir",
      stateDir,
      "--correlation-id",
      runId,
      "--out",
      directory,
    ],
    { cwd: project },
  );
  const reports = readdirSync(directory);
  if (
    reports.length !== 1 ||
    !/^keiko-support-v1-[a-f0-9]{12}-\d{4}-\d{2}-\d{2}\.json$/u.test(reports[0])
  )
    throw new Error("support export did not publish exactly one canonical report");
  return join(directory, reports[0]);
}

function assertAnalyzableFailure(project, stateDir, lines, runId, forbidden) {
  // OpenCode may publish its terminal failure first. In that ordering the gateway's additional
  // turn event is suppressed; the closed publication reason explains that outcome. The browser
  // assertion above separately proves that the failure itself reached the Workbench.
  const evidence = linkedFailureEvidence(lines, runId);
  if (evidence === undefined) throw new Error("failed turn lacks linked installed-build evidence");
  const bin = join(project, "node_modules", "@oscharko-dev", "keiko", "dist", "cli", "index.js");
  const report = exportFailureReport(project, stateDir, runId, bin);
  const analyze = (...args) =>
    run(process.execPath, [bin, "support", "analyze", report, ...args], { cwd: project });
  const analyzed = analyze("--json");
  if (analyze("--json") !== analyzed)
    throw new Error("support report reconstruction is nondeterministic");
  const content = readFileSync(report);
  if (forbidden.some((value) => value.length > 0 && content.includes(value)))
    throw new Error("support report retained prohibited synthetic content");
  const machineView = JSON.parse(analyzed);
  const summary = customerShapeSupportReportEvidence(
    machineView,
    evidence,
    runId,
    content.length,
    forbidden,
  );
  const correlations = customerShapeSupportReportCorrelations(machineView, evidence, runId);
  // `--correlation-id --json` narrows the same validated report to one timeline.
  const runTimeline = customerShapeSupportTimelineEvidence(
    JSON.parse(analyze("--correlation-id", correlations.runId, "--json")),
    machineView,
    correlations.runId,
    "coding-sidecar.gateway.turn-failed",
  );
  const diagnosticTimeline = customerShapeSupportTimelineEvidence(
    JSON.parse(analyze("--correlation-id", correlations.diagnosticId, "--json")),
    machineView,
    correlations.diagnosticId,
    "server.diagnostic.failure",
  );
  process.stdout.write(
    `customer-shape support reconstruction: ${JSON.stringify({ ...summary, runTimeline, diagnosticTimeline })}\n`,
  );
  if (summary.selection.status !== "complete" || summary.sufficiency.status !== "complete")
    throw new Error("supported installed failure did not reconstruct completely from its report");
}

async function awaitProjectedTurnFailure(stateDir, runId) {
  try {
    await expect
      .poll(
        () =>
          activityLogLines(stateDir).some(
            (line) =>
              line.op === "coding-sidecar.gateway.turn-failed" &&
              line.runId === runId &&
              typeof line.published === "boolean",
          ),
        { timeout: 10_000 },
      )
      .toBe(true);
  } catch {
    const lines = activityLogLines(stateDir);
    const failures = lines.filter((line) => line.op === "coding-sidecar.gateway.turn-failed");
    const diagnostics = lines.filter((line) => line.op === "server.diagnostic.failure");
    const starts = lines.filter((line) => line.op === "coding-runtime.run.started");
    const settlements = lines.filter((line) => line.op === "coding-runtime.run.settled");
    throw new Error(
      `turn-failure projection missing: recorded=${failures.length}, ` +
        `published=${failures.filter((line) => line.published === true).length}, ` +
        `diagnostics=${diagnostics.length}, starts=${starts.length}, settlements=${settlements.length}`,
    );
  }
}

async function awaitSettledUsage(stateDir, runId) {
  await expect
    .poll(() => completedTurnEvidence(activityLogLines(stateDir), runId), { timeout: 10_000 })
    .toBe(true);
}

// The workspace store answers a paired person only (ADR-0141), so the browser pairs through the
// launcher fragment first, then the lane seeds the Workbench window under the paired store's keys.
async function pairWorkbench(page, repository, pairingSecret) {
  const fragment = encodeCodingAppSessionPairingFragment(
    mintLauncherPairingAttestation({
      secret: pairingSecret,
      requestId: `qualification-${randomBytes(8).toString("hex")}`,
      issuedAtMs: Date.now(),
    }),
  );
  await page.goto(`/${fragment}`);
  await expect
    .poll(async () => (await page.request.get("/api/workspace/state")).status())
    .toBe(200);
  await page.addInitScript(
    ({ argument: { root, windowId }, storageKeys }) => {
      globalThis.localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          {
            id: windowId,
            type: "coding",
            x: 40,
            y: 48,
            w: 1120,
            h: 900,
            z: 10,
            zoom: 1,
            cfg: { repositoryPath: root },
            max: false,
          },
        ]),
      );
    },
    await workspaceStorageArgs(page, { root: repository, windowId: FIRST_WORKBENCH_WINDOW_ID }),
  );
  await page.goto("/");
  await expect(page.locator('section[aria-label="Coding Workbench"][data-state]')).toBeVisible();
}

// ADR-0171 D2 (amended 2026-11-16): a server process checks no chat model at start, and the
// Workbench refuses a start until the person activates the model in Settings > Models. The lane
// sends the same explicit check that activation sends, as a customer would before a first run.
// The check streams through the twin like a turn does, so a phase arms its twin behaviour only
// after activation (`onActivated`): a delayed, truncated or rejected stream belongs to the
// Workbench run under proof, and the activation's own requests never count as that run's evidence.
const ACTIVATION_TIMEOUT_MS = 120_000;

export async function activateModel(page) {
  const activated = await page.request.post("/api/gateway/readiness", {
    headers: CSRF,
    data: { modelId: CUSTOMER_SHAPE_MODEL },
    timeout: ACTIVATION_TIMEOUT_MS,
  });
  await assertCustomerShapeModelActivation(activated.status(), CUSTOMER_SHAPE_MODEL, () =>
    activated.json(),
  );
}

async function provision(page, repository, taskId) {
  const created = await page.request.post("/api/task-workspaces", {
    headers: CSRF,
    data: { root: repository, taskId, baseBranch: "main", requestedBy: "customer-shape-lane" },
  });
  if (!created.ok()) throw new Error(`workspace provisioning failed (HTTP ${created.status()})`);
  const { instance } = await created.json();
  const reconciled = await page.request.post("/api/task-workspaces/reconciliation", {
    headers: CSRF,
    data: { requestedBy: "customer-shape-lane" },
  });
  if (!reconciled.ok())
    throw new Error(`workspace reconciliation failed (HTTP ${reconciled.status()})`);
  const active = await page.request.post("/api/task-workspaces/active", {
    headers: CSRF,
    data: {
      workspaceId: instance.workspaceId,
      requestedBy: "customer-shape-lane",
      acquireLock: false,
    },
  });
  if (!active.ok()) throw new Error(`workspace activation failed (HTTP ${active.status()})`);
  await page.reload();
}

async function selectAskForApproval(page) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("region", { name: /^Settings/u })
    .getByRole("button", { name: "Security" })
    .click();
  const mode = page.getByRole("radio", { name: /Ask for approval/u });
  await mode.click();
  await expect(mode).toBeChecked();
  await page.getByRole("button", { name: "Close Settings window", exact: true }).click();
}

async function startedRunId(responsePromise) {
  const response = await responsePromise;
  if (!response.ok()) throw new Error(`coding run start failed (HTTP ${response.status()})`);
  const startedRun = await response.json();
  if (typeof startedRun?.runId !== "string" || startedRun.runId.length === 0) {
    throw new Error("coding run start omitted the run id");
  }
  return startedRun.runId;
}

function repositoryChooser(page) {
  return page.getByRole("combobox", { name: "Choose coding repository", exact: true });
}

// What the browser holds for the Workbench window: the seeded layout scope, the window and its
// folder. Read only for a failure report; the classes, never the paths, reach the CI log.
async function workbenchFolderFacts(page, repository, project) {
  try {
    const { storageKeys } = await workspaceStorageArgs(page, null);
    const layout = await page.evaluate(
      ({ key, windowId }) => {
        const storage = globalThis.localStorage;
        const scopes = Object.keys(storage).filter((name) => name.startsWith("keiko.workspace.v4"));
        const raw = storage.getItem(key);
        const windows = raw === null ? null : JSON.parse(raw);
        const list = Array.isArray(windows) ? windows : [];
        const window = list.find((entry) => entry?.id === windowId);
        return {
          layoutStored: raw !== null,
          layoutScopeCount: scopes.length,
          windowCount: list.length,
          windowFound: window !== undefined,
          repositoryPath: window?.cfg?.repositoryPath,
        };
      },
      { key: storageKeys.workspace, windowId: FIRST_WORKBENCH_WINDOW_ID },
    );
    const label = await repositoryChooser(page).textContent({ timeout: 2_000 });
    return customerShapeWorkbenchFolderFacts({
      ...layout,
      cfgFolder: customerShapeFolderClass(layout.repositoryPath, repository, project),
      chooserFolder: customerShapeChooserClass(label, repository, project),
    });
  } catch {
    return { unavailable: true };
  }
}

// Why a Start click sent no start request: the client start guard holds it back and names the
// blocker in an alert. The CI log carries the guard's state and a digest of each alert's product
// text, never the text, so a blocker can be named against the UI catalog without a page body.
async function startGuardFacts(page) {
  try {
    const start = page.getByRole("button", { name: "Start coding run", exact: true });
    const ariaDisabled = await start.getAttribute("aria-disabled", { timeout: 2_000 });
    const alerts = await page.getByRole("alert").allTextContents();
    return {
      startCount: await start.count(),
      startVisible: await start.isVisible(),
      startCovered: await startCovered(start),
      dialogCount: await page.getByRole("dialog").count(),
      startAriaDisabled: ariaDisabled ?? "absent",
      alertCount: alerts.length,
      alertDigests: alerts.map((text) =>
        createHash("sha256").update(text.trim()).digest("hex").slice(0, 16),
      ),
      runtime: await runtimeReadinessFacts(page),
    };
  } catch {
    return { unavailable: true };
  }
}

// The server's runtime readiness behind a held-back Start: whether the runtime is available and,
// when it is not, the closed reason code that names the first failed prerequisite (for example an
// unpublished runtime package). A value outside the code shape is reported as unrecognized.
const READINESS_REASON_SHAPE = /^[a-z0-9-]{1,64}$/u;

async function runtimeReadinessFacts(page) {
  try {
    const response = await page.request.get(
      "/api/coding-workbench/runtime/readiness?requestedMode=governed-assist",
      { timeout: 10_000 },
    );
    if (!response.ok()) return { readiness: `http-${String(response.status())}` };
    const body = await response.json();
    return {
      runtimeAvailable: body.runtimeAvailable === true,
      runtimeUnavailableReason: readinessReasonCode(body.runtimeUnavailableReason),
    };
  } catch {
    return { readiness: "unreadable" };
  }
}

function readinessReasonCode(reason) {
  if (typeof reason !== "string") return "absent";
  return READINESS_REASON_SHAPE.test(reason) ? reason : "unrecognized";
}

// Whether another element receives a click at the Start button's centre: a closed class, never the
// element or its text.
async function startCovered(start) {
  return start.evaluate((button) => {
    const box = button.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return "no-box";
    const hit = globalThis.document.elementFromPoint(
      box.left + box.width / 2,
      box.top + box.height / 2,
    );
    if (hit === null) return "outside-viewport";
    return hit === button || button.contains(hit) ? "clickable" : "covered";
  });
}

// Clicks Start and returns the started run's id. The response wait is settled into a value at once,
// so a missing start request is a reported failure rather than an unhandled rejection that ends the
// process before any report runs.
async function startRun(page, repository, project, phase) {
  const response = page
    .waitForResponse(
      (candidate) =>
        candidate.request().method() === "POST" &&
        candidate.url().endsWith("/api/coding-workbench/runtime/runs"),
    )
    .then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
  try {
    await page
      .getByRole("button", { name: "Start coding run", exact: true })
      .click({ timeout: START_CLICK_TIMEOUT_MS });
    const settled = await response;
    if ("error" in settled) throw settled.error;
    return await startedRunId(Promise.resolve(settled.value));
  } catch (error) {
    const guard = await startGuardFacts(page);
    process.stderr.write(`customer-shape ${phase} start guard: ${JSON.stringify(guard)}\n`);
    reportWorkbenchFolder(await workbenchFolderFacts(page, repository, project), phase);
    throw error;
  }
}

function reportWorkbenchFolder(facts, phase) {
  process.stderr.write(`customer-shape ${phase} workbench folder: ${JSON.stringify(facts)}\n`);
}

// The run starts in the folder the chooser shows. Start only once it shows the provisioned
// repository: the Yarn project around it holds the installed runtime and is refused before spawn.
async function expectWorkbenchOnRepository(page, repository, project, phase) {
  try {
    await expect(repositoryChooser(page)).toContainText(basename(repository), {
      timeout: WORKBENCH_FOLDER_TIMEOUT_MS,
    });
  } catch (error) {
    reportWorkbenchFolder(await workbenchFolderFacts(page, repository, project), phase);
    throw error;
  }
}

async function runTurn(
  page,
  repository,
  scpRepository,
  project,
  pairingSecret,
  phase,
  onActivated,
) {
  const expectToolCall = phase === "tool-proof";
  await pairWorkbench(page, repository, pairingSecret);
  await activateModel(page);
  onActivated();
  const scpBound = await page.request.post("/api/task-workspaces", {
    headers: CSRF,
    data: {
      root: scpRepository,
      taskId: `scp-origin-${phase}`,
      baseBranch: "main",
      requestedBy: "customer-shape-lane",
    },
  });
  if (!scpBound.ok()) throw new Error(`scp-like origin binding failed (HTTP ${scpBound.status()})`);
  await provision(page, repository, `customer-shape-${phase}`);
  await selectAskForApproval(page);
  await page
    .getByLabel("Task instructions")
    .fill(
      expectToolCall
        ? "Discover README.md in this repository, then briefly confirm the Workbench is ready."
        : "Reply briefly to confirm that the Workbench is ready.",
    );
  await expectWorkbenchOnRepository(page, repository, project, phase);
  const runId = await startRun(page, repository, project, phase);
  try {
    await expectTurnOutcome(page, phase);
  } catch (error) {
    reportWorkbenchFolder(await workbenchFolderFacts(page, repository, project), phase);
    throw error;
  }
  return runId;
}

async function expectTurnOutcome(page, phase) {
  if (phase === "failure-proof" || phase === "truncation-proof") {
    const failure =
      phase === "truncation-proof"
        ? /The model response stream (?:ended before this step completed|stopped before the turn completed)/u
        : /The model (?:gateway did not complete this step|provider rejected this turn)/u;
    // The turn's card names the failure and keeps what to do behind its own disclosure.
    const advice = page.getByText(failure).first();
    await expect(advice).toBeAttached({ timeout: 45_000 });
    if (!(await advice.isVisible()))
      await page.getByRole("button", { name: "What to do" }).first().click();
    await expect(advice).toBeVisible();
    return;
  }
  await expect(page.getByText(CUSTOMER_SHAPE_REPLY, { exact: true })).toBeVisible({
    timeout: TURN_TIMEOUT_MS,
  });
}

function assertGatewayEvidence(twin, firstRequest, lines, runId, phase) {
  const operations = new Set(lines.map((line) => line.op));
  for (const required of [
    "coding-sidecar.gateway.request-validated",
    "chat.request.compatibility-retry",
  ]) {
    if (!operations.has(required)) throw new Error(`missing Activity Log operation ${required}`);
  }
  const requestEvidence = assertCompatibleRequests(twin, firstRequest);
  if (phase === "truncation-proof") {
    assertTruncatedStream(twin, firstRequest);
    return;
  }
  if (phase === "failure-proof") return;
  if (phase === "proxy-reinsertion-proof") assertProxyReinsertion(twin, firstRequest, lines);
  if (phase === "qualification" && !requestEvidence.delayedAcceptedStream) {
    throw new Error("twin did not delay the accepted streaming request");
  }
  const usage = lines.find(
    (line) =>
      line.op === "coding-sidecar.gateway.usage-settled" &&
      ["provider-reported", "streamed-byte-estimate", "output-byte-estimate"].includes(
        line.source,
      ) &&
      Number.isInteger(line.completionTokens) &&
      line.completionTokens > 0 &&
      line.parentCorrelationId === runId,
  );
  if (usage === undefined) throw new Error("answered turn lacks settled usage evidence");
}

function assertCompatibleRequests(twin, firstRequest) {
  const evidence = customerShapeRequestEvidence(twin.requests, firstRequest);
  if (!evidence.rejectedOptionalField) {
    throw new Error("twin did not reject the optional streaming field");
  }
  if (!evidence.compatibleRetry) {
    throw new Error("twin did not receive a compatible streaming retry");
  }
  return evidence;
}

function assertProxyReinsertion(twin, firstRequest, lines) {
  const retriedWithoutStreaming = lines.some(
    (line) => line.op === "chat.request.compatibility-retry" && line.omittedField === "stream",
  );
  const acceptedBuffered = twin.requests
    .slice(firstRequest)
    .some((request) => request.stream === false);
  if (!retriedWithoutStreaming || !acceptedBuffered) {
    throw new Error("LiteLLM reinsertion did not reach a buffered answer");
  }
}

function assertTruncatedStream(twin, firstRequest) {
  if (!twin.requests.slice(firstRequest).some((request) => request.truncated === true)) {
    throw new Error("twin did not close the accepted stream without a terminal frame");
  }
}

function assertToolRoundTrip(twin, firstRequest) {
  if (!completedToolRoundTripEvidence(twin.requests, firstRequest)) {
    throw new Error("the governed discovery did not complete after its emitted tool call");
  }
}

function forbiddenReportValues(project, stateDir, configPath, twin) {
  return [
    CUSTOMER_SHAPE_API_KEY,
    CUSTOMER_SHAPE_REPLY,
    "Synthetic partial reply.",
    "Reply briefly to confirm that the Workbench is ready.",
    project,
    // The temporary directory's alias form (macOS `/var` for `/private/var`) stays forbidden too.
    join(tmpdir(), basename(project)),
    stateDir,
    configPath,
    twin.baseUrl,
  ];
}

function openWorkbenchPage(browser, port) {
  return browser.newPage({
    baseURL: `http://127.0.0.1:${String(port)}`,
    viewport: { width: 1440, height: 1400 },
  });
}

async function assertPhaseEvidence(context, stateDir, firstRequest, runId, phase) {
  const { project, configPath, twin } = context;
  const expectFailure = phase === "failure-proof" || phase === "truncation-proof";
  if (expectFailure) await awaitProjectedTurnFailure(stateDir, runId);
  else await awaitSettledUsage(stateDir, runId);
  const lines = activityLogLines(stateDir);
  assertGatewayEvidence(twin, firstRequest, lines, runId, phase);
  if (phase === "tool-proof") assertToolRoundTrip(twin, firstRequest);
  if (expectFailure)
    assertAnalyzableFailure(
      project,
      stateDir,
      lines,
      runId,
      forbiddenReportValues(project, stateDir, configPath, twin),
    );
}

async function qualifyInstalled(context, stateDir, phase, configureTwin) {
  const { project, configPath, twin, repository, scpRepository } = context;
  const port = await reservePort();
  const pairingSecret = randomBytes(32).toString("hex");
  const cli = lifecycle(project, stateDir, port, configPath, pairingSecret);
  // Until activation settles, a failure report also shows the activation's own requests.
  let firstRequest = twin.requests.length;
  const onActivated = () => {
    firstRequest = twin.requests.length;
    configureTwin();
  };
  let started = false;
  let browser;
  try {
    cli("start");
    started = true;
    const health = await globalThis.fetch(`http://127.0.0.1:${String(port)}/api/health`);
    if (!health.ok) throw new Error(`installed UI unhealthy (HTTP ${health.status})`);
    browser = await chromium.launch({ headless: true });
    const page = await openWorkbenchPage(browser, port);
    const runId = await runTurn(
      page,
      repository,
      scpRepository,
      project,
      pairingSecret,
      phase,
      onActivated,
    );
    await assertPhaseEvidence(context, stateDir, firstRequest, runId, phase);
  } catch (error) {
    reportQualificationFailure(stateDir, twin, firstRequest, phase);
    throw error;
  } finally {
    await browser?.close();
    if (started) cli("stop");
  }
}

// Every phase starts its own installed server over the same staged install and twin, and arms its
// twin behaviour only once the model is activated (see `activateModel`).
async function qualifyPhase(context, phase, configureTwin) {
  const stateDir = mkdtempSync(join(homedir(), `.keiko-customer-shape-${phase}-state-`));
  try {
    await qualifyInstalled(context, stateDir, phase, configureTwin);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
}

async function qualifyPhases(context) {
  const { twin } = context;
  await qualifyPhase(context, "qualification", () => twin.delayAcceptedStreamingBy(35_000));
  twin.delayAcceptedStreamingBy(0);
  await qualifyPhase(context, "tool-proof", () => twin.planSingleWorkspaceDiscovery());
  await qualifyPhase(context, "proxy-reinsertion-proof", () =>
    twin.simulateProxyStreamOptionReinsertion(),
  );
  twin.stopProxyStreamOptionReinsertion();
  await qualifyPhase(context, "truncation-proof", () => twin.truncateNextAcceptedStream());
  await qualifyPhase(context, "failure-proof", () => twin.rejectAllStreaming());
}

function reportQualification(start) {
  process.stdout.write(
    `customer-shape qualification ok: staged Yarn install, local LiteLLM twin, visible Workbench reply, governed read-tool round trip, proxy stream-option reinsertion fallback, truncated stream rejection, typed failure, body-free Activity Log (${Math.round(performance.now() - start)}ms).\n`,
  );
}

// The registry serves the reviewed root unchanged. Derive the descriptor checks
// from this same tree without building a replacement package on the Mac.
export function reviewedCustomerRoot(release) {
  assertNpmReleaseTarball(release.tarballPath, release.sha256);
  const plan = prepareRuntimeStagingPlan();
  return {
    tarballPath: release.tarballPath,
    manifest: plan.rootManifest,
    bundledManifests: plan.packages.map((entry) => entry.stagedManifest),
    cleanup() {
      /* The release operator owns this archive. */
    },
  };
}

async function main(release) {
  const start = performance.now();
  // Canonical, as Keiko registers a project: macOS's temporary directory is reached through the
  // `/var` alias of `/private/var`. The saved Workbench window below names this repository the way
  // the product stores a selection (a registered, canonical path); an alias never matches the
  // canonical root of the task workspace bound to it (#4271).
  const project = realpathSync(mkdtempSync(join(tmpdir(), "keiko-customer-shape-yarn-")));
  const twin = await startCustomerShapeLiteLlmTwin();
  let artifact;
  try {
    const configPath = join(project, "gateway.json");
    writeCustomerShapeGatewayConfig(configPath, twin.baseUrl);
    const repository = join(project, "synthetic-repository");
    createRepository(repository, "https://code.example.invalid/team/synthetic.git");
    const scpRepository = join(project, "synthetic-scp-repository");
    createRepository(scpRepository, "git@code.example.invalid:team/synthetic.git");
    const vendorTmp = persistentVendorSeedDir();
    // The qualify script runs after an explicit build; stage exactly that built package without
    // invoking the full prepack chain again. Publish still runs prepack independently.
    process.env.KEIKO_SMOKE_PACK_IGNORE_SCRIPTS = "1";
    const seeded = seedThenPack(
      vendorTmp,
      release && { packRoot: () => reviewedCustomerRoot(release) },
    );
    artifact = seeded.artifact;
    seedVendoredRegistry(vendorTmp, undefined, artifact.manifest, seeded.vendored);
    await installIntoWithYarn(project, artifact, seeded.vendored);
    if (release) assertNpmReleaseTarball(artifact.tarballPath, release.sha256);
    await qualifyPhases({ project, configPath, twin, repository, scpRepository });
    reportQualification(start);
  } finally {
    await twin.close();
    artifact?.cleanup();
    rmSync(project, { recursive: true, force: true });
  }
}

export function installCandidateWithNpm(project, artifact, runtime) {
  const archive = readFileSync(artifact.tarballPath);
  const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
  const npm = hostNpmInvocation(resolveHostExecutable("npm"));
  run(
    npm.command,
    [
      ...npm.args,
      "install",
      artifact.tarballPath,
      "--include=optional",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--registry=https://registry.npmjs.org/",
      "--cache",
      join(project, "npm-cache"),
    ],
    { cwd: project, timeout: 600_000 },
  );
  const installedPath = npmRuntimeInstalledPath({
    lockfile: readJson(join(project, "package-lock.json")),
    product: artifact.manifest,
    productIntegrity: integrity,
    runtime,
  });
  const manifestPath = join(project, installedPath, "package.json");
  const installed = readJson(manifestPath);
  if (installed.name !== runtime.name || installed.version !== runtime.version) {
    throw new Error("npm did not install the verified runtime package");
  }
  assertUniqueRuntimeLookup(project, artifact.manifest.name, runtime.name, manifestPath);
  return sha256(archive);
}

export function assertUniqueRuntimeLookup(project, productName, runtimeName, manifestPath) {
  const require = createRequire(join(project, "node_modules", productName, "package.json"));
  const matches = new Set(
    (require.resolve.paths(runtimeName) ?? [])
      .map((directory) => join(directory, runtimeName, "package.json"))
      .filter((path) => existsSync(path))
      .map((path) => realpathSync(path)),
  );
  if (matches.size !== 1 || !matches.has(realpathSync(manifestPath))) {
    throw new Error("the installed Keiko could discover a different npm runtime package");
  }
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

async function prepareNpmRuntimeSession(port, pairingSecret, runtime, progress, deadline) {
  progress.stage = "app-session";
  const session = await beforeLabRequestDeadline(deadline, (options) =>
    openApiSession(
      `http://127.0.0.1:${port}`,
      {
        KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: pairingSecret,
      },
      options,
    ),
  );
  const request = (method, path, body, { timeoutMs = TURN_TIMEOUT_MS } = {}) =>
    beforeLabRequestDeadline(Math.min(deadline, Date.now() + timeoutMs), (options) =>
      session.request(method, path, body, options),
    );
  const mode = "supervised-coding";
  progress.stage = "runtime-readiness";
  const ready = await request(
    "GET",
    `/api/coding-workbench/runtime/readiness?requestedMode=${mode}`,
  );
  assertNpmRuntimeReadiness(ready, runtime.opencodeVersion);
  progress.stage = "model-activation";
  const activated = await request(
    "POST",
    "/api/gateway/readiness",
    { modelId: CUSTOMER_SHAPE_MODEL },
    { timeoutMs: 30_000 },
  );
  await assertCustomerShapeModelActivation(
    activated.status,
    CUSTOMER_SHAPE_MODEL,
    () => activated.json,
  );
  return { session, mode };
}

export async function admitNpmRuntime(port, pairingSecret, repository, runtime, progress) {
  const deadline = Date.now() + TURN_TIMEOUT_MS;
  const { session, mode } = await prepareNpmRuntimeSession(
    port,
    pairingSecret,
    runtime,
    progress,
    deadline,
  );
  progress.stage = "workspace-selection";
  await selectLabCheckout(
    npmWorkspaceSelectionPost(progress, (path, body) =>
      session.requestResponse("POST", path, body, deadline),
    ),
    repository,
    "main",
  );
  delete progress.workspaceSelection;
  progress.stage = "run-start";
  const started = await assertNpmRuntimeRunStart(
    () =>
      requestRunStart(
        { request: (method, path, body) => session.requestResponse(method, path, body, deadline) },
        {
          repository,
          text: "Reply briefly without using a tool or changing any file.",
          mode: { id: mode, label: "Supervised workspace" },
          model: CUSTOMER_SHAPE_MODEL,
        },
      ),
    (failure, requestId) => {
      progress.runStartFailure = failure;
      progress.startRequestId = requestId;
    },
  );
  const { runId } = started;
  progress.runId = runId;
  progress.stage = "run-observation";
  progress.snapshot = started;
  const snapshot = await watchRunWithCleanup(session, runId, { approve: "none", deadline });
  progress.snapshot = snapshot;
  if (snapshot?.state !== "succeeded") throw new Error("the installed runtime did not succeed");
  return runId;
}

async function qualifyNpmInstall(project, stateDir, target, runtime, progress, deferCleanup) {
  progress.stage = "server-start";
  const config = join(project, "gateway.json");
  const port = await reservePort();
  const pairingSecret = randomBytes(32).toString("hex");
  const cli = lifecycle(project, stateDir, port, config, pairingSecret, { npmRuntime: true });
  const twin = await startCustomerShapeLiteLlmTwin();
  deferCleanup("twin-close", () => twin.close());

  writeCustomerShapeGatewayConfig(config, twin.baseUrl);
  const repository = join(project, "synthetic-repository");
  createRepository(repository, "https://code.example.invalid/team/synthetic.git");
  let needsStop = true;
  deferCleanup("server-stop", () => {
    if (needsStop) cli("stop");
  });
  const startedAt = performance.now();
  try {
    cli("start");
  } catch (error) {
    progress.startFailure = closedNpmStartFailure(error, performance.now() - startedAt, [
      pairingSecret,
      CUSTOMER_SHAPE_API_KEY,
    ]);
    throw error;
  }

  const runId = await admitNpmRuntime(
    port,
    pairingSecret,
    realpathSync(repository),
    runtime,
    progress,
  );
  // Stop the installed server so the success check can read its flushed Activity Log.
  progress.stage = "server-stop";
  cli("stop");
  needsStop = false;
  progress.stage = "admission-evidence";
  assertNpmRuntimeAdmission(activityLogLines(stateDir), target, runId);
}

function npmQualificationArtifact(release, manifest) {
  if (release !== undefined) {
    assertNpmReleaseTarball(release.tarballPath, release.sha256);
    return { tarballPath: release.tarballPath, manifest };
  }
  process.env.KEIKO_SMOKE_PACK_IGNORE_SCRIPTS = "1";
  return packRoot();
}

async function qualifyNpmRuntime(target, receiptPath, release) {
  const platform = platformRuntimePackages[target];
  if (platform?.os !== process.platform || platform?.cpu !== process.arch) {
    throw new Error("the Node runtime does not match the qualification target");
  }
  const manifest = readJson("package.json");
  const runtime = npmRuntimeCandidateIdentity({
    target,
    manifest,
    lockfile: readJson("package-lock.json"),
    register: readJson(CODING_RUNTIME_RELEASES_FILE),
  });
  const commit = run("git", ["rev-parse", "HEAD"]).trim();
  const scratch = realpathSync(mkdtempSync(join(homedir(), ".keiko-npm-runtime-")));
  const stateDir = join(scratch, "state");
  const productSha256 = await withNpmRuntimeFailureEvidence(
    { stateDir, target, receiptPath },
    async (progress, deferCleanup) => {
      deferCleanup("scratch-cleanup", () => rmSync(scratch, { recursive: true, force: true }));
      progress.stage = "package-install";
      const project = join(scratch, "consumer");
      mkdirSync(project);
      writeFileSync(
        join(project, "package.json"),
        '{"name":"keiko-npm-qualification","private":true}',
      );
      const artifact = npmQualificationArtifact(release, manifest);
      deferCleanup("artifact-cleanup", () => artifact.cleanup?.());
      const installedProductSha256 = installCandidateWithNpm(project, artifact, runtime);
      if (release !== undefined && installedProductSha256 !== release.sha256) {
        throw new Error("npm did not install the staged release tarball");
      }
      await qualifyNpmInstall(project, stateDir, target, runtime, progress, deferCleanup);
      return installedProductSha256;
    },
  );
  writeNpmRuntimeReceipt(receiptPath, { commit, target, productSha256, release, runtime });
}

function writeNpmRuntimeReceipt(receiptPath, { commit, target, productSha256, release, runtime }) {
  const receipt = {
    schemaVersion: 1,
    kind: "keiko-npm-runtime-qualification",
    commit,
    target,
    platform: process.platform,
    architecture: process.arch,
    nodeVersion: process.versions.node,
    manifestSha256: sha256(readFileSync("package.json")),
    lockfileSha256: sha256(readFileSync("package-lock.json")),
    productSha256,
    productOrigin: release === undefined ? "temporary-candidate" : "staged-release",
    runtime,
    admission: "succeeded",
  };
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx" });
}

if (isMainModule(import.meta.url)) {
  const [mode, target, receiptPath, tarballPath, productSha256] = process.argv.slice(2);
  if (mode === "--npm-runtime-target" && process.argv.length === 5) {
    await qualifyNpmRuntime(target, receiptPath);
  } else if (mode === "--npm-runtime-release" && process.argv.length === 7) {
    await qualifyNpmRuntime(target, receiptPath, {
      tarballPath: resolve(tarballPath),
      sha256: productSha256,
    });
  } else if (mode === "--customer-shape-release" && process.argv.length === 5) {
    customerShapeRipgrepEnvironment();
    await main({ tarballPath: resolve(target), sha256: receiptPath });
  } else if (mode === undefined) {
    // Fail before packing when the earlier qualification's ripgrep is not provisioned.
    customerShapeRipgrepEnvironment();
    await main();
  } else {
    throw new Error(
      "usage: qualify-coding-workbench-customer-shape [--customer-shape-release TARBALL SHA256 | --npm-runtime-target TARGET FILE | --npm-runtime-release TARGET FILE TARBALL SHA256]",
    );
  }
}

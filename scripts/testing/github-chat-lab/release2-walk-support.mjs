import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import {
  createDefaultChatCapability,
  parseGatewayConfig,
  toolCallingConfigurationFingerprint,
} from "@oscharko-dev/keiko-model-gateway";
import { sealProviderApiKeys } from "@oscharko-dev/keiko-server/credential-vault";
import { buildUiHandlerDeps } from "../../../packages/keiko-server/dist/index.js";
import { SESSION_PAIRING_LAUNCHER_SECRET_ENV } from "../../../packages/keiko-server/dist/coding-app-session/launcherSessionPairingPort.js";
import { probeGatewayToolCalling } from "../../../packages/keiko-server/dist/gateway-tool-calling-probe.js";
import { openBrowser } from "../jira-chat-lab/browser-read.mjs";
import { redeemWorkflowBrowserSession } from "../jira-chat-lab/browser-workflow-turn.mjs";
import { LabError, labFailure, privateLabRoot, requireLab } from "./lab-session.mjs";
import {
  composeWithRuntimeListener,
  labActivityLog,
  selectPort,
  serveProduct,
  systemProgramPaths,
} from "./settings-browser.mjs";

/**
 * Shared machinery of the Release 2 and Milestone 2 lab walks: argument parsing, the verified local
 * model, the ordinary product on one registered project, the paired browser, Git fixtures, the
 * receipt line and the failure line. Every line a walk prints stays body-free.
 */

const REPOSITORY_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const CLI_ENTRY = join(REPOSITORY_ROOT, "dist", "cli", "index.js");
const LOCAL_MODEL_ENDPOINT = "http://127.0.0.1:11434/v1";
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u;

export const DEFAULT_MODEL = "keiko-gemma4-31b-8bit";
export const WALK_MODES = Object.freeze([
  "governed-assist",
  "supervised-coding",
  "autonomous-delivery",
]);
export const CSRF_HEADERS = Object.freeze({ "X-Keiko-CSRF": "1" });
export const TERMINAL_RUN_STATES = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "taken-over",
  "recovery-required",
]);

export const walkLog = (entry) => console.log(JSON.stringify(entry));

export function sha256Json(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function fileDigest(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** The commit of the code under test, as the receipt's `build`. */
export function repositoryBuild() {
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: REPOSITORY_ROOT,
    encoding: "utf8",
  }).trim();
}

function takeToken(token, shape, parsed) {
  if (token.startsWith("--model=")) parsed.model = token.slice("--model=".length);
  else if (shape.flags?.includes(token)) parsed.flags.add(token);
  else if (shape.modes !== undefined && shape.modes !== "none" && WALK_MODES.includes(token))
    parsed.modes.push(token);
  else throw new LabError("walk-arguments");
}

function chosenModes(modes, kind) {
  const unique = new Set(modes);
  requireLab(unique.size === modes.length, "walk-arguments");
  if (kind === "one") requireLab(modes.length === 1, "walk-arguments");
  if (kind === "optional") requireLab(modes.length <= 1, "walk-arguments");
  if (modes.length > 0) return modes;
  return kind === "filter" ? [...WALK_MODES] : [];
}

/**
 * The private session folder comes first, then (per `shape.modes`: none, filter, one or optional)
 * access modes, the walk's own `shape.flags` and `--model=<id>`. The model falls back to
 * `LAB_MODEL`, then to the default. Anything else is a usage error.
 */
export function parseWalkArguments(argv, shape = {}, environment = process.env) {
  const [directory, ...rest] = argv;
  requireLab(typeof directory === "string" && directory.length > 0, "walk-arguments");
  requireLab(!directory.startsWith("--"), "walk-arguments");
  const parsed = { model: undefined, flags: new Set(), modes: [] };
  for (const token of rest) takeToken(token, shape, parsed);
  const model = parsed.model ?? environment.LAB_MODEL ?? DEFAULT_MODEL;
  requireLab(MODEL_PATTERN.test(model), "walk-arguments");
  return {
    directory,
    model,
    flags: parsed.flags,
    modes: chosenModes(parsed.modes, shape.modes ?? "none"),
  };
}

/**
 * Private paths, credentials and the home folder never reach a line: each `[value, label]` pair is
 * replaced, then the message is bounded.
 */
export function safeMessage(error, redactions = [], limit = 600) {
  const text = error instanceof LabError ? error.message : String(error?.message ?? error);
  return [...redactions, [homedir(), "~"]]
    .reduce(
      (value, [secret, label]) =>
        typeof secret === "string" && secret.length > 0 ? value.replaceAll(secret, label) : value,
      text,
    )
    .slice(0, limit);
}

export function refusalLine(phase, error, { redact = [], message = true } = {}) {
  return {
    phase,
    outcome: "refused",
    reason: labFailure(error),
    errorType: error instanceof Error ? error.name : "unknown",
    ...(message ? { message: safeMessage(error, redact) } : {}),
  };
}

/** The refusal line of a walk that stopped, and a non-zero exit. */
export function failWalk(tracker, error, options) {
  walkLog(refusalLine(tracker.phase, error, options));
  process.exitCode = 1;
}

/**
 * Runs `spec.run` only when the file is the entry point. A start without the walk's arguments
 * prints one usage line and exits non-zero before anything is touched.
 */
export async function runWalkCommand(source, spec) {
  if (process.argv[1] === undefined || pathToFileURL(process.argv[1]).href !== source) return;
  let args;
  try {
    args = parseWalkArguments(process.argv.slice(2), spec.shape);
  } catch (error) {
    if (!(error instanceof LabError)) throw error;
    process.stderr.write(`${spec.usage}\n`);
    process.exitCode = 2;
    return;
  }
  const tracker = { phase: "probe" };
  try {
    await spec.run({ ...args, root: privateLabRoot(args.directory), tracker });
  } catch (error) {
    failWalk(tracker, error, { redact: [[args.directory, "<lab>"]] });
  }
}

/**
 * Lab-side Git never signs: a commit, merge or tag it makes is synthetic, so the operator's global
 * signing setup must never apply to it.
 */
const NEVER_SIGN = ["-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];

export function gitIn(cwd, args) {
  return execFileSync("git", [...NEVER_SIGN, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

export function gitSucceeds(cwd, args) {
  try {
    gitIn(cwd, args);
    return true;
  } catch {
    return false;
  }
}

export function configureGitIdentity(path) {
  gitIn(path, ["config", "user.name", "Lab Author"]);
  gitIn(path, ["config", "user.email", "lab@example.invalid"]);
  gitIn(path, ["config", "commit.gpgsign", "false"]);
}

export function commitFile(path, file, content, subject) {
  mkdirSync(join(path, file, ".."), { recursive: true });
  writeFileSync(join(path, file), content);
  gitIn(path, ["add", "--", file]);
  gitIn(path, ["commit", "--quiet", "-m", subject]);
}

/** A bare non-GitHub remote on `main` and the seed clone that filled it with `files`. */
export function bareRemoteWithSeed(work, { remoteName, seedName, files }) {
  const remote = join(work, remoteName);
  gitIn(work, ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
  const seed = join(work, seedName);
  gitIn(work, ["clone", "--quiet", remote, seed]);
  configureGitIdentity(seed);
  gitIn(seed, ["checkout", "--quiet", "-B", "main"]);
  for (const [file, content, subject] of files) commitFile(seed, file, content, subject);
  gitIn(seed, ["push", "--quiet", "-u", "origin", "main"]);
  return { remote, seed };
}

export function cloneWithIdentity(work, remote, name) {
  const path = join(work, name);
  gitIn(work, ["clone", "--quiet", remote, path]);
  configureGitIdentity(path);
  return path;
}

/** The local model, verified for tool calling by a real probe, as a gateway configuration. */
export async function localGatewayConfig(modelId, { maxOutputTokens = 8192 } = {}) {
  const provider = {
    modelId,
    baseUrl: LOCAL_MODEL_ENDPOINT,
    apiKey: "local-ollama",
    timeoutMs: 120_000,
    maxRetries: 0,
    retryBaseDelayMs: 1,
  };
  const capability = {
    ...createDefaultChatCapability(modelId),
    toolCalling: true,
    streaming: true,
    structuredOutput: true,
    workflowEligible: true,
    preferredUseCases: ["Chat", "Coding"],
    supportsResponseFormat: true,
    contextWindow: 65536,
    maxOutputTokens,
  };
  const raw = { providers: [provider], capabilities: [capability] };
  const status = await probeGatewayToolCalling(parseGatewayConfig(raw), provider);
  walkLog({ phase: "local-model-tool-probe", status, modelId });
  requireLab(status === "verified", "real-local-tool-calling-unverified");
  capability.toolCallingVerification = {
    status: "verified",
    checkedAt: new Date().toISOString(),
    probe: "gateway-tool-calling-v1",
    configurationFingerprint: toolCallingConfigurationFingerprint(provider),
  };
  return raw;
}

/** The product's own configuration file in the run's state folder; the key is sealed unless `seal` is off. */
function writeConfigFile(directory, config, seal = true) {
  const configFile = join(directory, "keiko.config.json");
  const providers = seal
    ? sealProviderApiKeys({
        configPath: configFile,
        env: { KEIKO_OS_KEYCHAIN: "off" },
        raw: { providers: config.providers },
      })
    : config.providers;
  writeFileSync(configFile, JSON.stringify({ ...config, providers }), { flag: "wx", mode: 0o600 });
}

function productEnvironment(directory, port, secret, { devLane, hostEnvironment, runtimeEnv }) {
  return {
    ...(hostEnvironment
      ? {
          PATH: [dirname(process.execPath), ...systemProgramPaths()].join(delimiter),
          HOME: homedir(),
          GIT_TERMINAL_PROMPT: "0",
        }
      : {}),
    KEIKO_STATE_DIR: directory,
    KEIKO_MEMORY_DIR: join(directory, "memory"),
    KEIKO_OS_KEYCHAIN: "off",
    KEIKO_UI_PORT: String(port),
    ...(devLane ? { KEIKO_CODING_RUNTIME_DEV_LANE: "1" } : {}),
    ...runtimeEnv,
    KEIKO_CLI_BIN_PATH: CLI_ENTRY,
    [SESSION_PAIRING_LAUNCHER_SECRET_ENV]: secret,
  };
}

/**
 * The ordinary product on one registered project, bound to this run's log. `devLane` starts the
 * Coding runtime, `fileDialog` replaces the native folder chooser, and `hostEnvironment: false`
 * hands the product no PATH and HOME.
 */
async function startWalkProduct(directory, port, secret, projectPath, options = {}) {
  const { devLane = false, fileDialog, hostEnvironment = true } = options;
  const { activityLog, closeLog } = labActivityLog(directory);
  const { deps, runtimeLoopback } = await composeWithRuntimeListener(devLane, (runtimeEnv) => {
    const composed = buildUiHandlerDeps({
      configPath: join(directory, "keiko.config.json"),
      evidenceDir: join(directory, "evidence"),
      uiDbPath: join(directory, "ui.db"),
      env: productEnvironment(directory, port, secret, { devLane, hostEnvironment, runtimeEnv }),
      activityLog,
    });
    if (fileDialog !== undefined) composed.nativeFileDialog = { adapter: fileDialog };
    composed.store.createProject(projectPath);
    return composed;
  });
  return await serveProduct(deps, port, { activityLog, closeLog, runtimeLoopback });
}

/**
 * The system folder chooser, replaced: it answers with `next` (cancelled until a walk sets paths)
 * and counts how often the product opened it.
 */
export function scriptedFileChooser() {
  const chooser = { next: { cancelled: true, paths: [] }, opened: 0 };
  chooser.adapter = {
    open: () => {
      chooser.opened += 1;
      return Promise.resolve(chooser.next);
    },
    cancel: () => undefined,
  };
  return chooser;
}

async function activateModel(page, modelId, code) {
  const activation = await page.request.post("/api/gateway/readiness", {
    headers: CSRF_HEADERS,
    data: { modelId, options: { probes: ["chat"] } },
  });
  requireLab(activation.ok(), code);
}

/**
 * One product, one paired browser and the activated model for the duration of `run`; both are shut
 * down afterwards. `run` receives the page and the pairing context.
 */
export async function withProductBrowser(options, run) {
  const { tracker, directory, projectPath, config, modelId, activationCode } = options;
  const port = await selectPort();
  const secret = randomBytes(32).toString("hex");
  const ctx = { origin: `http://127.0.0.1:${String(port)}`, secret, projectPath };
  writeConfigFile(directory, config, options.seal ?? true);
  tracker.phase = options.launchPhase ?? "launch";
  const stop = await startWalkProduct(directory, port, secret, projectPath, options.product);
  try {
    const { browser, page } = await openBrowser(undefined, ctx.origin);
    try {
      tracker.phase = options.pairPhase ?? "pair";
      await redeemWorkflowBrowserSession(page, ctx);
      await activateModel(page, modelId, activationCode);
      return await run({ page, ctx });
    } finally {
      await browser.close();
    }
  } finally {
    await stop();
  }
}

/** The Local Knowledge window opens over everything else; a person minimizes it first. */
export async function minimizeLocalKnowledge(page, { required = false } = {}) {
  const knowledge = page.getByRole("region", { name: /^Local Knowledge(?: —.*)?$/u });
  if (!required && !(await knowledge.isVisible().catch(() => false))) return;
  await knowledge
    .getByRole("button", { name: "Minimize Local Knowledge window", exact: true })
    .press("Enter");
}

export async function chooseOption(scope, kind, name, value) {
  const control = scope.getByRole(kind, { name, exact: true });
  await control.waitFor();
  if ((await control.textContent())?.trim() === value) return;
  await control.click();
  await scope.page().getByRole("option", { name: value, exact: true }).click();
}

/** The Workbench's model picker: choose the run's model unless it already shows it. */
export async function chooseCodingModel(page, wb, modelId) {
  const models = wb.getByRole("combobox", { name: "Coding model" });
  if (!(await models.isVisible().catch(() => false))) return;
  if (((await models.textContent()) ?? "").includes(modelId)) return;
  await models.click();
  await page
    .getByRole("option", { name: new RegExp(modelId, "u") })
    .first()
    .click();
}

export function waitForRunAdmission(page) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/coding-workbench/runtime/runs",
  );
}

export function runIdOf(payload) {
  return payload.runId ?? payload.snapshot?.runId ?? payload.id;
}

export async function readRunSnapshot(page, id) {
  const response = await page.request.get(`/api/coding-workbench/runtime/runs/${id}`);
  const body = await response.json();
  return body.snapshot ?? body;
}

/** A private folder under the validated session folder, for pictures and work copies. */
export function privateWorkFolder(root, name) {
  return mkdtempSync(join(root, `${name}-`));
}

export function allChecksTrue(checks) {
  return Object.values(checks).every((value) => value === true);
}

/** The receipt line of a walk that reports named checks, and its exit code. */
export function reportChecks(build, model, checks) {
  const passed = allChecksTrue(checks);
  walkLog({ phase: "receipt", build, model, checks, passed });
  process.exitCode = passed ? 0 : 1;
  return passed;
}

/** The digest covers every field written before it; the evidence file stays private to the session. */
export function sealReceipt(root, fileName, receipt) {
  receipt.digest = sha256Json(receipt);
  writeFileSync(join(root, fileName), `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  return receipt;
}

export function outcomeOf(result) {
  const last = result.writes.at(-1);
  return { outcome: last?.outcome ?? "none", reason: last?.reason ?? "none" };
}

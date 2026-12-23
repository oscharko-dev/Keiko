// Shared helpers for the Coding Workbench live-lab drivers (command reference: README.md in this
// directory; reproduction guide: docs/qa/coding-workbench-lab/README.md).
// Lab tooling for a local operator: it records no prompts, model output or credentials, and the one
// credential it needs, the dev server's launcher secret, is read from the environment only.
// The drivers act as the local operator, so they fail closed: an approval policy and a lab
// repository are always named explicitly, and no driver ever runs against whichever workspace the
// dev server happens to have selected.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { parseArgs } from "node:util";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
/** Where the reproduction guide and the command reference live, relative to the Keiko checkout. */
export const LAB_GUIDE = "docs/qa/coding-workbench-lab/README.md";
export const LAB_COMMANDS = "scripts/testing/coding-workbench-lab/README.md";
/** The `package.json` name of tests/fixtures/coding-workbench-lab/ledger-lab and every copy of it. */
export const LAB_REPOSITORY_NAME = "ledger-lab";
export const DEFAULT_BASE_URL = "http://127.0.0.1:1983";
export const CSRF_HEADERS = Object.freeze({
  "content-type": "application/json",
  "x-keiko-csrf": "1",
});
/**
 * For requests that Playwright sends. It keeps connections open and uses them again, also one that
 * the server is closing just then, and that reads like a defect of the product. A single request
 * without this header leaves such a connection behind for the others of its browser context.
 */
export const OWN_CONNECTION = Object.freeze({ connection: "close" });
export const OWN_CONNECTION_CSRF_HEADERS = Object.freeze({ ...CSRF_HEADERS, ...OWN_CONNECTION });
// The runtime state machine (packages/keiko-contracts coding-workbench-runtime.ts) has no step after these.
export const TERMINAL_STATES = Object.freeze([
  "succeeded",
  "failed",
  "cancelled",
  "taken-over",
  "recovery-required",
]);
export const MODES = Object.freeze([
  { label: "Ask for approval", id: "governed-assist" },
  { label: "Supervised workspace", id: "supervised-coding" },
  { label: "Full access", id: "autonomous-delivery" },
]);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const TASKS_FILE = new URL("./tasks.json", import.meta.url);
const MIN_RUN_SUFFIX_LENGTH = 6;
const MAX_LAB_REQUEST_TIMEOUT_MS = 2_147_483_647;
const CORRELATION_HEADER = "x-keiko-correlation-id";

/** A mistake in how the operator invoked a script: reported as usage, exit code 2. */
export class UsageError extends Error {}

export class LabRequestDeadlineError extends Error {
  constructor() {
    super("the Coding Workbench request deadline expired");
  }
}

// Playwright's request errors embed their call log, request headers included (#4120).
const SECRET_HEADER = /\b((?:set-)?cookie|(?:proxy-)?authorization)(\s*[:=]\s*)[^\r\n]*/giu;
// A header serialized as JSON quotes its name, so the separator follows a quote; only its value, a
// whole array of values included, is replaced and the rest of the document stays readable (#4126
// review). A bare array element never starts with a quote, so every element has one parse and an
// unterminated array cannot backtrack exponentially.
const QUOTED_SECRET_HEADER =
  /(["'])((?:set-)?cookie|(?:proxy-)?authorization)\1(\s*:\s*)(?:\[(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\]"'\r\n])*\]|(["'])(?:\\.|(?!\4)[^\\\r\n])*\4|[^,}\r\n]*)/giu;
const UNREACHABLE = /\b(ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENOTFOUND|ETIMEDOUT)\b/u;

/** Replaces the value of every cookie and authorization header line in `text`. */
export function redactSecretHeaders(text) {
  return text
    .replace(QUOTED_SECRET_HEADER, "$1$2$1$3$4[redacted]$4")
    .replace(SECRET_HEADER, "$1$2[redacted]");
}

export function errorMessage(error) {
  return redactSecretHeaders(error instanceof Error ? error.message : String(error));
}

/** The one line a script prints for the error that ended it. */
export function labErrorLine(error) {
  if (error instanceof UsageError) return error.message;
  const message = errorMessage(error);
  const unreachable = UNREACHABLE.exec(message);
  return unreachable === null ? `lab: ${message}` : `lab: server unreachable (${unreachable[1]})`;
}

/** Runs a script's async main(); its return value is the process exit code. */
export function runMain(main) {
  main().then(
    (code) => {
      process.exitCode = code ?? 0;
    },
    (error) => {
      console.error(labErrorLine(error));
      process.exitCode = error instanceof UsageError ? 2 : 1;
    },
  );
}

/** Strict option parsing with a built-in --help; `help: true` means the usage text was printed. */
export function parseCli({ argv = process.argv.slice(2), usage, options, positionals = false }) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: { help: { type: "boolean", short: "h" }, ...options },
      allowPositionals: positionals,
      strict: true,
    });
  } catch (error) {
    throw new UsageError(`${errorMessage(error)}\n\n${usage}`);
  }
  const help = parsed.values.help === true;
  if (help) console.log(usage);
  return { help, values: parsed.values, positionals: parsed.positionals };
}

export function log(...parts) {
  console.log(new Date().toISOString().slice(11, 19), ...parts);
}

export function resolveMode(input = MODES[1].label) {
  const wanted = input.trim().toLowerCase();
  const mode = MODES.find((m) => m.id === wanted || m.label.toLowerCase() === wanted);
  if (mode === undefined) {
    const known = MODES.map((m) => `"${m.label}" (${m.id})`).join(", ");
    throw new UsageError(`unknown mode "${input}"; use one of ${known}`);
  }
  return mode;
}

/** The dev server origin, from --base-url, KEIKO_LAB_BASE_URL or the default; loopback http only. */
export function labBaseUrl(override, env = process.env) {
  const raw = override ?? env.KEIKO_LAB_BASE_URL ?? DEFAULT_BASE_URL;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new UsageError(`the base URL is not a URL: ${raw}`);
  }
  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new UsageError(
      `the lab drivers send a pairing attestation, so they only talk to a loopback http dev server (got ${url.origin})`,
    );
  }
  return url.origin;
}

/** The dev server redirects page loads from 127.0.0.1 to localhost, so a browser must use localhost. */
export function browserBaseUrl(baseUrl) {
  const url = new URL(baseUrl);
  if (url.hostname === "127.0.0.1") url.hostname = "localhost";
  return url.origin;
}

export function minutesToMs(value, flag = "--timeout-min") {
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new UsageError(`${flag} must be a positive number of minutes (got "${value}")`);
  }
  return minutes * 60_000;
}

const APPROVAL_POLICIES = Object.freeze({
  all: "the driver approves every permission ask once (wb-ui also applies the change reviews of Ask for approval and allows package scripts)",
  none: "the driver denies every permission ask (wb-ui also rejects the change reviews)",
  ask: "the driver answers nothing; a person decides",
});

/**
 * The approval policy of a run driver. There is no default: a driver that answers the operator's
 * decisions says so on the command line, so a run is never approved silently.
 */
export function parseApprove(value) {
  if (value === undefined) {
    throw new UsageError(
      "pass --approve all|none|ask: all approves every permission ask once (and, in wb-ui, allows package scripts), none denies them, ask leaves them to a person (use it with wb-ui --headed)",
    );
  }
  if (!Object.hasOwn(APPROVAL_POLICIES, value)) {
    throw new UsageError(`--approve must be all, none or ask (got "${value}")`);
  }
  return value;
}

/** What an approval policy means, in words a ledger row can carry. */
export function approvalPolicyText(approve) {
  return APPROVAL_POLICIES[approve];
}

/** The body-free line a driver prints so a run record says who answered its human decisions. */
export function approvalPolicyLine(driver, approve) {
  return `driver ${driver}: approvals ${approve} (${approvalPolicyText(approve)})`;
}

function packageName(root, readText) {
  try {
    return { name: JSON.parse(readText(join(root, "package.json"), "utf8"))?.name };
  } catch (error) {
    return { failure: errorMessage(error) };
  }
}

/**
 * What a driver does about the two operator gates of a run that its snapshot shows, as its approval
 * policy says: nothing for `ask` (a person decides); for `all` it allows the package-script trust
 * pause and approves a pending permission once; for `none` it only denies a pending permission. A
 * permission request is answered at most once: `decided` remembers the ones already answered. The
 * change review of Ask for approval is not in the snapshot (the run stays `running` while an edit
 * waits in the Workbench's panel), so only wb-ui decides it, with the same policy.
 */
export function gateActions(snapshot, approve, decided) {
  if (approve === "ask") return [];
  const actions = [];
  if (snapshot.state === "paused" && approve === "all") {
    actions.push({ kind: "allow-package-scripts" });
  }
  const pending = snapshot.pendingPermission;
  if (snapshot.state === "awaiting-approval" && pending && !decided.has(pending.requestId)) {
    decided.add(pending.requestId);
    const decision = approve === "all" ? "approved" : "denied";
    actions.push({ kind: "permission", requestId: pending.requestId, decision });
  }
  return actions;
}

/** The body of an answered permission. Only an approval has a scope; with one a denial is invalid. */
export function permissionAnswer(snapshot, decision) {
  return {
    requestId: snapshot.pendingPermission.requestId,
    expectedRevision: snapshot.revision,
    decision,
    ...(decision === "approved" && { grantScope: "once" }),
  };
}

/** The marker file of a lab fixture that is not the ledger-lab copy (a Python project, an empty or a plain folder). */
export const LAB_FIXTURE_MARKER = ".keiko-lab-fixture";
const LAB_FIXTURE_MARKER_TEXT = "keiko-lab-fixture";

function hasLabFixtureMarker(root, readText) {
  try {
    return readText(join(root, LAB_FIXTURE_MARKER), "utf8").trim() === LAB_FIXTURE_MARKER_TEXT;
  } catch {
    return false;
  }
}

/**
 * Fails closed unless `root` is a lab repository: the drivers approve edits and run commands on
 * the repository they are given, so they only accept a copy of the ledger-lab fixture or a folder
 * that carries the explicit lab fixture marker (#3907 AC3: other languages, empty and plain folders).
 */
export function assertLabRepository(root, readText = readFileSync) {
  if (hasLabFixtureMarker(root, readText)) return;
  const { name, failure } = packageName(root, readText);
  if (name === LAB_REPOSITORY_NAME) return;
  const reason = failure ?? `its package.json names ${JSON.stringify(name ?? null)}`;
  throw new UsageError(
    `${root} is not a lab repository (${reason}); the drivers only work on a copy of tests/fixtures/coding-workbench-lab/ledger-lab, whose package.json names "${LAB_REPOSITORY_NAME}" (see ${LAB_GUIDE})`,
  );
}

/** The lab repository named by --repo or KEIKO_LAB_REPO; never a default, never an unmarked checkout. */
export function labRepositoryPath(explicit, env = process.env, readText = readFileSync) {
  const raw = explicit ?? env.KEIKO_LAB_REPO;
  if (raw === undefined || raw === "") {
    throw new UsageError(
      `pass --repo <path> or set KEIKO_LAB_REPO to the lab repository, a copy of tests/fixtures/coding-workbench-lab/ledger-lab (see ${LAB_GUIDE})`,
    );
  }
  const root = resolve(raw);
  assertLabRepository(root, readText);
  return root;
}

/**
 * The body that makes the dev server work on the lab repository (POST /api/task-workspaces/local).
 * `placeChosen`: whoever starts the lab names this copy as the place to work in.
 */
export function checkoutRequest(repo, branch) {
  return { root: repo, branch, requestedBy: "studio-operator", placeChosen: true };
}

/**
 * The intent for an ordinary folder selection. A folder that is not a Git repository has no
 * branch to select.
 */
export function folderRequest(root) {
  return { root, requestedBy: "studio-operator", placeChosen: true };
}

/**
 * The body that registers the lab copy as a project (POST /api/projects, as the UI's
 * `createProject`). It carries no `selectionIntent`: the first registration with
 * "explicit-folder-selection" also grants package-script trust, which would silently consume the
 * trust pause the lab measures (the guide, step 5).
 */
export function registerProjectRequest(root) {
  return { path: root };
}

const REFUSAL_REASON_MAX_CHARS = 200;

/**
 * A refusal of the dev server in one phrase: its HTTP status and, when the body is the server's
 * error envelope `{ error: { code, message } }`, its own code and message, so the operator reads
 * why (an unregistered copy, a run still active, a missing branch) and not only that it refused.
 * Both are fixed sentences of the server; they are bounded and stripped of control characters.
 */
export function describeRefusal(status, body) {
  const { code, message } = body?.error ?? {};
  const head = [`HTTP ${String(status)}`, typeof code === "string" ? code : ""]
    .filter((part) => part !== "")
    .join(" ");
  const text = typeof message === "string" ? message.replaceAll(/\p{Cc}+/gu, " ").trim() : "";
  return (text === "" ? head : `${head}: ${text}`).slice(0, REFUSAL_REASON_MAX_CHARS);
}

function isSuccess(status) {
  return status >= 200 && status < 300;
}

/** A run never starts unless the dev server accepted the lab repository as its workspace. */
export function assertCheckoutSelected(status, body) {
  if (isSuccess(status)) return;
  throw new Error(
    `the dev server did not select the lab repository (${describeRefusal(status, body)}); not starting a run in whichever workspace it has open`,
  );
}

/** The dev server only selects a repository it has registered, so a refused registration is final. */
export function assertProjectRegistered(status, body) {
  if (isSuccess(status)) return;
  throw new Error(
    `the dev server did not register the lab repository as a project (${describeRefusal(status, body)}); see ${LAB_GUIDE}, step 5`,
  );
}

/**
 * Registers the lab copy as a project, once or again (the server upserts, so a repeat is not a
 * failure), and returns the path the dev server knows it by. That is the real path: the server
 * resolves a root before it looks for the project, and refuses a project whose path has a symlink
 * in it. `post(path, body)` sends one JSON body and answers `{ status, json }`.
 */
export async function registerLabRepository(post, repo) {
  const root = await realpath(repo);
  const registered = await post("/api/projects", registerProjectRequest(root));
  log("lab project", registered.status);
  assertProjectRegistered(registered.status, registered.json);
  return root;
}

/**
 * Registers the lab copy and selects it as the dev server's workspace. A refusal throws with the
 * server's own reason, before anything starts in whichever workspace the server has open.
 */
export async function selectLabCheckout(post, repo, branch) {
  const root = await registerLabRepository(post, repo);
  if (!(await isGitCheckout(root))) {
    const intent = folderRequest(root);
    const reserved = await post("/api/task-workspaces/folder/attempt", intent);
    const token = reserved.json?.attemptToken;
    if (reserved.status !== 201 || typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(token))
      throw new UsageError(
        `The BFF did not reserve the folder selection (HTTP ${reserved.status}).`,
      );
    const folder = await post("/api/task-workspaces/folder", { ...intent, attemptToken: token });
    log("folder workspace", folder.status);
    assertCheckoutSelected(folder.status, folder.json);
    return;
  }
  const selected = await post("/api/task-workspaces/local", checkoutRequest(root, branch));
  log("local checkout", selected.status);
  assertCheckoutSelected(selected.status, selected.json);
}

/** A lab copy is a Git checkout when it has a `.git` entry (a directory, or a worktree's file). */
export async function isGitCheckout(root) {
  try {
    await stat(join(root, ".git"));
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

/** Normalizes `run-123...` or a trailing part of the id; refuses suffixes that would match the whole log. */
export function normalizeRunSuffix(input) {
  const suffix = (input ?? "").replace(/^run-/u, "");
  if (suffix.length < MIN_RUN_SUFFIX_LENGTH) {
    throw new UsageError(
      `pass a run id (run-<digits>) or at least ${String(MIN_RUN_SUFFIX_LENGTH)} trailing digits of one`,
    );
  }
  return suffix;
}

/** Imports a module from a built workspace package; the checkout must have run `npm run build:packages`. */
export async function importBuilt(packageName, subpath) {
  const file = join(REPO_ROOT, "packages", packageName, "dist", subpath);
  try {
    return await import(pathToFileURL(file).href);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    throw new Error(
      `cannot load ${packageName}/dist/${subpath}: run "npm run build:packages" in the Keiko checkout first`,
      { cause: error },
    );
  }
}

/** Mints one single-use pairing attestation (valid about 30 s) from the launcher secret in the environment. */
export async function mintPairing(env = process.env) {
  const contracts = await importBuilt("keiko-contracts", "coding-app-session.js");
  const pairing = await importBuilt(
    "keiko-server",
    "coding-app-session/launcherSessionPairingPort.js",
  );
  const envName = contracts.CODING_APP_SESSION_LAUNCHER_SECRET_ENV;
  const minChars = contracts.CODING_APP_SESSION_LAUNCHER_SECRET_MIN_CHARS;
  const secret = env[envName];
  if (typeof secret !== "string" || secret.length < minChars) {
    throw new UsageError(
      `${envName} must hold the launcher secret the dev server was started with (at least ${String(minChars)} characters); see ${LAB_COMMANDS}, step 1`,
    );
  }
  const attestation = pairing.mintLauncherPairingAttestation({
    secret,
    requestId: `lab-${randomUUID()}`,
    issuedAtMs: Date.now(),
  });
  return { attestation, fragment: contracts.encodeCodingAppSessionPairingFragment(attestation) };
}

async function timedJsonResponse(baseUrl, path, init, timeoutMs, deadline) {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_LAB_REQUEST_TIMEOUT_MS) {
    throw new UsageError("invalid-request-timeout");
  }
  const { gatewayFetch } = await importBuilt("keiko-model-gateway", "http.js");
  const { nullModelGatewayLogSink } = await importBuilt("keiko-model-gateway", "observability.js");
  // Native fetch has a separate response-header deadline that an AbortSignal cannot extend.
  // Reuse the vetted, DNS-pinned transport and its response byte bound for explicit deadlines;
  // its timeout remains attached while a caller consumes the body. The lab is a client of the
  // server under test and keeps no Activity Log of its own, so use the null sink.
  const remaining = deadline === undefined ? timeoutMs : labRequestTimeRemaining(deadline);
  return gatewayFetch(`${labBaseUrl(baseUrl, {})}${path}`, {
    ...init,
    // The server closes a quiet connection after five seconds. A poll that a busy machine delays
    // until then would meet that close and fail the run, so no request reuses a connection.
    headers: { ...init.headers, connection: "close" },
    timeoutMs: Math.min(timeoutMs, remaining),
    log: nullModelGatewayLogSink,
    logContext: { correlationId: undefined },
  });
}

async function requestJsonResponse(
  baseUrl,
  headers,
  method,
  path,
  body,
  { signal, timeoutMs, deadline } = {},
) {
  const init = {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
  };
  return timeoutMs === undefined
    ? globalThis.fetch(`${baseUrl}${path}`, init)
    : timedJsonResponse(baseUrl, path, init, timeoutMs, deadline);
}

/** One JSON request to the server under test; `timeoutMs` bounds the whole request. */
export async function callJson(baseUrl, headers, method, path, body, options) {
  const response = await requestJsonResponse(baseUrl, headers, method, path, body, options);
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  return {
    status: response.status,
    json,
    correlationId: response.headers.get(CORRELATION_HEADER),
  };
}

function labRequestTimeRemaining(deadline, now = Date.now) {
  const remaining = Math.min(MAX_LAB_REQUEST_TIMEOUT_MS, Math.ceil(deadline - now()));
  if (!(remaining > 0)) throw new LabRequestDeadlineError();
  return remaining;
}

/** Bounds both the transport and the caller's wait, and refuses responses that arrive at expiry. */
export async function beforeLabRequestDeadline(deadline, request, now = Date.now) {
  if (deadline === Number.POSITIVE_INFINITY) return request({});
  const timeoutMs = labRequestTimeRemaining(deadline, now);
  const error = new LabRequestDeadlineError();
  const controller = new globalThis.AbortController();
  let timer;
  const expiry = new Promise((_, reject) => {
    timer = globalThis.setTimeout(() => {
      reject(error);
      controller.abort(error);
    }, timeoutMs);
  });
  try {
    const result = await Promise.race([request({ signal: controller.signal, timeoutMs }), expiry]);
    if (now() >= deadline) {
      controller.abort(error);
      throw error;
    }
    return result;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

/** Expose response metadata before reading JSON under the same absolute deadline. */
async function requestWithJsonBody(baseUrl, headers, method, path, body, deadline) {
  const response = await beforeLabRequestDeadline(deadline, (options) =>
    requestJsonResponse(baseUrl, headers, method, path, body, { ...options, deadline }),
  );
  return {
    status: response.status,
    requestId: response.headers.get(CORRELATION_HEADER),
    readBody: async () => {
      const json = await response.json();
      labRequestTimeRemaining(deadline);
      return json;
    },
  };
}

/** Pairs an app session; request options accept cancellation and an explicit whole-request deadline. */
export async function openApiSession(baseUrl, env = process.env, { signal } = {}) {
  const { attestation } = await mintPairing(env);
  const cookies = await importBuilt("keiko-server", "coding-app-session/sessionCookie.js");
  const paired = await globalThis.fetch(`${baseUrl}/api/coding-workbench/app-session/pair`, {
    method: "POST",
    headers: CSRF_HEADERS,
    body: JSON.stringify(attestation),
    ...(signal === undefined ? {} : { signal }),
  });
  const prefix = `${cookies.APP_SESSION_COOKIE_NAME}=`;
  const cookie = paired.headers
    .getSetCookie()
    .map((entry) => entry.split(";")[0])
    .find((entry) => entry.startsWith(prefix));
  if (cookie === undefined) {
    throw new Error(
      `pairing failed (HTTP ${String(paired.status)}); is the dev server running with the same launcher secret?`,
    );
  }
  const headers = { ...CSRF_HEADERS, cookie };
  return {
    request: (method, path, body, options) =>
      callJson(baseUrl, headers, method, path, body, options),
    requestResponse: (method, path, body, deadline) =>
      requestWithJsonBody(baseUrl, headers, method, path, body, deadline),
  };
}

/** One progress line for a run snapshot: state, revision and the kind of a pending permission. */
export function describeSnapshot(snapshot) {
  const pending = snapshot.pendingPermission;
  const kind = pending?.kind ?? pending?.permission ?? pending?.toolName ?? "?";
  const waiting = pending ? ` pending=${kind}` : "";
  return `${snapshot.state} rev=${snapshot.revision}${waiting}`;
}

export function exitCodeForState(state) {
  if (state === "succeeded") return 0;
  return TERMINAL_STATES.includes(state) ? 1 : 3;
}

/**
 * Stops a run the driver started when its deadline passed before the run ended. An active run keeps
 * holding the dev server's checkout, so the next task would be refused with RUN_ACTIVE.
 * `post(path, body)` resolves to `{ status }`. Returns the stop's status, or null for an ended run.
 */
export async function stopUnfinishedRun(post, runId, snapshot, why = "deadline passed") {
  if (TERMINAL_STATES.includes(snapshot?.state)) return null;
  const { status } = await post(`/api/coding-workbench/runtime/runs/${runId}/stop`, {
    requestId: runId,
  });
  log(`${why} while ${String(snapshot?.state)}; stopped the run (${String(status)})`);
  return status;
}

/**
 * Follows a started run; when the driver itself fails on the way (a control it cannot click, a
 * closed page), it stops the run and names it before rethrowing. A live run left behind holds the
 * workspace lock, so every later task of a campaign would be refused with RUN_ACTIVE.
 */
export async function watchOrStop(watch, post, runId) {
  try {
    return await watch();
  } catch (error) {
    await stopUnfinishedRun(post, runId, { state: "running" }, "driver failed").catch((stopError) =>
      log(`stopping the run failed: ${errorMessage(stopError).slice(0, 200)}`),
    );
    console.log(`----- run ${runId} -----`);
    throw error;
  }
}

export function loadTasks() {
  return JSON.parse(readFileSync(TASKS_FILE, "utf8"));
}

export function formatTaskList() {
  const tasks = loadTasks();
  const baselineWidth = Math.max(...tasks.map((task) => task.baseline.length));
  return tasks
    .map(
      (task) =>
        `${task.id.padEnd(4)} ${task.mode.padEnd(21)} ${task.baseline.padEnd(baselineWidth)} ${task.title}`,
    )
    .join("\n");
}

function findCatalogTask(id) {
  if (id === undefined) return undefined;
  const task = loadTasks().find((candidate) => candidate.id === id);
  if (task === undefined) {
    throw new UsageError(`unknown task id "${id}"; the catalog is:\n${formatTaskList()}`);
  }
  return task;
}

/** The task text and mode for --task and/or --task-id (a catalog id from tasks.json). */
export function resolveTaskInput(values) {
  const catalogTask = findCatalogTask(values["task-id"]);
  const text = values.task ?? catalogTask?.text;
  if (text === undefined || text.trim() === "") {
    throw new UsageError("pass --task <text> or --task-id <id> (see --list-tasks)");
  }
  return { text, mode: resolveMode(values.mode ?? catalogTask?.mode), taskId: catalogTask?.id };
}

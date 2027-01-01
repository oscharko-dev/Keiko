import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import {
  createServerLogger,
  getServerLogger,
  listActivityLogFiles,
  setServerLogger,
} from "@oscharko-dev/keiko-activity-log";
import { createDefaultChatCapability } from "@oscharko-dev/keiko-model-gateway";
import {
  buildUiHandlerDeps,
  buildCspHeader,
  createUiServer,
  KEIKO_RUNTIME_PORT_ENV,
  listenRuntimeLoopback,
} from "../../../packages/keiko-server/dist/index.js";
import { SESSION_PAIRING_LAUNCHER_SECRET_ENV } from "../../../packages/keiko-server/dist/coding-app-session/launcherSessionPairingPort.js";
import { createFileServerLogSink } from "../../../packages/keiko-server/dist/observability/index.js";
import { openBrowser } from "../jira-chat-lab/browser-read.mjs";
import { redeemWorkflowBrowserSession } from "../jira-chat-lab/browser-workflow-turn.mjs";
import { assertLabDirectoryOutsideTemporary } from "../jira-chat-lab/lab-directory.mjs";
import { readPrivateFile } from "../jira-chat-lab/lab-client.mjs";
import { browserFailure, runLabCommand } from "./lab-cli.mjs";
import { activityLogNamesGitHubHost, checkedLabEvidence } from "./lab-evidence.mjs";

const STATIC = fileURLToPath(new URL("../../../dist/ui/static", import.meta.url));
const HASHES = fileURLToPath(new URL("../../../dist/ui/csp-hashes.json", import.meta.url));
const PUBLIC_GITHUB_WEB = "https://github.com";
const LIST = "/api/github-connectors/connections";
const OPERATION = "github-settings-browser";

class SettingsProofError extends Error {}

function check(condition, reason) {
  if (!condition) throw new SettingsProofError(reason);
}

export async function selectPort() {
  const listener = createServer();
  await new Promise((ready, fail) => listener.once("error", fail).listen(0, "127.0.0.1", ready));
  const port = listener.address()?.port;
  await new Promise((done, fail) => listener.close((error) => (error ? fail(error) : done())));
  check(Number.isSafeInteger(port), "port-unavailable");
  return port;
}

export function systemProgramPaths() {
  if (process.platform !== "win32") return ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  return [join(process.env.SystemRoot ?? "C:\\Windows", "System32")];
}

/**
 * Every line of the product run goes into the lab's own log. The process-wide logger, which the
 * browser's client diagnostics and other module-level emitters write through, is bound to it as
 * well; otherwise it resolves the state directory from this driver's environment and those lines
 * land in the working directory's `.keiko`, outside the run's evidence.
 */
export function labActivityLog(directory) {
  const activityLog = createFileServerLogSink(directory, { level: "debug" });
  const previous = getServerLogger();
  setServerLogger(createServerLogger({ sink: activityLog, level: "debug" }));
  return {
    activityLog,
    closeLog: () => {
      setServerLogger(previous);
      activityLog.close?.();
    },
  };
}

/**
 * The one owner of a lab product start, from the log binding through both listener binds. The
 * native Coding runtime reaches only its own runtime listener (ADR-0141), reserved before the
 * handler dependencies are composed because they name its port; `compose` receives that
 * environment entry and the log sink, and `prepare` seeds the composed product. Any failure on the
 * way closes the runtime listener, disposes what was composed and releases the process logger, and
 * the start rejects with the fault that stopped it, never with a cleanup failure. `csp` defaults to
 * the built UI's own policy and `listenRuntime` to the product's runtime listener.
 */
export async function startLabProduct(
  directory,
  port,
  { nativeCoding, compose, prepare, csp, listenRuntime = listenRuntimeLoopback },
) {
  const { activityLog, closeLog } = labActivityLog(directory);
  let runtimeLoopback;
  let deps;
  try {
    runtimeLoopback = nativeCoding ? await listenRuntime() : undefined;
    const runtimeEnv =
      runtimeLoopback === undefined
        ? {}
        : { [KEIKO_RUNTIME_PORT_ENV]: String(runtimeLoopback.port) };
    deps = compose(runtimeEnv, activityLog);
    await prepare?.(deps);
    return await serveProduct(deps, port, { activityLog, closeLog, runtimeLoopback, csp });
  } catch (error) {
    await releaseLab({ runtimeLoopback, deps, closeLog });
    throw error;
  }
}

// Releases every part of a lab, each even when another part fails, and the process logger last. A
// cleanup failure is reported, never thrown, so it cannot replace the fault that ended the lab.
async function releaseLab({ server, runtimeLoopback, deps, closeLog }) {
  try {
    // Each release runs inside its own async call, so a synchronous throw settles like a rejection.
    const results = await Promise.allSettled(
      [
        () => (server === undefined ? undefined : closeServer(server)),
        () => runtimeLoopback?.close(),
        () => deps?.dispose?.(),
      ].map(async (release) => release()),
    );
    for (const result of results)
      if (result.status === "rejected") reportCleanupFailure(result.reason);
  } finally {
    closeLog();
  }
}

function reportCleanupFailure(reason) {
  console.error(`[lab] cleanup failed (${String(reason?.code ?? reason?.name ?? "error")}).`);
}

function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  server.closeAllConnections();
  return new Promise((done, fail) => server.close((error) => (error ? fail(error) : done())));
}

/**
 * Serves the built UI and the product's handlers on one loopback port, and the runtime routes on
 * the runtime listener when one is given; returns the function that stops them. A failed start is
 * cleaned up by its owner, `startLabProduct`. A fault after the start stops the whole lab at once,
 * and the stop function then rejects with that fault.
 */
async function serveProduct(deps, port, { activityLog, closeLog, runtimeLoopback, csp }) {
  const server = createUiServer({
    port,
    handlerDeps: deps,
    staticRoot: STATIC,
    csp: csp ?? buildCspHeader(JSON.parse(readFileSync(HASHES, "utf8"))),
    activityLog,
    runtimeLoopback,
  });
  await new Promise((ready, fail) => {
    server.once("error", fail).listen(port, "127.0.0.1", () => {
      server.off("error", fail);
      ready();
    });
  });
  let fault;
  let stopping;
  const stop = () => {
    stopping ??= releaseLab({ server, runtimeLoopback, deps, closeLog });
    return stopping;
  };
  server.on("error", (error) => {
    if (fault !== undefined) return;
    fault = error;
    console.error(`[lab] product listener failed (${String(error?.code ?? error?.name)}).`);
    void stop();
  });
  return async () => {
    await stop();
    if (fault !== undefined) throw fault;
  };
}

export async function startProduct(directory, port, secret, { nativeCoding = false } = {}) {
  return await startLabProduct(directory, port, {
    nativeCoding,
    compose: (runtimeEnv, activityLog) =>
      buildUiHandlerDeps({
        configPath: join(directory, "keiko.config.json"),
        evidenceDir: join(directory, "evidence"),
        uiDbPath: join(directory, "ui-db", "ui.db"),
        env: {
          ...(nativeCoding
            ? {
                PATH: [dirname(process.execPath), ...systemProgramPaths()].join(delimiter),
                KEIKO_CODING_RUNTIME_DEV_LANE: "1",
                KEIKO_CLI_BIN_PATH: fileURLToPath(
                  new URL("../../../dist/cli/index.js", import.meta.url),
                ),
                KEIKO_UI_PORT: String(port),
                ...runtimeEnv,
              }
            : {}),
          KEIKO_STATE_DIR: directory,
          KEIKO_MEMORY_DIR: join(directory, "memory"),
          KEIKO_OS_KEYCHAIN: "off",
          [SESSION_PAIRING_LAUNCHER_SECRET_ENV]: secret,
        },
        activityLog,
      }),
    prepare: (deps) => {
      const projectPath = join(directory, "workspace");
      mkdirSync(projectPath, { recursive: true, mode: 0o700 });
      if (!deps.store.listProjects().some(({ path }) => path === projectPath))
        deps.store.createProject(projectPath);
    },
  });
}

export async function openPodHub(page) {
  const panel = page.getByRole("region", { name: "All pods", exact: true });
  const rail = page.getByRole("button", { name: "Knowledge Pods", exact: true });
  const back = page.getByRole("button", { name: "Back to all Knowledge Pods", exact: true });
  // A minimized window still owns a pressed rail button. The list or its detail must be visible.
  if (!(await panel.isVisible()) && !(await back.isVisible())) await rail.click();
  await panel.or(back).first().waitFor();
  if (await back.isVisible()) await back.click();
  await panel.waitFor();
  return panel;
}

/** The Pod form is the one place a GitHub connection is created, as for a Jira Pod. */
export async function openPodForm(page) {
  await openPodHub(page);
  await page.getByRole("button", { name: "Create pod", exact: true }).click();
  await page.getByRole("menuitem", { name: /^GitHub\b/u }).click();
  const dialog = page.getByRole("dialog", { name: "Connect GitHub", exact: true });
  const form = dialog.getByRole("form", { name: "Create GitHub Pod", exact: true });
  await form.waitFor();
  return form;
}

export async function connectInPodForm(page, form, token) {
  const password = form.getByLabel("Access token", { exact: true });
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" && new URL(response.url()).pathname === LIST,
    ),
    (async () => {
      await form.getByLabel("Address", { exact: true }).fill(PUBLIC_GITHUB_WEB);
      await password.fill(token);
      await form.getByRole("button", { name: "Verify connection", exact: true }).click();
    })(),
  ]);
  const result = await response.json();
  check(response.status() !== 403, "settings-authority-refused");
  check(response.status() === 200 && result.status === "saved", "verify-and-save-failed");
  check(!JSON.stringify(result).includes(token), "response-retained-token");
  const picker = form.getByRole("group", { name: "Repositories" });
  await picker.and(page.locator('[aria-busy="false"]')).waitFor();
  check((await password.count()) === 0, "password-still-populated");
  return result.connection.id;
}

// The connection is read back from the product, not from the open form, which predates the restart.
async function checkRestoredConnection(page, identity, token) {
  const response = await page.request.get(LIST);
  const body = await response.text();
  check(response.ok(), "restart-list-refused");
  const { connections } = JSON.parse(body);
  check(
    connections.length === 1 &&
      connections[0].id === identity &&
      connections[0].deployment === "github-com",
    "restart-connection-missing",
  );
  check(!body.includes(token) && !body.includes("secretRef"), "restart-credential-disclosed");
}

function checkPrivateState(directory, token) {
  const files = listActivityLogFiles(directory);
  check(files.length > 0, "activity-log-missing");
  const lines = files.map(({ path }) => readFileSync(path, "utf8")).join("\n");
  check(lines.includes('"op":"github.connection.activity"'), "connection-activity-missing");
  // The log names neither the token nor where the connection goes, web or API, in any event.
  check(!lines.includes(token) && !activityLogNamesGitHubHost(lines), "activity-log-disclosure");
  const vault = join(directory, "credentials", "github-connector-credentials.vault");
  check((statSync(vault).mode & 0o077) === 0, "vault-permissions");
  check(!readFileSync(vault, "utf8").includes(token), "vault-unencrypted");
}

export function writeAppConfiguration(directory, origin) {
  const modelId = "settings-fixture";
  writeFileSync(
    join(directory, "keiko.config.json"),
    JSON.stringify({
      providers: [{ modelId, baseUrl: origin + "/v1", apiKey: "fixture".repeat(4) }],
      capabilities: [createDefaultChatCapability(modelId)],
    }),
    { flag: "wx", mode: 0o600 },
  );
}

async function main([statePath, tokenPath]) {
  check(Boolean(statePath && tokenPath), "private-state-and-token-required");
  const directory = assertLabDirectoryOutsideTemporary(resolve(statePath));
  const token = readPrivateFile(assertLabDirectoryOutsideTemporary(resolve(tokenPath)));
  mkdirSync(directory, { mode: 0o700 });
  const port = await selectPort();
  const origin = `http://127.0.0.1:${port}`;
  writeAppConfiguration(directory, origin);
  const secret = randomBytes(48).toString("hex");
  let stop = await startProduct(directory, port, secret);
  const { browser, page } = await openBrowser(undefined, origin);
  try {
    await redeemWorkflowBrowserSession(page, { origin, secret });
    const connection = await connectInPodForm(page, await openPodForm(page), token);
    await stop();
    stop = undefined;
    stop = await startProduct(directory, port, secret);
    await redeemWorkflowBrowserSession(page, { origin, secret });
    await checkRestoredConnection(page, connection, token);
    await stop();
    stop = undefined;
    checkPrivateState(directory, token);
    return checkedLabEvidence({ operation: OPERATION, deployment: "github-com", passed: true }, [
      directory,
      token,
      origin,
      secret,
    ]);
  } finally {
    await browser.close();
    await stop?.();
  }
}

await runLabCommand(
  import.meta.url,
  OPERATION,
  main,
  browserFailure(import.meta.url, SettingsProofError),
);

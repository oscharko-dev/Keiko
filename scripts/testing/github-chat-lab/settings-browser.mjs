import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { listActivityLogFiles } from "@oscharko-dev/keiko-activity-log";
import { createDefaultChatCapability } from "@oscharko-dev/keiko-model-gateway";
import {
  buildUiHandlerDeps,
  buildCspHeader,
  createUiServer,
} from "../../../packages/keiko-server/dist/index.js";
import { SESSION_PAIRING_LAUNCHER_SECRET_ENV } from "../../../packages/keiko-server/dist/coding-app-session/launcherSessionPairingPort.js";
import { createFileServerLogSink } from "../../../packages/keiko-server/dist/observability/index.js";
import { openBrowser } from "../jira-chat-lab/browser-read.mjs";
import { redeemWorkflowBrowserSession } from "../jira-chat-lab/browser-workflow-turn.mjs";
import { assertLabDirectoryOutsideTemporary } from "../jira-chat-lab/lab-directory.mjs";
import { readPrivateFile } from "../jira-chat-lab/lab-client.mjs";

const STATIC = fileURLToPath(new URL("../../../dist/ui/static", import.meta.url));
const HASHES = fileURLToPath(new URL("../../../dist/ui/csp-hashes.json", import.meta.url));
const PUBLIC_GITHUB_WEB = "https://github.com";
const LIST = "/api/github-connectors/connections";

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

export async function startProduct(directory, port, secret) {
  const activityLog = createFileServerLogSink(directory, { level: "debug" });
  const deps = buildUiHandlerDeps({
    configPath: join(directory, "keiko.config.json"),
    evidenceDir: join(directory, "evidence"),
    uiDbPath: join(directory, "ui.db"),
    env: {
      KEIKO_STATE_DIR: directory,
      KEIKO_MEMORY_DIR: join(directory, "memory"),
      KEIKO_OS_KEYCHAIN: "off",
      [SESSION_PAIRING_LAUNCHER_SECRET_ENV]: secret,
    },
    activityLog,
  });
  const projectPath = join(directory, "workspace");
  mkdirSync(projectPath, { recursive: true, mode: 0o700 });
  if (!deps.store.listProjects().some(({ path }) => path === projectPath))
    deps.store.createProject(projectPath);
  const csp = buildCspHeader(JSON.parse(readFileSync(HASHES, "utf8")));
  const server = createUiServer({ port, handlerDeps: deps, staticRoot: STATIC, csp, activityLog });
  try {
    await new Promise((ready, fail) => server.once("error", fail).listen(port, "127.0.0.1", ready));
  } catch (error) {
    await deps.dispose?.();
    activityLog.close?.();
    throw error;
  }
  return async () => {
    try {
      server.closeAllConnections();
      await new Promise((done, fail) => server.close((error) => (error ? fail(error) : done())));
    } finally {
      await deps.dispose?.();
      activityLog.close?.();
    }
  };
}

export async function openSettings(page) {
  const settings = page.getByRole("region", { name: /^(?:Settings|Einstellungen)/u });
  if (!(await settings.isVisible())) {
    await page.getByRole("button", { name: /^(?:Settings|Einstellungen)$/u }).click();
  }
  await settings.getByRole("button", { name: /^(?:Connections|Verbindungen)$/u }).click();
  const github = settings.getByRole("region", { name: "GitHub", exact: true });
  await github.waitFor();
  return github;
}

export async function saveFromSettings(page, github, token) {
  const password = github.getByLabel(/^(?:API token|API-Token)$/u);
  const url = github.getByLabel(/^(?:Base URL|Basis-URL)$/u);
  const save = github.getByRole("button", { name: /^(?:Verify and save|Prüfen und speichern)$/u });
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" && new URL(response.url()).pathname === LIST,
    ),
    (async () => {
      await url.fill(PUBLIC_GITHUB_WEB);
      await password.fill(token);
      await save.click();
    })(),
  ]);
  const result = await response.json();
  check(response.status() !== 403, "settings-authority-refused");
  check(response.status() === 200 && result.status === "saved", "verify-and-save-failed");
  check(!JSON.stringify(result).includes(token), "response-retained-token");
  await github
    .getByRole("status")
    .filter({ hasText: /verified|bestätigt/iu })
    .waitFor();
  check((await password.inputValue()) === "", "password-still-populated");
  return result.connection.id;
}

async function checkRestoredConnection(page, github, identity, token) {
  await github.getByRole("heading", { level: 3 }).waitFor();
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
  check(!lines.includes(token) && !lines.includes(PUBLIC_GITHUB_WEB), "activity-log-disclosure");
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
    const connection = await saveFromSettings(page, await openSettings(page), token);
    await stop();
    stop = undefined;
    stop = await startProduct(directory, port, secret);
    await redeemWorkflowBrowserSession(page, { origin, secret });
    await checkRestoredConnection(page, await openSettings(page), connection, token);
    await stop();
    stop = undefined;
    checkPrivateState(directory, token);
    console.log(
      JSON.stringify({
        operation: "github-settings-browser",
        deployment: "github-com",
        passed: true,
      }),
    );
  } finally {
    await browser.close();
    await stop?.();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch((error) => {
    // Browser or filesystem errors may include a URL, a local path, or a request argument.
    const sourceLine =
      error instanceof Error
        ? Number(error.stack?.match(/settings-browser\.mjs:(\d+)/u)?.[1] ?? 0)
        : 0;
    console.log(
      JSON.stringify({
        operation: "github-settings-browser",
        passed: false,
        sourceLine,
        ...(error instanceof SettingsProofError ? { reason: error.message } : {}),
      }),
    );
    process.exitCode = 1;
  });
}

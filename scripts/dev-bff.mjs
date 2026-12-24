import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { clearInterval, setInterval } from "node:timers";
import { fileURLToPath } from "node:url";
import {
  buildCspHeader,
  buildUiHandlerDeps,
  checkActivityLogReadiness,
  createLiveCspHeaderProvider,
  createUiServer,
  flushClientDiagnosticsIngestCounts,
  KEIKO_RUNTIME_PORT_ENV,
  listenRuntimeLoopback,
  persistActivityLogLossSummary,
  resolveLauncherSecretEnv,
  UI_HOST,
} from "../packages/keiko-server/dist/index.js";
import { installProcessGuards } from "../packages/keiko-cli/dist/process-guards.js";
import {
  applyProcessWideEvidenceEnv,
  buildDevBffEnv,
  resolveDevBffStateDir,
  resolveDevUiStaticRoot,
} from "./lib/dev-bff-env.mjs";
import { refreshDevBffEvidence } from "./lib/dev-bff-evidence.mjs";
import { shutdownDevBff } from "./lib/dev-bff-shutdown.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stateDir = resolveDevBffStateDir({ repoRoot, processEnv: process.env });
const port = Number(process.env.KEIKO_DEV_BFF_PORT ?? "1984");
const SHUTDOWN_TIMEOUT_MS = 30_000;
// The heartbeat `keiko ui` uses to re-evaluate readiness and persist the loss summary.
const EVIDENCE_HEARTBEAT_MS = 60_000;

function ensureStaticPlaceholder(root) {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "index.html"), "<!doctype html><title>Keiko Dev BFF</title>\n");
}

// The built static export when the dev runner serves it instead of `next dev` (#4123), else a
// placeholder: under `next dev` the runner sends every UI path to Next and none reaches this server.
function resolveStaticRoot() {
  try {
    return resolveDevUiStaticRoot(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Invalid KEIKO_DEV_UI_STATIC_ROOT.");
    process.exit(2);
  }
}

// Port 0 binds an ephemeral port (a hermetic test); the dev runner always passes a fixed one.
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`Invalid KEIKO_DEV_BFF_PORT: ${String(process.env.KEIKO_DEV_BFF_PORT)}`);
  process.exit(2);
}

// The ONE effective environment every evidence path below shares — the process guards, startup
// readiness, the heartbeat refresh, and every domain composition site — built BEFORE any of them
// runs so none can fall back to a bare `process.env` that disagrees with it (#3557).
const builtEnv = buildDevBffEnv({ repoRoot, processEnv: process.env, stateDir });
// The process-wide writer reads `process.env`; give it the same directory and log settings (#3557).
applyProcessWideEvidenceEnv(builtEnv, process.env);
// ADR-0141 D2: the pairing secret arrives on standard input (or, for a lab harness, the
// environment) and lives only in this view; `process.env` loses every launcher name, so no child
// of this BFF inherits it. Resolved after the evidence directory is set, so its line lands there.
// ADR-0141: the runtime routes get their own loopback port, named before the composition below.
const runtimeLoopback = await listenRuntimeLoopback();
const env = {
  ...resolveLauncherSecretEnv(builtEnv),
  [KEIKO_RUNTIME_PORT_ENV]: String(runtimeLoopback.port),
};
// The product's own crash evidence: an uncaught exception or unhandled rejection is written as a
// body-free `process.fatal` line before the process exits, as `keiko ui` does — resolved against
// this SAME effective `env`, so the fatal line lands in `stateDir` like everything else this
// process writes, never wherever a bare `process.env` read would resolve to.
installProcessGuards({ env });
const staticUiRoot = resolveStaticRoot();
const staticRoot = staticUiRoot ?? join(stateDir, "static-placeholder");
if (staticUiRoot === undefined) ensureStaticPlaceholder(staticRoot);
const initialProjectPath = env.KEIKO_INITIAL_PROJECT_PATH ?? repoRoot;

const handlerDeps = buildUiHandlerDeps({
  configPath: env.KEIKO_CONFIG_FILE,
  evidenceDir: env.KEIKO_EVIDENCE_DIR,
  uiDbPath: env.KEIKO_UI_DB,
  env,
  initialProjectPath,
  // The dev BFF owns its Activity Log for its whole life, like `keiko ui`: dispose seals it last,
  // so a restart leaves no active segment for the next process to recover as an orphan.
  closeActivityLogOnDispose: true,
});
// The startup readiness check `keiko ui` runs before it listens: a real write probe, persisted as
// `activity-log.readiness`, so `/api/health` never reports a readiness nothing evaluated.
const readiness = checkActivityLogReadiness({ stateDir, env });
if (readiness.readiness !== "ready") {
  console.error(
    `[dev:bff] diagnostic evidence is ${readiness.readiness} (${readiness.reasons.join(", ")}).`,
  );
}
const server = createUiServer({
  staticRoot,
  csp: buildCspHeader([]),
  // The shipped export starts from inline scripts the policy admits by hash, as `keiko ui` does.
  ...(staticUiRoot === undefined
    ? {}
    : { cspProvider: createLiveCspHeaderProvider(join(staticUiRoot, "..", "csp-hashes.json")) }),
  port,
  handlerDeps,
  runtimeLoopback,
});

server.listen(port, UI_HOST, () => {
  const address = server.address();
  const bound = typeof address === "object" && address !== null ? address.port : port;
  console.log(`[dev:bff] listening on http://${UI_HOST}:${String(bound)}`);
});
const heartbeat = setInterval(() => {
  refreshDevBffEvidence({ stateDir, env });
}, EVIDENCE_HEARTBEAT_MS);
heartbeat.unref();

let shutdownStarted = false;

// The owner of both listeners: a fault on either (a listen failure, or a runtime-listener fault the
// server raises on itself) ends the process through the same supervised shutdown, never as an
// unhandled 'error' event.
server.on("error", (error) => {
  console.error(`[dev:bff] server failed (${String(error?.code ?? error?.name ?? "error")}).`);
  void shutdown(1);
});

async function shutdown(failureCode = 0) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  clearInterval(heartbeat);
  flushClientDiagnosticsIngestCounts();
  persistActivityLogLossSummary("exit");
  const outcome = await shutdownDevBff({
    server,
    dispose: () => handlerDeps.dispose?.(),
    timeoutMs: SHUTDOWN_TIMEOUT_MS,
  });
  if (!outcome.ok) {
    const pending = [
      ...(outcome.serverClosed ? [] : ["http"]),
      ...(outcome.runtimeDisposed ? [] : ["runtime"]),
    ];
    console.error(`[dev:bff] graceful shutdown did not complete (${pending.join("+")}).`);
  }
  process.exit(outcome.ok ? failureCode : 1);
}

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());

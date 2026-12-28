// Upgrade proof (#4940): a task finished on the old build is followed up on the new one, over the
// same state, and the follow-up's model request must carry the first question. Only the model is a
// local twin. Usage (macOS or Windows, both checkouts built and their dev-lane runtime staged):
//   node wb-upgrade-followup.mjs <old checkout> <new checkout>
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  activityLogLines,
  assertCustomerShapeModelActivation,
} from "../../lib/customer-shape-evidence.mjs";
import {
  CUSTOMER_SHAPE_API_KEY,
  CUSTOMER_SHAPE_MODEL,
  startCustomerShapeLiteLlmTwin,
  writeCustomerShapeGatewayConfig,
} from "../../lib/customer-shape-litellm-twin.mjs";
import { compareStableVersions, parseStableVersion } from "../../lib/stable-version.mjs";
import {
  log,
  openApiSession,
  parseCli,
  runMain,
  selectLabCheckout,
  UsageError,
} from "./lab-common.mjs";
import { watchRunWithCleanup } from "./wb-run.mjs";

const PORT = 4983;
const RUN_DEADLINE_MS = 300_000;
const MODE = "supervised-coding";

function createRepository(root) {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "README.md"), "Synthetic upgrade fixture.\n");
  const gitConfig = join(root, "..", "empty.gitconfig");
  writeFileSync(gitConfig, "");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")),
  );
  env.GIT_CONFIG_GLOBAL = gitConfig;
  env.GIT_CONFIG_NOSYSTEM = "1";
  const git = (...args) => execFileSync("git", args, { cwd: root, env });
  git("init", "-q", "-b", "main", "--template=");
  git("add", "-A");
  git("-c", "user.name=lab", "-c", "user.email=lab@example.invalid", "commit", "-qm", "fixture");
}

function devServer(checkout, env, action) {
  const flags = action === "dev:start" ? ["--", "--no-open"] : [];
  execFileSync("npm", ["run", "-s", action, ...flags], {
    cwd: checkout,
    env,
    stdio: "inherit",
    // SECURITY-SHELL-OK: win32 only, to resolve npm.cmd; every argument is a fixed string.
    shell: process.platform === "win32",
  });
}

async function prepare(session, repository) {
  const activated = await session.request("POST", "/api/gateway/readiness", {
    modelId: CUSTOMER_SHAPE_MODEL,
  });
  await assertCustomerShapeModelActivation(
    activated.status,
    CUSTOMER_SHAPE_MODEL,
    () => activated.json,
  );
  await selectLabCheckout((path, body) => session.request("POST", path, body), repository, "main");
}

async function run(session, repository, taskIntent, conversationId) {
  const started = await session.request("POST", "/api/coding-workbench/runtime/runs", {
    requestId: `lab-${randomUUID()}`,
    taskIntent,
    requestedMode: MODE,
    expectedWorkspace: { root: repository },
    runtimePreference: "managed-gateway",
    modelId: CUSTOMER_SHAPE_MODEL,
    projectMemory: { enabled: false },
    ...(conversationId === undefined ? {} : { conversationId }),
  });
  if (started.status >= 300) {
    throw new Error(`start failed (HTTP ${String(started.status)}) corr ${started.correlationId}`);
  }
  const runId = started.json.runId ?? started.json.snapshot?.runId;
  const snapshot = await watchRunWithCleanup(session, runId, {
    approve: "none",
    deadline: Date.now() + RUN_DEADLINE_MS,
  });
  if (snapshot?.state !== "succeeded") throw new Error(`run ended ${String(snapshot?.state)}`);
  return { ...snapshot, runId, start: started.json.snapshot ?? started.json };
}

async function onBuild(checkout, env, work) {
  devServer(checkout, env, "dev:start");
  try {
    return await work(await openApiSession(`http://127.0.0.1:${String(PORT)}`, env));
  } finally {
    devServer(checkout, env, "dev:stop");
  }
}

function verifyRunVersion(stateDir, runId, version) {
  const start = activityLogLines(stateDir).find(
    (line) => line.op === "coding-runtime.run.started" && line.correlationId === runId,
  );
  if (start?.opencodeVersion !== version || start.runtimeOrigin !== "dev-checkout") {
    throw new Error(`expected dev-checkout OpenCode ${version} in the run's Activity Log`);
  }
  log(`Verified OpenCode ${version} on the run's start line`);
}

async function main(oldCheckout, newCheckout, oldVersion, newVersion) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-upgrade-followup-")));
  const home = join(root, "home");
  mkdirSync(home);
  const repository = join(home, "synthetic-repository");
  createRepository(repository);
  const marker = `FIRSTWORD-${randomBytes(6).toString("hex")}`;
  const twin = await startCustomerShapeLiteLlmTwin({ marker });
  const config = join(home, "gateway.json");
  writeCustomerShapeGatewayConfig(config, twin.baseUrl);
  // An ambient dev port would win over KEIKO_UI_PORT and the script would poll the wrong server.
  const { KEIKO_DEV_UI_PORT: _ambient, ...ambient } = process.env;
  const env = {
    ...ambient,
    HOME: home,
    KEIKO_STATE_DIR: join(home, ".keiko", "dev"),
    KEIKO_UI_PORT: String(PORT),
    KEIKO_CONFIG_FILE: config,
    KEIKO_DEFAULT_API_KEY: CUSTOMER_SHAPE_API_KEY,
    KEIKO_OS_KEYCHAIN: "off",
    KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: randomBytes(32).toString("hex"),
  };
  try {
    const first = await onBuild(oldCheckout, env, async (session) => {
      await prepare(session, repository);
      return run(session, repository, `Remember the word ${marker} and reply briefly.`);
    });
    verifyRunVersion(env.KEIKO_STATE_DIR, first.runId, oldVersion);
    const taskId = first.conversationId;
    if (taskId === undefined) throw new Error("the first run named no task to follow up");
    const before = twin.requests.length;
    const second = await onBuild(newCheckout, env, async (session) => {
      await prepare(session, repository);
      return run(session, repository, "Which word did I ask you to remember?", taskId);
    });
    verifyRunVersion(env.KEIKO_STATE_DIR, second.runId, newVersion);
    if (!twin.requests.slice(before).some((request) => request.carriesMarker)) {
      throw new Error("FAIL: the follow-up's model request does not carry the first question");
    }
    const reason = second.freshSessionReason ?? second.start.freshSessionReason;
    if (reason !== "runtime-changed") {
      throw new Error(`FAIL: expected the runtime-changed notice, got ${String(reason)}`);
    }
    log("PASS: the follow-up carries the first question and says the runtime changed");
  } finally {
    await twin.close();
    log("scratch folder, delete when done:", root);
  }
}

async function runUpgradeFollowup() {
  const usage = "Usage: node wb-upgrade-followup.mjs <old checkout> <new checkout>";
  const { help, positionals } = parseCli({ usage, positionals: true });
  if (help) return;
  const [oldCheckout, newCheckout] = positionals;
  if (positionals.length !== 2) throw new UsageError(usage);
  const checkouts = [resolve(oldCheckout), resolve(newCheckout)];
  const [oldVersion, newVersion] = await Promise.all(
    checkouts.map(async (checkout) => {
      const pin = pathToFileURL(
        join(checkout, "packages/keiko-contracts/dist/opencode-runtime-pins.js"),
      );
      return (await import(pin.href)).OPENCODE_PINNED_VERSION;
    }),
  );
  const oldPin = parseStableVersion(oldVersion);
  const newPin = parseStableVersion(newVersion);
  if (oldPin === undefined || newPin === undefined || compareStableVersions(oldPin, newPin) >= 0) {
    throw new Error("expected the new checkout to pin a newer OpenCode version");
  }
  await main(...checkouts, oldVersion, newVersion);
}

runMain(runUpgradeFollowup);

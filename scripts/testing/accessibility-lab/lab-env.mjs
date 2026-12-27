// Accessibility lab (#4958): the one channel between `run.mjs` and the Playwright suite. The runner
// writes these variables, the configuration and the specs read them back here, and a missing or
// malformed value stops the suite before any server starts.
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export const LAB_ENV = Object.freeze({
  uiPort: "KEIKO_A11Y_LAB_UI_PORT",
  bffPort: "KEIKO_A11Y_LAB_BFF_PORT",
  nextPort: "KEIKO_A11Y_LAB_NEXT_PORT",
  modelPort: "KEIKO_A11Y_LAB_MODEL_PORT",
  secret: "KEIKO_A11Y_LAB_SECRET",
  stateDir: "KEIKO_A11Y_LAB_STATE_DIR",
  fixtureDir: "KEIKO_A11Y_LAB_FIXTURE_DIR",
  runtimeConfig: "KEIKO_A11Y_LAB_RUNTIME_CONFIG",
  outDir: "KEIKO_A11Y_LAB_OUT_DIR",
  mode: "KEIKO_A11Y_LAB_MODE",
});

/** The chat model of the hermetic runtime configuration, answered by the local model mock. */
export const CHAT_MODEL_ID = "e2e-chat-model";

const LAB_MODES = Object.freeze(["standard", "quick", "full"]);

/** The launcher secret is at least this long; the runner draws 32 random bytes (43 characters). */
const MIN_SECRET_CHARS = 32;

function port(env, name) {
  const raw = env[name];
  const value = Number(raw);
  if (raw === undefined || !/^\d+$/u.test(raw) || value < 1024 || value > 65_535) {
    throw new Error(
      `${name} must be a loopback port between 1024 and 65535; start the lab with npm run lab:accessibility.`,
    );
  }
  return value;
}

function absolute(env, name) {
  const raw = env[name];
  if (typeof raw !== "string" || raw.length === 0 || !isAbsolute(raw)) {
    throw new Error(
      `${name} must be an absolute path; start the lab with npm run lab:accessibility.`,
    );
  }
  return raw;
}

/**
 * Reads and validates the run the runner handed over.
 * @param {Readonly<Record<string, string | undefined>>} env
 */
export function readLabEnv(env) {
  const secret = env[LAB_ENV.secret];
  if (typeof secret !== "string" || secret.length < MIN_SECRET_CHARS) {
    throw new Error(
      `${LAB_ENV.secret} is missing or too short; start the lab with npm run lab:accessibility.`,
    );
  }
  const mode = env[LAB_ENV.mode] ?? "standard";
  if (!LAB_MODES.includes(mode)) {
    throw new Error(`${LAB_ENV.mode} must be one of ${LAB_MODES.join(", ")}.`);
  }
  const ports = {
    ui: port(env, LAB_ENV.uiPort),
    bff: port(env, LAB_ENV.bffPort),
    next: port(env, LAB_ENV.nextPort),
    model: port(env, LAB_ENV.modelPort),
  };
  if (new Set(Object.values(ports)).size !== 4) {
    throw new Error("The lab needs four different ports.");
  }
  return Object.freeze({
    ports: Object.freeze(ports),
    secret,
    mode,
    stateDir: absolute(env, LAB_ENV.stateDir),
    fixtureDir: absolute(env, LAB_ENV.fixtureDir),
    runtimeConfigPath: absolute(env, LAB_ENV.runtimeConfig),
    outDir: absolute(env, LAB_ENV.outDir),
  });
}

/**
 * The write targets that a variable of the shell or of the repository's `.env` can redirect, pinned
 * beneath the throwaway state folder: a run's data would otherwise reach the developer's own files.
 * @param {string} stateDir
 */
export function labStorageEnv(stateDir) {
  return {
    KEIKO_UI_DB: join(stateDir, "ui", "keiko-ui.db"),
    KEIKO_EVIDENCE_DIR: join(stateDir, "evidence"),
    KEIKO_UPDATE_STATE_DIR: join(stateDir, "updates"),
    KEIKO_WORKSPACE_INDEX_DIR: join(stateDir, "workspace-index"),
    KEIKO_DEV_PID_FILE: join(stateDir, "dev-ui.pid.json"),
    KEIKO_QUALIFICATION_SPEND_LEDGER_PATH: join(stateDir, "spend-ledger.json"),
  };
}

/**
 * Folders whose names must never reach a report: the throwaway state and fixture folders, the
 * checkout and the home folder. Longest first, so a folder inside another is cut whole.
 */
export function privatePaths(lab) {
  return [lab.fixtureDir, lab.stateDir, REPO_ROOT, homedir()]
    .filter((path) => typeof path === "string" && path.length > 0)
    .sort((a, b) => b.length - a.length);
}

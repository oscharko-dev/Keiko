// Upgrade lab (#4956), shared session helpers: one sandbox per seeded data folder. Everything a Keiko run
// reads or writes lives below the sandbox root: the home folder (HOME, USERPROFILE, HOMEDRIVE and
// HOMEPATH, APPDATA, LOCALAPPDATA, XDG_*), Keiko's state folder inside that home, the start folder, the browser
// profile and the process log. Nothing in this file knows about upgrades, so the clock bench
// (#4957) can use it as it is.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** Names a scenario label may use: it becomes one folder name. */
const LABEL_PATTERN = /^[a-z0-9][a-z0-9.-]{0,63}$/u;

// Variables a process on this platform needs to start at all, and nothing that points at the
// person's own folders. Everything else is set by the sandbox or left out.
const PASSTHROUGH_ENV = [
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMROOT",
  "SystemDrive",
  "windir",
  "WINDIR",
  "ComSpec",
  "COMSPEC",
  "OS",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_IDENTIFIER",
];

/** Port 9 (discard) on loopback: nothing listens there, so a request through it fails at once. */
export const CLOSED_LOOPBACK_URL = "http://127.0.0.1:9";

/** Loopback stays direct: the model mock, the server under test and the browser handoff. */
const LOOPBACK_NO_PROXY = "127.0.0.1,localhost,::1";

export function assertLabel(label) {
  if (typeof label !== "string" || !LABEL_PATTERN.test(label)) {
    throw new TypeError("a sandbox label is 1-64 lowercase letters, digits, dots or dashes");
  }
  return label;
}

/** A fresh launcher pairing secret: 48 random bytes, far above the product's 32-character floor. */
export function newLauncherSecret(random = randomBytes) {
  return random(48).toString("base64url");
}

function passthrough(source) {
  const env = {};
  for (const name of PASSTHROUGH_ENV) {
    if (typeof source[name] === "string" && source[name] !== "") env[name] = source[name];
  }
  return env;
}

/**
 * On Windows a child process inherits HOMEDRIVE and HOMEPATH from the lab when its environment
 * lacks them (libuv adds them), and they point at the person's home: the sandbox sets them itself.
 */
function homeDriveEnv(homeDir) {
  const drive = /^([A-Za-z]:)([\\/].*)$/u.exec(homeDir);
  return drive === null ? {} : { HOMEDRIVE: drive[1], HOMEPATH: drive[2] };
}

function folderEnv(layout) {
  return {
    HOME: layout.homeDir,
    USERPROFILE: layout.homeDir,
    ...homeDriveEnv(layout.homeDir),
    APPDATA: join(layout.homeDir, "AppData", "Roaming"),
    LOCALAPPDATA: join(layout.homeDir, "AppData", "Local"),
    XDG_CONFIG_HOME: join(layout.homeDir, ".config"),
    XDG_DATA_HOME: join(layout.homeDir, ".local", "share"),
    XDG_STATE_HOME: join(layout.homeDir, ".local", "state"),
    XDG_CACHE_HOME: join(layout.homeDir, ".cache"),
    TEMP: layout.tempDir,
    TMP: layout.tempDir,
    TMPDIR: layout.tempDir,
  };
}

function hermeticEnv(layout, proxyUrl) {
  return {
    KEIKO_OS_KEYCHAIN: "off",
    KEIKO_STATE_DIR: layout.dataDir,
    KEIKO_HTTP_PROXY: proxyUrl,
    KEIKO_HTTPS_PROXY: proxyUrl,
    KEIKO_NO_PROXY: LOOPBACK_NO_PROXY,
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    NO_PROXY: LOOPBACK_NO_PROXY,
    // Keiko's own scope is the one the startup update check reads: a closed port keeps it quiet.
    "npm_config_@oscharko-dev:registry": `${CLOSED_LOOPBACK_URL}/`,
    npm_config_userconfig: join(layout.homeDir, ".npmrc"),
    npm_config_globalconfig: join(layout.homeDir, "npmrc-global-absent"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}

/** The folder layout of one sandbox below `root`, without touching the disk. */
export function sandboxLayout(root, label) {
  const base = join(resolve(root), assertLabel(label));
  const homeDir = join(base, "home");
  return {
    root: base,
    homeDir,
    // Keiko's own default for a person: `.keiko` in the home folder (portable launcher).
    dataDir: join(homeDir, ".keiko"),
    startDir: join(homeDir, "keiko-start"),
    workDir: join(homeDir, "work"),
    profileDir: join(base, "browser-profile"),
    tempDir: join(base, "tmp"),
    logDir: join(base, "logs"),
  };
}

/** The environment of every process started in this sandbox. */
export function sandboxEnv(layout, { source = process.env, proxyUrl = CLOSED_LOOPBACK_URL } = {}) {
  return { ...passthrough(source), ...folderEnv(layout), ...hermeticEnv(layout, proxyUrl) };
}

/**
 * Creates the sandbox folders and returns `{ root, dataDir, homeDir, startDir, workDir, profileDir,
 * tempDir, logDir, env, launcherSecret }`. Its folders, environment and launcher secret stay the
 * same for its whole life, so the data folder can be started again after any stop, also by another
 * version; what Keiko writes into it is the data under test.
 */
export function createSandbox({ root, label, proxyUrl, source, launcherSecret } = {}) {
  const layout = sandboxLayout(root, label);
  for (const dir of [
    layout.homeDir,
    layout.dataDir,
    layout.startDir,
    layout.workDir,
    layout.profileDir,
    layout.tempDir,
    layout.logDir,
    join(layout.homeDir, "AppData", "Roaming"),
    join(layout.homeDir, "AppData", "Local"),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  // An empty user configuration, so npm and git never fall back to the person's own.
  writeFileSync(join(layout.homeDir, ".npmrc"), "");
  writeFileSync(
    join(layout.homeDir, ".gitconfig"),
    "[user]\n\tname = Upgrade Lab\n\temail = upgrade-lab@example.invalid\n",
  );
  return {
    ...layout,
    env: sandboxEnv(layout, { source, proxyUrl }),
    launcherSecret: launcherSecret ?? newLauncherSecret(),
  };
}

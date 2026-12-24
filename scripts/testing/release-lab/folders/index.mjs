import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { URL, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { UI_HOST } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import {
  UI_LAUNCH_ID_FLAG,
  isKeikoUiLaunchId,
} from "@oscharko-dev/keiko-contracts/runtime/ui-launch";
import { readOwnerPrivateFile } from "@oscharko-dev/keiko-security/owner-private-file";
import semver from "semver";
import { sha256FileChunked } from "../../../lib/digest.mjs";
import { STANDALONE_TARGETS } from "../../../build-standalone-package.mjs";
import { assertLockfile } from "../../../build-standalone-npm-package.mjs";
import { FOLDER_PACKAGE_MAX_BYTES } from "../../../lib/folder-package-release.mjs";
import { reserveLoopbackPort } from "../../../lib/smoke-browser-pairing.mjs";
import {
  expectedRuntimePackage,
  folderDrift,
  processesOf,
  runLogged,
  snapshotOutsideNodeModules,
} from "../../qualify-npm-folder-package.mjs";
import { directory } from "../workbench/evidence.mjs";
import { logRows } from "../chat/draft-evidence.mjs";
import {
  lifecycleDisposition,
  observeRuntimeBind,
  rejectUnassignedRuntimeBind,
} from "../desktop/custody.mjs";
import { check, mustReject, parsePrivateLabConfig, withCaseCleanup } from "../desktop/proof.mjs";
import {
  assertContents,
  assertNativeMacArchitecture,
  assertDownloads,
  requiredNode,
  assertLaunchIdentity,
  assertNewLaunch,
  assertExternallyManaged,
  assertInstalledRecord,
  assertRuntimeVersion,
  assertRuntimeBytes,
  lockedTarballs,
  portableLayout,
  registryPath,
} from "./comparison.mjs";
import {
  archiveMemberSha256,
  extractPortableEvidence,
  lockedRegistry,
  portableArchiveEvidence,
  readPortableManifest,
  records,
  unpack,
  verifyPortableReleaseInput,
  verifiedTarballs,
} from "./archives.mjs";

const startAllowance = 15 * 60 * 1000;
const stopAllowance = 2 * 60 * 1000;
const installedMarker = ".keiko-npm-installed";
const productLockKey = "node_modules/@oscharko-dev/keiko";
const lifecycleFixtureName = "keiko-release-lab-lifecycle";
const lifecycleFixtureVersion = "1.0.0";
const macControlPath = ["Library", "Application Support", "Keiko", "control"];
const folderSettingsModel = "folder-lab-offline";
const gatewaySetupTitle = "Connect Keiko to your internal LLMs";
const externallyManagedTitle = "Updates managed by your organization";
const guardPermissionRefusal =
  /^keiko: UI lifecycle operation failed \((?:EACCES|EPERM)\); tracking retained\.$/mu;
const folderPhases = [
  "start",
  "standalone-start",
  "standalone-configured",
  "corrupt-install",
  "first-install",
  "offline-start",
  "stop",
];
const folderIssuers = [
  "bundled-npm",
  "npm-folder-wrapper",
  "portable-cli",
  "keiko-cli",
  "keiko-ui",
];
const folderDestinations = [
  "unix-socket",
  "non-loopback",
  "runtime-loopback",
  "unlisted-loopback",
  "unresolved",
];

function subtree(archive, prefix) {
  return records(archive.folder, archive.names, prefix, archive.modes);
}

export async function changedFile(expected, actual, mode) {
  const changed = new Map(actual);
  const [name] = actual.keys();
  const entry = changed.get(name);
  changed.set(name, {
    ...entry,
    digest: entry.digest === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64),
  });
  await mustReject("payload-changed", () => assertContents(expected, changed, mode));
  if (mode) {
    changed.set(name, { ...entry, executeBits: entry.executeBits ^ 0o100 });
    await mustReject("payload-mode", () => assertContents(expected, changed, mode));
  }
  changed.delete(name);
  await mustReject("payload-count", () => assertContents(expected, changed, mode));
}

export async function standalonePayload({ portable, candidate, asset }) {
  const mode = asset.target !== "windows-x64";
  const expected = subtree(portable, "");
  const actual = subtree(candidate, "Keiko/system/Keiko/");
  const files = new Map([...actual].map(([key, value]) => ["Keiko/" + key, value]));
  assertContents(expected, files, mode);
  await changedFile(expected, files, mode);
}

export async function prunedRuntime({ portable, candidate, asset }) {
  const layout = STANDALONE_TARGETS[asset.target];
  check(layout.os !== "macos" || process.platform === "darwin", "node-mode-host");
  const source = layout.resources.join("/") + "/runtime/";
  const expected = requiredNode(subtree(portable, source + "node/"));
  const actual = subtree(candidate, "Keiko/system/node/");
  const mode = layout.os === "macos";
  assertContents(expected, actual, mode);
  await changedFile(expected, actual, mode);
  for (const key of ["native/usearch.node", "licenses/usearch/LICENSE"]) {
    const original = join(portable.folder, source, key);
    const shipped = join(candidate.folder, "Keiko/system", key);
    check(sha256FileChunked(original) === sha256FileChunked(shipped), "folder-retrieval");
  }
  const extra = new Map(actual);
  extra.set("include/node.h", actual.values().next().value);
  await mustReject("payload-count", () => assertContents(expected, extra, mode));
}

export async function corruptDownload(packages) {
  const [[name, entry]] = assertDownloads(packages);
  const changed = { ...packages, [name]: { ...entry, integrity: "sha512-" } };
  await mustReject("download-integrity", () => assertDownloads(changed));
  const moved = { ...packages, [name]: { ...entry, resolved: "file:local-copy" } };
  await mustReject("download-origin", () => assertDownloads(moved));
}

export async function installationLock({ candidate, asset }) {
  const path = join(candidate.folder, "Keiko/package-lock.json");
  check(sha256FileChunked(path) === candidate.manifest.lockfileSha256, "lock-identity");
  const text = readFileSync(path, "utf8");
  assertLockfile(text, asset.version, asset.target);
  const { packages } = JSON.parse(text);
  assertDownloads(packages);
  await corruptDownload(packages);
}

export async function run({ id, root, evidence }) {
  const form = id === "LAB-0141" ? "standalone" : "npm";
  check(["LAB-0141", "LAB-0113"].includes(id), "unknown-folder-probe");
  const item = await unpack(directory(evidence, id), root, form);
  if (form === "standalone") await standalonePayload(item);
  else {
    await prunedRuntime(item);
    await installationLock(item);
  }
  return { asset: item.asset, status: "passed", negativeControl: "passed" };
}

function nativeTarget() {
  check(
    process.platform === "darwin" &&
      process.getuid() > 0 &&
      ["arm64", "x64"].includes(process.arch),
    "folder-native-host",
  );
  const options = { encoding: "utf8", timeout: 5000, env: { LC_ALL: "C" } };
  const machine = execFileSync("/usr/bin/uname", ["-m"], options).trim();
  const brand = execFileSync(
    "/usr/sbin/sysctl",
    ["-n", "machdep.cpu.brand_string"],
    options,
  ).trim();
  assertNativeMacArchitecture(process.arch, machine, brand);
  return "macos-" + process.arch;
}

function installedPaths(folder, form) {
  const runtime =
    form === "npm"
      ? join(folder, "system/node")
      : join(folder, "system/Keiko/Keiko.app/Contents/Resources/runtime/node");
  const app =
    form === "npm"
      ? join(folder, productLockKey)
      : join(folder, "system/Keiko/Keiko.app/Contents/Resources/app");
  return {
    runtime,
    app,
    node: join(runtime, "bin/node"),
    cli: join(app, "dist/cli/index.js"),
    ...(form === "npm" ? { npm: join(runtime, "lib/node_modules/npm/bin/npm-cli.js") } : {}),
  };
}

function sandboxPolicy(
  profile,
  ports,
  { writable, runtimePort, protectedObserver, lifecycleGuard },
) {
  const base = profile
    .replace('(allow network-outbound (remote ip "localhost:*"))', "")
    .replace('(allow network-outbound (literal "/private/var/run/mDNSResponder"))', "");
  check(!base.includes("(allow network"), "folder-sandbox-policy");
  const network = ports
    .map((port) => `(allow network-outbound (remote tcp4 "localhost:${port}"))`)
    .join("");
  const listeners = [ports[0], runtimePort]
    .filter((port) => port !== undefined)
    .map((port) => {
      const local = `(local tcp4 "localhost:${port}")`;
      return `(allow network-bind ${local})(allow network-inbound ${local})`;
    })
    .join("");
  const packageWrites = writable ? '(subpath (param "PACKAGE_ROOT"))' : "";
  const guardWrites = lifecycleGuard ? '(subpath (param "LIFECYCLE_GUARD"))' : "";
  const observer = protectedObserver
    ? '(deny file-write* file-link file-clone (literal (param "PRIVATE_OBSERVER")))'
    : "";
  return (
    base +
    "(deny network*)(deny file-write*)" +
    network +
    listeners +
    '(allow file-write* (literal "/dev/null") (subpath (param "STATE_ROOT"))' +
    packageWrites +
    guardWrites +
    ")" +
    observer
  );
}

function sandboxArgs(fixture, ports, command, args, options = {}) {
  const { writable = fixture.asset.form === "npm", bindRuntime = false, guard = false } = options;
  const observer = fixture.observer ? ["-D", "PRIVATE_OBSERVER=" + fixture.observer] : [];
  const guardParameter = guard ? ["-D", "LIFECYCLE_GUARD=" + fixture.lifecycleGuard] : [];
  return [
    "-D",
    "STATE_ROOT=" + fixture.state,
    "-D",
    "PACKAGE_ROOT=" + fixture.folder,
    ...observer,
    ...guardParameter,
    "-p",
    sandboxPolicy(fixture.profile, ports, {
      writable,
      runtimePort: bindRuntime ? fixture.runtimePort : undefined,
      protectedObserver: fixture.observer !== undefined,
      lifecycleGuard: guard,
    }),
    command,
    ...args,
  ];
}

function observeNpm(internal, write) {
  const { env, argv, pid, execPath } = internal;
  const expected = env.KEIKO_LAB_FOLDER_NPM;
  if (!expected || (argv[1] !== expected && argv[2] !== "ci")) return;
  const bundled = execPath === env.KEIKO_LAB_FOLDER_NODE && argv[1] === expected;
  const switches = argv.slice(3).filter((value) => /^--(?:no-)?ignore-scripts(?:=|$)/u.test(value));
  const ignoreScripts = switches.length === 1 && switches[0] === "--ignore-scripts";
  write({ kind: "install", pid, bundled, ignoreScripts });
  // The disabled flag is exercised only on the synthetic fixture. Refuse an ambiguous shipped
  // invocation before npm can evaluate any of the shipped dependencies' scripts.
  if (!bundled || argv[2] !== "ci" || !ignoreScripts) throw new Error("folder-install-invocation");
}

function observeFolderUi(internal, write, Server) {
  const { env, argv, pid, execPath } = internal;
  const bundled = execPath === env.KEIKO_LAB_FOLDER_NODE && argv[1] === env.KEIKO_LAB_FOLDER_CLI;
  const position = argv.indexOf(UI_LAUNCH_ID_FLAG, 3);
  const launchId = argv[position + 1];
  const port = Number(env.KEIKO_LAB_FOLDER_RUNTIME_PORT);
  if (
    !bundled ||
    position < 0 ||
    !isKeikoUiLaunchId(launchId) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    write({ kind: "ui-refused" });
    throw new Error("folder-runtime-listener");
  }
  write({ kind: "ui", pid, bundled });
  // Both v1.6.0 and v1.7.0 reserve the private runtime listener with port zero.
  observeRuntimeBind(Server, UI_HOST, port, (boundPort) =>
    write({ kind: "runtime-listener", pid, launchId, port: boundPort }),
  );
}

function observeInvocation(internal, write, Server) {
  const { env, argv, pid, execPath } = internal;
  if (argv[2] === "ui") observeFolderUi(internal, write, Server);
  else if (argv[1] === env.KEIKO_LAB_FOLDER_CLI && ["start", "stop", "portable"].includes(argv[2]))
    write({ kind: "cli", bundledNode: execPath === env.KEIKO_LAB_FOLDER_NODE });
  observeNpm(internal, write);
  if (
    argv[1] === env.KEIKO_LAB_FOLDER_WRAPPER ||
    (argv[1] === env.KEIKO_LAB_FOLDER_CLI && argv[2] === "portable")
  ) {
    write({
      kind: "launcher",
      pid,
      bundled: execPath === env.KEIKO_LAB_FOLDER_NODE,
      inPlace: argv[2] === "portable" && argv[3] === "launch" && argv[4] === "--in-place",
    });
  }
}

function folderConnectOptions(raw) {
  const args = Array.isArray(raw[0]) ? raw[0] : raw;
  const first = args[0];
  if (typeof first === "object" && first !== null) return first;
  if (typeof first === "string" && !(Number(first) >= 0)) return { path: first };
  return { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
}

export function folderEgressDestination(raw, allowed, runtimePort) {
  const options = folderConnectOptions(raw);
  // Node's HTTP Agent sets path to null on ordinary TCP connections. A truthy path
  // selects the pipe transport in Socket.connect; it is never an allowed destination.
  if (options.path) return "unix-socket";
  const host = options.host || "localhost";
  if (!["127.0.0.1", "::1", "localhost"].includes(host)) return "non-loopback";
  const port = Number(options.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "unresolved";
  if (allowed.has(port)) return undefined;
  return port === runtimePort ? "runtime-loopback" : "unlisted-loopback";
}

function folderIssuer({ env, argv, execPath }) {
  if (execPath !== env.KEIKO_LAB_FOLDER_NODE) return "other";
  if (env.KEIKO_LAB_FOLDER_NPM && argv[1] === env.KEIKO_LAB_FOLDER_NPM) return "bundled-npm";
  if (argv[1] === env.KEIKO_LAB_FOLDER_WRAPPER) return "npm-folder-wrapper";
  if (argv[1] !== env.KEIKO_LAB_FOLDER_CLI) return "other";
  if (argv[2] === "ui") return "keiko-ui";
  return argv[2] === "portable" ? "portable-cli" : "keiko-cli";
}

// The preload observes connection attempts before the kernel answers them, including attempts
// the application may catch and discard.
function observeChild(internal, append, Socket, Server, syncExports, isMainThread) {
  const { env } = internal;
  const file = env.KEIKO_LAB_FOLDER_OBSERVATIONS;
  const allowed = new Set(env.KEIKO_LAB_FOLDER_PORTS.split(",").map(Number));
  const phase = folderPhases.includes(env.KEIKO_LAB_FOLDER_PHASE)
    ? env.KEIKO_LAB_FOLDER_PHASE
    : "unknown";
  const issuer = folderIssuer(internal);
  const runtimePort = Number(env.KEIKO_LAB_FOLDER_RUNTIME_PORT);
  const write = (value) =>
    append(file, JSON.stringify({ ...value, phase }) + "\n", { mode: 0o600 });
  if (isMainThread) observeInvocation(internal, write, Server);
  const original = Socket.prototype.connect;
  Socket.prototype.connect = function (...raw) {
    const destination = folderEgressDestination(raw, allowed, runtimePort);
    if (destination) write({ kind: "unlisted-network", destination, issuer });
    return Reflect.apply(original, this, raw);
  };
  syncExports();
}

function refuseShippedScripts(state) {
  const shell = join(state, "refuse-install-script.sh");
  writeFileSync(
    shell,
    '#!/bin/sh\nprintf "invoked\\n" >> "$KEIKO_LAB_SCRIPT_SENTINEL"\nexit 91\n',
    { flag: "wx", mode: 0o700 },
  );
  return {
    npm_config_script_shell: shell,
    KEIKO_LAB_SCRIPT_SENTINEL: join(state, "shipped-script-attempt"),
  };
}

function writeObserver(path) {
  writeFileSync(
    path,
    [
      'import { appendFileSync } from "node:fs";',
      'import { Server } from "node:http";',
      'import { Socket } from "node:net";',
      'import { syncBuiltinESMExports } from "node:module";',
      'import { isMainThread } from "node:worker_threads";',
      `const UI_HOST = ${JSON.stringify(UI_HOST)};`,
      `const UI_LAUNCH_ID_FLAG = ${JSON.stringify(UI_LAUNCH_ID_FLAG)};`,
      `const folderPhases = ${JSON.stringify(folderPhases)};`,
      isKeikoUiLaunchId.toString(),
      observeRuntimeBind.toString(),
      observeNpm.toString(),
      observeFolderUi.toString(),
      observeInvocation.toString(),
      folderConnectOptions.toString(),
      folderEgressDestination.toString(),
      folderIssuer.toString(),
      "(" +
        observeChild.toString() +
        ")(process, appendFileSync, Socket, Server, syncBuiltinESMExports, isMainThread);",
    ].join("\n"),
    { mode: 0o600, flag: "wx" },
  );
}

async function nativeFixture(inputFolder, root, asset) {
  const { SEATBELT_DENY_EGRESS_PROFILE: profile } = await import("@oscharko-dev/keiko-sandbox");
  const folder = realpathSync(inputFolder);
  const fixtureRoot = realpathSync(root);
  const home = join(fixtureRoot, "private-home");
  const state = join(home, ".keiko-standalone");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const lifecycleGuard = lifecycleGuardDirectory(home, state);
  mkdirSync(lifecycleGuard, { recursive: true, mode: 0o700 });
  const port = await reserveLoopbackPort();
  const runtimePort = await reserveLoopbackPort();
  check(port !== runtimePort, "folder-runtime-listener-allocation");
  const observer = join(fixtureRoot, "lab-observer.mjs");
  const observations = join(state, "lab-observer.jsonl");
  writeObserver(observer);
  const secret = randomBytes(32).toString("hex");
  const env = {
    HOME: home,
    USERPROFILE: home,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    LANG: "en_US.UTF-8",
    TMPDIR: state,
    TMP: state,
    TEMP: state,
    KEIKO_UI_PORT: String(port),
    KEIKO_OS_KEYCHAIN: "off",
    KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: secret,
  };
  return {
    home,
    state,
    lifecycleGuard,
    env,
    secret,
    observer,
    observations,
    port,
    runtimePort,
    asset,
    folder,
    profile,
    tracked: new Map(),
    shippedScripts: asset.form === "npm" ? refuseShippedScripts(state) : {},
    base: "http://127.0.0.1:" + port,
    ...installedPaths(folder, asset.form),
  };
}

function lifecycleGuardDirectory(home, state) {
  // Both pinned tags fold canonical macOS state paths before hashing. The stable guard's
  // parent is outside the removable application state (ADR-0121, CLI lifecycle guard).
  const identity = createHash("sha256").update(realpathSync(state).toLowerCase()).digest("hex");
  return join(home, ...macControlPath, `.keiko-lifecycle-${identity}`);
}

function observerEnv(fixture, ports, phase) {
  return {
    NODE_OPTIONS: "--import=" + pathToFileURL(fixture.observer).href,
    KEIKO_LAB_FOLDER_OBSERVATIONS: fixture.observations,
    KEIKO_LAB_FOLDER_PHASE: phase,
    KEIKO_LAB_FOLDER_PORTS: ports.join(","),
    KEIKO_LAB_FOLDER_RUNTIME_PORT: String(fixture.runtimePort),
    KEIKO_LAB_FOLDER_NODE: fixture.node,
    KEIKO_LAB_FOLDER_CLI: fixture.cli,
    ...(fixture.npm ? { KEIKO_LAB_FOLDER_NPM: fixture.npm } : {}),
    KEIKO_LAB_FOLDER_WRAPPER: join(fixture.folder, "system/keiko-npm.mjs"),
  };
}

function wrapper(fixture, action, ports, { env = {}, phase = action } = {}) {
  const layout = STANDALONE_TARGETS[fixture.asset.target];
  const file = join(fixture.folder, action === "start" ? layout.startName : layout.stopName);
  return runLogged(
    "/usr/bin/sandbox-exec",
    sandboxArgs(fixture, ports, file, [], { bindRuntime: action === "start", guard: true }),
    {
      cwd: fixture.home,
      env: {
        ...fixture.env,
        ...env,
        ...fixture.shippedScripts,
        ...observerEnv(fixture, ports, phase),
      },
      logPath: join(fixture.state, "wrapper-" + randomBytes(8).toString("hex")),
      timeoutMs: action === "start" ? startAllowance : stopAllowance,
    },
  );
}

async function health(fixture) {
  let response;
  try {
    response = await globalThis.fetch(fixture.base + "/api/health", {
      signal: globalThis.AbortSignal.timeout(2000),
      redirect: "error",
      headers: { Connection: "close" },
    });
  } catch (error) {
    if (error.cause?.code === "ECONNREFUSED") return undefined;
    throw error;
  }
  check(response.ok, "folder-health-status");
  return response.json();
}

function readObservations(fixture) {
  if (!existsSync(fixture.observations)) return [];
  let rows;
  try {
    rows = readFileSync(fixture.observations, "utf8").split("\n").filter(Boolean).map(JSON.parse);
  } catch {
    check(false, "folder-observation-read");
  }
  check(
    rows.every((row) => row && typeof row === "object" && !Array.isArray(row)),
    "folder-observation-read",
  );
  return rows;
}

function pidRecord(fixture) {
  const value = readOwnerPrivateFile(join(fixture.state, "ui.pid"), { maxBytes: 512 });
  if (value === undefined) return undefined;
  const [pid, launchId] = value.split("\n");
  return { pid: /^[1-9]\d*$/u.test(pid) ? Number(pid) : undefined, launchId };
}

function bundledProcess(fixture, pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  const binary = spawnSync("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"], {
    encoding: "utf8",
    timeout: 5000,
  });
  return (
    binary.status === 0 && binary.stdout.split("\n").includes("n" + realpathSync(fixture.node))
  );
}

function nativeProcesses() {
  const result = spawnSync("/bin/ps", ["-axo", "pid=,ppid=,pgid=,uid=,lstart="], {
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 8 * 1024 * 1024,
    env: { LC_ALL: "C" },
  });
  check(result.status === 0 && typeof result.stdout === "string", "folder-process-list");
  const processes = new Map();
  for (const line of result.stdout.split("\n")) {
    const [, pid, parent, group, uid, started] =
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S.*)$/u.exec(line) ?? [];
    if (Number(uid) === process.getuid() && started !== "-") {
      processes.set(Number(pid), {
        pid: Number(pid),
        parent: Number(parent),
        group: Number(group),
        started,
      });
    }
  }
  return processes;
}

function sameProcess(record, live) {
  return live?.started === record.started && live.group === record.group;
}

function remainingTracked(fixture, live = nativeProcesses()) {
  return [...fixture.tracked.values()].filter((entry) => sameProcess(entry, live.get(entry.pid)));
}

function trackOwnedProcesses(fixture) {
  const live = nativeProcesses();
  const children = new Map();
  for (const entry of live.values()) {
    if (!children.has(entry.parent)) children.set(entry.parent, []);
    children.get(entry.parent).push(entry.pid);
  }
  const queue = remainingTracked(fixture, live).map(({ pid }) => pid);
  for (const { bundled, pid } of readObservations(fixture)) {
    if (bundled === true && live.has(pid) && bundledProcess(fixture, pid)) queue.push(pid);
  }
  const visited = new Set();
  for (const pid of queue) {
    if (visited.has(pid)) continue;
    visited.add(pid);
    fixture.tracked.set(pid, live.get(pid));
    queue.push(...(children.get(pid) ?? []));
  }
}

async function currentLaunch(fixture) {
  const ready = await health(fixture);
  const pid = pidRecord(fixture);
  assertLaunchIdentity(ready, fixture.asset.version, pid, bundledProcess(fixture, pid?.pid));
  assertLifecycleGuard(fixture.lifecycleGuard);
  const observations = readObservations(fixture);
  check(
    observations.some((row) => row.kind === "ui" && row.pid === pid.pid && row.bundled === true),
    "folder-unobserved-ui",
  );
  assertFolderRuntimeListener(observations, pid, fixture.runtimePort);
  trackOwnedProcesses(fixture);
  check(
    remainingTracked(fixture).some((entry) => entry.pid === pid.pid),
    "folder-process-untracked",
  );
  return { ...ready, pid: pid.pid };
}

export function assertFolderRuntimeListener(rows, launch, runtimePort) {
  const matches = rows.filter(
    (row) =>
      row.kind === "runtime-listener" && row.pid === launch.pid && row.launchId === launch.launchId,
  );
  check(matches.length === 1 && matches[0].port === runtimePort, "folder-runtime-listener");
}

const folderLifecycleStages = [
  [/^sandbox-exec: /mu, "sandbox-exec-refused"],
  [/^Keiko is incomplete: files are missing /mu, "distribution-incomplete"],
  [
    /^keiko portable launch: macOS runtime activation is incomplete\s*$/mu,
    "macos-activation-refused",
  ],
  [/^keiko portable launch: portable setup manifest\b/mu, "portable-manifest-refused"],
  [guardPermissionRefusal, "lifecycle-guard-permission"],
  [/^keiko start: failed to publish the UI process pid\b/mu, "pid-publication-refused"],
  [
    /^keiko start: (?:failed to spawn the UI process|UI process failed to launch)\b/mu,
    "ui-spawn-refused",
  ],
  [/^keiko start: installed native runtime could not be verified\./mu, "native-runtime-refused"],
  [/^keiko stop: failed to stop pid\b/mu, "ui-stop-refused"],
  [/\bEINTEGRITY\b/u, "npm-integrity-refused"],
  [/^Keiko could not be loaded from the npm registry\./mu, "npm-install-refused"],
  [/^Keiko UI running on /mu, "ui-healthy"],
  [/^Keiko UI stopped(?: \(forced\))?\./mu, "ui-stopped"],
];

function folderMarkerDisposition(rows, kind, accepts) {
  if (rows === undefined) return "unavailable";
  const markers = rows.filter((row) => row.kind === kind);
  if (markers.length === 0) return "unobserved";
  return markers.every(accepts) ? "observed" : "refused";
}

export function folderWrapperDisposition(result, rows, runtimePort) {
  const { status, diagnostic } = lifecycleDisposition({
    status: result.status,
    stderr: result.output,
  });
  const output = result.output ?? "";
  const stage =
    folderLifecycleStages.find(([pattern]) => pattern.test(output))?.[1] ??
    (diagnostic === "unclassified" && /^keiko portable launch: /mu.test(output)
      ? "portable-launch-refused"
      : diagnostic);
  return {
    status,
    stage,
    launcher: folderMarkerDisposition(rows, "launcher", (row) => row.bundled === true),
    cli: folderMarkerDisposition(rows, "cli", (row) => row.bundledNode === true),
    install: folderMarkerDisposition(
      rows,
      "install",
      (row) => row.bundled === true && row.ignoreScripts === true,
    ),
    ui: rows?.some((row) => row.kind === "ui-refused")
      ? "refused"
      : folderMarkerDisposition(rows, "ui", (row) => row.bundled === true),
    listener: folderMarkerDisposition(rows, "runtime-listener", (row) => row.port === runtimePort),
  };
}

function folderWrapperCause(fixture, result, phase) {
  let rows;
  try {
    rows = readObservations(fixture).filter((row) => row.phase === phase);
  } catch {
    rows = undefined;
  }
  return new Error(
    `Folder wrapper disposition ${JSON.stringify(folderWrapperDisposition(result, rows, fixture.runtimePort))}`,
  );
}

async function start(fixture, ports, options) {
  const result = await wrapper(fixture, "start", ports, options);
  if (result.status !== 0)
    check(false, "folder-start", { cause: folderWrapperCause(fixture, result, options.phase) });
  return currentLaunch(fixture);
}

function assertLifecycleGuard(directory) {
  const guard = lstatSync(join(directory, ".keiko", "guards", "ui.pid"), { throwIfNoEntry: false });
  check(guard?.isFile() && guard.nlink === 1, "folder-lifecycle-guard");
}

export function assertStandaloneHome(fixture) {
  const expectedPath = [
    ...macControlPath,
    basename(fixture.lifecycleGuard),
    ".keiko",
    "guards",
    "ui.pid",
  ];
  let directory = fixture.home;
  for (const [index, entry] of expectedPath.entries()) {
    const expected = index === 0 ? [entry, basename(fixture.state)].sort() : [entry];
    const info = lstatSync(directory, { throwIfNoEntry: false });
    check(
      info?.isDirectory() && isDeepStrictEqual(readdirSync(directory).sort(), expected),
      "folder-standalone-home-drift",
    );
    directory = join(directory, entry);
  }
  assertLifecycleGuard(fixture.lifecycleGuard);
}

async function rejectUnassignedLifecycleGuard(fixture) {
  // Exercise the real status command without starting a UI or touching the live guard.
  const state = mkdtempSync(join(fixture.state, "control-probe-"));
  const refusedGuard = lifecycleGuardDirectory(fixture.home, state);
  const result = await runLogged(
    "/usr/bin/sandbox-exec",
    sandboxArgs(fixture, [], fixture.node, [fixture.cli, "status", "--state-dir", state], {
      writable: false,
      guard: true,
    }),
    {
      cwd: fixture.home,
      env: fixture.env,
      logPath: join(state, "status.log"),
      timeoutMs: 5000,
    },
  );
  const disposition = folderWrapperDisposition(result, [], fixture.runtimePort);
  check(
    disposition.status === 1 &&
      disposition.stage === "lifecycle-guard-permission" &&
      !existsSync(refusedGuard),
    "folder-lifecycle-guard-control",
    { cause: new Error(`Folder guard control disposition ${JSON.stringify(disposition)}`) },
  );
}

async function stop(fixture, launch) {
  const { expect } = await import("@playwright/test");
  trackOwnedProcesses(fixture);
  const result = await wrapper(fixture, "stop", [fixture.port]);
  if (result.status !== 0)
    check(false, "folder-stop", { cause: folderWrapperCause(fixture, result, "stop") });
  await expect
    .poll(
      async () => (await health(fixture)) === undefined && remainingTracked(fixture).length === 0,
      { timeout: 30000 },
    )
    .toBe(true);
  check(
    pidRecord(fixture) === undefined &&
      !bundledProcess(fixture, launch.pid) &&
      processesOf(fixture.folder, "darwin").length === 0,
    "folder-leftover-process",
  );
  const rows = logRows(fixture.state);
  check(
    rows.some((row) => row.op === "process.started" && row.pid === launch.pid) &&
      rows.some(
        (row) =>
          row.op === "process.exiting" &&
          row.pid === launch.pid &&
          ["sigterm", "shutdown-request"].includes(row.reason),
      ),
    "folder-stop-evidence",
  );
}

async function cleanFailedLaunch(fixture) {
  trackOwnedProcesses(fixture);
  if (remainingTracked(fixture).length === 0 && processesOf(fixture.folder, "darwin").length === 0)
    return;
  await wrapper(fixture, "stop", [fixture.port]);
  trackOwnedProcesses(fixture);
  signalTracked(fixture, "SIGTERM");
  try {
    await noLeftovers(fixture);
  } catch (error) {
    // A process that ignores SIGTERM must not outlive the case, and the case still fails for it.
    signalTracked(fixture, "SIGKILL");
    return withCaseCleanup(Promise.reject(error), () => noLeftovers(fixture));
  }
}

function signalTracked(fixture, signal) {
  for (const entry of remainingTracked(fixture)) {
    // Recheck the incarnation before signalling. The command-line scan only detects leftovers.
    if (!sameProcess(entry, nativeProcesses().get(entry.pid))) continue;
    try {
      process.kill(entry.pid, signal);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
}

async function noLeftovers(fixture) {
  const { expect } = await import("@playwright/test");
  await expect
    .poll(() => remainingTracked(fixture).length + processesOf(fixture.folder, "darwin").length, {
      timeout: 30000,
    })
    .toBe(0);
}

function rejectCleanup(cause) {
  try {
    check(false, "folder-cleanup-failed");
  } catch (error) {
    Object.defineProperty(error, "cause", { value: cause });
    throw error;
  }
}

function withNativeCleanup(operation, cleanup) {
  return withCaseCleanup(operation, async () => {
    try {
      await cleanup();
    } catch (error) {
      rejectCleanup(error);
    }
  });
}

function withFolder(fixture, operation) {
  return withNativeCleanup(operation, () => cleanFailedLaunch(fixture));
}

async function assertSandboxDenial(fixture, ports, deniedPort, path) {
  const input = [
    'import { createServer } from "node:http";',
    'import { connect } from "node:net";',
    'import { closeSync, openSync, writeFileSync } from "node:fs";',
    rejectUnassignedRuntimeBind.toString(),
    'const denied = (error) => ["EACCES", "EPERM"].includes(error.code);',
    'try { writeFileSync(process.argv[2], "outside", { flag: "wx" }); process.exit(21); }',
    "catch (error) { if (!denied(error)) process.exit(22); }",
    'try { closeSync(openSync(process.argv[3], "r+")); process.exit(25); }',
    "catch (error) { if (!denied(error)) process.exit(26); }",
    `if (!(await rejectUnassignedRuntimeBind(createServer, ${JSON.stringify(UI_HOST)}))) process.exit(27);`,
    'const socket = connect({ port: Number(process.argv[1]), host: "127.0.0.1" });',
    'socket.once("connect", () => process.exit(23));',
    'socket.once("error", (error) => process.exit(denied(error) ? 0 : 24));',
  ].join("\n");
  const probe = spawnSync(
    "/usr/bin/sandbox-exec",
    sandboxArgs(
      fixture,
      ports,
      fixture.node,
      ["--input-type=module", "-e", input, String(deniedPort), path, fixture.observer],
      { bindRuntime: true, guard: true },
    ),
    { env: fixture.env, cwd: fixture.home, timeout: 5000, stdio: "ignore" },
  );
  check(probe.status === 0 && !existsSync(path), "folder-sandbox-control");
}

// An empty network record means something only if the same preload records a refused attempt.
async function rejectObservedAttempt(fixture, ports, deniedPort) {
  const control = { ...fixture, observations: join(fixture.state, "observer-control.jsonl") };
  const input = [
    'import { connect } from "node:net";',
    'const socket = connect({ port: Number(process.argv[1]), host: "127.0.0.1" });',
    'socket.once("connect", () => process.exit(23));',
    'socket.once("error", () => process.exit(0));',
  ].join("\n");
  const probe = spawnSync(
    "/usr/bin/sandbox-exec",
    sandboxArgs(control, ports, fixture.node, [
      "--input-type=module",
      "-e",
      input,
      String(deniedPort),
    ]),
    {
      env: { ...fixture.env, ...observerEnv(control, ports, "control") },
      cwd: fixture.home,
      timeout: 5000,
      stdio: "ignore",
    },
  );
  check(probe.status === 0, "folder-observer-control");
  await mustReject("folder-egress-attempt", () => cleanNetwork(control));
}

async function offlineControl(fixture, parent, ports) {
  const server = createServer((socket) => socket.destroy());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const path = join(parent, "outside-" + randomBytes(8).toString("hex"));
  const { port } = server.address();
  return withNativeCleanup(
    assertSandboxDenial(fixture, ports, port, path).then(() =>
      rejectObservedAttempt(fixture, ports, port),
    ),
    async () => {
      const closed = once(server, "close");
      server.close();
      await closed;
    },
  );
}

async function openSettings(page) {
  const [{ expect }, { activateWindow }] = await Promise.all([
    import("@playwright/test"),
    import("../../../../tests/e2e/support/window-chrome.ts"),
  ]);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("region", { name: /^Settings/u });
  await activateWindow(settings);
  await settings.getByRole("button", { name: "General", exact: true }).click();
  await settings.getByRole("button", { name: "Review updates", exact: true }).click();
  const updates = page.locator('section[aria-labelledby="updates-window-title"]');
  await expect(
    updates.getByRole("heading", { name: externallyManagedTitle, exact: true }),
  ).toBeVisible();
  await expect(updates.getByRole("button", { name: "Install update", exact: true })).toHaveCount(0);
  await expect(updates.getByRole("button", { name: "Update Keiko", exact: true })).toHaveCount(0);
}

async function npmRuntimeReadiness(page) {
  const { validateCodingWorkbenchRuntimeReadiness } =
    await import("@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api");
  const response = await page.request.get(
    "/api/coding-workbench/runtime/readiness?requestedMode=governed-assist",
  );
  check(response.ok(), "folder-runtime-readiness");
  const readiness = validateCodingWorkbenchRuntimeReadiness(await response.json());
  check(
    readiness.ok && readiness.value.requestedMode === "governed-assist",
    "folder-runtime-readiness",
  );
  const { runtimeAvailable, runtimeUnavailableReason, runtimeVersion } = readiness.value;
  if (!runtimeAvailable) return { available: false, reason: runtimeUnavailableReason };
  check(runtimeVersion?.origin === "npm-runtime-package", "folder-runtime-origin");
  return {
    available: true,
    opencode: runtimeVersion.opencode,
    evidenceClass: readiness.value.runtimeEvidenceClass,
  };
}

function folderSettingsPath(state) {
  return join(state, "ui", "keiko.config.json");
}

export function seedFolderSettingsProfile(state, unassignedPort) {
  const path = folderSettingsPath(state);
  const metadata = JSON.stringify({
    providers: [{ modelId: folderSettingsModel, baseUrl: `http://127.0.0.1:${unassignedPort}/v1` }],
  });
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, metadata, { mode: 0o600, flag: "wx" });
  const verify = () => {
    check(readOwnerPrivateFile(path, { maxBytes: 512 }) === metadata, "folder-settings-profile");
  };
  verify();
  return verify;
}

async function prepareFolderSettings(fixture) {
  const port = await reserveLoopbackPort();
  check(port !== fixture.port && port !== fixture.runtimePort, "folder-settings-provider-port");
  return {
    // The parser requires a value even for an unactivated model. No provider accepts this value.
    env: { KEIKO_MODEL_FOLDER_LAB_OFFLINE_API_KEY: "keiko-folder-lab-unused" },
    verify: seedFolderSettingsProfile(fixture.state, port),
  };
}

async function verifyBrowserLaunch(page, fixture, launch) {
  const response = await page.request.get("/api/health");
  check(response.ok(), "folder-browser-launch");
  const { launchId, instanceId } = parsePrivateLabConfig(
    await response.text(),
    "folder-browser-launch",
  );
  const record = pidRecord(fixture);
  check(
    launchId === launch.launchId &&
      instanceId === launch.instanceId &&
      record?.launchId === launchId &&
      record?.pid === launch.pid,
    "folder-browser-launch",
  );
}

async function observeGatewayProfile(page, expect, profile) {
  const response = await page.request.get("/api/models");
  check(response.ok(), "folder-gateway-catalog");
  const { models } = parsePrivateLabConfig(await response.text(), "folder-gateway-catalog");
  check(Array.isArray(models), "folder-gateway-catalog");
  const setup = page.getByRole("dialog", { name: gatewaySetupTitle, exact: true });
  if (profile === "cold") {
    check(models.length === 0, "folder-cold-gateway-catalog");
    await expect(setup).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Settings", exact: true, includeHidden: true }),
    ).toHaveCount(0);
    return;
  }
  const [model] = models;
  check(
    models.length === 1 &&
      model?.id === folderSettingsModel &&
      model.kind === "chat" &&
      model.conversationReady !== true &&
      model.conversationCheckPending !== true,
    "folder-configured-gateway-catalog",
  );
  await expect(setup).toHaveCount(0);
  await openSettings(page);
}

async function installedUi(fixture, theme, launch, profile) {
  if (profile === "cold") {
    check(
      readOwnerPrivateFile(folderSettingsPath(fixture.state), { maxBytes: 512 }) === undefined,
      "folder-cold-gateway-profile",
    );
  }
  const [{ chromium, expect }, { pairBrowserPage }, { privateEnv }] = await Promise.all([
    import("@playwright/test"),
    import("../../../../tests/e2e/support/browser-pairing.ts"),
    import("../desktop/installed-desktop.mjs"),
  ]);
  const browser = await chromium.launch({ env: privateEnv(join(fixture.state, "browser")) });
  return withNativeCleanup(
    observeInstalledUi(browser, { fixture, theme, launch, profile }, { expect, pairBrowserPage }),
    () => browser.close(),
  );
}

async function observeInstalledUi(
  browser,
  { fixture, theme, launch, profile },
  { expect, pairBrowserPage },
) {
  const context = await browser.newContext({
    baseURL: fixture.base,
    colorScheme: theme,
    locale: "en-US",
    serviceWorkers: "block",
    viewport: { width: 1440, height: 1000 },
  });
  let external = 0;
  await context.route("**/*", (route) => {
    const target = new URL(route.request().url());
    if (target.origin === fixture.base || ["data:", "blob:"].includes(target.protocol))
      return route.continue();
    external += 1;
    return route.abort("blockedbyclient");
  });
  await context.addInitScript(
    (mode) => globalThis.localStorage.setItem("keiko.theme", mode),
    theme,
  );
  const page = await context.newPage();
  await pairBrowserPage(page, fixture.secret, fixture.base);
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await expect(page.locator("main.workspace")).toBeVisible();
  await verifyBrowserLaunch(page, fixture, launch);
  await observeGatewayProfile(page, expect, profile);
  const preflight = await page.request.get("/api/update/preflight");
  check(preflight.ok(), "folder-update-report");
  assertExternallyManaged(await preflight.json());
  let readiness;
  if (fixture.asset.form === "npm") readiness = await npmRuntimeReadiness(page);
  await verifyBrowserLaunch(page, fixture, launch);
  check(external === 0, "folder-browser-egress");
  return readiness;
}

export function folderEgressSummary(rows) {
  const counts = new Map();
  for (const row of rows) {
    if (row.kind !== "unlisted-network") continue;
    const destination = folderDestinations.includes(row.destination) ? row.destination : "unknown";
    const issuer = folderIssuers.includes(row.issuer) ? row.issuer : "other";
    const phase = folderPhases.includes(row.phase) ? row.phase : "unknown";
    const key = `${destination}/${issuer}/${phase}`;
    const existing = counts.get(key);
    if (existing) existing.count += 1;
    else counts.set(key, { destination, issuer, phase, count: 1 });
  }
  return [...counts.values()];
}

function cleanNetwork(fixture) {
  const attempts = folderEgressSummary(readObservations(fixture));
  check(attempts.length === 0, "folder-egress-attempt", {
    cause: new Error(`Folder network attempts ${JSON.stringify(attempts)}`),
  });
}

async function standaloneStart(item, root, theme) {
  const folder = join(item.candidate.folder, "Keiko");
  const fixture = await nativeFixture(folder, root, item.asset);
  return withFolder(fixture, proveStandaloneNativeStart(item, fixture, theme));
}

export async function rejectStandaloneNativeBoundary(fixture) {
  await offlineControl(fixture, fixture.folder, [fixture.port]);
  await rejectUnassignedLifecycleGuard(fixture);
}

export async function proveStandaloneNativeStart(item, fixture, theme) {
  await standalonePayload(item);
  const before = snapshotOutsideNodeModules(fixture.folder);
  await rejectStandaloneNativeBoundary(fixture);
  const cold = await startStandalone(fixture, "standalone-start");
  await installedUi(fixture, theme, cold, "cold");
  await stop(fixture, cold);
  const settings = await prepareFolderSettings(fixture);
  const configured = await startStandalone(fixture, "standalone-configured", settings.env);
  assertNewLaunch(cold, configured);
  await installedUi(fixture, theme, configured, "configured");
  await stop(fixture, configured);
  settings.verify();
  check(
    readObservations(fixture).filter(({ kind }) => kind === "launcher").length === 2,
    "folder-standalone-in-place",
  );
  cleanNetwork(fixture);
  check(
    isDeepStrictEqual(before, snapshotOutsideNodeModules(fixture.folder)) &&
      lstatSync(join(fixture.folder, "node_modules"), { throwIfNoEntry: false }) === undefined,
    "folder-payload-drift",
  );
  assertStandaloneHome(fixture);
  await mustReject("folder-launch-identity", () =>
    assertLaunchIdentity(cold, item.asset.version, { pid: cold.pid }, true),
  );
  await mustReject("folder-reused-launch", () => assertNewLaunch(cold, cold));
  return { nodeSha256: sha256FileChunked(fixture.node), launches: 2 };
}

async function startStandalone(fixture, phase, env) {
  const launch = await start(fixture, [fixture.port], { env, phase });
  const launchers = readObservations(fixture).filter(
    (row) => row.kind === "launcher" && row.phase === phase,
  );
  check(
    launchers.length === 1 && launchers[0].bundled === true && launchers[0].inPlace === true,
    "folder-standalone-in-place",
  );
  return launch;
}

function packageJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function productLock(fixture, candidate) {
  const file = join(fixture.folder, "package-lock.json");
  const declared = candidate.manifest.lockfileSha256;
  const shipped = sha256FileChunked(file);
  check(shipped === declared, "lock-identity");
  const { packages } = packageJson(file);
  const runtime = lockedTarballs(packages);
  const product = packages[productLockKey];
  check(
    product?.version === fixture.asset.version && typeof product.resolved === "string",
    "folder-product-lock",
  );
  return { packages, runtime, productPath: registryPath(product.resolved), shipped, declared };
}

function registryConfig(fixture, mirror) {
  writeFileSync(
    join(fixture.folder, ".npmrc"),
    "registry=http://127.0.0.1:" + mirror.port + "/\n",
    { mode: 0o600 },
  );
}

function quietScript(marker) {
  check(!existsSync(marker), "folder-script-executed");
}

function privateJson(path, value) {
  writeFileSync(path, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx" });
}

function controlNpm(fixture, cwd, args, label, env = {}) {
  return runLogged(
    "/usr/bin/sandbox-exec",
    sandboxArgs(
      fixture,
      [],
      fixture.node,
      [
        fixture.npm,
        ...args,
        "--offline",
        "--no-audit",
        "--no-fund",
        "--no-update-notifier",
        "--cache",
        join(cwd, "cache"),
        "--logs-dir",
        join(cwd, "logs"),
      ],
      { writable: false },
    ),
    {
      cwd,
      env: {
        HOME: fixture.home,
        PATH: dirname(fixture.node) + ":" + fixture.env.PATH,
        TMPDIR: fixture.state,
        LANG: fixture.env.LANG,
        ...env,
      },
      logPath: join(fixture.state, `lifecycle-${label}.log`),
      timeoutMs: 30000,
    },
  );
}

async function lifecycleTarball(fixture, control) {
  const source = join(control, "source");
  mkdirSync(source, { mode: 0o700 });
  privateJson(join(source, "package.json"), {
    name: lifecycleFixtureName,
    version: lifecycleFixtureVersion,
    private: true,
    files: ["marker.mjs"],
    scripts: { postinstall: "node marker.mjs" },
  });
  writeFileSync(
    join(source, "marker.mjs"),
    [
      'import { writeFileSync } from "node:fs";',
      'writeFileSync(new URL("./postinstall-seen", import.meta.url), "invoked\\n", { flag: "wx", mode: 0o600 });',
    ].join("\n"),
    { mode: 0o600, flag: "wx" },
  );
  const packed = await controlNpm(
    fixture,
    source,
    ["pack", "--ignore-scripts", "--pack-destination", control],
    "pack",
  );
  check(packed.status === 0, "folder-script-control-pack");
  const name = `${lifecycleFixtureName}-${lifecycleFixtureVersion}.tgz`;
  const file = join(control, name);
  const entry = lstatSync(file, { throwIfNoEntry: false });
  check(entry?.isFile() && entry.size > 0 && entry.size <= 65536, "folder-script-control-tarball");
  return {
    resolved: "file:../" + name,
    integrity: "sha512-" + createHash("sha512").update(readFileSync(file)).digest("base64"),
  };
}

function runLifecycleFixture(fixture, tarball, project, ignoreScripts, env) {
  mkdirSync(project, { mode: 0o700 });
  const root = {
    name: "keiko-release-lab-control",
    version: "1.0.0",
    dependencies: { [lifecycleFixtureName]: tarball.resolved },
  };
  const dependency = "node_modules/" + lifecycleFixtureName;
  privateJson(join(project, "package.json"), { ...root, private: true });
  privateJson(join(project, "package-lock.json"), {
    name: root.name,
    version: root.version,
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": root,
      [dependency]: { version: lifecycleFixtureVersion, ...tarball, hasInstallScript: true },
    },
  });
  return controlNpm(
    fixture,
    project,
    [
      "ci",
      "--prefix",
      project,
      "--workspaces=false",
      ignoreScripts ? "--ignore-scripts" : "--ignore-scripts=false",
    ],
    basename(project),
    env,
  );
}

async function installLifecycleFixture(fixture, tarball, project, ignoreScripts) {
  const done = await runLifecycleFixture(fixture, tarball, project, ignoreScripts);
  check(done.status === 0, "folder-script-control-install");
  const dependency = "node_modules/" + lifecycleFixtureName;
  const installed = packageJson(join(project, dependency, "package.json"));
  check(
    installed.name === lifecycleFixtureName && installed.version === lifecycleFixtureVersion,
    "folder-script-control-dependency",
  );
  return join(project, dependency, "postinstall-seen");
}

export async function rejectNpmInstallLifecycle(fixture) {
  const control = join(fixture.state, "lifecycle-control");
  mkdirSync(control, { mode: 0o700 });
  const tarball = await lifecycleTarball(fixture, control);
  const quiet = await installLifecycleFixture(fixture, tarball, join(control, "suppressed"), true);
  quietScript(quiet);
  const active = await installLifecycleFixture(fixture, tarball, join(control, "enabled"), false);
  check(
    existsSync(active) && readFileSync(active, "utf8") === "invoked\n",
    "folder-script-control",
  );
  await mustReject("folder-script-executed", () => quietScript(active));
  // The shell that guards the shipped install must itself record and refuse an attempt.
  const guard = refuseShippedScripts(control);
  const refused = await runLifecycleFixture(
    fixture,
    tarball,
    join(control, "refused"),
    false,
    guard,
  );
  check(refused.status !== 0 && refused.status !== null, "folder-script-guard-control");
  await mustReject("folder-script-executed", () => quietScript(guard.KEIKO_LAB_SCRIPT_SENTINEL));
}

function ordinaryCopy(source, target) {
  cpSync(source, target, {
    recursive: true,
    force: false,
    errorOnExist: true,
    filter(file) {
      const entry = lstatSync(file);
      check(entry.isDirectory() || entry.isFile(), "folder-copy-link");
      return true;
    },
  });
}

async function matchingRuntime(fixture, lock, tarball, requests) {
  const { runtimePackageLayout } = await import("../../../build-coding-runtime-npm-package.mjs");
  const product = packageJson(join(fixture.app, "package.json"));
  check(product.version === fixture.asset.version, "folder-installed-product");
  const chosen = expectedRuntimePackage(fixture.asset.target, product);
  check(chosen !== undefined, "folder-undeclared-runtime");
  const location = "node_modules/" + chosen.name;
  const locked = lock.packages[location];
  const installed = join(fixture.folder, location);
  check(lstatSync(installed).isDirectory(), "folder-runtime-directory");
  const runtime = packageJson(join(installed, "package.json"));
  check(runtime.name === chosen.name, "folder-runtime-name");
  assertRuntimeVersion(chosen.range, locked?.version, runtime.version);
  const path = registryPath(locked.resolved);
  check(requests.has(path) && requests.has(lock.productPath), "folder-runtime-download");
  const { file } = tarball(lock.runtime.get(path));
  const executable = runtimePackageLayout(fixture.asset.target).executablePath;
  const shipped = await archiveMemberSha256(file, "package/" + executable);
  const binary = join(installed, executable);
  check(
    lstatSync(binary).isFile() && Boolean(lstatSync(binary).mode & 0o111),
    "folder-runtime-executable",
  );
  assertRuntimeBytes(shipped, sha256FileChunked(binary));
  return { runtimeVersion: runtime.version, runtimeSha256: shipped, binary };
}

function installationProof(fixture, lock) {
  const marker = join(fixture.folder, "node_modules", installedMarker);
  const info = lstatSync(marker, { throwIfNoEntry: false });
  check(info?.isFile() && info.nlink === 1 && info.size <= 512, "folder-installation-record");
  assertInstalledRecord(lock.shipped, lock.declared, readFileSync(marker, "utf8").trim());
  const observed = readObservations(fixture).filter((row) => row.kind === "install");
  check(
    observed.length === 1 && observed[0].bundled === true && observed[0].ignoreScripts === true,
    "folder-install-lifecycle",
  );
  quietScript(fixture.shippedScripts.KEIKO_LAB_SCRIPT_SENTINEL);
  cleanNetwork(fixture);
}

function withMirror(mirror, operation) {
  return withNativeCleanup(operation, () => mirror.stop());
}

export async function rejectNpmCorruptInstall(fixture, lock, tarball) {
  const mirror = await lockedRegistry(tarball, lock.runtime, lock.productPath);
  return withMirror(mirror, withFolder(fixture, observeCorruptedInstall(fixture, lock, mirror)));
}

async function observeCorruptedInstall(fixture, lock, mirror) {
  registryConfig(fixture, mirror);
  const phase = "corrupt-install";
  const result = await wrapper(fixture, "start", [fixture.port, mirror.port], { phase });
  const refused =
    result.status !== null &&
    result.status !== 0 &&
    /\bEINTEGRITY\b/u.test(result.output) &&
    mirror.requests.has(lock.productPath) &&
    mirror.failures.length === 0;
  if (!refused)
    check(false, "folder-integrity-control", { cause: folderWrapperCause(fixture, result, phase) });
  check(
    !existsSync(join(fixture.folder, "node_modules", installedMarker)) &&
      pidRecord(fixture) === undefined &&
      (await health(fixture)) === undefined,
    "folder-corrupt-install-published",
  );
  quietScript(fixture.shippedScripts.KEIKO_LAB_SCRIPT_SENTINEL);
  cleanNetwork(fixture);
}

export async function proveNpmFirstStart(fixture, lock, tarball, theme) {
  await rejectNpmInstallLifecycle(fixture);
  const mirror = await lockedRegistry(tarball, lock.runtime);
  return withMirror(mirror, observeNpmFirstStart(fixture, lock, tarball, theme, mirror));
}

async function observeNpmFirstStart(fixture, lock, tarball, theme, mirror) {
  registryConfig(fixture, mirror);
  const before = snapshotOutsideNodeModules(fixture.folder);
  const ports = [fixture.port, mirror.port];
  const registryEnv = {
    npm_config_registry: "http://127.0.0.1:" + (await reserveLoopbackPort()) + "/",
  };
  await offlineControl(fixture, dirname(fixture.folder), ports);
  const online = await start(fixture, ports, { env: registryEnv, phase: "first-install" });
  check(mirror.requests.size > 0 && mirror.failures.length === 0, "folder-mirror-traffic");
  installationProof(fixture, lock);
  const runtime = await matchingRuntime(fixture, lock, tarball, mirror.requests);
  const readiness = await installedUi(fixture, theme, online, "cold");
  await stop(fixture, online);
  await rejectUnassignedLifecycleGuard(fixture);
  check(
    folderDrift(before, snapshotOutsideNodeModules(fixture.folder)).length === 0,
    "folder-payload-drift",
  );
  return { online, registryEnv, runtime, before, readiness, tarballCount: mirror.requests.size };
}

async function offlineNpm(fixture, proof, lock, theme) {
  const settings = await prepareFolderSettings(fixture);
  const offline = await start(fixture, [fixture.port], {
    env: { ...proof.registryEnv, ...settings.env },
    phase: "offline-start",
  });
  assertNewLaunch(proof.online, offline);
  const readiness = await installedUi(fixture, theme, offline, "configured");
  await stop(fixture, offline);
  settings.verify();
  installationProof(fixture, lock);
  assertRuntimeBytes(proof.runtime.runtimeSha256, sha256FileChunked(proof.runtime.binary));
  check(
    folderDrift(proof.before, snapshotOutsideNodeModules(fixture.folder)).length === 0,
    "folder-offline-drift",
  );
  await mustReject("folder-reused-launch", () => assertNewLaunch(proof.online, proof.online));
  return readiness;
}

async function npmStart(item, root, evidence, theme) {
  const tarball = verifiedTarballs(
    directory(evidence, "registry"),
    join(root, "verified-registry"),
  );
  const workspace = join(root, "enclosing workspace");
  mkdirSync(workspace);
  const original = join(item.candidate.folder, "Keiko");
  const folder = join(workspace, "Keiko for launch");
  const rejected = join(workspace, "Keiko for integrity control");
  ordinaryCopy(original, folder);
  ordinaryCopy(original, rejected);
  const workspaceManifest = join(workspace, "package.json");
  writeFileSync(
    workspaceManifest,
    JSON.stringify({
      name: "lab-workspace",
      private: true,
      workspaces: [basename(folder), basename(rejected)],
    }),
    { mode: 0o600, flag: "wx" },
  );
  const outerDigest = sha256FileChunked(workspaceManifest);
  const negativeRoot = join(root, "negative");
  mkdirSync(negativeRoot, { mode: 0o700 });
  const negative = await nativeFixture(rejected, negativeRoot, item.asset);
  const fixture = await nativeFixture(folder, root, item.asset);
  const lock = productLock(fixture, item.candidate);
  await rejectNpmCorruptInstall(negative, lock, tarball);
  return withFolder(
    fixture,
    proveNpmFolder(fixture, lock, tarball, theme, { workspace, workspaceManifest, outerDigest }),
  );
}

async function proveNpmFolder(fixture, lock, tarball, theme, outer) {
  const proof = await proveNpmFirstStart(fixture, lock, tarball, theme);
  const offline = await offlineNpm(fixture, proof, lock, theme);
  check(
    !existsSync(join(outer.workspace, "node_modules")) &&
      outer.outerDigest === sha256FileChunked(outer.workspaceManifest),
    "folder-workspace-drift",
  );
  const { runtimeVersion, runtimeSha256 } = proof.runtime;
  await mustReject("folder-installation-lock", () =>
    assertInstalledRecord(lock.shipped, lock.declared, ""),
  );
  await mustReject("folder-runtime-bytes", () => assertRuntimeBytes(runtimeSha256, ""));
  return {
    runtimeVersion,
    runtimeSha256,
    lockfileSha256: lock.shipped,
    nodeSha256: sha256FileChunked(fixture.node),
    launches: 2,
    tarballCount: proof.tarballCount,
    runtimeReadiness: { first: proof.readiness, offline },
  };
}

export async function runNativeFolders({ id, root, evidence, theme }) {
  const form = id === "LAB-0141" ? "standalone" : "npm";
  check(["LAB-0141", "LAB-0113"].includes(id), "unknown-native-folder-case");
  check(theme === "light" || theme === "dark", "folder-theme");
  const host = nativeTarget();
  const inputs = directory(evidence, id);
  const item = await unpack(inputs, root, form);
  check(item.asset.target === host, "folder-native-target");
  if (form === "standalone") {
    const observation = await standaloneStart(item, root, theme);
    return nativeFolderResult(item, theme, observation);
  }
  await prunedRuntime(item);
  await installationLock(item);
  const observation = await npmStart(item, root, inputs, theme);
  return nativeFolderResult(item, theme, observation);
}

function nativeFolderResult(item, theme, observation) {
  return {
    asset: item.asset,
    native: { platform: process.platform, arch: process.arch, theme, ...observation },
    status: "passed",
    negativeControl: "passed",
  };
}

const portableQualificationScript = new URL("./archives.mjs", import.meta.url).href;
const portableFailureCodes = new URL("../desktop/proof.mjs", import.meta.url).href;

function portableInvocation(fixture, node, args, env = fixture.env) {
  return new Promise((resolve) => {
    execFile(
      "/usr/bin/sandbox-exec",
      sandboxArgs(fixture, [], node, args, { writable: false }),
      {
        cwd: fixture.home,
        env,
        encoding: "utf8",
        timeout: startAllowance,
        killSignal: "SIGKILL",
        maxBuffer: 256000,
      },
      (error, stdout) => resolve({ ok: error === null, stdout }),
    );
  });
}

async function preparePortableFixture(root, work) {
  const { SEATBELT_DENY_EGRESS_PROFILE: profile } = await import("@oscharko-dev/keiko-sandbox");
  const home = join(work, "lab-home");
  mkdirSync(home, { mode: 0o700 });
  return {
    profile,
    home,
    state: work,
    folder: realpathSync(root),
    env: {
      HOME: home,
      USERPROFILE: home,
      TMPDIR: tmpdir(),
      LANG: "en_US.UTF-8",
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      KEIKO_OS_KEYCHAIN: "off",
      KEIKO_STATE_DIR: join(home, ".keiko"),
    },
  };
}

async function setupTrustedPortable(fixture, current) {
  const manifest = readPortableManifest(current);
  await verifyPortableReleaseInput(current, manifest);
  const source = portableLayout(
    extractPortableEvidence(current, join(fixture.folder, "portable-media")),
  );
  const bundle = join(fixture.state, "Keiko.app");
  const layout = portableLayout(bundle);
  const result = await portableInvocation(fixture, source.node, [
    source.cli,
    "portable",
    "setup",
    "--target",
    current.target,
    "--portable-root",
    source.bundle,
    "--managed-root",
    bundle,
    "--state-dir",
    fixture.env.KEIKO_STATE_DIR,
  ]);
  check(
    result.ok &&
      lstatSync(bundle, { throwIfNoEntry: false })?.isDirectory() &&
      realpathSync(bundle) === bundle,
    "portable-disposable-setup",
  );
  const expected = Object.fromEntries(
    ["coordinator", "supervisor", "setup"].map((name) => [name, sha256FileChunked(source[name])]),
  );
  check(
    sha256FileChunked(layout.node) === sha256FileChunked(source.node),
    "portable-installed-node",
  );
  check(sha256FileChunked(layout.cli) === sha256FileChunked(source.cli), "portable-installed-cli");
  return { layout, expected };
}

async function mountedPortableProbe(fixture, layout, expected, current, candidate) {
  const program = [
    "const { installedPortableQualification } = await import(process.argv[1]);",
    "const { failureCode } = await import(process.argv[2]);",
    "try { const proof = await installedPortableQualification(JSON.parse(process.argv[3]));",
    'process.stdout.write(JSON.stringify({ proof }) + "\\n"); }',
    'catch (error) { process.stdout.write(JSON.stringify({ failure: failureCode(error) }) + "\\n"); process.exitCode = 1; }',
  ].join("\n");
  const request = { bundle: layout.bundle, scratch: fixture.state, expected, current, candidate };
  const result = await portableInvocation(
    fixture,
    layout.node,
    [
      "--input-type=module",
      "--eval",
      program,
      portableQualificationScript,
      portableFailureCodes,
      JSON.stringify(request),
    ],
    { ...fixture.env, KEIKO_CLI_BIN_PATH: layout.cli },
  );
  const last = result.stdout.trim().split("\n").at(-1);
  check(last?.startsWith("{"), "portable-installed-qualification");
  const reply = JSON.parse(last);
  const code = /^portable-[a-z0-9-]{1,53}$/u.test(reply.failure)
    ? reply.failure
    : "portable-installed-qualification";
  check(result.ok && reply.proof, code);
  return reply.proof;
}

export async function runPortableUnsigned({ root, evidence }) {
  const lane = directory(evidence, "LAB-0154");
  const target = nativeTarget();
  const current = portableArchiveEvidence(
    directory(lane, "current"),
    target,
    join(root, "current.zip"),
  );
  const candidate = portableArchiveEvidence(
    directory(lane, "candidate"),
    target,
    join(root, "candidate.zip"),
  );
  check(semver.gt(candidate.version, current.version), "portable-release-order");
  await verifyPortableReleaseInput(candidate, readPortableManifest(candidate));
  // The installed setup policy requires a user-local, non-temporary managed root.
  const work = mkdtempSync(join(realpathSync(homedir()), ".keiko-release-portable-"));
  return withCaseCleanup(qualifyPortable(root, work, target, { current, candidate }), () =>
    rmSync(work, { recursive: true, force: true }),
  );
}

async function qualifyPortable(root, work, target, { current, candidate }) {
  const fixture = await preparePortableFixture(root, work);
  const { layout, expected } = await setupTrustedPortable(fixture, current);
  const proof = await mountedPortableProbe(fixture, layout, expected, current, candidate);
  for (const archive of [current, candidate])
    check(
      sha256FileChunked(archive.originalFile, FOLDER_PACKAGE_MAX_BYTES) === archive.sha256,
      "portable-original-archive",
    );
  return {
    status: "passed",
    negativeControl: "passed",
    asset: { target, version: current.version, archiveSha256: current.sha256 },
    ...proof,
  };
}

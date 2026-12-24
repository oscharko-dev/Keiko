import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  watch,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as deadlineTimer } from "node:timers/promises";
import { URL, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect } from "@playwright/test";
import { UI_HOST } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import {
  ACTIVITY_LOG_DIRECTORY_NAME,
  ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
  isActivityLogCorrelationId,
  isActivityLogErrorKind,
  orderActivityLogFileNames,
  readableActivityLogFileNames,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  UI_LAUNCH_ID_FLAG,
  isKeikoUiLaunchId,
} from "@oscharko-dev/keiko-contracts/runtime/ui-launch";
import { SEATBELT_DENY_EGRESS_PROFILE } from "@oscharko-dev/keiko-sandbox";
import { readOwnerPrivateFile } from "@oscharko-dev/keiko-security/owner-private-file";
import { reserveLoopbackPort } from "../../../lib/smoke-browser-pairing.mjs";
import { importBuilt } from "../../coding-workbench-lab/lab-common.mjs";
import { holdDiagnosticSecret } from "../qualification/installed.mjs";
import { installedBin, privateEnv, startInstalledDesktop } from "./installed-desktop.mjs";
import { check, mustReject, withCaseCleanup } from "./proof.mjs";

const lifecycleTimeoutMs = 60000;
const reapTimeoutMs = 5000;
const processQueryMs = 2000;

function localSeatbelt() {
  const profile = SEATBELT_DENY_EGRESS_PROFILE.replace(
    '(allow network-outbound (remote ip "localhost:*"))',
    "",
  ).replace('(allow network-outbound (literal "/private/var/run/mDNSResponder"))', "");
  check(!profile.includes("(allow network"), "desktop-offline-profile");
  return profile;
}

// Node 26.13.1 --permission refuses fchmod on an open descriptor even with
// unrestricted file writes. macOS therefore enforces this export in the kernel.
// Remove both local network exceptions before tightening the production profile.
// Linux has no such fallback here, so a case that exports offline refuses the host first.
export function requireOfflineExport(platform = process.platform) {
  check(platform !== "linux", "desktop-offline-export-host");
}

function offlineCommand(root, exporting) {
  if (process.platform === "darwin" && exporting) {
    const profile =
      localSeatbelt() +
      '(deny network*)(deny file-write*)(allow file-write* (subpath (param "PRIVATE_ROOT")) (literal "/dev/null"))';
    return ["/usr/bin/sandbox-exec", "-D", "PRIVATE_ROOT=" + root, "-p", profile, process.execPath];
  }
  return [
    process.execPath,
    "--permission",
    "--allow-fs-read=*",
    "--allow-fs-write=" + root,
    ...(exporting ? ["--allow-child-process"] : []),
  ];
}

export function installedDirectoryHelper(binary) {
  return realpathSync(
    join(
      dirname(binary),
      "..",
      "..",
      "node_modules",
      "@oscharko-dev",
      "keiko-security",
      "dist",
      "safe-artifact-directory-mutation.js",
    ),
  );
}

export function offline(artifact, cliHome, args, control = false) {
  const root = realpathSync(dirname(cliHome));
  const binary = installedBin(artifact);
  const [command, ...options] = offlineCommand(root, args[0] === "export");
  const processArgs = [
    ...options,
    "--import",
    new URL("./offline.mjs", import.meta.url).href,
    binary,
    "support",
    ...args,
  ];
  const result = spawnSync(command, processArgs, {
    cwd: cliHome,
    env: {
      ...privateEnv(cliHome),
      KEIKO_RELEASE_LAB_OFFLINE: control ? "control" : args[0],
      KEIKO_RELEASE_LAB_HELPER: installedDirectoryHelper(binary),
      KEIKO_RELEASE_LAB_ROOT: root,
    },
    stdio: ["ignore", "pipe", "pipe", "pipe"],
    timeout: 60000,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  check(!result.error && result.status !== null, "desktop-offline-child");
  return result;
}

export async function watchDownloads({ page, context, baseURL }, directory) {
  const state = { downloads: [], reports: 0, outside: 0, directory };
  await context.route("**/*", async (route) => {
    const target = new URL(route.request().url());
    if (target.origin !== baseURL) {
      state.outside += 1;
      await route.abort("blockedbyclient");
      return;
    }
    if (target.pathname === "/api/diagnostics/report" && route.request().method() === "POST")
      state.reports += 1;
    await route.continue();
  });
  page.on("download", (download) => state.downloads.push(download));
  return state;
}

export async function assertDestination({ downloads, directory }, report) {
  const [download] = downloads;
  const path = await download.path();
  check(
    /^keiko-support-v1-.*\.json\.gz$/u.test(download.suggestedFilename()),
    "desktop-download-name",
  );
  check(
    dirname(realpathSync(path)) === realpathSync(directory) &&
      readFileSync(path).equals(readFileSync(report.file)),
    "desktop-browser-destination",
  );
}

export function offlineExport(root, report) {
  return [
    "export",
    "--out",
    join(root, "isolated-export"),
    "--state-dir",
    join(root, "current"),
    "--correlation-id",
    report.supportId,
  ];
}

export function assertBodyFreeHandoff(text) {
  check(!hasHandoffMaterial(text), "desktop-opener-material-disclosed");
}

function hasHandoffMaterial(text) {
  return /(?:keiko-app-session(?:=|%3D)|keiko_coding_app_session\s*=|"(?:launcherSecret|cookieToken|attestation|proof)"\s*:\s*")/iu.test(
    text,
  );
}

function localHandoffPath(input, fileURLToPath) {
  try {
    const url = new URL(input);
    if (url.protocol === "file:" && !url.host && !url.search && !url.hash)
      return fileURLToPath(url);
  } catch (error) {
    if (!["ERR_INVALID_URL", "ERR_INVALID_FILE_URL_PATH"].includes(error.code)) throw error;
  }
  return undefined;
}

function ownerPrivateHandoffStat(entry, folder) {
  const owner = process.getuid();
  return (
    entry?.isFile() &&
    entry.uid === owner &&
    entry.nlink === 1 &&
    (entry.mode & 0o777) === 0o600 &&
    folder?.isDirectory() &&
    folder.uid === owner &&
    (folder.mode & 0o777) === 0o700
  );
}

function privateMacHandoffPage(input, roots, { fs, path, fileURLToPath }) {
  const file = localHandoffPath(input, fileURLToPath);
  if (!file) return undefined;
  const parent = path.dirname(file);
  const name = path.basename(file);
  const root = Object.keys(roots).find(
    (key) => parent === path.join(roots[key], "browser-handoff"),
  );
  if (!root || !/^handoff-[a-f0-9]{32}\.html$/u.test(name)) return undefined;
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  const folder = fs.lstatSync(parent, { throwIfNoEntry: false });
  return ownerPrivateHandoffStat(entry, folder) && fs.realpathSync(parent) === parent
    ? { root, name }
    : undefined;
}

function macOpenerArgs(method, command, args) {
  if (!Array.isArray(args)) return undefined;
  if (method === "spawn" && command === "open" && args.length === 1) return args[0];
  if (
    method === "execFile" &&
    command === "/usr/bin/open" &&
    args.length === 3 &&
    args[0] === "-b" &&
    args[1] === "com.google.Chrome"
  )
    return args[2];
  return undefined;
}

function openerEnvironments(env) {
  const project = (keys) =>
    Object.fromEntries(keys.flatMap((key) => (env[key] === undefined ? [] : [[key, env[key]]])));
  const common = [
    "PATH",
    "HOME",
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
  ];
  return {
    spawn: project([
      ...common,
      "USERPROFILE",
      "LOCALAPPDATA",
      "APPDATA",
      "XAUTHORITY",
      "XDG_DATA_DIRS",
      "XDG_DATA_HOME",
      "XDG_CONFIG_HOME",
      "XDG_CONFIG_DIRS",
      "XDG_CURRENT_DESKTOP",
      "DESKTOP_SESSION",
      "KDE_FULL_SESSION",
      "BROWSER",
      "LANG",
      "LC_ALL",
    ]),
    execFile: project([...common, "SYSTEMROOT", "USER", "LOGNAME"]),
  };
}

function isExpectedOpenerEnv(expected, options) {
  const env = options?.env;
  if (!env || options.shell) return false;
  const prototype = Object.getPrototypeOf(env);
  return (
    (prototype === null || prototype === Object.prototype) &&
    Object.keys(expected).length === Object.keys(env).length &&
    Object.entries(expected).every(([key, value]) => Object.hasOwn(env, key) && env[key] === value)
  );
}

function verifySpawnObserver(args, options) {
  if (!Array.isArray(args) || args[1] !== "ui") return;
  const keys = [
    "NODE_OPTIONS",
    "KEIKO_RELEASE_LAB_BROWSER_BIN",
    "KEIKO_RELEASE_LAB_BROWSER_OPENER",
    "KEIKO_RELEASE_LAB_LIFECYCLE",
    "KEIKO_RELEASE_LAB_LIFECYCLE_RECEIPTS",
  ];
  if (
    args[0] !== process.env.KEIKO_RELEASE_LAB_BROWSER_BIN ||
    !keys.every((key) => options?.env?.[key] === process.env[key])
  )
    throw new Error("desktop-lifecycle-registration-refused");
}

function macOpenerObserver(dependencies) {
  const [
    { default: child },
    { randomUUID },
    fs,
    path,
    { syncBuiltinESMExports },
    { fileURLToPath },
  ] = dependencies;
  const { spawn: realSpawn, execFile: realExecFile } = child;
  const directory = process.env.KEIKO_RELEASE_LAB_BROWSER_OPENER;
  const allowed = { launcher: process.env.KEIKO_STATE_DIR, ui: process.env.KEIKO_UI_DATA_DIR };
  const environments = openerEnvironments(process.env);
  function observe(command, args, options, method) {
    const url = macOpenerArgs(method, command, args);
    const page = url ? privateMacHandoffPage(url, allowed, { fs, path, fileURLToPath }) : undefined;
    const clean = isExpectedOpenerEnv(environments[method], options);
    const refused = fs.existsSync(path.join(directory, "refuse"));
    const id = randomUUID();
    const staged = path.join(directory, id + ".stage");
    fs.writeFileSync(staged, JSON.stringify({ method, pid: process.pid, page, clean, refused }), {
      flag: "wx",
      mode: 0o600,
    });
    fs.renameSync(staged, path.join(directory, id + ".json"));
    return page && clean && !refused ? "/usr/bin/true" : "/usr/bin/false";
  }

  const isOpener = (command) => command === "open" || command === "/usr/bin/open";
  child.spawn = (command, ...args) => {
    if (isOpener(command))
      return realSpawn(observe(command, args[0], args[1], "spawn"), [], {
        stdio: "ignore",
        env: {},
      });
    verifySpawnObserver(args[0], args[1]);
    return realSpawn(command, ...args);
  };
  child.execFile = (command, ...args) =>
    isOpener(command)
      ? realExecFile(observe(command, args[0], args[1], "execFile"), [], { env: {} }, args[2])
      : realExecFile(command, ...args);
  syncBuiltinESMExports();
}

function parseLifecycleProcess(result) {
  if (!result.error && result.status === 1 && !result.stdout.trim() && !result.stderr.trim())
    return undefined;
  if (result.status !== 0 || result.error) throw new Error("desktop-lifecycle-process-query");
  const match = /^(\d+)\s+(\S+\s+\S+\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(\S+)(?:\s+(.+))?$/u.exec(
    result.stdout.trim(),
  );
  if (!match) throw new Error("desktop-lifecycle-process-query");
  const [, uid, started, status, command] = match;
  return { uid: Number(uid), started: started.replace(/\s+/gu, " "), status, command };
}

function readLifecycleProcess(run, pid, inspectCommand = false, timeout = processQueryMs) {
  const columns = "uid=,lstart=,stat=" + (inspectCommand ? ",args=" : "");
  return parseLifecycleProcess(
    run("/bin/ps", ["-ww", "-p", String(pid), "-o", columns], {
      env: { LC_ALL: "C" },
      encoding: "utf8",
      timeout,
      killSignal: "SIGKILL",
    }),
  );
}

async function registerLifecycleActor(dependencies) {
  const [, { randomUUID }, fs, { join }, , , { setTimeout: delay }] = dependencies;
  const [, bin, action, ...args] = process.argv;
  const directory = process.env.KEIKO_RELEASE_LAB_LIFECYCLE;
  const receipts = process.env.KEIKO_RELEASE_LAB_LIFECYCLE_RECEIPTS;
  if (!["start", "stop", "ui"].includes(action)) return;
  if (bin !== process.env.KEIKO_RELEASE_LAB_BROWSER_BIN)
    throw new Error("desktop-lifecycle-registration-refused");
  const kind = args.includes("--no-open") ? "headless" : action;
  const launchId = kind === "ui" ? args[args.indexOf(UI_LAUNCH_ID_FLAG) + 1] : undefined;
  if (kind === "ui" && !isKeikoUiLaunchId(launchId))
    throw new Error("desktop-lifecycle-launch-identity");
  const id = randomUUID();
  const name = join(directory, id);
  const record = { kind, pid: process.pid, launchId };
  fs.writeFileSync(name + ".stage", JSON.stringify(record), { flag: "wx", mode: 0o600 });
  fs.renameSync(name + ".stage", name + ".claim");
  await awaitActorCustody(
    join(receipts, id + ".json"),
    join(receipts, "closed"),
    record,
    fs,
    delay,
  );
  return kind === "ui" ? name + ".runtime" : undefined;
}

async function awaitActorCustody(receipt, closed, requested, fs, delay) {
  const end = globalThis.performance.now() + processQueryMs;
  while (globalThis.performance.now() < end) {
    if (fs.existsSync(closed)) throw new Error("desktop-lifecycle-closed");
    if (fs.existsSync(receipt)) {
      const owned = JSON.parse(fs.readFileSync(receipt, "utf8"));
      if (
        owned.pid !== requested.pid ||
        owned.kind !== requested.kind ||
        owned.launchId !== requested.launchId
      )
        throw new Error("desktop-lifecycle-registration-refused");
      if (fs.existsSync(closed)) throw new Error("desktop-lifecycle-closed");
      return;
    }
    await delay(20);
  }
  throw new Error("desktop-lifecycle-registration-deadline");
}

// Only the installed BFF's runtime listener requests this exact HTTP bind. Keep the
// real listener and its callback, using the lab's second kernel-allowed loopback port.
export function observeRuntimeBind(Server, host, port, onListening) {
  const { prototype } = Server;
  const listen = prototype.listen;
  const ownListen = Object.getOwnPropertyDescriptor(prototype, "listen");
  prototype.listen = function (...args) {
    const [requestedPort, requestedHost, ready] = args;
    if (
      args.length !== 3 ||
      requestedPort !== 0 ||
      requestedHost !== host ||
      typeof ready !== "function"
    )
      return listen.apply(this, args);
    if (ownListen) Object.defineProperty(prototype, "listen", ownListen);
    else Reflect.deleteProperty(prototype, "listen");
    return listen.call(this, port, host, () => {
      const address = this.address();
      if (address?.address !== host || address.port !== port)
        throw new Error("desktop-lifecycle-runtime-listener");
      onListening(address.port);
      ready.call(this);
    });
  };
}

function recordRuntimeBind(fs, marker, port) {
  fs.writeFileSync(marker + ".stage", JSON.stringify({ port }), { flag: "wx", mode: 0o600 });
  fs.renameSync(marker + ".stage", marker);
}

function observerSource(runtimePort) {
  return [
    'const dependencies = await Promise.all(["node:child_process", "node:crypto", "node:fs", "node:path", "node:module", "node:url", "node:timers/promises"].map((name) => import(name)));',
    'import { Server } from "node:http";',
    'import { isMainThread } from "node:worker_threads";',
    `const UI_HOST = ${JSON.stringify(UI_HOST)};`,
    `const UI_LAUNCH_ID_FLAG = ${JSON.stringify(UI_LAUNCH_ID_FLAG)};`,
    `const processQueryMs = ${processQueryMs};`,
    `const isKeikoUiLaunchId = ${isKeikoUiLaunchId.toString()};`,
    awaitActorCustody.toString(),
    registerLifecycleActor.toString(),
    localHandoffPath.toString(),
    ownerPrivateHandoffStat.toString(),
    privateMacHandoffPage.toString(),
    macOpenerArgs.toString(),
    openerEnvironments.toString(),
    isExpectedOpenerEnv.toString(),
    verifySpawnObserver.toString(),
    macOpenerObserver.toString(),
    observeRuntimeBind.toString(),
    recordRuntimeBind.toString(),
    `if (isMainThread) {
      const marker = await registerLifecycleActor(dependencies);
      if (marker) observeRuntimeBind(Server, UI_HOST, ${runtimePort}, (port) =>
        recordRuntimeBind(dependencies[2], marker, port));
      macOpenerObserver(dependencies);
    }`,
  ].join("\n");
}

function lifecycleArgs(bin, port, state, action) {
  const command = action === "headless" ? "start" : action;
  const mode = action === "headless" ? ["--no-open"] : [];
  return [
    bin,
    command,
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--state-dir",
    state,
    ...mode,
  ];
}

function lifecycleDiagnostic(stderr) {
  const known = [
    [/\bdesktop-lifecycle-process-query\b/u, "process-query"],
    [/\bdesktop-lifecycle-launch-identity\b/u, "launch-identity"],
    [/\bdesktop-lifecycle-closed\b/u, "actor-registry-closed"],
    [/\bdesktop-lifecycle-registration-deadline\b/u, "actor-registration-deadline"],
    [/\bdesktop-lifecycle-registration-refused\b/u, "actor-registration-refused"],
    [/resolves outside the user's home directory; refusing to proceed/u, "state-outside-home"],
    [/UI did not become healthy \(process-exited/u, "bff-before-health"],
    [/UI did not become healthy \(health-timeout/u, "bff-health-deadline"],
    [/failed to request a browser from the running UI/u, "browser-reopen-request"],
    [
      /^keiko start: health did not confirm the tracked launch identity; ownership is retained\.$/mu,
      "tracked-identity-unconfirmed",
    ],
    [
      /^keiko start: Keiko UI \(pid \d+\) is running but did not answer its health check in time;/mu,
      "tracked-health-timeout",
    ],
    [/^keiko stop: failed to stop pid \d+\.$/mu, "ui-stop-refused"],
    [/^keiko: fatal (?:uncaught exception|unhandled rejection) \(/mu, "cli-fatal"],
    [/UI lifecycle ownership remains uncertain/iu, "lifecycle-ownership"],
    [/another UI lifecycle operation is still in progress/iu, "lifecycle-reservation"],
    [/\b(?:ERR_MODULE_NOT_FOUND|ERR_UNKNOWN_BUILTIN_MODULE|MODULE_NOT_FOUND)\b/u, "node-module"],
    [/\b(?:EACCES|EPERM)\b/u, "permission-denied"],
    [/\b(?:ERR_)?SQLITE_(?:ERROR|CANTOPEN|PERM|READONLY|BUSY)\b/u, "lifecycle-database"],
    [/\balready in use\b/iu, "port-in-use"],
    [/\bUI lifecycle operation failed\b/u, "lifecycle-guard"],
  ];
  return known.find(([pattern]) => pattern.test(stderr))?.[1] ?? "unclassified";
}

function lifecycleOutput(stdout = "") {
  const known = [
    [/^Keiko UI already running on /mu, "kept-tracked-ui"],
    [/^Keiko UI process is stale \(/mu, "replacing-stale-ui"],
    [/^Keiko UI record is stale \(pid /mu, "discarded-foreign-record"],
    [/^Keiko UI running on /mu, "reported-running"],
  ];
  const output = known.find(([pattern]) => pattern.test(stdout))?.[1];
  return output === undefined ? {} : { output };
}

export function lifecycleDisposition(result) {
  const signals = ["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP", "SIGQUIT"];
  const codes = ["ETIMEDOUT", "ENOENT", "EACCES", "EPERM", "EAGAIN", "EMFILE"];
  return {
    status:
      Number.isSafeInteger(result.status) && result.status >= 0 && result.status <= 255
        ? result.status
        : null,
    signal:
      result.signal == null ? null : signals.includes(result.signal) ? result.signal : "other",
    spawnError:
      result.error == null ? null : codes.includes(result.error.code) ? result.error.code : "other",
    diagnostic: lifecycleDiagnostic(result.stderr ?? ""),
    ...lifecycleOutput(result.stdout),
  };
}

// Every lifecycle command and its detached BFF share the same macOS sandbox instance.
function receiptWriteDenied(attempt) {
  try {
    attempt();
    return false;
  } catch (error) {
    return ["EACCES", "EPERM"].includes(error?.code);
  }
}

function proveReadOnlyReceipts({ write, open, close, joinPath }) {
  const directory = process.env.KEIKO_RELEASE_LAB_LIFECYCLE_RECEIPTS;
  const newFileDenied = receiptWriteDenied(() =>
    write(joinPath(directory, "probe-only"), "", { flag: "wx", mode: 0o600 }),
  );
  const observerDenied = receiptWriteDenied(() =>
    close(open(joinPath(directory, "observe-macos-opener.mjs"), "r+")),
  );
  return {
    ok: newFileDenied && observerDenied,
    clean: true,
    disposition: { newFileDenied, observerDenied },
  };
}

export function rejectUnassignedRuntimeBind(createServer, host) {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", (error) => resolve(["EACCES", "EPERM"].includes(error.code)));
    server.listen(0, host, () => server.close(() => resolve(false)));
  });
}

async function lifecycleSupervisor({
  lines,
  run,
  write,
  open,
  close,
  joinPath,
  createServer,
  timeoutMs,
}) {
  const [binary, port] = process.argv.slice(1);
  for await (const action of lines({ input: process.stdin })) {
    if (action === "receipt-control") {
      const report = proveReadOnlyReceipts({ write, open, close, joinPath });
      const unassignedRuntimeBindDenied = await rejectUnassignedRuntimeBind(createServer, UI_HOST);
      report.ok &&= unassignedRuntimeBindDenied;
      report.disposition.unassignedRuntimeBindDenied = unassignedRuntimeBindDenied;
      process.stdout.write(JSON.stringify(report) + "\n");
      continue;
    }
    if (!["start", "headless", "stop"].includes(action))
      throw new Error("desktop-lifecycle-action");
    const args = lifecycleArgs(binary, port, process.env.KEIKO_STATE_DIR, action);
    const result = run(process.execPath, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
    const clean = !hasHandoffMaterial((result.stdout ?? "") + "\n" + (result.stderr ?? ""));
    process.stdout.write(
      JSON.stringify({
        ok: result.status === 0,
        clean,
        timedOut: result.error?.code === "ETIMEDOUT",
        disposition: lifecycleDisposition(result),
        commandPid: result.pid,
      }) + "\n",
    );
  }
}

function lifecycleProfile(port, runtimePort) {
  const endpoint = `tcp4 "localhost:${port}"`;
  const runtimeEndpoint = `tcp4 "localhost:${runtimePort}"`;
  return (
    localSeatbelt() +
    `(deny network*)(allow network-outbound (remote ${endpoint}))` +
    `(allow network-bind (local ${endpoint}))(allow network-inbound (local ${endpoint}))` +
    `(allow network-bind (local ${runtimeEndpoint}))(allow network-inbound (local ${runtimeEndpoint}))` +
    '(deny process-exec (literal "/usr/bin/open"))(deny file-write*)' +
    '(allow file-write* (subpath (param "PRIVATE_ROOT")) (literal "/dev/null"))' +
    '(deny file-write* (subpath (param "PRIVATE_RECEIPTS")))(deny file-link file-clone)'
  );
}

function privateRecord(path, code) {
  const text = readOwnerPrivateFile(path, { maxBytes: 512 });
  check(text !== undefined, code);
  try {
    return JSON.parse(text);
  } catch (error) {
    check(!(error instanceof SyntaxError), code);
    throw error;
  }
}

function observedPage(roots, page) {
  check(
    page && Object.hasOwn(roots, page.root) && /^handoff-[a-f0-9]{32}\.html$/u.test(page.name),
    "desktop-opener-contract",
  );
  const parent = join(roots[page.root], "browser-handoff");
  const file = join(parent, page.name);
  check(
    ownerPrivateHandoffStat(lstatSync(file), lstatSync(parent)) && realpathSync(parent) === parent,
    "desktop-opener-contract",
  );
  return pathToFileURL(file).href;
}

function openWitness(directory, roots) {
  const seen = new Set();
  const pending = () =>
    readdirSync(directory).filter((name) => name.endsWith(".json") && !seen.has(name));
  return {
    async next(method, refused = false) {
      await expect.poll(() => pending().length, { timeout: 10000 }).toBe(1);
      const [name, extra] = pending();
      check(name && !extra, "desktop-opener-count");
      seen.add(name);
      const row = privateRecord(join(directory, name), "desktop-opener-contract");
      check(
        row?.method === method &&
          row.clean === true &&
          row.refused === refused &&
          Number.isSafeInteger(row.pid) &&
          row.pid > 0,
        "desktop-opener-contract",
      );
      return { pid: row.pid, url: observedPage(roots, row.page) };
    },
    assertSettled() {
      check(pending().length === 0, "desktop-opener-count");
    },
    refuse() {
      writeFileSync(join(directory, "refuse"), "", { flag: "wx", mode: 0o600 });
    },
  };
}

function supervisorSource() {
  return [
    'import { createInterface } from "node:readline";',
    'import { spawnSync } from "node:child_process";',
    'import { openSync, closeSync, writeFileSync } from "node:fs";',
    'import { createServer } from "node:http";',
    'import { join } from "node:path";',
    `const UI_HOST = ${JSON.stringify(UI_HOST)};`,
    lifecycleArgs.toString(),
    lifecycleDiagnostic.toString(),
    lifecycleOutput.toString(),
    lifecycleDisposition.toString(),
    hasHandoffMaterial.toString(),
    receiptWriteDenied.toString(),
    proveReadOnlyReceipts.toString(),
    rejectUnassignedRuntimeBind.toString(),
    `await (${lifecycleSupervisor.toString()})({ lines: createInterface, run: spawnSync, write: writeFileSync, open: openSync, close: closeSync, joinPath: join, createServer, timeoutMs: ${lifecycleTimeoutMs - reapTimeoutMs} });`,
  ].join("\n");
}

async function withLifecycleDeadline(work, ms, code) {
  const timer = new globalThis.AbortController();
  try {
    return await Promise.race([
      work,
      deadlineTimer(ms, undefined, { signal: timer.signal }).then(() => check(false, code)),
    ]);
  } finally {
    timer.abort();
  }
}

function custodyTimeLeft(end, limit = processQueryMs) {
  const left = Math.ceil(end - globalThis.performance.now());
  check(left > 0, "desktop-lifecycle-custody-deadline");
  return Math.min(left, limit);
}

async function pinLifecycleSupervisor(child, readTable) {
  const { records } = await readTable(globalThis.performance.now() + processQueryMs);
  const owner = records.find((row) => row.pid === process.pid);
  const supervisor = records.find((row) => row.pid === child.pid);
  check(
    owner && supervisor && supervisor.parentUniqueId === owner.uniqueId && !supervisor.zombie,
    "desktop-lifecycle-registration-refused",
  );
  return supervisor;
}

function childRunning(child) {
  return Number.isSafeInteger(child.pid) && child.exitCode === null && child.signalCode === null;
}

async function closeSupervisor(child, exited) {
  child.stdin.end();
  try {
    check(
      await withLifecycleDeadline(exited, reapTimeoutMs, "desktop-lifecycle-close-deadline"),
      "desktop-lifecycle-supervisor",
    );
  } catch (error) {
    await withCaseCleanup(Promise.reject(error), async () => {
      if (childRunning(child)) child.kill("SIGKILL");
      await withLifecycleDeadline(exited, reapTimeoutMs, "desktop-lifecycle-reap-deadline");
    });
  } finally {
    child.stdin.destroy();
    child.stdout.destroy();
  }
}

const lifecycleActivityOutcomes = new Map([
  [
    "cli.lifecycle.health",
    [
      "healthy",
      "process-exited",
      "health-timeout",
      "identity-mismatch",
      "spawn-refused",
      "state-dir-unavailable",
      "busy",
      "stale-version",
      "stale-unreachable",
      "stale-foreign",
    ],
  ],
  [
    "cli.lifecycle.browser-handoff",
    ["requested", "delegated", "headless", "failed", "refused", "restart-required"],
  ],
  ["cli.lifecycle.native-owner", ["acknowledged", "refused", "uncertain", "reaped", "held"]],
  ["cli.lifecycle.stop-request-failed", []],
  ["cli.lifecycle.stop-escalation-failed", []],
]);

function closedActivityValue(value, allowed) {
  if (value === undefined) return undefined;
  return allowed.includes(value) ? value : "other";
}

function projectLifecycleDecision(row) {
  return {
    op: row.op,
    phase: closedActivityValue(row.phase, [
      "start",
      "tracked",
      "reservation",
      "admission",
      "commit",
      "cleanup",
    ]),
    outcome: closedActivityValue(row.outcome, lifecycleActivityOutcomes.get(row.op)),
    errorKind: isActivityLogErrorKind(row.errorKind) ? row.errorKind : undefined,
    failureKind: closedActivityValue(row.failureKind, [
      "EACCES",
      "EPERM",
      "ENOENT",
      "EEXIST",
      "EIO",
      "ERR_SQLITE_ERROR",
      "UiLifecycleTrackingError",
      "refused-self-pid",
      "unverified-pid",
    ]),
    launchBound: typeof row.launchBound === "boolean" ? row.launchBound : undefined,
  };
}

function lifecycleSegmentRows(root, file) {
  const text = readOwnerPrivateFile(join(root, file.name), { maxBytes: 128 * 1024 });
  check(text !== undefined, "desktop-lifecycle-log-segment");
  const rows = text
    .split(/\r?\n/u)
    .filter(Boolean)
    .map(JSON.parse)
    .filter((row) => lifecycleActivityOutcomes.has(row?.op));
  check(
    rows.every((row) => row.pid === file.pid && row.instanceId === file.instanceId),
    "desktop-lifecycle-log-segment",
  );
  return rows;
}

function correlatedLifecycleDecisions(rows) {
  if (rows.length === 0) return { state: "not-observed" };
  if (rows.length > 12) return { state: "decision-bound" };
  const correlations = new Set(rows.map((row) => row.correlationId));
  const [id] = correlations;
  if (
    correlations.size !== 1 ||
    id === ACTIVITY_LOG_UNKNOWN_CORRELATION_ID ||
    !isActivityLogCorrelationId(id)
  )
    return { state: "correlation-ambiguous" };
  return { state: "correlated", decisions: rows.map(projectLifecycleDecision) };
}

export function lifecycleFailureActivity(fixture, verified, action, commandPid) {
  const actors = [...verified.values()].filter((row) => row.pid === commandPid);
  if (actors.length !== 1 || actors[0].kind !== action) return { state: "actor-unavailable" };
  try {
    const root = join(fixture.state, ACTIVITY_LOG_DIRECTORY_NAME);
    check(realpathSync(root) === root, "desktop-lifecycle-log-directory");
    const names = orderActivityLogFileNames(readdirSync(root));
    const files = readableActivityLogFileNames(names).filter((file) => file.pid === commandPid);
    if (files.length > 4 || new Set(files.map((file) => file.instanceId)).size > 1)
      return { state: "segment-ambiguous" };
    return correlatedLifecycleDecisions(files.flatMap((file) => lifecycleSegmentRows(root, file)));
  } catch {
    return { state: "unreadable" };
  }
}

function supervisorProtocol(child, fixture, verified) {
  const exited = once(child, "exit").then(
    ([code]) => code === 0,
    () => false,
  );
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let usable = true;
  child.stdin.on("error", () => {
    usable = false;
  });
  async function exchange(action) {
    const sent = await new Promise((resolve) =>
      child.stdin.write(action + "\n", (error) => resolve(!error)),
    );
    check(sent, "desktop-lifecycle-pipe");
    const { value, done } = await replies.next();
    check(!done, "desktop-lifecycle-supervisor");
    return JSON.parse(value);
  }
  return {
    async command(action, phase = "explicit action") {
      check(usable && childRunning(child), "desktop-lifecycle-supervisor");
      const reply = await withLifecycleDeadline(
        exchange(action),
        lifecycleTimeoutMs,
        "desktop-lifecycle-command-deadline",
      ).catch((error) => {
        usable = false;
        throw error;
      });
      check(reply.clean, "desktop-opener-material-disclosed");
      const activity =
        !reply.ok && !reply.timedOut && action !== "receipt-control"
          ? lifecycleFailureActivity(fixture, verified, action, reply.commandPid)
          : undefined;
      const cause = new Error(
        `Keiko ${action} during ${phase} ended with ${JSON.stringify({ ...reply.disposition, activity })}`,
      );
      check(!reply.timedOut, "desktop-lifecycle-command-deadline", { cause });
      check(reply.ok, "desktop-lifecycle-" + action, { cause });
    },
    close: () => closeSupervisor(child, exited),
  };
}

async function launchSupervisor(fixture, bin, readTable, verified) {
  const child = spawn(
    "/usr/bin/sandbox-exec",
    [
      "-D",
      "PRIVATE_ROOT=" + fixture.root,
      "-D",
      "PRIVATE_RECEIPTS=" + fixture.receipts,
      "-p",
      lifecycleProfile(fixture.port, fixture.runtimePort),
      process.execPath,
      "--input-type=module",
      "--eval",
      supervisorSource(),
      bin,
      String(fixture.port),
    ],
    { cwd: fixture.project, env: fixture.env, stdio: ["pipe", "pipe", "ignore"] },
  );
  const protocol = supervisorProtocol(child, fixture, verified);
  try {
    const supervisor = await pinLifecycleSupervisor(child, readTable);
    const claims = observeLifecycleClaims(fixture, bin, supervisor, readTable, verified);
    return {
      command: protocol.command,
      close: () => withCaseCleanup(protocol.close(), claims.close),
    };
  } catch (error) {
    return withCaseCleanup(Promise.reject(error), protocol.close);
  }
}

const metadataPlaceholder = "release-lab-unused";

function configuredMetadataFixture(home, { placeholderInEnvironment = false } = {}) {
  const source = new URL("../../../../tests/e2e/fixtures/keiko.e2e.config.json", import.meta.url);
  const { providers, capabilities } = JSON.parse(readFileSync(source, "utf8"));
  // The Files rail requires configured model metadata. The sink has no model service.
  const offlineProviders = providers.map(({ modelId }) => ({
    modelId,
    baseUrl: "http://127.0.0.1:9/v1",
    ...(placeholderInEnvironment ? {} : { apiKey: metadataPlaceholder }),
  }));
  const file = join(home, "metadata-only.json");
  writeFileSync(file, JSON.stringify({ providers: offlineProviders, capabilities }), {
    flag: "wx",
    mode: 0o600,
  });
  return file;
}

async function nativeLauncherFixture(inputRoot, artifact, bin) {
  const root = realpathSync(inputRoot);
  const port = await reserveLoopbackPort();
  const runtimePort = await reserveLoopbackPort();
  check(port !== runtimePort, "desktop-lifecycle-loopback-allocation");
  const home = join(root, "launch-home");
  const project = join(root, "launch-project");
  const entries = join(root, "opener-observations");
  const actors = join(root, "launcher-processes");
  const receipts = join(root, "launcher-receipts");
  for (const path of [project, entries, actors, receipts]) mkdirSync(path, { mode: 0o700 });
  const state = join(home, "state");
  const preload = join(receipts, "observe-macos-opener.mjs");
  writeFileSync(preload, observerSource(runtimePort), { flag: "wx", mode: 0o600 });
  const env = {
    ...privateEnv(home),
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    KEIKO_STATE_DIR: state,
    KEIKO_CONFIG_FILE: configuredMetadataFixture(home),
    KEIKO_RELEASE_LAB_BROWSER_OPENER: entries,
    KEIKO_RELEASE_LAB_BROWSER_BIN: bin,
    KEIKO_RELEASE_LAB_LIFECYCLE: actors,
    KEIKO_RELEASE_LAB_LIFECYCLE_RECEIPTS: receipts,
    NODE_OPTIONS: "--import=" + pathToFileURL(preload).href,
  };
  return {
    root,
    project,
    state,
    actors,
    receipts,
    port,
    runtimePort,
    env,
    opener: openWitness(entries, { launcher: state, ui: env.KEIKO_UI_DATA_DIR }),
    baseURL: `http://127.0.0.1:${port}`,
    productVersion: artifact.productVersion,
  };
}

function registeredActorShape(actor) {
  return (
    actor &&
    Number.isSafeInteger(actor.pid) &&
    actor.pid > 0 &&
    ["start", "headless", "stop", "ui"].includes(actor.kind) &&
    typeof actor.started === "string" &&
    /^[1-9]\d*$/u.test(actor.uniqueId) &&
    (actor.kind !== "ui" || isKeikoUiLaunchId(actor.launchId))
  );
}

function privateLaunchMatches(fixture, records) {
  try {
    const text = readOwnerPrivateFile(join(fixture.state, "ui.pid"), { maxBytes: 512 });
    if (text === undefined) return true;
    const [pid, launchId, capability] = text.split("\n");
    return (
      capability === "browser-open-v1" &&
      records.some(
        (item) => item.kind === "ui" && String(item.pid) === pid && item.launchId === launchId,
      )
    );
  } catch {
    return false;
  }
}

function sameIncarnation(actor, live) {
  return live && !live.status.startsWith("Z") && live.started === actor.started;
}

function assertLifecycleActorCommand(fixture, bin, actor, live) {
  const args =
    actor.kind === "ui"
      ? [
          bin,
          "ui",
          "--port",
          String(fixture.port),
          "--host",
          "127.0.0.1",
          UI_LAUNCH_ID_FLAG,
          actor.launchId,
        ]
      : lifecycleArgs(bin, fixture.port, fixture.state, actor.kind);
  const suffix = " " + args.join(" ");
  const executables = actor.kind === "ui" ? [process.execPath, "Keiko"] : [process.execPath];
  check(
    live.uid === process.getuid() && executables.some((exec) => live.command === exec + suffix),
    "desktop-launcher-ownership-lost",
  );
}

function assertActorClaimShape(actor) {
  check(
    actor &&
      Number.isSafeInteger(actor.pid) &&
      actor.pid > 1 &&
      ["start", "headless", "stop", "ui"].includes(actor.kind) &&
      (actor.kind === "ui" ? isKeikoUiLaunchId(actor.launchId) : actor.launchId === undefined),
    "desktop-lifecycle-registration-refused",
  );
}

export function assertLifecycleActorParent(kind, current, supervisor, records) {
  const parent = current.parentUniqueId;
  const owned =
    kind === "ui"
      ? records.some(
          (actor) => ["start", "headless"].includes(actor.kind) && actor.uniqueId === parent,
        )
      : supervisor && supervisor.uniqueId === parent && !supervisor.zombie;
  check(owned && !current.zombie, "desktop-lifecycle-registration-refused");
}

async function admitLifecycleClaim(fixture, bin, supervisor, readTable, verified, name, end) {
  if (existsSync(join(fixture.receipts, "closed"))) return;
  const request = privateRecord(
    join(fixture.actors, name),
    "desktop-lifecycle-registration-refused",
  );
  assertActorClaimShape(request);
  const { records } = await readTable(end);
  const current = records.find((row) => row.pid === request.pid);
  const prior = [...verified.values()];
  check(current, "desktop-lifecycle-registration-refused");
  assertLifecycleActorParent(request.kind, current, supervisor, prior);
  await mustReject("desktop-lifecycle-registration-refused", () =>
    assertLifecycleActorParent(
      request.kind,
      { ...current, parentUniqueId: "0" },
      supervisor,
      prior,
    ),
  );
  const live = readLifecycleProcess(spawnSync, request.pid, true, custodyTimeLeft(end));
  check(live && !live.status.startsWith("Z"), "desktop-lifecycle-registration-refused");
  assertLifecycleActorCommand(fixture, bin, request, live);
  const receipt = { ...request, started: live.started, uniqueId: current.uniqueId };
  check(
    registeredActorShape(receipt) && !prior.some((actor) => actor.uniqueId === receipt.uniqueId),
    "desktop-lifecycle-registration-refused",
  );
  const checked = await readTable(end);
  check(
    checked.records.some(
      (row) => row.pid === receipt.pid && row.uniqueId === receipt.uniqueId && !row.zombie,
    ),
    "desktop-lifecycle-registration-refused",
  );
  if (existsSync(join(fixture.receipts, "closed"))) return;
  custodyTimeLeft(end);
  const ack = join(fixture.receipts, name.replace(/\.claim$/u, ".json"));
  writeFileSync(ack + ".ack", JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
  verified.set(name, receipt);
  renameSync(ack + ".ack", ack);
}

function observeLifecycleClaims(fixture, bin, supervisor, readTable, verified) {
  const seen = new Set();
  const failures = [];
  let pending = Promise.resolve();
  const capture = () => {
    if (existsSync(join(fixture.receipts, "closed"))) return;
    try {
      const claims = readdirSync(fixture.actors).filter(
        (name) => /^[a-f0-9-]{36}\.claim$/u.test(name) && !seen.has(name),
      );
      check(seen.size + claims.length <= 16, "desktop-lifecycle-registration-refused");
      for (const name of claims) {
        seen.add(name);
        const end = globalThis.performance.now() + processQueryMs;
        pending = pending
          .then(() => admitLifecycleClaim(fixture, bin, supervisor, readTable, verified, name, end))
          .catch((error) => {
            failures.push(error);
          });
      }
    } catch (error) {
      failures.push(error);
    }
  };
  const watcher = watch(fixture.actors, { persistent: false }, capture);
  watcher.on("error", (error) => failures.push(error));
  capture();
  return {
    async close() {
      watcher.close();
      await withLifecycleDeadline(
        pending,
        processQueryMs,
        "desktop-lifecycle-registration-deadline",
      );
      check(failures.length === 0, "desktop-lifecycle-registration-refused", {
        cause: new AggregateError(failures, "Outside launcher custody"),
      });
    },
  };
}

async function ownedLifecycleActor(fixture, bin, actor, readTable, end) {
  const observed = readLifecycleProcess(spawnSync, actor.pid, false, custodyTimeLeft(end));
  if (!sameIncarnation(actor, observed)) return false;
  const table = await readTable(end);
  const identity = table.records.find((row) => row.pid === actor.pid);
  if (!identity) {
    check(
      !sameIncarnation(
        actor,
        readLifecycleProcess(spawnSync, actor.pid, false, custodyTimeLeft(end)),
      ),
      "desktop-launcher-ownership-lost",
    );
    return false;
  }
  if (identity.zombie || identity.uniqueId !== actor.uniqueId) return false;
  const live = readLifecycleProcess(spawnSync, actor.pid, true, custodyTimeLeft(end));
  if (!sameIncarnation(actor, live)) return false;
  assertLifecycleActorCommand(fixture, bin, actor, live);
  return true;
}

async function killOwnedLifecycleActor(fixture, bin, actor, readTable, end) {
  if (!(await ownedLifecycleActor(fixture, bin, actor, readTable, end))) return false;
  try {
    process.kill(actor.pid, "SIGKILL");
    return true;
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return false;
  }
}

async function signalRegisteredActors(fixture, bin, records, readTable, end) {
  const live = [];
  const errors = [];
  for (const actor of records) {
    try {
      if (await killOwnedLifecycleActor(fixture, bin, actor, readTable, end)) live.push(actor);
    } catch (error) {
      errors.push(error);
    }
  }
  return { live, errors };
}

async function waitForReapedActors(live, end) {
  if (live.length === 0) return;
  await expect
    .poll(
      () =>
        live.every(
          (actor) =>
            !sameIncarnation(
              actor,
              readLifecycleProcess(spawnSync, actor.pid, false, custodyTimeLeft(end)),
            ),
        ),
      { timeout: custodyTimeLeft(end, reapTimeoutMs) },
    )
    .toBe(true);
}

async function reapDetachedActors(fixture, bin, readTable, verified) {
  const records = [...verified.values()];
  const end = globalThis.performance.now() + reapTimeoutMs;
  const { live, errors } = await signalRegisteredActors(fixture, bin, records, readTable, end);
  const [reap] = await Promise.allSettled([waitForReapedActors(live, end)]);
  const owned = privateLaunchMatches(fixture, records) && errors.length === 0 && live.length <= 2;
  const failures = reap.status === "rejected" ? [...errors, reap.reason] : errors;
  check(owned, "desktop-launcher-ownership-lost", {
    cause: new AggregateError(failures, "Owned actor verification failed"),
  });
  if (reap.status === "rejected")
    check(false, "desktop-lifecycle-reap-deadline", { cause: reap.reason });
  return { reaped: live.length, registered: actorCounts(records) };
}

function actorCounts(records) {
  const counts = { start: 0, headless: 0, stop: 0, ui: 0 };
  for (const { kind } of records) counts[kind] += 1;
  return counts;
}

function assertRuntimeListener(fixture, verified, pid, launchId) {
  const matches = [...verified].filter(
    ([, actor]) => actor.kind === "ui" && actor.pid === pid && actor.launchId === launchId,
  );
  check(matches.length === 1, "desktop-lifecycle-runtime-listener");
  const [[name]] = matches;
  const marker = join(fixture.actors, name.replace(/\.claim$/u, ".runtime"));
  const record = privateRecord(marker, "desktop-lifecycle-runtime-listener");
  check(record?.port === fixture.runtimePort, "desktop-lifecycle-runtime-listener");
}

async function teardownMacLauncher(fixture, bin, supervisor, readTable, verified) {
  const [stop] = await Promise.allSettled([supervisor.command("stop", "final cleanup")]);
  const [sealed] = await Promise.allSettled([
    Promise.resolve().then(() =>
      writeFileSync(join(fixture.receipts, "closed"), "", { flag: "wx", mode: 0o600 }),
    ),
  ]);
  const [close] = await Promise.allSettled([supervisor.close()]);
  const [reap] = await Promise.allSettled([reapDetachedActors(fixture, bin, readTable, verified)]);
  const steps = [
    [stop, "Stop command"],
    [sealed, "Seal actor registry"],
    [close, "Close supervisor"],
    [reap, "Reap owned actors"],
  ];
  const errors = steps.flatMap(([result, name]) =>
    result.status === "rejected" ? [new Error(name, { cause: result.reason })] : [],
  );
  const custody = reap.status === "fulfilled" ? reap.value : { reaped: null, registered: null };
  const retainedPid = existsSync(join(fixture.state, "ui.pid"));
  const evidence = `Owned launcher custody ${JSON.stringify({ ...custody, retainedPid })}`;
  check(errors.length === 0, "desktop-launcher-teardown", {
    cause: new AggregateError(errors, evidence),
  });
  check(custody.reaped === 0 && !retainedPid, "desktop-launcher-cleanup", {
    cause: new Error(evidence),
  });
}

export async function openObservedMacLauncher({ root, artifact }) {
  check(process.platform === "darwin" && process.getuid() > 0, "desktop-opener-host");
  holdDiagnosticSecret(root);
  const bin = realpathSync(installedBin(artifact));
  holdDiagnosticSecret(bin);
  const fixture = await nativeLauncherFixture(root, artifact, bin);
  const { darwinProcessTableReader } = await importBuilt(
    "keiko-sandbox",
    "darwin-process-table.js",
  );
  const invoke = promisify(execFile);
  const readTable = (end) =>
    darwinProcessTableReader((file, args, options) =>
      invoke(file, args, { ...options, timeout: custodyTimeLeft(end, options.timeout) }),
    )();
  const verified = new Map();
  const supervisor = await launchSupervisor(fixture, bin, readTable, verified);
  try {
    await supervisor.command("receipt-control");
  } catch (error) {
    return withCaseCleanup(Promise.reject(error), supervisor.close);
  }
  return {
    ...fixture,
    command: supervisor.command,
    assertRuntimeListener: (pid, launchId) =>
      assertRuntimeListener(fixture, verified, pid, launchId),
    close: () => teardownMacLauncher(fixture, bin, supervisor, readTable, verified),
  };
}

const nativeCapability = "/api/native-file-dialog/capability";
const nativeOpen = "/api/native-file-dialog/open";
const linuxFallbackHint =
  "Native dialogs are unavailable on this platform. Enter the path manually.";
const linuxDialogWitness = "linux-dialog-witness.txt";

function linuxDialogRequest(message, baseURL, path, method) {
  const url = new URL(message.url());
  return url.origin === baseURL && url.pathname === path && message.request().method() === method;
}

async function openLinuxFilesDialog(page, theme) {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await page.getByRole("button", { name: "Files", exact: true }).click();
}

async function observeLinuxDialogCapability({ page, baseURL }, theme) {
  const [response] = await Promise.all([
    page.waitForResponse((message) =>
      linuxDialogRequest(message, baseURL, nativeCapability, "GET"),
    ),
    openLinuxFilesDialog(page, theme),
  ]);
  const { supported, modes } = await response.json();
  return { status: response.status(), supported, modes };
}

async function requestLinuxNativeDialog({ page, baseURL }, folder) {
  // The normal paired request exercises the server's platform refusal while Browse is disabled.
  const response = await page.request.post(nativeOpen, {
    headers: { Origin: baseURL, "X-Keiko-CSRF": "1" },
    data: { mode: "open-directory", defaultPath: folder },
    maxRedirects: 0,
  });
  return {
    status: response.status(),
    body: await response.json(),
    correlationId: response.headers()["x-keiko-correlation-id"],
  };
}

async function linuxManualPathControls(dialog) {
  const input = dialog.getByPlaceholder("Folder", { exact: true });
  const browse = dialog.getByRole("button", { name: "Browse", exact: true });
  const hint = dialog.getByText(linuxFallbackHint, { exact: true });
  const [visible, browseVisible, hintVisible] = await Promise.all([
    input.isVisible(),
    browse.isVisible(),
    hint.isVisible(),
  ]);
  const [editable, browseDisabled] = await Promise.all([
    visible && input.isEditable(),
    browseVisible && browse.isDisabled(),
  ]);
  return { input, controls: { visible, editable, browseVisible, browseDisabled, hintVisible } };
}

async function observeLinuxManualFolder({ page, baseURL }, folder) {
  const dialog = page.getByRole("dialog", { name: "New Files window", exact: true });
  await expect(dialog).toBeVisible();
  const { input, controls } = await linuxManualPathControls(dialog);
  assertLinuxFallbackControls(controls);
  await input.fill(folder);
  const [response] = await Promise.all([
    page.waitForResponse((message) => linuxManualTreeResponse(message, baseURL, folder)),
    dialog.getByRole("button", { name: "Open Files", exact: true }).click(),
  ]);
  const files = page.getByRole("region", { name: /^Files/u });
  const witness = files.locator(`[role="treeitem"][data-path="${linuxDialogWitness}"]`);
  const listing = await response.json();
  check(response.status() === 200 && listing.root === folder, "linux-dialog-fallback-listing");
  await expect(witness).toBeVisible();
  return {
    controls,
    status: response.status(),
    listing,
    witnessVisible: await witness.isVisible(),
    dialogClosed: !(await dialog.isVisible()),
  };
}

function linuxManualTreeResponse(response, baseURL, folder) {
  const { searchParams } = new URL(response.url());
  return (
    linuxDialogRequest(response, baseURL, "/api/files/tree", "GET") &&
    searchParams.get("root") === folder &&
    (searchParams.get("path") ?? "") === ""
  );
}

function assertLinuxCapability(capability) {
  check(
    capability.status === 200 &&
      capability.supported === false &&
      Array.isArray(capability.modes) &&
      capability.modes.length === 0,
    "linux-dialog-capability",
  );
}

function assertLinuxPlatformRefusal({ status, body, correlationId }) {
  check(
    status === 501 &&
      body?.error?.code === "NATIVE_DIALOG_UNSUPPORTED" &&
      body.error.message === "Native dialogs are not supported on this platform." &&
      isActivityLogCorrelationId(correlationId) &&
      body.error.correlationId === correlationId &&
      !Object.hasOwn(body, "selections"),
    "linux-dialog-native-refusal",
  );
}

function assertLinuxFallbackControls(controls) {
  check(
    controls.visible &&
      controls.editable &&
      controls.browseVisible &&
      controls.browseDisabled &&
      controls.hintVisible,
    "linux-dialog-fallback-controls",
  );
}

function assertLinuxFallbackListing(fallback, folder) {
  check(
    fallback.status === 200 &&
      fallback.dialogClosed &&
      fallback.witnessVisible &&
      fallback.listing.root === folder &&
      fallback.listing.truncated === false &&
      fallback.listing.entries.some(
        ({ path, kind, readable }) => path === linuxDialogWitness && kind === "file" && readable,
      ),
    "linux-dialog-fallback-listing",
  );
}

export function assertLinuxNativeFileDialog(observed, folder) {
  assertLinuxCapability(observed.capability);
  assertLinuxPlatformRefusal(observed.refusal);
  assertLinuxFallbackControls(observed.fallback.controls);
  assertLinuxFallbackListing(observed.fallback, folder);
}

export async function rejectLinuxNativeDialogMutations(observed, folder) {
  for (const change of [{ supported: true }, { modes: ["open-directory"] }]) {
    await mustReject("linux-dialog-capability", () =>
      assertLinuxNativeFileDialog(
        { ...observed, capability: { ...observed.capability, ...change } },
        folder,
      ),
    );
  }
  const { refusal } = observed;
  await mustReject("linux-dialog-native-refusal", () =>
    assertLinuxNativeFileDialog(
      {
        ...observed,
        refusal: { ...refusal, body: { error: { ...refusal.body.error, code: "INTERNAL_ERROR" } } },
      },
      folder,
    ),
  );
  for (const control of ["visible", "hintVisible"]) {
    await mustReject("linux-dialog-fallback-controls", () =>
      assertLinuxNativeFileDialog(
        {
          ...observed,
          fallback: {
            ...observed.fallback,
            controls: { ...observed.fallback.controls, [control]: false },
          },
        },
        folder,
      ),
    );
  }
  await mustReject("linux-dialog-fallback-listing", () =>
    assertLinuxNativeFileDialog(
      {
        ...observed,
        fallback: {
          ...observed.fallback,
          witnessVisible: false,
        },
      },
      folder,
    ),
  );
}

async function qualifyLinuxNativeFileDialog(desktop, folder, theme) {
  const capability = await observeLinuxDialogCapability(desktop, theme);
  assertLinuxCapability(capability);
  const refusal = await requestLinuxNativeDialog(desktop, folder);
  assertLinuxPlatformRefusal(refusal);
  const fallback = await observeLinuxManualFolder(desktop, folder);
  const observed = { capability, refusal, fallback };
  assertLinuxNativeFileDialog(observed, folder);
  await rejectLinuxNativeDialogMutations(observed, folder);
  return {
    status: "passed",
    negativeControl: "passed",
    linuxNativeDialog: {
      supported: capability.supported,
      modeCount: capability.modes.length,
      refusalStatus: refusal.status,
      refusalCode: refusal.body.error.code,
      manualFolderOpened: fallback.witnessVisible,
    },
  };
}

export async function linuxNativeFileDialog({ root, artifact, theme = "light" }) {
  check(process.platform === "linux", "linux-dialog-skip-host");
  check(artifact?.from === "npm", "linux-dialog-npm-install-required");
  const folder = join(realpathSync(root), "manual-folder");
  mkdirSync(folder, { mode: 0o700 });
  writeFileSync(join(folder, linuxDialogWitness), "Linux manual folder witness.\n", {
    flag: "wx",
    mode: 0o600,
  });
  const configPath = configuredMetadataFixture(root, { placeholderInEnvironment: true });
  const desktop = await startInstalledDesktop({
    artifact,
    theme,
    configPath,
    stateDir: join(root, "state"),
    env: { KEIKO_DEFAULT_API_KEY: metadataPlaceholder },
  });
  return withCaseCleanup(qualifyLinuxNativeFileDialog(desktop, folder, theme), desktop.stop);
}

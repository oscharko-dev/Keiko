#!/usr/bin/env node
// Installs one Playwright browser and its system packages in a hosted job, with a bound on the apt
// part. A hosted Ubuntu mirror once delivered 17 kB/s and one install step ran 53 minutes (run
// 51114265521); apt's own fallback only answers a failing mirror, never a slow one. Each attempt is
// bounded, the second one takes the Ubuntu archive instead of the runner's mirror list, and the step
// is red when both fail. The package set is Playwright's own (`install-deps`), and apt verifies the
// archive signatures from either source.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { startedDirectly } from "./lib/started-directly.mjs";

const BROWSERS = new Set(["chromium", "firefox", "webkit"]);
// The hosted image's mirror list, which its apt sources point at.
const MIRROR_FILE = "/etc/apt/apt-mirrors.txt";
const FALLBACK_MIRROR = "https://archive.ubuntu.com/ubuntu/";
// A normal run needs under a minute.
const ATTEMPT_SECONDS = 240;
const KILL_AFTER_SECONDS = 30;
const TIMED_OUT = new Set([124, 137]);

// `timeout` ends a run it had to kill with SIGKILL through that signal, not through an exit code.
export function exitStatusOf({ signal, status }) {
  return signal === "SIGKILL" ? 137 : (status ?? 1);
}

function runInherited(command, args, input) {
  const stdin = input === undefined ? "inherit" : "pipe";
  return exitStatusOf(spawnSync(command, args, { input, stdio: [stdin, "inherit", "inherit"] }));
}

export function mirrorsOf(text) {
  return text
    .split("\n")
    .map((line) => line.trim().split(/\s+/u)[0])
    .filter((entry) => entry !== "" && !entry.startsWith("#"));
}

function sources(context) {
  if (!context.exists(context.mirrorFile)) return "the configured apt sources";
  return mirrorsOf(context.read(context.mirrorFile, "utf8")).join(", ");
}

function bounded({ attemptSeconds, killAfterSeconds }) {
  return ["timeout", `--kill-after=${String(killAfterSeconds)}`, String(attemptSeconds)];
}

// A stopped or failed attempt may leave a child that still holds the package lock, and dpkg half
// done. The runner's mirror is not asked again. Only a hosted image has the mirror list; on any
// other machine the running package processes may be somebody's own work.
function prepareRetry(context) {
  const hosted = context.exists(context.mirrorFile);
  if (hosted) context.run("sudo", ["pkill", "-KILL", "-x", "apt-get|dpkg"]);
  context.run("sudo", [...bounded(context), "dpkg", "--configure", "-a"]);
  if (hosted) context.run("sudo", ["tee", context.mirrorFile], `${context.fallbackMirror}\n`);
}

function attempt(context, number) {
  context.log(`install-playwright: apt attempt ${String(number)}/2 from ${sources(context)}`);
  const started = context.now();
  const status = context.run("sudo", [
    ...bounded(context),
    context.node,
    context.playwright,
    "install-deps",
    context.browser,
  ]);
  const seconds = Math.round((context.now() - started) / 1000);
  let outcome = `failed with exit ${String(status)}`;
  if (status === 0) outcome = "succeeded";
  else if (TIMED_OUT.has(status)) outcome = "was stopped at its time limit";
  context.log(
    `install-playwright: apt attempt ${String(number)}/2 ${outcome} after ${String(seconds)} s`,
  );
  return status === 0;
}

function installSystemPackages(context) {
  if (context.platform !== "linux") return true;
  if (attempt(context, 1)) return true;
  prepareRetry(context);
  return attempt(context, 2);
}

export function installPlaywright(browser, options = {}) {
  if (!BROWSERS.has(browser)) {
    throw new Error(`name one browser: ${[...BROWSERS].join(", ")}.`);
  }
  const context = {
    attemptSeconds: ATTEMPT_SECONDS,
    browser,
    exists: existsSync,
    fallbackMirror: FALLBACK_MIRROR,
    killAfterSeconds: KILL_AFTER_SECONDS,
    log: console.log,
    mirrorFile: MIRROR_FILE,
    node: process.execPath,
    now: Date.now,
    platform: process.platform,
    playwright: resolve("node_modules/playwright/cli.js"),
    read: readFileSync,
    run: runInherited,
    ...options,
  };
  if (!installSystemPackages(context)) {
    throw new Error("the system packages could not be installed from either apt source.");
  }
  // The browser itself comes from Playwright's CDN and has its own download time limits.
  if (context.run(context.node, [context.playwright, "install", browser]) !== 0) {
    throw new Error(`Playwright could not install ${browser}.`);
  }
}

export function executeInstallPlaywrightCli({
  argv = process.argv.slice(2),
  error = console.error,
  install = installPlaywright,
  setExitCode = (value) => (process.exitCode = value),
} = {}) {
  try {
    install(argv[0]);
  } catch (cause) {
    error(`install-playwright: FAIL - ${cause instanceof Error ? cause.message : String(cause)}`);
    setExitCode(1);
  }
}

if (startedDirectly(import.meta)) executeInstallPlaywrightCli();

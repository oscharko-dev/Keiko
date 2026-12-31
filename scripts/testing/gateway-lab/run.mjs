#!/usr/bin/env node
// Gateway-only lab (#4877, all-round lab #4857): Keiko behind an artifact gateway (Sonatype Nexus
// Repository) with no other way to the internet. One command, on a developer machine or a CI runner
// with a Nexus service container:
//
//   node scripts/testing/gateway-lab/run.mjs --nexus http://127.0.0.1:8081 [--setup]
//        [--keiko-root <checkout>] [--out <dir>] [--grep <case-id>] [--use-nexus-truststore]
//
// Credentials come from the environment, never from arguments: GATEWAY_LAB_USER and
// GATEWAY_LAB_PASSWORD (a gateway account that may read the lab repositories), and, with --setup,
// GATEWAY_LAB_ADMIN_USER and GATEWAY_LAB_ADMIN_PASSWORD (creates the lab's own repositories when
// they are absent; no other gateway setting is touched, and the report names what was created).
//
// `--keiko-root` is the built checkout under test (`npm run build:packages` there), the current one
// by default. Run it against a build without the #4877 fix for the negative control: the cases go
// red there and green with the fix.
//
// Every client and Keiko itself get a forward proxy that refuses every destination, with only the
// gateway's host in NO_PROXY. Every client and Keiko reach the gateway only through a recording tap
// in front of it. A case passes only when its client succeeded and the tap saw the gateway serve
// the package during the case. Keiko runs with its own sandbox; no container runtime is needed for
// Keiko itself.
//
// Exit codes: 0 every selected case passed; 1 a case failed; 2 the lab could not produce a
// trustworthy result (gateway unreachable, setup failed, a client missing).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { CASES, CaseFailure, labWorkDirectory } from "./cases.mjs";
import { startDenyProxy } from "./deny-proxy.mjs";
import { startGatewayTap } from "./tap.mjs";
import { ensureLabRepositories, labRepositories, labSources } from "./nexus.mjs";
import { Buffer } from "node:buffer";

const labRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(labRoot, "..", "..", "..");
const LAB_NUMBER = 1;
const PUBLIC_HOSTS = [
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "github.com",
  "api.github.com",
];

export function parseArgs(argv) {
  const options = {
    root: repoRoot,
    out: join(repoRoot, ".keiko-lab", "gateway"),
    setup: false,
    trustStore: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`${flag} needs a value`);
      index += 1;
      return next;
    };
    if (flag === "--nexus") options.nexus = value();
    else if (flag === "--keiko-root") options.root = resolve(value());
    else if (flag === "--out") options.out = resolve(value());
    else if (flag === "--grep") options.grep = value();
    else if (flag === "--setup") options.setup = true;
    else if (flag === "--use-nexus-truststore") options.trustStore = true;
    else throw new Error(`unknown argument ${flag}`);
  }
  if (options.nexus === undefined) throw new Error("--nexus <url> is required");
  return options;
}

/** The lab's own version: its number and a digest of its sources, never the product's. */
export function labVersion() {
  const digest = createHash("sha256");
  for (const file of ["run.mjs", "cases.mjs", "nexus.mjs", "deny-proxy.mjs", "tap.mjs"]) {
    digest.update(readFileSync(join(labRoot, file), "utf8").replaceAll("\r\n", "\n"));
  }
  return `${String(LAB_NUMBER)}+${digest.digest("hex").slice(0, 12)}`;
}

function required(name) {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set`);
  return value;
}

function hasClient(command, args) {
  return spawnSync(command, args, { stdio: "ignore" }).status === 0;
}

function writeLabConfiguration(home, nexus, credentials) {
  const { npmRegistry, pypiIndex, mavenRepository } = labSources(nexus);
  writeMavenSettings(home, mavenRepository, credentials);
  const registry = new URL(npmRegistry);
  const auth = Buffer.from(`${credentials.user}:${credentials.password}`, "utf8").toString(
    "base64",
  );
  writeFileSync(
    join(home, ".npmrc"),
    `registry=${npmRegistry}\n//${registry.host}${registry.pathname}:_auth=${auth}\n`,
    { mode: 0o600 },
  );
  const index = new URL(pypiIndex);
  index.username = encodeURIComponent(credentials.user);
  index.password = encodeURIComponent(credentials.password);
  mkdirSync(join(home, ".config", "pip"), { recursive: true });
  writeFileSync(join(home, ".config", "pip", "pip.conf"), `[global]\nindex-url = ${index.href}\n`, {
    mode: 0o600,
  });
}

function xml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function writeMavenSettings(home, repository, credentials) {
  mkdirSync(join(home, ".m2"), { recursive: true });
  writeFileSync(
    join(home, ".m2", "settings.xml"),
    `<settings><servers><server><id>lab</id><username>${xml(credentials.user)}</username>` +
      `<password>${xml(credentials.password)}</password></server></servers><mirrors><mirror>` +
      `<id>lab</id><mirrorOf>*</mirrorOf><url>${xml(repository)}</url></mirror></mirrors></settings>`,
    { mode: 0o600 },
  );
}

function keikoEnvironment(home, nexus, denyProxy) {
  const gatewayHost = new URL(nexus.url).hostname;
  const noProxy = [
    gatewayHost,
    ...(gatewayHost === "127.0.0.1" || gatewayHost === "localhost"
      ? ["127.0.0.1", "localhost"]
      : []),
  ];
  return {
    PATH: process.env.PATH ?? "",
    HTTPS_PROXY: denyProxy.url,
    HTTP_PROXY: denyProxy.url,
    NO_PROXY: [...new Set(noProxy)].join(","),
    npm_config_userconfig: join(home, ".npmrc"),
    npm_config_globalconfig: join(home, "global-npmrc-absent"),
  };
}

export async function runCase(entry, ctx) {
  const started = Date.now();
  try {
    const details = await entry.run(ctx);
    return {
      id: entry.id,
      title: entry.title,
      status: "passed",
      durationMs: Date.now() - started,
      details,
    };
  } catch (error) {
    // Only a case assertion can supply a verdict. Let the CLI report an interrupted lab
    // through its exit-2 path without printing arbitrary client output.
    if (!(error instanceof CaseFailure))
      throw new Error(`case interrupted: ${entry.id}`, { cause: error });
    const reason = error.message;
    const gatewayRefusals = ctx.tap.refusals(started);
    return {
      id: entry.id,
      title: entry.title,
      status: "failed",
      durationMs: Date.now() - started,
      reason,
      gatewayRefusals,
    };
  }
}

export function verdictText(failed, total, leaked) {
  if (total === 0) return "failed: no case ran";
  if (failed > 0) return `${String(failed)} of ${String(total)} failed`;
  return leaked > 0 ? "failed: a public package host was tried" : "passed";
}

function failureText(entry) {
  if (entry.reason === undefined) return "";
  const refusals = Object.entries(entry.gatewayRefusals ?? {}).map(
    ([status, count]) => `${String(count)}x ${status}`,
  );
  return refusals.length === 0
    ? entry.reason
    : `${entry.reason} (gateway answered ${refusals.join(", ")})`;
}

function summary(result) {
  const lines = [
    `# Gateway-only lab: Keiko ${result.productVersion}`,
    "",
    `Lab version ${result.labVersion}; gateway ${result.gateway.server}; ${result.verdict}.`,
    "",
    "| Case | Status | Duration | Reason |",
    "| ---- | ------ | -------- | ------ |",
    ...result.cases.map(
      (entry) =>
        `| ${entry.id} | ${entry.status} | ${String(entry.durationMs)} ms | ${failureText(entry)} |`,
    ),
    "",
    `Refused egress attempts: ${result.egressAttempts.length === 0 ? "none" : result.egressAttempts.join(", ")}`,
    `Repositories created on the gateway: ${result.createdRepositories.length === 0 ? "none" : result.createdRepositories.join(", ")}`,
  ];
  return `${lines.join("\n")}\n`;
}

async function prepareGateway(options, nexus) {
  const status = await globalThis.fetch(new URL("service/rest/v1/status", nexus.url));
  if (status.status !== 200) throw new Error("gateway-unreachable");
  if (!options.setup) return { server: status.headers.get("server") ?? "unknown", created: [] };
  const admin = {
    user: required("GATEWAY_LAB_ADMIN_USER"),
    password: required("GATEWAY_LAB_ADMIN_PASSWORD"),
  };
  const created = await ensureLabRepositories(nexus, admin, { useTrustStore: options.trustStore });
  return { server: status.headers.get("server") ?? "unknown", created };
}

function requireClients(python) {
  for (const [command, args] of [
    ["npm", ["--version"]],
    [python, ["-m", "pip", "--version"]],
    ["uv", ["--version"]],
    ["mvn", ["--version"]],
    ["gradle", ["--version"]],
  ]) {
    if (!hasClient(command, args)) throw new Error(`client-missing:${command}`);
  }
}

/** The cases `--grep` selects. A run that would select none has no result to report. */
export function selectedCases(grep) {
  const selected = CASES.filter((entry) => grep === undefined || entry.id.includes(grep));
  if (selected.length === 0) throw new Error("no-cases-selected");
  return selected;
}

async function runSelectedCases(options, nexus, credentials, python, selected) {
  const work = labWorkDirectory();
  const labHome = join(work, "home");
  mkdirSync(labHome, { recursive: true });
  const tap = await startGatewayTap(nexus.url);
  const gateway = { url: tap.url };
  writeLabConfiguration(labHome, gateway, credentials);
  const denyProxy = await startDenyProxy();
  const ctx = {
    root: options.root,
    nexus,
    credentials,
    labHome,
    work,
    python,
    denyProxy,
    tap,
    env: keikoEnvironment(labHome, gateway, denyProxy),
    closers: [],
  };
  const cases = [];
  try {
    for (const entry of selected) cases.push(await runCase(entry, ctx));
  } finally {
    for (const close of ctx.closers.splice(0).reverse()) await close();
    await denyProxy.close();
    await tap.close();
    rmSync(work, { recursive: true, force: true });
  }
  return { cases, attempts: denyProxy.attempts().map((attempt) => attempt.target) };
}

function labResult(options, gateway, cases, attempts) {
  const leaked = attempts.filter((host) => PUBLIC_HOSTS.includes(host));
  const failed = cases.filter((entry) => entry.status !== "passed").length;
  return {
    lab: "gateway-only",
    labVersion: labVersion(),
    productVersion: JSON.parse(readFileSync(join(options.root, "package.json"), "utf8")).version,
    keikoRoot: options.root === repoRoot ? "this-checkout" : "other-checkout",
    platform: `${process.platform}-${process.arch}`,
    gateway: { server: gateway.server, repositories: labRepositories() },
    createdRepositories: gateway.created,
    cases,
    egressAttempts: [...new Set(attempts)].sort(),
    publicEgressAttempted: leaked.length > 0,
    // A refused attempt on a public package host fails the run even when every case passed: some
    // path tried to go around the gateway.
    // A run that ran no case proves nothing and never passes.
    passed: cases.length > 0 && failed === 0 && leaked.length === 0,
    verdict: verdictText(failed, cases.length, leaked.length),
  };
}

export async function main(argv) {
  const options = parseArgs(argv);
  const selected = selectedCases(options.grep);
  const nexus = { url: options.nexus.endsWith("/") ? options.nexus : `${options.nexus}/` };
  const credentials = {
    user: required("GATEWAY_LAB_USER"),
    password: required("GATEWAY_LAB_PASSWORD"),
  };
  const gateway = await prepareGateway(options, nexus);
  const python = process.platform === "win32" ? "python" : "python3";
  // The metadata-only case uses no package manager. All installation cases retain the full preflight.
  if (selected.some(({ id }) => id !== "update-check")) requireClients(python);
  const { cases, attempts } = await runSelectedCases(options, nexus, credentials, python, selected);
  const result = labResult(options, gateway, cases, attempts);
  mkdirSync(options.out, { recursive: true });
  writeFileSync(join(options.out, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(join(options.out, "summary.md"), summary(result));
  process.stdout.write(summary(result));
  return result.passed ? 0 : 1;
}

/**
 * Whether this module is the script node was started with. Compared by real path: on macOS the
 * temp folder is reached through a symbolic link (`/var` -> `/private/var`), and a lexical comparison
 * there made a direct start import the module and exit 0 without running a case.
 */
export function isDirectStart(argvPath, moduleUrl) {
  if (argvPath === undefined) return false;
  // A path that cannot be resolved falls back to the lexical comparison, so a start is never
  // silently skipped.
  const real = (path) => (existsSync(path) ? realpathSync(path) : path);
  return real(resolve(argvPath)) === real(fileURLToPath(moduleUrl));
}

if (isDirectStart(process.argv[1], import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(
        `gateway-lab: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 2;
    },
  );
}

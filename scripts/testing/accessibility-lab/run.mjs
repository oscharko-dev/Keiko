#!/usr/bin/env node
// Accessibility lab (#4958): `npm run lab:accessibility`. Starts a hermetic Keiko from the built
// checkout (throwaway state, keychain off, outbound traffic to a closed loopback proxy, the local
// model mock), runs the negative control and then every reachable surface under the condition plan,
// and writes `result.json` and `report.md` to `.keiko-lab/accessibility/<run>/`.
//
//   npm run lab:accessibility [-- --quick | --full] [-- --compare <result.json>] [-- --keep]
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { conditionsOf, runPlan } from "./conditions.mjs";
import { compareFindings } from "./findings.mjs";
import { CHAT_MODEL_ID, LAB_ENV, privatePaths } from "./lab-env.mjs";
import { EXIT, buildResult, renderReport } from "./report.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const CONFIG = join("scripts", "testing", "accessibility-lab", "playwright.config.mjs");

export const USAGE = `Usage: npm run lab:accessibility [-- options]
  --quick            English, dark, 100 % only; for development, never a complete run
  --full             every measurement under every condition (slow)
  --compare <file>   compare this run's findings with an earlier result.json; a difference exits 2
  --keep             keep the throwaway state and fixture folders
  --help             this text`;

const FLAGS = Object.freeze({
  "--quick": (options) => setMode(options, "quick"),
  "--full": (options) => setMode(options, "full"),
  "--keep": (options) => {
    options.keep = true;
  },
  "--help": (options) => {
    options.help = true;
  },
  "-h": (options) => {
    options.help = true;
  },
});

function setMode(options, mode) {
  if (options.mode !== "standard") throw new Error("--quick and --full exclude each other.");
  options.mode = mode;
}

/** Parses the command line; throws on anything it does not know. */
export function parseArgs(argv) {
  const options = { mode: "standard", compare: undefined, keep: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--compare") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--compare needs the path of a result.json.");
      }
      options.compare = value;
      index += 1;
    } else if (Object.hasOwn(FLAGS, argument)) {
      FLAGS[argument](options);
    } else {
      throw new Error(`Unknown option: ${argument}`);
    }
  }
  return options;
}

/** The files a run needs from the build; the lab never builds on its own. */
export function missingBuild(root) {
  const needed = [
    join("dist", "ui", "static", "index.html"),
    join("packages", "keiko-server", "dist", "index.js"),
    join("packages", "keiko-contracts", "dist", "index.js"),
  ];
  return needed.filter((file) => !existsSync(join(root, file)));
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolvePort(address.port));
    });
  });
}

async function freePorts(count) {
  const ports = new Set();
  while (ports.size < count) ports.add(await freePort());
  return [...ports];
}

/** The runtime configuration of the hermetic server: one chat model answered by the local mock. */
export function runtimeConfig(modelPort) {
  return {
    providers: [
      {
        modelId: CHAT_MODEL_ID,
        baseUrl: `http://127.0.0.1:${String(modelPort)}/v1`,
        apiKey: "a11y-lab-mock",
        timeoutMs: 30_000,
        maxRetries: 0,
        retryBaseDelayMs: 500,
      },
    ],
    capabilities: [
      {
        id: CHAT_MODEL_ID,
        kind: "chat",
        contextWindow: 8192,
        maxOutputTokens: 1024,
        toolCalling: true,
        structuredOutput: true,
        streaming: true,
        supportsImageInput: false,
        supportsDocumentInput: true,
        workflowEligible: true,
        costClass: "low",
        latencyClass: "fast",
        throughputHint: "Accessibility lab mock model.",
        preferredUseCases: ["Accessibility lab"],
        knownLimitations: ["Answers come from a local mock."],
      },
    ],
  };
}

export function runId(now = new Date(), random = randomBytes(3).toString("hex")) {
  return `${now
    .toISOString()
    .replaceAll(/[-:]/gu, "")
    .replace(/\.\d+Z$/u, "Z")}-${random}`;
}

function git(args) {
  try {
    return execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    // No Git or no repository: the result then names the commit "unknown" instead of failing.
    return "";
  }
}

function readJson(path) {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8"));
}

function runPlaywright(env) {
  const require = createRequire(import.meta.url);
  const cli = join(dirname(require.resolve("@playwright/test/package.json")), "cli.js");
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [cli, "test", "--config", CONFIG], {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      stdio: "inherit",
      windowsHide: true,
    });
    child.on("exit", (code) => resolveRun(code ?? 1));
    child.on("error", () => resolveRun(1));
  });
}

function prepare(options) {
  const id = runId();
  const outDir = join(repoRoot, ".keiko-lab", "accessibility", id);
  mkdirSync(outDir, { recursive: true });
  const stateDir = mkdtempSync(join(tmpdir(), "keiko-a11y-lab-state-"));
  const fixtureDir = mkdtempSync(join(tmpdir(), "keiko-a11y-lab-fixtures-"));
  return { id, outDir, stateDir, fixtureDir, mode: options.mode };
}

async function labEnv(run) {
  const [ui, bff, next, model] = await freePorts(4);
  const runtimeConfigPath = join(run.stateDir, "keiko.a11y-lab.config.json");
  writeFileSync(runtimeConfigPath, `${JSON.stringify(runtimeConfig(model), null, 2)}\n`, {
    mode: 0o600,
  });
  return {
    [LAB_ENV.uiPort]: String(ui),
    [LAB_ENV.bffPort]: String(bff),
    [LAB_ENV.nextPort]: String(next),
    [LAB_ENV.modelPort]: String(model),
    [LAB_ENV.secret]: randomBytes(32).toString("base64url"),
    [LAB_ENV.stateDir]: run.stateDir,
    [LAB_ENV.fixtureDir]: run.fixtureDir,
    [LAB_ENV.runtimeConfig]: runtimeConfigPath,
    [LAB_ENV.outDir]: run.outDir,
    [LAB_ENV.mode]: run.mode,
  };
}

/** Removes the throwaway folders; a failure is reported and never replaces the run's exit code. */
function cleanUp(run, keep) {
  if (keep) return;
  for (const dir of [run.stateDir, run.fixtureDir]) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    } catch (error) {
      console.warn(
        `accessibility-lab: could not remove a throwaway folder (${error instanceof Error ? error.message.split("\n")[0] : String(error)}); remove it by hand.`,
      );
    }
  }
}

function isResult(value) {
  const findings = value !== null && typeof value === "object" ? value.findings : undefined;
  return (
    Array.isArray(findings) &&
    findings.every((entry) => entry !== null && typeof entry?.key === "string" && entry.key !== "")
  );
}

/**
 * The earlier result `--compare` names, read before measuring: a missing, malformed or foreign file
 * fails at once instead of after half an hour. Returns the result or a reason it cannot be used.
 */
export function readComparison(path) {
  if (!existsSync(path)) return { reason: `no result file at ${path}` };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return {
      reason: `${path} is not JSON (${error instanceof Error ? error.message : String(error)})`,
    };
  }
  if (!isResult(parsed)) {
    return { reason: `${path} is not an accessibility-lab result` };
  }
  // A quick run is partial and still usable; a failed one (exit 2) is no baseline.
  if (parsed.exitCode !== EXIT.clean && parsed.exitCode !== EXIT.findings) {
    return { reason: `${path} is from a run that does not count` };
  }
  return { previous: parsed };
}

/**
 * Judges a --compare run against the earlier result, in place. Pure, unit tested: a different mode
 * or different findings make the run incomplete and exit 2.
 */
export function applyComparison(result, previous) {
  if (previous === undefined) return result.exitCode;
  const difference = compareFindings(result, previous);
  result.comparison = { against: previous.runId ?? null, ...difference };
  const sameMode = previous.mode === result.mode;
  if (!sameMode) result.failures.push(`the earlier run used mode ${String(previous.mode)}`);
  if (!difference.same) result.failures.push("two runs differ in their findings");
  if (!difference.same || !sameMode) {
    result.complete = false;
    result.exitCode = EXIT.benchFailed;
  }
  return result.exitCode;
}

function finish(run, result, previous) {
  const exitCode = applyComparison(result, previous);
  writeFileSync(join(run.outDir, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(join(run.outDir, "report.md"), `${renderReport(result)}\n`);
  return exitCode;
}

/** Runs Playwright against the hermetic server and builds the result from what the specs wrote. */
async function measure(run, options, started) {
  const playwrightExit = await runPlaywright(await labEnv(run));
  const plan = runPlan(options.mode);
  const raw = {
    control: readJson(join(run.outDir, "raw", "negative-control.json")),
    keiko: readJson(join(run.outDir, "raw", "keiko.json")),
  };
  const dirty = git(["status", "--porcelain"]) !== "";
  const meta = {
    runId: run.id,
    mode: options.mode,
    keikoVersion: JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version,
    commit: `${git(["rev-parse", "HEAD"]) || "unknown"}${dirty ? "+changes" : ""}`,
    durationMs: Date.now() - started,
    playwrightExit,
  };
  return buildResult({
    raw,
    meta,
    plan,
    conditions: conditionsOf(plan),
    paths: privatePaths({ stateDir: run.stateDir, fixtureDir: run.fixtureDir }),
  });
}

const VERDICTS = Object.freeze({
  [EXIT.clean]: "PASS",
  [EXIT.findings]: "PASS with findings",
  [EXIT.benchFailed]: "FAIL (the run does not count)",
});

export async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(USAGE);
    return EXIT.clean;
  }
  const missing = missingBuild(repoRoot);
  if (missing.length > 0) {
    console.error(
      `accessibility-lab: FAIL the checkout is not built (missing ${missing.join(", ")}); run npm run build:packages and npm run build:ui first.`,
    );
    return EXIT.benchFailed;
  }
  const comparison = options.compare === undefined ? {} : readComparison(resolve(options.compare));
  if (comparison.reason !== undefined) {
    console.error(`accessibility-lab: FAIL ${comparison.reason}`);
    return EXIT.benchFailed;
  }
  const started = Date.now();
  const run = prepare(options);
  try {
    const result = await measure(run, options, started);
    const exitCode = finish(run, result, comparison.previous);
    console.log(
      `accessibility-lab: ${VERDICTS[exitCode]}: ${String(result.counts.findings)} findings, ${String(result.counts.review)} for review, ${String(result.counts.surfaces)} surfaces; report ${join(run.outDir, "report.md")}`,
    );
    return exitCode;
  } finally {
    cleanUp(run, options.keep);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(
        `accessibility-lab: FAIL ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exitCode = EXIT.benchFailed;
    },
  );
}

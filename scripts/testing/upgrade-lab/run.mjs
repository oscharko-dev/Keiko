#!/usr/bin/env node
// Upgrade lab (#4956): proves that a person's data survives the step from an older published Keiko
// version to a newer one. See docs/qa/upgrade-lab.md.
//
//   npm run lab:upgrade -- --from 1.5.15 --from 1.7.2 --to checkout --out <folder>
//
// Exit 0: every item kept. Exit 1: an item was lost (listed in result.json and summary.md).
// Exit 2: the bench itself failed, or its negative control did not prove it; the run does not count.
import { writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { inspect } from "node:util";
import { URL, fileURLToPath, pathToFileURL } from "node:url";
import { isMainModule } from "../../lib/is-main-module.mjs";
import { reserveLoopbackPort } from "../../lib/smoke-browser-pairing.mjs";
import { adapterFor } from "./adapters/index.mjs";
import {
  BENCH,
  LAB_VERSION,
  flatChecks,
  negativeControlFailure,
  realLosses,
  renderSummary,
} from "./result.mjs";
import { runStartVersion } from "./scenario.mjs";
import { BenchError, benchFailureReason } from "./session/bench-error.mjs";
import { startDenyProxy } from "./session/deny-proxy.mjs";
import { startModelMock } from "./session/model-mock.mjs";
import { parseTarget, prepareKeiko } from "./session/prepare.mjs";
import { listingDigest, realKeikoFolders } from "./session/real-folders.mjs";
import {
  claimLabOutput,
  labSourceDigest,
  resetLabFolder,
  writeLabResult,
} from "./session/result-file.mjs";
import { FAILING_STATUSES, STATUSES } from "./verify.mjs";

const LAB_ROOT = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = resolve(LAB_ROOT, "..", "..", "..");
const DEFAULT_OUT = join(REPO_ROOT, ".keiko-lab", "upgrade");
const USAGE =
  "usage: lab:upgrade --from <version|file.tgz> [--from ...] --to <version|file.tgz|checkout> [--out <folder>] [--no-negative-control]";

const VALUE_FLAGS = Object.freeze({
  "--from": (options, value) => options.from.push(parseTarget(value)),
  "--to": (options, value) => {
    if (options.to !== undefined) throw new BenchError("usage", "--to may be given once");
    options.to = parseTarget(value);
  },
  "--out": (options, value) => {
    options.out = resolve(value);
  },
});

function readFlags(argv) {
  const options = { from: [], to: undefined, out: DEFAULT_OUT, negativeControl: true };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--no-negative-control") {
      options.negativeControl = false;
      continue;
    }
    const value = argv[index + 1];
    if (!Object.hasOwn(VALUE_FLAGS, flag) || value === undefined || value.startsWith("--")) {
      throw new BenchError("usage", USAGE);
    }
    VALUE_FLAGS[flag](options, value);
    index += 1;
  }
  return options;
}

/** Parses the command line; hostile or incomplete input is a usage failure (exit 2). */
export function parseArgs(argv) {
  const options = readFlags(argv);
  if (options.from.length === 0 || options.to === undefined) throw new BenchError("usage", USAGE);
  if (options.from.some((target) => target.from === "checkout"))
    throw new BenchError("usage", "--from takes a published version or a .tgz file");
  if (new Set(options.from.map((target) => target.label)).size !== options.from.length) {
    throw new BenchError("usage", "every --from is a different version");
  }
  return options;
}

/**
 * Keiko refuses a folder under a tool-state or credential segment (`.claude`, `.keiko`, `.git`, …)
 * as a repository. The bench's repository lives in its output folder, so such an output folder
 * could never prove the repository check: it is refused before anything starts.
 */
export function deniedOutputSegment(out, patterns) {
  const names = new Set(
    patterns
      .filter((pattern) => !/[*?[\]{}/\\]/u.test(pattern))
      .map((pattern) => pattern.toLowerCase()),
  );
  return resolve(out)
    .split(sep)
    .find((segment) => names.has(segment.toLowerCase()));
}

async function deniedPatterns() {
  const contracts = pathToFileURL(
    join(REPO_ROOT, "packages", "keiko-contracts", "dist", "sensitive-path-patterns.js"),
  );
  const module = await import(contracts.href);
  return [
    ...module.LOCAL_AUTHORITY_PATH_DENY_PATTERNS,
    ...module.CREDENTIAL_PATH_DENY_PATTERNS,
    ...module.TOOL_STATE_PATH_DENY_PATTERNS,
  ];
}

function prepareSide(target, out) {
  const artifact = prepareKeiko({ target, out: join(out, "artifacts", target.label) });
  return { label: target.label, artifact, adapter: adapterFor(artifact.productVersion) };
}

async function reservePorts() {
  return { clean: await reserveLoopbackPort(), unclean: await reserveLoopbackPort() };
}

/** Fills `state` as it goes, so a failure still reports every start version that finished. */
async function runAll(options, out, services, state) {
  const to = prepareSide(options.to, out);
  state.to = to;
  const sides = options.from.map((target) => prepareSide(target, out));
  const root = resetLabFolder(out, "sandboxes");
  for (const from of sides) {
    const context = {
      from,
      to,
      root,
      mock: services.mock,
      proxyUrl: services.proxy.url,
      ports: await reservePorts(), // NOSONAR typescript:S9382 -- start versions run one after another
      negativeControl: options.negativeControl,
      progress: services.progress,
    };
    state.sections.push(await runStartVersion(context)); // NOSONAR typescript:S9382 -- start versions run one after another
  }
}

function resultBody({ to, sections, options, realBefore, realAfter, services, startedAt }) {
  return {
    to:
      to === undefined
        ? null
        : { label: to.label, productVersion: to.artifact.productVersion, adapter: to.adapter.id },
    negativeControlRequired: options.negativeControl,
    startVersions: sections,
    losses: realLosses(sections),
    isolation: {
      keychain: "off",
      realKeikoFolders: {
        present: realBefore.present,
        unchanged: realBefore.digest === realAfter.digest,
      },
    },
    labSourceDigest: labSourceDigest(LAB_ROOT),
    durationMs: Date.now() - startedAt,
    volatile: { refusedOutboundRequests: services.proxy.attempts() },
  };
}

function bodyFailure(body, sections, options) {
  if (!body.isolation.realKeikoFolders.unchanged) {
    return new BenchError("real-folder-touched", "a real Keiko folder changed during the run");
  }
  return negativeControlFailure(sections, options.negativeControl);
}

function writeResult(out, { checks, body, failure }) {
  return writeLabResult({
    outDir: out,
    bench: BENCH,
    labVersion: LAB_VERSION,
    checks,
    statuses: STATUSES,
    failingStatuses: FAILING_STATUSES,
    body,
    benchFailure: failure === undefined ? undefined : { reason: benchFailureReason(failure) },
    summary: renderSummary,
  });
}

/** The whole run; returns the exit code. A person's error text goes to `bench-error.log`, not into the result. */
export async function main(argv, { log = (line) => process.stdout.write(`${line}\n`) } = {}) {
  const startedAt = Date.now();
  const options = parseArgs(argv);
  const segment = deniedOutputSegment(options.out, await deniedPatterns());
  if (segment !== undefined)
    throw new BenchError(
      "output-folder",
      `the output folder lies under "${segment}", which Keiko refuses as a repository`,
    );
  const out = claimLabOutput(options.out, BENCH);
  const realFolders = realKeikoFolders();
  const realBefore = listingDigest(realFolders);
  const proxy = await startDenyProxy();
  const mock = await startModelMock();
  const services = { proxy, mock, progress: (line) => log(`[upgrade-lab] ${line}`) };
  const run = { to: undefined, sections: [] };
  let failure;
  try {
    await runAll(options, out, services, run);
  } catch (error) {
    failure = error;
    writeFileSync(join(out, "bench-error.log"), `${inspect(error, { depth: 6 })}\n`);
  } finally {
    await mock.stop();
    await proxy.close();
  }
  const realAfter = listingDigest(realFolders);
  const body = resultBody({ ...run, options, realBefore, realAfter, services, startedAt });
  failure ??= bodyFailure(body, run.sections, options);
  const { exitCode } = writeResult(out, { checks: flatChecks(run.sections), body, failure });
  log(`[upgrade-lab] exit ${String(exitCode)}: ${join(out, "summary.md")}`);
  return exitCode;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(
        `[upgrade-lab] bench failure (${benchFailureReason(error)}): ${error.message}\n`,
      );
      process.exitCode = 2;
    },
  );
}

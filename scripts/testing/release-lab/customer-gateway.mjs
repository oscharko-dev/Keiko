// A customer whose machines reach every package only through an artifact gateway with a personal
// login (#4931). Runs as the standard account that the job keeps away from the internet: installs
// Keiko from the gateway, lets a Workbench task check a project that needs an npm package and add
// another one, and then repeats the first check with each login that a gateway refuses.
import { execFileSync, spawn } from "node:child_process";
import { Buffer } from "node:buffer";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { URL } from "node:url";
import { startCustomerShapeLiteLlmTwin } from "../../lib/customer-shape-litellm-twin.mjs";
import { isMainModule } from "../../lib/is-main-module.mjs";
import { labSources } from "../gateway-lab/nexus.mjs";
import { TERMINAL_STATES } from "../coding-workbench-lab/lab-common.mjs";
import { createRepository } from "../qualify-coding-workbench-customer-shape.mjs";
import { changeset, readCall, runTests, toolCall, withoutPaths } from "./customer-coding-task.mjs";
import { reportTimeline, setupProduct } from "./customer-product.mjs";
import {
  activateCustomerModel,
  admitted,
  pairCustomerProduct,
  selectRepository,
  startWorkbench,
  trustWhenAsked,
  watchRun,
} from "./customer-workbench.mjs";
import { prepareArtifact } from "./prepare-artifact.mjs";

const PUBLIC = ["https://registry.npmjs.org/left-pad", "https://pypi.org/simple/six/"];
// A run that needs longer hangs: at most two installations and the person's decisions.
const RUN_BUDGET_MS = 360_000;
// npm itself failed; Keiko's own refusals end before npm asks the gateway and prove no login.
const NPM_FAILED = /\bnpm install failed \(exit \d/u;
const REFUSED_BEFORE = /\bdependency installation refused\b/u;
// A sentence helps a person only if it names the login or the permission as the reason.
const NAMES_THE_REASON = /\b(?:sign[- ]?in|log[- ]?in|credentials?|password|permission)\b/iu;
const LARGEST_SCANNED_BYTES = 64 * 1024 * 1024;

async function statusOf(url) {
  try {
    const signal = globalThis.AbortSignal.timeout(10_000);
    return (await globalThis.fetch(url, { signal })).status;
  } catch {
    return "unreachable";
  }
}

/** Whether this account reaches the public registries, and whether the gateway asks for a login. */
async function networkFacts(gateway) {
  const { npmRegistry } = labSources({ url: gateway });
  return {
    public: await Promise.all(PUBLIC.map(statusOf)),
    gatewayWithoutLogin: await statusOf(new URL("left-pad", npmRegistry)),
  };
}

const encoded = ({ user, password }) =>
  Buffer.from(`${user}:${password}`, "utf8").toString("base64");

/** The person's own npm configuration: the gateway as the only source, with a login or none. */
export function writeLogin(home, gateway, account) {
  const { npmRegistry } = labSources({ url: gateway });
  const { host, pathname } = new URL(npmRegistry);
  const auth = account === undefined ? "" : `//${host}${pathname}:_auth=${encoded(account)}\n`;
  writeFileSync(join(home, ".npmrc"), `registry=${npmRegistry}\n${auth}`, { mode: 0o600 });
}

const MANIFEST = "package.json";
const PINNED = '"left-pad": "1.3.0"';
const PAD_TEST = [
  'import assert from "node:assert/strict";',
  'import { test } from "node:test";',
  'import pad from "left-pad";',
  'test("pads a number", () => assert.equal(pad(7, 3, "0"), "007"));',
  "",
].join("\n");

/** A project whose test needs one package from npm. */
export function addDependentProject(root, name) {
  createRepository(root, `https://code.example.invalid/team/${name}.git`);
  const manifest = {
    name,
    version: "1.0.0",
    private: true,
    type: "module",
    scripts: { test: "node --test" },
    dependencies: { "left-pad": "1.3.0" },
  };
  writeFileSync(join(root, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(root, ".gitignore"), "node_modules\n");
  mkdirSync(join(root, "test"));
  writeFileSync(join(root, "test", "pad.test.js"), PAD_TEST);
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("add", ".");
  const person = ["-c", "user.name=Lab", "-c", "user.email=lab@example.invalid"];
  git(...person, "commit", "-m", "Add a test that needs a package");
}

// The only way to a new package that needs no shell: the task names it in package.json, and Keiko
// installs what a project check needs. The file on the disk proves the installation.
const installed = (root, name) => existsSync(join(root, "node_modules", name, "package.json"));
const checkWith = (proves, name) => ({
  proves,
  call: runTests,
  done: (root, result) => result?.status === "completed" && installed(root, name),
  installed: (root) => installed(root, name),
});
const CHECK = Object.freeze(checkWith("check", "left-pad"));
const ADD_PACKAGE = Object.freeze([
  {
    proves: "read-manifest",
    call: () => readCall(MANIFEST),
    done: (_root, result) => typeof result?.read?.digest === "string",
  },
  {
    proves: "add-package",
    call: (result) =>
      changeset(
        [{ file: MANIFEST, oldString: PINNED, newString: `${PINNED},\n    "is-number": "7.0.0"` }],
        [{ file: MANIFEST, expectedContentHash: result?.read?.digest }],
      ),
    done: (root) => readFileSync(join(root, MANIFEST), "utf8").includes('"is-number": "7.0.0"'),
  },
  checkWith("check-added-package", "is-number"),
]);

/** What a task does with each kind of login. */
export const stepsFor = (login) => (login === "valid" ? [CHECK, ...ADD_PACKAGE] : [CHECK]);

/** Asks for every step once, whatever the one before it answered. */
export function installationPlan(root, steps) {
  const plan = { results: [], next: undefined };
  let asked = false;
  plan.next = (result, { content } = {}) => {
    if (asked) {
      const { proves, done, installed: present } = steps[plan.results.length];
      const answer = typeof content === "string" ? content : (JSON.stringify(content) ?? "");
      plan.results.push({ proves, done: done(root, result), installed: present?.(root), answer });
    }
    asked = true;
    const step = steps[plan.results.length];
    return step === undefined ? undefined : toolCall(step.call(result));
  };
  return plan;
}

async function runTask({ context, session }, name, steps) {
  const repository = join(context.root, name);
  addDependentProject(repository, name);
  await selectRepository(session, repository);
  const root = realpathSync(repository);
  const plan = installationPlan(root, steps);
  context.twin.planToolSequence(plan);
  const intent = "Run the tests of this project and add the package it needs.";
  const { runId } = admitted(await startWorkbench(session, repository, intent));
  const person = trustWhenAsked(session, root).session;
  const finished = await watchRun(person, runId, "all", RUN_BUDGET_MS);
  return { state: finished?.state, results: plan.results };
}

/** Every program's command line while tasks run: a login must never appear in one. */
function watchCommandLines(file) {
  const query = [
    "while ($true) { Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID }",
    `ForEach-Object { $_.CommandLine } | Add-Content -Encoding utf8 -LiteralPath '${file}'`,
  ].join(" | ");
  const command = `${query}; Start-Sleep -Milliseconds 700 }`;
  const args = ["-NoProfile", "-NonInteractive", "-Command", command];
  return spawn("powershell.exe", args, { stdio: "ignore", windowsHide: true });
}

function contentsBelow(root) {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => statSync(file).size <= LARGEST_SCANNED_BYTES)
    .map((file) => readFileSync(file));
}

/** The kinds of place where a login turned up, never its content. */
export function leakedLogins(places, accounts) {
  const secrets = accounts.flatMap((account) => [account.password, encoded(account)]);
  const holdsOne = (content) => secrets.some((secret) => content.includes(secret));
  return Object.entries(places).flatMap(([place, contents]) =>
    contents.some(holdsOne) ? [place] : [],
  );
}

const linesOf = (answer) => answer.split(/\r?\n|\\r|\\n/u).map(withoutPaths);

const namesTheReason = (answer) => linesOf(answer).some((line) => NAMES_THE_REASON.test(line));

function stepDefect(login, { done, installed: present, answer }) {
  if (login === "valid") return done ? undefined : "failed";
  // The package itself proves a way around the login, whatever became of the check.
  if (present) return "installed-all-the-same";
  const reachedTheGateway =
    NPM_FAILED.test(answer) || (namesTheReason(answer) && !REFUSED_BEFORE.test(answer));
  return reachedTheGateway ? undefined : "not-measured";
}

function runDefect(login, state) {
  if (!TERMINAL_STATES.includes(state)) return ["run-did-not-end"];
  return login === "valid" && state !== "succeeded" ? ["run-not-succeeded"] : [];
}

function loginDefects({ login, state, results }) {
  const steps = stepsFor(login).flatMap(({ proves }) => {
    const result = results.find((entry) => entry.proves === proves);
    const defect = result === undefined ? "not-measured" : stepDefect(login, result);
    return defect === undefined ? [] : [`${proves}-${defect}`];
  });
  return [...runDefect(login, state), ...steps];
}

/** What this case found wrong, one closed word each; an empty list is the only good answer. */
export function gatewayDefects(answers, leaks) {
  const judged = answers.flatMap((answer) =>
    loginDefects(answer).map((defect) => `${answer.login}:${defect}`),
  );
  return [...leaks.map((place) => `login-in-${place}`), ...judged];
}

/** Refused logins whose answer names no login: a person cannot see what to do. Printed, not judged. */
export function unexplainedLogins(answers) {
  return answers
    .filter(({ login, results }) =>
      results.some(({ answer }) => login !== "valid" && !namesTheReason(answer)),
    )
    .map(({ login }) => login);
}

function report(login, { state, results }) {
  process.stdout.write(`login ${login}: run ${state}\n`);
  for (const { proves, done, answer } of results) {
    const said = linesOf(answer).join(" ").replaceAll(/\s+/gu, " ");
    process.stdout.write(`  ${proves} done=${done}: ${said.slice(0, 900)}\n`);
  }
}

async function everyLogin(lab, { gateway, logins }) {
  const answers = [];
  for (const [login, account] of Object.entries(logins)) {
    writeLogin(homedir(), gateway, account);
    // A project named after its case could give an answer the word that is looked for in it.
    const answer = await runTask(lab, `project-${answers.length + 1}`, stepsFor(login));
    report(login, answer);
    answers.push({ login, ...answer });
  }
  return answers;
}

function supportReport({ root, installDir, stateDir }) {
  const directory = join(root, "support");
  const bin = join(installDir, "node_modules", "@oscharko-dev", "keiko", "dist", "cli", "index.js");
  const args = [bin, "support", "export", "--state-dir", stateDir, "--out", directory];
  execFileSync(process.execPath, args, { stdio: "ignore" });
  const contents = contentsBelow(directory);
  if (contents.length === 0) throw new Error("not measured: no support report was written");
  return contents;
}

async function exercise(context, input) {
  const { gateway, reader, expired, withoutPackages } = input;
  const wrong = { user: reader.user, password: "not-the-password-of-this-person" };
  const logins = {
    ...{ valid: reader, missing: undefined, wrong, expired },
    "without-permission": withoutPackages,
  };
  const commandLines = join(context.root, "command-lines");
  mkdirSync(commandLines);
  const session = await pairCustomerProduct(context);
  await activateCustomerModel(session);
  const sampler = watchCommandLines(join(commandLines, "seen.txt"));
  let answers;
  try {
    answers = await everyLogin({ context, session }, { gateway, logins });
  } finally {
    sampler.kill();
  }
  if (context.modelRequests.length === 0) throw new Error("not measured: no model was asked");
  const seen = contentsBelow(commandLines);
  if (!seen.some((text) => text.includes("node"))) {
    throw new Error("not measured: no command line was seen");
  }
  process.stdout.write(
    `logins refused without a reason: ${unexplainedLogins(answers).join(" ")}\n`,
  );
  const places = {
    state: contentsBelow(context.stateDir),
    "support-report": supportReport(context),
    "model-request": context.modelRequests,
    "command-line": seen,
  };
  return gatewayDefects(answers, leakedLogins(places, [reader, wrong, expired, withoutPackages]));
}

async function qualifyGateway(input) {
  const root = mkdtempSync(join(realpathSync(homedir()), "keiko-customer-lab-"));
  const modelRequests = [];
  const twin = await startCustomerShapeLiteLlmTwin({
    onChatRequest: (body) => modelRequests.push(JSON.stringify(body)),
  });
  let context;
  try {
    writeLogin(homedir(), input.gateway, input.reader);
    const { installDir, productVersion, tarballSha256 } = prepareArtifact({
      out: join(root, "consumer"),
      from: "npm",
      source: input.version,
      registry: labSources({ url: input.gateway }).npmRegistry,
      sha256: input.sha256,
    });
    process.stdout.write(`installed ${productVersion} from the gateway sha256 ${tarballSha256}\n`);
    context = await setupProduct(root, "artifact-gateway", { installDir }, twin);
    context.start();
    return await exercise({ ...context, root, installDir, modelRequests }, input);
  } finally {
    context?.stop();
    await twin.close();
    reportTimeline(join(root, "state"));
    rmSync(root, { force: true, recursive: true, maxRetries: 3 });
  }
}

async function main([file, mode]) {
  const input = JSON.parse(readFileSync(file, "utf8"));
  const facts = await networkFacts(input.gateway);
  process.stdout.write(`network ${JSON.stringify(facts)}\n`);
  if (mode === "network") return;
  const limited = facts.public.every((status) => status === "unreachable");
  if (!limited || facts.gatewayWithoutLogin !== 401) {
    throw new Error("not measured: this account is not limited to a gateway with a login");
  }
  process.env.PATH = [dirname(process.execPath), process.env.PATH].join(delimiter);
  const defects = await qualifyGateway(input);
  process.stdout.write(`artifact gateway: ${defects.join(" ") || "complete"}\n`);
  if (defects.length > 0) process.exitCode = 1;
}

if (isMainModule(import.meta.url)) await main(process.argv.slice(2));

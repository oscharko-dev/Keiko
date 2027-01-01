// Gateway lab (#4877): the cases. Each drives Keiko's own built modules of the checkout under test
// (`--keiko-root`) with real clients (npm, pip, uv) against the real gateway, in a network where
// the only proxy refuses everything. A case passes only when its client succeeded AND the gateway
// served the package through the lab's recording tap during the case, so a client that reached the public registry some
// other way still fails.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gatewayLatest } from "./nexus.mjs";
import { setTimeout as delay } from "node:timers/promises";

const KEIKO_PACKAGE = "@oscharko-dev/keiko";
// The version the lab's installation reports as running. The gateway's latest must be newer.
const LAB_CURRENT_VERSION = "1.7.0";
const NPM_PACKAGE = { name: "left-pad", version: "1.3.0" };
const PYTHON_PACKAGE = { name: "six", version: "1.17.0" };

async function load(ctx, relative) {
  const path = join(ctx.root, relative);
  if (!existsSync(path)) throw new CaseFailure(`module-missing:${relative}`);
  return import(pathToFileURL(path).href);
}

export class CaseFailure extends Error {}

// The report is an evidence artifact: a product value enters a failure reason only as a plain code,
// never as free text that could carry a path or a server's answer.
export function closedCode(value, missing = "none") {
  if (value === undefined || value === null || value === "") return missing;
  return typeof value === "string" && /^[a-z-]+$/u.test(value) ? value : "unrecognized";
}

function expectThat(condition, reason) {
  if (!condition) throw new CaseFailure(reason);
}

function silentSink() {
  const events = [];
  return { events, sink: { write: (event) => events.push(event) } };
}

async function egressOf(ctx) {
  const gateway = await load(ctx, "packages/keiko-model-gateway/dist/index.js");
  return gateway.resolveOutboundHttpEgressConfig(undefined, ctx.env);
}

function run(command, args, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const collect = (chunk) => {
      output = `${output}${chunk.toString("utf8")}`.slice(-8_000);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", (error) => resolve({ status: -1, output: String(error) }));
    child.once("close", (status) => resolve({ status, output }));
  });
}

// ---- 1. update check --------------------------------------------------------------------------

async function updateCheck(ctx) {
  const since = Date.now();
  const registry = await load(ctx, "packages/keiko-server/dist/update-preflight-registry.js");
  const { sink, events } = silentSink();
  const deps = { env: ctx.env, activityLog: sink, egress: await egressOf(ctx) };
  const outcome = await registry.fetchRegistryLatestVersion(
    deps,
    LAB_CURRENT_VERSION,
    "gateway-lab-update-check",
  );
  const latest = await gatewayLatest(ctx.nexus, ctx.credentials, KEIKO_PACKAGE);
  // A build before #4877 selects the public registry. The gateway rejects a proxied host
  // before CONNECT, so the proxy can stay silent even while the check took the wrong route.
  const refused = events.some(
    (event) =>
      event.op === "http.gateway.fetch.failed" &&
      event.extra?.policyReason === "undelegated-proxied-hostname" &&
      event.errorKind === "permission-denied",
  );
  expectThat(!refused, "update-host-blocked-before-proxy");
  expectThat(
    outcome.status === "ok",
    `outcome-${closedCode(outcome.status)}:${closedCode(outcome.failure)}`,
  );
  expectThat(outcome.latestVersion === latest, "latest-version-differs-from-gateway");
  expectThat(ctx.tap.served("keiko", since) > 0, "gateway-did-not-serve-the-check");
  return { latestVersion: latest };
}

// ---- 2. in-app update (npm installation) --------------------------------------------------------

function candidateAuthority(authorityModule, currentVersion, impact) {
  return {
    issue: () => undefined,
    consume(input, _current, installMode) {
      const targetVersion = input.candidateId.replace(/^candidate-/u, "");
      return {
        ok: true,
        installMode,
        snapshot: {
          schemaVersion: "1",
          candidateId: input.candidateId,
          currentVersion,
          targetVersion,
          channel: "stable",
          install: authorityModule.updateCandidateInstallIdentity(installMode),
          release: { source: "github-release", tag: `v${targetVersion}` },
          releaseImpactDigest: authorityModule.digestUpdateCandidate(impact),
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        },
        impact,
      };
    },
  };
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(500);
  }
  return false;
}

// The running installation the update replaces: a global npm installation of the lab version in a
// prefix of the lab's own, so the lab never replaces the Keiko installed on this computer.
function labInstallation(ctx, mode) {
  const prefix = mkdtempSync(join(ctx.work, "update-prefix-"));
  const windows = process.platform === "win32";
  const packages = join(prefix, ...(windows ? ["node_modules"] : ["lib", "node_modules"]));
  const installedRoot = join(packages, KEIKO_PACKAGE);
  const cli = join(installedRoot, "dist", "cli", "index.js");
  mkdirSync(join(installedRoot, "dist", "cli"), { recursive: true });
  if (!windows) mkdirSync(join(prefix, "bin"));
  writeFileSync(cli, "");
  writeFileSync(
    join(installedRoot, "package.json"),
    JSON.stringify({ name: KEIKO_PACKAGE, version: LAB_CURRENT_VERSION }),
  );
  const installMode = mode.detectUpdateInstallMode({
    packageRoot: installedRoot,
    packageName: KEIKO_PACKAGE,
    packageManagerHint: "npm",
    installScope: "global",
  });
  return {
    cli,
    activator: join(packages, ".keiko-update", "activate.mjs"),
    version: () => JSON.parse(readFileSync(join(installedRoot, "package.json"), "utf8")).version,
    installMode,
  };
}

// Nothing of the update is replaced here: an earlier form of this case named npm's prefix itself and
// so passed while the real update installed into a wrong folder.
async function labUpdateManager(ctx, installation, target) {
  const session = await load(ctx, "packages/keiko-server/dist/update-session.js");
  const authority = await load(ctx, "packages/keiko-server/dist/update-candidate-authority.js");
  const impacts = await load(ctx, "packages/keiko-server/dist/update-preflight-impact.js");
  const { createPackageUpdates } = await load(
    ctx,
    "packages/keiko-server/dist/update-package-updates.js",
  );
  const egress = await egressOf(ctx);
  const updates = createPackageUpdates({ env: ctx.env, egress: () => egress });
  const review = await updates.impact.review(
    installation.installMode,
    target,
    "gateway-lab-review",
  );
  expectThat(review?.status === "reviewed", `review-${closedCode(review?.code, "not-covered")}`);
  const { impact } = impacts.impactFromCatalog(review.catalog, LAB_CURRENT_VERSION, target);
  expectThat(impact !== undefined, "target-has-no-impact-entry");
  return session.createUpdateSessionManager({
    processEnv: ctx.env,
    detector: () => installation.installMode,
    egress: () => egress,
    currentVersion: () => LAB_CURRENT_VERSION,
    candidateAuthority: candidateAuthority(authority, LAB_CURRENT_VERSION, impact),
    packageStager: updates.stager,
  });
}

// What a restart does: the version is switched while no Keiko runs, then the new one starts.
async function restartIntoUpdate(ctx, installation) {
  // Its state directory is the default one below this folder.
  const options = { env: ctx.env, cwd: mkdtempSync(join(ctx.work, "update-start-")) };
  const port = String(await freeLoopbackPort());
  const started = await run(
    process.execPath,
    [installation.activator, "start", "--no-open", "--port", port],
    options,
  );
  const stopped = await run(process.execPath, [installation.cli, "stop"], options);
  expectThat(started.status === 0, `start-exit-${String(started.status)}`);
  expectThat(stopped.status === 0, `stop-exit-${String(stopped.status)}`);
}

async function settledUpdate(manager) {
  const current = () => manager.getStatus().activeSession ?? manager.getStatus().lastSession;
  await waitFor(
    () => ["restart-required", "failed", "cancelled"].includes(current()?.phase),
    1_800_000,
  );
  return current();
}

async function inAppUpdate(ctx) {
  const since = Date.now();
  const mode = await load(ctx, "packages/keiko-server/dist/update-install-mode.js");
  const target = await gatewayLatest(ctx.nexus, ctx.credentials, KEIKO_PACKAGE);
  expectThat(target !== undefined, "gateway-has-no-keiko-release");
  const registry = await load(ctx, "packages/keiko-server/dist/update-preflight-registry.js");
  expectThat(
    registry.compareSemver(target, LAB_CURRENT_VERSION) > 0,
    `gateway-latest-not-newer-than-${LAB_CURRENT_VERSION}`,
  );
  const installation = labInstallation(ctx, mode);
  const manager = await labUpdateManager(ctx, installation, target);
  manager.start({
    candidateId: `candidate-${target}`,
    confirmationDigest: "a".repeat(64),
    executionToken: "b".repeat(64),
  });
  const settled = await settledUpdate(manager);
  expectThat(
    settled?.phase === "restart-required",
    `update-phase-${closedCode(settled?.phase)}:${closedCode(settled?.failureReason)}`,
  );
  expectThat(installation.version() === LAB_CURRENT_VERSION, "changed-before-the-restart");
  await restartIntoUpdate(ctx, installation);
  expectThat(installation.version() === target, "installed-version-differs");
  expectThat(ctx.tap.served(`keiko-${target}.tgz`, since) > 0, "gateway-did-not-serve-the-package");
  return { installedVersion: target };
}

// ---- 3. governed check's dependency install ----------------------------------------------------

function npmProject(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "gateway-lab",
      version: "1.0.0",
      dependencies: { [NPM_PACKAGE.name]: NPM_PACKAGE.version },
    }),
  );
  return dir;
}

// The registry the server resolves for the verifier; a build without #4877 has no resolution
// module and its verifier reads npm's public registry.
async function verifierRegistry(ctx) {
  const module = "packages/keiko-server/dist/package-source-resolution.js";
  if (!existsSync(join(ctx.root, module))) return undefined;
  const resolution = await load(ctx, module);
  return resolution.verifierDependencyRegistry(ctx.env, await egressOf(ctx));
}

function labWorkspace(root) {
  return {
    root,
    selectedRoot: root,
    name: "gateway-lab",
    version: "1.0.0",
    testFramework: "vitest",
    sourceDirs: ["src"],
    testDirs: ["tests"],
    languages: ["typescript"],
    ignoreLines: [],
  };
}

async function verifierInstall(ctx) {
  const since = Date.now();
  const dependencies = await load(ctx, "packages/keiko-verification/dist/dependencies.js");
  const workspaceFs = await load(ctx, "packages/keiko-workspace/dist/fs.js");
  const exec = await load(ctx, "packages/keiko-tools/dist/exec.js");
  const registry = await verifierRegistry(ctx);
  const root = npmProject(mkdtempSync(join(ctx.work, "verifier-")));
  const workspace = labWorkspace(root);
  const fs = workspaceFs.nodeWorkspaceFs;
  const plan = dependencies.planDependencyBootstrap(
    workspace,
    fs,
    undefined,
    undefined,
    undefined,
    registry,
  );
  expectThat(plan.kind !== "refused", `bootstrap-refused:${closedCode(plan.reason)}`);
  const outcome = await dependencies.runDependencyBootstrap(plan, {
    workspace,
    fs,
    spawn: exec.nodeSpawnFn,
    processEnv: ctx.env,
    now: Date.now,
    ...(registry === undefined ? {} : { registry }),
  });
  const { state, reason } = outcome.summary;
  expectThat(state === "installed", `bootstrap-${closedCode(state)}:${closedCode(reason)}`);
  expectThat(
    existsSync(join(root, "node_modules", NPM_PACKAGE.name, "package.json")),
    "package-not-installed",
  );
  expectThat(
    ctx.tap.served(`${NPM_PACKAGE.name}-${NPM_PACKAGE.version}.tgz`, since) > 0,
    "gateway-did-not-serve-the-package",
  );
  return {};
}

// ---- 4. a Coding run's npm, pip and uv ----------------------------------------------------------

// The server needs its port before it listens (it binds its origin checks to it).
async function freeLoopbackPort() {
  const probe = createNetServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function listenOnLoopback(ctx, server, port) {
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  ctx.closers.push(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
}

async function relayServer(ctx) {
  const server = await load(ctx, "packages/keiko-server/dist/server.js");
  const index = await load(ctx, "packages/keiko-server/dist/index.js");
  const csp = await load(ctx, "packages/keiko-server/dist/csp.js");
  const relayModule = await load(
    ctx,
    "packages/keiko-server/dist/repository-relay/repositoryCredentialRelay.js",
  );
  const { sink } = silentSink();
  const relay = relayModule.createRepositoryCredentialRelay({ activityLog: () => sink });
  const staticRoot = mkdtempSync(join(ctx.work, "static-"));
  writeFileSync(join(staticRoot, "index.html"), "<html></html>");
  const egress = await egressOf(ctx);
  const port = await freeLoopbackPort();
  const ui = server.createUiServer({
    staticRoot,
    csp: csp.buildCspHeader([]),
    port,
    handlerDeps: {
      config: undefined,
      configPresent: false,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: ctx.env,
      redactor: index.buildRedactor({}),
      registry: index.createRunRegistry(),
      modelPortFactory: () => undefined,
      store: index.createInMemoryUiStore(),
      repositoryRelay: {
        relay,
        upstream: relayModule.egressRepositoryRelayUpstream(() => egress, sink),
      },
    },
    activityLog: sink,
  });
  await listenOnLoopback(ctx, ui, port);
  return { relay, origin: `http://127.0.0.1:${String(port)}` };
}

async function preparedRun(ctx) {
  ctx.preparedRun ??= await prepareRun(ctx, ctx.labHome);
  return ctx.preparedRun;
}

async function prepareRun(ctx, realHome) {
  const settings = await load(
    ctx,
    "packages/keiko-server/dist/coding-runtime/nativeBuildSettings.js",
  );
  const { relay, origin } = await relayServer(ctx);
  const stateRoot = mkdtempSync(join(ctx.work, "run-"));
  const { events, sink } = silentSink();
  const prepared = settings.prepareNativeBuildSettings({
    runId: "gateway-lab-run",
    mode: "supervised-coding",
    realHome,
    stateRoot,
    repositoryRelay: { relay, origin, env: ctx.env },
    inheritedNoProxy: ctx.env.NO_PROXY,
    activityLog: sink,
  });
  const admitted = events.find(
    (event) => event.op === "coding-runtime.native-build-settings.admitted",
  );
  const home = join(stateRoot, "home");
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    XDG_CONFIG_HOME: join(stateRoot, "config"),
    HTTPS_PROXY: ctx.denyProxy.url,
    HTTP_PROXY: ctx.denyProxy.url,
    https_proxy: ctx.denyProxy.url,
    http_proxy: ctx.denyProxy.url,
    NPM_CONFIG_CACHE: join(home, ".npm-cache"),
    PIP_NO_CACHE_DIR: "1",
    UV_CACHE_DIR: join(stateRoot, "uv-cache"),
    ...prepared.env,
  };
  env.no_proxy = env.NO_PROXY ?? "";
  return { prepared, env, stateRoot, counts: admitted?.extra ?? {} };
}

async function codingRunNpm(ctx) {
  const since = Date.now();
  const runScene = await preparedRun(ctx);
  const project = npmProject(join(runScene.stateRoot, "npm-project"));
  const result = await run("npm", ["install", "--no-audit", "--no-fund"], {
    cwd: project,
    env: runScene.env,
    timeout: 600_000,
  });
  expectThat((runScene.counts.relayNpmBoundCount ?? 0) > 0, "relay-not-bound");
  expectThat(result.status === 0, "npm-install-failed");
  expectThat(
    existsSync(join(project, "node_modules", NPM_PACKAGE.name, "package.json")),
    "package-not-installed",
  );
  expectThat(
    ctx.tap.served(`${NPM_PACKAGE.name}-${NPM_PACKAGE.version}.tgz`, since) > 0,
    "gateway-did-not-serve-the-package",
  );
  return { relayNpmBoundCount: runScene.counts.relayNpmBoundCount ?? 0 };
}

function withJavaOptions(runScene) {
  const options = Object.entries(runScene.prepared.javaProperties)
    .map(([key, value]) => `-D${key}=${value}`)
    .join(" ");
  return { ...runScene.env, JAVA_TOOL_OPTIONS: options };
}

// The build names no repository: the run's init script sends Gradle to the mirror on the relay.
async function codingRunGradle(ctx) {
  const since = Date.now();
  const runScene = await preparedRun(ctx);
  const project = gradleProject(
    join(runScene.stateRoot, "gradle-ok"),
    "org.slf4j:slf4j-api:2.0.16",
  );
  const result = await run("gradle", ["--no-daemon", "deps"], {
    cwd: project,
    env: withJavaOptions(runScene),
    timeout: 600_000,
  });
  expectThat((runScene.counts.relayMavenBoundCount ?? 0) > 0, "relay-not-bound");
  expectThat(result.status === 0, "gradle-build-failed");
  expectThat(
    ctx.tap.served("slf4j-api-2.0.16.jar", since) > 0,
    "gateway-did-not-serve-the-package",
  );
  return { relayMavenBoundCount: runScene.counts.relayMavenBoundCount ?? 0 };
}

// Maven writes the wrapper itself, then the wrapper downloads its Maven through the same mirror.
async function codingRunMavenWrapper(ctx) {
  const since = Date.now();
  const runScene = await preparedRun(ctx);
  const project = join(runScene.stateRoot, "wrapper-project");
  mkdirSync(project);
  const env = withJavaOptions(runScene);
  const wrapper = ["org.apache.maven.plugins:maven-wrapper-plugin:3.3.2:wrapper", "-N"];
  const written = await run("mvn", ["--batch-mode", ...wrapper, "-Dmaven=3.9.9"], {
    cwd: project,
    env,
    timeout: 600_000,
  });
  expectThat(written.status === 0, "wrapper-not-written");
  const result = await run("sh", ["./mvnw", "--version"], { cwd: project, env, timeout: 600_000 });
  expectThat(result.status === 0, "wrapper-download-failed");
  expectThat(
    ctx.tap.served("apache-maven-3.9.9-bin", since) > 0,
    "gateway-did-not-serve-the-package",
  );
  return { relayMavenBoundCount: runScene.counts.relayMavenBoundCount ?? 0 };
}

function gradleProject(directory, dependency) {
  mkdirSync(directory);
  writeFileSync(join(directory, "settings.gradle"), "rootProject.name = 'lab'\n");
  writeFileSync(
    join(directory, "build.gradle"),
    `plugins { id 'java' }\ndependencies { implementation '${dependency}' }\n` +
      "tasks.register('deps') { doLast { configurations.compileClasspath.files } }\n",
  );
  return directory;
}

async function codingRunPython(ctx, tool) {
  const since = Date.now();
  const runScene = await preparedRun(ctx);
  const target = join(runScene.stateRoot, `${tool}-target`);
  const spec = `${PYTHON_PACKAGE.name}==${PYTHON_PACKAGE.version}`;
  const [command, args] =
    tool === "pip"
      ? [
          ctx.python,
          ["-m", "pip", "install", "--disable-pip-version-check", "--target", target, spec],
        ]
      : ["uv", ["pip", "install", "--python", ctx.python, "--target", target, spec]];
  const result = await run(command, args, {
    cwd: runScene.stateRoot,
    env: runScene.env,
    timeout: 600_000,
  });
  expectThat((runScene.counts.relayPypiBoundCount ?? 0) > 0, "relay-not-bound");
  expectThat(result.status === 0, `${tool}-install-failed`);
  expectThat(existsSync(join(target, `${PYTHON_PACKAGE.name}.py`)), "package-not-installed");
  expectThat(
    ctx.tap.served(`${PYTHON_PACKAGE.name}-${PYTHON_PACKAGE.version}`, since) > 0,
    "gateway-did-not-serve-the-package",
  );
  return { relayPypiBoundCount: runScene.counts.relayPypiBoundCount ?? 0 };
}

const UNUSABLE_LOGIN_REASON = "Keiko cannot use your repository password";

// A login Keiko cannot use must end in the reason, never in an offline build. The password is too
// short for the relay, so the repository is never contacted.
async function unusableLoginRun(ctx) {
  const realHome = mkdtempSync(join(ctx.work, "maven-home-"));
  mkdirSync(join(realHome, ".m2"));
  writeFileSync(
    join(realHome, ".m2", "settings.xml"),
    "<settings><servers><server><id>lab</id><username>lab</username><password>short</password>" +
      "</server></servers><mirrors><mirror><id>lab</id><mirrorOf>*</mirrorOf>" +
      "<url>https://repository.lab.invalid/maven/</url></mirror></mirrors></settings>",
  );
  const runScene = await prepareRun(ctx, realHome);
  return { ...runScene, env: withJavaOptions(runScene) };
}

async function expectUnusableLoginReason(runScene, command, args, cwd) {
  const result = await run(command, args, { cwd, env: runScene.env, timeout: 600_000 });
  expectThat((runScene.counts.relayMavenBoundCount ?? 0) > 0, "relay-not-bound");
  expectThat(result.status !== 0, "build-unexpectedly-succeeded");
  expectThat(result.output.includes(UNUSABLE_LOGIN_REASON), "reason-not-shown");
  return { relayMavenBoundCount: runScene.counts.relayMavenBoundCount ?? 0 };
}

async function codingRunMavenUnusableLogin(ctx) {
  const runScene = await unusableLoginRun(ctx);
  const args = ["--batch-mode", "dependency:get", "-Dartifact=junit:junit:4.13.2"];
  return expectUnusableLoginReason(runScene, "mvn", args, runScene.stateRoot);
}

async function codingRunGradleUnusableLogin(ctx) {
  const runScene = await unusableLoginRun(ctx);
  const directory = join(runScene.stateRoot, "gradle-project");
  const project = gradleProject(directory, "junit:junit:4.13.2");
  return expectUnusableLoginReason(runScene, "gradle", ["--no-daemon", "deps"], project);
}

export const CASES = Object.freeze([
  {
    id: "update-check",
    title: "Update check reads Keiko's latest version from the gateway",
    run: updateCheck,
  },
  {
    id: "in-app-update",
    title: "In-app npm update installs Keiko through the gateway",
    run: inAppUpdate,
  },
  {
    id: "verifier-install",
    title: "Governed check installs its npm dependencies through the gateway",
    run: verifierInstall,
  },
  {
    id: "coding-run-npm",
    title: "Coding run's npm installs through the relay and the gateway",
    run: codingRunNpm,
  },
  {
    id: "coding-run-pip",
    title: "Coding run's pip installs through the relay and the gateway",
    run: (ctx) => codingRunPython(ctx, "pip"),
  },
  {
    id: "coding-run-uv",
    title: "Coding run's uv installs through the relay and the gateway",
    run: (ctx) => codingRunPython(ctx, "uv"),
  },
  {
    id: "coding-run-gradle",
    title: "Coding run's Gradle resolves through the mirror on the relay",
    run: codingRunGradle,
  },
  {
    id: "coding-run-maven-wrapper",
    title: "Coding run's Maven wrapper downloads Maven through the mirror on the relay",
    run: codingRunMavenWrapper,
  },
  {
    id: "coding-run-maven-unusable-login",
    title: "Coding run's Maven says why a repository login cannot be used",
    run: codingRunMavenUnusableLogin,
  },
  {
    id: "coding-run-gradle-unusable-login",
    title: "Coding run's Gradle says why a repository login cannot be used",
    run: codingRunGradleUnusableLogin,
  },
]);

export function labWorkDirectory() {
  return mkdtempSync(join(tmpdir(), "keiko-gateway-lab-"));
}

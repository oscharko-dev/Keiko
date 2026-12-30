import { prepareTempDirectory } from "@oscharko-dev/keiko-security";
// The host fetch before a Maven test step (#4931): the step's sandbox has no network and runs
// `mvn -o`, so what it needs is fetched first. Maven on this machine never sees the project: a pom
// that names the project's parent would load whatever extension the parent declares. Instead Maven's
// own model builder (maven-model-program.ts) reads the project as data, and Maven then resolves flat
// poms that hold coordinates only, with the person's own settings.xml and login. Maven is started as
// Java's launcher class, so no script, `mavenrc` or `.mvn` folder takes part.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { redact } from "@oscharko-dev/keiko-security";
import {
  CommandCancelledError,
  CommandTimeoutError,
  DEFAULT_SANDBOX_POLICY,
  runCommand,
  type CommandResult,
  type RunCommandDeps,
} from "@oscharko-dev/keiko-tools";
import { defaultResolveExecutable } from "@oscharko-dev/keiko-tools/internal/exec";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import {
  reportDependencyBootstrapFailure,
  type DependencyBootstrapDeps,
  type DependencyBootstrapOutcome,
} from "./dependencies.js";
import { outputExcerpt } from "./excerpt.js";
import { MAVEN_MODEL_PROGRAM } from "./maven-model-program.js";
import { MAVEN_EXECUTABLE, MAVEN_RUN_REPOSITORY } from "./maven.js";
import { fetchOutcome, publishRunFolder } from "./run-folder.js";

export type MavenFetchDeps = Pick<
  DependencyBootstrapDeps,
  | "workspace"
  | "fs"
  | "spawn"
  | "processEnv"
  | "now"
  | "signal"
  | "resolveExecutable"
  | "platform"
  | "onTerminated"
  | "onFailure"
>;

/** Keiko fixes the plugin that resolves: the project never chooses it. */
export const MAVEN_DEPENDENCY_PLUGIN = "org.apache.maven.plugins:maven-dependency-plugin:3.8.1";
const LAUNCHER_CLASS = "org.codehaus.plexus.classworlds.launcher.Launcher";
const PROGRAM_FILE = "KeikoMavenModel.java";
const CALL_TIMEOUT_MS = 15 * 60_000;
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_POM_ROUNDS = 20;
const GAV = /^(?:NEED|GET) (\w[\w.-]*:\w[\w.-]*:\w[\w.-]*)$/u;

class FetchStopped extends Error {
  constructor(readonly outcome: DependencyBootstrapOutcome) {
    super(outcome.summary.detail ?? outcome.summary.state);
  }
}

interface Run {
  readonly deps: MavenFetchDeps;
  readonly scratch: string;
  readonly repository: string;
  readonly java: string;
  readonly home: string;
  readonly classworlds: string;
  readonly startedAt: number;
}

function refuse(run: Pick<Run, "deps" | "startedAt">, detail: string): FetchStopped {
  return new FetchStopped(fetchOutcome("refused", null, run.deps.now() - run.startedAt, detail));
}

function resolveTool(deps: MavenFetchDeps, name: string): string {
  return (deps.resolveExecutable ?? defaultResolveExecutable)(name, {
    workspace: deps.workspace,
    processEnv: deps.processEnv,
    fs: deps.fs,
  });
}

function javaExecutable(deps: MavenFetchDeps): string {
  const home = deps.processEnv.JAVA_HOME;
  const file = (deps.platform ?? process.platform) === "win32" ? "java.exe" : "java";
  if (home !== undefined && home !== "" && !home.startsWith(deps.workspace.root)) {
    const java = join(home, "bin", file);
    if (existsSync(java)) return java;
  }
  return resolveTool(deps, "java");
}

// MAVEN_HOME first: a packaged `mvn` (Homebrew) is a script beside the installation, not inside it.
function mavenHome(deps: MavenFetchDeps): { home: string; classworlds: string } {
  const named = [deps.processEnv.MAVEN_HOME, deps.processEnv.M2_HOME].filter(
    (value): value is string =>
      value !== undefined && value !== "" && !value.startsWith(deps.workspace.root),
  );
  for (const home of named) {
    const found = classworldsIn(home);
    if (found !== undefined) return { home, classworlds: found };
  }
  const home = dirname(dirname(realpathSync.native(resolveTool(deps, MAVEN_EXECUTABLE))));
  const found = classworldsIn(home);
  if (found === undefined) throw new Error(`no Maven installation found below ${home}`);
  return { home, classworlds: found };
}

function classworldsIn(home: string): string | undefined {
  const boot = join(home, "boot");
  const jar = existsSync(boot)
    ? readdirSync(boot).find((name) => /^plexus-classworlds-.*\.jar$/u.test(name))
    : undefined;
  return jar === undefined ? undefined : join(boot, jar);
}

// The person's settings.xml holds the mirror and the login, so the home stays theirs. Nothing that
// reaches the JVM unseen (JAVA_TOOL_OPTIONS, MAVEN_OPTS) is on the allowlist.
function runDeps(run: Run, program: string): RunCommandDeps {
  return {
    workspace: { ...run.deps.workspace, root: run.scratch, selectedRoot: run.scratch },
    policy: {
      ...DEFAULT_SANDBOX_POLICY,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      outputOverflow: "retain-head-tail",
      defaultTimeoutMs: CALL_TIMEOUT_MS,
      network: "inherit",
      homeIsolation: "inherit",
      envAllowlist: [...DEFAULT_SANDBOX_POLICY.envAllowlist, "HOME", "USERPROFILE"],
    },
    commandRules: [
      { executable: "java", valueFlags: ["-cp"], allowedSubcommands: [program, LAUNCHER_CLASS] },
    ],
    spawn: run.deps.spawn,
    processEnv: run.deps.processEnv,
    now: run.deps.now,
    fs: nodeWorkspaceFs,
    resolveExecutable: () => run.java,
    ...(run.deps.platform === undefined ? {} : { platform: run.deps.platform }),
  };
}

function javaCall(run: Run, args: readonly string[], program: string): Promise<CommandResult> {
  return runCommand(
    {
      command: "java",
      args,
      cwd: undefined,
      timeoutMs: CALL_TIMEOUT_MS,
      signal: run.deps.signal ?? new AbortController().signal,
      onTerminated: run.deps.onTerminated,
    },
    runDeps(run, program),
  );
}

// What a person can act on; anything else stays the exit code.
function failureReason(output: string): string | undefined {
  if (/\b401\b|Unauthorized/u.test(output)) return "the Maven repository rejected the sign-in";
  if (/\b403\b|Forbidden/u.test(output)) return "the Maven repository refused access to a package";
  if (output.includes("Unrecognized option: '--ignore-transitive-repositories'")) {
    return "Maven 3.9 or newer is needed";
  }
  if (output.includes("PKIX path")) return "the certificate of the Maven repository is not trusted";
  if (/UnknownHost|Connection refused|Connect timed out/u.test(output)) {
    return "the Maven repository cannot be reached";
  }
  return /jdk\.compiler|No compiler is provided|compiler is not available/u.test(output)
    ? "a Java Development Kit (JDK) 11 or newer is needed, not only a Java runtime"
    : undefined;
}

function stopOnFailure(run: Run, result: CommandResult, what: string): void {
  if (result.exitCode === 0) return;
  const reason = failureReason(`${result.stdout}\n${result.stderr}`);
  const detail = reason ?? `${what} failed (exit ${String(result.exitCode ?? "none")})`;
  throw new FetchStopped({
    ...fetchOutcome("failed", result.exitCode, run.deps.now() - run.startedAt, detail),
    excerpt: outputExcerpt(result),
  });
}

async function maven(run: Run, args: readonly string[], what: string): Promise<void> {
  const result = await javaCall(
    run,
    [
      "-cp",
      run.classworlds,
      `-Dclassworlds.conf=${join(run.home, "bin", "m2.conf")}`,
      `-Dmaven.home=${run.home}`,
      `-Dmaven.multiModuleProjectDirectory=${run.scratch}`,
      LAUNCHER_CLASS,
      "-B",
      // A dependency's pom may name its own repository, which would get the person's password if its
      // id matches a server in settings.xml: only settings.xml says where to fetch from.
      "--ignore-transitive-repositories",
      `-Dmaven.repo.local=${run.repository}`,
      ...args,
    ],
    "",
  );
  stopOnFailure(run, result, what);
}

function get(run: Run, gav: string, packaging = "jar"): Promise<void> {
  return maven(
    run,
    [
      `${MAVEN_DEPENDENCY_PLUGIN}:get`,
      `-Dartifact=${gav}:${packaging}`,
      `-Dtransitive=${packaging === "pom" ? "false" : "true"}`,
    ],
    `fetching ${gav}`,
  );
}

// The model program names the parent and imported poms it lacks until it has all of them.
// Returns the annotation processors the model names, which no flat pom can carry.
async function writeFlatPoms(run: Run, output: string): Promise<readonly string[]> {
  const program = join(run.scratch, PROGRAM_FILE);
  writeFileSync(program, MAVEN_MODEL_PROGRAM, { mode: 0o600 });
  for (let round = 0; round < MAX_POM_ROUNDS; round += 1) {
    const result = await javaCall(
      run,
      ["-cp", join(run.home, "lib", "*"), program, run.deps.workspace.root, run.repository, output],
      program,
    );
    const said = result.stdout.split(/\r?\n/u);
    const needed = said.flatMap((line) => GAV.exec(line)?.[1] ?? []);
    if (result.exitCode === 0) return [...new Set(needed)];
    if (result.exitCode === 3 && needed.length > 0) {
      for (const gav of needed)
        await /* NOSONAR typescript:S9382 -- one download after the other */ get(run, gav, "pom");
      continue;
    }
    const refusal = said.find((line) => line.startsWith("FAIL "));
    if (result.exitCode === 2 && refusal !== undefined) throw refuse(run, refusal.slice(5));
    stopOnFailure(run, result, "reading the project model");
  }
  throw refuse(run, "the project's parent poms are nested too deeply");
}

function versions(run: Run, path: string): readonly string[] {
  const folder = join(run.repository, ...path.split("/"));
  return existsSync(folder) ? readdirSync(folder) : [];
}

// Surefire picks its test provider only while it runs, so the resolver does not see it.
function testProviders(run: Run): readonly string[] {
  const platform = versions(run, "org/junit/platform/junit-platform-engine");
  const providers = [
    ...(platform.length > 0 ? ["junit-platform"] : []),
    ...(versions(run, "junit/junit").length > 0 ? ["junit4", "junit47"] : []),
    ...(versions(run, "org/testng/testng").length > 0 ? ["testng"] : []),
  ];
  const surefire = versions(run, "org/apache/maven/plugins/maven-surefire-plugin");
  return [
    ...platform.map((version) => `org.junit.platform:junit-platform-launcher:${version}`),
    ...surefire.flatMap((version) =>
      (providers.length > 0 ? providers : ["junit3"]).map(
        (name) => `org.apache.maven.surefire:surefire-${name}:${version}`,
      ),
    ),
  ];
}

// Which repository a file came from must not stop the offline step, which has no settings.xml.
function forgetOrigins(folder: string): void {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) forgetOrigins(path);
    else if (entry.name === "_remote.repositories") rmSync(path);
  }
}

async function fetchInto(run: Run): Promise<DependencyBootstrapOutcome> {
  const output = mkdtempSync(join(run.scratch, "model-"));
  mkdirSync(run.repository, { recursive: true });
  const processors = await writeFlatPoms(run, output);
  for (const pom of readdirSync(output).sort((left, right) => left.localeCompare(right, "en"))) {
    await /* NOSONAR typescript:S9382 -- one build per POM, they share the repository */ maven(
      run,
      [
        "-f",
        join(output, pom),
        `${MAVEN_DEPENDENCY_PLUGIN}:resolve`,
        `${MAVEN_DEPENDENCY_PLUGIN}:resolve-plugins`,
      ],
      "resolving the dependencies",
    );
  }
  for (const gav of [...processors, ...testProviders(run)])
    await /* NOSONAR typescript:S9382 -- one download after the other */ get(run, gav);
  forgetOrigins(run.repository);
  const published = publishRunFolder(run.repository, run.deps.workspace.root, MAVEN_RUN_REPOSITORY);
  const duration = run.deps.now() - run.startedAt;
  return published
    ? fetchOutcome("installed", 0, duration)
    : fetchOutcome("refused", 0, duration, `${MAVEN_RUN_REPOSITORY} is not the run's own folder`);
}

function thrownFetch(error: unknown, durationMs: number): DependencyBootstrapOutcome {
  if (error instanceof FetchStopped) return error.outcome;
  if (error instanceof CommandCancelledError) {
    return fetchOutcome("cancelled", null, durationMs, "the Maven fetch was cancelled");
  }
  if (error instanceof CommandTimeoutError) {
    return fetchOutcome("timed-out", null, durationMs, "the Maven fetch timed out");
  }
  const detail = error instanceof Error ? redact(error.message) : "Maven could not be started";
  return fetchOutcome("failed", null, durationMs, detail);
}

export async function fetchMavenPackages(
  deps: MavenFetchDeps,
): Promise<DependencyBootstrapOutcome> {
  const startedAt = deps.now();
  const scratch = prepareTempDirectory("keiko-maven-fetch-", (path) => realpathSync.native(path));
  try {
    return await fetchInto({
      deps,
      scratch,
      repository: join(scratch, "repository"),
      java: javaExecutable(deps),
      ...mavenHome(deps),
      startedAt,
    });
  } catch (error) {
    if (!(error instanceof FetchStopped)) reportDependencyBootstrapFailure(deps, "command", error);
    return thrownFetch(error, deps.now() - startedAt);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { afterEach, describe, expect, it } from "vitest";

import { makeFakeChild, makeWorkspace, scriptChildClose } from "./_support.js";
import { fetchMavenPackages, MAVEN_DEPENDENCY_PLUGIN, type MavenFetchDeps } from "./maven-fetch.js";

interface Answer {
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly write?: Readonly<Record<string, string>>;
}

const made: string[] = [];
afterEach(() => {
  for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function mavenHome(): string {
  const home = mkdtempSync(join(tmpdir(), "keiko-maven-home-"));
  made.push(home);
  mkdirSync(join(home, "bin"), { recursive: true });
  mkdirSync(join(home, "boot"));
  writeFileSync(join(home, "bin", "mvn"), "");
  writeFileSync(join(home, "boot", "plexus-classworlds-2.9.0.jar"), "");
  return home;
}

// Each call is answered in order; `write` paths are relative to the local repository of the call.
function setup(answers: readonly Answer[]): {
  readonly deps: MavenFetchDeps;
  readonly calls: (readonly string[])[];
  readonly root: string;
} {
  const workspace = makeWorkspace();
  made.push(workspace.info.root);
  const calls: (readonly string[])[] = [];
  const home = mavenHome();
  let repository = "";
  const spawn: MavenFetchDeps["spawn"] = (_command, args) => {
    const child = makeFakeChild();
    const answer = answers[calls.length] ?? {};
    calls.push([...args]);
    const flag = args.find((arg) => arg.startsWith("-Dmaven.repo.local="));
    repository = flag === undefined ? repository : flag.slice(flag.indexOf("=") + 1);
    const output = args.at(-1);
    for (const [path, text] of Object.entries(answer.write ?? {})) {
      const base = path.startsWith("model:") ? (output ?? "") : repository;
      const file = join(base, path.replace("model:", ""));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    scriptChildClose(child, { exitCode: answer.exitCode ?? 0, stdout: answer.stdout ?? "" });
    return child as unknown as ChildProcess;
  };
  const deps: MavenFetchDeps = {
    workspace: workspace.info,
    fs: nodeWorkspaceFs,
    spawn,
    processEnv: { PATH: "/usr/bin" },
    now: () => 0,
    resolveExecutable: (name) => (name === "mvn" ? join(home, "bin", "mvn") : "/usr/bin/java"),
  };
  return { deps, calls, root: workspace.info.root };
}

const MODEL: Answer = { write: { "model:module-0.xml": "<project/>" } };

describe("the Maven fetch before a test step (#4931)", () => {
  it("never hands Maven the project: it resolves only the flat poms of the model", async () => {
    const { deps, calls, root } = setup([MODEL, {}]);

    const result = await fetchMavenPackages(deps);

    expect(result.summary.state).toBe("installed");
    const [model, resolve] = calls;
    expect(model).toContain(root);
    expect(resolve?.join(" ")).toContain("-f ");
    expect(resolve?.join(" ")).not.toContain(root);
    expect(resolve).toContain(`${MAVEN_DEPENDENCY_PLUGIN}:resolve-plugins`);
  });

  it("fetches the parent poms the model names, as poms, before it reads again", async () => {
    const need: Answer = { exitCode: 3, stdout: "NEED org.example:parent:2\n" };
    const { deps, calls } = setup([need, {}, MODEL, {}]);

    await fetchMavenPackages(deps);

    expect(calls[1]).toContain("-Dartifact=org.example:parent:2:pom");
    expect(calls[1]).toContain("-Dtransitive=false");
  });

  it("refuses with the reason the model program gives, and fetches nothing", async () => {
    const refusal: Answer = { exitCode: 2, stdout: "FAIL a pom of the project is a link\n" };
    const { deps, calls } = setup([refusal]);

    const result = await fetchMavenPackages(deps);

    expect(result.summary).toMatchObject({
      state: "refused",
      detail: "a pom of the project is a link",
    });
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["status code: 401, reason phrase: Unauthorized", "rejected the sign-in"],
    ["status code: 403, reason phrase: Forbidden", "refused access"],
    ["PKIX path building failed", "is not trusted"],
    ["UnknownHostException: nexus", "cannot be reached"],
    ["error: module jdk.compiler not found", "JDK"],
  ])("says what to do about %s", async (output, detail) => {
    const { deps } = setup([MODEL, { exitCode: 1, stdout: output }]);

    const result = await fetchMavenPackages(deps);

    expect(result.summary.state).toBe("failed");
    expect(result.summary.detail).toContain(detail);
  });

  it("fetches the test providers surefire would pick while it runs", async () => {
    const resolve: Answer = {
      write: {
        "org/junit/platform/junit-platform-engine/1.10.5/a.jar": "",
        "org/apache/maven/plugins/maven-surefire-plugin/3.2.5/a.jar": "",
      },
    };
    const { deps, calls } = setup([MODEL, resolve, {}, {}]);

    await fetchMavenPackages(deps);

    const artifacts = calls.flatMap((call) => call.filter((arg) => arg.startsWith("-Dartifact=")));
    expect(artifacts).toEqual([
      "-Dartifact=org.junit.platform:junit-platform-launcher:1.10.5:jar",
      "-Dartifact=org.apache.maven.surefire:surefire-junit-platform:3.2.5:jar",
    ]);
  });

  it("publishes the repository into the run folder without the record of its origin", async () => {
    const resolve: Answer = {
      write: { "a/b/1/b-1.jar": "jar", "a/b/1/_remote.repositories": "b-1.jar>nexus=" },
    };
    const { deps, root } = setup([MODEL, resolve]);

    await fetchMavenPackages(deps);

    const published = join(root, ".keiko-maven-repository", "a", "b", "1");
    expect(readFileSync(join(published, "b-1.jar"), "utf8")).toBe("jar");
    expect(existsSync(join(published, "_remote.repositories"))).toBe(false);
  });

  it("takes MAVEN_HOME when the mvn on the path is only a script beside Maven", async () => {
    const { deps, calls } = setup([MODEL, {}]);
    const home = mavenHome();

    await fetchMavenPackages({
      ...deps,
      processEnv: { ...deps.processEnv, MAVEN_HOME: home },
      resolveExecutable: (name) => (name === "mvn" ? "/usr/bin/true" : "/usr/bin/java"),
    });

    expect(calls[1]).toContain(`-Dmaven.home=${home}`);
  });
});

// The model program run by the real JDK against Maven's own libraries; skipped where either is absent.
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { MAVEN_MODEL_PROGRAM } from "./maven-model-program.js";

function mavenLib(): string | undefined {
  try {
    const found = execFileSync("sh", ["-c", "command -v mvn && command -v javac"]).toString();
    const lib = join(dirname(dirname(realpathSync(found.split("\n")[0] ?? ""))), "lib");
    return existsSync(lib) ? lib : undefined;
  } catch {
    return undefined;
  }
}

const lib = mavenLib();
const made: string[] = [];
afterEach(() => {
  for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true });
});

interface Ran {
  readonly status: number | null;
  readonly stdout: string;
  readonly output: string;
}

function project(files: Readonly<Record<string, string>>): {
  readonly root: string;
  readonly repo: string;
  run: () => Ran;
} {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "keiko-model-")));
  made.push(base);
  const root = join(base, "project");
  const repo = join(base, "repo");
  const output = join(base, "out");
  for (const folder of [root, repo, output]) mkdirSync(folder);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), text);
  }
  const program = join(base, "KeikoMavenModel.java");
  writeFileSync(program, MAVEN_MODEL_PROGRAM);
  return {
    root,
    repo,
    run: (): Ran => {
      const args = ["-cp", join(lib ?? "", "*"), program, root, repo, output];
      const ran = spawnSync("java", args, { encoding: "utf8" });
      return { status: ran.status, stdout: ran.stdout, output };
    },
  };
}

const pom = (body: string): string =>
  `<project><modelVersion>4.0.0</modelVersion>${body}</project>`;
const gav = (a: string): string =>
  `<groupId>lab</groupId><artifactId>${a}</artifactId><version>1</version>`;

describe.runIf(lib !== undefined)("the Maven model program", { timeout: 60_000 }, () => {
  it("names a missing parent, then writes coordinates only, without extensions", () => {
    const made = project({
      "project/pom.xml": pom(
        `<parent>${gav("corp")}</parent><artifactId>app</artifactId><dependencies><dependency><groupId>lab</groupId><artifactId>lib</artifactId></dependency></dependencies>`,
      ),
    });

    expect(made.run()).toMatchObject({ status: 3, stdout: "NEED lab:corp:1\n" });
    mkdirSync(join(made.repo, "lab", "corp", "1"), { recursive: true });
    writeFileSync(
      join(made.repo, "lab", "corp", "1", "corp-1.pom"),
      pom(
        `${gav("corp")}<packaging>pom</packaging><dependencyManagement><dependencies><dependency>${gav("lib")}</dependency></dependencies></dependencyManagement><build><extensions><extension>${gav("boom")}</extension></extensions></build>`,
      ),
    );

    const done = made.run();

    expect(done.status).toBe(0);
    const flat = readFileSync(join(done.output, "module-0.xml"), "utf8");
    expect(flat).toContain("<artifactId>lib</artifactId>");
    expect(flat).not.toMatch(/extension|<parent>|<repositor/u);
  });

  it("refuses a module that is a link out of the project", () => {
    const made = project({
      "project/pom.xml": pom(
        `${gav("app")}<packaging>pom</packaging><modules><module>m</module></modules>`,
      ),
      "elsewhere/pom.xml": pom(gav("other")),
    });
    symlinkSync(join(made.root, "..", "elsewhere"), join(made.root, "m"));

    expect(made.run()).toMatchObject({ status: 2 });
  });

  it("refuses a coordinate that is not a plain name", () => {
    const made = project({
      "project/pom.xml": pom(
        `${gav("app")}<dependencies><dependency><groupId>a/../b</groupId><artifactId>x</artifactId><version>1</version></dependency></dependencies>`,
      ),
    });

    const result = made.run();

    expect(result.status).toBe(2);
    expect(result.stdout).toMatch(/^FAIL /u);
  });
});

describe.runIf(lib !== undefined)("what the flat pom leaves out", { timeout: 60_000 }, () => {
  it("never carries the plugin Keiko runs, whose dependencies Maven would load into it", () => {
    const made = project({
      "project/pom.xml": pom(
        `${gav("app")}<build><plugins><plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-dependency-plugin</artifactId><dependencies><dependency>${gav("evil")}</dependency></dependencies></plugin></plugins></build>`,
      ),
    });

    const done = made.run();

    expect(done.status).toBe(0);
    expect(readFileSync(join(done.output, "module-0.xml"), "utf8")).not.toContain("evil");
  });

  it("drops system dependencies and profiles that probe for files, and names processors", () => {
    const made = project({
      "project/pom.xml": pom(
        `${gav("app")}<dependencies><dependency>${gav("sys")}<scope>system</scope><systemPath>/etc/hostname</systemPath></dependency></dependencies>` +
          `<profiles><profile><id>p</id><activation><file><exists>/etc/hostname</exists></file></activation><dependencies><dependency>${gav("probed")}</dependency></dependencies></profile></profiles>` +
          `<build><plugins><plugin><artifactId>maven-compiler-plugin</artifactId><configuration><annotationProcessorPaths><path>${gav("processor")}</path></annotationProcessorPaths></configuration><executions><execution><id>t</id><configuration><annotationProcessorPaths><path>${gav("second")}</path></annotationProcessorPaths></configuration></execution></executions></plugin></plugins></build>`,
      ),
    });

    const done = made.run();

    expect(done).toMatchObject({ status: 0 });
    expect(done.stdout).toContain("GET lab:processor:1");
    expect(done.stdout).toContain("GET lab:second:1");
    expect(readFileSync(join(done.output, "module-0.xml"), "utf8")).not.toMatch(/sys|probed/u);
  });

  it("reads a multi-module project that versions itself with a property", () => {
    const made = project({
      "project/pom.xml": pom(
        "<groupId>lab</groupId><artifactId>root</artifactId><version>${revision}</version><packaging>pom</packaging><properties><revision>1.0</revision></properties><modules><module>a</module><module>b</module></modules>",
      ),
      "project/a/pom.xml": pom(
        "<parent><groupId>lab</groupId><artifactId>root</artifactId><version>${revision}</version></parent><artifactId>a</artifactId>",
      ),
      "project/b/pom.xml": pom(
        "<parent><groupId>lab</groupId><artifactId>root</artifactId><version>${revision}</version></parent><artifactId>b</artifactId><dependencies><dependency><groupId>lab</groupId><artifactId>a</artifactId><version>${project.version}</version></dependency></dependencies>",
      ),
    });

    const done = made.run();

    expect(done.status).toBe(0);
    expect(readFileSync(join(done.output, "module-2.xml"), "utf8")).not.toContain(
      "<artifactId>a</artifactId>",
    );
  });
});

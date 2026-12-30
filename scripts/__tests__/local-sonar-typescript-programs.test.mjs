import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  generatedTsconfigPath,
  planChangedTypeScriptPrograms,
  planFullTypeScriptPrograms,
  readTsconfigPaths,
  removeChangedTypeScriptPrograms,
  runCli,
  writeChangedTypeScriptPrograms,
} from "../local-sonar-typescript-programs.mjs";

// The local pre-push Sonar scan ran out of its 4608 MiB bridge heap whenever a changed file belonged
// to the root tsconfig: SonarJS built that whole ~6,400-file program to type one file. The runner now
// hands SonarJS programs rooted at the changed files with the owner's compiler options.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const properties = readFileSync(join(root, "sonar-project.properties"), "utf8");

function parse(configPath) {
  const absolute = join(root, configPath);
  const read = ts.readConfigFile(absolute, ts.sys.readFile);
  return ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(absolute));
}

function repoRelative(files) {
  return files.map((file) => relative(root, file).replaceAll("\\", "/"));
}

describe("readTsconfigPaths", () => {
  it("reads the configured tsconfigs from sonar-project.properties", () => {
    expect(readTsconfigPaths(properties)).toEqual([
      "tsconfig.json",
      "packages/keiko-ui/tsconfig.json",
      "tests/e2e/servers/tsconfig.json",
    ]);
  });

  it("fails closed when the property is missing or empty", () => {
    expect(() => readTsconfigPaths("sonar.projectKey=x\n")).toThrow(TypeError);
    expect(() => readTsconfigPaths("sonar.typescript.tsconfigPaths= , \n")).toThrow(TypeError);
  });
});

describe("planChangedTypeScriptPrograms", () => {
  const owners = [
    { configPath: "tsconfig.json", rootDir: ".", fileNames: ["src/a.ts", "src/env.d.ts"] },
    {
      configPath: "packages/ui/tsconfig.json",
      rootDir: "packages/ui",
      fileNames: ["packages/ui/src/b.tsx", "packages/ui/types.d.ts", "src/a.ts"],
    },
  ];

  it("roots one program per owner at its changed files and keeps its ambient declarations", () => {
    const plans = planChangedTypeScriptPrograms({
      changedPaths: ["src/a.ts", "packages/ui/src/b.tsx", "docs/readme.md"],
      owners,
      checkoutId: "0123456789ab",
    });
    expect(plans).toEqual([
      {
        path: ".keiko/local-sonar-tsconfig-0123456789ab.json",
        config: {
          extends: "../tsconfig.json",
          compilerOptions: { rootDir: ".." },
          include: [],
          files: ["../src/a.ts", "../src/env.d.ts"],
        },
      },
      {
        path: "packages/ui/.keiko/local-sonar-tsconfig-0123456789ab.json",
        config: {
          extends: "../tsconfig.json",
          compilerOptions: { rootDir: ".." },
          include: [],
          files: ["../src/b.tsx", "../types.d.ts"],
        },
      },
    ]);
  });

  it("produces nothing when no changed file belongs to a program", () => {
    expect(
      planChangedTypeScriptPrograms({
        changedPaths: ["docs/readme.md", "scripts/x.mjs"],
        owners,
        checkoutId: "0123456789ab",
      }),
    ).toEqual([]);
  });

  it("rejects a checkout id that could leave the .keiko directory", () => {
    expect(() => generatedTsconfigPath("tsconfig.json", "../../etc")).toThrow(TypeError);
  });
});

describe("nightly TypeScript roots", () => {
  it("partitions every root once and supplies the owner's declarations to each part", () => {
    const roots = Array.from({ length: 4200 }, (_, i) => `src/${String(i)}.ts`);
    const owners = [
      { configPath: "tsconfig.json", rootDir: ".", fileNames: [...roots, "src/env.d.ts"] },
      { configPath: "ui/tsconfig.json", rootDir: "ui", fileNames: ["ui/index.tsx"] },
    ];
    const plans = planFullTypeScriptPrograms(owners);
    const rootPlans = plans.filter((plan) => dirname(plan.path) === ".keiko");
    expect(rootPlans.length).toBeGreaterThan(1);
    expect(new Set(plans.map((plan) => plan.path)).size).toBe(plans.length);
    for (const { config } of rootPlans) {
      expect(config.files).toContain("../src/env.d.ts");
      expect(config.files.length).toBeLessThanOrEqual(2001);
    }
    const files = rootPlans.flatMap(({ config }) =>
      config.files.filter((file) => !file.endsWith(".d.ts")),
    );
    expect(files.sort()).toEqual(roots.map((file) => "../" + file).sort());
    expect(plans.at(-1)).toMatchObject({
      path: "ui/.keiko/sonar-full-3.json",
      config: { extends: "../tsconfig.json", files: ["../index.tsx"] },
    });
  });

  it("keeps declaration-only owners and fails closed on empty ones", () => {
    const owner = { configPath: "types/tsconfig.json", rootDir: "types" };
    expect(
      planFullTypeScriptPrograms([{ ...owner, fileNames: ["types/global.d.ts"] }])[0].config.files,
    ).toEqual(["../global.d.ts"]);
    expect(() => planFullTypeScriptPrograms([{ ...owner, fileNames: [] }])).toThrow("has no roots");
  });

  it("uses the complete plan on dev without any changed-file inclusions", () => {
    const workflow = readFileSync(join(root, ".github/workflows/sonar-dev-analysis.yml"), "utf8");
    expect(workflow).toContain(
      'git show "$GITHUB_SHA:scripts/local-sonar-typescript-programs.mjs"',
    );
    expect(workflow).toContain('node "$RUNNER_TEMP/sonar-programs.mjs" --full');
    expect(workflow).toContain('-Dsonar.typescript.tsconfigPaths="${programs}"');
    expect(workflow).not.toMatch(/-Dsonar\.(?:test\.)?inclusions=/u);
  });
});

describe("generated programs on this repository", () => {
  const checkoutId = "feedfacecafe";
  const changedFile = "tests/e2e/support/dev-server-env.ts";

  it("types a root-owned file without loading the root program", async () => {
    try {
      const paths = await writeChangedTypeScriptPrograms({
        repoRoot: root,
        changedPaths: [changedFile, "AGENTS.md"],
        checkoutId,
      });
      expect(paths).toEqual([generatedTsconfigPath("tsconfig.json", checkoutId)]);
      const generated = parse(paths[0]);
      const owner = parse("tsconfig.json");
      expect(repoRelative(generated.fileNames)).toContain(changedFile);
      expect(generated.fileNames.length).toBeLessThan(10);
      expect(owner.fileNames.length).toBeGreaterThan(1000);
      for (const option of ["strict", "exactOptionalPropertyTypes", "module", "jsx", "types"]) {
        expect(generated.options[option]).toEqual(owner.options[option]);
      }
      expect(generated.options.rootDir).toBe(root);
      const check = spawnSync("git", ["check-ignore", "-q", paths[0]], { cwd: root });
      expect(check.status).toBe(0);
    } finally {
      removeChangedTypeScriptPrograms({ repoRoot: root, checkoutId });
    }
    expect(existsSync(join(root, generatedTsconfigPath("tsconfig.json", checkoutId)))).toBe(false);
  });

  it("reports an invalid inventory instead of guessing", async () => {
    const errors = [];
    const code = await runCli({
      argv: ["--write", checkoutId],
      repoRoot: root,
      stdin: () => '{"not":"an array"}',
      stdout: () => undefined,
      stderr: (text) => errors.push(text),
    });
    expect(code).toBe(1);
    expect(errors.join("\n")).toMatch(/JSON array of strings/u);
  });

  it("writes through the command line, prints the programs and removes them again", async () => {
    const out = [];
    const errors = [];
    const io = {
      repoRoot: root,
      stdout: (text) => out.push(text),
      stderr: (text) => errors.push(text),
    };
    const generated = join(root, generatedTsconfigPath("tsconfig.json", checkoutId));
    try {
      const stdin = () => JSON.stringify([changedFile]);
      expect(await runCli({ ...io, argv: ["--write", checkoutId], stdin })).toBe(0);
      expect(out).toEqual([generatedTsconfigPath("tsconfig.json", checkoutId)]);
      expect(existsSync(generated)).toBe(true);
    } finally {
      expect(await runCli({ ...io, argv: ["--remove", checkoutId], stdin: () => "" })).toBe(0);
    }
    expect(existsSync(generated)).toBe(false);
    expect(await runCli({ ...io, argv: ["--list"], stdin: () => "[]" })).toBe(1);
    expect(errors).toEqual([
      "local-sonar-typescript-programs: FAIL - usage: --write <checkout id> | --remove <id> | --full",
    ]);
  });

  it("is wired into the local runner for the changed-file scope", () => {
    const runner = readFileSync(join(root, "docker/gates/run-sonar.sh"), "utf8");
    expect(runner).toContain('local-sonar-typescript-programs.mjs" --write "${checkout_id}"');
    expect(runner).toContain('--remove "${checkout_id}"');
    expect(runner).toContain('"-Dsonar.typescript.tsconfigPaths=${changed_tsconfigs}"');
  });
});

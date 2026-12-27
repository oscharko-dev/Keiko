// FU-1219-61.4: `--no-save` keeps the manifest and lockfile as they are, but it does not keep the
// installed tree: npm removes what neither of them names. ADR-0043 D22 and
// docs/trust/package-gateways.md state that; this runs the real npm so the statement stays true.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEPENDENCY_INSTALL_ARGS } from "./dependencies.js";

const parents: string[] = [];

afterEach(() => {
  for (const parent of parents.splice(0)) rmSync(parent, { recursive: true, force: true });
});

function npmCli(): string {
  const node = dirname(process.execPath);
  const beside = join(node, "node_modules", "npm", "bin", "npm-cli.js");
  return existsSync(beside)
    ? beside
    : join(node, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
}

function writePackage(folder: string, manifest: Readonly<Record<string, unknown>>): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify(manifest));
}

describe("the governed install on the person's own tree", () => {
  it("removes copied and linked packages the project does not declare", () => {
    const parent = mkdtempSync(join(tmpdir(), "keiko-npm-prune-"));
    parents.push(parent);
    const project = join(parent, "project");
    const manifest = { name: "app", version: "1.0.0", dependencies: { declared: "file:../dep" } };
    writePackage(project, manifest);
    writePackage(join(parent, "dep"), { name: "declared", version: "1.0.0" });
    writePackage(join(parent, "linked"), { name: "linked", version: "1.0.0" });
    writePackage(join(project, "node_modules", "by-hand"), { name: "by-hand", version: "1.0.0" });
    // A junction on Windows, so that no extra right is needed.
    symlinkSync(join(parent, "linked"), join(project, "node_modules", "linked"), "junction");
    const before = readFileSync(join(project, "package.json"), "utf8");

    execFileSync(process.execPath, [npmCli(), ...DEPENDENCY_INSTALL_ARGS, "--offline"], {
      cwd: project,
      windowsHide: true,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: parent,
        USERPROFILE: parent,
        npm_config_cache: join(parent, "cache"),
        npm_config_userconfig: join(parent, "user.npmrc"),
        npm_config_globalconfig: join(parent, "global.npmrc"),
      },
    });

    expect(existsSync(join(project, "node_modules", "declared", "package.json"))).toBe(true);
    expect(existsSync(join(project, "node_modules", "by-hand"))).toBe(false);
    expect(existsSync(join(project, "node_modules", "linked"))).toBe(false);
    // Only the link goes; the folder it pointed at is untouched.
    expect(existsSync(join(parent, "linked", "package.json"))).toBe(true);
    expect(readFileSync(join(project, "package.json"), "utf8")).toBe(before);
    expect(existsSync(join(project, "package-lock.json"))).toBe(false);
  }, 60_000);
});

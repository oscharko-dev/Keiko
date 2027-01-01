import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostCommand } from "../testing/release-lab/windows-command.mjs";
import { expect, it } from "vitest";
import { assertCheckoutBuild, runNpm } from "../testing/release-lab/prepare-artifact.mjs";

it("requires a built CLI and exported UI before packing the checkout", () => {
  const root = mkdtempSync(join(tmpdir(), "checkout-lab-"));
  try {
    expect(() => assertCheckoutBuild(root)).toThrow("npm run build");
    const cli = join(root, "dist", "cli");
    mkdirSync(cli, { recursive: true });
    expect(() => assertCheckoutBuild(root)).toThrow("npm run build");
    writeFileSync(join(cli, "index.js"), "");
    expect(() => assertCheckoutBuild(root)).toThrow("npm run build:ui");
    const html = join(root, "dist", "ui", "static", "index.html");
    mkdirSync(html, { recursive: true });
    expect(() => assertCheckoutBuild(root)).toThrow("npm run build:ui");
    rmSync(html, { recursive: true });
    writeFileSync(html, "<!doctype html>");
    expect(() => assertCheckoutBuild(root)).not.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("disables lifecycle scripts, audit and funding in the npm subprocesses", () => {
  const commands = [];
  const spawn = (command, argv) => {
    expect(command).toBe("npm");
    commands.push(argv);
    return { status: 0, stdout: "tarball" };
  };
  for (const action of ["pack", "install"]) {
    expect(runNpm([action, "a.tgz"], "work", spawn)).toBe("tarball");
    expect(commands.at(-1)).toEqual(
      hostCommand("npm", [action, "a.tgz", "--ignore-scripts", "--no-audit", "--no-fund"]).args,
    );
  }
  expect(() => runNpm(["pack", "a.tgz"], "work", () => ({ status: 1 }))).toThrow("npm pack");
});

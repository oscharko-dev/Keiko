import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { evidenceVersion } from "../../../../scripts/testing/release-lab/qualification/version.mjs";
import {
  installationDigest,
  requireUnchangedInstallations,
} from "../../../../scripts/testing/release-lab/qualification/installed.mjs";

function put(root: string, name: string, value: string): void {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}

it("binds untracked lab code, shared inputs, and emitted JavaScript into the receipt identity", () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-receipt-version-"));
  const catalogue = "tests/e2e/journeys/catalogue.json";
  const lab = "scripts/testing/release-lab/new-case.mjs";
  const binary = "packages/keiko-contracts/dist/check.js";
  try {
    execFileSync("git", ["init", "--quiet", root]);
    put(root, ".gitignore", "dist/\n");
    put(root, catalogue, '{"labVersion":"1"}\r\n');
    put(root, "docs/qa/instruments/manifest.json", "{}\n");
    put(root, binary, "export const pin = 1;\n");
    const version = evidenceVersion(root);
    put(root, catalogue, '{"labVersion":"1"}\n');
    expect(evidenceVersion(root)).toBe(version);
    put(root, lab, "export const check = () => true;\n");
    const wired = evidenceVersion(root);
    expect(wired).not.toBe(version);
    execFileSync("git", ["-C", root, "add", "--", lab]);
    expect(evidenceVersion(root)).toBe(wired);
    put(root, "docs/qa/instruments/manifest.json", '{"changed":true}\n');
    const changed = evidenceVersion(root);
    expect(changed).not.toBe(wired);
    put(root, binary, "export const pin = 2;\n");
    expect(evidenceVersion(root)).not.toBe(changed);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("detects installed dependency changes even when the product and lockfile stay the same", () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-installation-version-"));
  const dependency = "node_modules/example/index.js";
  try {
    put(root, "package.json", '{"private":true}\n');
    put(root, "package-lock.json", "{}\n");
    put(root, "node_modules/@oscharko-dev/keiko/dist/index.js", "export const known = true;");
    put(root, dependency, "export const answer = 1;");
    const binding = {
      artifact: { installDir: root },
      subject: { sha256: installationDigest(root) },
    };
    requireUnchangedInstallations(binding);
    put(root, dependency, "export const answer = 2;");
    expect(() => {
      requireUnchangedInstallations(binding);
    }).toThrow("installation changed during qualification");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("refuses a linked directory in the built code instead of leaving it out", () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-receipt-link-"));
  try {
    execFileSync("git", ["init", "--quiet", root]);
    put(root, ".gitignore", "dist/\nelsewhere/\n");
    put(root, "tests/e2e/journeys/catalogue.json", '{"labVersion":"1"}\n');
    put(root, "packages/keiko-contracts/dist/check.js", "export const pin = 1;\n");
    put(root, "elsewhere/linked.js", "export const pin = 1;\n");
    symlinkSync(
      join(root, "elsewhere"),
      join(root, "packages/keiko-contracts/dist/sub"),
      "junction",
    );
    expect(() => evidenceVersion(root)).toThrow("non-file release lab source");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

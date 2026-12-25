import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { compileUiDependencies } from "../lib/ui-dependency-build.mjs";

describe("the package build before the UI build", () => {
  let root;
  let calls;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ui-dependency-build-"));
    calls = [];
    mkdirSync(join(root, "packages", "keiko-ui"), { recursive: true });
    const dependencies = { "@oscharko-dev/keiko-contracts": "1.0.0", react: "1.0.0" };
    writeFileSync(
      join(root, "packages", "keiko-ui", "package.json"),
      JSON.stringify({ dependencies }),
    );
    mkdirSync(join(root, "packages", "keiko-server", "dist"), { recursive: true });
    vi.spyOn(console, "error").mockReturnValue();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  const output = () => join(root, "packages", "keiko-server", "dist", "index.js");
  const compiler = (writes) => (_node, args) => {
    calls.push(args.slice(2));
    writeFileSync(output(), writes[calls.length - 1] ?? "");
    return { status: 0 };
  };

  it("compiles only the UI's packages when no output is empty", () => {
    compileUiDependencies(root, compiler(["export {};"]));
    expect(calls).toEqual([[join("packages", "keiko-contracts", "tsconfig.json")]]);
  });

  it("builds every package again when an output is empty, also one the UI does not use", () => {
    compileUiDependencies(root, compiler(["", "export {};"]));
    expect(calls.at(-1)).toEqual(["tsconfig.packages.json", "--force"]);
    expect(existsSync(output()) && readFileSync(output(), "utf8")).toBe("export {};");
  });

  it("fails when an output stays empty", () => {
    expect(() => compileUiDependencies(root, compiler([]))).toThrow("empty package outputs");
    expect(calls).toHaveLength(3);
  });
});

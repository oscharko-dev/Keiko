import { describe, expect, it } from "vitest";
import { builtForAnotherSystem } from "./installedPlatform.js";

const named = (...names: readonly string[]): Readonly<Record<string, unknown>> => ({
  optionalDependencies: Object.fromEntries(names.map((name) => [name, "1.0.0"])),
});
const on = (...os: readonly string[]): Readonly<Record<string, unknown>> => ({
  optional: true,
  os,
});
const foreign = (packages: unknown, os = "darwin"): boolean =>
  builtForAnotherSystem({ lockfileVersion: 3, packages }, os);

const LINUX_TREE = {
  "node_modules/esbuild": named("@esbuild/darwin-arm64", "@esbuild/linux-arm64"),
  "node_modules/@esbuild/linux-arm64": on("linux"),
};

describe("the operating system an installed tree was built for", () => {
  it("names a tree foreign on every system but its own", () => {
    expect(foreign(LINUX_TREE, "darwin")).toBe(true);
    expect(foreign(LINUX_TREE, "win32")).toBe(true);
    expect(foreign(LINUX_TREE, "linux")).toBe(false);
  });

  it("does not mistake a required package for a missing optional platform variant", () => {
    const packages = {
      "node_modules/library": named("helper", "optional-addon"),
      "node_modules/helper": { os: ["linux"], optional: false },
    };

    expect(foreign(packages)).toBe(false);
  });

  it("accepts a tree that also holds this system's variant", () => {
    expect(foreign({ ...LINUX_TREE, "node_modules/@esbuild/darwin-arm64": on("darwin") })).toBe(
      false,
    );
  });

  // Vite names only fsevents: a tree that lacks nothing a package names proves nothing.
  it("accepts a foreign package when nothing its parent names is missing", () => {
    const packages = {
      "node_modules/vite": named("fsevents"),
      "node_modules/fsevents": on("darwin"),
    };
    expect(foreign(packages, "linux")).toBe(false);
  });

  it("accepts a tree without optional packages, or with none bound to a system", () => {
    expect(foreign({ "node_modules/esbuild": named("@esbuild/darwin-arm64") })).toBe(false);
    expect(foreign({ "node_modules/a": named("b", "c"), "node_modules/b": {} })).toBe(false);
    expect(foreign({ "node_modules/a": named("b", "c"), "node_modules/b": on("any") })).toBe(false);
    expect(foreign({ "node_modules/a": named("b", "c"), "node_modules/b": on() })).toBe(false);
    expect(foreign({ "node_modules/a": on("linux") })).toBe(false);
  });

  // Rosetta and Windows on Arm run x64 packages, so another CPU proves nothing.
  it("does not judge by the CPU", () => {
    const packages = {
      "node_modules/a": named("a-x64", "a-arm64"),
      "node_modules/a-x64": { ...on("darwin"), cpu: ["x64"] },
    };
    expect(foreign(packages)).toBe(false);
  });

  it.each([
    [["!win32"], "win32", true],
    [["!win32"], "darwin", false],
    [["!win32", "linux"], "darwin", true],
    [["linux", "darwin"], "darwin", false],
    ["linux", "darwin", true],
  ] as const)("reads the os field %j on %s as npm does", (os, host, expected) => {
    const packages = {
      "node_modules/a": named("b", "c"),
      "node_modules/b": { optional: true, os },
    };
    expect(foreign(packages, host)).toBe(expected);
  });

  it("looks a variant up in the nested, the parent's and the root's folder", () => {
    const parent = "node_modules/p/node_modules/esbuild";
    const variant = "node_modules/@esbuild/darwin-arm64";
    const nested = {
      [parent]: LINUX_TREE["node_modules/esbuild"],
      [`${parent}/node_modules/@esbuild/linux-arm64`]: on("linux"),
    };
    expect(foreign(nested)).toBe(true);
    for (const folder of [`${parent}/`, "node_modules/p/", ""])
      expect(foreign({ ...nested, [`${folder}${variant}`]: on("darwin") })).toBe(false);
  });

  it("reads a workspace member's own optional packages", () => {
    const member = { "packages/a": named("x-linux", "x-darwin") };
    expect(foreign({ ...member, "node_modules/x-linux": on("linux") })).toBe(true);
    expect(foreign({ ...member, "packages/a/node_modules/x-darwin": on("darwin") })).toBe(false);
  });

  it("proves nothing from a missing or malformed record", () => {
    expect(builtForAnotherSystem(undefined, "darwin")).toBe(false);
    for (const packages of [undefined, null, [], "x", { "node_modules/a": null }])
      expect(foreign(packages)).toBe(false);
    expect(foreign({ "node_modules/a": { optionalDependencies: ["b"] } })).toBe(false);
  });

  it.each([[[1]], [[1, "linux"]], [["!"]], [["linux darwin"]], [[""]]])(
    "does not infer a foreign platform from malformed os entries %j",
    (os) => {
      expect(
        foreign({ "node_modules/a": named("b", "c"), "node_modules/b": { optional: true, os } }),
      ).toBe(false);
    },
  );
});

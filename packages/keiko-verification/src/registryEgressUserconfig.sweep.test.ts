import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  sweepStaleRegistryEgressUserconfigs,
  writeRegistryEgressUserconfig,
} from "./registryEgressUserconfig.js";

const PROXY = { url: "http://127.0.0.1:4873", credential: "s".repeat(64) };

describe("stale registry user configurations (#4877)", () => {
  const parents: string[] = [];
  afterEach(() => {
    for (const parent of parents.splice(0)) rmSync(parent, { recursive: true, force: true });
  });
  function parent(): string {
    const made = mkdtempSync(join(tmpdir(), "keiko-userconfig-sweep-"));
    parents.push(made);
    return made;
  }

  it("removes a folder a crashed install left behind before it writes a new one", () => {
    const root = parent();
    const stale = join(root, ".keiko-npm-Ab12Cd");
    mkdirSync(stale);
    writeFileSync(join(stale, ".npmrc"), "//registry.example/:_authToken=left-behind\n");
    const userconfig = writeRegistryEgressUserconfig(root, PROXY);
    const left = readdirSync(root).filter((name) => name.startsWith(".keiko-npm-"));
    expect(left).toHaveLength(1);
    expect(join(root, left[0] ?? "")).not.toBe(stale);
    userconfig.remove();
    expect(readdirSync(root)).toEqual([]);
  });

  it("leaves the person's own entries, other names, files and links alone", () => {
    const root = parent();
    mkdirSync(join(root, ".keiko-npm-cache"));
    mkdirSync(join(root, ".keiko-npm-Ab12Cd7"));
    writeFileSync(join(root, ".keiko-npm-Zz99Yy"), "a file, not a folder");
    mkdirSync(join(root, "target"));
    if (process.platform !== "win32")
      symlinkSync(join(root, "target"), join(root, ".keiko-npm-Qq11Ww"));
    expect(sweepStaleRegistryEgressUserconfigs(root)).toBe(0);
    expect(readdirSync(root).length).toBe(process.platform === "win32" ? 4 : 5);
  });

  it("stops the install when a stale folder cannot be removed", () => {
    const root = parent();
    mkdirSync(join(root, ".keiko-npm-Ab12Cd"));
    const refusal = new Error("EPERM");
    expect(() =>
      writeRegistryEgressUserconfig(root, PROXY, {
        removeDirectory: () => {
          throw refusal;
        },
      }),
    ).toThrow(refusal);
    expect(readdirSync(root)).toEqual([".keiko-npm-Ab12Cd"]);
  });
});

import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  sweepStaleRegistryEgressUserconfigs,
  writeRegistryEgressUserconfig,
} from "./registryEgressUserconfig.js";

const PROXY = { url: "http://127.0.0.1:4873", credential: "s".repeat(64) };
const ENDED_PID = 4_000_001;

function leftFolder(root: string, name: string, owner: number | undefined): string {
  const folder = join(root, name);
  mkdirSync(folder);
  const ownerLine = owner === undefined ? "" : `; keiko-owner-pid=${String(owner)}\n`;
  writeFileSync(join(folder, ".npmrc"), `${ownerLine}//registry.example/:_authToken=left-behind\n`);
  return folder;
}

const onlyEnded = (pid: number): boolean => pid !== ENDED_PID;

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

  // FU-1220-08.2: after a cancelled install the folder can be gone already; its removal then threw
  // ENOENT and could replace the install's own outcome.
  it("treats a folder that is already gone as removed", () => {
    const root = parent();
    const userconfig = writeRegistryEgressUserconfig(root, PROXY, { processRuns: onlyEnded });
    rmSync(dirname(userconfig.path), { recursive: true });
    expect(() => {
      userconfig.remove();
    }).not.toThrow();
  });

  it("still refuses to remove a folder that was replaced", () => {
    const root = parent();
    const userconfig = writeRegistryEgressUserconfig(root, PROXY, { processRuns: onlyEnded });
    const folder = dirname(userconfig.path);
    renameSync(folder, `${folder}-moved`);
    mkdirSync(folder);
    expect(() => {
      userconfig.remove();
    }).toThrow("registry-egress-userconfig-folder-replaced");
  });

  it("removes a folder a crashed install left behind before it writes a new one", () => {
    const root = parent();
    const stale = leftFolder(root, ".keiko-npm-Ab12Cd", ENDED_PID);
    const userconfig = writeRegistryEgressUserconfig(root, PROXY, { processRuns: onlyEnded });
    expect(readFileSync(userconfig.path, "utf8")).toMatch(
      new RegExp(`^; keiko-owner-pid=${String(process.pid)}\\n`, "u"),
    );
    const left = readdirSync(root).filter((name) => name.startsWith(".keiko-npm-"));
    expect(left).toHaveLength(1);
    expect(join(root, left[0] ?? "")).not.toBe(stale);
    userconfig.remove();
    expect(readdirSync(root)).toEqual([]);
  });

  // Review round 2: two installs of one root (a workflow verify stage beside an editor run, or a
  // second Keiko process) must never remove each other's live folder.
  it("keeps the folder of an install that still runs, in this or another process", () => {
    const root = parent();
    leftFolder(root, ".keiko-npm-Own111", process.pid);
    leftFolder(root, ".keiko-npm-Oth222", 4_000_002);
    const first = writeRegistryEgressUserconfig(root, PROXY, { processRuns: onlyEnded });
    const second = writeRegistryEgressUserconfig(root, PROXY, { processRuns: onlyEnded });
    expect(readdirSync(root).filter((name) => name.startsWith(".keiko-npm-"))).toHaveLength(4);
    first.remove();
    second.remove();
    expect(readdirSync(root).sort()).toEqual([".keiko-npm-Oth222", ".keiko-npm-Own111"]);
  });

  it("leaves a folder without Keiko's owner line, the person's own, alone", () => {
    const root = parent();
    leftFolder(root, ".keiko-npm-Per333", undefined);
    mkdirSync(join(root, ".keiko-npm-Emp444"));
    expect(sweepStaleRegistryEgressUserconfigs(root, undefined, onlyEnded)).toBe(0);
    expect(readdirSync(root)).toHaveLength(2);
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
    expect(readdirSync(root)).toHaveLength(process.platform === "win32" ? 4 : 5);
  });

  it("stops the install when a stale folder cannot be removed", () => {
    const root = parent();
    leftFolder(root, ".keiko-npm-Ab12Cd", ENDED_PID);
    const refusal = new Error("EPERM");
    expect(() =>
      writeRegistryEgressUserconfig(root, PROXY, {
        processRuns: onlyEnded,
        removeDirectory: () => {
          throw refusal;
        },
      }),
    ).toThrow(refusal);
    expect(readdirSync(root)).toEqual([".keiko-npm-Ab12Cd"]);
  });
});

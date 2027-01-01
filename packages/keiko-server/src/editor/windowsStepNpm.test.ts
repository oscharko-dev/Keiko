// ADR-0043 D21: Keiko's own copy of an installed npm for a confined Windows step.

import { startTempRecovery, sweepNpmCopies } from "@oscharko-dev/keiko-security";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { WindowsStepNpmCopies } from "@oscharko-dev/keiko-contracts";
import { closeFileServerLogSinks, createActivityLogSink } from "../observability/index.js";
import {
  expectActivityLogProof,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../../tests/support/activity-log-proof.js";
import {
  npmSettingsWithoutLogin,
  windowsStepNpmCopies,
  WindowsStepNpmStore,
  type NpmCopyHost,
} from "./windowsStepNpm.js";

type Line = Record<string, unknown>;

interface Machine {
  readonly home: string;
  readonly parent: string;
  readonly lines: Line[];
  readonly store: WindowsStepNpmStore;
  readonly host: NpmCopyHost;
  /** The npm copies of a new verification run. */
  readonly run: (store?: WindowsStepNpmStore) => WindowsStepNpmCopies;
  readonly copy: (run?: WindowsStepNpmCopies) => Promise<string | undefined>;
  readonly write: (path: string, text: string) => void;
}

const NEVER_STOPPED = new AbortController().signal;
const PACKAGE: Readonly<Record<string, string>> = {
  "package.json": '{"name":"npm","version":"11.20.0"}',
  ".npmrc": "",
  "bin/npm-cli.js": "console.log('npm')",
  "bin/npx-cli.js": "console.log('npx')",
  "bin/npm": "#!/bin/sh",
  "bin/npm.cmd": "@ECHO OFF",
  "bin/npx.cmd": "@ECHO OFF",
  "bin/npm.ps1": "#!/usr/bin/env pwsh",
  "lib/cli.js": "module.exports = 1",
  "node_modules/größe/index.js": "module.exports = 2",
};

function temporaryFolder(name: string): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), name)));
  onTestFinished(() => {
    rmSync(folder, { recursive: true, force: true });
  });
  return folder;
}

function machine(overrides: Partial<NpmCopyHost> = {}): Machine {
  const base = temporaryFolder("keiko test Größe ");
  const home = join(base, "Program Files", "nodejs");
  const parent = join(base, "Temp Jörg");
  mkdirSync(parent, { recursive: true });
  const write = (path: string, text: string): void => {
    const target = join(home, "node_modules", "npm", path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  };
  for (const [path, text] of Object.entries(PACKAGE)) write(path, text);
  const lines: Line[] = [];
  const activityLog = { write: (line: Line) => lines.push(line) } as unknown as ServerLogSink;
  let clock = 0;
  const host: NpmCopyHost = {
    parent: () => parent,
    makeDirectory: (prefix) => Promise.resolve(mkdtempSync(prefix)),
    grantable: () => true,
    processId: 4242,
    now: () => (clock += 5),
    ...overrides,
  };
  const store = new WindowsStepNpmStore(host);
  const run: Machine["run"] = (of = store) =>
    windowsStepNpmCopies({ activityLog, correlationId: "run-npm-copy" }, of);
  return {
    home,
    parent,
    lines,
    store,
    host,
    run,
    write,
    copy: (from = run()) => from.copy(home, NEVER_STOPPED),
  };
}

function extra(line: Line | undefined): Line {
  return (line?.extra ?? {}) as Line;
}

function abandonedCopies(pc: Machine): [string, string] {
  vi.stubEnv("TEMP", pc.parent);
  vi.stubEnv("TMPDIR", pc.parent);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  startTempRecovery(pc.home);
  const child = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
     import {startTempRecovery,makeTempDirectory} from "@oscharko-dev/keiko-security";
     startTempRecovery(process.argv[1]);
     const first=makeTempDirectory("keiko-step-npm-99-");
     const second=makeTempDirectory("keiko-step-npm-4242-");
     process.stdout.write(JSON.stringify([first,second]));
   `,
      pc.home,
    ],
    { encoding: "utf8" },
  );
  const copies: unknown = JSON.parse(child);
  if (!Array.isArray(copies) || typeof copies[0] !== "string" || typeof copies[1] !== "string")
    throw new Error("missing copies");
  return [copies[0], copies[1]];
}

function required(directory: string | undefined): string {
  if (directory === undefined) throw new Error("no copy was made");
  return directory;
}

describe("the npm copy of a confined Windows step", () => {
  it("lays npm and its own launchers out as an install folder does, and logs counts only", async () => {
    const pc = machine();
    writeFileSync(join(pc.home, "npm.cmd"), "a Corepack launcher");
    const directory = required(await pc.copy());
    expect(dirname(directory)).toBe(pc.parent);
    expect(readdirSync(directory).sort()).toEqual([
      "node_modules",
      "npm",
      "npm.cmd",
      "npm.ps1",
      "npx.cmd",
    ]);
    expect(readFileSync(join(directory, "npm.cmd"), "utf8")).toBe(PACKAGE["bin/npm.cmd"]);
    for (const [path, text] of Object.entries(PACKAGE)) {
      if (path === ".npmrc") continue;
      expect(readFileSync(join(directory, "node_modules", "npm", path), "utf8")).toBe(text);
    }
    expect(existsSync(join(directory, "node_modules", "npm", ".npmrc"))).toBe(false);
    expect(pc.lines).toHaveLength(1);
    expect(pc.lines[0]).toMatchObject({
      op: "editor.verification.windows-step-npm",
      correlationId: "run-npm-copy",
    });
    expect(extra(pc.lines[0])).toMatchObject({
      outcome: "copied",
      reason: "none",
      refusedFolder: "unknown",
      fileCount: 13,
      omittedSettingCount: 0,
      removedCopyCount: 0,
      durationMs: 5,
    });
    expect(JSON.stringify(pc.lines)).not.toContain("Program Files");
    expect(JSON.stringify(pc.lines)).not.toContain("Jörg");
  });

  it("makes no second copy for the next check, and compares before every step", async () => {
    const pc = machine();
    const first = await pc.copy();
    const second = pc.run();
    expect(await pc.copy(second)).toBe(first);
    expect(await pc.copy(second)).toBe(first);
    expect(pc.lines.map((line) => extra(line).outcome)).toEqual(["copied", "reused", "reused"]);
    expect(readdirSync(pc.parent)).toHaveLength(1);
  });

  it("copies into the person's own temporary folder", async () => {
    const pc = machine();
    vi.stubEnv("TMPDIR", pc.parent);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    // Recovery is process wide: without its own start the test depends on an earlier one's home.
    startTempRecovery(pc.home);
    const directory = required(await pc.copy(pc.run(new WindowsStepNpmStore())));
    expect(dirname(directory)).toBe(pc.parent);
    expect(directory).toContain(`keiko-step-npm-${String(process.pid)}-`);
  });

  it("makes one copy when two checks ask at once", async () => {
    const pc = machine();
    const [left, right] = await Promise.all([pc.copy(), pc.copy()]);
    expect(left).toBe(right);
    expect(readdirSync(pc.parent)).toHaveLength(1);
  });

  it.each([
    [
      "changed",
      (file: string): void => {
        writeFileSync(file, "module.exports = 'other'");
      },
    ],
    [
      "cleaned up",
      (file: string): void => {
        rmSync(file);
      },
    ],
    [
      "extended",
      (file: string): void => {
        writeFileSync(`${file}.extra`, "");
      },
    ],
  ])("replaces a copy that was %s since the last check", async (_label, change) => {
    const pc = machine();
    const first = required(await pc.copy());
    change(join(first, "node_modules", "npm", "lib", "cli.js"));
    const second = required(await pc.copy());
    expect(second).not.toBe(first);
    expect(existsSync(first)).toBe(false);
    expect(readFileSync(join(second, "node_modules", "npm", "lib", "cli.js"), "utf8")).toBe(
      PACKAGE["lib/cli.js"],
    );
  });

  it("copies an updated npm and leaves the earlier copy to the check that may still read it", async () => {
    const pc = machine();
    const first = required(await pc.copy());
    pc.write("lib/cli.js", "module.exports = 'newer'");
    const second = required(await pc.copy());
    expect(readFileSync(join(second, "node_modules", "npm", "lib", "cli.js"), "utf8")).toContain(
      "newer",
    );
    expect(existsSync(first)).toBe(true);
  });

  it("removes what an ended Keiko left, complete or half made, and nothing else", async () => {
    const pc = machine();
    const [first, second] = abandonedCopies(pc);
    const abandoned = ["keiko-step-npm-99-aaaaaa", "keiko-step-npm-4242-bbbbbb"];
    const kept = ["keiko-step-npm-77-cccccc", "keiko-step-npm-99-notes", "keiko-step-node-x"];
    for (const name of [...abandoned, ...kept]) mkdirSync(join(pc.parent, name));
    const directory = required(await pc.copy());
    const left = readdirSync(pc.parent);
    expect(left).toEqual(expect.arrayContaining(kept));
    expect(left).toEqual(expect.arrayContaining(abandoned));
    expect(left).toHaveLength(kept.length + abandoned.length + 1);
    expect([first, second].map((directory) => existsSync(directory))).toEqual([false, false]);
    expect(directory).toContain("keiko-step-npm-4242-");
    expect(extra(pc.lines[0]).removedCopyCount).toBe(2);
  });

  // Root removes a folder whatever its rights are.
  it.skipIf(process.getuid?.() === 0)("counts a folder that cannot be removed now", async () => {
    const pc = machine();
    const [kept, other] = abandonedCopies(pc);
    rmSync(other, { recursive: true });
    mkdirSync(join(kept, "locked"), { recursive: true });
    writeFileSync(join(kept, "locked", "file"), "");
    chmodSync(join(kept, "locked"), 0o500);
    expect(await pc.copy()).toBeDefined();
    expect(extra(pc.lines[0])).toMatchObject({ removedCopyCount: 0, retainedCopyCount: 1 });
    const journal = join(pc.home, ".keiko-temp-owners-v1");
    const held = readdirSync(journal).find((entry) => entry.endsWith(".held"));
    chmodSync(join(held === undefined ? kept : join(journal, held), "locked"), 0o700);
    expect(sweepNpmCopies(pc.parent).removed).toBe(1);
  });

  it("never uses the copy of an earlier process, however complete", async () => {
    const pc = machine();
    const earlier = await pc.copy();
    const next = new WindowsStepNpmStore({ ...pc.host, processId: 4343 });
    expect(await pc.copy(pc.run(next))).not.toBe(earlier);
  });

  it("starts from the copy at once only after it cured two refusals a minute apart", async () => {
    let clock = 0;
    const pc = machine({ now: () => clock });
    const cure = async (refusedAt: number, endedAt: number): Promise<void> => {
      const run = pc.run();
      clock = endedAt;
      await pc.copy(run);
      run.confirmed(pc.home, endedAt - refusedAt);
    };
    await cure(0, 5_000);
    expect(pc.run().required(pc.home)).toBe(false);
    // Met the same passing refusal, however late it ended.
    await cure(59_999, 90_000);
    expect(pc.run().required(pc.home)).toBe(false);
    await cure(60_000, 61_000);
    expect(pc.run().required(pc.home)).toBe(true);
    expect(pc.run().required(`${pc.home}-other`)).toBe(false);
    expect(extra(pc.lines.at(-1))).toMatchObject({
      outcome: "confirmed",
      refusedFolder: "toolchain",
    });
  });

  it("stops waiting on Stop and still finishes the copy for the next check", async () => {
    const pc = machine();
    const stop = new AbortController();
    const run = pc.run();
    const waiting = run.copy(pc.home, stop.signal);
    stop.abort(new Error("stopped by the person"));
    await expect(waiting).rejects.toThrow("stopped by the person");
    await expect(run.copy(pc.home, stop.signal)).rejects.toThrow("stopped by the person");
    expect(await pc.copy(run)).toBeDefined();
    expect(readdirSync(pc.parent)).toHaveLength(1);
  });
});

describe("an npm that cannot be copied", () => {
  async function refusal(pc: Machine): Promise<unknown> {
    expect(await pc.copy()).toBeUndefined();
    // No half copy stays behind.
    expect(readdirSync(pc.parent)).toEqual([]);
    expect(pc.lines[0]).toMatchObject({ level: "warn", errorKind: "unavailable" });
    expect(extra(pc.lines[0]).outcome).toBe("unavailable");
    return extra(pc.lines[0]).reason;
  }

  it("is missing", async () => {
    const pc = machine();
    rmSync(join(pc.home, "node_modules"), { recursive: true });
    expect(await refusal(pc)).toBe("missing");
  });

  it("lies outside the install folder", async () => {
    const pc = machine();
    const outside = temporaryFolder("keiko-other-npm-");
    rmSync(join(pc.home, "node_modules", "npm"), { recursive: true });
    symlinkSync(outside, join(pc.home, "node_modules", "npm"), "junction");
    expect(await refusal(pc)).toBe("outside-install");
  });

  it("holds a link to another folder", async () => {
    const pc = machine();
    const outside = temporaryFolder("keiko-linked-");
    writeFileSync(join(outside, "private.txt"), "not npm");
    symlinkSync(outside, join(pc.home, "node_modules", "npm", "lib", "linked"), "junction");
    expect(await refusal(pc)).toBe("link");
  });

  it("does not hold exactly what was read once it is written", async () => {
    const pc = machine({
      makeDirectory: (prefix) => {
        const folder = mkdtempSync(prefix);
        writeFileSync(join(folder, "another-program.js"), "");
        return Promise.resolve(folder);
      },
    });
    expect(await refusal(pc)).toBe("changed");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "cannot be read",
    async () => {
      const pc = machine();
      const file = join(pc.home, "node_modules", "npm", "lib", "cli.js");
      chmodSync(file, 0);
      expect(await refusal(pc)).toBe("copy-failed");
    },
  );

  it("holds more bytes than any npm", async () => {
    const pc = machine();
    pc.write("lib/huge.bin", "");
    truncateSync(join(pc.home, "node_modules", "npm", "lib", "huge.bin"), 256 * 1024 * 1024 + 1);
    expect(await refusal(pc)).toBe("too-large");
  });

  it("holds more files than any npm", async () => {
    const pc = machine();
    pc.write("many/first", "");
    const many = join(pc.home, "node_modules", "npm", "many");
    for (let index = 0; index < 20_000; index += 1)
      closeSync(openSync(join(many, String(index)), "w"));
    expect(await refusal(pc)).toBe("too-large");
  });

  it("would lie on a network share, which no step can be granted", async () => {
    const pc = machine({ grantable: () => false });
    expect(await refusal(pc)).toBe("folder-unsupported");
    expect(readdirSync(pc.parent)).toEqual([]);
  });

  it("finds no folder to be copied to", async () => {
    const pc = machine({ parent: () => join(tmpdir(), "keiko-missing", "parent") });
    expect(await refusal(pc)).toBe("copy-failed");
  });
});

describe("npm's built-in settings in the copy", () => {
  it("keeps the installer's prefix and the company's registry, proxy and certificate file", () => {
    const text = [
      String.raw`prefix=${"${APPDATA}"}\npm`,
      "registry=https://nexus.example/repository/npm/",
      "@team:registry=https://nexus.example/repository/team/",
      "https-proxy=http://proxy.example:8080",
      String.raw`cafile=C:\company\ca.pem`,
      String.raw`userconfig=C:\company\npmrc`,
      "user-agent=company-build",
      String.raw`cache=C:\Users\person@example.com\npm-cache`,
      "ca[]=company",
      "strict-ssl=true",
      "ignore-scripts=true",
      "",
    ].join("\n");
    expect(npmSettingsWithoutLogin(text.replaceAll("\n", "\r\n"))).toEqual({ text, omitted: 0 });
  });

  it.each([
    "//nexus.example/repository/npm/:_authToken=npm_value",
    "//nexus.example/repository/npm/:_password = dmFsdWU=",
    "//nexus.example/repository/npm/:username=person",
    "_auth=dmFsdWU=",
    "_authToken npm_value",
    "email=person@example.com",
    "registry=https://person:value@nexus.example/repository/npm/",
    "https-proxy=http://person@proxy.example:8080",
    "proxy=person:value@proxy.example:8080",
    "always-auth-token=value",
    String.raw`//nexus.example/:keyfile=C:\person\client.key`,
    "cert[]=-----BEGIN CERTIFICATE-----",
    '"_authToken"=npm_value',
    '"//nexus.example/:_authToken"=npm_value',
    "; _authToken=value",
    "# //nexus.example/:_authToken=value",
    "proxy=http://person:two words@proxy.example:8080",
    "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC==",
    "\uFEFF_auth=dmFsdWU=",
  ])("leaves out a line that holds or leads to a login (%#)", (line) => {
    expect(npmSettingsWithoutLogin(`${line}\nstrict-ssl=true`)).toEqual({
      text: "strict-ssl=true",
      omitted: 1,
    });
  });

  it.each([
    ["registry=https://r.example/ # //r.example/:_authToken=value", "registry=https://r.example/"],
    ["prefix=C:\\x ; _auth=dmFsdWU=", "prefix=C:\\x"],
    ["proxy=http://proxy:8080 ; ask it@corp.example", "proxy=http://proxy:8080"],
    ['prefix="C:\\a;b"', ""],
    ["registry=//person:value@r.example/", ""],
    ["registry=https:/person:value@r.example/", ""],
    ["proxy=http://person:pa#ss@proxy:8080", ""],
    ["https-proxy=person:pa;ss@proxy:8080", ""],
    ["proxy=http://person:pa #ss@proxy:8080", ""],
    ["registry=https://r.example/ ; the team's mirror", "registry=https://r.example/"],
    ['registry="https://r.example:8443/npm/"', 'registry="https://r.example:8443/npm/"'],
    ["registry=${NEXUS}/npm", "registry=${NEXUS}/npm"],
    ["https-proxy=http://[::1]:8080", "https-proxy=http://[::1]:8080"],
    ["noproxy=localhost,.example.com", "noproxy=localhost,.example.com"],
    ["proxy=null", "proxy=null"],
    ["proxy=", "proxy="],
    ["proxy=socks5://proxy:1080", "proxy=socks5://proxy:1080"],
    ["proxy=http://person:1234/xy@proxy:8080", ""],
    ["registry=https://person:pa/ss@r.example/", ""],
    [String.raw`registry=https:\\person:value@r.example`, ""],
    [String.raw`cache=//share/person@r.example`, ""],
    [
      String.raw`cache=\\server\share\person@example.com`,
      String.raw`cache=\\server\share\person@example.com`,
    ],
    ["cache=C:/Users/person@example.com", "cache=C:/Users/person@example.com"],
    ["scope=@team", "scope=@team"],
    [`registry=${" ".repeat(50_000)}x !`, ""],
    ["registry=https://größe.example/npm/team/", "registry=https://größe.example/npm/team/"],
  ])("carries no comment behind a value over (%#)", (line, kept) => {
    expect(npmSettingsWithoutLogin(line).text).toBe(kept);
  });

  it("leaves out everything from the first section on", () => {
    expect(npmSettingsWithoutLogin("strict-ssl=true\n[other]\nprefix=x")).toEqual({
      text: "strict-ssl=true",
      omitted: 2,
    });
  });

  it("takes no earlier version of the settings file along", async () => {
    const pc = machine();
    pc.write("npmrc.bak", "_auth=dmFsdWU=");
    pc.write(".npmrc.old", "_auth=dmFsdWU=");
    pc.write("node_modules/inner/.npmrc", "_auth=dmFsdWU=");
    pc.write("node_modules/inner/index.js", "");
    const directory = required(await pc.copy());
    const npm = join(directory, "node_modules", "npm");
    expect(readdirSync(npm).join()).not.toContain("npmrc");
    expect(readdirSync(join(npm, "node_modules", "inner"))).toEqual(["index.js"]);
  });

  it.each(["npmrc", "NpmRC"])("writes only the remaining settings of %s", async (file) => {
    const pc = machine();
    pc.write(file, "_auth=dmFsdWU=\nstrict-ssl=true\n");
    const directory = required(await pc.copy());
    const settings = readFileSync(join(directory, "node_modules", "npm", file), "utf8");
    expect(settings).toBe("strict-ssl=true\n");
    expect(extra(pc.lines[0]).omittedSettingCount).toBe(1);
    expect(await pc.copy()).toBe(directory);
  });
});

// The npm beside a Linux or macOS Node.js; the Windows gate runs the installed one.
const INSTALLED = join(dirname(realpathSync(process.execPath)), "..", "lib");
const INSTALLED_CLI = join(INSTALLED, "node_modules", "npm", "bin", "npm-cli.js");

describe("the npm this machine runs, from its copy", () => {
  it.skipIf(!existsSync(INSTALLED_CLI))(
    "answers with the same version and the same settings",
    async () => {
      const pc = machine();
      const directory = required(await pc.run().copy(realpathSync(INSTALLED), NEVER_STOPPED));
      const ask = (cli: string, ...args: string[]): string =>
        execFileSync(process.execPath, [cli, ...args], {
          cwd: pc.parent,
          encoding: "utf8",
          env: { HOME: pc.parent, PATH: "", npm_config_registry: "https://nexus.example/npm/" },
        });
      const copied = join(directory, "node_modules", "npm", "bin", "npm-cli.js");
      expect(ask(copied, "--version")).toBe(ask(INSTALLED_CLI, "--version"));
      for (const name of ["registry", "prefix", "globalconfig", "userconfig"]) {
        expect(ask(copied, "config", "get", name)).toBe(ask(INSTALLED_CLI, "config", "get", name));
      }
    },
  );
});

describe("the npm copy's Activity Log line", () => {
  it("is persisted with counts and closed values", async () => {
    const pc = machine();
    const state = temporaryFolder("keiko-npm-log-");
    const run = windowsStepNpmCopies(
      {
        activityLog: createActivityLogSink(state),
        correlationId: "npm-copy-proof",
      },
      pc.store,
    );
    await run.copy(pc.home, NEVER_STOPPED);
    run.confirmed(pc.home, 0);
    closeFileServerLogSinks();
    const lines = persistedActivityLogLines(
      readPersistedActivityLog(state),
      "editor.verification.windows-step-npm",
    ).map((line) =>
      expectActivityLogProof("editor.verification.windows-step-npm.emitted-line", line),
    );
    expect(lines.map((line) => line.outcome)).toEqual(["copied", "confirmed"]);
  });
});

import { existsSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { CommandResult } from "@oscharko-dev/keiko-tools";
import type { PackageInstallation } from "./update-package-layout.js";
import { packageInstallationAt } from "./update-package-layout.js";
import {
  createNpmRunner,
  npmFailureOf,
  packageNpmEnvironment,
  referencedNpmEnvironment,
} from "./update-package-npm.js";

function installationAt(root: string, platform: NodeJS.Platform): PackageInstallation {
  const installation = packageInstallationAt(root, platform);
  if (installation === undefined) throw new Error("test installation is not covered");
  return installation;
}

const result = (stderr: string, stdout = ""): CommandResult => ({
  command: "npm",
  args: [],
  exitCode: 1,
  signal: null,
  stdout,
  stderr,
  durationMs: 1,
  timedOut: false,
  truncated: false,
});

describe("npmFailureOf", () => {
  it.each([
    ["E401", "sign-in"],
    ["E403", "sign-in"],
    ["ENEEDAUTH", "sign-in"],
    ["E404", "not-found"],
    ["ETARGET", "not-found"],
    ["EINTEGRITY", "checksum"],
    ["ENOSPC", "disk-full"],
    ["EACCES", "permission"],
    ["E503", "network"],
    ["E407", "network"],
    ["ECONNREFUSED", "network"],
    ["ENOTFOUND", "network"],
    ["SELF_SIGNED_CERT_IN_CHAIN", "network"],
    ["ELIFECYCLE", "other"],
  ])("reads %s as %s", (code, expected) => {
    expect(npmFailureOf(result(`npm warn x\nnpm error code ${code}\nnpm error y`))).toBe(expected);
    expect(npmFailureOf(result(`npm ERR! code ${code}\n`))).toBe(expected);
  });

  it("claims nothing when npm named no code", () => {
    expect(npmFailureOf(result("the text mentions code E401 somewhere"))).toBe("other");
  });
});

describe("referencedNpmEnvironment", () => {
  it("passes on exactly the values the configuration names", () => {
    const env = { CORP_TOKEN: "one", SPARE: "two", OTHER: "three" };
    const text = "//r.example.test/:_authToken=${CORP_TOKEN}\nx=${SPARE?}\ny=${ABSENT}";
    expect(referencedNpmEnvironment(env, [text, undefined])).toEqual({
      CORP_TOKEN: "one",
      SPARE: "two",
    });
  });

  it("never passes on a value that changes how the process itself runs", () => {
    const names = ["NODE_OPTIONS", "node_path", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "Path"];
    const env = Object.fromEntries(names.map((name) => [name, "x"]));
    const text = names.map((name) => `a=\${${name}}`).join("\n");
    expect(referencedNpmEnvironment(env, [text])).toEqual({});
  });
});

describe("packageNpmEnvironment", () => {
  // Measured on Windows: without a named prefix npm took its default `${APPDATA}\npm` literally,
  // installed into a folder of that name and Keiko reported success.
  it("names the prefix of the running installation on Windows, with and without APPDATA", () => {
    const root = String.raw`C:\Users\sample\AppData\Roaming\npm\node_modules\@oscharko-dev\keiko`;
    const installation = installationAt(root, "win32");
    for (const env of [{}, { APPDATA: String.raw`C:\Users\sample\AppData\Roaming` }]) {
      const environment = packageNpmEnvironment(installation, env, undefined, {
        platform: "win32",
        realHome: String.raw`C:\Users\sample`,
        execPath: String.raw`C:\Program Files\nodejs\node.exe`,
        read: () => undefined,
      });
      expect(environment).toMatchObject({
        npm_config_prefix: String.raw`C:\Users\sample\AppData\Roaming\npm`,
        npm_config_globalconfig: String.raw`C:\Users\sample\AppData\Roaming\npm\etc\npmrc`,
      });
      expect(Object.values(environment).join("\n")).not.toContain("${");
    }
  });

  it("keeps the person's own global configuration and passes on what it references", () => {
    const installation = installationAt("/opt/n/lib/node_modules/@oscharko-dev/keiko", "linux");
    const env = { npm_config_globalconfig: "/corp/npmrc", CORP_TOKEN: "one" };
    const environment = packageNpmEnvironment(installation, env, undefined, {
      platform: "linux",
      realHome: "/home/sample",
      execPath: "/opt/n/bin/node",
      read: (path) => (path === "/corp/npmrc" ? "_authToken=${CORP_TOKEN}" : undefined),
    });
    expect(environment).toMatchObject({
      npm_config_globalconfig: "/corp/npmrc",
      npm_config_prefix: "/opt/n",
      npm_config_cache: "/opt/n/lib/node_modules/.keiko-update/cache",
      CORP_TOKEN: "one",
    });
  });
});

describe("createNpmRunner", () => {
  it("runs npm in an empty folder of its own and removes that folder, also after a failure", async () => {
    const folders: string[] = [];
    let fail = false;
    const run = createNpmRunner({
      env: {},
      runCommandImpl: (_input, deps) => {
        folders.push(deps.workspace.root);
        expect(readdirSync(deps.workspace.root)).toEqual([]);
        expect(deps.policy.pinnedEnv).toMatchObject({ npm_config_prefix: "/opt/n" });
        return fail ? Promise.reject(new Error("no npm")) : Promise.resolve(result(""));
      },
    });
    const input = {
      args: ["pack"],
      environment: { npm_config_prefix: "/opt/n" },
      timeoutMs: 1,
      signal: new AbortController().signal,
    };
    await run(input);
    fail = true;
    await expect(run(input)).rejects.toThrow("no npm");
    expect(new Set(folders).size).toBe(2);
    expect(folders.some((folder) => existsSync(folder))).toBe(false);
  });
});

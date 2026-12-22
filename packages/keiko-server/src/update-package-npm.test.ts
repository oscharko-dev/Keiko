import { existsSync, readdirSync } from "node:fs";
import { posix, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import type { CommandResult } from "@oscharko-dev/keiko-tools";
import { checkProperty, type Random } from "../../../tests/support/property-testing.js";
import type { PackageInstallation } from "./update-package-layout.js";
import { packageInstallationAt } from "./update-package-layout.js";
import {
  createNpmRunner,
  homeCertificateFiles,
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
    ["EPERM", "permission"],
    ["EROFS", "permission"],
    ["EAI_AGAIN", "network"],
    ["ETIMEDOUT", "network"],
    ["ERR_SOCKET_TIMEOUT", "network"],
    ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "network"],
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "network"],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "network"],
    ["ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE", "network"],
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

  it("reads the code from the output when the error stream has none", () => {
    expect(npmFailureOf(result("npm warn x", "npm error code E404\n"))).toBe("not-found");
  });

  it("never takes text around the code line for the reason", async () => {
    const noise = (random: Random): string =>
      Array.from({ length: random.integer(0, 4) }, () =>
        random.pick([
          "npm error 403 Forbidden",
          "npm warn code E404",
          " npm error code E401",
          "npm error codeE401",
          "npm error code",
          "code ENOSPC",
          "",
        ]),
      ).join(random.pick(["\n", "\r\n"]));
    await checkProperty({
      name: "npm failure code",
      generate: (random) => ({
        before: noise(random),
        after: noise(random),
        named: random.chance(0.5),
      }),
      property: ({ before, after, named }) => {
        const text = [before, ...(named ? ["npm error code EINTEGRITY"] : []), after].join("\n");
        expect(npmFailureOf(result(text))).toBe(named ? "checksum" : "other");
      },
    });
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
    const names = [
      "NODE_OPTIONS",
      "node_path",
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "Path",
      "HOME",
      "SHELL",
      "ComSpec",
    ];
    const env = Object.fromEntries(names.map((name) => [name, "x"]));
    const text = names.map((name) => `a=\${${name}}`).join("\n");
    expect(referencedNpmEnvironment(env, [text])).toEqual({});
  });
});

describe("referencedNpmEnvironment, for any configuration", () => {
  it("answers only with names the text refers to and never with a process control", async () => {
    const names = ["CORP_TOKEN", "NODE_AUTH_TOKEN", "NODE_OPTIONS", "LD_PRELOAD", "PATH", "ABSENT"];
    const env = Object.fromEntries(names.slice(0, 5).map((name) => [name, `value of ${name}`]));
    await checkProperty({
      name: "referenced npm environment",
      generate: (random) =>
        Array.from({ length: random.integer(0, 6) }, () => ({
          name: random.pick(names),
          around: random.pick([
            ["${", "}"],
            ["${", "?}"],
            ["$", ""],
            ["{", "}"],
            ["${", ""],
          ] as const),
        })),
      property: (parts) => {
        const text = parts
          .map(({ name, around }) => `k=${around[0]}${name}${around[1]}`)
          .join("\n");
        const expected = new Set(
          parts
            .filter(({ around }) => around[0] === "${" && around[1] !== "")
            .map(({ name }) => name)
            .filter((name) => name === "CORP_TOKEN" || name === "NODE_AUTH_TOKEN"),
        );
        const found = referencedNpmEnvironment(env, [text]);
        expect(new Set(Object.keys(found))).toEqual(expected);
        for (const [name, value] of Object.entries(found)) expect(value).toBe(env[name]);
      },
    });
  });
});

describe("homeCertificateFiles", () => {
  it("resolves the certificate files below the person's own home folder", () => {
    const text = [
      "cafile=~/corp/ca.pem",
      '//r.example.test/:certfile = "${HOME}/corp/me.crt"',
      "//r.example.test/:keyfile=${USERPROFILE}/corp/me.key",
      "; cafile=~/commented.pem",
      "prefix=~/npm",
    ].join("\r\n");
    expect(homeCertificateFiles("/home/sample", posix, [text, undefined])).toEqual({
      npm_config_cafile: "/home/sample/corp/ca.pem",
      "npm_config_//r.example.test/:certfile": "/home/sample/corp/me.crt",
      "npm_config_//r.example.test/:keyfile": "/home/sample/corp/me.key",
    });
    const windows = homeCertificateFiles(String.raw`C:\Users\sample`, win32, [
      String.raw`cafile=~\corp\ca.pem`,
    ]);
    expect(windows).toEqual({ npm_config_cafile: String.raw`C:\Users\sample\corp\ca.pem` });
  });

  it("leaves a file named in full to npm", () => {
    expect(homeCertificateFiles("/home/sample", posix, ["cafile=/etc/corp/ca.pem"])).toEqual({});
    // The later text wins, so a home-relative one of the installation does not come back.
    const both = ["cafile=~/shared.pem", "cafile=/etc/mine.pem"];
    expect(homeCertificateFiles("/home/sample", posix, both)).toEqual({});
    expect(homeCertificateFiles("/home/sample", posix, [...both].reverse())).toEqual({
      npm_config_cafile: "/home/sample/shared.pem",
    });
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

describe("packageNpmEnvironment behind a company gateway", () => {
  const environment = (
    env: Readonly<Record<string, string>>,
    files: Readonly<Record<string, string>>,
    egress?: Parameters<typeof packageNpmEnvironment>[2],
  ): Readonly<Record<string, string>> =>
    packageNpmEnvironment(
      installationAt("/opt/n/lib/node_modules/@oscharko-dev/keiko", "linux"),
      env,
      egress,
      {
        platform: "linux",
        realHome: "/home/sample",
        execPath: "/opt/n/bin/node",
        read: (path) => files[path],
      },
    );

  it("hands npm the proxy and the certificate authority Keiko itself uses", () => {
    const merged = environment(
      {},
      {},
      {
        httpsProxy: "http://proxy.example.test:3128",
        noProxy: ["r.example.test", ".corp"],
        caBundlePath: "/etc/corp/ca.pem",
      },
    );
    expect(merged).toMatchObject({
      npm_config_https_proxy: "http://proxy.example.test:3128",
      npm_config_noproxy: "r.example.test,.corp",
      NODE_EXTRA_CA_CERTS: "/etc/corp/ca.pem",
    });
  });

  it("lets the person's own certificate setting win over the installation's", () => {
    const merged = environment(
      {},
      {
        "/home/sample/.npmrc": "cafile=~/mine.pem",
        "/opt/n/etc/npmrc": "cafile=~/shared.pem",
      },
    );
    expect(merged.npm_config_cafile).toBe("/home/sample/mine.pem");
  });

  it("keeps npm's output readable and quiet whatever the person configured", () => {
    expect(environment({ npm_config_loglevel: "silent" }, {})).toMatchObject({
      npm_config_loglevel: "notice",
      npm_config_color: "false",
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_update_notifier: "false",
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

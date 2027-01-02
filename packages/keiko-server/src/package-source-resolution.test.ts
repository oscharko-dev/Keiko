import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, win32 } from "node:path";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import type { DependencyRegistryResolution } from "@oscharko-dev/keiko-verification";
import {
  registryAuthorization,
  registryEgress,
  updateCommandEnvironment,
  updateEgress,
  updateNpmPackageSource,
  verifierDependencyRegistry,
  NpmUpdateAuthDeniedError,
  type UpdatePackageSourceOptions,
} from "./package-source-resolution.js";
import { npmExtraCaFile } from "./npm-extra-ca.js";
import { verifierPythonSource } from "./package-source-resolution.js";
import { REFUSED_PACKAGE_SOURCE_FILE } from "./repository-relay/packageSourceFiles.js";

const TOKEN = ["tok", "0123456789"].join("-");
const NEXUS = "https://nexus.example.test/repository/npm-group/";

function reader(files: Record<string, string>): (path: string) => string | undefined {
  return (path) => files[path];
}
const LOCATION = {
  realHome: "/home/p",
  platform: "linux",
  execPath: "/opt/node/bin/node",
  read: reader({}),
} as const;

it("returns the verifier's registry decision contract", () => {
  expectTypeOf(verifierDependencyRegistry).returns.toEqualTypeOf<
    DependencyRegistryResolution | undefined
  >();
});

describe("updateEgress (#4877)", () => {
  it("pins a proxied host to its vetted address unless the administrator acknowledged the proxy", () => {
    expect(updateEgress(undefined)).toEqual({ pinProxiedConnectTarget: true });
    expect(updateEgress({ httpsProxy: "http://proxy.example.test:3128" })).toMatchObject({
      httpsProxy: "http://proxy.example.test:3128",
      pinProxiedConnectTarget: true,
    });
    expect(
      updateEgress({
        httpsProxy: "http://proxy.example.test:3128",
        acknowledgeProxiedHostnamePolicy: true,
      }),
    ).toMatchObject({ pinProxiedConnectTarget: false });
  });

  it("admits a configured gateway's private address, never for the public registry", () => {
    expect(
      registryEgress(undefined, { status: "configured", registryUrl: NEXUS, via: "registry" }),
    ).toMatchObject({ allowPrivateNetwork: true });
    expect(
      registryEgress(undefined, { status: "default", registryUrl: "https://registry.npmjs.org/" }),
    ).not.toHaveProperty("allowPrivateNetwork");
  });
});

describe("registryAuthorization (#4877)", () => {
  it("sends a bearer token or a basic login, and nothing for an anonymous registry", () => {
    expect(registryAuthorization(undefined)).toEqual({});
    expect(registryAuthorization({ kind: "bearer", token: TOKEN })).toEqual({
      Authorization: `Bearer ${TOKEN}`,
    });
    expect(registryAuthorization({ kind: "basic", username: "u", password: TOKEN })).toEqual({
      Authorization: `Basic ${Buffer.from(`u:${TOKEN}`).toString("base64")}`,
    });
  });
});

describe("Windows npm configuration lookup (#4877)", () => {
  const profile = String.raw`\\profiles\staff\p\Roaming`;
  const global = String.raw`\\profiles\staff\p\Roaming\npm\etc\npmrc`;
  const user = String.raw`C:\Users\p\.npmrc`;
  const windows = {
    platform: "win32",
    realHome: "C:/Users/p",
    execPath: "C:/Node/node.exe",
  } as const;

  it("uses one redirected global file for verification, update checks and the private install", () => {
    const env = { APPDATA: profile };
    const options = {
      ...windows,
      read: reader({
        [global]: `registry=${NEXUS}\ncafile=C:/certs/corp.pem`,
        [user]: "@oscharko-dev:registry=https://packages.example.test/",
        [String.raw`C:\Node\etc\npmrc`]: "registry=https://other.example.test/",
      }),
    };
    const authority = resolve("C:/certs/corp.pem");
    expect(verifierDependencyRegistry(env, undefined, options)).toEqual({
      url: NEXUS,
      extraCaFile: authority,
      scopes: expect.any(Array) as unknown,
    });
    expect(updateNpmPackageSource(env, options)).toMatchObject({
      status: "configured",
      registryUrl: "https://packages.example.test/",
      via: "scoped",
    });
    expect(updateCommandEnvironment(env, undefined, options)).toEqual({
      npm_config_userconfig: user,
      npm_config_globalconfig: global,
      NODE_USE_SYSTEM_CA: "1",
      NODE_EXTRA_CA_CERTS: authority,
      npm_config_cafile: "null",
    });
  });

  it.each([
    { settings: "prefix=E:/custom", overrides: {}, path: String.raw`E:\custom\etc\npmrc` },
    {
      settings: 'globalconfig="${APPDATA}/site/npmrc "',
      overrides: { APPDATA: "D:/p" },
      path: String.raw`D:\p\site\npmrc`,
    },
    {
      settings: "prefix='  ${APPDATA}/company-tools '",
      overrides: { APPDATA: "D:/p" },
      path: String.raw`D:\p\company-tools\etc\npmrc`,
    },
    {
      settings: 'globalconfig="E:\\\\corp\\\\npmrc"',
      overrides: {},
      path: String.raw`E:\corp\npmrc`,
    },
    {
      settings: "prefix=${APPDATA}/tools # company",
      overrides: { APPDATA: "D:/Roaming" },
      path: String.raw`D:\Roaming\tools\etc\npmrc`,
    },
    {
      settings: "globalconfig=${APPDATA}/corp/npmrc ; local",
      overrides: { APPDATA: "E:/corp" },
      path: String.raw`E:\corp\corp\npmrc`,
    },
    {
      settings: "globalconfig=E:/config/a\\#b\\;c # site",
      overrides: {},
      path: String.raw`E:\config\a#b;c`,
    },
    {
      settings: 'prefix="E:/tools #1;2"',
      overrides: {},
      path: String.raw`E:\tools #1;2\etc\npmrc`,
    },
    {
      settings: 'prefix="${APPDATA}/company npm"',
      overrides: {},
      path: String.raw`\\profiles\staff\p\Roaming\company npm\etc\npmrc`,
    },
    {
      settings: "prefix=${appdata}/tools",
      overrides: { APPDATA: "D:/Roaming" },
      path: String.raw`D:\Roaming\tools\etc\npmrc`,
    },
    {
      settings: "prefix=${MISSING}/npm",
      overrides: { NPM_CONFIG_PREFIX: "E:/tools" },
      path: String.raw`E:\tools\etc\npmrc`,
    },
    {
      settings: "globalconfig=${APPDATA}/shared/npmrc",
      overrides: { APPDATA: "E:/corp" },
      path: String.raw`E:\corp\shared\npmrc`,
    },
    {
      settings: "prefix=E:/custom",
      overrides: { NPM_CONFIG_PREFIX: "F:/tools" },
      path: String.raw`F:\tools\etc\npmrc`,
    },
    {
      settings: "globalconfig=E:/etc/site",
      overrides: { npm_config_prefix: "F:/tools" },
      path: String.raw`E:\etc\site`,
    },
    {
      settings: "globalconfig=E:/etc/site",
      overrides: { NPM_CONFIG_GLOBALCONFIG: "F:/corp" },
      path: String.raw`F:\corp`,
    },
  ])("pins $path from the effective npm settings", ({ settings, overrides, path }) => {
    const reads: string[] = [];
    const env = { APPDATA: profile, ...overrides };
    const files = reader({ [user]: settings, [path]: `registry=${NEXUS}` });
    const options = {
      ...windows,
      read(file: string): string | undefined {
        reads.push(file);
        return files(file);
      },
    };
    expect(updateCommandEnvironment(env, undefined, options).npm_config_globalconfig).toBe(path);
    expect(reads).toEqual([user, path]);
    expect(updateNpmPackageSource(env, options)).toMatchObject({ registryUrl: NEXUS });
    expect(verifierDependencyRegistry(env, undefined, options)).toEqual({ url: NEXUS });
  });

  it.each([
    "profile",
    "${USERPROFILE}/Roaming",
    "D:roaming",
    String.raw`\roaming`,
    String.raw`\\profiles`,
    String.raw`\\?\C:\profile`,
  ])("refuses an ambiguous roaming folder %s without guessing another registry", (APPDATA) => {
    const env = { APPDATA, USERPROFILE: "D:/p" };
    const options = { ...windows, read: reader({}) };
    expect(updateNpmPackageSource(env, options).status).toBe("refused");
    expect(verifierDependencyRegistry(env, undefined, options)).toBe("unusable");
    expect(() => updateCommandEnvironment(env, undefined, options)).toThrow();
  });

  it.each([
    "prefix=${USERPROFILE}/tools",
    "globalconfig=E:/configs/\\${APPDATA}/npmrc",
    "prefix=${APPDATA}/${UNSET}/../tools",
    "prefix=${APPDATA}/${UNSET}/../../tools",
    "prefix=${LOCALAPPDATA}/tools",
    "prefix=${OTHER_DIRECTORY}/tools",
    'prefix="D:\\corp\\tools"',
    'prefix="D:/config/"foo""',
  ])("rejects unresolved or escaped references before normalization (%s)", (settings) => {
    const env = {
      APPDATA: "D:/Roaming",
      LOCALAPPDATA: "${APPDATA}/Local",
      OTHER_DIRECTORY: "D:/private",
    };
    const options = { ...windows, read: reader({ [user]: settings }) };
    expect(updateNpmPackageSource(env, options).status).toBe("refused");
    expect(verifierDependencyRegistry(env, undefined, options)).toBe("unusable");
    expect(() => updateCommandEnvironment(env, undefined, options)).toThrow();
  });

  it.each(["prefix=./project", "globalconfig=${HOME}/npmrc"])(
    "refuses an unresolved path in the operator file (%s)",
    (settings) => {
      const env = { APPDATA: profile };
      const options = { ...windows, read: reader({ [user]: settings }) };
      expect(updateNpmPackageSource(env, options).status).toBe("refused");
      expect(verifierDependencyRegistry(env, undefined, options)).toBe("unusable");
      expect(() => updateCommandEnvironment(env, undefined, options)).toThrow();
    },
  );

  it("stops every caller when the redirected file is unreadable", () => {
    const env = { APPDATA: profile };
    const options = {
      ...windows,
      read: (path: string): typeof REFUSED_PACKAGE_SOURCE_FILE | undefined =>
        path === global ? REFUSED_PACKAGE_SOURCE_FILE : undefined,
    };
    expect(updateNpmPackageSource(env, options).status).toBe("refused");
    expect(verifierDependencyRegistry(env, undefined, options)).toBe("unusable");
    expect(() => updateCommandEnvironment(env, undefined, options)).toThrow();
  });
});

describe("updateCommandEnvironment (#4877)", () => {
  it.each([
    ["_authToken=${NPM_TOKEN}", TOKEN],
    ["_auth=${NPM_TOKEN}", Buffer.from(`user:${TOKEN}`).toString("base64")],
    ["_password=${NPM_TOKEN}", Buffer.from(TOKEN).toString("base64")],
  ])("stops before launching npm with an unresolved %s", (auth, value) => {
    const env = { NPM_TOKEN: value };
    const options = {
      ...LOCATION,
      read: reader({
        "/home/p/.npmrc": [
          `registry=${NEXUS}`,
          "//nexus.example.test/repository/:username=user",
          `//nexus.example.test/repository/:${auth}`,
        ].join("\n"),
      }),
    };
    expect(updateNpmPackageSource(env, options).status).toBe("configured");
    expect(() => updateCommandEnvironment(env, undefined, options)).toThrow(/terminal/u);
  });

  it("uses the nearest literal credential without forwarding variables from other scopes", () => {
    const env = { NPM_TOKEN: TOKEN, OTHER: TOKEN };
    const options = {
      ...LOCATION,
      read: reader({
        "/home/p/.npmrc": [
          `@oscharko-dev:registry=${NEXUS}`,
          "//nexus.example.test/:_authToken=${NPM_TOKEN}",
          `//nexus.example.test/repository/npm-group/:_authToken=${TOKEN}`,
          "//unrelated.example.test/:_authToken=${OTHER}",
        ].join("\n"),
      }),
    };
    expect(updateCommandEnvironment(env, undefined, options)).toEqual({
      npm_config_userconfig: "/home/p/.npmrc",
      npm_config_globalconfig: "/opt/node/etc/npmrc",
      NODE_USE_SYSTEM_CA: "1",
    });
  });

  it.each([
    { NPM_CONFIG_GLOBALCONFIG: "D:/Keiko Home/cfg/admin/npmrc" },
    { NPM_CONFIG_PREFIX: "D:/Keiko Home/cfg/tools" },
  ])("pins the Windows configuration used for preflight across a drive change (%j)", (settings) => {
    const env = { NPM_CONFIG_USERCONFIG: "D:/Keiko Home/cfg/user/npmrc", ...settings };
    const user = String.raw`D:\Keiko Home\cfg\user\npmrc`;
    const global =
      "NPM_CONFIG_PREFIX" in settings
        ? String.raw`D:\Keiko Home\cfg\tools\etc\npmrc`
        : String.raw`D:\Keiko Home\cfg\admin\npmrc`;
    const options = {
      realHome: String.raw`C:\Users\Alice`,
      platform: "win32",
      execPath: String.raw`C:\Node\node.exe`,
      read: reader({ [global]: `registry=${NEXUS}` }),
    } as const;
    const pinned = updateCommandEnvironment(env, undefined, options);
    const privateCwd = String.raw`C:\Temp\keiko-update`;
    expect(win32.resolve(privateCwd, pinned.npm_config_userconfig ?? "")).toBe(user);
    expect(win32.resolve(privateCwd, pinned.npm_config_globalconfig ?? "")).toBe(global);
    expect(updateNpmPackageSource(env, options)).toMatchObject({
      status: "configured",
      registryUrl: NEXUS,
    });
  });

  it.each([
    { NPM_CONFIG_GLOBALCONFIG: "cfg/admin/npmrc" },
    { NPM_CONFIG_PREFIX: "cfg/tools" },
    { NPM_CONFIG_USERCONFIG: "./.npmrc" },
    { NPM_CONFIG_USERCONFIG: "../workspace/.npmrc" },
  ])("rejects a project-relative npm source on both platforms (%j)", (env) => {
    for (const options of [
      LOCATION,
      {
        realHome: "C:/Users/Alice",
        platform: "win32",
        execPath: "C:/Node/node.exe",
        read: reader({}),
      },
    ] as const) {
      expect(updateNpmPackageSource(env, options).status).toBe("refused");
      expect(verifierDependencyRegistry(env, undefined, options)).toBe("unusable");
      expect(() => updateCommandEnvironment(env, undefined, options)).toThrow();
    }
  });

  it.each(["/cfg/user", "\\cfg\\user"])("rejects a drive-implicit Windows source %s", (path) => {
    const env = { NPM_CONFIG_USERCONFIG: path };
    const options = {
      ...LOCATION,
      platform: "win32",
      realHome: "C:/Users/p",
      execPath: "C:/Node/node.exe",
    } as const;
    expect(updateNpmPackageSource(env, options).status).toBe("refused");
    expect(() => updateCommandEnvironment(env, undefined, options)).toThrow();
  });

  it("reads the user's settings behind a global file of the greatest size", () => {
    const global = "registry=https://old.example.test/";
    const options = (user: string): UpdatePackageSourceOptions => ({
      ...LOCATION,
      read: reader({
        "/opt/node/etc/npmrc": global + "\n#" + "x".repeat(256 * 1024 - global.length - 4),
        "/home/p/.npmrc": user,
      }),
    });
    expect(updateNpmPackageSource({}, options("registry=" + NEXUS))).toMatchObject({
      status: "configured",
      registryUrl: NEXUS,
    });
    const login = options("//old.example.test/:_authToken=" + TOKEN);
    expect(updateNpmPackageSource({}, login)).toMatchObject({
      registryUrl: "https://old.example.test/",
      credential: { kind: "bearer", token: TOKEN },
    });
    expect(verifierDependencyRegistry({}, undefined, login)).toMatchObject({
      url: "https://old.example.test/",
    });
  });

  it.each([
    ["its scope", "@${CORP_SCOPE}:registry=" + NEXUS],
    ["its login's place", "registry=" + NEXUS + "\n//${CORP_HOST}/:_authToken=" + TOKEN],
  ])("leaves the update to the person when a variable names %s", (_what, user) => {
    const env = { CORP_SCOPE: "oscharko-dev", CORP_HOST: new URL(NEXUS).host };
    const options = { ...LOCATION, read: reader({ "/home/p/.npmrc": user }) };
    expect(updateNpmPackageSource(env, options)).toMatchObject({
      status: "configured",
      registryUrl: NEXUS,
      manualUpdateReason: expect.stringContaining("environment variable") as string,
    });
    expect(() => updateCommandEnvironment(env, undefined, options)).toThrow(
      NpmUpdateAuthDeniedError,
    );
  });

  it.each([
    [
      "the public registry's login",
      { "/home/p/.npmrc": "//registry.npmjs.org/:_authToken=${CORP}" },
      { CORP: TOKEN },
    ],
    [
      "the public registry's login, without the variable",
      { "/home/p/.npmrc": "//registry.npmjs.org/:_authToken=${CORP}" },
      {},
    ],
    [
      "the login of the registry Keiko's dependencies come from",
      {
        "/home/p/.npmrc": [
          `registry=${NEXUS}`,
          `${NEXUS.replace("https:", "")}:_authToken=\${CORP}`,
          "@oscharko-dev:registry=https://registry.npmjs.org/",
        ].join("\n"),
      },
      { CORP: TOKEN },
    ],
    [
      "a named registry's login that is not set",
      {
        "/home/p/.npmrc": `registry=${NEXUS}\n${NEXUS.replace("https:", "")}:_authToken=\${CORP}`,
      },
      {},
    ],
    ["the registry's address", { "/home/p/.npmrc": "registry=${CORP}" }, { CORP: NEXUS }],
    [
      "a login whose path has no last slash",
      { "/home/p/.npmrc": "//registry.npmjs.org:_authToken=${CORP}" },
      { CORP: TOKEN },
    ],
  ])("leaves the update to the person when a variable is %s", (_what, files, env) => {
    const options = { ...LOCATION, read: reader(files) };
    expect(updateNpmPackageSource(env, options)).toMatchObject({
      manualUpdateReason: expect.stringContaining("environment variable") as string,
    });
    expect(() => updateCommandEnvironment(env, undefined, options)).toThrow(
      NpmUpdateAuthDeniedError,
    );
  });

  it("does not blame a variable of another scope for a registry refused for its own reason", () => {
    const user = [
      "registry=https://u:p@nexus.example.test/npm/",
      "@oscharko-dev:registry=https://registry.npmjs.org/",
      "@corp:registry=https://x.example.test/",
      "//x.example.test/:_authToken=${CORP}",
    ].join("\n");
    const options = { ...LOCATION, read: reader({ "/home/p/.npmrc": user }) };
    expect(updateNpmPackageSource({}, options)).not.toHaveProperty("manualUpdateReason");
  });

  it("updates in the app when the login names no variable", () => {
    const user = `//registry.npmjs.org/:_authToken=${TOKEN}`;
    const options = { ...LOCATION, read: reader({ "/home/p/.npmrc": user }) };
    expect(updateNpmPackageSource({}, options)).not.toHaveProperty("manualUpdateReason");
    expect(() => updateCommandEnvironment({}, undefined, options)).not.toThrow();
  });

  it.each(["darwin", "linux"] as const)(
    "pins the operator's expanded npm prefix on %s",
    (platform) => {
      const env = { HOME: "/home/p" };
      const global = "/home/p/.npm-global/etc/npmrc";
      const options = {
        ...LOCATION,
        platform,
        read: reader({
          "/home/p/.npmrc": "prefix=${HOME}/.npm-global",
          [global]: `registry=${NEXUS}`,
        }),
      };
      expect(updateCommandEnvironment(env, undefined, options).npm_config_globalconfig).toBe(
        global,
      );
      expect(updateNpmPackageSource(env, options)).toMatchObject({ registryUrl: NEXUS });
      expect(verifierDependencyRegistry(env, undefined, options)).toEqual({ url: NEXUS });
    },
  );

  it("resolves home references before switching to npm's private home", () => {
    const env = { NPM_CONFIG_USERCONFIG: "~/.npmrc", NPM_CONFIG_PREFIX: "~/tools" };
    expect(updateCommandEnvironment(env, undefined, LOCATION)).toMatchObject({
      npm_config_userconfig: "/home/p/.npmrc",
      npm_config_globalconfig: "/home/p/tools/etc/npmrc",
    });
  });

  it("refuses paths npm could resolve against a different Windows drive directory", () => {
    const env = { NPM_CONFIG_GLOBALCONFIG: String.raw`D:cfg\npmrc` };
    const options = {
      realHome: String.raw`C:\Users\Alice`,
      platform: "win32",
      execPath: String.raw`C:\Node\node.exe`,
      read: reader({}),
    } as const;
    expect(updateNpmPackageSource(env, options).status).toBe("refused");
    expect(() => updateCommandEnvironment(env, undefined, options)).toThrow();
  });

  it.each([
    { NPM_CONFIG_USERCONFIG: "/cfg/${HOME}/npmrc" },
    { NPM_CONFIG_GLOBALCONFIG: "${HOME}/npmrc" },
    { NPM_CONFIG_PREFIX: "${HOME}/tools" },
  ])("refuses paths npm could expand differently at both stages (%j)", (env) => {
    expect(updateNpmPackageSource(env, { ...LOCATION, read: reader({}) }).status).toBe("refused");
    expect(() => updateCommandEnvironment(env, undefined, LOCATION)).toThrow();
  });

  it("gives the in-app npm update the person's npm configuration, Keiko's proxy and its CA", () => {
    const env = updateCommandEnvironment(
      { npm_config_registry: ` ${NEXUS} `, NPM_CONFIG_FETCH_RETRIES: "9", OPENAI_API_KEY: "x" },
      {
        httpsProxy: "http://proxy.example.test:3128",
        httpProxy: "http://proxy.example.test:3128",
        noProxy: ["nexus.example.test", ".corp.example"],
        caBundlePath: "/etc/corp/ca.pem",
      },
      LOCATION,
    );
    expect(env).toEqual({
      npm_config_userconfig: "/home/p/.npmrc",
      npm_config_globalconfig: "/opt/node/etc/npmrc",
      NODE_USE_SYSTEM_CA: "1",
      npm_config_registry: NEXUS,
      npm_config_https_proxy: "http://proxy.example.test:3128",
      npm_config_proxy: "http://proxy.example.test:3128",
      npm_config_noproxy: "nexus.example.test,.corp.example",
      NODE_EXTRA_CA_CERTS: "/etc/corp/ca.pem",
    });
  });

  it("keeps configured user and global config paths and Node's extra CA without an egress", () => {
    expect(
      updateCommandEnvironment(
        {
          NPM_CONFIG_USERCONFIG: "/corp/npmrc",
          NPM_CONFIG_GLOBALCONFIG: "/managed/npmrc",
          NODE_EXTRA_CA_CERTS: "/ca.pem",
        },
        undefined,
        LOCATION,
      ),
    ).toEqual({
      npm_config_userconfig: "/corp/npmrc",
      npm_config_globalconfig: "/managed/npmrc",
      NODE_USE_SYSTEM_CA: "1",
      NODE_EXTRA_CA_CERTS: "/ca.pem",
    });
  });
});

describe("verifierDependencyRegistry (#4877)", () => {
  const options = (npmrc?: string): Parameters<typeof verifierDependencyRegistry>[2] => ({
    ...LOCATION,
    read: reader(npmrc === undefined ? {} : { "/home/p/.npmrc": npmrc }),
  });

  it("leaves the verifier on its default when nothing is configured and no proxy applies", () => {
    expect(verifierDependencyRegistry({}, undefined, options())).toBeUndefined();
  });

  it("names the configured registry with its credential", () => {
    expect(
      verifierDependencyRegistry(
        {},
        undefined,
        options(
          `registry=${NEXUS}\n//nexus.example.test/repository/npm-group/:_authToken=${TOKEN}`,
        ),
      ),
    ).toEqual({ url: NEXUS, credential: { kind: "bearer", token: TOKEN } });
  });

  it("routes the registry through Keiko's http proxy unless NO_PROXY exempts its host", () => {
    const proxy = { httpsProxy: "http://proxy.example.test:3128" };
    expect(verifierDependencyRegistry({}, proxy, options())).toEqual({
      url: "https://registry.npmjs.org/",
      upstreamProxy: "http://proxy.example.test:3128",
    });
    expect(
      verifierDependencyRegistry(
        {},
        { ...proxy, noProxy: [".example.test"] },
        options(`registry=${NEXUS}`),
      ),
    ).toEqual({ url: NEXUS });
    expect(verifierDependencyRegistry({}, { ...proxy, noProxy: ["*"] }, options())).toBeUndefined();
  });

  it("honours IPv6 literal, address-range and host:port NO_PROXY rules for the registry (FU-1219-05.3)", () => {
    const proxy = { httpsProxy: "http://proxy.example.test:3128" };
    const through = (noProxy: string[], registry: string): unknown =>
      verifierDependencyRegistry({}, { ...proxy, noProxy }, options(`registry=${registry}`));
    expect(through(["::1"], "https://[::1]/npm/")).toEqual({ url: "https://[::1]/npm/" });
    expect(through(["*.example.test"], "https://nexus.example.test/npm/")).toEqual({
      url: "https://nexus.example.test/npm/",
    });
    expect(through(["[::1]"], "https://[::1]/npm/")).toEqual({ url: "https://[::1]/npm/" });
    expect(through(["[::1]:443"], "https://[::1]/npm/")).toEqual({ url: "https://[::1]/npm/" });
    expect(through(["[::1]:8443"], "https://[::1]/npm/")).toEqual({
      url: "https://[::1]/npm/",
      upstreamProxy: proxy.httpsProxy,
    });
    for (const empty of [".", "*."]) {
      expect(through([empty], "https://nexus.example.test./npm/")).toEqual({
        url: "https://nexus.example.test./npm/",
        upstreamProxy: proxy.httpsProxy,
      });
    }
    expect(through(["10.0.0.0/8"], "https://10.1.2.3/npm/")).toEqual({
      url: "https://10.1.2.3/npm/",
    });
    expect(through(["nexus.example.test:8443"], "https://nexus.example.test:8443/npm/")).toEqual({
      url: "https://nexus.example.test:8443/npm/",
    });
    expect(through(["nexus.example.test:9999"], "https://nexus.example.test:8443/npm/")).toEqual({
      url: "https://nexus.example.test:8443/npm/",
      upstreamProxy: proxy.httpsProxy,
    });
  });

  it("calls a refused registry unusable rather than using the public one", () => {
    expect(verifierDependencyRegistry({}, undefined, options("registry=https://${X}/npm/"))).toBe(
      "unusable",
    );
  });

  // Review of #4877: an unreadable ~/.npmrc fell back to the public registry.
  it("calls the registry unusable when an npm configuration file exists but was refused", () => {
    const refused = {
      ...LOCATION,
      read: (): typeof REFUSED_PACKAGE_SOURCE_FILE => REFUSED_PACKAGE_SOURCE_FILE,
    };
    expect(verifierDependencyRegistry({}, undefined, refused)).toBe("unusable");
    expect(updateNpmPackageSource({}, refused)).toEqual({
      status: "refused",
      refusals: { "document-refused": 1 },
    });
  });

  // Review of the combined #4878/#4877 PR: the credential of a plain-http registry crossed the
  // forward proxy in clear text.
  it("shows a sign-in refusal only when a configured registry is needed", () => {
    const activityLog = createBufferedServerLogSink();
    const login = `http://192.0.2.5/
//192.0.2.5/:_authToken=${TOKEN}`;
    const resolve = (text: string): ReturnType<typeof verifierDependencyRegistry> =>
      verifierDependencyRegistry({}, undefined, {
        ...options(text),
        registryNotices: { activityLog },
      });
    expect(resolve(`registry=${login}`)).toBe("unusable");
    expect(activityLog.events[0]?.extra?.kind).toBe("https-required");
  });

  it("only reports the rejected scope when that scope is needed", () => {
    const activityLog = createBufferedServerLogSink();
    const registry = verifierDependencyRegistry({}, undefined, {
      ...options(`@corp:registry=http://192.0.2.5/
//192.0.2.5/:_authToken=${TOKEN}`),
      registryNotices: { activityLog },
    });
    expect(activityLog.events).toHaveLength(0);
    if (registry === undefined || registry === "unusable") throw new Error("Missing scope");
    const scope = registry.scopes?.[0];
    if (scope === undefined) throw new Error("Missing scope route");
    expect(scope.credential).toBeUndefined();
    expect(scope.url).toBe("https://https-required-scope-registry.invalid/");
    scope.onLogin?.("https-required");
    expect(activityLog.events[0]).toMatchObject({ extra: { kind: "https-required" } });
  });

  it("refuses a public HTTP login on the default route even without a proxy", () => {
    const config = `registry=http://192.0.2.5/
//192.0.2.5/:_authToken=${TOKEN}`;
    expect(verifierDependencyRegistry({}, undefined, options(config))).toBe("unusable");
  });

  it("accepts a direct internal literal on a proxy exemption and refuses a public exemption", () => {
    const source = (host: string): unknown =>
      verifierDependencyRegistry(
        {},
        { httpProxy: "http://proxy.test:3128", noProxy: ["*"] },
        options(`registry=http://${host}/\n//${host}/:_authToken=${TOKEN}`),
      );
    expect(source("10.0.0.1")).toMatchObject({ url: "http://10.0.0.1/" });
    expect(source("192.0.2.1")).toBe("unusable");
  });

  it("calls a plain-http registry with a credential unusable behind Keiko's forward proxy", () => {
    const npmrc = `registry=http://nexus.example.test/npm/\n//nexus.example.test/npm/:_authToken=${TOKEN}`;
    const proxy = { httpProxy: "http://proxy.example.test:3128" };
    expect(verifierDependencyRegistry({}, proxy, options(npmrc))).toBe("unusable");
    expect(verifierDependencyRegistry({}, undefined, options(npmrc))).toEqual({
      url: "http://nexus.example.test/npm/",
      credential: { kind: "bearer", token: TOKEN },
    });
    expect(
      verifierDependencyRegistry({}, proxy, options("registry=http://nexus.example.test/npm/")),
    ).toEqual({
      url: "http://nexus.example.test/npm/",
      upstreamProxy: "http://proxy.example.test:3128",
    });
  });

  it("names an internal plain-http gateway as the install's one registry", () => {
    expect(
      verifierDependencyRegistry({}, undefined, options("registry=http://nexus.example.test/npm/")),
    ).toEqual({ url: "http://nexus.example.test/npm/" });
  });
});

// #4885: npm rejected the certificate of a TLS-inspecting company proxy, because the install was
// given no certificate authority, and retried in silence.
describe("npm's certificate authorities (#4885)", () => {
  const folders: string[] = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });
  const folder = (): string => {
    const made = mkdtempSync(join(tmpdir(), "keiko-npm-ca-"));
    folders.push(made);
    return made;
  };
  const options = (npmrc = ""): Parameters<typeof verifierDependencyRegistry>[2] => ({
    ...LOCATION,
    read: reader({ "/home/p/.npmrc": npmrc }),
  });

  it.each([
    ["Node's own extra file", { NODE_EXTRA_CA_CERTS: "/corp/ca.pem" }, undefined, ""],
    ["Keiko's CA bundle", {}, { caBundlePath: "/corp/ca.pem" }, ""],
    ["the person's npm cafile", {}, undefined, "cafile=/corp/ca.pem"],
    ["npm's cafile variable", { npm_config_cafile: "/corp/ca.pem" }, undefined, "cafile=/old.pem"],
    [
      "one file named twice",
      { NODE_EXTRA_CA_CERTS: "/corp/ca.pem" },
      { caBundlePath: "/corp/ca.pem" },
      "",
    ],
  ] as const)("hands the install %s with the public registry", (_name, env, egress, npmrc) => {
    expect(verifierDependencyRegistry(env, egress, options(npmrc))).toEqual({
      url: "https://registry.npmjs.org/",
      extraCaFile: "/corp/ca.pem",
    });
  });

  it("reads a cafile below the person's home and through a variable, never an unknown one", () => {
    const file = (npmrc: string, env = {}): unknown => {
      const found = verifierDependencyRegistry(env, undefined, options(npmrc));
      return typeof found === "object" ? found.extraCaFile : found;
    };
    expect(file("cafile=~/ca.pem")).toBe(join("/home/p", "ca.pem"));
    expect(file("cafile=${CORP}/ca.pem", { CORP: "/corp" })).toBe("/corp/ca.pem");
    expect(file("cafile=${CORP}/ca.pem")).toBeUndefined();
  });

  it("reads the file name as npm does: without a comment, null as none, a Windows home", () => {
    const file = (npmrc: string, platform: NodeJS.Platform = "linux"): unknown => {
      const read = reader({ "/home/p/.npmrc": npmrc });
      const found = verifierDependencyRegistry({}, undefined, { ...LOCATION, platform, read });
      return typeof found === "object" ? found.extraCaFile : found;
    };
    expect(file("cafile=/corp/ca.pem ; the company's")).toBe("/corp/ca.pem");
    expect(file('cafile="/corp/ca;1.pem"')).toBe("/corp/ca;1.pem");
    expect(file("cafile=null")).toBeUndefined();
    expect(file("cafile=/old.pem\ncafile=")).toBeUndefined();
    expect(
      npmExtraCaFile({}, undefined, {
        npmConfig: "cafile=~\\ca.pem",
        realHome: "/home/p",
        platform: "win32",
      }),
    ).toBe(join("/home/p", "ca.pem"));
  });

  it("carries the certificates written into the npm configuration itself", () => {
    const state = folder();
    const pem = (name: string): string =>
      `-----BEGIN CERTIFICATE-----\\n${name}\\n-----END CERTIFICATE-----`;
    const joined = npmExtraCaFile({ KEIKO_STATE_DIR: state }, undefined, {
      npmConfig: `ca="${pem("old")}"\nca="${pem("one")}"\nca[]="${pem("two")}"`,
    });
    expect(readFileSync(joined ?? "", "utf8")).toBe(
      ["one", "two"].map((name) => `${pem(name).replaceAll("\\n", "\n")}\n`).join(""),
    );
  });

  it("reads certificates through a variable, and `npm_config_ca` before the file", () => {
    const pem = (name: string): string =>
      `-----BEGIN CERTIFICATE-----\n${name}\n-----END CERTIFICATE-----`;
    const read = (npmConfig: string, env = {}): string =>
      readFileSync(
        npmExtraCaFile({ KEIKO_STATE_DIR: folder(), ...env }, undefined, { npmConfig }) ?? "",
        "utf8",
      ).trim();
    expect(read("ca=${CORP_CA}", { CORP_CA: pem("one") })).toBe(pem("one"));
    expect(read(`ca=${JSON.stringify(pem("one"))}`, { npm_config_ca: pem("two") })).toBe(
      pem("two"),
    );
  });

  it("gives the in-app update every authority as a cafile where the configuration names a ca", () => {
    const authority = "-----BEGIN CERTIFICATE-----\ncorp\n-----END CERTIFICATE-----";
    const env = updateCommandEnvironment({ KEIKO_STATE_DIR: folder() }, undefined, {
      ...LOCATION,
      read: reader({ "/home/p/.npmrc": `ca=${JSON.stringify(authority)}` }),
    });
    const cafile = readFileSync(env.npm_config_cafile ?? "", "utf8");
    // npm would trust its `ca` alone; a `cafile` wins over it and holds Node's own roots as well.
    expect(cafile).toContain(authority);
    expect(cafile.split("BEGIN CERTIFICATE").length).toBeGreaterThan(50);
  });

  it("keeps npm from trusting its cafile alone during the in-app update", () => {
    const command = (npmrc: string): Readonly<Record<string, string>> =>
      updateCommandEnvironment({}, undefined, {
        ...LOCATION,
        read: reader({ "/home/p/.npmrc": npmrc }),
      });
    expect(command("cafile=/corp/ca.pem")).toMatchObject({
      NODE_EXTRA_CA_CERTS: "/corp/ca.pem",
      npm_config_cafile: "null",
    });
    expect(command("")).not.toHaveProperty("npm_config_cafile");
  });

  it("joins different files into one, for the install and for the in-app update", () => {
    const root = folder();
    const own = join(root, "own.pem");
    const bundle = join(root, "bundle.pem");
    writeFileSync(own, "OWN\n");
    writeFileSync(bundle, "BUNDLE\n");
    const env = { NODE_EXTRA_CA_CERTS: own, KEIKO_STATE_DIR: join(root, "state") };
    const joined = updateCommandEnvironment(
      env,
      { caBundlePath: bundle },
      LOCATION,
    ).NODE_EXTRA_CA_CERTS;
    expect(readFileSync(joined ?? "", "utf8")).toBe("OWN\nBUNDLE\n");
    expect(verifierDependencyRegistry(env, { caBundlePath: bundle }, options())).toMatchObject({
      extraCaFile: joined,
    });
    expect(readdirSync(join(root, "state", "npm-trust"))).toHaveLength(1);
  });

  it("keeps the readable file when the other one is missing", () => {
    const root = folder();
    const own = join(root, "own.pem");
    writeFileSync(own, "OWN\n");
    const env = { NODE_EXTRA_CA_CERTS: join(root, "gone.pem") };
    expect(updateCommandEnvironment(env, { caBundlePath: own }, LOCATION)).toMatchObject({
      NODE_EXTRA_CA_CERTS: own,
    });
  });
});

describe("the forward proxy of the verifier's registry (#4885)", () => {
  const options = (npmrc?: string): Parameters<typeof verifierDependencyRegistry>[2] => ({
    ...LOCATION,
    read: reader(npmrc === undefined ? {} : { "/home/p/.npmrc": npmrc }),
  });

  it("keeps an https proxy instead of reading the registry directly", () => {
    const proxy = "https://proxy.example.test:3129";
    expect(verifierDependencyRegistry({}, { httpsProxy: proxy }, options())).toEqual({
      url: "https://registry.npmjs.org/",
      upstreamProxy: proxy,
    });
  });

  it("chooses the proxy by the registry's scheme, as Keiko's gateway does", () => {
    const egress = {
      httpsProxy: "http://secure.example.test:1",
      httpProxy: "http://plain.example.test:2",
    };
    const plain = options("registry=http://nexus.example.test/npm/");
    expect(verifierDependencyRegistry({}, egress, plain)).toMatchObject({
      upstreamProxy: egress.httpProxy,
    });
    expect(verifierDependencyRegistry({}, egress, options())).toMatchObject({
      upstreamProxy: egress.httpsProxy,
    });
    expect(verifierDependencyRegistry({}, { httpsProxy: egress.httpsProxy }, plain)).toEqual({
      url: "http://nexus.example.test/npm/",
    });
  });

  // The administrator's NO_PROXY rule says the gateway is reached inside the company's own network;
  // docs/trust/package-gateways.md tells them to prefer https for it.
  it("reads an exempted internal http gateway with its login directly, never through the proxy", () => {
    const npmrc = `registry=http://10.1.2.3/npm/\n//10.1.2.3/npm/:_authToken=${TOKEN}`;
    const egress = { httpProxy: "http://proxy.example.test:3128", noProxy: ["10.0.0.0/8"] };
    expect(verifierDependencyRegistry({}, egress, options(npmrc))).toEqual({
      url: "http://10.1.2.3/npm/",
      credential: { kind: "bearer", token: TOKEN },
    });
  });
});

// #4885: a package of a scope with its own registry was refused as an unapproved source.
describe("the registries of npm scopes (#4885)", () => {
  const scoped = (
    npmrc: string,
    egress?: Parameters<typeof verifierDependencyRegistry>[1],
    env = {},
  ): unknown =>
    verifierDependencyRegistry(env, egress, {
      ...LOCATION,
      read: reader({ "/home/p/.npmrc": npmrc }),
    });
  const CORP = "https://corp.example.test/npm/";

  it("hands the install each scope's registry with its own login and route", () => {
    const npmrc = [
      `@Corp:registry=${CORP}`,
      `//corp.example.test/npm/:_authToken=${TOKEN}`,
      "@plain:registry=http://plain.example.test/npm/",
    ].join("\n");
    const egress = {
      httpsProxy: "http://proxy.example.test:3128",
      noProxy: ["registry.npmjs.org"],
    };
    expect(scoped(npmrc, egress)).toEqual({
      url: "https://registry.npmjs.org/",
      scopes: [
        {
          scope: "@corp",
          spellings: ["@Corp"],
          url: CORP,
          credential: { kind: "bearer", token: TOKEN },
          upstreamProxy: egress.httpsProxy,
        },
        { scope: "@plain", url: "http://plain.example.test/npm/" },
      ],
    });
  });

  it("reads a scope registry from the environment", () => {
    expect(scoped("", undefined, { "npm_config_@corp:registry": CORP })).toEqual({
      url: "https://registry.npmjs.org/",
      scopes: [{ scope: "@corp", url: CORP }],
    });
  });

  it.each([
    ["an underscore", "@_corp:registry", "@_corp"],
    ["a tilde", "@~corp:registry", "@~corp"],
    ["a dash", "@-corp:registry", "@-corp"],
    ["quotes", '"@corp:registry"', "@corp"],
    ["single quotes", "'@corp:registry'", "@corp"],
    ["a variable", "@${ORG}:registry", "@corp"],
  ])("knows a scope written with %s, as npm does", (_name, key, scope) => {
    expect(scoped(`${key}=${CORP} ; ours`, undefined, { ORG: "corp" })).toEqual({
      url: "https://registry.npmjs.org/",
      scopes: [{ scope, url: CORP }],
    });
  });

  it("refuses the install when it cannot tell which scope has a registry of its own", () => {
    expect(scoped("@${ORG}:registry=".concat(CORP))).toBe("unusable");
    expect(scoped(`@one two:registry=${CORP}`)).toBe("unusable");
    // The variable may hold the whole scope, its `@` included.
    expect(scoped("${CORP_SCOPE}:registry=".concat(CORP))).toBe("unusable");
  });

  it("keeps every spelling of a scope, because npm compares them", () => {
    expect(scoped(`@Corp:registry=${CORP}\n@corp:registry=${CORP}`)).toMatchObject({
      scopes: [{ scope: "@corp", spellings: ["@Corp"], url: CORP }],
    });
  });

  it("keeps a scope that stands behind more text than one file may hold", () => {
    const long = `ca[]="${"x".repeat(200 * 1024)}"\n`;
    expect(
      verifierDependencyRegistry({ npm_config_userconfig: "/u/npmrc", PREFIX: "/g" }, undefined, {
        ...LOCATION,
        read: (path) => (path === "/u/npmrc" ? `${long}${long}@corp:registry=${CORP}` : undefined),
      }),
    ).toMatchObject({ scopes: [{ scope: "@corp", url: CORP }] });
  });

  it("reads unscoped packages from the registry of npm's `scope` setting", () => {
    for (const scope of ["@corp", "corp"])
      expect(scoped(`scope=${scope}\n@corp:registry=${CORP}`)).toMatchObject({ url: CORP });
    expect(
      updateNpmPackageSource(
        {},
        { ...LOCATION, read: reader({ "/home/p/.npmrc": `scope=@corp\n@corp:registry=${CORP}` }) },
      ),
    ).toMatchObject({ registryUrl: CORP });
    expect(scoped(`scope=@other\n@corp:registry=${CORP}`)).toMatchObject({
      url: "https://registry.npmjs.org/",
    });
  });

  it("takes the scope's last registry, and the lower-case key npm asks for", () => {
    const last = { scopes: [{ scope: "@corp", url: CORP }] };
    const other = "https://old.example.test/";
    expect(scoped(`@corp:registry=${other}\n@corp:registry=${CORP}`)).toMatchObject(last);
    // npm asks each spelling's own address, so two that differ leave the scope without a certain one.
    const nowhere = {
      scopes: [{ scope: "@corp", url: "https://unusable-scope-registry.invalid/" }],
    };
    expect(scoped(`@corp:registry=${CORP}\n@Corp:registry=${other}`)).toMatchObject(nowhere);
    expect(
      scoped(`@Corp:registry=${other}`, undefined, { "npm_config_@corp:registry": CORP }),
    ).toMatchObject(nowhere);
    expect(scoped("", undefined, { "npm_config_@my_corp:registry": `${CORP};x/` })).toMatchObject({
      scopes: [{ scope: "@my-corp", url: `${CORP};x/` }],
    });
  });

  it("points an unusable scope nowhere, never at the default registry", () => {
    const nowhere = {
      scopes: [{ scope: "@corp", url: "https://unusable-scope-registry.invalid/" }],
    };
    expect(scoped("@corp:registry=https://${HOST}/npm/")).toMatchObject(nowhere);
    const login = `@corp:registry=http://corp.example.test/\n//corp.example.test/:_authToken=${TOKEN}`;
    expect(scoped(login.replaceAll("corp.example.test", "192.0.2.5"))).toMatchObject(nowhere);
    expect(scoped(login, { httpProxy: "http://proxy.example.test:3128" })).toMatchObject(nowhere);
  });
});

describe("the Python check's source (#4931)", () => {
  const read =
    (text: string) =>
    (path: string): string | undefined =>
      path.endsWith("pip.conf") ? text : undefined;
  const env = { HOME: "/home/person" };
  const source = (
    text: string,
    egress?: Parameters<typeof verifierPythonSource>[1],
  ): ReturnType<typeof verifierPythonSource> =>
    verifierPythonSource(env, egress, { read: read(text) });

  it("carries a basic login in the URL, percent-encoded", () => {
    const login = ["reader", "p%40ss-0123456789"].join(":");

    expect(source(`[global]\nindex-url = https://${login}@nexus.example/simple\n`).indexUrl).toBe(
      `https://${login}@nexus.example/simple/`,
    );
  });

  // FU-1219-61.11: pip follows uv's index here, and its login was lost on the way.
  it("carries the login of a uv index named like a model provider", () => {
    const named = {
      UV_INDEX: "aws=https://nexus.example/simple/",
      UV_INDEX_AWS_USERNAME: "reader",
      UV_INDEX_AWS_PASSWORD: TOKEN,
    };

    expect(verifierPythonSource(named, undefined, { read: () => undefined })).toMatchObject({
      extraIndexUrls: [`https://${["reader", TOKEN].join(":")}@nexus.example/simple/`],
    });
  });

  it("is pip's own default when nothing is configured", () => {
    expect(verifierPythonSource(env, undefined, { read: () => undefined })).toEqual({
      proxyEnv: {},
    });
  });

  it("is unusable rather than public when the configured index is refused", () => {
    expect(source("[global]\nindex-url = file:///srv/packages\n").indexUrl).toBe("unusable");
  });

  it("hands pip every further index the person named", () => {
    const text = "[global]\nextra-index-url = https://nexus.example/private/simple\n";

    expect(source(text)).toMatchObject({
      extraIndexUrls: ["https://nexus.example/private/simple/"],
    });
  });

  it("fetches nothing rather than drop a further index it cannot use", () => {
    const text = "[global]\nextra-index-url = https://tok12345678@nexus.example/simple\n";

    expect(source(text)).toMatchObject({ indexUrl: "unusable" });
  });

  it("sends an https index through the only proxy there is", () => {
    expect(source("", { httpProxy: "http://proxy.example:3128" }).proxyEnv).toEqual({
      HTTPS_PROXY: "http://proxy.example:3128",
      HTTP_PROXY: "http://proxy.example:3128",
    });
  });

  it("carries pip's certificate file and Keiko's proxy", () => {
    const egress = {
      httpsProxy: "http://proxy.example:8080",
      noProxy: ["nexus.example"],
      caBundlePath: "/etc/company.pem",
    };

    expect(source("[global]\ncert = /etc/company.pem\n", egress)).toEqual({
      extraCaFile: "/etc/company.pem",
      proxyEnv: { HTTPS_PROXY: "http://proxy.example:8080", NO_PROXY: "nexus.example" },
    });
    expect(source("", egress).extraCaFile).toBe("/etc/company.pem");
  });

  it("joins pip's certificate below the home folder with the administrator's", () => {
    const home = mkdtempSync(join(tmpdir(), "keiko-pip-ca-"));
    try {
      writeFileSync(join(home, "pip.pem"), "PIP\n");
      writeFileSync(join(home, "company.pem"), "COMPANY\n");
      const found = verifierPythonSource(
        { ...env, KEIKO_STATE_DIR: join(home, "state") },
        { caBundlePath: join(home, "company.pem") },
        { realHome: home, read: read("[global]\ncert = ~/pip.pem\n") },
      );
      expect(readFileSync(found.extraCaFile ?? "", "utf8")).toBe("COMPANY\nPIP\n");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

import { win32 } from "node:path";
import { describe, expect, it } from "vitest";
import {
  registryAuthorization,
  registryEgress,
  updateCommandEnvironment,
  updateEgress,
  updateNpmPackageSource,
  verifierDependencyRegistry,
} from "./package-source-resolution.js";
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
    expect(verifierDependencyRegistry(env, undefined, options)).toEqual({ url: NEXUS });
    expect(updateNpmPackageSource(env, options)).toMatchObject({
      status: "configured",
      registryUrl: "https://packages.example.test/",
      via: "scoped",
    });
    expect(updateCommandEnvironment(env, undefined, options)).toEqual({
      npm_config_userconfig: user,
      npm_config_globalconfig: global,
      NODE_USE_SYSTEM_CA: "1",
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

  it.each(["registry", "auth", "blank"])(
    "rejects incomplete merged npm input before selecting %s",
    (kind) => {
      const global = kind === "blank" ? "# empty" : "registry=https://old.example.test/";
      const user =
        kind === "registry" ? "registry=" + NEXUS : "//old.example.test/:_authToken=" + TOKEN;
      const options = {
        ...LOCATION,
        read: reader({
          "/opt/node/etc/npmrc": global + "\n#" + "x".repeat(256 * 1024 - global.length - 4),
          "/home/p/.npmrc": user,
        }),
      };
      expect(updateNpmPackageSource({}, options)).toEqual({
        status: "refused",
        refusals: { "document-refused": 1 },
      });
      expect(verifierDependencyRegistry({}, undefined, options)).toBe("unusable");
      expect(() => updateCommandEnvironment({}, undefined, options)).toThrow();
    },
  );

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

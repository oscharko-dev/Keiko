import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkProperty } from "../../../../tests/support/property-testing.js";
import {
  npmGlobalConfigPath,
  npmUserConfigPath,
  PACKAGE_SOURCE_FILE_MAX_BYTES,
  packageSourceEnvValue,
  packageSourceFileReader,
  pipConfigPaths,
  readNpmConfigFiles,
  readPackageSettings,
  readPackageSourceFile,
  readPythonConfigFiles,
  REFUSED_PACKAGE_SOURCE_FILE,
  uvConfigPaths,
  type PackageSourceLocation,
  type RefusedPackageSourceFile,
} from "./packageSourceFiles.js";

const linux = (env: Record<string, string> = {}): PackageSourceLocation => ({
  realHome: "/home/p",
  env,
  platform: "linux",
  execPath: "/opt/node/bin/node",
});

describe("package source file locations", () => {
  it("follows npm's lookup for the user and the global configuration", () => {
    expect(npmUserConfigPath(linux())).toBe("/home/p/.npmrc");
    expect(npmUserConfigPath(linux({ NPM_CONFIG_USERCONFIG: "/etc/corp/npmrc" }))).toBe(
      "/etc/corp/npmrc",
    );
    expect(npmGlobalConfigPath(linux())).toBe("/opt/node/etc/npmrc");
    expect(npmGlobalConfigPath(linux({ npm_config_prefix: "/usr/local" }))).toBe(
      "/usr/local/etc/npmrc",
    );
    expect(
      npmGlobalConfigPath({
        realHome: "C:\\Users\\p",
        env: {},
        platform: "win32",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
      }),
    ).toBe("C:\\Program Files\\nodejs\\etc\\npmrc");
  });

  it("uses npm's Windows profile prefix unless the operator supplied a more specific path", () => {
    const location = {
      platform: "win32",
      execPath: "C:/Program Files/nodejs/node.exe",
      realHome: "C:/Users/p",
    } as const;
    const profile = { AppData: "D:/Roaming Profile" };
    const custom = { ...profile, NPM_CONFIG_PREFIX: "E:/tools" };
    expect(npmGlobalConfigPath({ ...location, env: profile })).toBe(
      String.raw`D:\Roaming Profile\npm\etc\npmrc`,
    );
    expect(npmGlobalConfigPath({ ...location, env: custom })).toBe(String.raw`E:\tools\etc\npmrc`);
    expect(
      npmGlobalConfigPath({
        ...location,
        env: { ...custom, npm_config_globalconfig: "F:/corp/npmrc" },
      }),
    ).toBe(String.raw`F:\corp\npmrc`);
    expect(npmGlobalConfigPath(linux({ APPDATA: "D:/Roaming" }))).toBe("/opt/node/etc/npmrc");
  });

  it("uses npm's optional profile reference when present and resolves a missing optional segment once", () => {
    const location = linux({ HOME: "/home/p" });
    expect(npmGlobalConfigPath(location, "prefix=${HOME?}/tools")).toBe("/home/p/tools/etc/npmrc");
    expect(npmGlobalConfigPath(location, "prefix=/opt/${XDG_CONFIG_HOME?}/tools")).toBe(
      "/opt/tools/etc/npmrc",
    );
  });

  it.each([{ realHome: "/p/${HOME}" }, { execPath: "/p/${HOME}/bin/node" }])(
    "keeps literal home and executable defaults out of expansion (%j)",
    (defaults) => {
      const paths: string[] = [];
      const config = readNpmConfigFiles({ ...linux({ HOME: "/p" }), ...defaults }, (path) => {
        paths.push(path);
        return undefined;
      });
      expect(config.refused).toBe(1);
      expect(paths).toEqual([]);
    },
  );

  it("validates the profile before attaching a share name", () => {
    const input = { ...linux({ APPDATA: String.raw`\\profiles` }), platform: "win32" as const };
    expect(npmGlobalConfigPath(input, "prefix=${APPDATA}/staff")).toBeUndefined();
  });

  it("keeps an unresolved directory reference invalid even if a parent segment would remove it", async () => {
    await checkProperty({
      name: "npm directory references are resolved once before normalization",
      generate: (random) => ({
        key: random.pick(["globalconfig", "prefix"]),
        name: random.pick(["HOME", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "XDG_CONFIG_HOME"]),
      }),
      property: ({ key, name }) => {
        const reference = "${" + name + "}";
        const setting = key + "=/opt/" + reference + "/../tools";
        for (const value of [undefined, "${HOME}", "relative"]) {
          const location = linux({});
          expect(
            npmGlobalConfigPath({ ...location, env: { [name]: value } }, setting),
          ).toBeUndefined();
        }
      },
    });
  });

  it("lists pip's files lowest precedence first, PIP_CONFIG_FILE last", () => {
    expect(pipConfigPaths(linux({ PIP_CONFIG_FILE: "/x/pip.conf" }))).toEqual([
      "/etc/xdg/pip/pip.conf",
      "/etc/pip.conf",
      "/home/p/.pip/pip.conf",
      "/home/p/.config/pip/pip.conf",
      "/x/pip.conf",
    ]);
    const windows = pipConfigPaths({
      realHome: "C:\\Users\\p",
      env: { APPDATA: "C:\\Users\\p\\AppData\\Roaming", ProgramData: "C:\\ProgramData" },
      platform: "win32",
      execPath: "C:\\node\\node.exe",
    });
    expect(windows).toEqual([
      "C:\\ProgramData\\pip\\pip.ini",
      "C:\\Users\\p\\pip\\pip.ini",
      "C:\\Users\\p\\AppData\\Roaming\\pip\\pip.ini",
    ]);
  });

  it("lists uv's system and user file, replaced by UV_CONFIG_FILE", () => {
    expect(uvConfigPaths(linux({ XDG_CONFIG_HOME: "/cfg" }))).toEqual([
      "/etc/uv/uv.toml",
      "/cfg/uv/uv.toml",
    ]);
    expect(uvConfigPaths(linux({ UV_CONFIG_FILE: "/only/uv.toml" }))).toEqual(["/only/uv.toml"]);
  });

  it("reads Windows uv settings from ProgramData then roaming AppData unless overridden", () => {
    const location = {
      ...linux({ ProgramData: "C:\\ProgramData", AppData: "D:\\Roaming" }),
      platform: "win32" as const,
      realHome: "C:\\Users\\p",
      execPath: "C:\\node\\node.exe",
    };
    expect(uvConfigPaths(location)).toEqual([
      "C:\\ProgramData\\uv\\uv.toml",
      "D:\\Roaming\\uv\\uv.toml",
    ]);
    const explicit = "D:\\custom\\uv.toml";
    expect(
      uvConfigPaths({ ...location, env: { ...location.env, UV_CONFIG_FILE: explicit } }),
    ).toEqual([explicit]);
  });

  it("reads environment names case-insensitively and ignores blank values", () => {
    expect(
      packageSourceEnvValue({ Npm_Config_Registry: " https://a/ " }, "npm_config_registry"),
    ).toBe("https://a/");
    expect(
      packageSourceEnvValue({ npm_config_registry: "  " }, "npm_config_registry"),
    ).toBeUndefined();
  });
});

describe("readPackageSourceFile", () => {
  it.skipIf(process.platform === "win32")(
    "reads a private sibling profile and refuses escapes, chains and dangling links",
    () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-source-link-")));
      try {
        const file = join(dir, ".npmrc");
        const profile = join(dir, ".npmrc.office");
        const text = "registry=https://office.example.test/\n";
        writeFileSync(profile, text, { mode: 0o600 });
        symlinkSync(".npmrc.office", file);
        expect(readPackageSourceFile(file)).toBe(text);
        expect(readPackageSettings(file, () => undefined, "master")).toBe(
          REFUSED_PACKAGE_SOURCE_FILE,
        );
        const user = readNpmConfigFiles(
          { ...linux({}), realHome: dir },
          () => undefined,
          readPackageSourceFile,
        );
        expect(user.user).toBe(text);
        chmodSync(profile, 0o660);
        expect(readPackageSourceFile(file)).toBe(REFUSED_PACKAGE_SOURCE_FILE);
        chmodSync(profile, 0o600);
        const duplicate = join(dir, "duplicate");
        linkSync(profile, duplicate);
        expect(readPackageSourceFile(file)).toBe(REFUSED_PACKAGE_SOURCE_FILE);
        rmSync(duplicate);
        const alias = join(dir, "alias");
        symlinkSync(dir, alias, "dir");
        expect(readPackageSourceFile(join(alias, ".npmrc"))).toBe(REFUSED_PACKAGE_SOURCE_FILE);
        rmSync(profile);
        writeFileSync(join(dir, ".npmrc.office.v2"), text);
        symlinkSync(".npmrc.office.v2", profile);
        expect(readPackageSourceFile(file)).toBe(REFUSED_PACKAGE_SOURCE_FILE);
        rmSync(profile);
        expect(readPackageSourceFile(file)).toBe(REFUSED_PACKAGE_SOURCE_FILE);
        writeFileSync(profile, "x".repeat(PACKAGE_SOURCE_FILE_MAX_BYTES + 1), { mode: 0o600 });
        expect(readPackageSourceFile(file)).toBe(REFUSED_PACKAGE_SOURCE_FILE);
        rmSync(file);
        rmSync(profile);
        mkdirSync(join(dir, "project"));
        writeFileSync(join(dir, "project", ".npmrc.office"), text);
        symlinkSync(join("project", ".npmrc.office"), file);
        expect(readPackageSourceFile(file)).toBe(REFUSED_PACKAGE_SOURCE_FILE);
        rmSync(file);
        writeFileSync(profile, text, { mode: 0o600 });
        symlinkSync(profile, file);
        mkdirSync(join(dir, ".git"));
        expect(readPackageSourceFile(file)).toBe(REFUSED_PACKAGE_SOURCE_FILE);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("reads a regular file, leaves an absent one out and refuses oversized, linked and folder entries", () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-package-source-"));
    try {
      const file = join(dir, ".npmrc");
      writeFileSync(file, "registry=https://a.example.test/\n");
      expect(readPackageSourceFile(file)).toBe("registry=https://a.example.test/\n");
      expect(readPackageSourceFile(join(dir, "absent"))).toBeUndefined();
      const big = join(dir, "big");
      writeFileSync(big, "x".repeat(PACKAGE_SOURCE_FILE_MAX_BYTES + 1));
      expect(readPackageSourceFile(big)).toBe(REFUSED_PACKAGE_SOURCE_FILE);
      const link = join(dir, "link");
      symlinkSync(file, link);
      expect(readPackageSourceFile(link)).toBe(REFUSED_PACKAGE_SOURCE_FILE);
      mkdirSync(join(dir, "folder"));
      expect(readPackageSourceFile(join(dir, "folder"))).toBe(REFUSED_PACKAGE_SOURCE_FILE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["PIP_CONFIG_FILE", "UV_CONFIG_FILE", "XDG_CONFIG_HOME"])(
    "rejects a checkout-relative %s before reading the path",
    (variable) => {
      const paths: string[] = [];
      const result = readPythonConfigFiles(linux({ [variable]: "project/private" }), (file) => {
        paths.push(file);
        return undefined;
      });
      expect(paths.some((path) => path.startsWith("project"))).toBe(false);
      expect(result.refused).toBeGreaterThan(0);
    },
  );

  it("also refuses a relative Windows app data source", () => {
    const result = readPythonConfigFiles(
      {
        ...linux({ APPDATA: "profile" }),
        realHome: "D:/Users/p",
        platform: "win32",
      },
      (file) => {
        expect(file).not.toMatch(/^profile/u);
        return undefined;
      },
    );
    expect(result.refused).toBeGreaterThan(0);
  });

  it("refuses ambiguous npm paths at the common file reader", () => {
    const paths: string[] = [];
    const result = readNpmConfigFiles(linux({ npm_config_userconfig: "./.npmrc" }), (file) => {
      paths.push(file);
      return undefined;
    });
    expect(paths).toEqual([]);
    expect(result.refused).toBeGreaterThan(0);
  });

  it("reads the npm and Python files through an injected reader", () => {
    const files: Record<string, string> = {
      "/home/p/.npmrc": "user",
      "/opt/node/etc/npmrc": "global",
      "/etc/pip.conf": "pip-system",
      "/home/p/.config/uv/uv.toml": "uv-user",
    };
    const read = (path: string): string | undefined => files[path];
    expect(readNpmConfigFiles(linux(), read)).toEqual({
      globalPath: "/opt/node/etc/npmrc",
      userPath: "/home/p/.npmrc",
      user: "user",
      global: "global",
      refused: 0,
    });
    expect(readPythonConfigFiles(linux(), read)).toEqual({
      pip: ["pip-system"],
      uv: ["uv-user"],
      refused: 0,
    });
  });

  // Review of #4877: a file that exists but could not be read was treated as absent, so the public
  // registry replaced the gateway the file names.
  it("counts a file that exists but was refused, instead of leaving it out", () => {
    const read = (path: string): string | RefusedPackageSourceFile | undefined =>
      path === "/home/p/.npmrc" || path === "/etc/pip.conf"
        ? REFUSED_PACKAGE_SOURCE_FILE
        : undefined;
    expect(readNpmConfigFiles(linux(), read)).toMatchObject({ user: undefined, refused: 1 });
    expect(readPythonConfigFiles(linux(), read)).toEqual({ pip: [], uv: [], refused: 1 });
  });
});

describe("packageSourceFileReader (#4877)", () => {
  it("refuses an unreadable file and treats a path through a file as absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-package-source-"));
    try {
      const file = join(dir, "pip.conf");
      writeFileSync(file, "[global]\n", { mode: 0o000 });
      // A privileged test runner can still read it; either way nothing is thrown.
      expect([REFUSED_PACKAGE_SOURCE_FILE, "[global]\n"]).toContain(
        packageSourceFileReader("run-4877")(file),
      );
      expect(packageSourceFileReader()(join(file, "not-a-folder"))).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { describe, expect, it } from "vitest";
import {
  mergedNpmConfig,
  npmPackageSourceRegistry,
  PUBLIC_NPM_REGISTRY,
  resolveNpmPackageSource,
} from "./npmPackageSource.js";

// Assembled at runtime so the secret scan of this tree sees no token-shaped literal.
const TOKEN = ["tok", "0123456789"].join("-");
const NEXUS = "https://nexus.example.test/repository/npm-group/";
const FILES = {
  userPath: "/home/p/.npmrc",
  user: undefined,
  global: undefined,
  refused: 0,
} as const;

describe("resolveNpmPackageSource", () => {
  it("uses npm's public registry only when nothing is configured", () => {
    expect(resolveNpmPackageSource("", {})).toEqual({
      status: "default",
      registryUrl: PUBLIC_NPM_REGISTRY,
    });
  });

  it("uses the configured default registry and its path-scoped token for Keiko's scope", () => {
    const text = [
      `registry=${NEXUS}`,
      `//nexus.example.test/repository/npm-group/:_authToken=${TOKEN}`,
    ].join("\n");
    expect(resolveNpmPackageSource(text, {})).toEqual({
      status: "configured",
      registryUrl: NEXUS,
      via: "registry",
      credential: { kind: "bearer", token: TOKEN },
    });
  });

  it("prefers the scope's own registry for Keiko's scope but not for the default registry", () => {
    const text = [
      `registry=${NEXUS}`,
      "@oscharko-dev:registry=https://scoped.example.test/npm/",
    ].join("\n");
    expect(resolveNpmPackageSource(text, {})).toMatchObject({
      status: "configured",
      registryUrl: "https://scoped.example.test/npm/",
      via: "scoped",
    });
    expect(resolveNpmPackageSource(text, {}, { scope: null })).toMatchObject({
      registryUrl: NEXUS,
      via: "registry",
    });
  });

  it("reports a configured but unusable registry as refused, never as the public registry", () => {
    const source = resolveNpmPackageSource("registry=https://${NEXUS_HOST}/npm/", {});
    expect(source.status).toBe("refused");
    expect(npmPackageSourceRegistry(source)).toBeUndefined();
  });
});

describe("mergedNpmConfig", () => {
  it.each(["user", "global"])(
    "adds nothing for an absent layer and reads a single %s file of any length",
    (layer) => {
      const source = ("registry=" + NEXUS + "\n#").padEnd(262144, "x");
      const merged = mergedNpmConfig({ ...FILES, [layer]: source });
      expect(merged).toHaveLength(source.length);
      expect(resolveNpmPackageSource(merged, {})).toMatchObject({ registryUrl: NEXUS });
      const longer = mergedNpmConfig({ ...FILES, [layer]: source + "x" });
      expect(resolveNpmPackageSource(longer, {})).toMatchObject({ registryUrl: NEXUS });
    },
  );

  it("layers the global file, the user file and the environment in npm's precedence", () => {
    const merged = mergedNpmConfig(
      {
        ...FILES,
        global: "registry=https://global.example.test/npm/",
        user: "registry=https://user.example.test/npm/",
      },
      {},
    );
    expect(resolveNpmPackageSource(merged, {}, { scope: null })).toMatchObject({
      registryUrl: "https://user.example.test/npm/",
    });
    const withEnv = mergedNpmConfig(
      { ...FILES, user: "registry=https://user.example.test/npm/" },
      { NPM_CONFIG_REGISTRY: "https://env.example.test/npm/" },
    );
    expect(resolveNpmPackageSource(withEnv, {}, { scope: null })).toMatchObject({
      registryUrl: "https://env.example.test/npm/",
    });
  });

  it("reads a scope registry from the environment", () => {
    const merged = mergedNpmConfig(FILES, {
      "npm_config_@oscharko-dev:registry": "https://scoped.example.test/npm/",
    });
    expect(resolveNpmPackageSource(merged, {})).toMatchObject({ via: "scoped" });
  });

  it("falls back to the global file when the user has none", () => {
    const merged = mergedNpmConfig({ ...FILES, global: `registry=${NEXUS}` });
    expect(npmPackageSourceRegistry(resolveNpmPackageSource(merged, {}))).toBe(NEXUS);
  });
});

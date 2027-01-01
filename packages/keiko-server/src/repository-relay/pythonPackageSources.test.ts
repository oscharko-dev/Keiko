import { describe, expect, it } from "vitest";
import { resolvePythonIndexes } from "./pythonPackageSources.js";

// Assembled at runtime so the secret scan of this tree sees no credential-shaped literal.
const SECRET = ["pw", "0123456789"].join("-");
const NEXUS = "https://nexus.example.test/repository/pypi-group/simple/";
const NO_FILES = { pip: [], uv: [] } as const;

describe("resolvePythonIndexes", () => {
  it("resolves nothing when neither pip nor uv is configured", () => {
    expect(resolvePythonIndexes(NO_FILES, {})).toEqual({
      pip: { extras: [] },
      uv: { extras: [] },
      refusals: {},
    });
  });

  // Review of #4877: a refused configuration file may name the index, so no lower-precedence
  // file's index is bound in its place.
  it("binds no index and reports the refusal when a configuration file was refused", () => {
    const pipConf = `[global]\nindex-url = ${NEXUS}`;
    expect(resolvePythonIndexes({ pip: [pipConf], uv: [], refused: 1 }, {})).toEqual({
      pip: { extras: [], defaultUnusable: true },
      uv: { extras: [], defaultUnusable: true },
      refusals: { "document-refused": 1 },
    });
  });

  it("reads pip's index-url and moves the user-info credential out of the URL", () => {
    const pipConf = [
      "[global]",
      `index-url = https://alice:${SECRET}@nexus.example.test/repository/pypi-group/simple/`,
      "extra-index-url =",
      "    https://extra-one.example.test/simple/",
      "    https://extra-two.example.test/simple/",
    ].join("\n");
    const resolved = resolvePythonIndexes({ pip: [pipConf], uv: [] }, {});
    expect(resolved.pip.index).toEqual({
      url: NEXUS,
      credential: { kind: "basic", username: "alice", password: SECRET },
    });
    expect(resolved.pip.extras.map((index) => index.url)).toEqual([
      "https://extra-one.example.test/simple/",
      "https://extra-two.example.test/simple/",
    ]);
    // uv has no index of its own: it follows pip, never the public index.
    expect(resolved.uv).toEqual(resolved.pip);
    expect(JSON.stringify(resolved.pip.index?.url)).not.toContain(SECRET);
  });

  it("lets [install] override [global], a later file override an earlier one, and the environment win", () => {
    const system = "[global]\nindex-url = https://system.example.test/simple/";
    const user =
      "[global]\nindex-url = https://user.example.test/simple/\n[install]\nindex-url = https://install.example.test/simple/";
    expect(resolvePythonIndexes({ pip: [system], uv: [] }, {}).pip.index?.url).toBe(
      "https://system.example.test/simple/",
    );
    expect(resolvePythonIndexes({ pip: [system, user], uv: [] }, {}).pip.index?.url).toBe(
      "https://install.example.test/simple/",
    );
    expect(
      resolvePythonIndexes(
        { pip: [system, user], uv: [] },
        { PIP_INDEX_URL: "https://env.example.test/simple/" },
      ).pip.index?.url,
    ).toBe("https://env.example.test/simple/");
  });

  it("reads uv's [[index]] tables with names, the default flag and named credentials", () => {
    const uvToml = [
      "[[index]]",
      'name = "internal"',
      'url = "https://nexus.example.test/repository/pypi-group/simple"',
      "default = true",
      "",
      "[[index]]",
      'name = "torch"',
      'url = "https://torch.example.test/whl/"',
      "explicit = true # only for packages that name it",
    ].join("\n");
    const resolved = resolvePythonIndexes(
      { pip: [], uv: [uvToml] },
      { UV_INDEX_INTERNAL_USERNAME: "bob", UV_INDEX_INTERNAL_PASSWORD: SECRET },
    );
    expect(resolved.uv.index).toEqual({
      url: NEXUS,
      name: "internal",
      credential: { kind: "basic", username: "bob", password: SECRET },
    });
    expect(resolved.uv.extras).toEqual([
      { url: "https://torch.example.test/whl/", name: "torch", explicit: true },
    ]);
    expect(resolved.pip).toEqual(resolved.uv);
  });

  it("reads uv's pip-compatible settings and its environment", () => {
    const compat =
      '[pip]\nindex-url = "https://compat.example.test/simple/"\nextra-index-url = [\n  "https://x.example.test/simple/",\n]';
    const resolved = resolvePythonIndexes({ pip: [], uv: [compat] }, {});
    expect(resolved.uv.index?.url).toBe("https://compat.example.test/simple/");
    expect(resolved.uv.extras.map((index) => index.url)).toEqual([
      "https://x.example.test/simple/",
    ]);
    const fromEnv = resolvePythonIndexes(
      { pip: [], uv: [compat] },
      {
        UV_DEFAULT_INDEX: "https://env.example.test/simple/",
        UV_INDEX: "named=https://named.example.test/simple/",
      },
    );
    expect(fromEnv.uv.index?.url).toBe("https://env.example.test/simple/");
    expect(fromEnv.uv.extras[0]).toEqual({
      url: "https://named.example.test/simple/",
      name: "named",
    });
  });

  it("keeps each tool's own configuration when both are configured", () => {
    const resolved = resolvePythonIndexes(
      {
        pip: ["[global]\nindex-url = https://pip.example.test/simple/"],
        uv: ['index-url = "https://uv.example.test/simple/"'],
      },
      {},
    );
    expect(resolved.pip.index?.url).toBe("https://pip.example.test/simple/");
    expect(resolved.uv.index?.url).toBe("https://uv.example.test/simple/");
  });

  it("refuses interpolated URLs, short or incomplete credentials and unparsable URLs", () => {
    const pipConf = [
      "[global]",
      "index-url = https://${NEXUS_HOST}/simple/",
      "extra-index-url = https://carol:short@a.example.test/simple/ https://dave:@b.example.test/simple/ not a url",
    ].join("\n");
    const resolved = resolvePythonIndexes({ pip: [pipConf], uv: [] }, {});
    // The configured default is refused: pip must not fall back to PyPI (review of #4877).
    expect(resolved.pip).toEqual({ extras: [], extraUnusable: true, defaultUnusable: true });
    expect(resolved.uv).toEqual({ extras: [], extraUnusable: true, defaultUnusable: true });
    expect(resolved.refusals).toMatchObject({
      "url-interpolated": 1,
      "credential-too-short": 1,
      "credential-incomplete": 1,
    });
  });

  it("refuses Keiko's own origin as an index", () => {
    const resolved = resolvePythonIndexes(
      { pip: ["[global]\nindex-url = http://localhost:1983/api/"], uv: [] },
      {},
      "http://127.0.0.1:1983",
    );
    expect(resolved.pip.index).toBeUndefined();
    expect(resolved.pip.defaultUnusable).toBe(true);
    expect(resolved.refusals).toEqual({ "url-own-origin": 1 });
  });
});

describe("resolvePythonIndexes index owner (#4885)", () => {
  const pip = "[global]\nindex-url = https://pip.corp.example/simple/\n";
  const uv = 'index-url = "https://uv.corp.example/simple/"\n';
  it.each([
    [[pip], [], "pip"],
    [[], [uv], "uv"],
    [[pip], [uv], "pip-and-uv"],
    [[], [], undefined],
  ] as const)("names whose configuration holds the index (%#)", (pipFiles, uvFiles, owner) => {
    const resolved = resolvePythonIndexes({ pip: pipFiles, uv: uvFiles }, {});
    expect(resolved.configuredBy).toBe(owner);
  });
});

describe("resolvePythonIndexes user info decoding (#4877)", () => {
  it("decodes percent-encoded user info and refuses an encoding that is not UTF-8", () => {
    const encoded = resolvePythonIndexes(
      {
        pip: [`[global]\nindex-url = https://a%40corp:${SECRET}%21@nexus.example.test/simple/`],
        uv: [],
      },
      {},
    );
    expect(encoded.pip.index?.credential).toEqual({
      kind: "basic",
      username: "a@corp",
      password: `${SECRET}!`,
    });
    for (const userinfo of [`u:${SECRET}%FF`, `u:${SECRET}%`, `u%zz:${SECRET}`]) {
      const refused = resolvePythonIndexes(
        { pip: [`[global]\nindex-url = https://${userinfo}@nexus.example.test/simple/`], uv: [] },
        {},
      );
      expect(refused.pip.index, userinfo).toBeUndefined();
      expect(refused.refusals, userinfo).toEqual({ "credential-incomplete": 1 });
    }
  });
});

// FU-1219-61.11: the provider names withheld from an arbitrary `${NAME}` of a repository file must
// not withhold uv's own variables, whose middle part is the name the person gave the index.
describe("resolvePythonIndexes uv index names that are also provider names", () => {
  const uvToml = (name: string): string =>
    `[[index]]\nname = "${name}"\nurl = "${NEXUS}"\ndefault = true\n`;

  it.each([
    ["aws", "AWS"],
    ["gateway", "GATEWAY"],
    ["azure-artifacts", "AZURE_ARTIFACTS"],
    ["corp.google", "CORP_GOOGLE"],
    ["keiko", "KEIKO"],
  ])("reads the credential of a uv index named %s", (name, key) => {
    const env = { [`UV_INDEX_${key}_USERNAME`]: "bob", [`UV_INDEX_${key}_PASSWORD`]: SECRET };
    const credential = { kind: "basic", username: "bob", password: SECRET };
    const fromFile = resolvePythonIndexes({ pip: [], uv: [uvToml(name)] }, env);
    expect(fromFile.uv.index).toEqual({ url: NEXUS, name, credential });
    expect(fromFile.refusals).toEqual({});
    const fromEnvironment = resolvePythonIndexes(NO_FILES, {
      ...env,
      UV_INDEX: `${name}=${NEXUS}`,
    });
    expect(fromEnvironment.uv.extras).toEqual([{ url: NEXUS, name, credential }]);
  });

  it("never takes a provider's or Keiko's own variable for such an index", () => {
    const resolved = resolvePythonIndexes(
      { pip: [], uv: [uvToml("aws")] },
      {
        AWS_USERNAME: "bob",
        AWS_PASSWORD: SECRET,
        AWS_SECRET_ACCESS_KEY: SECRET,
        KEIKO_GATEWAY_API_KEY: SECRET,
        UV_INDEX_GATEWAY_USERNAME: "bob",
        UV_INDEX_GATEWAY_PASSWORD: SECRET,
      },
    );
    expect(resolved.uv.index).toEqual({ url: NEXUS, name: "aws" });
  });
});

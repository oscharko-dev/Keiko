import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Buffer } from "node:buffer";
import { URL } from "node:url";
import { parse } from "yaml";

import { promoteLatest } from "../promote-latest.mjs";

const REPOSITORY = "oscharko-dev/Keiko";
const SHA = "a".repeat(40);
const BYTES = Buffer.alloc(64, 7);
const INTEGRITY = `sha512-${BYTES.toString("base64")}`;
const TARGETS = ["macos-arm64", "macos-x64", "windows-x64"];
const ASSETS = [
  "keiko-windows-x64-setup.exe",
  ...TARGETS.flatMap((target) => [
    `keiko-${target}.zip`,
    `keiko-${target}.standalone.zip`,
    `${target}-portable-manifest.json`,
    `${target}-SHA256SUMS.txt`,
  ]),
].map((name) => ({ name, state: "uploaded" }));
const ENV = {
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.invalid/token?api=1",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
  GITHUB_TOKEN: "github-token",
};

function statement(overrides = {}) {
  return {
    subject: [
      { name: "pkg:npm/%40oscharko-dev/keiko@1.14.0", digest: { sha512: BYTES.toString("hex") } },
    ],
    predicate: {
      buildDefinition: {
        externalParameters: {
          workflow: {
            ref: "refs/tags/v1.14.0",
            repository: `https://github.com/${REPOSITORY}`,
            path: ".github/workflows/release.yml",
          },
        },
        resolvedDependencies: [{ digest: { gitCommit: SHA } }],
      },
    },
    ...overrides,
  };
}

function world(overrides = {}) {
  return {
    tags: { latest: "1.13.0", next: "1.14.0" },
    githubLatest: "v1.13.0",
    release: {
      id: 7,
      tag_name: "v1.14.0",
      name: "Keiko 1.14.0 (Next)",
      draft: false,
      prerelease: false,
      assets: ASSETS,
    },
    statement: statement(),
    refuse: undefined,
    writes: [],
    ...overrides,
  };
}

function answer(body, status = 200) {
  return { ok: status < 300, status, json: () => Promise.resolve(body) };
}

function attestations(state) {
  const payload = Buffer.from(JSON.stringify(state.statement)).toString("base64");
  return answer({
    attestations: [
      { predicateType: "https://slsa.dev/provenance/v1", bundle: { dsseEnvelope: { payload } } },
    ],
  });
}

function registry(state, url, init) {
  if (url.includes("/oidc/token/exchange/"))
    return state.refuse === "exchange" ? answer({}, 403) : answer({ token: "npm-token" });
  if (init.method === "PUT") {
    state.writes.push(["npm", init.headers.authorization, init.body]);
    if (state.refuse === "npm") return answer({}, 403);
    state.tags.latest = JSON.parse(init.body);
    return answer({});
  }
  if (url.endsWith("/dist-tags")) return answer({ ...state.tags });
  if (url.includes("/attestations/")) return attestations(state);
  return answer({ dist: { integrity: INTEGRITY } });
}

function github(state, url, init) {
  if (init.method === "PATCH") {
    const change = JSON.parse(init.body);
    state.writes.push(["github", change]);
    if (state.refuse === "github") return answer({}, 403);
    state.githubLatest = state.release.tag_name;
    state.release = { ...state.release, name: change.name };
    return answer(state.release);
  }
  if (url.endsWith("/releases/latest")) return answer({ tag_name: state.githubLatest });
  if (url.includes("/git/ref/tags/")) return answer({ object: { type: "commit", sha: SHA } });
  return answer(state.release);
}

function run(state, version = "1.14.0") {
  const lines = [];
  const fetch = (input, init = {}) => {
    const url = String(input);
    if (url.startsWith("https://oidc.invalid/")) {
      expect(new URL(url).searchParams.get("audience")).toBe("npm:registry.npmjs.org");
      return Promise.resolve(answer({ value: "id-token" }));
    }
    const handler = url.startsWith("https://registry.npmjs.org/") ? registry : github;
    return Promise.resolve(handler(state, url, init));
  };
  const promise = promoteLatest({
    version,
    repository: REPOSITORY,
    env: ENV,
    fetch,
    wait: () => Promise.resolve(),
    log: (line) => lines.push(line),
  });
  return { promise, lines };
}

describe("promote the next release to latest", () => {
  it("moves npm first, then GitHub Latest, and drops the Next suffix", async () => {
    const state = world();
    const { promise, lines } = run(state);
    await promise;
    expect(state.writes).toEqual([
      ["npm", "Bearer npm-token", '"1.14.0"'],
      ["github", { make_latest: "true", name: "Keiko 1.14.0" }],
    ]);
    expect(state.tags).toEqual({ latest: "1.14.0", next: "1.14.0" });
    expect(lines.at(-1)).toContain("PASS");
    expect(lines.join("\n")).not.toContain("npm-token");
  });

  it("does only what is left on a second run", async () => {
    const state = world({ tags: { latest: "1.14.0", next: "1.14.0" } });
    await run(state).promise;
    expect(state.writes.map(([kind]) => kind)).toEqual(["github"]);
    state.writes.length = 0;
    await run(state).promise;
    expect(state.writes).toEqual([]);
  });

  it.each([
    ["a version that is not stable", {}, "1.14.0-rc.1", "stable version"],
    [
      "a version that is not on next",
      { tags: { latest: "1.13.0", next: "1.15.0" } },
      "1.14.0",
      "next",
    ],
    [
      "a step backwards on npm",
      { tags: { latest: "1.15.0", next: "1.14.0" } },
      "1.14.0",
      "backwards",
    ],
    ["a step backwards on GitHub", { githubLatest: "v1.15.0" }, "1.14.0", "backwards"],
    [
      "a release without its downloads",
      { release: { ...world().release, assets: ASSETS.slice(1) } },
      "1.14.0",
      "keiko-windows-x64-setup.exe",
    ],
    ["a draft", { release: { ...world().release, draft: true } }, "1.14.0", "public"],
    [
      "provenance of other bytes",
      {
        statement: statement({
          subject: [{ name: "pkg:npm/%40oscharko-dev/keiko@1.14.0", digest: { sha512: "00" } }],
        }),
      },
      "1.14.0",
      "provenance",
    ],
    [
      "provenance of another commit",
      {
        statement: statement({
          predicate: {
            buildDefinition: {
              ...statement().predicate.buildDefinition,
              resolvedDependencies: [{ digest: { gitCommit: "b".repeat(40) } }],
            },
          },
        }),
      },
      "1.14.0",
      "provenance",
    ],
  ])("refuses %s and writes nothing", async (_label, overrides, version, reason) => {
    const state = world(overrides);
    await expect(run(state, version).promise).rejects.toThrow(reason);
    expect(state.writes).toEqual([]);
  });

  it("leaves GitHub untouched when npm refuses the token or the tag", async () => {
    for (const refuse of ["exchange", "npm"]) {
      const state = world({ refuse });
      await expect(run(state).promise).rejects.toThrow("403");
      expect(state.githubLatest).toBe("v1.13.0");
      expect(state.writes.filter(([kind]) => kind === "github")).toEqual([]);
    }
  });

  it("reports a refused GitHub write after npm has moved", async () => {
    const state = world({ refuse: "github" });
    await expect(run(state).promise).rejects.toThrow("403");
    expect(state.tags.latest).toBe("1.14.0");
  });
});

describe("promote-latest workflow", () => {
  const workflow = parse(
    readFileSync(
      resolve(import.meta.dirname, "../../.github/workflows/promote-latest.yml"),
      "utf8",
    ),
  );
  const job = workflow.jobs.promote;

  it("runs only by hand, on dev, for an allowlisted owner", () => {
    expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
    expect(job.if).toContain("github.ref == 'refs/heads/dev'");
    expect(job.if).toContain("!endsWith(github.triggering_actor, '[bot]')");
    expect(job.if).toContain(
      "contains(fromJSON(vars.KEIKO_RELEASE_OWNER_GITHUB_LOGINS), github.triggering_actor)",
    );
    expect(job.environment).toEqual({ name: "release-tagging", deployment: false });
  });

  it("holds no secret and passes the version only through the environment", () => {
    const text = JSON.stringify(workflow);
    expect(text).not.toContain("secrets.");
    expect(job.permissions).toEqual({ contents: "write", "id-token": "write" });
    for (const step of job.steps) expect(step.run ?? "").not.toContain("${{");
  });
});

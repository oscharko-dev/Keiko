import { readFileSync } from "node:fs";
import { URL } from "node:url";

import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import {
  ADVISORY_MARKER,
  affectedPins,
  issueBody,
  pinnedVersions,
  watch,
} from "../action-advisory-watch.mjs";
import { checkProperty } from "../../tests/support/property-testing.ts";
import { defaultSeams } from "../check-dependency-currency.mjs";
import { WATCH_AUTHOR, WATCH_MARKER, restApi } from "../opencode-release-watch-issue.mjs";

const ID = "GHSA-r4rr-x8p7-qv2x";
const REPOSITORY_URL = `https://github.com/github/codeql-action/security/advisories/${ID}`;
const CODEQL = { repository: "github/codeql-action", version: "4.39.6" };

function workflow(version = "v4.39.6") {
  const uses = `github/codeql-action/init@${"a".repeat(40)}`;
  return [{ name: "x.yml", text: `jobs:\n  a:\n    steps:\n      - uses: ${uses} # ${version}\n` }];
}

// The published advisory as github.com shows it (published 2026-12-14).
function codeqlAdvisory(overrides = {}) {
  return {
    ghsa_id: ID,
    vulnerabilities: [
      { package: { ecosystem: "actions" }, vulnerable_version_range: "< 3.39.7" },
      { package: { ecosystem: "actions" }, vulnerable_version_range: ">= 4.0.0, < 4.39.7" },
    ],
    ...overrides,
  };
}

function advisoryApi({ database = [], repository = [] }) {
  const paths = [];
  const api = async (method, path) => {
    paths.push(`${method} ${path}`);
    return path.startsWith("advisories?") ? database : repository;
  };
  return { api, paths };
}

function issueApi(open) {
  const writes = [];
  const api = async (method, path, body) => {
    if (method === "GET") return open;
    writes.push({ method, path, body });
    return { number: 9 };
  };
  return { api, writes };
}

function openIssue(marker, number = 5) {
  return { number, state: "open", user: { login: WATCH_AUTHOR }, body: `${marker}\ntext` };
}

describe("action-advisory-watch", () => {
  it("finds the advisory the repository published and the database does not hold", async () => {
    const { api, paths } = advisoryApi({ repository: [codeqlAdvisory()] });
    expect(await affectedPins(api, [CODEQL])).toEqual([{ ...CODEQL, id: ID, url: REPOSITORY_URL }]);
    expect(paths).toEqual([
      "GET advisories?ecosystem=actions&affects=github%2Fcodeql-action%404.39.6&per_page=100",
      "GET repos/github/codeql-action/security-advisories?state=published&per_page=100",
    ]);
  });

  it("is clean once the pin carries the fix, and in the fixed 3.x line", async () => {
    const { api } = advisoryApi({ repository: [codeqlAdvisory()] });
    for (const version of ["4.39.7", "3.39.7"]) {
      expect(await affectedPins(api, [{ ...CODEQL, version }])).toEqual([]);
    }
  });

  it("ignores an advisory for another package of the action's repository", async () => {
    const vulnerabilities = [
      { package: { ecosystem: "npm", name: "x" }, vulnerable_version_range: "< 9.0.0" },
    ];
    const { api } = advisoryApi({ repository: [codeqlAdvisory({ vulnerabilities })] });
    expect(await affectedPins(api, [CODEQL])).toEqual([]);
  });

  it.each([
    ["the action's own name", "@github/CodeQL-Action"],
    ["the name of the action's npm package", "codeql"],
    ["no name", undefined],
    ["another name, but under no ecosystem", "x", ""],
    ["another name, but under other", "x", "other"],
  ])("keeps an advisory filed with %s", async (_label, name, ecosystem = "npm") => {
    const vulnerabilities = [{ package: { ecosystem, name }, vulnerable_version_range: "< 9.0.0" }];
    const { api } = advisoryApi({ repository: [codeqlAdvisory({ vulnerabilities })] });
    expect(await affectedPins(api, [CODEQL])).toHaveLength(1);
  });

  it("links an advisory the repository does not show to the database", async () => {
    const { api } = advisoryApi({ database: [{ ghsa_id: ID }] });
    expect(await affectedPins(api, [CODEQL])).toMatchObject([
      { url: `https://github.com/advisories/${ID}` },
    ]);
  });

  it("names an advisory once when both sources hold it, and skips a withdrawn one", async () => {
    const both = advisoryApi({ database: [{ ghsa_id: ID }], repository: [codeqlAdvisory()] });
    expect(await affectedPins(both.api, [CODEQL])).toEqual([
      { ...CODEQL, id: ID, url: REPOSITORY_URL },
    ]);
    const withdrawn = advisoryApi({
      database: [{ ghsa_id: ID, withdrawn_at: "2026-12-20T00:00:00Z" }],
    });
    expect(await affectedPins(withdrawn.api, [CODEQL])).toEqual([]);
  });

  it.each([
    ["an unreadable range", [{ vulnerable_version_range: "all before the fix" }]],
    ["two lines in one range", [{ vulnerable_version_range: "< 3.39.7, >= 4.0.0, < 4.39.7" }]],
    ["two lines that exclude each other", [{ vulnerable_version_range: "< 3.39.7, >= 4.0.0" }]],
    ["two upper bounds", [{ vulnerable_version_range: "< 3.39.7, < 4.39.7" }]],
    ["two single versions", [{ vulnerable_version_range: "= 4.39.5, = 4.39.6" }]],
    ["no affected versions at all", []],
  ])("reports an advisory with %s, so a person judges it", async (_label, vulnerabilities) => {
    const { api } = advisoryApi({ repository: [codeqlAdvisory({ vulnerabilities })] });
    expect(await affectedPins(api, [CODEQL])).toHaveLength(1);
  });

  it("judges every readable range like a comparison of numbers", async () => {
    const part = (random) => random.integer(0, 3);
    const number = ([major, minor, patch]) => major * 100 + minor * 10 + patch;
    const holds = { "<": (a, b) => a < b, "<=": (a, b) => a <= b, ">": (a, b) => a > b };
    holds[">="] = (a, b) => a >= b;
    const universe = Array.from({ length: 600 }, (_unused, value) => value);
    let clean = 0;
    await checkProperty({
      name: "advisory ranges",
      generate: (random) => ({
        version: [part(random), part(random), part(random)],
        bounds: Array.from({ length: random.integer(1, 3) }, () => ({
          operator: random.pick(Object.keys(holds)),
          at: [random.integer(1, 3), part(random), part(random)],
        })),
      }),
      property: async ({ version, bounds }) => {
        const range = bounds.map(({ operator, at }) => `${operator} ${at.join(".")}`).join(", ");
        const meets = (value) =>
          bounds.every(({ operator, at }) => holds[operator](value, number(at)));
        const kinds = bounds.map(({ operator }) => operator[0]);
        const readable = new Set(kinds).size === kinds.length && universe.some(meets);
        const { api } = advisoryApi({
          repository: [codeqlAdvisory({ vulnerabilities: [{ vulnerable_version_range: range }] })],
        });
        const found = await affectedPins(api, [{ ...CODEQL, version: version.join(".") }]);
        expect(found).toHaveLength(!readable || meets(number(version)) ? 1 : 0);
        if (found.length === 0) clean += 1;
      },
    });
    expect(clean).toBeGreaterThan(0);
  });

  it("reads advisories from the whole API and issues from this repository", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => globalThis.Response.json([]));
    const env = { GH_TOKEN: "t", GITHUB_REPOSITORY: "o/r" };
    try {
      await restApi(env, "global")("GET", "advisories?x=1");
      await restApi(env)("GET", "issues");
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        "https://api.github.com/advisories?x=1",
        "https://api.github.com/repos/o/r/issues",
      ]);
    } finally {
      fetch.mockRestore();
    }
    const source = readFileSync(new URL("../action-advisory-watch.mjs", import.meta.url), "utf8");
    expect(source).toContain('globalApi: restApi(process.env, "global")');
    expect(source).toContain("issueApi: restApi(process.env),");
  });

  it.each([
    ["an answer that is no list", { message: "moved" }, /did not answer with a list/u],
    ["a full page", Array.from({ length: 100 }, () => codeqlAdvisory()), /full page/u],
    ["an advisory without a valid id", [codeqlAdvisory({ ghsa_id: "x](y)" })], /no valid id/u],
  ])("fails and writes nothing on %s", async (_label, repository, message) => {
    const issues = issueApi([openIssue(ADVISORY_MARKER)]);
    const { api } = advisoryApi({ repository });
    await expect(
      watch({ files: workflow(), globalApi: api, issueApi: issues.api }),
    ).rejects.toThrow(message);
    expect(issues.writes).toEqual([]);
  });

  it("files its issue, updates it, and closes it when no pin is affected", async () => {
    const affected = advisoryApi({ repository: [codeqlAdvisory()] }).api;
    const clean = advisoryApi({}).api;
    const body = issueBody([{ ...CODEQL, id: ID, url: REPOSITORY_URL }]);
    expect(body.split("\n")[0]).toBe(ADVISORY_MARKER);
    expect(body).toContain(`[${ID}](${REPOSITORY_URL})`);

    // The other watch's open issue is never taken for this one.
    const first = issueApi([openIssue(WATCH_MARKER)]);
    expect(await watch({ files: workflow(), globalApi: affected, issueApi: first.api })).toBe(
      "1 pinned actions, 1 advisories, issue: created",
    );
    expect(first.writes).toMatchObject([{ method: "POST", path: "issues", body: { body } }]);

    const second = issueApi([openIssue(WATCH_MARKER, 4), openIssue(ADVISORY_MARKER)]);
    await watch({ files: workflow(), globalApi: affected, issueApi: second.api });
    expect(second.writes).toMatchObject([{ method: "PATCH", path: "issues/5", body: { body } }]);

    const third = issueApi([openIssue(WATCH_MARKER, 4), openIssue(ADVISORY_MARKER)]);
    await watch({ files: workflow(), globalApi: clean, issueApi: third.api });
    expect(third.writes.at(-1)).toMatchObject({ path: "issues/5", body: { state: "closed" } });

    const fourth = issueApi([openIssue(WATCH_MARKER, 4)]);
    await watch({ files: workflow(), globalApi: clean, issueApi: fourth.api });
    expect(fourth.writes).toEqual([]);
  });

  it("judges every action the workflows really pin, and refuses a pin without a version", () => {
    const files = defaultSeams().readWorkflows();
    expect(pinnedVersions(files).map(({ repository }) => repository)).toContain(
      "github/codeql-action",
    );
    expect(() => pinnedVersions(workflow("main"))).toThrow(/without a version comment/u);
    expect(() => pinnedVersions([])).toThrow(/no pinned action/u);
  });

  it("runs daily beside the lockfile scan and writes only from the default branch", () => {
    const { jobs, on } = parse(
      readFileSync(
        new globalThis.URL("../../.github/workflows/osv-scanner.yml", import.meta.url),
        "utf8",
      ),
    );
    expect(on.schedule).toHaveLength(1);
    expect(jobs["action-advisories"]).toMatchObject({
      if: "${{ github.event_name == 'schedule' || github.ref == 'refs/heads/dev' }}",
      permissions: { contents: "read", issues: "write" },
    });
    expect(jobs["action-advisories"].needs).toBeUndefined();
    expect(jobs["action-advisories"].steps.at(-1)).toMatchObject({
      env: { GH_TOKEN: "${{ github.token }}" },
      run: "node scripts/action-advisory-watch.mjs",
    });
  });
});

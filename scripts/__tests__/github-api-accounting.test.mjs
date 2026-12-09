import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  GRADES,
  buildLedger,
  checkLedger,
  gradeOperation,
  validateRules,
} from "../testing/github-chat-lab/openapi-grades.mjs";
import {
  checkAccounting,
  checkSentRoutes,
  checkTrackedManifest,
  readTrackedAccounting,
  registeredRoutes,
} from "../testing/github-chat-lab/openapi-inventory.mjs";
import {
  providerSources,
  sentIdentities,
} from "../testing/github-chat-lab/openapi-sent-routes.mjs";

const COVERAGE = new URL("../../docs/local-knowledge/github-api-coverage/", import.meta.url);
const read = (name) => JSON.parse(readFileSync(new URL(name, COVERAGE), "utf8"));
const manifest = read("manifest.json");
const rules = read("grading-rules.json");
const ledgerOnDisk = read("accounting-ledger.json");

const READ = "GET /repos/{owner}/{repo}/issues/{issue_number}";
const WRITE = "POST /repos/{owner}/{repo}/issues";
const routes = new Map([
  [READ, ["github.issue"]],
  [WRITE, ["governed-write"]],
]);
const inputs = { manifest, rules, routes };
const fresh = () => structuredClone(buildLedger(inputs));
const failure = (change) => {
  const ledger = fresh();
  change(ledger);
  return () => checkLedger({ ledger, ...inputs });
};
const first = (ledger) => ledger.operations["GET /meta"];

describe("GitHub API accounting grades", () => {
  it("grades every operation on every deployment with a known grade and a reason", () => {
    const ledger = fresh();
    expect(Object.keys(ledger.operations)).toHaveLength(manifest.operationCount);
    for (const variants of Object.values(ledger.operations)) {
      expect(Object.keys(variants)).toEqual(manifest.sources.map(({ id }) => id));
      for (const entry of Object.values(variants)) {
        const [grade, key] = entry.split("|");
        expect(GRADES).toContain(grade);
        expect(ledger.reasons[key]).toMatch(/\S/);
      }
    }
    for (const count of Object.values(ledger.counts))
      expect(Object.values(count).reduce((sum, value) => sum + value, 0)).toBe(
        manifest.operationCount,
      );
  });

  it("applies the rules in order: absent, registered route, path rule, family", () => {
    const context = { rules, routes };
    expect(gradeOperation(context, READ, undefined).grade).toBe("unavailable");
    expect(gradeOperation(context, READ, "issues")).toMatchObject({
      grade: "executable",
      key: "keiko:github.issue",
    });
    expect(gradeOperation(context, "GET /repos/{owner}/{repo}/hooks", "repos").grade).toBe(
      "not-planned",
    );
    expect(gradeOperation(context, "GET /app", "apps").grade).toBe("unavailable");
    expect(gradeOperation(context, "GET /apps/{app_slug}", "apps").grade).toBe("deferred");
    expect(
      gradeOperation(context, "GET /enterprises/{enterprise}/x", "enterprise-admin").grade,
    ).toBe("not-planned");
  });

  it("matches the ledger recorded on disk when the registry has the recorded routes", () => {
    expect(ledgerOnDisk.inventorySha256).toBe(manifest.inventorySha256);
    expect(() => validateRules(rules, manifest)).not.toThrow();
  });

  it("matches the tracked ledger and README totals to the production routes", async () => {
    const tracked = await checkTrackedManifest();
    await expect(checkAccounting(tracked)).resolves.toMatchObject({
      counts: ledgerOnDisk.counts,
    });
  });

  // The same five routes checkFailures.test.ts pins to what a full analysis reads.
  it("names github.check-failures on every route its analysis reads", () => {
    const analysis = [
      "GET /repos/{owner}/{repo}/actions/jobs/{job_id}",
      "GET /repos/{owner}/{repo}/check-runs/{check_run_id}/annotations",
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs",
      "GET /repos/{owner}/{repo}/commits/{ref}/status",
      "GET /repos/{owner}/{repo}/pulls/{pull_number}",
    ];
    for (const identity of analysis)
      for (const entry of Object.values(ledgerOnDisk.operations[identity]))
        expect(entry).toMatch(/^executable\|keiko:(?:[a-z.-]+\+)*github\.check-failures(?:\+|$)/u);
  });

  // The routes the release publication, branch deletion and merge preflight read beyond their
  // primary route; release.test.ts, branchDeletion.test.ts and mergePull.test.ts pin the reads.
  it.each([
    ["GET /repos/{owner}/{repo}/git/ref/{ref}", ["github.publish-release"]],
    ["GET /repos/{owner}/{repo}/git/tags/{tag_sha}", ["github.publish-release"]],
    [
      "GET /repos/{owner}/{repo}/branches/{branch}",
      ["github.delete-branch", "github.merge-pull-request"],
    ],
    ["GET /repos/{owner}/{repo}/rules/branches/{branch}", ["github.merge-pull-request"]],
    ["GET /repos/{owner}/{repo}/actions/runs/{run_id}", ["github.rerun-failed-jobs"]],
    ["GET /repos/{owner}/{repo}/issues/comments/{comment_id}", ["github.comment-issue"]],
  ])("names the tools that read %s", (identity, tools) => {
    for (const entry of Object.values(ledgerOnDisk.operations[identity]))
      expect(entry).toBe(`executable|keiko:${tools.join("+")}`);
  });

  it("rejects a stale tracked ledger count and stale README totals", async () => {
    const tracked = await checkTrackedManifest();
    const recorded = await readTrackedAccounting();
    const stale = structuredClone(ledgerOnDisk);
    stale.counts["api.github.com"].executable -= 1;
    stale.counts["api.github.com"].deferred += 1;
    await expect(
      checkAccounting(tracked, { ...recorded, ledgerText: JSON.stringify(stale) }),
    ).rejects.toThrow("ledger-drift");
    const readme = recorded.readme.replace(/(\| api\.github\.com \|\s+)\d+/u, "$135");
    expect(readme).not.toBe(recorded.readme);
    await expect(checkAccounting(tracked, { ...recorded, readme })).rejects.toThrow(
      "readme-accounting",
    );
  });
});

describe("GitHub API accounting fails closed", () => {
  it("accepts an unchanged ledger", () => {
    expect(failure(() => undefined)).not.toThrow();
  });

  it("rejects a missing grade", () => {
    expect(
      failure((ledger) => Reflect.deleteProperty(ledger.operations[READ], "api.github.com")),
    ).toThrow("missing-grade");
    expect(failure((ledger) => Reflect.deleteProperty(ledger.operations, READ))).toThrow(
      "ledger-operations",
    );
  });

  it("rejects an unknown grade and a missing reason", () => {
    expect(failure((ledger) => (first(ledger).ghec = "maybe|absent-from-description"))).toThrow(
      "unknown-grade",
    );
    expect(failure((ledger) => (first(ledger).ghec = "deferred|no-such-reason"))).toThrow(
      "missing-reason",
    );
  });

  it("rejects an executable grade without a route", () => {
    expect(
      failure((ledger) => {
        first(ledger).ghec = "executable|keiko:invented";
        ledger.reasons["keiko:invented"] = "Invented.";
      }),
    ).toThrow("route-grade");
  });

  it("rejects a registered route without the executable grade", () => {
    expect(
      failure((ledger) => {
        ledger.operations[WRITE]["api.github.com"] = "deferred|family:issues";
      }),
    ).toThrow("route-grade");
  });

  it("rejects path rules without a selector, with unknown families or malformed selectors", () => {
    const withRule = (change) => {
      const copy = structuredClone(rules);
      change(copy.pathRules[0]);
      return () => validateRules(copy, manifest);
    };
    expect(withRule(() => undefined)).not.toThrow();
    expect(withRule((rule) => (rule.families = ["app"]))).toThrow("path-rule-families");
    expect(withRule((rule) => (rule.families = []))).toThrow("path-rule-families");
    expect(withRule((rule) => (rule.families = ["apps"]))).not.toThrow();
    expect(
      withRule((rule) => {
        delete rule.prefixes;
      }),
    ).toThrow("path-rule-selector");
    expect(withRule((rule) => (rule.prefixes = []))).toThrow("path-rule-selector");
    expect(withRule((rule) => (rule.prefixes = "/app"))).toThrow("path-rule-selector");
    expect(withRule((rule) => (rule.segments = [1]))).toThrow("path-rule-selector");
  });

  it("rejects a family without a rule, an invalid rule grade and ledger drift", () => {
    const missing = structuredClone(rules);
    Reflect.deleteProperty(missing.families, "issues");
    expect(() => validateRules(missing, manifest)).toThrow("family-without-rule");
    const invalid = structuredClone(rules);
    invalid.families.issues.grade = "executable";
    expect(() => validateRules(invalid, manifest)).toThrow("family-rule");
    expect(failure((ledger) => (ledger.reasons["family:issues"] = "changed"))).toThrow(
      "ledger-drift",
    );
  });

  // The provider sends GET actions/runs/{run_id} (re-run read and readback), comment, review and
  // reply readbacks; an unregistered one is graded deferred and Chat calls it not supported (#4659).
  describe("routes the provider code sends", () => {
    const RUN = "GET /repos/{owner}/{repo}/actions/runs/{run_id}";
    const sentFixture = [
      {
        name: "sent.ts",
        text: [
          "const a = `actions/runs/${String(run)}`;",
          'const b = "issues/comments/" + String(id);',
          "const c = `pulls/comments/${String(id)}`;",
          "const d = `pulls/${String(n)}/reviews/${String(r)}`;",
        ].join("\n"),
      },
    ];
    const without = (identity) => {
      const routes = registeredRoutes();
      routes.delete(identity);
      return routes;
    };

    it("are all registered routes, so each is graded executable", async () => {
      const sources = await providerSources();
      expect(sources.length).toBeGreaterThan(30);
      expect(() => checkSentRoutes(manifest, registeredRoutes(), sources)).not.toThrow();
    });

    it("finds the re-run read in the provider code instead of a hand list", async () => {
      const sent = sentIdentities(await providerSources(), Object.keys(manifest.operations));
      expect(sent.get("actions/runs/{}")).toContain(RUN);
    });

    it.each([
      RUN,
      "GET /repos/{owner}/{repo}/issues/comments/{comment_id}",
      "GET /repos/{owner}/{repo}/pulls/comments/{comment_id}",
      "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}",
    ])("fails when the sent route %s is not a registered route", (identity) => {
      expect(() => checkSentRoutes(manifest, without(identity), sentFixture)).toThrow(
        "sent-route-not-executable",
      );
    });

    it("fails for a route a new provider file sends that no operation registers", () => {
      const text = "export const p = (id: number) => `actions/runs/${String(id)}/logs`;";
      expect(() =>
        checkSentRoutes(manifest, registeredRoutes(), [{ name: "new.ts", text }]),
      ).toThrow("sent-route-not-executable");
    });

    it("ignores text that is not a route", () => {
      const text = 'export const a = "issues/ and pulls/ differ"; export const b = "x/y";';
      expect(() =>
        checkSentRoutes(manifest, registeredRoutes(), [{ name: "prose.ts", text }]),
      ).not.toThrow();
    });
  });
});

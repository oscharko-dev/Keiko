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
});

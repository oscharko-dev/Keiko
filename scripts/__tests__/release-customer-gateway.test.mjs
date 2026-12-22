import { Buffer } from "node:buffer";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addDependentProject,
  gatewayDefects,
  installationPlan,
  leakedLogins,
  stepsFor,
  unexplainedLogins,
  writeLogin,
} from "../testing/release-lab/customer-gateway.mjs";

const PERSON = { user: "reader", password: "synthetic-login-of-a-test" };
const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function step(proves, done, answer = "") {
  return { proves, done, answer };
}

const VALID_STEPS = ["check", "read-manifest", "add-package", "check-added-package"];
const VALID = {
  ...{ login: "valid", state: "succeeded" },
  results: VALID_STEPS.map((proves) => step(proves, true)),
};
const refused = (login, answer) => ({
  ...{ login, state: "succeeded" },
  results: [step("check", false, answer)],
});

describe("the artifact gateway case", () => {
  it("finds nothing wrong when only the valid login installs, and names bare refusals", () => {
    const answers = [
      VALID,
      refused("expired", "Your login has expired."),
      refused("wrong", "npm install failed (exit 1)"),
    ];
    expect(gatewayDefects(answers, [])).toEqual([]);
    expect(unexplainedLogins(answers)).toEqual(["wrong"]);
  });

  it("names a missing package, a refusal before the gateway and a way around it", () => {
    const answers = [
      { ...VALID, results: [...VALID.results.slice(0, 3), step("check-added-package", false)] },
      refused("wrong", "its credential was refused; dependency installation refused"),
      { ...refused("missing", ""), results: [{ ...step("check", false), installed: true }] },
    ];
    expect(gatewayDefects(answers, ["state"])).toEqual([
      "login-in-state",
      "valid:check-added-package-failed",
      "wrong:check-not-measured",
      "missing:check-installed-all-the-same",
    ]);
  });

  it("never calls a case complete that ended early or never", () => {
    const answers = [
      { ...refused("missing", "npm install failed (exit 1)"), state: "running" },
      { ...VALID, state: "failed", results: VALID.results.slice(0, 2) },
      { ...refused("expired", ""), results: [] },
      refused("wrong", "npm install timed-out (exit none)"),
    ];
    expect(gatewayDefects(answers, [])).toEqual([
      "missing:run-did-not-end",
      "valid:run-not-succeeded",
      "valid:add-package-not-measured",
      "valid:check-added-package-not-measured",
      "expired:check-not-measured",
      "wrong:check-not-measured",
    ]);
  });

  it("does not take a word in a folder's name for an explanation", () => {
    const answer = "npm error ETIMEDOUT C:\\lab\\login-missing\\package.json";
    expect(unexplainedLogins([refused("missing", answer)])).toEqual(["missing"]);
  });

  it("finds a login in plain and in encoded form and leaves clean places out", () => {
    const encoded = Buffer.from(`${PERSON.user}:${PERSON.password}`).toString("base64");
    const places = {
      state: [Buffer.from("nothing here"), Buffer.from(`x ${PERSON.password} y`)],
      "model-request": [`_auth=${encoded}`],
      "command-line": [`npm install --user ${PERSON.user}`],
    };
    expect(leakedLogins(places, [PERSON])).toEqual(["state", "model-request"]);
  });

  it("writes the login into the person's own file and no login when there is none", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-gateway-login-"));
    roots.push(root);
    const written = () => readFileSync(join(root, ".npmrc"), "utf8");
    writeLogin(root, "http://127.0.0.1:8081/", PERSON);
    expect(leakedLogins({ npm: [written()] }, [PERSON])).toEqual(["npm"]);
    writeLogin(root, "http://127.0.0.1:8081/", undefined);
    expect(written()).not.toContain(PERSON.user);
    expect(written()).toContain("registry=http://127.0.0.1:8081/repository/");
  });

  it("asks for every step once and judges each by the disk or the decoded answer", () => {
    const plan = installationPlan("root", [
      { proves: "a", call: () => ({ name: "first", arguments: {} }), done: () => false },
      {
        proves: "b",
        call: ({ digest }) => ({ name: "second", arguments: { digest } }),
        done: (root, result) => root === "root" && result.ok,
      },
    ]);
    expect(plan.next()).toEqual({ name: "first", arguments: "{}" });
    const second = { name: "second", arguments: '{"digest":"abc"}' };
    expect(plan.next({ digest: "abc" }, { content: "refused" })).toEqual(second);
    expect(plan.next({ ok: true }, { content: "fine" })).toBeUndefined();
    expect(plan.results).toEqual([step("a", false, "refused"), step("b", true, "fine")]);
  });

  it("adds a second package to the manifest of the project it creates", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-gateway-project-"));
    roots.push(root);
    addDependentProject(join(root, "project"), "project-1");
    const manifest = readFileSync(join(root, "project", "package.json"), "utf8");
    const plan = installationPlan(join(root, "project"), stepsFor("valid"));
    plan.next();
    plan.next({ status: "completed" });
    const call = plan.next({ read: { digest: "d" } });
    const { edits, files } = JSON.parse(call.arguments).changeset;
    expect(files).toEqual([{ file: "package.json", expectedContentHash: "d" }]);
    expect(manifest.split(edits[0].oldString)).toHaveLength(2);
    const changed = JSON.parse(manifest.replace(edits[0].oldString, edits[0].newString));
    expect(changed.dependencies).toEqual({ "left-pad": "1.3.0", "is-number": "7.0.0" });
    // A check without its package on the disk is no installation, whatever it answered.
    expect(plan.results.map(({ done }) => done)).toEqual([false, true]);
  });
});

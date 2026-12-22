import { Buffer } from "node:buffer";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  gatewayDefects,
  installationPlan,
  leakedLogins,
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

const REFUSED_PIP = step("pip-install", false, "You have no permission to read this package.");
const VALID = {
  ...{ login: "valid", state: "succeeded", offersShell: true },
  results: [step("npm-install", true), step("test", true), step("pip-install", true)],
};
const refused = (login, answer) => ({
  ...{ login, state: "succeeded", offersShell: true },
  results: [step("npm-install", false, answer), step("pip-install", false, answer)],
});

describe("the artifact gateway case", () => {
  it("finds nothing wrong when the valid login installs and every other one is explained", () => {
    const explained = "npm error code E401\nnpm error Your login has expired.";
    expect(gatewayDefects([VALID, refused("expired", explained)], [])).toEqual([]);
  });

  it("names a missing package, a bare status code and a way around the gateway", () => {
    const answers = [
      { ...VALID, results: [step("npm-install", false), ...VALID.results.slice(1)] },
      refused("wrong", "npm error code E401"),
      {
        ...refused("missing", "Sign in first."),
        results: [step("npm-install", true), REFUSED_PIP],
      },
    ];
    expect(gatewayDefects(answers, ["state"])).toEqual([
      "login-in-state",
      "valid:npm-install-failed",
      "wrong:npm-install-unexplained",
      "wrong:pip-install-unexplained",
      "missing:npm-install-succeeded",
    ]);
  });

  it("never calls a case complete that ended early or had no shell to install with", () => {
    const answers = [
      { ...VALID, state: "failed", results: VALID.results.slice(0, 1) },
      { ...refused("expired", ""), results: [] },
      { ...refused("wrong", "You have no permission to use this tool."), offersShell: false },
    ];
    expect(gatewayDefects(answers, [])).toEqual([
      "valid:run-not-succeeded",
      "valid:test-not-measured",
      "valid:pip-install-not-measured",
      "expired:npm-install-not-measured",
      "expired:pip-install-not-measured",
      "wrong:shell-not-offered",
    ]);
  });

  it("does not take a word in a folder's name for an explanation", () => {
    const answer = "npm error ETIMEDOUT C:\\lab\\login-missing\\package.json";
    expect(gatewayDefects([refused("missing", answer)], [])).toEqual([
      "missing:npm-install-unexplained",
      "missing:pip-install-unexplained",
    ]);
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

  it("writes the login into the person's own files and no login when there is none", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-gateway-login-"));
    roots.push(root);
    const written = () => [
      readFileSync(join(root, ".npmrc"), "utf8"),
      readFileSync(join(root, "pip", "pip.ini"), "utf8"),
    ];
    writeLogin(root, root, "http://127.0.0.1:8081/", PERSON);
    expect(leakedLogins({ npm: [written()[0]], pip: [written()[1]] }, [PERSON])).toEqual([
      "npm",
      "pip",
    ]);
    writeLogin(root, root, "http://127.0.0.1:8081/", undefined);
    expect(written().join("")).not.toContain(PERSON.user);
    expect(written()[0]).toContain("registry=http://127.0.0.1:8081/repository/");
  });

  it("asks for every step once and judges each by the disk or the decoded answer", () => {
    const calls = ["first", "second"].map((name) => ({ name }));
    const plan = installationPlan("root", [
      { proves: "a", call: calls[0], done: () => false },
      { proves: "b", call: calls[1], done: (root, result) => root === "root" && result.ok },
    ]);
    expect(plan.next(undefined, { offered: new Set(["shell"]) })).toBe(calls[0]);
    expect(plan.next(undefined, { content: "refused" })).toBe(calls[1]);
    expect(plan.next({ ok: true }, { content: "fine" })).toBeUndefined();
    expect(plan.offered.has("shell")).toBe(true);
    expect(plan.results).toEqual([step("a", false, "refused"), step("b", true, "fine")]);
  });
});

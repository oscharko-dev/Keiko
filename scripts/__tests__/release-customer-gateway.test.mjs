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

describe("the artifact gateway case", () => {
  it("finds nothing wrong when the valid login installs and every other one is explained", () => {
    const answers = [
      { login: "valid", results: [step("npm-install", true), step("test", true)] },
      { login: "expired", results: [step("npm-install", false, "Your login has expired.")] },
    ];
    expect(gatewayDefects(answers, [])).toEqual([]);
  });

  it("names a missing package, a bare status code, a way around the gateway and a silent run", () => {
    const answers = [
      { login: "valid", results: [step("npm-install", false)] },
      { login: "wrong", results: [step("npm-install", false, "npm error code E401")] },
      { login: "missing", results: [step("pip-install", true)] },
      { login: "expired", results: [] },
    ];
    expect(gatewayDefects(answers, ["state"])).toEqual([
      "login-in-state",
      "valid:npm-install",
      "wrong:npm-install-unexplained",
      "missing:pip-install-succeeded",
      "expired:no-answer",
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
    expect(plan.next(undefined)).toBe(calls[0]);
    expect(plan.next(undefined, { content: "refused" })).toBe(calls[1]);
    expect(plan.next({ ok: true }, { content: "fine" })).toBeUndefined();
    expect(plan.results).toEqual([step("a", false, "refused"), step("b", true, "fine")]);
  });
});

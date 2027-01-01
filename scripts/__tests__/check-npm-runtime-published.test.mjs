import { describe, expect, it } from "vitest";
import { publishedOnNpm, runtimePublication } from "../check-npm-runtime-published.mjs";

const manifest = (version) => ({ optionalDependencies: { "runtime-windows": version } });
const names = ["runtime-windows"];

describe("runtime publication before a pull request admission", () => {
  it("is measurable when the selected runtime is on npm", () => {
    const input = { head: manifest("1.2.3"), base: manifest("1.2.3"), names };
    expect(runtimePublication({ ...input, published: () => true })).toEqual([]);
  });

  it("names a runtime the pull request introduces before it is published", () => {
    const input = { head: manifest("1.3.0"), base: manifest("1.2.3"), names };
    expect(runtimePublication({ ...input, published: () => false })).toEqual([
      "runtime-windows@1.3.0",
    ]);
  });

  it("fails for a runtime the base branch already selects", () => {
    const input = { head: manifest("1.2.3"), base: manifest("1.2.3"), names };
    expect(() => runtimePublication({ ...input, published: () => false })).toThrow(
      /not on the npm/u,
    );
  });

  it("fails for a runtime the manifest does not declare", () => {
    const input = { head: { optionalDependencies: {} }, base: manifest("1.2.3"), names };
    expect(() => runtimePublication({ ...input, published: () => true })).toThrow(/not declare/u);
  });

  it("starts npm through the invocation the host needs", () => {
    const calls = [];
    const record = (command, args) => {
      calls.push([command, ...args]);
      return '"1.0.0"';
    };
    publishedOnNpm("a", "1.0.0", record, { command: "node", args: ["npm-cli.js"] });
    expect(calls).toEqual([["node", "npm-cli.js", "view", "a@1.0.0", "version", "--json"]]);
  });

  it("reads only the registry's own missing version as unpublished", () => {
    const fail = (stdout) => () => {
      throw Object.assign(new Error("npm failed"), { stdout });
    };
    expect(publishedOnNpm("a", "1.0.0", () => '"1.0.0"\n')).toBe(true);
    expect(publishedOnNpm("a", "1.0.0", fail('{"error":{"code":"E404"}}'))).toBe(false);
    expect(() => publishedOnNpm("a", "1.0.0", fail('{"error":{"code":"ETIMEDOUT"}}'))).toThrow(
      "npm failed",
    );
  });
});

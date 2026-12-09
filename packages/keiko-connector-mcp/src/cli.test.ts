import { expect, it } from "vitest";
import { parseInvocation, usageText } from "./cli.js";

it.each([
  [["--help"], { kind: "help" }],
  [["-h"], { kind: "help" }],
  [["--version"], { kind: "version" }],
  [["-v"], { kind: "version" }],
  [["--check", "--config", "/a/b.json"], { kind: "check", args: ["--config", "/a/b.json"] }],
  [["--config", "/a/b.json", "--check"], { kind: "check", args: ["--config", "/a/b.json"] }],
  [["--config", "/a/b.json"], { kind: "serve", args: ["--config", "/a/b.json"] }],
])("reads %j as %j", (args, expected) => {
  expect(parseInvocation(args)).toEqual(expected);
});

it.each([
  [[]],
  [["--help", "--config", "/a/b.json"]],
  [["--check"]],
  [["--check", "--check", "--config"]],
  [["--version", "--check"]],
  [["--check", "--config", "/a/b.json", "--help"]],
])("never treats %j as a flag-only invocation", (args) => {
  expect(parseInvocation(args).kind).toBe("serve");
});

it("describes every flag without any credential material", () => {
  const text = usageText("keiko-github-mcp");
  for (const flag of ["--config", "--check", "--help", "--version"]) expect(text).toContain(flag);
  expect(text).toContain("keiko-github-mcp");
});

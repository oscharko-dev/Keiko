import { describe, expect, it } from "vitest";
import { newPrograms, verdictOf } from "../testing/release-lab/measure-published.mjs";

const good = {
  sha512: { stated: "sha512-a", downloaded: "sha512-a" },
  install: { installed: "1.8.0", exit: 0 },
  versionSaid: { code: 0, said: "1.8.0" },
  plainStart: { code: 0 },
  plainStop: { code: 0 },
  interface: 200,
  runningVersion: "1.8.0",
  run: "succeeded",
  left: [],
};

describe("the verdict on a published release", () => {
  it("is green only when everything a person does works", () => {
    expect(verdictOf("1.8.0", good)).toBe("green");
  });

  it.each([
    [{ broke: "x" }, "broke"],
    [{ sha512: { stated: "sha512-a", downloaded: "sha512-b" } }, "other-file"],
    [{ install: { installed: "1.7.2", exit: 0 } }, "not-installed"],
    [{ versionSaid: { code: 0, said: "1.7.2" } }, "other-version"],
    [{ plainStop: { code: 1 } }, "start-or-stop-failed"],
    [{ runningVersion: "1.7.2" }, "interface-silent"],
    [{ run: "failed" }, "run-failed"],
    [{ left: ["node.exe"] }, "programs-left"],
  ])("names the first thing that went wrong: %o", (changed, word) => {
    expect(verdictOf("1.8.0", { ...good, ...changed })).toBe(word);
  });
});

describe("the programs a stop left", () => {
  const entry = (pid, parent, name) => ({ pid, parent, name, created: `${pid}00` });
  const before = [entry(1, 0, "node.exe")];
  const table = [
    ...before,
    entry(10, 0, "node.exe"),
    entry(11, 10, "powershell.exe"),
    entry(20, 2, "node.exe"),
    entry(30, 2, "git.exe"),
    entry(40, 2, "notepad.exe"),
  ];

  it("counts only this account's new programs that it did not start itself", () => {
    expect(newPrograms(before, table, new Set([1, 10, 11, 20, 40]), 10)).toEqual(["node.exe"]);
  });
});

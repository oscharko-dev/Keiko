import { describe, expect, it } from "vitest";
import { verdictOf } from "../testing/release-lab/measure-published.mjs";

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

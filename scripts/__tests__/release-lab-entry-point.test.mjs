import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, URL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isLabEntryPoint } from "../testing/release-lab/entry-point.mjs";

describe("isLabEntryPoint", () => {
  let root;
  let checkout;
  let linked;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-lab-entry-")));
    checkout = join(root, "checkout");
    linked = join(root, "linked");
    mkdirSync(checkout);
    symlinkSync(checkout, linked, process.platform === "win32" ? "junction" : "dir");
    const helper = new URL("../testing/release-lab/entry-point.mjs", import.meta.url).href;
    writeFileSync(
      join(checkout, "check.mjs"),
      `import { isLabEntryPoint } from ${JSON.stringify(helper)};
if (isLabEntryPoint(import.meta.url)) process.stdout.write("checked");
`,
    );
    writeFileSync(join(checkout, "other.mjs"), 'import "./check.mjs";\n');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function start(script, ...options) {
    return execFileSync(process.execPath, [...options, script], { encoding: "utf8" });
  }

  it("runs a check started by its real path or through a linked checkout", () => {
    expect(start(join(checkout, "check.mjs"))).toBe("checked");
    expect(start(join(linked, "check.mjs"))).toBe("checked");
    expect(start(join(linked, "check.mjs"), "--preserve-symlinks-main")).toBe("checked");
  });

  it("stays quiet when another script imports the check", () => {
    expect(start(join(linked, "other.mjs"))).toBe("");
  });

  it("is false without an entry file", () => {
    const moduleUrl = pathToFileURL(join(checkout, "check.mjs")).href;
    expect(isLabEntryPoint(moduleUrl, "-")).toBe(false);
    expect(isLabEntryPoint(moduleUrl, join(checkout, "check.mjs", "nested"))).toBe(false);
  });
});

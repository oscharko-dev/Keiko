import { describe, expect, it } from "vitest";
import { PathDeniedError, PathEscapeError } from "@oscharko-dev/keiko-workspace";
import { memFs } from "../../../../packages/keiko-workspace/src/_memfs.js";
import { assertTargetWithinWorkspace, targetInputPaths } from "./target-guard.js";
import { makeWorkspaceInfo } from "./_support.js";

const ROOT = "/repo";
const workspace = makeWorkspaceInfo();
const fs = memFs(ROOT, { "src/add.ts": "export const add = (a, b) => a + b;" });

describe("targetInputPaths", () => {
  it("returns [filePath] for a file target", () => {
    expect(targetInputPaths({ kind: "file", filePath: "src/add.ts" })).toEqual(["src/add.ts"]);
  });

  it("returns [moduleDir] for a module target", () => {
    expect(targetInputPaths({ kind: "module", moduleDir: "src/calc" })).toEqual(["src/calc"]);
  });

  it("returns filePaths for a changedFiles target", () => {
    expect(targetInputPaths({ kind: "changedFiles", filePaths: ["src/a.ts", "src/b.ts"] })).toEqual(
      ["src/a.ts", "src/b.ts"],
    );
  });
});

describe("assertTargetWithinWorkspace", () => {
  it("accepts an in-workspace file target", () => {
    expect(() => {
      assertTargetWithinWorkspace(workspace, { kind: "file", filePath: "src/add.ts" }, fs);
    }).not.toThrow();
  });

  it("rejects missing and wrong-kind workflow targets", () => {
    expect(() => {
      assertTargetWithinWorkspace(workspace, { kind: "file", filePath: "src" }, fs);
    }).toThrow(/file/u);
    expect(() => {
      assertTargetWithinWorkspace(workspace, { kind: "module", moduleDir: "src/add.ts" }, fs);
    }).toThrow(/directory/u);
    expect(() => {
      assertTargetWithinWorkspace(workspace, { kind: "module", moduleDir: "absent" }, fs);
    }).toThrow(/absent/u);
    expect(() => {
      assertTargetWithinWorkspace(
        workspace,
        { kind: "changedFiles", filePaths: ["src/add.ts", "missing.ts"] },
        fs,
      );
    }).toThrow(/missing.ts/u);
  });

  it("rejects an escaped file target with PathEscapeError", () => {
    expect(() => {
      assertTargetWithinWorkspace(workspace, { kind: "file", filePath: "../package.json" }, fs);
    }).toThrow(PathEscapeError);
  });

  it("rejects an absolute escaped file target", () => {
    expect(() => {
      assertTargetWithinWorkspace(workspace, { kind: "file", filePath: "/etc/passwd" }, fs);
    }).toThrow(PathEscapeError);
  });

  it("rejects an escaped module target", () => {
    expect(() => {
      assertTargetWithinWorkspace(workspace, { kind: "module", moduleDir: "../other" }, fs);
    }).toThrow(PathEscapeError);
  });

  it("rejects when any changedFiles entry escapes", () => {
    expect(() => {
      assertTargetWithinWorkspace(
        workspace,
        { kind: "changedFiles", filePaths: ["src/add.ts", "../package.json"] },
        fs,
      );
    }).toThrow(PathEscapeError);
  });

  it("rejects a denied normalized target (node_modules)", () => {
    expect(() => {
      assertTargetWithinWorkspace(
        workspace,
        { kind: "file", filePath: "node_modules/x/index.js" },
        fs,
      );
    }).toThrow(PathDeniedError);
  });

  it("rejects a denied normalized target reached via redundant separators", () => {
    expect(() => {
      assertTargetWithinWorkspace(
        workspace,
        { kind: "file", filePath: "src/../node_modules/x/index.js" },
        fs,
      );
    }).toThrow(PathDeniedError);
  });

  it("rejects a NUL byte in the target path", () => {
    expect(() => {
      assertTargetWithinWorkspace(workspace, { kind: "file", filePath: "src/add\0.ts" }, fs);
    }).toThrow(PathEscapeError);
  });
});

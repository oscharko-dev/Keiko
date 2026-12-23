import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { plantSymlinkOrSkip } from "../../../../tests/support/symlink-fixture.js";
import { producedEditAsk } from "../test-support/native-edit-producer.js";
import { verifyNativeEditArrival } from "./opencodeNativeEditBase.js";
import { openCodeNativeEditReview } from "./opencodeNativeEditReview.js";
import type { OpenCodeNativePolicyRequest } from "./opencodeNativePolicy.js";
import { withWorkspaceNames } from "./opencodeNativeSessionDirectory.js";

let root = "";
let moved = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "keiko-session-directory-"));
  moved = join(root, "packages", "x");
  mkdirSync(moved, { recursive: true });
  // The same name with the same content in both places: only the directory tells them apart.
  writeFileSync(join(root, "a.ts"), "one\n");
  writeFileSync(join(moved, "a.ts"), "one\n");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function request(fields: Partial<OpenCodeNativePolicyRequest>): OpenCodeNativePolicyRequest {
  return {
    runId: "run-1",
    sessionID: "ses_1",
    permission: "edit",
    resources: ["a.ts"],
    directory: moved,
    ...fields,
  };
}

const log = { diagnostics: undefined, correlationId: "run-1" };

describe("the names of a session that works in another directory", () => {
  it("name the edited file from the workspace root, for the policy, the card and the disk", async () => {
    const ask = producedEditAsk(moved, [
      { file: "a.ts", after: "two\n" },
      { file: "new.ts", after: "n\n" },
      { file: "../../root.ts", after: "r\n" },
    ]);
    const named = withWorkspaceNames(request(ask), root);
    const names = ["packages/x/a.ts", "packages/x/new.ts", "root.ts"];
    expect(named.resources).toEqual(names);
    expect(named.base?.map(({ file }) => file)).toEqual(names);
    const shown = openCodeNativeEditReview(named.changes ?? [], root)?.changes;
    expect(shown?.map(({ path }) => path)).toEqual(names);
    expect(shown?.some((change) => "previousPath" in change)).toBe(false);
    const arrival = await verifyNativeEditArrival(named, root, log);
    expect(arrival.ok && [...arrival.digests.keys()]).toEqual(
      names.map((name) => join(root, name)),
    );
  });

  it("keep the old name of a moved file, with a change of the file it came from", async () => {
    const ask = producedEditAsk(moved, [{ file: "b.ts", from: "a.ts", after: "two\n" }]);
    const named = withWorkspaceNames(request(ask), root);
    expect(openCodeNativeEditReview(named.changes ?? [], root)?.changes[0]).toMatchObject({
      path: "packages/x/b.ts",
      previousPath: "packages/x/a.ts",
    });
    expect(await verifyNativeEditArrival(named, root, log)).toMatchObject({ ok: true });
  });

  it("do not hide a name that leaves the workspace", () => {
    const names = ["../../../out.ts", "/etc/hosts", "a.ts "];
    expect(withWorkspaceNames(request({ resources: names }), root).resources).toEqual([
      "../out.ts",
      "/etc/hosts",
      "packages/x/a.ts ",
    ]);
    const outside = realpathSync(tmpdir());
    expect(withWorkspaceNames(request({ directory: outside }), root).resources).toEqual([
      join(outside, "a.ts"),
    ]);
  });

  it("are the names of a read and the place of a search as well", () => {
    expect(withWorkspaceNames(request({ permission: "read" }), root).resources).toEqual([
      "packages/x/a.ts",
    ]);
    const search = (searchPath?: string): OpenCodeNativePolicyRequest =>
      withWorkspaceNames(request({ permission: "grep", resources: ["one"], searchPath }), root);
    expect(search()).toMatchObject({ resources: ["one"], searchPath: "packages/x" });
    expect(search("../..").searchPath).toBe(".");
    expect(search("/etc").searchPath).toBe("/etc");
  });

  it("stay as they are in the workspace root, without a directory and for every other action", () => {
    for (const fields of [
      { directory: root },
      { directory: undefined },
      { permission: "shell", resources: ["cat a.ts"] },
      { permission: "external_directory", resources: ["/etc/*"] },
    ]) {
      const asked = request(fields);
      expect(withWorkspaceNames(asked, root)).toBe(asked);
    }
  });

  it("compare the real place of both directories, as behind a linked temporary folder", (context) => {
    const link = `${root}-link`;
    plantSymlinkOrSkip(context, root, link, "dir");
    try {
      const asked = request({ directory: realpathSync(root) });
      expect(withWorkspaceNames(asked, link)).toBe(asked);
      expect(withWorkspaceNames(request({}), link).resources).toEqual(["packages/x/a.ts"]);
    } finally {
      rmSync(link);
    }
  });

  it("fall back to the given directory when the filesystem cannot answer for it", (context) => {
    const loop = join(root, "loop");
    plantSymlinkOrSkip(context, loop, loop);
    const asked = request({ directory: loop });
    expect(withWorkspaceNames(asked, root).resources[0]).toMatch(/loop[/\\]a\.ts$/u);
  });
});

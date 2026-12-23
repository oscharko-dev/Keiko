import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { validateCodingWorkbenchRuntimeApprovalReviewChannelPayload } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-approval-review";
import { GOVERNED_PATCH_MAX_BYTES } from "@oscharko-dev/keiko-contracts/runtime/tools";

import { producedPatch } from "../test-support/native-edit-producer.js";
import {
  openCodeNativeEditReview,
  parseNativeEditChanges,
  type OpenCodeNativeEditChange,
  type OpenCodeNativeEditReview,
} from "./opencodeNativeEditReview.js";

const ROOT = "/work/project";
const HUNK = "@@ -1,1 +1,1 @@\n-old\n+new\n";

/** The unified diff as OpenCode writes it: an `Index:` line, a rule and unprefixed file names. */
function producerPatch(source: string, hunks: string): string {
  return `Index: ${source}\n${"=".repeat(67)}\n--- ${source}\n+++ ${source}\n${hunks}`;
}

function change(overrides: Partial<OpenCodeNativeEditChange> = {}): OpenCodeNativeEditChange {
  return {
    file: "src/a.ts",
    status: "modified",
    patch: producerPatch("src/a.ts", HUNK),
    ...overrides,
  };
}

function review(changes: readonly OpenCodeNativeEditChange[]): OpenCodeNativeEditReview {
  const result = openCodeNativeEditReview(changes, ROOT);
  if (result === undefined) throw new TypeError("expected a change that can be shown");
  return result;
}

function bytes(changes: readonly OpenCodeNativeEditChange[]): number {
  return changes.reduce((total, { patch }) => total + Buffer.byteLength(patch, "utf8"), 0);
}

describe("parseNativeEditChanges", () => {
  it("accepts exactly the texts that were measured", () => {
    const changes = [change(), change({ file: "src/ü.ts", patch: "+ü" })];
    expect(parseNativeEditChanges(changes, bytes(changes))).toEqual(changes);
    expect(parseNativeEditChanges(changes, bytes(changes) + 1)).toBeNull();
    expect(parseNativeEditChanges(changes, undefined)).toBeNull();
  });

  it("reads what the plugin noted from the call, and nothing else", () => {
    const noted = { ...change({ patch: "" }), byteOrderMark: true, reindented: true };
    expect(parseNativeEditChanges([{ ...noted, previous: "b.ts" }], 0)).toEqual([noted]);
    expect(parseNativeEditChanges([{ ...noted, byteOrderMark: "yes", reindented: 1 }], 0)).toEqual([
      change({ patch: "" }),
    ]);
  });

  it("reads an absent change as absent, never as malformed", () => {
    expect(parseNativeEditChanges(undefined, 12)).toBeUndefined();
    expect(parseNativeEditChanges(null, 12)).toBeUndefined();
  });

  it.each([
    ["no file", []],
    ["not a list", { file: "a" }],
    ["a missing name", [{ status: "modified", patch: "" }]],
    ["an empty name", [change({ file: "", patch: "" })]],
    ["an unknown kind", [{ file: "a", status: "renamed", patch: "" }]],
    ["a missing text", [{ file: "a", status: "added" }]],
    ["a null entry", [null]],
    ["too many files", Array.from({ length: 65 }, () => change({ patch: "" }))],
  ])("refuses %s", (_name, value) => {
    expect(parseNativeEditChanges(value, 0)).toBeNull();
  });

  it("takes a change of exactly the governed patch size and refuses one byte more", () => {
    const largest = [change({ patch: "x".repeat(GOVERNED_PATCH_MAX_BYTES) })];
    expect(parseNativeEditChanges(largest, GOVERNED_PATCH_MAX_BYTES)).toHaveLength(1);
    const larger = [change({ patch: "x".repeat(GOVERNED_PATCH_MAX_BYTES + 1) })];
    expect(parseNativeEditChanges(larger, GOVERNED_PATCH_MAX_BYTES + 1)).toBeNull();
  });
});

function hunkOf(line: string): string {
  return `@@ -0,0 +1,1 @@\n+${line}\n`;
}

function manyLines(count: number): string {
  return `@@ -0,0 +1,${String(count)} @@\n${"+\n".repeat(count)}`;
}

describe("openCodeNativeEditReview", () => {
  it("shows the hunks unchanged and names the file once, relative to the workspace", () => {
    const absolute = change({
      file: `${ROOT}/src/a.ts`,
      patch: producerPatch(`${ROOT}/src/a.ts`, HUNK),
    });
    for (const entry of [change(), absolute])
      expect(review([entry]).changes).toEqual([
        { path: "src/a.ts", status: "modified", patch: HUNK },
      ]);
  });

  it("names the old place of a moved file, also when no line changes", () => {
    const moved = change({ file: "src/b.ts", patch: producerPatch(`${ROOT}/src/a.ts`, "") });
    expect(review([moved]).changes).toEqual([
      { path: "src/b.ts", previousPath: "src/a.ts", status: "modified", patch: "" },
    ]);
  });

  it("keeps an empty new file as a change without lines", () => {
    const empty = change({ status: "added", patch: producerPatch("src/a.ts", "") });
    expect(review([empty]).changes).toEqual([{ path: "src/a.ts", status: "added", patch: "" }]);
  });

  it("does not take a changed line for the header", () => {
    const hunks = "@@ -1,2 +1,1 @@\n--- other.ts\n keep\n";
    expect(review([change({ patch: hunks })]).changes[0]).toEqual({
      path: "src/a.ts",
      status: "modified",
      patch: hunks,
    });
  });

  it("shows a byte order mark on the first line of the new file it is written to", () => {
    const hunks = "@@ -0,0 +1,2 @@\n+a\n+b\n";
    const entry = change({
      status: "added",
      patch: producerPatch("src/a.ts", hunks),
      byteOrderMark: true,
    });
    expect(review([entry]).changes[0]?.patch).toBe("@@ -0,0 +1,2 @@\n+‹U+FEFF›a\n+b\n");
    // A file that already has a mark keeps it: no line changes because of it.
    const kept = change({ byteOrderMark: true });
    expect(review([kept]).changes[0]?.patch).toBe(HUNK);
  });

  it("writes out a space at the edge of a file name, which makes it another file", () => {
    expect(review([change({ file: "src/a.ts " })]).changes[0]?.path).toBe("src/a.ts‹U+0020›");
    expect(review([change({ file: " src/a.ts" })]).changes[0]?.path).toBe("‹U+0020›src/a.ts");
    // The other protections of a name still apply to it.
    expect(review([change({ file: "src/\u202Ea.ts " })]).changes[0]?.path).toBe(
      "src/‹U+202E›a.ts‹U+0020›",
    );
    expect(review([change({ file: join(ROOT, "src/a.ts ") })]).changes[0]?.path).toBe(
      "src/a.ts‹U+0020›",
    );
  });

  it("does not mistake a file name with a line break for a moved file", () => {
    const file = "src/a\nb.ts";
    const [shown] = review([
      change({ file, patch: producedPatch(file, "one\n", "two\n") }),
    ]).changes;
    expect(shown?.path).toContain("‹U+000A›");
    expect(shown?.previousPath).toBeUndefined();
  });

  it("removes a credential, says so and keeps every line", () => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const hunks = `@@ -1,1 +1,2 @@\n keep\n+const token = "${secret}";\n`;
    const [shown] = review([change({ patch: producerPatch("src/a.ts", hunks) })]).changes;
    expect(shown?.patch).not.toContain(secret);
    expect(shown?.patch.split("\n")).toHaveLength(hunks.split("\n").length);
    expect(shown?.masked).toBe(true);
  });

  it("writes out characters that are invisible or turn the reading order", () => {
    const hunks = "@@ -1,1 +1,1 @@\n-a\n+a\u202e\u200b\tb\n";
    const [shown] = review([change({ patch: producerPatch("src/a.ts", hunks) })]).changes;
    expect(shown?.patch).toBe("@@ -1,1 +1,1 @@\n-a\n+a‹U+202E›‹U+200B›\tb\n");
    expect(shown?.masked).toBeUndefined();
  });

  it("keeps two changes apart whose shown text is equal", () => {
    const withToken = (letter: string): readonly OpenCodeNativeEditChange[] => [
      change({ patch: producerPatch("src/a.ts", `@@ -0,0 +1 @@\n+ghp_${letter.repeat(36)}\n`) }),
    ];
    const first = review(withToken("a"));
    const second = review(withToken("b"));
    expect(first.changes).toEqual(second.changes);
    expect(first.digest).not.toBe(second.digest);
  });

  it.each([
    ["a time stamp behind the name", "src/a.ts\t2026-12-23"],
    ["a quoted name", '"src/a.ts"'],
    ["no old file", "/dev/null"],
  ])("does not take %s for another file", (_name, header) => {
    expect(review([change({ patch: `--- ${header}\n+++ src/a.ts\n${HUNK}` })]).changes).toEqual([
      { path: "src/a.ts", status: "modified", patch: HUNK },
    ]);
  });

  it("does not split a file name that contains a tab", () => {
    const entry = change({ file: "src/a\tb.ts", patch: producerPatch("src/a\tb.ts", HUNK) });
    expect(review([entry]).changes[0]).not.toHaveProperty("previousPath");
  });

  it.each([
    ["a diff that contradicts its own header", "@@ -1,2 +1,1 @@\n-old\n+new\n"],
    ["more changed lines than a review counts", manyLines(1_000_001)],
    ["a text that grows beyond the shown bound", hunkOf("\u200b".repeat(2_200_000))],
  ])("does not show %s", (_name, hunks) => {
    const entry = change({ patch: producerPatch("src/a.ts", hunks) });
    expect(openCodeNativeEditReview([entry], ROOT)).toBeUndefined();
  });

  it("does not show a name that grows beyond its bound", () => {
    const entry = change({ file: `src/${"\u200b".repeat(300)}` });
    expect(openCodeNativeEditReview([entry], ROOT)).toBeUndefined();
  });

  it("is a payload the approval review channel accepts", () => {
    const { changes } = review([
      change(),
      change({ file: "/elsewhere/\u200bx", status: "deleted" }),
    ]);
    const pending = {
      requestId: "per_1",
      nativeAction: { permission: "edit", resources: ["src/a.ts"], changes },
      paths: ["src/a.ts"],
      pathsTruncated: false,
      fileCount: 1,
      addedLines: 2,
      deletedLines: 2,
    };
    expect(
      validateCodingWorkbenchRuntimeApprovalReviewChannelPayload({ session: "active", pending }),
    ).toMatchObject({ ok: true });
  });
});

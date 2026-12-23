import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { validateCodingWorkbenchRuntimeApprovalReviewChannelPayload } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-approval-review";
import { GOVERNED_PATCH_MAX_BYTES } from "@oscharko-dev/keiko-contracts/runtime/tools";

import type { ServerDiagnosticRecord } from "../diagnostics-log.js";
import {
  captureNativeEditBase,
  nativeEditBaseChanged,
  openCodeNativeEditReview,
  parseNativeEditChanges,
  type OpenCodeNativeEditChange,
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

describe("openCodeNativeEditReview", () => {
  it("shows the hunks unchanged and names the file once, relative to the workspace", () => {
    const absolute = change({
      file: `${ROOT}/src/a.ts`,
      patch: producerPatch(`${ROOT}/src/a.ts`, HUNK),
    });
    for (const entry of [change(), absolute])
      expect(openCodeNativeEditReview([entry], ROOT).changes).toEqual([
        { path: "src/a.ts", status: "modified", patch: HUNK },
      ]);
  });

  it("names the old place of a moved file, also when no line changes", () => {
    const moved = change({ file: "src/b.ts", patch: producerPatch(`${ROOT}/src/a.ts`, "") });
    expect(openCodeNativeEditReview([moved], ROOT).changes).toEqual([
      { path: "src/b.ts", previousPath: "src/a.ts", status: "modified", patch: "" },
    ]);
  });

  it("keeps an empty new file as a change without lines", () => {
    const empty = change({ status: "added", patch: producerPatch("src/a.ts", "") });
    expect(openCodeNativeEditReview([empty], ROOT).changes).toEqual([
      { path: "src/a.ts", status: "added", patch: "" },
    ]);
  });

  it("does not take a changed line for the header", () => {
    const hunks = "@@ -1,2 +1,1 @@\n--- other.ts\n keep\n";
    const entry = change({ patch: producerPatch("src/a.ts", hunks) });
    expect(openCodeNativeEditReview([entry], ROOT).changes[0]).toEqual({
      path: "src/a.ts",
      status: "modified",
      patch: hunks,
    });
  });

  it("removes a credential, says so and keeps every line", () => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const hunks = `@@ -1,1 +1,2 @@\n keep\n+const token = "${secret}";\n`;
    const [shown] = openCodeNativeEditReview(
      [change({ patch: producerPatch("src/a.ts", hunks) })],
      ROOT,
    ).changes;
    expect(shown?.patch).not.toContain(secret);
    expect(shown?.patch.split("\n")).toHaveLength(hunks.split("\n").length);
    expect(shown?.masked).toBe(true);
  });

  it("writes out characters that are invisible or turn the reading order", () => {
    const hunks = "@@ -1,1 +1,1 @@\n-a\n+a\u202e\u200b\tb\n";
    const [shown] = openCodeNativeEditReview(
      [change({ patch: producerPatch("src/a.ts", hunks) })],
      ROOT,
    ).changes;
    expect(shown?.patch).toBe("@@ -1,1 +1,1 @@\n-a\n+a‹U+202E›‹U+200B›\tb\n");
    expect(shown?.masked).toBeUndefined();
  });

  it("keeps two changes apart whose shown text is equal", () => {
    const withToken = (letter: string): readonly OpenCodeNativeEditChange[] => [
      change({ patch: producerPatch("src/a.ts", `@@ -1 +1 @@\n+ghp_${letter.repeat(36)}\n`) }),
    ];
    const first = openCodeNativeEditReview(withToken("a"), ROOT);
    const second = openCodeNativeEditReview(withToken("b"), ROOT);
    expect(first.changes).toEqual(second.changes);
    expect(first.digest).not.toBe(second.digest);
  });

  it("is a payload the approval review channel accepts", () => {
    const { changes } = openCodeNativeEditReview(
      [change(), change({ file: "/elsewhere/\u200bx", status: "deleted" })],
      ROOT,
    );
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

const RUN_ID = "11111111-1111-4111-8111-111111111111";

describe("the file contents an edit ask was raised on", () => {
  let root = "";
  let records: ServerDiagnosticRecord[] = [];
  const log = {
    diagnostics: {
      record: (record: ServerDiagnosticRecord): void => {
        records.push(record);
      },
    },
    correlationId: RUN_ID,
  };
  const edit = (
    resources: readonly string[],
  ): {
    readonly resources: readonly string[];
    readonly changes: readonly OpenCodeNativeEditChange[];
  } => ({
    resources,
    changes: [change()],
  });
  beforeEach(() => {
    records = [];
    root = mkdtempSync(join(tmpdir(), "keiko-edit-base-"));
    writeFileSync(join(root, "a.ts"), "one\n");
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("holds while nothing is written, for relative, absolute and missing files", async () => {
    const base = await captureNativeEditBase(
      edit(["a.ts", join(root, "a.ts"), "new/b.ts"]),
      root,
      log,
    );
    expect(base.size).toBe(2);
    expect(await nativeEditBaseChanged(base, log)).toBe(false);
  });

  it.each<[string, () => void]>([
    [
      "an edited file",
      (): void => {
        writeFileSync(join(root, "a.ts"), "two\n");
      },
    ],
    [
      "a removed file",
      (): void => {
        unlinkSync(join(root, "a.ts"));
      },
    ],
    [
      "a file that appeared",
      (): void => {
        writeFileSync(join(root, "b.ts"), "");
      },
    ],
  ])("notices %s", async (_name, act) => {
    const base = await captureNativeEditBase(edit(["a.ts", "b.ts"]), root, log);
    act();
    expect(await nativeEditBaseChanged(base, log)).toBe(true);
  });

  it("watches nothing for an action that carries no change", async () => {
    expect((await captureNativeEditBase({ resources: ["a.ts"] }, root, log)).size).toBe(0);
  });

  it("does not take a file it cannot read (a directory) for unchanged, and records that", async () => {
    const base = await captureNativeEditBase(edit(["."]), root, log);
    expect(await nativeEditBaseChanged(base, log)).toBe(true);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      correlationId: RUN_ID,
      operation: "coding-runtime.tool-bridge",
      source: "opencode-native-edit-review.content-digest",
      message: "native-edit-base-unreadable",
    });
    expect(JSON.stringify(records)).not.toContain(root);
  });
});

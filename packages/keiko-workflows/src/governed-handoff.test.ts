import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_PATCH_SCOPE_LIMITS,
  WORKFLOW_HANDOFF_SCHEMA_VERSION,
  type WorkflowHandoffRequest,
} from "@oscharko-dev/keiko-contracts/workflow-handoff";
import { resolveWithinWorkspace } from "@oscharko-dev/keiko-workspace";
import type { PatchValidation, WorkspaceWriter } from "@oscharko-dev/keiko-tools";

import {
  createScopedWriter,
  governedPatchRejectionCode,
  proposedPatchEntriesFromValidation,
} from "./governed-handoff.js";

const WORKSPACE_ROOT = "/repo";

function handoff(): WorkflowHandoffRequest {
  return {
    schemaVersion: WORKFLOW_HANDOFF_SCHEMA_VERSION,
    contextPackStableId: "pl-0123456789abcdef",
    workflowKind: "unit-test-generation",
    patchScope: {
      schemaVersion: WORKFLOW_HANDOFF_SCHEMA_VERSION,
      editablePaths: ["tests/add.test.ts"],
      readOnlyPaths: ["src/add.ts"],
      evidenceAtomIds: ["atom-add-1"],
      limits: DEFAULT_PATCH_SCOPE_LIMITS,
      expectedChecks: ["tests"],
      unknowns: [],
    },
    requestedAtMs: 1_700_000_000_000,
    userApprovalToken: "a".repeat(64),
  };
}

describe("governed handoff enforcement helpers", () => {
  it("assigns unobserved patch bytes only to the final file", () => {
    const files = ["tests/first.test.ts", "tests/second.test.ts", "tests/final.test.ts"].map(
      (path) => ({
        path,
        kind: "modify" as const,
        hunks: [],
        addedLines: 0,
        removedLines: 0,
      }),
    );
    const base = proposedPatchEntriesFromValidation({
      ok: true,
      files,
      totalChangedLines: 0,
      totalBytes: 0,
      reasons: [],
      conflicts: [],
    });
    const observed = base.reduce((sum, entry) => sum + entry.patchBytes, 0);
    const totalBytes = observed + 100;

    const adjusted = proposedPatchEntriesFromValidation({
      ok: true,
      files,
      totalChangedLines: 0,
      totalBytes,
      reasons: [],
      conflicts: [],
    });

    expect(adjusted).toEqual(
      base.map((entry, index) =>
        index === base.length - 1 ? { ...entry, patchBytes: entry.patchBytes + 100 } : entry,
      ),
    );
    expect(adjusted.reduce((sum, entry) => sum + entry.patchBytes, 0)).toBe(totalBytes);
  });

  it("rejects a dry-run patch that escapes editablePaths", () => {
    const rejection = governedPatchRejectionCode(handoff(), {
      ok: true,
      files: [
        {
          path: "src/add.ts",
          kind: "modify",
          hunks: [],
          addedLines: 0,
          removedLines: 0,
        },
      ],
      totalChangedLines: 0,
      totalBytes: 16,
      reasons: [],
      conflicts: [],
    });
    expect(rejection).toBe("out-of-scope");
  });

  it("blocks actual writes outside the governed editable set", () => {
    const writes: string[] = [];
    const baseWriter: WorkspaceWriter = {
      writeFileUtf8(absolutePath): void {
        writes.push(absolutePath);
      },
      mkdirp(): void {
        // noop
      },
      remove(): void {
        // noop
      },
      rename(): void {
        // noop
      },
    };
    const scoped = createScopedWriter(baseWriter, WORKSPACE_ROOT, ["tests/add.test.ts"]);
    const allowed = resolveWithinWorkspace(WORKSPACE_ROOT, "tests/add.test.ts");
    const denied = resolveWithinWorkspace(WORKSPACE_ROOT, "src/add.ts");

    expect((): void => {
      scoped.writeFileUtf8(allowed, "ok");
    }).not.toThrow();
    expect((): void => {
      scoped.writeFileUtf8(denied, "blocked");
    }).toThrow(/Patch scope forbids writing/u);
    expect(writes).toEqual([allowed]);
  });

  it("checks parent directories and both ends of a governed rename", () => {
    const mkdirp = vi.fn();
    const rename = vi.fn();
    const writer = createScopedWriter(
      { writeFileUtf8: vi.fn(), mkdirp, remove: vi.fn(), rename },
      WORKSPACE_ROOT,
      ["src/app.ts", "generated/output.ts"],
    );
    const parent = resolveWithinWorkspace(WORKSPACE_ROOT, "src");
    const source = resolveWithinWorkspace(WORKSPACE_ROOT, "src/app.ts");
    const destination = resolveWithinWorkspace(WORKSPACE_ROOT, "generated/output.ts");
    const denied = resolveWithinWorkspace(WORKSPACE_ROOT, "tmp/output.ts");
    const retainDirectory = vi.fn<(remove: () => void) => void>();
    writer.mkdirp(parent, retainDirectory);
    writer.rename(source, destination);
    expect(() => {
      writer.mkdirp(resolveWithinWorkspace(WORKSPACE_ROOT, "tmp"), retainDirectory);
    }).toThrow(/forbids creating/u);
    expect(() => {
      writer.rename(source, denied);
    }).toThrow(/forbids writing/u);
    expect(() => {
      writer.rename(denied, destination);
    }).toThrow(/forbids writing/u);
    expect(mkdirp).toHaveBeenCalledExactlyOnceWith(parent, retainDirectory);
    expect(rename).toHaveBeenCalledExactlyOnceWith(source, destination);
  });

  it("only forwards reversible mutations in the editable set", () => {
    const expected = { size: 3, isFile: true, isDirectory: false, isSymbolicLink: false };
    const retention = { expected, retain: vi.fn() };
    const remove = vi.fn();
    const writeFileUtf8 = vi.fn();
    const scoped = createScopedWriter(
      { writeFileUtf8, mkdirp: vi.fn(), remove, rename: vi.fn() },
      WORKSPACE_ROOT,
      ["tests/add.test.ts"],
    );
    const allowed = resolveWithinWorkspace(WORKSPACE_ROOT, "tests/add.test.ts");
    const denied = resolveWithinWorkspace(WORKSPACE_ROOT, "src/add.ts");
    scoped.remove(allowed, retention);
    expect(() => {
      scoped.remove(denied, retention);
    }).toThrow(/Patch scope forbids writing/u);
    expect(remove).toHaveBeenCalledExactlyOnceWith(allowed, retention);
    scoped.writeFileUtf8(allowed, "next", retention);
    expect(() => {
      scoped.writeFileUtf8(denied, "next", retention);
    }).toThrow(/Patch scope forbids writing/u);
    expect(writeFileUtf8).toHaveBeenCalledExactlyOnceWith(allowed, "next", retention);
  });
});

describe("proposedPatchEntriesFromValidation", () => {
  it("returns no entries for empty validations", () => {
    const validation: PatchValidation = {
      ok: true,
      files: [],
      totalChangedLines: 0,
      totalBytes: 0,
      reasons: [],
      conflicts: [],
    };

    expect(proposedPatchEntriesFromValidation(validation)).toEqual([]);
  });

  it("projects create, modify, and delete files and attributes byte deltas to the last entry", () => {
    const validation: PatchValidation = {
      ok: true,
      files: [
        {
          path: "src/new.ts",
          kind: "create",
          hunks: [
            {
              oldStart: 0,
              oldLines: 0,
              newStart: 1,
              newLines: 1,
              lines: ["+export const created = true;"],
            },
          ],
          addedLines: 1,
          removedLines: 0,
        },
        {
          path: "src/existing.ts",
          kind: "modify",
          hunks: [
            {
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 1,
              lines: ["-old", "+new"],
            },
          ],
          addedLines: 1,
          removedLines: 1,
        },
        {
          path: "src/removed.ts",
          kind: "delete",
          hunks: [
            {
              oldStart: 1,
              oldLines: 1,
              newStart: 0,
              newLines: 0,
              lines: ["-export const removed = true;"],
            },
          ],
          addedLines: 0,
          removedLines: 1,
        },
      ],
      totalChangedLines: 4,
      totalBytes: 10_000,
      reasons: [],
      conflicts: [],
    };

    const entries = proposedPatchEntriesFromValidation(validation);

    expect(entries).toHaveLength(3);
    expect(entries.map((entry) => ({ path: entry.path, newFile: entry.newFile }))).toEqual([
      { path: "src/new.ts", newFile: true },
      { path: "src/existing.ts", newFile: false },
      { path: "src/removed.ts", newFile: false },
    ]);
    expect(entries.reduce((sum, entry) => sum + entry.patchBytes, 0)).toBe(10_000);
    expect(entries[2]?.patchBytes).toBeGreaterThan(entries[0]?.patchBytes ?? 0);
  });
});

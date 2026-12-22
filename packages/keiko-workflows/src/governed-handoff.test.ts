import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_PATCH_SCOPE_LIMITS,
  WORKFLOW_HANDOFF_SCHEMA_VERSION,
  type WorkflowHandoffRequest,
} from "@oscharko-dev/keiko-contracts/workflow-handoff";
import { resolveWithinWorkspace } from "@oscharko-dev/keiko-workspace";
import type { WorkspaceWriter } from "@oscharko-dev/keiko-tools";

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

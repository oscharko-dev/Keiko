import { describe, expect, it } from "vitest";

import {
  CODING_WORKBENCH_RUNTIME_REVERT_ACTIONS,
  CODING_WORKBENCH_RUNTIME_REVERT_MAX_COUNT,
  CODING_WORKBENCH_RUNTIME_REVERT_MAX_FILES,
  CODING_WORKBENCH_RUNTIME_REVERT_MAX_PATH_CHARS,
  isCodingWorkbenchRuntimeInterruptedRevertAction,
  isCodingWorkbenchRuntimeRevertAction,
  unpairedCodingWorkbenchRuntimeRevertChannelPayload,
  validateCodingWorkbenchRuntimeRevertChannelPayload,
} from "./coding-workbench-runtime-api.js";

const FILE = { path: "src/format/duration.ts", additions: 4, deletions: 2 };
const STATE = { staged: false, fileCount: 2, additions: 12, deletions: 4 };

describe("turn revert contract (B3, S04)", () => {
  it("names exactly the two actions the browser may request", () => {
    expect(CODING_WORKBENCH_RUNTIME_REVERT_ACTIONS).toEqual(["undo", "restore"]);
    expect(isCodingWorkbenchRuntimeRevertAction("undo")).toBe(true);
    expect(isCodingWorkbenchRuntimeRevertAction("restore")).toBe(true);
    for (const foreign of ["commit", "clear", "stage", "Undo", "", "undo ", undefined, null, 1]) {
      expect(isCodingWorkbenchRuntimeRevertAction(foreign)).toBe(false);
    }
  });

  it("accepts the constant unpaired projection and a paired payload with or without counts", () => {
    expect(unpairedCodingWorkbenchRuntimeRevertChannelPayload()).toEqual({ session: "unpaired" });
    for (const payload of [
      { session: "unpaired" },
      { session: "active" },
      { session: "active", revert: STATE },
      { session: "active", revert: { ...STATE, staged: true } },
      { session: "active", revert: { ...STATE, staged: true, restoreUnavailable: true } },
      { session: "active", revert: { ...STATE, fileCount: 0, indexPathCount: 3 } },
      { session: "active", revert: { ...STATE, fileCount: 0, unsettled: true } },
      { session: "active", revert: { ...STATE, fileCount: 0, indexIncomplete: true } },
      { session: "active", revert: { ...STATE, index: "index-flags-changed" } },
      { session: "active", revert: { ...STATE, fileCount: 0, unavailable: "windows" } },
      { session: "active", revert: { ...STATE, fileCount: 0, unavailable: "state-path-too-long" } },
      { session: "active", revert: { ...STATE, fileCount: 0, unavailable: "turn-not-recorded" } },
      { session: "active", revert: { ...STATE, files: [] } },
      { session: "active", revert: { ...STATE, unattributed: { count: 1, paths: [] } } },
      { session: "active", revert: { ...STATE, unattributed: { count: 2, paths: ["a.ts"] } } },
      { session: "active", revert: { ...STATE, files: [FILE, { ...FILE, path: "Über uns.md" }] } },
      {
        session: "active",
        revert: {
          ...STATE,
          fileCount: 500,
          files: Array.from({ length: CODING_WORKBENCH_RUNTIME_REVERT_MAX_FILES }, () => ({
            ...FILE,
            path: "a".repeat(CODING_WORKBENCH_RUNTIME_REVERT_MAX_PATH_CHARS),
          })),
        },
      },
      {
        session: "active",
        revert: { ...STATE, fileCount: CODING_WORKBENCH_RUNTIME_REVERT_MAX_COUNT },
      },
    ]) {
      expect(validateCodingWorkbenchRuntimeRevertChannelPayload(payload).ok).toBe(true);
    }
  });

  it.each([
    ["a non-object", "active"],
    ["an array", []],
    ["a missing session", {}],
    ["an unknown session", { session: "paired" }],
    ["an unknown key", { session: "active", paths: ["a.ts"] }],
    ["revert state on an unpaired caller", { session: "unpaired", revert: STATE }],
    ["a non-object revert", { session: "active", revert: "staged" }],
    ["a missing count", { session: "active", revert: { staged: false, fileCount: 1 } }],
    [
      "unavailable Restore without an Undo",
      { session: "active", revert: { ...STATE, restoreUnavailable: true } },
    ],
    [
      "a nonliteral Restore refusal",
      { session: "active", revert: { ...STATE, staged: true, restoreUnavailable: false } },
    ],
    ["a path smuggled into the state", { session: "active", revert: { ...STATE, path: "a.ts" } }],
    ["a non-boolean staged flag", { session: "active", revert: { ...STATE, staged: "yes" } }],
    ["a negative count", { session: "active", revert: { ...STATE, additions: -1 } }],
    ["a fractional count", { session: "active", revert: { ...STATE, deletions: 0.5 } }],
    [
      "a negative index path count",
      { session: "active", revert: { ...STATE, indexPathCount: -1 } },
    ],
    ["a non-boolean unsettled flag", { session: "active", revert: { ...STATE, unsettled: "yes" } }],
    [
      "a non-boolean incomplete-index flag",
      { session: "active", revert: { ...STATE, indexIncomplete: 1 } },
    ],
    [
      "a restart as the reason of one turn",
      { session: "active", revert: { ...STATE, unavailable: "keiko-restarted" } },
    ],
    ["a turn reason at system scope", { session: "active", unavailable: "state-path-too-long" }],
    [
      "an unknown unavailable reason",
      { session: "active", revert: { ...STATE, unavailable: "mac" } },
    ],
    ["files that are no list", { session: "active", revert: { ...STATE, files: FILE } }],
    [
      "more files than counted",
      { session: "active", revert: { ...STATE, files: [FILE, FILE, FILE] } },
    ],
    [
      "more files than the bound",
      {
        session: "active",
        revert: {
          ...STATE,
          fileCount: 500,
          files: Array.from({ length: CODING_WORKBENCH_RUNTIME_REVERT_MAX_FILES + 1 }, () => FILE),
        },
      },
    ],
    ...[
      { ...FILE, patch: "+secret" },
      { ...FILE, additions: -1 },
      { ...FILE, deletions: 0.5 },
      { ...FILE, path: "" },
      { ...FILE, path: "a\nb.ts" },
      { ...FILE, path: "cod\u202eexe.ts" },
      { ...FILE, path: "pay\u00adload.ts" },
      { ...FILE, path: "readme\u{e0041}.md" },
      { ...FILE, path: "a".repeat(CODING_WORKBENCH_RUNTIME_REVERT_MAX_PATH_CHARS + 1) },
      { path: FILE.path, additions: 1 },
      null,
    ].map((file): [string, unknown] => [
      `a file entry ${JSON.stringify(file).slice(0, 60)}`,
      { session: "active", revert: { ...STATE, files: [file] } },
    ]),
    ...[
      ["a.ts"],
      { count: 0, paths: [] },
      { count: STATE.fileCount + 1, paths: [] },
      { count: 1, paths: ["a.ts", "b.ts"] },
      { count: 1, paths: ["cod\u202eexe.ts"] },
      { count: 1, paths: "a.ts" },
      { count: 1 },
      { count: 1, paths: [], reason: "x" },
    ].map((unattributed): [string, unknown] => [
      `unattributed files ${JSON.stringify(unattributed)}`,
      { session: "active", revert: { ...STATE, unattributed } },
    ]),
    [
      "more unattributed paths than the bound",
      {
        session: "active",
        revert: {
          ...STATE,
          fileCount: 500,
          unattributed: {
            count: 500,
            paths: Array.from(
              { length: CODING_WORKBENCH_RUNTIME_REVERT_MAX_FILES + 1 },
              () => FILE.path,
            ),
          },
        },
      },
    ],
    ["a string count", { session: "active", revert: { ...STATE, fileCount: "2" } }],
    [
      "a count above the bound",
      {
        session: "active",
        revert: { ...STATE, fileCount: CODING_WORKBENCH_RUNTIME_REVERT_MAX_COUNT + 1 },
      },
    ],
  ])("rejects %s", (_name, payload) => {
    expect(validateCodingWorkbenchRuntimeRevertChannelPayload(payload).ok).toBe(false);
  });
});

describe("turn Git outcome on the revert channel", () => {
  const READ = { state: "read", changed: true, uncommittedCount: 3, uncommittedBeforeCount: 1 };

  it.each([
    ["a turn without a commit", READ],
    ["a commit on a branch", { ...READ, commit: { sha: "0123456789ab", branch: "feat/x" } }],
    ["a commit on a detached head", { ...READ, commit: { sha: "0123456789ab" } }],
    ["a Git that did not answer", { state: "unreadable" }],
    ["too many files to count", { state: "uncounted" }],
    ["a commit beside them", { state: "uncounted", commit: { sha: "0123456789ab" } }],
    ["a seven-digit commit id", { ...READ, commit: { sha: "a".repeat(7) } }],
    ["a 64-digit commit id", { ...READ, commit: { sha: "a".repeat(64) } }],
    [
      "a 255-character branch",
      { ...READ, commit: { sha: "a".repeat(7), branch: "b".repeat(255) } },
    ],
  ])("accepts %s", (_name, git) => {
    expect(validateCodingWorkbenchRuntimeRevertChannelPayload({ session: "active", git }).ok).toBe(
      true,
    );
  });

  it.each([
    ["a foreign state", { state: "clean" }],
    ["a commit beside unreadable", { state: "unreadable", commit: { sha: "0123456789ab" } }],
    ["counts beside uncounted", { state: "uncounted", uncommittedCount: 0 }],
    ["a malformed commit beside uncounted", { state: "uncounted", commit: { sha: "HEAD" } }],
    ["counts beside unreadable", { state: "unreadable", uncommittedCount: 0 }],
    ["a missing count", { state: "read", changed: true, uncommittedCount: 1 }],
    ["a missing change flag", { state: "read", uncommittedCount: 1, uncommittedBeforeCount: 0 }],
    ["a negative count", { ...READ, uncommittedCount: -1 }],
    ["a fractional count", { ...READ, uncommittedBeforeCount: 0.5 }],
    ["a commit id that is not hex", { ...READ, commit: { sha: "HEAD~1~~" } }],
    ["an empty branch", { ...READ, commit: { sha: "0123456789ab", branch: "" } }],
    ["a six-digit commit id", { ...READ, commit: { sha: "a".repeat(6) } }],
    ["a 65-digit commit id", { ...READ, commit: { sha: "a".repeat(65) } }],
    [
      "a 256-character branch",
      { ...READ, commit: { sha: "a".repeat(7), branch: "b".repeat(256) } },
    ],
    ["an extra commit field", { ...READ, commit: { sha: "0123456789ab", message: "x" } }],
    ["an extra field", { ...READ, files: ["a.ts"] }],
  ])("rejects %s", (_name, git) => {
    expect(validateCodingWorkbenchRuntimeRevertChannelPayload({ session: "active", git }).ok).toBe(
      false,
    );
  });

  it("never states Git to an unpaired caller", () => {
    expect(
      validateCodingWorkbenchRuntimeRevertChannelPayload({ session: "unpaired", git: READ }).ok,
    ).toBe(false);
  });
});

describe("revert channel payload where the system has no Undo", () => {
  it("accepts a damaged record only in the retained revert", () => {
    const unavailable = "undo-record-damaged";
    expect(
      validateCodingWorkbenchRuntimeRevertChannelPayload({
        session: "active",
        revert: { ...STATE, fileCount: 0, unavailable },
      }).ok,
    ).toBe(true);
    expect(
      validateCodingWorkbenchRuntimeRevertChannelPayload({ session: "active", unavailable }).ok,
    ).toBe(false);
  });

  it("accepts the closed reasons and refuses any other", () => {
    for (const unavailable of ["windows", "keiko-restarted", "run-stopped"]) {
      expect(
        validateCodingWorkbenchRuntimeRevertChannelPayload({ session: "active", unavailable }).ok,
      ).toBe(true);
    }
    expect(
      validateCodingWorkbenchRuntimeRevertChannelPayload({
        session: "active",
        unavailable: "C:/somewhere",
      }).ok,
    ).toBe(false);
  });
});

describe("a cut-off undo on the revert channel", () => {
  it("knows one more answer than an undo does", () => {
    expect(
      ["undo", "restore", "dismiss"].every(isCodingWorkbenchRuntimeInterruptedRevertAction),
    ).toBe(true);
    expect(isCodingWorkbenchRuntimeRevertAction("dismiss")).toBe(false);
  });

  const LEFT = {
    action: "undo",
    written: { count: 30, paths: ["a.txt"] },
    outstanding: { count: 60, paths: [] },
    byHand: { count: 2, paths: ["b.txt"] },
    unclear: { count: 0, paths: [] },
  };
  const valid = (interrupted: unknown): boolean =>
    validateCodingWorkbenchRuntimeRevertChannelPayload({
      session: "active",
      revert: { ...STATE, interrupted },
    }).ok;

  it("carries what is left, by what each file shows", () => {
    expect(valid(LEFT)).toBe(true);
    expect(valid({ ...LEFT, action: "restore", staged: true })).toBe(true);
  });

  it.each([
    ["no object", 1],
    ["a foreign action", { ...LEFT, action: "commit" }],
    ["an unknown field", { ...LEFT, root: "/home" }],
    ["a missing list", { ...LEFT, unclear: undefined }],
    ["more names than files", { ...LEFT, written: { count: 0, paths: ["a.txt"] } }],
    ["a path that hides something", { ...LEFT, written: { count: 1, paths: ["a\u202e.txt"] } }],
    ["an unknown field in a list", { ...LEFT, written: { count: 1, paths: [], patch: "" } }],
    ["no list of names", { ...LEFT, written: { count: 1, paths: "a.txt" } }],
    ["no list for the person", { ...LEFT, byHand: undefined }],
    ["a staged flag that says no", { ...LEFT, staged: false }],
  ])("refuses %s", (_name, interrupted) => {
    expect(valid(interrupted)).toBe(false);
  });
});

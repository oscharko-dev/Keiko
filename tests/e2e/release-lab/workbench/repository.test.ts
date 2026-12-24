import { expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  assertMarker,
  assertRepositoryOrigins,
  assertUnchangedPeer,
} from "../../../../scripts/testing/release-lab/workbench/repository.mjs";

it("LAB-0177 checks the edited bytes in each location and the bytes of the peer", () => {
  const marker = "LAB0123";
  const initial = "The marker has not been written.\n";
  const written = marker + "\n";
  assertMarker(written, written, initial, marker, "local");
  assertMarker(written, initial, initial, marker, "worktree");
  expect(() => {
    assertMarker(initial, initial, written, marker, "worktree");
  }).toThrow("repo-marker-location");
  expect(() => {
    assertMarker(written, initial, written, marker, "worktree");
  }).toThrow("repo-peer-changed");
  expect(() => {
    assertMarker(written, written, initial, marker, "worktree");
  }).toThrow("repo-base-changed");
});

it("LAB-0177 notices any change in the peer repository", () => {
  const before = { head: "a", status: "", files: ["README.md"] };
  assertUnchangedPeer(before, structuredClone(before));
  for (const delta of [{ head: "b" }, { status: "?? new.txt" }, { files: [] }]) {
    expect(() => {
      assertUnchangedPeer(before, { ...before, ...delta });
    }).toThrow("repo-peer-changed");
  }
});

it("LAB-0177 distinguishes an independently restored repository from a shell default", () => {
  const rows = ["none", "window", "shell", "window", "window", "window"].map(
    (repositorySource, index) => ({
      correlationId: `fixture-${String(index)}`,
      repositorySource,
      level: "info",
      loss: "none",
      completeness: "complete",
    }),
  );
  const repositories = ["/test/repo-a", "/test/repo-b"];
  expect(() => {
    assertRepositoryOrigins(rows, repositories);
  }).not.toThrow();
  const altered = rows.map((row, index) =>
    index === 5 ? { ...row, repositorySource: "shell" } : row,
  );
  expect(() => {
    assertRepositoryOrigins(altered, repositories);
  }).toThrow("repo-origin-count");
  const replaceFirst = (delta: object): object[] =>
    rows.map((row, index) => (index === 0 ? { ...row, ...delta } : row));
  for (const delta of [
    { correlationId: "fixture-1" },
    { correlationId: "" },
    { level: "warn" },
    { loss: "unknown" },
    { completeness: "partial" },
    { repositorySource: "guessed" },
  ]) {
    expect(() => {
      assertRepositoryOrigins(replaceFirst(delta), repositories);
    }, JSON.stringify(delta)).toThrow("repo-origin-evidence");
  }
  for (const path of repositories) {
    expect(() => {
      assertRepositoryOrigins(replaceFirst({ detail: path }), repositories);
    }).toThrow("repo-origin-disclosure");
  }
});

it("LAB-0177 binds Start to the installed origin and exact Workbench slot", async () => {
  const baseURL = "http://127.0.0.1:49172";
  const start = `${baseURL}/api/coding-workbench/runtime/runs`;
  const headers = (slot: string | undefined): Record<string, string> =>
    slot === undefined ? {} : { "x-keiko-workbench-slot": slot };
  const request = (
    url: string,
    method: string,
    slot?: string,
  ): {
    url: () => string;
    method: () => string;
    headers: () => Record<string, string>;
  } => ({ url: () => url, method: () => method, headers: () => headers(slot) });
  const { matchesRepositoryStart } =
    (await import("../../../../scripts/testing/release-lab/workbench/repository.mjs")) as unknown as {
      matchesRepositoryStart: (
        wire: ReturnType<typeof request>,
        scope: { baseURL: string; slot: number },
      ) => boolean;
    };
  expect(matchesRepositoryStart(request(start, "POST"), { baseURL, slot: 0 })).toBe(true);
  expect(matchesRepositoryStart(request(start, "POST", "1"), { baseURL, slot: 1 })).toBe(true);
  for (const other of [
    request(start, "POST"),
    request(start, "POST", "invalid"),
    request(start.replace(":49172", ":49173"), "POST", "1"),
    request(`${start}/unrelated`, "POST", "1"),
    request(start, "GET", "1"),
  ]) {
    expect(matchesRepositoryStart(other, { baseURL, slot: 1 })).toBe(false);
  }
});

it("LAB-0436 independently detects a changed draft and changed repository after cold restore", async () => {
  const first = {
    id: "coding-first",
    path: "/synthetic/alpha",
    label: "alpha",
    draft: { text: "Alpha draft", revision: 1 },
  };
  const second = {
    id: "coding-second",
    path: "/synthetic/bravo",
    label: "bravo",
    draft: { text: "Bravo draft", revision: 2 },
  };
  const expected = { storageId: "owned-store", windows: [first, second] };
  const { assertColdWorkbenchRestore, rejectColdWorkbenchChanges } =
    (await import("../../../../scripts/testing/release-lab/workbench/repository.mjs")) as unknown as {
      assertColdWorkbenchRestore: (baseline: typeof expected, observation: typeof expected) => void;
      rejectColdWorkbenchChanges: (
        baseline: typeof expected,
        changed: typeof expected,
        observation: typeof expected,
      ) => Promise<void>;
    };
  assertColdWorkbenchRestore(expected, expected);
  const changedRepository = { ...second, path: first.path, label: first.label };
  const repositoryOnly = {
    ...expected,
    windows: [first, changedRepository],
  };
  const newDraft = { text: "Revised Bravo draft", revision: 3 };
  const draftOnly = { ...expected, windows: [first, { ...second, draft: newDraft }] };
  const changed = {
    ...repositoryOnly,
    windows: [first, { ...changedRepository, draft: newDraft }],
  };
  assertColdWorkbenchRestore(changed, changed);
  await expect(rejectColdWorkbenchChanges(expected, changed, changed)).resolves.toBeUndefined();
  for (const oneChange of [repositoryOnly, draftOnly]) {
    await expect(rejectColdWorkbenchChanges(expected, oneChange, oneChange)).rejects.toThrow(
      "desktop-control-undetected",
    );
  }
  expect(() => {
    assertColdWorkbenchRestore(expected, {
      ...expected,
      windows: [first, { ...second, draft: first.draft }],
    });
  }).toThrow("wrong-draft-revision");
  expect(() => {
    assertColdWorkbenchRestore(expected, { ...expected, storageId: "different-store" });
  }).toThrow("workbench-cold-store");
});

it("LAB-0436 requires the original durable store and an empty server layout cache before navigation", async () => {
  const empty = { storageId: "owned-store", revision: 0, windows: [], connections: [] };
  const { assertColdWorkspaceRestart } =
    (await import("../../../../scripts/testing/release-lab/workbench/repository.mjs")) as unknown as {
      assertColdWorkspaceRestart: (storageId: string, snapshot: object) => void;
    };
  assertColdWorkspaceRestart(empty.storageId, empty);
  expect(() => {
    assertColdWorkspaceRestart(empty.storageId, { ...empty, storageId: "different-store" });
  }).toThrow("workbench-cold-store");
  for (const cached of [
    { ...empty, revision: 1 },
    { ...empty, windows: [{ id: "coding" }] },
    { ...empty, connections: [{ id: "synthetic-edge" }] },
  ]) {
    expect(() => {
      assertColdWorkspaceRestart(empty.storageId, cached);
    }).toThrow("workbench-cold-cache-not-empty");
  }
});

it("LAB-0436 rejects disclosure of every acknowledged draft including the overwritten revision", async () => {
  const { assertColdDraftLogPrivate } =
    (await import("../../../../scripts/testing/release-lab/workbench/repository.mjs")) as unknown as {
      assertColdDraftLogPrivate: (
        rows: readonly object[],
        windows: readonly { path: string }[],
        saves: readonly { text: string }[],
      ) => void;
    };
  const windows = [{ path: "/synthetic/alpha" }, { path: "/synthetic/bravo" }];
  const saves = [
    { text: "Alpha draft" },
    { text: 'Superseded "Bravo" draft' },
    { text: "Bravo draft" },
    { text: "Control Bravo draft" },
  ];
  assertColdDraftLogPrivate([{ op: "chat.draft.operation", count: saves.length }], windows, saves);
  for (const save of saves) {
    expect(() => {
      assertColdDraftLogPrivate([{ details: save.text }], windows, saves);
    }).toThrow("workbench-cold-log-disclosure");
  }
});

it("LAB-0004 binds two distinct approval decisions to their file scopes and exact effects", async () => {
  const runId = "run-00000001";
  const complete = {
    completeness: "complete",
    loss: "none",
    instanceId: "abcdef01",
    correlationId: runId,
  };
  const binding = { permissionKind: "workspace-write", actionClass: "workspace-write" };
  const decisions = [
    {
      requestId: "ask-one",
      expectedRevision: 3,
      decision: "approved",
      correlation: "post-one",
      resourceDigest: "a".repeat(64),
    },
    {
      requestId: "ask-two",
      expectedRevision: 7,
      decision: "denied",
      correlation: "post-two",
      resourceDigest: "b".repeat(64),
    },
  ] as const;
  const rows = decisions.flatMap(({ requestId, decision, resourceDigest, expectedRevision }) => [
    {
      ...complete,
      ...binding,
      runId,
      op: "coding-runtime.approval.waiting",
      revision: expectedRevision,
      requestId,
    },
    {
      ...complete,
      runId,
      op: "coding-runtime.approval.decided",
      revision: expectedRevision + 1,
      requestId,
      decision,
    },
    {
      ...complete,
      op: "coding-runtime.native-policy.decided",
      mode: "governed-assist",
      permission: "edit",
      effect: "ask",
      requestId,
      outcome: decision,
      resourceDigest,
    },
  ]);
  const approvedEdit = { before: "first before\n", after: "first after\n" };
  const approvedFile = createHash("sha256").update(approvedEdit.after).digest("hex");
  const proof = { runId, decisions, rows, approvedEdit, approvedFile };
  const {
    assertWorkbenchApprovalLedger,
    assertWorkbenchApprovalFile,
    rejectWorkbenchApprovalReconnect,
  } =
    (await import("../../../../scripts/testing/release-lab/workbench/repository.mjs")) as unknown as {
      assertWorkbenchApprovalLedger: (
        id: string,
        posts: readonly object[],
        journal: readonly object[],
      ) => void;
      assertWorkbenchApprovalFile: (
        edit: typeof approvedEdit,
        received: string,
        allowed: boolean,
      ) => void;
      rejectWorkbenchApprovalReconnect: (observed: typeof proof) => Promise<void>;
    };
  assertWorkbenchApprovalLedger(runId, decisions, rows);
  assertWorkbenchApprovalFile(approvedEdit, approvedFile, true);
  await expect(rejectWorkbenchApprovalReconnect(proof)).resolves.toBeUndefined();
  for (const [index, row] of rows.slice(0, 3).entries()) {
    const wrongCorrelation = rows.map((entry, position) =>
      position === index ? { ...entry, correlationId: "run-00000002" } : entry,
    );
    expect(() => {
      assertWorkbenchApprovalLedger(runId, decisions, wrongCorrelation);
    }, row.op).toThrow("workbench-approval-run-correlation");
  }
  expect(() => {
    const swapped = decisions.map((decision, i) => ({
      ...decision,
      resourceDigest: (i === 0 ? decisions[1] : decisions[0]).resourceDigest,
    }));
    assertWorkbenchApprovalLedger(runId, swapped, rows);
  }).toThrow("workbench-approval-policy");
  expect(() => {
    assertWorkbenchApprovalLedger(runId, decisions, [
      ...rows.slice(0, 3),
      ...rows.slice(3).map((row) => ({ ...row, instanceId: "abcdef02" })),
    ]);
  }).toThrow("workbench-approval-reconnect-instance");
});

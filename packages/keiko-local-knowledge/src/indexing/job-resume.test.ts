// Tests for `findResumableJob` (Epic #189, Issue #196). Verifies that a `running` row in
// `indexing_jobs` is discoverable by capsule and that terminal-state rows are not.

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { KnowledgeCapsuleId, KnowledgeSourceId } from "@oscharko-dev/keiko-contracts";

import { createCapsule } from "../capsule-lifecycle.js";
import { addSourceToCapsule } from "../source-lifecycle.js";
import { freshStore, sampleCapsuleInput, sampleSourceInput } from "../_support.js";

import { finalizeJobRow, insertJobRow, type JobCounters } from "./job-persist.js";
import {
  findResumableJob,
  interruptedIndexingJobs,
  latestIndexingJobPerPod,
} from "./job-resume.js";
import type { KnowledgeStore } from "../store.js";

interface Fixture {
  readonly store: KnowledgeStore;
  readonly cleanup: () => void;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceId: KnowledgeSourceId;
}

function buildFixture(): Fixture {
  const { store, cleanup } = freshStore();
  const capsuleId = "cap-resume" as KnowledgeCapsuleId;
  const sourceId = "src-resume" as KnowledgeSourceId;
  createCapsule(store, sampleCapsuleInput({ id: capsuleId }));
  addSourceToCapsule(store, capsuleId, sampleSourceInput(sourceId));
  return { store, cleanup, capsuleId, sourceId };
}

const EMPTY_COUNTERS: JobCounters = {
  total: 0,
  processed: 0,
  failed: 0,
  skipped: 0,
  resumeToken: null,
};

describe("findResumableJob", () => {
  let fixture: Fixture;

  beforeEach(() => {
    fixture = buildFixture();
  });

  afterEach(() => {
    fixture.cleanup();
  });

  it("returns undefined when no jobs have ever been recorded for the capsule", () => {
    expect(findResumableJob(fixture.store, fixture.capsuleId)).toBeUndefined();
  });

  it("returns the row when an indexing_jobs row is in `running` state", () => {
    insertJobRow(fixture.store._internal.db, {
      id: "job-1",
      capsuleId: fixture.capsuleId,
      sourceIds: [fixture.sourceId],
      startedAt: 1_700_000_000_000,
    });
    const row = findResumableJob(fixture.store, fixture.capsuleId);
    expect(row).toBeDefined();
    expect(row?.id).toBe("job-1");
    expect(row?.status).toBe("running");
    expect(row?.sourceIds).toEqual([fixture.sourceId]);
  });

  it("returns undefined when the only job is terminally finalized", () => {
    insertJobRow(fixture.store._internal.db, {
      id: "job-1",
      capsuleId: fixture.capsuleId,
      sourceIds: [fixture.sourceId],
      startedAt: 1_700_000_000_000,
    });
    finalizeJobRow(fixture.store._internal.db, {
      id: "job-1",
      status: "succeeded",
      finishedAt: 1_700_000_001_000,
      counters: EMPTY_COUNTERS,
    });
    expect(findResumableJob(fixture.store, fixture.capsuleId)).toBeUndefined();
  });

  it("returns the most recent `running` row when multiple exist", () => {
    insertJobRow(fixture.store._internal.db, {
      id: "job-old",
      capsuleId: fixture.capsuleId,
      sourceIds: [fixture.sourceId],
      startedAt: 1_700_000_000_000,
    });
    insertJobRow(fixture.store._internal.db, {
      id: "job-new",
      capsuleId: fixture.capsuleId,
      sourceIds: [fixture.sourceId],
      startedAt: 1_700_000_010_000,
    });
    const row = findResumableJob(fixture.store, fixture.capsuleId);
    expect(row?.id).toBe("job-new");
  });

  it("resumes the same tied run as the Pod summary and detail", () => {
    for (const id of ["job-z", "job-a"]) {
      insertJobRow(fixture.store._internal.db, {
        id,
        capsuleId: fixture.capsuleId,
        sourceIds: [fixture.sourceId],
        startedAt: 1_700_000_000_000,
      });
    }
    expect(findResumableJob(fixture.store, fixture.capsuleId)?.id).toBe("job-z");
  });

  it("settles tied runs before the one it would keep", () => {
    for (const id of ["job-z", "job-a"]) {
      insertJobRow(fixture.store._internal.db, {
        id,
        capsuleId: fixture.capsuleId,
        sourceIds: [fixture.sourceId],
        startedAt: 1_700_000_000_000,
      });
    }
    expect(interruptedIndexingJobs(fixture.store).map((row) => [row.id, row.latest])).toEqual([
      ["job-a", false],
      ["job-z", true],
    ]);
  });

  it("shows the same tied run in the Pod overview", () => {
    for (const id of ["job-z", "job-a"]) {
      insertJobRow(fixture.store._internal.db, {
        id,
        capsuleId: fixture.capsuleId,
        sourceIds: [fixture.sourceId],
        startedAt: 1_700_000_000_000,
      });
    }
    expect(latestIndexingJobPerPod(fixture.store).map((row) => row.id)).toEqual(["job-z"]);
  });

  it("shows one latest run per Pod with what a resume needs, and only while it runs", () => {
    const db = fixture.store._internal.db;
    const run = { capsuleId: fixture.capsuleId, sourceIds: [fixture.sourceId] };
    insertJobRow(db, { ...run, id: "job-old", startedAt: 1_700_000_000_000 });
    insertJobRow(db, { ...run, id: "job-new", startedAt: 1_700_000_010_000 });
    db.prepare("UPDATE indexing_jobs SET resume_token = 'doc#u0#c0' WHERE id = 'job-new'").run();

    expect(latestIndexingJobPerPod(fixture.store)).toMatchObject([
      { id: "job-new", resumeToken: "doc#u0#c0", sourceIds: [fixture.sourceId] },
    ]);

    finalizeJobRow(db, {
      id: "job-new",
      status: "succeeded",
      finishedAt: 1_700_000_020_000,
      counters: EMPTY_COUNTERS,
    });
    const [settled] = latestIndexingJobPerPod(fixture.store);
    expect(settled).toMatchObject({ id: "job-new", finishedAt: 1_700_000_020_000, sourceIds: [] });
    expect(settled?.resumeToken).toBeUndefined();
  });

  it("scopes by capsule — a running job on a different capsule is not returned", () => {
    const otherCapsule = "cap-other" as KnowledgeCapsuleId;
    createCapsule(
      fixture.store,
      sampleCapsuleInput({ id: otherCapsule, storageReference: "other/c" }),
    );
    insertJobRow(fixture.store._internal.db, {
      id: "job-other",
      capsuleId: otherCapsule,
      sourceIds: [],
      startedAt: 1_700_000_000_000,
    });
    expect(findResumableJob(fixture.store, fixture.capsuleId)).toBeUndefined();
    expect(findResumableJob(fixture.store, otherCapsule)?.id).toBe("job-other");
  });

  it("returns the resume_token when one was persisted by a prior progress update", () => {
    insertJobRow(fixture.store._internal.db, {
      id: "job-1",
      capsuleId: fixture.capsuleId,
      sourceIds: [fixture.sourceId],
      startedAt: 1_700_000_000_000,
    });
    // Directly seed the resume_token via a counter update — mirrors what the orchestrator
    // writes via `updateJobCounters` after each successful embedded document.
    fixture.store._internal.db
      .prepare("UPDATE indexing_jobs SET resume_token = :t WHERE id = :id")
      .run({ t: "doc-1#unit-1#c12", id: "job-1" });
    const row = findResumableJob(fixture.store, fixture.capsuleId);
    expect(row).toBeDefined();
    expect(row?.resumeToken).toBe("doc-1#unit-1#c12");
  });
});

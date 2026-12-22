// #4698 review 4908734460: each append rewrites one bounded segment and its checkpoint. The reads
// verify the chain across segments, concurrent appends, and an interruption between those writes.

import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import fs, { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEMORY_AUDIT_NAMESPACE } from "@oscharko-dev/keiko-contracts/runtime/evidence";
import type { MemoryAuditEvent, MemoryId, MemoryUserId } from "@oscharko-dev/keiko-contracts";
import {
  createInMemoryEvidenceStore,
  createNodeEvidenceStore,
  type EvidenceStore,
  type NodeEvidenceStore,
} from "@oscharko-dev/keiko-evidence";
import {
  appendMemoryAuditEvents,
  assertMemoryAuditDayWritable,
  auditRunIdFor,
  auditSegmentRunId,
  listMemoryAuditDays,
  MAX_SEGMENT_EVENTS,
  readMemoryAuditDayUnverified,
  readVerifiedMemoryAuditDay,
  verifyMemoryAuditHashChain,
} from "./memory-audit-ledger.js";

const NOW = Date.UTC(2026, 11, 15, 8);
const DAY = auditRunIdFor(NOW);
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function recall(index: number): MemoryAuditEvent {
  return {
    schemaVersion: "1",
    kind: "memory:retrieved",
    eventId: `evt-${String(index)}`,
    occurredAt: NOW,
    initiatorSurface: "workflow",
    summary: "retrieval returned 1 record",
    scopes: [{ kind: "user", userId: "u-1" as MemoryUserId }],
    matchedMemoryIds: [`mem-${String(index)}` as MemoryId],
  };
}

function eventIds(store: EvidenceStore): readonly string[] {
  return readVerifiedMemoryAuditDay(store, DAY).map((event) => event.eventId);
}

function nodeStore(): NodeEvidenceStore {
  const dir = mkdtempSync(join(tmpdir(), "keiko-audit-ledger-"));
  dirs.push(dir);
  return createNodeEvidenceStore(dir);
}

function expectRotatedDay(store: NodeEvidenceStore): void {
  const day = store.scope([MEMORY_AUDIT_NAMESPACE, DAY]);
  if (day === undefined) throw new Error("Missing audit day");
  expect(listMemoryAuditDays(day, NOW)).toEqual([[DAY, [0, 1]]]);
}

// A second process: its own object, so its own remembered position, over the same files.
function sameFiles(store: EvidenceStore): EvidenceStore {
  const location = store.location;
  const node = store as Partial<NodeEvidenceStore>;
  const scoped = node.scope === undefined ? {} : { scope: node.scope };
  return {
    ...scoped,
    put: (runId, json) => store.put(runId, json),
    get: (runId) => store.get(runId),
    list: () => store.list(),
    ...(location === undefined ? {} : { location: (runId: string) => location(runId) }),
    delete: (runId): void => {
      store.delete(runId);
    },
    update: (runId, update): string => {
      if (store.update === undefined) throw new Error("store without update");
      return store.update(runId, update);
    },
  };
}

interface WriteLog {
  readonly runId: string;
  readonly events?: number;
}

function recordingWrites(store: EvidenceStore, writes: WriteLog[]): EvidenceStore {
  return {
    ...sameFiles(store),
    update: (runId, update): string => {
      if (store.update === undefined) throw new Error("store without update");
      return store.update(runId, (existing) => {
        const next = update(existing);
        const payload: unknown = JSON.parse(next);
        writes.push({ runId, ...(Array.isArray(payload) ? { events: payload.length } : {}) });
        return next;
      });
    },
  };
}

describe("memory audit ledger segments", () => {
  it("does not enumerate unrelated evidence on a subsequent Node-backed day write", () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-audit-ledger-"));
    dirs.push(dir);
    const store = createNodeEvidenceStore(dir);
    const root = realpathSync(dir);
    appendMemoryAuditEvents(store, DAY, [recall(1)]);
    for (let index = 0; index < 64; index += 1) {
      store.put(`other-evidence-${String(index)}`, "{}");
    }

    const readDirectory = vi.spyOn(fs, "readdirSync");
    syncBuiltinESMExports();
    try {
      assertMemoryAuditDayWritable(createNodeEvidenceStore(dir), DAY);
      appendMemoryAuditEvents(createNodeEvidenceStore(dir), DAY, [recall(2)]);
      expect(readDirectory.mock.calls.some(([path]) => path === root)).toBe(false);
    } finally {
      readDirectory.mockRestore();
      syncBuiltinESMExports();
    }
    expect(eventIds(store)).toEqual(["evt-1", "evt-2"]);
  });

  it("resumes a copied flat day and preserves the exact chain across publication", () => {
    const store = nodeStore();
    const legacy = createInMemoryEvidenceStore();
    const tailId = `${DAY}.tail`;
    appendMemoryAuditEvents(
      legacy,
      DAY,
      Array.from({ length: MAX_SEGMENT_EVENTS }, (_, index) => recall(index)),
    );
    appendMemoryAuditEvents(legacy, DAY, [recall(MAX_SEGMENT_EVENTS)]);
    for (const id of legacy.list()) store.put(id, legacy.get(id) ?? "");

    // Interrupted migration already copied some sealed bytes, but did not publish the route.
    const staged = store.scope([MEMORY_AUDIT_NAMESPACE, DAY], true);
    expect(staged).toBeDefined();
    staged?.put(DAY, legacy.get(DAY) ?? "");
    expect(eventIds(store)).toEqual(eventIds(legacy));

    appendMemoryAuditEvents(store, DAY, [recall(MAX_SEGMENT_EVENTS + 1)]);
    expect(staged?.get(DAY)).toBe(legacy.get(DAY));
    expect(eventIds(store)).toEqual([...eventIds(legacy), recall(MAX_SEGMENT_EVENTS + 1).eventId]);

    const routedCheckpoint = staged?.get(tailId);
    staged?.delete(DAY);
    expect(() => eventIds(store)).toThrow(/missing a segment/u);
    expect(() => {
      assertMemoryAuditDayWritable(store, DAY);
    }).toThrow(/missing a segment/u);
    expect(() => {
      appendMemoryAuditEvents(store, DAY, [recall(7_999)]);
    }).toThrow(/missing a segment/u);
    expect(staged?.get(tailId)).toBe(routedCheckpoint);
  });

  it.each([readVerifiedMemoryAuditDay, readMemoryAuditDayUnverified])(
    "can read the legacy snapshot during first publication through %p",
    (read) => {
      const store = nodeStore();
      const legacy = createInMemoryEvidenceStore();
      appendMemoryAuditEvents(legacy, DAY, [recall(1)]);
      for (const id of legacy.list()) store.put(id, legacy.get(id) ?? "");

      const racing: NodeEvidenceStore = {
        ...store,
        scope: (parts, create): NodeEvidenceStore | undefined => {
          const scoped = store.scope(parts, create);
          if (parts.at(-1) === DAY && scoped === undefined) {
            appendMemoryAuditEvents(store, DAY, [recall(2)]);
          }
          return scoped;
        },
      };
      expect(read(racing, DAY).map((event) => event.eventId)).toEqual(["evt-1"]);
      expect(eventIds(store)).toEqual(["evt-1", "evt-2"]);
    },
  );

  it("checks the copied bytes before activating a migrated legacy day", () => {
    const store = nodeStore();
    const legacy = createInMemoryEvidenceStore();
    const tailId = `${DAY}.tail`;
    appendMemoryAuditEvents(legacy, DAY, [recall(1)]);
    for (const id of legacy.list()) store.put(id, legacy.get(id) ?? "");

    const changing: NodeEvidenceStore = {
      ...store,
      scope: (parts, create): NodeEvidenceStore | undefined => {
        const scoped = store.scope(parts, create);
        if (scoped === undefined || !create) return scoped;
        return {
          ...scoped,
          put: (id, bytes): string =>
            scoped.put(
              id,
              id === DAY ? bytes.replace("retrieval returned 1 record", "modified copy") : bytes,
            ),
        };
      },
    };
    expect(() => {
      appendMemoryAuditEvents(changing, DAY, [recall(2)]);
    }).toThrow(/day copy differs from its source/u);
    expect(store.get(tailId)).toBe(legacy.get(tailId));
  });

  it("refuses a routed day whose scoped checkpoint was lost during restore", () => {
    const store = nodeStore();
    appendMemoryAuditEvents(store, DAY, [recall(1)]);
    const scoped = store.scope([MEMORY_AUDIT_NAMESPACE, DAY]);
    expect(scoped).toBeDefined();
    scoped?.delete(`${DAY}.tail`);
    expect(listMemoryAuditDays(store, NOW)).toEqual([[DAY, []]]);
    expect(() => eventIds(store)).toThrow(/scope or checkpoint is missing/u);
    expect(() => {
      appendMemoryAuditEvents(store, DAY, [recall(2)]);
    }).toThrow(/scope or checkpoint is missing/u);
    expect(scoped?.get(DAY)).toContain("evt-1");
  });

  it("does not mistake a surviving active scope for an unpublished empty day", () => {
    const store = nodeStore();
    appendMemoryAuditEvents(store, DAY, [recall(1)]);
    store.delete(`${DAY}.tail`);

    expect(listMemoryAuditDays(store, NOW)).toEqual([[DAY, []]]);
    expect(() => eventIds(store)).toThrow(/conflicts with its unpublished routing record/u);
    expect(() => {
      appendMemoryAuditEvents(store, DAY, [recall(2)]);
    }).toThrow(/conflicts with its unpublished routing record/u);
    expect(store.get(`${DAY}.tail`)).toBeUndefined();
  });

  it("replays a legacy day larger than the engine's function argument limit", () => {
    const store = createInMemoryEvidenceStore();
    const count = 150_000;
    const events = Array.from({ length: count }, (_, index) => recall(index));
    store.put(DAY, JSON.stringify(events));

    const replay = readVerifiedMemoryAuditDay(store, DAY);
    expect(replay).toHaveLength(count);
    expect(replay[0]).toEqual(events[0]);
    expect(replay.at(-1)).toEqual(events.at(-1));
  });

  it("rotates at the bound, so each append rewrites one bounded segment and one checkpoint", () => {
    const writes: WriteLog[] = [];
    const store = recordingWrites(createInMemoryEvidenceStore(), writes);
    const total = 2 * MAX_SEGMENT_EVENTS + 10;
    for (let index = 0; index < total; index += 1) {
      appendMemoryAuditEvents(store, DAY, [recall(index)]);
    }
    expect(listMemoryAuditDays(store, NOW)).toEqual([[DAY, [0, 1, 2]]]);
    expect(store.list()).toContain(auditSegmentRunId(DAY, 2));
    // The largest write of the whole day is one full segment, not the day.
    expect(Math.max(...writes.map((write) => write.events ?? 0))).toBe(MAX_SEGMENT_EVENTS);
    expect(writes.filter((write) => write.events !== undefined)).toHaveLength(total);
    expect(writes.filter((write) => write.events === undefined)).toHaveLength(total);
    expect(writes.filter((write) => write.runId === DAY)).toHaveLength(MAX_SEGMENT_EVENTS);
    expect(eventIds(store)).toEqual(
      Array.from({ length: total }, (_, index) => `evt-${String(index)}`),
    );
    // Segment 0 still verifies on its own, as every earlier reader expects.
    expect(verifyMemoryAuditHashChain(store.get(DAY) ?? "")).toEqual({ ok: true });
  });

  it("never rewrites an oversized day written before segments, and chains on from it", () => {
    const writes: WriteLog[] = [];
    const base = createInMemoryEvidenceStore();
    const legacy = createInMemoryEvidenceStore();
    for (let index = 0; index < MAX_SEGMENT_EVENTS + 40; index += 1) {
      // One segment of an earlier writer: the same chain, past today's bound.
      const json = legacy.get(DAY);
      const events = json === undefined ? [] : (JSON.parse(json) as unknown[]);
      legacy.put(DAY, JSON.stringify([...events, recall(index)]));
    }
    base.put(DAY, legacy.get(DAY) ?? "[]");
    const store = recordingWrites(base, writes);
    appendMemoryAuditEvents(store, DAY, [recall(9_000)]);
    expect(
      writes.filter((write) => write.events !== undefined).map((write) => write.runId),
    ).toEqual([auditSegmentRunId(DAY, 1)]);
    expect(writes.filter((write) => write.events === undefined)).toHaveLength(1);
    expect(eventIds(store).at(-1)).toBe("evt-9000");
    expect(eventIds(store)).toHaveLength(MAX_SEGMENT_EVENTS + 41);
  });

  it("rejects a partial restore that lost the last committed segment", () => {
    const store = createInMemoryEvidenceStore();
    appendMemoryAuditEvents(
      store,
      DAY,
      Array.from({ length: MAX_SEGMENT_EVENTS }, (_, index) => recall(index)),
    );
    appendMemoryAuditEvents(store, DAY, [recall(MAX_SEGMENT_EVENTS)]);
    expect(eventIds(store)).toHaveLength(MAX_SEGMENT_EVENTS + 1);

    const tail = auditSegmentRunId(DAY, 1);
    store.delete(tail);
    expect(() => readVerifiedMemoryAuditDay(store, DAY)).toThrow(
      "memory audit day tail is missing",
    );
    expect(() => {
      appendMemoryAuditEvents(store, DAY, [recall(9_000)]);
    }).toThrow("memory audit day tail is missing");
    expect(store.get(tail)).toBeUndefined();
  });

  it("rejects a shorter snapshot of the last segment and does not recreate its events", () => {
    const store = createInMemoryEvidenceStore();
    appendMemoryAuditEvents(store, DAY, [recall(1)]);
    const snapshot = store.get(DAY) ?? "";
    appendMemoryAuditEvents(store, DAY, [recall(2)]);
    store.put(DAY, snapshot);

    expect(() => readVerifiedMemoryAuditDay(store, DAY)).toThrow(
      "memory audit day tail is missing",
    );
    expect(() => {
      appendMemoryAuditEvents(store, DAY, [recall(3)]);
    }).toThrow("memory audit day tail is missing");
    expect(store.get(DAY)).toBe(snapshot);
  });

  it.each([
    ["same segment", 1, 0],
    ["rotated segment", MAX_SEGMENT_EVENTS, 1],
  ] as const)(
    "checks a recovered extension in the %s before extending it",
    (_name, committed, index) => {
      const store = createInMemoryEvidenceStore();
      appendMemoryAuditEvents(
        store,
        DAY,
        Array.from({ length: committed }, (_, sequence) => recall(sequence)),
      );
      const checkpointId = store.list().find((id) => id === `${DAY}.tail`);
      const checkpoint = checkpointId === undefined ? undefined : store.get(checkpointId);
      if (checkpoint === undefined || checkpointId === undefined)
        throw new Error("Missing checkpoint");
      appendMemoryAuditEvents(store, DAY, [recall(committed)]);
      store.put(checkpointId, checkpoint);

      expect(eventIds(store)).toHaveLength(committed + 1);
      const segmentId = auditSegmentRunId(DAY, index);
      const segment = store.get(segmentId);
      if (segment === undefined) throw new Error("Missing recovered segment");
      const events = JSON.parse(segment) as readonly MemoryAuditEvent[];
      const damaged = JSON.stringify(
        events.map((event, position) =>
          position === events.length - 1 ? { ...event, summary: "changed audit event" } : event,
        ),
      );
      store.put(segmentId, damaged);

      expect(() => eventIds(store)).toThrow(/eventHash mismatch/u);
      expect(() => {
        assertMemoryAuditDayWritable(store, DAY);
      }).toThrow(/eventHash mismatch/u);
      expect(() => {
        appendMemoryAuditEvents(store, DAY, [recall(committed + 1)]);
      }).toThrow(/eventHash mismatch/u);
      expect(store.get(checkpointId)).toBe(checkpoint);
      expect(store.get(segmentId)).toBe(damaged);

      store.put(segmentId, segment);
      assertMemoryAuditDayWritable(store, DAY);
      appendMemoryAuditEvents(store, DAY, [recall(committed + 1)]);
      expect(eventIds(store)).toHaveLength(committed + 2);
    },
  );

  it("keeps a fully missing day visible to verification through its checkpoint", () => {
    const store = createInMemoryEvidenceStore();
    appendMemoryAuditEvents(store, DAY, [recall(1)]);
    store.delete(DAY);

    expect(listMemoryAuditDays(store, NOW)).toEqual([[DAY, []]]);
    expect(() => readVerifiedMemoryAuditDay(store, DAY)).toThrow(
      "memory audit day tail is missing",
    );
  });

  it("refreshes candidate membership if another writer committed a new segment", () => {
    const store = createInMemoryEvidenceStore();
    appendMemoryAuditEvents(
      store,
      DAY,
      Array.from({ length: MAX_SEGMENT_EVENTS }, (_, index) => recall(index)),
    );
    const candidates = listMemoryAuditDays(store, NOW)[0]?.[1];
    expect(candidates).toEqual([0]);

    appendMemoryAuditEvents(sameFiles(store), DAY, [recall(MAX_SEGMENT_EVENTS)]);

    const events = readVerifiedMemoryAuditDay(store, DAY, candidates);
    expect(events).toHaveLength(MAX_SEGMENT_EVENTS + 1);
    expect(events.at(-1)?.eventId).toBe(`evt-${String(MAX_SEGMENT_EVENTS)}`);
  });

  it("reports a segment removed between listing and opening even without hash verification", () => {
    const store = createInMemoryEvidenceStore();
    appendMemoryAuditEvents(store, DAY, [recall(1)]);
    const interrupted: EvidenceStore = {
      ...sameFiles(store),
      get: (runId) => (runId === DAY ? undefined : store.get(runId)),
    };

    expect(() => readVerifiedMemoryAuditDay(interrupted, DAY)).toThrow(
      "listed memory audit segment could not be read",
    );
    expect(() => readMemoryAuditDayUnverified(interrupted, DAY)).toThrow(
      "listed memory audit segment could not be read",
    );
  });

  it("loses nothing when two processes append across a rotation", () => {
    const files = nodeStore();
    const seedCount = MAX_SEGMENT_EVENTS - 2;
    appendMemoryAuditEvents(
      files,
      DAY,
      Array.from({ length: seedCount }, (_, index) => recall(index)),
    );

    const first = sameFiles(files);
    const second = sameFiles(files);
    appendMemoryAuditEvents(first, DAY, [recall(seedCount)]);
    appendMemoryAuditEvents(second, DAY, [recall(seedCount + 1)]);
    appendMemoryAuditEvents(second, DAY, [recall(seedCount + 2)]);
    // The first process still remembers segment 0 after the second moved to segment 1.
    appendMemoryAuditEvents(first, DAY, [recall(seedCount + 3)]);

    const ids = eventIds(files);
    expect(ids).toEqual(Array.from({ length: seedCount + 4 }, (_, index) => recall(index).eventId));
    expectRotatedDay(files);
  });

  // Real processes on one folder, under the store's own file locks, appending at the same time.
  it("keeps every recall of concurrent processes in one verified chain across a rotation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-audit-ledger-"));
    dirs.push(dir);
    // The child processes load the built module (package tests run after build:packages).
    const ledger = new URL("../dist/memory-audit-ledger.js", import.meta.url).href;
    const evidence = import.meta.resolve("@oscharko-dev/keiko-evidence");
    const perProcess = 160;
    const script = `
      const { appendMemoryAuditEvents } = await import(${JSON.stringify(ledger)});
      const { createNodeEvidenceStore } = await import(${JSON.stringify(evidence)});
      const store = createNodeEvidenceStore(process.argv[1]);
      const event = JSON.parse(process.argv[3]);
      // Two events per append, as a recall with a use receipt writes them.
      for (let index = 0; index < ${String(perProcess)}; index += 2) {
        appendMemoryAuditEvents(store, process.argv[2], [
          { ...event, eventId: "p" + process.argv[4] + "-" + index },
          { ...event, eventId: "p" + process.argv[4] + "-" + (index + 1) },
        ]);
      }`;
    const exits = await Promise.all(
      [0, 1, 2, 3].map(
        (worker) =>
          new Promise<number | null>((resolve, reject) => {
            const child = spawn(
              process.execPath,
              [
                "--input-type=module",
                "-e",
                script,
                dir,
                DAY,
                JSON.stringify(recall(0)),
                String(worker),
              ],
              { stdio: ["ignore", "ignore", "inherit"] },
            );
            child.once("error", reject);
            child.once("exit", resolve);
          }),
      ),
    );
    expect(exits).toEqual([0, 0, 0, 0]);
    const store = createNodeEvidenceStore(dir);
    const ids = eventIds(store);
    expect(ids).toHaveLength(4 * perProcess);
    expect(new Set(ids).size).toBe(4 * perProcess);
    expectRotatedDay(store);
  }, 60_000);

  it("verifies and keeps accepting events after a crash mid-append", () => {
    const files = createInMemoryEvidenceStore();
    for (let index = 0; index < MAX_SEGMENT_EVENTS; index += 1) {
      appendMemoryAuditEvents(files, DAY, [recall(index)]);
    }
    // The process dies after computing the new segment, before its atomic write lands.
    const crashing: EvidenceStore = {
      ...sameFiles(files),
      update: (runId, update): string => {
        update(files.get(runId));
        throw new Error("process ended mid-append");
      },
    };
    expect(() => {
      appendMemoryAuditEvents(crashing, DAY, [recall(5_000)]);
    }).toThrow("process ended mid-append");
    expect(eventIds(files)).toHaveLength(MAX_SEGMENT_EVENTS);
    appendMemoryAuditEvents(sameFiles(files), DAY, [recall(5_001)]);
    expect(eventIds(files).at(-1)).toBe("evt-5001");
    expect(listMemoryAuditDays(files, NOW)).toEqual([[DAY, [0, 1]]]);
  });

  it("keeps the chain when a process ends right after its new segment was written", () => {
    const files = createInMemoryEvidenceStore();
    for (let index = 0; index < MAX_SEGMENT_EVENTS; index += 1) {
      appendMemoryAuditEvents(files, DAY, [recall(index)]);
    }
    // The write of segment 1 lands, then the process dies before it remembers its position.
    const crashing: EvidenceStore = {
      ...sameFiles(files),
      update: (runId, update): string => {
        if (files.update === undefined) throw new Error("store without update");
        files.update(runId, update);
        throw new Error("process ended after the write");
      },
    };
    expect(() => {
      appendMemoryAuditEvents(crashing, DAY, [recall(6_000)]);
    }).toThrow("process ended after the write");
    appendMemoryAuditEvents(sameFiles(files), DAY, [recall(6_001)]);
    expect(eventIds(files).slice(-2)).toEqual(["evt-6000", "evt-6001"]);
    expect(listMemoryAuditDays(files, NOW)).toEqual([[DAY, [0, 1]]]);
  });

  it("appends into an empty segment left by a writability check", () => {
    const store = createInMemoryEvidenceStore();
    for (let index = 0; index < MAX_SEGMENT_EVENTS; index += 1) {
      appendMemoryAuditEvents(store, DAY, [recall(index)]);
    }
    assertMemoryAuditDayWritable(sameFiles(store), DAY);
    expect(store.get(auditSegmentRunId(DAY, 1))).toBe("[]");
    expect(eventIds(store)).toHaveLength(MAX_SEGMENT_EVENTS);
    appendMemoryAuditEvents(sameFiles(store), DAY, [recall(7_000)]);
    expect(eventIds(store).at(-1)).toBe("evt-7000");
    expect(listMemoryAuditDays(store, NOW)).toEqual([[DAY, [0, 1]]]);
  });

  it("refuses to read or extend a day with a deleted segment", () => {
    const store = createInMemoryEvidenceStore();
    for (let index = 0; index < 2 * MAX_SEGMENT_EVENTS + 1; index += 1) {
      appendMemoryAuditEvents(store, DAY, [recall(index)]);
    }
    store.delete(auditSegmentRunId(DAY, 1));
    expect(() => readVerifiedMemoryAuditDay(store, DAY)).toThrow(/missing a segment/u);
    expect(() => {
      assertMemoryAuditDayWritable(store, DAY);
    }).toThrow(/missing a segment/u);
    expect(() => {
      appendMemoryAuditEvents(store, DAY, [recall(7_999)]);
    }).toThrow(/missing a segment/u);
    // A process that never saw this day would otherwise write into the gap and fork the chain.
    expect(() => {
      appendMemoryAuditEvents(sameFiles(store), DAY, [recall(8_000)]);
    }).toThrow(/missing a segment/u);
    expect(store.get(auditSegmentRunId(DAY, 1))).toBeUndefined();
    store.delete(DAY);
    expect(() => readVerifiedMemoryAuditDay(store, DAY)).toThrow(/missing a segment/u);
  });

  it("refuses a day whose middle segment was edited, instead of reading a forked chain", () => {
    const store = createInMemoryEvidenceStore();
    for (let index = 0; index < 2 * MAX_SEGMENT_EVENTS + 1; index += 1) {
      appendMemoryAuditEvents(store, DAY, [recall(index)]);
    }
    const removed = store.get(auditSegmentRunId(DAY, 1)) ?? "";
    store.put(
      auditSegmentRunId(DAY, 1),
      JSON.stringify((JSON.parse(removed) as unknown[]).slice(1)),
    );
    expect(() => readVerifiedMemoryAuditDay(store, DAY)).toThrow(/hash chain/u);
  });

  it("rejects an unwritable tail checkpoint before authorizing an audit write", () => {
    const store = createInMemoryEvidenceStore();
    const readOnlyCheckpoint: EvidenceStore = {
      ...sameFiles(store),
      update: (runId, update) => {
        if (runId !== DAY) throw new Error("audit checkpoint is read-only");
        return store.update?.(runId, update) ?? store.put(runId, update(store.get(runId)));
      },
    };

    expect(() => {
      assertMemoryAuditDayWritable(readOnlyCheckpoint, DAY);
    }).toThrow("audit checkpoint is read-only");
    expect(store.get(DAY)).toBeUndefined();
  });

  it("proves the open segment writable without adding an event", () => {
    const store = createInMemoryEvidenceStore();
    assertMemoryAuditDayWritable(store, DAY);
    expect(store.get(DAY)).toBe("[]");
    appendMemoryAuditEvents(store, DAY, [recall(1)]);
    store.put(DAY, "{");
    expect(() => {
      assertMemoryAuditDayWritable(sameFiles(store), DAY);
    }).toThrow(/corrupt/u);
    expect(store.get(DAY)).toBe("{");
  });
});

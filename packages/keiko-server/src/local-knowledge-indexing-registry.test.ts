import { describe, expect, it } from "vitest";
import {
  LocalKnowledgeIndexingBusyError,
  LocalKnowledgeIndexingRegistry,
} from "./local-knowledge-indexing-registry.js";

describe("LocalKnowledgeIndexingRegistry", () => {
  it("keeps the first run of a capsule when a second one asks", () => {
    const registry = new LocalKnowledgeIndexingRegistry();
    const first = registry.start("capsule-a");
    const duplicate = (): AbortController => registry.start("capsule-a");
    expect(duplicate).toThrow(LocalKnowledgeIndexingBusyError);
    expect(first.signal.aborted).toBe(false);
    registry.attachJobId("capsule-a", "job-a");
    expect(duplicate).toThrow(LocalKnowledgeIndexingBusyError);
    expect(first.signal.aborted).toBe(false);
    expect(registry.activeJobId("capsule-a")).toBe("job-a");
    expect(registry.isActiveJob("job-a")).toBe(true);
    expect(registry.start("capsule-b")).toBeDefined();
    expect(registry.activeJobId("capsule-b")).toBeUndefined();

    expect(registry.cancel("capsule-a")).toBe(true);
    expect(first.signal.aborted).toBe(true);
    // A cancelled run holds its capsule until it has ended.
    expect(duplicate).toThrow(LocalKnowledgeIndexingBusyError);

    registry.complete("capsule-a");
    expect(registry.activeJobId("capsule-a")).toBeUndefined();
    expect(registry.start("capsule-a").signal.aborted).toBe(false);
  });

  it("tracks active capsule jobs and aborts them on cancel and reset", () => {
    const registry = new LocalKnowledgeIndexingRegistry();

    expect(registry.cancel("missing")).toBe(false);
    registry.attachJobId("missing", "job-missing");
    registry.complete("missing");

    const first = registry.start("capsule-a");
    registry.attachJobId("capsule-a", "job-a");
    expect(registry.isActiveCapsule("capsule-a")).toBe(true);
    expect(registry.isActiveJob("job-a")).toBe(true);

    registry.attachJobId("capsule-a", "job-b");
    expect(registry.isActiveJob("job-a")).toBe(false);
    expect(registry.isActiveJob("job-b")).toBe(true);
    expect(registry.cancel("capsule-a")).toBe(true);
    expect(first.signal.aborted).toBe(true);

    registry.complete("capsule-a");
    expect(registry.isActiveCapsule("capsule-a")).toBe(false);
    expect(registry.isActiveJob("job-b")).toBe(false);

    const resetRun = registry.start("capsule-b");
    registry.attachJobId("capsule-b", "job-c");
    registry.reset();
    expect(resetRun.signal.aborted).toBe(true);
    expect(registry.isActiveCapsule("capsule-b")).toBe(false);
    expect(registry.isActiveJob("job-c")).toBe(false);
  });
});

import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";

// Activity Log proofs for deps-activity.ts's shared emitters (#3532): the memory-audit
// state-cache seed count, the task-workspace repository registration decision (registered /
// refused), and the server runtime shutdown lifecycle line. Each test drives the real exported
// emitter with a capturing sink and proves the persisted line against its registered operation.

import { describe, expect, it } from "vitest";
import {
  logChatContentPolicyResolved,
  logLaunchDirectorySeeded,
  logMemoryAuditStateCacheSeeded,
  logRuntimeShutdown,
  logTaskWorkspaceManifestReconnected,
  logTaskWorkspaceRepositoryRegistration,
  logTaskWorkspaceRootIdentityReleased,
} from "./deps-activity.js";
import { stopEveryWorkbench, stopRuntimeThenMcp } from "./deps.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

describe("logMemoryAuditStateCacheSeeded — Activity Log proof", () => {
  it("writes one body-free memory.audit.state-cache.seeded line carrying the seeded record count", () => {
    const sink = createBufferedServerLogSink();

    logMemoryAuditStateCacheSeeded(sink, "req-memory-audit-seed-0001", 42);

    expect(sink.events).toHaveLength(1);
    const [line] = sink.events;
    expect(line).toMatchObject({
      category: "memory",
      op: "memory.audit.state-cache.seeded",
      correlationId: "req-memory-audit-seed-0001",
      extra: { recordCount: 42, completeness: "complete", loss: "none" },
    });
    const proven = expectActivityLogProof(
      "memory.audit.state-cache.seeded.count",
      formatActivityLogProofLine(line ?? {}),
    );
    expect(proven).toMatchObject({ recordCount: 42 });
  });
});

describe("logLaunchDirectorySeeded — Activity Log proof", () => {
  it("records whether a start counted as opening its launch folder", () => {
    const sink = createBufferedServerLogSink();

    logLaunchDirectorySeeded(sink, "req-launch-seed-0001", "kept", 1);

    const [line] = sink.events;
    expect(line).toMatchObject({
      category: "process",
      op: "project.launch-directory.seeded",
      correlationId: "req-launch-seed-0001",
      extra: {
        outcome: "kept",
        unreadableFolderCount: 1,
        completeness: "complete",
        loss: "none",
      },
    });
    const proven = expectActivityLogProof(
      "project.launch-directory.seeded.outcome",
      formatActivityLogProofLine(line ?? {}),
    );
    expect(proven).toMatchObject({ outcome: "kept" });
  });
});

describe("logChatContentPolicyResolved — Activity Log proof (#4098)", () => {
  it("records the resolved Chat content policy and its closed setting", () => {
    const sink = createBufferedServerLogSink();

    logChatContentPolicyResolved(sink, "req-content-policy-0001", {
      policy: "preserve",
      setting: "off",
    });

    expect(sink.events).toHaveLength(1);
    const [line] = sink.events;
    expect(line).toMatchObject({
      level: "info",
      category: "security",
      op: "chat.content-policy.resolved",
      correlationId: "req-content-policy-0001",
      extra: { policy: "preserve", setting: "off" },
    });
    const proven = expectActivityLogProof(
      "chat.content-policy.resolved.setting",
      formatActivityLogProofLine(line ?? {}),
    );
    expect(proven).toMatchObject({ policy: "preserve", setting: "off" });
  });

  it("warns when a misspelled setting fails closed to the default projection", () => {
    const sink = createBufferedServerLogSink();

    logChatContentPolicyResolved(sink, "req-content-policy-0002", {
      policy: "redact",
      setting: "invalid",
    });

    expect(sink.events[0]).toMatchObject({
      level: "warn",
      op: "chat.content-policy.resolved",
      extra: { policy: "redact", setting: "invalid" },
    });
  });
});

describe("logTaskWorkspaceRepositoryRegistration — Activity Log proof", () => {
  it("writes a body-free task-workspace.repository.registered line at the restricted grant", () => {
    const sink = createBufferedServerLogSink();

    logTaskWorkspaceRepositoryRegistration(sink, "req-repo-registration-0001", {
      outcome: "registered",
      repositoryId: "repo_test",
      granted: false,
    });

    expect(sink.events).toHaveLength(1);
    const [line] = sink.events;
    expect(line).toMatchObject({
      category: "security",
      op: "task-workspace.repository.registered",
      correlationId: "req-repo-registration-0001",
      extra: { repositoryId: "repo_test", granted: false, completeness: "complete", loss: "none" },
    });
    const proven = expectActivityLogProof(
      "task-workspace.repository.registered.restricted",
      formatActivityLogProofLine(line ?? {}),
    );
    expect(proven).toMatchObject({ repositoryId: "repo_test", granted: false });
  });

  it("writes a body-free task-workspace.repository.identity-released line for a stale holder", () => {
    const sink = createBufferedServerLogSink();

    logTaskWorkspaceRootIdentityReleased(sink, "req-repo-registration-0003", "repo_stale");

    expect(sink.events).toHaveLength(1);
    const [line] = sink.events;
    expect(line).toMatchObject({
      category: "security",
      op: "task-workspace.repository.identity-released",
      correlationId: "req-repo-registration-0003",
      extra: { repositoryId: "repo_stale", completeness: "complete", loss: "none" },
    });
    const proven = expectActivityLogProof(
      "task-workspace.repository.identity-released.moved-folder",
      formatActivityLogProofLine(line ?? {}),
    );
    expect(proven).toMatchObject({ repositoryId: "repo_stale" });
  });

  it("writes a body-free task-workspace.repository.registration-refused line with its closed reason", () => {
    const sink = createBufferedServerLogSink();

    logTaskWorkspaceRepositoryRegistration(sink, "req-repo-registration-0002", {
      outcome: "refused",
      repositoryId: "repo_test",
      reason: "ui-database-inside-repository",
    });

    expect(sink.events).toHaveLength(1);
    const [line] = sink.events;
    expect(line).toMatchObject({
      level: "warn",
      category: "security",
      op: "task-workspace.repository.registration-refused",
      correlationId: "req-repo-registration-0002",
      errorKind: "unsafe-target",
      extra: {
        repositoryId: "repo_test",
        reason: "ui-database-inside-repository",
        completeness: "complete",
        loss: "none",
      },
    });
    const proven = expectActivityLogProof(
      "task-workspace.repository.registration-refused.reason",
      formatActivityLogProofLine(line ?? {}),
    );
    expect(proven).toMatchObject({ reason: "ui-database-inside-repository" });
  });
});

describe("logTaskWorkspaceManifestReconnected — Activity Log proof", () => {
  it("records the revoked trust when a managed root is reconnected", () => {
    const sink = createBufferedServerLogSink();

    logTaskWorkspaceManifestReconnected(sink, "req-manifest-reconnect-0001", "ws_test");

    expect(sink.events).toHaveLength(1);
    const [line] = sink.events;
    expect(line).toMatchObject({
      category: "security",
      op: "task-workspace.manifest.reconnected",
      correlationId: "req-manifest-reconnect-0001",
      extra: { workspaceId: "ws_test", trustRevoked: true, completeness: "complete", loss: "none" },
    });
    const proven = expectActivityLogProof(
      "task-workspace.manifest.reconnected.trust-revoked",
      formatActivityLogProofLine(line ?? {}),
    );
    expect(proven).toMatchObject({ workspaceId: "ws_test", trustRevoked: true });
  });
});

// #4279 (lifecycle audit): MCP connections closed first, and a close that threw left the coding
// runtime's process running with nothing left to stop it.
// #4681: one Workbench's stop threw while another was still stopping; disposal went on to close the
// shared MCP connections and the store under the Workbench that still needed them.
describe("stopEveryWorkbench", () => {
  it("waits for every Workbench to stop before it reports the first fault", async () => {
    let release: (() => void) | undefined;
    let heldSettled = false;
    const held = new Promise<{ ok: boolean }>((resolve) => {
      release = (): void => {
        heldSettled = true;
        resolve({ ok: true });
      };
    });
    let closedShared = false;
    const stopped = stopRuntimeThenMcp(
      (): ReturnType<typeof stopEveryWorkbench> =>
        stopEveryWorkbench([
          (): typeof held => Promise.reject(new Error("stop fault")),
          (): typeof held => held,
        ]),
      (): Promise<void> => {
        expect(heldSettled).toBe(true);
        closedShared = true;
        return Promise.resolve();
      },
    );
    // Far more turns than a rejection needs to travel through the stop chain.
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
    expect(closedShared).toBe(false);

    release?.();

    await expect(stopped).resolves.toMatchObject({
      outcome: "faulted",
      failure: { message: "stop fault" },
    });
    expect(closedShared).toBe(true);
  });

  it("reports a refusal from any Workbench and no stop at all as not applicable", async () => {
    await expect(
      stopEveryWorkbench([
        (): Promise<{ ok: boolean }> => Promise.resolve({ ok: true }),
        (): Promise<{ ok: boolean }> => Promise.resolve({ ok: false }),
      ]),
    ).resolves.toBe("refused");
    await expect(
      stopEveryWorkbench([(): Promise<{ ok: boolean }> => Promise.resolve({ ok: true })]),
    ).resolves.toBe("ended");
    await expect(stopEveryWorkbench([])).resolves.toBe("not-applicable");
  });
});

describe("stopRuntimeThenMcp", () => {
  it("stops the runtime first, and still stops it when closing MCP fails", async () => {
    const order: string[] = [];
    const stopped = await stopRuntimeThenMcp(
      () => {
        order.push("runtime");
        return Promise.resolve("ended");
      },
      () => {
        order.push("mcp");
        return Promise.reject(new Error("close fault"));
      },
    );

    expect(order).toEqual(["runtime", "mcp"]);
    expect(stopped.outcome).toBe("ended");
    expect(stopped.failure?.message).toBe("close fault");
  });

  it("still closes MCP when the runtime stop throws, and reports the runtime as faulted", async () => {
    let closed = false;
    const stopped = await stopRuntimeThenMcp(
      () => Promise.reject(new Error("stop fault")),
      () => {
        closed = true;
        return Promise.resolve();
      },
    );

    expect(closed).toBe(true);
    expect(stopped).toMatchObject({ outcome: "faulted", failure: { message: "stop fault" } });
  });

  it("wraps a non-error rejection with its cause", async () => {
    const stopped = await stopRuntimeThenMcp(
      () => Promise.resolve("not-applicable"),
      // A rejection that is not an Error, as a third-party close may produce.
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the case under test
      () => Promise.reject("plain"),
    );

    expect(stopped.outcome).toBe("not-applicable");
    expect(stopped.failure?.cause).toBe("plain");
  });
});

describe("logRuntimeShutdown — Activity Log proof", () => {
  it.each([0, 2])(
    "records a normal shutdown start at info with %i active runs",
    (activeRunCount) => {
      const sink = createBufferedServerLogSink();
      logRuntimeShutdown(sink, "req-runtime-shutdown-start", {
        state: "started",
        openSseStreamCount: 0,
        activeRunCount,
      });
      expect(sink.events[0]).toMatchObject({ level: "info", op: "server.runtime.shutdown" });
      expect(sink.events[0]).not.toHaveProperty("errorKind");
    },
  );

  it("keeps a faulted runtime at warn even when cleanup succeeds", () => {
    const sink = createBufferedServerLogSink();
    logRuntimeShutdown(sink, "req-runtime-shutdown-runtime-fault", {
      state: "completed",
      openSseStreamCount: 0,
      activeRunCount: 0,
      durationMs: 12,
      runtimeShutdown: "faulted",
      cleanup: "completed",
    });
    expect(sink.events[0]).toMatchObject({ level: "warn", errorKind: "internal" });
  });

  it("keeps a faulted cleanup at warn with its failure classification", () => {
    const sink = createBufferedServerLogSink();
    logRuntimeShutdown(sink, "req-runtime-shutdown-failed", {
      state: "completed",
      openSseStreamCount: 0,
      activeRunCount: 0,
      durationMs: 12,
      runtimeShutdown: "faulted",
      cleanup: "faulted",
    });
    expect(sink.events[0]).toMatchObject({ level: "warn", errorKind: "internal" });
  });

  it("writes a body-free server.runtime.shutdown line for a clean completed shutdown", () => {
    const sink = createBufferedServerLogSink();

    logRuntimeShutdown(sink, "req-runtime-shutdown-0001", {
      state: "completed",
      openSseStreamCount: 0,
      activeRunCount: 0,
      durationMs: 12,
      runtimeShutdown: "ended",
      cleanup: "completed",
    });

    expect(sink.events).toHaveLength(1);
    const [line] = sink.events;
    expect(line).toMatchObject({
      category: "process",
      op: "server.runtime.shutdown",
      correlationId: "req-runtime-shutdown-0001",
      extra: {
        state: "completed",
        openSseStreamCount: 0,
        activeRunCount: 0,
        durationMs: 12,
        runtimeShutdown: "ended",
        cleanup: "completed",
      },
    });
    const proven = expectActivityLogProof(
      "server.runtime.shutdown.lifecycle",
      formatActivityLogProofLine(line ?? {}),
    );
    expect(proven).toMatchObject({ state: "completed", runtimeShutdown: "ended" });
  });
});

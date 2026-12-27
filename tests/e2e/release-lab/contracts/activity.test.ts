import { describe, expect, it } from "vitest";
import {
  activityLogOperationSchema,
  attachActivityLogEventRegistration,
  withActivityLogCorrelation,
  withActivityLogParentCorrelation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  formatRegisteredServerLogLine,
  serverLogProcessIdentity,
  type ServerLogEvent,
} from "@oscharko-dev/keiko-activity-log";
import { formatActivityLogProofLine } from "../../../support/activity-log-proof.js";
import { requestSpeechToText } from "../../../../packages/keiko-model-gateway/src/speech-to-text-adapter.js";
import {
  logDependencies,
  logGraph,
  versionedRegistryHistory,
} from "../../../../scripts/testing/release-lab/contracts/log-graph.mjs";

describe("Activity Log package ownership", () => {
  const owner = "@oscharko-dev/keiko-activity-log";
  const domain = "@oscharko-dev/keiko-mcp";

  it("keeps the log package a leaf composed by the server and CLI", async () => {
    expect(await logGraph()).toEqual([]);
    expect(logDependencies("activity-log")).toEqual([
      "@oscharko-dev/keiko-contracts",
      "@oscharko-dev/keiko-security",
    ]);
    expect(logDependencies("server")).toContain(owner);
    expect(logDependencies("cli")).toContain(owner);
    expect(logDependencies("mcp")).not.toContain(owner);
  });

  it("rejects both directions of a direct domain dependency even with aligned project references", async () => {
    expect(await logGraph("owner-imports-domain")).toEqual([
      expect.stringContaining(owner + ": workspace dependencies " + domain + " are not allowed"),
    ]);
    expect(await logGraph("domain-imports-owner")).toEqual([
      expect.stringContaining(domain + ": workspace dependencies " + owner + " are not allowed"),
    ]);
  });
});

function changedRegistry(result: Awaited<ReturnType<typeof versionedRegistryHistory>>): boolean {
  const identity = result.actual.map(({ release, sourceCommit, catalogDigest }) => ({
    release,
    catalogDigest,
    sourceCommit,
  }));
  return JSON.stringify(identity) === JSON.stringify(result.expected);
}

describe("support registry history on version changes", () => {
  it("writes historical support snapshots for both tagged registries during set-version", async () => {
    const result = await versionedRegistryHistory();
    expect(result.version).toBe("1.1.11");
    expect(result.expected.map(({ release }) => release)).toEqual(["1.1.9", "1.1.10"]);
    expect(changedRegistry(result)).toBe(true);
  });

  it("withholds support history credit when the version changed without regenerating snapshots", async () => {
    const result = await versionedRegistryHistory(true);
    expect(result.version).toBe("1.1.11");
    expect(result.expected.map(({ release }) => release)).toEqual(["1.1.9", "1.1.10"]);
    expect(changedRegistry(result)).toBe(false);
  });
});

function forwarded(): ServerLogEvent {
  const registration = activityLogOperationSchema("gateway.instance.reused");
  if (!registration) throw new Error("Missing registered gateway operation");
  const event = attachActivityLogEventRegistration(
    {
      category: registration.category,
      op: registration.op,
      extra: { completeness: "complete", loss: "none", generation: 1 },
    },
    registration,
  );
  const correlated = withActivityLogCorrelation(event, "request-00000001");
  const spawned = withActivityLogParentCorrelation(correlated, "producer-00000001");
  return withActivityLogParentCorrelation(spawned, "adapter-00000001");
}

describe("Activity Log forwarding to the registered formatter", () => {
  it("writes the rebound registration with the original producer parent", () => {
    const record: unknown = JSON.parse(formatActivityLogProofLine(forwarded()));
    expect(record).toMatchObject({
      op: "gateway.instance.reused",
      generation: 1,
      correlationId: "request-00000001",
      parentCorrelationId: "producer-00000001",
      schemaVersion: 2,
    });
  });

  it("rejects a forwarded event that lost its registration in a spread", () => {
    const event = forwarded();
    expect(() => formatActivityLogProofLine({ ...event })).toThrow(
      expect.objectContaining({ kind: "unregistered-operation" }),
    );
    expect(() => formatActivityLogProofLine(event)).not.toThrow();
  });

  it("rejects omission of each required process or writer identity member", () => {
    const event = forwarded();
    const complete = { ...serverLogProcessIdentity(), seq: 1 };
    expect(() => formatRegisteredServerLogLine(event, undefined, complete)).not.toThrow();
    for (const field of [
      "schemaVersion",
      "registryVersion",
      "catalogDigest",
      "schemaDigest",
      "buildClass",
      "releaseClass",
      "platformClass",
      "productVersion",
      "compatibilityState",
      "writerCapability",
      "pid",
      "instanceId",
      "seq",
    ]) {
      const partial = { ...complete };
      expect(partial).toHaveProperty(field);
      expect(Reflect.deleteProperty(partial, field)).toBe(true);
      expect(() => formatRegisteredServerLogLine(event, undefined, partial), field).toThrow(
        expect.objectContaining({ kind: "invalid-identity" }),
      );
    }
  });
});

it("omits a provider HTTP status when transcription fails before any response", async () => {
  const lines: string[] = [];
  let dispatches = 0;
  const result = await requestSpeechToText({
    endpoint: "https://voice.example.invalid/v1",
    modelId: "test-voice",
    apiKey: "fixture",
    audio: Uint8Array.of(1, 2, 3),
    mimeType: "audio/wav",
    correlationId: "speech-00000001",
    fetchImpl: (): Promise<Response> => {
      dispatches++;
      return Promise.reject(new TypeError("fetch failed"));
    },
    log: {
      write(event): void {
        if (event.op.startsWith("speech.stt.request."))
          lines.push(formatActivityLogProofLine(event));
      },
    },
  });
  expect(result.ok).toBe(false);
  expect(dispatches).toBe(1);
  expect(lines).toHaveLength(2);
  const [dispatch, completion] = lines.map((line): unknown => JSON.parse(line));
  expect(dispatch).toMatchObject({
    op: "speech.stt.request.dispatch",
    audioFormat: "wav",
    audioBytes: 3,
  });
  expect(completion).toMatchObject({
    op: "speech.stt.request.completed",
    correlationId: "speech-00000001",
    outcome: "failed",
  });
  expect(completion).not.toHaveProperty("httpStatus");
});

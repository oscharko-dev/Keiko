import { afterEach, describe, expect, it } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { createServerLogger, setServerLogger } from "../observability/index.js";
import { servedBackendsRecorded } from "./containerEngineEvidence.js";

afterEach(resetServerLogger);

describe("servedBackendsRecorded (#4947)", () => {
  it("writes one line per engine asked, with the run's correlation", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const installed = {
      bubblewrap: false,
      unshare: false,
      seatbelt: false,
      docker: true,
      podman: true,
    };
    const served = await servedBackendsRecorded(
      installed,
      { cwd: "/private/project", processEnv: {}, platform: "win32" },
      "engine-asked-000001",
      { docker: () => Promise.resolve("refused"), podman: () => Promise.resolve("answered") },
    );
    expect(served.availability).toEqual({ ...installed, docker: false });

    const lines = sink.events
      .filter((event) => event.op === "editor.verification.container-engine")
      .map(formatActivityLogProofLine);
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expectActivityLogProof("editor.verification.container-engine.answer-recorded", line);
      expect(line).not.toContain("/private/project");
    }
    expect(lines.map((line) => JSON.parse(line) as unknown)).toMatchObject([
      { correlationId: "engine-asked-000001", engine: "docker", engineState: "refused" },
      { correlationId: "engine-asked-000001", engine: "podman", engineState: "answered" },
    ]);
  });

  it("passes over an engine for another platform and says so", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const served = await servedBackendsRecorded(
      { bubblewrap: false, unshare: false, seatbelt: false, docker: true, podman: true },
      { cwd: "/private/project", processEnv: {}, platform: "win32" },
      "engine-asked-000003",
      {
        docker: () => Promise.resolve("foreign-platform"),
        podman: () => Promise.resolve("answered"),
      },
    );
    expect(served.availability).toMatchObject({ docker: false, podman: true });
    expect(
      sink.events.filter((event) => event.op === "editor.verification.container-engine"),
    ).toMatchObject([
      { extra: { engine: "docker", engineState: "foreign-platform" } },
      { extra: { engine: "podman", engineState: "answered" } },
    ]);
  });

  it("records how a client that did not answer was ended, with the same correlation", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    await servedBackendsRecorded(
      { bubblewrap: false, unshare: false, seatbelt: false, docker: false, podman: true },
      { cwd: "/private/project", processEnv: {}, platform: "win32" },
      "engine-asked-000002",
      {
        docker: () => Promise.resolve("refused"),
        podman: (context) => {
          context.onTerminated?.({
            reason: "timeout",
            childPid: 4711,
            windowsTreeKill: "succeeded",
          });
          return Promise.resolve("unanswered");
        },
      },
    );
    expect(sink.events.filter((event) => event.op === "command.terminated")).toMatchObject([
      {
        correlationId: "engine-asked-000002",
        extra: { reason: "timeout", childPid: 4711, windowsTreeKill: "succeeded" },
      },
    ]);
  });
});

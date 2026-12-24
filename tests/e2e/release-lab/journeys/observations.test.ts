import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
// Load the drivers with the suite. A first import inside a case would count against its time limit.
import "../../../../scripts/testing/release-lab/chat/session.mjs";
import {
  failureCode,
  withCaseCleanup,
} from "../../../../scripts/testing/release-lab/desktop/proof.mjs";
import {
  assertAnswer,
  clientHealth,
  liveOnly,
  streamEvents,
} from "../../../../scripts/testing/release-lab/journeys/observations.mjs";
import {
  privateFailureCapture,
  scratch,
} from "../../../../scripts/testing/release-lab/qualification/installed.mjs";

interface SettingsModelReadiness {
  model: string;
  startupPending: boolean | null;
}
const { assertRenderedReply, assertSettingsActivationReady, settingsModelReadiness } =
  (await import("../../../../scripts/testing/release-lab/chat/session.mjs")) as unknown as {
    assertRenderedReply: (
      reply: { allTextContents: () => Promise<string[]> },
      expected: string,
    ) => Promise<void>;
    assertSettingsActivationReady: (
      observed: SettingsModelReadiness & {
        catalogLoaded: boolean;
        projectsLoaded: boolean;
        railEnabled: boolean;
      },
    ) => void;
    settingsModelReadiness: (payload: unknown, modelId: string) => SettingsModelReadiness;
  };

const health = { errors: 0, consoleErrors: 0, violations: 0 };
it.each(Object.keys(health))("LAB-0137 rejects an independent fault in %s", (key) => {
  expect(() => {
    clientHealth(health);
  }).not.toThrow();
  expect(() => {
    clientHealth({ ...health, [key]: 1 });
  }).toThrow();
});
it("requires the same exact answer on screen, on disk and after hydration", () => {
  const sample = { reply: "one", rendered: "one", persisted: "one", reloaded: "one" };
  expect(() => {
    assertAnswer(sample);
  }).not.toThrow();
  for (const key of ["rendered", "persisted", "reloaded"])
    expect(() => {
      assertAnswer({ ...sample, [key]: "other" });
    }).toThrow();
});

it("keeps Settings activation blocked by pending startup, workspace load or inert rail", () => {
  const modelId = "fixture-chat";
  const models = [{ id: modelId, kind: "chat" }];
  const shell = { catalogLoaded: true, projectsLoaded: true, railEnabled: true };
  const ready = { ...shell, ...settingsModelReadiness({ models }, modelId) };
  assertSettingsActivationReady(ready);
  assertSettingsActivationReady({
    ...shell,
    ...settingsModelReadiness({ models, startupReadinessPending: false }, modelId),
  });
  for (const blocked of [
    { ...ready, catalogLoaded: false },
    { ...ready, projectsLoaded: false },
    { ...ready, railEnabled: false },
    { ...shell, ...settingsModelReadiness({ models }, "missing-chat") },
    { ...shell, ...settingsModelReadiness({ models, startupReadinessPending: true }, modelId) },
    { ...shell, ...settingsModelReadiness({ models, startupReadinessPending: "false" }, modelId) },
  ]) {
    expect(() => {
      assertSettingsActivationReady(blocked);
    }).toThrow("settings-activation-readiness");
  }
});

it("keeps an unexpected assistant reply out of failure details when cleanup also fails", async () => {
  const unexpected = "An unregistered synthetic assistant reply";
  const contents = (text: string): { allTextContents: () => Promise<string[]> } => ({
    allTextContents: () => Promise.resolve([text]),
  });
  await expect(
    assertRenderedReply(contents("Correct\n witness"), "Correct witness"),
  ).resolves.toBeUndefined();
  const closePage = new Error("Synthetic reply page cleanup failure");
  const stopSession = new Error("Synthetic reply session cleanup failure");
  const failure: unknown = await withCaseCleanup(
    withCaseCleanup(assertRenderedReply(contents(unexpected), "Correct witness"), () =>
      Promise.reject(closePage),
    ),
    () => Promise.reject(stopSession),
  ).catch((error: unknown) => error);
  expect(failureCode(failure)).toBe("chat-rendered-reply-witness");
  await scratch((root) => {
    const capture = privateFailureCapture();
    const output = join(root, "receipt.json");
    capture.record({ id: "LAB-0404" }, failure);
    expect(capture.write(output)).toBe("written");
    const detail = readFileSync(output + ".errors.json", "utf8");
    expect(detail).not.toContain(unexpected);
    for (const diagnostic of [
      closePage.message,
      stopSession.message,
      "chat-rendered-reply-witness",
      "assertRenderedReply",
    ])
      expect(detail).toContain(diagnostic);
    return Promise.resolve();
  });
});

const timeline = [
  { op: "gateway.stream.started", streaming: true },
  { op: "chat.request.dispatch", stream: true },
  { op: "chat.response.streamed", outcome: "completed", dataEvents: 2 },
  { op: "gateway.stream.completed", finishReason: "stop", chunkCount: 3 },
].map((item) => ({ ...item, loss: "none", completeness: "complete", correlationId: "one" }));
it("requires lossless, ordered, correlated dispatch and terminal evidence", () => {
  expect(streamEvents(timeline)).toEqual({ events: 2 });
  for (const row of timeline) {
    expect(() => streamEvents(timeline.filter((item) => item !== row))).toThrow();
    expect(() =>
      streamEvents(
        timeline.map((item) => (item === row ? { ...row, correlationId: "other" } : item)),
      ),
    ).toThrow();
  }
  expect(() => streamEvents([...timeline].reverse())).toThrow();
  expect(() => streamEvents(timeline.map((item) => ({ ...item, loss: "unknown" })))).toThrow(
    /loss/u,
  );
  expect(() => streamEvents(timeline.map((item) => ({ ...item, dataEvents: 1 })))).toThrow(
    /stream/u,
  );
  expect(() => streamEvents(timeline.map((item) => ({ ...item, finishReason: "length" })))).toThrow(
    /terminal/u,
  );
});
it("LAB-0404 withholds live credit for a passing substituted model", () => {
  const sample = {
    events: 4,
    model: "local-profile",
    modelSha256: "a".repeat(64),
    replyVerified: true,
  };
  expect(() => {
    liveOnly(sample);
  }).not.toThrow();
  expect(() => {
    liveOnly({ ...sample, model: "mock-loopback" });
  }).toThrow(/model-path/u);
  expect(() => {
    liveOnly({ ...sample, replyVerified: false });
  }).toThrow(/witness/u);
  expect(() => {
    liveOnly({ ...sample, modelSha256: "" });
  }).toThrow(/model-path/u);
});

it("drives the older model list for every release before the new one", async () => {
  const { usesLegacyModelList } =
    (await import("../../../../scripts/testing/release-lab/chat/session.mjs")) as unknown as {
      usesLegacyModelList: (version: string | undefined) => boolean;
    };
  for (const version of ["1.5.15", "1.5.18", "1.5.19"])
    expect(usesLegacyModelList(version), version).toBe(true);
  for (const version of ["1.6.0-rc.1", "1.6.0", "1.10.0", undefined])
    expect(usesLegacyModelList(version), String(version)).toBe(false);
});

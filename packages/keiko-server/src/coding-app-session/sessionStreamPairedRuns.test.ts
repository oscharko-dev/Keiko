// #4931: two Workbench windows of one paired session stream answers of the same model at once. The
// speed counts and the final text must stay with their run, also when a step ended late and the
// reader did not drain for a while.
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { expect, it } from "vitest";
import { codingSafeActivityContentSource } from "../coding-reasoning-continuation.js";
import type { CodingSafeActivityProjection } from "../coding-runtime/codingSafeActivityProjection.js";
import { createCodingSafeActivityRunDirectory } from "../coding-runtime/codingSafeActivityRunDirectory.js";
import { createFakeSessionPairingPort, fakePairingRequestBody } from "./_support.js";
import type { CodingAppSessionChannelSnapshot } from "./channelContract.js";
import {
  createCodingAppSessionChannel,
  createLiveSubscriptionAdmission,
} from "./sessionChannel.js";
import { createSessionRegistry } from "./sessionRegistry.js";
import { createSessionStreamWriter } from "./sessionStreamWriter.js";

class Reader extends EventEmitter {
  public destroyed = false;
  public writableEnded = false;
  public keepsUp = true;
  public readonly frames: CodingAppSessionChannelSnapshot[] = [];
  public readonly req = new EventEmitter() as unknown as IncomingMessage;
  public destroy(): void {
    this.destroyed = true;
  }
  public write(frame: string): boolean {
    this.frames.push(
      JSON.parse(frame.slice(frame.indexOf("data: ") + 6)) as CodingAppSessionChannelSnapshot,
    );
    return this.keepsUp;
  }
  public catchUp(): void {
    this.keepsUp = true;
    this.emit("drain");
  }
}

interface PairedRun {
  readonly reader: Reader;
  readonly stop: () => void;
  readonly say: (text: string) => void;
  readonly step: () => NonNullable<
    ReturnType<NonNullable<CodingSafeActivityProjection["beginModelStep"]>>
  >;
}

// The production composition: one run directory, one view per Workbench window, and one paired
// session whose registry and live-stream bound every window's channel shares.
function twoWindows(): { readonly first: PairedRun; readonly second: PairedRun } {
  const directory = createCodingSafeActivityRunDirectory({
    now: () => Date.parse("2026-07-18T17:00:00.000Z"),
  });
  const shared = {
    registry: createSessionRegistry(),
    pairingPort: createFakeSessionPairingPort(),
    liveAdmission: createLiveSubscriptionAdmission(),
  };
  let cookie: string | undefined;
  const window = (runId: string): PairedRun => {
    const view = directory.forWorkbench();
    view.bind(runId);
    const source = codingSafeActivityContentSource(view.projection, () => true);
    if (source === undefined) throw new Error("expected a content source");
    const channel = createCodingAppSessionChannel({ ...shared, contentSource: source });
    if (cookie === undefined) {
      const paired = channel.pair(fakePairingRequestBody());
      if (!paired.paired) throw new Error("expected pairing to succeed");
      cookie = paired.cookieToken;
    }
    return openRun(directory.projection, channel, cookie, runId);
  };
  return { first: window("run-first"), second: window("run-second") };
}

function openRun(
  projection: CodingSafeActivityProjection,
  channel: ReturnType<typeof createCodingAppSessionChannel>,
  cookie: string,
  runId: string,
): PairedRun {
  projection.open({
    runId,
    workspaceId: `workspace-${runId}`,
    authorityExpiresAt: "2026-07-18T18:00:00.000Z",
    workspaceIsCurrent: () => true,
  });
  const reader = new Reader();
  const writer = createSessionStreamWriter({
    res: reader as unknown as ServerResponse,
    correlationId: undefined,
    diagnostics: undefined,
    close: () => undefined,
    onStalled: () => undefined,
  });
  const subscription = channel.subscribe(cookie, writer.publish);
  writer.writeInitial(subscription.snapshot);
  const occurredAt = "2026-07-18T17:00:00.000Z";
  projection.ingest(runId, { kind: "message", messageId: "m1", role: "user", occurredAt });
  projection.ingest(runId, {
    kind: "message",
    messageId: "m2",
    role: "assistant",
    parentMessageId: "m1",
    occurredAt,
  });
  return {
    reader,
    stop: subscription.stop,
    say: (text: string): void => {
      projection.ingest(runId, { kind: "text", messageId: "m2", text, occurredAt });
    },
    step: (): ReturnType<PairedRun["step"]> => {
      const step = projection.beginModelStep?.(runId);
      if (step === undefined) throw new Error("expected a live model step");
      return step;
    },
  };
}

function progressOf(reader: Reader): readonly (readonly [string, number, number])[] {
  return reader.frames.flatMap(({ content }) =>
    content !== null && "step" in content
      ? [[content.runId, content.step, content.chars] as const]
      : [],
  );
}

function lastFeedText(reader: Reader): string {
  const feeds = reader.frames.flatMap(({ content }) =>
    content !== null && "feed" in content && content.feed.availability === "available"
      ? [content.feed]
      : [],
  );
  return (feeds.at(-1)?.turns ?? [])
    .flatMap((turn) => turn.messages)
    .filter((message) => message.messageId === "m2")
    .flatMap((message) => message.segments)
    .map((segment) => segment.text)
    .join("");
}

it("keeps counts and final text with their run across late steps and a delayed reader", () => {
  const { first, second } = twoWindows();
  const early = first.step();
  const other = second.step();
  early.write({ step: early.step, chars: 4 });
  other.write({ step: other.step, chars: 7 });

  // The first window's reader stops draining while its run moves to the next model step.
  first.reader.keepsUp = false;
  first.say("first ");
  first.say("answer");
  const later = first.step();
  later.write({ step: later.step, chars: 2 });
  early.write({ step: early.step, chars: 99 });
  second.say("second answer");
  other.write({ step: other.step, chars: 11 });
  first.reader.catchUp();
  later.write({ step: later.step, chars: 6 });
  early.write({ step: early.step, chars: 120 });

  // The sample taken while the reader stood is dropped; the answer is not.
  expect(progressOf(first.reader)).toEqual([
    ["run-first", 1, 4],
    ["run-first", 2, 6],
  ]);
  expect(progressOf(second.reader)).toEqual([
    ["run-second", 1, 7],
    ["run-second", 1, 11],
  ]);
  expect(lastFeedText(first.reader)).toBe("first answer");
  expect(lastFeedText(second.reader)).toBe("second answer");
  first.stop();
  second.stop();
});

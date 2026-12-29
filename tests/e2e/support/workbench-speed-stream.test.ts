import { afterEach, expect, it, vi } from "vitest";
import {
  validateCodingAppSessionChannelSnapshot,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { activeTaskFeed, paceWorkbenchActivity } from "./workbench-speed-stream.js";
import { FIXTURE_RUN_ID } from "./coding-workbench-live-runtime-fixtures.js";

const endpoint = "http://localhost/api/coding-workbench/streams?stream=";
const original = vi.fn<typeof fetch>();

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  original.mockReset();
});

function install(): { fetch: typeof fetch } {
  const page = { fetch: original, location: new URL(endpoint), setInterval, clearInterval };
  vi.stubGlobal("window", page);
  paceWorkbenchActivity(activeTaskFeed(FIXTURE_RUN_ID));
  return page;
}

async function next(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<unknown> {
  const text = new TextDecoder().decode((await reader.read()).value);
  expect(text).toMatch(/^event: mux\ndata: /u);
  const packet = JSON.parse(text.slice(text.indexOf("data: ") + 6)) as {
    key: string;
    text: string;
  };
  expect(packet.key).toBe("activity:1");
  expect(packet.text).toMatch(/^event: snapshot\ndata: /u);
  const payload: unknown = JSON.parse(packet.text.split("data: ")[1] ?? "");
  expect(validateCodingAppSessionChannelSnapshot(payload).ok).toBe(true);
  return payload;
}

it("sends a real feed and paced counts on the requested slot only", async () => {
  vi.useFakeTimers();
  const page = install();
  const stop = new AbortController();
  const response = await page.fetch(endpoint + "activity%3A1", { signal: stop.signal });
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error("Missing progress stream");
  expect(await next(reader)).toMatchObject({
    content: { kind: "safe-activity", feed: { runId: FIXTURE_RUN_ID } },
  });
  for (const chars of [3, 6, 9]) {
    vi.advanceTimersByTime(250);
    expect(await next(reader)).toEqual({
      schemaVersion: "1",
      content: { kind: "model-progress", runId: FIXTURE_RUN_ID, step: 1, chars },
    });
  }
  stop.abort();
  expect((await reader.read()).done).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("clears the next sample when the page drops the reader", async () => {
  vi.useFakeTimers();
  const response = await install().fetch(endpoint + "activity%3A1&stream=run%3Atask");
  await response.body?.cancel();
  expect(vi.getTimerCount()).toBe(0);
});

it("leaves a run-only connection with the installed runtime routes", async () => {
  const page = install();
  const answer = new Response("running");
  original.mockResolvedValueOnce(answer);
  expect(await page.fetch(endpoint + "run%3Atask")).toBe(answer);
});

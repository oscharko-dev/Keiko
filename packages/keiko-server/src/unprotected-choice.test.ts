import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it } from "vitest";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  noteUnguardedCheckBegun,
  openUnguardedCheckQuestion,
  requireUnguardedRunChoice,
  resetUnguardedChoice,
  unguardedAllowed,
  unguardedCheckAnswer,
} from "./coding-runtime/unguardedRunChoice.js";
import type { UiHandlerDeps } from "./deps.js";
import { API_ROUTES, type RouteContext, type RouteResult } from "./routes.js";
import { createPairedBrowserFixture } from "./test-support/paired-browser.js";

const PATTERN = "/api/coding-workbench/unprotected-choice";
const browser = createPairedBrowserFixture();
const log = createBufferedServerLogSink();

function put(body: unknown, cookie: string | undefined = browser.cookie): Promise<RouteResult> {
  const route = API_ROUTES.find((entry) => entry.method === "PUT" && entry.pattern === PATTERN);
  if (route === undefined) throw new Error(`missing route PUT ${PATTERN}`);
  expect(route.authority).toBe("human");
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const req = Readable.from([Buffer.from(text)]) as unknown as IncomingMessage;
  Object.assign(req, {
    method: "PUT",
    headers: { "content-type": "application/json", ...(cookie === "" ? {} : { cookie }) },
  });
  const ctx: RouteContext = {
    req,
    res: {} as RouteContext["res"],
    params: {},
    url: new URL(`http://127.0.0.1${PATTERN}`),
    correlationId: "corr-unprotected-choice",
  };
  return Promise.resolve(
    route.handler(ctx, {
      activityLog: log,
      codingAppSessionChannel: browser.channel,
    } as unknown as UiHandlerDeps) as RouteResult | Promise<RouteResult>,
  );
}

function askForRuns(): void {
  expect(() => {
    requireUnguardedRunChoice("spawn-refused", "corr-asking-start", log);
  }).toThrow();
}

const ALLOW_RUNS = { subject: "run", decision: "allow" };

describe("the person's answer to working without the Windows sandbox", () => {
  beforeEach(() => {
    resetUnguardedChoice();
    log.events.length = 0;
  });

  it("allows runs for this start of Keiko and logs the answer beside the question", async () => {
    askForRuns();
    expect(await put(ALLOW_RUNS)).toMatchObject({ status: 200, body: { answered: true } });
    expect(unguardedAllowed("run")).toBe(true);
    expect(
      log.events.find((event) => event.op === "runtime.process-guard.choice-answered"),
    ).toMatchObject({ correlationId: "corr-asking-start" });
  });

  it("logs a later answer that no start waits for under its own request", async () => {
    askForRuns();
    const decline = { ...ALLOW_RUNS, decision: "decline" };
    expect([(await put(decline)).status, (await put(decline)).status]).toEqual([200, 200]);
    const answers = log.events.filter(
      (event) => event.op === "runtime.process-guard.choice-answered",
    );
    expect(answers.map(({ correlationId }) => correlationId)).toEqual([
      "corr-asking-start",
      "corr-unprotected-choice",
    ]);
  });

  it("takes no answer from a caller without a paired browser session", async () => {
    askForRuns();
    expect((await put(ALLOW_RUNS, "")).status).toBe(403);
    expect(unguardedAllowed("run")).toBe(false);
  });

  it("refuses a yes to a question that this start of Keiko never asked", async () => {
    expect(await put(ALLOW_RUNS)).toMatchObject({
      status: 409,
      body: { error: { code: "UNPROTECTED_CHOICE_NOT_ASKED" } },
    });
    expect(unguardedAllowed("run")).toBe(false);
  });

  it("answers the checks of the one run that asked", async () => {
    openUnguardedCheckQuestion("run-1", "spawn-refused", log);
    const decline = { subject: "check", decision: "decline" };
    expect((await put({ ...decline, runId: "run-2" })).status).toBe(409);
    expect((await put({ ...decline, runId: "run-1" })).status).toBe(200);
    expect(unguardedCheckAnswer("run-1")).toBe("decline");
    expect(unguardedAllowed("check")).toBe(false);
  });

  it("tells a no that came after another window's yes when a check had started", async () => {
    const choice = { subject: "check", runId: "run-1" };
    openUnguardedCheckQuestion("run-1", "spawn-refused", log);
    await put({ ...choice, decision: "allow" });
    noteUnguardedCheckBegun("run-1");
    expect(await put({ ...choice, decision: "decline" })).toMatchObject({
      status: 200,
      body: { answered: true, checkBegun: true },
    });
    expect(unguardedCheckAnswer("run-1")).toBe("decline");

    // Nothing had started yet: the no stops every check of the run.
    openUnguardedCheckQuestion("run-2", "spawn-refused", log);
    const inTime = await put({ subject: "check", decision: "decline", runId: "run-2" });
    expect(inTime.body).toEqual({ answered: true });
  });

  it("takes a run id at the length limit", async () => {
    const runId = "r".repeat(128);
    openUnguardedCheckQuestion(runId, "spawn-refused", log);
    expect((await put({ subject: "check", decision: "allow", runId })).status).toBe(200);
    expect(unguardedAllowed("check")).toBe(true);
  });

  it.each([
    {},
    [],
    "{not json",
    { subject: "run" },
    { subject: "run", decision: "yes" },
    { subject: "run", decision: "allow", runId: "run-1" },
    { subject: "check", decision: "allow" },
    { subject: "check", decision: "allow", runId: "" },
    { subject: "check", decision: "allow", runId: "run-1", extra: true },
    { subject: "check", decision: "allow", runId: "r".repeat(129) },
    { subject: "check", decision: "allow", runId: 7 },
    { subject: "other", decision: "allow" },
  ])("refuses a malformed answer and allows nothing (%j)", async (body) => {
    askForRuns();
    openUnguardedCheckQuestion("run-1", "spawn-refused", log);
    expect((await put(body)).status).toBe(400);
    expect(unguardedAllowed("run")).toBe(false);
    expect(unguardedAllowed("check")).toBe(false);
  });

  it("refuses a body over the limit", async () => {
    askForRuns();
    expect((await put({ ...ALLOW_RUNS, pad: "x".repeat(1_000) })).status).toBe(413);
  });
});

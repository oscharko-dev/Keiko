import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { syntheticGithubToken } from "@oscharko-dev/keiko-ask-human/testing";
import { redactContent } from "@oscharko-dev/keiko-security";
import { expect, it, vi } from "vitest";
import { model, question, tempState } from "./_support.js";
import { issuePageLink, publishServingProcess } from "./capabilities.js";
import { createPageChannel } from "./page-channel.js";
import { createLocalRequests } from "./requests.js";
import { openLocalState } from "./state.js";

type Handler = ReturnType<typeof createPageChannel>;

async function exchange(
  handler: Handler,
  path: string,
  cookie?: string,
  fields?: URLSearchParams,
): Promise<{ readonly response: ServerResponse; readonly html: string }> {
  const request = new IncomingMessage(new Socket());
  request.url = path;
  request.method = fields === undefined ? "GET" : "POST";
  if (cookie !== undefined) request.headersDistinct = { cookie: [cookie] };
  if (fields !== undefined) {
    request.headers["content-type"] = "application/x-www-form-urlencoded";
    request.push(Buffer.from(fields.toString()));
  }
  request.push(null);
  const response = new ServerResponse(request);
  const ended = vi.spyOn(response, "end");
  await handler(request, response);
  const body: unknown = ended.mock.calls[0]?.[0];
  return { response, html: typeof body === "string" ? body : "" };
}

async function openForm(
  handler: Handler,
  link: string,
): Promise<{ readonly path: string; readonly cookie: string; readonly token: string }> {
  const redirect = await exchange(handler, new URL(link).pathname);
  expect(redirect.response.statusCode).toBe(303);
  const path = redirect.response.getHeader("location");
  const setCookie = redirect.response.getHeader("set-cookie");
  if (typeof path !== "string" || typeof setCookie !== "string")
    throw new Error("Missing form grant.");
  const cookie = setCookie.split(";")[0] ?? "";
  const visible = await exchange(handler, path, cookie);
  const token = /name="proof" value="([^"]+)"/u.exec(visible.html)?.[1];
  if (token === undefined) throw new Error("Missing form proof.");
  return { path, cookie, token };
}

it("keeps valid information on rejection while removing the rejected material block", async () => {
  const temp = tempState();
  const state = openLocalState(temp.directory, model.correlationId);
  try {
    const time = 20;
    const server = { port: 1, instance: "in-memory-page" };
    publishServingProcess(state.db, server);
    const requests = createLocalRequests(state, 20);
    const asked = await requests.ask(question);
    if (asked.status !== "pending") throw new Error("Expected a pending request.");
    const link = issuePageLink(state.db, server, asked.requestId, time);
    if (link === undefined) throw new Error("Expected a link.");
    const handler = createPageChannel({
      db: state.db,
      instance: server.instance,
      readOpen: requests.readOpen,
      respond: requests.respond,
      retryDraft: requests.retryDraft,
      clock: () => time,
      refuse: vi.fn(),
      onFailure: vi.fn(),
    });
    const { path, cookie, token } = await openForm(handler, link);
    const secret = syntheticGithubToken();
    const rejected = await exchange(
      handler,
      path,
      cookie,
      new URLSearchParams({
        proof: token,
        action: "answer",
        text: `Retain <sample> information. ${secret}`,
        title: "Invalid\u202etitle",
        material: "Reject this whole block.",
      }),
    );
    expect(rejected.response.statusCode).toBe(422);
    const reduced = redactContent(secret, "preserve");
    expect(reduced.length).toBeLessThan(secret.length);
    expect(rejected.html.includes(`Retain &lt;sample&gt; information. ${reduced}`)).toBe(true);
    expect(rejected.html.includes(secret)).toBe(false);
    expect(rejected.html.includes("Reject this whole block.")).toBe(false);
    expect(rejected.html.includes("Invalid\u202etitle")).toBe(false);
    await expect(requests.status(asked.requestId)).resolves.toMatchObject({
      result: { status: "pending" },
    });
  } finally {
    state.close();
    temp.close();
  }
});

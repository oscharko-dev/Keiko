import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Writable, Readable } from "node:stream";
import { createFileServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  ASK_HUMAN_LIMITS,
  type AskHumanRequestInput,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { expect, it } from "vitest";
import { mcpClient, question, requestId, tempState } from "../src/_support.js";
import { serveStandalone, type StandaloneService } from "../src/application.js";
import { runCli } from "../src/cli.js";
import { executeLocalCommand } from "../src/commands.js";
import type { Configuration } from "../src/config.js";
import { httpSecret } from "../src/credentials.js";
import { createLocalRequests } from "../src/requests.js";

async function terminalRefusal(id: string, configurationFile: string): Promise<void> {
  const modes = [
    [false, true],
    [true, false],
  ] as const;
  for (const [hasInput, hasOutput] of modes) {
    let details = "";
    const output = Object.assign(
      new Writable({
        write(_part, _encoding, done): void {
          done();
        },
      }),
      { isTTY: hasOutput },
    );
    const diagnostic = new Writable({
      write(part, _encoding, done): void {
        details += String(part);
        done();
      },
    });
    const input = Object.assign(Readable.from(["answer-from-pipe\n"]), { isTTY: hasInput });
    await expect(
      runCli(["answer", id, "--config", configurationFile], "1.0.0", {
        input,
        output,
        diagnostic,
      }),
    ).resolves.toBe(1);
    expect(details).toContain('"reason":"terminal-required"');
  }
}

async function modelAttempts(
  origin: string,
  call: ReturnType<typeof mcpClient>,
  id: string,
  configurationFile: string,
): Promise<void> {
  const reply = { action: "answer", text: "Model text" };
  const ask = await call("tools/call", {
    name: "ask_human",
    arguments: { ...question, response: reply },
  });
  expect(ask).toMatchObject({ result: { structuredContent: { status: "refused" } } });
  expect(JSON.stringify(ask)).not.toMatch(/ah1_|\/link\//u);
  const status = await call("tools/call", {
    name: "ask_human_status",
    arguments: { requestId: id, response: reply },
  });
  expect(status).toMatchObject({ result: { isError: true } });
  expect(JSON.stringify(status)).not.toMatch(/ah1_|\/link\//u);
  const forged = await fetch(`${origin}/mcp`, { method: "POST", body: JSON.stringify(reply) });
  expect(forged.status).toBe(401);
  const page = await fetch(`${origin}/answer/${id}`, {
    method: "POST",
    headers: { origin },
    body: "action=answer",
  });
  expect(page.status).toBe(404);
  await terminalRefusal(id, configurationFile);
  expect(
    await call("tools/call", { name: "ask_human_status", arguments: { requestId: id } }),
  ).toMatchObject({
    result: { structuredContent: { resumed: false, result: { status: "pending" } } },
  });
}

async function browserAnswer(
  config: Configuration,
  origin: string,
  state: ReturnType<typeof tempState>,
): Promise<void> {
  const lines: string[] = [];
  await executeLocalCommand({ name: "list" }, config, {
    interactive: true,
    read: () => Promise.resolve(undefined),
    write: (text) => {
      lines.push(text);
    },
  });
  const link = /http:\/\/127\.0\.0\.1:\d+\/link\/[^\s]+/u.exec(lines.join(""))?.[0];
  if (link === undefined) throw new Error("Missing the owner terminal page link.");
  const redemption = await fetch(link, { redirect: "manual" });
  expect(redemption.status).toBe(303);
  const location = redemption.headers.get("location");
  const cookie = redemption.headers.get("set-cookie")?.split(";")[0];
  if (location === null || cookie === undefined) throw new Error("Missing the browser session.");
  const page = await fetch(origin + location, { headers: { cookie, "accept-language": "de" } });
  const html = await page.text();
  expect(html).toContain('lang="de"');
  expect(html).toContain("Welche");
  const proof = /name="proof" value="([^"]+)"/u.exec(html)?.[1];
  if (proof === undefined) throw new Error("Missing the page proof.");
  const target = origin + location;
  const valid = new URLSearchParams({ proof, action: "answer", text: "Billing owns this." });
  const { db, store } = state.open();
  db.exec(`
    CREATE TRIGGER reject_test_answer BEFORE UPDATE ON requests
    BEGIN SELECT RAISE(FAIL, 'Synthetic persistence failure'); END
  `);
  try {
    const failed = await fetch(target, {
      method: "POST",
      headers: { cookie, origin, "accept-language": "de" },
      body: valid,
    });
    expect(failed.status).toBe(500);
    const notice = await failed.text();
    expect(notice).toContain("Prüfen Sie vor dem nächsten Versuch das lokale Activity Log.");
    expect(notice).not.toContain("Synthetic persistence failure");
    await expect(store.listOpen("standalone")).resolves.toHaveLength(1);
  } finally {
    db.exec("DROP TRIGGER reject_test_answer");
  }
  const denied = [
    { headers: { cookie, origin: "http://example.invalid" }, body: valid, status: 403 },
    { headers: { origin }, body: valid, status: 404 },
    {
      headers: { cookie, origin },
      body: new URLSearchParams({ action: "answer", text: "Model text" }),
      status: 403,
    },
  ];
  for (const { headers, body, status } of denied) {
    const response = await fetch(target, { method: "POST", headers, body });
    expect(response.status).toBe(status);
  }
  const invalidMaterial = await fetch(target, {
    method: "POST",
    headers: { cookie, origin, "accept-language": "en" },
    body: new URLSearchParams({
      proof,
      action: "answer",
      title: "x".repeat(201),
      material: "A source",
    }),
  });
  expect(invalidMaterial.status).toBe(422);
  expect(await invalidMaterial.text()).toContain("simplify its optional title");
  const settled = await fetch(origin + location, {
    method: "POST",
    headers: { cookie, origin },
    body: new URLSearchParams({ proof, action: "answer", text: "Billing owns this." }),
  });
  expect(settled.status).toBe(200);
  expect((await fetch(link, { redirect: "manual" })).status).toBe(404);
}

async function spendHttpBudget(
  temp: ReturnType<typeof tempState>,
  config: Configuration,
  origin: string,
  secret: string,
): Promise<void> {
  const clients = [mcpClient(origin, secret), mcpClient(origin, secret)] as const;
  const ask = (index: number): { name: string; arguments: AskHumanRequestInput } => ({
    name: "ask_human",
    arguments: { ...question, question: `Which team owns sample ${String(index)}?` },
  });
  const { db } = temp.open();
  const log = createFileServerLogSink(config.stateDir);
  const human = createLocalRequests(
    { db, log, directory: config.stateDir, close: () => undefined },
    config.requestsPerRun,
  );
  try {
    for (let index = 0; index < config.requestsPerRun; index += 1) {
      const client = index % 2 === 0 ? clients[0] : clients[1];
      const id = requestId(await client("tools/call", ask(index)));
      await expect(human.respond(id, { action: "answer", text: "Billing" })).resolves.toEqual({
        accepted: true,
      });
    }
    expect(await clients[1]("tools/call", ask(config.requestsPerRun))).toMatchObject({
      result: { structuredContent: { status: "budget_exhausted", limit: config.requestsPerRun } },
    });
  } finally {
    log.close?.();
  }
}

async function authenticatedForm(
  origin: string,
  secret: string,
  state: string,
  source: ReturnType<typeof tempState>,
): Promise<void> {
  const trustedClient = mcpClient(origin, secret, true);
  const target = { name: "ask_human", arguments: question };
  const inputResponses = { answer: { action: "accept", content: { text: `Example: ${state}` } } };
  const forged = await trustedClient("tools/call", {
    ...target,
    requestState: "not-signed",
    inputResponses,
  });
  expect(forged).toMatchObject({ error: { code: -32602 } });
  const unrelated = await trustedClient("tools/call", {
    ...target,
    requestState: state,
    inputResponses,
    arguments: { ...question, reference: "another request" },
  });
  expect(unrelated).toMatchObject({ result: { isError: true } });
  const text = "\\".repeat(ASK_HUMAN_LIMITS.materialMaxBytes);
  const oversized = await trustedClient(
    "tools/call",
    {
      ...target,
      requestState: state,
      inputResponses: { answer: { action: "accept", content: { text } } },
    },
    413,
  );
  expect(oversized).toBe(413);
  expect(await source.open().store.listOpen("standalone")).toHaveLength(1);
  const reply = { ...target, requestState: state, inputResponses };
  const answered = await trustedClient("tools/call", reply);
  expect(answered).toMatchObject({
    result: {
      structuredContent: {
        resumed: true,
        result: { status: "answered", answer: { text: "Example: [redacted]" } },
      },
    },
  });
  expect(JSON.stringify(answered)).not.toContain(state);
  expect(await trustedClient("tools/call", reply)).toMatchObject({ result: { isError: true } });
}

async function offerForm(origin: string, secret: string): Promise<string> {
  const client = mcpClient(origin, secret, true);
  const call = { name: "ask_human", arguments: question };
  const unexpected = await client("tools/call", {
    ...call,
    inputResponses: { answer: { action: "accept", content: { text: "Model text" } } },
  });
  expect(unexpected).toMatchObject({ result: { isError: true } });
  const offered = await client("tools/call", call);
  expect(offered).toMatchObject({ result: { resultType: "input_required" } });
  const proof = (offered as { result: { requestState: unknown } }).result.requestState;
  if (typeof proof !== "string") throw new Error("Missing the test form state.");
  return proof;
}

it("gives a model only the request id and delivers the person's answer once after restart", async () => {
  const state = tempState();
  const config: Configuration = {
    stateDir: state.directory,
    transport: "http",
    port: 0,
    requestsPerRun: 20,
    preferForm: true,
  };
  const start = (): Promise<StandaloneService> =>
    serveStandalone({ config, correlationId: randomUUID(), version: "1.0.0" });
  const configurationFile = join(state.directory, "ask-human.json");
  writeFileSync(
    configurationFile,
    JSON.stringify({ stateDir: config.stateDir, transport: config.transport }),
    { mode: 0o600 },
  );
  let server = await start();
  try {
    const secret = httpSecret(state.open().db);
    const origin = `http://127.0.0.1:${String(server.port)}`;
    const call = mcpClient(origin, secret);
    const listing = await call("tools/list");
    const result = await call("tools/call", {
      name: "ask_human",
      arguments: { ...question, question: "Welche Gruppe ist zuständig?" },
    });
    expect(JSON.stringify({ listing, result })).not.toMatch(/ah1_|\/link\//u);
    const id = requestId(result);
    await modelAttempts(origin, call, id, configurationFile);

    await server.close();
    server = await start();
    const restartedOrigin = `http://127.0.0.1:${String(server.port)}`;
    await browserAnswer(config, restartedOrigin, state);
    const resumed = mcpClient(restartedOrigin, secret);
    for (const first of [true, false]) {
      expect(
        await resumed("tools/call", { name: "ask_human_status", arguments: { requestId: id } }),
      ).toMatchObject({
        result: {
          structuredContent: {
            resumed: first,
            result: {
              status: "answered",
              requestId: id,
              authority: "none",
              answer: { text: "Billing owns this." },
            },
          },
        },
      });
    }
    await spendHttpBudget(state, config, restartedOrigin, secret);
    await server.close();
    server = await start();
    const protectedState = await offerForm(`http://127.0.0.1:${String(server.port)}`, secret);
    await server.close();
    server = await start();
    await authenticatedForm(
      `http://127.0.0.1:${String(server.port)}`,
      secret,
      protectedState,
      state,
    );
  } finally {
    await server.close();
    state.close();
  }
});

it("stops the browser listener when the CLI's stdio client closes", async () => {
  const state = tempState();
  try {
    const config = join(state.directory, "ask-human.json");
    writeFileSync(
      config,
      JSON.stringify({ stateDir: state.directory, transport: "stdio", port: 0 }),
      { mode: 0o600 },
    );
    const output = new Writable({
      write(_chunk, _encoding, done): void {
        done();
      },
    });
    await expect(
      runCli(["--config", config], "1.0.0", {
        input: Readable.from([]),
        output,
        diagnostic: output,
      }),
    ).resolves.toBe(0);
    const { db } = state.open();
    expect(db.prepare("SELECT count(*) AS total FROM serving_process").get()?.total).toBe(0);
  } finally {
    state.close();
  }
});

it("refuses a second state writer and releases the failed listener's state lock", async () => {
  const state = tempState();
  const other = tempState();
  const config: Configuration = {
    stateDir: state.directory,
    transport: "http",
    port: 0,
    requestsPerRun: 20,
    preferForm: false,
  };
  const start = (config: Configuration): Promise<StandaloneService> =>
    serveStandalone({ config, correlationId: randomUUID(), version: "1.0.0" });
  const server = await start(config);
  const otherConfig = { ...config, stateDir: other.directory };
  try {
    await expect(start(config)).rejects.toThrow("already serving");
    await expect(start({ ...otherConfig, port: server.port })).rejects.toMatchObject({
      code: "EADDRINUSE",
    });
    const restarted = await start(otherConfig);
    await restarted.close();
  } finally {
    await server.close();
    state.close();
    other.close();
  }
});

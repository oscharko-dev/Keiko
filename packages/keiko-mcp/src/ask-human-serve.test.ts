import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { serveAskHumanStdio, type AskHumanMcpOptions } from "./ask-human-serve.js";

interface StdioFixture {
  readonly ended: Promise<void>;
  readonly end: () => void;
  readonly send: (packet: unknown) => void;
  readonly next: () => Promise<unknown>;
  readonly close: () => Promise<void>;
}

function fixture(options: AskHumanMcpOptions): StdioFixture {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = createInterface({ input: output });
  const reader = lines[Symbol.asyncIterator]();
  const stopped = new AbortController();
  const ended = once(stopped.signal, "abort").then(() => undefined);
  const server = serveAskHumanStdio(options, { input, output }, () => {
    stopped.abort();
  });
  return {
    ended,
    end: (): void => {
      input.end();
    },
    send: (packet: unknown): void => {
      input.write(`${JSON.stringify(packet)}\n`);
    },
    next: async (): Promise<unknown> => {
      const result = await reader.next();
      if (result.done === true)
        throw new Error("The test transport ended before returning a frame.");
      return JSON.parse(result.value) as unknown;
    },
    close: async (): Promise<void> => {
      await server.close();
      lines.close();
      input.destroy();
      output.destroy();
    },
  };
}

it("uses the related legacy form and closes on stdio EOF", async () => {
  const id = "test-question";
  const respond = vi.fn(() => Promise.resolve({ accepted: true } as const));
  const pending = { status: "pending", requestId: id } as const;
  const stream = fixture({
    version: "1.0.0",
    ask: () => Promise.resolve(pending),
    status: () => Promise.resolve({ resumed: false, result: pending }),
    onProtocolError: vi.fn(),
    form: {
      signingKey: randomBytes(32),
      readOpen: () =>
        Promise.resolve({
          ...pending,
          surface: "standalone",
          kind: "needs_source",
          question: "What version does the archived note record?",
          why: "The report needs the recorded value.",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      issue: () => true,
      claim: () => true,
      respond,
    },
  });
  try {
    stream.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        clientInfo: { name: "legacy-terminal-fixture", version: "1.0.0" },
        capabilities: { elicitation: { form: {} } },
      },
    });
    expect(await stream.next()).toMatchObject({ result: { protocolVersion: "2025-11-25" } });
    stream.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    stream.send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "ask_human",
        arguments: {},
        _meta: { "io.modelcontextprotocol/acceptLanguage": "de-DE" },
      },
    });
    const form = await stream.next();
    expect(form).toMatchObject({ method: "elicitation/create", params: { mode: "form" } });
    expect(form).toHaveProperty(
      "params.message",
      expect.stringContaining("Frage: What version does the archived note record?"),
    );
    const { id: formId } = form as { id: number | string };
    stream.send({ jsonrpc: "2.0", id: formId, result: { action: "decline" } });
    expect(await stream.next()).toMatchObject({
      id: 2,
      result: { structuredContent: { result: pending } },
    });
    expect(respond).toHaveBeenCalledExactlyOnceWith(id, { action: "decline" });
    stream.end();
    await stream.ended;
  } finally {
    await stream.close();
  }
});

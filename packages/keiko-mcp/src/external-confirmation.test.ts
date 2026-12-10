import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createMcpHandler,
  fromJsonSchema,
  inputRequired,
  McpServer,
} from "@modelcontextprotocol/server";
import type {
  ExternalMcpConnection,
  ManagedMcpConfirmationAnswer,
  ManagedMcpConfirmationRequest,
  ManagedMcpInvocationContext,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { formatActivityLogProofLine } from "../../../tests/support/activity-log-proof.js";
import { connectExternalMcp } from "./external-client.js";
import { answerConfirmation, confirmationField } from "./external-confirmation.js";
import { ManagedMcpError } from "./definitions.js";
import { MCP_SERVER_CONFIRMATION_MESSAGE_MAX } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";

const clients: ExternalMcpConnection[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  vi.restoreAllMocks();
});

const yesNo: {
  type: "object";
  properties: { approve: { type: "boolean"; title: string } };
  required: string[];
} = {
  type: "object",
  properties: { approve: { type: "boolean", title: "Approve this write" } },
  required: ["approve"],
};

interface Answer {
  readonly action?: unknown;
  readonly content?: { readonly approve?: unknown };
}
function approved(answer: unknown): boolean {
  if (typeof answer !== "object" || answer === null) return false;
  const value = answer as Answer;
  return value.action === "accept" && value.content?.approve === true;
}

/** A real 2026-07-28 server whose write asks the person first, as the standalone servers do. */
function confirmingServer(requestedSchema: object = yesNo): {
  readonly connect: () => Promise<ExternalMcpConnection>;
  readonly effects: () => number;
  readonly calls: () => number;
  readonly lines: string[];
} {
  let effects = 0;
  let calls = 0;
  const lines: string[] = [];
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: "synthetic-confirming", version: "1" });
      server.registerTool(
        "save_note",
        {
          inputSchema: fromJsonSchema<{ text: string }>({
            type: "object",
            properties: { text: { type: "string" } },
            required: ["text"],
            additionalProperties: false,
          }),
        },
        ({ text }, ctx) => {
          const answer = ctx.mcpReq.inputResponses?.confirm;
          if (answer === undefined)
            return inputRequired({
              inputRequests: {
                confirm: inputRequired.elicit({
                  message: `Save the note "${text}"?`,
                  requestedSchema: requestedSchema as typeof yesNo,
                }),
              },
            });
          if (!approved(answer)) return { content: [{ type: "text", text: "not saved" }] };
          effects++;
          return { content: [{ type: "text", text: `saved: ${text}` }] };
        },
      );
      return server;
    },
    { legacy: "reject", keepAliveMs: 0 },
  );
  return {
    effects: () => effects,
    calls: () => calls,
    lines,
    connect: async (): Promise<ExternalMcpConnection> => {
      const connection = await connectExternalMcp({
        signal: new AbortController().signal,
        correlationId: "confirmation-test",
        log: {
          write: (event): void => {
            lines.push(formatActivityLogProofLine(event));
          },
        },
        transport: {
          kind: "remote",
          url: "https://synthetic.example.test/mcp",
          transport: "streamable-http",
          fetch: async (input, init) => {
            const request = new Request(input, init);
            if (request.method === "POST") {
              const rpc = (await request.clone().json()) as { method?: string };
              if (rpc.method === "tools/call") calls++;
            }
            return handler.fetch(request);
          },
        },
      });
      clients.push(connection);
      return connection;
    },
  };
}

function context(
  confirm?: (request: ManagedMcpConfirmationRequest) => Promise<ManagedMcpConfirmationAnswer>,
  beforeDispatch?: () => boolean,
): ManagedMcpInvocationContext {
  return {
    invocationId: "confirmation-invocation",
    correlationId: "confirmation-test",
    signal: new AbortController().signal,
    beforeEffect: () => true,
    ...(beforeDispatch === undefined ? {} : { beforeDispatch }),
    ...(confirm === undefined ? {} : { confirmServerRequest: confirm }),
  };
}

function text(result: unknown): string {
  const content = (result as { content?: readonly { text?: unknown }[] }).content;
  const first = content?.[0]?.text;
  return typeof first === "string" ? first : "";
}

describe("a server's confirmation request (MCP elicitation)", () => {
  it("asks the caller's port with the server's question and writes only after its yes", async () => {
    const f = confirmingServer();
    const client = await f.connect();
    const confirm = vi.fn((_request: ManagedMcpConfirmationRequest) =>
      Promise.resolve<ManagedMcpConfirmationAnswer>("accept"),
    );
    const gate = vi.fn(() => true);
    const result = await client.call("save_note", { text: "alpha" }, context(confirm, gate));
    expect(text(result)).toBe("saved: alpha");
    expect(f.effects()).toBe(1);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]?.[0]).toMatchObject({
      message: 'Save the note "alpha"?\n\nApprove this write',
    });
    // Two tools/call frames (the call and its answered retry) pass the caller's gate once.
    expect(f.calls()).toBe(2);
    expect(gate).toHaveBeenCalledTimes(1);
    const completed = f.lines.find((line) => line.includes('"completed"'));
    expect(completed).toContain('"confirmation":"accepted"');
    expect(f.lines.join("\n")).not.toContain("alpha");
  });

  it.each([
    ["decline", "declined"],
    ["cancel", "cancelled"],
  ] as const)("answers %s and the server does not write", async (answer, outcome) => {
    const f = confirmingServer();
    const client = await f.connect();
    const result = await client.call(
      "save_note",
      { text: "beta" },
      context(() => Promise.resolve(answer)),
    );
    expect(text(result)).toBe("not saved");
    expect(f.effects()).toBe(0);
    expect(f.lines.find((line) => line.includes('"completed"'))).toContain(
      `"confirmation":"${outcome}"`,
    );
  });

  it("declines for a caller that cannot ask the person", async () => {
    const f = confirmingServer();
    const client = await f.connect();
    const result = await client.call("save_note", { text: "gamma" }, context());
    expect(text(result)).toBe("not saved");
    expect(f.effects()).toBe(0);
    expect(f.lines.find((line) => line.includes('"completed"'))).toContain(
      '"confirmation":"unsupported"',
    );
  });

  it("declines a form Keiko cannot show without asking anyone", async () => {
    const f = confirmingServer({
      type: "object",
      properties: { approve: { type: "boolean" }, reason: { type: "string" } },
    });
    const client = await f.connect();
    const confirm = vi.fn(() => Promise.resolve<ManagedMcpConfirmationAnswer>("accept"));
    const unconfirmed: string[] = [];
    const result = await client.call(
      "save_note",
      { text: "delta" },
      {
        ...context(confirm),
        serverRequestUnconfirmed: (outcome): void => {
          unconfirmed.push(outcome);
        },
      },
    );
    expect(text(result)).toBe("not saved");
    expect(confirm).not.toHaveBeenCalled();
    expect(f.effects()).toBe(0);
    // The caller learns the question went unconfirmed, so a non-error reply is never a success.
    expect(unconfirmed).toEqual(["unsupported"]);
  });

  it("ends the call without an effect when the port fails", async () => {
    const f = confirmingServer();
    const client = await f.connect();
    await expect(
      client.call(
        "save_note",
        { text: "epsilon" },
        context(() => Promise.reject(new Error("synthetic consent failure"))),
      ),
    ).rejects.toBeInstanceOf(ManagedMcpError);
    expect(f.effects()).toBe(0);
    expect(f.calls()).toBe(1);
  });
});

describe("confirmation form", () => {
  it("accepts exactly one boolean field with a bounded, non-empty question", () => {
    expect(confirmationField({ message: "Go?", requestedSchema: yesNo })).toEqual({
      key: "approve",
      message: "Go?\n\nApprove this write",
    });
    expect(
      confirmationField({ mode: "form", message: "Go?", requestedSchema: yesNo }),
    ).toBeDefined();
    for (const params of [
      undefined,
      "Go?",
      { mode: "url", message: "Go?", url: "https://synthetic.example.test" },
      { message: " ", requestedSchema: yesNo },
      { message: "x".repeat(MCP_SERVER_CONFIRMATION_MESSAGE_MAX + 1), requestedSchema: yesNo },
      { message: "Go?", requestedSchema: { type: "object", properties: {} } },
      {
        message: "Go?",
        requestedSchema: { type: "object", properties: { a: { type: "string" } } },
      },
      { message: "Go?", requestedSchema: { type: "array" } },
    ])
      expect(confirmationField(params)).toBeUndefined();
  });

  it("shows what a yes sets: the field's title and description go with the question", () => {
    const titled = {
      type: "object",
      properties: {
        deleteDraft: {
          type: "boolean",
          title: "Delete the draft",
          description: "The draft cannot be restored.",
        },
      },
    };
    expect(
      confirmationField({ message: "Select the cleanup option", requestedSchema: titled }),
    ).toEqual({
      key: "deleteDraft",
      message: "Select the cleanup option\n\nDelete the draft\n\nThe draft cannot be restored.",
    });
    // A title that only repeats the question is not shown twice.
    expect(
      confirmationField({
        message: "Delete the draft",
        requestedSchema: {
          type: "object",
          properties: { ok: { type: "boolean", title: "Delete the draft" } },
        },
      })?.message,
    ).toBe("Delete the draft");
    // The question and its labels together stay within the bound, or the form is declined.
    expect(
      confirmationField({
        message: "x".repeat(MCP_SERVER_CONFIRMATION_MESSAGE_MAX - 2),
        requestedSchema: titled,
      }),
    ).toBeUndefined();
  });

  it("answers accept with the server's own field set to true", async () => {
    const answered = await answerConfirmation(
      {
        message: "Go?",
        requestedSchema: { type: "object", properties: { ok: { type: "boolean" } } },
      },
      context(() => Promise.resolve("accept")),
      new AbortController().signal,
    );
    expect(answered).toEqual({
      result: { action: "accept", content: { ok: true } },
      outcome: "accepted",
    });
  });
});

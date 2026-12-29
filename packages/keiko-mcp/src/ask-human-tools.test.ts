import { randomBytes } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  ASK_HUMAN_REFUSAL_MESSAGE,
  ASK_HUMAN_NO_INFORMATION_INSTRUCTION,
  type AskHumanCallResult,
  type AskHumanPresentedRequest,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { expect, it, vi, type Mock } from "vitest";
import type { AskHumanFormPort } from "./ask-human-forms.js";
import { createAskHumanHttpHandler } from "./ask-human-http.js";
import type { AskHumanMcpOptions } from "./ask-human-tools.js";
import { admitExternalToolsLikeHost } from "./external-metadata.js";

const question = {
  kind: "needs_source",
  question: "What version does the archived note record?",
  why: "The summary needs the recorded version.",
  reference: "Records portal",
} satisfies Partial<AskHumanPresentedRequest>;
const requestId = "fixture-request";
const request = {
  ...question,
  requestId,
  createdAt: "2026-01-01T00:00:00.000Z",
  surface: "standalone",
} satisfies AskHumanPresentedRequest;

function fixture(options: { readonly form: boolean }): {
  port: AskHumanMcpOptions;
  respond: Mock<AskHumanFormPort["respond"]>;
  claim: Mock<AskHumanFormPort["claim"]>;
  onProtocolError: Mock<AskHumanMcpOptions["onProtocolError"]>;
} {
  const respond = vi.fn<AskHumanFormPort["respond"]>(() =>
    Promise.resolve({ accepted: true } as const),
  );
  const pending = { status: "pending", requestId } as const;
  const claim = vi.fn<AskHumanFormPort["claim"]>(() => true);
  const onProtocolError = vi.fn<AskHumanMcpOptions["onProtocolError"]>();
  const port: AskHumanMcpOptions = {
    version: "1.0.0",
    ask: vi.fn(() => Promise.resolve(pending)),
    status: vi.fn(() => Promise.resolve({ resumed: false, result: pending })),
    onProtocolError,
    ...(options.form
      ? {
          form: {
            signingKey: randomBytes(32),
            readOpen: () => Promise.resolve(request),
            issue: () => true,
            claim,
            respond,
          },
        }
      : {}),
  };
  return { port, respond, claim, onProtocolError };
}

async function connection(
  options: AskHumanMcpOptions,
  form: boolean,
): Promise<{ server: ReturnType<typeof createAskHumanHttpHandler>; client: Client }> {
  const server = createAskHumanHttpHandler(options);
  const client = new Client(
    { name: "ask-human-fixture", version: "1.0.0" },
    {
      capabilities: form ? { elicitation: { form: {} } } : {},
      versionNegotiation: { mode: { pin: "2026-07-28" } },
    },
  );
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1/mcp"), {
    fetch: (input, init): Promise<Response> =>
      server.fetch(new Request(input, init), "fixture-principal"),
  });
  await client.connect(transport);
  return { server, client };
}

it("lists only the contract tools and keeps their combined listing within the distribution bound", async () => {
  const { port } = fixture({ form: false });
  const { client, server } = await connection(port, false);
  try {
    const listing = await client.listTools();
    expect(Buffer.byteLength(JSON.stringify(listing.tools))).toBeLessThanOrEqual(8 * 1024);
    await expect(admitExternalToolsLikeHost(listing)).resolves.toEqual([
      "ask_human",
      "ask_human_status",
    ]);
  } finally {
    await client.close();
    await server.close();
  }
});

it("refuses an answer in either tool's arguments even with a form port configured", async () => {
  const { port, respond, onProtocolError } = fixture({ form: true });
  const constrainedPort: AskHumanMcpOptions = {
    ...port,
    ask: vi.fn((raw: unknown) =>
      Promise.resolve<AskHumanCallResult>(
        typeof raw === "object" && raw !== null && "response" in raw
          ? {
              status: "refused",
              message: ASK_HUMAN_REFUSAL_MESSAGE,
              instruction: ASK_HUMAN_NO_INFORMATION_INSTRUCTION,
              issues: [{ field: "input", problem: "unknown-field" }],
            }
          : { status: "pending", requestId },
      ),
    ),
  };
  const { client, server } = await connection(constrainedPort, false);
  try {
    const first = await client.callTool({ name: "ask_human", arguments: question });
    expect(first.structuredContent).toEqual({ status: "pending", requestId });
    const response = { action: "answer", text: "Alpha" };
    const ask = await client.callTool({ name: "ask_human", arguments: { ...question, response } });
    expect(ask.structuredContent).toMatchObject({ status: "refused" });
    const status = await client.callTool({
      name: "ask_human_status",
      arguments: { requestId, response },
    });
    expect(status.isError).toBe(true);
    expect(respond).not.toHaveBeenCalled();
    expect(onProtocolError).toHaveBeenCalledExactlyOnceWith();
  } finally {
    await client.close();
    await server.close();
  }
});

it("delivers the entire legitimate answer in the tool's text projection", async () => {
  const { port } = fixture({ form: false });
  const text = "Local documentation. ".repeat(512);
  const resumed = {
    resumed: true,
    result: {
      status: "answered",
      requestId,
      kind: "needs_source",
      authority: "none",
      answer: { text, material: [] },
    },
  } as const;
  const { client, server } = await connection(
    { ...port, status: () => Promise.resolve(resumed) },
    false,
  );
  try {
    const result = await client.callTool({ name: "ask_human_status", arguments: { requestId } });
    expect(result.content).toContainEqual({ type: "text", text: JSON.stringify(resumed) });
    expect(result.structuredContent).toEqual(resumed);
  } finally {
    await client.close();
    await server.close();
  }
});

it("reports an unexpected tool failure without returning the cause to the model", async () => {
  const { port, onProtocolError } = fixture({ form: false });
  const cause = new Error("Synthetic tool failure body");
  const { client, server } = await connection({ ...port, ask: () => Promise.reject(cause) }, false);
  try {
    const result = await client.callTool({ name: "ask_human", arguments: question });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(cause.message);
    expect(onProtocolError).toHaveBeenCalledExactlyOnceWith(cause);
  } finally {
    await client.close();
    await server.close();
  }
});

it.each([
  { preference: undefined, label: "Question", field: "Information to send" },
  { preference: "de-DE,en;q=0.5", label: "Frage", field: "Information zum Senden" },
])(
  "routes a localized SDK form with preference $preference",
  async ({ preference, label, field }) => {
    const { port, respond, claim } = fixture({ form: true });
    const { client, server } = await connection(port, true);
    try {
      const presented = vi.fn<(params: unknown) => void>();
      client.setRequestHandler("elicitation/create", (message) => {
        presented(message.params);
        return { action: "accept", content: { text: "Archive version 2" } };
      });
      const result = await client.callTool({
        name: "ask_human",
        arguments: question,
        ...(preference === undefined
          ? {}
          : { _meta: { "io.modelcontextprotocol/acceptLanguage": preference } }),
      });
      expect(presented).toHaveBeenCalledOnce();
      expect(presented.mock.calls[0]).toHaveLength(1);
      const params = presented.mock.calls[0]?.[0];
      expect(params).toMatchObject({ mode: "form" });
      expect(params).toHaveProperty("requestedSchema", {
        type: "object",
        required: ["text"],
        properties: { text: { type: "string", title: field, maxLength: 2 * 1024 * 1024 } },
      });
      expect(params).toHaveProperty(
        "message",
        expect.stringContaining(`${label}: ${question.question}`),
      );
      expect(claim, JSON.stringify(result)).toHaveBeenCalledOnce();
      expect(respond).toHaveBeenCalledExactlyOnceWith(requestId, {
        action: "answer",
        text: "Archive version 2",
      });
      expect(result.structuredContent).toEqual({
        resumed: false,
        result: { status: "pending", requestId },
      });
    } finally {
      await client.close();
      await server.close();
    }
  },
);

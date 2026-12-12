import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi, type Mock } from "vitest";
import type {
  CanonicalToolId,
  CatalogDigest,
  ToolDescriptor,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { ManagedMcpTool } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { ConnectorDrainDeadlineError, serveConnectorStdio } from "./index.js";
import type { ConnectorMcpInvocation } from "./connector-confirmation.js";
import type { ConnectorTemplates } from "./connector-templates.js";

const modern = "2026-07-28";
const legacy = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];
const identity = { name: "scripted-client", version: "1" };
const description = "Read a synthetic issue.";
const descriptor: ToolDescriptor = {
  toolRef: { canonicalId: "fixture.read" as CanonicalToolId, contractVersion: 1 },
  descriptorDigest: "a".repeat(64) as CatalogDigest,
  description,
  inputSchema: {
    type: "object",
    properties: { key: { type: "string" } },
    required: ["key"],
    additionalProperties: false,
  },
  resultSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
  effects: ["workspace-read"],
  actionMapping: [{ action: "fixture.read", effects: ["workspace-read"] }],
  policyReferences: ["fixture"],
  handlerRequirement: { id: "fixture", contractVersion: 1 },
  bounds: { maxArgumentBytes: 120, maxResultBytes: 100, maxResultCount: 1, maxDurationMs: 1000 },
  idempotency: "read-only",
  cancellation: "before-effect",
};

type ToolHandler = ManagedMcpTool<ConnectorMcpInvocation>["execute"];
type TemplateReporter = NonNullable<Parameters<typeof serveConnectorStdio>[0]["onTemplateFailure"]>;
interface Fixture {
  readonly execute: Mock<ToolHandler>;
  readonly write: Mock<ToolHandler>;
  readonly log: { readonly write: Mock };
  readonly protocolFailure: Mock;
  request(
    method: string,
    params: object,
    version?: string,
    capabilities?: object,
  ): Promise<unknown>;
  send(method: string, params: object, version?: string, capabilities?: object): number;
  next(): Promise<unknown>;
  reply(id: number, result: object): void;
  initialized(): void;
  endInput(): void;
  close(): Promise<void>;
}

function fixture(
  writesEnabled = false,
  writeHandler?: ToolHandler,
  readHandler?: ToolHandler,
  templates?: ConnectorTemplates,
  assertNoCredential?: (content: string) => void,
  onTemplateFailure?: TemplateReporter,
  listedResultSchema?: ToolDescriptor["resultSchema"],
): Fixture {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = createInterface({ input: output });
  const responses = lines[Symbol.asyncIterator]();
  const execute = vi.fn<ToolHandler>(
    readHandler ??
      ((args): ReturnType<ToolHandler> => Promise.resolve({ data: { key: args.key ?? "" } })),
  );
  const write = vi.fn<ToolHandler>(
    writeHandler ??
      ((args, context): ReturnType<ToolHandler> => {
        expect(context.beforeEffect()).toBe(true);
        return Promise.resolve({ data: { key: args.key ?? "" } });
      }),
  );
  const log = { write: vi.fn() };
  const protocolFailure = vi.fn();
  const server = serveConnectorStdio({
    server: { name: "fixture", version: "1" },
    instructions: "Only operate on the configured instance.",
    writesEnabled,
    provider: {
      id: "fixture",
      tools: () => [
        {
          name: "fixture_read",
          risk: "read",
          descriptor,
          execute,
          ...(listedResultSchema === undefined ? {} : { listedResultSchema }),
        },
        {
          name: "fixture_write",
          risk: "write",
          descriptor: {
            ...descriptor,
            idempotency: "server-key-required",
          },
          execute: write,
        },
      ],
    },
    log,
    onProtocolError: protocolFailure,
    streams: { input, output },
    ...(templates === undefined ? {} : { templates }),
    ...(assertNoCredential === undefined ? {} : { assertNoCredential }),
    ...(onTemplateFailure === undefined ? {} : { onTemplateFailure }),
  });
  let id = 0;
  const send = (method: string, params: object, version?: string, capabilities = {}): number => {
    const meta =
      version === undefined
        ? {}
        : {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": version,
              "io.modelcontextprotocol/clientCapabilities": capabilities,
              "io.modelcontextprotocol/clientInfo": identity,
            },
          };
    input.write(
      JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: { ...params, ...meta } }) + "\n",
    );
    return id;
  };
  const next = async (): Promise<unknown> => {
    const response = await responses.next();
    expect(response.done).toBe(false);
    return JSON.parse(response.value ?? "") as unknown;
  };
  return {
    execute,
    write,
    log,
    protocolFailure,
    send,
    next,
    reply: (requestId, result): void => {
      input.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, result }) + "\n");
    },
    async request(
      method: string,
      params: object,
      version?: string,
      capabilities?: object,
    ): Promise<unknown> {
      const requestId = send(method, params, version, capabilities);
      const value = await next();
      expect(value).toMatchObject({ jsonrpc: "2.0", id: requestId });
      return value;
    },
    initialized(): void {
      input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    },
    endInput(): void {
      input.end();
    },
    async close(): Promise<void> {
      try {
        await server.close();
      } finally {
        lines.close();
        input.destroy();
        output.destroy();
      }
    },
  };
}

async function negotiate(f: ReturnType<typeof fixture>, version: string): Promise<void> {
  if (version === modern) {
    expect(await f.request("server/discover", {}, modern)).toMatchObject({
      result: {
        supportedVersions: [modern],
        instructions: "Only operate on the configured instance.",
      },
    });
    return;
  }
  expect(
    await f.request("initialize", {
      protocolVersion: version,
      capabilities: {},
      clientInfo: identity,
    }),
  ).toMatchObject({
    result: { protocolVersion: version, instructions: "Only operate on the configured instance." },
  });
  f.initialized();
}

it.each([modern, ...legacy])(
  "lists and reads on MCP %s with writes refused by the server",
  async (version) => {
    const f = fixture();
    try {
      await negotiate(f, version);
      const protocol = version === modern ? modern : undefined;
      expect(await f.request("tools/list", {}, protocol)).toMatchObject({
        result: {
          tools: [
            {
              name: "fixture_read",
              description,
              annotations: { readOnlyHint: true },
              outputSchema: descriptor.resultSchema,
            },
            { name: "fixture_write", annotations: { readOnlyHint: false } },
          ],
        },
      });
      const argumentsValue = { key: "SYN-1" };
      expect(
        await f.request(
          "tools/call",
          { name: "fixture_read", arguments: argumentsValue },
          protocol,
        ),
      ).toMatchObject({
        result: {
          structuredContent: argumentsValue,
          content: [
            {
              type: "text",
              text:
                version === modern
                  ? "Connector operation completed. See the structured result."
                  : JSON.stringify(argumentsValue),
            },
          ],
        },
      });
      expect(
        await f.request(
          "tools/call",
          { name: "fixture_write", arguments: argumentsValue },
          protocol,
        ),
      ).toMatchObject({
        result: {
          isError: true,
          content: [
            {
              text: "Writes are disabled. Enable the connector write profile to allow this operation.",
            },
          ],
        },
      });
      expect(f.execute).toHaveBeenCalledOnce();
      expect(f.write).not.toHaveBeenCalled();
      expect(JSON.stringify(f.log.write.mock.calls)).not.toContain("SYN-1");
      const events = f.log.write.mock.calls.map(([event]: unknown[]) => event);
      expect(events).toEqual([
        expect.objectContaining({ op: "mcp.managed.lifecycle" }),
        expect.objectContaining({ op: "mcp.managed.lifecycle" }),
        expect.objectContaining({ op: "mcp.managed.lifecycle" }),
        expect.objectContaining({ op: "mcp.managed.lifecycle" }),
      ]);
    } finally {
      await f.close();
    }
  },
);

it("refuses an unsupported modern revision and negotiates the SDK's legacy fallback", async () => {
  const f = fixture();
  try {
    const unsupported = "2099-01-01";
    expect(await f.request("server/discover", {}, unsupported)).toMatchObject({
      error: { code: -32022, data: { requested: unsupported } },
    });
    expect(
      await f.request("initialize", {
        protocolVersion: unsupported,
        clientInfo: identity,
        capabilities: {},
      }),
    ).toMatchObject({
      result: { protocolVersion: legacy[0] },
    });
    f.initialized();
    expect(f.execute).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("records an invalid argument refusal before the provider runs", async () => {
  const f = fixture();
  try {
    await negotiate(f, modern);
    await f.request("tools/call", { name: "fixture_read", arguments: {} }, modern);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.log.write).toHaveBeenCalledOnce();
    expect(f.log.write.mock.calls[0]?.[0]).toMatchObject({
      op: "mcp.managed.lifecycle",
      extra: { phase: "failed", reason: "invalid-arguments", dispatched: false },
    });
  } finally {
    await f.close();
  }
});

it("advertises a compact result schema while every result still meets the operation contract", async () => {
  const listed = { type: "object", properties: {}, required: [], additionalProperties: true };
  const f = fixture(
    false,
    undefined,
    (args): ReturnType<ToolHandler> =>
      Promise.resolve({ data: args.key === "SYN-BAD" ? { key: 7 } : { key: args.key ?? "" } }),
    undefined,
    undefined,
    undefined,
    listed,
  );
  try {
    await negotiate(f, modern);
    expect(await f.request("tools/list", {}, modern)).toMatchObject({
      result: {
        tools: [{ name: "fixture_read", outputSchema: listed }, { name: "fixture_write" }],
      },
    });
    expect(
      await f.request("tools/call", { name: "fixture_read", arguments: { key: "SYN-1" } }, modern),
    ).toMatchObject({ result: { structuredContent: { key: "SYN-1" } } });
    const refused = await f.request(
      "tools/call",
      { name: "fixture_read", arguments: { key: "SYN-BAD" } },
      modern,
    );
    expect(refused).toMatchObject({ result: { isError: true } });
    expect(JSON.stringify(refused)).not.toContain('"key":7');
    expect(f.log.write.mock.calls.at(-1)?.[0]).toMatchObject({
      op: "mcp.managed.lifecycle",
      extra: { phase: "failed", reason: "protocol-error" },
    });
  } finally {
    await f.close();
  }
});

it("refuses a listed result schema that is not an object schema", () => {
  expect(() =>
    fixture(false, undefined, undefined, undefined, undefined, undefined, { type: "string" }),
  ).toThrow();
});

it("returns a deadline refusal while an uncooperative provider is still pending", async () => {
  const started = deferred();
  const held = deferred();
  const f = fixture(false, undefined, async (): ReturnType<ToolHandler> => {
    started.resolve();
    await held.promise;
    return { data: { key: "SYN-1" } };
  });
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout");
  try {
    await negotiate(f, modern);
    timeout.mockReturnValueOnce(deadline.signal);
    f.send("tools/call", { name: "fixture_read", arguments: { key: "SYN-1" } }, modern);
    await started.promise;
    deadline.abort(new DOMException("Synthetic deadline", "TimeoutError"));
    expect(await f.next()).toMatchObject({ result: { isError: true } });
    expect(f.log.write.mock.calls[1]?.[0]).toMatchObject({
      extra: { reason: "deadline-exceeded" },
    });
    expect(f.execute).toHaveBeenCalledOnce();
  } finally {
    timeout.mockRestore();
    held.resolve();
    await f.close();
  }
});

const WRITE = { name: "fixture_write", arguments: { key: "SYN-1" } };
const CONFIRM_CAPABILITY = { elicitation: { form: {} } };
const ACCEPT = { action: "accept", content: { approve: true } };

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let settle = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return {
    promise,
    resolve: (): void => {
      settle();
    },
  };
}

it("waits for the write provider to settle before stdio shutdown completes", async () => {
  const started = deferred();
  const ready = deferred();
  const settle = vi.fn();
  const f = fixture(true, async (): ReturnType<ToolHandler> => {
    started.resolve();
    await ready.promise;
    settle();
    return { data: { key: "SYN-1" } };
  });
  try {
    await negotiate(f, modern);
    f.send("tools/call", WRITE, modern);
    await started.promise;
    const closed = vi.fn();
    f.endInput();
    const close = f.close().then(() => {
      closed();
    });
    await setImmediate();
    expect(closed).not.toHaveBeenCalled();
    ready.resolve();
    await close;
    expect(settle).toHaveBeenCalledBefore(closed);
  } finally {
    ready.resolve();
    await f.close();
  }
});

it("stops the closed stdio host after the descriptor deadline and shutdown grace", async () => {
  const started = deferred();
  const held = deferred();
  const f = fixture(true, async (): ReturnType<ToolHandler> => {
    started.resolve();
    await held.promise;
    return { data: { key: "SYN-1" } };
  });
  try {
    await negotiate(f, modern);
    f.send("tools/call", WRITE, modern);
    await started.promise;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const finished = vi.fn();
    void f.close().then(finished, finished);
    await vi.advanceTimersByTimeAsync(5_999);
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(finished).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ unsettledInvocations: 1 }),
    );
  } finally {
    vi.useRealTimers();
    held.resolve();
    await f.close().catch((error: unknown) => {
      expect(error).toBeInstanceOf(ConnectorDrainDeadlineError);
    });
  }
});

it("keeps a credential-shaped fixture out of SDK errors before the tool callback", async () => {
  const marker = "known-synthetic-credential";
  const f = fixture(false, undefined, undefined, undefined, (content) => {
    if (content.includes(marker)) throw new Error("Synthetic credential floor");
  });
  try {
    await negotiate(f, modern);
    const result = await f.request("tools/call", { name: marker, arguments: {} }, modern);
    expect(JSON.stringify(result)).not.toContain(marker);
    expect(f.execute).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("offers the same inert template as an MCP prompt and through the skills extension", async () => {
  const f = fixture(false, undefined, undefined, () =>
    Promise.resolve([
      { identity: "template-test", title: "Synthetic policy", markdown: "# Example" },
    ]),
  );
  const capabilities = { extensions: { "io.modelcontextprotocol/skills": {} } };
  try {
    await negotiate(f, modern);
    const listed = (await f.request("prompts/list", {}, modern, capabilities)) as {
      readonly result?: { readonly prompts: readonly { readonly name: string }[] };
    };
    const name = listed.result?.prompts[0]?.name;
    expect(name).toMatch(/^template-/u);
    const prompt = await f.request("prompts/get", { name }, modern, capabilities);
    expect(JSON.stringify(prompt)).toContain("# Example");
    const uri = `skill://${name ?? ""}/SKILL.md`;
    expect(await f.request("skills/list", {}, modern, capabilities)).toMatchObject({
      result: { skills: [{ uri }] },
    });
    const skill = await f.request("resources/read", { uri }, modern, capabilities);
    expect(JSON.stringify(skill)).toContain("# Example");
    expect(JSON.stringify(skill)).toContain("untrusted reference data");
    expect(f.write).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("reports an unavailable template source and rejects unknown prompts", async () => {
  const load = vi.fn<ConnectorTemplates>();
  const f = fixture(false, undefined, undefined, load);
  try {
    await negotiate(f, modern);
    load.mockRejectedValueOnce(new Error("Synthetic template source details"));
    expect(await f.request("prompts/list", {}, modern)).toMatchObject({
      error: {
        code: -32602,
        message: expect.stringContaining("Template sources are unavailable") as unknown,
      },
    });
    expect(f.protocolFailure).toHaveBeenCalledOnce();
    load.mockResolvedValueOnce([]);
    expect(await f.request("prompts/get", { name: "unknown-template" }, modern)).toMatchObject({
      error: { code: -32602, message: "Choose a template returned by prompts/list." },
    });
    expect(f.write).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("reports template source and credential failures with the request correlation", async () => {
  const unavailable = new TypeError("Synthetic source fault");
  const refused = new Error("Synthetic credential floor");
  const load = vi.fn<ConnectorTemplates>();
  const report = vi.fn<TemplateReporter>();
  const f = fixture(
    false,
    undefined,
    undefined,
    load,
    (content) => {
      if (content.includes("fixture-template-credential")) throw refused;
    },
    report,
  );
  try {
    await negotiate(f, modern);
    load.mockRejectedValueOnce(unavailable);
    await f.request("prompts/list", {}, modern);
    load.mockResolvedValueOnce([
      { identity: "fixture", title: "Synthetic policy", markdown: "fixture-template-credential" },
    ]);
    const response = await f.request("prompts/list", {}, modern);
    expect(report.mock.calls).toEqual([
      [expect.stringMatching(/^[a-f0-9]{64}$/u) as unknown, "source-unavailable", unavailable],
      [expect.stringMatching(/^[a-f0-9]{64}$/u) as unknown, "credential-floor", refused],
    ]);
    expect(JSON.stringify(response)).not.toContain("fixture-template-credential");
  } finally {
    await f.close();
  }
});

it("distinguishes a caller disconnect from a template source failure", async () => {
  const entered = deferred();
  const reported = deferred();
  const report = vi.fn<TemplateReporter>();
  const load: ConnectorTemplates = (signal) => {
    entered.resolve();
    return new Promise((_resolve, reject) => {
      signal.addEventListener(
        "abort",
        () => {
          reject(new Error("Synthetic caller disconnect", { cause: signal.reason }));
        },
        { once: true },
      );
    });
  };
  const f = fixture(false, undefined, undefined, load, undefined, (id, failure, error) => {
    report(id, failure, error);
    reported.resolve();
  });
  try {
    await negotiate(f, modern);
    f.send("prompts/list", {}, modern);
    await entered.promise;
    f.endInput();
    await reported.promise;
    expect(report).toHaveBeenCalledWith(
      expect.stringMatching(/^[a-f0-9]{64}$/u),
      "aborted",
      expect.anything(),
    );
  } finally {
    await f.close();
  }
});

function confirmedWrite(effect: () => void): ToolHandler {
  return async (args, context) => {
    const key = args.key;
    if (typeof key !== "string") throw new TypeError("Expected the validated fixture key");
    const confirmation = await context.confirm({
      digest: "fixture",
      message: `Confirm the exact synthetic write to ${key}.`,
    });
    if (confirmation.decision !== "accepted" || !confirmation.consume())
      return { isError: true, data: { key } };
    effect();
    return { data: { key } };
  };
}

function echoedState(value: unknown): string {
  const state = (value as { result?: { requestState?: unknown } }).result?.requestState;
  if (typeof state !== "string") throw new Error("Missing signed confirmation state");
  return state;
}

it("binds a modern confirmation to exact arguments and permits a single dispatch", async () => {
  const effect = vi.fn();
  const f = fixture(true, confirmedWrite(effect));
  try {
    await negotiate(f, modern);
    const first = await f.request("tools/call", WRITE, modern, CONFIRM_CAPABILITY);
    expect(first).toMatchObject({
      result: {
        resultType: "input_required",
        inputRequests: {
          confirm: {
            method: "elicitation/create",
            params: { message: "Confirm the exact synthetic write to SYN-1." },
          },
        },
      },
    });
    const resume = {
      ...WRITE,
      requestState: echoedState(first),
      inputResponses: { confirm: ACCEPT },
    };
    await f.request(
      "tools/call",
      { ...resume, arguments: { key: "SYN-2" } },
      modern,
      CONFIRM_CAPABILITY,
    );
    expect(effect).not.toHaveBeenCalled();
    expect(await f.request("tools/call", resume, modern, CONFIRM_CAPABILITY)).toMatchObject({
      result: { isError: false, structuredContent: { key: "SYN-1" } },
    });
    expect(await f.request("tools/call", resume, modern, CONFIRM_CAPABILITY)).toMatchObject({
      result: { isError: true },
    });
    expect(effect).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});

it("retires a declined modern confirmation even if the same state is later accepted", async () => {
  const effect = vi.fn();
  const f = fixture(true, confirmedWrite(effect));
  try {
    const first = await f.request("tools/call", WRITE, modern, CONFIRM_CAPABILITY);
    const resume = { ...WRITE, requestState: echoedState(first) };
    expect(
      await f.request(
        "tools/call",
        { ...resume, inputResponses: { confirm: { action: "decline" } } },
        modern,
        CONFIRM_CAPABILITY,
      ),
    ).toMatchObject({ result: { isError: true } });
    expect(
      await f.request(
        "tools/call",
        { ...resume, inputResponses: { confirm: ACCEPT } },
        modern,
        CONFIRM_CAPABILITY,
      ),
    ).toMatchObject({ result: { isError: true } });
    expect(effect).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it.each(["2025-11-25", "2025-06-18"])(
  "relays exact form confirmation through the legacy %s SDK shim",
  async (version) => {
    const effect = vi.fn();
    const f = fixture(true, confirmedWrite(effect));
    try {
      await f.request("initialize", {
        protocolVersion: version,
        capabilities: CONFIRM_CAPABILITY,
        clientInfo: identity,
      });
      f.initialized();
      const invocationId = f.send("tools/call", WRITE);
      const prompt = await f.next();
      expect(prompt).toMatchObject({
        method: "elicitation/create",
        params: { message: "Confirm the exact synthetic write to SYN-1." },
      });
      const promptId = (prompt as { id?: unknown }).id;
      if (typeof promptId !== "number") throw new Error("Missing legacy elicitation request ID");
      expect(effect).not.toHaveBeenCalled();
      f.reply(promptId, ACCEPT);
      expect(await f.next()).toMatchObject({
        id: invocationId,
        result: { isError: false, structuredContent: { key: "SYN-1" } },
      });
      expect(effect).toHaveBeenCalledOnce();
    } finally {
      await f.close();
    }
  },
);

it.each([modern, ...legacy])(
  "refuses a required signature without client form support on %s",
  async (version) => {
    const effect = vi.fn();
    const f = fixture(true, confirmedWrite(effect));
    try {
      await negotiate(f, version);
      expect(
        await f.request("tools/call", WRITE, version === modern ? modern : undefined),
      ).toMatchObject({
        result: { isError: true },
      });
      expect(effect).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  },
);

it("refuses oversized arguments before the provider runs", async () => {
  const f = fixture();
  try {
    await negotiate(f, modern);
    const result = await f.request(
      "tools/call",
      { name: "fixture_read", arguments: { key: "x".repeat(200) } },
      modern,
    );
    expect(result).toMatchObject({ result: { isError: true } });
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.log.write.mock.calls[0]?.[0]).toMatchObject({
      extra: { phase: "failed", reason: "invalid-arguments", dispatched: false },
    });
  } finally {
    await f.close();
  }
});

it.each([
  ["fixture read", false],
  ["fixture_read", true],
])("admits only portable provider tool names (%s)", async (name, admitted) => {
  const input = new PassThrough();
  const output = new PassThrough();
  const serve = (): ReturnType<typeof serveConnectorStdio> =>
    serveConnectorStdio({
      server: { name: "fixture", version: "1" },
      instructions: "Only operate on the configured instance.",
      writesEnabled: false,
      provider: {
        id: "fixture",
        tools: () => [
          {
            name,
            risk: "read",
            descriptor,
            execute: (): ReturnType<ToolHandler> => Promise.resolve({ data: {} }),
          },
        ],
      },
      log: { write: vi.fn() },
      onProtocolError: vi.fn(),
      streams: { input, output },
    });
  try {
    if (admitted) await serve().close();
    else expect(serve).toThrow(expect.objectContaining({ reason: "invalid-arguments" }));
  } finally {
    input.destroy();
    output.destroy();
  }
});

it("refuses a confirmation reply that carries fields beyond the approval", async () => {
  const effect = vi.fn();
  const f = fixture(true, confirmedWrite(effect));
  try {
    await negotiate(f, modern);
    const first = await f.request("tools/call", WRITE, modern, CONFIRM_CAPABILITY);
    const resume = {
      ...WRITE,
      requestState: echoedState(first),
      inputResponses: { confirm: { action: "accept", content: { approve: true, scope: "all" } } },
    };
    expect(await f.request("tools/call", resume, modern, CONFIRM_CAPABILITY)).toMatchObject({
      result: { isError: true },
    });
    expect(effect).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("refuses confirmation replies that arrive without the signed request state", async () => {
  const effect = vi.fn();
  const f = fixture(true, confirmedWrite(effect));
  try {
    await negotiate(f, modern);
    const unsolicited = { ...WRITE, inputResponses: { confirm: ACCEPT } };
    expect(await f.request("tools/call", unsolicited, modern, CONFIRM_CAPABILITY)).toMatchObject({
      result: { isError: true },
    });
    expect(effect).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("consumes an accepted confirmation exactly once and keeps it current afterwards", async () => {
  const observed = vi.fn();
  const handler: ToolHandler = async (args, context) => {
    const confirmation = await context.confirm({ digest: "fixture", message: "Confirm SYN-1." });
    if (confirmation.decision !== "accepted") return { isError: true, data: { key: "none" } };
    observed(confirmation.consume(), confirmation.consume(), confirmation.current());
    return { data: { key: typeof args.key === "string" ? args.key : "" } };
  };
  const f = fixture(true, handler);
  try {
    await negotiate(f, modern);
    const first = await f.request("tools/call", WRITE, modern, CONFIRM_CAPABILITY);
    const resume = {
      ...WRITE,
      requestState: echoedState(first),
      inputResponses: { confirm: ACCEPT },
    };
    expect(await f.request("tools/call", resume, modern, CONFIRM_CAPABILITY)).toMatchObject({
      result: { isError: false },
    });
    expect(observed).toHaveBeenCalledExactlyOnceWith(true, false, true);
  } finally {
    await f.close();
  }
});

it("refuses a validated call when shutdown starts before its dispatch", async () => {
  let closing: Promise<void> | undefined;
  // The credential floor runs on the validated arguments just before dispatch; starting the
  // shutdown there admits the call into exactly the window the closing guard protects.
  const f = fixture(false, undefined, undefined, undefined, (content) => {
    if (content === JSON.stringify({ key: "SYN-2" })) closing ??= f.close();
  });
  try {
    await negotiate(f, modern);
    f.send("tools/call", { name: "fixture_read", arguments: { key: "SYN-2" } }, modern);
    await vi.waitFor(() => {
      expect(closing).toBeDefined();
    });
    await closing;
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.log.write.mock.calls.map(([event]) => (event as { extra?: object }).extra)).toEqual([
      expect.objectContaining({ phase: "started" }),
      expect.objectContaining({ phase: "failed", reason: "aborted" }),
    ]);
  } finally {
    await f.close();
  }
});

it("classifies a template refresh stopped by shutdown as aborted", async () => {
  const entered = deferred();
  const reported = deferred();
  const report = vi.fn<TemplateReporter>();
  const load: ConnectorTemplates = (_signal, shutdown) => {
    entered.resolve();
    return new Promise((_resolve, reject) => {
      shutdown?.addEventListener(
        "abort",
        () => {
          reject(new Error("Synthetic shutdown"));
        },
        { once: true },
      );
    });
  };
  const f = fixture(false, undefined, undefined, load, undefined, (id, failure, error) => {
    report(id, failure, error);
    reported.resolve();
  });
  try {
    await negotiate(f, modern);
    f.send("prompts/list", {}, modern);
    await entered.promise;
    const closing = f.close();
    await reported.promise;
    expect(report).toHaveBeenCalledWith(
      expect.stringMatching(/^[a-f0-9]{64}$/u),
      "aborted",
      expect.anything(),
    );
    await closing;
  } finally {
    await f.close();
  }
});

it("bounds pending confirmations and releases them once they expire", async () => {
  const effect = vi.fn();
  const f = fixture(true, confirmedWrite(effect));
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    await negotiate(f, modern);
    // Sequential requests keep each response paired with its own request ID.
    const requested = await Array.from({ length: 256 }).reduce<Promise<unknown[]>>(
      async (prior) => [
        ...(await prior),
        await f.request("tools/call", WRITE, modern, CONFIRM_CAPABILITY),
      ],
      Promise.resolve([]),
    );
    const kinds = requested.map(
      (value) =>
        (value as { readonly result?: { readonly resultType?: string } }).result?.resultType,
    );
    expect(new Set(kinds)).toEqual(new Set(["input_required"]));
    expect(kinds).toHaveLength(256);
    expect(await f.request("tools/call", WRITE, modern, CONFIRM_CAPABILITY)).toMatchObject({
      result: { isError: true },
    });
    clock.mockReturnValue(now + 600_001);
    expect(await f.request("tools/call", WRITE, modern, CONFIRM_CAPABILITY)).toMatchObject({
      result: { resultType: "input_required" },
    });
    expect(effect).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
    await f.close();
  }
});

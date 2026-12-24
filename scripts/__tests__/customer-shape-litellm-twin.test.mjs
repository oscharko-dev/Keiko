import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import * as timers from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { apiKeyHeaderValue } from "../../packages/keiko-model-gateway/dist/index.js";
import { OpenAiAdapter } from "../../packages/keiko-model-gateway/dist/openai-adapter.js";
import { openCodeGatewayCatalogAdvertisement } from "../../packages/keiko-model-gateway/src/__fixtures__/toolCatalog.js";
import {
  CUSTOMER_SHAPE_API_KEY,
  CUSTOMER_SHAPE_MODEL,
  CUSTOMER_SHAPE_RECOVERY_MODEL,
  failTransportResponse,
  transportWait,
  startCustomerShapeLiteLlmTwin,
  writeCustomerShapeGatewayConfig,
} from "../lib/customer-shape-litellm-twin.mjs";
import {
  completedTurnEvidence,
  completedToolRoundTripEvidence,
  customerShapeChooserClass,
  customerShapeFailureSummary,
  customerShapeFolderClass,
  customerShapeRequestEvidence,
  customerShapeWorkbenchFolderFacts,
  linkedFailureEvidence,
} from "../lib/customer-shape-evidence.mjs";

const { URL, fetch, TextDecoder, setTimeout } = globalThis;

describe("customer-shape LiteLLM twin", () => {
  it("holds the recovery model request without holding another model", async () => {
    const twin = await startCustomerShapeLiteLlmTwin({ recovery: true });
    const hold = twin.holdNextModelRequest(CUSTOMER_SHAPE_RECOVERY_MODEL);
    const send = (model) =>
      fetch(twin.baseUrl + "/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-litellm-key": apiKeyHeaderValue("x-litellm-key", CUSTOMER_SHAPE_API_KEY),
        },
        body: JSON.stringify({ model, messages: [], stream: false }),
      });
    const recovery = send(CUSTOMER_SHAPE_RECOVERY_MODEL);
    try {
      await vi.waitFor(() => expect(hold.entered()).toBe(true));
      expect((await send(CUSTOMER_SHAPE_MODEL)).status).toBe(200);
      hold.release();
      expect((await recovery).status).toBe(200);
    } finally {
      hold.release();
      await twin.close();
    }
  });

  describe("a model that makes mistakes", () => {
    const ask = async (twin, messages = []) => {
      const response = await fetch(`${twin.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-litellm-key": apiKeyHeaderValue("x-litellm-key", CUSTOMER_SHAPE_API_KEY),
        },
        body: JSON.stringify({
          ...{ model: CUSTOMER_SHAPE_MODEL, messages, stream: true },
          tools: [{ type: "function", function: { name: "read" } }],
        }),
      });
      return { status: response.status, text: await response.text().catch(() => "lost") };
    };
    const planned = async (steps, run) => {
      const twin = await startCustomerShapeLiteLlmTwin();
      let step = 0;
      twin.planToolSequence({ next: () => steps[step++] });
      try {
        return await run(twin);
      } finally {
        await twin.close();
      }
    };
    const read = { name: "read", arguments: "{}" };

    it.each([
      ["rate-limited", 429, "throttling_error"],
      ["server-error", 500, "internal_server_error"],
      ["bad-gateway", 502, "bad_gateway"],
      ["context-too-long", 400, "ContextWindowExceededError"],
      ["cut-stream", 200, "Synthetic partial reply."],
      ["lost-connection", 200, "lost"],
      ["empty-answer", 200, '"finish_reason":"stop"'],
      ["malformed-answer", 200, '"delta"\n\n'],
    ])("answers %s as often as planned and then goes on", async (fault, status, part) => {
      await planned([{ fault, times: 2 }, read], async (twin) => {
        for (const _attempt of [1, 2]) {
          const answer = await ask(twin);
          expect(answer.status).toBe(status);
          expect(answer.text).toContain(part);
        }
        expect((await ask(twin)).text).toContain('"name":"read"');
        expect(twin.requests.map(({ mistake }) => mistake)).toEqual([true, true, false]);
      });
    });

    it("repeats a lasting wrong call even after its result came back", async () => {
      const wrong = { name: "bash", arguments: "{}", text: "I will run the tests now.", times: 2 };
      await planned([wrong, read], async (twin) => {
        const first = await ask(twin);
        expect(first.text.indexOf("I will run")).toBeLessThan(first.text.indexOf('"name":"bash"'));
        const [, id] = /"id":"(call-twin-\d+)"/u.exec(first.text);
        const result = [{ role: "tool", tool_call_id: id, content: "unknown tool" }];
        expect((await ask(twin, result)).text).toContain('"name":"bash"');
        expect((await ask(twin, result)).text).toContain('"name":"read"');
      });
    });

    it("keeps a request without an answer open", async () => {
      await planned([{ fault: "no-answer", times: 1 }], async (twin) => {
        const answer = ask(twin).then(
          () => "answered",
          () => "closed",
        );
        await vi.waitFor(() => expect(twin.requests[0]?.mistake).toBe(true));
        await twin.close();
        expect(await answer).toBe("closed");
        twin.close = async () => undefined;
      });
    });
  });

  it("requires the configured custom authentication header for chat", async () => {
    const seen = [];
    const twin = await startCustomerShapeLiteLlmTwin({ onChatRequest: (body) => seen.push(body) });
    try {
      const url = `${twin.baseUrl}/chat/completions`;
      const body = JSON.stringify({ model: "gemma-4-31b-it", messages: [], stream: false });
      for (const headers of [
        { "content-type": "application/json" },
        { "content-type": "application/json", authorization: `Bearer ${CUSTOMER_SHAPE_API_KEY}` },
        { "content-type": "application/json", "x-litellm-key": "wrong-key" },
      ]) {
        const response = await globalThis.fetch(url, { method: "POST", headers, body });
        expect(response.status).toBe(401);
      }
      const accepted = await globalThis.fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-litellm-key": apiKeyHeaderValue("x-litellm-key", CUSTOMER_SHAPE_API_KEY),
        },
        body,
      });
      expect(accepted.status).toBe(200);
      expect(twin.requests).toHaveLength(1);
      expect(seen).toEqual([JSON.parse(body)]);
    } finally {
      await twin.close();
    }
  });

  it("answers a step of a later task with its own result, not an earlier task's", async () => {
    let twin = await startCustomerShapeLiteLlmTwin();
    try {
      // A call that a break left unanswered holds its name too.
      const messages = [
        { role: "user", content: "x" },
        { role: "assistant", tool_calls: [{ id: "call-twin-1" }] },
      ];
      const names = [];
      const ask = async () => {
        const response = await globalThis.fetch(`${twin.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-litellm-key": apiKeyHeaderValue("x-litellm-key", CUSTOMER_SHAPE_API_KEY),
          },
          body: JSON.stringify({
            model: "gemma-4-31b-it",
            stream: true,
            messages,
            tools: [{ type: "function", function: { name: "edit" } }],
          }),
        });
        return /"id":"(call-twin[^"]*)"/u.exec(await response.text())?.[1];
      };
      // The history of the conversation stays, as the runtime keeps it across the person's tasks.
      const task = async (answer) => {
        const seen = [];
        let step = 0;
        twin.planToolSequence({
          next: (result) => {
            if (step > 0) seen.push(result?.status);
            step += 1;
            return step === 1 ? { name: "edit", arguments: "{}" } : undefined;
          },
        });
        const id = await ask();
        names.push(id);
        messages.push({
          role: "tool",
          tool_call_id: id,
          content: JSON.stringify({ status: answer }),
        });
        await ask();
        return seen;
      };
      expect(await task("completed")).toEqual(["completed"]);
      expect(await task("failed")).toEqual(["failed"]);
      // A restart of the computer starts a new twin; the runtime brings the conversation back.
      await twin.close();
      twin = await startCustomerShapeLiteLlmTwin();
      expect(await task("denied")).toEqual(["denied"]);
      expect(names).toEqual(["call-twin-1-2", "call-twin-1-3", "call-twin-1-4"]);
    } finally {
      await twin.close();
    }
  });

  it("stops and says so when a call finds a second result under its name", async () => {
    const twin = await startCustomerShapeLiteLlmTwin();
    try {
      const messages = [{ role: "user", content: "x" }];
      const ask = async () => {
        const response = await globalThis.fetch(`${twin.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-litellm-key": apiKeyHeaderValue("x-litellm-key", CUSTOMER_SHAPE_API_KEY),
          },
          body: JSON.stringify({
            model: "gemma-4-31b-it",
            stream: true,
            messages,
            tools: [{ type: "function", function: { name: "edit" } }],
          }),
        });
        return response.text();
      };
      const asked = [];
      twin.planToolSequence({
        next: (result) => {
          asked.push(result);
          return { name: "edit", arguments: "{}" };
        },
      });
      const id = /"id":"(call-twin[^"]*)"/u.exec(await ask())?.[1];
      const answer = { role: "tool", tool_call_id: id, content: '{"status":"completed"}' };
      messages.push(answer, answer);
      expect(twin.staleAnswer()).toBeUndefined();
      expect(await ask()).not.toContain("call-twin");
      expect(twin.staleAnswer()).toBe(id);
      expect(asked).toHaveLength(1);
    } finally {
      await twin.close();
    }
  });

  it("streams a vLLM-style governed read call before its follow-up answer", async () => {
    const twin = await startCustomerShapeLiteLlmTwin();
    try {
      twin.planSingleWorkspaceDiscovery();
      const headers = {
        "content-type": "application/json",
        "x-litellm-key": apiKeyHeaderValue("x-litellm-key", CUSTOMER_SHAPE_API_KEY),
      };
      const url = `${twin.baseUrl}/chat/completions`;
      const request = {
        model: "gemma-4-31b-it",
        stream: true,
        messages: [{ role: "user", content: "Discover README.md" }],
        tools: [{ type: "function", function: { name: "keiko_workspace_discover" } }],
      };
      const first = await globalThis.fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(request),
      });
      const firstBody = await first.text();
      expect(firstBody).toContain('"name":"keiko_workspace_discover"');
      expect(firstBody).toContain('"finish_reason":"tool_calls"');
      expect(firstBody).not.toContain('"usage"');
      const second = await globalThis.fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          ...request,
          messages: [
            ...request.messages,
            {
              role: "tool",
              tool_call_id: "call-twin",
              content: JSON.stringify({ status: "completed", read: { text: "README.md\n" } }),
            },
          ],
        }),
      });
      expect(await second.text()).toContain("Synthetic Workbench reply.");
      expect(twin.requests[0]).toMatchObject({ deliveredToolCall: true });
      expect(twin.requests[1]).toMatchObject({ completedDiscoveryResult: true });
    } finally {
      await twin.close();
    }
  });

  // #3897: the shipped Workbench offers OpenCode's own tools; the twin then asks for README.md
  // through the native `glob` tool and recognizes the runtime's plain-text result.
  it("streams a native glob call when the run offers OpenCode's own tools", async () => {
    const twin = await startCustomerShapeLiteLlmTwin();
    try {
      twin.planSingleWorkspaceDiscovery("/workspace/README.md");
      const headers = {
        "content-type": "application/json",
        "x-litellm-key": apiKeyHeaderValue("x-litellm-key", CUSTOMER_SHAPE_API_KEY),
      };
      const url = `${twin.baseUrl}/chat/completions`;
      const request = {
        model: "gemma-4-31b-it",
        stream: true,
        messages: [{ role: "user", content: "Discover README.md" }],
        tools: ["read", "glob", "grep", "edit", "shell"].map((name) => ({
          type: "function",
          function: { name },
        })),
      };
      const first = await globalThis.fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(request),
      });
      const firstBody = await first.text();
      expect(firstBody).toContain('"name":"glob"');
      expect(firstBody).toContain('{\\"pattern\\":\\"README.md\\"}');
      expect(firstBody).not.toContain("keiko_workspace_discover");
      const second = await globalThis.fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          ...request,
          messages: [
            ...request.messages,
            {
              role: "tool",
              tool_call_id: "call-twin",
              content: "/workspace/README.md\n",
            },
          ],
        }),
      });
      expect(await second.text()).toContain("Synthetic Workbench reply.");
      expect(twin.requests[0]).toMatchObject({ deliveredToolCall: true });
      expect(twin.requests[1]).toMatchObject({ completedDiscoveryResult: true });
      for (const content of [
        "/other/README.md",
        "Error: could not read README.md",
        "Error: could not read the file below\n/workspace/README.md",
        "/workspace/other.md",
      ]) {
        const response = await globalThis.fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            ...request,
            messages: [...request.messages, { role: "tool", tool_call_id: "call-twin", content }],
          }),
        });
        await response.text();
        expect(twin.requests.at(-1)).toMatchObject({ completedDiscoveryResult: false });
      }
    } finally {
      await twin.close();
    }
  });

  it("binds the streamed discovery call through the actual OpenAI adapter and canonical catalog", async () => {
    const twin = await startCustomerShapeLiteLlmTwin();
    const events = [];
    const adapter = new OpenAiAdapter({
      requestId: "customer-shape-tool-contract",
      costClass: "low",
      log: { write: (event) => events.push(event) },
    });
    try {
      twin.planSingleWorkspaceDiscovery();
      const chunks = [];
      for await (const chunk of adapter.callStream(
        {
          modelId: "gemma-4-31b-it",
          messages: [{ role: "user", content: "Discover README.md" }],
          toolCatalog: openCodeGatewayCatalogAdvertisement(Date.now()),
        },
        {
          modelId: "gemma-4-31b-it",
          baseUrl: twin.baseUrl,
          apiKey: CUSTOMER_SHAPE_API_KEY,
          apiKeyHeaderName: "x-litellm-key",
          timeoutMs: 5000,
          maxRetries: 0,
          retryBaseDelayMs: 1,
        },
      ))
        chunks.push(chunk);
      const done = chunks.find((chunk) => chunk.type === "done");
      expect(done?.response.toolCalls).toHaveLength(1);
      expect(done?.response.toolCalls[0]).toMatchObject({
        id: "call-twin",
        name: "keiko_workspace_discover",
        arguments: { mode: "keywords", directory: "", query: "README.md", maxResults: 5 },
        invocation: { toolRef: { canonicalId: "keiko.workspace.discover", contractVersion: 1 } },
      });
      expect(events.filter((event) => event.op === "gateway.tool-catalog.call-bound")).toHaveLength(
        1,
      );
      expect(events.filter((event) => event.op === "gateway.tool-catalog.rejected")).toHaveLength(
        0,
      );
      expect(twin.requests.filter((request) => request.deliveredToolCall)).toHaveLength(1);
    } finally {
      await twin.close();
    }
  });

  it("does not accept denied or unrelated tool results as a governed discovery", async () => {
    const twin = await startCustomerShapeLiteLlmTwin();
    try {
      const headers = {
        "content-type": "application/json",
        "x-litellm-key": apiKeyHeaderValue("x-litellm-key", CUSTOMER_SHAPE_API_KEY),
      };
      const url = `${twin.baseUrl}/chat/completions`;
      for (const [toolCallId, result] of [
        ["call-twin", { status: "denied", evidence: [] }],
        ["call-twin", { status: "failed", evidence: [] }],
        ["unrelated-call", { status: "completed", read: { text: "README.md\n" } }],
      ]) {
        const response = await globalThis.fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: "gemma-4-31b-it",
            messages: [
              { role: "user", content: "Discover README.md" },
              { role: "tool", tool_call_id: toolCallId, content: JSON.stringify(result) },
            ],
            stream: true,
          }),
        });
        await response.text();
      }
      expect(twin.requests[0]).toMatchObject({ completedDiscoveryResult: false });
      expect(twin.requests[1]).toMatchObject({ completedDiscoveryResult: false });
      expect(twin.requests[2]).toMatchObject({ completedDiscoveryResult: false });
    } finally {
      await twin.close();
    }
  });

  it("requires the completed discovery to follow the emitted tool call in this phase", () => {
    const emitted = { deliveredToolCall: true, completedDiscoveryResult: false };
    const completed = { deliveredToolCall: false, completedDiscoveryResult: true };
    expect(completedToolRoundTripEvidence([completed, emitted], 0)).toBe(false);
    expect(completedToolRoundTripEvidence([emitted, completed], 0)).toBe(true);
    expect(completedToolRoundTripEvidence([emitted, completed], 2)).toBe(false);
  });

  it("does not satisfy current-run request evidence with an earlier run's requests", () => {
    const requests = [
      { stream: true, hasStreamOptions: true },
      { stream: true, hasStreamOptions: false },
    ];
    expect(customerShapeRequestEvidence(requests, 0)).toEqual({
      rejectedOptionalField: true,
      compatibleRetry: true,
      delayedAcceptedStream: false,
    });
    expect(customerShapeRequestEvidence(requests, 2)).toEqual({
      rejectedOptionalField: false,
      compatibleRetry: false,
      delayedAcceptedStream: false,
    });
  });

  it("redacts unreviewed Activity Log values before printing a release failure", () => {
    const secret = "customer-secret-token";
    const summary = customerShapeFailureSummary(
      [
        {
          op: "coding-runtime.run.settled",
          failureCode: secret,
          errorKind: secret,
          outcome: secret,
          publicationReason: secret,
          code: secret,
          diagnosticOperation: secret,
          taskOutcomeStatus: secret,
          reason: secret,
          launchPhase: secret,
          diagnosticLineCount: 3,
          message: secret,
        },
        {
          op: "coding-sidecar.gateway.turn-failed",
          failureCode: "provider-failed",
          errorKind: "timeout",
          outcome: "failed",
          publicationReason: "terminal-run",
        },
        {
          op: "server.diagnostic.failure",
          diagnosticOperation: "coding-runtime.start",
          code: "stage=start:reason=initial-turn-dispatch",
        },
        {
          op: "server.diagnostic.failure",
          diagnosticOperation: "coding-runtime.handshake",
          code: "gateway-challenge",
        },
        {
          op: "runtime.confinement.failed",
          launchPhase: "git-attestation",
          message: secret,
          frames: [secret],
        },
        { op: `coding-runtime.${secret}`, failureCode: secret },
      ],
      [{ stream: secret, hasStreamOptions: true, delayed: false }],
      0,
    );
    expect(summary).toMatchObject({
      activityLineCount: 6,
      requestCount: 1,
      timeline: [
        {
          op: "coding-runtime.run.settled",
          failureCode: "[redacted]",
          errorKind: "[redacted]",
          outcome: "[redacted]",
          publicationReason: "[redacted]",
          code: "[redacted]",
          diagnosticOperation: "[redacted]",
          taskOutcomeStatus: "[redacted]",
          reason: "[redacted]",
          launchPhase: "[redacted]",
          diagnosticLineCount: 3,
        },
        {
          op: "coding-sidecar.gateway.turn-failed",
          failureCode: "provider-failed",
          errorKind: "timeout",
          outcome: "failed",
          publicationReason: "terminal-run",
        },
        {
          op: "server.diagnostic.failure",
          diagnosticOperation: "coding-runtime.start",
          code: "stage=start:reason=initial-turn-dispatch",
        },
        {
          op: "server.diagnostic.failure",
          diagnosticOperation: "coding-runtime.handshake",
          code: "gateway-challenge",
        },
        { op: "runtime.confinement.failed", launchPhase: "git-attestation" },
      ],
      requests: [{ stream: false, hasStreamOptions: true, delayed: false }],
    });
    expect(JSON.stringify(summary)).not.toContain(secret);
  });

  it("reports empty failure evidence without inventing activity or requests", () => {
    expect(customerShapeFailureSummary([], [], 0)).toEqual({
      activityLineCount: 0,
      timeline: [],
      requestCount: 0,
      requests: [],
    });
  });

  it("bounds malformed failure evidence to 24 activity lines and 12 requests", () => {
    const lines = [
      null,
      "malformed",
      { op: "unknown-operation", failureCode: "private-content" },
      ...Array.from({ length: 27 }, (_, exitCode) => ({
        op: "coding-runtime.run.settled",
        exitCode,
      })),
    ];
    const requests = [
      null,
      "malformed",
      ...Array.from({ length: 13 }, (_, index) => ({ stream: index === 12 })),
    ];
    const summary = customerShapeFailureSummary(lines, requests, 0);
    expect(summary.activityLineCount).toBe(30);
    expect(summary.timeline).toHaveLength(24);
    expect(summary.timeline[0]).toMatchObject({ exitCode: 3 });
    expect(summary.timeline.at(-1)).toMatchObject({ exitCode: 26 });
    expect(summary.requestCount).toBe(15);
    expect(summary.requests).toHaveLength(12);
    expect(summary.requests.every((request) => request.stream === false)).toBe(true);
    expect(JSON.stringify(summary)).not.toContain("private-content");
  });

  it("classifies the Workbench folder without carrying a path into the report", () => {
    const project = "/private/var/folders/x/keiko-customer-shape-yarn-Ab12Cd";
    const repository = `${project}/synthetic-repository`;
    expect(customerShapeFolderClass(repository, repository, project)).toBe("provisioned");
    expect(customerShapeFolderClass(project, repository, project)).toBe("project-root");
    expect(
      customerShapeFolderClass(`${project}/synthetic-scp-repository`, repository, project),
    ).toBe("other");
    for (const absent of [undefined, null, "", "  ", 7]) {
      expect(customerShapeFolderClass(absent, repository, project)).toBe("absent");
    }
    expect(customerShapeChooserClass(" synthetic-repository ", repository, project)).toBe(
      "provisioned",
    );
    expect(customerShapeChooserClass("keiko-customer-shape-yarn-Ab12Cd", repository, project)).toBe(
      "project-root",
    );
    expect(customerShapeChooserClass("synthetic-scp-repository", repository, project)).toBe(
      "other",
    );
    expect(customerShapeChooserClass(null, repository, project)).toBe("absent");
  });

  it("keeps only counts and closed classes in the Workbench folder facts", () => {
    const facts = customerShapeWorkbenchFolderFacts({
      layoutStored: true,
      layoutScopeCount: 2,
      windowCount: 1,
      windowFound: true,
      repositoryPath: "/private/var/folders/x/keiko-customer-shape-yarn-Ab12Cd",
      cfgFolder: "project-root",
      chooserFolder: "/private/var/folders/x/keiko-customer-shape-yarn-Ab12Cd",
    });
    expect(facts).toEqual({
      layoutStored: true,
      layoutScopeCount: 2,
      windowCount: 1,
      windowFound: true,
      cfgFolder: "project-root",
      chooserFolder: "other",
    });
    expect(JSON.stringify(facts)).not.toContain("/private");
    expect(customerShapeWorkbenchFolderFacts(null)).toEqual({
      layoutStored: false,
      layoutScopeCount: 0,
      windowCount: 0,
      windowFound: false,
      cfgFolder: "other",
      chooserFolder: "other",
    });
    expect(
      customerShapeWorkbenchFolderFacts({ layoutScopeCount: -1, windowCount: 1.5 }),
    ).toMatchObject({ layoutScopeCount: 0, windowCount: 0 });
  });

  it("records an accepted stream that entered the delayed-response branch", async () => {
    const twin = await startCustomerShapeLiteLlmTwin();
    try {
      twin.delayAcceptedStreamingBy(1);
      const response = await globalThis.fetch(`${twin.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-litellm-key": apiKeyHeaderValue("x-litellm-key", CUSTOMER_SHAPE_API_KEY),
        },
        body: JSON.stringify({ model: "gemma-4-31b-it", messages: [], stream: true }),
      });
      await response.text();
      expect(customerShapeRequestEvidence(twin.requests, 0).delayedAcceptedStream).toBe(true);
    } finally {
      await twin.close();
    }
  });

  it("truncates one accepted stream and then resumes normal completed replies", async () => {
    const twin = await startCustomerShapeLiteLlmTwin();
    try {
      twin.truncateNextAcceptedStream();
      const request = () =>
        globalThis.fetch(`${twin.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-litellm-key": apiKeyHeaderValue("x-litellm-key", CUSTOMER_SHAPE_API_KEY),
          },
          body: JSON.stringify({ model: "gemma-4-31b-it", messages: [], stream: true }),
        });
      const first = await request();
      const partial = await first.text();
      expect(partial).toContain("Synthetic partial reply.");
      expect(partial).not.toContain("[DONE]");
      expect(partial).not.toContain('"finish_reason":"stop"');
      const second = await request();
      expect(await second.text()).toContain("[DONE]");
      expect(twin.requests.map(({ truncated }) => truncated)).toEqual([true, false]);
    } finally {
      await twin.close();
    }
  });

  it("requires accepted completion for the same run and model request", () => {
    const lines = [
      {
        op: "coding-sidecar.gateway.usage-settled",
        parentCorrelationId: "old-run",
        correlationId: "old-request",
        completionTokens: 12,
      },
      {
        op: "coding-sidecar.gateway.outcome",
        parentCorrelationId: "old-run",
        correlationId: "old-request",
        outcome: "accepted",
      },
      {
        op: "coding-sidecar.gateway.usage-settled",
        parentCorrelationId: "current-run",
        correlationId: "current-request",
        completionTokens: 4,
      },
      {
        op: "coding-sidecar.gateway.outcome",
        parentCorrelationId: "current-run",
        correlationId: "other-request",
        outcome: "accepted",
      },
    ];
    expect(completedTurnEvidence(lines, "current-run")).toBe(false);
    lines.push({
      op: "coding-sidecar.gateway.outcome",
      parentCorrelationId: "current-run",
      correlationId: "current-request",
      outcome: "accepted",
    });
    expect(completedTurnEvidence(lines, "current-run")).toBe(true);
  });

  it("rejects completion lines without a populated request correlation", () => {
    expect(
      completedTurnEvidence(
        [
          {
            op: "coding-sidecar.gateway.usage-settled",
            parentCorrelationId: "current-run",
            completionTokens: 4,
          },
          {
            op: "coding-sidecar.gateway.outcome",
            parentCorrelationId: "current-run",
            outcome: "accepted",
          },
        ],
        "current-run",
      ),
    ).toBe(false);
  });

  it("requires a published or terminal-run failure linked to its installed diagnostic", () => {
    const failure = {
      op: "coding-sidecar.gateway.turn-failed",
      runId: "current-run",
      parentCorrelationId: "current-run",
      correlationId: "current-request",
      published: true,
    };
    const diagnostic = {
      op: "server.diagnostic.failure",
      parentCorrelationId: "current-run",
      correlationId: "current-request",
      frames: ["packages/keiko-server/dist/route.js:1:1"],
    };
    expect(linkedFailureEvidence([failure, diagnostic], "current-run")).toEqual({
      turnFailure: failure,
      diagnostic,
    });
    expect(
      linkedFailureEvidence([{ ...failure, correlationId: undefined }, diagnostic], "current-run"),
    ).toBeUndefined();
    expect(
      linkedFailureEvidence(
        [{ ...failure, published: false, publicationReason: "invalid-event" }, diagnostic],
        "current-run",
      ),
    ).toBeUndefined();
    expect(
      linkedFailureEvidence(
        [failure, { ...diagnostic, parentCorrelationId: undefined }],
        "current-run",
      ),
    ).toBeUndefined();
  });
});

describe("closed gateway twin transports", () => {
  it.each([Number.NaN, Number.NEGATIVE_INFINITY, 0])(
    "does not retain a timer or listener for a non-positive or NaN duration %s",
    async (milliseconds) => {
      const response = Object.assign(new EventEmitter(), { destroyed: false });
      await expect(transportWait(response, milliseconds)).resolves.toBe(true);
      expect(response.listenerCount("close")).toBe(0);
    },
  );

  it("keeps an early timer pending until the monotonic deadline", async () => {
    const response = Object.assign(new EventEmitter(), { destroyed: false });
    const clock = vi.spyOn(performance, "now").mockReturnValue(100);
    let settled = false;
    const result = transportWait(response, 10).then((completed) => {
      settled = true;
      return completed;
    });
    try {
      await timers.setTimeout(15);
      expect(settled).toBe(false);
      expect(response.listenerCount("close")).toBe(1);
      clock.mockReturnValue(110);
      await expect(result).resolves.toBe(true);
      expect(response.listenerCount("close")).toBe(0);
    } finally {
      clock.mockRestore();
      response.emit("close");
      await result;
    }
  });

  it("does not install a delay or close listener after a transport was already destroyed", async () => {
    const response = Object.assign(new EventEmitter(), { destroyed: true });
    const result = transportWait(response, 35_000);
    try {
      expect(response.listenerCount("close")).toBe(0);
      await expect(result).resolves.toBe(false);
    } finally {
      response.emit("close");
      await result;
    }
  });

  it.each([false, true])(
    "does not write or destroy an already closed failure (%s)",
    (headersSent) => {
      const response = {
        destroyed: true,
        headersSent,
        destroy: vi.fn(),
        writeHead: vi.fn(),
        end: vi.fn(),
      };
      failTransportResponse(response);
      expect(response.destroy).not.toHaveBeenCalled();
      expect(response.writeHead).not.toHaveBeenCalled();
      expect(response.end).not.toHaveBeenCalled();
    },
  );

  it("destroys an open response when failure occurs after headers were sent", () => {
    const response = {
      destroyed: false,
      headersSent: true,
      destroy: vi.fn(),
      writeHead: vi.fn(),
      end: vi.fn(),
    };
    failTransportResponse(response);
    expect(response.destroy).toHaveBeenCalledExactlyOnceWith();
    expect(response.writeHead).not.toHaveBeenCalled();
    expect(response.end).not.toHaveBeenCalled();
  });

  it("sends one closed error payload when failure precedes headers", () => {
    const response = {
      destroyed: false,
      headersSent: false,
      destroy: vi.fn(),
      writeHead: vi.fn(),
      end: vi.fn(),
    };
    failTransportResponse(response);
    expect(response.writeHead).toHaveBeenCalledExactlyOnceWith(400, {
      "content-type": "application/json",
    });
    expect(response.end).toHaveBeenCalledExactlyOnceWith(
      '{"error":{"type":"invalid_request_error"}}',
    );
    expect(response.destroy).not.toHaveBeenCalled();
  });
});

describe("synthetic gateway transport profile", () => {
  function fixtureRequest(stream) {
    return {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-litellm-key": apiKeyHeaderValue("x-litellm-key", CUSTOMER_SHAPE_API_KEY),
      },
      body: JSON.stringify({
        stream,
        messages: [{ role: "user", content: "private fixture prompt" }],
      }),
    };
  }

  it("rejects unauthenticated transport chat and malformed authenticated requests", async () => {
    const twin = await startCustomerShapeLiteLlmTwin({ transportOnly: true });
    try {
      const url = `${twin.baseUrl}/chat/completions`;
      const denied = await fetch(url, { ...fixtureRequest(false), headers: {} });
      expect(denied.status).toBe(401);
      expect(await denied.json()).toEqual({ error: { type: "authentication_error" } });
      const invalid = await fetch(url, { ...fixtureRequest(false), body: "{" });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toEqual({ error: { type: "invalid_request_error" } });
      expect(twin.requests).toEqual([]);
    } finally {
      await twin.close();
    }
  });

  it("offers a usable default URL for the transport profile", async () => {
    const twin = await startCustomerShapeLiteLlmTwin({ transportOnly: true });
    try {
      const response = await fetch(`${twin.baseUrl}/chat/completions`, fixtureRequest(false));
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("transport test completed");
    } finally {
      await twin.close();
    }
  });

  it("closes active delayed connections without waiting for the configured pause", async () => {
    const twin = await startCustomerShapeLiteLlmTwin({ transportOnly: true, delayMs: 60_000 });
    const url = `${new URL(twin.baseUrl).origin}/pause35/v1/chat/completions`;
    const controller = new globalThis.AbortController();
    let closing;
    try {
      const response = await fetch(url, { ...fixtureRequest(true), signal: controller.signal });
      const reader = response.body.getReader();
      await reader.read();
      let closed = false;
      closing = twin.close().then(() => {
        closed = true;
      });
      await vi.waitFor(() => expect(closed).toBe(true), { timeout: 500 });
      await expect(reader.read()).rejects.toThrow();
      reader.releaseLock();
    } finally {
      controller.abort();
      await (closing ?? twin.close());
    }
  });

  it("keeps basic readiness valid before exercising a truncated interactive stream", async () => {
    const twin = await startCustomerShapeLiteLlmTwin({ transportOnly: true });
    const url = `${new URL(twin.baseUrl).origin}/partial/v1/chat/completions`;
    try {
      const buffered = await fetch(url, fixtureRequest(false));
      expect(buffered.headers.get("content-type")).toBe("application/json");
      const payload = await buffered.json();
      expect(payload.choices[0].message.content).toContain("transport test completed");
      const streaming = await fetch(url, fixtureRequest(true));
      const partial = await streaming.text();
      expect(partial).toContain("Synthetic partial reply.");
      expect(partial).not.toContain("[DONE]");
      expect(twin.requests).toHaveLength(2);
    } finally {
      await twin.close();
    }
  });

  it("delays headers and reports transport metadata without recording prompt content", async () => {
    const twin = await startCustomerShapeLiteLlmTwin({ transportOnly: true, delayMs: 25 });
    const origin = new URL(twin.baseUrl).origin;
    try {
      const started = Date.now();
      const response = await fetch(`${origin}/delay35/v1/chat/completions`, fixtureRequest(false));
      expect(Date.now() - started).toBeGreaterThanOrEqual(25);
      expect(await response.text()).toContain("Synthetic gateway transport test completed.");
      const metrics = await (await fetch(`${origin}/metrics`)).json();
      expect(metrics).toMatchObject({
        requestCount: 1,
        requests: [{ scenario: "delay35", status: 200 }],
      });
      expect(JSON.stringify(metrics)).not.toContain("private fixture prompt");
      const models = await (await fetch(`${origin}/delay35/v1/models`)).json();
      expect(models.data[0].model_info.max_input_tokens).toBe(128_000);
    } finally {
      await twin.close();
    }
  });

  it.each([429, 503])(
    "keeps HTTP%d unavailable until the advertised queue cooldown ends",
    async (status) => {
      const twin = await startCustomerShapeLiteLlmTwin({
        transportOnly: true,
        retryAfterSeconds: 1,
      });
      const url = `${new URL(twin.baseUrl).origin}/retry${status}/v1/chat/completions`;
      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const response = await fetch(url, fixtureRequest(false));
          expect(response.status).toBe(status);
          expect(response.headers.get("retry-after")).toBe("1");
          await response.text();
        }
        await new Promise((resolve) => setTimeout(resolve, 1050));
        const recovered = await fetch(url, fixtureRequest(true));
        expect(recovered.status).toBe(200);
        expect(await recovered.text()).toContain("data: [DONE]");
        expect(twin.requests).toHaveLength(3);
      } finally {
        await twin.close();
      }
    },
  );

  it("distinguishes an aborted pause from a completed stream", async () => {
    const twin = await startCustomerShapeLiteLlmTwin({ transportOnly: true, delayMs: 10_000 });
    const url = `${new URL(twin.baseUrl).origin}/pause35/v1/chat/completions`;
    const controller = new globalThis.AbortController();
    try {
      const response = await fetch(url, { ...fixtureRequest(true), signal: controller.signal });
      const reader = response.body.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      expect(first).toContain("Synthetic gateway stream started.");
      controller.abort();
      await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });
      reader.releaseLock();
      await vi.waitFor(() => expect(twin.requests[0].closed).toBe(true));
      expect(twin.requests[0]).toMatchObject({ status: 200, completed: false });
    } finally {
      controller.abort();
      await twin.close();
    }
  });

  it("pauses a live stream after the first delta and never echoes the prompt", async () => {
    const twin = await startCustomerShapeLiteLlmTwin({ transportOnly: true, delayMs: 30 });
    const url = `${new URL(twin.baseUrl).origin}/pause35/v1/chat/completions`;
    try {
      const response = await fetch(url, fixtureRequest(true));
      const reader = response.body.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      expect(first).toContain("Synthetic gateway stream started.");
      expect(first).not.toContain("[DONE]");
      let rest = "";
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        rest += new TextDecoder().decode(chunk.value);
      }
      expect(twin.requests[0].elapsedMs).toBeGreaterThanOrEqual(30);
      expect(twin.requests[0]).toMatchObject({ status: 200, completed: true });
      expect(rest).toContain("Synthetic gateway transport test completed.");
      expect(rest).toContain("[DONE]");
      expect(first + rest).not.toContain("private fixture prompt");
      reader.releaseLock();
    } finally {
      await twin.close();
    }
  });

  it("measures transport duration independently of wall-clock corrections", async () => {
    const twin = await startCustomerShapeLiteLlmTwin({ transportOnly: true, delayMs: 30 });
    const url = `${new URL(twin.baseUrl).origin}/pause35/v1/chat/completions`;
    const clock = vi.spyOn(Date, "now");
    try {
      const response = await fetch(url, fixtureRequest(true));
      const reader = response.body.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain(
        "Synthetic gateway stream started.",
      );
      clock.mockReturnValue(twin.requests[0].startedAtMs - 5_000);
      while (!(await reader.read()).done) {
        // Drain the real stream through its transport-close measurement.
      }
      reader.releaseLock();
      await vi.waitFor(() => expect(twin.requests[0].closed).toBe(true));
      expect(twin.requests[0].elapsedMs).toBeGreaterThanOrEqual(30);
      expect(twin.requests[0].completed).toBe(true);
    } finally {
      clock.mockRestore();
      await twin.close();
    }
  });
});

describe("writeCustomerShapeGatewayConfig", () => {
  it("names the twin's model and endpoint, keeps the key out and is private to the account", () => {
    const folder = mkdtempSync(join(tmpdir(), "customer-shape-config-"));
    try {
      const path = join(folder, "gateway.json");
      writeCustomerShapeGatewayConfig(path, "http://127.0.0.1:4100/v1");
      const config = JSON.parse(readFileSync(path, "utf8"));
      const [provider] = config.providers;
      const [capability] = config.capabilities;
      expect(provider).toMatchObject({
        modelId: "gemma-4-31b-it",
        baseUrl: "http://127.0.0.1:4100/v1",
        apiKeyHeaderName: "x-litellm-key",
        apiKeySecretRef: "cred:gemma-4-31b-it",
      });
      expect(capability).toMatchObject({ id: "gemma-4-31b-it", kind: "chat", toolCalling: true });
      expect(capability.toolCallingVerification.status).toBe("verified");
      expect(readFileSync(path, "utf8")).not.toContain(CUSTOMER_SHAPE_API_KEY);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

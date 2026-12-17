import { EventEmitter } from "node:events";
import { connect as nodeConnect, type Socket } from "node:net";
import { ERROR_CODES } from "@oscharko-dev/keiko-security/errors/gateway";
import { describe, expect, it, vi } from "vitest";
import { OpenAiAdapter } from "./openai-adapter.js";
import type { ModelGatewayLogEvent } from "./observability.js";
import type { ModelProviderConfig } from "./types.js";

vi.mock("node:net", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:net")>()),
  connect: vi.fn(),
}));

describe("a send that fails before its body was prepared", () => {
  it("reports the proxy connection failure without reserving or refreshing the request", async () => {
    const socket = new EventEmitter();
    vi.mocked(nodeConnect).mockImplementationOnce(() => {
      queueMicrotask(() => {
        socket.emit("error", Object.assign(new Error("fixture refusal"), { code: "ECONNREFUSED" }));
      });
      return socket as unknown as Socket;
    });
    const config: ModelProviderConfig = {
      modelId: "late-send-model",
      baseUrl: "https://127.0.0.2/v1",
      apiKey: "fixture-key",
      timeoutMs: 5_000,
      maxRetries: 0,
      retryBaseDelayMs: 0,
      egress: { httpsProxy: "http://127.0.0.1:8080" },
    };
    const refresh = vi.fn<
      NonNullable<Parameters<OpenAiAdapter["call"]>[0]["refreshAttemptMessages"]>
    >((messages) => messages);
    const admit = vi.fn(() => ({ settle: vi.fn() }));
    const events: ModelGatewayLogEvent[] = [];
    const adapter = new OpenAiAdapter({
      requestId: "late-send",
      costClass: "low",
      log: {
        write: (event): void => {
          events.push(event);
        },
      },
    });
    await expect(
      adapter.call(
        {
          modelId: config.modelId,
          messages: [{ role: "user", content: "Question" }],
          maxOutputTokens: 64,
          refreshAttemptMessages: refresh,
          attemptAdmission: admit,
        },
        config,
      ),
    ).rejects.toMatchObject({ code: ERROR_CODES.PROXY_UNREACHABLE });
    expect(nodeConnect).toHaveBeenCalledOnce();
    expect(refresh).not.toHaveBeenCalled();
    expect(admit).not.toHaveBeenCalled();
    expect(events.map(({ op }) => op)).not.toContain("chat.request.dispatch");
  });
});

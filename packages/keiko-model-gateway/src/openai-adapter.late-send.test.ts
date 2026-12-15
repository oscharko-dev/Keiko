// #4698 review: an OpenAI-compatible send decides its body at the transport's last preparation.
// A transport failure that happens before that preparation still reached for the provider, so the
// send is reserved and settled as dispatched, exactly as when the body was prepared up front.
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { OpenAiAdapter } from "./openai-adapter.js";
import type { ModelProviderConfig } from "./types.js";

async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  return port;
}

describe("a send that fails before its body was prepared", () => {
  it("is reserved and settled as dispatched, its body never prepared", async () => {
    const port = await closedPort();
    const config: ModelProviderConfig = {
      modelId: "late-send-model",
      baseUrl: "https://late-send.example.invalid/v1",
      apiKey: "fixture-key",
      timeoutMs: 5_000,
      maxRetries: 0,
      retryBaseDelayMs: 0,
      egress: { httpsProxy: `http://127.0.0.1:${String(port)}` },
    };
    const settled: boolean[] = [];
    let refreshed = 0;
    const adapter = new OpenAiAdapter({ requestId: "late-send", costClass: "low" });
    await expect(
      adapter.call(
        {
          modelId: config.modelId,
          messages: [{ role: "user", content: "Question" }],
          maxOutputTokens: 64,
          refreshAttemptMessages: (messages) => {
            refreshed += 1;
            return messages;
          },
          attemptAdmission: (input) => ({
            maxOutputTokens: input.maxOutputTokens,
            settle: (_usage, dispatched): void => {
              settled.push(dispatched);
            },
          }),
        },
        config,
      ),
    ).rejects.toThrow();
    expect(refreshed).toBe(0);
    expect(settled).toEqual([true]);
  });
});

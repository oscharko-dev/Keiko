import { randomBytes } from "node:crypto";
import type { ServerContext } from "@modelcontextprotocol/server";
import { expect, it, vi } from "vitest";
import {
  createAskHumanFormCodec,
  redactAskHumanFormState,
  type AskHumanFormPort,
} from "./ask-human-forms.js";

function context(id: string): ServerContext {
  return {
    mcpReq: { method: "tools/call" },
    http: { authInfo: { clientId: id } },
  } as ServerContext;
}

it("authenticates, binds and expires protected form state and recognizes it for redaction", async () => {
  const credential: AskHumanFormPort = {
    signingKey: randomBytes(32),
    issue: () => true,
    claim: () => true,
    readOpen: () => Promise.resolve(undefined),
    respond: () => Promise.resolve({ accepted: true }),
  };
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const codec = createAskHumanFormCodec(credential);
    const caller = context("test-owner");
    const payload = {
      requestId: "test-request",
      nonce: "test-nonce",
      argumentsDigest: "test-digest",
    };
    const sealed = await codec.mint(payload, caller);
    expect(redactAskHumanFormState(`Body: ${sealed}`)).toBe("Body: [redacted]");
    await expect(createAskHumanFormCodec(credential).verify(sealed, caller)).resolves.toEqual(
      payload,
    );
    await expect(codec.verify(sealed, context("different-owner"))).rejects.toThrow("bind");
    await expect(codec.verify(`altered-${sealed}`, caller)).rejects.toThrow("malformed");
    vi.setSystemTime(Date.now() + 601_000);
    await expect(codec.verify(sealed, caller)).rejects.toThrow("expired");
  } finally {
    vi.useRealTimers();
  }
});

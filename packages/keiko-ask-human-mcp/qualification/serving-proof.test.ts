import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import {
  CHALLENGE_HEADER,
  PROOF_HEADER,
  proveServing,
  verifyServing,
} from "../src/serving-proof.js";

it("verifies the serving instance directly even when global HTTP requests use a proxy", async () => {
  const instance = "serving-instance";
  let signingInstance = "different-instance";
  const challenges: string[] = [];
  const listener = createServer((request, response) => {
    const nonce = request.headers[CHALLENGE_HEADER];
    if (typeof nonce === "string") challenges.push(nonce);
    const proof = proveServing(signingInstance, typeof nonce === "string" ? [nonce] : []);
    if (proof !== undefined) response.setHeader(PROOF_HEADER, proof);
    response.statusCode = 204;
    response.end();
  });
  const ready = once(listener, "listening");
  listener.listen({ host: "127.0.0.1", port: 0 });
  await ready;
  const proxy = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
  vi.stubGlobal("fetch", proxy);
  try {
    const address = listener.address();
    if (address === null || typeof address === "string")
      throw new Error("Missing the test listener.");
    const serving = { instance, port: address.port };
    await expect(verifyServing(serving)).resolves.toBe(false);
    signingInstance = instance;
    await expect(verifyServing(serving)).resolves.toBe(true);
    expect(challenges).toHaveLength(2);
    expect(challenges.every((nonce) => !nonce.includes(instance))).toBe(true);
    expect(challenges[0]).not.toBe(challenges[1]);
    expect(proxy).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    const closed = once(listener, "close");
    listener.close();
    await closed;
  }
});

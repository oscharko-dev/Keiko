import { createHmac, timingSafeEqual } from "node:crypto";
import { request } from "node:http";
import { isLocalProof, newLocalProof, type ServingProcess } from "./capabilities.js";

export const SERVING_PROOF_PATH = "/ask-human-serving";
export const CHALLENGE_HEADER = "x-keiko-ask-human-challenge";
export const PROOF_HEADER = "x-keiko-ask-human-proof";

function servingProof(instance: string, nonce: string): string {
  return `ah1_${createHmac("sha256", instance).update("ask-human-serving\0").update(nonce).digest("base64url")}`;
}

export function proveServing(instance: string, headers: readonly string[]): string | undefined {
  const nonce = headers[0];
  return headers.length === 1 && nonce !== undefined && isLocalProof(nonce)
    ? servingProof(instance, nonce)
    : undefined;
}

export function verifyServing(serving: ServingProcess): Promise<boolean> {
  const nonce = newLocalProof();
  const expected = Buffer.from(servingProof(serving.instance, nonce));
  // An isolated HTTP agent connects directly to loopback even with a process-wide proxy.
  return new Promise<boolean>((resolve) => {
    const probe = request(
      {
        host: "127.0.0.1",
        port: serving.port,
        path: SERVING_PROOF_PATH,
        method: "HEAD",
        agent: false,
        headers: { [CHALLENGE_HEADER]: nonce },
        signal: AbortSignal.timeout(2000),
      },
      (response) => {
        const proof = response.headers[PROOF_HEADER];
        response.resume();
        resolve(
          response.statusCode === 204 &&
            typeof proof === "string" &&
            isLocalProof(proof) &&
            timingSafeEqual(Buffer.from(proof), expected),
        );
      },
    );
    probe.on("error", () => {
      resolve(false);
    });
    probe.end();
  });
}

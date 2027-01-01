import { createAskHumanOwner } from "@oscharko-dev/keiko-ask-human";
import {
  createRecordingAskHumanLogSink,
  createRecordingHumanChannel,
} from "@oscharko-dev/keiko-ask-human/testing";
import { expect, it } from "vitest";
import { model, question, tempState } from "./_support.js";
import {
  browserRequestId,
  claimFormTicket,
  exchangePageLink,
  issueFormTicket,
  issuePageLink,
  publishServingProcess,
} from "./capabilities.js";
import { formSigningKey, httpSecret, rotateHttpSecret, redactLocalProof } from "./credentials.js";

async function openQuestion(state: ReturnType<typeof tempState>): Promise<string> {
  const { store } = state.open();
  const owner = createAskHumanOwner({
    store,
    channel: createRecordingHumanChannel(),
    log: createRecordingAskHumanLogSink(),
  });
  const result = await owner.ask(model, question);
  if (result.status !== "pending") throw new Error("Expected an open question.");
  return result.requestId;
}

it("binds a one-use page link to the serving instance and stores only digests", async () => {
  const state = tempState();
  try {
    const id = await openQuestion(state);
    const command = state.open().db;
    const server = state.open().db;
    const instance = { instance: "serving-instance", port: 43210 };
    publishServingProcess(server, instance);
    const link = issuePageLink(command, instance, id, 100);
    if (link === undefined) throw new Error("Expected a page link.");
    const proof = new URL(link).pathname.split("/").at(-1) ?? "";
    expect(JSON.stringify(command.prepare("SELECT * FROM capabilities").all())).not.toContain(
      proof,
    );
    expect(exchangePageLink(server, "another-instance", proof, 101)).toEqual({
      refusal: "used-link",
    });
    const grant = exchangePageLink(server, instance.instance, proof, 101);
    if ("refusal" in grant) throw new Error("Expected a browser grant.");
    expect(exchangePageLink(server, instance.instance, proof, 102)).toEqual({
      refusal: "used-link",
    });
    expect(browserRequestId(server, instance.instance, grant.route, proof, 102)).toBeUndefined();
    expect(browserRequestId(server, instance.instance, grant.route, grant.cookie, 102)).toBe(id);
    expect(
      browserRequestId(server, instance.instance, grant.route, grant.cookie, 3_600_101),
    ).toBeUndefined();
    const expiring = issuePageLink(command, instance, id, 100);
    if (expiring === undefined) throw new Error("Expected an expiring page link.");
    const expired = new URL(expiring).pathname.split("/").at(-1) ?? "";
    expect(exchangePageLink(server, instance.instance, expired, 600_100)).toEqual({
      refusal: "expired-link",
    });
  } finally {
    state.close();
  }
});

it("persists one-use form custody across connections and checks expiry and binding", async () => {
  const state = tempState();
  try {
    const id = await openQuestion(state);
    const writer = state.open().db;
    const reader = state.open().db;
    const ticket = { requestId: id, nonce: "form-nonce", argumentsDigest: "original-call" };
    expect(issueFormTicket(writer, ticket, 200, 100)).toBe(true);
    expect(claimFormTicket(reader, { ...ticket, requestId: "another-request" }, 110)).toBe(false);
    expect(claimFormTicket(reader, { ...ticket, argumentsDigest: "another-call" }, 110)).toBe(
      false,
    );
    expect(claimFormTicket(reader, ticket, 200)).toBe(false);
    expect(issueFormTicket(writer, { ...ticket, nonce: "fresh-form" }, 300, 210)).toBe(true);
    const fresh = { ...ticket, nonce: "fresh-form" };
    expect(claimFormTicket(reader, fresh, 220)).toBe(true);
    expect(claimFormTicket(writer, fresh, 221)).toBe(false);
  } finally {
    state.close();
  }
});

it("shares the bearer and signing key between opens and rotates only the bearer", () => {
  const state = tempState();
  try {
    const first = state.open().db;
    const second = state.open().db;
    const before = httpSecret(first);
    const signingKey = formSigningKey(first);
    expect(httpSecret(second)).toBe(before);
    const rotated = rotateHttpSecret(second);
    expect(rotated).not.toBe(before);
    expect(httpSecret(first)).toBe(rotated);
    expect(formSigningKey(second)).toEqual(signingKey);
    expect(redactLocalProof(`Example: ${rotated}`)).toBe("Example: [redacted]");
  } finally {
    state.close();
  }
});

it.each(["http", "elicitation"] as const)(
  "refuses an invalid persisted %s credential",
  (purpose) => {
    const state = tempState();
    try {
      const { db } = state.open();
      db.prepare("INSERT INTO credentials (purpose, value) VALUES (?, ?)").run(
        purpose,
        "invalid fixture",
      );
      const retrieve = purpose === "http" ? httpSecret : formSigningKey;
      expect(() => retrieve(db)).toThrow("Invalid Ask Human");
    } finally {
      state.close();
    }
  },
);

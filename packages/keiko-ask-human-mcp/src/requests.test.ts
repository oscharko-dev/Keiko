import { createFileServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { ASK_HUMAN_LIMITS } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { expect, it } from "vitest";
import { question, tempState } from "./_support.js";
import { newLocalProof } from "./capabilities.js";
import { createLocalRequests, type LocalRequests } from "./requests.js";

function fixture(): { requests: LocalRequests; close: () => void } {
  const temp = tempState();
  const { db } = temp.open();
  const log = createFileServerLogSink(temp.directory);
  const close = (): void => {
    try {
      log.close?.();
    } finally {
      temp.close();
    }
  };
  const requests = createLocalRequests(
    { db, log, directory: temp.directory, close },
    ASK_HUMAN_LIMITS.defaultRequestsPerRun,
  );
  return { requests, close };
}

it("validates the original question length before reducing standalone transport proofs", async () => {
  const { requests, close } = fixture();
  try {
    const input = {
      ...question,
      question: "x".repeat(478) + newLocalProof(),
    };
    expect(input.question.length).toBeGreaterThan(ASK_HUMAN_LIMITS.questionMaxChars);
    await expect(requests.ask(input)).resolves.toMatchObject({
      status: "refused",
      issues: [{ field: "question", problem: "too-long" }],
    });
    await expect(requests.listOpen()).resolves.toEqual([]);
  } finally {
    close();
  }
});

it("keeps distinct repeat identities after reducing proofs and floors material before provenance", async () => {
  const { requests, close } = fixture();
  try {
    const proof = newLocalProof();
    const first = await requests.ask({ ...question, reference: proof });
    if (first.status !== "pending") throw new Error("Expected an open question.");
    expect(JSON.stringify(await requests.readOpen(first.requestId))).not.toContain(proof);
    await requests.respond(first.requestId, {
      action: "answer",
      text: proof,
      material: [{ text: proof, title: proof }],
    });
    const resume = await requests.status(first.requestId);
    expect(JSON.stringify(resume)).not.toContain(proof);
    expect(resume.result).toMatchObject({
      status: "answered",
      answer: { material: [{ reduced: true }] },
    });
    await expect(requests.ask({ ...question, reference: newLocalProof() })).resolves.toMatchObject({
      status: "pending",
    });
  } finally {
    close();
  }
});

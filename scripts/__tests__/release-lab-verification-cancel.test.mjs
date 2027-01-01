import { describe, expect, it } from "vitest";
import { check, failureCode, failureFacts } from "../testing/release-lab/desktop/proof.mjs";
import { cancelRun } from "../testing/release-lab/verification/installed.mjs";

function pageAnswering(status, json, events = []) {
  return {
    request: { delete: () => Promise.resolve({ status: () => status, json }) },
    // The probe runs in the browser; here its global is the test's own.
    evaluate: (probe, argument) => {
      globalThis.verificationProof = { events };
      try {
        return Promise.resolve(probe(argument));
      } finally {
        delete globalThis.verificationProof;
      }
    },
  };
}

function clock(...times) {
  return () => times.shift();
}

async function reportOf(page) {
  try {
    await cancelRun(page, "run-1", 100, clock(1350, 1363));
  } catch (error) {
    return failureCode(error) + failureFacts(error);
  }
  return "accepted";
}

const notFound = () => Promise.resolve({ error: { code: "RUN_NOT_FOUND" } });
const started = { runId: "run-1", kind: "run-started" };

describe("cancelRun", () => {
  it("names a refusal of a run that still runs", async () => {
    const other = { runId: "run-2", kind: "run-completed" };
    await expect(reportOf(pageAnswering(404, notFound, [started, other]))).resolves.toBe(
      "cancel-refused status=404 code=RUN_NOT_FOUND sentMs=1250 answerMs=13 ended=unseen endedMs=unseen",
    );
  });

  it("names a refusal of a run that had already ended", async () => {
    const ended = { runId: "run-1", kind: "run-failed", at: 1000 };
    await expect(reportOf(pageAnswering(404, notFound, [started, ended]))).resolves.toBe(
      "cancel-refused status=404 code=RUN_NOT_FOUND sentMs=1250 answerMs=13 ended=run-failed endedMs=900",
    );
  });

  it("keeps the report when the answer has no readable body or no code", async () => {
    const broken = () => Promise.reject(new SyntaxError("not json"));
    await expect(reportOf(pageAnswering(502, broken))).resolves.toContain(
      "status=502 code=no-json",
    );
    await expect(reportOf(pageAnswering(500, () => Promise.resolve({})))).resolves.toContain(
      "code=none",
    );
    await expect(
      reportOf(pageAnswering(200, () => Promise.resolve({ ok: false }))),
    ).resolves.toContain("status=200 code=not-ok");
  });

  it("accepts a stop the server confirms", async () => {
    await expect(reportOf(pageAnswering(200, () => Promise.resolve({ ok: true })))).resolves.toBe(
      "accepted",
    );
  });
});

describe("failureFacts", () => {
  it("prints nothing without facts and never a value that is not a plain word", () => {
    const failed = (options) => {
      try {
        check(false, "some-code", options);
      } catch (error) {
        return failureFacts(error);
      }
      return undefined;
    };
    expect(failed()).toBe("");
    expect(failureFacts(new Error("other"))).toBe("");
    expect(failed({ facts: { code: "a b\nC:\\Users" } })).toBe(" code=unreadable");
  });
});

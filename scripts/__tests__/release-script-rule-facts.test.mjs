// The answers a policy measurement prints: a refused start keeps its exit code and its words, and no
// folder of the machine reaches the public log.
import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { answerOf } from "../testing/release-lab/script-rule-facts.mjs";

describe("script-rule-facts.mjs", () => {
  it("keeps the exit code and the words of a refusal and no folder", () => {
    const stderr = Buffer.from("C:\\Users\\Someone\\probe.cmd\r\nThis program is blocked.\r\n");
    const answer = answerOf({ status: 1, signal: null, stdout: Buffer.alloc(0), stderr });
    expect(answer).toEqual({
      ...{ status: 1, signal: null, error: undefined, stdout: "" },
      stderr: "<path>\r\nThis program is blocked.\r\n",
    });
  });

  it("names a start that never happened", () => {
    const error = Object.assign(new Error("spawn C:\\cmd.exe"), { code: "ENOENT" });
    const answer = answerOf({ status: null, signal: null, error, stdout: null, stderr: null });
    expect(answer).toMatchObject({ status: null, error: "ENOENT", stdout: "", stderr: "" });
  });
});

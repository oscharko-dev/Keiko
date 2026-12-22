import process from "node:process";
import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import {
  coldStartSummary,
  firstAnswer,
  judged,
  launchDefect,
  probeDefect,
  readDefect,
  versionDefect,
} from "../testing/release-lab/windows-cold-start.mjs";

const run = (script, more) => firstAnswer(process.execPath, ["-e", script], { enough: 5, ...more });

describe("cold starts", () => {
  it("times the first answer, after the program got its data", async () => {
    const echo = "process.stdin.once('data', (data) => process.stdout.write(data + '!'))";
    const { answeredMs, answer } = await run(echo, { handOver: ([input]) => input.write("KSS1") });
    expect(answer.toString()).toBe("KSS1!");
    expect(answeredMs).toBeGreaterThan(0);
  });

  it("reads the answer from the pipe the protocol names", async () => {
    const script = "require('node:fs').writeSync(4, 'KRS1 and ten more')";
    const { answer } = await run(script, { pipes: 5, answers: 4 });
    expect(answer.toString()).toBe("KRS1 and ten more");
  });

  it("names a program that never answered or never started", async () => {
    expect(await run("process.exit(3)")).toEqual({ failed: "ended with 3" });
    expect(await firstAnswer("/no/such/program", [])).toEqual({ failed: "ENOENT" });
  });

  it("counts only the expected words as an answer", () => {
    const probe = '{"schemaVersion":1,"ownedStdio":"windows-job"}';
    const time = (answer, defect) => judged({ answeredMs: 5, answer: Buffer.from(answer) }, defect);
    expect(time(`${probe}\r\n`, probeDefect)).toEqual({ answeredMs: 5 });
    expect(time("This program was blocked", probeDefect)).toEqual({ failed: "another answer" });
    expect(time("v26.13.1\r\n", versionDefect)).toEqual({ answeredMs: 5 });
    expect(time("Blocked", versionDefect)).toEqual({ failed: "another answer" });
    const header = (magic, word, ...more) =>
      Buffer.concat([Buffer.from(magic), Buffer.from([1, 0, word, 0, 0, 0, 0, 0, ...more])]);
    expect(time(header("KRS1", 1), launchDefect)).toEqual({ answeredMs: 5 });
    expect(time(header("KRS1", 3, 7, 0), launchDefect)).toEqual({ failed: "refused with 7" });
    expect(time("KRS1", launchDefect)).toEqual({ failed: "another answer" });
    expect(time(header("KSS1", 0), readDefect(true))).toEqual({ answeredMs: 5 });
    expect(time(header("KSS1", 4), readDefect(true)).failed).toBe("answered with status 4");
    expect(time(header("KSS1", 0), readDefect(false)).failed).toBe("answered with status 0");
    expect(time(header("KSS1", 4), readDefect(false))).toEqual({ answeredMs: 5 });
    expect(time(header("KSS1", 9), readDefect(false)).failed).toBe("answered with status 9");
    expect(judged({ failed: "UNKNOWN" }, probeDefect)).toEqual({ failed: "UNKNOWN" });
  });

  it("keeps failed starts out of the times and in the count", () => {
    const rows = [{ answeredMs: 10 }, { failed: "UNKNOWN" }, { answeredMs: 30 }];
    expect(coldStartSummary(rows)).toEqual({
      ...{ starts: 3, answered: 2, medianMs: 20, maximumMs: 30, failures: ["UNKNOWN"] },
    });
    expect(coldStartSummary([{ failed: "UNKNOWN" }]).maximumMs).toBeUndefined();
  });
});

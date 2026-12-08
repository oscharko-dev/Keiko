import { describe, expect, it } from "vitest";
import {
  GIT_CI_FAILURE_MAX_BYTES,
  GIT_CI_FAILURE_MAX_ENTRIES,
  appendGitCiAnnotation,
  appendGitCiCheckSummary,
  appendGitCiJob,
  boundGitCiFailureContext,
  createGitCiFailureCollection,
  isGitCiFailureContextResult,
  type GitCiFailureTextPolicy,
} from "./git-ci-failure-context.js";

const policy: GitCiFailureTextPolicy = {
  stripTerminal: (value) => value.replaceAll("\u001b[31m", ""),
  redact: (value) => value.replaceAll("SECRET", "[redacted]"),
};
const source = { kind: "check-run", id: 5 } as const;
const identity = {
  repository: "owner/repo",
  prNumber: 3,
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  sourceCount: 1,
  pages: 2,
  bytes: 100,
};

describe("shared CI failure context assembly", () => {
  it("strips terminal sequences and controls, then redacts before it cuts", () => {
    const collection = createGitCiFailureCollection();
    appendGitCiCheckSummary(
      { title: "\u001b[31mBuild​", summary: "token SECRET\u0007", text: null },
      source,
      policy,
      collection,
    );
    expect(collection.entries).toEqual([
      expect.objectContaining({ title: "Build", text: "token [redacted]" }),
    ]);
  });

  it("keeps only failure annotations and rejects a malformed location", () => {
    const collection = createGitCiFailureCollection();
    const base = { path: "a.ts", startLine: 1, endLine: 2, message: "m", title: "t" };
    appendGitCiAnnotation({ ...base, level: "warning" }, source, policy, collection);
    appendGitCiAnnotation({ ...base, level: "failure" }, source, policy, collection);
    expect(collection.entries).toHaveLength(1);
    expect(() => {
      appendGitCiAnnotation(
        { ...base, level: "failure", startLine: 0 },
        source,
        policy,
        collection,
      );
    }).toThrow(TypeError);
    expect(() => {
      appendGitCiAnnotation({ ...base, level: "other" }, source, policy, collection);
    }).toThrow(TypeError);
  });

  it("reads GitHub's null level as no failure and a null message as empty", () => {
    const collection = createGitCiFailureCollection();
    const base = { path: "a.ts", startLine: 1, endLine: 2, title: "Lint", details: "raw" };
    appendGitCiAnnotation({ ...base, level: null, message: "m" }, source, policy, collection);
    expect(collection.entries).toHaveLength(0);
    appendGitCiAnnotation({ ...base, level: "failure", message: null }, source, policy, collection);
    expect(collection.entries).toEqual([
      expect.objectContaining({ kind: "annotation", title: "Lint", text: "raw" }),
    ]);
    expect(() => {
      appendGitCiAnnotation({ ...base, level: "failure", message: 5 }, source, policy, collection);
    }).toThrow(TypeError);
  });

  it("reads the first hundred steps of a longer job and marks the context incomplete", () => {
    const collection = createGitCiFailureCollection();
    const steps = Array.from({ length: 101 }, (_, index) => ({
      number: index + 1,
      name: "step " + String(index + 1),
      status: "completed",
      conclusion: index === 100 || index === 99 ? "failure" : "success",
    }));
    const job = { id: 9, name: "build", status: "completed", conclusion: "failure", steps };
    appendGitCiJob(job, { kind: "workflow-run", id: 4 }, policy, collection);
    expect(collection.entries.map((entry) => entry.text)).toEqual([
      "Required workflow job failed.",
      "step 100",
    ]);
    expect(collection.truncated).toBe(true);
  });

  it("lists a failed job and its failed steps only", () => {
    const collection = createGitCiFailureCollection();
    const job = {
      id: 9,
      name: "build",
      status: "completed",
      conclusion: "failure",
      steps: [
        { number: 1, name: "ok", status: "completed", conclusion: "success" },
        { number: 2, name: "boom", status: "completed", conclusion: "failure" },
      ],
    };
    appendGitCiJob(job, { kind: "workflow-run", id: 4 }, policy, collection);
    expect(collection.entries.map((entry) => entry.kind)).toEqual(["job", "step"]);
    expect(() => {
      appendGitCiJob({ ...job, steps: [job.steps[0], job.steps[0]] }, source, policy, collection);
    }).toThrow(TypeError);
  });

  it("caps entries and marks the context incomplete", () => {
    const collection = createGitCiFailureCollection();
    for (let id = 1; id <= GIT_CI_FAILURE_MAX_ENTRIES + 3; id += 1)
      appendGitCiCheckSummary({ title: "t" + String(id) }, source, policy, collection);
    const context = boundGitCiFailureContext(identity, collection);
    expect(context.entries).toHaveLength(GIT_CI_FAILURE_MAX_ENTRIES);
    expect(context.completeness.complete).toBe(false);
    expect(isGitCiFailureContextResult({ status: "observed", context })).toBe(true);
  });

  it("drops trailing entries until the serialized context fits its byte bound", () => {
    const collection = createGitCiFailureCollection();
    for (let id = 1; id <= 12; id += 1)
      appendGitCiCheckSummary(
        { title: "t", summary: "x".repeat(2000) },
        source,
        policy,
        collection,
      );
    const context = boundGitCiFailureContext(identity, collection);
    expect(JSON.stringify(context).length).toBeLessThanOrEqual(GIT_CI_FAILURE_MAX_BYTES);
    expect(context.entries.length).toBeLessThan(12);
    expect(context.completeness.complete).toBe(false);
  });
});

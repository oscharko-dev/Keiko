import { describe, expect, it } from "vitest";
import {
  GIT_CI_FAILURE_LOG_EXCERPT_BYTES,
  GIT_CI_FAILURE_MAX_BYTES,
  GIT_CI_FAILURE_MAX_ENTRIES,
  appendGitCiAnnotation,
  appendGitCiCheckSummary,
  appendGitCiJob,
  appendGitCiLog,
  gitCiTailText,
  boundGitCiFailureContext,
  createGitCiFailureCollection,
  isGitCiFailureContextResult,
  type GitCiFailureTextPolicy,
} from "./git-ci-failure-context.js";

const utf8Bytes = (text: string): number => new TextEncoder().encode(text).byteLength;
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

  it("keeps a failed job's log excerpt cleaned and redacted, and its end when it is too long", () => {
    const collection = createGitCiFailureCollection();
    const run = { kind: "workflow-run", id: 4 } as const;
    appendGitCiLog(
      "\u001b[31mnpm ERR! SECRET\u0007\nexit 1",
      { id: 9, name: "build" },
      run,
      policy,
      collection,
    );
    expect(collection.entries).toEqual([
      {
        kind: "log",
        sourceKind: "workflow-run",
        sourceId: 4,
        jobId: 9,
        title: "build",
        text: "npm ERR! [redacted]\nexit 1",
      },
    ]);
    expect(collection.truncated).toBe(false);
    const long = `${"ä".repeat(GIT_CI_FAILURE_LOG_EXCERPT_BYTES)}\nError: the last line`;
    appendGitCiLog(long, { id: 9, name: "build" }, run, policy, collection);
    const kept = collection.entries[1]?.text ?? "";
    expect(new TextEncoder().encode(kept).byteLength).toBeLessThanOrEqual(
      GIT_CI_FAILURE_LOG_EXCERPT_BYTES,
    );
    expect(kept.startsWith("…")).toBe(true);
    expect(kept.endsWith("Error: the last line")).toBe(true);
    // Keeping an excerpt's end is its design: a cut excerpt leaves the context complete.
    expect(collection.truncated).toBe(false);
    const context = boundGitCiFailureContext({ ...identity, sourceCount: 1 }, collection);
    expect(isGitCiFailureContextResult({ status: "observed", context })).toBe(true);
  });

  it("keeps the end of a text within its byte bound and whole characters", () => {
    expect(gitCiTailText("short", 5)).toBe("short");
    expect(gitCiTailText("abcdef", 5)).toBe("…ef");
    expect(gitCiTailText("abcdef", 3)).toBe("…");
    expect(gitCiTailText("abcdef", 2)).toBe("");
    expect(gitCiTailText("abcdef", 0)).toBe("");
    // "€" takes three bytes: a bound inside it keeps it out rather than splitting it.
    expect(gitCiTailText("x€€", 7)).toBe("x€€");
    expect(gitCiTailText("x€€", 6)).toBe("…€");
    expect(gitCiTailText("x€€", 5)).toBe("…");
    expect(gitCiTailText("x😀", 4)).toBe("…");
  });

  it("refuses a log excerpt without a workflow run and job, and a log entry shaped like an annotation", () => {
    const collection = createGitCiFailureCollection();
    expect(() => {
      appendGitCiLog("x", { id: 9, name: "build" }, source, policy, collection);
    }).toThrow(TypeError);
    expect(() => {
      appendGitCiLog(
        "x",
        { id: 0, name: "build" },
        { kind: "workflow-run", id: 4 },
        policy,
        collection,
      );
    }).toThrow(TypeError);
    const hostile = {
      kind: "log",
      sourceKind: "check-run",
      sourceId: 5,
      title: "t",
      text: "x",
      path: "a.ts",
      startLine: 1,
      endLine: 1,
    };
    const context = { ...boundGitCiFailureContext(identity, collection), entries: [hostile] };
    expect(
      isGitCiFailureContextResult({
        status: "observed",
        context: { ...context, completeness: { ...context.completeness, entries: 1 } },
      }),
    ).toBe(false);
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

  /** A failed job of run 4 with one failed step, then its log excerpt. */
  function appendFailedJob(collection: ReturnType<typeof createGitCiFailureCollection>): void {
    const run = { kind: "workflow-run", id: 4 } as const;
    const step = { number: 1, name: "test", status: "completed", conclusion: "failure" };
    const job = { id: 9, name: "build", status: "completed", conclusion: "failure" };
    appendGitCiJob({ ...job, steps: [step] }, run, policy, collection);
    appendGitCiLog("Error: the last line", { id: 9, name: "build" }, run, policy, collection);
  }

  function annotation(message: string): Record<string, unknown> {
    return { path: "src/a.ts", startLine: 1, endLine: 1, level: "failure", message };
  }

  it.each([
    ["many short annotations", 40, "x"],
    ["a few long annotations", 8, "y".repeat(2_000)],
  ])("keeps the job, step and log rows after %s", (_case, count, message) => {
    const collection = createGitCiFailureCollection();
    for (let index = 0; index < count; index += 1)
      appendGitCiAnnotation(annotation(message), source, policy, collection);
    appendFailedJob(collection);
    // Two sources: the check run holding the annotations and the workflow run of the job.
    const context = boundGitCiFailureContext({ ...identity, sourceCount: 2 }, collection);
    const kinds = context.entries.map((entry) => entry.kind);
    expect(kinds).toEqual(expect.arrayContaining(["job", "step", "log"]));
    expect(context.entries.find((entry) => entry.kind === "job")).toMatchObject({
      sourceId: 4,
      jobId: 9,
    });
    expect(kinds.filter((kind) => kind === "annotation").length).toBeLessThan(count);
    expect(utf8Bytes(JSON.stringify(context))).toBeLessThanOrEqual(GIT_CI_FAILURE_MAX_BYTES);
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

describe("the failure context's repository slug", () => {
  // #4659 review: an Enterprise Managed Users owner such as `jdoe_acme` passes the Pod scope and
  // must pass here; the narrower issue-reference rule made the explanation always unavailable.
  const observed = (repository: string): boolean => {
    const collection = createGitCiFailureCollection();
    const context = boundGitCiFailureContext({ ...identity, repository }, collection);
    return isGitCiFailureContextResult({ status: "observed", context });
  };

  it("admits an owner with an underscore and refuses a malformed slug", () => {
    expect(observed("jdoe_acme/repo")).toBe(true);
    expect(observed("owner/repo")).toBe(true);
    for (const bad of ["owner", "a/b/c", "_owner/repo", "owner/..", "owner/repo.git", "o wner/r"])
      expect(observed(bad)).toBe(false);
  });
});

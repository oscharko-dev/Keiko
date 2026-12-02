import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { GitHubConnectionStorageError } from "@oscharko-dev/keiko-connectors";
import {
  createGitHubReadProvider,
  createGitHubRepositoryListTool,
  createGitHubRepositoryScope,
  type GitHubHttpReadResult,
  type GitHubReadBinding,
  type GitHubReadProviderOptions,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpTool,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../../tests/support/activity-log-proof.js";
import { createFileServerLogSink } from "../observability/index.js";
import { recordGitHubRead } from "./readActivity.js";

const REPOSITORY = { id: 8, owner: "fixture", name: "private-alpha" };
const CORRELATION = "github-read-refusal-proof";
const DETAIL = "synthetic sensitive upstream detail";
const binding: GitHubReadBinding = {
  endpoints: {
    webUrl: "https://github.com",
    restUrl: "https://api.github.com",
    graphqlUrl: "https://api.github.com/graphql",
    deployment: "github-com",
  },
  scope: createGitHubRepositoryScope([REPOSITORY], REPOSITORY.id, 1),
  accountId: 7,
};

const CASES = [
  ["invalid-arguments", { number: "7" }],
  ["repository-outside-scope", { number: 7, repository: "fixture/private-other" }],
  ["connector-scope-missing", { number: 7 }],
  ["primary-rate-limit", { number: 7 }],
  ["aborted", { number: 7 }],
  ["internal", { number: 7 }],
  ["transport", { number: 7 }],
] as const;
type Reason = (typeof CASES)[number][0];
const THROWN_REASONS = new Set<Reason>(["aborted", "internal", "transport"]);
const DISPATCHED_REASONS = new Set<Reason>(["aborted", "primary-rate-limit", "transport"]);

function request(reason: Reason, controller: AbortController): Promise<GitHubHttpReadResult> {
  if (reason === "aborted") {
    controller.abort(new Error(DETAIL));
    controller.signal.throwIfAborted();
  }
  if (reason === "transport") return Promise.reject(new Error(DETAIL));
  return Promise.resolve({
    kind: "response",
    status: 403,
    headers: new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "100" }),
    body: { message: DETAIL },
  });
}

describe("registered GitHub read diagnostics", () => {
  it.each(CASES)("records one correlated body-free %s refusal", async (reason, args) => {
    const events: ServerLogEvent[] = [];
    const log = {
      write: (event: ServerLogEvent): void => {
        events.push(event);
      },
    };
    const controller = new AbortController();
    const invocation: ManagedMcpInvocationContext = {
      correlationId: CORRELATION,
      invocationId: CORRELATION,
      signal: controller.signal,
      beforeEffect: () => true,
    };
    const upstream = vi.fn(() => request(reason, controller));
    const provider = createGitHubReadProvider({
      binding: () => {
        if (reason === "internal") throw new Error(DETAIL);
        return reason === "connector-scope-missing" ? undefined : binding;
      },
      maxTextBytes: () => 2048,
      request: upstream,
      activity: {
        recordRead: (correlationId, operation, observation): void => {
          recordGitHubRead(log, correlationId, operation, observation);
        },
      },
    });
    const read = provider.tools().find(({ name }) => name === "github.pull-request");
    if (read === undefined) throw new Error("Missing GitHub read");
    const result = read.execute(args, invocation);
    if (THROWN_REASONS.has(reason)) await expect(result).rejects.toThrow(DETAIL);
    else await expect(result).resolves.toMatchObject({ isError: true, data: { reason } });
    expect(upstream).toHaveBeenCalledTimes(DISPATCHED_REASONS.has(reason) ? 1 : 0);
    const [event] = events;
    expect(events).toHaveLength(1);
    if (event === undefined) throw new Error("Missing GitHub read Activity Log event");
    const line = formatActivityLogProofLine(event);
    expect(event.op).toBe("github.operation.read");
    expect(expectActivityLogProof("github.operation.read.body-free", line)).toMatchObject({
      correlationId: CORRELATION,
      operation: "github.pull-request",
      outcome: "refused",
      reason,
    });
    expect(line).not.toContain(DETAIL);
    expect(line).not.toContain("private-alpha");
    expect(line).not.toContain("private-other");
  });
});

const REPAIR_CASES = [
  ["connection-changed", "request"],
  ["authorization-changed", "before-effect"],
  ["storage-unavailable", "request"],
  ["storage-unavailable", "before-effect"],
  ["transport", "request"],
] as const;
type RepairReason = (typeof REPAIR_CASES)[number][0];
type Surface = "github.pull-request" | "github.repositories";

function readTool(
  surface: Surface,
  upstream: () => Promise<GitHubHttpReadResult>,
  activity: GitHubReadProviderOptions<ManagedMcpInvocationContext>["activity"],
): ManagedMcpTool<ManagedMcpInvocationContext> {
  if (surface === "github.repositories")
    return createGitHubRepositoryListTool({ request: upstream, activity });
  const tool = createGitHubReadProvider({
    binding: () => binding,
    maxTextBytes: () => 2048,
    request: upstream,
    activity,
  })
    .tools()
    .find(({ name }) => name === surface);
  if (tool === undefined) throw new Error("Missing GitHub read tool");
  return tool;
}

function upstreamRead(reason: RepairReason, error: Error): Promise<GitHubHttpReadResult> {
  return reason === "connection-changed"
    ? Promise.resolve({ kind: "stale-connection" })
    : Promise.reject(error);
}

function expectReadFailure(root: string, operation: Surface, reason: RepairReason): void {
  const [line, ...extra] = persistedActivityLogLines(
    readPersistedActivityLog(root),
    "github.operation.read",
  );
  expect(extra).toEqual([]);
  if (line === undefined) throw new Error("Missing persisted GitHub read refusal");
  expect(expectActivityLogProof("github.operation.read.body-free", line)).toMatchObject({
    correlationId: CORRELATION,
    operation,
    outcome: "refused",
    reason,
  });
  expect(line).not.toContain(DETAIL);
  expect(line).not.toContain(REPOSITORY.name);
}

describe.each(["github.pull-request", "github.repositories"] as const)(
  "persisted GitHub diagnostics for %s",
  (operation) => {
    it.for(REPAIR_CASES)(
      "records %s at the %s boundary",
      async ([reason, stage], { onTestFinished }) => {
        const stateDir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-github-read-proof-"));
        const log = createFileServerLogSink(stateDir);
        onTestFinished(() => {
          log.close?.();
          rmSync(stateDir, { recursive: true, force: true });
        });
        const fault =
          reason === "storage-unavailable"
            ? new GitHubConnectionStorageError("read", "permission-denied", new Error(DETAIL))
            : new Error(DETAIL);
        const upstream = vi.fn(() => upstreamRead(reason, fault));
        const read = readTool(operation, upstream, {
          recordRead: (id, name, observation) => {
            recordGitHubRead(log, id, name, observation);
          },
        });
        const result = read.execute(
          operation === "github.repositories" ? { page: 1 } : { number: 7 },
          {
            signal: new AbortController().signal,
            invocationId: CORRELATION,
            correlationId: CORRELATION,
            beforeEffect: () => {
              if (reason === "storage-unavailable" && stage === "before-effect") throw fault;
              return reason !== "authorization-changed";
            },
          },
        );
        if (reason === "storage-unavailable" || reason === "transport")
          await expect(result).rejects.toBe(fault);
        else await expect(result).resolves.toMatchObject({ isError: true, data: { reason } });
        expect(upstream).toHaveBeenCalledTimes(stage === "request" ? 1 : 0);
        log.flush?.();
        expectReadFailure(stateDir, operation, reason);
      },
    );
  },
);

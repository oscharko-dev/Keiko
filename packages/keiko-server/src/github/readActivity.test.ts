import { describe, expect, it, vi } from "vitest";
import {
  createGitHubReadProvider,
  createGitHubRepositoryScope,
  type GitHubHttpReadResult,
  type GitHubReadBinding,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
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

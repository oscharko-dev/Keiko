import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  createGitHubRepositoryScope,
  gitHubReviewRefusalMessage,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { ChatToolAuthorityEnvelope } from "@oscharko-dev/keiko-contracts";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { gitHubNativeReviewDigest } from "../github/reviewApprovalDigest.js";
import type { GitHubConnectionRuntime } from "../github/wiring.js";
import { buildUiStoreOverDatabase, runMigrations } from "../store/index.js";
import { createCodingRuntimeSnapshotStore } from "./codingRuntimeSnapshotStore.js";
import {
  createCodingGitHubReviews,
  type CodingGitHubNativeWrite,
  type CodingGitHubReviewProof,
} from "./codingGitHubReviews.js";

const RUN = "review-qualification-run";
const SUBMIT = "github.submit-review";
const REPLY = "github.reply-to-review-comment";
const ACTOR = "a".repeat(64);
const AUTHORITY = "b".repeat(64);
const HEAD = "c".repeat(40);
const REPOSITORY = { id: 8, owner: "synthetic", name: "source" };
const binding = {
  podId: "9d961312-cc17-4044-82db-8665f7c59f22",
  podGeneration: 1,
  connectionId: "github:713680ba-349d-48d3-9140-6a6e4313bd12",
  connectionGeneration: 1,
};
const scoped = {
  accountId: 7,
  scope: createGitHubRepositoryScope([REPOSITORY], REPOSITORY.id, 1),
  endpoints: {
    webUrl: "https://github.com",
    restUrl: "https://api.github.com",
    graphqlUrl: "https://api.github.com/graphql",
    deployment: "github-com",
  },
} as const;

type Mode = ChatToolAuthorityEnvelope["effectiveMode"];

function nativeStore(
  registerCleanup: (callback: () => void) => void,
  requestedMode: Mode,
): {
  readonly store: ReturnType<typeof buildUiStoreOverDatabase>;
  readonly snapshots: ReturnType<typeof createCodingRuntimeSnapshotStore>;
  readonly replaceTurn: () => void;
} {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  runMigrations(db);
  const store = buildUiStoreOverDatabase(db);
  registerCleanup(() => {
    store.close();
  });
  const now = new Date(1_000).toISOString();
  const snapshots = createCodingRuntimeSnapshotStore(db);
  snapshots.create({
    schemaVersion: "1",
    runId: RUN,
    state: "running",
    revision: 1,
    requestedMode,
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    createdAt: now,
    updatedAt: now,
    taskDigest: AUTHORITY,
    workspaceDigest: AUTHORITY,
    operatorDigest: ACTOR,
    authorityDigest: "d".repeat(64),
    bindingDigest: AUTHORITY,
    provenanceDigest: AUTHORITY,
    patchByteCount: 0,
    modelRequestCount: 0,
  });
  const history = store.codingHistory;
  if (history === undefined) throw new Error("Missing Coding history");
  history.begin({
    projectPath: process.cwd(),
    title: "Synthetic review",
    modelId: "synthetic",
    workspaceId: "workspace-one",
    taskId: "task-one",
    branch: "main",
    operatorDigest: ACTOR,
    runId: RUN,
    intent: "Inspect the pull request",
  });
  history.bindNativeTurn(RUN, "msg_user_one", "Inspect the pull request");
  return {
    store,
    snapshots,
    replaceTurn: (): void => {
      history.bindNativeTurn(RUN, "msg_user_two", "Read a different request");
    },
  };
}

function response(
  body: unknown,
  status = 200,
): Awaited<ReturnType<GitHubConnectionRuntime["request"]>> {
  return { kind: "response", status, headers: new Headers(), body };
}

interface TransportState {
  callback?: () => void;
  baseRef?: string;
  head?: string;
  /** What GitHub's comparison answers, when a test needs another answer than two moved commits. */
  compare?: Record<string, unknown>;
  /** A review thread GitHub returns for the repository's pull request #7. */
  thread?: Record<string, unknown>;
}

function threadReply(
  state: TransportState,
  query: { readonly kind: string; readonly path?: string },
): Awaited<ReturnType<GitHubConnectionRuntime["request"]>> | undefined {
  if (state.thread === undefined) return undefined;
  if (query.kind === "rest" && query.path === `/repositories/${String(REPOSITORY.id)}`)
    return response({ id: REPOSITORY.id, node_id: "R_source", full_name: "synthetic/source" });
  if (query.kind !== "review-threads") return undefined;
  const reviewThreads = { pageInfo: { hasNextPage: false }, nodes: [state.thread] };
  return response({
    data: { node: { databaseId: REPOSITORY.id, pullRequest: { reviewThreads } } },
  });
}

function transportFixture(): {
  readonly transport: GitHubConnectionRuntime;
  readonly write: ReturnType<typeof vi.fn<NonNullable<GitHubConnectionRuntime["write"]>>>;
  readonly beforeReviews: TransportState;
  readonly activityLog: ReturnType<typeof createBufferedServerLogSink>;
} {
  const beforeReviews: TransportState = {};
  const activityLog = createBufferedServerLogSink();
  const write = vi.fn<NonNullable<GitHubConnectionRuntime["write"]>>(() =>
    Promise.resolve(
      response({ message: "Forbidden", documentation_url: "https://docs.github.com/rest" }, 403),
    ),
  );
  const transport: GitHubConnectionRuntime = {
    reserveSearch: () => undefined,
    activityLog,
    custody: {
      list: () => [],
      save: vi.fn(),
      saveReplacement: vi.fn(),
      verify: vi.fn(),
      remove: vi.fn(),
    },
    withPodWriteLease: (operation) => operation(),
    retireWithinPodWriteLease: () => false,
    promoteWithinPodWriteLease: () => false,
    read: () => undefined,
    write,
    request: (_identity, query) => {
      const thread = threadReply(beforeReviews, query);
      if (thread !== undefined) return Promise.resolve(thread);
      if (query.kind === "rest" && query.path.endsWith("/reviews")) {
        beforeReviews.callback?.();
        return Promise.resolve(response([]));
      }
      if (query.kind === "rest" && query.path.includes("/compare/"))
        return Promise.resolve(
          response(
            beforeReviews.compare ?? {
              total_commits: 2,
              behind_by: 0,
              files: [{ filename: "src/moved.ts" }],
            },
          ),
        );
      return Promise.resolve(
        response({
          number: 7,
          state: "open",
          head: { sha: beforeReviews.head ?? HEAD },
          base: { sha: "d".repeat(40), ref: beforeReviews.baseRef ?? "main" },
          user: { id: 5 },
          changed_files: 0,
          additions: 0,
          deletions: 0,
        }),
      );
    },
  };
  return { transport, write, beforeReviews, activityLog };
}

type Owner = ReturnType<typeof createCodingGitHubReviews>;

function fixture(
  registerCleanup: (callback: () => void) => void,
  mode: Mode = "governed-assist",
): {
  readonly owner: Owner;
  readonly context: ManagedMcpInvocationContext;
  readonly write: ReturnType<typeof transportFixture>["write"];
  readonly beforeReviews: ReturnType<typeof transportFixture>["beforeReviews"];
  readonly activityLog: ReturnType<typeof transportFixture>["activityLog"];
  readonly revoke: () => void;
  readonly abort: () => void;
  readonly replaceTurn: () => void;
} {
  const { store, snapshots, replaceTurn } = nativeStore(registerCleanup, mode);
  const { transport, write, beforeReviews, activityLog } = transportFixture();
  const controller = new AbortController();
  let mayWrite = true;
  const owner = createCodingGitHubReviews({
    store,
    snapshots,
    transport,
    binding,
    current: () => scoped,
    authority: {
      runId: RUN,
      signal: controller.signal,
      currentScopes: () =>
        mayWrite ? ["source-control.read", "source-control.write"] : ["source-control.read"],
      currentInputAuthority: () => ({
        taskId: "task-one",
        principalDigest: ACTOR,
        authority: { runId: RUN, envelopeDigest: AUTHORITY },
        expiresAt: Date.now() + 3_600_000,
      }),
    },
  });
  const context: ManagedMcpInvocationContext = {
    invocationId: "review-invocation",
    correlationId: RUN,
    signal: controller.signal,
    beforeEffect: () => true,
  };
  return {
    owner,
    context,
    write,
    beforeReviews,
    activityLog,
    replaceTurn,
    abort: (): void => {
      controller.abort();
    },
    revoke: (): void => {
      mayWrite = false;
    },
  };
}

async function preview(
  f: ReturnType<typeof fixture>,
): Promise<CodingGitHubNativeWrite & { readonly proof: CodingGitHubReviewProof }> {
  const body = "A synthetic review";
  const draft = f.owner.session(f.context).stage(
    {
      repository: REPOSITORY,
      number: 7,
      body,
      head: HEAD,
      base: { sha: "d".repeat(40), ref: "main" },
      digest: "e".repeat(64),
      comments: [],
      accountId: scoped.accountId,
      pullUrl: "https://github.com/synthetic/source/pull/7",
      instance: scoped.endpoints.restUrl,
    },
    {
      body,
      comments: [],
      factBlock: "Synthetic facts",
      findings: [],
      omittedRisks: 0,
      provenance: "",
      omitted: {
        untemplatedSections: 0,
        templatedDetails: 0,
        unknownSections: 0,
        duplicateSections: 0,
      },
    },
  );
  if (draft === undefined) throw new Error("Missing draft");
  const args = { draftId: draft.id, digest: draft.digest, event: "COMMENT" };
  const shown = await f.owner.preview(SUBMIT, args);
  if ("reason" in shown) throw new Error(shown.reason);
  return {
    toolName: SUBMIT,
    args,
    sessionId: "ses_one",
    messageId: "msg_assistant_one",
    callId: "call_one",
    proof: { digest: gitHubNativeReviewDigest(shown.confirmation), turnRef: shown.turnRef },
  };
}

it("binds a one-use workbench grant to the reviewed draft and the approved native call", async ({
  onTestFinished,
}) => {
  const f = fixture(onTestFinished);
  const request = await preview(f);
  expect(f.owner.consume(SUBMIT, request.args, request)).toBeUndefined();
  expect(f.owner.authorize({ ...request, proof: { ...request.proof, digest: AUTHORITY } })).toBe(
    false,
  );
  expect(f.owner.authorize(request)).toBe(true);
  expect(f.owner.consume(SUBMIT, { ...request.args, event: "APPROVE" }, request)).toBeUndefined();
  expect(f.owner.authorize({ ...request, messageId: "msg_assistant_two" })).toBe(false);
  expect(f.owner.authorize({ ...request, callId: "call_two" })).toBe(false);
  expect(
    f.owner.consume(SUBMIT, request.args, { ...request, sessionId: "ses_two" }),
  ).toBeUndefined();
  expect(
    f.owner.consume(SUBMIT, request.args, { ...request, messageId: "msg_two" }),
  ).toBeUndefined();
  expect(f.owner.consume(SUBMIT, request.args, { ...request, callId: "call_two" })).toBeUndefined();
  expect(f.owner.authorize(request)).toBe(true);
  expect(f.owner.consume(SUBMIT, request.args, request)?.consumer.callId).toBe("call_one");
  expect(f.owner.consume(SUBMIT, request.args, request)).toBeUndefined();
  expect(f.owner.authorize({ ...request, toolName: REPLY, args: { comment: 44 } })).toBe(false);
  expect(f.write).not.toHaveBeenCalled();
});

it("does not accept a confirmation after the reviewed user turn changes", async ({
  onTestFinished,
}) => {
  const f = fixture(onTestFinished);
  const request = await preview(f);
  expect(f.owner.authorize(request)).toBe(true);
  f.replaceTurn();
  expect(f.owner.authorize(request)).toBe(false);
  expect(f.owner.consume(SUBMIT, request.args, request)).toBeUndefined();
  expect(f.write).not.toHaveBeenCalled();
});

it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
  "writes in Workbench mode %s only after the exact grant is consumed",
  async (mode) => {
    const f = fixture(onTestFinished, mode);
    const request = await preview(f);
    const { draftId, digest } = request.args;
    if (typeof draftId !== "string" || typeof digest !== "string") throw new Error("Missing draft");
    await expect(
      f.owner.session(f.context).submit(draftId, digest, "COMMENT", ""),
    ).resolves.toMatchObject({
      outcome: "refused",
    });
    expect(f.write).not.toHaveBeenCalled();
    expect(f.owner.authorize(request)).toBe(true);
    expect(f.write).not.toHaveBeenCalled();
    const githubWrite = f.owner.consume(SUBMIT, request.args, request);
    if (githubWrite === undefined) throw new Error("Missing grant after approval");
    await expect(
      f.owner.session({ ...f.context, githubWrite }).submit(draftId, digest, "COMMENT", ""),
    ).resolves.toMatchObject({
      outcome: "refused",
      reason: "access-forbidden",
    });
    await expect(f.owner.preview(SUBMIT, request.args)).resolves.toEqual({
      reason: "review-rejected",
    });
    expect(f.write).toHaveBeenCalledTimes(1);
  },
);

it("keeps the commits and files that arrived when the head moved before the card", async ({
  onTestFinished,
}) => {
  const f = fixture(onTestFinished);
  const request = await preview(f);
  f.beforeReviews.head = "f".repeat(40);
  const headDelta = { commits: 2, files: 1, filesAtLeast: false, rewritten: false } as const;
  await expect(f.owner.preview(SUBMIT, request.args)).resolves.toEqual({
    reason: "pull-request-changed",
    headDelta,
  });
  expect(gitHubReviewRefusalMessage("pull-request-changed", headDelta)).toMatch(
    /Since the staged revision: 2 commits and 1 file changed\.$/u,
  );
  expect(f.write).not.toHaveBeenCalled();
});

it("keeps rewritten history, with no count, when the head moved before the card", async ({
  onTestFinished,
}) => {
  const f = fixture(onTestFinished);
  const request = await preview(f);
  f.beforeReviews.head = "f".repeat(40);
  // GitHub's comparison from the reviewed commit to an ancestor: 0 commits, 0 files, behind by 5.
  f.beforeReviews.compare = { total_commits: 0, behind_by: 5, files: [] };
  const headDelta = { rewritten: true, behindBy: 5 } as const;
  await expect(f.owner.preview(SUBMIT, request.args)).resolves.toEqual({
    reason: "pull-request-changed",
    headDelta,
  });
  expect(gitHubReviewRefusalMessage("pull-request-changed", headDelta)).toMatch(
    /history was rewritten.*5 commits.*no count of changes is given\.$/iu,
  );
  expect(f.write).not.toHaveBeenCalled();
});

it("expires an unclaimed approval before the longer task authority ends", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const f = fixture(onTestFinished);
  const request = await preview(f);
  expect(f.owner.authorize(request)).toBe(true);
  vi.setSystemTime(Date.now() + 301_000);
  expect(f.owner.consume(SUBMIT, request.args, request)).toBeUndefined();
  expect(f.write).not.toHaveBeenCalled();
});

it("refuses an approved Workbench review after a retarget with the same commits", async ({
  onTestFinished,
}) => {
  const f = fixture(onTestFinished);
  const request = await preview(f);
  expect(f.owner.authorize(request)).toBe(true);
  const githubWrite = f.owner.consume(SUBMIT, request.args, request);
  if (githubWrite === undefined) throw new Error("Missing grant after approval");
  const { draftId, digest } = request.args;
  if (typeof draftId !== "string" || typeof digest !== "string") throw new Error("Missing draft");
  f.beforeReviews.baseRef = "release";
  await expect(
    f.owner.session({ ...f.context, githubWrite }).submit(draftId, digest, "COMMENT", ""),
  ).resolves.toMatchObject({ outcome: "refused", reason: "pull-request-changed" });
  expect(f.write).not.toHaveBeenCalled();
});

it.each(["replaceTurn", "revoke", "abort"] as const)(
  "stops an approved write when preflight encounters %s",
  async (change) => {
    const f = fixture(onTestFinished);
    const request = await preview(f);
    expect(f.owner.authorize(request)).toBe(true);
    const githubWrite = f.owner.consume(SUBMIT, request.args, request);
    if (githubWrite === undefined) throw new Error("Missing grant after approval");
    f.beforeReviews.callback = f[change];
    const { draftId, digest } = request.args;
    if (typeof draftId !== "string" || typeof digest !== "string") throw new Error("Missing draft");
    const result = await f.owner
      .session({ ...f.context, githubWrite })
      .submit(draftId, digest, "COMMENT", "");
    expect(result).toMatchObject({ outcome: "refused" });
    expect(f.write).not.toHaveBeenCalled();
  },
);

// #4659: the approval names the thread as GitHub shows it, so the person can recognise it.
it("reads the thread's file, line, author and opening comment for the approval", async () => {
  const f = fixture(onTestFinished);
  const args = { number: 7, threadId: "PRRT_fixture", repository: "synthetic/source" };
  const signal = new AbortController().signal;
  // A thread GitHub does not return is named as such, not as an opaque failure.
  await expect(f.owner.describeThread(args, signal)).resolves.toEqual({
    reason: "github-response-unavailable",
  });
  f.beforeReviews.thread = {
    id: "PRRT_fixture",
    isResolved: false,
    path: "src/moved.ts",
    line: 4,
    comments: {
      totalCount: 2,
      nodes: [{ body: "Rename this.", author: { login: "fixture-reviewer" } }],
    },
  };
  await expect(f.owner.describeThread(args, signal)).resolves.toEqual({
    path: "src/moved.ts",
    line: 4,
    author: "fixture-reviewer",
    excerpt: "Rename this.",
  });
  await expect(
    f.owner.describeThread({ ...args, repository: "other/outside" }, signal),
  ).resolves.toBeUndefined();
  await expect(
    f.owner.describeThread({ ...args, threadId: "PRRT_other" }, signal),
  ).resolves.toEqual({ reason: "invalid-arguments" });
  expect(f.write).not.toHaveBeenCalled();
});

it("carries the closed reason of a failed thread read to the model and the Activity Log", async () => {
  const f = fixture(onTestFinished);
  const args = { number: 7, threadId: "PRRT_fixture", repository: "synthetic/source" };
  f.beforeReviews.thread = { id: "PRRT_other", isResolved: false, path: "a.ts", comments: {} };
  const described = await f.owner.describeThread(args, new AbortController().signal);
  expect(described).toEqual({ reason: "invalid-arguments" });
  const refused = f.activityLog.events.filter((event) => event.op === "github.review.workflow");
  expect(refused.at(-1)).toMatchObject({
    op: "github.review.workflow",
    extra: { phase: "confirm", outcome: "refused", reason: "invalid-arguments" },
  });
});

it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
  "requires the exact reviewed repository and thread before resolving feedback in %s",
  (mode) => {
    const f = fixture(onTestFinished, mode);
    const args = { number: 7, threadId: "PRRT_fixture", repository: "synthetic/source" };
    const owner = f.owner;
    const target = owner.previewThread(args);
    expect(target?.resources).toEqual([
      "github.resolve-thread",
      "synthetic/source#7",
      "PRRT_fixture",
    ]);
    // The Workbench card names the same target as facts, never by parsing the resources (#4612).
    expect(target?.thread).toEqual({
      repository: "synthetic/source",
      number: 7,
      threadId: "PRRT_fixture",
    });
    expect(owner.previewThread({ ...args, repository: "other/outside" })).toBeUndefined();
    const call = {
      sessionId: "session_one",
      messageId: "msg_assistant_one",
      callId: "call_one",
      toolName: "github.resolve-thread",
      args,
    };
    expect(owner.authorize(call)).toBe(false);
    if (!target) throw new Error("Missing GitHub target preview");
    expect(
      owner.authorize({ ...call, args: { ...args, threadId: "different" }, proof: target.proof }),
    ).toBe(false);
    expect(owner.authorize({ ...call, proof: target.proof })).toBe(true);
    expect(owner.consume(call.toolName, args, call)).toBeDefined();
    expect(owner.consume(call.toolName, args, call)).toBeUndefined();
    expect(f.write).not.toHaveBeenCalled();
  },
);

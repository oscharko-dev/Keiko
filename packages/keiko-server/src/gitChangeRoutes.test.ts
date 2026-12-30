// Issue #3400 (epic #3384) — gitChangeRoutes.ts connect/refresh route tests.
//
// Strategy: a fake bounded git process runner scripts every membership/head-state check (no real
// `git` invocation needed for THOSE checks), a fake GitChangeSnapshotService scripts the immutable
// snapshot capture, and a REAL in-memory relationship store (backed by real migrations, mirroring
// relationship-handlers.test.ts's own fixture) proves the relationship engine is genuinely
// exercised — not merely mocked. The chat store is the real in-memory UiStore.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitChangeSnapshotCaptureInput } from "./gitChangeSnapshotService.js";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import type {
  GitProcessOptions,
  GitProcessResult,
  GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import type {
  GitChangeSnapshot,
  GitChangeSnapshotResult,
} from "@oscharko-dev/keiko-contracts/runtime/git-change-snapshot";
import { GIT_CHANGE_SNAPSHOT_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/git-change-snapshot";
import { createRelationshipStorePort } from "./relationship-handlers.js";
import type { RelationshipHandlerDeps } from "./relationship-handlers.js";
import { runMigrations } from "./store/schema.js";
import { createInMemoryUiStore, invalidRequest, type UiStore } from "./store/index.js";
import {
  GIT_CHANGE_ROUTE_GROUP,
  gitChangeBlockedErrorKind,
  handleGitChangeConnect,
  handleGitChangeRefresh,
} from "./gitChangeRoutes.js";
import type { UiHandlerDeps } from "./deps.js";
import type { RouteContext, RouteResult } from "./routes.js";
import { STREAMING } from "./routes.js";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

import { runSerializedChatTurn } from "./chat-turn-serializer.js";

const connectHandler = handleGitChangeConnect;
const refreshHandler = handleGitChangeRefresh;

describe("git-change blocked activity classification", () => {
  it.each([
    ["detached-head", "conflict"],
    ["unborn-head", "conflict"],
    ["missing-ref", "validation-failed"],
    ["identical-refs", "validation-failed"],
    ["no-pull-request", "validation-failed"],
    ["ambiguous-pull-request", "conflict"],
    ["reader-unauthorized", "authority-denied"],
    ["remote-unresolved", "unavailable"],
    ["repository-unavailable", "unavailable"],
    ["snapshot-unavailable", "unavailable"],
    ["snapshot-failed", "unavailable"],
    ["chat-project-unavailable", "unavailable"],
    ["GIT_CHANGE_CHAT_NOT_FOUND", "validation-failed"],
    ["GIT_CHANGE_SCOPE_LIMIT_REACHED", "rate-limited"],
    ["GIT_CHANGE_SCOPE_PERSIST_FAILED", "unavailable"],
    ["relationship-conflict", "conflict"],
  ] as const)("maps %s to %s", (reason, expected) => {
    expect(gitChangeBlockedErrorKind(reason)).toBe(expected);
  });
});

function asRouteResult(outcome: RouteResult | typeof STREAMING): RouteResult {
  if (outcome === STREAMING) throw new Error("expected a route result, got STREAMING");
  return outcome;
}

function requireDefined<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`expected ${label} to be defined`);
  return value;
}

interface FakeReq extends EventEmitter {
  headers: Record<string, string>;
  url: string;
  method: string;
  resume(): void;
}

function makeReq(body: unknown, bodyArrives: "microtask" | "macrotask" = "microtask"): FakeReq {
  const req = new EventEmitter() as FakeReq;
  req.headers = { "content-type": "application/json" };
  req.url = "/";
  req.method = "POST";
  req.resume = (): void => undefined;
  const emitBody = (): void => {
    req.emit("data", Buffer.from(JSON.stringify(body)));
    req.emit("end");
  };
  if (bodyArrives === "microtask") queueMicrotask(emitBody);
  else setTimeout(emitBody, 0);
  return req;
}

function makeCtx(
  body: unknown,
  bodyArrives: "microtask" | "macrotask" = "microtask",
): RouteContext {
  return {
    req: makeReq(body, bodyArrives) as unknown as IncomingMessage,
    res: {} as ServerResponse,
    params: {},
    url: new URL("http://localhost/"),
    correlationId: "corr-1",
  };
}

// ─── Fake git process runner (membership / head-state checks) ─────────────────────────────────

interface RunnerScript {
  readonly detached?: boolean;
  readonly unborn?: boolean;
  readonly repositoryRoot?: string;
  /** Raw exit code for the HEAD probe, for the codes that are NOT "no such ref". */
  readonly verifyExitCode?: number;
  readonly statusExitCode?: number;
}

function fakeRunnerResult(
  args: readonly string[],
  script: RunnerScript,
  repositoryRoot: string,
): GitProcessResult {
  const base = (stdout: string, exitCode = 0): GitProcessResult => ({
    exitCode,
    signal: null,
    stdout,
    stderr: "",
    truncated: false,
  });
  if (args.includes("--show-toplevel")) {
    return base(`${repositoryRoot}\n\n`);
  }
  if (args.includes("--verify")) {
    return base("", script.verifyExitCode ?? (script.unborn === true ? 1 : 0));
  }
  if (args.includes("status")) {
    const header = script.detached === true ? "# branch.head (detached)\n" : "# branch.head main\n";
    return base(header, script.statusExitCode ?? 0);
  }
  throw new Error(`unexpected git invocation: ${args.join(" ")}`);
}

function fakeRunner(script: RunnerScript): GitProcessRunner {
  const repositoryRoot = script.repositoryRoot ?? "/repo";
  return (args: readonly string[], _options: GitProcessOptions): Promise<GitProcessResult> =>
    Promise.resolve(fakeRunnerResult(args, script, repositoryRoot));
}

// ─── Fake GitChangeSnapshotService ──────────────────────────────────────────────────────────────

function fixtureSnapshot(overrides: Partial<GitChangeSnapshot> = {}): GitChangeSnapshot {
  return {
    schemaVersion: GIT_CHANGE_SNAPSHOT_SCHEMA_VERSION,
    repositoryId: "repo_fixture",
    remoteDigest: "d".repeat(64),
    baseRef: "main",
    baseSha: "a".repeat(40),
    headRef: "feature/x",
    headSha: "b".repeat(40),
    mergeBaseSha: "c".repeat(40),
    capturedAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2026-01-01T00:10:00.000Z",
    outcome: "complete",
    limits: { maxFiles: 400, maxHunksPerFile: 256, maxPatchBytes: 262144, maxTotalBytes: 2097152 },
    completeness: {
      totalFiles: 3,
      files: 3,
      hunks: 5,
      bytes: 1024,
      omittedFiles: 0,
      omittedHunks: 0,
      truncatedFiles: 0,
      kinds: {
        add: 1,
        modify: 2,
        delete: 0,
        rename: 0,
        copy: 0,
        "mode-change": 0,
        binary: 0,
        submodule: 0,
      },
      omissions: [],
    },
    entries: [],
    localDivergence: { stagedCount: 0, unstagedCount: 0, untrackedCount: 0, conflictedCount: 0 },
    snapshotDigest: "e".repeat(64),
    ...overrides,
  };
}

function fakeSnapshotService(
  results: readonly GitChangeSnapshotResult[],
): NonNullable<UiHandlerDeps["gitChangeSnapshotService"]> {
  let index = 0;
  return {
    capture: (): Promise<{ readonly snapshot: GitChangeSnapshotResult }> => {
      const snapshot = results[Math.min(index, results.length - 1)];
      index += 1;
      return Promise.resolve({ snapshot: snapshot ?? fixtureSnapshot() });
    },
    read: (): undefined => undefined,
    recheck: (): Promise<never> => {
      throw new Error("recheck is not used by gitChangeRoutes.ts");
    },
    close: (): void => undefined,
  };
}

// ─── Deps assembly ──────────────────────────────────────────────────────────────────────────────

interface Harness {
  readonly deps: UiHandlerDeps;
  readonly chatStore: UiStore;
}

// A capture that parks the FIRST call until it is released, so two connect requests can be
// interleaved deterministically: both read the chat, then the writes happen in a controlled order.
// Parks the first capture call until release(). `arrived` settles when that call has reached the
// park, so a test can start the next request only once the first one is really waiting there.
function parkingSnapshotService(results: readonly GitChangeSnapshotResult[]): {
  readonly service: UiHandlerDeps["gitChangeSnapshotService"];
  readonly release: () => void;
  readonly arrived: Promise<void>;
} {
  let index = 0;
  let releaseFirst: (() => void) | undefined;
  let markArrived: (() => void) | undefined;
  const parked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const arrived = new Promise<void>((resolve) => {
    markArrived = resolve;
  });
  const base = fakeSnapshotService(results);
  return {
    arrived,
    release: (): void => {
      if (releaseFirst === undefined) throw new TypeError("Parked capture is not armed");
      releaseFirst();
    },
    service: {
      ...base,
      capture: async (
        request: GitChangeSnapshotCaptureInput,
      ): Promise<{ readonly snapshot: GitChangeSnapshotResult }> => {
        const first = index === 0;
        index += 1;
        if (first) {
          markArrived?.();
          await parked;
        }
        return base.capture(request);
      },
    },
  };
}

/**
 * Resolves once the first request has parked at its capture. Should that request settle before it
 * gets there, this rejects at once with that reason instead of letting the test wait for a release
 * that can never come.
 */
async function untilFirstRequestParks(
  arrived: Promise<void>,
  firstRequest: Promise<unknown>,
): Promise<void> {
  await Promise.race([
    arrived,
    firstRequest.then(() => {
      throw new Error("the first connect settled before it reached its parked capture");
    }),
  ]);
}

function buildHarness(opts: {
  readonly runnerScript: RunnerScript;
  readonly snapshots: readonly GitChangeSnapshotResult[];
  readonly workspaceId?: string;
  readonly snapshotService?: UiHandlerDeps["gitChangeSnapshotService"];
}): Harness {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  runMigrations(db);
  let t = 1000;
  let n = 0;
  const relationshipStore = createRelationshipStorePort({
    db,
    redactString: (s: string): string => s,
    now: () => ++t,
    newId: () => `rel-${String(++n).padStart(8, "0")}`,
  });
  const relationship: RelationshipHandlerDeps = {
    scopeResolver: (): { readonly workspaceId: string } | undefined =>
      opts.workspaceId === undefined ? { workspaceId: "ws-1" } : { workspaceId: opts.workspaceId },
    store: relationshipStore,
  };
  const chatStore = createInMemoryUiStore();
  const deps = {
    store: chatStore,
    relationship,
    gitChangeSnapshotService: opts.snapshotService ?? fakeSnapshotService(opts.snapshots),
    redactor: (value: unknown): unknown => value,
    env: process.env,
    activityLog: undefined,
  } as unknown as UiHandlerDeps;
  // gitChangeRoutes.ts builds its own observed runner from `defaultGitProcessRunner` directly
  // (matching every other Git route's module default), so the fake below is installed as that
  // default for the whole test process via the module mock, never routed through `deps`.
  gitRunnerSlot.current = fakeRunner({ repositoryRoot: repoRoot, ...opts.runnerScript });
  return { deps, chatStore };
}

// gitChangeRoutes.ts imports `defaultGitProcessRunner` directly (not through deps), matching every
// other Git route's module-level default. Tests substitute it per-test via this mutable slot.
const gitRunnerSlot = vi.hoisted<{ current: GitProcessRunner | undefined }>(() => ({
  current: undefined,
}));

vi.mock("@oscharko-dev/keiko-git", async () => {
  const actual =
    await vi.importActual<typeof import("@oscharko-dev/keiko-git")>("@oscharko-dev/keiko-git");
  return {
    ...actual,
    defaultGitProcessRunner: (
      args: readonly string[],
      options: GitProcessOptions,
    ): Promise<GitProcessResult> => {
      if (gitRunnerSlot.current === undefined) throw new Error("no runner installed for this test");
      return gitRunnerSlot.current(args, options);
    },
  };
});

// Pull-request-mode (contract correction 7) tests never hit the real network or spawn `gh`: the
// GitHub-reader authorization decision and the adapter's `findPullRequestsByHead` read are both
// injected through this slot rather than the real `deps.store` grant + `gh` process.
interface PullRequestByHeadSlot {
  authorized: boolean;
  identities: readonly {
    readonly number: number;
    readonly externalId: string;
    readonly url: string;
    readonly repository: string;
    readonly headRepository: string;
    readonly headRef: string;
    readonly headSha: string;
    readonly baseRef: string;
    readonly baseSha: string;
    readonly state: "open" | "closed";
    readonly isDraft: boolean;
  }[];
}

const pullRequestByHeadSlot = vi.hoisted<PullRequestByHeadSlot>(() => ({
  authorized: false,
  identities: [],
}));

vi.mock("./coding-context/githubIssueReaderAuthorization.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./coding-context/githubIssueReaderAuthorization.js")>()),
  isGitHubIssueReaderAuthorized: (): boolean => pullRequestByHeadSlot.authorized,
  githubRemoteOriginFor: (): Promise<object> =>
    Promise.resolve({ webUrl: "https://github.com", ownerAndRepo: "acme/widgets" }),
}));

vi.mock("@oscharko-dev/keiko-tools/internal/git-mutation", async () => {
  const actual = await vi.importActual<
    typeof import("@oscharko-dev/keiko-tools/internal/git-mutation")
  >("@oscharko-dev/keiko-tools/internal/git-mutation");
  return {
    ...actual,
    createGitPullRequestAdapter: (): {
      findPullRequestsByHead: () => Promise<{
        readonly ok: true;
        readonly value: PullRequestByHeadSlot["identities"];
      }>;
    } => ({
      findPullRequestsByHead: (): Promise<{
        readonly ok: true;
        readonly value: PullRequestByHeadSlot["identities"];
      }> => Promise.resolve({ ok: true, value: pullRequestByHeadSlot.identities }),
    }),
  };
});

let tmpRoot: string;
let repoRoot: string;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "keiko-git-change-"));
  repoRoot = realpathSync(mkdirRepo(tmpRoot));
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function mkdirRepo(root: string): string {
  const dir = join(root, "repo");
  mkdirSync(dir);
  return dir;
}

function projectPath(chatStore: UiStore): string {
  chatStore.createProject(repoRoot);
  return repoRoot;
}

interface GitChangeScopeBody {
  readonly status: string;
  readonly reason?: string;
  readonly scope?: {
    readonly relationshipId: string;
    readonly remoteDigest: string;
    readonly snapshotDigest: string;
    readonly descriptionStatus: string;
  };
}

function connectRequestBody(chatId: string): Record<string, unknown> {
  return {
    schemaVersion: "1",
    chatId,
    mode: "comparison",
    headRef: "feature/x",
    baseRef: "main",
  };
}

function pendingSignal(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

describe("Git source changes cancel existing generations", () => {
  it.each(["connect", "refresh", "unchanged"] as const)(
    "handles %s without interrupting an unchanged comparison",
    async (kind) => {
      const original = fixtureSnapshot();
      const moved = fixtureSnapshot({ headSha: "f".repeat(40), snapshotDigest: "9".repeat(64) });
      const { deps, chatStore } = buildHarness({
        runnerScript: {},
        snapshots: [original, kind === "unchanged" ? original : moved],
      });
      const chat = chatStore.createChat(projectPath(chatStore), "t", "m");
      const connected =
        kind === "connect"
          ? undefined
          : asRouteResult(await connectHandler(makeCtx(connectRequestBody(chat.id)), deps));
      const controller = new AbortController();
      const started = pendingSignal();
      const release = pendingSignal();
      const pending = runSerializedChatTurn(
        deps,
        chat.id,
        controller.signal,
        () => {
          started.resolve();
          return release.promise;
        },
        controller,
        "test-chat-turn",
      );
      await started.promise;
      try {
        const result =
          kind === "connect"
            ? await connectHandler(makeCtx(connectRequestBody(chat.id)), deps)
            : await refreshHandler(
                makeCtx({
                  schemaVersion: "1",
                  chatId: chat.id,
                  relationshipId: (connected?.body as GitChangeScopeBody).scope?.relationshipId,
                }),
                deps,
              );
        expect(result.status).toBe(200);
        expect(controller.signal.aborted).toBe(kind !== "unchanged");
      } finally {
        release.resolve();
        await pending;
      }
    },
  );
});

describe("POST /api/git-change/connect (Issue #3400)", () => {
  it("returns the actual committed chat and its server-owned grounding identity", async () => {
    const { deps, chatStore } = buildHarness({ runnerScript: {}, snapshots: [fixtureSnapshot()] });
    const chat = chatStore.createChat(projectPath(chatStore), "t", "m");
    const result = asRouteResult(await connectHandler(makeCtx(connectRequestBody(chat.id)), deps));
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      status: "connected",
      chat: chatStore.findChatById(chat.id),
    });
    expect(chatStore.findChatById(chat.id)?.groundingScopeIdentity).not.toBe(
      chat.groundingScopeIdentity,
    );
  });

  // Two connects for the same chat, interleaved so both read `gitChangeScopes` before either
  // writes. The write must append to the list as it is at write time; against the previous code —
  // which wrote back `[...capturedBeforeTheAwait, scope]` — the slower request silently dropped
  // the faster one's scope and left its relationship edge behind (#3384 review).
  it.each(["microtask", "macrotask"] as const)(
    "keeps both scopes when two concurrent connects interleave around the capture await (first body: %s)",
    async (firstBodyArrives) => {
      const parking = parkingSnapshotService([
        fixtureSnapshot({ headSha: "a".repeat(40) }),
        fixtureSnapshot({ headSha: "b".repeat(40) }),
      ]);
      const { deps, chatStore } = buildHarness({
        runnerScript: {},
        snapshots: [],
        snapshotService: parking.service,
      });
      const chat = chatStore.createChat(projectPath(chatStore), "t", "m");
      const slow = connectHandler(makeCtx(connectRequestBody(chat.id), firstBodyArrives), deps);
      // Start the second request only once the first has read the chat and parked at its capture. A
      // fixed number of ticks did not guarantee that: when the first request's body read and
      // repository probes finished after the second request's, the second one took the park, the
      // test awaited it before releasing, and the run hung until its timeout (CI run 34887656792).
      await untilFirstRequestParks(parking.arrived, slow);
      const fast = asRouteResult(await connectHandler(makeCtx(connectRequestBody(chat.id)), deps));
      expect(fast.status).toBe(200);
      parking.release();
      const slowResult = asRouteResult(await slow);
      expect(slowResult.status).toBe(200);
      const scopes = chatStore.findChatById(chat.id)?.gitChangeScopes ?? [];
      expect(scopes).toHaveLength(2);
      expect(new Set(scopes.map((scope) => scope.relationshipId)).size).toBe(2);
    },
  );

  it("blocks with detached-head before any relationship or scope is created", async () => {
    const { deps, chatStore } = buildHarness({
      runnerScript: { detached: true },
      snapshots: [],
    });
    const chat = chatStore.createChat(projectPath(chatStore), "t", "m");
    const ctx = makeCtx(connectRequestBody(chat.id));
    const result = asRouteResult(await connectHandler(ctx, deps));
    expect(result.body).toEqual({ status: "blocked", reason: "detached-head" });
    expect(chatStore.findChatById(chat.id)?.gitChangeScopes ?? []).toHaveLength(0);
  });

  it("blocks with unborn-head before capture runs", async () => {
    const { deps, chatStore } = buildHarness({ runnerScript: { unborn: true }, snapshots: [] });
    const chat = chatStore.createChat(projectPath(chatStore), "t", "m");
    const ctx = makeCtx(connectRequestBody(chat.id));
    const result = asRouteResult(await connectHandler(ctx, deps));
    expect(result.body).toEqual({ status: "blocked", reason: "unborn-head" });
  });

  it("blocks an identical base/head comparison before capture runs", async () => {
    // Reviewer thread (PR #3506): pin that the snapshot service is NEVER invoked for the
    // identical-refs branch. Regression guard against a fix that returns identical-refs only
    // AFTER performing an unnecessary snapshot capture — the whole point of this rejection is that
    // no snapshot is worth taking when the two refs resolve to the same head.
    const base = fakeSnapshotService([]);
    const captureSpy = vi.fn((input: GitChangeSnapshotCaptureInput) => base.capture(input));
    const service: UiHandlerDeps["gitChangeSnapshotService"] = { ...base, capture: captureSpy };
    const { deps, chatStore } = buildHarness({
      runnerScript: {},
      snapshots: [],
      snapshotService: service,
    });
    const chat = chatStore.createChat(projectPath(chatStore), "t", "m");
    const body = { ...connectRequestBody(chat.id), baseRef: "feature/x" };
    const result = asRouteResult(await connectHandler(makeCtx(body), deps));
    expect(result.body).toEqual({ status: "blocked", reason: "identical-refs" });
    expect(chatStore.findChatById(chat.id)?.gitChangeScopes ?? []).toHaveLength(0);
    expect(captureSpy).not.toHaveBeenCalled();
  });

  // Only exit 1 from `git rev-parse -q --verify HEAD` means "no such ref". A sandbox preflight
  // refusal, a lock contention error or a crashed binary exits with another code on a repository
  // that has commits, and reporting that as "this repository has no commits yet" sends the
  // operator after the wrong defect (#3384 review).
  it.each([[128], [126], [2]])(
    "blocks with repository-unavailable when the HEAD probe fails with exit %i",
    async (verifyExitCode) => {
      const { deps, chatStore } = buildHarness({ runnerScript: { verifyExitCode }, snapshots: [] });
      const chat = chatStore.createChat(projectPath(chatStore), "t", "m");
      const ctx = makeCtx(connectRequestBody(chat.id));
      const result = asRouteResult(await connectHandler(ctx, deps));
      expect(result.body).toEqual({ status: "blocked", reason: "repository-unavailable" });
      expect(chatStore.findChatById(chat.id)?.gitChangeScopes ?? []).toHaveLength(0);
    },
  );

  // The same rule for the branch probe, which is only reached once HEAD already resolved.
  it("blocks with repository-unavailable when the branch probe fails", async () => {
    const { deps, chatStore } = buildHarness({
      runnerScript: { statusExitCode: 128 },
      snapshots: [],
    });
    const chat = chatStore.createChat(projectPath(chatStore), "t", "m");
    const ctx = makeCtx(connectRequestBody(chat.id));
    const result = asRouteResult(await connectHandler(ctx, deps));
    expect(result.body).toEqual({ status: "blocked", reason: "repository-unavailable" });
  });

  it("connects an exact comparison: creates a git-change relationship and persists the chat scope", async () => {
    const snapshot = fixtureSnapshot();
    const { deps, chatStore } = buildHarness({ runnerScript: {}, snapshots: [snapshot] });
    const chat = chatStore.createChat(projectPath(chatStore), "t", "m");
    const ctx = makeCtx(connectRequestBody(chat.id));
    const result = asRouteResult(await connectHandler(ctx, deps));
    const body = result.body as GitChangeScopeBody;
    expect(body.status).toBe("connected");
    const relationshipId = requireDefined(body.scope, "connect response scope").relationshipId;

    const scopes = chatStore.findChatById(chat.id)?.gitChangeScopes ?? [];
    expect(scopes).toHaveLength(1);
    const persisted = requireDefined(scopes[0], "persisted git-change scope");
    expect(persisted.remoteDigest).toBe(snapshot.remoteDigest);
    expect(persisted.descriptionStatus).toBe("current");

    const store = requireDefined(deps.relationship, "relationship deps").store;
    const relationship = requireDefined(
      store.getRelationship("ws-1", relationshipId),
      "created relationship",
    );
    expect(relationship.type).toBe("reads-context");
    expect(relationship.source).toMatchObject({ kind: "chat", id: chat.id });
    expect(relationship.target.kind).toBe("git-change");
  });

  // Owner audit b3-9 — `persistConnectedScope` used to append the 9th scope without checking the
  // store's cap, and the call sat outside the handler's blocked-outcome `try`, so
  // `validatePatchGitChangeScopes` (store/chats.ts) threw a `UiStoreError` straight out of the
  // route instead of a closed result. Failing-before: `connectHandler` rejected with an uncaught
  // "gitChangeScopes must contain at most 8 entries." error instead of resolving to a 409 result.
  it("rejects a 9th connect with a closed error instead of an uncaught store exception (b3-9)", async () => {
    const snapshots = Array.from({ length: 9 }, (_, index) =>
      fixtureSnapshot({ snapshotDigest: String(index).repeat(64) }),
    );
    const { deps, chatStore } = buildHarness({ runnerScript: {}, snapshots });
    const chat = chatStore.createChat(projectPath(chatStore), "t", "m");
    const events: ServerLogEvent[] = [];
    const wiredDeps = {
      ...deps,
      activityLog: { write: (event): void => void events.push(event) },
    } satisfies UiHandlerDeps;

    for (let index = 0; index < 8; index += 1) {
      const result = asRouteResult(
        await connectHandler(makeCtx(connectRequestBody(chat.id)), wiredDeps),
      );
      expect((result.body as GitChangeScopeBody).status).toBe("connected");
    }
    expect(chatStore.findChatById(chat.id)?.gitChangeScopes ?? []).toHaveLength(8);

    const ninth = asRouteResult(
      await connectHandler(makeCtx(connectRequestBody(chat.id)), wiredDeps),
    );
    expect(ninth.status).toBe(409);
    expect(ninth.body).toMatchObject({ error: { code: "GIT_CHANGE_SCOPE_LIMIT_REACHED" } });
    expect(chatStore.findChatById(chat.id)?.gitChangeScopes ?? []).toHaveLength(8);
    // logging-contract-1 — the new cap-enforcement refusal must leave the same body-free
    // activity-log evidence every sibling `git-change.chat.blocked` refusal in this file leaves
    // (AGENTS.md §8 Rule 1), not only the generic HTTP access line.
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git-change.chat.blocked",
        errorKind: "rate-limited",
        extra: {
          completeness: "complete",
          loss: "none",
          reason: "GIT_CHANGE_SCOPE_LIMIT_REACHED",
        },
      }),
    );
    const blockedEvent = events.find((event) => event.op === "git-change.chat.blocked");
    if (blockedEvent === undefined) throw new Error("expected a blocked event");
    const persistedBlocked = expectActivityLogProof(
      "git-change.chat.blocked.reason",
      formatActivityLogProofLine(blockedEvent),
    );
    expect(persistedBlocked).toMatchObject({ reason: "GIT_CHANGE_SCOPE_LIMIT_REACHED" });

    // Every one of the 8 successful connects above also left `git-change.chat.connected`
    // evidence — the counterpart this same fixture is well placed to prove alongside the block.
    const connectedEvent = events.find((event) => event.op === "git-change.chat.connected");
    if (connectedEvent === undefined) throw new Error("expected a connected event");
    const persistedConnected = expectActivityLogProof(
      "git-change.chat.connected.scope",
      formatActivityLogProofLine(connectedEvent),
    );
    expect(persistedConnected).toMatchObject({ hasPullRequest: false });
  });

  it("logs a blocked event when connect targets a chat that does not exist (logging-contract-1)", async () => {
    const { deps } = buildHarness({ runnerScript: {}, snapshots: [] });
    const events: ServerLogEvent[] = [];
    const wiredDeps = {
      ...deps,
      activityLog: { write: (event): void => void events.push(event) },
    } satisfies UiHandlerDeps;

    const result = asRouteResult(
      await connectHandler(makeCtx(connectRequestBody("chat-does-not-exist")), wiredDeps),
    );

    expect(result.status).toBe(404);
    expect(result.body).toMatchObject({ error: { code: "GIT_CHANGE_CHAT_NOT_FOUND" } });
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git-change.chat.blocked",
        errorKind: "validation-failed",
        extra: {
          completeness: "complete",
          loss: "none",
          reason: "GIT_CHANGE_CHAT_NOT_FOUND",
        },
      }),
    );
  });

  it("archives the created relationship and reports a distinct persistence failure", async () => {
    const { deps, chatStore } = buildHarness({
      runnerScript: {},
      snapshots: [fixtureSnapshot()],
    });
    const chat = chatStore.createChat(projectPath(chatStore), "t", "m");
    vi.spyOn(chatStore, "mutateGitChangeScopes").mockImplementationOnce(() => {
      throw invalidRequest("simulated malformed persisted scope");
    });
    const events: ServerLogEvent[] = [];
    const wiredDeps = {
      ...deps,
      activityLog: { write: (event): void => void events.push(event) },
    } satisfies UiHandlerDeps;

    const result = asRouteResult(
      await connectHandler(makeCtx(connectRequestBody(chat.id)), wiredDeps),
    );

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: { code: "GIT_CHANGE_SCOPE_PERSIST_FAILED" } });
    const relationship = requireDefined(deps.relationship, "relationship deps").store;
    expect(relationship.getRelationship("ws-1", "rel-00000001")?.lifecycleState).toBe("archived");
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git-change.chat.blocked",
        errorKind: "unavailable",
        extra: {
          completeness: "complete",
          loss: "none",
          reason: "GIT_CHANGE_SCOPE_PERSIST_FAILED",
        },
      }),
    );
  });
});

function pullRequestIdentity(
  overrides: Partial<PullRequestByHeadSlot["identities"][number]> = {},
): PullRequestByHeadSlot["identities"][number] {
  return {
    number: 42,
    externalId: "PR_1",
    url: "https://github.com/acme/widgets/pull/42",
    repository: "acme/widgets",
    headRepository: "acme/widgets",
    headRef: "feature/x",
    headSha: "b".repeat(40),
    baseRef: "main",
    baseSha: "a".repeat(40),
    state: "open",
    isDraft: false,
    ...overrides,
  };
}

// Contract correction 7 — "one existing same-repository PR" resolution. Gated by the per-checkout
// GitHub-reader grant; an ambiguous or missing match blocks rather than silently falling back to a
// local comparison the user did not select.
describe("POST /api/git-change/connect — pull-request mode (contract correction 7)", () => {
  afterEach(() => {
    pullRequestByHeadSlot.authorized = false;
    pullRequestByHeadSlot.identities = [];
  });

  it("blocks with reader-unauthorized when the GitHub-reader grant is missing", async () => {
    pullRequestByHeadSlot.authorized = false;
    const { deps, chatStore } = buildHarness({ runnerScript: {}, snapshots: [] });
    const chat = chatStore.createChat(projectPath(chatStore), "t", "m");
    const ctx = makeCtx({
      schemaVersion: "1",
      chatId: chat.id,
      mode: "pull-request",
      headRef: "feature/x",
    });
    const result = asRouteResult(await connectHandler(ctx, deps));
    expect(result.body).toEqual({ status: "blocked", reason: "reader-unauthorized" });
  });

  it("blocks with no-pull-request when no open PR matches the head branch", async () => {
    pullRequestByHeadSlot.authorized = true;
    pullRequestByHeadSlot.identities = [];
    const { deps, chatStore } = buildHarness({ runnerScript: {}, snapshots: [] });
    const chat = chatStore.createChat(projectPath(chatStore), "t", "m");
    const ctx = makeCtx({
      schemaVersion: "1",
      chatId: chat.id,
      mode: "pull-request",
      headRef: "feature/x",
    });
    const result = asRouteResult(await connectHandler(ctx, deps));
    expect(result.body).toEqual({ status: "blocked", reason: "no-pull-request" });
  });

  it("blocks with ambiguous-pull-request when more than one open PR matches the head branch", async () => {
    pullRequestByHeadSlot.authorized = true;
    pullRequestByHeadSlot.identities = [
      pullRequestIdentity({ number: 42, externalId: "PR_1" }),
      pullRequestIdentity({ number: 43, externalId: "PR_2" }),
    ];
    const { deps, chatStore } = buildHarness({ runnerScript: {}, snapshots: [] });
    const chat = chatStore.createChat(projectPath(chatStore), "t", "m");
    const ctx = makeCtx({
      schemaVersion: "1",
      chatId: chat.id,
      mode: "pull-request",
      headRef: "feature/x",
    });
    const result = asRouteResult(await connectHandler(ctx, deps));
    expect(result.body).toEqual({ status: "blocked", reason: "ambiguous-pull-request" });
    expect(chatStore.findChatById(chat.id)?.gitChangeScopes ?? []).toHaveLength(0);
  });

  it("connects the exactly-one matching open PR and records its number on the scope", async () => {
    pullRequestByHeadSlot.authorized = true;
    pullRequestByHeadSlot.identities = [pullRequestIdentity({ number: 42 })];
    const snapshot = fixtureSnapshot();
    const { deps, chatStore } = buildHarness({ runnerScript: {}, snapshots: [snapshot] });
    const chat = chatStore.createChat(projectPath(chatStore), "t", "m");
    const ctx = makeCtx({
      schemaVersion: "1",
      chatId: chat.id,
      mode: "pull-request",
      headRef: "feature/x",
    });
    const result = asRouteResult(await connectHandler(ctx, deps));
    const body = result.body as GitChangeScopeBody & {
      readonly scope?: { readonly pullRequestNumber?: number; readonly comparisonLabel: string };
    };
    expect(body.status).toBe("connected");
    expect(body.scope?.pullRequestNumber).toBe(42);
    expect(body.scope?.comparisonLabel).toBe("PR #42");
  });
});

describe("POST /api/git-change/refresh (Issue #3400)", () => {
  it("reports current when the re-check matches the stored snapshot", async () => {
    const snapshot = fixtureSnapshot();
    const { deps, chatStore } = buildHarness({ runnerScript: {}, snapshots: [snapshot, snapshot] });
    const chat = chatStore.createChat(projectPath(chatStore), "t", "m");
    const events: ServerLogEvent[] = [];
    const wiredDeps = {
      ...deps,
      activityLog: { write: (event): void => void events.push(event) },
    } satisfies UiHandlerDeps;
    const connected = asRouteResult(
      await connectHandler(makeCtx(connectRequestBody(chat.id)), wiredDeps),
    );
    const relationshipId = (connected.body as GitChangeScopeBody).scope?.relationshipId ?? "";

    const refreshCtx = makeCtx({ schemaVersion: "1", chatId: chat.id, relationshipId });
    const refreshed = asRouteResult(await refreshHandler(refreshCtx, wiredDeps));
    expect(refreshed.body).toMatchObject({
      status: "current",
      chat: chatStore.findChatById(chat.id),
    });
    const refreshedEvent = events.find((event) => event.op === "git-change.chat.refreshed");
    if (refreshedEvent === undefined) throw new Error("expected a refreshed event");
    const persistedRefreshed = expectActivityLogProof(
      "git-change.chat.refreshed.scope",
      formatActivityLogProofLine(refreshedEvent),
    );
    expect(persistedRefreshed).toMatchObject({ relationshipId });
  });

  it("does not return a current scope that was removed while its comparison was being captured", async () => {
    const snapshot = fixtureSnapshot();
    const { deps, chatStore } = buildHarness({ runnerScript: {}, snapshots: [snapshot] });
    const chat = chatStore.createChat(projectPath(chatStore), "t", "m");
    const connected = asRouteResult(
      await connectHandler(makeCtx(connectRequestBody(chat.id)), deps),
    );
    const relationshipId = requireDefined(
      (connected.body as GitChangeScopeBody).scope,
      "connected scope",
    ).relationshipId;
    const parked = parkingSnapshotService([snapshot]);
    const events: ServerLogEvent[] = [];
    const ctx = makeCtx({ schemaVersion: "1", chatId: chat.id, relationshipId });
    const refreshing = refreshHandler(ctx, {
      ...deps,
      gitChangeSnapshotService: parked.service,
      activityLog: {
        write: (event): void => {
          events.push(event);
        },
      },
    });
    await untilFirstRequestParks(parked.arrived, refreshing);
    chatStore.mutateGitChangeScopes(chat.id, () => []);
    parked.release();
    expect(asRouteResult(await refreshing)).toMatchObject({
      status: 409,
      body: { error: { code: "GIT_CHANGE_RELATIONSHIP_CONFLICT" } },
    });
    expect(events.some((event) => event.op === "git-change.chat.refreshed")).toBe(false);
    const blocked = requireDefined(
      events.find((event) => event.op === "git-change.chat.blocked"),
      "blocked evidence",
    );
    expect(
      expectActivityLogProof("git-change.chat.blocked.reason", formatActivityLogProofLine(blocked)),
    ).toMatchObject({ reason: "relationship-conflict" });
  });

  it("archives the stale relationship and creates a new one when the head moved", async () => {
    const original = fixtureSnapshot();
    const moved = fixtureSnapshot({
      headSha: "f".repeat(40),
      snapshotDigest: "9".repeat(64),
    });
    const { deps, chatStore } = buildHarness({ runnerScript: {}, snapshots: [original, moved] });
    const chat = chatStore.createChat(projectPath(chatStore), "t", "m");
    const events: ServerLogEvent[] = [];
    const wiredDeps = {
      ...deps,
      activityLog: { write: (event): void => void events.push(event) },
    } satisfies UiHandlerDeps;
    const connected = asRouteResult(
      await connectHandler(makeCtx(connectRequestBody(chat.id)), wiredDeps),
    );
    const oldRelationshipId = requireDefined(
      (connected.body as GitChangeScopeBody).scope,
      "connect response scope",
    ).relationshipId;

    const refreshCtx = makeCtx({
      schemaVersion: "1",
      chatId: chat.id,
      relationshipId: oldRelationshipId,
    });
    const refreshed = asRouteResult(await refreshHandler(refreshCtx, wiredDeps));
    const body = refreshed.body as GitChangeScopeBody;
    expect(body.status).toBe("stale");
    expect(refreshed.body).toMatchObject({ chat: chatStore.findChatById(chat.id) });
    const staleScope = requireDefined(body.scope, "refresh response scope");
    expect(staleScope.relationshipId).not.toBe(oldRelationshipId);
    expect(staleScope.snapshotDigest).toBe(moved.snapshotDigest);
    expect(staleScope.descriptionStatus).toBe("stale");

    // Correction 4: the OLD relationship is archived, never mutated or deleted.
    const store = requireDefined(deps.relationship, "relationship deps").store;
    const oldRelationship = requireDefined(
      store.getRelationship("ws-1", oldRelationshipId),
      "archived relationship",
    );
    expect(oldRelationship.lifecycleState).toBe("archived");

    const scopes = chatStore.findChatById(chat.id)?.gitChangeScopes ?? [];
    expect(scopes).toHaveLength(1);
    expect(requireDefined(scopes[0], "refreshed persisted scope").relationshipId).toBe(
      staleScope.relationshipId,
    );
    const staleEvent = events.find((event) => event.op === "git-change.chat.stale");
    if (staleEvent === undefined) throw new Error("expected a stale event");
    const persistedStale = expectActivityLogProof(
      "git-change.chat.stale.scope",
      formatActivityLogProofLine(staleEvent),
    );
    expect(persistedStale).toMatchObject({ relationshipId: staleScope.relationshipId });
  });

  // Owner audit b3-8 — `persistStaleScope` used to archive the old relationship, THEN create the
  // replacement; a failing create (a store-level conflict) left the chat pointing at a relationship
  // that had already been archived out from under it. Failing-before: with the old
  // archive-then-create order, `oldRelationship.lifecycleState` below was "archived" even though
  // the refresh that was supposed to replace it never produced a replacement.
  it("keeps the old relationship active when the replacement create fails (b3-8)", async () => {
    const original = fixtureSnapshot();
    const moved = fixtureSnapshot({ headSha: "f".repeat(40), snapshotDigest: "9".repeat(64) });
    const { deps, chatStore } = buildHarness({ runnerScript: {}, snapshots: [original, moved] });
    const chat = chatStore.createChat(projectPath(chatStore), "t", "m");
    const connected = asRouteResult(
      await connectHandler(makeCtx(connectRequestBody(chat.id)), deps),
    );
    const oldRelationshipId = requireDefined(
      (connected.body as GitChangeScopeBody).scope,
      "connect response scope",
    ).relationshipId;

    const relationship = requireDefined(deps.relationship, "relationship deps");
    const realStore = relationship.store;
    let createCalls = 0;
    const failingStore: typeof realStore = {
      ...realStore,
      createRelationship: (input, audit) => {
        createCalls += 1;
        if (createCalls === 1) throw new Error("simulated store-level create conflict");
        return realStore.createRelationship(input, audit);
      },
    };
    const wiredDeps: UiHandlerDeps = {
      ...deps,
      relationship: { ...relationship, store: failingStore },
    };

    const refreshCtx = makeCtx({
      schemaVersion: "1",
      chatId: chat.id,
      relationshipId: oldRelationshipId,
    });
    await expect(refreshHandler(refreshCtx, wiredDeps)).rejects.toThrow(
      "simulated store-level create conflict",
    );

    const oldRelationship = requireDefined(
      realStore.getRelationship("ws-1", oldRelationshipId),
      "old relationship",
    );
    expect(oldRelationship.lifecycleState).toBe("active");

    const scopes = chatStore.findChatById(chat.id)?.gitChangeScopes ?? [];
    expect(scopes).toHaveLength(1);
    expect(requireDefined(scopes[0], "unchanged persisted scope").relationshipId).toBe(
      oldRelationshipId,
    );
  });

  it("rolls back the chat and archives the replacement when the old edge loses its etag", async () => {
    const original = fixtureSnapshot();
    const moved = fixtureSnapshot({ headSha: "f".repeat(40), snapshotDigest: "9".repeat(64) });
    const { deps, chatStore } = buildHarness({ runnerScript: {}, snapshots: [original, moved] });
    const chat = chatStore.createChat(projectPath(chatStore), "t", "m");
    const connected = asRouteResult(
      await connectHandler(makeCtx(connectRequestBody(chat.id)), deps),
    );
    const oldRelationshipId = requireDefined(
      (connected.body as GitChangeScopeBody).scope,
      "connect response scope",
    ).relationshipId;
    const relationship = requireDefined(deps.relationship, "relationship deps");
    const realStore = relationship.store;
    const missingOldEtagStore: typeof realStore = {
      ...realStore,
      getEtag: (workspaceId, id) =>
        id === oldRelationshipId ? undefined : realStore.getEtag(workspaceId, id),
    };
    const events: ServerLogEvent[] = [];
    const wiredDeps: UiHandlerDeps = {
      ...deps,
      relationship: { ...relationship, store: missingOldEtagStore },
      activityLog: { write: (event): void => void events.push(event) },
    };

    const result = asRouteResult(
      await refreshHandler(
        makeCtx({ schemaVersion: "1", chatId: chat.id, relationshipId: oldRelationshipId }),
        wiredDeps,
      ),
    );

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: { code: "GIT_CHANGE_RELATIONSHIP_CONFLICT" } });
    expect(chatStore.findChatById(chat.id)?.gitChangeScopes?.[0]?.relationshipId).toBe(
      oldRelationshipId,
    );
    expect(realStore.getRelationship("ws-1", oldRelationshipId)?.lifecycleState).toBe("active");
    expect(realStore.getRelationship("ws-1", "rel-00000002")?.lifecycleState).toBe("archived");
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git-change.chat.blocked",
        errorKind: "conflict",
        extra: {
          completeness: "complete",
          loss: "none",
          reason: "relationship-conflict",
        },
      }),
    );
  });
});

// Frozen Product Decision 6 / DoD bullet 6 — Chat exposes only draft, refine and preview/apply
// PR-description behavior; no generic Git or GitHub operation. This module is the SOLE surface
// #3400 adds, so the negative proof is structural: exactly two routes, no other verb/pattern.
describe("git-change route surface (Frozen Product Decision 6)", () => {
  it("exposes exactly connect and refresh — no branch/fetch/pull/push/PR-create/merge/close route", () => {
    expect(GIT_CHANGE_ROUTE_GROUP).toHaveLength(2);
    const surface = GIT_CHANGE_ROUTE_GROUP.map((route) => `${route.method} ${route.pattern}`);
    expect(surface.sort()).toEqual([
      "POST /api/git-change/connect",
      "POST /api/git-change/refresh",
    ]);
    for (const forbidden of [
      "branch",
      "fetch",
      "pull",
      "push",
      "create",
      "merge",
      "close",
      "checkout",
      "commit",
    ]) {
      expect(surface.some((entry) => entry.toLowerCase().includes(forbidden))).toBe(false);
    }
  });
});

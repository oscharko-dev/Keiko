import { afterEach, describe, expect, it } from "vitest";
import { chatAuthorityFixture } from "./editor/chatAuthority.test-support.js";
import {
  EDITOR_AGENT_AUTHORITY_MAX_RECORDS,
  EDITOR_AGENT_AUTHORITY_MAX_INACTIVE_RECORDS,
  EditorAgentAuthorityRegistry,
  editorAgentWorkspaceRootDigest,
} from "./editor/agentAuthorityRegistry.js";
import {
  CHAT_TURN_WAIT_CANCELLED,
  createChatTurnSerializer,
  runSerializedChatTurn,
} from "./chat-turn-serializer.js";
import { createInMemoryUiStore } from "./store/index.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  CODING_WORKBENCH_ACTION_CLASSES,
  CODING_WORKBENCH_SCHEMA_VERSION,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import type { CodingWorkbenchAuthorityEnvelope } from "@oscharko-dev/keiko-contracts";

// #4931: every Chat turn retained its authority until the envelope expired (480 minutes), so the
// 65th Pod question of a process was refused with 403 for eight hours. A settled turn now releases
// its authority; the bound still holds for turns and runs that are live at the same time.

const NOW = "2026-07-09T12:00:00.000Z";
const CEILING = "autonomous-delivery";

function deps(registry: EditorAgentAuthorityRegistry): {
  readonly store: ReturnType<typeof createInMemoryUiStore>;
  readonly chatTurnSerializer: ReturnType<typeof createChatTurnSerializer>;
  readonly agentAuthorityRegistry: EditorAgentAuthorityRegistry;
} {
  return {
    store: createInMemoryUiStore(),
    chatTurnSerializer: createChatTurnSerializer(),
    agentAuthorityRegistry: registry,
  };
}

function chatTurnAuthority(chatId: string, turn: number): ReturnType<typeof chatAuthorityFixture> {
  const base = chatAuthorityFixture();
  return chatAuthorityFixture({
    runId: `chat-turn-${chatId}-${String(turn)}`,
    subject: { ...base.subject, chatId },
  });
}

function codingEnvelope(runId: string): CodingWorkbenchAuthorityEnvelope {
  return {
    schemaVersion: CODING_WORKBENCH_SCHEMA_VERSION,
    runId,
    localUser: "local-operator",
    taskRefs: ["issue-4931"],
    workspace: {
      workspaceId: "workspace-1",
      rootLabel: "workspace",
      rootDigest: editorAgentWorkspaceRootDigest("/repo"),
    },
    branch: {
      baseRef: "dev",
      headRef: "local-workspace",
      allowDetachedHead: false,
      allowedPrefixes: ["local-"],
    },
    requestedMode: CEILING,
    deploymentCeiling: CEILING,
    effectiveMode: CEILING,
    runtimeSource: "keiko-sidecar",
    actionClasses: CODING_WORKBENCH_ACTION_CLASSES,
    connectorScopes: [],
    modelProfile: {
      profileId: "profile-1",
      source: "keiko-model-gateway",
      supportsStreaming: true,
      supportsToolCalling: true,
    },
    commandPolicy: {
      mode: "governed",
      allow: [],
      deny: [],
      maxCommandTimeoutMs: 60_000,
      requirePerCommandApproval: false,
    },
    networkPolicy: { mode: "deny-all", allowLoopback: false, connectorScopes: [] },
    gates: ["human-approval", "branch-allowlist"],
    budget: { maxRuntimeMs: 60_000, maxToolCalls: 20, maxPatchBytes: 65_536 },
    expiresAt: "2026-07-09T13:00:00.000Z",
    approvalProofDigest: "a".repeat(64),
  };
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(() => {
  resetServerLogger();
});

describe("a settled Chat turn releases its authority (#4931)", () => {
  it("authorizes 200 sequential turns of one Chat in one process", async () => {
    const registry = new EditorAgentAuthorityRegistry();
    const turnDeps = deps(registry);
    const signal = new AbortController().signal;
    for (let turn = 0; turn < 200; turn++) {
      const result = await runSerializedChatTurn(
        turnDeps,
        "chat-1",
        signal,
        () => registry.registerChat(chatTurnAuthority("chat-1", turn), CEILING, NOW),
        undefined,
        "test-chat-turn",
      );
      expect(result).toMatchObject({ ok: true });
    }
  });

  it("authorizes 200 sequential source-set turns across Chats in one process", async () => {
    const registry = new EditorAgentAuthorityRegistry();
    const turnDeps = deps(registry);
    const signal = new AbortController().signal;
    for (let turn = 0; turn < 200; turn++) {
      const chatId = `chat-${String(turn % 7)}`;
      const result = await runSerializedChatTurn(
        turnDeps,
        chatId,
        signal,
        () => registry.registerChatSources([chatTurnAuthority(chatId, turn)], CEILING, NOW),
        undefined,
        "test-chat-turn",
      );
      expect(result).toMatchObject({ ok: true });
    }
  });

  it("releases when the turn fails and when its caller stopped waiting", async () => {
    const registry = new EditorAgentAuthorityRegistry();
    const turnDeps = deps(registry);
    const failing = runSerializedChatTurn(
      turnDeps,
      "chat-1",
      new AbortController().signal,
      () => {
        registry.registerChat(chatTurnAuthority("chat-1", 1), CEILING, NOW);
        throw new Error("model failed");
      },
      undefined,
      "test-chat-turn",
    );
    await expect(failing).rejects.toThrow("model failed");
    expect(registry.releaseChatAuthorities("chat-1")).toBe(0);

    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const releases = (): number =>
      sink.events.filter(
        (event) => event.op === "chat.tool-authority.operation" && event.extra?.phase === "release",
      ).length;
    const caller = new AbortController();
    const registered = deferred();
    const work = deferred();
    const cancelled = runSerializedChatTurn(
      turnDeps,
      "chat-1",
      caller.signal,
      async () => {
        registry.registerChat(chatTurnAuthority("chat-1", 2), CEILING, NOW);
        registered.resolve();
        await work.promise;
      },
      undefined,
      "test-chat-turn",
    );
    await registered.promise;
    caller.abort();
    await expect(cancelled).resolves.toBe(CHAT_TURN_WAIT_CANCELLED);
    // The caller stopped waiting, but the operation still runs: its authority still holds.
    expect(releases()).toBe(0);
    const queued = runSerializedChatTurn(
      turnDeps,
      "chat-1",
      new AbortController().signal,
      () => registry.releaseChatAuthorities("chat-1"),
      undefined,
      "test-chat-turn",
    );
    work.resolve();
    // The settled turn released its own authority before the queued operation could run.
    await expect(queued).resolves.toBe(0);
    expect(releases()).toBe(1);
  });

  it("retires settled turns in registration order at the inactive bound", () => {
    const registry = new EditorAgentAuthorityRegistry();
    const first = chatTurnAuthority("chat-1", 0);
    const second = chatTurnAuthority("chat-1", 1);
    const sources = [
      first,
      {
        ...first,
        subject: {
          kind: "configured-mcp",
          actorDigest: first.subject.actorDigest,
          chatId: first.subject.chatId,
          configurationDigest: "d".repeat(64),
        },
        connectorScopes: ["mcp.tools"],
      },
    ];
    expect(registry.registerChatSources(sources, CEILING, NOW).ok).toBe(true);
    expect(registry.releaseChatAuthorities("chat-1")).toBe(2);
    for (let turn = 1; turn < EDITOR_AGENT_AUTHORITY_MAX_INACTIVE_RECORDS - 1; turn++) {
      expect(registry.registerChat(chatTurnAuthority("chat-1", turn), CEILING, NOW).ok).toBe(true);
      expect(registry.releaseChatAuthorities("chat-1")).toBe(1);
    }
    expect(registry.registerChatSources(sources, CEILING, NOW).ok).toBe(true);
    expect(registry.releaseChatAuthorities("chat-1")).toBe(2);
    const limit = EDITOR_AGENT_AUTHORITY_MAX_INACTIVE_RECORDS;
    for (let turn = limit; turn < limit + 10; turn++) {
      expect(registry.registerChat(chatTurnAuthority("chat-1", turn), CEILING, NOW).ok).toBe(true);
      expect(registry.releaseChatAuthorities("chat-1")).toBe(1);
    }
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const retired = { ok: false, reason: "revoked" };
    expect(registry.registerChatSources(sources, CEILING, NOW)).toEqual(retired);
    expect(registry.registerChat(first, CEILING, NOW)).toEqual(retired);
    expect(registry.registerChat(second, CEILING, NOW, "retry-17")).toEqual(retired);
    expect(sink.events.find((event) => event.correlationId === "retry-17")).toMatchObject({
      op: "chat.tool-authority.operation",
      extra: { phase: "register", outcome: "revoked" },
    });
    expect(registry.registerChat(chatTurnAuthority("chat-1", limit + 9), CEILING, NOW).ok).toBe(
      true,
    );
    // Over four thousand registrations, each walking the whole map: bounded by work, not by a race.
  }, 60_000);

  it("lets a settled turn's retry wait for a live slot instead of exceeding the bound", () => {
    const registry = new EditorAgentAuthorityRegistry();
    const settled = chatTurnAuthority("chat-settled", 0);
    expect(registry.registerChat(settled, CEILING, NOW).ok).toBe(true);
    registry.releaseChatAuthorities("chat-settled");
    for (let index = 0; index < EDITOR_AGENT_AUTHORITY_MAX_RECORDS; index++)
      registry.registerChat(chatTurnAuthority(`chat-${String(index)}`, 0), CEILING, NOW);
    expect(registry.registerChat(settled, CEILING, NOW)).toEqual({ ok: false, reason: "invalid" });
    registry.releaseChatAuthorities("chat-0");
    expect(registry.registerChat(settled, CEILING, NOW)).toMatchObject({ ok: true });
  });

  it("frees the live slots of expired authorities before a settled turn's retry counts them", () => {
    const registry = new EditorAgentAuthorityRegistry();
    const settled = {
      ...chatTurnAuthority("chat-settled", 0),
      expiresAt: "2026-07-09T15:00:00.000Z",
    };
    expect(registry.registerChat(settled, CEILING, NOW).ok).toBe(true);
    registry.releaseChatAuthorities("chat-settled");
    for (let index = 0; index < EDITOR_AGENT_AUTHORITY_MAX_RECORDS; index++)
      registry.registerChat(chatTurnAuthority(`chat-${String(index)}`, 0), CEILING, NOW);
    expect(registry.registerChat(settled, CEILING, NOW)).toEqual({ ok: false, reason: "invalid" });
    // The other 64 expire at 13:00; the settled turn's own authority is valid until 15:00.
    expect(registry.registerChat(settled, CEILING, "2026-07-09T14:00:00.000Z")).toMatchObject({
      ok: true,
    });
  });

  it("keeps a revocation and the spent budget of a settled turn for its retry", async () => {
    const registry = new EditorAgentAuthorityRegistry();
    const turnDeps = deps(registry);
    const signal = new AbortController().signal;
    const limited = {
      ...chatTurnAuthority("chat-1", 1),
      budget: { maxRuntimeMs: 60_000, maxToolCalls: 1, maxPatchBytes: 0 },
    };
    const first = await runSerializedChatTurn(
      turnDeps,
      "chat-1",
      signal,
      () => {
        const result = registry.registerChat(limited, CEILING, NOW);
        if (!result.ok) throw new Error("expected registration");
        expect(
          registry.reserveForChat(
            result.authorityRef,
            limited.subject,
            CEILING,
            { toolCalls: 1, patchBytes: 0 },
            NOW,
          ).ok,
        ).toBe(true);
        return result.authorityRef;
      },
      undefined,
      "test-chat-turn",
    );
    if (first === CHAT_TURN_WAIT_CANCELLED) throw new Error("expected a settled turn");
    // A retry of the same accepted message resumes the budget it already spent.
    await runSerializedChatTurn(
      turnDeps,
      "chat-1",
      signal,
      () => {
        expect(registry.registerChat(limited, CEILING, NOW)).toMatchObject({ ok: true });
        expect(
          registry.reserveForChat(
            first,
            limited.subject,
            CEILING,
            { toolCalls: 1, patchBytes: 0 },
            NOW,
          ),
        ).toEqual({ ok: false, reason: "budget-exceeded" });
      },
      undefined,
      "test-chat-turn",
    );

    const revokedTurn = chatTurnAuthority("chat-2", 1);
    await runSerializedChatTurn(
      turnDeps,
      "chat-2",
      signal,
      () => {
        expect(registry.registerChat(revokedTurn, CEILING, NOW)).toMatchObject({ ok: true });
        registry.revokeChatAuthorities("chat-2");
      },
      undefined,
      "test-chat-turn",
    );
    // Settlement never forgets a revocation.
    expect(registry.registerChat(revokedTurn, CEILING, NOW)).toEqual({
      ok: false,
      reason: "revoked",
    });
  });

  it("still refuses a turn when the live bound is reached, and admits it once one settles", async () => {
    const registry = new EditorAgentAuthorityRegistry();
    const turnDeps = deps(registry);
    const signal = new AbortController().signal;
    const hold = deferred();
    const started: Promise<unknown>[] = [];
    const live = Array.from({ length: EDITOR_AGENT_AUTHORITY_MAX_RECORDS }, (_, index) => {
      const admitted = deferred();
      started.push(admitted.promise);
      return runSerializedChatTurn(
        turnDeps,
        `chat-${String(index)}`,
        signal,
        async () => {
          const registered = registry.registerChat(
            chatTurnAuthority(`chat-${String(index)}`, 0),
            CEILING,
            NOW,
          );
          admitted.resolve();
          await hold.promise;
          return registered;
        },
        undefined,
        "test-chat-turn",
      );
    });
    await Promise.all(started);
    expect(registry.registerChat(chatTurnAuthority("chat-over-bound", 0), CEILING, NOW)).toEqual({
      ok: false,
      reason: "invalid",
    });
    hold.resolve();
    for (const turn of await Promise.all(live)) expect(turn).toMatchObject({ ok: true });
    expect(
      registry.registerChat(chatTurnAuthority("chat-over-bound", 0), CEILING, NOW),
    ).toMatchObject({ ok: true });
  });

  it("logs the release and tells a refusal at the bound apart", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const registry = new EditorAgentAuthorityRegistry();
    await runSerializedChatTurn(
      deps(registry),
      "chat-1",
      new AbortController().signal,
      () =>
        registry.registerChat(chatTurnAuthority("chat-1", 0), CEILING, NOW, "turn-correlation-1"),
      undefined,
      "turn-correlation-1",
    );
    const release = sink.events.find(
      (event) => event.op === "chat.tool-authority.operation" && event.extra?.phase === "release",
    );
    expect(release).toMatchObject({
      correlationId: "turn-correlation-1",
      extra: { affectedCount: 1 },
    });

    for (let index = 0; index < EDITOR_AGENT_AUTHORITY_MAX_RECORDS; index++)
      registry.registerChat(chatTurnAuthority(`chat-${String(index)}`, 9), CEILING, NOW);
    registry.registerChat(
      chatTurnAuthority("chat-over-bound", 9),
      CEILING,
      NOW,
      "over-bound-correlation",
    );
    const refused = sink.events.find((event) => event.correlationId === "over-bound-correlation");
    expect(refused?.extra).toMatchObject({
      phase: "register",
      outcome: "invalid",
      readiness: "capacity-reached",
    });
  });
});

describe("a revoked Coding run holds no live capacity (#4931)", () => {
  it("admits 200 sequential Coding runs that each end with revoke", () => {
    const registry = new EditorAgentAuthorityRegistry();
    for (let run = 0; run < 200; run++) {
      const registered = registry.register(codingEnvelope(`run-${String(run)}`), CEILING, NOW);
      expect(registered.ok).toBe(true);
      if (registered.ok) registry.revoke(registered.authorityRef);
    }
  });

  it("keeps refusing over the live bound and keeps a recent revocation answerable", () => {
    const registry = new EditorAgentAuthorityRegistry();
    const first = registry.register(codingEnvelope("run-900"), CEILING, NOW);
    if (!first.ok) throw new Error("expected registration");
    registry.revoke(first.authorityRef);
    for (let run = 0; run < EDITOR_AGENT_AUTHORITY_MAX_RECORDS; run++)
      expect(registry.register(codingEnvelope(`run-${String(1000 + run)}`), CEILING, NOW).ok).toBe(
        true,
      );
    expect(registry.register(codingEnvelope("run-2000"), CEILING, NOW)).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(registry.resolve(first.authorityRef, "/repo", CEILING, NOW)).toEqual({
      ok: false,
      reason: "revoked",
    });
    expect(registry.register(codingEnvelope("run-900"), CEILING, NOW)).toEqual({
      ok: false,
      reason: "revoked",
    });
  });

  // A revoked authority can grant nothing, so it takes no room. Counting it refused every new one
  // after 4,096 revocations within an authority's lifetime, until a restart.
  it("never forgets a revocation and never lets one take the place of a new run", () => {
    const registry = new EditorAgentAuthorityRegistry();
    const oldest = registry.register(codingEnvelope("run-0"), CEILING, NOW);
    if (!oldest.ok) throw new Error("expected registration");
    registry.revoke(oldest.authorityRef);
    for (let run = 1; run <= EDITOR_AGENT_AUTHORITY_MAX_INACTIVE_RECORDS; run++) {
      const registered = registry.register(codingEnvelope(`run-${String(run)}`), CEILING, NOW);
      if (!registered.ok) throw new Error(`expected registration of run ${String(run)}`);
      registry.revoke(registered.authorityRef);
    }
    expect(registry.register(codingEnvelope("run-99999"), CEILING, NOW).ok).toBe(true);
    expect(registry.register(codingEnvelope("run-0"), CEILING, NOW)).toEqual({
      ok: false,
      reason: "revoked",
    });
    expect(registry.resolve(oldest.authorityRef, "/repo", CEILING, NOW)).toEqual({
      ok: false,
      reason: "revoked",
    });
  }, 60_000);

  it("keeps admitting Chat turns after thousands of Chats were deleted", () => {
    const registry = new EditorAgentAuthorityRegistry();
    const deleted = chatTurnAuthority("chat-0", 0);
    expect(registry.registerChat(deleted, CEILING, NOW).ok).toBe(true);
    registry.releaseChatAuthorities("chat-0");
    expect(registry.revokeChatAuthorities("chat-0")).toBe(1);
    for (let chat = 1; chat <= EDITOR_AGENT_AUTHORITY_MAX_INACTIVE_RECORDS; chat++) {
      const id = `chat-${String(chat)}`;
      const registered = registry.registerChat(chatTurnAuthority(id, 0), CEILING, NOW);
      if (!registered.ok) throw new Error(`expected registration of chat ${String(chat)}`);
      registry.releaseChatAuthorities(id);
      registry.revokeChatAuthorities(id);
    }
    expect(registry.registerChat(deleted, CEILING, NOW)).toEqual({ ok: false, reason: "revoked" });
  }, 60_000);
});

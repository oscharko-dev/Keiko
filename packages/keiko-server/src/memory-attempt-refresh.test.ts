// #4698 review: every provider attempt of a Chat turn re-reads the turn's memories at its
// dispatch boundary and sends only the ones that still hold as the turn read them.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  ConversationMemoryContextEntryWire,
  ConversationMemoryResultWire,
  ConversationStandingProfileEntryWire,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type {
  MemoryEdgeId,
  MemoryId,
  MemoryRecord,
  UserId,
} from "@oscharko-dev/keiko-contracts/memory";
import { UNCONFIRMED_MEMORY_UPDATE_REASON } from "@oscharko-dev/keiko-contracts/memory";
import type { GatewayCallRequest } from "@oscharko-dev/keiko-model-gateway";
import type { MemoryRenderedVersion } from "@oscharko-dev/keiko-contracts/memory-workflow-port";
import { DEFAULT_CONTEXT_PROFILE } from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import {
  estimateTokens,
  memorySourceSha256,
  renderMemoryContextEntry,
} from "@oscharko-dev/keiko-memory-retrieval";
import { createMemoryVault, type MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  composeConversationPrompt,
  CONVERSATION_MEMORY_BLOCK_HEADER,
  CONVERSATION_MEMORY_FENCE_START,
  CONVERSATION_USER_BLOCK_HEADER,
  renderStandingProfileBlock,
} from "./conversation-prompt.js";
import { selectGatewayPromptAssembly, type GatewayPromptAssembly } from "./chat-prompt-budget.js";
import { bindChatMemoryRenderedVersion } from "./memory-admission.js";
import {
  memoryAsAssembled,
  memoryResultStillHeld,
  memoryWithdrawnFromTurn,
  withMemoryAttemptRefresh,
} from "./memory-attempt-refresh.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";

const FIRST = "The deploy window is Tuesday morning.";
const SECOND = "Release notes go to the platform channel.";
const PROFILE = "Prefers answers in German.";
const DRAFT = "When do we deploy?";

let dir: string;
let vault: MemoryVaultStore;

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-attempt-refresh-"));
  vault = createMemoryVault({ memoryDir: dir, redactString: (value) => value });
});

afterEach(() => {
  vault.close();
  rmSync(dir, { recursive: true, force: true });
  resetServerLogger();
});

function accepted(id: string, body: string): MemoryRecord {
  const now = Date.now() - 1_000;
  return vault.insertMemory({
    id: id as MemoryId,
    schemaVersion: "1",
    scope: { kind: "user", userId: "local-operator" as UserId },
    // A standing type, so a profile line of it stands in the profile.
    type: "preference",
    body,
    provenance: {
      sourceKind: "explicit-user-instruction",
      capturedAt: now,
      confidence: 1,
      sensitivity: "public",
    },
    validity: { validFrom: now },
    status: "accepted",
    pinned: false,
    tags: [],
    createdAt: now,
    updatedAt: now,
  });
}

// The rendered version is the one production retrieval stamps (`memorySourceSha256`) on the record
// and each earlier value as they read now; an entry whose memory does not read gets none.
function versionOf(
  memoryId: string,
  earlierIds: readonly string[] = [],
): MemoryRenderedVersion | undefined {
  const record = vault.getMemory(memoryId as MemoryId);
  if (record === undefined) return undefined;
  return {
    bodySha256: memorySourceSha256(record),
    earlier: earlierIds.map((earlierId) => {
      const value = vault.getMemory(earlierId as MemoryId);
      if (value === undefined) throw new Error("Expected the earlier value's record.");
      return { memoryId: earlierId as MemoryId, bodySha256: memorySourceSha256(value) };
    }),
  };
}

function entry(
  memoryId: string,
  bodyExcerpt: string,
  earlierIds?: readonly string[],
): ConversationMemoryContextEntryWire {
  const version = versionOf(memoryId, earlierIds);
  const earlierValues = earlierIds?.map(
    (earlierId) => vault.getMemory(earlierId as MemoryId)?.body ?? "",
  );
  return bindChatMemoryRenderedVersion(
    {
      memoryId,
      bodyExcerpt,
      inclusionReason: "relevant",
      sourceKind: "explicit-user-instruction",
      sensitivity: "public",
      confidence: 1,
      status: "accepted",
      capturedAt: 1,
      ...(earlierValues === undefined ? {} : { earlierValues }),
    },
    version,
  );
}

function profileLine(memoryId: string, text: string): ConversationStandingProfileEntryWire {
  return bindChatMemoryRenderedVersion({ memoryId, text }, versionOf(memoryId));
}

function superseded(id: string, body: string, successor: string): void {
  accepted(id, body);
  vault.updateMemory(id as MemoryId, { status: "superseded" }, Date.now());
  vault.insertEdge({
    id: `edge-${id}` as MemoryEdgeId,
    schemaVersion: "1",
    fromMemoryId: id as MemoryId,
    toMemoryId: successor as MemoryId,
    kind: "supersedes",
    createdAt: Date.now(),
  });
}

function memoryResult(
  memories: readonly ConversationMemoryContextEntryWire[],
  profile: readonly ReturnType<typeof profileLine>[] = [],
): ConversationMemoryResultWire {
  return {
    context: {
      enabled: true,
      text:
        memories.length === 0
          ? ""
          : ["# Relevant memories", ...memories.map((item) => renderMemoryContextEntry(item))].join(
              "\n",
            ),
      memories,
      budget: { tokens: 400, used: 40 },
      ...(profile.length === 0 ? {} : { profile: { entries: profile, tokens: 10 } }),
    },
    actions: [],
  };
}

// The turn's prompt as Chat renders it: the profile in the system message, the recalled memories
// fenced in the user message.
function turnRequest(memory: ConversationMemoryResultWire): GatewayCallRequest {
  const profile = renderStandingProfileBlock(
    memory.context.profile?.entries.map((item) => item.text) ?? [],
  );
  return {
    modelId: "chat-model",
    logContext: { correlationId: "corr-attempt-refresh" },
    messages: [
      { role: "system", content: profile === undefined ? "System." : `System.\n\n${profile}` },
      { role: "user", content: composeConversationPrompt(DRAFT, [], memory.context.text) },
    ],
  };
}

function attempt(request: GatewayCallRequest): GatewayCallRequest["messages"] {
  const refresh = request.refreshAttemptMessages;
  if (refresh === undefined) throw new Error("Expected a refresh on the request.");
  return refresh(request.messages);
}

function forget(id: string): void {
  vault.updateMemory(id as MemoryId, { status: "forgotten" }, Date.now());
}

function assembleRankedMemories(memory: ConversationMemoryResultWire): GatewayPromptAssembly {
  const profile = renderStandingProfileBlock(
    memory.context.profile?.entries.map((item) => item.text) ?? [],
  );
  const assembly = selectGatewayPromptAssembly({
    continuityContextText: profile,
    historyPrefix: [],
    historyTurnCount: 0,
    request: { content: DRAFT, discussionMode: undefined },
    profile: DEFAULT_CONTEXT_PROFILE,
    memoryEntries: memory.context.memories,
    documentContext: [],
    redactionSecrets: [],
  });
  if (assembly === undefined) throw new Error("Expected the ranked prompt to fit.");
  return assembly;
}

describe("refreshing a Chat turn's memory at each provider attempt", () => {
  it("leaves the request alone when it carries no memory or Keiko has no vault", () => {
    const empty = turnRequest(memoryResult([]));
    expect(withMemoryAttemptRefresh(vault, memoryResult([]), empty)).toBe(empty);
    const carried = memoryResult([entry("mem-a", FIRST)]);
    const request = turnRequest(carried);
    expect(withMemoryAttemptRefresh(undefined, carried, request)).toBe(request);
  });

  it("sends the same messages while every memory still holds", () => {
    accepted("mem-a", FIRST);
    accepted("mem-p", PROFILE);
    const memory = memoryResult([entry("mem-a", FIRST)], [profileLine("mem-p", PROFILE)]);
    const request = withMemoryAttemptRefresh(vault, memory, turnRequest(memory));
    expect(attempt(request)).toBe(request.messages);
  });

  it("leaves a memory forgotten since the first attempt out of the next one", () => {
    accepted("mem-a", FIRST);
    superseded("mem-monday", "Monday.", "mem-a");
    accepted("mem-b", SECOND);
    const memory = memoryResult([entry("mem-a", FIRST, ["mem-monday"]), entry("mem-b", SECOND)]);
    const original = turnRequest(memory);
    const request = withMemoryAttemptRefresh(vault, memory, original);
    forget("mem-a");
    const user = attempt(request)[1]?.content ?? "";
    expect(user).not.toContain(FIRST);
    expect(user).not.toContain("Monday.");
    expect(user).toBe(
      composeConversationPrompt(DRAFT, [], memoryResult([entry("mem-b", SECOND)]).context.text),
    );
  });

  it.each([false, true])(
    "keeps the surviving copies of equivalent recall and profile entries (multipart: %s)",
    (multipart) => {
      accepted("mem-recall-gone", FIRST);
      accepted("mem-recall-kept", FIRST);
      accepted("mem-recall-also-kept", FIRST);
      accepted("mem-profile-gone", PROFILE);
      accepted("mem-profile-kept", PROFILE);
      const recallKept = [entry("mem-recall-kept", FIRST), entry("mem-recall-also-kept", FIRST)];
      const profileKept = profileLine("mem-profile-kept", PROFILE);
      const memory = memoryResult(
        [entry("mem-recall-gone", FIRST), ...recallKept],
        [profileLine("mem-profile-gone", PROFILE), profileKept],
      );
      const retained = memoryResult(recallKept, [profileKept]);
      const original = turnRequest(memory);
      const image = {
        type: "image_url",
        image_url: { url: "data:image/png;base64,AA==" },
      } as const;
      const withParts = ({ messages, ...request }: GatewayCallRequest): GatewayCallRequest => ({
        ...request,
        messages: messages.map((message) =>
          multipart && message.role === "user"
            ? { ...message, contentParts: [{ type: "text", text: message.content }, image] }
            : message,
        ),
      });
      const request = withMemoryAttemptRefresh(vault, memory, withParts(original));
      expect(attempt(request)).toBe(request.messages);

      forget("mem-recall-gone");
      forget("mem-profile-gone");
      expect(attempt(request)).toEqual(withParts(turnRequest(retained)).messages);
      const delivered = memoryResultStillHeld(vault, memory);
      expect(delivered.context.text).toBe(retained.context.text);
      expect(delivered.context.memories).toEqual(recallKept);
      expect(delivered.context.profile?.entries).toEqual([profileKept]);
    },
  );

  it("keeps the surviving order of separated equivalent provider and disclosure excerpts", () => {
    accepted("mem-a", FIRST);
    accepted("mem-b", SECOND);
    accepted("mem-c", FIRST);
    accepted("profile-a", PROFILE);
    accepted("profile-b", SECOND);
    accepted("profile-c", PROFILE);
    const recalled = [entry("mem-a", FIRST), entry("mem-b", SECOND), entry("mem-c", FIRST)];
    const profile = [
      profileLine("profile-a", PROFILE),
      profileLine("profile-b", SECOND),
      profileLine("profile-c", PROFILE),
    ];
    const memory = memoryResult(recalled, profile);
    const retained = memoryResult(recalled.slice(1), profile.slice(1));
    const assembled = assembleRankedMemories(memory);
    expect(assembled.memoryEntries).toEqual(recalled);
    const carried = memoryAsAssembled(memory, assembled);
    const request = withMemoryAttemptRefresh(vault, carried, {
      modelId: "chat-model",
      messages: assembled.messages,
    });
    expect(attempt(request)).toBe(request.messages);

    forget("mem-a");
    forget("profile-a");
    expect.soft(attempt(request)).toEqual(assembleRankedMemories(retained).messages);
    const delivered = memoryResultStillHeld(vault, carried);
    expect(delivered.context.memories).toEqual(retained.context.memories);
    expect(delivered.context.profile?.entries).toEqual(retained.context.profile?.entries);
    expect(delivered.context.text).toBe(retained.context.text);
  });

  it.each([
    ["edited", { body: "The deploy window is Friday." }],
    ["expired", { validity: { validFrom: 1, validUntil: 2 } }],
  ] as const)("leaves a memory %s since it was read out of the attempt", (_case, patch) => {
    accepted("mem-a", FIRST);
    accepted("mem-b", SECOND);
    const memory = memoryResult([entry("mem-a", FIRST), entry("mem-b", SECOND)]);
    const request = withMemoryAttemptRefresh(vault, memory, turnRequest(memory));
    vault.updateMemory("mem-a" as MemoryId, patch, Date.now());
    expect(attempt(request)[1]?.content).not.toContain(FIRST);
    expect(attempt(request)[1]?.content).toContain(SECOND);
  });

  it.each([
    ["two lines", "Deploy checklist\nrun the smoke suite first"],
    ["a list of its own", "Deploy steps:\n- build\n- run the smoke suite"],
    ["a blank line", "Deploy notes\n\nask the platform team"],
  ])("keeps a recalled memory of %s when another one is left out (#4698)", (_case, body) => {
    accepted("mem-a", FIRST);
    accepted("mem-m", body);
    const memory = memoryResult([entry("mem-a", FIRST), entry("mem-m", body)]);
    const request = withMemoryAttemptRefresh(vault, memory, turnRequest(memory));
    forget("mem-a");
    expect(attempt(request)[1]?.content).toBe(
      composeConversationPrompt(DRAFT, [], memoryResult([entry("mem-m", body)]).context.text),
    );
    const shown = memoryResultStillHeld(vault, memory);
    expect(shown.context.memories.map(({ memoryId }) => memoryId)).toEqual(["mem-m"]);
    expect(shown.context.text).toBe(memoryResult([entry("mem-m", body)]).context.text);
  });

  it("leaves out a pinned unconfirmed update once it is unpinned while the turn waits (#4698)", () => {
    accepted("mem-a", FIRST);
    vault.updateMemory(
      "mem-a" as MemoryId,
      { pinned: true, staleReason: UNCONFIRMED_MEMORY_UPDATE_REASON },
      Date.now(),
    );
    accepted("mem-b", SECOND);
    const memory = memoryResult([entry("mem-a", FIRST), entry("mem-b", SECOND)]);
    const request = withMemoryAttemptRefresh(vault, memory, turnRequest(memory));
    expect(attempt(request)).toBe(request.messages);
    vault.updateMemory("mem-a" as MemoryId, { pinned: false }, Date.now());
    expect(attempt(request)[1]?.content).not.toContain(FIRST);
    expect(attempt(request)[1]?.content).toContain(SECOND);
  });

  it("removes the whole memory block, and its blank line, once no memory is left", () => {
    accepted("mem-a", FIRST);
    const memory = memoryResult([entry("mem-a", FIRST)]);
    const request = withMemoryAttemptRefresh(vault, memory, turnRequest(memory));
    forget("mem-a");
    // The person's message keeps its label; only the memory block and its blank line go.
    expect(attempt(request)[1]?.content).toBe(`${CONVERSATION_USER_BLOCK_HEADER}\n${DRAFT}`);
  });

  it("leaves a forgotten profile fact out of the system message", () => {
    accepted("mem-p", PROFILE);
    accepted("mem-q", "Works in the Berlin office.");
    const memory = memoryResult(
      [],
      [profileLine("mem-p", PROFILE), profileLine("mem-q", "Works in the Berlin office.")],
    );
    const request = withMemoryAttemptRefresh(vault, memory, turnRequest(memory));
    forget("mem-p");
    expect(attempt(request)[0]?.content).toBe(
      `System.\n\n${renderStandingProfileBlock(["Works in the Berlin office."]) ?? ""}`,
    );
    forget("mem-q");
    expect(attempt(request)[0]?.content).toBe("System.");
  });

  it("never sends a memory that no longer held when the request was protected", () => {
    accepted("mem-a", FIRST);
    accepted("mem-b", SECOND);
    const memory = memoryResult([entry("mem-a", FIRST), entry("mem-b", SECOND)]);
    forget("mem-a");
    const request = withMemoryAttemptRefresh(vault, memory, turnRequest(memory));
    expect(attempt(request)[1]?.content).not.toContain(FIRST);
  });

  it("refreshes the text parts of a message with images", () => {
    accepted("mem-a", FIRST);
    accepted("mem-b", SECOND);
    const memory = memoryResult([entry("mem-a", FIRST), entry("mem-b", SECOND)]);
    const base = turnRequest(memory);
    const user = base.messages[1];
    if (user === undefined) throw new Error("Expected a user message.");
    const withImage: GatewayCallRequest = {
      ...base,
      messages: [
        base.messages[0] ?? user,
        {
          ...user,
          contentParts: [
            { type: "text", text: user.content },
            { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
          ],
        },
      ],
    };
    const request = withMemoryAttemptRefresh(vault, memory, withImage);
    forget("mem-a");
    const parts = attempt(request)[1]?.contentParts ?? [];
    expect(JSON.stringify(parts)).not.toContain(FIRST);
    expect(parts[1]).toEqual({
      type: "image_url",
      image_url: { url: "data:image/png;base64,AA==" },
    });
  });

  it("fails the attempt closed when the memory block cannot be told apart", () => {
    accepted("mem-a", FIRST);
    const memory = memoryResult([entry("mem-a", FIRST)]);
    const base = turnRequest(memory);
    const user = base.messages[1]?.content ?? "";
    const doubled: GatewayCallRequest = {
      ...base,
      messages: [
        base.messages[0] ?? { role: "system", content: "" },
        { role: "user", content: `${user}\n\n${user}` },
      ],
    };
    const request = withMemoryAttemptRefresh(vault, memory, doubled);
    forget("mem-a");
    expect(() => attempt(request)).toThrow(/could not leave it out safely/u);
  });

  it("fails the attempt closed when the block holds a memory this turn did not render", () => {
    accepted("mem-a", FIRST);
    const memory = memoryResult([entry("mem-a", FIRST)]);
    const foreign = memoryResult([entry("mem-a", FIRST), entry("mem-x", "A foreign line.")]);
    const request = withMemoryAttemptRefresh(vault, memory, turnRequest(foreign));
    forget("mem-a");
    expect(() => attempt(request)).toThrow(/could not leave it out safely/u);
  });

  it("runs after a refresh the request already had", () => {
    accepted("mem-a", FIRST);
    const memory = memoryResult([entry("mem-a", FIRST)]);
    const order: string[] = [];
    const request = withMemoryAttemptRefresh(vault, memory, {
      ...turnRequest(memory),
      refreshAttemptMessages: (messages) => {
        order.push("earlier");
        return messages;
      },
    });
    forget("mem-a");
    expect(attempt(request)[1]?.content).not.toContain(FIRST);
    expect(order).toEqual(["earlier"]);
  });

  it("records how many memories an attempt left out", () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    accepted("mem-a", FIRST);
    accepted("mem-b", SECOND);
    const memory = memoryResult([entry("mem-a", FIRST), entry("mem-b", SECOND)]);
    const request = withMemoryAttemptRefresh(vault, memory, turnRequest(memory));
    forget("mem-a");
    attempt(request);
    const event = sink.events.find(({ op }) => op === "memory.recall.left-out");
    expect(event?.correlationId).toBe("corr-attempt-refresh");
    expect(
      expectActivityLogProof(
        "memory.recall.left-out.line",
        formatActivityLogProofLine(event ?? {}),
      ),
    ).toMatchObject({ stage: "attempt", outcome: "left-out", leftOutCount: 1 });
  });

  it("records why an attempt whose own memory block is missing was not sent", () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    accepted("mem-a", FIRST);
    const memory = memoryResult([entry("mem-a", FIRST)]);
    const base = turnRequest(memory);
    // This turn's exact block stands where Keiko does not compose it (an assistant message).
    const request = withMemoryAttemptRefresh(vault, memory, {
      ...base,
      messages: [
        base.messages[0] ?? { role: "system", content: "" },
        { role: "assistant", content: base.messages[1]?.content ?? "" },
        { role: "user", content: DRAFT },
      ],
    });
    forget("mem-a");
    expect(() => attempt(request)).toThrow(/could not leave it out safely/u);
    const event = sink.events.find(({ op }) => op === "memory.recall.left-out");
    expect(event?.level).toBe("warn");
    expect(
      expectActivityLogProof(
        "memory.recall.left-out.line",
        formatActivityLogProofLine(event ?? {}),
      ),
    ).toMatchObject({ outcome: "refused", reason: "unknown-fence", leftOutCount: 1 });
  });

  // #4698 review: only Keiko's own blocks are rewritten; the person's text stays as it is.
  it("keeps the person's quote of a gone memory and its block markers, and still sends", () => {
    accepted("mem-a", FIRST);
    accepted("mem-b", SECOND);
    const memory = memoryResult([entry("mem-a", FIRST), entry("mem-b", SECOND)]);
    const rendered = renderMemoryContextEntry(entry("mem-a", FIRST));
    const block = `${CONVERSATION_MEMORY_BLOCK_HEADER}\n${CONVERSATION_MEMORY_FENCE_START}\n${rendered}`;
    const draft = `Earlier you wrote:\n${block}\nWhy?`;
    const request = withMemoryAttemptRefresh(vault, memory, {
      ...turnRequest(memory),
      messages: [
        { role: "system", content: "System." },
        { role: "user", content: `An older question quoting ${rendered}` },
        { role: "assistant", content: `I answered from ${rendered}` },
        { role: "user", content: composeConversationPrompt(draft, [], memory.context.text) },
      ],
    });
    forget("mem-a");
    const sent = attempt(request);
    expect(sent[1]?.content).toContain(rendered);
    expect(sent[2]?.content).toContain(rendered);
    const latest = sent[3]?.content ?? "";
    // The person's quote is there, with its markers escaped by the composer.
    expect(latest).toContain(`Earlier you wrote:\n${CONVERSATION_MEMORY_BLOCK_HEADER}`);
    expect(latest.split(CONVERSATION_MEMORY_FENCE_START)).toHaveLength(2);
    expect(latest).toContain(SECOND);
    expect(latest.indexOf(rendered)).toBeLessThan(latest.indexOf(CONVERSATION_MEMORY_FENCE_START));
  });

  it("passes a call of the turn that carries no memory block unchanged", () => {
    accepted("mem-a", FIRST);
    const memory = memoryResult([entry("mem-a", FIRST)]);
    const judge: GatewayCallRequest = {
      ...turnRequest(memory),
      messages: [
        { role: "system", content: "Judge whether the answer is supported." },
        { role: "user", content: "Claim and evidence." },
      ],
    };
    const request = withMemoryAttemptRefresh(vault, memory, judge);
    forget("mem-a");
    expect(attempt(request)).toEqual(judge.messages);
  });

  it.each([
    ["forgotten", (): boolean => (forget("mem-a"), false)],
    ["switched off", (): boolean => true],
  ] as const)(
    "leaves the answer's delivery as sent when a memory is %s before a fence-free judge (#4698)",
    (_case, change) => {
      accepted("mem-a", FIRST);
      const memory = memoryResult([entry("mem-a", FIRST)]);
      let off = false;
      const answer = withMemoryAttemptRefresh(vault, memory, turnRequest(memory), () => off);
      expect(attempt(answer)[1]?.content).toContain(FIRST);
      off = change();
      const judgeMessages: GatewayCallRequest["messages"] = [
        { role: "system", content: "Judge whether the answer is supported." },
        { role: "user", content: "Claim and evidence." },
      ];
      const judge = withMemoryAttemptRefresh(
        vault,
        memory,
        { ...turnRequest(memory), messages: judgeMessages },
        () => off,
      );
      expect(attempt(judge)).toEqual(judgeMessages);
      expect(memoryWithdrawnFromTurn(memory)).toBe(false);
      expect(memoryResultStillHeld(vault, memory)).toBe(memory);
      // A later answer attempt that carries the memory still leaves it out.
      expect(attempt(answer)[1]?.content).not.toContain(FIRST);
      expect(memoryResultStillHeld(vault, memory).context.memories).toEqual([]);
      expect(memoryWithdrawnFromTurn(memory)).toBe(off);
    },
  );

  it("judges a recalled entry and a profile line of the same memory each on its own", () => {
    accepted("mem-a", FIRST);
    superseded("mem-old", "The deploy window was Monday.", "mem-a");
    const memory = memoryResult(
      [entry("mem-a", FIRST, ["mem-old"])],
      [profileLine("mem-a", FIRST)],
    );
    const request = withMemoryAttemptRefresh(vault, memory, turnRequest(memory));
    // Only the replaced value the recall rendered is gone: the profile line still holds.
    forget("mem-old");
    const sent = attempt(request);
    expect(sent[0]?.content).toContain(FIRST);
    expect(sent[1]?.content).not.toContain(FIRST);
    const shown = memoryResultStillHeld(vault, memory);
    expect(shown.context.memories).toEqual([]);
    expect(shown.context.profile?.entries.map(({ memoryId }) => memoryId)).toEqual(["mem-a"]);
  });

  it("leaves a profile line out once its record no longer stands in the profile", () => {
    accepted("mem-p", PROFILE);
    const memory = memoryResult([], [profileLine("mem-p", PROFILE)]);
    const request = withMemoryAttemptRefresh(vault, memory, turnRequest(memory));
    // A sensitivity-only edit: the body, and so its version, stays the same.
    const record = vault.getMemory("mem-p" as MemoryId);
    if (record === undefined) throw new Error("Expected the profile record.");
    vault.updateMemory(
      "mem-p" as MemoryId,
      { provenance: { ...record.provenance, sensitivity: "confidential" } },
      Date.now(),
    );
    expect(attempt(request)[0]?.content).not.toContain(PROFILE);
    expect(memoryResultStillHeld(vault, memory).context.profile).toMatchObject({
      entries: [],
      tokens: 0,
    });
  });

  it("tells the turn's own fence from an opening quoted in the person's message", () => {
    accepted("mem-a", FIRST);
    accepted("mem-b", SECOND);
    const memory = memoryResult([entry("mem-a", FIRST), entry("mem-b", SECOND)]);
    const quoted = `${CONVERSATION_MEMORY_BLOCK_HEADER}\n${CONVERSATION_MEMORY_FENCE_START}\n`;
    const draft = `Why does my note say ${quoted}here?`;
    const request = withMemoryAttemptRefresh(vault, memory, {
      ...turnRequest(memory),
      messages: [
        { role: "system", content: "System." },
        { role: "user", content: composeConversationPrompt(draft, [], memory.context.text) },
      ],
    });
    forget("mem-a");
    expect(attempt(request)[1]?.content).toBe(
      composeConversationPrompt(draft, [], memoryResult([entry("mem-b", SECOND)]).context.text),
    );
  });

  it("leaves all of the turn's memory out once Memory is switched off while it waits", () => {
    accepted("mem-a", FIRST);
    accepted("mem-p", PROFILE);
    const memory = memoryResult([entry("mem-a", FIRST)], [profileLine("mem-p", PROFILE)]);
    let off = false;
    const request = withMemoryAttemptRefresh(vault, memory, turnRequest(memory), () => off);
    expect(attempt(request)).toBe(request.messages);
    expect(memoryWithdrawnFromTurn(memory)).toBe(false);
    off = true;
    const sent = attempt(request);
    expect(sent[0]?.content).toBe("System.");
    expect(sent[1]?.content).toBe(`${CONVERSATION_USER_BLOCK_HEADER}\n${DRAFT}`);
    expect(memoryWithdrawnFromTurn(memory)).toBe(true);
    expect(memoryResultStillHeld(vault, memory).context.memories).toEqual([]);
  });

  it("leaves a memory out once a value it rendered as history changes", () => {
    accepted("mem-a", FIRST);
    superseded("mem-old", "The deploy window was Monday.", "mem-a");
    accepted("mem-b", SECOND);
    const memory = memoryResult([entry("mem-a", FIRST, ["mem-old"]), entry("mem-b", SECOND)]);
    const request = withMemoryAttemptRefresh(vault, memory, turnRequest(memory));
    forget("mem-old");
    expect(attempt(request)[1]?.content).not.toContain(FIRST);
    // The answer's disclosure follows what the attempt sent.
    expect(
      memoryResultStillHeld(vault, memory).context.memories.map(({ memoryId }) => memoryId),
    ).toEqual(["mem-b"]);
  });

  // #4698 review: only what was rendered is checked, one record each, never the lineage.
  it("keeps a memory whose replaced value it never rendered, whatever became of that value", () => {
    accepted("mem-a", FIRST);
    superseded("mem-old", "The deploy window was Monday.", "mem-a");
    const memory = memoryResult([entry("mem-a", FIRST)]);
    const request = withMemoryAttemptRefresh(vault, memory, turnRequest(memory));
    forget("mem-old");
    expect(attempt(request)).toBe(request.messages);
  });

  it("never sends a memory the turn received without a rendered version", () => {
    accepted("mem-a", FIRST);
    accepted("mem-b", SECOND);
    const unversioned = { ...entry("mem-a", FIRST) };
    const memory = memoryResult([unversioned, entry("mem-b", SECOND)]);
    const request = withMemoryAttemptRefresh(vault, memory, turnRequest(memory));
    expect(attempt(request)[1]?.content).not.toContain(FIRST);
    expect(attempt(request)[1]?.content).toContain(SECOND);
    expect(
      memoryResultStillHeld(vault, memory).context.memories.map(({ memoryId }) => memoryId),
    ).toEqual(["mem-b"]);
  });

  // The version names what the model reads: a decision whose reason changed is a new version.
  it("leaves a decision out once its reason changed", () => {
    accepted("mem-b", SECOND);
    const decided = accepted("mem-d", "We deploy on Tuesdays.");
    vault.updateMemory(
      "mem-d" as MemoryId,
      {
        type: "decision",
        payload: { kind: "key-value", entries: [{ key: "reason", value: "Quiet traffic." }] },
      },
      Date.now(),
    );
    expect(decided.id).toBe("mem-d");
    const memory = memoryResult([
      entry("mem-d", "We deploy on Tuesdays. (reason: Quiet traffic.)"),
      entry("mem-b", SECOND),
    ]);
    const request = withMemoryAttemptRefresh(vault, memory, turnRequest(memory));
    expect(attempt(request)).toBe(request.messages);
    vault.updateMemory(
      "mem-d" as MemoryId,
      { payload: { kind: "key-value", entries: [{ key: "reason", value: "Cheaper builds." }] } },
      Date.now(),
    );
    expect(attempt(request)[1]?.content).not.toContain("We deploy on Tuesdays.");
    expect(attempt(request)[1]?.content).toContain(SECOND);
  });
});

describe("the turn's memory result as its answer shows it", () => {
  it("keeps a memory changed after the last attempt went out with it", () => {
    accepted("mem-a", FIRST);
    const memory = memoryResult([entry("mem-a", FIRST)]);
    const request = withMemoryAttemptRefresh(vault, memory, turnRequest(memory));
    expect(attempt(request)[1]?.content).toContain(FIRST);
    forget("mem-a");
    // The model received it: the disclosure and the receipt say so.
    expect(memoryResultStillHeld(vault, memory)).toBe(memory);
  });

  it("keeps a result whose memories all hold", () => {
    accepted("mem-a", FIRST);
    const memory = memoryResult([entry("mem-a", FIRST)]);
    expect(memoryResultStillHeld(vault, memory)).toBe(memory);
    expect(memoryResultStillHeld(undefined, memory)).toBe(memory);
  });

  it("drops forgotten memories and profile facts, and their text", () => {
    accepted("mem-a", FIRST);
    accepted("mem-b", SECOND);
    accepted("mem-p", PROFILE);
    const memory = memoryResult(
      [entry("mem-a", FIRST), entry("mem-b", SECOND)],
      [profileLine("mem-p", PROFILE)],
    );
    forget("mem-a");
    forget("mem-p");
    const shown = memoryResultStillHeld(vault, memory);
    expect(shown.context.memories.map(({ memoryId }) => memoryId)).toEqual(["mem-b"]);
    const keptText = memoryResult([entry("mem-b", SECOND)]).context.text;
    expect(shown.context.text).toBe(keptText);
    expect(shown.context.budget).toEqual({ tokens: 400, used: estimateTokens(keptText) });
    expect(shown.context.profile).toMatchObject({ entries: [], tokens: 0 });
    forget("mem-b");
    const empty = memoryResultStillHeld(vault, memory).context;
    expect(empty.text).toBe("");
    expect(empty.budget).toEqual({ tokens: 400, used: 0 });
  });

  it("counts only the standing profile lines the provider attempt retained", () => {
    accepted("mem-p", PROFILE);
    accepted("mem-q", SECOND);
    const kept = profileLine("mem-q", SECOND);
    const memory = memoryResult([], [profileLine("mem-p", PROFILE), kept]);
    const protectedRequest = withMemoryAttemptRefresh(vault, memory, turnRequest(memory));
    forget("mem-p");

    expect(attempt(protectedRequest)[0]?.content).not.toContain(PROFILE);
    expect(memoryResultStillHeld(vault, memory).context.profile).toMatchObject({
      entries: [kept],
      tokens: estimateTokens(SECOND),
    });
  });
});

describe("the memory result an assembled prompt carries", () => {
  it("keeps the surviving order of separated equivalent excerpts in assembled context", () => {
    accepted("mem-a", FIRST);
    accepted("mem-b", SECOND);
    accepted("mem-c", FIRST);
    const ranking = [entry("mem-a", FIRST), entry("mem-b", SECOND), entry("mem-c", FIRST)];
    const memory = memoryResult(ranking);
    const retained = memoryResult(ranking.slice(1));
    const assembled = assembleRankedMemories(retained);
    const result = memoryAsAssembled(memory, assembled);
    expect(result.context.memories).toEqual(retained.context.memories);
    expect(result.context.text).toBe(retained.context.text);
    expect(result.context.budget).toEqual({
      tokens: 400,
      used: estimateTokens(retained.context.text),
    });
  });

  it("only keeps one of two equivalent multi-line excerpts when the prompt kept one entry", () => {
    const body = "Deploy steps:\n- build\n- run the smoke suite";
    accepted("mem-a", body);
    accepted("mem-b", body);
    const kept = entry("mem-b", body);
    const memory = memoryResult([entry("mem-a", body), kept]);
    const narrowed = memoryAsAssembled(memory, { memoryEntries: [kept], continuityIncluded: true });
    expect(narrowed.context.memories).toEqual([kept]);
    expect(narrowed.context.text).toBe(memoryResult([kept]).context.text);
  });

  it("keeps a kept multi-line entry whole when the prompt drops another one (#4698)", () => {
    const body = "Deploy steps:\n- build\n- run the smoke suite";
    accepted("mem-a", FIRST);
    accepted("mem-m", body);
    const kept = entry("mem-m", body);
    const memory = memoryResult([entry("mem-a", FIRST), kept]);
    const narrowed = memoryAsAssembled(memory, { memoryEntries: [kept], continuityIncluded: true });
    expect(narrowed.context.text).toBe(memoryResult([kept]).context.text);
  });

  it("keeps only the recalled entries the prompt kept, and the profile only with its context", () => {
    accepted("mem-a", FIRST);
    accepted("mem-b", SECOND);
    accepted("mem-p", PROFILE);
    const kept = entry("mem-a", FIRST);
    const memory = memoryResult([kept, entry("mem-b", SECOND)], [profileLine("mem-p", PROFILE)]);
    const narrowed = memoryAsAssembled(memory, {
      memoryEntries: [kept],
      continuityIncluded: false,
    });
    expect(narrowed.context.memories).toEqual([kept]);
    expect(narrowed.context.text).toContain(FIRST);
    expect(narrowed.context.text).not.toContain(SECOND);
    expect(narrowed.context.profile).toMatchObject({ entries: [], tokens: 0 });
    const trimmed = memoryAsAssembled(memory, { memoryEntries: [], continuityIncluded: true });
    expect(trimmed.context.budget).toEqual({ tokens: 400, used: 0 });
    expect(trimmed.context.profile).toBe(memory.context.profile);
    const whole = memoryAsAssembled(memory, {
      memoryEntries: memory.context.memories,
      continuityIncluded: true,
    });
    expect(whole).toBe(memory);
  });
});

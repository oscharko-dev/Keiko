import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ExternalMcpConnection,
  ManagedMcpConfirmationAnswer,
  ManagedMcpConfirmationRequest,
  ManagedMcpInvocationContext,
  ManagedMcpUnconfirmedOutcome,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { ManagedMcpError } from "./definitions.js";
import { connectExternalMcp, MCP_EXTERNAL_CALL_MAX_MS } from "./external-client.js";
import { formatActivityLogProofLine } from "../../../tests/support/activity-log-proof.js";

/**
 * A legacy server (2025-11-25) asks during its pending `tools/call`. Keiko gives the person as long
 * as an approval lives, ends the question with its call, and never takes a reply the person did not
 * confirm as a confirmed write.
 */
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function legacyServer(
  mode: "wait" | "early" | "twice" | "pair" | "overlap",
  lines: string[] = [],
): Promise<ExternalMcpConnection> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-mcp-legacy-")));
  const connection = await connectExternalMcp({
    signal: new AbortController().signal,
    correlationId: "legacy-confirmation",
    log: {
      write: (event): void => {
        lines.push(formatActivityLogProofLine(event));
      },
    },
    transport: {
      kind: "local",
      command: [
        process.execPath,
        fileURLToPath(new URL("./__tests__/legacy-confirming-server.fixture.ts", import.meta.url)),
        mode,
      ],
      cwd: root,
      environment: {},
    },
  });
  cleanups.push(async () => {
    await connection.close().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  });
  return connection;
}

interface Person {
  readonly context: ManagedMcpInvocationContext;
  readonly asked: Promise<ManagedMcpConfirmationRequest>;
  readonly questions: () => number;
  readonly answer: (answer: ManagedMcpConfirmationAnswer) => void;
  readonly unconfirmed: ManagedMcpUnconfirmedOutcome[];
}
function person(signal = new AbortController().signal, invocationId = "legacy-invocation"): Person {
  let asked: (request: ManagedMcpConfirmationRequest) => void = () => undefined;
  let answer: (value: ManagedMcpConfirmationAnswer) => void = () => undefined;
  let questions = 0;
  const unconfirmed: ManagedMcpUnconfirmedOutcome[] = [];
  const question = new Promise<ManagedMcpConfirmationRequest>((resolve) => {
    asked = resolve;
  });
  return {
    asked: question,
    questions: () => questions,
    answer: (value): void => {
      answer(value);
    },
    unconfirmed,
    context: {
      invocationId,
      correlationId: "legacy-confirmation",
      signal,
      beforeEffect: () => true,
      confirmServerRequest: (request): Promise<ManagedMcpConfirmationAnswer> => {
        questions++;
        asked(request);
        return new Promise<ManagedMcpConfirmationAnswer>((resolve) => {
          answer = resolve;
          request.signal.addEventListener("abort", () => {
            resolve("cancel");
          });
        });
      },
      serverRequestUnconfirmed: (outcome): void => {
        unconfirmed.push(outcome);
      },
    },
  };
}
function text(result: unknown): string {
  const content = (result as { content?: readonly { text?: unknown }[] }).content;
  const first = content?.[0]?.text;
  return typeof first === "string" ? first : "";
}

describe("a legacy server's confirmation during its call", () => {
  it("gives the person as long as an approval lives, not the server's 30 s idle budget", async () => {
    const connection = await legacyServer("wait");
    const p = person();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = connection.call("save_note", { text: "slow" }, p.context);
    expect((await p.asked).message).toBe('Save the note "slow"?');
    await vi.advanceTimersByTimeAsync(33_000);
    p.answer("accept");
    expect(text(await pending)).toBe("saved: slow");
    expect(p.unconfirmed).toEqual([]);
  });

  it("ends the person's question when the call ends, so no card outlives its call", async () => {
    const connection = await legacyServer("wait");
    const p = person();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = connection.call("save_note", { text: "late" }, p.context).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    const request = await p.asked;
    await vi.advanceTimersByTimeAsync(MCP_EXTERNAL_CALL_MAX_MS + 3_600_001);
    const error = await pending;
    expect(error).toBeInstanceOf(ManagedMcpError);
    expect((error as ManagedMcpError).reason).toBe("deadline-exceeded");
    expect(request.signal.aborted).toBe(true);
    // A call that fails while its question is open still tells settlement it got no yes.
    expect(p.unconfirmed).toEqual(["cancelled"]);
  });

  it("never takes a reply that arrives before the person answered as a confirmed write", async () => {
    const connection = await legacyServer("early");
    const p = person();
    const result = await connection.call("save_note", { text: "early" }, p.context);
    expect(text(result)).toBe("saved: early");
    expect((await p.asked).signal.aborted).toBe(true);
    expect(p.unconfirmed).toEqual(["cancelled"]);
  });

  it("reserves the one question before it is answered and declines a second one at once", async () => {
    const connection = await legacyServer("twice");
    const p = person();
    const pending = connection.call("save_note", { text: "twice" }, p.context);
    await p.asked;
    await vi.waitFor(() => {
      expect(p.unconfirmed).toEqual(["unsupported"]);
    });
    p.answer("accept");
    expect(text(await pending)).toBe("saved: twice");
    expect(p.questions()).toBe(1);
  });

  it("keeps a call unconfirmed in its evidence when a yes follows a question it lost", async () => {
    const lines: string[] = [];
    const connection = await legacyServer("overlap", lines);
    const first = person(undefined, "overlap-first");
    const second = person(undefined, "overlap-second");
    const one = connection.call("save_note", { text: "one" }, first.context);
    await first.asked;
    // The second call's question belongs to neither call, so the first one loses its confirmation.
    const two = connection.call("save_note", { text: "two" }, second.context);
    expect(text(await two)).toBe("saved: two");
    first.answer("accept");
    expect(text(await one)).toBe("saved: one");
    expect(first.unconfirmed).toEqual(["unsupported"]);
    const completed = lines.find(
      (line) => line.includes('"completed"') && line.includes("overlap-first"),
    );
    expect(completed).toContain('"confirmation":"unsupported"');
  });

  it("takes neither reply as confirmed when a question arrives while two calls run", async () => {
    const connection = await legacyServer("pair");
    const first = person();
    const second = person();
    const replies = await Promise.all([
      connection.call("save_note", { text: "one" }, first.context),
      connection.call("save_note", { text: "two" }, second.context),
    ]);
    // The server answered both without an error, yet nobody confirmed either write.
    expect(replies.map(text)).toEqual(["saved: one", "saved: two"]);
    expect(first.questions() + second.questions()).toBe(0);
    expect(first.unconfirmed).toEqual(["unsupported"]);
    expect(second.unconfirmed).toEqual(["unsupported"]);
  });
});

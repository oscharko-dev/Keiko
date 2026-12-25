import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  CONNECTED_FIXTURE_TEST_TIMEOUT_MS,
  materializeConnectedFixture,
  runConnectedRetrievalEval,
} from "./grounded-eval-support.js";

// A hung Git in the fixture must fail with its named cause, so the suite outlasts the Git bounds.
vi.setConfig({ testTimeout: CONNECTED_FIXTURE_TEST_TIMEOUT_MS });

// Many equally good passages: whatever orders them shows in the pack.
const FILES = Object.fromEntries(
  ["alpha", "beta", "gamma", "delta"].flatMap((name) => [
    [
      `src/${name}.ts`,
      Array.from(
        { length: 12 },
        (_, index) =>
          `export function ${name}Renew${String(index)}(session: string): string {\n` +
          `  return renewSession(session);\n}\n${"\n".repeat(30)}`,
      ).join(""),
    ],
    [`docs/${name}.md`, `# ${name}\n\nThe session is renewed here.\n\nRenewal ends a session.\n`],
  ]),
);
// What belongs to one chat or one moment, and must not decide which passages the model receives.
const PER_CHAT = new Set(["stableId", "scopeId", "conversationId", "connectedAtMs", "emittedAtMs"]);
const TIMING = new Set(["elapsedMs", "generatedAtMs", "createdAtMs", "assembledAtMs"]);

let root = "";

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-repeatability-")));
  await materializeConnectedFixture(root, FILES);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

async function passagesInChat(chat: number, query: string): Promise<string> {
  const startedAt = 1_700_000_000_000 + chat * 86_400_000;
  const { pack } = await runConnectedRetrievalEval({
    root,
    files: FILES,
    query,
    connection: { scopeId: `cs-chat-${String(chat)}`, connectedAtMs: startedAt - chat * 977 },
    nowMs: () => startedAt,
  });
  return JSON.stringify(pack.files, (key, value: unknown) =>
    PER_CHAT.has(key) || TIMING.has(key) ? undefined : value,
  );
}

describe("a connected folder asked twice", () => {
  it.each(["Which functions call renewSession?", "renewSession"])(
    "gives the model the same passages in the same order in every chat: %s",
    async (query) => {
      const first = await passagesInChat(1, query);
      expect(JSON.parse(first)).not.toHaveLength(0);

      for (const chat of [2, 3, 4]) expect(await passagesInChat(chat, query)).toBe(first);
    },
  );
});

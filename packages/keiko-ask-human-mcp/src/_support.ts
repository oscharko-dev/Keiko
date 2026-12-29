import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AskHumanStore } from "@oscharko-dev/keiko-ask-human";
import { expect } from "vitest";
import { openAskHumanDatabase } from "./database.js";
import { createSqliteAskHumanStore } from "./store.js";

interface TestDatabase {
  readonly db: DatabaseSync;
  readonly store: AskHumanStore;
}

export function tempState(): {
  readonly directory: string;
  readonly open: () => TestDatabase;
  readonly close: () => void;
} {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "keiko-ask-human-")));
  const databases: DatabaseSync[] = [];
  return {
    directory,
    open: (): TestDatabase => {
      const db = openAskHumanDatabase(directory);
      databases.push(db);
      return { db, store: createSqliteAskHumanStore(db) };
    },
    close: (): void => {
      for (const db of databases) if (db.isOpen) db.close();
      rmSync(directory, { force: true, recursive: true });
    },
  };
}

export const question = {
  kind: "needs_source",
  question: "Which team owns billing?",
  why: "The workspace does not name one.",
} as const;

export const model = {
  surface: "standalone",
  runId: "test-run",
  correlationId: "test-call",
} as const;

export function mcpClient(
  origin: string,
  secret: string,
  form = false,
): (method: string, params?: Record<string, unknown>, expectedStatus?: number) => Promise<unknown> {
  let id = 0;
  return async (
    method: string,
    params: Record<string, unknown> = {},
    expectedStatus = 200,
  ): Promise<unknown> => {
    const response = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++id,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": form ? { elicitation: { form: {} } } : {},
          },
        },
      }),
    });
    expect(response.status).toBe(expectedStatus);
    return response.status === 200 ? response.json() : response.status;
  };
}

export function requestId(result: unknown): string {
  expect(result).toMatchObject({ result: { structuredContent: { status: "pending" } } });
  const reply = result as { result: { structuredContent: { requestId: string } } };
  return reply.result.structuredContent.requestId;
}

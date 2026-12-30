import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { loadConfigFromFile, parseGatewayConfig } from "./config.js";
import { findConfiguredCapability, selectConfiguredModel } from "./model-selection.js";
import type { GatewayConfig } from "./types.js";

const provider = (modelId: string): Record<string, unknown> => ({
  modelId,
  baseUrl: "https://gateway.example/v1",
});
const env = {
  KEIKO_MODEL_READY_CHAT_API_KEY: "synthetic-only",
  KEIKO_MODEL_DEPENDENT_API_KEY: "synthetic-override",
};

interface GatewayFixture {
  readonly raw: unknown;
  readonly path: string;
  readonly read: (overrides?: Record<string, string>) => GatewayConfig;
}

function fixture(providers: unknown[], extra: Record<string, unknown> = {}): GatewayFixture {
  const dir = mkdtempSync(join(tmpdir(), "n312-"));
  onTestFinished(() => {
    rmSync(dir, { recursive: true });
  });
  const file = join(dir, "models.json");
  const raw = { providers, ...extra };
  writeFileSync(file, JSON.stringify(raw));
  const read = (overrides: Record<string, string> = {}): GatewayConfig =>
    loadConfigFromFile(
      file,
      { ...env, ...overrides },
      {
        isolateMissingProviderKeys: true,
        secretResolver: () => {
          throw new Error("resolver detail must stay private");
        },
      },
    );
  return { read, raw, path: file };
}

it.each(["first", "last"])("keeps the working model when the missing source comes %s", (order) => {
  const linked = { ...provider("dependent"), apiKeySourceModelId: "missing" };
  const broken = {
    ...provider("missing"),
    apiKeySecretRef: "fixture-ref",
    capability: { kind: "chat", contextWindow: 8192 },
  };
  const ready = { ...provider("ready-chat"), capability: { kind: "chat", contextWindow: 8192 } };
  const entry = fixture(order === "first" ? [broken, ready, linked] : [linked, ready, broken]);
  const config = entry.read();
  expect(config.providers.map((p) => p.modelId)).toEqual(["ready-chat"]);
  expect(selectConfiguredModel(config, { kind: "chat" })).toBe("ready-chat");
  expect(config.capabilities?.map((row) => row.id)).toEqual(["ready-chat"]);
  expect(findConfiguredCapability(config, "missing")).toBeUndefined();
  expect(config.modelsMissingCredentials).toEqual(
    order === "first" ? ["missing", "dependent"] : ["dependent", "missing"],
  );
  expect(() => parseGatewayConfig(entry.raw, env)).toThrow(/apiKey/u);
});

it("restores the original entry on a fresh read and keeps setup strict", () => {
  const entry = fixture([provider("ready-chat"), provider("returning-chat")]);
  expect(() => loadConfigFromFile(entry.path, env)).toThrow("providers[1].apiKey");
  expect(entry.read().modelsMissingCredentials).toEqual(["returning-chat"]);
  const restored = entry.read({ KEIKO_MODEL_RETURNING_CHAT_API_KEY: "synthetic-only" });
  expect(restored.modelsMissingCredentials).toBeUndefined();
  expect(restored.providers.map((row) => row.modelId)).toEqual(["ready-chat", "returning-chat"]);
});

it("never reassigns a missing central embedding model to another credential", () => {
  const alternate = { ...provider("backup-embedding"), capability: { kind: "embedding" } };
  const entry = fixture([alternate, provider("selected-embedding")], {
    retrieval: { embeddingModelId: "selected-embedding" },
  });
  const config = entry.read({ KEIKO_MODEL_BACKUP_EMBEDDING_API_KEY: "synthetic-only" });
  expect(findConfiguredCapability(config, "backup-embedding")?.kind).toBe("embedding");
  expect(selectConfiguredModel(config, { kind: "embedding" })).toBeUndefined();
});

it("does not admit an empty gateway or conceal other validation failures", () => {
  for (const [rows, reason] of [
    [[provider("missing")], /apiKey/],
    [[provider("ready-chat"), provider("dup"), provider("dup")], /duplicate/],
    [[provider("ready-chat"), { ...provider("missing"), baseUrl: "bad" }], /baseUrl/],
    [
      [provider("ready-chat"), { ...provider("linked"), apiKeySourceModelId: "absent" }],
      /independent/,
    ],
    [[provider("ready-chat"), { ...provider("missing"), timeoutMs: -2 }], /timeoutMs/],
  ] as const) {
    const entry = fixture([...rows]);
    expect(entry.read).toThrow(reason);
  }
});

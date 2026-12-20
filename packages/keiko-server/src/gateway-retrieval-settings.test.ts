import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { ServerResponse, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  GATEWAY_RETRIEVAL_SETTINGS_PATH,
  type GatewayEmbeddingChangePreview,
  type GatewayRetrievalSettingsRequest,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-embedding-migration";
import {
  createDefaultEmbeddingCapability,
  type LiteLLMRerankRequest,
  type RerankOutcome,
} from "@oscharko-dev/keiko-model-gateway";

import { buildUiHandlerDeps, currentGatewayConfig, type UiHandlerDeps } from "./deps.js";
import { normalizeDiscoveryPayloadForSetup } from "./gateway-setup.js";
import { matchRoute, type RouteResult } from "./routes.js";

const BASE_URL = "https://retrieval.example.invalid/v1";
const BEFORE = "vectors-primary";
const AFTER = "vectors-secondary";
const RERANKER = "query-ranker";
const tempDirectories: string[] = [];

afterEach(() => {
  for (const directory of tempDirectories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function provider(modelId: string): { modelId: string; baseUrl: string; apiKey: string } {
  return { modelId, baseUrl: BASE_URL, apiKey: "synthetic-retrieval-credential" };
}

function retrievalSettingsFixture(): { deps: UiHandlerDeps; configPath: string } {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-retrieval-settings-"));
  tempDirectories.push(dir);
  const configPath = join(dir, "keiko.config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      providers: [
        provider("work-chat"),
        { ...provider(BEFORE), capability: createDefaultEmbeddingCapability(BEFORE) },
        { ...provider(AFTER), capability: createDefaultEmbeddingCapability(AFTER) },
      ],
      grounding: { maxRerankCandidates: 20 },
    }),
  );
  const deps = buildUiHandlerDeps({
    configPath,
    evidenceDir: join(dir, "evidence"),
    env: {
      KEIKO_PROVIDER_CREDENTIALS_KEY: Buffer.alloc(32, 0x41).toString("base64"),
      KEIKO_OS_KEYCHAIN: "off",
    },
    uiDbPath: join(dir, "ui.db"),
    gatewayEmbeddingProbe: (_config, ids) => Promise.resolve(ids),
    gatewayModelDiscovery: () =>
      Promise.resolve(
        normalizeDiscoveryPayloadForSetup({
          data: [
            { model_name: "work-chat", model_info: { mode: "chat" } },
            { model_name: RERANKER, model_info: { mode: "rerank" } },
          ],
        }),
      ),
  });
  return { deps, configPath };
}

async function changeRoles(
  deps: UiHandlerDeps,
  body: GatewayRetrievalSettingsRequest,
): Promise<RouteResult> {
  const route = matchRoute("POST", GATEWAY_RETRIEVAL_SETTINGS_PATH);
  if (route === undefined || route === "method-not-allowed") return { status: 404, body: {} };
  const req = Readable.from([Buffer.from(JSON.stringify(body), "utf8")]) as IncomingMessage;
  req.complete = true;
  req.method = "POST";
  req.headers = { "content-type": "application/json", "x-keiko-csrf": "1" };
  const result = await route.definition.handler(
    {
      req,
      res: new ServerResponse(req),
      url: new URL(GATEWAY_RETRIEVAL_SETTINGS_PATH, "http://127.0.0.1"),
      params: route.params,
      correlationId: "retrieval-settings-test",
    },
    deps,
  );
  if (typeof result === "symbol") throw new Error("Expected a JSON response.");
  return result;
}

async function previewEmbedding(deps: UiHandlerDeps): Promise<GatewayEmbeddingChangePreview> {
  const preview = await changeRoles(deps, { action: "preview-embedding", modelId: AFTER });
  expect(preview.status).toBe(200);
  expect(preview.body).toMatchObject({
    fromModelId: BEFORE,
    toModelId: AFTER,
    podCount: 0,
    documentCount: 0,
  });
  return preview.body as GatewayEmbeddingChangePreview;
}

describe("central retrieval settings", () => {
  it("leaves durable and active configuration untouched on preview and cancel", async () => {
    const { deps, configPath } = retrievalSettingsFixture();
    try {
      const saved = readFileSync(configPath, "utf8");
      const current = currentGatewayConfig(deps);
      const generation = deps.gatewayConfig?.generation();
      const preview = await previewEmbedding(deps);
      expect(
        (await changeRoles(deps, { action: "cancel-embedding", revision: preview.revision }))
          .status,
      ).toBe(200);
      expect(readFileSync(configPath, "utf8")).toBe(saved);
      expect(currentGatewayConfig(deps)).toBe(current);
      expect(deps.gatewayConfig?.generation()).toBe(generation);
      const stale = await changeRoles(deps, {
        action: "confirm-embedding",
        modelId: AFTER,
        revision: preview.revision,
      });
      expect(stale.status).toBe(409);
    } finally {
      await deps.dispose?.();
    }
  });

  it("requires a fresh preview and saves only the confirmed embedding preference", async () => {
    const { deps, configPath } = retrievalSettingsFixture();
    try {
      const stale = await previewEmbedding(deps);
      const holder = deps.gatewayConfig;
      if (holder === undefined) throw new Error("Expected a runtime holder.");
      holder.set(holder.current(), true);
      expect(
        (
          await changeRoles(deps, {
            action: "confirm-embedding",
            modelId: AFTER,
            revision: stale.revision,
          })
        ).status,
      ).toBe(409);
      const preview = await previewEmbedding(deps);
      const confirmed = await changeRoles(deps, {
        action: "confirm-embedding",
        modelId: AFTER,
        revision: preview.revision,
      });
      expect(confirmed.status).toBe(200);
      expect(confirmed.body).toMatchObject({
        effectiveEmbeddingModelId: AFTER,
        selectedEmbeddingModelId: AFTER,
      });
      const persisted = readFileSync(configPath, "utf8");
      expect(persisted).not.toContain("synthetic-retrieval-credential");
      expect(JSON.parse(persisted) as unknown).toMatchObject({
        retrieval: { embeddingModelId: AFTER },
        grounding: { maxRerankCandidates: 20 },
      });
    } finally {
      await deps.dispose?.();
    }
  });

  it("saves a discovered reranker after successful scores and keeps the accepted configuration on failure", async () => {
    const { deps, configPath } = retrievalSettingsFixture();
    const rerankRequest = vi.fn<(request: LiteLLMRerankRequest) => Promise<RerankOutcome>>();
    rerankRequest.mockResolvedValueOnce({ ok: false, kind: "invalid-response" });
    rerankRequest.mockImplementationOnce((request) =>
      Promise.resolve({
        ok: true,
        value: {
          modelId: request.modelId,
          results: request.documents
            .map((text, index) => ({ index, relevanceScore: text === request.query ? 0.9 : 0.2 }))
            .sort((left, right) => right.relevanceScore - left.relevanceScore),
        },
      }),
    );
    Object.assign(deps, { rerankRequest });
    try {
      const original = readFileSync(configPath, "utf8");
      const settings = { action: "set-reranker", modelId: RERANKER } as const;
      expect((await changeRoles(deps, settings)).status).toBe(409);
      expect(readFileSync(configPath, "utf8")).toBe(original);
      expect((await changeRoles(deps, settings)).status).toBe(200);
      expect(currentGatewayConfig(deps)?.reranker?.modelId).toBe(RERANKER);
      expect(rerankRequest).toHaveBeenCalledTimes(2);
    } finally {
      await deps.dispose?.();
    }
  });
});

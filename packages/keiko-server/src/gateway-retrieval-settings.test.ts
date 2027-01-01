import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { ServerResponse, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  GATEWAY_RETRIEVAL_SETTINGS_PATH,
  type GatewayEmbeddingChangePreview,
  type GatewayRetrievalSettingsRequest,
  type GatewaySetupEmbeddingChangeResponse,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-embedding-migration";
import {
  createDefaultChatCapability,
  createDefaultEmbeddingCapability,
  findConfiguredCapability,
  parseGatewayConfig,
  type GatewayConfig,
  type LiteLLMRerankRequest,
  type ModelCapability,
  type RerankerConfig,
  type RerankOutcome,
} from "@oscharko-dev/keiko-model-gateway";
import type { KnowledgeCapsuleId, KnowledgeSourceId } from "@oscharko-dev/keiko-contracts";
import {
  addSourceToCapsule,
  createCapsule,
  getCapsule,
  readActiveCentralEmbedding,
  readEmbeddingMigrationTarget,
} from "@oscharko-dev/keiko-local-knowledge";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";

import { deferred } from "./_support.js";
import { buildUiHandlerDeps, currentGatewayConfig, type UiHandlerDeps } from "./deps.js";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import {
  captureGatewayConfiguration,
  GatewayStorageRevision,
  readGatewayStorageRevision,
  sameGatewayStorageRevision,
} from "./gateway-configuration-stamp.js";
import {
  liteLlmDiscoveryConnections,
  normalizeDiscoveryPayloadForSetup,
  refreshLiteLlmGatewayCatalog,
} from "./gateway-setup.js";
import {
  activeCentralEmbeddingProvider,
  centralEmbeddingModel,
  configuredEmbeddingModelIds,
  newPodEmbeddingProvider,
} from "./local-knowledge-handlers.js";
import { centralEmbeddingModelOption } from "./local-knowledge-grounded-qa.js";
import { openKnowledgeStoreForDeps } from "./local-knowledge-store-open.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { matchRoute, type RouteResult } from "./routes.js";

const BASE_URL = "https://retrieval.example.invalid/v1";
const BEFORE = "vectors-primary";
const AFTER = "vectors-secondary";
const RERANKER = "query-ranker";
const SETUP_PATH = "/api/gateway/setup";
const tempDirectories: string[] = [];

afterEach(() => {
  resetServerLogger();
  for (const directory of tempDirectories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function captureSelectionLog(): ReturnType<typeof createBufferedServerLogSink> {
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  return sink;
}

function expectSelectionLog(
  sink: ReturnType<typeof captureSelectionLog>,
  outcome: "confirmed" | "cancelled",
  podCount: number,
  documentCount: number,
): void {
  const event = sink.events.find(
    (line) =>
      line.op === "gateway.retrieval.embedding-selection" && line.extra?.outcome === outcome,
  );
  if (event === undefined) throw new Error("Expected a search model selection record.");
  expectActivityLogProof(
    "gateway.retrieval.embedding-selection.line",
    formatActivityLogProofLine(event),
  );
  expect(event).toMatchObject({
    correlationId: "retrieval-settings-test",
    extra: {
      outcome,
      podCount,
      documentCount,
    },
  });
  expect(event.extra?.targetModelIdDigest).toMatch(/^[0-9a-f]{16}$/u);
  expect(JSON.stringify(event)).not.toContain(AFTER);
}

function provider(modelId: string): { modelId: string; baseUrl: string; apiKey: string } {
  return { modelId, baseUrl: BASE_URL, apiKey: "synthetic-retrieval-credential" };
}

interface FixtureGatewayConfig {
  readonly providers: readonly {
    readonly modelId: string;
    readonly baseUrl?: string | undefined;
    readonly apiKey?: string | undefined;
    readonly capability?: ModelCapability;
    readonly tokenCounter?: "litellm";
    readonly catalogOrigin?: "explicit" | "discovered";
  }[];
  readonly capabilities?: readonly ModelCapability[];
  readonly retrieval?: { readonly embeddingModelId: string };
  readonly grounding: { readonly maxRerankCandidates: number };
  readonly reranker?: Omit<RerankerConfig, "apiKey"> & { readonly apiKey?: string | undefined };
  readonly rerankerDisabled?: true;
}

function fixtureGatewayConfig(
  embeddingModels = [BEFORE, AFTER],
  embeddingChoice?: string,
): FixtureGatewayConfig {
  return {
    providers: [
      provider("work-chat"),
      ...embeddingModels.map((id) => ({
        ...provider(id),
        capability: createDefaultEmbeddingCapability(id),
      })),
    ],
    ...(embeddingChoice === undefined ? {} : { retrieval: { embeddingModelId: embeddingChoice } }),
    grounding: { maxRerankCandidates: 20 },
  };
}

function retrievalSettingsFixture(
  env: Readonly<Record<string, string>> = {},
  embeddingChoice?: string,
  saved: FixtureGatewayConfig | null = fixtureGatewayConfig(undefined, embeddingChoice),
): { deps: UiHandlerDeps; configPath: string; reopen: () => UiHandlerDeps } {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-retrieval-settings-"));
  tempDirectories.push(dir);
  const configPath = join(dir, "keiko.config.json");
  if (saved !== null) writeFileSync(configPath, JSON.stringify(saved));
  const reopen = (): UiHandlerDeps =>
    buildUiHandlerDeps({
      configPath,
      evidenceDir: join(dir, "evidence"),
      env: {
        KEIKO_PROVIDER_CREDENTIALS_KEY: Buffer.alloc(32, 0x41).toString("base64"),
        KEIKO_OS_KEYCHAIN: "off",
        ...env,
      },
      uiDbPath: join(dir, "ui.db"),
      gatewaySetupTester: (_config, ids) => Promise.resolve(ids),
      gatewayEmbeddingProbe: (_config, ids) => Promise.resolve(ids),
      gatewayModelDiscovery: () =>
        Promise.resolve(
          normalizeDiscoveryPayloadForSetup({
            data: [
              { model_name: "work-chat", model_info: { mode: "chat" } },
              { model_name: BEFORE, model_info: { mode: "embedding" } },
              { model_name: AFTER, model_info: { mode: "embedding" } },
              { model_name: RERANKER, model_info: { mode: "rerank" } },
            ],
          }),
        ),
    });
  return { deps: reopen(), configPath, reopen };
}

async function changeRoles(
  deps: UiHandlerDeps,
  body: GatewayRetrievalSettingsRequest,
): Promise<RouteResult> {
  return postGateway(deps, GATEWAY_RETRIEVAL_SETTINGS_PATH, body);
}

async function postGateway(deps: UiHandlerDeps, path: string, body: unknown): Promise<RouteResult> {
  const route = matchRoute("POST", path);
  if (route === undefined || route === "method-not-allowed") return { status: 404, body: {} };
  const req = Readable.from([Buffer.from(JSON.stringify(body), "utf8")]) as IncomingMessage;
  req.complete = true;
  req.method = "POST";
  req.headers = { "content-type": "application/json", "x-keiko-csrf": "1" };
  const result = await route.definition.handler(
    {
      req,
      res: new ServerResponse(req),
      url: new URL(path, "http://127.0.0.1"),
      params: route.params,
      correlationId: "retrieval-settings-test",
    },
    deps,
  );
  if (typeof result === "symbol") throw new Error("Expected a JSON response.");
  return result;
}

async function previewEmbedding(
  deps: UiHandlerDeps,
  podCount = 0,
  documentCount = 0,
): Promise<GatewayEmbeddingChangePreview> {
  const preview = await changeRoles(deps, { action: "preview-embedding", modelId: AFTER });
  expect(preview.status).toBe(200);
  expect(preview.body).toMatchObject({
    fromModelId: BEFORE,
    toModelId: AFTER,
    podCount,
    documentCount,
  });
  return preview.body as GatewayEmbeddingChangePreview;
}

function seedExistingPod(
  deps: UiHandlerDeps,
  rootPath: string,
  origin: "managed" | "legacy" = "managed",
): KnowledgeCapsuleId {
  const opened = openKnowledgeStoreForDeps(deps);
  const config = currentGatewayConfig(deps);
  const model = centralEmbeddingModel(config);
  if (model === undefined) throw new Error("Expected an embedding provider.");
  const capsuleId = "existing-knowledge-pod" as KnowledgeCapsuleId;
  const sourceId = "existing-source" as KnowledgeSourceId;
  try {
    // Current Pod creation pins the model before writing the first source. Old stores predate it.
    if (origin === "managed") {
      expect(newPodEmbeddingProvider(config, opened.store, undefined)).toMatchObject({
        ok: true,
        provider: { modelId: BEFORE },
      });
    }
    createCapsule(opened.store, {
      id: capsuleId,
      displayName: "Existing Pod",
      tags: [],
      retrievalEffort: "default",
      outputMode: "answers",
      answerGroundingPolicy: "require-citations",
      lifecycleState: "ready",
      storageReference: "capsules/existing-knowledge-pod",
      embeddingModelIdentity: { ...model, vectorDimensions: 8, vectorMetric: "cosine" },
    });
    addSourceToCapsule(opened.store, capsuleId, {
      id: sourceId,
      displayName: "Synthetic documents",
      tags: [],
      scope: { kind: "folder", rootPath, recursive: true },
    });
    opened.store._internal.db
      .prepare(
        "INSERT INTO documents (id, capsule_id, source_id, document_path, size_bytes, media_type, content_hash, parser_id, parser_version, last_extracted_at, status, safe_display_name) VALUES ('doc-settings', ?, ?, 'note.txt', 12, 'text/plain', 'fixture-hash', 'text', '1', 10, 'extracted', 'note.txt')",
      )
      .run(capsuleId, sourceId);
    expect(activeCentralEmbeddingProvider(config, opened.store)?.modelId).toBe(BEFORE);
    return capsuleId;
  } finally {
    opened.close();
  }
}

describe("Gateway Setup central embedding confirmation", () => {
  it("keeps a credential-filtered gateway read-only without silently switching the search model", async () => {
    const saved = fixtureGatewayConfig(undefined, BEFORE);
    const providers = saved.providers.map(({ modelId, capability }) => ({
      modelId,
      baseUrl: BASE_URL,
      ...(capability === undefined ? {} : { capability }),
    }));
    const { deps, configPath } = retrievalSettingsFixture(
      {
        KEIKO_MODEL_WORK_CHAT_API_KEY: "synthetic-only",
        KEIKO_MODEL_VECTORS_SECONDARY_API_KEY: "synthetic-only",
      },
      undefined,
      { ...saved, providers },
    );
    try {
      const current = currentGatewayConfig(deps);
      expect(current?.modelsMissingCredentials).toEqual([BEFORE]);
      expect(current?.providers.map((row) => row.modelId)).toEqual(["work-chat", AFTER]);
      expect(centralEmbeddingModel(current)).toBeUndefined();
      expect(configuredEmbeddingModelIds(current)).toEqual([]);
      const before = readFileSync(configPath, "utf8");
      const result = await postGateway(deps, SETUP_PATH, replacementSetup(AFTER));
      expect(result.status).toBe(409);
      expect(readFileSync(configPath, "utf8")).toBe(before);
      expect(currentGatewayConfig(deps)).toBe(current);
    } finally {
      await deps.dispose?.();
    }
  });

  it("uses a private Gateway revision and detects edits after saving a role", async () => {
    const { deps, configPath } = retrievalSettingsFixture();
    try {
      const { revision } = await previewEmbedding(deps);
      expect(
        (await changeRoles(deps, { action: "confirm-embedding", revision, modelId: AFTER })).status,
      ).toBe(200);

      const saved = readFileSync(configPath, "utf8");
      const holder = deps.gatewayConfig;
      if (holder === undefined) throw new Error("Expected the configured Gateway.");
      const accepted = holder.storedConfigurationRevision?.();
      expect(accepted).toBeInstanceOf(GatewayStorageRevision);
      expect(captureGatewayConfiguration(holder).storageRevision).toBe(accepted);
      expect(JSON.stringify(accepted)).toBe("{}");
      expect(sameGatewayStorageRevision(accepted, readGatewayStorageRevision(configPath))).toBe(
        true,
      );

      const edited = saved.replace(/\n$/u, " ");
      expect(edited).not.toBe(saved);
      expect(Buffer.byteLength(edited)).toBe(Buffer.byteLength(saved));
      writeFileSync(configPath, edited, "utf8");
      expect(sameGatewayStorageRevision(accepted, readGatewayStorageRevision(configPath))).toBe(
        false,
      );
      expect(await changeRoles(deps, { action: "list-rerankers" })).toMatchObject({
        status: 409,
        body: { error: { code: "GATEWAY_CONFIG_STALE" } },
      });
    } finally {
      await deps.dispose?.();
    }
  });

  it.each([
    { replacement: AFTER, deployments: ["work-chat", AFTER] },
    { replacement: BEFORE, deployments: ["work-chat", BEFORE] },
    { replacement: null, deployments: ["work-chat"] },
  ])(
    "previews an effective binding change to $replacement before writing",
    async ({ replacement, deployments }) => {
      const { deps, configPath } = retrievalSettingsFixture();
      try {
        seedExistingPod(deps, dirname(configPath));
        const original = readFileSync(configPath, "utf8");
        const gatewayBefore = currentGatewayConfig(deps);
        const result = await postGateway(deps, SETUP_PATH, {
          baseUrl: "https://replacement.example.invalid/v1",
          apiKey: "synthetic-replacement-credential",
          deploymentNames: deployments,
          ...(replacement === null ? {} : { embeddingModelIds: [replacement] }),
        });
        expect(result.status).toBe(202);
        expect(result).toMatchObject({
          status: 202,
          body: {
            embeddingChange: {
              fromModelId: BEFORE,
              toModelId: replacement,
              podCount: 1,
              documentCount: 1,
            },
          },
        });
        expect(readFileSync(configPath, "utf8")).toBe(original);
        expect(currentGatewayConfig(deps)).toBe(gatewayBefore);
      } finally {
        await deps.dispose?.();
      }
    },
  );

  it.each([null, BEFORE])(
    "requires consent before removing the explicitly selected embedding and switching to %s",
    async (replacement) => {
      const { deps, configPath } = retrievalSettingsFixture();
      try {
        const { revision } = await previewEmbedding(deps);
        expect(
          (await changeRoles(deps, { action: "confirm-embedding", modelId: AFTER, revision }))
            .status,
        ).toBe(200);
        const accepted = currentGatewayConfig(deps);
        const original = readFileSync(configPath, "utf8");
        const body = {
          baseUrl: BASE_URL,
          apiKey: "synthetic-replacement-credential",
          deploymentNames: replacement === null ? ["work-chat"] : ["work-chat", replacement],
          ...(replacement === null ? {} : { embeddingModelIds: [replacement] }),
        };
        const result = await postGateway(deps, SETUP_PATH, body);
        expect(result.status).toBe(202);
        const { embeddingChange } = result.body as GatewaySetupEmbeddingChangeResponse;
        expect(embeddingChange).toMatchObject({ fromModelId: AFTER, toModelId: replacement });
        expect(currentGatewayConfig(deps)).toBe(accepted);
        expect(readFileSync(configPath, "utf8")).toBe(original);
        const confirmed = await postGateway(deps, SETUP_PATH, {
          ...body,
          embeddingSelection: { action: "confirm", revision: embeddingChange.revision },
        });
        expect(confirmed.status).toBe(200);
        expect(centralEmbeddingModel(currentGatewayConfig(deps))?.modelId ?? null).toBe(
          replacement,
        );
        expect(JSON.parse(readFileSync(configPath, "utf8")) as unknown).not.toHaveProperty(
          "retrieval",
        );
      } finally {
        await deps.dispose?.();
      }
    },
  );

  it("retains the explicit choice when the rebuilt gateway still admits it as an embedding", async () => {
    const { deps, configPath } = retrievalSettingsFixture({}, AFTER);
    try {
      const result = await postGateway(deps, SETUP_PATH, {
        baseUrl: BASE_URL,
        apiKey: "synthetic-replacement-credential",
        deploymentNames: ["work-chat", BEFORE, AFTER],
        embeddingModelIds: [BEFORE, AFTER],
      });
      expect(result.status).toBe(200);
      expect(centralEmbeddingModel(currentGatewayConfig(deps))?.modelId).toBe(AFTER);
      expect(JSON.parse(readFileSync(configPath, "utf8")) as unknown).toMatchObject({
        retrieval: { embeddingModelId: AFTER },
      });
    } finally {
      await deps.dispose?.();
    }
  });

  it("clears the approved choice when its alias remains available only as a chat model", async () => {
    const { deps, configPath } = retrievalSettingsFixture({}, AFTER);
    Object.assign(deps, {
      gatewayModelDiscovery: () =>
        Promise.resolve(
          normalizeDiscoveryPayloadForSetup({
            data: ["work-chat", AFTER].map((model_name) => ({
              model_name,
              model_info: { mode: "chat" },
            })),
          }),
        ),
    });
    try {
      const body = {
        baseUrl: BASE_URL,
        apiKey: "synthetic-replacement-credential",
        deploymentNames: ["work-chat", AFTER],
      };
      const result = await postGateway(deps, SETUP_PATH, body);
      expect(result.status).toBe(202);
      const { embeddingChange } = result.body as GatewaySetupEmbeddingChangeResponse;
      expect(embeddingChange).toMatchObject({ fromModelId: AFTER, toModelId: null });
      expect(
        (
          await postGateway(deps, SETUP_PATH, {
            ...body,
            embeddingSelection: { action: "confirm", revision: embeddingChange.revision },
          })
        ).status,
      ).toBe(200);
      expect(currentGatewayConfig(deps)?.providers.some(({ modelId }) => modelId === AFTER)).toBe(
        true,
      );
      expect(JSON.parse(readFileSync(configPath, "utf8")) as unknown).not.toHaveProperty(
        "retrieval",
      );
    } finally {
      await deps.dispose?.();
    }
  });
});

describe("central retrieval settings", () => {
  it("records an unexpected role update failure with the request correlation", async () => {
    const { deps } = retrievalSettingsFixture();
    const record = vi.fn<(event: ServerDiagnosticRecord) => void>();
    Object.assign(deps, { diagnostics: { record } });
    try {
      const holder = deps.gatewayConfig;
      if (holder?.configured === undefined) throw new Error("Expected a configured gateway.");
      Object.assign(holder, {
        configured: (): never => {
          throw new Error("Synthetic gateway fixture details.");
        },
      });

      expect(await changeRoles(deps, { action: "list-rerankers" })).toMatchObject({
        status: 502,
        body: {
          error: { code: "RETRIEVAL_SETTINGS_FAILED", correlationId: "retrieval-settings-test" },
        },
      });
      expect(record).toHaveBeenCalledOnce();
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: "gateway.retrieval.settings",
          correlationId: "retrieval-settings-test",
          errorClass: "Error",
        }),
      );
      expect(JSON.stringify(record.mock.calls)).not.toContain("Synthetic gateway fixture details.");
    } finally {
      await deps.dispose?.();
    }
  });

  it("leaves durable and active configuration untouched on preview and cancel", async () => {
    const sink = captureSelectionLog();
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
      expectSelectionLog(sink, "cancelled", 0, 0);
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

  it("selects the old Pod model for a question while another connection holds the writer", async () => {
    const { deps, configPath } = retrievalSettingsFixture();
    try {
      seedExistingPod(deps, dirname(configPath), "legacy");
      const env = openKnowledgeStoreForDeps(deps);
      const writer = openKnowledgeStoreForDeps(deps);
      try {
        expect(readActiveCentralEmbedding(env.store)).toBeUndefined();
        env.store._internal.db.exec("PRAGMA busy_timeout = 0");
        writer.store._internal.db.exec("BEGIN IMMEDIATE");
        try {
          expect(centralEmbeddingModelOption(deps, env.store).centralEmbeddingModel?.modelId).toBe(
            BEFORE,
          );
          expect(readActiveCentralEmbedding(env.store)).toBeUndefined();
        } finally {
          writer.store._internal.db.exec("ROLLBACK");
        }
      } finally {
        writer.close();
        env.close();
      }
    } finally {
      await deps.dispose?.();
    }
  });

  it("keeps the active embedding and existing Pod identity until migration is chosen", async () => {
    const sink = captureSelectionLog();
    const { deps, configPath } = retrievalSettingsFixture();
    try {
      const capsuleId = seedExistingPod(deps, dirname(configPath));
      const preview = await previewEmbedding(deps, 1, 1);
      expect(
        (
          await changeRoles(deps, {
            action: "confirm-embedding",
            revision: preview.revision,
            modelId: AFTER,
          })
        ).status,
      ).toBe(200);
      expect(currentGatewayConfig(deps)?.retrieval?.embeddingModelId).toBe(AFTER);
      const store = openKnowledgeStoreForDeps(deps);
      try {
        expect(
          activeCentralEmbeddingProvider(currentGatewayConfig(deps), store.store)?.modelId,
        ).toBe(BEFORE);
        expect(readActiveCentralEmbedding(store.store)?.modelId).toBe(BEFORE);
        expect(getCapsule(store.store, capsuleId)?.embeddingModelIdentity.modelId).toBe(BEFORE);
        expect(readEmbeddingMigrationTarget(store.store)).toBeUndefined();
      } finally {
        store.close();
      }
      expectSelectionLog(sink, "confirmed", 1, 1);
    } finally {
      await deps.dispose?.();
    }
  });

  it("asks for another preview if Pods change while the new model is checked", async () => {
    const { deps, configPath } = retrievalSettingsFixture();
    const started = deferred<undefined>();
    const verified = deferred<readonly string[]>();
    Object.assign(deps, {
      gatewayEmbeddingProbe: () => {
        started.resolve(undefined);
        return verified.promise;
      },
    });
    try {
      const original = readFileSync(configPath, "utf8");
      const preview = await previewEmbedding(deps);
      const result = changeRoles(deps, {
        action: "confirm-embedding",
        revision: preview.revision,
        modelId: AFTER,
      });
      await started.promise;
      seedExistingPod(deps, dirname(configPath));
      verified.resolve([AFTER]);
      expect(await result).toMatchObject({
        status: 409,
        body: { error: { code: "RETRIEVAL_SELECTION_STALE" } },
      });
      expect(readFileSync(configPath, "utf8")).toBe(original);
    } finally {
      verified.resolve([]);
      await deps.dispose?.();
    }
  });

  it("requests a restart when the saved gateway changes during an embedding probe", async () => {
    const { deps, configPath } = retrievalSettingsFixture();
    const edited = readFileSync(configPath, "utf8") + "\n";
    Object.assign(deps, {
      gatewayEmbeddingProbe: (): Promise<readonly string[]> => {
        writeFileSync(configPath, edited);
        return Promise.resolve([AFTER]);
      },
    });
    try {
      const current = currentGatewayConfig(deps);
      const { revision } = await previewEmbedding(deps);
      expect(
        await changeRoles(deps, { action: "confirm-embedding", modelId: AFTER, revision }),
      ).toMatchObject(SAVED_GATEWAY_CHANGED);
      expect(currentGatewayConfig(deps)).toBe(current);
      expect(readFileSync(configPath, "utf8")).toBe(edited);
    } finally {
      await deps.dispose?.();
    }
  });

  it("does not overwrite a gateway file edited after the preview", async () => {
    const { deps, configPath } = retrievalSettingsFixture();
    try {
      const preview = await previewEmbedding(deps);
      const edited = `${readFileSync(configPath, "utf8")}\n`;
      writeFileSync(configPath, edited);
      expect(
        await changeRoles(deps, {
          action: "confirm-embedding",
          revision: preview.revision,
          modelId: AFTER,
        }),
      ).toMatchObject(SAVED_GATEWAY_CHANGED);
      expect(readFileSync(configPath, "utf8")).toBe(edited);
    } finally {
      await deps.dispose?.();
    }
  });

  it("refuses an embedding preview when its alias moved in the saved gateway file", async () => {
    const { deps, configPath } = retrievalSettingsFixture();
    const record = vi.fn<(event: ServerDiagnosticRecord) => void>();
    Object.assign(deps, { diagnostics: { record } });
    try {
      const original = currentGatewayConfig(deps);
      const config = fixtureGatewayConfig();
      const edited = JSON.stringify({
        ...config,
        providers: config.providers.map((candidate) =>
          candidate.modelId === AFTER
            ? { ...candidate, baseUrl: "https://different.example.invalid/v1" }
            : candidate,
        ),
      });
      writeFileSync(configPath, edited);
      expect(
        await changeRoles(deps, { action: "preview-embedding", modelId: AFTER }),
      ).toMatchObject({
        status: 409,
        body: { error: { code: "GATEWAY_CONFIG_STALE" } },
      });
      expect(currentGatewayConfig(deps)).toBe(original);
      expect(readFileSync(configPath, "utf8")).toBe(edited);
      const diagnostic = record.mock.calls.find(
        ([event]) => event.code === "GATEWAY_CONFIG_STALE",
      )?.[0];
      expect(diagnostic).toMatchObject({
        correlationId: "retrieval-settings-test",
        httpStatus: 409,
      });
      expect(JSON.stringify(diagnostic)).not.toContain("different.example.invalid");
    } finally {
      await deps.dispose?.();
    }
  });

  it.each([
    { label: "selection", accepted: undefined, saved: fixtureGatewayConfig(undefined, AFTER) },
    {
      label: "automatic order",
      accepted: BEFORE,
      saved: fixtureGatewayConfig([AFTER, BEFORE], BEFORE),
    },
  ])(
    "refuses to publish a reranker change over a different saved embedding $label",
    async ({ accepted, saved }) => {
      const { deps, configPath } = retrievalSettingsFixture({}, accepted);
      try {
        const original = currentGatewayConfig(deps);
        const edited = JSON.stringify(saved);
        writeFileSync(configPath, edited);
        expect(await changeRoles(deps, { action: "set-reranker", modelId: null })).toMatchObject({
          status: 409,
          body: { error: { code: "GATEWAY_CONFIG_STALE" } },
        });
        expect(currentGatewayConfig(deps)).toBe(original);
        expect(readFileSync(configPath, "utf8")).toBe(edited);
      } finally {
        await deps.dispose?.();
      }
    },
  );

  it("probes the published provider using transient credentials without saving the overrides", async () => {
    const endpoint = "https://environment.example.invalid/v1";
    const apiKey = "synthetic-environment-only-credential";
    const { deps, configPath } = retrievalSettingsFixture({
      KEIKO_MODEL_VECTORS_SECONDARY_BASE_URL: endpoint,
      KEIKO_MODEL_VECTORS_SECONDARY_API_KEY: apiKey,
    });
    const probe = vi.fn<NonNullable<UiHandlerDeps["gatewayEmbeddingProbe"]>>((_config, ids) =>
      Promise.resolve(ids),
    );
    Object.assign(deps, { gatewayEmbeddingProbe: probe });
    try {
      const { revision } = await previewEmbedding(deps);
      expect(
        (await changeRoles(deps, { action: "confirm-embedding", revision, modelId: AFTER })).status,
      ).toBe(200);
      expect(probe).toHaveBeenCalledOnce();
      const probed = probe.mock.calls[0]?.[0].providers.find(({ modelId }) => modelId === AFTER);
      expect(probed).toMatchObject({ baseUrl: endpoint, apiKey });
      expect(currentGatewayConfig(deps)?.providers.find(({ modelId }) => modelId === AFTER)).toBe(
        probed,
      );
      const persisted = readFileSync(configPath, "utf8");
      expect(persisted).not.toContain(apiKey);
      expect(persisted).not.toContain(endpoint);
    } finally {
      await deps.dispose?.();
    }
  });

  it("keeps a catalog-pruned embedding inactive when confirming the Automatic choice", async () => {
    const { deps, configPath } = retrievalSettingsFixture({}, AFTER);
    try {
      const holder = deps.gatewayConfig;
      const configured = holder?.configured?.();
      if (holder === undefined || configured === undefined)
        throw new Error("Expected a gateway catalog.");
      const active = {
        ...configured,
        providers: configured.providers.filter(({ modelId }) => modelId !== BEFORE),
        capabilities: configured.capabilities?.filter(({ id }) => id !== BEFORE),
      };
      expect(holder.replaceCatalog?.(active, holder.generation())).toBe(true);
      const preview = await changeRoles(deps, { action: "preview-embedding", modelId: null });
      expect(preview.status).toBe(200);
      const { revision, toModelId } = preview.body as GatewayEmbeddingChangePreview;
      expect(toModelId).toBe(AFTER);
      const confirm = await changeRoles(deps, {
        action: "confirm-embedding",
        revision,
        modelId: null,
      });
      expect(confirm.status).toBe(200);
      expect(centralEmbeddingModel(holder.current())?.modelId).toBe(AFTER);
      expect(holder.current()?.providers.some(({ modelId }) => modelId === BEFORE)).toBe(false);
      expect(JSON.parse(readFileSync(configPath, "utf8")) as unknown).not.toHaveProperty(
        "retrieval",
      );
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
      expect((await changeRoles(deps, { action: "set-reranker", modelId: null })).status).toBe(200);
      expect(currentGatewayConfig(deps)?.reranker).toBeUndefined();
      expect(JSON.parse(readFileSync(configPath, "utf8")) as unknown).toMatchObject({
        rerankerDisabled: true,
      });
      expect(rerankRequest).toHaveBeenCalledTimes(2);
    } finally {
      await deps.dispose?.();
    }
  });

  it("discards a cancelled Setup change and rejects a replay without changing the prior index", async () => {
    const { deps, configPath } = retrievalSettingsFixture();
    const sink = captureSelectionLog();
    try {
      const capsuleId = seedExistingPod(deps, dirname(configPath));
      const gatewayBefore = currentGatewayConfig(deps);
      const original = readFileSync(configPath, "utf8");
      const preview = await previewSetupChange(deps);
      const { revision } = preview.embeddingChange;
      expect(
        await postGateway(deps, SETUP_PATH, { embeddingSelection: { action: "cancel", revision } }),
      ).toMatchObject({ status: 200, body: { cancelled: true } });
      expectSelectionLog(sink, "cancelled", 1, 1);
      expect((await confirmSetupChange(deps, revision)).status).toBe(409);
      expect(readFileSync(configPath, "utf8")).toBe(original);
      expect(currentGatewayConfig(deps)).toBe(gatewayBefore);
      const opened = openKnowledgeStoreForDeps(deps);
      try {
        expect(getCapsule(opened.store, capsuleId)?.embeddingModelIdentity.modelId).toBe(BEFORE);
        expect(readEmbeddingMigrationTarget(opened.store)).toBeUndefined();
      } finally {
        opened.close();
      }
    } finally {
      await deps.dispose?.();
    }
  });

  it("publishes a newly verified Setup submission only for its previously approved model", async () => {
    const { deps, configPath } = retrievalSettingsFixture();
    const sink = captureSelectionLog();
    try {
      seedExistingPod(deps, dirname(configPath));
      const { embeddingChange } = await previewSetupChange(deps);
      expect((await confirmSetupChange(deps, embeddingChange.revision, BEFORE)).status).toBe(409);
      expect(centralEmbeddingModel(currentGatewayConfig(deps))?.modelId).toBe(BEFORE);
      expect((await confirmSetupChange(deps, embeddingChange.revision)).status).toBe(200);
      expect(centralEmbeddingModel(currentGatewayConfig(deps))?.modelId).toBe(AFTER);
      expectSelectionLog(sink, "confirmed", 1, 1);
      expect((await confirmSetupChange(deps, embeddingChange.revision)).status).toBe(409);
    } finally {
      await deps.dispose?.();
    }
  });

  it("rejects a Setup preview when the Pod inventory changes during verification", async () => {
    const { deps, configPath } = retrievalSettingsFixture();
    const started = deferred<undefined>();
    const verified = deferred<readonly string[]>();
    try {
      const original = readFileSync(configPath, "utf8");
      const { embeddingChange } = await previewSetupChange(deps);
      Object.assign(deps, {
        gatewayEmbeddingProbe: () => {
          started.resolve(undefined);
          return verified.promise;
        },
      });
      const result = confirmSetupChange(deps, embeddingChange.revision);
      await started.promise;
      seedExistingPod(deps, dirname(configPath));
      verified.resolve([AFTER]);
      expect((await result).status).toBe(409);
      expect(readFileSync(configPath, "utf8")).toBe(original);
    } finally {
      verified.resolve([]);
      await deps.dispose?.();
    }
  });
});

function replacementSetup(modelId: string): Record<string, unknown> {
  return {
    baseUrl: "https://replacement.example.invalid/v1",
    apiKey: "synthetic-replacement-credential",
    deploymentNames: ["work-chat", modelId],
    embeddingModelIds: [modelId],
  };
}

async function previewSetupChange(
  deps: UiHandlerDeps,
): Promise<GatewaySetupEmbeddingChangeResponse> {
  const preview = await postGateway(deps, SETUP_PATH, replacementSetup(AFTER));
  expect(preview.status).toBe(202);
  return preview.body as GatewaySetupEmbeddingChangeResponse;
}

function confirmSetupChange(
  deps: UiHandlerDeps,
  revision: string,
  modelId = AFTER,
): Promise<RouteResult> {
  return postGateway(deps, SETUP_PATH, {
    ...replacementSetup(modelId),
    embeddingSelection: { action: "confirm", revision },
  });
}

const FILE_RERANKER = {
  modelId: RERANKER,
  api: "cohere",
  baseUrl: BASE_URL,
  apiKey: "synthetic-stored-reranker-credential",
  timeoutMs: 1_000,
} as const satisfies RerankerConfig;

const SAVED_GATEWAY_CHANGED = {
  status: 409,
  body: { error: { code: "GATEWAY_CONFIG_STALE", correlationId: "retrieval-settings-test" } },
};

const STALE_GATEWAY_RESULT = {
  status: 409,
  body: { error: { code: "RETRIEVAL_SELECTION_STALE" } },
};

describe("Roles rehydrates accepted environment-backed declarations", () => {
  const endpoint = "https://temporary-search.example.invalid/v1";
  const apiKey = "synthetic-environment-search-key";
  it.each([
    {
      source: "per-model credential",
      env: { KEIKO_MODEL_VECTORS_SECONDARY_API_KEY: apiKey },
      patch: { apiKey: undefined },
      omitted: "apiKeySecretRef",
    },
    {
      source: "per-model endpoint",
      env: { KEIKO_MODEL_VECTORS_SECONDARY_BASE_URL: endpoint },
      patch: { baseUrl: undefined },
      omitted: "baseUrl",
    },
    {
      source: "default endpoint",
      env: { KEIKO_DEFAULT_BASE_URL: endpoint },
      patch: { baseUrl: undefined },
      omitted: "baseUrl",
    },
  ])(
    "picks a search model with its $source without materializing it on disk",
    async ({ env, patch, omitted }) => {
      const saved = fixtureGatewayConfig();
      const { deps, configPath } = retrievalSettingsFixture(env, undefined, {
        ...saved,
        providers: saved.providers.map((candidate) =>
          candidate.modelId === AFTER ? { ...candidate, ...patch } : candidate,
        ),
      });
      try {
        expect((await changeRoles(deps, { action: "list-rerankers" })).status).toBe(200);
        const { revision } = await previewEmbedding(deps);
        expect(
          (await changeRoles(deps, { action: "confirm-embedding", revision, modelId: AFTER }))
            .status,
        ).toBe(200);
        const bytes = readFileSync(configPath, "utf8");
        const published = JSON.parse(bytes) as FixtureGatewayConfig;
        expect(published.retrieval?.embeddingModelId).toBe(AFTER);
        expect(
          published.providers.find((candidate) => candidate.modelId === AFTER),
        ).not.toHaveProperty(omitted);
        expect(bytes).not.toContain(endpoint);
        expect(bytes).not.toContain(apiKey);
        expect((await changeRoles(deps, { action: "list-rerankers" })).status).toBe(200);
      } finally {
        await deps.dispose?.();
      }
    },
  );

  it("keeps an environment-owned reranker credential through an embedding save", async () => {
    const { deps, configPath } = retrievalSettingsFixture(
      { KEIKO_RERANKER_API_KEY: apiKey },
      undefined,
      {
        ...fixtureGatewayConfig(),
        reranker: { ...FILE_RERANKER, apiKey: undefined },
      },
    );
    try {
      const { revision } = await previewEmbedding(deps);
      expect(
        (await changeRoles(deps, { action: "confirm-embedding", revision, modelId: AFTER })).status,
      ).toBe(200);
      const bytes = readFileSync(configPath, "utf8");
      expect(bytes).not.toContain(apiKey);
      expect(JSON.parse(bytes) as unknown).toMatchObject({
        reranker: { modelId: RERANKER, baseUrl: BASE_URL },
      });
      expect(currentGatewayConfig(deps)?.reranker?.apiKey).toBe(apiKey);
    } finally {
      await deps.dispose?.();
    }
  });
});

async function refreshWithNewEmbedding(
  deps: UiHandlerDeps,
  modelId: string,
): Promise<GatewayConfig> {
  const config = currentGatewayConfig(deps);
  const connection = config === undefined ? undefined : liteLlmDiscoveryConnections(config)[0];
  if (connection === undefined) throw new Error("Expected a discoverable Gateway connection.");
  const discovery = deferred<ReturnType<typeof normalizeDiscoveryPayloadForSetup>>();
  Object.assign(deps, { gatewayModelDiscovery: () => discovery.promise });
  const refresh = refreshLiteLlmGatewayCatalog(
    deps,
    connection,
    new AbortController().signal,
    "retrieval-catalog-refresh-test",
  );
  discovery.resolve(
    normalizeDiscoveryPayloadForSetup({
      data: [
        { model_name: "work-chat", model_info: { mode: "chat", max_input_tokens: 1024 } },
        { model_name: BEFORE, model_info: { mode: "embedding" } },
        { model_name: AFTER, model_info: { mode: "embedding" } },
        { model_name: modelId, model_info: { mode: "embedding" } },
        { model_name: RERANKER, model_info: { mode: "rerank" } },
      ],
    }),
  );
  expect(await refresh).toMatchObject({ succeeded: true });
  const observed = currentGatewayConfig(deps);
  if (observed === undefined) throw new Error("Expected the refreshed Gateway catalog.");
  return observed;
}

describe("Roles supports refreshed catalogs", () => {
  function automaticCatalogSource(
    overrides: { readonly baseUrl?: string | undefined; readonly apiKey?: string | undefined } = {},
  ): FixtureGatewayConfig {
    return {
      ...fixtureGatewayConfig([]),
      providers: [
        {
          ...provider("work-chat"),
          ...overrides,
          tokenCounter: "litellm",
          catalogOrigin: "discovered",
        },
      ],
    };
  }

  async function confirmSearchChoice(
    deps: UiHandlerDeps,
    modelId: string | null,
    expected: string,
  ): Promise<void> {
    const preview = await changeRoles(deps, { action: "preview-embedding", modelId });
    expect(preview).toMatchObject({ status: 200, body: { toModelId: expected } });
    const { revision } = preview.body as GatewayEmbeddingChangePreview;
    expect(
      (await changeRoles(deps, { action: "confirm-embedding", modelId, revision })).status,
    ).toBe(200);
  }

  it.each([false, true])(
    "keeps Automatic order across restart (environment credential: %s)",
    async (environmentCredential) => {
      const settings: Readonly<Record<string, string>> = environmentCredential
        ? { KEIKO_MODEL_WORK_CHAT_API_KEY: "synthetic-catalog-key" }
        : {};
      const source = automaticCatalogSource(environmentCredential ? { apiKey: undefined } : {});
      const fixture = retrievalSettingsFixture(settings, undefined, source);
      let deps = fixture.deps;
      try {
        await deps.waitForStartupGatewayCatalog?.();
        expect(configuredEmbeddingModelIds(currentGatewayConfig(deps))).toEqual([BEFORE, AFTER]);
        await confirmSearchChoice(deps, AFTER, AFTER);
        await confirmSearchChoice(deps, null, BEFORE);
        const saved = JSON.parse(readFileSync(fixture.configPath, "utf8")) as FixtureGatewayConfig;
        expect(saved.retrieval).toBeUndefined();
        await deps.dispose?.();
        deps = fixture.reopen();
        await deps.waitForStartupGatewayCatalog?.();
        expect(configuredEmbeddingModelIds(currentGatewayConfig(deps))).toEqual([BEFORE, AFTER]);
        expect(centralEmbeddingModel(currentGatewayConfig(deps))?.modelId).toBe(BEFORE);
        expect(saved.providers.map(({ modelId }) => modelId)).toEqual(["work-chat", BEFORE, AFTER]);
      } finally {
        await deps.dispose?.();
      }
    },
  );

  it("keeps an unneeded later alias in the discovered catalog", async () => {
    const fixture = retrievalSettingsFixture({}, undefined, automaticCatalogSource());
    const { deps, configPath } = fixture;
    try {
      await deps.waitForStartupGatewayCatalog?.();
      await confirmSearchChoice(deps, BEFORE, BEFORE);
      const saved = JSON.parse(readFileSync(configPath, "utf8")) as FixtureGatewayConfig;
      expect(saved.providers.map(({ modelId }) => modelId)).toEqual(["work-chat", BEFORE]);
      expect(configuredEmbeddingModelIds(currentGatewayConfig(deps))).toEqual([BEFORE, AFTER]);
    } finally {
      await deps.dispose?.();
    }
  });

  it.each([
    {
      source: "endpoint override",
      env: { KEIKO_MODEL_WORK_CHAT_BASE_URL: "https://temporary.example.invalid/v1" },
      declaration: {},
    },
    {
      source: "header override",
      env: { KEIKO_MODEL_WORK_CHAT_API_KEY_HEADER_NAME: "x-api-key" },
      declaration: {},
    },
    {
      source: "environment-only endpoint",
      env: { KEIKO_MODEL_WORK_CHAT_BASE_URL: "https://temporary.example.invalid/v1" },
      declaration: { baseUrl: undefined },
    },
  ])(
    "rejects saved role changes on an alias with a temporary $source",
    async ({ env, declaration }) => {
      const { deps, configPath } = retrievalSettingsFixture(
        env,
        undefined,
        automaticCatalogSource(declaration),
      );
      try {
        await deps.waitForStartupGatewayCatalog?.();
        const current = currentGatewayConfig(deps);
        const bytes = readFileSync(configPath, "utf8");
        expect(configuredEmbeddingModelIds(current)).toContain(AFTER);
        const probe = vi.fn<NonNullable<UiHandlerDeps["gatewayEmbeddingProbe"]>>((_config, ids) =>
          Promise.resolve(ids),
        );
        Object.assign(deps, { gatewayEmbeddingProbe: probe });
        expect(
          await changeRoles(deps, { action: "preview-embedding", modelId: AFTER }),
        ).toMatchObject({
          status: 409,
          body: { error: { code: "EMBEDDING_CONNECTION_UNAVAILABLE" } },
        });
        expect(
          await changeRoles(deps, { action: "set-reranker", modelId: RERANKER }),
        ).toMatchObject({
          status: 409,
          body: { error: { code: "RERANKER_CONNECTION_UNAVAILABLE" } },
        });
        expect(probe).not.toHaveBeenCalled();
        expect(currentGatewayConfig(deps)).toBe(current);
        expect(readFileSync(configPath, "utf8")).toBe(bytes);
      } finally {
        await deps.dispose?.();
      }
    },
  );

  it("accepts the default Chat capability materialized at startup", async () => {
    const saved = fixtureGatewayConfig();
    const { deps, configPath } = retrievalSettingsFixture({}, undefined, {
      ...saved,
      providers: saved.providers.map((candidate) =>
        candidate.modelId === "work-chat" ? { ...candidate, tokenCounter: "litellm" } : candidate,
      ),
    });
    try {
      const bytes = readFileSync(configPath, "utf8");
      await deps.waitForStartupGatewayCatalog?.();
      expect(currentGatewayConfig(deps)?.capabilities?.some(({ id }) => id === "work-chat")).toBe(
        true,
      );
      await previewEmbedding(deps);
      expect(readFileSync(configPath, "utf8")).toBe(bytes);
    } finally {
      await deps.dispose?.();
    }
  });

  it("accepts a source whose capabilities use a different order than its providers", async () => {
    const { deps } = retrievalSettingsFixture({}, undefined, {
      ...fixtureGatewayConfig(),
      providers: [provider("work-chat"), provider(BEFORE), provider(AFTER)],
      capabilities: [
        createDefaultEmbeddingCapability(AFTER),
        createDefaultChatCapability("work-chat"),
        createDefaultEmbeddingCapability(BEFORE),
      ],
    });
    try {
      await previewEmbedding(deps);
      expect((await changeRoles(deps, { action: "list-rerankers" })).status).toBe(200);
    } finally {
      await deps.dispose?.();
    }
  });

  it("keeps observed capabilities and new aliases when publishing either role after a delayed refresh", async () => {
    const saved = fixtureGatewayConfig();
    const { deps, configPath } = retrievalSettingsFixture({}, undefined, {
      ...saved,
      reranker: FILE_RERANKER,
      providers: saved.providers.map((candidate) => ({
        ...candidate,
        capability: candidate.capability ?? createDefaultChatCapability(candidate.modelId),
        tokenCounter: "litellm",
        catalogOrigin: "discovered",
      })),
    });
    try {
      const bytes = readFileSync(configPath, "utf8");
      await deps.waitForStartupGatewayCatalog?.();
      const stale = await previewEmbedding(deps);
      const newlyDiscovered = "vectors-discovered";
      const observed = await refreshWithNewEmbedding(deps, newlyDiscovered);
      expect(findConfiguredCapability(observed, "work-chat")?.contextWindow).toBe(1024);
      expect(observed.providers.map(({ modelId }) => modelId)).toContain(newlyDiscovered);
      expect(readFileSync(configPath, "utf8")).toBe(bytes);
      expect(
        await changeRoles(deps, {
          action: "confirm-embedding",
          modelId: AFTER,
          revision: stale.revision,
        }),
      ).toMatchObject(STALE_GATEWAY_RESULT);
      const choices = await changeRoles(deps, { action: "list-rerankers" });
      expect(choices).toMatchObject({ status: 200, body: { modelIds: [RERANKER] } });
      const preview = await changeRoles(deps, {
        action: "preview-embedding",
        modelId: newlyDiscovered,
      });
      expect(preview).toMatchObject({ status: 200, body: { toModelId: newlyDiscovered } });
      const { revision } = preview.body as GatewayEmbeddingChangePreview;
      expect(
        (
          await changeRoles(deps, {
            action: "confirm-embedding",
            modelId: newlyDiscovered,
            revision,
          })
        ).status,
      ).toBe(200);
      expect((await changeRoles(deps, { action: "set-reranker", modelId: null })).status).toBe(200);
      const next = currentGatewayConfig(deps);
      expect(next?.capabilities).toEqual(observed.capabilities);
      expect(next?.providers).toEqual(observed.providers);
      expect(centralEmbeddingModel(next)?.modelId).toBe(newlyDiscovered);
      expect(next?.rerankerDisabled).toBe(true);
      expect(next?.reranker).toBeUndefined();
      const stored = JSON.parse(readFileSync(configPath, "utf8")) as FixtureGatewayConfig;
      expect(stored.retrieval).toEqual({ embeddingModelId: newlyDiscovered });
      expect(stored.providers.find(({ modelId }) => modelId === newlyDiscovered)).toMatchObject({
        apiKeySourceModelId: "work-chat",
      });
    } finally {
      await deps.dispose?.();
    }
  });
});

describe("Roles rejects unaccepted saved configuration", () => {
  const baseline = fixtureGatewayConfig();
  const withReranker = { ...baseline, reranker: FILE_RERANKER };

  it.each([
    { label: "a newly configured reranker", before: baseline, changed: withReranker },
    { label: "a removed reranker", before: withReranker, changed: baseline },
    {
      label: "a moved reranker",
      before: withReranker,
      changed: {
        ...baseline,
        reranker: { ...FILE_RERANKER, baseUrl: "https://different.example.invalid/v1" },
      },
    },
    {
      label: "reranker Off",
      before: baseline,
      changed: { ...baseline, rerankerDisabled: true } as const,
    },
    {
      label: "different grounding limits",
      before: baseline,
      changed: { ...baseline, grounding: { maxRerankCandidates: 24 } },
    },
    {
      label: "a moved Chat provider",
      before: baseline,
      changed: {
        ...baseline,
        providers: baseline.providers.map((candidate) =>
          candidate.modelId === "work-chat"
            ? { ...candidate, baseUrl: "https://different.example.invalid/v1" }
            : candidate,
        ),
      },
    },
  ])("rejects $label before either role can publish it", async ({ before, changed }) => {
    const { deps, configPath } = retrievalSettingsFixture({}, undefined, before);
    try {
      const current = currentGatewayConfig(deps);
      const edited = JSON.stringify(changed);
      writeFileSync(configPath, edited);
      const preview = await changeRoles(deps, { action: "preview-embedding", modelId: AFTER });
      const off = await changeRoles(deps, { action: "set-reranker", modelId: null });
      const list = await changeRoles(deps, { action: "list-rerankers" });
      for (const result of [preview, off, list])
        expect(result).toMatchObject(SAVED_GATEWAY_CHANGED);
      expect(currentGatewayConfig(deps)).toBe(current);
      expect(readFileSync(configPath, "utf8")).toBe(edited);
    } finally {
      await deps.dispose?.();
    }
  });

  it("refuses role changes after the previously loaded gateway file is removed", async () => {
    const { deps, configPath } = retrievalSettingsFixture();
    try {
      const current = currentGatewayConfig(deps);
      rmSync(configPath);
      const preview = await changeRoles(deps, { action: "preview-embedding", modelId: AFTER });
      const off = await changeRoles(deps, { action: "set-reranker", modelId: null });
      for (const result of [preview, off]) expect(result).toMatchObject(SAVED_GATEWAY_CHANGED);
      expect(currentGatewayConfig(deps)).toBe(current);
      expect(existsSync(configPath)).toBe(false);
    } finally {
      await deps.dispose?.();
    }
  });

  it("allows the accepted in-memory gateway to save its first file", async () => {
    const { deps, configPath } = retrievalSettingsFixture({}, undefined, null);
    try {
      deps.gatewayConfig?.set(parseGatewayConfig(fixtureGatewayConfig()), true);
      expect(existsSync(configPath)).toBe(false);
      const { revision } = await previewEmbedding(deps);
      expect(
        (await changeRoles(deps, { action: "confirm-embedding", modelId: AFTER, revision })).status,
      ).toBe(200);
      expect(existsSync(configPath)).toBe(true);
      rmSync(configPath);
      const preview = await changeRoles(deps, { action: "preview-embedding", modelId: BEFORE });
      expect(preview).toMatchObject(SAVED_GATEWAY_CHANGED);
    } finally {
      await deps.dispose?.();
    }
  });

  it("keeps reranker environment overrides out of an embedding-only save", async () => {
    const { deps, configPath } = retrievalSettingsFixture(
      {
        KEIKO_RERANKER_MODEL_ID: "temporary-ranker",
        KEIKO_RERANKER_API: "tei",
        KEIKO_RERANKER_TIMEOUT_MS: "7788",
      },
      undefined,
      withReranker,
    );
    try {
      const { revision } = await previewEmbedding(deps);
      expect(
        (await changeRoles(deps, { action: "confirm-embedding", modelId: AFTER, revision })).status,
      ).toBe(200);
      expect(currentGatewayConfig(deps)?.reranker).toMatchObject({
        modelId: "temporary-ranker",
        api: "tei",
        timeoutMs: 7_788,
      });
      expect(JSON.parse(readFileSync(configPath, "utf8")) as unknown).toMatchObject({
        reranker: { modelId: RERANKER, api: "cohere", timeoutMs: 1_000 },
      });
    } finally {
      await deps.dispose?.();
    }
  });
});

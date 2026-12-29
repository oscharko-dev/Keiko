import { randomUUID } from "node:crypto";
export { normalizedEndpointFingerprint } from "./embedding-provider-identity.js";
import { normalizedEndpointFingerprint } from "./embedding-provider-identity.js";
import type {
  EmbeddingModelIdentity,
  KnowledgeCapsule,
  KnowledgeCapsuleId,
} from "@oscharko-dev/keiko-contracts";
import { DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import {
  createDefaultParserRegistry,
  createSqliteAuditSink,
  getCapsule,
  listCapsuleSources,
  listCapsules,
  readActiveCentralEmbeddingEpoch,
  runIndexingJob,
  type KnowledgeStore,
  type KnowledgeStoreKeyProvider,
} from "@oscharko-dev/keiko-local-knowledge";
import {
  requestOpenAIEmbedding,
  requestOpenAIEmbeddingBatch,
  verifyEmbeddingCapability,
  type EnvSource,
  type GatewayConfig,
  type ModelProviderConfig,
  type OpenAIEmbeddingAdapter,
  type OpenAIEmbeddingBatchOutcome,
  type OpenAIEmbeddingBatchRequest,
  type OpenAIEmbeddingOutcome,
  type OpenAIEmbeddingRequest,
} from "@oscharko-dev/keiko-model-gateway";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { localKnowledgeIndexingRegistry } from "./local-knowledge-indexing-registry.js";
import {
  activeCentralEmbeddingProvider,
  admitIndexingRun,
  endIndexingRun,
  indexingRouteLog,
  searchModelChangeOwnsPod,
  searchModelReader,
} from "./local-knowledge-handlers.js";
import { localOcrAdapterFromEnv } from "./local-knowledge-ocr-runtime.js";
import { processServerLogSink } from "./process-log-sink.js";
import {
  inspectRemediationStore,
  openRemediationStore,
  type LocalKnowledgeRemediationScope,
} from "./local-knowledge-remediation-store.js";
import { sourceScopeDenial } from "./local-knowledge-source-access.js";
import {
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  emitServerDiagnostic,
  type ServerDiagnosticSink,
} from "./diagnostics-log.js";

export type { LocalKnowledgeRemediationScope } from "./local-knowledge-remediation-store.js";

export interface LocalKnowledgeRemediationRunResult {
  readonly status: "completed" | "failed";
  readonly scope: LocalKnowledgeRemediationScope;
  readonly failedCapsules: number;
  readonly message: string;
}

export interface LocalKnowledgeRemediationPort {
  readonly inspect: () => LocalKnowledgeRemediationScope;
  readonly reindexAll: () => Promise<LocalKnowledgeRemediationRunResult>;
}

export interface CreateLocalKnowledgeRemediationPortOptions {
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  readonly runtimeStateDir?: string | undefined;
  readonly currentConfig: () => GatewayConfig | undefined;
  /** Names the text recognition. Required: without it the repair could not read a changed scan. */
  readonly env: EnvSource;
  readonly keyProvider?: KnowledgeStoreKeyProvider | undefined;
  readonly embeddingRequest?:
    ((request: OpenAIEmbeddingRequest) => Promise<OpenAIEmbeddingOutcome>) | undefined;
  readonly embeddingBatchRequest?:
    ((request: OpenAIEmbeddingBatchRequest) => Promise<OpenAIEmbeddingBatchOutcome>) | undefined;
}

// Strips trailing slashes with a plain scan rather than `/\/+$/` (typescript/javascript:S8786):
// that pattern's greedy run is not anchored on its left side, so a `.replace()` search over a
// long run of slashes that never reaches the string end (e.g. a slash run followed by other
// path text) re-tries the same greedy-then-backtrack walk from every offset inside the run,
// which is quadratic in the run length. A backward index scan is linear and does not backtrack.

// Exported (module-local only — not re-exported from the package barrel) so the S8786
// regression test can call it directly instead of standing up a full remediation port.

function embeddingProviderIdentity(provider: ModelProviderConfig): string {
  return `openai-compatible:${normalizedEndpointFingerprint(provider.baseUrl)}`;
}

// A pod is re-indexed with the central search model: retrieval answers only from pods of that model,
// so keeping an older one would leave the pod as unanswerable as before (#4885). The verified
// identity is published by the run itself, together with a complete index.
async function resolveProviderForCapsule(
  options: CreateLocalKnowledgeRemediationPortOptions,
  store: KnowledgeStore,
  capsule: KnowledgeCapsule,
): Promise<
  { readonly identity: EmbeddingModelIdentity; readonly provider: ModelProviderConfig } | undefined
> {
  const provider = activeCentralEmbeddingProvider(options.currentConfig(), store, "manage");
  const identity =
    provider === undefined ? undefined : await probeProvider(options, provider, capsule);
  if (provider === undefined || identity === undefined) {
    recordPodLeftAlone(
      options,
      provider === undefined ? "NoSearchModelConfigured" : "SearchModelCheckFailed",
    );
    return undefined;
  }
  if (searchModelChangeOwnsPod(store, capsule, identity)) {
    recordPodLeftAlone(options, "SearchModelChangeOpen");
    return undefined;
  }
  return { identity, provider };
}

// A pod the re-index cannot touch is on the record with its closed reason, not only counted.
function recordPodLeftAlone(
  options: CreateLocalKnowledgeRemediationPortOptions,
  reason: string,
): void {
  emitServerDiagnostic(options.diagnostics, {
    correlationId: randomUUID(),
    timestamp: new Date().toISOString(),
    operation: "local-knowledge.remediation.pod-skipped",
    source: "local-knowledge-remediation",
    errorClass: reason,
    message: DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  });
}

async function probeProvider(
  options: CreateLocalKnowledgeRemediationPortOptions,
  provider: ModelProviderConfig,
  capsule: KnowledgeCapsule,
): Promise<EmbeddingModelIdentity | undefined> {
  try {
    const result = await verifyEmbeddingCapability(createEmbeddingAdapter(options, provider), {
      modelId: provider.modelId,
      provider: embeddingProviderIdentity(provider),
      vectorMetric: capsule.embeddingModelIdentity.vectorMetric,
      ...(capsule.embeddingModelIdentity.normalization !== undefined
        ? { normalization: capsule.embeddingModelIdentity.normalization }
        : {}),
      ...(capsule.embeddingModelIdentity.instructionVersion !== undefined
        ? { instructionVersion: capsule.embeddingModelIdentity.instructionVersion }
        : {}),
      ...(capsule.embeddingModelIdentity.dimensionsParam !== undefined
        ? { dimensionsParam: capsule.embeddingModelIdentity.dimensionsParam }
        : {}),
      includeSpaceFingerprint: true,
      timeoutMs: provider.timeoutMs,
    });
    return result.ok ? result.identity : undefined;
  } catch {
    return undefined;
  }
}

function createEmbeddingAdapter(
  options: CreateLocalKnowledgeRemediationPortOptions,
  provider: ModelProviderConfig,
): OpenAIEmbeddingAdapter {
  const egress = provider.egress ?? options.currentConfig()?.egress;
  const providerCreds = {
    endpoint: provider.baseUrl,
    apiKey: provider.apiKey,
    ...(provider.apiKeyHeaderName === undefined
      ? {}
      : { apiKeyHeaderName: provider.apiKeyHeaderName }),
    ...(egress === undefined ? {} : { egress }),
  };
  // Mirror of the indexing adapter factory: the operator-configured provider timeout and the
  // process activity-log sink are the defaults for every remediation embed call; an explicit
  // per-request value still wins. Remediation runs unattended after a failed upgrade, so it is
  // the path an operator is LEAST able to watch — leaving it unlogged would reproduce the
  // original incident inside the tool meant to recover from it.
  const requestDefaults = { timeoutMs: provider.timeoutMs, log: processServerLogSink() };
  const requestImpl = options.embeddingRequest ?? requestOpenAIEmbedding;
  const batchImpl = options.embeddingBatchRequest ?? requestOpenAIEmbeddingBatch;
  return {
    ...providerCreds,
    request: (request) => requestImpl({ ...requestDefaults, ...request, ...providerCreds }),
    requestBatch: (request) => batchImpl({ ...requestDefaults, ...request, ...providerCreds }),
  };
}

function assertSourcesAllowed(store: KnowledgeStore, capsule: KnowledgeCapsule): void {
  for (const source of listCapsuleSources(store, capsule.id)) {
    if (sourceScopeDenial(source.scope) !== undefined) {
      throw new Error("A Local Knowledge source path is in a denied location.");
    }
  }
}

// The repair reads a changed scan with the same text recognition as every other indexing run.
function remediationParsers(env: EnvSource): ReturnType<typeof createDefaultParserRegistry> {
  return createDefaultParserRegistry({ ocrAdapter: localOcrAdapterFromEnv(env) });
}

async function reindexCapsule(
  options: CreateLocalKnowledgeRemediationPortOptions,
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
): Promise<boolean> {
  const capsule = getCapsule(store, capsuleId);
  if (capsule === undefined || capsule.sourceIds.length === 0) return true;
  const admission = admitIndexingRun(store, capsule.id, indexingRouteLog(capsule.id, undefined));
  if (admission.refusal !== undefined) return false;
  try {
    return await reindexAdmittedCapsule(options, store, capsule, admission.signal);
  } finally {
    endIndexingRun(capsule.id);
  }
}

async function reindexAdmittedCapsule(
  options: CreateLocalKnowledgeRemediationPortOptions,
  store: KnowledgeStore,
  capsule: KnowledgeCapsule,
  signal: AbortSignal,
): Promise<boolean> {
  const modelEpoch = readActiveCentralEmbeddingEpoch(store);
  const resolved = await resolveProviderForCapsule(options, store, capsule);
  if (resolved === undefined) return false;
  assertSourcesAllowed(store, capsule);
  let completed = false;
  for await (const event of runIndexingJob({
    capsuleId: capsule.id,
    parserRegistry: remediationParsers(options.env),
    workspaceFs: nodeWorkspaceFs,
    embeddingAdapter: createEmbeddingAdapter(options, resolved.provider),
    auditSink: createSqliteAuditSink(store),
    logSink: processServerLogSink(),
    store,
    force: true,
    // Rebuild passages and vectors from stored text. A new read uses the configured recognizer.
    replacementIdentity: { identity: resolved.identity, modelEpoch, reembedOnly: true },
    searchModel: searchModelReader(options.currentConfig, store),
    resume: true,
    largeDocumentPolicy: DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
    signal,
  })) {
    if (event.kind === "job-started") {
      localKnowledgeIndexingRegistry.attachJobId(String(capsule.id), event.jobId);
    }
    if (event.kind === "job-completed") completed = true;
    if (event.kind === "job-failed" || event.kind === "job-cancelled") completed = false;
  }
  return completed;
}

export function createLocalKnowledgeRemediationPort(
  options: CreateLocalKnowledgeRemediationPortOptions,
): LocalKnowledgeRemediationPort {
  return {
    inspect: (): LocalKnowledgeRemediationScope => {
      const env = openRemediationStore(options);
      try {
        return inspectRemediationStore(env.store);
      } finally {
        env.close();
      }
    },
    reindexAll: async (): Promise<LocalKnowledgeRemediationRunResult> => {
      const env = openRemediationStore(options);
      try {
        const before = inspectRemediationStore(env.store);
        let failedCapsules = 0;
        for (const capsule of listCapsules(env.store)) {
          const ok = await reindexCapsule(options, env.store, capsule.id); // NOSONAR typescript:S9382 -- one pod at a time, each run writes the same store
          failedCapsules += ok ? 0 : 1;
        }
        const scope = inspectRemediationStore(env.store);
        return {
          status: failedCapsules === 0 ? "completed" : "failed",
          scope: before.capsules === 0 ? before : scope,
          failedCapsules,
          message:
            failedCapsules === 0
              ? "Local Knowledge reindex completed."
              : "One or more Local Knowledge capsules could not be reindexed.",
        };
      } finally {
        env.close();
      }
    },
  };
}

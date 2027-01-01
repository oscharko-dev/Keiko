// Wire contract for changing the ONE central embedding model of all Knowledge Pods (#4821).
//
// The store answers with its ACTIVE central model; the configuration names the TARGET. When they
// differ, a migration is needed: the person chooses for every pod to re-index it, delete it, or
// leave it as it is. Re-indexed pods are embedded into a shadow index while the old one keeps
// answering, and one cutover moves them all at once. A pod left as it is is refused afterwards
// with "re-index required"; it is never queried with a model it was not indexed with.

export const EMBEDDING_MIGRATION_POD_CHOICES = ["reindex", "delete", "leave"] as const;
export type EmbeddingMigrationRequestChoice = (typeof EMBEDDING_MIGRATION_POD_CHOICES)[number];

export type EmbeddingMigrationWirePodState = "pending" | "reindexing" | "ready" | "failed";

export interface EmbeddingMigrationModel {
  // A fixed adapter label. Endpoints, credentials and endpoint fingerprints stay on the server.
  readonly provider?: "openai-compatible";
  readonly vectorDimensions?: number;
  readonly vectorMetric?: "cosine" | "dot" | "euclidean";
  readonly modelId: string;
}

export interface EmbeddingMigrationTargetModel extends EmbeddingMigrationModel {
  // Opaque: names the model together with its configured endpoint, so a start never applies to the
  // same model name behind another endpoint than the one the person confirmed.
  readonly revision: string;
}

// One start of a change. A stop names the run the person saw, so a window that is out of date never
// stops a newer change.
export interface EmbeddingMigrationRun {
  readonly startedAt?: number;
  readonly state?: "starting" | "running" | "failed" | "interrupted";
  readonly lastError?: string;
  readonly id: string;
  readonly target: EmbeddingMigrationModel;
}

export const GATEWAY_RETRIEVAL_SETTINGS_PATH = "/api/gateway/retrieval-settings";

export interface GatewayRetrievalSettings {
  readonly embeddingModelIds: readonly string[];
  readonly effectiveEmbeddingModelId: string | null;
  readonly automaticEmbeddingModelId: string | null;
  readonly selectedEmbeddingModelId: string | null;
  readonly rerankerModelId: string | null;
}

export interface GatewaySetupEmbeddingChangePreview {
  readonly revision: string;
  readonly fromModelId: string | null;
  readonly toModelId: string | null;
  readonly podCount: number;
  readonly documentCount: number;
}

export interface GatewayEmbeddingChangePreview extends GatewaySetupEmbeddingChangePreview {
  readonly toModelId: string;
}

export interface GatewaySetupEmbeddingChangeAction {
  readonly action: "confirm" | "cancel";
  readonly revision: string;
}

export interface GatewaySetupEmbeddingChangeResponse {
  readonly ok: false;
  readonly embeddingChange: GatewaySetupEmbeddingChangePreview;
}

export type GatewayRetrievalSettingsRequest =
  | { readonly action: "preview-embedding"; readonly modelId: string | null }
  | {
      readonly action: "confirm-embedding";
      readonly modelId: string | null;
      readonly revision: string;
    }
  | { readonly action: "cancel-embedding"; readonly revision: string }
  | { readonly action: "list-rerankers" }
  | { readonly action: "set-reranker"; readonly modelId: string | null };

export interface EmbeddingMigrationPodStatus {
  readonly capsuleId: string;
  readonly displayName: string;
  readonly documentCount: number;
  readonly chunkCount: number;
  // Present once the person made a choice for this pod in the running migration.
  readonly choice?: "reindex" | "leave";
  readonly state?: EmbeddingMigrationWirePodState;
  readonly embeddedCount?: number;
  readonly errorCode?: string;
  // True when the pod holds an index built with a model other than the active one (it was left as
  // it is in an earlier change): it refuses questions until it is re-indexed or deleted.
  readonly reindexRequired?: boolean;
  // True when the pod already uses the model the change moves to: left as it is, it keeps answering.
  readonly onTargetModel?: boolean;
  // True while the change waits for documents of this pod that are being processed right now.
  readonly waitingForProcessing?: boolean;
  // True when the pod's settings keep its content from any search model in the cloud: processing it
  // again would fail, so the dialog does not offer it.
  readonly externalEmbeddingsDenied?: boolean;
}

// Pod totals use the same counting units as each row.
export interface EmbeddingMigrationTotals extends Pick<
  EmbeddingMigrationPodStatus,
  "documentCount" | "chunkCount"
> {
  readonly podCount: number;
  readonly readyPodCount: number;
  readonly failedPodCount: number;
  readonly embeddedCount: number;
}

export interface EmbeddingMigrationStatusResponse {
  readonly totals?: EmbeddingMigrationTotals;
  // A progress snapshot. The publication transaction independently checks every invariant.
  readonly canCutOver?: boolean;
  // Absent when no embedding model is configured at all.
  readonly active?: EmbeddingMigrationModel;
  // False when the active model is no longer configured: no pod question can be embedded with it,
  // so every pod indexed with it is refused until the migration moves it.
  readonly activeConfigured: boolean;
  readonly target?: EmbeddingMigrationTargetModel;
  // The change that is running, or the last one whose result is still open. Its target can differ
  // from the configured one when the configuration moved on meanwhile.
  readonly run?: EmbeddingMigrationRun;
  // The configured target differs from the active model: the person must choose for every pod.
  readonly needed: boolean;
  readonly running: boolean;
  // True while a start still checks the new model: nothing is processed yet, and the pods carry no
  // result of an earlier run.
  readonly starting?: boolean;
  // Present while an earlier change is open: false when a new start starts over, true while the model
  // and its connection are still the same. The start's own check can still find another revision or
  // vector space, and then it starts over too.
  readonly keepsWork?: boolean;
  // Only on the answer to a start: the names of the pods chosen for deletion that could not be
  // deleted. They stay as they are.
  readonly notDeleted?: readonly string[];
  readonly pods: readonly EmbeddingMigrationPodStatus[];
}

export interface EmbeddingMigrationPodRequest {
  readonly capsuleId: string;
  readonly choice: EmbeddingMigrationRequestChoice;
}

export interface EmbeddingMigrationStartRequest {
  // The model the person saw and confirmed in the dialog. The server starts only when it is still
  // the model the change would move to, so choices (deletions included) never apply to another one.
  readonly targetModelId: string;
  readonly targetRevision: string;
  readonly pods: readonly EmbeddingMigrationPodRequest[];
}

export interface EmbeddingMigrationCancelRequest {
  readonly runId: string;
}

export type EmbeddingMigrationStartValidation =
  | { readonly ok: true; readonly value: EmbeddingMigrationStartRequest }
  | { readonly ok: false; readonly errors: readonly string[] };

const MAX_POD_CHOICES = 10_000;
const MAX_TARGET_MODEL_ID_LENGTH = 512;
const MAX_OPAQUE_ID_LENGTH = 128;

function isBoundedText(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function isChoice(value: unknown): value is EmbeddingMigrationRequestChoice {
  return (
    typeof value === "string" &&
    (EMBEDDING_MIGRATION_POD_CHOICES as readonly string[]).includes(value)
  );
}

function validatePodRequest(value: unknown, index: number): EmbeddingMigrationPodRequest | string {
  if (typeof value !== "object" || value === null)
    return `pods[${String(index)}] must be an object`;
  const record = value as Record<string, unknown>;
  if (typeof record.capsuleId !== "string" || record.capsuleId.length === 0) {
    return `pods[${String(index)}].capsuleId must be a non-empty string`;
  }
  if (!isChoice(record.choice)) {
    return `pods[${String(index)}].choice must be one of ${EMBEDDING_MIGRATION_POD_CHOICES.join(", ")}`;
  }
  return { capsuleId: record.capsuleId, choice: record.choice };
}

export function validateEmbeddingMigrationStartRequest(
  value: unknown,
): EmbeddingMigrationStartValidation {
  if (typeof value !== "object" || value === null) {
    return { ok: false, errors: ["request must be an object"] };
  }
  const { pods, targetModelId, targetRevision } = value as Record<string, unknown>;
  if (!isBoundedText(targetModelId, MAX_TARGET_MODEL_ID_LENGTH)) {
    return {
      ok: false,
      errors: ["targetModelId must be a non-empty string of at most 512 characters"],
    };
  }
  if (!isBoundedText(targetRevision, MAX_OPAQUE_ID_LENGTH)) {
    return {
      ok: false,
      errors: ["targetRevision must be a non-empty string of at most 128 characters"],
    };
  }
  if (!Array.isArray(pods) || pods.length > MAX_POD_CHOICES) {
    return { ok: false, errors: ["pods must be an array of at most 10000 choices"] };
  }
  const errors: string[] = [];
  const parsed: EmbeddingMigrationPodRequest[] = [];
  const seen = new Set<string>();
  pods.forEach((entry: unknown, index) => {
    const result = validatePodRequest(entry, index);
    if (typeof result === "string") {
      errors.push(result);
    } else if (seen.has(result.capsuleId)) {
      errors.push(`pods[${String(index)}].capsuleId is listed twice`);
    } else {
      seen.add(result.capsuleId);
      parsed.push(result);
    }
  });
  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, value: { targetModelId, targetRevision, pods: parsed } };
}

export type EmbeddingMigrationCancelValidation =
  | { readonly ok: true; readonly value: EmbeddingMigrationCancelRequest }
  | { readonly ok: false; readonly errors: readonly string[] };

export function validateEmbeddingMigrationCancelRequest(
  value: unknown,
): EmbeddingMigrationCancelValidation {
  if (typeof value !== "object" || value === null) {
    return { ok: false, errors: ["request must be an object"] };
  }
  const { runId } = value as Record<string, unknown>;
  return isBoundedText(runId, MAX_OPAQUE_ID_LENGTH)
    ? { ok: true, value: { runId } }
    : { ok: false, errors: ["runId must be a non-empty string of at most 128 characters"] };
}

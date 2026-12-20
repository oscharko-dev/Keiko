import { randomUUID } from "node:crypto";
import type {
  GatewaySetupEmbeddingChangeAction,
  GatewaySetupEmbeddingChangePreview,
  GatewaySetupEmbeddingChangeResponse,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-embedding-migration";
import type { GatewayConfig } from "@oscharko-dev/keiko-model-gateway";

import { correlationIdOrUnknown } from "./correlation.js";
import type { RuntimeGatewayConfig, UiHandlerDeps } from "./deps.js";
import {
  isCurrentGatewayConfiguration,
  sameGatewayStorageRevision,
  type GatewayConfigurationStamp,
  type GatewayStorageRevision,
} from "./gateway-configuration-stamp.js";
import { logEmbeddingSelection } from "./gateway-retrieval-model-evidence.js";
import {
  readEmbeddingSelectionImpact,
  type EmbeddingSelectionImpact,
} from "./local-knowledge-embedding-migration.js";
import { centralEmbeddingModel } from "./local-knowledge-handlers.js";
import { errorBody } from "./route-error.js";
import type { RouteContext, RouteResult } from "./routes.js";

export interface GatewaySetupEmbeddingSelection {
  readonly holder: RuntimeGatewayConfig;
  readonly stamp: GatewayConfigurationStamp;
  readonly workbenchSlot: number | undefined;
  readonly correlationId: string | undefined;
  readonly signal: AbortSignal;
  readonly revision: string | undefined;
}

type EmbeddingBinding = ReturnType<typeof centralEmbeddingModel>;

interface PendingSelection {
  readonly preview: GatewaySetupEmbeddingChangePreview;
  readonly workbenchSlot: number | undefined;
  readonly generation: number;
  readonly storageRevision: GatewayStorageRevision | undefined;
  readonly target: EmbeddingBinding;
  readonly impactRevision: string;
}

// One pending preview per gateway. The draft's endpoint fields and credentials stay with the form.
const pendingSelections = new WeakMap<RuntimeGatewayConfig, PendingSelection>();
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;

function isEmbeddingChangeAction(value: unknown): value is GatewaySetupEmbeddingChangeAction {
  return (
    value !== null &&
    typeof value === "object" &&
    "action" in value &&
    (value.action === "confirm" || value.action === "cancel") &&
    "revision" in value &&
    typeof value.revision === "string" &&
    UUID.test(value.revision)
  );
}

export function readGatewaySetupEmbeddingAction(
  body: unknown,
  correlationId: string | undefined,
): GatewaySetupEmbeddingChangeAction | RouteResult | undefined {
  if (body === null || typeof body !== "object" || !("embeddingSelection" in body))
    return undefined;
  const value = body.embeddingSelection;
  if (isEmbeddingChangeAction(value)) return { action: value.action, revision: value.revision };
  return {
    status: 400,
    body: errorBody("BAD_REQUEST", "Gateway search model confirmation is invalid.", correlationId),
  };
}

function sameBinding(left: EmbeddingBinding, right: EmbeddingBinding): boolean {
  return left?.modelId === right?.modelId && left?.provider === right?.provider;
}

function currentPending(
  holder: RuntimeGatewayConfig,
  workbenchSlot: number | undefined,
  revision: string | undefined,
): PendingSelection | undefined {
  const pending = pendingSelections.get(holder);
  return pending?.workbenchSlot === workbenchSlot && pending?.preview.revision === revision
    ? pending
    : undefined;
}

export function cancelGatewaySetupEmbeddingSelection(
  ctx: RouteContext,
  holder: RuntimeGatewayConfig,
  revision: string,
): RouteResult {
  const pending = currentPending(holder, ctx.workbenchSlot, revision);
  if (pending !== undefined) {
    pendingSelections.delete(holder);
    logEmbeddingSelection("cancelled", pending.preview, correlationIdOrUnknown(ctx.correlationId));
  }
  return { status: 200, body: { cancelled: true } };
}

function previewEmbeddingChange(
  selection: GatewaySetupEmbeddingSelection,
  active: EmbeddingBinding,
  target: EmbeddingBinding,
  impact: EmbeddingSelectionImpact,
): RouteResult {
  const unchanged = sameBinding(active, target);
  const preview: GatewaySetupEmbeddingChangePreview = {
    revision: randomUUID(),
    fromModelId: active?.modelId ?? null,
    toModelId: target?.modelId ?? null,
    podCount: unchanged ? 0 : impact.podCount,
    documentCount: unchanged ? 0 : impact.documentCount,
  };
  pendingSelections.set(selection.holder, {
    preview,
    workbenchSlot: selection.workbenchSlot,
    generation: selection.stamp.generation,
    storageRevision: selection.stamp.storageRevision,
    target,
    impactRevision: impact.revision,
  });
  const body: GatewaySetupEmbeddingChangeResponse = { ok: false, embeddingChange: preview };
  return { status: 202, body };
}

function staleSelection(correlationId: string | undefined): RouteResult {
  return {
    status: 409,
    body: errorBody(
      "RETRIEVAL_SELECTION_STALE",
      "The model gateway or Knowledge Pods changed. Review the search model change again.",
      correlationId,
    ),
  };
}

function completeApprovedSelection(
  selection: GatewaySetupEmbeddingSelection,
  target: EmbeddingBinding,
  impact: EmbeddingSelectionImpact,
  publish: () => RouteResult,
): RouteResult {
  const { holder, stamp, workbenchSlot, correlationId, revision } = selection;
  const pending = currentPending(holder, workbenchSlot, revision);
  if (
    pending?.generation !== stamp.generation ||
    !sameGatewayStorageRevision(pending.storageRevision, stamp.storageRevision) ||
    pending.impactRevision !== impact.revision ||
    !sameBinding(pending.target, target)
  )
    return staleSelection(correlationId);
  const result = publish();
  pendingSelections.delete(holder);
  logEmbeddingSelection("confirmed", pending.preview, correlationIdOrUnknown(correlationId));
  return result;
}

export function publishGatewaySetupWhenApproved(
  selection: GatewaySetupEmbeddingSelection,
  next: GatewayConfig | undefined,
  deps: UiHandlerDeps,
  publish: () => RouteResult,
): RouteResult {
  const { holder, stamp, correlationId, revision, signal } = selection;
  signal.throwIfAborted();
  if (!isCurrentGatewayConfiguration(holder, stamp)) return staleSelection(correlationId);
  const before = centralEmbeddingModel(stamp.current);
  const target = centralEmbeddingModel(next);
  if (sameBinding(before, target))
    return revision === undefined ? publish() : staleSelection(correlationId);
  const impact = readEmbeddingSelectionImpact(deps);
  if (impact.running) {
    return {
      status: 409,
      body: errorBody(
        "EMBEDDING_MIGRATION_RUNNING",
        "Wait for Knowledge Pods to finish processing before changing the search model.",
        correlationId,
      ),
    };
  }
  if (revision !== undefined) return completeApprovedSelection(selection, target, impact, publish);
  const active = impact.active ?? before;
  // First setup with no existing search model or Pods can make its initial selection directly.
  if (active === undefined && impact.podCount === 0) return publish();
  return previewEmbeddingChange(selection, active, target, impact);
}

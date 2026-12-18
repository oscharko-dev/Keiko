import { existsSync } from "node:fs";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "./diagnostics-log.js";
import { readOwnerPrivateFile } from "./ownerPrivateStateFile.js";
import { savePrivateJson } from "./private-json.js";

/**
 * Remembers the model a person chose last, per surface: the Coding Workbench's model and the model
 * a new Chat starts with (#4849, owner decision 2026-12-18: once set up, Keiko forgets a model choice
 * only with a new installation, never with a restart, another browser, another port or an update).
 *
 * The Workbench's choice used to live in one browser's storage, and a new Chat never knew the last
 * pick at all. Each surface's choice now lives in a private file beside `keiko.config.json`. Like
 * the record of activated models, a file names no model: it holds a digest of the model id salted
 * with the installation identity and the surface, and a read gives back the configured model whose
 * digest matches. A model that left the configuration therefore resolves to nothing, and the
 * surface's default stands.
 */

export const MODEL_CHOICE_SURFACES = ["coding-workbench", "chat"] as const;
export type ModelChoiceSurface = (typeof MODEL_CHOICE_SURFACES)[number];

export const MODEL_CHOICE_FILES: Readonly<Record<ModelChoiceSurface, string>> = {
  "coding-workbench": "coding-model-choice.json",
  chat: "chat-model-choice.json",
};
const SCHEMA_VERSION = 1;
const MAX_FILE_BYTES = 4_096;

export const MODEL_CHOICE_OUTCOMES = [
  "saved",
  "restored",
  "none",
  "not-configured",
  "unreadable",
  "failed",
] as const;
export type ModelChoiceOutcome = (typeof MODEL_CHOICE_OUTCOMES)[number];

export const MODEL_CHOICE_ACTIONS = ["read", "write"] as const;
type ModelChoiceAction = (typeof MODEL_CHOICE_ACTIONS)[number];

const MODEL_CHOICE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.model-choice.persistence",
  category: "gateway",
  owner: "keiko-server",
  emitter: "model-choice.logChoice",
  fields: {
    surface: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: MODEL_CHOICE_SURFACES,
    },
    action: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: MODEL_CHOICE_ACTIONS,
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: MODEL_CHOICE_OUTCOMES,
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-readiness"],
  proofIds: ["gateway.model-choice.persistence.line"],
  releaseImpact: "patch",
});

export interface ModelChoiceOptions {
  readonly surface: ModelChoiceSurface;
  /** The private file of this surface's choice (`MODEL_CHOICE_FILES`, beside the UI database). */
  readonly path: string;
  /** The installation's identity; it salts the stored digest. */
  readonly installationId: string;
  readonly log: ServerLogSink;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
}

export interface ModelChoice {
  /** The configured model the person chose last, or null when none was saved or it left. */
  read(configuredModelIds: readonly string[], correlationId: string): string | null;
  /** Saves an explicit choice of a configured model and says whether it was saved. */
  write(
    modelId: string,
    configuredModelIds: readonly string[],
    correlationId: string,
  ): ModelChoiceOutcome;
}

function choiceDigest(options: ModelChoiceOptions, modelId: string): string {
  return sha256Hex(
    canonicalise({
      purpose: "model-choice",
      surface: options.surface,
      installationId: options.installationId,
      modelId,
    }),
  );
}

function logChoice(
  options: ModelChoiceOptions,
  action: ModelChoiceAction,
  outcome: ModelChoiceOutcome,
  correlationId: string,
): void {
  options.log.write(
    activityLogEvent(
      MODEL_CHOICE_OPERATION,
      { correlationId },
      { surface: options.surface, action, outcome, completeness: "complete", loss: "none" },
    ),
  );
}

function reportChoiceFailure(
  options: ModelChoiceOptions,
  operation: string,
  error: unknown,
  correlationId: string,
): void {
  emitServerDiagnostic(
    options.diagnostics,
    serverDiagnosticFromError({
      correlationId,
      operation,
      source: "model-choice",
      error,
      redact: () => "Keiko could not read or write the model choice it remembers.",
    }),
  );
}

function storedDigest(raw: Buffer): string | undefined {
  // A malformed file throws here; the reader reports it and treats the choice as unreadable.
  const parsed: unknown = JSON.parse(raw.toString("utf8"));
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.schemaVersion !== SCHEMA_VERSION) return undefined;
  const digest = record.modelDigest;
  return typeof digest === "string" && /^[0-9a-f]{64}$/u.test(digest) ? digest : undefined;
}

type ReadResult =
  | { readonly kind: "none" }
  | { readonly kind: "unreadable" }
  | { readonly kind: "digest"; readonly digest: string };

function readDigest(options: ModelChoiceOptions, correlationId: string): ReadResult {
  if (!existsSync(options.path)) return { kind: "none" };
  try {
    const raw = readOwnerPrivateFile(options.path, MAX_FILE_BYTES);
    if (raw === undefined) return { kind: "none" };
    const digest = storedDigest(raw);
    return digest === undefined ? { kind: "unreadable" } : { kind: "digest", digest };
  } catch (error) {
    reportChoiceFailure(options, "gateway.model-choice.read", error, correlationId);
    return { kind: "unreadable" };
  }
}

function saveChoice(
  options: ModelChoiceOptions,
  modelId: string,
  configuredModelIds: readonly string[],
  correlationId: string,
): ModelChoiceOutcome {
  if (!configuredModelIds.includes(modelId)) return "not-configured";
  try {
    savePrivateJson(options.path, {
      schemaVersion: SCHEMA_VERSION,
      modelDigest: choiceDigest(options, modelId),
    });
    return "saved";
  } catch (error) {
    reportChoiceFailure(options, "gateway.model-choice.write", error, correlationId);
    return "failed";
  }
}

export function createModelChoice(options: ModelChoiceOptions): ModelChoice {
  return {
    read(configuredModelIds, correlationId): string | null {
      const stored = readDigest(options, correlationId);
      if (stored.kind !== "digest") {
        logChoice(options, "read", stored.kind, correlationId);
        return null;
      }
      const chosen = configuredModelIds.find(
        (modelId) => choiceDigest(options, modelId) === stored.digest,
      );
      logChoice(
        options,
        "read",
        chosen === undefined ? "not-configured" : "restored",
        correlationId,
      );
      return chosen ?? null;
    },
    write(modelId, configuredModelIds, correlationId): ModelChoiceOutcome {
      const outcome = saveChoice(options, modelId, configuredModelIds, correlationId);
      logChoice(options, "write", outcome, correlationId);
      return outcome;
    },
  };
}

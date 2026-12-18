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
 * Remembers the coding model a person chose last in the Coding Workbench (#4849, owner decision
 * 2026-12-18: once set up, Keiko forgets a model choice only with a new installation, never with a
 * restart, another browser, another port or an update).
 *
 * The choice used to live in one browser's storage, so a second browser, a new port or a cleared
 * profile lost it. It now lives in a private file beside `keiko.config.json`. Like the record of
 * activated models, the file names no model: it holds a digest of the model id salted with the
 * installation identity, and a read gives back the configured model whose digest matches. A model
 * that left the configuration therefore resolves to nothing, and the Workbench's default stands.
 */

export const CODING_MODEL_CHOICE_FILE = "coding-model-choice.json";
const SCHEMA_VERSION = 1;
const MAX_FILE_BYTES = 4_096;

export const CODING_MODEL_CHOICE_OUTCOMES = [
  "saved",
  "restored",
  "none",
  "not-configured",
  "unreadable",
  "failed",
] as const;
export type CodingModelChoiceOutcome = (typeof CODING_MODEL_CHOICE_OUTCOMES)[number];

export const CODING_MODEL_CHOICE_ACTIONS = ["read", "write"] as const;
type CodingModelChoiceAction = (typeof CODING_MODEL_CHOICE_ACTIONS)[number];

const CODING_MODEL_CHOICE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding.model-choice.persistence",
  category: "gateway",
  owner: "keiko-server",
  emitter: "coding-model-choice.logChoice",
  fields: {
    action: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: CODING_MODEL_CHOICE_ACTIONS,
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: CODING_MODEL_CHOICE_OUTCOMES,
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-readiness"],
  proofIds: ["coding.model-choice.persistence.line"],
  releaseImpact: "patch",
});

export interface CodingModelChoiceOptions {
  readonly path: string;
  /** The installation's identity; it salts the stored digest. */
  readonly installationId: string;
  readonly log: ServerLogSink;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
}

export interface CodingModelChoice {
  /** The configured model the person chose last, or null when none was saved or it left. */
  read(configuredModelIds: readonly string[], correlationId: string): string | null;
  /** Saves an explicit choice of a configured model and says whether it was saved. */
  write(
    modelId: string,
    configuredModelIds: readonly string[],
    correlationId: string,
  ): CodingModelChoiceOutcome;
}

function choiceDigest(installationId: string, modelId: string): string {
  return sha256Hex(canonicalise({ purpose: "coding-model-choice", installationId, modelId }));
}

function logChoice(
  options: CodingModelChoiceOptions,
  action: CodingModelChoiceAction,
  outcome: CodingModelChoiceOutcome,
  correlationId: string,
): void {
  options.log.write(
    activityLogEvent(
      CODING_MODEL_CHOICE_OPERATION,
      { correlationId },
      { action, outcome, completeness: "complete", loss: "none" },
    ),
  );
}

function reportChoiceFailure(
  options: CodingModelChoiceOptions,
  operation: string,
  error: unknown,
  correlationId: string,
): void {
  emitServerDiagnostic(
    options.diagnostics,
    serverDiagnosticFromError({
      correlationId,
      operation,
      source: "coding-model-choice",
      error,
      redact: () => "Keiko could not read or write the coding model it remembers.",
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

function readDigest(options: CodingModelChoiceOptions, correlationId: string): ReadResult {
  if (!existsSync(options.path)) return { kind: "none" };
  try {
    const raw = readOwnerPrivateFile(options.path, MAX_FILE_BYTES);
    if (raw === undefined) return { kind: "none" };
    const digest = storedDigest(raw);
    return digest === undefined ? { kind: "unreadable" } : { kind: "digest", digest };
  } catch (error) {
    reportChoiceFailure(options, "coding.model-choice.read", error, correlationId);
    return { kind: "unreadable" };
  }
}

export function createCodingModelChoice(options: CodingModelChoiceOptions): CodingModelChoice {
  return {
    read(configuredModelIds, correlationId): string | null {
      const stored = readDigest(options, correlationId);
      if (stored.kind !== "digest") {
        logChoice(options, "read", stored.kind, correlationId);
        return null;
      }
      const chosen = configuredModelIds.find(
        (modelId) => choiceDigest(options.installationId, modelId) === stored.digest,
      );
      logChoice(
        options,
        "read",
        chosen === undefined ? "not-configured" : "restored",
        correlationId,
      );
      return chosen ?? null;
    },
    write(modelId, configuredModelIds, correlationId): CodingModelChoiceOutcome {
      const outcome = saveChoice(options, modelId, configuredModelIds, correlationId);
      logChoice(options, "write", outcome, correlationId);
      return outcome;
    },
  };
}

function saveChoice(
  options: CodingModelChoiceOptions,
  modelId: string,
  configuredModelIds: readonly string[],
  correlationId: string,
): CodingModelChoiceOutcome {
  if (!configuredModelIds.includes(modelId)) return "not-configured";
  try {
    savePrivateJson(options.path, {
      schemaVersion: SCHEMA_VERSION,
      modelDigest: choiceDigest(options.installationId, modelId),
    });
    return "saved";
  } catch (error) {
    reportChoiceFailure(options, "coding.model-choice.write", error, correlationId);
    return "failed";
  }
}

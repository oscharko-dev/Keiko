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
import {
  isUnreadModelMemory,
  OWNER_CHECK_GAPS,
  readModelMemoryFile,
  setRefusedModelFileAside,
  type OwnerCheckGap,
} from "./ownerPrivateStateFile.js";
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
 * digest matches. A model that left the configuration therefore has no name here; the read says that
 * a choice exists (`removed`), so that "gone" is never taken for "none". The record of another
 * installation (the UI database was created again beside it) is no choice of this one: `none`.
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
  // Read without an answer of the owner check, where only an activated model counts.
  "not-activated",
  "unreadable",
  // Held by another program or refused by the owner check: the file stays as it is.
  "unread",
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
    // Only when a file refused for its permissions was renamed before this write.
    previousFile: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["set-aside"],
    },
    // Only when the file was read although the owner check of Windows had no answer.
    ownerCheck: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: OWNER_CHECK_GAPS,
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

export interface RememberedChoice {
  readonly modelId: string | null;
  /** The file could not be read just now: the choice is not known, and only a model the person picked may replace it. */
  readonly unread: boolean;
  /**
   * A choice is stored, but it counts only once its model is activated: the owner check had no
   * answer. It is not "none", so nothing older may be written over it.
   */
  readonly heldBack: boolean;
  /** A choice is stored, but none of the configured models is the chosen one. */
  readonly removed: boolean;
  /** Tells one stored choice from another without naming its model. */
  readonly choiceId?: string | undefined;
}

/** The answer while it cannot be found out what is stored. */
const CHOICE_UNREAD: RememberedChoice = {
  modelId: null,
  unread: true,
  heldBack: false,
  removed: false,
};

/** Stands in while the installation identity cannot be read: not known is not "none". */
export const UNREAD_MODEL_CHOICE: ModelChoice = {
  read: () => CHOICE_UNREAD,
  write: () => "failed",
};

export interface ModelChoice {
  /**
   * The configured model the person chose last, or null when none was saved or it left (`removed`). When the
   * owner check had no answer (ADR-0171 D2), the model must also be activated.
   */
  read(
    configuredModelIds: readonly string[],
    activated: (modelId: string) => boolean,
    correlationId: string,
  ): RememberedChoice;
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

function installationDigest(installationId: string): string {
  return sha256Hex(canonicalise({ purpose: "model-choice-installation", installationId }));
}

function logChoice(
  options: ModelChoiceOptions,
  action: ModelChoiceAction,
  outcome: ModelChoiceOutcome,
  correlationId: string,
  ownerCheck?: OwnerCheckGap,
  setAside = false,
): void {
  options.log.write(
    activityLogEvent(
      MODEL_CHOICE_OPERATION,
      { correlationId },
      {
        surface: options.surface,
        action,
        outcome,
        ...(ownerCheck === undefined ? {} : { ownerCheck }),
        ...(setAside ? { previousFile: "set-aside" as const } : {}),
        completeness: "complete",
        loss: "none",
      },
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

function storedRecord(raw: Buffer): Record<string, unknown> | undefined {
  // A malformed file throws here; the reader reports it and treats the choice as unreadable.
  const parsed: unknown = JSON.parse(raw.toString("utf8"));
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  return record.schemaVersion === SCHEMA_VERSION ? record : undefined;
}

// A record written before the installation was kept names none; its choice counts as it did.
function ofAnotherInstallation(
  options: ModelChoiceOptions,
  record: Record<string, unknown> | undefined,
): boolean {
  const digest = record?.installationDigest;
  return digest !== undefined && digest !== installationDigest(options.installationId);
}

function storedDigest(record: Record<string, unknown> | undefined): string | undefined {
  const digest = record?.modelDigest;
  return typeof digest === "string" && /^[0-9a-f]{64}$/u.test(digest) ? digest : undefined;
}

type ReadResult =
  | { readonly kind: "none" | "unreadable" | "unread" }
  | {
      readonly kind: "digest";
      readonly digest: string;
      readonly ownerCheck?: OwnerCheckGap | undefined;
    };

function readDigest(options: ModelChoiceOptions, correlationId: string): ReadResult {
  if (!existsSync(options.path)) return { kind: "none" };
  try {
    const record = readModelMemoryFile(options.path, MAX_FILE_BYTES, "request");
    if (record === undefined) return { kind: "none" };
    const stored = storedRecord(record.bytes);
    if (ofAnotherInstallation(options, stored)) return { kind: "none" };
    const digest = storedDigest(stored);
    if (digest === undefined) return { kind: "unreadable" };
    return { kind: "digest", digest, ownerCheck: record.ownerCheck };
  } catch (error) {
    reportChoiceFailure(options, "gateway.model-choice.read", error, correlationId);
    return { kind: isUnreadModelMemory(error) ? "unread" : "unreadable" };
  }
}

function saveChoice(
  options: ModelChoiceOptions,
  modelId: string,
  configuredModelIds: readonly string[],
  correlationId: string,
): { readonly outcome: ModelChoiceOutcome; readonly setAside: boolean } {
  if (!configuredModelIds.includes(modelId)) return { outcome: "not-configured", setAside: false };
  let setAside = false;
  try {
    setAside = setRefusedModelFileAside(options.path, MAX_FILE_BYTES, (error) => {
      reportChoiceFailure(options, "gateway.model-choice.read", error, correlationId);
    });
    savePrivateJson(options.path, {
      schemaVersion: SCHEMA_VERSION,
      installationDigest: installationDigest(options.installationId),
      modelDigest: choiceDigest(options, modelId),
    });
    return { outcome: "saved", setAside };
  } catch (error) {
    reportChoiceFailure(options, "gateway.model-choice.write", error, correlationId);
    return { outcome: "failed", setAside };
  }
}

function choiceOutcome(
  chosen: string | undefined,
  ownerCheck: OwnerCheckGap | undefined,
  activated: (modelId: string) => boolean,
): "restored" | "not-configured" | "not-activated" {
  if (chosen === undefined) return "not-configured";
  return ownerCheck === undefined || activated(chosen) ? "restored" : "not-activated";
}

export function createModelChoice(options: ModelChoiceOptions): ModelChoice {
  return {
    read(configuredModelIds, activated, correlationId): RememberedChoice {
      const stored = readDigest(options, correlationId);
      if (stored.kind !== "digest") {
        logChoice(options, "read", stored.kind, correlationId);
        return { ...CHOICE_UNREAD, unread: stored.kind === "unread" };
      }
      const chosen = configuredModelIds.find(
        (modelId) => choiceDigest(options, modelId) === stored.digest,
      );
      const outcome = choiceOutcome(chosen, stored.ownerCheck, activated);
      logChoice(options, "read", outcome, correlationId, stored.ownerCheck);
      return {
        modelId: outcome === "restored" ? (chosen ?? null) : null,
        unread: false,
        heldBack: outcome === "not-activated",
        removed: outcome === "not-configured",
        choiceId: stored.digest,
      };
    },
    write(modelId, configuredModelIds, correlationId): ModelChoiceOutcome {
      const { outcome, setAside } = saveChoice(options, modelId, configuredModelIds, correlationId);
      logChoice(options, "write", outcome, correlationId, undefined, setAside);
      return outcome;
    },
  };
}

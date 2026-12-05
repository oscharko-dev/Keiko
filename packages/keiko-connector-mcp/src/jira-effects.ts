import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AtlassianHttpBodyRequest } from "@oscharko-dev/keiko-connectors";
import {
  connectorTransaction,
  type JiraChatToolMutationIntent,
} from "@oscharko-dev/keiko-connector-runtime/journal";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { durableJiraResolution, type JiraResolutionReceipt } from "./activity.js";
import type { ConnectorState } from "./state.js";

const UNCERTAIN_JIRA_EFFECT = `source_kind='jira'
  AND (phase IN ('dispatched','acknowledged') OR outcome IN ('unknown','succeeded-unconfirmed'))`;

export type EarlierEffect = Omit<JiraResolutionReceipt, "correlationId">;
export class EarlierJiraEffect extends Error {
  public constructor(public readonly earlier: EarlierEffect) {
    super("An earlier Jira effect is unresolved");
  }
}

function requestBody(
  request: AtlassianHttpBodyRequest,
  operation: JiraChatToolMutationIntent["operation"],
): readonly unknown[] {
  const { bodyJson } = request;
  if (bodyJson === undefined) return [];
  // Jira's base URL setting and user-column form send intentional non-JSON text.
  if (operation === "jira.set-instance-base-url" || request.jiraUserColumns === true)
    return ["text", bodyJson];
  return ["json", JSON.parse(bodyJson) as unknown];
}

function nativeEffect(
  request: AtlassianHttpBodyRequest,
  operation: JiraChatToolMutationIntent["operation"],
): string {
  const { method, url, upload } = request;
  const body =
    upload === undefined
      ? requestBody(request, operation)
      : ["upload", createHash("sha256").update(upload.bytes).digest("hex")];
  return sha256Hex(canonicalise([method, url, body]));
}

export function findUnsettledJiraEffect(
  db: DatabaseSync,
  intent: JiraChatToolMutationIntent,
  nativeDigest: string | null = null,
): EarlierEffect | undefined {
  const row = db
    .prepare(
      `SELECT action_digest AS actionDigest, invocation_id AS attemptDigest FROM chat_tool_mutations
       WHERE chat_id=? AND operation=? AND invocation_id<>? AND jira_no_effect_confirmed_at IS NULL
         AND (${UNCERTAIN_JIRA_EFFECT})
         AND (action_digest=? OR jira_effect_digest=?) LIMIT 1`,
    )
    .get(intent.chatId, intent.operation, intent.invocationId, intent.actionDigest, nativeDigest);
  if (row === undefined) return undefined;
  const { actionDigest, attemptDigest } = row;
  if (!effectDigest(actionDigest) || !effectDigest(attemptDigest))
    throw new TypeError("The earlier Jira effect identity is invalid");
  return { actionDigest, attemptDigest };
}

function effectDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

export function jiraEffectGuard(
  db: DatabaseSync,
  intent: JiraChatToolMutationIntent,
): {
  readonly admit: (request: AtlassianHttpBodyRequest) => boolean;
  readonly blocker: () => EarlierEffect | undefined;
} {
  let earlier: EarlierEffect | undefined;
  return {
    admit: (request): boolean => {
      if (earlier !== undefined) return false;
      const effect = nativeEffect(request, intent.operation);
      earlier = findUnsettledJiraEffect(db, intent, effect);
      if (earlier !== undefined) return false;
      db.prepare("UPDATE chat_tool_mutations SET jira_effect_digest=? WHERE invocation_id=?").run(
        effect,
        intent.invocationId,
      );
      return true;
    },
    blocker: () => earlier,
  };
}

export function recordJiraNoEffect(
  state: ConnectorState,
  directory: string,
  attemptDigest: string,
): "recorded" | "unavailable" | "no-match" | "release-unlogged" {
  const guard = state.guardJiraWrite();
  if (guard === undefined) return "unavailable";
  try {
    const result = connectorTransaction(state.db, () =>
      commitJiraVerification(state.db, directory, attemptDigest),
    );
    if (typeof result === "string") return result;
    return durableJiraResolution(directory, result, "released") ? "recorded" : "release-unlogged";
  } finally {
    guard.close();
  }
}

function commitJiraVerification(
  db: DatabaseSync,
  directory: string,
  attemptDigest: string,
): JiraResolutionReceipt | "unavailable" | "no-match" {
  const effect = db
    .prepare(
      `SELECT action_digest AS actionDigest, correlation_id AS correlationId,
       jira_no_effect_confirmed_at AS confirmedAt FROM chat_tool_mutations
     WHERE invocation_id=? AND (${UNCERTAIN_JIRA_EFFECT})`,
    )
    .get(attemptDigest);
  if (effect === undefined) return "no-match";
  const { actionDigest, correlationId, confirmedAt } = effect;
  if (!effectDigest(actionDigest) || typeof correlationId !== "string") return "unavailable";
  const receipt = { actionDigest, attemptDigest, correlationId };
  if (confirmedAt !== null) return receipt;
  if (!durableJiraResolution(directory, receipt, "verified-no-effect")) return "unavailable";
  db.prepare(
    "UPDATE chat_tool_mutations SET jira_no_effect_confirmed_at=? WHERE invocation_id=?",
  ).run(Date.now(), attemptDigest);
  return receipt;
}

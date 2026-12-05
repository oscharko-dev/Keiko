import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AtlassianHttpBodyRequest } from "@oscharko-dev/keiko-connectors";
import {
  connectorTransaction,
  type JiraChatToolMutationIntent,
} from "@oscharko-dev/keiko-connector-runtime/journal";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { durableJiraResolution } from "./activity.js";
import type { ConnectorState } from "./state.js";

const UNCERTAIN_JIRA_EFFECT = `source_kind='jira' AND jira_no_effect_confirmed_at IS NULL
  AND (phase IN ('dispatched','acknowledged') OR outcome IN ('unknown','succeeded-unconfirmed'))`;

export class EarlierJiraEffect extends Error {
  public constructor(public readonly actionDigest: string) {
    super("An earlier Jira effect is unresolved");
  }
}

function requestBody(body: string | undefined): readonly unknown[] {
  if (body === undefined) return [];
  try {
    return ["json", JSON.parse(body) as unknown];
  } catch {
    return ["text", body];
  }
}

function nativeEffect(request: AtlassianHttpBodyRequest): string {
  const { method, url, bodyJson, upload } = request;
  const body =
    upload === undefined
      ? requestBody(bodyJson)
      : ["upload", createHash("sha256").update(upload.bytes).digest("hex")];
  return sha256Hex(canonicalise([method, url, body]));
}

export function findUnsettledJiraEffect(
  db: DatabaseSync,
  intent: JiraChatToolMutationIntent,
  nativeDigest: string | null = null,
): string | undefined {
  const row = db
    .prepare(
      `SELECT action_digest AS digest FROM chat_tool_mutations
       WHERE chat_id=? AND operation=? AND invocation_id<>? AND (${UNCERTAIN_JIRA_EFFECT})
         AND (action_digest=? OR jira_effect_digest=?) LIMIT 1`,
    )
    .get(intent.chatId, intent.operation, intent.invocationId, intent.actionDigest, nativeDigest);
  if (row === undefined) return undefined;
  if (typeof row.digest !== "string" || !/^[a-f0-9]{64}$/u.test(row.digest))
    throw new TypeError("The earlier Jira action digest is invalid");
  return row.digest;
}

export function jiraEffectGuard(
  db: DatabaseSync,
  intent: JiraChatToolMutationIntent,
): {
  readonly admit: (request: AtlassianHttpBodyRequest) => boolean;
  readonly blocker: () => string | undefined;
} {
  let earlier: string | undefined;
  return {
    admit: (request): boolean => {
      if (earlier !== undefined) return false;
      const effect = nativeEffect(request);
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
  actionDigest: string,
): "recorded" | "unavailable" | "no-match" {
  const guard = state.guardJiraWrite();
  if (guard === undefined) return "unavailable";
  try {
    return connectorTransaction(state.db, () => {
      const [effect, duplicate] = state.db
        .prepare(
          `SELECT invocation_id AS id, correlation_id AS correlationId FROM chat_tool_mutations
           WHERE action_digest=? AND (${UNCERTAIN_JIRA_EFFECT}) LIMIT 2`,
        )
        .all(actionDigest);
      if (duplicate !== undefined || typeof effect?.id !== "string") return "no-match";
      if (typeof effect.correlationId !== "string") return "unavailable";
      state.db
        .prepare(
          "UPDATE chat_tool_mutations SET jira_no_effect_confirmed_at=? WHERE invocation_id=?",
        )
        .run(Date.now(), effect.id);
      durableJiraResolution(directory, effect.correlationId, actionDigest);
      return "recorded";
    });
  } finally {
    guard.close();
  }
}

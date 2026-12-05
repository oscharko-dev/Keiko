import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AtlassianHttpBodyRequest } from "@oscharko-dev/keiko-connectors";
import type { JiraChatToolMutationIntent } from "@oscharko-dev/keiko-connector-runtime/journal";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";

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

export function jiraEffectGuard(
  db: DatabaseSync,
  intent: JiraChatToolMutationIntent,
): {
  readonly admit: (request: AtlassianHttpBodyRequest) => boolean;
  readonly blocked: () => boolean;
} {
  let blocked = false;
  return {
    admit: (request): boolean => {
      if (blocked) return false;
      const effect = nativeEffect(request);
      // Earlier schema versions can preserve the outcome but cannot reconstruct the native body.
      const competing = db
        .prepare(
          `SELECT 1 FROM chat_tool_mutations
           WHERE chat_id=? AND operation=? AND invocation_id<>? AND source_kind='jira'
             AND (jira_effect_digest=? OR jira_effect_digest IS NULL)
             AND (phase IN ('dispatched','acknowledged') OR outcome IN ('unknown','succeeded-unconfirmed'))
           LIMIT 1`,
        )
        .get(intent.chatId, intent.operation, intent.invocationId, effect);
      blocked = competing !== undefined;
      if (blocked) return false;
      db.prepare("UPDATE chat_tool_mutations SET jira_effect_digest=? WHERE invocation_id=?").run(
        effect,
        intent.invocationId,
      );
      return true;
    },
    blocked: () => blocked,
  };
}

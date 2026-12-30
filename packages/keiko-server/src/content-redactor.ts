import type { ContentRedactionPolicy } from "@oscharko-dev/keiko-contracts";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import type { ExcerptRedactor } from "@oscharko-dev/keiko-local-knowledge";
import { deepRedactStrings, redact, redactContent, sha256Hex } from "@oscharko-dev/keiko-security";
import type { Redactor, UiHandlerDeps } from "./deps.js";
import { currentRedactionSecrets } from "./redaction-secrets.js";

// #4098: the deployment content policy. It is resolved once, at startup, from
// `KEIKO_CONTENT_REDACTION`, and lives on the deps graph. Owner decision 2026-11-04: what a person
// reads and what the model receives lose only the credential floor by default, so `deps.redactor` is
// that projection. Evidence, audit records and memory keep the strict projection through
// `strictRedactor`, and the Activity Log has its own stricter sink (`log-redaction.ts`).

/** The content policy of this deps graph; a graph without one keeps the default projection. */
export function deploymentContentPolicy(
  deps: Pick<UiHandlerDeps, "contentRedaction">,
): ContentRedactionPolicy {
  return deps.contentRedaction ?? "redact";
}

/**
 * The strict projection, whatever the deployment policy is: what evidence, audit records and memory
 * store. A graph already on the strict policy keeps its own redactor.
 */
export function strictRedactor(deps: UiHandlerDeps): Redactor {
  if (deploymentContentPolicy(deps) === "redact") return deps.redactor;
  return (value: unknown): unknown =>
    deepRedactStrings(value, (text) => redact(text, currentRedactionSecrets(deps)), {
      keepFixedValues: true,
    });
}

/** Projects private Chat content under the deployment policy, never diagnostics or evidence. */
export function currentContentRedactor(deps: UiHandlerDeps): Redactor {
  return currentContentProjection(deps).redact;
}

/** Only the built-in projection has a known, immutable set of inputs for a managed read. */
export function currentContentProjection(deps: UiHandlerDeps): {
  readonly redact: Redactor;
  readonly reuseGuard?: () => string;
} {
  if (deploymentContentPolicy(deps) === "redact") return { redact: deps.redactor };
  const secrets = currentRedactionSecrets(deps);
  let stamp: string | undefined;
  return {
    redact: (value: unknown): unknown =>
      deepRedactStrings(value, (text) => redactContent(text, "preserve", secrets), {
        keepFixedValues: true,
      }),
    reuseGuard: (): string => {
      stamp ??= sha256Hex(JSON.stringify(secrets));
      return stamp;
    },
  };
}

/** What masks a Pod passage for a provider: `redact`, with the deployment's secrets beside it. */
export function excerptRedactor(
  deps: UiHandlerDeps,
  redact: (text: string) => string,
): ExcerptRedactor {
  return Object.assign((text: string): string => redact(text), {
    secrets: currentRedactionSecrets(deps),
  });
}

/**
 * Hands a Chat answer model port the deployment policy, so the gateway preserves the answer only
 * for the Chat calls that ask for it. Under the default policy the port is returned unchanged.
 */
export function withChatContentPolicy(deps: UiHandlerDeps, model: ModelPort): ModelPort {
  if (deploymentContentPolicy(deps) === "redact") return model;
  const { callStream } = model;
  return {
    call: (request, signal) => model.call({ ...request, contentRedaction: "preserve" }, signal),
    ...(callStream === undefined
      ? {}
      : {
          callStream: (request, signal) =>
            callStream.call(model, { ...request, contentRedaction: "preserve" }, signal),
        }),
  };
}

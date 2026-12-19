// One central embedding model answers every Knowledge Pod question (#4821). A pod whose index was
// built with another model lives in a different vector space: its scores cannot be compared with
// the central model's, and its question vector would have to come from a model the person no
// longer chose. Retrieval therefore refuses such a pod as a whole until it is re-indexed, and
// never mixes two embedding spaces in one answer.

import type { EmbeddingModelIdentity } from "@oscharko-dev/keiko-contracts";

export interface CentralEmbeddingModel {
  readonly modelId: string;
  // The non-secret endpoint identity, `openai-compatible:<fingerprint>`, that new indexes store.
  readonly provider: string;
}

const FINGERPRINTED_PROVIDER_PREFIX = "openai-compatible:";

// Pods indexed before the endpoint fingerprint existed store a generic provider label. They stay
// comparable by model id alone; a fingerprinted label must name the same endpoint.
export function storedEmbeddingProviderMatches(
  storedProvider: string,
  configuredProvider: string,
): boolean {
  if (!storedProvider.startsWith(FINGERPRINTED_PROVIDER_PREFIX)) return true;
  return storedProvider === configuredProvider;
}

export function embeddingIdentityMatchesCentralModel(
  identity: Pick<EmbeddingModelIdentity, "modelId" | "provider">,
  central: CentralEmbeddingModel,
): boolean {
  return (
    identity.modelId === central.modelId &&
    storedEmbeddingProviderMatches(identity.provider, central.provider)
  );
}

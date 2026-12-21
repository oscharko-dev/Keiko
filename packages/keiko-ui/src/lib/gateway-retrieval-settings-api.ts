import {
  GATEWAY_RETRIEVAL_SETTINGS_PATH,
  type GatewayEmbeddingChangePreview,
  type GatewayRetrievalSettings,
  type GatewayRetrievalSettingsRequest,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-embedding-migration";
import { bffFetchJson } from "./http";

export function getGatewayRetrievalSettings(
  signal: AbortSignal,
): Promise<GatewayRetrievalSettings> {
  return bffFetchJson(GATEWAY_RETRIEVAL_SETTINGS_PATH, { signal });
}

function updateRetrievalSettings<T>(request: GatewayRetrievalSettingsRequest): Promise<T> {
  return bffFetchJson(GATEWAY_RETRIEVAL_SETTINGS_PATH, {
    method: "POST",
    body: JSON.stringify(request),
  });
}

export function previewGatewayEmbeddingModel(
  modelId: string | null,
): Promise<GatewayEmbeddingChangePreview> {
  return updateRetrievalSettings({ action: "preview-embedding", modelId });
}

export function confirmGatewayEmbeddingModel(
  modelId: string | null,
  revision: string,
): Promise<GatewayRetrievalSettings> {
  return updateRetrievalSettings({ action: "confirm-embedding", modelId, revision });
}

export async function cancelGatewayEmbeddingModel(revision: string): Promise<void> {
  await updateRetrievalSettings({ action: "cancel-embedding", revision });
}

export async function getGatewayRerankerChoices(): Promise<readonly string[]> {
  const response = await updateRetrievalSettings<{ readonly modelIds: readonly string[] }>({
    action: "list-rerankers",
  });
  return response.modelIds;
}

export function selectGatewayReranker(modelId: string | null): Promise<GatewayRetrievalSettings> {
  return updateRetrievalSettings({ action: "set-reranker", modelId });
}

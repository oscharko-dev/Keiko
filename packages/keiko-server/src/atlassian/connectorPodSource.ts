// Which connection fills a connector pod. A pod synced from Jira or Confluence mounts its items under
// a synthetic root (ADR-0128 D5): there is no folder on disk, so a run over the pod's documents cannot
// read anything and only a sync brings its content.

import type { KnowledgeCapsule } from "@oscharko-dev/keiko-contracts";
import { ATLASSIAN_CONNECTOR_AUTH_REF_PREFIX } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import {
  KnowledgeStoreError,
  listConnectorSourceMetadata,
  type ConnectorSourceMetadata,
  type KnowledgeStore,
} from "@oscharko-dev/keiko-local-knowledge";

const CONNECTOR_ID_PREFIX = "cred-";

// The connector identity a pod is keyed by: derived from the credential's opaque authRef so it is
// stable across credential ROTATION (vault.set on the same reference) yet never a display name or
// URL. The `cred-` prefix keeps it inside the contracts' safe-identifier alphabet.
export function connectorIdForAuthRef(authRef: string): string {
  return `${CONNECTOR_ID_PREFIX}${authRef.slice(ATLASSIAN_CONNECTOR_AUTH_REF_PREFIX.length)}`;
}

function authRefForConnectorId(connectorId: string): string {
  return `${ATLASSIAN_CONNECTOR_AUTH_REF_PREFIX}${connectorId.slice(CONNECTOR_ID_PREFIX.length)}`;
}

function connectorSources(
  store: KnowledgeStore,
  capsule: KnowledgeCapsule,
): readonly ConnectorSourceMetadata[] {
  try {
    return listConnectorSourceMetadata(store, capsule.id);
  } catch (error) {
    // An unreadable scope cannot be synced, and it must not keep the pod from being listed or opened:
    // the pod summary leaves it out the same way.
    if (error instanceof KnowledgeStoreError) return [];
    throw error;
  }
}

/** A connector's files are named by internal ids, which mean nothing to a person. */
export function hasConnectorSource(store: KnowledgeStore, capsule: KnowledgeCapsule): boolean {
  return (
    store._internal.db
      .prepare("SELECT 1 FROM connector_sources WHERE capsule_id = ? LIMIT 1")
      .get(capsule.id) !== undefined
  );
}

/** The saved association still owns the mount when its approved scope cannot be decoded. */
export function hasOnlyConnectorSources(store: KnowledgeStore, capsule: KnowledgeCapsule): boolean {
  const sources = store._internal.db
    .prepare("SELECT source_id FROM connector_sources WHERE capsule_id = ?")
    .all(capsule.id);
  const owned = new Set(sources.map((source) => source.source_id));
  return owned.size > 0 && capsule.sourceIds.every((sourceId) => owned.has(sourceId));
}

/**
 * The connection whose sync fills the pod, when nothing else does. A pod that also holds a folder or
 * files of the person has something to process, so it carries none.
 */
export function connectorPodAuthRef(
  store: KnowledgeStore,
  capsule: KnowledgeCapsule,
): { readonly connectorAuthRef?: string } {
  const [sourceId, ...others] = capsule.sourceIds;
  if (others.length > 0) return {};
  const sources = connectorSources(store, capsule);
  // An approved shell attaches its source only when a sync first applies content.
  const source =
    sourceId === undefined && sources.length === 1
      ? sources[0]
      : sources.find((entry) => entry.sourceId === sourceId);
  return source === undefined
    ? {}
    : { connectorAuthRef: authRefForConnectorId(source.connectorId) };
}

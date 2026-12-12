import {
  createConnectorDraftStore,
  type ConnectorDraftStore,
} from "@oscharko-dev/keiko-connectors";
import type { UiStore } from "./types.js";

const stores = new WeakMap<UiStore, ConnectorDraftStore>();

export function connectorDraftsForStore(store: UiStore): ConnectorDraftStore {
  const found = stores.get(store);
  if (found !== undefined) return found;
  const created = createConnectorDraftStore();
  stores.set(store, created);
  return created;
}

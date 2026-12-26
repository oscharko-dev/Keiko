import type { WorkspaceApi } from "../../hooks/useWorkspace.types";

/** A readiness refusal opens the existing model verification controls; it never runs a probe. */
export const OPEN_MODEL_SETTINGS_EVENT = "keiko:settings:open-models";

export function requestModelSettings(): void {
  window.dispatchEvent(new CustomEvent(OPEN_MODEL_SETTINGS_EVENT));
}

/** The tab travels with the window, so a panel that is still loading opens on it as well. */
export function openEditorSettingsPanel(api: Pick<WorkspaceApi, "add">): void {
  api.add("settings", { initialTab: "editor" });
}

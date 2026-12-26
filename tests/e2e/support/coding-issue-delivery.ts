import { join } from "node:path";
import { fixtureModeFile } from "./atomic-json-file.js";
import { e2eStateDir } from "./e2e-state-dir.js";

export const DELIVERY_PORT = 32587;
export const DELIVERY_DESCRIPTION_MODEL_ID = "delivery-description-model";
export const DELIVERY_DESCRIPTION_MODEL_API_KEY = "delivery-description-provider-secret";
export const DELIVERY_LAUNCHER_SECRET = "draft-delivery-3387-local-pairing-fixture";
export const DELIVERY_REPOSITORY = "fixture/issue-delivery";
export const DELIVERY_URL = `https://github.com/${DELIVERY_REPOSITORY}.git`;
export const DELIVERY_TITLE = "fix: deliver the accepted issue <script>";
export const DELIVERY_TEMPLATE = "## Review notes\n\nPreserved template <img src=x>.\n";
export const DELIVERY_OPERATIONS = [
  "push-propose",
  "push-execute",
  "pr-propose",
  "pr-execute",
  "reconcile",
] as const;
export type DeliveryFixtureOperation = (typeof DELIVERY_OPERATIONS)[number];
export function deliveryStateDir(): string {
  return e2eStateDir("coding-issue-delivery-3387");
}
export function deliveryRepository(stateDir: string): string {
  return join(stateDir, "repository");
}
export function deliveryManagedRoot(stateDir: string): string {
  return join(stateDir, "bff-state", "ui-db", "task-workspaces");
}
export function deliveryRemote(stateDir: string): string {
  return join(stateDir, "remote.git");
}
// The spec alone writes the provider's mode and the e2e server alone the selected branch, each into
// its own file. In one file with the counters, a wrapped git process put an old copy of both back.
export type DeliveryProviderMode =
  "normal" | "push-response-loss" | "create-response-loss" | "read-failure";
export const deliveryModeFile = fixtureModeFile<DeliveryProviderMode>("provider-mode.json");
export function deliveryHeadRefPath(stateDir: string): string {
  return join(stateDir, "provider-head-ref.json");
}
export function deliveryLocalGitFailurePath(stateDir: string): string {
  return join(stateDir, "last-local-git-failure.json");
}
export function deliveryProviderState(stateDir: string): string {
  return join(stateDir, "provider-state.json");
}
export function deliveryRevisionPath(stateDir: string): string {
  return join(stateDir, "issue-revision.txt");
}
export function deliveryDescriptionModelState(stateDir: string): string {
  return join(stateDir, "description-model-state.json");
}

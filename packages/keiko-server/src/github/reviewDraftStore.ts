import { createGitHubReviewDrafts } from "@oscharko-dev/keiko-connectors/github-provider";
import type { UiHandlerDeps } from "../deps.js";
import { connectorDraftsForStore } from "../store/connectorDrafts.js";

export function gitHubReviewDrafts(
  store: UiHandlerDeps["store"],
  owner: string,
  fingerprint: string,
): ReturnType<typeof createGitHubReviewDrafts> {
  return createGitHubReviewDrafts(connectorDraftsForStore(store), owner, fingerprint);
}

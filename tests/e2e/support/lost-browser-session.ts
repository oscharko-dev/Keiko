import type { Page } from "@playwright/test";

/**
 * A window whose app session is gone (a restarted Keiko) keeps its shell while the BFF refuses
 * every browser read at ingress (ADR-0141). The paired fixture browser cannot lose its real
 * session mid-test without losing its workspace, so these reads answer the BFF's exact refusal.
 */
export async function refuseLostSessionReads(
  page: Page,
  patterns: readonly (string | RegExp)[],
  // The session ends once this settles; a read asked before then waits and is refused at that moment.
  lost: Promise<void> = Promise.resolve(),
): Promise<() => Promise<void>> {
  for (const pattern of patterns) {
    await page.route(pattern, async (route) => {
      await lost;
      await route.fulfill({
        status: 401,
        json: {
          error: {
            code: "BROWSER_SESSION_REQUIRED",
            message: "Connect a browser to use this route.",
            correlationId: "lost-browser-session",
          },
        },
      });
    });
  }
  // A later pairing restores the session: the reads reach the real BFF again.
  return async (): Promise<void> => {
    for (const pattern of patterns) await page.unroute(pattern);
  };
}

/** The run-scoped session channels a Workbench reads for its run. */
export const RUN_CHANNEL_READS =
  /\/api\/coding-workbench\/runtime\/runs\/[^/]+\/(?:questions|skills|mcp|commands|inbox|research|revert)(?:\?.*)?$/u;

/** The Workbench's run-scoped session channels and its pairing read. */
export const WORKBENCH_SESSION_READS: readonly RegExp[] = [
  RUN_CHANNEL_READS,
  /\/api\/workspaces(?:\?.*)?$/u,
];

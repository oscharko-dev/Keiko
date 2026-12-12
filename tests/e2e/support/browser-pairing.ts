import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { mintLauncherPairingAttestation } from "@oscharko-dev/keiko-server";

const PAIR_PATH = "/api/coding-workbench/app-session/pair";

/**
 * Pairs the browser context of `page` with a single-use launcher attestation minted against the
 * secret the server under test resolves, as the launcher's handoff does, and returns only once a
 * protected workspace read succeeds (#4673). The session cookie lands in the context, so the page's
 * own requests and `page.request` both carry it, with no navigation: a fixture pairs before it
 * reads the workspace store or a human route, and a journey re-pairs an open page after a restart.
 */
export async function pairBrowserPage(page: Page, secret: string, origin?: string): Promise<void> {
  const base = origin ?? configuredOrigin();
  const issuedAtMs = Date.now();
  const response = await page.request.post(`${base}${PAIR_PATH}`, {
    headers: { Origin: base, "X-Keiko-CSRF": "1" },
    data: mintLauncherPairingAttestation({
      secret,
      requestId: `req_e2e_${randomUUID()}`,
      issuedAtMs,
    }),
  });
  expect(response.ok(), `pairing returned ${String(response.status())}`).toBe(true);
  await expect
    .poll(async () => (await page.request.get(`${base}/api/workspace/state`)).status())
    .toBe(200);
}

function configuredOrigin(): string {
  const baseURL = test.info().project.use.baseURL;
  if (baseURL === undefined) throw new Error("Pairing needs an origin or a configured base URL.");
  return new URL(baseURL).origin;
}

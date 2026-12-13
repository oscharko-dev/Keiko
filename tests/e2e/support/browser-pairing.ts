import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { encodeCodingAppSessionPairingFragment } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { mintLauncherPairingAttestation } from "@oscharko-dev/keiko-server";

const PAIR_PATH = "/api/coding-workbench/app-session/pair";

function attestation(secret: string): ReturnType<typeof mintLauncherPairingAttestation> {
  return mintLauncherPairingAttestation({
    secret,
    requestId: `req_e2e_${randomUUID()}`,
    issuedAtMs: Date.now(),
  });
}

/**
 * Pairs the browser context of `page` with a single-use launcher attestation minted against the
 * secret the server under test resolves, as the launcher's handoff does, and returns only once a
 * protected workspace read succeeds (#4673). The session cookies land in the context, so its
 * requests to the scoped API paths carry them, with no navigation: a fixture pairs before it reads
 * the workspace store or a human route, and a journey re-pairs an open page after a restart.
 */
export async function pairBrowserPage(page: Page, secret: string, origin?: string): Promise<void> {
  const base = origin ?? configuredOrigin();
  const response = await page.request.post(`${base}${PAIR_PATH}`, {
    headers: { Origin: base, "X-Keiko-CSRF": "1" },
    data: attestation(secret),
  });
  expect(response.ok(), `pairing returned ${String(response.status())}`).toBe(true);
  await expect
    .poll(async () => (await page.request.get(`${base}/api/workspace/state`)).status())
    .toBe(200);
}

/** Pairs through the open page's launcher handoff so the client sees the session change. */
export async function redeemLauncherPairingInPage(
  page: Page,
  secret: string,
  origin: string,
): Promise<void> {
  const paired = page.waitForResponse(
    (response) =>
      response.url() === `${origin}${PAIR_PATH}` && response.request().method() === "POST",
  );
  const fragment = encodeCodingAppSessionPairingFragment(attestation(secret));
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, fragment);
  const result = await paired;
  expect(result.ok(), `pairing returned ${String(result.status())}`).toBe(true);
}

function configuredOrigin(): string {
  const baseURL = test.info().project.use.baseURL;
  if (baseURL === undefined) throw new Error("Pairing needs an origin or a configured base URL.");
  return new URL(baseURL).origin;
}

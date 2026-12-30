import { isMemoriaVivaOffered as checkoutDecision } from "@oscharko-dev/keiko-contracts/bff-wire";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { artifactUnderTest } from "./artifact-under-test.js";

function isDecisionModule(value: unknown): value is { isMemoriaVivaOffered: () => unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    "isMemoriaVivaOffered" in value &&
    typeof value.isMemoriaVivaOffered === "function"
  );
}

// A release-lab install bundles its own contracts inside the CLI package. Loading its exact file
// keeps a missing contract from resolving up the directory tree into the checkout.
async function releaseOffersMemory(): Promise<boolean> {
  const artifact = artifactUnderTest();
  if (artifact === undefined) return checkoutDecision();
  const root = dirname(dirname(dirname(artifact.bin)));
  const contract = join(
    root,
    "node_modules",
    "@oscharko-dev",
    "keiko-contracts",
    "dist",
    "bff-wire.js",
  );
  const installed: unknown = await import(pathToFileURL(contract).href);
  if (!isDecisionModule(installed))
    throw new Error("Missing memory decision in the installed contracts.");
  const offered: unknown = installed.isMemoriaVivaOffered();
  if (typeof offered !== "boolean") throw new Error("Invalid installed memory decision.");
  return offered;
}

const offered = await releaseOffersMemory();

/**
 * A journey through MemoriaViva runs only while the release offers it (owner decision 2026-12-18,
 * #4846). The same decision hides it in the interface and switches the server's memory off, so the
 * journeys come back on their own when MemoriaViva is offered again.
 */
export function skipUnlessMemoriaVivaOffered(): void {
  // NOSONAR S1607: the skip states its reason, the release's one decision whether MemoriaViva is
  // offered, and lifts by itself once it is offered again.
  test.skip(!offered, "MemoriaViva is not offered in this release (#4846)"); // NOSONAR
}

/** Memory is off until the person allows it; a journey about memory starts with that decision. */
export async function allowMemory(request: APIRequestContext): Promise<void> {
  const response = await request.put("/api/memory/enablement", {
    headers: { "X-Keiko-CSRF": "1" },
    data: { enabled: true },
  });
  expect(response.ok(), await response.text().catch(() => "")).toBe(true);
}

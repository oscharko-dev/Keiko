import { isMemoriaVivaOffered } from "@oscharko-dev/keiko-contracts/bff-wire";
import { expect, test, type APIRequestContext } from "@playwright/test";

/**
 * A journey through MemoriaViva runs only while the release offers it (owner decision 2026-12-18,
 * #4846). The same decision hides it in the interface and switches the server's memory off, so the
 * journeys come back on their own when MemoriaViva is offered again.
 */
export function skipUnlessMemoriaVivaOffered(): void {
  // NOSONAR S1607: the skip states its reason, the release's one decision whether MemoriaViva is
  // offered, and lifts by itself once it is offered again.
  test.skip(!isMemoriaVivaOffered(), "MemoriaViva is not offered in this release (#4846)"); // NOSONAR
}

/** Memory is off until the person allows it; a journey about memory starts with that decision. */
export async function allowMemory(request: APIRequestContext): Promise<void> {
  const response = await request.put("/api/memory/enablement", {
    headers: { "X-Keiko-CSRF": "1" },
    data: { enabled: true },
  });
  expect(response.ok(), await response.text().catch(() => "")).toBe(true);
}

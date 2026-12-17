import { expect, type APIRequestContext } from "@playwright/test";

/** Memory is off until the person allows it; a journey about memory starts with that decision. */
export async function allowMemory(request: APIRequestContext): Promise<void> {
  const response = await request.put("/api/memory/enablement", {
    headers: { "X-Keiko-CSRF": "1" },
    data: { enabled: true },
  });
  expect(response.ok(), await response.text().catch(() => "")).toBe(true);
}

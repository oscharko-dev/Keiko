"use client";
import { CODING_APP_SESSION_BROWSER_OPEN_WAIT_MS } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { bffFetchJson } from "./http";

/** A content-free request. Launcher proof travels only through the native browser opener. */
export async function openLauncherBrowser(): Promise<void> {
  const result = await bffFetchJson<unknown>(
    "/api/coding-workbench/app-session/open-browser",
    {
      method: "POST",
      cache: "no-store",
      body: JSON.stringify({ origin: window.location.origin }),
      signal: AbortSignal.timeout(CODING_APP_SESSION_BROWSER_OPEN_WAIT_MS),
    },
    { repairSession: false },
  );
  if (
    result === null ||
    typeof result !== "object" ||
    !("state" in result) ||
    result.state !== "opened"
  )
    throw new TypeError("Browser launch unavailable.");
}

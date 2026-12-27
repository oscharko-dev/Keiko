"use client";
import { CODING_APP_SESSION_BROWSER_OPEN_WAIT_MS } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { bffFetchJson } from "./http";

/**
 * A content-free request. Launcher proof travels only through the native browser opener. `busy` is no
 * failure of this request: the server is still opening a window for an earlier one, or received that
 * only seconds ago.
 */
export async function openLauncherBrowser(): Promise<"opened" | "busy"> {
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
    (result.state !== "opened" && result.state !== "busy")
  )
    throw new TypeError("Browser launch unavailable.");
  return result.state;
}

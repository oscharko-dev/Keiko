import { request, type FullConfig } from "@playwright/test";
import { chmod, rm, writeFile } from "node:fs/promises";
import { FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET } from "./file-history-2531.js";

export default async function preparePairedBrowserState(
  config: FullConfig,
): Promise<() => Promise<void>> {
  const options = config.projects[0]?.use;
  if (options?.baseURL === undefined || typeof options.storageState !== "string")
    throw new Error("The paired browser fixture needs a base URL and a storage-state path.");
  const storagePath = options.storageState;
  const { mintLauncherPairingAttestation } = await import("@oscharko-dev/keiko-server");
  const origin = new URL(options.baseURL).origin;
  const context = await request.newContext({ baseURL: origin });
  try {
    const issuedAtMs = Date.now();
    const response = await context.post("/api/coding-workbench/app-session/pair", {
      headers: { Origin: origin, "X-Keiko-CSRF": "1" },
      data: mintLauncherPairingAttestation({
        secret: FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET,
        requestId: `req_smoke_fixture_${String(issuedAtMs)}`,
        issuedAtMs,
      }),
    });
    const state = await context.storageState();
    if (
      !response.ok() ||
      !state.cookies.some(
        (cookie) =>
          cookie.path === "/api/workspace" && cookie.httpOnly && cookie.sameSite === "Strict",
      )
    ) {
      const paths = state.cookies.map((cookie) => cookie.path).join(",");
      throw new Error(
        `The browser fixture did not receive a paired workspace session (status ${String(
          response.status(),
        )}, cookie paths ${paths || "none"}).`,
      );
    }
    await writeFile(storagePath, JSON.stringify(state), { mode: 0o600 });
    // The mode applies only to a new file: keep a reused path owner-only too.
    await chmod(storagePath, 0o600);
  } finally {
    await context.dispose();
  }
  return async (): Promise<void> => rm(storagePath, { force: true });
}

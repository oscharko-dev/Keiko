import { request, type APIRequestContext, type FullConfig } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { chmod, rm, writeFile } from "node:fs/promises";
import { FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET } from "./file-history-2531.js";

export async function pairBrowserWorkspace(
  context: APIRequestContext,
  origin: string,
): Promise<Awaited<ReturnType<APIRequestContext["storageState"]>>> {
  const { mintLauncherPairingAttestation } = await import("@oscharko-dev/keiko-server");
  const response = await context.post(
    new URL("/api/coding-workbench/app-session/pair", origin).href,
    {
      headers: { Origin: origin, "X-Keiko-CSRF": "1" },
      data: mintLauncherPairingAttestation({
        secret: FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET,
        requestId: `req_smoke_fixture_${randomUUID()}`,
        issuedAtMs: Date.now(),
      }),
    },
  );
  const state = await context.storageState();
  if (
    !response.ok() ||
    !state.cookies.some(
      (cookie) =>
        cookie.path === "/api/workspace" && cookie.httpOnly && cookie.sameSite === "Strict",
    )
  ) {
    throw new Error("The browser fixture did not receive a paired workspace session.");
  }
  return state;
}

export default async function preparePairedBrowserState(
  config: FullConfig,
): Promise<() => Promise<void>> {
  const options = config.projects[0]?.use;
  if (options?.baseURL === undefined || typeof options.storageState !== "string")
    throw new Error("The paired browser fixture needs a base URL and a storage-state path.");
  const storagePath = options.storageState;
  const origin = new URL(options.baseURL).origin;
  const context = await request.newContext({ baseURL: origin });
  try {
    const state = await pairBrowserWorkspace(context, origin);
    await writeFile(storagePath, JSON.stringify(state), { mode: 0o600 });
    // The mode applies only to a new file: keep a reused path owner-only too.
    await chmod(storagePath, 0o600);
  } finally {
    await context.dispose();
  }
  return async (): Promise<void> => rm(storagePath, { force: true });
}

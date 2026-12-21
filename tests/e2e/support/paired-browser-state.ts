import { request, type FullConfig } from "@playwright/test";
import { chmod, rm, writeFile } from "node:fs/promises";
import { FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET } from "./file-history-2531.js";
import { artifactUnderTest, assertArtifactShell } from "./artifact-under-test.js";

/**
 * The cookie path that proves the browser holds a paired session. #4673 (first released in 1.5.16)
 * moved the workspace routes behind pairing; a release before it pairs the chat routes only. The
 * older path applies only when the lab runs an installed release older than 1.5.16 (a negative
 * control, #4857); every current build must still issue the workspace cookie.
 */
function pairedSessionCookiePath(): string {
  const version = artifactUnderTest()?.productVersion;
  if (version === undefined) return "/api/workspace";
  const [major = 0, minor = 0, patch = 0] = version.split(/[.-]/u).map(Number);
  const beforePairedWorkspace = major * 1e6 + minor * 1e3 + patch < 1_005_016;
  return beforePairedWorkspace ? "/api/chats" : "/api/workspace";
}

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
    await assertArtifactShell(context);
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
    const sessionPath = pairedSessionCookiePath();
    if (
      !response.ok() ||
      !state.cookies.some(
        (cookie) => cookie.path === sessionPath && cookie.httpOnly && cookie.sameSite === "Strict",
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

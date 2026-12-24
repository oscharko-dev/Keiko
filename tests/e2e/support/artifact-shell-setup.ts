import { request, type FullConfig } from "@playwright/test";
import { assertArtifactShell } from "./artifact-under-test.js";

// Verify the installed UI before pairing. Only the release runner starts the installed CLI.
export default async function verifyInstalledShell(config: FullConfig): Promise<void> {
  const baseURL = config.projects[0]?.use.baseURL;
  if (baseURL === undefined) throw new Error("The installed UI needs a base URL.");
  const context = await request.newContext({ baseURL });
  try {
    await assertArtifactShell(context);
  } finally {
    await context.dispose();
  }
}

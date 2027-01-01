import { bffFetchJson } from "./http";

// #4931: the notice about a run without its process guard (design-system/messages.html#notices).
const PROTECTION_NOTICE_PATH = "/api/coding-workbench/protection-notice";

/** Whether the notice was closed since Keiko started, and which program start that answer is for. */
export async function fetchProtectionNotice(): Promise<{
  readonly closed: boolean;
  readonly start: string;
}> {
  const body = await bffFetchJson<{ readonly closed: unknown; readonly start: unknown }>(
    PROTECTION_NOTICE_PATH,
    { signal: AbortSignal.timeout(15_000) },
  );
  return { closed: body.closed === true, start: String(body.start) };
}

/** Closes the notice for every window, task and browser tab until Keiko is started again. */
export async function closeProtectionNotice(): Promise<void> {
  await bffFetchJson<unknown>(PROTECTION_NOTICE_PATH, {
    method: "PUT",
    body: JSON.stringify({ closed: true }),
    keepalive: true,
    signal: AbortSignal.timeout(15_000),
  });
}

/** The host atomically assigns the one informational card to the first open Workbench. */
export async function claimWindowsCommandsNotice(mcp = false): Promise<boolean> {
  const result = await bffFetchJson<{ readonly show: unknown }>(PROTECTION_NOTICE_PATH, {
    method: "PUT",
    body: JSON.stringify(mcp ? { shown: true, mcp: true } : { shown: true }),
    signal: AbortSignal.timeout(15_000),
  });
  return result.show === true;
}

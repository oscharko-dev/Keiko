import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { useGitHubConnections } from "./useGitHubConnections";
import { useGitHubPodsCatalog } from "./useGitHubPodChoices";
import { usePodChoices } from "./useJiraPodChoices";
import { useMcpServerChoices } from "./useMcpServerChoices";

vi.mock("@/lib/client-diagnostics", async (original) => ({
  ...(await original<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic: vi.fn(),
}));
vi.mock("@/lib/coding-app-session-client", async (original) => ({
  ...(await original<typeof import("@/lib/coding-app-session-client")>()),
  codingAppSessionPairingSettled: vi.fn().mockResolvedValue(true),
}));

beforeEach(() => vi.mocked(reportClientDiagnostic).mockClear());

const refuse = (): Promise<never> =>
  Promise.reject(
    Object.assign(new ApiError("SYNTHETIC", "Synthetic private text.", 503), {
      correlationId: "synthetic-correlation",
    }),
  );

// Every provider list a person can pick from leaves the same evidence when it cannot be read.
it.each([
  ["GitHub connections", (): { failed: boolean } => useGitHubConnections(refuse)],
  ["GitHub Pods", (): { failed: boolean } => useGitHubPodsCatalog(true, refuse)],
  ["Jira Pods", (): { failed: boolean } => usePodChoices(refuse, true)],
  ["MCP servers", (): { failed: boolean } => useMcpServerChoices(refuse)],
])("reports a failed read of the %s once, without its text", async (provider, useList) => {
  const { result } = renderHook(useList);
  await waitFor(() => expect(result.current.failed).toBe(true));
  expect(reportClientDiagnostic).toHaveBeenCalledExactlyOnceWith(
    `${provider} could not be loaded.`,
    expect.objectContaining({
      kind: "other",
      errorKind: "unavailable",
      correlationId: "synthetic-correlation",
      errorEvidence: expect.objectContaining({ errorClass: "ApiError" }),
    }),
  );
  expect(JSON.stringify(vi.mocked(reportClientDiagnostic).mock.calls)).not.toContain("private");
});

import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, it, expect, vi } from "vitest";
import { defaultAtlassianConnectorsClient } from "@/lib/atlassian-connectors-api";
import * as githubPods from "@/lib/github-pods-api";
import * as githubConnections from "@/lib/github-connectors-api";
import * as knowledge from "@/lib/local-knowledge-api";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticWriter,
} from "@/lib/client-diagnostics";
import { ConnectorGraph } from "./connector-graph";

vi.mock("next/navigation", () => ({
  useRouter: (): { push: () => void } => ({ push: vi.fn() }),
  useSearchParams: (): URLSearchParams => new URLSearchParams(),
}));

afterEach(() => {
  resetClientDiagnosticWriter();
  vi.restoreAllMocks();
});

function liveSummary(): HTMLOutputElement {
  const summary = screen
    .getAllByRole("status")
    .find((element) => element.classList.contains("visually-hidden"));
  if (!(summary instanceof HTMLOutputElement)) throw new Error("Missing catalog live summary");
  return summary;
}

it.each(["Jira", "GitHub"] as const)(
  "holds the zero announcement while the empty %s list is read again",
  async (kind) => {
    const diagnostics = vi.fn<ClientDiagnosticWriter>();
    setClientDiagnosticWriter(diagnostics);
    const jira = vi.spyOn(defaultAtlassianConnectorsClient, "listConnectors").mockResolvedValue([]);
    const github = vi.spyOn(githubPods, "listGitHubPods").mockResolvedValue([]);
    vi.spyOn(githubConnections, "listGitHubConnections").mockResolvedValue({ connections: [] });
    vi.spyOn(knowledge, "fetchEmbeddingMigration").mockResolvedValue({
      active: { modelId: "current" },
      activeConfigured: true,
      running: false,
      needed: false,
      pods: [],
    });
    render(
      <ConnectorGraph
        fetchCapsulesImpl={() => Promise.resolve({ capsules: [] })}
        fetchCapsuleSetsImpl={() => Promise.resolve({ capsuleSets: [] })}
      />,
    );
    await waitFor(() => expect(liveSummary()).toHaveTextContent(/^0 Knowledge Pods$/u));
    let settle!: (pods: never[]) => void;
    const held = new Promise<never[]>((resolve) => {
      settle = resolve;
    });
    (kind === "Jira" ? jira : github).mockReturnValue(held);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(screen.getByTestId("empty-state")).toBeVisible();
    expect(liveSummary()).toBeEmptyDOMElement();
    await act(async () => settle([]));
    expect(liveSummary()).toHaveTextContent(/^0 Knowledge Pods$/u);
    const stage = diagnostics.mock.calls.flatMap(([, meta]) =>
      meta?.stageReport?.stage === "knowledge pod count refresh" ? [meta] : [],
    );
    expect(stage.map((meta) => meta.stageReport?.phase)).toEqual(["started", "settled"]);
    expect(stage[0]?.correlationId).toBeTruthy();
    expect(stage[1]?.correlationId).toBe(stage[0]?.correlationId);
  },
);

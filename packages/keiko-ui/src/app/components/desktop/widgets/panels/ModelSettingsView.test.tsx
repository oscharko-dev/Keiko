import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { model } from "@/test-utils/chat-session-fixtures";
import { ModelsTabContent } from "./ModelSettingsView";

vi.mock("@/lib/gateway-retrieval-settings-api", () => ({
  getGatewayRetrievalSettings: vi.fn().mockResolvedValue({
    embeddingModelIds: [],
    effectiveEmbeddingModelId: null,
    automaticEmbeddingModelId: null,
    selectedEmbeddingModelId: null,
    rerankerModelId: null,
  }),
  getGatewayRerankerChoices: vi.fn().mockResolvedValue([]),
}));

it("asks to check tools again when a previous proof no longer grants tool access", async () => {
  const expired = model({
    toolCalling: false,
    toolCallingVerification: {
      status: "verified",
      checkedAt: "2026-12-24T08:00:00.000Z",
      probe: "gateway-tool-calling-v1",
      configurationFingerprint: "fixture",
    },
  });
  render(
    <ModelsTabContent
      gatewayConfigured
      models={[expired]}
      embeddingModelId={undefined}
      newChatModelId={undefined}
      modelError={undefined}
      loadingModels={false}
      readiness={{}}
      configGeneration={1}
      config={null}
      onOpenSetup={vi.fn()}
      onRetry={vi.fn()}
      onRunReadiness={vi.fn()}
      onDeactivate={vi.fn()}
      onCapabilityApplied={vi.fn()}
    />,
  );
  expect(await screen.findByText(/tool check needed again/u)).toBeInTheDocument();
  expect(screen.queryByText(/tools not checked yet|chat only, no tools/u)).toBeNull();
});

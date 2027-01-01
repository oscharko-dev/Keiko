import { fireEvent, render, screen, within, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import type { SafeGatewayConfig, ModelCapability } from "@/lib/types";
import { model } from "@/test-utils/chat-session-fixtures";
import styles from "./ModelSettings.module.css";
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

function renderModels(
  chat: ModelCapability | readonly ModelCapability[],
  config: SafeGatewayConfig | null,
): void {
  render(
    <I18nProvider>
      <ModelsTabContent
        gatewayConfigured
        models={Array.isArray(chat) ? [...chat] : [chat as ModelCapability]}
        embeddingModelId={undefined}
        newChatModelId={undefined}
        modelError={undefined}
        loadingModels={false}
        readiness={{}}
        configGeneration={1}
        config={config}
        onOpenSetup={vi.fn()}
        onRetry={vi.fn()}
        onRunReadiness={vi.fn()}
        onDeactivate={vi.fn()}
        onCapabilityApplied={vi.fn()}
      />
    </I18nProvider>,
  );
}

it.each([
  ["en", ["missing-chat"], /Restore the API key/u, /restart Keiko/u],
  ["de", ["missing-chat", "linked-chat"], /API-Schlüssel/u, /starte Keiko neu/u],
] as const)(
  "names affected models and explains how to restore access in %s",
  async (locale, ids, key, restart) => {
    await loadLocaleMessages(locale);
    window.localStorage.setItem("keiko.locale", locale);
    try {
      const chat = model({ id: "working-chat" });
      renderModels(chat, {
        providers: [
          {
            modelId: chat.id,
            credentialHeaderName: "authorization",
            timeoutMs: 30_000,
            maxRetries: 2,
            retryBaseDelayMs: 100,
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 1000, halfOpenProbes: 1 },
        modelsMissingCredentials: ids,
      });
      const hint = await screen.findByTestId("models-credential-hint");
      await waitFor(() => {
        for (const id of ids) expect(hint).toHaveTextContent(id);
        expect(hint).toHaveTextContent(key);
        expect(hint).toHaveTextContent(restart);
      });
      expect(hint.closest('[role="alert"]')).toBeNull();
      expect(within(hint).queryByRole("button")).toBeNull();
      expect(screen.getByTestId("model-status-working-chat")).toBeInTheDocument();
    } finally {
      window.localStorage.removeItem("keiko.locale");
    }
  },
);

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
  renderModels(expired, null);
  expect(screen.queryByTestId("models-credential-hint")).toBeNull();
  expect(await screen.findByText(/tool check needed again/u)).toBeInTheDocument();
  expect(screen.queryByText(/tools not checked yet|chat only, no tools/u)).toBeNull();
});

// FU-1218-07.10: one announcement region serves the whole list, not one per chat row.
it("keeps one live region for the whole model list", () => {
  renderModels([model({ id: "first-chat" }), model({ id: "second-chat" })], null);
  expect(screen.getByTestId("model-status-second-chat")).toBeInTheDocument();
  expect(document.querySelectorAll("output.visually-hidden[aria-live]")).toHaveLength(1);
});

it.each([
  ["en", /left it unchanged/u],
  ["de", /nicht verändert/u],
] as const)("says calmly what to do about a refused model record in %s", async (locale, text) => {
  await loadLocaleMessages(locale);
  window.localStorage.setItem("keiko.locale", locale);
  try {
    renderModels(model({ id: "chat" }), {
      providers: [],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 1000, halfOpenProbes: 1 },
      modelMemoryRefused: true,
    });
    const hint = await screen.findByTestId("models-memory-hint");
    await waitFor(() => {
      expect(hint).toHaveTextContent(text);
    });
    expect(hint.closest('[role="alert"]')).toBeNull();
    expect(within(hint).queryByRole("button")).toBeNull();
  } finally {
    window.localStorage.removeItem("keiko.locale");
  }
});

it("keeps a long model name on the disclosure while the caption can shrink", async () => {
  await loadLocaleMessages("en");
  const name = "chat-".repeat(26);
  renderModels(model({ id: name }), null);
  const control = await screen.findByRole("button", { name: `Model details for ${name}` });
  expect(within(control).getByText(name)).toHaveClass(styles.cmpModelCaption ?? "");
});

it("shows cost and speed in the details of an unchecked chat model", async () => {
  await loadLocaleMessages("en");
  renderModels(model({ id: "unchecked-chat", costClass: "low", latencyClass: "fast" }), null);
  const row = (await screen.findByText("unchecked-chat")).closest("li");
  if (row === null) throw new TypeError("expected a model list item");
  const button = within(row).getByRole("button", { name: /Model details.*unchecked-chat/u });
  expect(button).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(button);
  const details = await within(row).findByRole("region", {
    name: /Model details.*unchecked-chat/u,
  });
  expect(details).toHaveTextContent("Cost: Low");
  expect(details).toHaveTextContent("Speed: Fast");
  expect(button).toHaveTextContent("unchecked-chat");
  fireEvent.click(button);
  expect(button).toHaveAttribute("aria-expanded", "false");
  expect(details).not.toBeInTheDocument();
});

it("opens details for embedding and other models without a readiness check", async () => {
  await loadLocaleMessages("en");
  renderModels(
    [
      model({ id: "search-entry", kind: "embedding", costClass: "high", latencyClass: "slow" }),
      model({ id: "voice-entry", kind: "voice" }),
    ],
    null,
  );
  for (const id of ["search-entry", "voice-entry"]) {
    const row = (await screen.findByText(id)).closest("li");
    if (row === null) throw new TypeError("expected a model row");
    const action = within(row).getByRole("button", { name: `Model details for ${id}` });
    expect(action).toHaveTextContent("Details");
    fireEvent.click(action);
    expect(
      await within(row).findByRole("region", { name: `Model details for ${id}` }),
    ).toBeVisible();
  }
});

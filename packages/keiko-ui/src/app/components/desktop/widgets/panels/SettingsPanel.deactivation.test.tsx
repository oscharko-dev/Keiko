import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import { ApiError } from "@/lib/api-shared-primitives";
import { SettingsPanel } from "./SettingsPanel";

const fetchModels = vi.fn();
const deactivateChatModel = vi.fn();

vi.mock("@/lib/api", () => ({
  fetchConfig: (): Promise<unknown> => Promise.resolve({ config: null, configPresent: true }),
  fetchModels: (): Promise<unknown> => fetchModels(),
  deactivateChatModel: (): Promise<unknown> => deactivateChatModel(),
  resetModelRequestCache: vi.fn(),
}));

const model = {
  id: "active",
  kind: "chat",
  conversationReady: true,
  preferredUseCases: [],
  knownLimitations: [],
};

it.each([
  [new Error("lost response"), undefined, 3],
  [new Error("still active"), true, 2],
  [new Error("failed check"), false, 3],
  [new ApiError("CONFLICT", "Busy", 409), true, 1],
] as const)("reconciles an uncertain deactivation after %s", async (failure, ready, reads) => {
  fetchModels
    .mockReset()
    .mockResolvedValueOnce({ models: [model] })
    .mockResolvedValue({ models: [{ ...model, conversationReady: ready }] });
  deactivateChatModel.mockReset().mockRejectedValue(failure);
  render(
    <I18nProvider>
      <SettingsPanel />
    </I18nProvider>,
  );
  fireEvent.click(await screen.findByTestId("model-menu-active"));
  fireEvent.click(await screen.findByRole("menuitem", { name: /^Deactivate/u }));
  await waitFor(() => expect(fetchModels).toHaveBeenCalledTimes(reads));
  expect(deactivateChatModel).toHaveBeenCalledTimes(1);
  if (ready === true) expect(screen.getByTestId("conv-elig-ok")).toHaveTextContent(/^Active$/u);
  if (ready === undefined)
    await waitFor(() =>
      expect(screen.getByTestId("conv-elig-ok")).toHaveTextContent(/^Not active$/u),
    );
});

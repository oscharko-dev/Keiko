// Upgrade lab (#4956): the model connection in Settings › Models of Keiko 1.5.15 up to 1.5.19, before
// the Connection and Models regions of 1.6.0. One card shows the gateway ("Gateway connected") and each
// model with its eligibility status and capabilities. The bench reads the same record as in the
// later window: connected, the chat model, whether it is active and whether it uses tools.
import { appears, closeAllWindows, settingsTab } from "./workspace-ui.mjs";

const WINDOW_TIMEOUT_MS = 60_000;
const CHAT_MODEL = "e2e-chat-model";

export async function readModelConnection(page) {
  const settings = await settingsTab(page, "Models");
  const gateway = settings.getByText(/^Model gateway/u).first();
  await gateway.waitFor({ timeout: WINDOW_TIMEOUT_MS });
  // The card lists its models after it loads; its gateway line then reads connected or not.
  const model = await appears(settings.getByText(CHAT_MODEL, { exact: false }).first());
  // Each part of the card follows its own check, so each is waited for, not counted once.
  const record = model
    ? {
        connected: await appears(settings.getByText(/^Gateway connected$/u).first()),
        model: CHAT_MODEL,
        // The embedding model's status reads "Available for embeddings": only the chat model's
        // eligibility can read "Activated", and only its capabilities can read "tools yes".
        active: await appears(
          settings.getByRole("status", { name: "Model eligibility: Activated" }).first(),
        ),
        tools: await appears(settings.getByText(/^tools yes\b/u).first()),
      }
    : {
        connected: (await settings.getByText(/^Gateway connected$/u).count()) > 0,
        model: undefined,
        active: false,
        tools: false,
      };
  await closeAllWindows(page);
  return record;
}

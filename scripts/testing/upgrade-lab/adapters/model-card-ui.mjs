// Upgrade lab (#4956): the model connection in Keiko 1.5.15's Settings › Models, before the
// Connection and Models regions existed. One card shows the gateway ("Gateway connected") and each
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
  const connected = (await settings.getByText(/^Gateway connected$/u).count()) > 0;
  const record = model
    ? {
        connected,
        model: CHAT_MODEL,
        // The embedding model's status reads "Available for embeddings": only the chat model's
        // eligibility can read "Activated", and only its capabilities can read "tools yes".
        active:
          (await settings.getByRole("status", { name: "Model eligibility: Activated" }).count()) >
          0,
        tools: (await settings.getByText(/^tools yes\b/u).count()) > 0,
      }
    : { connected, model: undefined, active: false, tools: false };
  await closeAllWindows(page);
  return record;
}

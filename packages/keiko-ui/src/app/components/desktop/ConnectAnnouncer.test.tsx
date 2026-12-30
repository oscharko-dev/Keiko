import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { ConnectAnnouncer } from "./ConnectAnnouncer";

it("announces the connection and its relationship in German", async () => {
  await loadLocaleMessages("de");
  localStorage.setItem(I18N_STORAGE_KEY, "de");
  const frame = { x: 0, y: 0, w: 200, h: 200, z: 1, max: false, cfg: {} };
  render(
    <I18nProvider>
      <ConnectAnnouncer
        wins={[
          { ...frame, type: "quality", id: "a" },
          { ...frame, type: "connector", id: "b" },
        ]}
        connecting={null}
        conns={[]}
        outcome={{ kind: "connected", fromId: "a", toId: "b" }}
      />
    </I18nProvider>,
  );
  expect(screen.getByText("Verbunden: verwendet Wissen")).toBeInTheDocument();
});

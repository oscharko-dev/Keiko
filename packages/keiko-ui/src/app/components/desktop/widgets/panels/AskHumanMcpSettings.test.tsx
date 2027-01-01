import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import { AskHumanMcpSettings } from "./AskHumanMcpSettings";

const feature = vi.hoisted(() => ({ enabled: false, redemption: 0 }));
const settings = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));

vi.mock("@oscharko-dev/keiko-contracts/runtime/ask-human", async (load) => ({
  ...(await load<typeof import("@oscharko-dev/keiko-contracts/runtime/ask-human")>()),
  get ASK_HUMAN_PRODUCT_ENABLED(): boolean {
    return feature.enabled;
  },
}));
vi.mock("@/lib/coding-app-session-client", () => ({
  useCodingAppSessionRedemptions: (): number => feature.redemption,
}));
vi.mock("../../ask-human/api", () => ({
  askHumanSetting: settings.read,
  updateAskHumanSetting: settings.write,
}));

afterEach(() => {
  cleanup();
  feature.enabled = false;
  feature.redemption = 0;
  settings.read.mockReset();
  settings.write.mockReset();
});

it("has no entry or configuration read when the product switch is off", () => {
  render(
    <ul>
      <AskHumanMcpSettings />
    </ul>,
  );
  expect(screen.queryAllByRole("listitem")).toEqual([]);
  expect(settings.read).not.toHaveBeenCalled();
});

it("lets the paired person toggle the built-in server with no remove or edit action", async () => {
  feature.enabled = true;
  settings.read.mockResolvedValue(true);
  settings.write.mockResolvedValue(true);
  const user = userEvent.setup();
  render(
    <I18nProvider>
      <ul>
        <AskHumanMcpSettings />
      </ul>
    </I18nProvider>,
  );

  expect(await screen.findByText("Enabled")).toBeVisible();
  expect(screen.getAllByRole("button")).toHaveLength(1);
  await user.click(screen.getByRole("button", { name: "Disable" }));
  expect(settings.write).toHaveBeenCalledExactlyOnceWith(false);
  expect(await screen.findByText("Disabled")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Enable" }));
  expect(settings.write).toHaveBeenLastCalledWith(true);
  expect(await screen.findByText("Enabled")).toBeVisible();
});

it("can retry a failed initial Settings read", async () => {
  feature.enabled = true;
  settings.read
    .mockRejectedValueOnce(new Error("Fixture transport failure."))
    .mockResolvedValueOnce(true);
  const user = userEvent.setup();
  render(
    <I18nProvider>
      <ul>
        <AskHumanMcpSettings />
      </ul>
    </I18nProvider>,
  );
  await user.click(await screen.findByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Enabled")).toBeVisible();
});

it("a late pairing read cannot undo a confirmed Settings change on screen", async () => {
  feature.enabled = true;
  let received = (_enabled: boolean): void => undefined;
  const old = new Promise<boolean>((resolve) => {
    received = resolve;
  });
  let confirmed = (_ok: boolean): void => undefined;
  const write = new Promise<boolean>((resolve) => {
    confirmed = resolve;
  });
  settings.read.mockResolvedValueOnce(true).mockReturnValueOnce(old);
  settings.write.mockReturnValueOnce(write);
  const view = (): React.ReactElement => (
    <I18nProvider>
      <ul>
        <AskHumanMcpSettings />
      </ul>
    </I18nProvider>
  );
  const user = userEvent.setup();
  const { rerender } = render(view());
  await user.click(await screen.findByRole("button", { name: "Disable" }));
  feature.redemption += 1;
  rerender(view());
  confirmed(true);
  expect(await screen.findByText("Disabled")).toBeVisible();
  await act(async () => {
    received(true);
  });
  expect(screen.getByText("Disabled")).toBeVisible();
});

// The update took everything with it: the part, and the message that would say so. What the shell
// fetched ahead never arrived either, so only the code of the first page is left to speak.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { axe } from "jest-axe";
import { beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import * as diagnostics from "@/lib/client-diagnostics";
import {
  AppShellFrame,
  GatewaySetupDialog,
  NewWindowDialog,
  ShellFailureNotices,
} from "./AppShell";
import { missingPart } from "./optionalPart";

vi.mock("next/dynamic", async () => {
  const appDynamic = await vi.importActual<typeof import("next/dynamic")>(
    "next/dist/shared/lib/app-dynamic",
  );
  return { default: appDynamic.default };
});
const gone = vi.hoisted(() => (): never => {
  throw Object.assign(new Error("Loading chunk 7 failed."), { name: "ChunkLoadError" });
});
const asked = vi.hoisted(() => ({ message: 0 }));
vi.mock("./MissingPartNotice", () => {
  asked.message += 1;
  return gone();
});
vi.mock("./ShellFailureNotices", () => ({
  get ShellFailureNotices(): never {
    return gone();
  },
}));
vi.mock("./modals/NewWindowDialog", () => ({
  get NewWindowDialog(): never {
    return gone();
  },
}));
vi.mock("./modals/GatewaySetupDialog", () => ({
  get GatewaySetupDialog(): never {
    return gone();
  },
}));

beforeEach(() => {
  window.localStorage.setItem("keiko.locale", "en");
  missingPart.dismiss();
  vi.spyOn(diagnostics, "reportClientDiagnostic").mockImplementation(() => undefined);
});

it("fetches the message with the desktop, while the old build is still there", async () => {
  expect(asked.message).toBe(0);
  render(
    <AppShellFrame>
      <p>Desktop</p>
    </AppShellFrame>,
  );
  await vi.waitFor(() => {
    expect(asked.message).toBe(1);
    // Its own failed fetch is recorded and leaves the desktop alone.
    expect(diagnostics.reportClientDiagnostic).toHaveBeenCalledOnce();
  });
  expect(await screen.findByText("Desktop")).toBeInTheDocument();
});

it("still offers the reload in the place of a missing model setup", async () => {
  const { container } = render(
    <I18nProvider>
      <GatewaySetupDialog />
    </I18nProvider>,
  );
  expect(await screen.findByRole("alert")).toHaveTextContent("Part of Keiko could not be loaded");
  expect(screen.getByRole("button", { name: "Reload Keiko" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  expect(diagnostics.reportClientDiagnostic).toHaveBeenCalledWith(
    "Model setup could not load.",
    expect.objectContaining({ errorKind: "unavailable" }),
  );
  expect(diagnostics.reportClientDiagnostic).toHaveBeenCalledWith(
    "Optional desktop module could not load.",
    expect.objectContaining({ errorKind: "unavailable" }),
  );
  expect(await axe(container)).toHaveNoViolations();
});

it("still says why a dialog did not open, and lets the person put the notice away", async () => {
  const onClose = vi.fn();
  render(
    <I18nProvider>
      <button type="button">Existing desktop action</button>
      <ShellFailureNotices health={{ state: "loading" }} />
    </I18nProvider>,
  );
  await waitFor(() => {
    expect(diagnostics.reportClientDiagnostic).toHaveBeenCalledTimes(2);
  });
  expect(screen.queryByRole("alert")).toBeNull();

  const dialog = { onClose } as unknown as React.ComponentProps<typeof NewWindowDialog>;
  render(
    <I18nProvider>
      <NewWindowDialog {...dialog} />
    </I18nProvider>,
  );
  expect(await screen.findByRole("alert")).toHaveTextContent("Part of Keiko could not be loaded");
  expect(onClose).toHaveBeenCalledOnce();
  expect(screen.getByRole("button", { name: "Existing desktop action" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Reload Keiko" })).toBeEnabled();
  act(() => {
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  });
  expect(screen.queryByRole("alert")).toBeNull();
});

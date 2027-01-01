// The page outlived an update: the server no longer ships the parts a gesture loads. Their failed
// load used to reach the shell's boundary, which replaced the whole desktop.
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { axe } from "jest-axe";
import { useState, type ComponentProps, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import * as diagnostics from "@/lib/client-diagnostics";
import {
  CommandPalette,
  NewWindowDialog,
  SourceConnectionNotice,
  WindowTypeLimitNotice,
} from "./AppShell";
import { ShellFailureNotices } from "./ShellFailureNotices";
import { MissingPartNotice } from "./MissingPartNotice";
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
vi.mock("./modals/NewWindowDialog", () => ({
  get NewWindowDialog(): never {
    return gone();
  },
}));
vi.mock("./AppShellCommandPalette", () => ({
  get AppShellCommandPalette(): never {
    return gone();
  },
}));

vi.mock("./WindowTypeLimitNoticeView", () => ({
  get WindowTypeLimitNotice(): never {
    return gone();
  },
}));
vi.mock("./SourceConnectionNotice", () => ({
  get SourceConnectionNotice(): never {
    return gone();
  },
}));
// Asks the server by itself and has its own test.
vi.mock("./DamagedDataNotice", () => ({ DamagedDataNotice: (): null => null }));

beforeEach(() => {
  window.localStorage.setItem("keiko.locale", "en");
  missingPart.dismiss();
});

it.each([
  ["new window dialog", NewWindowDialog],
  ["command palette", CommandPalette],
])("closes a missing %s and says why, beside the working desktop", async (_name, part) => {
  const reported = vi
    .spyOn(diagnostics, "reportClientDiagnostic")
    .mockImplementation(() => undefined);
  const onClose = vi.fn();
  const reload = vi.fn();
  const Part = part as unknown as (props: { readonly onClose: () => void }) => ReactNode;
  const { container } = render(
    <I18nProvider>
      <button type="button">Existing desktop action</button>
      <MissingPartNotice reload={reload} />
      <Part onClose={onClose} />
    </I18nProvider>,
  );
  expect(await screen.findByText("Part of Keiko could not be loaded")).toBeInTheDocument();
  expect(onClose).toHaveBeenCalledOnce();
  expect(screen.getByRole("button", { name: "Existing desktop action" })).toBeEnabled();
  expect(reported).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ errorKind: "unavailable" }),
  );
  expect(await axe(container)).toHaveNoViolations();

  fireEvent.click(screen.getByRole("button", { name: "Reload Keiko" }));
  expect(reload).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  await waitFor(() => {
    expect(screen.queryByText("Part of Keiko could not be loaded")).not.toBeInTheDocument();
  });
  reported.mockRestore();
});

const limitState = (
  dismiss: () => void,
): ComponentProps<typeof WindowTypeLimitNotice>["state"] => ({
  refused: null,
  report: vi.fn(),
  show: vi.fn(),
  replace: vi.fn(),
  replacing: false,
  dismiss,
});

it.each([
  [
    "window limit notice",
    (end: () => void): ReactNode => <WindowTypeLimitNotice state={limitState(end)} wins={null} />,
  ],
  [
    "source notice",
    (end: () => void): ReactNode => (
      <SourceConnectionNotice
        notice={{ tone: "warn", title: "Limit" }}
        onForget={undefined}
        onDismiss={end}
      />
    ),
  ],
])("says it again for the next missing %s after a dismissal", async (_name, part) => {
  vi.spyOn(diagnostics, "reportClientDiagnostic").mockImplementation(() => undefined);
  function Host(): ReactNode {
    const [asked, setAsked] = useState(false);
    return (
      <I18nProvider>
        <button type="button" onClick={() => setAsked(true)}>
          Ask
        </button>
        <ShellFailureNotices health={{ state: "loading" }} />
        {asked ? part(() => setAsked(false)) : null}
      </I18nProvider>
    );
  }
  render(<Host />);
  for (let round = 0; round < 2; round += 1) {
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByText("Part of Keiko could not be loaded")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => {
      expect(screen.queryByText("Part of Keiko could not be loaded")).not.toBeInTheDocument();
    });
  }
  vi.restoreAllMocks();
});

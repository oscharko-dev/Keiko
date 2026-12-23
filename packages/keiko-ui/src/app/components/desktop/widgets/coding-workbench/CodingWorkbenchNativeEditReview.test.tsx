import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";
import type { CodingWorkbenchNativeActionChange } from "@oscharko-dev/keiko-contracts";

import {
  CodingWorkbenchNativeActionReview,
  nativeActionNamesResource,
  nativeActionTitle,
} from "./CodingWorkbenchNativeActionReview";
import { WorkbenchSlotProvider } from "@/lib/workbench-slot";
import { translateCodingWorkbench, type CodingWorkbenchTranslate } from "./coding-workbench-i18n";

const en: CodingWorkbenchTranslate = (key, values) => translateCodingWorkbench("en", key, values);
const de: CodingWorkbenchTranslate = (key, values) => translateCodingWorkbench("de", key, values);

const MODIFIED: CodingWorkbenchNativeActionChange = {
  path: "src/a.ts",
  status: "modified",
  patch: "@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;\n",
};

function view(
  changes: readonly CodingWorkbenchNativeActionChange[] | undefined,
  t: CodingWorkbenchTranslate = en,
): { readonly container: HTMLElement } {
  const resources = (changes ?? []).map(({ path }) => path);
  const action = { permission: "edit", resources, ...(changes === undefined ? {} : { changes }) };
  return render(<CodingWorkbenchNativeActionReview action={action} t={t} />);
}

describe("CodingWorkbenchNativeEditReview", () => {
  it("shows the lines that go and come, in a focusable region", async () => {
    const { container } = view([MODIFIED]);
    const region = screen.getByRole("region", { name: "The change Keiko would write" });
    expect(region).toHaveAttribute("tabindex", "0");
    expect(region).toHaveTextContent("const a = 1;");
    expect(region).toHaveTextContent("const a = 2;");
    expect(within(region).getByText("+1")).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it.each([
    ["added", en, "new file"],
    ["deleted", en, "will be deleted"],
    ["added", de, "neue Datei"],
    ["deleted", de, "wird gelöscht"],
  ] as const)("says in words when a file is %s", (status, t, words) => {
    view([{ ...MODIFIED, status }], t);
    expect(screen.getByText(words)).toBeVisible();
  });

  it("says that a moved file or an empty new file changes no line", () => {
    view([
      { path: "src/b.ts", previousPath: "src/old.ts", status: "modified", patch: "" },
      { path: "src/empty.ts", status: "added", patch: "" },
    ]);
    expect(screen.getAllByText("No line changes.")).toHaveLength(2);
    expect(screen.getByRole("region", { name: "The change Keiko would write" })).toHaveTextContent(
      "src/old.ts",
    );
  });

  it("names hidden passwords and keys only when something is hidden", () => {
    const { container } = view([MODIFIED]);
    expect(container).not.toHaveTextContent("Passwords and keys");
    cleanup();
    view([MODIFIED, { ...MODIFIED, path: "src/c.ts", masked: true }]);
    expect(screen.getByText(/^Passwords and keys are hidden here/u)).toBeVisible();
  });

  it("says it in the large view too, where the card's line is out of sight", async () => {
    view([{ ...MODIFIED, masked: true }], de);
    await userEvent.setup().click(screen.getByRole("button", { name: "Groß öffnen" }));
    expect(
      within(screen.getByRole("dialog")).getByText(/auch an den verdeckten Stellen/u),
    ).toBeVisible();
  });

  it("shows no line numbers as facts for a file without line changes", () => {
    view([{ path: "src/empty.ts", status: "added", patch: "" }]);
    expect(screen.getByText("No line changes.")).toBeVisible();
    expect(screen.queryByText("+0")).toBeNull();
  });

  it("offers no line action inside a decision", () => {
    view([MODIFIED]);
    const region = screen.getByRole("region", { name: "The change Keiko would write" });
    expect(within(region).queryByRole("button")).toBeNull();
  });

  it("gives every Workbench its own heading ids", () => {
    const action = { permission: "edit", resources: ["src/a.ts"], changes: [MODIFIED] };
    const { container } = render(
      <>
        <CodingWorkbenchNativeActionReview action={action} t={en} />
        <WorkbenchSlotProvider slot={1}>
          <CodingWorkbenchNativeActionReview action={action} t={en} />
        </WorkbenchSlotProvider>
      </>,
    );
    const ids = [...container.querySelectorAll("[id]")].map(({ id }) => id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("opens the same change large, without answers, and gives the focus back", async () => {
    const user = userEvent.setup();
    view([MODIFIED]);
    const open = screen.getByRole("button", { name: "Open large" });
    await user.click(open);
    const dialog = screen.getByRole("dialog", { name: "The change Keiko would write" });
    expect(dialog).toHaveTextContent("const a = 2;");
    expect(within(dialog).getAllByRole("button")).toHaveLength(1);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(open).toHaveFocus());
  });

  it("asks about the files in the title, in both languages", () => {
    const action = { permission: "patch", resources: [], changes: [MODIFIED] };
    const two = { ...action, changes: [MODIFIED, { ...MODIFIED, path: "src/b.ts" }] };
    expect(nativeActionTitle(action, en)).toBe("May Keiko change this file?");
    expect(nativeActionTitle(two, en)).toBe("May Keiko change these 2 files?");
    expect(nativeActionTitle(action, de)).toBe("Darf Keiko diese Datei ändern?");
    expect(nativeActionTitle(two, de)).toBe("Darf Keiko diese 2 Dateien ändern?");
  });

  it.each(["edit", "write", "patch"])(
    "offers no approval for %s without the change",
    (permission) => {
      const resources = ["src/a.ts"];
      expect(nativeActionNamesResource({ permission, resources })).toBe(false);
      expect(nativeActionNamesResource({ permission, resources, changes: [] })).toBe(false);
      expect(nativeActionNamesResource({ permission, resources, changes: [MODIFIED] })).toBe(true);
    },
  );
});

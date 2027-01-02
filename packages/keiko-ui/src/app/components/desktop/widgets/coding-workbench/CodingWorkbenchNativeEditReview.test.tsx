import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodingWorkbenchNativeActionChange } from "@oscharko-dev/keiko-contracts";

import {
  CodingWorkbenchNativeActionReview,
  nativeActionNamesResource,
  nativeActionTitle,
} from "./CodingWorkbenchNativeActionReview";
import { DecisionAnswers, DecisionCardScope } from "./CodingWorkbenchDecisionAnswers";
import { CodingWorkbenchLineCommentProvider } from "./codingWorkbenchLineComment";
import { CodingWorkbenchOpenFileProvider } from "./codingWorkbenchOpenFile";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "@/lib/client-diagnostics";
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
  afterEach(resetClientDiagnosticWriter);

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

  it("reports a change so large that it is paged under its own surface, without its text", () => {
    const writer = vi.fn();
    setClientDiagnosticWriter(writer);
    const rows = Array.from({ length: 2_500 }, (_, row) => `+secret_${String(row)}\n`).join("");
    view([{ path: "src/big.ts", status: "added", patch: `@@ -0,0 +1,2500 @@\n${rows}` }]);
    const reports = JSON.stringify(writer.mock.calls);
    expect(reports).toContain('"interaction":"diff-windowed","surface":"approval-diff"');
    expect(reports).not.toMatch(/secret_|big\.ts/u);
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

  it("offers no line action inside a decision, also where the window has a composer and an Editor", () => {
    const action = { permission: "edit", resources: ["src/a.ts"], changes: [MODIFIED] };
    render(
      <CodingWorkbenchLineCommentProvider value={vi.fn()}>
        <CodingWorkbenchOpenFileProvider root="/work" openEditorFile={vi.fn()}>
          <CodingWorkbenchNativeActionReview action={action} t={en} />
        </CodingWorkbenchOpenFileProvider>
      </CodingWorkbenchLineCommentProvider>,
    );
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
    // Two steps in one file are one file.
    expect(nativeActionTitle({ ...action, changes: [MODIFIED, MODIFIED] }, en)).toBe(
      "May Keiko change this file?",
    );
  });

  it("says what happens to one file and to several when somebody else saves first", () => {
    const { container } = view([MODIFIED], de);
    expect(container).toHaveTextContent("Speichert vorher jemand anderes die Datei,");
    cleanup();
    view([MODIFIED, { ...MODIFIED, path: "src/b.ts" }], de);
    expect(screen.getByText(/jemand anderes eine der Dateien,/u)).toBeVisible();
  });

  it("gives the focus to the composer when the question was answered while it was open large", async () => {
    const user = userEvent.setup();
    const action = { permission: "edit", resources: ["src/a.ts"], changes: [MODIFIED] };
    const page = (pending: boolean): ReactElement => (
      <>
        <textarea id="coding-workbench-task-intent" aria-label="Task" />
        {pending ? <CodingWorkbenchNativeActionReview action={action} t={en} /> : null}
      </>
    );
    const { rerender } = render(page(true));
    await user.click(screen.getByRole("button", { name: "Open large" }));
    rerender(page(false));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Task" })).toHaveFocus());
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

  it("keeps the note about the part shown when the change was read large", async () => {
    const user = userEvent.setup();
    const rows = Array.from({ length: 2_500 }, (_, row) => `+line ${String(row)}\n`).join("");
    const big = {
      path: "src/big.ts",
      status: "added" as const,
      patch: `@@ -0,0 +1,2500 @@\n${rows}`,
    };
    const action = { permission: "edit", resources: [big.path], changes: [big] };
    render(
      <DecisionCardScope>
        <section>
          <CodingWorkbenchNativeActionReview action={action} t={en} />
          <DecisionAnswers gated={false}>{() => null}</DecisionAnswers>
        </section>
      </DecisionCardScope>,
    );
    const answers = screen.getByRole("group", { name: "Answers" });
    expect(answers).toHaveTextContent("Part 1 of 3 shown. Files affected: 1.");

    await user.click(screen.getByRole("button", { name: "Open large" }));
    const dialog = within(screen.getByRole("dialog"));
    await user.click(dialog.getAllByRole("button", { name: "Next lines" })[0]!);
    expect(answers).toHaveTextContent("Part 1 of 3 shown.");
    await user.keyboard("{Escape}");
    expect(answers).toHaveTextContent("Part 1 of 3 shown.");

    // The way to the other parts takes the focus with it, to the file shown.
    await user.click(within(answers).getByRole("button", { name: "Other pages" }));
    expect(screen.getByRole("button", { pressed: true, name: /big\.ts/u })).toHaveFocus();
  });
});

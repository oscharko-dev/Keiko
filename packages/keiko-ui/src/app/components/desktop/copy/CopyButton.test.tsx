import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, I18N_STORAGE_KEY, loadLocaleMessages } from "@/lib/i18n";
import { parseSafeMarkdown } from "@/lib/safe-markdown";
import { checkProperty } from "../../../../../../../tests/support/property-testing";
import { CopyButton, CopyFrame, type CopySubject } from "./CopyButton";
import { COPY_TEXT_DE } from "./copy-text.de";
import { COPY_TEXT_EN } from "./copy-text.en";
import { spreadsheetCell, tableText } from "./table-text";

const reported = vi.hoisted(() => vi.fn());
vi.mock("@/lib/client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  reportClientDiagnostic: reported,
}));

const writeText = vi.fn<(text: string) => Promise<void>>();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  writeText.mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
});

afterEach(() => {
  cleanup();
  writeText.mockReset();
  reported.mockReset();
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function click(name: string): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
    await Promise.resolve();
  });
}

const status = (): HTMLElement => screen.getByRole("status");

describe("CopyButton", () => {
  it("copies the exact text and says so, for a moment, to eye and ear", async () => {
    const onOutcome = vi.fn();
    render(<CopyButton what="code" text={"a\n  b\n"} onOutcome={onOutcome} />);
    await click("Copy code");
    expect(writeText).toHaveBeenCalledExactlyOnceWith("a\n  b\n");
    expect(onOutcome).toHaveBeenCalledExactlyOnceWith();
    expect(screen.getByRole("button", { name: "Copied" })).toHaveTextContent("Copied");
    expect(status()).toHaveTextContent("Copied");
    act(() => vi.advanceTimersByTime(1_499));
    expect(status()).toHaveTextContent("Copied");
    act(() => vi.advanceTimersByTime(1));
    expect(status()).toBeEmptyDOMElement();
    expect(screen.getByRole("button", { name: "Copy code" })).toBeInTheDocument();
  });

  it("says what to do when the clipboard refuses, long enough to read it", async () => {
    const refused = new Error("denied");
    const onOutcome = vi.fn();
    writeText.mockRejectedValue(refused);
    render(<CopyButton what="error" text="boom" onOutcome={onOutcome} />);
    await click("Copy error text");
    expect(onOutcome).toHaveBeenCalledOnce();
    expect(onOutcome.mock.calls[0]?.[0]).toMatchObject({ cause: refused });
    expect(status()).toHaveTextContent("Not copied. Select the text and copy it.");
    expect(status()).not.toHaveClass("sr-only");
    act(() => vi.advanceTimersByTime(5_999));
    expect(status()).not.toBeEmptyDOMElement();
    act(() => vi.advanceTimersByTime(1));
    expect(status()).toBeEmptyDOMElement();
  });

  it("reports a refused copy once, by its subject and never by its text", async () => {
    writeText.mockRejectedValue(new Error("denied"));
    render(<CopyButton what="command" text="rm secret-folder" />);
    await click("Copy command and output");
    const refusals = reported.mock.calls.filter(([message]) => message.includes("could not copy"));
    expect(refusals).toEqual([
      ["Keiko could not copy: command.", expect.objectContaining({ errorKind: "unavailable" })],
    ]);
    expect(JSON.stringify(reported.mock.calls)).not.toContain("secret-folder");
  });

  it("copies after a refusal and drops the old sentence", async () => {
    writeText.mockRejectedValueOnce(new Error("denied"));
    render(<CopyButton what="output" text="x" />);
    await click("Copy output");
    await click("Copy output");
    expect(status()).toHaveTextContent("Copied");
    expect(status()).toHaveClass("sr-only");
  });

  it("keeps the focus on the button through the whole copy", async () => {
    render(<CopyButton what="answer" place="row" text="x" />);
    const button = screen.getByRole("button", { name: "Copy answer" });
    button.focus();
    await click("Copy answer");
    expect(button).toHaveFocus();
    act(() => vi.advanceTimersByTime(1_500));
    expect(button).toHaveFocus();
  });

  it("speaks German where the interface does, for every subject", async () => {
    await loadLocaleMessages("de");
    localStorage.setItem(I18N_STORAGE_KEY, "de");
    const subjects = Object.keys(COPY_TEXT_EN).filter(
      (key): key is CopySubject => key !== "copied" && key !== "failed",
    );
    render(
      <I18nProvider>
        {subjects.map((what) => (
          <CopyButton key={what} what={what} text={what} />
        ))}
      </I18nProvider>,
    );
    for (const what of subjects) {
      expect(screen.getByRole("button", { name: COPY_TEXT_DE[what] })).toBeInTheDocument();
    }
  });

  it("has no accessibility findings beside the block it copies", async () => {
    vi.useRealTimers();
    const { container } = render(
      <CopyFrame what="output" text="7 passed">
        <pre>7 passed</pre>
      </CopyFrame>,
    );
    expect((await axe(container)).violations).toEqual([]);
  });
});

describe("tableText", () => {
  const copied = (source: string): string => {
    const table = parseSafeMarkdown(source).find(({ kind }) => kind === "table");
    if (table === undefined) throw new Error("the source holds no table");
    return tableText(table);
  };

  it("puts tabs between cells and a line for each row, as plain text", () => {
    expect(copied("| Month | **Sales** |\n| --- | ---: |\n| March | `-12.5` |\n| April |  |")).toBe(
      "Month\tSales\nMarch\t-12.5\nApril\t",
    );
  });

  it("never lets a cell of an answer run as a formula, and keeps signed numbers", () => {
    expect(
      copied(
        '| a | b | c | d | e |\n| - | - | - | - | - |\n| =HYPERLINK("x") | +cmd | @SUM(A1) | -5 | - |',
      ),
    ).toBe("a\tb\tc\td\te\n'=HYPERLINK(\"x\")\t'+cmd\t'@SUM(A1)\t-5\t-");
  });
});

describe("spreadsheetCell", () => {
  it.each([
    ["-2+3+cmd|' /C calc'!A0", true],
    ['-1+HYPERLINK("x")', true],
    ["+1+A1", true],
    ["- SUM(A1)", true],
    ["-1*cmd|x", true],
    ['"=1+1"', true],
    ["=", true],
    ["-12.5", false],
    ["+1,234.50 %", false],
    ["-", false],
    ["a=1", false],
    ["2026-12-23", false],
  ])("takes %s as text only where it would run: %s", (cell, marked) => {
    expect(spreadsheetCell(cell)).toBe(marked ? `'${cell}` : cell);
  });

  it("leaves nothing that starts like a formula but a whole signed number", async () => {
    const parts = [
      "=",
      "+",
      "-",
      "@",
      '"',
      " ",
      "\t",
      "\n",
      "1",
      "2.5",
      "%",
      ",",
      "A1",
      "SUM(",
      ")",
    ];
    await checkProperty({
      name: "a copied cell never runs",
      generate: (random) =>
        Array.from({ length: random.integer(0, 6) }, () => random.pick(parts)).join(""),
      property: (cell) => {
        const copied = spreadsheetCell(cell);
        expect(copied).not.toMatch(/[\t\n]/u);
        if (/^["\s]*[=@+-]/u.test(copied)) expect(copied).toMatch(/^[+-][\d.,\s%]*$/u);
        if (/\d\s*[=@+-]/u.test(copied)) expect(copied).not.toMatch(/^[=@+-]/u);
      },
    });
  });

  it("copies a cell as the page shows it", () => {
    const [table] = parseSafeMarkdown("| a |\n| - |\n| text `text` |").filter(
      ({ kind }) => kind === "table",
    );
    expect(tableText(table!, (text) => text.replaceAll("text", "shown"))).toBe("a\nshown text");
  });
});

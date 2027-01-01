import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { CitationPassageDialog } from "./CitationPassageDialog";

it("keeps an indexed spreadsheet row literal and offers its original separately", () => {
  const save = vi.fn();
  const close = vi.fn();
  render(
    <CitationPassageDialog
      preview={{
        name: "Forecast.xlsx",
        extension: "xlsx",
        passage: "<b>synthetic</b>",
        sheet: "Budget",
        row: 150,
        originalAvailable: true,
      }}
      onDownload={save}
      onClose={close}
    />,
  );
  expect(screen.getByRole("dialog", { name: "Forecast.xlsx" })).toHaveTextContent(
    "Budget · Row 150",
  );
  expect(screen.getByText("<b>synthetic</b>")).toBeVisible();
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Download original" }));
  expect(save).toHaveBeenCalledOnce();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
});

it("states when a Word document has no known position", () => {
  render(
    <CitationPassageDialog
      preview={{
        name: "Memo.docx",
        extension: "docx",
        passage: "A passage",
        originalAvailable: false,
      }}
      onDownload={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  expect(screen.getByText("Exact location unknown.")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Download original" })).toBeNull();
});

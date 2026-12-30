import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ToolFailureExplanation } from "./CodingWorkbenchToolDetail";
import { translateCodingWorkbench } from "./coding-workbench-i18n";

afterEach(cleanup);

it.each(["en", "de"] as const)(
  "explains retained folders both before publication and after file restoration in %s",
  (locale) => {
    const { container } = render(
      <>
        {(["CANCELLED", "EDIT_CANCELLED_ROLLED_BACK"] as const).map((refusalReason) => (
          <ToolFailureExplanation
            key={refusalReason}
            tool={{
              callId: refusalReason,
              tool: "keiko_changeset_edit",
              occurredAt: "2026-07-19T12:00:00.000Z",
              state: "cancelled",
              presentation: { refusalReason, failureOrigin: "cancelled" },
            }}
            origin="cancelled"
            t={(key, values) => translateCodingWorkbench(locale, key, values)}
          />
        ))}
      </>,
    );
    const [before, restored] = container.querySelectorAll("p");
    const explanation =
      locale === "en"
        ? "Keiko removes only empty folders it created for this edit and can still identify. Keep any files added in the meantime."
        : "Keiko entfernt nur leere Ordner, die es für diese Änderung angelegt hat und noch eindeutig erkennt. Behalte Dateien, die inzwischen dazugekommen sind.";
    expect(before).toHaveTextContent(explanation);
    expect(before).not.toHaveTextContent(/restored|wiederhergestellt/u);
    expect(restored).toHaveTextContent(explanation);
    expect(restored).toHaveTextContent(/restored the files|die Dateien wiederhergestellt/u);
  },
);

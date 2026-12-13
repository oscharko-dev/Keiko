// The shell's lazily loaded failure notices render the readiness notice for an unavailable backend
// with its Support report action, and stay silent while the backend health is still loading.
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import { ShellFailureNotices } from "./ShellFailureNotices";

describe("ShellFailureNotices", () => {
  it("shows the readiness notice with its report action when the backend is unavailable", () => {
    render(
      <I18nProvider>
        <ShellFailureNotices health={{ state: "unavailable" }} />
      </I18nProvider>,
    );
    expect(screen.getByRole("button", { name: "Create error report" })).toBeInTheDocument();
  });

  it("renders nothing while the backend health is loading and nothing failed", () => {
    const { container } = render(
      <I18nProvider>
        <ShellFailureNotices health={{ state: "loading" }} />
      </I18nProvider>,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

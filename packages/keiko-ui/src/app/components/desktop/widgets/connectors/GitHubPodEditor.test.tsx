import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import { GitHubPodEditor } from "./GitHubPodEditor";

it("announces a connection read failure as a compact form message", () => {
  render(
    <I18nProvider>
      <GitHubPodEditor
        pod={undefined}
        pods={[]}
        connections={{
          entries: [],
          failed: true,
          loading: false,
          reading: false,
          add: vi.fn(),
          reload: vi.fn(),
        }}
        onClose={vi.fn()}
      />
    </I18nProvider>,
  );
  expect(screen.getByRole("alert").closest('[data-tone="danger"]')).toHaveAttribute(
    "data-compact",
    "true",
  );
});

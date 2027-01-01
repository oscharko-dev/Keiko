import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import { model } from "@/test-utils/chat-session-fixtures";
import { CapabilityDisagreementActions } from "./CapabilityDisagreementActions";

it("keeps a larger verified context unapplied when the person dismisses the dialog", () => {
  const onApplied = vi.fn();
  const configured = model({ id: "local-chat", contextWindow: 8192 });
  render(
    <I18nProvider>
      <CapabilityDisagreementActions
        model={configured}
        observedGeneration={2}
        report={{
          modelId: configured.id,
          checkedAt: "2026-08-02T08:00:00.000Z",
          overallStatus: "partial",
          probes: [],
          verifiedCapabilities: { testedContextTokens: 32768 },
        }}
        onApplied={onApplied}
      />
    </I18nProvider>,
  );
  const apply = screen.getByRole("button", { name: "Apply verified values" });
  apply.focus();
  fireEvent.click(apply);
  expect(
    screen.getByRole("alertdialog", { name: "Apply verified model capabilities?" }),
  ).toBeVisible();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(apply).toHaveFocus();
  expect(onApplied).not.toHaveBeenCalled();
});

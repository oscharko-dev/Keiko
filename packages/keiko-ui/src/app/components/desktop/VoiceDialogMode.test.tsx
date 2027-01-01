import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages, translateOptionalWidget } from "@/lib/optional-widget-i18n";
import { VoiceDialogInterruptButton, VoiceDialogModeSwitch, PERSONA_KEYS } from "./VoiceDialogMode";

it("exports only controls used by the composer and persona labels used by Settings", async () => {
  const surface = await import("./VoiceDialogMode");
  expect(Object.keys(surface).sort()).toEqual([
    "PERSONA_KEYS",
    "VoiceDialogAnnouncement",
    "VoiceDialogInterruptButton",
    "VoiceDialogModeSwitch",
  ]);
});

describe("PERSONA_KEYS", () => {
  it.each([
    ["en", ["Male voice", "Female voice", "Neutral voice"]],
    ["de", ["Männliche Stimme", "Weibliche Stimme", "Neutrale Stimme"]],
  ] as const)("names each canonical persona in %s", async (locale, names) => {
    await loadOptionalWidgetMessages(locale);
    expect(
      (["male", "female", "neutral"] as const).map((persona) =>
        translateOptionalWidget(locale, PERSONA_KEYS[persona]),
      ),
    ).toEqual(names);
  });
});

describe("VoiceDialogMode in German", () => {
  it("leaves no control with an English name", async () => {
    await Promise.all([loadLocaleMessages("de"), loadOptionalWidgetMessages("de")]);
    localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      render(
        <I18nProvider>
          <VoiceDialogModeSwitch active={false} onToggle={vi.fn()} />
          <VoiceDialogInterruptButton canInterrupt onInterrupt={vi.fn()} />
        </I18nProvider>,
      );
      expect(screen.getByRole("switch", { name: "Sprachdialogmodus" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Assistenten unterbrechen" })).toBeEnabled();
    } finally {
      localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });
});

// ─── VoiceDialogModeSwitch ────────────────────────────────────────────────────────

describe("VoiceDialogModeSwitch", () => {
  it("renders a button with role=switch (AC4 / WCAG 1.3.1)", () => {
    const { rerender } = render(
      <VoiceDialogModeSwitch active={false} onToggle={() => undefined} />,
    );
    const btn = screen.getByRole("switch", { name: "Voice dialogue mode" });
    expect(btn).toBeInTheDocument();
    expect(btn).toHaveAttribute("aria-checked", "false");

    rerender(<VoiceDialogModeSwitch active={true} onToggle={() => undefined} />);
    expect(screen.getByRole("switch", { name: "Voice dialogue mode" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it("calls onToggle when clicked", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(<VoiceDialogModeSwitch active={false} onToggle={onToggle} />);
    await user.click(screen.getByRole("switch"));
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("calls onToggle when activated with keyboard (Enter / Space)", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(<VoiceDialogModeSwitch active={false} onToggle={onToggle} />);
    screen.getByRole("switch").focus();
    await user.keyboard("{Enter}");
    await user.keyboard("{ }");
    expect(onToggle).toHaveBeenCalledTimes(2);
  });

  it("disabled button is inert and does not call onToggle", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(<VoiceDialogModeSwitch active={false} onToggle={onToggle} disabled />);
    const btn = screen.getByRole("switch");
    expect(btn).toBeDisabled();
    await user.click(btn);
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("adds cmp-mode-compact class when compact=true", () => {
    render(<VoiceDialogModeSwitch active={false} onToggle={() => undefined} compact />);
    expect(screen.getByRole("switch")).toHaveClass("cmp-mode-compact");
  });

  it("sets data-active attribute reflecting the active prop", () => {
    const { rerender } = render(
      <VoiceDialogModeSwitch active={false} onToggle={() => undefined} />,
    );
    expect(screen.getByRole("switch")).toHaveAttribute("data-active", "false");
    rerender(<VoiceDialogModeSwitch active={true} onToggle={() => undefined} />);
    expect(screen.getByRole("switch")).toHaveAttribute("data-active", "true");
  });

  it("uses the Keiko logo as the decorative switch glyph", () => {
    render(<VoiceDialogModeSwitch active={false} onToggle={() => undefined} />);
    const logo = screen.getByRole("switch").querySelector("img");
    expect(logo).not.toBeNull();
    expect(logo).toHaveAttribute("src", "/keiko-logo.svg");
    expect(logo).toHaveAttribute("alt", "");
    expect(logo).toHaveAttribute("aria-hidden", "true");
    expect(logo).toHaveAttribute("width", "34");
    expect(logo).toHaveAttribute("height", "34");
    expect(screen.getByRole("switch")).toHaveClass("cmp-voice-dialog-logo");
  });

  it("forwards a ref to the underlying button", () => {
    const ref = { current: null as HTMLButtonElement | null };
    render(<VoiceDialogModeSwitch active={false} onToggle={() => undefined} buttonRef={ref} />);
    expect(ref.current).toBeInstanceOf(HTMLButtonElement);
  });
});

describe("VoiceDialogInterruptButton", () => {
  it("explains why it is unavailable and keeps keyboard focus until an interruption is possible", async () => {
    const user = userEvent.setup();
    const onInterrupt = vi.fn();
    const { rerender } = render(
      <VoiceDialogInterruptButton canInterrupt={false} onInterrupt={onInterrupt} />,
    );
    const button = screen.getByRole("button", { name: "Interrupt the assistant" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription();
    await user.click(button);
    expect(onInterrupt).not.toHaveBeenCalled();
    rerender(<VoiceDialogInterruptButton canInterrupt onInterrupt={onInterrupt} />);
    expect(button).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onInterrupt).toHaveBeenCalledOnce();
  });

  it("gives two unavailable controls different descriptions by id", () => {
    render(
      <>
        <VoiceDialogInterruptButton iconOnly canInterrupt={false} onInterrupt={vi.fn()} />
        <VoiceDialogInterruptButton iconOnly canInterrupt={false} onInterrupt={vi.fn()} />
      </>,
    );
    const buttons = screen.getAllByRole("button", { name: "Interrupt the assistant" });
    expect(buttons).toHaveLength(2);
    expect(new Set(buttons.map((button) => button.getAttribute("aria-describedby"))).size).toBe(2);
    for (const button of buttons) expect(button).toHaveAccessibleDescription();
  });
});

// Issue #1559 — mutation-robust coverage for the four presentational VoiceDialogMode surfaces.
// Tests verify role=switch, aria-checked, profile options/active label, live-region roles, per-state
// headlines, controls presence, keyboard operability, compact flag, and the "unavailable => nothing"
// guarantee (AC3).

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages, translateOptionalWidget } from "@/lib/optional-widget-i18n";
import {
  VOICE_PROFILE_LABEL_ID,
  VoiceDialogControls,
  VoiceDialogModeSwitch,
  VoiceDialogSessionStatus,
  VoiceDialogTurnControls,
  VoiceProfileSelect,
  PERSONA_KEYS,
  type VoiceDialogTurnControlsProps,
} from "./VoiceDialogMode";
import type { VoiceDialogState } from "./hooks/voice-dialog-state";

const ALL_STATES: readonly VoiceDialogState[] = [
  "idle",
  "connecting",
  "listening",
  "thinking",
  "speaking",
  "muted",
  "interrupted",
  "error",
];

// ─── personaLabel ────────────────────────────────────────────────────────────────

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
      const turn = (listening: boolean): ReactNode => (
        <I18nProvider>
          <VoiceDialogSessionStatus state="muted" />
          <VoiceDialogModeSwitch active={false} onToggle={vi.fn()} />
          <VoiceDialogTurnControls
            listening={listening}
            speaking={false}
            canInterrupt={false}
            onListen={vi.fn()}
            onInterrupt={vi.fn()}
          />
        </I18nProvider>
      );
      const { rerender } = render(turn(false));
      expect(screen.getByRole("status")).toHaveTextContent(
        "Das Mikrofon im Sprachdialog ist stummgeschaltet.",
      );
      expect(screen.getByRole("switch", { name: "Sprachdialogmodus" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Sprechen starten" })).toHaveTextContent(
        "Sprechen",
      );
      rerender(turn(true));
      expect(screen.getByRole("button", { name: "Sprechen beenden und senden" })).toHaveTextContent(
        "Stopp",
      );
      expect(screen.getByRole("button", { name: "Assistenten unterbrechen" })).toBeInTheDocument();
      rerender(
        <I18nProvider>
          <VoiceProfileSelect
            personas={["male", "female", "neutral"]}
            selected="male"
            onSelect={vi.fn()}
          />
        </I18nProvider>,
      );
      await userEvent.click(screen.getByRole("combobox"));
      expect(
        screen.getByText(translateOptionalWidget("de", "voiceDialog.ui.voiceProfileTitle")),
      ).toBeInTheDocument();
      expect(screen.getByRole("option", { name: "Weibliche Stimme" })).toBeInTheDocument();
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

// ─── VoiceProfileSelect ───────────────────────────────────────────────────────────

describe("VoiceProfileSelect", () => {
  it("renders nothing when the personas list is empty (AC3 — no stray combobox)", () => {
    const { container } = render(
      <VoiceProfileSelect personas={[]} selected="male" onSelect={() => undefined} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("exposes all three personas as selectable options", async () => {
    const user = userEvent.setup();
    render(
      <VoiceProfileSelect
        personas={["male", "female", "neutral"]}
        selected="male"
        onSelect={() => undefined}
      />,
    );
    // Stub getBoundingClientRect so jsdom returns a non-zero rect and KeikoSelect renders the menu.
    const combobox = screen.getByRole("combobox");
    vi.spyOn(combobox, "getBoundingClientRect").mockReturnValue({
      bottom: 142,
      height: 42,
      left: 64,
      right: 304,
      top: 100,
      width: 240,
      x: 64,
      y: 100,
      toJSON: () => ({}),
    });
    await user.click(combobox);
    // All persona options should be in the menu after opening.
    expect(screen.getByRole("option", { name: "Male voice" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Female voice" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Neutral voice" })).toBeInTheDocument();
  });

  it("shows the active voice label via sr-only span linked to VOICE_PROFILE_LABEL_ID", () => {
    render(
      <VoiceProfileSelect
        personas={["male", "female", "neutral"]}
        selected="female"
        onSelect={() => undefined}
      />,
    );
    const label = document.getElementById(VOICE_PROFILE_LABEL_ID);
    expect(label).not.toBeNull();
    expect(label?.textContent).toMatch(/Female voice/u);
  });

  it("calls onSelect with the chosen persona", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <VoiceProfileSelect
        personas={["male", "female", "neutral"]}
        selected="male"
        onSelect={onSelect}
      />,
    );
    const combobox = screen.getByRole("combobox");
    vi.spyOn(combobox, "getBoundingClientRect").mockReturnValue({
      bottom: 142,
      height: 42,
      left: 64,
      right: 304,
      top: 100,
      width: 240,
      x: 64,
      y: 100,
      toJSON: () => ({}),
    });
    await user.click(combobox);
    const neutralOption = screen.getByRole("option", { name: "Neutral voice" });
    await user.click(neutralOption);
    expect(onSelect).toHaveBeenCalledWith("neutral");
  });
});

// ─── VoiceDialogSessionStatus ───────────────────────────────────────────────────

describe("VoiceDialogSessionStatus", () => {
  it("has role=status and aria-live=polite for every non-error state", () => {
    const nonErrorStates = ALL_STATES.filter((s) => s !== "error");
    for (const state of nonErrorStates) {
      const { unmount } = render(<VoiceDialogSessionStatus state={state} />);
      const region = screen.getByRole("status");
      expect(region).toHaveAttribute("aria-live", "polite");
      unmount();
    }
  });

  it("uses role=alert (no aria-live attr) for the error state so SR announces immediately (AC4)", () => {
    render(<VoiceDialogSessionStatus state="error" />);
    const alert = screen.getByRole("alert");
    expect(alert).not.toHaveAttribute("aria-live");
  });

  it("shows a distinct, non-empty headline for every state", () => {
    const seen = new Set<string>();
    for (const state of ALL_STATES) {
      const { unmount, container } = render(<VoiceDialogSessionStatus state={state} />);
      // The headline is the visible paragraph text, excluding sr-only spans.
      const p = container.querySelector("p");
      expect(p).not.toBeNull();
      const text = p?.textContent?.trim();
      expect(text?.length).toBeGreaterThan(0);
      seen.add(text ?? "");
      unmount();
    }
    expect(seen.size).toBe(ALL_STATES.length);
  });

  it("renders a live-status dot only for the 'live' states (listening, speaking, muted)", () => {
    const liveStates: readonly VoiceDialogState[] = ["listening", "speaking", "muted"];
    for (const state of ALL_STATES) {
      const { container, unmount } = render(<VoiceDialogSessionStatus state={state} />);
      const dot = container.querySelector(".cmp-voice-dot");
      if (liveStates.includes(state)) {
        expect(dot, `expected dot for state ${state}`).not.toBeNull();
      } else {
        expect(dot, `expected no dot for state ${state}`).toBeNull();
      }
      unmount();
    }
  });

  it("sets data-dialog-state attribute to the current state", () => {
    for (const state of ALL_STATES) {
      const { container, unmount } = render(<VoiceDialogSessionStatus state={state} />);
      expect(container.firstElementChild).toHaveAttribute("data-dialog-state", state);
      unmount();
    }
  });
});

// ─── VoiceDialogControls ───────────────────────────────────────────────────────────

describe("VoiceDialogControls", () => {
  function renderControls(overrides: Partial<Parameters<typeof VoiceDialogControls>[0]> = {}) {
    const defaults: Parameters<typeof VoiceDialogControls>[0] = {
      state: "listening",
      muted: false,
      onToggleMute: vi.fn(),
      onStop: vi.fn(),
      onLeave: vi.fn(),
      personas: ["male", "female", "neutral"],
      selectedPersona: "male",
      onSelectPersona: vi.fn(),
    };
    return render(<VoiceDialogControls {...defaults} {...overrides} />);
  }

  it("renders the Stop and Leave buttons and the mute control", () => {
    renderControls();
    expect(screen.getByRole("button", { name: "Stop voice dialogue" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Leave voice dialogue" })).toBeInTheDocument();
    // Mute button comes from VoicePlaybackMuteButton — accessible name starts with Mute/Unmute.
    expect(screen.getByRole("button", { name: /mute/iu })).toBeInTheDocument();
  });

  it("Stop button is keyboard operable", async () => {
    const user = userEvent.setup();
    const onStop = vi.fn();
    renderControls({ onStop });
    const stopBtn = screen.getByRole("button", { name: "Stop voice dialogue" });
    stopBtn.focus();
    await user.keyboard("{Enter}");
    expect(onStop).toHaveBeenCalledOnce();
  });

  it("Leave button is keyboard operable", async () => {
    const user = userEvent.setup();
    const onLeave = vi.fn();
    renderControls({ onLeave });
    const leaveBtn = screen.getByRole("button", { name: "Leave voice dialogue" });
    leaveBtn.focus();
    await user.keyboard("{ }");
    expect(onLeave).toHaveBeenCalledOnce();
  });

  it("mute button calls onToggleMute and reflects muted state", async () => {
    const user = userEvent.setup();
    const onToggleMute = vi.fn();
    const { rerender } = renderControls({ muted: false, onToggleMute });
    const muteBtn = screen.getByRole("button", { name: "Mute assistant voice" });
    await user.click(muteBtn);
    expect(onToggleMute).toHaveBeenCalledOnce();

    rerender(
      <VoiceDialogControls
        state="muted"
        muted={true}
        onToggleMute={onToggleMute}
        onStop={vi.fn()}
        onLeave={vi.fn()}
        personas={["male", "female", "neutral"]}
        selectedPersona="male"
        onSelectPersona={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Unmute assistant voice" })).toBeInTheDocument();
  });

  it("focuses the Leave button when state transitions to error (focus handoff WCAG 2.4.3)", async () => {
    const { rerender } = renderControls({ state: "listening" });
    const leaveBtn = screen.getByRole("button", { name: "Leave voice dialogue" });
    // Before error, Leave is not focused.
    expect(document.activeElement).not.toBe(leaveBtn);

    rerender(
      <VoiceDialogControls
        state="error"
        muted={false}
        onToggleMute={vi.fn()}
        onStop={vi.fn()}
        onLeave={vi.fn()}
        personas={["male", "female", "neutral"]}
        selectedPersona="male"
        onSelectPersona={vi.fn()}
      />,
    );
    // After error, focus should move to Leave.
    expect(document.activeElement).toBe(leaveBtn);
  });

  it("onSelectPersona is forwarded to VoiceProfileSelect inside the controls cluster", async () => {
    const user = userEvent.setup();
    const onSelectPersona = vi.fn();
    renderControls({ onSelectPersona });
    const combobox = screen.getByRole("combobox");
    vi.spyOn(combobox, "getBoundingClientRect").mockReturnValue({
      bottom: 142,
      height: 42,
      left: 64,
      right: 304,
      top: 100,
      width: 240,
      x: 64,
      y: 100,
      toJSON: () => ({}),
    });
    await user.click(combobox);
    const femaleOption = screen.getByRole("option", { name: "Female voice" });
    await user.click(femaleOption);
    expect(onSelectPersona).toHaveBeenCalledWith("female");
  });

  it("compact=true propagates into the cluster's children", () => {
    renderControls({ compact: true });
    // VoiceProfileSelect's wrapper gets cmp-model-compact. Test the DOM attribute.
    // We cannot test KeikoSelect internals deeply, but we can assert the outer wrapper class appears.
    const wrapper = document.querySelector(".cmp-model-compact");
    expect(wrapper).not.toBeNull();
  });

  // GEN-UI-A11Y-013 (WCAG 4.1.2): the session-cluster Interrupt (rendered only when onInterrupt is
  // supplied) is inert via aria-disabled + a guarded onClick, keeping focus and naming its availability
  // condition via aria-describedby — never the native `disabled` attribute (which would blur/hide it).
  it("Interrupt is aria-disabled with a described availability condition when a barge-in is not meaningful", () => {
    renderControls({ canInterrupt: false, onInterrupt: vi.fn() });
    const interrupt = screen.getByRole("button", { name: "Interrupt the assistant" });
    expect(interrupt).not.toBeDisabled();
    expect(interrupt).toHaveAttribute("aria-disabled", "true");
    const describedBy = interrupt.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const hint = document.getElementById(describedBy!);
    expect(hint).toHaveTextContent(/while the assistant is speaking/i);
  });

  it("does not call onInterrupt when the session-cluster Interrupt is aria-disabled", async () => {
    const user = userEvent.setup();
    const onInterrupt = vi.fn();
    renderControls({ canInterrupt: false, onInterrupt });
    await user.click(screen.getByRole("button", { name: "Interrupt the assistant" }));
    expect(onInterrupt).not.toHaveBeenCalled();
  });

  it("calls onInterrupt when the session-cluster Interrupt is available", async () => {
    const user = userEvent.setup();
    const onInterrupt = vi.fn();
    renderControls({ state: "speaking", canInterrupt: true, onInterrupt });
    await user.click(screen.getByRole("button", { name: "Interrupt the assistant" }));
    expect(onInterrupt).toHaveBeenCalledTimes(1);
  });
});

// ─── VoiceDialogTurnControls (Issue #1560) ──────────────────────────────────────────

describe("VoiceDialogTurnControls (#1560)", () => {
  function renderTurnControls(overrides: Partial<VoiceDialogTurnControlsProps> = {}) {
    const props: VoiceDialogTurnControlsProps = {
      listening: false,
      speaking: false,
      canInterrupt: false,
      onListen: vi.fn(),
      onInterrupt: vi.fn(),
      ...overrides,
    };
    const result = render(<VoiceDialogTurnControls {...props} />);
    return { ...result, props };
  }

  it("mic exposes aria-pressed reflecting the listening state (AC4 / WCAG 4.1.2)", () => {
    const { rerender } = renderTurnControls({ listening: false });
    expect(screen.getByRole("button", { name: "Start speaking" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    rerender(
      <VoiceDialogTurnControls
        listening
        speaking={false}
        canInterrupt={false}
        onListen={vi.fn()}
        onInterrupt={vi.fn()}
      />,
    );
    // While recording the accessible name changes so the next action is clear to a screen reader.
    expect(screen.getByRole("button", { name: "Stop speaking and send" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("clicking the mic calls onListen", async () => {
    const user = userEvent.setup();
    const onListen = vi.fn();
    renderTurnControls({ onListen });
    await user.click(screen.getByRole("button", { name: "Start speaking" }));
    expect(onListen).toHaveBeenCalledTimes(1);
  });

  // GEN-UI-A11Y-013 (WCAG 4.1.2): the Interrupt button is inert via aria-disabled (NOT native
  // `disabled`) so it keeps keyboard focus and screen-reader discoverability while unavailable, and an
  // aria-describedby hint names the availability condition. It must therefore stay queryable as a plain
  // (non-native-disabled) button whose aria-disabled reflects canInterrupt.
  it("Interrupt is aria-disabled (not native-disabled) unless a barge-in is meaningful", () => {
    const { rerender } = renderTurnControls({ canInterrupt: false });
    const interrupt = screen.getByRole("button", { name: "Interrupt the assistant" });
    // Still in the accessibility tree and NOT native-disabled — a native `disabled` would blur/hide it.
    expect(interrupt).not.toBeDisabled();
    expect(interrupt).toHaveAttribute("aria-disabled", "true");

    // The button names WHY it is unavailable via aria-describedby → an sr-only hint.
    const describedBy = interrupt.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const hint = document.getElementById(describedBy!);
    expect(hint).not.toBeNull();
    expect(hint).toHaveTextContent(/while the assistant is speaking/i);

    rerender(
      <VoiceDialogTurnControls
        listening={false}
        speaking
        canInterrupt
        onListen={vi.fn()}
        onInterrupt={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Interrupt the assistant" })).toHaveAttribute(
      "aria-disabled",
      "false",
    );
  });

  it("clicking Interrupt calls onInterrupt when enabled", async () => {
    const user = userEvent.setup();
    const onInterrupt = vi.fn();
    renderTurnControls({ canInterrupt: true, speaking: true, onInterrupt });
    await user.click(screen.getByRole("button", { name: "Interrupt the assistant" }));
    expect(onInterrupt).toHaveBeenCalledTimes(1);
  });

  it("does not call onInterrupt while disabled", async () => {
    const user = userEvent.setup();
    const onInterrupt = vi.fn();
    renderTurnControls({ canInterrupt: false, onInterrupt });
    await user.click(screen.getByRole("button", { name: "Interrupt the assistant" }));
    expect(onInterrupt).not.toHaveBeenCalled();
  });

  it("jest-axe: the turn controls have no accessibility violations", async () => {
    const { container } = renderTurnControls({
      listening: true,
      speaking: false,
      canInterrupt: true,
    });
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });
});

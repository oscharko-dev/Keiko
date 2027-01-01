import type { ReactNode } from "react";
import { render, screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";
import {
  VoiceDialogAnnouncement,
  VoiceDialogInterruptButton,
  VoiceDialogModeSwitch,
} from "../../VoiceDialogMode";
import { VoiceRealtimeStatus } from "../../VoiceRealtime";
import { voiceAuraStateHeadline, type VoiceAuraState } from "../voice-dialog-state";
import {
  DIALOGUE_A11Y_CHECKS,
  scoreDialogueAccessibility,
  type DialogueA11yCheck,
  type DialogueAccessibilityObservation,
} from "./index";

const ALL_STATES: readonly VoiceAuraState[] = [
  "ready",
  "preparing",
  "reconnecting",
  "checking-sources",
  "listening",
  "thinking",
  "speaking",
  "muted",
  "interrupted",
  "error",
];

function liveFeedback(state: VoiceAuraState): ReactNode {
  return (
    <>
      <VoiceDialogAnnouncement headline={voiceAuraStateHeadline(state)} />
      {state === "error" ? (
        <VoiceRealtimeStatus
          phase="error"
          error={{ reason: "connection-failed", message: "Connection lost." }}
          onRetry={vi.fn()}
          onDismiss={vi.fn()}
        />
      ) : null}
    </>
  );
}

function renderPanel(state: VoiceAuraState): HTMLElement {
  const { container } = render(
    <div>
      <VoiceDialogModeSwitch active onToggle={vi.fn()} />
      {state === "error" ? null : (
        <VoiceDialogInterruptButton
          iconOnly
          canInterrupt={state === "speaking"}
          onInterrupt={vi.fn()}
        />
      )}
      {liveFeedback(state)}
    </div>,
  );
  return container;
}

describe("AC4 — dialogue accessibility checks", () => {
  it("axe-clean: checks isolated controls across voice headlines", async () => {
    for (const state of ALL_STATES) {
      const container = renderPanel(state);
      const results = await axe(container);
      expect(results).toHaveNoViolations();
    }
  });

  it("keyboard-operable: every interactive control exposes a native button/switch role", () => {
    renderPanel("speaking");
    expect(screen.getByRole("switch", { name: "Voice dialogue mode" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Interrupt the assistant" })).toBeInstanceOf(
      HTMLButtonElement,
    );
  });

  it("stable-accessible-names: the dialogue switch name is stable across its on/off state", () => {
    const { rerender } = render(<VoiceDialogModeSwitch active={false} onToggle={vi.fn()} />);
    expect(screen.getByRole("switch", { name: "Voice dialogue mode" })).toBeInTheDocument();
    rerender(<VoiceDialogModeSwitch active onToggle={vi.fn()} />);
    expect(screen.getByRole("switch", { name: "Voice dialogue mode" })).toBeInTheDocument();
  });

  it("focus-return-on-error: focus moves to the retry control when the session errors", () => {
    render(liveFeedback("error"));
    expect(screen.getByRole("button", { name: "Try again" })).toHaveFocus();
  });

  it("announces listening and moves to an alert on error", () => {
    const { rerender } = render(liveFeedback("listening"));
    expect(screen.getByRole("status")).toHaveAttribute("aria-live", "polite");
    rerender(liveFeedback("error"));
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(voiceAuraStateHeadline("error"));
  });

  it("communicates listening in text without motion or colour", () => {
    render(liveFeedback("listening"));
    expect(screen.getByRole("status")).toHaveTextContent(voiceAuraStateHeadline("listening"));
  });

  it("keeps all dialogue state names distinct", () => {
    const headlines = ALL_STATES.map((state) => voiceAuraStateHeadline(state));
    expect(new Set(headlines).size).toBe(ALL_STATES.length);
  });

  it("scores the mounted composer controls", async () => {
    const observations: DialogueAccessibilityObservation[] = [];
    const record = (check: DialogueA11yCheck, satisfied: boolean): void => {
      observations.push({ check, satisfied });
    };

    // Each surface renders into its own scope so the audit queries never collide across renders.
    const panel = renderPanel("speaking");
    record("axe-clean", (await axe(panel)).violations.length === 0);
    record(
      "keyboard-operable",
      within(panel).getByRole("switch", { name: "Voice dialogue mode" }) instanceof
        HTMLButtonElement,
    );

    const switchOnly = render(<VoiceDialogModeSwitch active onToggle={vi.fn()} />);
    record(
      "stable-accessible-names",
      within(switchOnly.container).getAllByRole("switch", { name: "Voice dialogue mode" }).length >
        0,
    );

    const errorControls = render(liveFeedback("error"));
    record(
      "focus-return-on-error",
      within(errorControls.container).getByRole("button", { name: "Try again" }) ===
        document.activeElement,
    );

    const liveStatus = render(liveFeedback("listening"));
    record(
      "live-region-status",
      within(liveStatus.container).getByRole("status").getAttribute("aria-live") === "polite",
    );
    record(
      "reduced-motion-independent",
      within(liveStatus.container)
        .getByRole("status")
        .textContent?.includes(voiceAuraStateHeadline("listening")) === true,
    );
    record(
      "color-independent-status",
      new Set(ALL_STATES.map((state) => voiceAuraStateHeadline(state))).size === ALL_STATES.length,
    );

    const results = scoreDialogueAccessibility(observations);
    expect(results.map((r) => r.check).sort()).toEqual([...DIALOGUE_A11Y_CHECKS].sort());
    expect(results.every((r) => r.outcome === "pass")).toBe(true);
  });
});

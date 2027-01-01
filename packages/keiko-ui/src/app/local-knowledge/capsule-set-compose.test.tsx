// Issue #189 Slice 4 — unit tests for CapsuleSetComposeDialog ("zusammenlegen").
// Covers: member rendering, selection counter, the name/selection validation gates,
// a successful compose POSTs the chosen members, API errors surface, and jest-axe.

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CapsuleSetComposeDialog } from "./capsule-set-compose";
import type { CapsuleSetComposeDialogProps } from "./capsule-set-compose";
import type { CapsuleListEntry, CapsuleSetDetail } from "@/lib/local-knowledge-api";
import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { ApiError } from "@/lib/api";
import { I18N_STORAGE_KEY, I18nProvider } from "@/lib/i18n";

afterEach(() => {
  window.localStorage.removeItem(I18N_STORAGE_KEY);
});

function capsule(id: string, displayName: string): CapsuleListEntry {
  return {
    id: id as KnowledgeCapsuleId,
    displayName,
    lifecycleState: "ready",
    sourceCount: 1,
    updatedAt: 1,
  };
}

function capsuleWithGuidance(
  id: string,
  displayName: string,
  guidance: NonNullable<NonNullable<CapsuleListEntry["knowledgePod"]>["guidance"]>,
): CapsuleListEntry {
  return {
    ...capsule(id, displayName),
    knowledgePod: {
      readiness: "degraded",
      reindexRecommended: true,
      queryEmbeddingAllowed: false,
      guidance,
    },
  };
}

const CAPSULES = [capsule("cap-1", "Alpha"), capsule("cap-2", "Beta"), capsule("cap-3", "Gamma")];

function okSet(): { capsuleSet: CapsuleSetDetail } {
  return {
    capsuleSet: {
      id: "set-1" as CapsuleSetDetail["id"],
      displayName: "Combined",
      capsuleIds: [],
      capsuleCount: 0,
      composedAt: 1,
    },
  };
}

function defaultProps(
  overrides: Partial<CapsuleSetComposeDialogProps> = {},
): CapsuleSetComposeDialogProps {
  return {
    capsules: CAPSULES,
    onCancel: vi.fn(),
    onCreated: vi.fn(),
    createImpl: vi.fn().mockResolvedValue(okSet()),
    ...overrides,
  };
}

describe("CapsuleSetComposeDialog — rendering", () => {
  it("lists every Knowledge Pod as a selectable member", () => {
    render(<CapsuleSetComposeDialog {...defaultProps()} />);
    const list = screen.getByRole("list", { name: /selectable Knowledge Pods/i });
    expect(within(list).getAllByRole("checkbox")).toHaveLength(3);
  });

  it("renders German copy while keeping Knowledge Pod Set as feature name", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    render(
      <I18nProvider>
        <CapsuleSetComposeDialog {...defaultProps()} />
      </I18nProvider>,
    );

    const dialog = await screen.findByRole("dialog", { name: "Knowledge Pod Set erstellen" });
    expect(within(dialog).getByLabelText(/Name des Knowledge Pod Set/i)).toBeInTheDocument();
    expect(
      within(dialog).getByRole("list", { name: "Auswählbare Knowledge Pods" }),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole("button", { name: "Knowledge Pod Set erstellen" }),
    ).toBeInTheDocument();
  });

  it("renders the member guidance and the busy submit label in German", async () => {
    const user = userEvent.setup();
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    let release: (value: { capsuleSet: CapsuleSetDetail }) => void = () => undefined;
    const createImpl = vi.fn().mockImplementation(
      () =>
        new Promise<{ capsuleSet: CapsuleSetDetail }>((resolve) => {
          release = resolve;
        }),
    );
    render(
      <I18nProvider>
        <CapsuleSetComposeDialog
          {...defaultProps({
            createImpl,
            capsules: [
              capsuleWithGuidance("cap-legacy", "Legacy vectors", {
                code: "reindex-recommended",
                scope: "pod",
                tone: "warning",
              }),
            ],
          })}
        />
      </I18nProvider>,
    );

    const member = await screen.findByRole("checkbox", { name: /Legacy vectors/i });
    expect(await screen.findByText("Neu einlesen empfohlen")).toBeInTheDocument();
    expect(member).toHaveAccessibleDescription(
      "Die Kompatibilität ist ungeprüft; der lexikalische Fallback bleibt verfügbar.",
    );

    await user.click(member);
    await user.type(screen.getByLabelText(/Name des Knowledge Pod Set/i), "Kombiniert");
    await user.click(screen.getByRole("button", { name: "Knowledge Pod Set erstellen" }));

    expect(await screen.findByRole("button", { name: "Wird erstellt…" })).toBeInTheDocument();
    release(okSet());
  });

  it("shows a live selection counter", async () => {
    const user = userEvent.setup();
    render(<CapsuleSetComposeDialog {...defaultProps()} />);
    await user.click(screen.getByRole("checkbox", { name: /alpha/i }));
    await user.click(screen.getByRole("checkbox", { name: /beta/i }));
    expect(screen.getByText(/2\/16/)).toBeInTheDocument();
  });

  it("surfaces Knowledge Pod guidance before a member is selected", () => {
    render(
      <CapsuleSetComposeDialog
        {...defaultProps({
          capsules: [
            capsuleWithGuidance("cap-legacy", "Legacy vectors", {
              code: "reindex-recommended",
              scope: "pod",
              tone: "warning",
            }),
          ],
        })}
      />,
    );

    const member = screen.getByRole("checkbox", { name: /legacy vectors/i });
    expect(screen.getByText("Processing again recommended")).toBeInTheDocument();
    expect(screen.getByText(/Compatibility is unverified/i)).toBeInTheDocument();
    expect(member).toHaveAccessibleDescription(/Compatibility is unverified/i);
  });
});

describe("CapsuleSetComposeDialog — validation", () => {
  it("requires a pod set name", async () => {
    const user = userEvent.setup();
    const createImpl = vi.fn().mockResolvedValue(okSet());
    render(<CapsuleSetComposeDialog {...defaultProps({ createImpl })} />);
    await user.click(screen.getByRole("checkbox", { name: /alpha/i }));
    await user.click(screen.getByRole("button", { name: /^create Knowledge Pod Set$/i }));
    const alert = screen.getByRole("alert");
    const input = screen.getByRole("textbox", { name: /Knowledge Pod Set name/i });
    expect(alert).toHaveTextContent(/Knowledge Pod Set name is required/i);
    expect(alert).toHaveAttribute("data-tone", "warn");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription(/Knowledge Pod Set name is required/i);
    expect(createImpl).not.toHaveBeenCalled();
  });

  it("requires at least one selected Knowledge Pod", async () => {
    const user = userEvent.setup();
    const createImpl = vi.fn().mockResolvedValue(okSet());
    render(<CapsuleSetComposeDialog {...defaultProps({ createImpl })} />);
    await user.type(screen.getByLabelText(/Knowledge Pod Set name/i), "My Set");
    await user.click(screen.getByRole("button", { name: /^create Knowledge Pod Set$/i }));
    const alert = screen.getByRole("alert");
    const group = screen.getByRole("group", { name: /Knowledge Pods/i });
    expect(alert).toHaveTextContent(/at least one Knowledge Pod/i);
    expect(group).toHaveAttribute("aria-invalid", "true");
    expect(group).toHaveAccessibleDescription(/at least one Knowledge Pod/i);
    expect(createImpl).not.toHaveBeenCalled();
  });
});

describe("CapsuleSetComposeDialog — submit", () => {
  it("posts the chosen members and reports success", async () => {
    const user = userEvent.setup();
    const createImpl = vi.fn().mockResolvedValue(okSet());
    const onCreated = vi.fn();
    render(<CapsuleSetComposeDialog {...defaultProps({ createImpl, onCreated })} />);

    await user.type(screen.getByLabelText(/Knowledge Pod Set name/i), "Combined");
    await user.click(screen.getByRole("checkbox", { name: /alpha/i }));
    await user.click(screen.getByRole("checkbox", { name: /gamma/i }));
    await user.click(screen.getByRole("button", { name: /^create Knowledge Pod Set$/i }));

    await waitFor(() => {
      expect(createImpl).toHaveBeenCalledWith({
        displayName: "Combined",
        capsuleIds: ["cap-1", "cap-3"],
      });
    });
    expect(onCreated).toHaveBeenCalledOnce();
  });

  it("surfaces a server composition error", async () => {
    const user = userEvent.setup();
    const createImpl = vi
      .fn()
      .mockRejectedValue(new ApiError("INVALID_REQUEST", "incompatible embedding identity", 400));
    const onCreated = vi.fn();
    render(<CapsuleSetComposeDialog {...defaultProps({ createImpl, onCreated })} />);

    await user.type(screen.getByLabelText(/Knowledge Pod Set name/i), "Combined");
    await user.click(screen.getByRole("checkbox", { name: /alpha/i }));
    await user.click(screen.getByRole("button", { name: /^create Knowledge Pod Set$/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/incompatible embedding identity/i);
    });
    expect(onCreated).not.toHaveBeenCalled();
  });
});

describe("CapsuleSetComposeDialog — accessibility", () => {
  it("has no axe violations", async () => {
    const { container } = render(<CapsuleSetComposeDialog {...defaultProps()} />);
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe("CapsuleSetComposeDialog — responsive layout (AUDIT-E1821-004)", () => {
  it("stays on the shared fluid `.mc-dialog` primitive instead of a fixed pixel width", () => {
    render(<CapsuleSetComposeDialog {...defaultProps()} />);
    // The dialog is rendered via createPortal into document.body, not the render container.
    const dialog = document.body.querySelector(".mc-dialog");
    expect(dialog).not.toBeNull();
    expect(dialog).not.toHaveStyle({ width: "480px" });
  });
});

describe("CapsuleSetComposeDialog — an interrupted member", () => {
  it("names it interrupted on an amber badge", () => {
    const cutOff: CapsuleListEntry = {
      ...capsule("cap-cut", "Cut off"),
      lifecycleState: "error",
      latestRun: {
        status: "failed",
        startedAt: 1,
        totalDocuments: 1,
        processedDocuments: 0,
        failedDocuments: 0,
        skippedDocuments: 0,
        lastErrorCode: "INDEXING_INTERRUPTED",
        resumableDocuments: 0,
      },
    };
    render(<CapsuleSetComposeDialog {...defaultProps({ capsules: [cutOff] })} />);
    expect(screen.getByText("Interrupted")).toHaveAttribute("data-state", "stale");
  });
});

// Issue #184 / Epic #532 — unit tests for the chat-header connected-scope pills (1+N).

import { useState, type ReactNode } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  buildLastGroundedBudgetStatus,
  ConnectedScopePill,
  stripTrailingSlashes,
} from "./ConnectedScopePill";
import type {
  Chat,
  ChatConnectedScope,
  ChatResponse,
  GroundedAnswerContextPackSummary,
} from "@/lib/types";

function makeChat(overrides: Partial<Chat> = {}): Chat {
  return {
    id: "chat-1",
    projectPath: "/proj",
    title: "t",
    selectedModel: "example-chat-model",
    branchLabel: undefined,
    status: undefined,
    connectedScope: undefined,
    localKnowledgeScope: undefined,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

function contextPack(
  overrides: Partial<GroundedAnswerContextPackSummary> = {},
): GroundedAnswerContextPackSummary {
  return {
    schemaVersion: "1",
    scopeId: "scope-1234",
    scopeKind: "files",
    fileCount: 1,
    queryKind: "natural-language",
    usage: {
      searchCalls: 2,
      filesRead: 5,
      excerptBytes: 4000,
      modelInputTokens: 1100,
      modelOutputTokens: 300,
      elapsedMs: 0,
      rerankCalls: 0,
    },
    budget: {
      searchCallsMax: 10,
      filesReadMax: 6,
      excerptBytesMax: 10000,
      modelInputTokensMax: 5000,
      modelOutputTokensMax: 1000,
      elapsedMsMax: 10000,
      rerankCallsMax: Number.POSITIVE_INFINITY,
    },
    citationCount: 1,
    omittedCount: 0,
    omittedCounts: {
      "outside-scope": 0,
      binary: 0,
      generated: 0,
      ignored: 0,
      "size-exceeded": 0,
      "near-duplicate": 0,
      "low-relevance": 0,
      "redacted-only": 0,
      "budget-exhausted": 0,
      "tool-unavailable": 0,
      "unsupported-format": 0,
      "no-text-layer": 0,
      "malformed-document": 0,
      "encrypted-document": 0,
    },
    uncertaintyCount: 0,
    elapsedMs: 1000,
    ...overrides,
  };
}

describe("stripTrailingSlashes", () => {
  it("strips one or more trailing slashes, matching the prior regex behaviour", () => {
    expect(stripTrailingSlashes("/data/alpha/")).toBe("/data/alpha");
    expect(stripTrailingSlashes("/data/alpha////")).toBe("/data/alpha");
    expect(stripTrailingSlashes("/data/alpha")).toBe("/data/alpha");
    expect(stripTrailingSlashes("")).toBe("");
    expect(stripTrailingSlashes("///")).toBe("");
  });

  // SonarCloud S8786: the previous `/\/+$/` pattern has no leading `^` anchor, so the engine
  // retries the match at every position inside a long slash run before concluding there is no
  // match — O(n^2) when the string never ends in "/". Must stay fast well past a size the old
  // pattern would already be very slow at.
  it("stays linear for a long non-terminating slash run (regression for SonarCloud S8786)", () => {
    const adversarial = `${"/".repeat(320_000)}x`;
    const start = Date.now();
    const result = stripTrailingSlashes(adversarial);
    // A loaded runner makes a wall-clock verdict flaky (ADR-0139 D1).
    if (process.env.KEIKO_ENFORCE_WALL_CLOCK_BUDGETS === "1")
      expect(Date.now() - start).toBeLessThan(1500);
    expect(result).toBe(adversarial);
  });
});

describe("ConnectedScopePill", () => {
  it("shows a rooted file as a file and includes its complete selection in its accessible name", () => {
    const scope: ChatConnectedScope = {
      kind: "files",
      root: "/repo",
      relativePaths: ["src/feature/validation.ts"],
      connectedAtMs: 1,
    };
    render(<ConnectedScopePill chat={makeChat({ connectedScopes: [scope] })} />);
    expect(screen.getByText("File: validation.ts")).toHaveAttribute(
      "aria-label",
      "File: validation.ts (/repo/src/feature/validation.ts)",
    );
    expect(screen.getByTitle("/repo/src/feature/validation.ts")).toHaveTextContent(
      "File: validation.ts",
    );
    expect(screen.queryByText(/Keiko may inspect only/)).toBeNull();
  });

  it("shows the selected directory under its root instead of claiming the entire folder", () => {
    render(
      <ConnectedScopePill
        chat={makeChat({
          connectedScopes: [
            {
              kind: "directory",
              root: "/repo",
              relativePaths: ["src/feature"],
              connectedAtMs: 1,
            },
          ],
        })}
      />,
    );
    expect(screen.getByText("Folder: repo/src/feature")).toHaveAttribute(
      "title",
      "/repo/src/feature",
    );
  });

  it("names the root of a rooted multiple-file selection", () => {
    render(
      <ConnectedScopePill
        chat={makeChat({
          connectedScopes: [
            {
              kind: "files",
              root: "/repo",
              relativePaths: ["src/a.ts", "src/b.ts"],
              connectedAtMs: 1,
            },
          ],
        })}
      />,
    );
    expect(screen.getByText("2 files in repo")).toBeInTheDocument();
  });

  it("announces a rooted directory-to-file change even when the basename is unchanged", () => {
    const scope: ChatConnectedScope = {
      kind: "directory",
      root: "/repo",
      relativePaths: ["src/readme.md"],
      connectedAtMs: 1,
    };
    const view = render(<ConnectedScopePill chat={makeChat({ connectedScopes: [scope] })} />);
    expect(screen.getByTestId("connected-scope-announcer")).toHaveTextContent("");
    view.rerender(
      <ConnectedScopePill chat={makeChat({ connectedScopes: [{ ...scope, kind: "files" }] })} />,
    );
    expect(screen.getByTestId("connected-scope-announcer")).toHaveTextContent(
      "Connected scope updated",
    );
  });

  it("renders nothing when the chat has no connected scope", () => {
    const { container } = render(<ConnectedScopePill chat={makeChat()} updateScopes={vi.fn()} />);
    expect(container.firstChild).toBeNull();
  });

  it("renders a compact connected root label", () => {
    const chat = makeChat({
      connectedScope: { kind: "workspace-root", relativePaths: [], connectedAtMs: 1 },
    });
    render(<ConnectedScopePill chat={chat} updateScopes={vi.fn()} />);
    expect(screen.getByText("Connected root folder")).toBeInTheDocument();
    expect(screen.queryByText(/Keiko may inspect only/)).toBeNull();
  });

  it("renders the single-file basename when the scope has one file path", () => {
    const chat = makeChat({
      connectedScope: { kind: "files", relativePaths: ["src/lib/api.ts"], connectedAtMs: 1 },
    });
    render(<ConnectedScopePill chat={chat} updateScopes={vi.fn()} />);
    expect(screen.getByText("File: api.ts")).toBeInTheDocument();
  });

  it.each([
    ["one file", { kind: "files", relativePaths: ["src/api.ts"] }, "typescript"],
    ["several files", { kind: "files", relativePaths: ["a.ts", "b.ts"] }, undefined],
    ["a folder", { kind: "directory", relativePaths: ["src/api.ts"] }, undefined],
  ] as const)("draws a file type only for %s", (_what, scope, type) => {
    const chat = makeChat({ connectedScope: { ...scope, connectedAtMs: 1 } });
    const { container } = render(<ConnectedScopePill chat={chat} updateScopes={vi.fn()} />);
    const icon = container.querySelector("[data-file-type]");
    expect(icon?.getAttribute("data-file-type")).toBe(type);
  });

  it("renders a folder label when the scope is a directory", () => {
    const chat = makeChat({
      connectedScope: { kind: "directory", relativePaths: ["src/lib"], connectedAtMs: 1 },
    });
    render(<ConnectedScopePill chat={chat} updateScopes={vi.fn()} />);
    expect(screen.getByText("Folder: lib")).toBeInTheDocument();
  });

  it("renders each canonical folder and file with compact labels", () => {
    const chat = makeChat({
      connectedScopes: [
        { kind: "directory", relativePaths: ["src/lib"], connectedAtMs: 1 },
        { kind: "files", relativePaths: ["README.md"], connectedAtMs: 2 },
      ],
    });
    render(<ConnectedScopePill chat={chat} updateScopes={vi.fn()} />);
    // GEN-UI-STATE-001: labels are plain spans now — assert by visible text.
    expect(screen.getByText("Folder: lib")).toBeInTheDocument();
    expect(screen.getByText("File: README.md")).toBeInTheDocument();
    expect(screen.queryByText(/Keiko may inspect only/)).toBeNull();
    expect(screen.queryByText(/Keiko may inspect only/)).toBeNull();
  });

  it("labels an external connected folder by its root basename (#532)", () => {
    const chat = makeChat({
      connectedScope: {
        kind: "workspace-root",
        relativePaths: [],
        connectedAtMs: 1,
        root: "/Users/me/marketing",
      },
    });
    render(<ConnectedScopePill chat={chat} updateScopes={vi.fn()} />);
    expect(screen.getByText("Folder: marketing")).toBeInTheDocument();
  });

  it("renders one pill per connected source for a 1+N binding (#532)", () => {
    const scopes: ChatConnectedScope[] = [
      { kind: "workspace-root", relativePaths: [], connectedAtMs: 1, root: "/data/alpha" },
      { kind: "workspace-root", relativePaths: [], connectedAtMs: 2, root: "/data/beta" },
    ];
    const chat = makeChat({ connectedScopes: scopes, connectedScope: scopes[0] });
    render(<ConnectedScopePill chat={chat} updateScopes={vi.fn()} />);
    // GEN-UI-STATE-001: labels are plain spans now — assert by visible text.
    expect(screen.getByText("Folder: alpha")).toBeInTheDocument();
    expect(screen.getByText("Folder: beta")).toBeInTheDocument();
  });

  it("removes only the clicked source from a multi-source binding (#532)", async () => {
    const scopes: ChatConnectedScope[] = [
      { kind: "workspace-root", relativePaths: [], connectedAtMs: 1, root: "/data/alpha" },
      { kind: "workspace-root", relativePaths: [], connectedAtMs: 2, root: "/data/beta" },
    ];
    const chat = makeChat({ connectedScopes: scopes, connectedScope: scopes[0] });
    const updated: Chat = { ...chat, connectedScopes: [scopes[1]!], connectedScope: scopes[1] };
    const updateScopes = vi.fn().mockResolvedValue({ chat: updated } satisfies ChatResponse);
    const onDisconnect = vi.fn();
    const user = userEvent.setup();
    render(
      <ConnectedScopePill chat={chat} updateScopes={updateScopes} onDisconnect={onDisconnect} />,
    );
    await user.click(
      screen.getByRole("button", { name: "Disconnect Folder: alpha (/data/alpha) from chat" }),
    );
    await waitFor(() => {
      expect(updateScopes).toHaveBeenCalledWith("chat-1", [scopes[1]]);
    });
    expect(onDisconnect).toHaveBeenCalledWith(updated);
  });

  // uiux-fix F010 (C174): same-basename folders produced indistinguishable pills; the
  // full path must stay reachable via title on the label and the disconnect button.
  it("exposes the full connected root via title on label and disconnect button", () => {
    const chat = makeChat({
      connectedScope: {
        kind: "workspace-root",
        relativePaths: [],
        connectedAtMs: 1,
        root: "/Users/me/kunde-a/docs",
      },
    });
    render(<ConnectedScopePill chat={chat} updateScopes={vi.fn()} />);
    // GEN-UI-STATE-001: the label is a plain span carrying the disambiguated aria-label + full-path
    // title (no longer role="status"); query it by that title.
    const labelSpan = screen.getByTitle("/Users/me/kunde-a/docs");
    expect(labelSpan).toHaveAttribute("aria-label", "Folder: docs (/Users/me/kunde-a/docs)");
    expect(
      screen.getByRole("button", {
        name: "Disconnect Folder: docs (/Users/me/kunde-a/docs) from chat",
      }),
    ).toHaveAttribute("title", "Disconnect Folder: docs from chat (/Users/me/kunde-a/docs)");
  });

  it("disambiguates same-basename scopes in accessible names while preserving titles", () => {
    const scopes: ChatConnectedScope[] = [
      {
        kind: "workspace-root",
        relativePaths: [],
        connectedAtMs: 1,
        root: "/team-a/docs",
      },
      {
        kind: "workspace-root",
        relativePaths: [],
        connectedAtMs: 2,
        root: "/team-b/docs",
      },
    ];
    const chat = makeChat({ connectedScopes: scopes, connectedScope: scopes[0] });
    render(<ConnectedScopePill chat={chat} updateScopes={vi.fn()} />);

    // GEN-UI-STATE-001: plain label spans disambiguated by aria-label + full-path title.
    expect(screen.getByTitle("/team-a/docs")).toHaveAttribute(
      "aria-label",
      "Folder: docs (/team-a/docs)",
    );
    expect(screen.getByTitle("/team-b/docs")).toHaveAttribute(
      "aria-label",
      "Folder: docs (/team-b/docs)",
    );
    expect(
      screen.getByRole("button", {
        name: "Disconnect Folder: docs (/team-a/docs) from chat",
      }),
    ).toHaveAttribute("title", "Disconnect Folder: docs from chat (/team-a/docs)");
    expect(
      screen.getByRole("button", {
        name: "Disconnect Folder: docs (/team-b/docs) from chat",
      }),
    ).toHaveAttribute("title", "Disconnect Folder: docs from chat (/team-b/docs)");
  });

  // uiux-fix F010 (C169, WCAG 2.4.3): the focused × unmounts with its pill on success —
  // focus must land on the next remaining disconnect button instead of dropping to <body>.
  it("moves keyboard focus to the next remaining pill after a disconnect", async () => {
    const scopes: ChatConnectedScope[] = [
      { kind: "workspace-root", relativePaths: [], connectedAtMs: 1, root: "/data/alpha" },
      { kind: "workspace-root", relativePaths: [], connectedAtMs: 2, root: "/data/beta" },
    ];
    const initial = makeChat({ connectedScopes: scopes, connectedScope: scopes[0] });
    const updated: Chat = { ...initial, connectedScopes: [scopes[1]!], connectedScope: scopes[1] };
    const updateScopes = vi.fn().mockResolvedValue({ chat: updated } satisfies ChatResponse);

    function Harness(): ReactNode {
      const [chat, setChat] = useState(initial);
      return (
        <div className="chat-scope-header">
          <ConnectedScopePill chat={chat} updateScopes={updateScopes} onDisconnect={setChat} />
        </div>
      );
    }

    const user = userEvent.setup();
    render(<Harness />);
    await user.click(
      screen.getByRole("button", { name: "Disconnect Folder: alpha (/data/alpha) from chat" }),
    );
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Disconnect Folder: beta (/data/beta) from chat" }),
      ).toHaveFocus();
    });
  });

  it("clears the binding (null) when the last source is removed", async () => {
    const chat = makeChat({
      connectedScope: { kind: "files", relativePaths: ["src/a.ts"], connectedAtMs: 1 },
    });
    const cleared: Chat = { ...chat, connectedScope: undefined };
    const updateScopes = vi.fn().mockResolvedValue({ chat: cleared } satisfies ChatResponse);
    const onDisconnect = vi.fn();
    const user = userEvent.setup();
    render(
      <ConnectedScopePill chat={chat} updateScopes={updateScopes} onDisconnect={onDisconnect} />,
    );
    await user.click(
      screen.getByRole("button", { name: "Disconnect File: a.ts (src/a.ts) from chat" }),
    );
    await waitFor(() => {
      expect(updateScopes).toHaveBeenCalledWith("chat-1", null);
    });
    expect(onDisconnect).toHaveBeenCalledWith(cleared);
  });

  it("surfaces wire errors via role=alert", async () => {
    const chat = makeChat({
      connectedScope: { kind: "files", relativePaths: ["src/a.ts"], connectedAtMs: 1 },
    });
    const updateScopes = vi.fn().mockRejectedValue(new Error("offline"));
    const user = userEvent.setup();
    render(<ConnectedScopePill chat={chat} updateScopes={updateScopes} />);
    await user.click(
      screen.getByRole("button", { name: "Disconnect File: a.ts (src/a.ts) from chat" }),
    );
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("offline");
    });
  });

  it("renders the last grounded budget badge and summary", () => {
    const chat = makeChat({
      connectedScope: { kind: "files", relativePaths: ["src/a.ts"], connectedAtMs: 1 },
    });
    const status = buildLastGroundedBudgetStatus(
      contextPack({ usage: { ...contextPack().usage, filesRead: 5 } }),
    );
    render(
      <ConnectedScopePill chat={chat} updateScopes={vi.fn()} lastGroundedBudgetStatus={status} />,
    );
    expect(screen.getByText("Moderate")).toBeInTheDocument();
    expect(screen.getByText(/Last grounded run:/)).toHaveTextContent("1.4k tokens, 5 files");
  });

  it("ignores an uncapped file count while preserving real finite budget pressure", () => {
    const pack = contextPack();
    const uncapped = { ...pack, budget: { ...pack.budget, filesReadMax: null } };
    expect(
      buildLastGroundedBudgetStatus({
        ...uncapped,
        usage: { ...pack.usage, filesRead: 40 },
      })?.pressure,
    ).toBe("low");
    expect(
      buildLastGroundedBudgetStatus({
        ...uncapped,
        usage: { ...pack.usage, filesRead: 40, modelInputTokens: 6000 },
      })?.pressure,
    ).toBe("exceeded");
  });

  // Issue #2723 — pressureFromRatio's other three thresholds (low/high/exceeded), reached through
  // the same exported entry point the "Moderate" case above already uses.
  it.each([
    [2, "Low"],
    [6, "High"],
    [7, "Exceeded"],
  ] as const)("labels the budget badge when filesRead is %i (%s)", (filesRead, expectedLabel) => {
    const chat = makeChat({
      connectedScope: { kind: "files", relativePaths: ["src/a.ts"], connectedAtMs: 1 },
    });
    const status = buildLastGroundedBudgetStatus(
      contextPack({ usage: { ...contextPack().usage, filesRead } }),
    );
    render(
      <ConnectedScopePill chat={chat} updateScopes={vi.fn()} lastGroundedBudgetStatus={status} />,
    );
    expect(screen.getByText(expectedLabel)).toBeInTheDocument();
  });

  // GEN-UI-STATE-001 (WCAG 4.1.3): the visible pill label must NOT be a live region — that re-announced
  // the unchanged label on every routine re-render / chat switch. A single always-mounted sr-only
  // polite announcer must stay silent across a routine re-render (e.g. switching to a different chat
  // whose binding has the same shape) and update only on a genuine connect/disconnect.
  describe("sr-only binding-change announcer (GEN-UI-STATE-001)", () => {
    it("does not re-announce when switching to a different chat with same-shaped scopes", () => {
      const scopes: ChatConnectedScope[] = [
        { kind: "workspace-root", relativePaths: [], connectedAtMs: 1, root: "/data/alpha" },
        { kind: "workspace-root", relativePaths: [], connectedAtMs: 2, root: "/data/beta" },
      ];
      const chatA = makeChat({ id: "chat-A", connectedScopes: scopes, connectedScope: scopes[0] });
      const { rerender } = render(<ConnectedScopePill chat={chatA} updateScopes={vi.fn()} />);
      const announcer = screen.getByTestId("connected-scope-announcer");
      // On first mount there is no prior binding, so nothing is announced.
      expect(announcer).toHaveTextContent("");

      // A different chat id carrying the SAME-shaped scopes (different connectedAtMs timestamps, but
      // identical visible labels) is a routine re-render — the announcer must stay silent.
      const chatB = makeChat({
        id: "chat-B",
        connectedScopes: [
          { kind: "workspace-root", relativePaths: [], connectedAtMs: 99, root: "/data/alpha" },
          { kind: "workspace-root", relativePaths: [], connectedAtMs: 100, root: "/data/beta" },
        ],
      });
      rerender(<ConnectedScopePill chat={chatB} updateScopes={vi.fn()} />);
      expect(screen.getByTestId("connected-scope-announcer")).toHaveTextContent("");
    });

    it("announces a genuine binding change (a source is disconnected)", () => {
      const scopes: ChatConnectedScope[] = [
        { kind: "workspace-root", relativePaths: [], connectedAtMs: 1, root: "/data/alpha" },
        { kind: "workspace-root", relativePaths: [], connectedAtMs: 2, root: "/data/beta" },
      ];
      const chat = makeChat({ connectedScopes: scopes, connectedScope: scopes[0] });
      const { rerender } = render(<ConnectedScopePill chat={chat} updateScopes={vi.fn()} />);
      expect(screen.getByTestId("connected-scope-announcer")).toHaveTextContent("");

      // Disconnect /data/beta: the scope set genuinely changes shape → the announcer updates.
      const afterDisconnect = makeChat({
        connectedScopes: [scopes[0]!],
        connectedScope: scopes[0],
      });
      rerender(<ConnectedScopePill chat={afterDisconnect} updateScopes={vi.fn()} />);
      expect(screen.getByTestId("connected-scope-announcer")).toHaveTextContent(
        "Connected scope updated: 1 source.",
      );
    });

    it("announces when the last source is removed", () => {
      const chat = makeChat({
        connectedScope: { kind: "files", relativePaths: ["src/a.ts"], connectedAtMs: 1 },
      });
      const { rerender } = render(<ConnectedScopePill chat={chat} updateScopes={vi.fn()} />);
      expect(screen.getByTestId("connected-scope-announcer")).toHaveTextContent("");

      // Clearing the binding still keeps the announcer mounted so the removal is announced.
      rerender(<ConnectedScopePill chat={makeChat()} updateScopes={vi.fn()} />);
      expect(screen.getByTestId("connected-scope-announcer")).toHaveTextContent(
        "Connected scope removed.",
      );
    });
  });
});

it("sends the canonical scope baseline when disconnecting from a stale tab", async () => {
  const identity = "gsi-v1:" + "a".repeat(64);
  const chat = makeChat({
    groundingScopeIdentity: identity,
    connectedScope: {
      kind: "workspace-root",
      relativePaths: [],
      connectedAtMs: 1,
      root: "/data/alpha",
    },
  });
  const updateScopes = vi.fn().mockResolvedValue({ chat: makeChat() } satisfies ChatResponse);
  render(<ConnectedScopePill chat={chat} updateScopes={updateScopes} />);
  await userEvent.setup().click(screen.getByRole("button", { name: /^Disconnect/ }));
  await waitFor(() => expect(updateScopes).toHaveBeenCalledWith(chat.id, null, identity));
});

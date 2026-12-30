import { expect, it, vi } from "vitest";
import { askHumanSetting, windowCard } from "./api";

const request = vi.hoisted(() => vi.fn());
vi.mock("@/lib/http", () => ({ bffFetchJson: request }));

it("shows an open request when a more recent run has a closed card", async () => {
  const given = { kind: "needs_source", question: "Which version?", why: "Compatibility." };
  const open = { ...given, requestId: "request-open", runId: "run-open", state: "open" };
  const sent = { ...given, requestId: "request-sent", runId: "run-sent", state: "sent" };
  request.mockResolvedValueOnce({ cards: [open, sent] });
  expect(await windowCard("chat", "chat-fixture", new AbortController().signal)).toEqual(open);
});

it("refuses a settings response without a boolean preference", async () => {
  request.mockResolvedValueOnce({ enabled: "false" });
  await expect(askHumanSetting()).rejects.toMatchObject({ code: "CONTRACT_VALIDATION_FAILED" });
});

it("keeps a saved receipt readable without importing response content into a history read", async () => {
  request.mockResolvedValueOnce({
    cards: [
      {
        state: "sent",
        restart: "saved",
        requestId: "answer",
        runId: "turn",
        kind: "needs_source",
        question: "Which edition?",
        why: "Needed for comparison.",
        information: "Synthetic list content must be ignored",
      },
    ],
  });
  const result = await windowCard("chat", "chat-fixture", new AbortController().signal);
  expect(result?.restart).toBe("saved");
  expect(result?.information).toBeUndefined();
});

it("retains the prior sent receipt when the person starts a follow-up in the same Workbench conversation", async () => {
  const given = {
    kind: "needs_source",
    question: "Which edition?",
    why: "Compatibility.",
    requestId: "old-card",
    runId: "old-run",
    state: "sent",
  } as const;
  const sent = { ...given, restart: "sent" };
  request.mockResolvedValueOnce({ cards: [sent] });
  expect(
    await windowCard("workbench", "history-owner", new AbortController().signal, "next-run"),
  ).toEqual(sent);
  const active = {
    ...given,
    restart: undefined,
    runId: "next-run",
    requestId: "later-card",
    state: "open",
  };
  request.mockResolvedValueOnce({ cards: [sent, active] });
  expect(
    await windowCard("workbench", "history-owner", new AbortController().signal, "next-run"),
  ).toMatchObject({ requestId: "later-card" });
  for (const restart of [undefined, "sent"]) {
    request.mockResolvedValueOnce({ cards: [{ ...given, state: "open", restart }] });
    expect(
      await windowCard("workbench", "history-owner", new AbortController().signal, "next-run"),
    ).toBeUndefined();
  }
  for (const restart of ["saved", "draft", "closed"]) {
    request.mockResolvedValueOnce({ cards: [{ ...given, restart }] });
    expect(
      await windowCard("workbench", "history-owner", new AbortController().signal, "next-run"),
    ).toBeUndefined();
  }
});

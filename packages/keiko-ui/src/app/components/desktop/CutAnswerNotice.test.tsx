import { fireEvent, render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { chatTurnEndAnswerFingerprint } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  ContinueAnswerProvider,
  CutAnswerNotice,
  joinAnswerNotes,
  useCutAnswerText,
} from "./CutAnswerNotice";

const CUT = [{ reason: "length", answer: chatTurnEndAnswerFingerprint("The first half") }] as const;

describe("CutAnswerNotice", () => {
  it("states both notes of an answer, so a copy loses neither", () => {
    expect(joinAnswerNotes("Claim.", undefined, "Cut.")).toBe("Claim.\n\nCut.");
    expect(joinAnswerNotes(undefined)).toBeUndefined();
  });

  it("words only the exact text that was cut", () => {
    const { result, rerender } = renderHook(({ text }) => useCutAnswerText(CUT, text), {
      initialProps: { text: "The first half" },
    });
    expect(result.current?.note).toContain("not complete");
    rerender({ text: "A finished answer" });
    expect(result.current).toBeUndefined();
  });

  it("offers to continue the answer, and only where a next step is possible", () => {
    const send = vi.fn();
    const text = { title: "Cut", body: "Not complete.", note: "Cut. Not complete." };
    const notice = (canContinue: boolean): ReactNode => (
      <ContinueAnswerProvider send={send}>
        <CutAnswerNotice text={text} canContinue={canContinue} />
      </ContinueAnswerProvider>
    );
    const { rerender } = render(notice(true));
    fireEvent.click(screen.getByRole("button", { name: "Continue answer" }));
    expect(send).toHaveBeenCalledWith({
      text: "Continue your answer exactly where it stopped, in the same language.",
      withoutAttachments: true,
    });
    rerender(notice(false));
    expect(screen.queryByRole("button")).toBeNull();
  });
});

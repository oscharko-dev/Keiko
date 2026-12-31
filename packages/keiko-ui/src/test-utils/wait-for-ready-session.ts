import { waitFor } from "@testing-library/react";
import { expect } from "vitest";
import type { ChatSessionApi } from "@/app/components/desktop/hooks/useChatSession";

// The empty Skill selection in these send fixtures arrives independently of the chat list.
// Check the current chat and its selection in one render, including after a chat switch.
export async function waitForReadySession(result: {
  readonly current: Pick<ChatSessionApi, "loading" | "activeChat" | "markdownSkill">;
}): Promise<void> {
  await waitFor(() => {
    const { loading, activeChat, markdownSkill } = result.current;
    expect(loading).toBe(false);
    expect(activeChat).toBeDefined();
    expect(markdownSkill?.chatId).toBe(activeChat?.id);
    expect(markdownSkill?.view?.availability).toBe("none");
    expect(markdownSkill?.busy).toBe(false);
  });
}

import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@oscharko-dev/keiko-contracts/bff-wire";
import { ChatSentFiles } from "./ChatSentFiles";
import { keepSentPreview, sentPreview } from "./sentPreviews";

function question(attachments?: ChatMessage["attachments"]): ChatMessage {
  return {
    id: "question/1",
    chatId: "chat-1",
    role: "user",
    content: "What is this?",
    timestamp: 1,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
    ...(attachments === undefined ? {} : { attachments }),
  };
}

function source(name: string): string | null {
  return screen
    .getByRole("button", { name: `Open ${name} large` })
    .querySelector("img")!
    .getAttribute("src");
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ChatSentFiles", () => {
  it("shows a picture sent from this page at once, then from the server", () => {
    keepSentPreview("local", "blob:local");
    render(
      <ChatSentFiles
        message={question([{ id: "local", kind: "image", name: "a.png", sizeBytes: 1 }])}
      />,
    );
    expect(source("a.png")).toBe("blob:local");
    fireEvent.error(screen.getByRole("button").querySelector("img")!);
    expect(source("a.png")).toBe("/api/desktop/chat/images?message=question%2F1&image=local");
  });

  it("says when only a document's beginning was sent, and shows nothing without files", () => {
    const { container, rerender } = render(
      <ChatSentFiles
        message={question([
          { id: "d", kind: "document", name: "log.txt", sizeBytes: 9, truncated: true },
        ])}
      />,
    );
    expect(screen.getByRole("listitem")).toHaveTextContent("Only the beginning");
    rerender(<ChatSentFiles message={question()} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("sentPreviews", () => {
  it("holds a bounded number of pictures and releases the oldest", () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    for (let index = 0; index < 25; index += 1)
      keepSentPreview(`bound-${index.toString()}`, `blob:${index.toString()}`);
    expect(sentPreview("bound-0")).toBeUndefined();
    expect(sentPreview("bound-24")).toBe("blob:24");
    expect(revoke).toHaveBeenCalledWith("blob:0");
    expect(revoke).not.toHaveBeenCalledWith("blob:1");
    // Sent once more, the picture is the newest again and outlives the ones after it.
    keepSentPreview("bound-1", "blob:1");
    keepSentPreview("bound-25", "blob:25");
    expect(sentPreview("bound-1")).toBe("blob:1");
    expect(sentPreview("bound-2")).toBeUndefined();
  });
});

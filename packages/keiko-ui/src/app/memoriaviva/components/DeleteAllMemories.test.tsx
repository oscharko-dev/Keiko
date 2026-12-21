import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeleteAllMemories } from "./DeleteAllMemories";

afterEach(() => {
  vi.restoreAllMocks();
});

// #4698 review: a running Coding task keeps what it already received, so clearing the window
// says so when the server reports such a task, and promises nothing more.
describe("DeleteAllMemories", () => {
  it.each([
    ["certain", "A running coding task already received some of these memories."],
    ["possible", "A running coding task may have received some of these memories."],
    [undefined, undefined],
  ] as const)(
    "says after clearing whether a running Coding task keeps the memories (held: %s)",
    async (held, sentence) => {
      vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) =>
        Promise.resolve(
          Response.json(
            init?.method === "POST"
              ? {
                  forgotten: true,
                  memoryIds: ["m1", "m2"],
                  count: 2,
                  ...(held === undefined ? {} : { liveCodingSessionKeeps: held }),
                }
              : { count: 2, revision: "a".repeat(64) },
          ),
        ),
      );
      const user = userEvent.setup();
      render(<DeleteAllMemories />);
      // Mounted before the deletion, so its outcome is announced (#4698 review).
      const region = screen.getByRole("status");
      expect(region).toHaveTextContent("");

      const start = screen.getByRole("button", { name: "Delete everything" });
      // #4710: a guide step points at the control in the window, never at the modal confirmation.
      expect(start).toHaveAttribute("data-help-target", "memoria.deleteAll");
      await user.click(start);
      const confirmation = await screen.findByRole("alertdialog");
      const confirm = within(confirmation).getByRole("button", { name: "Delete everything" });
      expect(confirm).not.toHaveAttribute("data-help-target");
      await user.click(confirm);

      await screen.findByText(/The memories and unused proposals have been deleted\./u);
      expect(screen.getByRole("status")).toBe(region);
      if (sentence === undefined) expect(region).not.toHaveTextContent(/coding task/u);
      else expect(within(region).getByText(new RegExp(`^${sentence}`, "u")).tagName).toBe("P");
    },
  );
});

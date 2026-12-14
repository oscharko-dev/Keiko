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
    ["certain", "A coding task that is running keeps what it already received from these memories"],
    [
      "possible",
      "A coding task that is running may keep what it already received from these memories",
    ],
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

      await user.click(screen.getByRole("button", { name: "Delete everything" }));
      const confirmation = await screen.findByRole("alertdialog");
      await user.click(within(confirmation).getByRole("button", { name: "Delete everything" }));

      const status = await screen.findByText(
        /The memories and unused proposals have been deleted\./u,
      );
      if (sentence === undefined) expect(status).not.toHaveTextContent(/coding task/u);
      else expect(status).toHaveTextContent(sentence);
    },
  );
});

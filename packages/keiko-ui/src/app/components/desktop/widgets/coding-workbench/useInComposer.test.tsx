import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, type ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { useInComposer } from "./useInComposer";

function Page(): ReactNode {
  const form = useRef<HTMLFormElement>(null);
  const composer = useRef({
    contains: (element: Node) => form.current?.contains(element) === true,
  });
  const inside = useInComposer(composer);
  return (
    <>
      <form ref={form}>
        <textarea aria-label="message" />
        <button type="button">Send</button>
        {/* Safari: a press on a button takes the focus from the field and gives it to nothing. */}
        <span>unfocusable</span>
      </form>
      <button type="button">elsewhere</button>
      <p>transcript</p>
      <output>{inside ? "inside" : "outside"}</output>
    </>
  );
}

describe("useInComposer", () => {
  const place = (): string | null => screen.getByRole("status").textContent;

  it("follows the focus into the composer, between its controls and out of it", async () => {
    const user = userEvent.setup();
    render(<Page />);
    expect(place()).toBe("outside");
    await user.tab();
    expect(screen.getByRole("textbox")).toHaveFocus();
    expect(place()).toBe("inside");
    await user.tab();
    expect(screen.getByRole("button", { name: "Send" })).toHaveFocus();
    expect(place()).toBe("inside");
    await user.tab();
    expect(screen.getByRole("button", { name: "elsewhere" })).toHaveFocus();
    expect(place()).toBe("outside");
  });

  it("takes a press on the composer itself for staying, and one beside it for leaving", async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.click(screen.getByRole("textbox"));
    await user.click(screen.getByText("unfocusable"));
    expect(document.body).toHaveFocus();
    expect(place()).toBe("inside");
    await user.click(screen.getByText("transcript"));
    expect(place()).toBe("outside");
  });

  it("takes a press on a composer control for entering, also when it takes no focus", () => {
    render(<Page />);
    expect(place()).toBe("outside");
    // Safari gives a pressed button no focus, so only the press says where the person is.
    act(() => {
      screen.getByText("unfocusable").dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(place()).toBe("inside");
  });

  it("leaves with a press beside the composer that takes the focus nowhere", async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.click(screen.getByRole("textbox"));
    await user.click(screen.getByText("transcript"));
    expect(document.body).toHaveFocus();
    expect(place()).toBe("outside");
  });

  it("stays while another browser window has the focus", async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.tab();
    // The element stays the document's active one, as browsers keep it when the window loses focus.
    act(() => {
      screen.getByRole("textbox").dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(place()).toBe("inside");
  });
});

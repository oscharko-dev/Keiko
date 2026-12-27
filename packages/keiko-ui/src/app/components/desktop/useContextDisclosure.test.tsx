import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { useContextDisclosure } from "./useContextDisclosure";

function Disclosure(): ReactNode {
  const { trigger, panel, open, toggle } = useContextDisclosure();
  return (
    <>
      <button ref={trigger} type="button" onClick={toggle}>
        Open
      </button>
      {/* The panel is an overlay: it stands apart from the trigger in the page. */}
      <button type="button">After</button>
      {open ? (
        <section ref={panel} aria-label="Panel">
          <button type="button">First</button>
          <section aria-label="Middle" tabIndex={-1}>
            <button type="button">Inner</button>
          </section>
          <section aria-label="End" tabIndex={-1} />
        </section>
      ) : null}
    </>
  );
}
const button = (name: string): HTMLElement => screen.getByRole("button", { name });
const region = (name: string): HTMLElement => screen.getByRole("region", { name });

async function opened(): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup();
  render(<Disclosure />);
  await user.click(button("Open"));
  return user;
}

// A section holds the focus itself once none of its controls is left; Tab goes on from there.
describe("Tab in an open panel", () => {
  it("moves on to an action that still lies ahead of a focused section", async () => {
    const user = await opened();
    region("Middle").focus();
    await user.tab();
    expect(button("Inner")).toHaveFocus();
    region("Middle").focus();
    await user.tab({ shift: true });
    expect(button("First")).toHaveFocus();
    expect(region("Panel")).toBeInTheDocument();
  });

  it("leaves the panel forwards after its last action", async () => {
    const user = await opened();
    region("End").focus();
    await user.tab();
    expect(screen.queryByRole("region", { name: "Panel" })).toBeNull();
    expect(button("After")).toHaveFocus();
  });

  it("returns to the trigger from the first action and keeps the panel open", async () => {
    const user = await opened();
    button("First").focus();
    await user.tab({ shift: true });
    expect(button("Open")).toHaveFocus();
    expect(region("Panel")).toBeInTheDocument();
  });
});

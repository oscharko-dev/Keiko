import { fireEvent, screen, within } from "@testing-library/react";

/** Opens the composer's plus menu and returns it (English). */
export function openComposerMenu(): ReturnType<typeof within> {
  fireEvent.click(screen.getByRole("button", { name: /^Add and more/u }));
  return within(screen.getByRole("region", { name: "Add and more" }));
}

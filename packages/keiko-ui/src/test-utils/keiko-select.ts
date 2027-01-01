import { fireEvent, screen, within } from "@testing-library/react";

/** Picks an option the way a person does: opens the product select and clicks the visible label. */
export function chooseKeikoOption(name: string, optionLabel: string | RegExp): void {
  fireEvent.click(screen.getByRole("combobox", { name }));
  const option = within(screen.getByRole("listbox")).getByRole("option", { name: optionLabel });
  // A disabled native option can't be picked either; the test would otherwise pass for nothing.
  if (option.getAttribute("aria-disabled") === "true" || option.hasAttribute("disabled")) {
    throw new Error(`The option ${String(optionLabel)} of ${name} is disabled.`);
  }
  fireEvent.click(option);
}

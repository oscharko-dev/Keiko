import {
  COMPOSER_ACTIONS_CLASS,
  COMPOSER_ICON_CLASS,
  COMPOSER_MODEL_GROUP_CLASS,
  COMPOSER_SELECT_CLASS,
} from "./composerClasses";
import { fireEvent, screen, within } from "@testing-library/react";

/** Opens the composer's plus menu and returns it (English). */
export function openComposerMenu(): ReturnType<typeof within> {
  fireEvent.click(screen.getByRole("button", { name: /^Add and more/u }));
  return within(screen.getByRole("region", { name: "Add and more" }));
}

/** The controls of the row that carry a shared look without the class the row's rules hang on. */
export function unboundComposerControls(): readonly string[] {
  const bar = document.querySelector("[data-composer-bar]");
  if (bar === null) throw new Error("no composer row on the page");
  return [
    COMPOSER_ACTIONS_CLASS,
    COMPOSER_ICON_CLASS,
    COMPOSER_MODEL_GROUP_CLASS,
    COMPOSER_SELECT_CLASS,
  ].flatMap((classes) => {
    const [shared = "", own = ""] = classes.split(" ");
    if (own === "") throw new Error(`no class of the row's own beside ${shared}`);
    return [...bar.getElementsByClassName(shared)]
      .filter((control) => !control.classList.contains(own))
      .map((control) => control.outerHTML);
  });
}

// The OS owns the initial palette. Persist only an explicit display preference.
(() => {
  const scheme = window.matchMedia("(prefers-color-scheme: dark)");
  const root = document.documentElement;
  const key = "keiko-site-theme";
  let choice = readTheme();
  /** @returns {string | null} */
  function readTheme() {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  }
  /** @returns {void} */
  function apply() {
    const dark = choice === "dark" || (choice !== "light" && scheme.matches);
    root.dataset.theme = dark ? "dark" : "light";
    document.querySelector("#theme")?.setAttribute("aria-pressed", String(dark));
  }
  apply();
  scheme.addEventListener("change", apply);
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) choice = readTheme() ?? choice;
    apply();
  });
  document.addEventListener("DOMContentLoaded", () => {
    const button = document.querySelector("#theme");
    if (!button) return;
    apply();
    button.removeAttribute("hidden");
    button.addEventListener("click", () => {
      choice = root.dataset.theme === "light" ? "dark" : "light";
      apply();
      try {
        window.localStorage.setItem(key, choice);
      } catch {
        // Private or file origins can keep the choice in this page alone.
        button.setAttribute("title", "Theme applies to this page only");
      }
    });
  });
})();

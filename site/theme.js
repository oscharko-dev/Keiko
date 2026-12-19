// Follow the system until the reader makes a choice for this page.
(() => {
  const scheme = window.matchMedia("(prefers-color-scheme: dark)");
  const root = document.documentElement;
  /** @param {boolean} dark @returns {void} */
  function apply(dark) {
    root.dataset.theme = dark ? "dark" : "light";
    document.querySelector("#theme")?.setAttribute("aria-pressed", String(dark));
  }
  const follow = () => apply(scheme.matches);
  follow();
  scheme.addEventListener("change", follow);
  document.addEventListener("DOMContentLoaded", () => {
    const button = document.querySelector("#theme");
    if (!button) return;
    follow();
    button.removeAttribute("hidden");
    button.addEventListener("click", () => {
      scheme.removeEventListener("change", follow);
      apply(root.dataset.theme === "light");
    });
  });
})();

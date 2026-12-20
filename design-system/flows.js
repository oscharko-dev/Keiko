// The complete walkthrough remains readable without JavaScript. No step
// invokes the application or accepts credentials.
(() => {
  for (const root of document.querySelectorAll("[data-journey]")) {
    const scenes = Array.from(root.querySelectorAll("[data-stage]"));
    const buttons = root.querySelectorAll("[data-actions] button");
    for (const button of buttons) {
      const scene = scenes.find((node) => node.id === button.getAttribute("aria-controls"));
      const heading = scene?.querySelector("h3");
      if (!(scene instanceof window.HTMLElement) || !heading)
        throw new Error("Missing step in setup example");
      button.addEventListener("click", () => {
        for (const step of scenes) step.toggleAttribute("hidden", step !== scene);
        heading.focus();
      });
    }
    for (const actions of root.querySelectorAll("[data-actions]"))
      actions.removeAttribute("hidden");
    for (const step of scenes.slice(1)) step.setAttribute("hidden", "");
  }
})();

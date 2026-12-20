// Pick a complete palette before the first paint. Only a deliberate change is stored.
((): void => {
  const scheme = window.matchMedia("(prefers-color-scheme: dark)");
  const root = document.documentElement;
  const key = "keiko-site-theme";
  let choice = readTheme();
  function readTheme(): string | null {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  }
  function apply(): void {
    const dark = choice === "dark" || (choice !== "light" && scheme.matches);
    root.dataset.theme = dark ? "dark" : "light";
    document.querySelector("#theme")?.setAttribute("aria-pressed", String(dark));
  }
  function showThemeStatus(text: string): void {
    const status = document.getElementById("theme-status");
    if (status && status.textContent !== text) status.textContent = text;
  }
  function installThemeButton(): void {
    const button = document.querySelector("#theme");
    if (!button) return;
    apply();
    button.removeAttribute("hidden");
    button.addEventListener("click", () => {
      choice = root.dataset.theme === "light" ? "dark" : "light";
      apply();
      try {
        window.localStorage.setItem(key, choice);
        showThemeStatus("");
      } catch {
        showThemeStatus("Theme applies to this page only.");
      }
    });
  }
  function installRepositoryLink(menu: HTMLDetailsElement): void {
    const narrow = window.matchMedia("(max-width: 38rem)");
    const panel = menu.querySelector(".section-links");
    const tools = document.querySelector(".mast .tools");
    const link = tools?.querySelector<HTMLAnchorElement>(".repository");
    if (!link || !panel || !tools) return;
    const place = (): void => {
      const target = narrow.matches ? panel : tools;
      if (target.contains(link)) return;
      const focused = document.activeElement === link;
      if (focused && narrow.matches) menu.open = true;
      target.append(link);
      if (focused) link.focus();
    };
    narrow.addEventListener("change", place);
    place();
  }
  function installNavigation(): void {
    const menu = document.querySelector("details.sections");
    const trigger = menu?.querySelector("summary");
    if (!(menu instanceof HTMLDetailsElement && trigger)) return;
    const compact = window.matchMedia("(max-width: 62rem)");
    function close(): void {
      if (compact.matches && menu instanceof HTMLDetailsElement) menu.open = false;
    }
    function layout(): void {
      if (!(menu instanceof HTMLDetailsElement && trigger)) return;
      const active = document.activeElement;
      if (compact.matches && active === trigger) return;
      const focusedLink = menu.querySelector(".section-links")?.contains(active);
      menu.open = !compact.matches || Boolean(focusedLink);
      if (active === trigger) menu.querySelector("a")?.focus();
    }
    compact.addEventListener("change", layout);
    layout();
    installRepositoryLink(menu);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && compact.matches && menu.open) {
        close();
        trigger.focus();
      }
    });
    document.addEventListener("click", (event) => {
      if (!(event.target instanceof Element)) return;
      if (!menu.contains(event.target) || event.target.closest("a")) close();
    });
    document.addEventListener("focusin", (event) => {
      if (event.target instanceof Node && !menu.contains(event.target)) close();
    });
  }
  function installCopy(): void {
    const copy = document.querySelector(".copy-command button");
    const output = document.querySelector(".copy-command output");
    const code = document.querySelector(".install-box code");
    if (!copy || !output || !code || !window.isSecureContext || !("clipboard" in navigator)) return;
    copy.removeAttribute("hidden");
    copy.addEventListener("click", () => {
      void navigator.clipboard.writeText(code.textContent.trim()).then(
        () => {
          output.textContent = "Commands copied.";
        },
        () => {
          const selection = window.getSelection();
          selection?.selectAllChildren(code);
          output.textContent = "Copy the commands manually.";
        },
      );
    });
  }
  apply();
  scheme.addEventListener("change", apply);
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) {
      choice = readTheme();
      showThemeStatus("");
    }
    apply();
  });
  document.addEventListener("DOMContentLoaded", () => {
    installThemeButton();
    installNavigation();
    installCopy();
  });
})();

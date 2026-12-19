// All effects in a scene share one 17-second clock. The HTML alone is the final frame.
(() => {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  const seconds = 17;

  /** @param {Animation[]} items @param {HTMLElement} element @param {number} start
   * @param {number} [end] @param {boolean} [slide] @returns {void} */
  function reveal(items, element, start, end = seconds, slide = false) {
    const hidden = { opacity: 0, transform: slide ? "translateY(5px)" : "none" };
    const shown = { opacity: 1, transform: "none" };
    const fade = Math.min(slide ? 0.48 : 0.16, (end - start) / 2);
    items.push(
      element.animate(
        [
          { ...hidden, offset: 0 },
          { ...hidden, offset: start / seconds, easing: "cubic-bezier(.2,.65,.3,1)" },
          { ...shown, offset: (start + fade) / seconds },
          { ...shown, offset: (end - (end === seconds ? 0.5 : Math.min(fade, 0.15))) / seconds },
          { ...hidden, offset: end / seconds },
          { ...hidden, offset: 1 },
        ],
        { duration: seconds * 1000, iterations: Infinity },
      ),
    );
  }

  /** @param {Animation[]} items @param {HTMLElement} element @returns {void} */
  function stream(items, element) {
    const [start, end] = (element.dataset.stream ?? "").split(",").map(Number);
    const typing = element.closest(".draft, .terminal");
    const text = element.textContent.trim().replaceAll(/\s+/gu, " ");
    const words = typing ? Array.from(text) : text.split(" ");
    element.replaceChildren();
    words.forEach((word, index) => {
      const span = document.createElement("span");
      span.textContent = word;
      element.append(span);
      if (!typing && index + 1 < words.length) element.append(" ");
      reveal(
        items,
        span,
        start + ((end - start) * index) / words.length,
        Number(element.dataset.until ?? seconds),
      );
    });
  }

  /** @param {Animation[]} items @param {HTMLElement} scene @returns {void} */
  function cursor(items, scene) {
    const target = scene.querySelector("[data-point]");
    if (!(target instanceof HTMLElement)) return;
    const pointer = scene.querySelector(".pointer");
    const time = Number(target.dataset.point);
    if (!pointer) return;
    target.append(pointer);
    items.push(
      pointer.animate(
        [
          { opacity: 0, transform: "translate(38px,28px)", offset: 0 },
          {
            opacity: 0,
            transform: "translate(38px,28px)",
            offset: (time - 1.55) / seconds,
            easing: "cubic-bezier(.22,.62,.3,1)",
          },
          { opacity: 1, transform: "translate(0,0)", offset: (time - 0.16) / seconds },
          { opacity: 1, transform: "scale(.91)", offset: time / seconds },
          { opacity: 0, transform: "translate(0,0)", offset: (time + 0.6) / seconds },
          { opacity: 0, offset: 1 },
        ],
        { duration: seconds * 1000, iterations: Infinity },
      ),
    );
  }

  /** @param {HTMLElement} scene @returns {Animation[]} */
  function timeline(scene) {
    /** @type {Animation[]} */
    const items = [];
    for (const element of elements(scene, "[data-show]")) {
      reveal(
        items,
        element,
        Number(element.dataset.show),
        Number(element.dataset.until ?? seconds),
        true,
      );
    }
    for (const element of elements(scene, "[data-stream]")) stream(items, element);
    const bar = scene.querySelector("[data-progress]");
    if (bar)
      items.push(
        bar.animate(
          [
            { transform: "scaleX(0)", offset: 0 },
            { transform: "scaleX(0)", offset: 2.8 / seconds },
            { transform: "scaleX(.52)", offset: 4.2 / seconds },
            { transform: "scaleX(1)", offset: 6 / seconds },
            { transform: "scaleX(1)", offset: 1 },
          ],
          { duration: seconds * 1000, iterations: Infinity },
        ),
      );
    const indicator = document.createElement("span");
    indicator.className = "elapsed";
    scene.append(indicator);
    items.push(
      indicator.animate([{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }], {
        duration: seconds * 1000,
        iterations: Infinity,
      }),
    );
    cursor(items, scene);
    return items;
  }

  /** @param {ParentNode} root @param {string} selector @returns {HTMLElement[]} */
  function elements(root, selector) {
    return Array.from(root.querySelectorAll(selector)).filter((el) => el instanceof HTMLElement);
  }

  /** @param {Animation[]} items @param {boolean} active @returns {void} */
  function play(items, active) {
    for (const effect of items) {
      if (reduced.matches) effect.cancel();
      else if (active) effect.play();
      else if (effect.playState !== "idle") effect.pause();
    }
  }

  /** @param {HTMLElement} button @param {boolean} paused @returns {void} */
  function updateButton(button, paused) {
    const title = paused ? "Resume" : "Pause";
    const label = button.getAttribute("aria-label") ?? "";
    button.setAttribute("aria-label", label.replace(/^\w+/u, title));
    const icon = button.firstElementChild;
    const caption = button.lastElementChild;
    if (icon && window.LiftGlyph)
      icon.innerHTML = window.LiftGlyph.svg(paused ? "play" : "pause", 15);
    if (caption) caption.textContent = title;
  }

  /** @param {HTMLElement} figure @param {HTMLElement} button @returns {void} */
  function updateControls(figure, button) {
    if (reduced.matches && document.activeElement === button) {
      figure.querySelector("figcaption")?.focus({ preventScroll: true });
    }
    button.hidden = reduced.matches;
  }

  /** @param {HTMLElement} figure @returns {void} */
  function setup(figure) {
    const [scene] = elements(figure, ".scene");
    const [button] = elements(figure, ".playback");
    let visible = false;
    let paused = false;
    let hovered = false;
    let focused = false;
    /** @type {Animation[] | undefined} */
    let items;
    /** @returns {void} */
    function refresh() {
      updateControls(figure, button);
      const active =
        visible && !document.hidden && !reduced.matches && !paused && !hovered && !focused;
      if (!items && active) items = timeline(scene);
      if (!items) return;
      play(items, active);
      // A paused scene stays on the final still when motion is enabled again.
      scene.classList.toggle("playing", items[0].playState !== "idle");
    }
    new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      refresh();
    }).observe(scene);
    figure.addEventListener("pointerenter", (event) => {
      hovered = event.pointerType === "mouse";
      refresh();
    });
    figure.addEventListener("pointerleave", () => {
      hovered = false;
      refresh();
    });
    figure.addEventListener("focusin", () => {
      focused = true;
      refresh();
    });
    figure.addEventListener("focusout", () => {
      focused = false;
      refresh();
    });
    button.addEventListener("click", () => {
      paused = !paused;
      if (!paused) {
        hovered = false;
        focused = false;
      }
      updateButton(button, paused);
      refresh();
    });
    document.addEventListener("visibilitychange", refresh);
    reduced.addEventListener("change", refresh);
    refresh();
  }
  if ("IntersectionObserver" in window && "animate" in Element.prototype) {
    elements(document, ".demo").forEach(setup);
  }
})();

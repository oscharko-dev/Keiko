// All effects in a scene share one 17-second clock. The HTML alone is the final frame.
((): void => {
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let reduced = motion.matches;
  const refreshScenes: (() => void)[] = [];
  const seconds = 17;

  function reveal(
    items: Animation[],
    element: HTMLElement,
    start: number,
    end = seconds,
    slide = false,
  ): void {
    const hidden = { opacity: 0, transform: slide ? "translateY(7px)" : "none" };
    const shown = { opacity: 1, transform: "none" };
    const fade = Math.min(slide ? 0.38 : 0.115, (end - start) / 2);
    items.push(
      element.animate(
        [
          { ...hidden, offset: 0 },
          { ...hidden, offset: start / seconds, easing: "cubic-bezier(.2,.65,.3,1)" },
          { ...shown, offset: (start + fade) / seconds },
          { ...shown, offset: (end - (end === seconds ? 0.65 : Math.min(fade, 0.15))) / seconds },
          { ...hidden, offset: end / seconds },
          { ...hidden, offset: 1 },
        ],
        { duration: seconds * 1000, iterations: Infinity },
      ),
    );
  }

  // Preserve the text and the line breaks of the final still. Group glyphs into
  // words, then weight the clock by length and by natural reading pauses.
  function readingTime(word: string, typing: boolean): number {
    const length = Array.from(word).length;
    if (typing) return length + 1;
    return 3 + Math.min(length, 9) + (/[.!?,]$/u.test(word) ? 5 : 0);
  }

  function keystrokes(items: Animation[], element: HTMLElement, start: number, end: number): void {
    const caret = "inset -2px 0 var(--accent-solid)";
    const rest = "none";
    items.push(
      element.animate(
        [
          { boxShadow: rest, offset: 0 },
          { boxShadow: rest, offset: start / seconds, easing: "steps(1, start)" },
          { boxShadow: caret, offset: end / seconds, easing: "steps(1, start)" },
          { boxShadow: rest, offset: 1 },
        ],
        { duration: seconds * 1000, iterations: Infinity },
      ),
    );
  }

  function stream(items: Animation[], element: HTMLElement): void {
    const [start, end] = (element.dataset.stream ?? "").split(",").map(Number);
    if (start === undefined || end === undefined || end <= start || !Number.isFinite(end - start))
      return;
    const typing = Boolean(element.closest(".draft, .terminal"));
    if (typing) element.classList.add("typing");
    const words = element.textContent.trim().split(/\s+/u);
    const total = words.reduce((sum, word) => sum + readingTime(word, typing), 0);
    const interval = (end - start) / total;
    element.replaceChildren();
    let time = start;
    words.forEach((word, index) => {
      const span = document.createElement("span");
      span.textContent = word;
      element.append(span);
      if (index + 1 < words.length) element.append(" ");
      const next = time + readingTime(word, typing) * interval;
      reveal(items, span, time, Number(element.dataset.until ?? seconds));
      if (typing) keystrokes(items, span, time, next);
      time = next;
    });
  }

  // Draw attention to the evidence or decision precisely when it takes effect.
  // The decoration lives outside layout. Cancelling its clock restores the still.
  function actionCue(items: Animation[], scene: HTMLElement): void {
    const anchor = scene.querySelector("[data-point], .terminal small[data-show]");
    if (!(anchor instanceof HTMLElement)) return;
    const tick = Number(anchor.dataset.point ?? anchor.dataset.show);
    const cue = document.createElement("span");
    cue.className = "cue";
    cue.setAttribute("aria-hidden", "true");
    anchor.append(cue);
    const hidden = { transform: "scaleX(0)", opacity: 0 };
    items.push(
      cue.animate(
        [
          { ...hidden, offset: 0 },
          { ...hidden, offset: tick / seconds, easing: "cubic-bezier(.16,.76,.35,1)" },
          { transform: "scaleX(1)", opacity: 1, offset: (tick + 0.54) / seconds },
          { transform: "scaleX(1)", opacity: 1, offset: (tick + 1.12) / seconds },
          { transform: "scaleX(1)", opacity: 0, offset: (tick + 1.55) / seconds },
          { ...hidden, offset: 1 },
        ],
        { duration: seconds * 1000, iterations: Infinity },
      ),
    );
  }

  function cursor(items: Animation[], scene: HTMLElement): void {
    const target = scene.querySelector("[data-point]");
    if (!(target instanceof HTMLElement)) return;
    const pointer = scene.querySelector(".pointer");
    const time = Number(target.dataset.point);
    if (!pointer) return;
    target.append(pointer);
    items.push(
      pointer.animate(
        [
          { opacity: 0, transform: "translate(56px,22px)", offset: 0 },
          {
            opacity: 0,
            transform: "translate(56px,22px)",
            offset: (time - 1.25) / seconds,
            easing: "cubic-bezier(.22,.62,.3,1)",
          },
          {
            opacity: 1,
            transform: "translate(12px,1px)",
            offset: (time - 0.65) / seconds,
            easing: "ease-out",
          },
          { opacity: 1, transform: "translate(0,0)", offset: (time - 0.22) / seconds },
          { opacity: 1, transform: "scale(.86)", offset: time / seconds },
          { opacity: 1, transform: "scale(1)", offset: (time + 0.14) / seconds },
          { opacity: 0, transform: "translate(3px,5px)", offset: (time + 0.52) / seconds },
          { opacity: 0, offset: 1 },
        ],
        { duration: seconds * 1000, iterations: Infinity },
      ),
    );
  }

  function timeline(scene: HTMLElement): Animation[] {
    const items: Animation[] = [];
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
            { transform: "scaleX(0)", offset: 2.8 / seconds, easing: "ease-out" },
            { transform: "scaleX(.48)", offset: 4.04 / seconds },
            { transform: "scaleX(.52)", offset: 4.38 / seconds, easing: "ease-in-out" },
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
    actionCue(items, scene);
    return items;
  }

  function elements(root: ParentNode, selector: string): HTMLElement[] {
    return Array.from(root.querySelectorAll(selector)).filter((el) => el instanceof HTMLElement);
  }

  function setLabel(button: HTMLElement, paused: boolean): void {
    const title = paused ? "Resume" : "Pause";
    const label = button.getAttribute("aria-label") ?? "";
    button.setAttribute("aria-label", label.replace(/^\w+/u, title));
    button.dataset.state = paused ? "paused" : "playing";
    const caption = button.lastElementChild;
    if (caption) caption.textContent = title;
  }

  function controls(figure: HTMLElement, button: HTMLElement, steps: HTMLElement): void {
    if (reduced && (steps.contains(document.activeElement) || document.activeElement === button)) {
      figure.querySelector("figcaption")?.focus({ preventScroll: true });
    }
    steps.hidden = reduced;
    button.hidden = reduced;
  }

  interface State {
    visible: boolean;
    paused: boolean;
    hovered: boolean;
    focused: boolean;
  }
  function runs(state: State): boolean {
    return (
      state.visible &&
      !document.hidden &&
      !reduced &&
      !state.paused &&
      !state.hovered &&
      !state.focused
    );
  }
  function bindVisibility(
    figure: HTMLElement,
    scene: HTMLElement,
    state: State,
    refresh: () => void,
  ): void {
    new IntersectionObserver((entries) => {
      state.visible = entries.at(-1)?.isIntersecting ?? false;
      refresh();
    }).observe(scene);
    figure.addEventListener("pointerenter", (event) => {
      state.hovered = event.pointerType === "mouse";
      refresh();
    });
    figure.addEventListener("pointerleave", () => {
      state.hovered = false;
      refresh();
    });
    figure.addEventListener("focusin", () => {
      state.focused = true;
      refresh();
    });
    figure.addEventListener("focusout", () => {
      state.focused = false;
      refresh();
    });
    document.addEventListener("visibilitychange", refresh);
    refreshScenes.push(refresh);
  }

  function setPlayback(items: Animation[], active: boolean): void {
    for (const effect of items) {
      if (reduced) effect.cancel();
      else if (active) effect.play();
      else if (effect.playState !== "idle") effect.pause();
    }
  }

  function setup(figure: HTMLElement): void {
    const [scene] = elements(figure, ".scene");
    const [button] = elements(figure, ".playback");
    const [steps] = elements(figure, ".steps");
    if (!scene || !button || !steps) return;
    const state: State = { visible: false, paused: false, hovered: false, focused: false };
    const markers = elements(steps, "[data-time]");
    const description = figure.querySelector(".step-description");
    function clearStep(): void {
      if (description) description.textContent = "";
      for (const step of markers) step.removeAttribute("aria-pressed");
    }
    let items: Animation[] | undefined;
    const refresh = (): void => {
      if (reduced) clearStep();
      controls(figure, button, steps);
      const active = runs(state);
      if (!items && active) items = timeline(scene);
      if (!items) return;
      setPlayback(items, active);
      scene.classList.toggle("playing", items[0]?.playState !== "idle");
    };
    bindVisibility(figure, scene, state, refresh);
    for (const marker of markers) {
      marker.addEventListener("click", () => {
        if (reduced) return;
        state.paused = true;
        items ??= timeline(scene);
        for (const effect of items) {
          effect.pause();
          effect.currentTime = Number(marker.dataset.time) * 1000;
        }
        for (const step of markers) step.setAttribute("aria-pressed", String(step === marker));
        if (description) description.textContent = marker.dataset.description ?? "";
        setLabel(button, true);
        refresh();
      });
    }
    button.addEventListener("click", () => {
      state.paused = !state.paused;
      if (!state.paused) {
        clearStep();
        state.hovered = false;
        state.focused = false;
      }
      setLabel(button, state.paused);
      refresh();
    });
    refresh();
  }
  if ("IntersectionObserver" in window && typeof Element.prototype.animate === "function") {
    elements(document, ".demo").forEach(setup);
    // Focus and intersection events may arrive before the media change. Keep
    // every scene on the same preference until the browser delivers it.
    motion.addEventListener("change", (event) => {
      reduced = event.matches;
      for (const refresh of refreshScenes) refresh();
    });
  }
})();

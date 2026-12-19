// The design library requests originals only on demand.
(() => {
  // A file URL can navigate to a looping GIF instead of downloading it.
  if (!["http:", "https:"].includes(window.location.protocol)) return;
  for (const item of document.querySelectorAll("code[data-original]")) {
    const href = item.getAttribute("data-original");
    if (!href) continue;
    const link = document.createElement("a");
    link.href = href;
    link.download = "";
    link.textContent = "Download " + item.textContent;
    item.after(link);
    item.setAttribute("hidden", "");
  }
})();

(() => {
  const preview = document.querySelector("#art-preview");
  const art = document.querySelector("#art");
  const title = document.querySelector("#art-title");
  const status = document.querySelector("#art-status");
  if (!(
    preview instanceof window.HTMLDialogElement &&
    art instanceof window.HTMLImageElement &&
    title &&
    status
  ))
    return;

  for (const button of document.querySelectorAll("button[data-art]")) {
    const source = button.nextElementSibling?.getAttribute("data-original");
    const heading = button.closest("article")?.querySelector("h3");
    if (!source || !heading) continue;
    button.removeAttribute("hidden");
    button.addEventListener("click", () => {
      title.textContent = heading.textContent;
      status.textContent = "Loading artwork…";
      art.alt = button.getAttribute("data-art") ?? "";
      art.src = source;
      preview.showModal();
    });
  }
  art.addEventListener("load", () => {
    status.textContent = art.alt;
  });
  art.addEventListener("error", () => {
    if (preview.open)
      status.textContent =
        "The preview could not load. Close it and retry or open the source file.";
  });
  preview.addEventListener("close", () => {
    // A close event from the previous choice can arrive after the next showModal.
    if (!preview.open) art.removeAttribute("src");
  });
})();

(() => {
  const portrait = document.querySelector("#portrait");
  const play = document.querySelector("#play-avatar");
  const file = document.querySelector("#motion-file")?.getAttribute("data-original");
  const status = document.querySelector("#motion-status");
  if (!(
    portrait instanceof window.HTMLImageElement &&
    play instanceof window.HTMLButtonElement &&
    file &&
    status
  ))
    return;
  const still = portrait.src;
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let timer = 0;
  let playing = false;
  const reset = (message = "Still portrait. The 6.5 MiB original GIF loops.") => {
    window.clearTimeout(timer);
    playing = false;
    play.hidden = motion.matches;
    play.textContent = "Play preview";
    if (portrait.src !== still) portrait.src = still;
    status.textContent = motion.matches
      ? "Reduced motion is on. Showing the still portrait."
      : message;
  };
  play.addEventListener("click", () => {
    if (playing || motion.matches) {
      reset();
      return;
    }
    playing = true;
    play.textContent = "Stop preview";
    status.textContent = "Loading the animation…";
    portrait.src = file;
  });
  portrait.addEventListener("load", () => {
    if (!playing) return;
    status.textContent = "Playing a short preview.";
    timer = window.setTimeout(() => reset(), 8000);
  });
  portrait.addEventListener("error", () => {
    if (playing) reset("The animation could not load. Try again or use the original file.");
    else status.textContent = "The still portrait is unavailable. Use the portrait file above.";
  });
  motion.addEventListener("change", () => reset());
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) reset();
  });
  window.addEventListener("pagehide", () => reset());
  if ("IntersectionObserver" in window) {
    new window.IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting && playing) reset();
    }).observe(portrait);
  }
  reset();
})();

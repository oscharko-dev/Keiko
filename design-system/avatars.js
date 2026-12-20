// Only catalogue entries supply file locations. Markup selects an entry and
// describes the artwork, but never supplies a browser or download URL.
const portraitStill = "assets/avatars/portrait.jpeg";
const portraitMotion = "assets/avatars/portrait.gif";
const illustrations = [
  "assets/avatars/planning.png",
  "assets/avatars/planning-compact.png",
  "assets/avatars/desk-motto.png",
  "assets/avatars/desk.png",
  portraitStill,
  "assets/avatars/guide.png",
  "assets/avatars/peek.png",
];

(() => {
  // A file URL can navigate to a looping GIF instead of downloading it.
  if (!["http:", "https:"].includes(window.location.protocol)) return;
  for (const href of [...illustrations, portraitMotion]) {
    const item = document.querySelector('code[data-original="' + href + '"]');
    if (!item) continue;
    const link = document.createElement("a");
    link.href = href;
    link.download = "";
    link.textContent = "Download " + href.slice(href.lastIndexOf("/") + 1);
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

  for (const source of illustrations) {
    const button = document.querySelector(
      'button[data-art]:has(+ code[data-original="' + source + '"])',
    );
    if (!(button instanceof window.HTMLElement)) continue;
    const heading = button.closest("article")?.querySelector("h3");
    if (!heading) continue;
    button.removeAttribute("hidden");
    button.addEventListener("click", () => {
      title.textContent = heading.textContent;
      status.textContent = "Loading artwork…";
      art.alt = button.dataset.art ?? "";
      // Set density candidates first so the browser never speculatively fetches a PNG master.
      if (source.endsWith(".png")) {
        const name = source.slice(source.lastIndexOf("/") + 1, -4);
        const base = "assets/avatars/preview/" + name;
        art.srcset = base + ".webp 1x, " + base + "@2x.webp 2x";
      } else {
        art.srcset = source + " 1x";
      }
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
    if (!preview.open) {
      art.removeAttribute("src");
      art.removeAttribute("srcset");
    }
  });
})();

(() => {
  const portrait = document.querySelector("#portrait");
  const play = document.querySelector("#play-avatar");
  const file = document.querySelector('#motion-file[data-original="' + portraitMotion + '"]');
  const status = document.querySelector("#motion-status");
  if (!(
    portrait instanceof window.HTMLImageElement &&
    play instanceof window.HTMLButtonElement &&
    file &&
    status instanceof window.HTMLElement &&
    "IntersectionObserver" in window
  ))
    return;

  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let timer = 0;
  let playing = false;
  // Check visibility synchronously before requesting the GIF.
  const revealPreview = () => {
    const top = portrait.getBoundingClientRect().top;
    const bottom = play.getBoundingClientRect().bottom;
    const height = document.documentElement.clientHeight;
    if (top < 0 || bottom > height) {
      window.scrollBy({ top: (top + bottom - height) / 2, behavior: "instant" });
    }
    return (
      portrait.getBoundingClientRect().top >= 0 && play.getBoundingClientRect().bottom <= height
    );
  };
  const reset = (message = "Still portrait. The 6.5 MiB original GIF loops.") => {
    window.clearTimeout(timer);
    observer.disconnect();
    observer.takeRecords();
    playing = false;
    const moveFocus = motion.matches && document.activeElement === play;
    play.hidden = motion.matches;
    play.textContent = "Play preview";
    if (portrait.getAttribute("src") !== portraitStill) portrait.src = portraitStill;
    status.textContent = motion.matches
      ? "Reduced motion is on. Showing the still portrait."
      : message;
    if (moveFocus) status.focus();
  };
  // Keep the entire Stop target available for as long as the portrait moves.
  const observer = new window.IntersectionObserver(
    (entries) => {
      if (playing && entries.some((entry) => entry.intersectionRatio < 1)) reset();
    },
    { threshold: 1 },
  );
  play.addEventListener("click", () => {
    if (playing || motion.matches) {
      reset();
      return;
    }
    play.textContent = "Stop preview";
    if (!revealPreview()) {
      reset("Make the window taller to see the portrait and Stop button together.");
      return;
    }
    playing = true;
    observer.observe(portrait);
    observer.observe(play);
    status.textContent = "Loading the animation…";
    portrait.src = portraitMotion;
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
  reset();
})();

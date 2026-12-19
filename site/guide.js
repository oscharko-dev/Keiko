// The search filters navigation only. Every section keeps its stable address.
(() => {
  const panel = document.querySelector(".finder");
  const field = panel?.querySelector("input");
  const summary = panel?.querySelector("[role=status]");
  if (!(panel instanceof HTMLElement && field && summary)) return;
  const entries = Array.from(document.querySelectorAll(".chapters a")).flatMap((link) => {
    if (!(link instanceof window.HTMLAnchorElement)) return [];
    const chapter = document.getElementById(link.hash.slice(1));
    if (!chapter) return [];
    const text = chapter.textContent.toLowerCase().replaceAll(/\s+/gu, " ");
    return [{ link, chapter, text }];
  });
  const filter = () => {
    const words = field.value.trim().toLowerCase().split(/\s+/u);
    let count = 0;
    for (const { link, text } of entries) {
      link.hidden = !words.every((word) => text.includes(word));
      if (!link.hidden) count++;
    }
    if (!field.value.trim()) summary.textContent = "";
    else if (!count) summary.textContent = "No matching guides. Try another word.";
    else summary.textContent = count === 1 ? "1 guide" : count + " guides";
  };
  panel.hidden = false;
  field.addEventListener("input", filter);
  field.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      field.value = "";
      filter();
    }
    if (event.key === "Enter") entries.find(({ link }) => !link.hidden)?.link.click();
  });
  window.addEventListener("pageshow", filter);
  const markChapter = () => {
    for (const { link } of entries) {
      if (link.hash === window.location.hash) link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
    }
  };
  window.addEventListener("hashchange", markChapter);
  markChapter();
})();

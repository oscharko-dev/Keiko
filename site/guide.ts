((): void => {
  // Keep the full manual readable while filtering its navigation. Blog results
  // filter whole stories instead. Native links handle URL history and focus.
  interface ReadingEntry {
    link: HTMLAnchorElement;
    item: HTMLElement;
    text: string;
  }

  function searchable(link: HTMLAnchorElement): ReadingEntry[] {
    const post = link.closest("article");
    const section = document.getElementById(link.hash.slice(1));
    const content = section ?? post?.querySelector(".story-copy");
    const item = section ? link : post;
    if (!content || !item) return [];
    return [{ link, item, text: content.textContent.toLowerCase() }];
  }

  function describeResults(count: number, noun: string): string {
    if (!count) return "No matching " + noun + "s. Try another word.";
    return count === 1 ? "1 " + noun : String(count) + " " + noun + "s";
  }

  function followLocation(entries: ReadingEntry[]): void {
    const chapters = Array.from(document.querySelectorAll(".manual section[id]"));
    const latestFirst = [...chapters].reverse();
    const mark = (hash: string): void => {
      for (const { link } of entries) {
        if (link.hash === hash) link.setAttribute("aria-current", "location");
        else link.removeAttribute("aria-current");
      }
    };
    let pending: number | undefined;
    const followHash = (): void => {
      window.clearTimeout(pending);
      mark(window.location.hash);
    };
    window.addEventListener("hashchange", followHash);
    followHash();
    // Update after scrolling settles. Leave the address and Back button alone.
    const followScroll = (): void => {
      const bottom = window.scrollY + window.innerHeight;
      const current =
        bottom >= document.documentElement.scrollHeight - 1
          ? chapters.at(-1)
          : latestFirst.find(
              (chapter) => chapter.getBoundingClientRect().top <= window.innerHeight * 0.3,
            );
      mark(current ? "#" + current.id : "");
    };
    // Older engines lack the event, whatever the DOM types say.
    const scrollEnd: unknown = Reflect.get(document, "onscrollend");
    if (scrollEnd !== undefined) {
      document.addEventListener("scrollend", followScroll);
      return;
    }
    document.addEventListener("scroll", () => {
      window.clearTimeout(pending);
      pending = window.setTimeout(followScroll, 150);
    });
  }

  function enableFinder(): void {
    const panel = document.querySelector<HTMLElement>(".finder");
    const field = panel?.querySelector("input");
    const clear = panel?.querySelector("button");
    const summary = panel?.querySelector("output");
    if (!panel || !field || !clear || !summary) return;
    const entries = Array.from(
      document.querySelectorAll<HTMLAnchorElement>(".chapters a, .stories article > a"),
    ).flatMap(searchable);
    const noun = document.querySelector(".chapters") ? "guide" : "article";
    const filter = (): void => {
      const query = field.value.trim().toLowerCase();
      const words = query.split(/\s+/u);
      let count = 0;
      for (const { item, text } of entries) {
        item.hidden = !words.every((word) => text.includes(word));
        if (!item.hidden) count++;
      }
      clear.hidden = !field.value;
      summary.textContent = query ? describeResults(count, noun) : "";
    };
    const reset = (): void => {
      field.value = "";
      field.focus();
      filter();
    };
    panel.hidden = false;
    clear.addEventListener("click", reset);
    field.addEventListener("input", filter);
    field.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      if (event.key === "Escape") reset();
      if (event.key === "Enter") entries.find(({ item }) => !item.hidden)?.link.click();
    });
    window.addEventListener("pageshow", filter);
    if (noun === "guide") followLocation(entries);
  }

  enableFinder();
})();

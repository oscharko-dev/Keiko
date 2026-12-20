/* A missing part is a broken example. Report its selector at setup. */
window.reference = {
  get(selector, type, parent = document) {
    const part = parent.querySelector(selector);
    if (!(part instanceof type)) throw new Error("Missing reference element " + selector);
    return part;
  },
  feedback(status, failure, text, tone = "", glyph = "info") {
    const failed = tone === "failed";
    const other = failed ? status : failure;
    for (const child of other.children) child.textContent = "";
    window.reference.announce(failed ? failure : status, text, tone, glyph);
  },
  announce(output, text, tone = "", glyph = "info") {
    output.className = "hint " + tone;
    const mark = this.get(".mark", window.HTMLSpanElement, output);
    mark.innerHTML = window.LiftGlyph.svg(glyph, 18);
    this.get("span:last-child", window.HTMLSpanElement, output).textContent = text;
  },
};

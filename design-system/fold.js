/* Depth on demand (patterns.html#depth): opens and closes one level of a .c-fold. */
(function () {
  function set(fold, open) {
    var toggle = fold.querySelector(":scope > .c-fold-line > .c-fold-toggle");
    toggle.setAttribute("aria-expanded", String(open));
    document.getElementById(toggle.getAttribute("aria-controls")).hidden = !open;
  }
  document.addEventListener("click", function (event) {
    var hit = event.target.closest(".c-fold-toggle, .c-fold-arrow");
    if (!hit) return;
    var fold = hit.closest(".c-fold");
    var toggle = fold.querySelector(":scope > .c-fold-line > .c-fold-toggle");
    set(fold, toggle.getAttribute("aria-expanded") !== "true");
  });
})();

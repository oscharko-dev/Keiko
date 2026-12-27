/* WebKit does not move a focused overflow region in response to arrow keys. */
document.addEventListener("keydown", (event) => {
  if (
    [event.defaultPrevented, event.altKey, event.ctrlKey, event.metaKey, event.shiftKey].some(
      Boolean,
    )
  )
    return;
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  const region = event.target;
  if (!(region instanceof window.HTMLElement) || !region.matches(".c-scroll-region")) return;
  const step = Math.max(1, Math.round(region.clientWidth / 5));
  const position = region.scrollLeft;
  region.scrollLeft += event.key === "ArrowRight" ? step : -step;
  if (region.scrollLeft !== position) event.preventDefault();
});

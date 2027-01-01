/* Reference date popup. The native field still owns parsing, editing and validity. */
(() => {
  const field = document.querySelector("#calendar");
  const opener = document.querySelector("#open-calendar");
  const dialog = document.querySelector("#schedule-calendar");
  if (
    !(field instanceof window.HTMLInputElement) ||
    !(opener instanceof window.HTMLButtonElement) ||
    !(dialog instanceof window.HTMLDialogElement)
  )
    return;
  const heading = dialog.querySelector("#calendar-month");
  const days = dialog.querySelector(".c-calendar-days");
  const previous = dialog.querySelector("[data-month=previous]");
  const next = dialog.querySelector("[data-month=next]");
  if (
    !heading ||
    !days ||
    !(previous instanceof window.HTMLButtonElement) ||
    !(next instanceof window.HTMLButtonElement)
  )
    return;

  const dayFormat = new Intl.DateTimeFormat(document.documentElement.lang, {
    dateStyle: "full",
    timeZone: "UTC",
  });
  const monthFormat = new Intl.DateTimeFormat(document.documentElement.lang, {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  const min = new Date(field.min);
  const max = new Date(field.max);
  const dayMilliseconds = 86_400_000;
  let active = min;

  /** @param {Date} date */
  function clamp(date) {
    return new Date(Math.min(max.valueOf(), Math.max(min.valueOf(), date.valueOf())));
  }

  /** @param {number} delta */
  function monthTarget(delta) {
    const year = active.getUTCFullYear();
    const month = active.getUTCMonth() + delta;
    const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    return new Date(Date.UTC(year, month, Math.min(active.getUTCDate(), daysInMonth)));
  }

  /** @param {Date} date @param {boolean} current @param {string} selected */
  function dateCell(date, current, selected) {
    const cell = document.createElement("td");
    if (!current) return cell;
    const dateButton = document.createElement("button");
    const value = date.toISOString().slice(0, 10);
    dateButton.className = "c-btn";
    dateButton.type = "button";
    dateButton.textContent = String(date.getUTCDate());
    dateButton.setAttribute("aria-label", dayFormat.format(date));
    dateButton.dataset.calendarDay = value;
    dateButton.disabled = date < min || date > max;
    dateButton.tabIndex = date.valueOf() === active.valueOf() ? 0 : -1;
    cell.setAttribute("aria-selected", String(value === selected));
    if (value === selected) dateButton.classList.add("c-calendar-chosen");
    cell.append(dateButton);
    return cell;
  }

  /** @param {boolean} focusDay */
  function paint(focusDay) {
    if (!(field instanceof window.HTMLInputElement)) return;
    if (
      !heading ||
      !days ||
      !(previous instanceof window.HTMLButtonElement) ||
      !(next instanceof window.HTMLButtonElement)
    )
      return;
    const year = active.getUTCFullYear();
    const month = active.getUTCMonth();
    const first = new Date(Date.UTC(year, month, 1));
    const offset = (first.getUTCDay() + 6) % 7;
    const start = first.valueOf() - offset * dayMilliseconds;
    const weeks = Math.ceil((offset + new Date(Date.UTC(year, month + 1, 0)).getUTCDate()) / 7);
    heading.textContent = monthFormat.format(active);
    previous.setAttribute("aria-disabled", String(first <= min));
    next.setAttribute("aria-disabled", String(new Date(Date.UTC(year, month + 1, 1)) > max));
    const rows = document.createDocumentFragment();
    for (let week = 0; week < weeks; week++) {
      const row = document.createElement("tr");
      for (let weekday = 0; weekday < 7; weekday++) {
        const date = new Date(start + (week * 7 + weekday) * dayMilliseconds);
        row.append(dateCell(date, date.getUTCMonth() === month, field.value));
      }
      rows.append(row);
    }
    days.replaceChildren(rows);
    const focus = days.querySelector("button[tabindex='0']");
    if (focusDay && focus instanceof window.HTMLButtonElement) focus.focus();
  }

  /** @param {number} delta @param {HTMLButtonElement} button */
  function browseMonth(delta, button) {
    if (button.getAttribute("aria-disabled") === "true") return;
    active = clamp(monthTarget(delta));
    paint(false);
  }

  /** @param {KeyboardEvent} event */
  function moveDay(event) {
    const offsets = new Map([
      ["ArrowLeft", -1],
      ["ArrowRight", 1],
      ["ArrowUp", -7],
      ["ArrowDown", 7],
      ["Home", -((active.getUTCDay() + 6) % 7)],
      ["End", 6 - ((active.getUTCDay() + 6) % 7)],
    ]);
    const delta = offsets.get(event.key);
    if (delta !== undefined) {
      active = clamp(new Date(active.valueOf() + dayMilliseconds * delta));
    } else if (event.key === "PageUp" || event.key === "PageDown") {
      const months = event.shiftKey ? 12 : 1;
      active = clamp(monthTarget(event.key === "PageUp" ? -months : months));
    } else return;
    event.preventDefault();
    paint(true);
  }

  opener.addEventListener("click", () => {
    active = clamp(field.valueAsDate ?? min);
    dialog.showModal();
    paint(true);
  });
  dialog.addEventListener("close", () => opener.focus());
  previous.addEventListener("click", () => browseMonth(-1, previous));
  next.addEventListener("click", () => browseMonth(1, next));
  days.addEventListener("focusin", (event) => {
    if (!(event.target instanceof window.HTMLButtonElement) || !event.target.dataset.calendarDay)
      return;
    days.querySelector("button[tabindex='0']")?.setAttribute("tabindex", "-1");
    active = new Date(event.target.dataset.calendarDay);
    event.target.tabIndex = 0;
  });
  days.addEventListener("keydown", (event) => {
    if (event instanceof window.KeyboardEvent && !event.altKey && !event.ctrlKey && !event.metaKey)
      moveDay(event);
  });
  days.addEventListener("click", (event) => {
    if (!(event.target instanceof window.HTMLButtonElement) || !event.target.dataset.calendarDay)
      return;
    field.value = event.target.dataset.calendarDay;
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
    field.dispatchEvent(new window.Event("change", { bubbles: true }));
    dialog.close();
  });
})();

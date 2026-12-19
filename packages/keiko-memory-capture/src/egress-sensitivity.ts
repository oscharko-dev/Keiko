// Sensitivity of memory text that would leave the machine for a secondary model: every memory
// embedding, stored text and queries alike, is checked through capture-safety.ts by the server's one
// embedding egress rule (keiko-server memory-embedding-egress.ts).
//
// This is an egress boundary, not a memory content filter: what Keiko learns is decided by the
// model and only the secret floor refuses it (policy.ts, #4205 decisions 33 and 34). Text that
// carries a contact address or a telephone number stays on in-tenant providers. Only
// language-independent formats are recognised here (an address shape, a digit run with
// separators, a calendar date); no word of any language decides it.

import type { MemorySensitivity } from "@oscharko-dev/keiko-contracts/memory";
import { classifySensitivity } from "./policy.js";
import { identifierShape } from "./secret-patterns.js";

// Single-character-class patterns; no nesting. The phone-shape pattern accepts an optional
// leading +, then 7–14 digits with separators (space, dash, dot) so the total digit run isn't
// long enough to trip the secret scanner's PAN detector. The email pattern is a conservative
// local@host shape — anything resembling a routable address is not public.
//
// The email pattern starts at the "@" and checks the local part behind it: written as
// `\b[local]+@host`, it read the rest of a text such as "1.1.1." from every position before
// finding no "@", quadratic in the text. A local part ends at an "@" and a host cannot contain
// one, so each run is read once. It accepts exactly what the earlier form accepted.
const EMAIL_RE = /@(?<=\b[A-Za-z0-9._%+-]+@)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const PHONE_RE = /(?:\+\d[\d\s.-]{6,14}\d|\b\d[\d .-]*[ .-]\d[\d .-]{4,12}\d\b)/;
// A calendar date is not a telephone number. "bis 31.12.2027" has the digit-and-separator shape
// the local-number pattern looks for, so text with an end date read as confidential (#4206
// audit). Every telephone-shaped run of the original text is judged on its own groups: a run with
// no calendar date is a telephone number; a run whose date follows a dialling prefix ("0171
// 12.12.12", "+49 30 12.05.2020") is a telephone number with a date-shaped tail; otherwise the
// dates are set aside and the rest of the run must still look like a telephone number on its own.
// A dotted number such as "01.23.45.67.89" or "030.12.05.2020" is one group and not a date. The
// other checks see the full text.
// A date group is "31.12.2027" or "1/2/26" (day, month, year) or "2026-11-07" (year, month, day);
// the day and month are checked in code, which keeps the patterns simple.
const PHONE_RUN_RE = new RegExp(PHONE_RE.source, "g");
const DAY_FIRST_DATE_RE = /^(\d{1,2})([./])(\d{1,2})\2(?:\d{4}|\d{2})$/;
const ISO_DATE_RE = /^\d{4}-(\d{1,2})-(\d{1,2})$/;
// A dialling prefix is a group of digits only, "0171" or "+49"; "01.03." opening a date range or
// "09.30" giving a time is not one.
const DIALLING_PREFIX_RE = /^(?:\+\d+|0\d+)$/;

function isCalendarDay(day: string | undefined, month: string | undefined): boolean {
  const dayNumber = Number(day);
  const monthNumber = Number(month);
  return dayNumber >= 1 && dayNumber <= 31 && monthNumber >= 1 && monthNumber <= 12;
}

function isCalendarDate(group: string): boolean {
  const dayFirst = DAY_FIRST_DATE_RE.exec(group);
  if (dayFirst !== null) return isCalendarDay(dayFirst[1], dayFirst[3]);
  const iso = ISO_DATE_RE.exec(group);
  return iso !== null && isCalendarDay(iso[2], iso[1]);
}

function isTelephoneRun(run: string): boolean {
  const groups = run.split(/\s+/u).filter((group) => group !== "" && group !== "-");
  const firstDate = groups.findIndex(isCalendarDate);
  if (firstDate === -1) return true;
  if (groups.slice(0, firstDate).some((group) => DIALLING_PREFIX_RE.test(group))) return true;
  const rest = groups.filter((group) => !isCalendarDate(group)).join(" ");
  return PHONE_RE.test(rest);
}

function looksLikeTelephoneNumber(body: string): boolean {
  for (const run of body.matchAll(PHONE_RUN_RE)) {
    if (isTelephoneRun(run[0])) return true;
  }
  return false;
}

// The secret floor's identifiers, a contact address or a telephone-shaped number make the text
// `confidential` for egress; `defaultSensitivity` is the floor for everything else and never
// demotes such text.
export function classifyEgressSensitivity(
  text: string,
  defaultSensitivity: MemorySensitivity = "public",
): MemorySensitivity {
  const shape = identifierShape(text);
  if (EMAIL_RE.test(shape) || looksLikeTelephoneNumber(shape)) return "confidential";
  return classifySensitivity(text, defaultSensitivity);
}

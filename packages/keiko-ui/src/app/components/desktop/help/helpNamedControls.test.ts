import { describe, expect, it } from "vitest";
import { DE_LOCAL_KNOWLEDGE_MESSAGES } from "@/app/local-knowledge/local-knowledge-i18n.de";
import { EN_LOCAL_KNOWLEDGE_MESSAGES } from "@/app/local-knowledge/local-knowledge-i18n.en";
import { DE_MESSAGES } from "@/lib/i18n-messages.de";
import { EN_MESSAGES } from "@/lib/i18n-messages.en";
import { OPTIONAL_WIDGET_DE_MESSAGES } from "@/lib/i18n-messages.optional.de";
import { OPTIONAL_WIDGET_EN_MESSAGES } from "@/lib/i18n-messages.optional.en";
import { DE_CODING_WORKBENCH_MESSAGES } from "../widgets/coding-workbench/coding-workbench-i18n.de";
import { EN_CODING_WORKBENCH_MESSAGES } from "../widgets/coding-workbench/coding-workbench-i18n.en";
import settingsMessages from "../widgets/panels/settings-i18n.messages.json";
import { translateQi, type QiMessageKey } from "../widgets/quality-intelligence/qi-i18n";
import { HELP_NAMED_CONTROLS } from "./helpStepControls";

type Locale = "en" | "de";
type Catalog = Readonly<Record<string, string>>;

const LOCALES: readonly Locale[] = ["en", "de"];
const SETTINGS = settingsMessages as Readonly<Record<string, Readonly<Record<Locale, string>>>>;
const CATALOGS: Record<Locale, readonly Catalog[]> = {
  en: [
    EN_MESSAGES,
    OPTIONAL_WIDGET_EN_MESSAGES,
    EN_LOCAL_KNOWLEDGE_MESSAGES,
    EN_CODING_WORKBENCH_MESSAGES,
  ],
  de: [
    DE_MESSAGES,
    OPTIONAL_WIDGET_DE_MESSAGES,
    DE_LOCAL_KNOWLEDGE_MESSAGES,
    DE_CODING_WORKBENCH_MESSAGES,
  ],
};

// A guide sends the person to windows, tabs, fields and buttons by name. Every name must read as
// that control does in the same language (#4651). The list holds only the control's message key: the
// expected name comes from the control's own catalog, so renaming a control fails the guide that
// still uses the old name. The list is the product's own, the one pointing reads (#4710).
const NAMED_CONTROLS: Readonly<Record<string, readonly string[]>> = HELP_NAMED_CONTROLS;

function message(locale: Locale, key: string): string {
  const text =
    CATALOGS[locale].map((catalog) => catalog[key]).find((value) => value !== undefined) ??
    SETTINGS[key]?.[locale] ??
    (key.startsWith("qi.") ? translateQi(locale, key as QiMessageKey) : undefined);
  if (text === undefined) throw new TypeError(`Missing ${locale} text ${key}`);
  return text;
}

/** A control's name without the remark some labels carry, as in "Seed (optional)". */
function controlName(locale: Locale, key: string): string {
  const label = message(locale, key);
  const remark = label.indexOf(" (");
  return remark === -1 ? label : label.slice(0, remark);
}

/** Finds `name` as whole words: "Unpin" does not name "Pin". */
function namesControl(text: string, name: string): boolean {
  const literal = name.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
  return new RegExp(String.raw`(?<!\p{L})${literal}(?!\p{L})`, "u").test(text);
}

const ROWS = LOCALES.flatMap((locale) =>
  Object.entries(NAMED_CONTROLS).flatMap(([part, controls]) =>
    controls.map((control) => [locale, part, control] as const),
  ),
);

describe("controls named in the help guides (#4651)", () => {
  it.each(ROWS)("the %s text %s names %s as its label reads", (locale, part, control) => {
    const text = message(locale, `help.topic.${part}`);
    const name = controlName(locale, control);
    expect(namesControl(text, name), `"${text}" must name "${name}"`).toBe(true);
  });

  it.each([
    ["Unpin takes it out.", "Pin", false],
    ["Pin keeps it.", "Pin", true],
    ["Type into Ask Keiko... and send it.", "Ask Keiko...", true],
    ["Type into Ask Keiko and send it.", "Ask Keiko...", false],
  ])("reads %j as naming %j: %s", (text, name, expected) => {
    expect(namesControl(text, name)).toBe(expected);
  });
});

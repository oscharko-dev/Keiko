// The product's catalog entries for the reference tests. The optional catalogs import through the
// UI's path alias, which Node cannot resolve, so their string entries are read from the source.
import { readFileSync } from "node:fs";

/** @param {"en" | "de"} language
 * @returns {ReadonlyMap<string, string>} */
export function optionalWidgetMessages(language) {
  const source = readFileSync(
    new globalThis.URL(
      `../packages/keiko-ui/src/lib/i18n-messages.optional.${language}.ts`,
      import.meta.url,
    ),
    "utf8",
  );
  const entries = source.matchAll(/^ {2}"([\w.-]+)":\s*("(?:[^"\\\n]|\\.)*"),$/gmu);
  return new Map([...entries].map(([, key = "", value = ""]) => [key, JSON.parse(value)]));
}

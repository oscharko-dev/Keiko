import { useCallback } from "react";
import { formatI18nMessage, useLocale, type Locale, type MessageValues } from "@/lib/i18n";
import { FILE_TEXT_DE } from "./file-text.de";
import { FILE_TEXT_EN, type FileTextKey } from "./file-text.en";
import { FILE_TYPE_NAME_ROWS } from "./file-type-names.generated";
import { fileTypeOf } from "./file-types";

// The words of the shared file parts, in both languages (design-system/files.html#words). They
// travel with these parts, which Chat and the Coding Workbench load on demand.

export type FileTranslate = (key: FileTextKey, values?: MessageValues) => string;

export function useFileText(): FileTranslate {
  const locale = useLocale();
  return useCallback(
    (key, values) =>
      formatI18nMessage((locale === "de" ? FILE_TEXT_DE : FILE_TEXT_EN)[key], values),
    [locale],
  );
}

const typeNames = new Map(
  FILE_TYPE_NAME_ROWS.trimEnd()
    .split("\n")
    .map((row) => {
      const [key = "", en = "", de = ""] = row.split("|");
      return [key, { en, de }] as const;
    }),
);

/** What kind of file a name stands for, in the person's language: "PDF document". */
export function fileTypeName(name: string, locale: Locale): string {
  const names = typeNames.get(fileTypeOf(name).key);
  return names === undefined ? "" : names[locale];
}

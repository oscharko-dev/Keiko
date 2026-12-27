// A leaf on purpose: the i18n owner fills this slot and the API client reads it. Were the slot in the
// API client, the two modules would import each other.

export type ServerMessageLocalizer = (code: string, message: string) => string;

let localizer: ServerMessageLocalizer | undefined;

/** Set by the i18n owner with the active locale; undefined keeps the server's English sentence. */
export function setServerMessageLocalizer(next: ServerMessageLocalizer | undefined): void {
  localizer = next;
}

export function localizedServerMessage(code: string, message: string): string {
  return localizer?.(code, message) ?? message;
}

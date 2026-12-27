// The pictures a person sent in this page, by the id they were attached under. The conversation
// shows them from here at once; after a reload, or past the bound, it asks the server.

const MAX_SENT_PREVIEWS = 24;
const previews = new Map<string, string>();

/** Takes over a sent picture's object URL, so the composer's clean-up leaves it alone. */
export function keepSentPreview(id: string, url: string): void {
  // Sent again after a failed turn, the picture is the newest once more.
  previews.delete(id);
  previews.set(id, url);
  for (const [oldest, dropped] of previews) {
    if (previews.size <= MAX_SENT_PREVIEWS) return;
    previews.delete(oldest);
    URL.revokeObjectURL(dropped);
  }
}

export function sentPreview(id: string): string | undefined {
  return previews.get(id);
}

export const FILE_TEXT_EN = {
  "list.attached": "Attached files",
  "list.sent": "Sent with this message",
  "card.remove": "Remove {name}",
  "card.reading": "Reading …",
  "card.shortened": "Only the beginning",
  "card.shortenedHint":
    "This file is too long to send in full. The model reads only its beginning.",
  "send.waits": "Your files are still being read. Send again in a moment.",
  "grounded.refused":
    "Attachments are not supported for grounded chats. Remove the attachment or switch to a non-grounded chat.",
  "grounded.dropped":
    "The turn was sent, but its attachments are not supported for grounded chats and were not included.",
  "refused.one": "{name} was not attached.",
  "refused.also": "Also not attached: {names}.",
  "refused.alsoMore": "Also not attached: {names} and {count} more.",
  "picture.unnamed": "Image",
  "picture.open": "Open {name} large",
  "picture.gone": "Preview no longer available",
  "picture.unread": "Image could not be loaded",
  "picture.retry": "Try again",
  "picture.loading": "Loading image …",
  "view.original": "Original size",
  "view.fit": "Fit window",
  "view.download": "Download",
  "view.previous": "Previous image",
  "view.next": "Next image",
  "view.place": "{index} of {count}",
  "view.close": "Close",
} as const;

export type FileTextKey = keyof typeof FILE_TEXT_EN;

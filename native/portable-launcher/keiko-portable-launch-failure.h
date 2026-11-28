#ifndef KEIKO_PORTABLE_LAUNCH_FAILURE_H
#define KEIKO_PORTABLE_LAUNCH_FAILURE_H

#include <stddef.h>
#include <string.h>

#define KEIKO_LAUNCH_FAILURE_NOTE_CAP 64u
#define KEIKO_SMART_APP_CONTROL_NOTE "smart-app-control=on"

/* Only the bounded reason and an exact optional policy token are admitted. Neither the file's
 * text nor an unknown context is displayed. Old reason-only notes remain valid. */
static void keiko_parse_launch_failure_note(const char *text, size_t length, char reason[32],
                                           int *smart_app_control_on) {
  size_t index = 0;
  reason[0] = '\0';
  *smart_app_control_on = 0;
  if (text == NULL || length == 0 || length >= KEIKO_LAUNCH_FAILURE_NOTE_CAP) return;
  while (index < length && text[index] != '\n') {
    if (index >= 31u || !((text[index] >= 'a' && text[index] <= 'z') || text[index] == '-')) return;
    ++index;
  }
  if (index == 0) return;
  memcpy(reason, text, index);
  reason[index] = '\0';
  if (index < length && length - index - 1u == sizeof(KEIKO_SMART_APP_CONTROL_NOTE) - 1u &&
      memcmp(text + index + 1u, KEIKO_SMART_APP_CONTROL_NOTE,
             sizeof(KEIKO_SMART_APP_CONTROL_NOTE) - 1u) == 0) {
    *smart_app_control_on = 1;
  }
}

#endif

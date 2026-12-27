# A command stops at a `.keiko` folder Keiko does not recognise yet

| Field             | Value                                               |
| ----------------- | --------------------------------------------------- |
| Severity          | Medium                                              |
| Surface           | CLI                                                 |
| Stable identifier | `This folder may hold Keiko data (settings, chats)` |

**Symptom**

A command such as `keiko start` or `keiko status` asks `Use it? / Verwenden? [y/N]`, or stops with
exit code 1 and names `--trust-folder`. It also happens once for a folder from an earlier Keiko
version, after a project folder was moved, renamed or restored from a backup, and on a second
computer. It can also happen after `keiko uninstall` left files of yours in the folder, or after a
first `keiko run` or `keiko verify` there was interrupted.

A service, a scheduled task or a CI step that starts Keiko in such a folder has no terminal. If the
folder is yours, add `--trust-folder` once, or name a folder of your own with `KEIKO_STATE_DIR`.

**Root Cause**

Keiko uses the start folder's `.keiko` without a question only when it recognises it, for example
because this computer's profile lists it
([ADR-0024](../adr/ADR-0024-installable-pwa-architecture.md), 2026-12-25). A folder it does not
recognise may not be yours.

**Diagnostic Steps**

If you used Keiko in this folder before and have not replaced or downloaded it again since, the
folder is most likely yours. In a repository or archive you just downloaded, where you did not
expect Keiko data, do not confirm.

**Resolution**

1. If the folder is yours: answer `y`, or run the command once with `--trust-folder`, for example
   `keiko start --trust-folder`. Your settings and chats stay as they are.
2. If you did not expect it: answer `n` and start Keiko from another folder.
3. If the message says the folder is a link: put a real folder in its place, or remove
   the link.

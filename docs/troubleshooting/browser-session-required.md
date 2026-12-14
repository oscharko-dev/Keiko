# Connect the browser to the workspace

| Field             | Value                                                 |
| ----------------- | ----------------------------------------------------- |
| Severity          | Medium                                                |
| Surface           | Local UI                                              |
| Stable identifier | `BROWSER_SESSION_REQUIRED`, `missing-human-authority` |

**Symptom**

Keiko loads the **Connect browser** screen before opening the workspace. A tab that stayed open
while Keiko restarted can also lose access to Files, Chat, or other workspace data.

**Root Cause**

Keiko's workspace API requires a live browser session issued through the native launcher or an
explicitly remembered browser approval. A restart ends the current session. A remembered browser
can establish a new session automatically while its approval is valid.
See [ADR-0141](../adr/ADR-0141-authenticated-local-app-session-channel.md).

**Diagnostic Steps**

Run `keiko status` to confirm that the local service is running. The activity log's
`bff.route-authority.refused` operation with reason `missing-human-authority` confirms that the
browser request reached the service and needs a fresh session.

**Resolution**

1. Select **Connect browser** and continue in the browser Keiko opens.
2. If the launcher cannot open a connected window, start Keiko from its native launcher and use
   the window it opens.

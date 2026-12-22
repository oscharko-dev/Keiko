# Open Keiko when no browser window appears

| Field             | Value                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------ |
| Severity          | High                                                                                             |
| Surface           | CLI / Local UI                                                                                   |
| Stable identifier | `keiko start: failed to open <url> in the default browser.`, `security.browser-handoff.delivery` |

**Symptom**

`keiko start` reports that Keiko runs, then prints
`keiko start: failed to open <url> in the default browser.`, or **Connect browser** answers with
**Retry** and no window opens.

**Root Cause**

Keiko hands its sign-in link to the browser through a program of the operating system: `osascript`
on macOS, Windows PowerShell on Windows, `xdg-open` or the browser itself on Linux. Keiko never
places the link in that program's arguments. Application control on a managed computer can refuse that
program. On macOS Keiko then makes one further attempt with a one-time local page opened by
`/usr/bin/open`; a browser policy that blocks `file:` pages refuses that attempt too. See
[ADR-0141](../adr/ADR-0141-authenticated-local-app-session-channel.md), Opener delivery.

**Diagnostic Steps**

```bash
keiko status
keiko support export   # prints the path of the private report it writes
keiko support analyze <report.json> --json
```

`keiko status` must show that Keiko is running; otherwise this entry does not apply. In the report,
`cli.lifecycle.browser-handoff` (from `keiko start`) or `coding-app-session.browser-open` (from
**Connect browser**) has the outcome `failed` and a `failureKind`:

- `EPERM` or `EACCES`: the operating system or application control refused to start the program.
- `ENOENT`: the program is not installed, for example `xdg-open` or the browser on Linux.
- `browser-opener-exit` or `browser-opener-signal`: it started and failed or was ended.
- `browser-opener-timeout`: it did not finish in time, for example during the first start after an
  update on a busy computer.

On macOS a `security.browser-handoff.delivery` line with `handoff-page-fallback` says that
`osascript` failed and why, also when the second attempt then opened the window.

**Resolution**

1. Run `keiko start` again, or select **Retry**. This resolves a timeout.
2. If the failure is `EPERM` or `EACCES`, ask your administrator to allow the program named above
   for your account. `osascript`, `/usr/bin/open` and PowerShell are part of the operating system.
3. If the failure is `ENOENT`, install the missing program: `xdg-open` or the browser itself.
4. On macOS make sure that a browser is installed and set as the default browser.

Do not weaken a browser or application-control policy for this, and do not copy Keiko's one-time
pages: each is valid once and for two minutes.

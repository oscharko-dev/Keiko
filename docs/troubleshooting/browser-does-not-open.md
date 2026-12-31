# Open Keiko when no browser window appears

| Field             | Value                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------ |
| Severity          | High                                                                                             |
| Surface           | CLI / Local UI                                                                                   |
| Stable identifier | `keiko start: failed to open <url> in the default browser.`, `security.browser-handoff.delivery` |

**Symptom**

`keiko start` reports that Keiko runs, then prints
`keiko start: failed to open <url> in the default browser.`, or **Connect browser** answers with
**Retry** and no window opens. After a timeout `keiko start` prints instead that
`the browser did not confirm in time that it opened Keiko`: the window may still appear. A second `keiko start` while Keiko already runs passes the request to the
running Keiko and prints no failure: the outcome is only in the Activity Log.

**Root Cause**

Keiko hands its sign-in link to the browser through a program of the operating system: `osascript`
on macOS, Windows PowerShell on Windows, `xdg-open` or the browser itself on Linux. Keiko never
places the link in that program's arguments. Application control on a managed computer can refuse that
program. On macOS Keiko then makes one further attempt with a one-time local page opened by
`/usr/bin/open`; a browser policy that blocks `file:` pages refuses that attempt too. On Linux the
one-time local page is the only way, so Keiko cannot open a browser that refuses `file:` pages by
policy, or one that is packaged without access to hidden folders. Make another browser the default
on such a computer. See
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
- `EMFILE` or `ENFILE`: too many files were open to start another program; close other programs, then
  try again.
- `opener-output-limit`: the program printed without end and was ended; continue as for
  `browser-opener-exit`.
- `browser-unsupported`: Keiko cannot open that browser on this system; open Keiko in another one.
- `browser-opener-exit` or `browser-opener-signal`: it started and failed or was ended, or another program
  ran in its place, for example the message window of application control on Windows.
- `browser-opener-timeout`: it did not finish in time, for example during the first start after an
  update on a busy computer.

On macOS a `security.browser-handoff.delivery` line with `handoff-page-fallback` says that
`osascript` failed and why, also when the second attempt then opened the window.

**Resolution**

1. After a timeout, select **Retry**, or run `keiko start` again. The second start is often faster,
   because the system has prepared the program by then. A Keiko that already runs prints only that it
   is running, so look for the new outcome in the Activity Log or follow step 5. If the timeout
   repeats, security software may be holding the program: continue as for `browser-opener-exit`.
2. If the failure is `EPERM` or `EACCES`, ask your administrator to allow the program named above
   for your account. `osascript`, `/usr/bin/open` and PowerShell are part of the operating system.
3. If the failure is `ENOENT`, install the missing program: `xdg-open` or the browser itself.
4. If the failure is `browser-opener-exit` or `browser-opener-signal`, make sure that a browser is
   installed and set as the default browser, then try again. If it repeats, security software ended
   the program or refused what it does: ask your administrator to look for a blocked `osascript`,
   PowerShell or browser start at the time of the failure.
5. If a second `keiko start` opened no window, select **Connect browser** in an open Keiko window, or
   run `keiko stop` and then `keiko start`: a fresh start prints the failure.

Application control that enforces PowerShell script rules (Constrained Language Mode) also refused the
opener itself in versions up to 1.7.2, reported as `browser-opener-exit`. Later versions open the
browser there; update Keiko on such a computer.

Do not weaken a browser or application-control policy for this, and do not copy Keiko's one-time
pages: each is valid once and for two minutes.

# Keiko does not start and names its data folder

| Field             | Value                                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------- |
| Severity          | High                                                                                                                |
| Surface           | CLI, portable launcher                                                                                              |
| Stable identifier | `data-folder-in-use`, `data-from-newer-version`, `update-record-damaged`, `disk-full` or `data-folder-not-writable` |

**Symptom**

`keiko start` ends with exit code 1, or the portable launcher shows a message, and one of these
sentences names the reason:

- “Keiko is already running with this data folder”
- “Your data was last opened with a newer Keiko version”
- “An update was not finished and its record can't be used”
- “The disk with your Keiko data is full”
- “Keiko cannot write to its data folder”

No chat, project or setting is removed in any of these cases.

**Root Cause**

- _In use:_ one data folder belongs to one running Keiko. A second one would mark the running
  answers of the first as interrupted, so it stops before it reads or changes anything. The hold is a
  lock of the operating system on `keiko-ui.db.owner`; it ends with its process, also after a crash.
  Versions before 1.16.0 do not take this lock.
- _Newer version:_ the database was upgraded by a newer Keiko and cannot be read by an older one.
- _Damaged update record:_ `updates/runtime-state.json` cannot be read, and other files show that an
  update was not finished, so Keiko cannot tell which version is in place. Without such a trace a
  damaged record does not stop the start: Keiko goes on and keeps the damaged file beside the new one
  as `runtime-state.json.corrupt.<time>`.
- _Full or locked:_ after a failed start Keiko tries to write a small file into its state and data
  folders. The answer of the operating system decides which sentence is shown. A read-only
  database also names the data folder on direct UI startup. If writing fails during a session,
  leave the window open, restore write permission for your account on the Keiko data folder,
  and retry saving the draft before closing the window.

**Diagnostic Steps**

```bash
keiko status --state-dir <the folder you start with>
df -h ~/.keiko      # free space on Linux or macOS
ls -ld ~/.keiko     # owner and permissions on Linux or macOS
```

```powershell
Get-PSDrive -PSProvider FileSystem
icacls "$env:USERPROFILE\.keiko"
```

**Resolution**

1. In use: use the open Keiko window, or run `keiko stop` with the state folder of the running one.
2. Newer version: install the newer version again, or restore the copy of the data folder that was
   made before the update.
3. Damaged update record: install the current version again. If that does not help, run
   `keiko support export` and send the report to support.
4. Full: free some space and start again.
5. Not writable: give the account that runs Keiko write access to the folder.

Do not delete `keiko-ui.db`, its `-wal` file or `keiko-ui.db.owner` to get past the message. A
leftover `keiko-ui.db.owner` holds nothing by itself.

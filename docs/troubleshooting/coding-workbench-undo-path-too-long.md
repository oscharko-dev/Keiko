# Coding Workbench Cannot Undo Because the Data Folder Path Is Too Long

Guidance for a Windows computer on which a finished Coding Workbench task offers no Undo. The entry
follows the [troubleshooting entry template](./_template.md).

---

## Shorten the path of the data folder to get Undo back

| Field             | Value                                                                                                                  |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Severity          | Low                                                                                                                    |
| Surface           | Local UI / Coding Workbench on Windows                                                                                 |
| Stable identifier | `state-path-too-long`, `coding-runtime.undo-record.unavailable`, `coding-runtime.run-state-base`, `run-state-base-...` |

**Symptom**

A task changed files and has finished. Instead of _Undo last request_ the Changes panel says "You
can’t undo these changes" and "The path of Keiko’s data folder is too long to save the previous file
versions."

**Root Cause**

The coding runtime saves the previous file versions in a private Git record. Git for Windows creates
no file whose path has 260 characters or more. When Keiko's data folder is too deep for that record,
Keiko keeps it below `%LOCALAPPDATA%\Koc` instead. The notice appears when that is not possible
either: the profile path is itself too long, or Windows did not confirm that only this account can
read the folder.

**Diagnostic Steps**

```powershell
keiko support export
keiko support analyze <report.json> --clusters
```

- `coding-runtime.run-state-base` with `outcome: longer`: the profile path is too long as well.
- `coding-runtime.run-state` with `stage=launch:reason=run-state-base-access-unproven` or `-in-use`:
  a check failed, ran out of time, or another program held the folder. This can be temporary.
- `-names-taken`, `-ambiguous-marker`, `-leftover-files` or `-not-a-folder`: something else lies
  where Keiko's folder should be.

**Resolution**

1. For `access-unproven` and `in-use`, send the next request. Keiko tries again with every start of a
   run.
2. Otherwise move the data folder to a shorter path. Stop Keiko, copy the complete data folder (the
   folder in `KEIKO_STATE_DIR`, otherwise `.keiko` in the folder Keiko was started from, or in your
   user folder for the installed app) to a short path such as `C:\KeikoData\.keiko`, set
   `KEIKO_STATE_DIR` to that path and start Keiko. Keep the old folder until your chats, settings and
   connections are there. Starting Keiko without the copy begins with an empty data folder.
3. Do not delete `%LOCALAPPDATA%\Koc` by hand. Every Keiko installation of your account keeps its
   runs there. `keiko repair` removes what this installation no longer needs.

Changes that already happened cannot be undone with Keiko afterwards. Use Git or your editor.

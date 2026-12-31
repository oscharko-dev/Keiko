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
2. For `outcome: longer`, or when the reason stays, move the data folder to a shorter
   path inside your user folder, for example `C:\Users\<you>\.keiko`. Keiko refuses a data folder
   outside your user folder. If a `.keiko` is already there, choose another short name, so that two
   data folders are not mixed. Stop Keiko, copy the complete data folder (the folder in
   `KEIKO_STATE_DIR`, otherwise `.keiko` in the folder Keiko was started from), set
   `KEIKO_STATE_DIR` to the new path and start Keiko. Starting it without the copy begins with an
   empty data folder. If the data folder already lies there and the path is still too long, moving
   it does not help.
3. Keep the old folder until your chats, settings and connections are there. Before you delete it,
   run `keiko repair --state-dir <old folder>`, so that its old runs are removed as well.
4. When `keiko repair` keeps saying that old run data stays, look for the reason of `stage=offline`
   in the Activity Log. `in-use` and `access-unproven` can pass; run it again after a restart of
   Windows. For any other reason report the message, because Keiko does not remove a folder it
   cannot recognize as its own.
5. Do not delete `%LOCALAPPDATA%\Koc` by hand. Every Keiko installation of your account keeps its
   runs there.

Changes that already happened cannot be undone with Keiko afterwards. Use Git or your editor.

# Workbench database change in 1.8.0 (#4931)

The first start of Keiko 1.8.0 upgrades the UI database, and earlier versions refuse to open it.
The forward migration runs automatically; a return to an earlier version needs a copy of the data
folder made before the update. The release cut of 1.8.0 adds the row in
[`release-impact.catalog.json`](../../release-impact.catalog.json) and the
[changelog](../../CHANGELOG.md) entry. The instructions for users are in
[support and updates](../trust/support-and-updates.md#before-you-update).

| Database version | Workbench change                                                   |
| ---------------- | ------------------------------------------------------------------ |
| 107              | Last version accepted by Keiko 1.7.0 to 1.7.2                      |
| 108              | Records when the process guard is unavailable                      |
| 109              | Records when Windows tracks processes without the guard            |
| 110              | Rebuilds the runtime snapshot table to store session read failures |
| 111              | Tracks remaining patch cleanup by token and digests                |
| 112              | Renames the cleanup ID and records process and file recovery       |
| 113              | Remembers per window and repository where it last worked           |

The npm clients shipped with 1.7.1 and 1.7.2 consult their bundled release list. Neither
list covers a later target, so the clients cannot authorize its installation. A newer GitHub
release description cannot supply the missing approval. The managed desktop updater reads
release metadata from a verified asset manifest and needs separate installed update proof.

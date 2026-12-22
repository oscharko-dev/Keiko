# Workbench update compatibility for #4931

This is the proposed release-impact row for the feature PR. Catalog insertion is deferred under
the [release-impact runbook](release-impact-runbook.md#feature-prs-and-release-cut-prs).
Owner review and installed update qualification are pending. The release-cut PR derives the
version, substitutes it for `<version>` in the Windows command, confirms the supported versions,
and supplies the release id, package version, tag, eligibility, publish gates and approval
reference. Keep both bullets in **Before you update** in the changelog and GitHub Release.

The forward migration runs automatically. The backup is needed for a return to the previous
version. The first start upgrades the UI database, and earlier versions refuse to open it.

| Database version | Workbench change                                                   |
| ---------------- | ------------------------------------------------------------------ |
| 107              | Last version accepted by Keiko 1.7.1 and 1.7.2                     |
| 108              | Records when the process guard is unavailable                      |
| 109              | Records when Windows tracks processes without the guard            |
| 110              | Rebuilds the runtime snapshot table to store session read failures |
| 111              | Tracks remaining patch cleanup by token and digests                |
| 112              | Renames the cleanup ID and records process and file recovery       |

The npm clients shipped with 1.7.1 and 1.7.2 consult their bundled release list. Neither
list covers a later target, so the clients cannot authorize its installation. A newer GitHub
release description cannot supply the missing approval. The managed desktop updater reads
release metadata from a verified asset manifest and needs separate installed update proof.

```json
{
  "packageName": "@oscharko-dev/keiko",
  "distTag": "latest",
  "registry": "https://registry.npmjs.org/",
  "supportedFrom": [
    "0.2.0",
    "1.5.0",
    "1.5.1",
    "1.5.2",
    "1.5.3",
    "1.5.4",
    "1.5.5",
    "1.5.6",
    "1.5.7",
    "1.5.8",
    "1.5.9",
    "1.5.10",
    "1.5.11",
    "1.5.12",
    "1.5.13",
    "1.5.14",
    "1.5.15",
    "1.5.16",
    "1.5.17",
    "1.5.18",
    "1.5.19",
    "1.6.0",
    "1.7.0",
    "1.7.1",
    "1.7.2"
  ],
  "releaseNoteCategory": "state-or-compatibility-changes",
  "releaseNotePriority": "high",
  "userVisibleChange": "compatibility",
  "userVisibleSummary": "Before updating, stop Keiko and back up your data folder. Going back to Keiko 1.7.1 or 1.7.2 requires this backup and its matching keys.",
  "internalOnly": false,
  "observableImpact": true,
  "defaultPatchNotes": true,
  "affectedStateStores": ["ui-store-schema"],
  "stateImpact": [
    {
      "store": "ui-store-schema",
      "description": "The UI database advances from version 107 to 112 on first use. Workbench sessions retain process tracking status and can record why a session could not be read. Keiko also records pending patch cleanup, the Windows process identity for recovery and whether an edit could not be fully restored. Keiko 1.7.1 and 1.7.2 refuse to open the upgraded database. To go back, restore the pre-update backup and its matching keys.",
      "remediation": "no-action-required",
      "userActionRequired": false
    }
  ],
  "userActionRequired": false,
  "remediation": "no-action-required",
  "releaseNoteBullets": [
    "Before updating, stop Keiko, back up your data folder and keep the matching keys. Copy the entire .keiko folder where you start Keiko or in your home folder. If you have both, copy both. If you chose a different data folder, copy that one. The first start upgrades the database. Keiko 1.7.1 and 1.7.2 cannot open it afterwards. To go back, restore the backup and its matching keys. #4931",
    "If you installed Keiko 1.7.1 or 1.7.2 globally with npm on Windows, update it manually. After the backup, use the same Windows account and npm installation and run `npm.cmd install --global --ignore-scripts @oscharko-dev/keiko@<version>`. Check `keiko.cmd --version` before starting Keiko. For installations managed by your organization, ask your administrator to update Keiko. #4931"
  ]
}
```

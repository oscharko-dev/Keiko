# Returning to One Coding Workbench, and Reverting the Parallel-Workbench Build

Operator guidance for an installation that should stop running several Coding Workbenches at once,
or that must go back to a build from before parallel Workbenches. The entry follows the
[troubleshooting entry template](./_template.md).

---

## An older build refuses the local UI database after parallel Workbenches

| Field             | Value                                                                   |
| ----------------- | ----------------------------------------------------------------------- |
| Severity          | High                                                                    |
| Surface           | Local UI / Coding Workbench                                             |
| Stable identifier | `UI_STORE_SCHEMA_NEWER`, `UiStoreSchemaVersionError`, schema version 95 |

**Symptom**

After installing a build from before parallel Workbenches over a newer one, Keiko does not open its
local UI database. The server reports
`UI store schema version 95 is newer than this binary supports (94).` and stops.

**Root Cause**

Parallel Workbenches add schema migration V95 to the local UI database (`~/.keiko/keiko-ui.db`): every
Coding runtime snapshot records the Workbench it belongs to, and the one-live-run rule holds per
Workbench instead of per process (ADR-0187). Rows written before V95 belong to the first Workbench.
The migration adds a column and rebuilds the one-live-run index, and an older build checks the schema version and refuses any database
that is newer than it knows. Keiko ships no reverse migration, so reverting executable code alone
does not give a usable installation.

**Diagnostic Steps**

1. Run `keiko --version` to record the installed build.
2. Check the server output for `UI_STORE_SCHEMA_NEWER`.

**Resolution**

Prefer staying on the newer build with one Workbench. Set the parallel-session limit to one in
the environment of the process that starts Keiko, then restart it. For a Keiko started from a
shell:

```sh
export KEIKO_PARALLEL_SESSION_LIMIT=1
keiko ui
```

An installation started another way (a desktop launcher, a service definition) needs the variable
in that launcher's environment; a variable set in a different shell does not reach it.

Confirm the value the server uses on `/api/health`: a value that is not a whole number from 1
falls back to the default of five, and a value above 16 counts as 16.

With a limit of one, Keiko opens one Chat and one Coding Workbench at a time, and that Workbench
uses the same runtime, requests and stored rows as before parallel Workbenches. This is the
supported rollback on a database that V95 already migrated.

A run that was still open in a second or later Workbench when the limit was lowered belongs to a
Workbench this server no longer opens: its requests are answered `409 WORKBENCH_SLOT_UNAVAILABLE`
(Activity Log `coding-runtime.workbench-slot.refused`, reason `run-owner-closed`) and the run stays
unsettled. Stop or finish such runs before lowering the limit, or raise the limit again to settle
them.

Only if an older build is truly required:

1. Find the UI database the installation uses: the UI database path it is started with, if one is
   configured; otherwise `keiko-ui.db` inside `KEIKO_UI_DATA_DIR`, if that is set; otherwise
   `~/.keiko/keiko-ui.db`.
2. Before installing the parallel-Workbench build, stop every Keiko process and make a private
   copy of that database (with its `-wal` and `-shm` files if present). The copy stays local; never
   attach it to an issue or support report.
3. To go back, stop every Keiko process, install the older build, and put that copy back at the
   same location, in place of the migrated database and its `-wal` and `-shm` files.
4. Everything written to the database after the copy was made (Chat history, Coding History, task
   state) is not in the copy. Export what you need under the newer build first.

Without such a copy, stay on the newer build with `KEIKO_PARALLEL_SESSION_LIMIT=1`. Do not delete
or edit the database to make an older build start.
